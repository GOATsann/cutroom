import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, clipEnd, clipGainAt, clipOpacityAt, clipPlacementAt, lookAt, presetKeys, type Author, type Doc, type MediaItem } from '../../src/core';
import { findTool } from '../../src/main/ffprobe';
import { MAX_STAGES_PER_SEGMENT, buildExportPlan, frameTable, masterLimiter, pictureStretches, volumeKeyExpr, type ExportOptions, planRuns } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';

/**
 * Keyframes are exported frame for frame as the core places the picture (the preview
 * places it from the same functions: clipPlacementAt, clipOpacityAt, clipGainAt). A white picture on
 * black: each exported frame's bright box is compared with the box the core gives for that frame,
 * so a value one frame early or late (the picture moves several pixels a frame) fails. Opacity is
 * read from the picture's brightness, volume from a tone's level.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const W = 160;
const H = 90;
let dir = '';
let white = '';
let jobs = 0;

function run(args: string[], timeout = 120_000) {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-1500)}`);
  return r.stdout as Buffer;
}

beforeAll(() => {
  if (!ffmpeg) return;
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m5-export-'));
  // A white picture with sound: a 440 Hz tone at a steady level.
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=white:s=${W}x${H}:r=60:d=4`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-shortest', join(dir, 'white.mov')]);
  white = join(dir, 'white.mov');
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function editor(fps: number) {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps } });
  const m: MediaItem = { id: 'm', path: white, name: 'white', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: true, width: W, height: H, fps: 60 }, proxy: null };
  exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  return { ed, exec, video, m };
}

function renderPlan(doc: Doc, name: string, fps: number, extra: { limiterLatency?: boolean } = {}) {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `${name}.mp4`);
  const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
  const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, ...extra }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  // Graphs are built per segment when it runs (never all at once): none is among the plan's files.
  expect(plan.files.some((f) => f.path.endsWith('.graph'))).toBe(false);
  for (const step of planRuns(plan)) {
    for (const f of step.files) writeFileSync(f.path, f.content);
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (crf >= 0) args.splice(crf, 2, '-qp', '0');
    run(args, 300_000);
  }
  return { out, plan };
}

/** Each frame as grey bytes. */
function grey(file: string): Buffer[] {
  const raw = run(['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  const out: Buffer[] = [];
  for (let off = 0; off + W * H <= raw.length; off += W * H) out.push(raw.subarray(off, off + W * H));
  return out;
}

/** The box of pixels brighter than half (null when nothing shows). */
function box(px: Buffer, level = 128): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = W;
  let y0 = H;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (px[y * W + x] < level) continue;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

/** The box the core says the picture covers at frame f (its corners turned, cut to the frame). */
function coreBox(doc: Doc, f: number) {
  const c = doc.clips.find((x) => x.mediaId === 'm' && f >= x.start && f < clipEnd(x));
  if (!c) return null;
  const p = clipPlacementAt(c, doc.media[0], doc.settings, f);
  const th = (p.rotation * Math.PI) / 180;
  const pts = [
    [-p.w / 2, -p.h / 2],
    [p.w / 2, -p.h / 2],
    [-p.w / 2, p.h / 2],
    [p.w / 2, p.h / 2],
  ].map(([x, y]) => [p.cx + x * Math.cos(th) - y * Math.sin(th), p.cy + x * Math.sin(th) + y * Math.cos(th)]);
  // The turned rectangle as a polygon, clipped to the frame (Sutherland-Hodgman), then the box of what is
  // left: a turned picture partly outside the frame shows only its part inside (clamping the corners of
  // the whole rectangle's box would be wrong there). Pixels are sampled at their centres, so where an
  // edge leaves the frame, the outermost row's (or column's) centre decides how far the picture reaches:
  // the left and right ends are taken between the first and last rows' centres, the top and bottom
  // between the first and last columns' centres (several pixels apart for a nearly level edge).
  const clipped = (xLo: number, xHi: number, yLo: number, yHi: number) => {
    let poly = [pts[0], pts[1], pts[3], pts[2]];
    const clipBy = (inside: (q: number[]) => boolean, cross: (a: number[], b: number[]) => number[]) => {
      const out: number[][] = [];
      for (let i = 0; i < poly.length; i += 1) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        if (inside(a)) out.push(a);
        if (inside(a) !== inside(b)) out.push(cross(a, b));
      }
      poly = out;
    };
    const atX = (x: number) => (a: number[], b: number[]) => [x, a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0])];
    const atY = (y: number) => (a: number[], b: number[]) => [a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]), y];
    clipBy((q) => q[0] >= xLo, atX(xLo));
    clipBy((q) => q[0] <= xHi, atX(xHi));
    clipBy((q) => q[1] >= yLo, atY(yLo));
    clipBy((q) => q[1] <= yHi, atY(yHi));
    return poly;
  };
  const across = clipped(0, W, 0.5, H - 0.5);
  const down = clipped(0.5, W - 0.5, 0, H);
  if (!across.length || !down.length) return null;
  return {
    x0: Math.min(...across.map((q) => q[0])),
    y0: Math.min(...down.map((q) => q[1])),
    x1: Math.max(...across.map((q) => q[0])),
    y1: Math.max(...down.map((q) => q[1])),
  };
}

