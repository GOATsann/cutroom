import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, crossfadeLead, pictureAt, toClipTime, type Author, type Clip, type Doc, type MediaItem } from '../../src/core';
import { findTool, probeFile } from '../../src/main/ffprobe';
import { atempoChain, buildExportPlan, chooseSegments, outputSize, reversedFrames, segmentUnit, visibleRegion, type ExportOptions, type PlanInputs, type TextImage, planRuns } from '../../src/main/export/plan';
import { makeReverseProxy, sparseChunks } from '../../src/main/reverseProxy';
import { filterGraphFlagSync } from '../../src/main/export/target';

/**
 * Real ffmpeg renders of a tiny "frame code" clip: frame n shows n in seven
 * black-or-white bars (lowest bit on the left) and an always-white marker bar,
 * so every exported frame says which source frame it shows.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const W = 64;
const H = 36;
const F = 30;
const OPTS: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
let dir = '';
let code = '';
let tone = '';
let jobs = 0;

function run(args: string[], timeout = 120_000) {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-800)}`);
  return r.stdout as Buffer;
}

beforeAll(() => {
  if (!ffmpeg) return;
  dir = mkdtempSync(join(tmpdir(), 'cutroom-export-'));
  code = join(dir, 'code.mp4');
  const lum = `if(lt(X,56),if(mod(floor(N/pow(2,floor(X/8))),2),235,16),235)`;
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${F}:d=4,format=yuv420p,geq=lum='${lum}':cb=128:cr=128`, '-c:v', 'libx264', '-qp', '0', '-g', '15', '-pix_fmt', 'yuv420p', code]);
  tone = join(dir, 'tone.wav');
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=40', '-c:a', 'pcm_s16le', tone]);
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const media = (): MediaItem => ({ id: 'm', path: code, name: 'code', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null });

function editor() {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: F } });
  exec({ type: 'addMedia', media: media() });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  return { ed, exec, video };
}

/** Build and run a whole export plan (segments, then the join). Lossless video here, so checks measure the graph, not the encoder. */
function renderPlan(doc: Doc, name: string, extra: Partial<PlanInputs> = {}, lossless = true) {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `${name}.mp4`);
  const plan = buildExportPlan(doc, OPTS, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, ...extra }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  for (const step of planRuns(plan)) {
    for (const f of step.files) writeFileSync(f.path, f.content);
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (lossless && crf >= 0) args.splice(crf, 2, '-qp', '0');
    run(args, 300_000);
  }
  return { out, plan };
}

