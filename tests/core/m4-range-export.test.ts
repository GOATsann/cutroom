import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, clipEnd, clipGainAt, clipOpacityAt, coversFrame, lookAt, pictureAt, toClipTime, type Author, type Clip, type Doc, type MediaItem } from '../../src/core';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, type ExportOptions, planRuns } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { usedParts } from '../../src/main/machines/jobs';

/**
 * Edits on part of a clip are exported frame for frame where the core says they
 * apply (the preview uses the same core functions: lookAt, clipOpacityAt, clipGainAt).
 * A "frame code" clip shows its frame number in seven black-or-white bars plus an always-white
 * marker bar; a darkening look on frames A to B shows as a dark marker on exactly those frames.
 * A tone with a volume part is measured frame by frame.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const W = 64;
const H = 36;
const F = 30;
const OPTS: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
const DARK = { exposure: -1, contrast: 1, saturation: 1, temperature: 0 };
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
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m4-export-'));
  code = join(dir, 'code.mp4');
  const lum = `if(lt(X,56),if(mod(floor(N/pow(2,floor(X/8))),2),235,16),235)`;
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${F}:d=4,format=yuv420p,geq=lum='${lum}':cb=128:cr=128`, '-c:v', 'libx264', '-qp', '0', '-g', '15', '-pix_fmt', 'yuv420p', code]);
  tone = join(dir, 'tone.wav');
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10', '-c:a', 'pcm_s16le', tone]);
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function editor() {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: F } });
  const m: MediaItem = { id: 'm', path: code, name: 'code', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null };
  exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  return { ed, exec, video, audio };
}

function renderPlan(doc: Doc, name: string) {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `${name}.mp4`);
  const plan = buildExportPlan(doc, OPTS, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  for (const step of planRuns(plan)) {
    for (const f of step.files) writeFileSync(f.path, f.content);
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (crf >= 0) args.splice(crf, 2, '-qp', '0');
    run(args, 300_000);
  }
  return { out, plan };
}

/** Each frame: the frame number it shows (bars read against half the marker, so a darker frame still reads) and the marker's brightness. */
function readFrames(file: string) {
  const raw = run(['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  const frames: { n: number | null; marker: number }[] = [];
  for (let off = 0; off + W * H <= raw.length; off += W * H) {
    const at = (x: number) => raw[off + (H >> 1) * W + x];
    const marker = at(7 * 8 + 4);
    let n = 0;
    for (let b = 0; b < 7; b += 1) if (at(b * 8 + 4) > Math.max(40, marker / 2)) n |= 1 << b;
    frames.push({ n: marker > 40 ? n : null, marker });
  }
  return frames;
}

/** What the core says about frame f: the source frame shown, and whether the dark look or a see-through part is on. */
function core(doc: Doc, f: number): { n: number | null; dark: boolean; opacity: number } {
  const c = doc.clips.find((x) => x.trackId === doc.tracks.find((t) => t.kind === 'video')!.id && f >= x.start && f < clipEnd(x));
  if (!c) return { n: null, dark: false, opacity: 1 };
  return { n: toClipTime(c, f), dark: lookAt(c, f) !== null, opacity: clipOpacityAt(c, f) };
}

describe.skipIf(!ffmpeg)('export of edits on part of a clip: frame for frame', () => {
  it('a look on frames A to B of one clip: exactly those frames change', () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 4, in: 10, out: 70 } });
    exec({ type: 'setRangeEdit', id: 'r', edit: 'look', value: { adjust: DARK }, parts: [{ clipId: 'a', start: 21, end: 37 }] });
    const got = readFrames(renderPlan(ed.doc, 'one').out);
    expect(got.length).toBe(64);
    for (let f = 0; f < got.length; f += 1) {
      const want = core(ed.doc, f);
      expect(got[f].n, `frame ${f}`).toBe(want.n);
      if (want.n === null) continue;
      expect(got[f].marker > 180 ? 'light' : got[f].marker > 90 ? 'dark' : 'black', `frame ${f} marker ${got[f].marker}`).toBe(want.dark ? 'dark' : 'light');
    }
    // The dark frames are exactly 21 to 36.
    expect(got.flatMap((x, f) => (x.marker <= 180 && x.n !== null ? [f] : []))).toEqual(Array.from({ length: 16 }, (_, i) => 21 + i));
  }, 120_000);

  it('a clip where nothing moves for seconds: a cut inside the still stretch shows the picture that was there', () => {
    // A screen recording: pictures 0 to 29 in the first second, no new one until 10 s, then 30 to 59.
    const still = join(dir, 'still.mp4');
    run(['-v', 'error', '-y', '-i', code, '-frames:v', '60', '-vf', "setpts='if(lt(N,30),N/30,10+(N-30)/30)/TB'", '-fps_mode', 'vfr', '-video_track_timescale', '30000', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', still]);
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 's', path: still, name: 'still', kind: 'video', probe: { durationSec: 11, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null } });
    // All inside the stretch; across its end (frame 300); at 2x; held.
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 's', start: 0, in: 150, out: 170 } });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 's', start: 20, in: 290, out: 310 } });
    exec({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 's', start: 40, in: 280, out: 320 } });
    exec({ type: 'setClipSpeed', clipId: 'c', speed: 2, ripple: false });
    const shown = (n: number) => (n < 30 ? n : n < 300 ? 29 : n - 270);
    const { out, plan } = renderPlan(ed.doc, 'still-out');
    const got = readFrames(out);
    expect(got.map((x) => x.n)).toEqual(Array.from({ length: 60 }, (_, f) => shown(core(ed.doc, f).n!)));
    // A render machine still gets only the used part, not the whole file.
    const part = usedParts(planRuns(plan), (p) => p === still).get(still)!;
    expect(part.from).toBe(4);
    expect(part.to).toBeCloseTo(322 / 30, 1);
  }, 120_000);

  it('across a cut (normal speed, then 2x) and a see-through part: every frame as the core says', () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 30, in: 40, out: 100 } });
    exec({ type: 'setClipSpeed', clipId: 'b', speed: 2, ripple: false });
    exec({ type: 'setRangeEdit', id: 'x', edit: 'look', value: { adjust: DARK }, parts: ['a', 'b'].map((clipId) => ({ clipId, start: 20, end: 45 })) });
    exec({ type: 'setRangeEdit', id: 'o', edit: 'opacity', value: { opacity: 0.5 }, parts: [{ clipId: 'b', start: 50, end: 55 }] });
    const b = ed.doc.clips.find((c) => c.id === 'b') as Clip;
    // The piece on b sits on its source frames (2x: timeline 30-45 shows source 40-70).
    expect(b.rangeEdits!.find((r) => r.id === "x")).toMatchObject({ from: 40, to: 70 });
    const got = readFrames(renderPlan(ed.doc, 'across').out);
    expect(got.length).toBe(60);
    for (let f = 0; f < got.length; f += 1) {
      const want = core(ed.doc, f);
      expect(got[f].n, `frame ${f}`).toBe(want.n);
      const shade = got[f].marker > 180 ? 'light' : got[f].marker > 90 ? 'half' : 'dark';
      // Full white, darkened (about half), or half see-through over black (about half too).
      expect(shade, `frame ${f} marker ${got[f].marker}`).toBe(want.dark || want.opacity < 1 ? 'half' : 'light');
      expect(coversFrame(b, b.rangeEdits!.find((r) => r.id === 'o')!, f)).toBe(f >= 50 && f < 55);
    }
  }, 120_000);

  it('volume on part of a sound clip: silent from frame A to B, half from C to D, frame for frame', () => {
    const { ed, exec, audio } = editor();
    const t: MediaItem = { id: 't', path: tone, name: 'tone', kind: 'audio', probe: { durationSec: 10, hasVideo: false, hasAudio: true }, proxy: null };
    exec({ type: 'addMedia', media: t });
    exec({ type: 'addClip', clip: { id: 's', trackId: audio, mediaId: 't', start: 0, in: 15, out: 105 } });
    exec({ type: 'setRangeEdit', id: 'q', edit: 'volume', value: { volume: 0 }, parts: [{ clipId: 's', start: 20, end: 40 }] });
    exec({ type: 'setRangeEdit', id: 'h', edit: 'volume', value: { volume: 0.5 }, parts: [{ clipId: 's', start: 60, end: 75 }] });
    const { out } = renderPlan(ed.doc, 'tone');
    const pcm = run(['-v', 'error', '-i', out, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
    const samples = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
    const per = 48000 / F;
    const s = ed.doc.clips[0];
    const full = rms(samples, 5 * per + per / 4, 5 * per + (3 * per) / 4);
    expect(full).toBeGreaterThan(0.05);
    for (let f = 0; f < 90; f += 1) {
      // The middle half of each frame (the limiter and the 64-sample gain steps stay clear of it).
      const level = rms(samples, f * per + per / 4, f * per + (3 * per) / 4) / full;
      const want = clipGainAt(s, f);
      expect(level, `frame ${f}`).toBeCloseTo(want, 1);
    }
  }, 120_000);
});