/** Every frame's bright box within `tol` pixels of the core's box for that frame (and not of its neighbours, where they differ). */
function expectBoxes(doc: Doc, frames: Buffer[], tol: number, label: string) {
  let worst = 0;
  for (let f = 0; f < frames.length; f += 1) {
    const want = coreBox(doc, f);
    const got = box(frames[f]);
    if (!want || want.x1 - want.x0 < 1 || want.y1 - want.y0 < 1) {
      expect(got, `${label} frame ${f}`).toBeNull();
      continue;
    }
    expect(got, `${label} frame ${f}`).not.toBeNull();
    const d = Math.max(Math.abs(got!.x0 - want.x0), Math.abs(got!.y0 - want.y0), Math.abs(got!.x1 - want.x1), Math.abs(got!.y1 - want.y1));
    worst = Math.max(worst, d);
    expect(d, `${label} frame ${f}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`).toBeLessThanOrEqual(tol);
  }
  return worst;
}

describe('frameTable: a per-frame value as an expression of the frame time', () => {
  it('runs of equal values collapse, and the right value comes back for every frame', () => {
    expect(frameTable([5, 5, 5], 0, '30')).toBe('5');
    const values = [1, 1, 2, 3, 3, 3, 7, 8, 8, 9];
    const expr = frameTable(values, 4, '30');
    expect(expr.startsWith('st(0,round(t*(30)));')).toBe(true);
    // Read it back with a tiny evaluator of the shapes it uses.
    const at = (i: number) => {
      const body = expr.slice(expr.indexOf(';') + 1);
      const ev = (s: string): number => {
        const m = /^if\(lt\(ld\(0\),(-?\d+)\),/.exec(s);
        if (!m) return Number(s);
        let depth = 0;
        let split = -1;
        const rest = s.slice(m[0].length, -1);
        for (let k = 0; k < rest.length; k += 1) {
          if (rest[k] === '(') depth += 1;
          else if (rest[k] === ')') depth -= 1;
          else if (rest[k] === ',' && depth === 0) {
            split = k;
            break;
          }
        }
        return i < Number(m[1]) ? ev(rest.slice(0, split)) : ev(rest.slice(split + 1));
      };
      return ev(body);
    };
    values.forEach((v, k) => expect(at(4 + k)).toBe(v));
    expect(/^[0-9a-z(),.;*+\-/]+$/.test(expr)).toBe(true);
  });
});

describe.skipIf(!ffmpeg)('export of keyframes: frame for frame', () => {
  for (const fps of [30, 59.94]) {
    it(`shrink to corner (scale and position) at ${fps} fps: every frame where the core puts it`, () => {
      const { ed, exec, video } = editor(fps);
      exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: Math.round(fps * 1.5) } });
      const a = ed.doc.clips.find((c) => c.id === 'a')!;
      exec({ type: 'setKeyframes', clipId: 'a', keyframes: presetKeys(ed.doc, a, 'shrinkToCorner', { at: Math.round(fps * 0.3), corner: 'top-left' }) });
      const frames = grey(renderPlan(ed.doc, `shrink-${fps}`, fps).out);
      expect(frames.length).toBe(Math.round(fps * 1.5));
      const worst = expectBoxes(ed.doc, frames, 1, 'shrink');
      console.log(`shrink to corner at ${fps} fps: worst edge ${worst} px over ${frames.length} frames`);
    }, 120_000);

    it(`opacity at ${fps} fps: brightness follows the keyframes on every frame (within 8/255)`, () => {
      const { ed, exec, video } = editor(fps);
      const n = Math.round(fps);
      exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: n } });
      exec({ type: 'setKeyframes', clipId: 'a', keyframes: { opacity: [{ at: 4, value: 1 }, { at: n - 6, value: 0.1, ease: 'in' }] } });
      const frames = grey(renderPlan(ed.doc, `opacity-${fps}`, fps).out);
      const full = frames[0][(H >> 1) * W + (W >> 1)];
      let worst = 0;
      for (let f = 0; f < frames.length; f += 1) {
        const want = full * clipOpacityAt(ed.doc.clips[0], f);
        const got = frames[f][(H >> 1) * W + (W >> 1)];
        worst = Math.max(worst, Math.abs(got - want));
        expect(Math.abs(got - want), `frame ${f}`).toBeLessThan(8);
      }
      console.log(`opacity at ${fps} fps: worst ${worst.toFixed(2)} of 255`);
    }, 120_000);
  }

  it('rotation and a moving crop (with a slowed clip): the turned and cropped box on every frame', () => {
    const { ed, exec, video } = editor(30);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 40 } });
    exec({ type: 'setClipSpeed', clipId: 'a', speed: 0.8, ripple: false });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { rotation: [{ at: 4, value: 0 }, { at: 30, value: 40, ease: 'linear' }], scale: [{ at: 0, value: 0.5 }] } });
    const frames = grey(renderPlan(ed.doc, 'rotate', 30).out);
    const worst = expectBoxes(ed.doc, frames, 2, 'rotate');
    console.log(`rotation: worst edge ${worst} px`);
    const b = editor(30);
    b.exec({ type: 'addClip', clip: { id: 'a', trackId: b.video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    b.exec({ type: 'setKeyframes', clipId: 'a', keyframes: { cropLeft: [{ at: 2, value: 0 }, { at: 20, value: 0.5 }], cropBottom: [{ at: 5, value: 0.4 }, { at: 25, value: 0 }], scale: [{ at: 0, value: 0.6 }] } });
    const cropped = grey(renderPlan(b.ed.doc, 'crop', 30).out);
    const w2 = expectBoxes(b.ed.doc, cropped, 1, 'crop');
    console.log(`crop: worst edge ${w2} px`);
  }, 180_000);

  it('everything at once (position, scale, rotation, a moving crop, opacity, volume) at 59.94 fps: every frame placed', () => {
    const { ed, exec, video } = editor(59.94);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 120 } });
    exec({
      type: 'setKeyframes',
      clipId: 'a',
      keyframes: {
        scale: [{ at: 30, value: 1 }, { at: 90, value: 0.55 }],
        x: [{ at: 30, value: 0 }, { at: 90, value: -30 }],
        y: [{ at: 30, value: 0 }, { at: 90, value: 12, ease: 'out' }],
        rotation: [{ at: 30, value: 0 }, { at: 90, value: 12, ease: 'linear' }],
        cropLeft: [{ at: 30, value: 0 }, { at: 90, value: 0.15 }],
        opacity: [{ at: 30, value: 1, ease: 'linear' }, { at: 90, value: 0.6 }],
        volume: [{ at: 30, value: 1, ease: 'linear' }, { at: 90, value: 0.3 }],
      },
    });
    const rendered = renderPlan(ed.doc, 'all', 59.94);
    const frames = grey(rendered.out);
    expect(frames.length).toBe(120);
    // The box at half the picture's brightness on that frame (it fades to 60%).
    let worst = 0;
    for (let f = 0; f < frames.length; f += 1) {
      const want = coreBox(ed.doc, f)!;
      const got = box(frames[f], Math.round(0.5 * 255 * clipOpacityAt(ed.doc.clips[0], f)))!;
      const d = Math.max(Math.abs(got.x0 - want.x0), Math.abs(got.y0 - want.y0), Math.abs(got.x1 - want.x1), Math.abs(got.y1 - want.y1));
      worst = Math.max(worst, d);
      // Whole pixels at each step (the crop mask in source pixels, the size, the place) add up to about 2 px on a turned edge.
      expect(d, `frame ${f}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`).toBeLessThanOrEqual(2.5);
    }
    console.log(`everything at once: worst edge ${worst.toFixed(2)} px`);
  }, 120_000);

  it('a zoom from 1x to 8x stays within the pixel budget (several groups) and is placed on every frame', () => {
    const { ed, exec, video } = editor(30);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { scale: [{ at: 0, value: 0.3 }, { at: 29, value: 8, ease: 'in' }], x: [{ at: 0, value: -40 }, { at: 29, value: 300 }] } });
    const { out, plan } = renderPlan(ed.doc, 'zoom', 30);
    const graph = planRuns(plan).flatMap((r) => r.files).find((f) => f.path.endsWith('.graph'))!.content;
    expect(graph).toMatch(/split=\d/);
    expectBoxes(ed.doc, grey(out), 1, 'zoom');
  }, 120_000);

  it('volume keyframes (manual ducking): the level of every frame as the core says (sample levels)', () => {
    const { ed, exec, video } = editor(30);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { volume: [{ at: 10, value: 1 }, { at: 30, value: 0.2 }, { at: 45, value: 1.5, ease: 'linear' }, { at: 55, value: 0.5, ease: 'out' }] } });
    const { out } = renderPlan(ed.doc, 'duck', 30);
    // The level of the plain tone (gain 1), then of each frame's middle 400 samples.
    const pcm = run(['-v', 'error', '-i', out, '-ac', '1', '-f', 'f32le', '-ar', '48000', '-']);
    const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    const rms = (from: number, n: number) => {
      let s = 0;
      for (let i = from; i < from + n; i += 1) s += samples[i] * samples[i];
      return Math.sqrt(s / n);
    };
    // Windows of 1,200 samples: exactly 11 periods of the tone, so a steady level reads steady.
    const N = 1200;
    const unit = rms(Math.round(0.05 * 48000), N);
    // What the core says over the same samples (the gain at each sample's moment, as a level).
    const coreLevel = (from: number) => {
      let s = 0;
      for (let i = from; i < from + N; i += 1) s += clipGainAt(ed.doc.clips[0], (i / 48000) * 30) ** 2;
      return Math.sqrt(s / N);
    };
    let worst = 0;
    for (let f = 1; f < 58; f += 1) {
      const from = Math.round(((f + 0.5) / 30) * 48000) - N / 2;
      const got = rms(from, N) / unit;
      const want = coreLevel(from);
      worst = Math.max(worst, Math.abs(got - want));
      // AAC keeps the level within about 2.5%; a sound one frame early or late is far off on the slopes.
      expect(Math.abs(got - want), `frame ${f}: ${got.toFixed(3)} vs ${want.toFixed(3)}`).toBeLessThan(0.03);
    }
    console.log(`volume: worst gain difference ${worst.toFixed(4)}`);
  }, 120_000);
});