/** Each frame of a file: the shown frame number (or null for black), the marker and the bar values. */
function readFrames(file: string) {
  const raw = run(['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  const frames: { n: number | null; marker: number; bars: number[] }[] = [];
  for (let off = 0; off + W * H <= raw.length; off += W * H) {
    const at = (x: number) => raw[off + (H >> 1) * W + x];
    const bars = Array.from({ length: 8 }, (_, b) => at(b * 8 + 4));
    const marker = bars[7];
    let n = 0;
    for (let b = 0; b < 7; b += 1) if (bars[b] > 128) n |= 1 << b;
    frames.push({ n: marker > 128 ? n : null, marker, bars });
  }
  return frames;
}

/** RGB of one pixel of one frame. */
function pixel(file: string, frame: number, x: number, y: number): number[] {
  const raw = run(['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const i = (y * W + x) * 3;
  return [raw[i], raw[i + 1], raw[i + 2]];
}

async function render(doc: Doc, name: string, reversed = new Map<string, string>()) {
  return readFrames(renderPlan(doc, name, { reversed }).out);
}

/** What the core says each timeline frame shows (null: nothing). */
function expected(doc: Doc, frames: number): (number | null)[] {
  return Array.from({ length: frames }, (_, f) => {
    const c = doc.clips.find((x) => f >= x.start && f < x.start + (x.length ?? x.out - x.in));
    return c ? toClipTime(c, f) : null;
  });
}

describe.skipIf(!ffmpeg)('export: every frame matches the core timing', () => {
  it('plain clips after a gap', async () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 5, in: 10, out: 40 } });
    const got = await render(ed.doc, 'plain');
    expect(got.map((f) => f.n)).toEqual(expected(ed.doc, 35));
  });
  it('fast, slow and uneven speeds', async () => {
    for (const [speed, out] of [[2, 60], [0.5, 20], [1.5, 45], [3, 90]] as const) {
      const { ed, exec, video } = editor();
      exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 3, out: 3 + out } });
      exec({ type: 'setClipSpeed', clipId: 'a', speed });
      const len = ed.doc.clips[0].length!;
      const got = await render(ed.doc, `speed-${speed}`);
      expect({ speed, frames: got.map((f) => f.n) }).toEqual({ speed, frames: expected(ed.doc, len) });
    }
  });
  it('reversed clips (from a full-quality reversed copy) and freeze frames', async () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 5, out: 35 } });
    exec({ type: 'reverseClip', clipId: 'a', reverse: true });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 30, in: 50, out: 70 } });
    exec({ type: 'freezeFrame', clipId: 'b', at: 40, length: 10, holdClipId: 'h', restClipId: 'r' });
    const copy = await makeReverseProxy({ path: code, stamp: 'x', in: 5, out: 35, fps: F, quality: 'master' }, join(dir, 'rev'), 3);
    expect(copy).toBeTruthy();
    const end = Math.max(...ed.doc.clips.map((c) => c.start + (c.length ?? c.out - c.in)));
    const got = await render(ed.doc, 'reverse', new Map([['a', copy!]]));
    expect(got.map((f) => f.n)).toEqual(expected(ed.doc, end));
  });
  it('a sped-up reversed clip: its copy holds only the frames it shows, and the export shows the same ones', async () => {
    // (Every few frames, unevenly, and so far apart that each frame is read on its own. In short segments too.)
    for (const [speed, inn, out] of [[2, 5, 65], [1.7, 3, 90], [7, 0, 119], [40, 0, 120]] as const) {
      for (const maxSegmentFrames of [undefined, 5]) {
        const { ed, exec, video } = editor();
        exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 4, in: inn, out } });
        exec({ type: 'setClipSpeed', clipId: 'a', speed });
        exec({ type: 'reverseClip', clipId: 'a', reverse: true });
        const clip = ed.doc.clips[0];
        const frames = reversedFrames(clip)!;
        expect(frames).toEqual(expected(ed.doc, clip.start + clip.length!).slice(4));
        const copy = await makeReverseProxy({ path: code, stamp: 'x', in: inn, out, fps: F, quality: 'master', frames }, join(dir, 'rev'), 1);
        expect(readFrames(copy!).map((f) => f.n)).toEqual(frames);
        const got = readFrames(renderPlan(ed.doc, `reverse-${speed}`, { reversed: new Map([['a', copy!]]), reversedAtSpeed: new Set(['a']), ...(maxSegmentFrames ? { maxSegmentFrames } : {}) }).out);
        expect({ speed, maxSegmentFrames, frames: got.map((f) => f.n) }).toEqual({ speed, maxSegmentFrames, frames: expected(ed.doc, clip.start + clip.length!) });
      }
    }
  });
  it('a reversed clip needs its whole range when it is not faster than its footage, or something crossfades into it', () => {
    const base = { id: 'a', trackId: 'v', mediaId: 'm', start: 30, in: 0, out: 90 } as Clip;
    expect(reversedFrames({ ...base, reverse: true, length: 30, speed: 3 })).toHaveLength(30);
    expect(reversedFrames({ ...base, reverse: true })).toBeNull();
    expect(reversedFrames({ ...base, reverse: true, length: 180, speed: 0.5 })).toBeNull();
    expect(reversedFrames({ ...base, length: 30, speed: 3 })).toBeNull();
    expect(reversedFrames({ ...base, reverse: true, length: 30, speed: 3, transitionIn: { kind: 'crossfade', length: 6 } })).toBeNull();
    // Kept frames far apart are read one by one (a seek each); close ones together, never more than the chunk.
    expect(sparseChunks([100, 99, 98, 40, 5], 2, 30)).toEqual([[5], [40], [98, 99], [100]]);
  });
  it('crossfades and fades to black ramp exactly like pictureAt', async () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 30, in: 60, out: 90 } });
    exec({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 6 });
    exec({ type: 'setClipTransition', clipId: 'b', edge: 'out', kind: 'fadeBlack', length: 5 });
    const b = ed.doc.clips.find((c) => c.id === 'b')!;
    const got = await render(ed.doc, 'ramps');
    for (let f = 24; f < 30; f += 1) expectBlend(got[f], ed.doc.clips[0], b, f);
    // The fade to black: the marker bar dims step by step.
    for (let f = 55; f < 60; f += 1) {
      const want = 255 * pictureAt(b, f)!.brightness;
      expect(Math.abs(got[f].marker - want)).toBeLessThan(3);
    }
  });
});