function rms(x: Float32Array, a: number, b: number): number {
  let sum = 0;
  let n = 0;
  for (let i = Math.floor(a); i < Math.floor(b) && i < x.length; i += 1) {
    sum += x[i] * x[i];
    n += 1;
  }
  return Math.sqrt(sum / Math.max(1, n));
}

describe.skipIf(!ffmpeg)('any allowed look exports, and the export follows the same rules as the preview', () => {
  /** A grey ramp: column x is grey 16 + x * 219 / 63 (limited range), so every column checks one input level. */
  function ramp(): string {
    const file = join(dir, 'ramp.mp4');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${F}:d=2,format=yuv444p,geq=lum='16+X*219/63':cb=128:cr=128`, '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', file]);
    return file;
  }
  /** One row of grey values (0 to 255) of a frame. */
  function row(file: string, f: number): number[] {
    const raw = run(['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${f})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    return Array.from({ length: W }, (_, x) => raw[((H >> 1) * W + x) * 3]);
  }

  it('stacked looks past ffmpeg gain limits (vivid on vivid, strong exposure parts) export exactly as the core computes them', () => {
    const file = ramp();
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 'r', path: file, name: 'ramp', kind: 'video', probe: { durationSec: 2, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'r', start: 0, in: 0, out: 40 } });
    exec({ type: 'setClipAdjust', clipId: 'a', filter: 'vivid' });
    exec({ type: 'setRangeEdit', id: 'v2', edit: 'look', value: { filter: 'vivid' }, parts: [{ clipId: 'a', start: 5, end: 12 }] });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'r', start: 40, in: 0, out: 40 } });
    exec({ type: 'setClipAdjust', clipId: 'b', adjust: { exposure: 1.5, contrast: 1, saturation: 1, temperature: 0 } });
    exec({ type: 'setRangeEdit', id: 'hot', edit: 'look', value: { adjust: { exposure: 2, contrast: 2, saturation: 2, temperature: 0 } }, parts: [{ clipId: 'b', start: 50, end: 60 }] });
    exec({ type: 'setRangeEdit', id: 'cold', edit: 'look', value: { adjust: { exposure: -2, contrast: 0.5, saturation: 0, temperature: 0 } }, parts: [{ clipId: 'b', start: 65, end: 75 }] });
    const { out } = renderPlan(ed.doc, 'stacked');
    const source = row(file, 0);
    for (const f of [2, 8, 45, 55, 70]) {
      const c = ed.doc.clips.find((x) => f >= x.start && f < clipEnd(x))!;
      const look = lookAt(c, f)!;
      // Grey in, so every channel follows the first row of the matrix: clamp(sum(m) * v + offset), once.
      const want = source.map((v) => Math.round(255 * Math.min(1, Math.max(0, (look.m[0] + look.m[1] + look.m[2]) * (v / 255) + look.offset[0]))));
      const got = row(out, f);
      const worst = Math.max(...got.map((g, x) => Math.abs(g - want[x])));
      expect(worst, `frame ${f}: got ${got.slice(0, 8)} want ${want.slice(0, 8)}`).toBeLessThanOrEqual(3);
    }
  }, 120_000);

  it('a see-through still keeps its see-through parts under a look', () => {
    const png = join(__dirname, '..', 'fixtures', 'circle-alpha-200.png');
    const { ed, exec, video } = editor();
    exec({ type: 'addMedia', media: { id: 'p', path: png, name: 'circle', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 200, height: 200, videoCodec: 'png' }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 's', trackId: video, mediaId: 'p', start: 0, in: 0, out: 10 } });
    exec({ type: 'setRangeEdit', id: 'l', edit: 'look', value: { adjust: { exposure: 0.5, contrast: 1.4, saturation: 1.5, temperature: 0.3 } }, parts: [{ clipId: 's', start: 3, end: 8 }] });
    const { out } = renderPlan(ed.doc, 'alpha');
    const raw = run(['-v', 'error', '-i', out, '-vf', 'select=eq(n\\,5)', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const px = (x: number, y: number) => [0, 1, 2].map((k) => raw[(y * W + x) * 3 + k]);
    // The circle's corner is see-through (black frame behind), its middle red.
    expect(Math.max(...px(W / 2 - 17, 1))).toBeLessThan(30);
    expect(px(W / 2, H / 2)[0]).toBeGreaterThan(150);
  }, 120_000);

  it('a crossfade into a clip whose part starts at its first frame shows that look in the frames before it (preview rule)', () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 30, in: 40, out: 70 } });
    exec({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 8 });
    exec({ type: 'setRangeEdit', id: 'd', edit: 'look', value: { adjust: DARK }, parts: [{ clipId: 'b', start: 30, end: 45 }] });
    const b = ed.doc.clips.find((c) => c.id === 'b')!;
    // The core: frames before the clip's start take its first frame's look.
    expect(lookAt(b, b.start - 3)).toEqual(lookAt(b, b.start));
    const got = readFrames(renderPlan(ed.doc, 'xfade').out);
    const light = got[10].marker;
    const dark = got[b.start + 2].marker;
    expect(dark).toBeLessThan(180);
    for (let f = b.start - 8; f < b.start; f += 1) {
      const alpha = pictureAt(b, f)!.alpha;
      const want = light * (1 - alpha) + dark * alpha;
      expect(Math.abs(got[f].marker - want), `frame ${f}`).toBeLessThan(8);
    }
  }, 120_000);

  it('200 clips with 64 parts each plan quickly with one input per clip, and too many clips at once are refused plainly', () => {
    const { ed } = editor();
    const doc = structuredClone(ed.doc);
    const video = doc.tracks.find((t) => t.kind === 'video')!.id;
    doc.media[0].probe.durationSec = 600;
    for (let i = 0; i < 200; i += 1) {
      const rangeEdits = Array.from({ length: 64 }, (_, k) => ({ id: `s${k}`, edit: 'opacity' as const, from: 2 * k + 1, to: 2 * k + 2, opacity: 0.5, by: USER }));
      doc.clips.push({ id: `c${i}`, trackId: video, mediaId: 'm', start: i * 130, in: 0, out: 130, editedBy: USER, rangeEdits } as Clip);
    }
    const t0 = performance.now();
    const plan = buildExportPlan(doc, OPTS, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir: join(dir, 'big') }, join(dir, 'big.mp4'));
    expect(performance.now() - t0).toBeLessThan(3000);
    const inputs = planRuns(plan).map((st) => st.args.filter((a) => a === '-i').length);
    expect(Math.max(...inputs)).toBeLessThanOrEqual(16);
    // 70 clips at the same moment on 70 tracks: more than one ffmpeg run may open.
    const crowd = structuredClone(ed.doc);
    for (let i = 0; i < 70; i += 1) {
      crowd.tracks.push({ id: `t${i}`, name: `V${i}`, kind: 'video' });
      crowd.clips.push({ id: `k${i}`, trackId: `t${i}`, mediaId: 'm', start: 0, in: 0, out: 10, editedBy: USER } as Clip);
    }
    expect(() => buildExportPlan(crowd, OPTS, { texts: [], reversed: new Map(), workDir: join(dir, 'crowd') }, join(dir, 'crowd.mp4'))).toThrow(/^Too many clips play at the same moment \(70\)\. Move some to a later time or remove a few\.$/);
  });
});

describe.skipIf(!ffmpeg)('64 maximum looks stacked on one clip export with a bounded number of filters', () => {
  it('nested maximum looks: one stage per stretch plus at most 16 shared ones; it renders', () => {
    const { ed, exec, video } = editor();
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 110 } });
    const max = { exposure: 2, contrast: 2, saturation: 2, temperature: 1 };
    exec({ type: 'batch', label: 'nested', commands: Array.from({ length: 54 }, (_, i) => ({ type: 'setRangeEdit' as const, id: `n${i}`, edit: 'look' as const, value: { adjust: max }, parts: [{ clipId: 'a', start: i, end: 110 - i }] })) });
    exec({ type: 'setClipAdjust', clipId: 'a', adjust: max });
    const { out, plan } = renderPlan(ed.doc, 'maxlooks');
    const graph = planRuns(plan).flatMap((r) => r.files).filter((f) => f.path.endsWith('.graph')).map((f) => f.content).join('\n');
    const mixers = (graph.match(/colorchannelmixer/g) ?? []).length;
    // 109 stretches at most, plus 16 doublings, plus the opacity mixers (none here).
    expect(mixers).toBeLessThanOrEqual(110 + 16);
    expect(readFrames(out).length).toBe(110);
  }, 180_000);
});