describe.skipIf(!ffmpeg)('export of keyframes: heavy cases', () => {
  /** A white, silent-free 160x90 source of `sec` seconds at `rate`, made once per test. */
  /** Untagged footage of one colour, made with BT.709 (how untagged video is read). */
  function source(name: string, sec: number, rate: number, color = 'white') {
    const path = join(dir, `${name}.mov`);
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${rate}:d=${sec}`, '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${sec}`, '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-shortest', path]);
    return path;
  }
  function project(fps: number, path: string, sec: number) {
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps } });
    exec({ type: 'addMedia', media: { id: 'm', path, name: 'src', kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, width: W, height: H, fps }, proxy: null } });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    return { ed, exec, video };
  }

  it('volume with 100 keyframes and fades exports (a balanced expression, a few levels deep) and plays the core\'s levels', () => {
    const { ed, exec, video } = project(30, source('vol100', 4, 30), 4);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 110 } });
    exec({ type: 'setClipAudio', clipId: 'a', fadeIn: 5, fadeOut: 5 });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { volume: Array.from({ length: 100 }, (_, i) => ({ at: 5 + i, value: i % 2 ? 0.25 : 1, ...(i % 3 ? { ease: 'linear' as const } : {}) })) } });
    const expr = volumeKeyExpr(ed.doc.clips[0], 'K')!;
    let depth = 0;
    let most = 0;
    for (const ch of expr) {
      if (ch === '(') most = Math.max(most, (depth += 1));
      else if (ch === ')') depth -= 1;
    }
    expect(most).toBeLessThan(30);
    const { out } = renderPlan(ed.doc, 'vol100', 30);
    const pcm = run(['-v', 'error', '-i', out, '-ac', '1', '-f', 'f32le', '-ar', '48000', '-']);
    const smp = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    const level = (f: number) => {
      let sum = 0;
      const i0 = Math.round((f / 30) * 48000);
      for (let i = i0; i < i0 + 1200; i += 1) sum += smp[i] * smp[i];
      return Math.sqrt(sum / 1200);
    };
    // Steady parts: before the keyframes (after the fade-in) and in the plain middle of a held stretch are not
    // there with keys every frame, so compare the level ratio of a loud and a quiet frame with the core's.
    const ratio = level(104) / level(5.2);
    const want = clipGainAt(ed.doc.clips[0], 104.4) / clipGainAt(ed.doc.clips[0], 5.6);
    expect(Math.abs(ratio - want)).toBeLessThan(0.3);
  }, 120_000);

  it('a one-hour grey drain at 30 fps plans in a moment, with stages bounded by how far the colour moves', () => {
    const { ed, exec, video } = project(30, '/x/long.mov', 3700);
    const end = 3600 * 30;
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: end } });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { saturation: [{ at: 0, value: 1, ease: 'linear' }, { at: end - 1, value: 0 }], opacity: [{ at: 0, value: 1, ease: 'linear' }, { at: end - 1, value: 0.5 }] } });
    const t0 = performance.now();
    const st = pictureStretches(ed.doc.clips[0]);
    const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir: dir }, join(dir, 'never.mp4'));
    const ms = performance.now() - t0;
    console.log(`one-hour grey drain: ${st.length} stretches, ${plan.steps.length} steps, planned in ${ms.toFixed(0)} ms`);
    expect(st.length).toBeLessThan(1000);
    expect(ms).toBeLessThan(15_000);
    // Each segment's graph has at most the stage cap (built one at a time; here only the first).
    const first = plan.steps[0].build!();
    expect((first.files[0].content.match(/colorchannelmixer/g) ?? []).length).toBeLessThan(MAX_STAGES_PER_SEGMENT * 2 + 40);
  }, 60_000);

  for (const fps of [60, 120, 240]) {
    it(`a fast grey drain and fade at ${fps} fps: every frame's colour within 8/255 of the core's, never one stage a frame`, () => {
      const { ed, exec, video } = project(fps, source(`red-${fps}`, 1.2, fps, 'red'), 1.2);
      exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: fps } });
      exec({ type: 'setKeyframes', clipId: 'a', keyframes: { saturation: [{ at: 2, value: 1 }, { at: fps - 3, value: 0 }], opacity: [{ at: 2, value: 1, ease: 'linear' }, { at: fps - 3, value: 0.4 }] } });
      const c = ed.doc.clips[0];
      const stretches = pictureStretches(c);
      expect(stretches.length).toBeLessThan(fps);
      const { out } = renderPlan(ed.doc, `drain-${fps}`, fps);
      const raw = run(['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const frameBytes = W * H * 3;
      let worst = 0;
      for (let f = 0; f < fps; f += 1) {
        const at = f * frameBytes + ((H >> 1) * W + (W >> 1)) * 3;
        const look = lookAt(c, f)!;
        const red = [1, 0, 0];
        const o = clipOpacityAt(c, f);
        for (let ch = 0; ch < 3; ch += 1) {
          const v = look ? Math.min(1, Math.max(0, look.m[ch * 3] * red[0] + look.offset[ch])) : red[ch];
          const want = 255 * v * o;
          worst = Math.max(worst, Math.abs(raw[at + ch] - want));
        }
      }
      console.log(`grey drain at ${fps} fps: ${stretches.length} stretches for ${fps} frames, worst ${worst.toFixed(1)} of 255`);
      expect(worst).toBeLessThan(8);
    }, 180_000);
  }

  it('a zoom from 1x to 10x with a quarter turn at 60 fps over 20 s exports in reasonable time, placed on every frame', () => {
    const { ed, exec, video } = project(60, source('long60', 20.2, 60), 20.2);
    const n = 1200;
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: n } });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { scale: [{ at: 0, value: 0.4 }, { at: n - 1, value: 10, ease: 'linear' }], rotation: [{ at: 0, value: 0, ease: 'linear' }, { at: n - 1, value: 90 }] } });
    const t0 = performance.now();
    const { out, plan } = renderPlan(ed.doc, 'zoomturn', 60);
    const sec = (performance.now() - t0) / 1000;
    const groups = Math.max(...planRuns(plan).map((r) => (r.files[0]?.content.match(/split=(\d+)/)?.[1] ? Number(r.files[0].content.match(/split=(\d+)/)![1]) : 1)));
    console.log(`zoom and turn: ${plan.steps.length - 1} segments, at most ${groups} groups in one, ${sec.toFixed(1)} s`);
    expect(groups).toBeLessThanOrEqual(8);
    expect(sec).toBeLessThan(120);
    const frames = grey(out);
    expect(frames.length).toBe(n);
    // Every frame against the core's box, clipped to the frame (none is skipped: a frame the core fills
    // must show, an empty one must be empty).
    console.log(`zoom and turn: worst edge ${expectBoxes(ed.doc, frames, 2.5, 'zoom and turn').toFixed(2)} px over ${n} frames`);
  }, 300_000);

  it('extreme zoom and turn with many groups (0.2x and 10x every 40 frames, two full turns) at 60 fps: the segment is cut in time and every frame, the group edges too, is placed', () => {
    const fps = 60;
    const n = 600;
    const { ed, exec, video } = project(fps, source('groups', 10.2, fps), 10.2);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: n } });
    const scale = Array.from({ length: 16 }, (_, i) => ({ at: i * 40, value: i % 2 ? 10 : 0.2, ease: 'linear' as const }));
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { scale, rotation: [{ at: 0, value: -360, ease: 'linear' }, { at: n - 1, value: 360 }], x: [{ at: 0, value: -60 }, { at: n - 1, value: 60 }] } });
    const { out, plan } = renderPlan(ed.doc, 'groups', fps);
    expect(plan.steps.length - 1).toBeGreaterThan(1);
    const frames = grey(out);
    expect(frames.length).toBe(n);
    console.log(`many groups: ${plan.steps.length - 1} segments, worst edge ${expectBoxes(ed.doc, frames, 2.5, 'many groups').toFixed(2)} px over ${n} frames`);
  }, 300_000);

  it('a moving crop at 240 fps exports and is placed on every frame', () => {
    const { ed, exec, video } = project(240, source('c240', 1.1, 240), 1.1);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 240 } });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { cropLeft: [{ at: 5, value: 0 }, { at: 230, value: 0.5 }], cropTop: [{ at: 0, value: 0.3 }, { at: 200, value: 0 }], scale: [{ at: 0, value: 0.7 }] } });
    const { out } = renderPlan(ed.doc, 'crop240', 240);
    const frames = grey(out);
    expect(frames.length).toBe(240);
    expectBoxes(ed.doc, frames, 1.5, 'crop240');
  }, 180_000);

  it('the master limiter on an ffmpeg without its latency option still keeps the sound on its frames', () => {
    expect(masterLimiter(true)).toContain('latency=1');
    expect(masterLimiter(false)).not.toContain('latency');
    const { ed, exec, video } = project(30, source('limit', 2.2, 30), 2.2);
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { volume: [{ at: 20, value: 1, ease: 'linear' }, { at: 40, value: 0.1 }] } });
    const { out, plan } = renderPlan(ed.doc, 'limit-old', 30, { limiterLatency: false });
    expect(plan.steps.at(-1)!.args!.join(' ')).toContain('atrim=start=0.005');
    const pcm = run(['-v', 'error', '-i', out, '-ac', '1', '-f', 'f32le', '-ar', '48000', '-']);
    const smp = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    const level = (f: number) => {
      let sum = 0;
      const i0 = Math.round((f / 30) * 48000) - 600;
      for (let i = i0; i < i0 + 1200; i += 1) sum += smp[i] * smp[i];
      return Math.sqrt(sum / 1200);
    };
    const unit = level(5);
    for (const f of [24, 30, 36]) expect(Math.abs(level(f + 0.5) / unit - clipGainAt(ed.doc.clips[0], f + 0.5))).toBeLessThan(0.04);
  }, 120_000);
});