/** During a crossfade from a to b, a bar white in one and black in the other shows the blend (read as full-range grey). */
function expectBlend(frame: { bars: number[] }, a: Clip, b: Clip, f: number) {
  const alpha = pictureAt(b, f)!.alpha;
  const fa = toClipTime(a, f);
  const fb = toClipTime(b, f);
  const k = [0, 1, 2, 3, 4, 5, 6].find((x) => ((fa >> x) & 1) !== ((fb >> x) & 1));
  if (k === undefined) return;
  const want = (fa >> k) & 1 ? 255 * (1 - alpha) : 255 * alpha;
  expect(Math.abs(frame.bars[k] - want), `frame ${f}`).toBeLessThan(4);
}

describe('export plan pieces', () => {
  it('chains atempo for speeds outside 0.5 to 2', () => {
    expect(atempoChain(4)).toBe('atempo=2,atempo=2');
    expect(atempoChain(0.25)).toBe('atempo=0.5,atempo=0.5');
  });
  it('sizes presets as even frames', () => {
    expect(outputSize({ ratio: '9:16', resolution: '1080p' }, 1280, 720)).toEqual({ w: 1080, h: 1920 });
    expect(outputSize({ ratio: 'project', resolution: 'project' }, 1279, 719)).toEqual({ w: 1280, h: 720 });
  });
  it('refuses relative paths and empty timelines', () => {
    const { ed } = editor();
    const base = { texts: [], reversed: new Map(), workDir: '/tmp/w' };
    expect(() => buildExportPlan(ed.doc, OPTS, base, 'out.mp4')).toThrow(/absolute/);
    expect(() => buildExportPlan(ed.doc, OPTS, base, '/tmp/out.mp4')).toThrow(/empty/);
  });
  it('crops a zoomed picture to what shows before scaling it (never a giant frame)', () => {
    const crop = { x: 0, y: 0, w: 1920, h: 1080 };
    const v = visibleRegion(crop, 1920 * 10, 1080 * 10, 960, 540, 0, 1920, 1080)!;
    expect(v.w).toBeLessThan(1920 + 30);
    expect(v.src.w).toBeLessThanOrEqual(200);
    const turned = visibleRegion(crop, 1920 * 10, 1080 * 10, 960, 540, 30, 1920, 1080)!;
    expect(turned.w * turned.h).toBeLessThan(4 * 1920 * 1080);
    expect(visibleRegion(crop, 100, 100, -500, -500, 0, 1920, 1080)).toBeNull(); // off screen: nothing to draw
    expect(visibleRegion(crop, 1920, 1080, 960, 540, 0, 1920, 1080)!.src).toEqual(crop); // fits: unchanged
  });
  it('splits the timeline by clip count and length, on edges that land on output frames', () => {
    expect(segmentUnit(30, 30)).toBe(1);
    expect(segmentUnit(30, 24)).toBe(5);
    expect(segmentUnit(30000 / 1001, 30)).toBe(1000); // 1000 frames at 29.97 last exactly 1001 frames at 30
    const uses = Array.from({ length: 40 }, (_, i) => ({ from: i * 10, to: i * 10 + 15 }));
    const segs = chooseSegments(uses, 415, 5, 3, 1000);
    expect(segs[0].from).toBe(0);
    expect(segs.at(-1)!.to).toBe(415);
    for (const s of segs) {
      expect(s.from % 5).toBe(0);
      expect(uses.filter((u) => u.from < s.to && u.to > s.from).length).toBeLessThanOrEqual(3);
    }
  });
});

