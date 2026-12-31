import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, clipEnd, clipGainAt, clipLength, frameMiddleSeconds, presetCurve, speedAt, toClipTime, type Author, type Clip, type Doc, type MediaItem, type SpeedCurve } from '../../src/core';
import { findTool, probeFile } from '../../src/main/ffprobe';
import { buildExportPlan, type ExportOptions, planRuns } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { curvePicture, indexTree, soundSteps } from '../../src/main/export/curve';
import { makeRetimeProxy, retimeGraph, retimeProxyName, type RetimeRequest } from '../../src/main/retimeProxy';
import { needsRetimeCopy, retimeKey, retimeOffset, retimeShape, retimeSoundPath, retimeTiming } from '../../src/shared/retime';
import { TaskRegistry } from '../../src/main/tasks';
import { TaskHooks } from '../../src/main/taskHooks';

/**
 * The export of fast clips (up to 100x) and speed curves shows, on every frame, the frame the
 * preview shows (core toClipTime: the same frame-number check as tests/core/m41-export-frames.test.ts), and a curved clip's
 * sound is exactly as long as the clip, silent where the curve is above 4x.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const W = 96;
const H = 32;
const BITS = 11;
const SECONDS = 14;
const FPS = 30;
let dir = '';
let jobs = 0;

function run(args: string[], timeout = 180_000) {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-800)}`);
  return r.stdout as Buffer;
}

let footage = '';
/** SECONDS of 30 fps footage whose frame k shows k as 11 bars, with a steady tone. */
function codeFile(): string {
  if (footage) return footage;
  footage = join(dir, 'code.mp4');
  const lum = `if(lt(X,${BITS * 8}),if(mod(floor(N/pow(2,floor(X/8))),2),235,16),235)`;
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${FPS}:d=${SECONDS},format=yuv420p,geq=lum='${lum}':cb=128:cr=128`, '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${SECONDS}`, '-c:v', 'libx264', '-qp', '0', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', footage]);
  return footage;
}