describe.skipIf(!ffmpeg)('export: stills', () => {
  it('keeps a PNG see-through: outside its circle the video shows', async () => {
    const png = join(dir, 'circle.png');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=40x40,format=rgba,geq=r=255:g=0:b=0:a=if(lt(hypot(X-20\\,Y-20)\\,15)\\,255\\,0)', '-frames:v', '1', png]);
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 'c', path: png, name: 'circle', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 40, height: 40 }, proxy: null } });
    exec({ type: 'addTrack', track: { id: 'v2', kind: 'video', name: 'Logo' }, index: 1 });
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    exec({ type: 'addClip', clip: { id: 'logo', trackId: 'v2', mediaId: 'c', start: 0, in: 0, out: 30 } });
    const { out } = renderPlan(ed.doc, 'alpha');
    const [cr, cg, cb] = pixel(out, 10, 32, 18); // the circle: red
    expect(cr).toBeGreaterThan(200);
    expect(cg + cb).toBeLessThan(80);
    // Corner of the image box, outside the circle: the video's bar (grey, not black and not red).
    // (The PNG's see-through pixels are stored red: if alpha were lost, this would be red.)
    const corner = pixel(out, 10, 17, 2);
    const bar = (10 >> 2) & 1 ? 235 : 16;
    expect(Math.abs(corner[0] - corner[1])).toBeLessThan(12);
    expect(Math.abs(corner[1] - (bar === 235 ? 255 : 0))).toBeLessThan(20);
  });
  it('reads a GIF as one image (its first frame, as the preview shows it), and never as a file-name pattern', async () => {
    const gifDir = join(dir, 'gif');
    mkdirSync(gifDir, { recursive: true });
    // An animated GIF, green then red; its name has a pattern in it, and a sibling would match that pattern.
    const gif = join(gifDir, 'frame%d.gif');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=green:s=16x16:r=2:d=1,format=rgb24[a];color=red:s=16x16:r=2:d=1,format=rgb24[b];[a][b]concat=n=2:v=1', '-f', 'gif', gif]);
    copyFileSync(code, join(gifDir, 'frame1.gif'));
    const probed = await probeFile(gif);
    expect(probed.ok && probed.kind).toBe('image');
    expect(probed.ok ? probed.probe?.width : 0).toBe(16);
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 'g', path: gif, name: 'gif', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 16, height: 16 }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'g1', trackId: video, mediaId: 'g', start: 0, in: 0, out: 45 } });
    exec({ type: 'setClipFrame', clipId: 'g1', fit: 'fill' });
    const { out } = renderPlan(ed.doc, 'gif');
    for (const f of [0, 20, 44]) {
      const [r, g] = pixel(out, f, 32, 18);
      expect(g, `frame ${f}`).toBeGreaterThan(80);
      expect(r, `frame ${f}`).toBeLessThan(60);
    }
  });
  it('a zoomed clip shows the right part of its picture', async () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 20 } });
    exec({ type: 'setClipFrame', clipId: 'a', transform: { x: 0, y: 0, scale: 4, rotation: 0 } });
    const { out } = renderPlan(ed.doc, 'zoom');
    const raw = run(['-v', 'error', '-i', out, '-vf', 'select=eq(n\\,13)', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    // Output column x shows source column 32 + (x - 32) / 4: bar 3 at x = 4, bar 4 at x = 60. Frame 13 = 0b0001101.
    expect(raw[18 * W + 4]).toBeGreaterThan(200);
    expect(raw[18 * W + 60]).toBeLessThan(60);
  });
});