beforeAll(() => {
  if (ffmpeg) dir = mkdtempSync(join(tmpdir(), 'cutroom-r1-speed-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function renderPlan(doc: Doc) {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `out-${jobs}.mp4`);
  const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: FPS, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
  const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  for (const step of planRuns(plan)) {
    for (const f of step.files) writeFileSync(f.path, f.content);
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (crf >= 0) args.splice(crf, 2, '-qp', '0');
    run(args, 300_000);
  }
  return out;
}

/** Each exported frame's barcode (null where the frame is black: a gap). */
function readCodes(file: string): (number | null)[] {
  const raw = run(['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  const out: (number | null)[] = [];
  for (let off = 0; off + W * H <= raw.length; off += W * H) {
    const at = (x: number) => raw[off + (H >> 1) * W + x];
    const marker = at(BITS * 8 + 4);
    let n = 0;
    for (let b = 0; b < BITS; b += 1) if (at(b * 8 + 4) > Math.max(40, marker / 2)) n |= 1 << b;
    out.push(marker > 40 ? n : null);
  }
  return out;
}

/** The exported sound as mono floats at 48 kHz. */
function readSound(file: string): Float32Array {
  const raw = run(['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
}

/** One clip of the footage from source [inF, outF) at the start of the timeline, with a speed or a curve. */
function project(inF: number, outF: number, timing: { speed?: number; curve?: SpeedCurve }, audio = false) {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: FPS } });
  const m: MediaItem = { id: 'm', path: codeFile(), name: 'code', kind: 'video', probe: { durationSec: SECONDS, hasVideo: true, hasAudio: audio, width: W, height: H, fps: FPS }, proxy: null };
  exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: inF, out: outF } });
  if (timing.speed !== undefined) exec({ type: 'setClipSpeed', clipId: 'a', speed: timing.speed, ripple: true });
  if (timing.curve) exec({ type: 'setSpeedCurve', clipId: 'a', curve: timing.curve, ripple: true });
  return ed.doc;
}

/** The file frame the preview shows at timeline frame f (null in a gap). */
function previewFrame(doc: Doc, f: number): number | null {
  const c = doc.clips.find((x) => f >= x.start && f < clipEnd(x));
  if (!c) return null;
  return Math.floor(frameMiddleSeconds(toClipTime(c, f), doc.settings.fps) * FPS + 1e-9);
}

function sameFrames(doc: Doc) {
  const got = readCodes(renderPlan(doc));
  const total = Math.max(...doc.clips.map(clipEnd));
  expect(got.length).toBe(total);
  const wrong: string[] = [];
  for (let f = 0; f < total; f += 1) {
    const want = previewFrame(doc, f);
    if (got[f] !== want) wrong.push(`timeline ${f}: export ${got[f]}, preview ${want}`);
  }
  expect(wrong.slice(0, 10)).toEqual([]);
}

describe('the export expression of a speed curve (no ffmpeg)', () => {
  it('indexTree gives the value of every index', () => {
    const values = [0, 1, 2, 3, 7, 7, 7, 9, 10, 30, 31, 32, 2];
    const expr = indexTree(values, 5, 'n').replace(/\\,/g, ',');
    const evalAt = (n: number): number => {
      // A tiny reader for if(lt(n,a),x,y), n+c and numbers.
      const read = (s: string): number => {
        if (s.startsWith('if(lt(n,')) {
          let depth = 0;
          const parts: string[] = [];
          let cur = '';
          const body = s.slice(3, -1);
          for (const ch of body) {
            if (ch === '(') depth += 1;
            if (ch === ')') depth -= 1;
            if (ch === ',' && depth === 0) {
              parts.push(cur);
              cur = '';
            } else cur += ch;
          }
          parts.push(cur);
          const a = Number(parts[0].slice('lt(n,'.length, -1));
          return n < a ? read(parts[1]) : read(parts[2]);
        }
        if (s === 'n') return n;
        const m = /^\(n([+-]\d+)\)$/.exec(s);
        if (m) return n + Number(m[1]);
        return Number(s);
      };
      return read(expr);
    };
    values.forEach((v, i) => expect(evalAt(5 + i)).toBe(v));
  });

  it('the picture filters keep each source frame shown and stamp it with its first clip frame', () => {
    const curve = presetCurve('hero');
    const doc = project(0, 300, { curve });
    const c = doc.clips[0];
    const p = curvePicture(c, 0, clipLength(c), '30');
    expect(p.from).toBe(0);
    expect(p.to).toBe(toClipTime(c, clipLength(c) - 1) + 1);
    expect(p.filters[0]).toMatch(/^select='/);
    expect(p.filters[1]).toMatch(/^setpts='/);
  });

  it('the sound steps cover the clip exactly: a quarter second where the speed changes, longer where it holds', () => {
    const doc = project(0, 300, { curve: presetCurve('jumpCut') }, true);
    const c = doc.clips[0];
    const steps = soundSteps(c, 0, clipLength(c), FPS);
    expect(steps[0].k0).toBe(0);
    expect(steps[steps.length - 1].k1).toBe(clipLength(c));
    for (let i = 1; i < steps.length; i += 1) {
      expect(steps[i].k0).toBe(steps[i - 1].k1);
      expect(steps[i].d0).toBeCloseTo(steps[i - 1].d1, 9);
    }
    // At most a quarter second, unless the speed holds steady or a slow part needs more to hold 0.2 s of source.
    for (const s of steps) {
      if (s.k1 - s.k0 <= Math.round(0.25 * FPS)) continue;
      const v = Array.from({ length: s.k1 - s.k0 }, (_, i) => speedAt(c, s.k0 + i));
      expect(Math.max(...v) / Math.min(...v) <= 1.0011 || s.d1 - s.d0 < 0.2 * FPS + 10).toBe(true);
    }
    // A steady stretch is one step, with no joins (no seams four times a second).
    const flat = project(0, 300, { curve: { preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 1, speed: 1 }] } }, true).clips[0];
    expect(soundSteps(flat, 0, clipLength(flat), FPS).length).toBe(1);
    expect(steps[steps.length - 1].d1).toBeCloseTo(c.out - c.in, 6);
  });
});

describe.skipIf(!ffmpeg)('the export shows the frame the preview shows', () => {
  it('a 20x time-lapse and 100x', () => {
    sameFrames(project(10, 410, { speed: 20 }));
    sameFrames(project(0, 400, { speed: 100 }));
  });
  it('0.1x', () => {
    sameFrames(project(30, 36, { speed: 0.1 }));
  });
  for (const preset of ['hero', 'bullet', 'jumpCut', 'flashIn', 'montage'] as const) {
    it(`a ${preset} speed curve`, () => {
      sameFrames(project(20, 200, { curve: presetCurve(preset) }));
    });
  }
  it('a custom curve from 0.5x to 30x', () => {
    sameFrames(project(0, 400, { curve: { preset: 'custom', points: [{ at: 0, speed: 0.5 }, { at: 0.5, speed: 30, ease: 'in' }, { at: 1, speed: 2, ease: 'linear' }] } }));
  });

  it("a curved clip's sound lasts exactly as long as the clip, and is silent where the curve is above 4x", () => {
    const doc = project(0, 300, { curve: presetCurve('jumpCut') }, true);
    const c = doc.clips[0];
    const len = clipLength(c);
    const sound = readSound(renderPlan(doc));
    // The file's sound is the timeline's length (to one AAC frame of padding).
    expect(Math.abs(sound.length - Math.round((len / FPS) * 48000))).toBeLessThan(2048);
    const rms = (k: number) => {
      const a = Math.round((k / FPS) * 48000) + 200;
      const b = Math.round(((k + 1) / FPS) * 48000) - 200;
      let s = 0;
      for (let i = a; i < b; i += 1) s += sound[i] * sound[i];
      return Math.sqrt(s / Math.max(1, b - a));
    };
    let loud = 0;
    let quiet = 0;
    // Frames well inside a run of the same gain (atempo and the gain steps blur a frame at each edge).
    for (let k = 3; k < len - 3; k += 1) {
      const g = [k - 2, k - 1, k, k + 1, k + 2].map((x) => clipGainAt(c, x));
      if (g.every((v) => v === 0)) {
        expect(rms(k)).toBeLessThan(0.01);
        quiet += 1;
      } else if (g.every((v) => v === 1) && speedAt(c, k) < 3) {
        expect(rms(k)).toBeGreaterThan(0.05); // the test tone is at 1/8 (RMS 0.088)
        loud += 1;
      }
    }
    expect(quiet).toBeGreaterThan(0);
    expect(loud).toBeGreaterThan(20);
  });
});

describe.skipIf(!ffmpeg)('the sped-up preview copy holds the clip\'s own frames', () => {
  for (const [name, timing] of [
    ['a 20x time-lapse', { speed: 20 }],
    ['a Hero speed curve', { curve: presetCurve('hero') }],
  ] as const) {
    it(`${name}: copy frame j is the clip's frame j, with its sound`, async () => {
      const doc = project(10, 370, timing, true);
      const c = doc.clips[0];
      const copy = await makeRetimeProxy({ path: codeFile(), stamp: 'test', timing: retimeTiming(c), fps: FPS, sound: true }, join(dir, 'copies'));
      expect(copy).not.toBeNull();
      const got = readCodes(copy!);
      expect(got.length).toBe(clipLength(c));
      const wrong: string[] = [];
      for (let j = 0; j < got.length; j += 1) {
        const want = previewFrame(doc, c.start + j);
        if (got[j] !== want) wrong.push(`copy frame ${j}: ${got[j]}, clip ${want}`);
      }
      expect(wrong.slice(0, 10)).toEqual([]);
      const sound = readSound(copy!);
      expect(Math.abs(sound.length - Math.round((clipLength(c) / FPS) * 48000))).toBeLessThan(2048);
    });
  }
});

describe('which clips get a sped-up preview copy', () => {
  const m = (kind: 'video' | 'audio', hasAudio = true): MediaItem => ({ id: 'm', path: '/m', name: 'm', kind, probe: { durationSec: 60, hasVideo: kind === 'video', hasAudio, fps: 30 }, proxy: null });
  const c = (extra: Partial<Clip>): Clip => ({ id: 'c', trackId: 't', mediaId: 'm', start: 0, in: 0, out: 300, editedBy: USER, ...extra });
  it('pictures: above 4x, a curve, or below 0.5x with their own sound', () => {
    expect(needsRetimeCopy(c({ length: 15, speed: 20 }), m('video'), 'video')).toBe(true);
    expect(needsRetimeCopy(c({ length: 150, speed: 2 }), m('video'), 'video')).toBe(false);
    expect(needsRetimeCopy(c({ length: 200, curve: presetCurve('hero') }), m('video'), 'video')).toBe(true);
    expect(needsRetimeCopy(c({ length: 1000, speed: 0.3 }), m('video'), 'video')).toBe(true);
    expect(needsRetimeCopy(c({ length: 1000, speed: 0.3, audioDetached: true }), m('video'), 'video')).toBe(false);
    expect(needsRetimeCopy(c({ length: 1000, speed: 0.3 }), m('video', false), 'video')).toBe(false);
    expect(needsRetimeCopy(c({ length: 15, speed: 20, reverse: true }), m('video'), 'video')).toBe(false);
  });
  it('separate audio and music: a curve, above 4x or below 0.5x, while their sound is on', () => {
    expect(needsRetimeCopy(c({ length: 200, curve: presetCurve('bullet') }), m('video'), 'audio')).toBe(true);
    expect(needsRetimeCopy(c({ length: 200, curve: presetCurve('bullet') }), m('audio'), 'audio')).toBe(true);
    expect(needsRetimeCopy(c({ length: 150, speed: 2 }), m('video'), 'audio')).toBe(false);
    expect(needsRetimeCopy(c({ length: 1000, speed: 0.3 }), m('audio'), 'audio')).toBe(true);
    // Mute doesn't matter (the preview applies the gain), so Mute on and off never makes a copy again.
    expect(needsRetimeCopy(c({ length: 15, speed: 20, muted: true, speedMuted: true }), m('video'), 'audio')).toBe(true);
    expect(needsRetimeCopy(c({ length: 15, speed: 20 }), m('video'), 'audio')).toBe(true);
  });
});

describe.skipIf(!ffmpeg)('a sound-only copy for separate audio sounds like the export', () => {
  it.skipIf(!ffmpeg)("makes a template's example: the asked frames, its short side at most as asked, never larger", async () => {
    const tall = join(dir, 'tall.mp4');
    const wide = join(dir, 'wide.mp4');
    for (const [file, size] of [[tall, '1080x1920'], [wide, '640x360']]) run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=30:duration=3`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', file]);
    for (const [file, w, h] of [[tall, 720, 1280], [wide, 640, 360]] as const) {
      const copy = await makeRetimeProxy({ path: file, stamp: 'test', timing: { in: 30, out: 75, length: 45 }, fps: 30, sound: false, picture: true, shortSide: 720 }, join(dir, 'examples'));
      const { probe } = await probeFile(copy!);
      expect([probe!.width, probe!.height]).toEqual([w, h]);
      expect(Math.round(probe!.durationSec * 30)).toBe(45);
    }
  });

  it('a Bullet ramp: as long as the clip, the slow middle audible, the same loudness frame by frame as the export', async () => {
    const doc = project(0, 300, { curve: presetCurve('bullet') }, true);
    const c = doc.clips[0];
    const len = clipLength(c);
    const copy = await makeRetimeProxy({ path: codeFile(), stamp: 'test', timing: retimeTiming(c), fps: FPS, sound: true, picture: false }, join(dir, 'copies'));
    expect(copy).not.toBeNull();
    const a = readSound(copy!);
    const e = readSound(renderPlan(doc));
    expect(Math.abs(a.length - Math.round((len / FPS) * 48000))).toBeLessThan(2048);
    const rms = (x: Float32Array, k: number) => {
      const lo = Math.round((k / FPS) * 48000) + 200;
      const hi = Math.round(((k + 1) / FPS) * 48000) - 200;
      let sum = 0;
      for (let i = lo; i < hi; i += 1) sum += x[i] * x[i];
      return Math.sqrt(sum / Math.max(1, hi - lo));
    };
    let slow = 0;
    for (let k = 3; k < len - 3; k += 1) {
      expect(Math.abs(rms(a, k) - rms(e, k)), `frame ${k}`).toBeLessThan(0.02);
      if (speedAt(c, k) < 0.5) {
        expect(rms(a, k)).toBeGreaterThan(0.03); // audible: no silent frames in the slow middle
        slow += 1;
      }
    }
    expect(slow).toBeGreaterThan(20);
  });
});

describe.skipIf(!ffmpeg)('curved sound has no clicks or dips at the joins of its steps', () => {
  it('a tone through steady 1x, a ramp to 2.5x and steady 2.5x: no gap, no dip where the speed holds, no jump between samples', () => {
    const doc = project(0, 360, { curve: { preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 0.4, speed: 1, ease: 'linear' }, { at: 0.7, speed: 2.5 }, { at: 1, speed: 2.5 }] } }, true);
    const c = doc.clips[0];
    const len = clipLength(c);
    // The 1x part plays at 1x to the rounding of the clip's length.
    expect(Math.abs(speedAt(c, 10) - 1)).toBeLessThan(2e-3);
    const x = readSound(renderPlan(doc));
    const W = 240; // 5 ms windows
    const from = Math.round((3 / FPS) * 48000);
    const to = Math.round(((len - 3) / FPS) * 48000);
    let steadyLow = Infinity;
    let rampLow = Infinity;
    let jump = 0;
    for (let i = from; i + W <= to; i += W / 2) {
      let sum = 0;
      for (let j = i; j < i + W; j += 1) sum += x[j] * x[j];
      const r = Math.sqrt(sum / W);
      const k = Math.floor((i / 48000) * FPS);
      const v = [k - 3, k, k + 3].map((f) => speedAt(c, f));
      if (Math.max(...v) / Math.min(...v) < 1.001) steadyLow = Math.min(steadyLow, r);
      else rampLow = Math.min(rampLow, r);
    }
    for (let i = from + 1; i < to; i += 1) jump = Math.max(jump, Math.abs(x[i] - x[i - 1]));
    console.log(`curved tone: lowest 5 ms RMS ${steadyLow.toFixed(4)} where the speed holds, ${rampLow.toFixed(4)} in the ramp (steady tone 0.088); largest sample step ${jump.toFixed(4)} (a clean 440 Hz tone at 1/8: 0.0072)`);
    // Where the speed holds, joins are seamless; in the ramp a join of two stretches may thin a pure
    // tone for a few ms (they are not in phase), but there is never a gap.
    expect(steadyLow).toBeGreaterThan(0.065);
    expect(rampLow).toBeGreaterThan(0.02);
    expect(jump).toBeLessThan(0.02);
  });
});

describe('sped-up copies are reused and keyed exactly', () => {
  it('a trim that only shrinks a curved clip plays its earlier copy at a frame offset; the key has the frame rate', () => {
    const ed = new Editor();
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const m: MediaItem = { id: 'm', path: '/m.mp4', name: 'm', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: true, fps: 30 }, proxy: null };
    run({ type: 'addMedia', media: m });
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 100, out: 700 } });
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('bullet'), ripple: true });
    const a0 = ed.doc.clips[0];
    const parent = retimeShape(m.path, a0, m, 'video', 30)!;
    run({ type: 'trimClip', clipId: 'a', edge: 'start', delta: 17 });
    run({ type: 'trimClip', clipId: 'a', edge: 'end', delta: -9 });
    const a1 = ed.doc.clips[0];
    const child = retimeShape(m.path, a1, m, 'video', 30)!;
    const off = retimeOffset(child, parent);
    expect(off).toBe(17);
    // Copy frame off + j of the old clip is the trimmed clip's frame j.
    for (let j = 0; j < clipLength(a1); j += 1) expect(toClipTime(a1, a1.start + j)).toBe(toClipTime(a0, a0.start + off! + j));
    // Growing it past the copy needs a new copy.
    run({ type: 'trimClip', clipId: 'a', edge: 'end', delta: 30 });
    expect(retimeOffset(retimeShape(m.path, ed.doc.clips[0], m, 'video', 30)!, parent)).toBeNull();
    expect(retimeKey(m.path, a1, m, 'video', 30)).not.toBe(retimeKey(m.path, a1, m, 'video', 25));
  });
});

describe('speed copies with the audio kit and Tasks (combined)', () => {
  const m: MediaItem = { id: 'm', path: '/p/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: true, fps: 30 }, proxy: null };
  const clip = (extra: Partial<Clip>): Clip => ({ id: 'c', trackId: 't', mediaId: 'm', start: 0, in: 0, out: 300, length: 200, curve: presetCurve('hero'), editedBy: USER, ...extra });
  const enhanced = new Map([['/p/talk.mp4', '/data/enhanced/enhanced-abc.flac']]);

  it('a clip with Enhance voice gets a copy whose sound is the Enhance voice copy (its own key and file)', () => {
    const plain = clip({});
    const enh = clip({ audioKit: { enhance: true } });
    expect(retimeSoundPath(plain, m, enhanced)).toBeNull();
    expect(retimeSoundPath(enh, m, new Map())).toBeNull(); // the Enhance copy is not ready yet: the plain copy meanwhile
    expect(retimeSoundPath(enh, m, enhanced)).toBe('/data/enhanced/enhanced-abc.flac');
    expect(retimeKey(m.path, enh, m, 'video', 30, '/data/enhanced/enhanced-abc.flac')).not.toBe(retimeKey(m.path, enh, m, 'video', 30));
    expect(retimeShape(m.path, enh, m, 'video', 30, '/data/enhanced/enhanced-abc.flac')!.family).not.toBe(retimeShape(m.path, enh, m, 'video', 30)!.family);
    const r: RetimeRequest = { path: '/p/talk.mp4', stamp: '1', timing: retimeTiming(enh), fps: 30, sound: true, picture: true };
    const withEnh: RetimeRequest = { ...r, soundPath: '/data/enhanced/enhanced-abc.flac' };
    expect(retimeProxyName(withEnh)).not.toBe(retimeProxyName(r));
    const g = retimeGraph(withEnh);
    // The picture from the file, the sound from the Enhance voice copy, cut at the same times.
    const files = g.inputs.filter((a) => a.startsWith('file:'));
    expect(files).toEqual(['file:/p/talk.mp4', 'file:/data/enhanced/enhanced-abc.flac']);
    const plainGraph = retimeGraph(r);
    expect(g.graph).toBe(plainGraph.graph);
    expect(g.inputs.filter((a) => !a.startsWith('file:'))).toEqual(plainGraph.inputs.filter((a) => !a.startsWith('file:')));
  });

  it('the Tasks panel lists speed copies and Enhance voice copies while they are made', async () => {
    const tasks = new TaskRegistry();
    const hooks = new TaskHooks(tasks);
    let finish!: (v: string | null) => void;
    hooks.speedCopy('/p/talk.mp4', new Promise((r) => (finish = r)));
    let fail!: (v: string | null) => void;
    hooks.enhanceCopy('/p/voice.wav', new Promise((r) => (fail = r)));
    expect(tasks.list().map((t) => [t.title, t.state, t.by])).toEqual([
      ['Speed copy of talk.mp4', 'running', 'Cutroom'],
      ['Enhance voice for voice.wav', 'running', 'Cutroom'],
    ]);
    finish('/proxy/retime-x.mp4');
    fail(null);
    await new Promise((r) => setTimeout(r, 0));
    const byTitle = new Map(tasks.list().map((t) => [t.title, t.state]));
    expect(byTitle.get('Speed copy of talk.mp4')).toBe('done');
    expect(byTitle.get('Enhance voice for voice.wav')).toBe('failed');
  });
});