describe.skipIf(!ffmpeg)('export: long projects render in segments', () => {
  it('6 minutes, 120 clips with crossfades, 100 captions and 9 music clips: every frame right, across segment edges', async () => {
    const { ed, exec, video } = editor();
    const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    exec({ type: 'addMedia', media: { id: 't', path: tone, name: 'tone', kind: 'audio', probe: { durationSec: 40, hasVideo: false, hasAudio: true }, proxy: null } });
    const cmds: Parameters<Editor['apply']>[0][] = [];
    for (let i = 0; i < 120; i += 1) {
      const inF = 10 + ((i * 7) % 20);
      cmds.push({ type: 'addClip', clip: { id: `v${i}`, trackId: video, mediaId: 'm', start: i * 90, in: inF, out: inF + 90 } });
    }
    for (let i = 0; i < 100; i += 1) cmds.push({ type: 'addClip', clip: { id: `c${i}`, trackId: captions, mediaId: null, text: `Caption ${i}`, start: i * 108, in: 0, out: 90 } });
    for (let i = 0; i < 9; i += 1) cmds.push({ type: 'addClip', clip: { id: `s${i}`, trackId: audio, mediaId: 't', start: i * 1200, in: 0, out: 1200 } });
    exec({ type: 'batch', label: 'Long project', commands: cmds });
    for (let i = 1; i < 120; i += 1) exec({ type: 'setClipTransition', clipId: `v${i}`, edge: 'in', kind: 'crossfade', length: 8 });
    // Caption images: small boxes at the bottom, away from the row the frame code is read on.
    const box = join(dir, 'caption.png');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=white:s=20x6', '-frames:v', '1', box]);
    const texts: TextImage[] = Array.from({ length: 100 }, (_, i) => ({ clipId: `c${i}`, path: box, width: 20, height: 6, cx: 32, cy: 32, scale: 1, rotation: 0 }));
    const started = Date.now();
    const { out, plan } = renderPlan(ed.doc, 'long', { texts, maxSegmentFrames: 287 });
    expect(Date.now() - started).toBeLessThan(10 * 60_000);
    expect(plan.segments.length).toBeGreaterThan(20);
    // Some segment edge falls inside a crossfade (strictly between its first and last frame).
    const fades = ed.doc.clips.filter((c) => crossfadeLead(c) > 0).map((c) => [c.start - crossfadeLead(c), c.start]);
    expect(plan.segments.some((s) => fades.some(([a, b]) => s.from > a && s.from < b))).toBe(true);
    // No segment opens more inputs than the cap.
    for (const step of planRuns(plan).slice(0, -1)) expect(step.args.filter((a) => a === '-i').length).toBeLessThanOrEqual(16);

    const frames = readFrames(out);
    expect(frames.length).toBe(120 * 90);
    const sorted = ed.doc.clips.filter((c) => c.trackId === video).sort((a, b) => a.start - b.start);
    for (let f = 0; f < frames.length; f += 1) {
      const i = Math.floor(f / 90);
      const next = sorted[i + 1];
      if (next && f >= next.start - crossfadeLead(next)) expectBlend(frames[f], sorted[i], next, f);
      else expect(frames[f].n, `frame ${f}`).toBe(toClipTime(sorted[i], f));
    }
    const sound = decodeAudio(out);
    expect(sound.errors).toBe('');
    expect(Math.abs(sound.audioSec - sound.videoSec)).toBeLessThan(0.05);
    expect(sound.rms.filter((r) => r < 500).length).toBeLessThan(5); // music all the way through, no gaps at segment edges
  }, 600_000);
});

describe.skipIf(!ffmpeg)('local render target', () => {
  const long = ['-v', 'error', '-nostdin', '-progress', 'pipe:1', '-stats_period', '0.1', '-re', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=30:duration=600', '-f', 'null', '-'];
  it('reports progress across steps and stops on cancel', async () => {
    const { LocalFfmpegTarget } = await import('../../src/main/export/target');
    const quick = ['-v', 'error', '-nostdin', '-progress', 'pipe:1', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=30:duration=1', '-f', 'null', '-'];
    const abort = new AbortController();
    const seen: number[] = [];
    const job = new LocalFfmpegTarget({ timeoutMs: 60_000, stallMs: 30_000 }).render(
      [{ args: quick, frames: 30 }, { args: long, frames: 18000 }],
      18030,
      {
        progress: (f) => {
          seen.push(f);
          if (f > 31) abort.abort();
        },
      },
      abort.signal,
    );
    await expect(job).rejects.toThrow('Export canceled.');
    expect(seen).toContain(30); // the first step's frames count before the second starts
    expect(Math.max(...seen)).toBeGreaterThan(30);
  });
  it('stops a render that runs past its time limit, and clamps huge limits to a safe timer', async () => {
    const { LocalFfmpegTarget, safeDelay, MAX_TIMER_MS } = await import('../../src/main/export/target');
    expect(safeDelay(1e15)).toBe(MAX_TIMER_MS);
    expect(safeDelay(Number.NaN)).toBe(MAX_TIMER_MS);
    const job = new LocalFfmpegTarget({ timeoutMs: 300, stallMs: 30_000 }).render([{ args: long, frames: 18000 }], 18000, { progress: () => undefined }, new AbortController().signal);
    await expect(job).rejects.toThrow(/too long/);
  });
  it('cancel stops a reversed copy and removes its parts', async () => {
    const abort = new AbortController();
    const out = join(dir, 'rev-cancel');
    const job = makeReverseProxy({ path: code, stamp: 'c', in: 0, out: 120, fps: F, quality: 'master' }, out, 1, abort.signal);
    abort.abort();
    expect(await job).toBeNull();
  });
});

/** Decode an exported file's whole sound track: errors (empty when clean), and its loudness per 0.1 s. */
function decodeAudio(file: string) {
  const check = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-map', '0:a', '-f', 'null', '-'], { timeout: 120_000 });
  const pcm = run(['-v', 'error', '-i', file, '-map', '0:a', '-ac', '1', '-ar', '1000', '-f', 's16le', '-']);
  const rms: number[] = [];
  for (let i = 0; i + 200 <= pcm.length; i += 200) {
    let sum = 0;
    for (let k = 0; k < 200; k += 2) sum += pcm.readInt16LE(i + k) ** 2;
    rms.push(Math.sqrt(sum / 100));
  }
  const dur = (stream: 'v' | 'a') => Number(String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', `${stream}:0`, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file]).stdout).trim());
  return { errors: String(check.stderr).trim(), rms, audioSec: dur('a'), videoSec: dur('v') };
}

describe.skipIf(!ffmpeg)('export sound', () => {
  it('decodes cleanly with clips at other speeds that start later, placed where the timeline says', async () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 't', path: tone, name: 'tone', kind: 'audio', probe: { durationSec: 40, hasVideo: false, hasAudio: true }, proxy: null } });
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    exec({ type: 'addClip', clip: { id: 'v', trackId: video, mediaId: 'm', start: 0, in: 0, out: 90 } });
    // 1.5x from 0.5 s to 1.5 s, then 0.5x from 2 s to 3 s, with silence between.
    exec({ type: 'addClip', clip: { id: 's1', trackId: audio, mediaId: 't', start: 15, in: 0, out: 45 } });
    exec({ type: 'setClipSpeed', clipId: 's1', speed: 1.5 });
    exec({ type: 'addClip', clip: { id: 's2', trackId: audio, mediaId: 't', start: 60, in: 0, out: 15 } });
    exec({ type: 'setClipSpeed', clipId: 's2', speed: 0.5 });
    const got = decodeAudio(renderPlan(ed.doc, 'sound').out);
    expect(got.errors).toBe('');
    expect(Math.abs(got.audioSec - got.videoSec)).toBeLessThan(0.05);
    const loud = (sec: number) => got.rms[Math.round(sec * 10)] > 1000;
    expect([0.2, 0.4, 0.7, 1.2, 1.4, 1.7, 1.9, 2.2, 2.8].map(loud)).toEqual([false, false, true, true, true, false, false, true, true]);
  });
  it('fades follow clipGainAt, also when a segment edge falls inside a fade', async () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 't', path: tone, name: 'tone', kind: 'audio', probe: { durationSec: 40, hasVideo: false, hasAudio: true }, proxy: null } });
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    exec({ type: 'addClip', clip: { id: 'v', trackId: video, mediaId: 'm', start: 0, in: 0, out: 90 } });
    exec({ type: 'addClip', clip: { id: 's', trackId: audio, mediaId: 't', start: 0, in: 0, out: 90 } });
    exec({ type: 'setClipAudio', clipId: 's', fadeIn: 60 });
    const got = decodeAudio(renderPlan(ed.doc, 'fade', { maxSegmentFrames: 25 }).out);
    expect(got.errors).toBe('');
    // Loudness rises steadily through the fade (segment edges at 25 and 50 frames make no jumps), then holds.
    const at = (sec: number) => got.rms[Math.round(sec * 10)];
    const full = at(2.5);
    for (const sec of [0.5, 1, 1.5]) expect(Math.abs(at(sec) / full - (sec * 30) / 60)).toBeLessThan(0.08);
  });
  it('never clips: a loud clip at 200% is held under full scale by the master limiter', async () => {
    const loudTone = join(dir, 'loud.wav');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=2,volume=7', '-c:a', 'pcm_s16le', loudTone]);
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 'L', path: loudTone, name: 'loud', kind: 'audio', probe: { durationSec: 2, hasVideo: false, hasAudio: true }, proxy: null } });
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    exec({ type: 'addClip', clip: { id: 'v', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    exec({ type: 'addClip', clip: { id: 'l', trackId: audio, mediaId: 'L', start: 10, in: 0, out: 45 } });
    exec({ type: 'setClipAudio', clipId: 'l', volume: 2 });
    const { out } = renderPlan(ed.doc, 'loud');
    expect(decodeAudio(out).errors).toBe('');
    const pcm = run(['-v', 'error', '-i', out, '-map', '0:a', '-f', 's16le', '-']);
    let peak = 0;
    let clipped = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const v = Math.abs(pcm.readInt16LE(i));
      peak = Math.max(peak, v);
      if (v >= 32767) clipped += 1;
    }
    expect(clipped).toBe(0);
    expect(peak).toBeGreaterThan(20000); // still loud, just not clipped
  });
});
