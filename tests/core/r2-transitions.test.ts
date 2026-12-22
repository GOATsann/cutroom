/**
 * Transition effects (whip, flash, zoom in and out, slide, push, dip to color, blur, glitch).
 *
 * The preview and the export take each frame's look from the core (transitionFx.effectAt through
 * withTransitionFx, then the core's placement and opacity), so the same-path check here exports a
 * push and a slide with ffmpeg and compares each exported frame's white box (the incoming clip) with
 * the box the core gives for that frame; a dip to red is read for its colour, and a whip, a blur, a
 * zoom and a glitch must export with their filter stages on exactly the transition's frames.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Editor,
  NO_FX,
  TRANSITION_EFFECTS,
  baseOpacityAt,
  clipEnd,
  clipPlacementAt,
  effectAt,
  fxAt,
  keySpan,
  pictureAt,
  placedPerFrame,
  textMotionAt,
  transformAt,
  withTransitionFx,
  type Author,
  type CommandBody,
  type Doc,
  type MediaItem,
} from '../../src/core';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, cutSegments, fxStages, perFrameIn, planRuns, rampFilters, type ExportOptions } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';

const USER: Author = { kind: 'user', name: 'You' };
const W = 160;
const H = 90;
const F = 30;

function project(path = '/p/a.mov', pathB = '/p/b.mov') {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: F } });
  const a: MediaItem = { id: 'a', path, name: 'a.mov', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null };
  const b: MediaItem = { id: 'b', path: pathB, name: 'b.mov', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null };
  exec({ type: 'addMedia', media: a });
  exec({ type: 'addMedia', media: b });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'A', trackId: video, mediaId: 'a', start: 0, in: 0, out: 30 } });
  // B has a second of footage before its in point (the crossfade's handle).
  exec({ type: 'addClip', clip: { id: 'B', trackId: video, mediaId: 'b', start: 30, in: 30, out: 60 } });
  return { ed, exec };
}

describe('transition effects (core)', () => {
  it('each effect starts on the outgoing picture and ends on the incoming one', () => {
    const L = 10;
    for (const e of TRANSITION_EFFECTS) {
      const firstIn = effectAt(e, 'in', 0, L, W, H);
      const lastIn = effectAt(e, 'in', L - 1, L, W, H);
      // Near the end the incoming picture is (almost) in place and showing.
      expect(Math.abs(lastIn.dx) + Math.abs(lastIn.dy), e).toBeLessThan(W * 0.05);
      expect(lastIn.alpha, e).toBeGreaterThan(0.9);
      // At the start the incoming picture is hidden, away, or (dip, flash) under the colour.
      const hidden = firstIn.alpha < 0.2 || Math.abs(firstIn.dx) > W * 0.8 || Math.abs(firstIn.dy) > H * 0.8;
      expect(hidden, e).toBe(true);
    }
  });

  it('whip and push move both pictures the same way, edge to edge; slide moves only the incoming one', () => {
    for (let j = 0; j < 8; j += 1) {
      const i = effectAt('push', 'in', j, 8, W, H, 'left');
      const o = effectAt('push', 'out', j, 8, W, H, 'left');
      // The outgoing picture's right edge meets the incoming picture's left edge.
      expect(W + o.dx).toBeCloseTo(i.dx, 2);
      expect(effectAt('slide', 'out', j, 8, W, H, 'left')).toEqual(NO_FX);
      const w = effectAt('whip', 'in', j, 8, W, H, 'up');
      expect(w.dx).toBe(0);
      expect(w.blurX).toBe(0);
      expect(w.blurY).toBeGreaterThan(0);
    }
    expect(effectAt('push', 'in', 0, 8, W, H, 'right').dx).toBeLessThan(0);
  });

  it('dip and flash go into the colour and out of it; glitch switches in the middle', () => {
    const mid = effectAt('dip', 'out', 4, 9, W, H, 'left', '#ff0000');
    expect(mid).toMatchObject({ tint: 1, tintColor: '#ff0000' });
    expect(effectAt('dip', 'in', 1, 9, W, H).alpha).toBe(0);
    expect(effectAt('dip', 'in', 6, 9, W, H).alpha).toBe(1);
    expect(effectAt('flash', 'out', 4, 9, W, H).tintColor).toBe('#ffffff');
    expect(effectAt('glitch', 'in', 3, 9, W, H).alpha).toBe(0);
    expect(effectAt('glitch', 'in', 5, 9, W, H).alpha).toBe(1);
    expect(effectAt('glitch', 'in', 4, 9, W, H).split).toBeGreaterThan(0);
  });

  it('withTransitionFx puts the looks on both clips, and the placement and opacity read them', () => {
    const { ed, exec } = project();
    expect(withTransitionFx(ed.doc)).toBe(ed.doc);
    exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 10, effect: 'push', direction: 'left' });
    const d = withTransitionFx(ed.doc);
    // Worked out once per document.
    expect(withTransitionFx(ed.doc)).toBe(d);
    const A = d.clips.find((c) => c.id === 'A')!;
    const B = d.clips.find((c) => c.id === 'B')!;
    expect(A.tfx?.[0].from).toBe(20);
    expect(B.tfx?.[0].from).toBe(20);
    expect(placedPerFrame(A) && placedPerFrame(B)).toBe(true);
    for (let f = 20; f < 30; f += 1) {
      expect(transformAt(B, f)!.x).toBe(fxAt(B, f)!.dx);
      expect(transformAt(A, f)!.x).toBe(fxAt(A, f)!.dx);
      // The crossfade's own fade is off: the effect draws the opacity.
      expect(pictureAt(B, f)!.alpha).toBe(1);
    }
    expect(fxAt(B, 30)).toBeNull();
    expect(transformAt(B, 30)).toBeUndefined();
    // A blur transition fades the incoming clip through its opacity; the export cuts its stretches there.
    exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 10, effect: 'blur' });
    const d2 = withTransitionFx(ed.doc);
    const B2 = d2.clips.find((c) => c.id === 'B')!;
    expect(baseOpacityAt(B2, 20)).toBeCloseTo(effectAt('blur', 'in', 0, 10, W, H).alpha, 9);
    expect(keySpan(B2, ['opacity'])).toEqual({ from: 20, to: 31 });
    // The export's ramps leave the opacity to the effect.
    expect(rampFilters(B2, F).join(',')).not.toMatch(/alpha=1/);
  });

  it('only the effect\'s frames are placed per frame: the export cuts its segments there', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 10, effect: 'push' });
    const d = withTransitionFx(ed.doc);
    const A = d.clips.find((c) => c.id === 'A')!;
    const B = d.clips.find((c) => c.id === 'B')!;
    expect(perFrameIn(A, 0, 20)).toBe(false);
    expect(perFrameIn(A, 20, 30)).toBe(true);
    expect(perFrameIn(B, 30, 60)).toBe(false);
    expect(cutSegments([{ from: 0, to: 60 }], [20, 30])).toEqual([{ from: 0, to: 20 }, { from: 20, to: 30 }, { from: 30, to: 60 }]);
    const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), workDir: '/tmp/x' }, '/tmp/x/out.mp4');
    expect(plan.segments).toEqual([{ from: 0, to: 20 }, { from: 20, to: 30 }, { from: 30, to: 60 }]);
  });

  it('the export reads blur, tint and split per frame from the same values', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 6, effect: 'glitch' });
    const B = withTransitionFx(ed.doc).clips.find((c) => c.id === 'B')!;
    const per = Array.from({ length: 12 }, (_, j) => ({ p: clipPlacementAt(B, ed.doc.media[1], ed.doc.settings, 24 + j) }));
    const stages = fxStages(B, 24, per, false);
    // One rgbashift per run of frames with the same split, switched on those frames only (j = frame - 24).
    for (let j = 0; j < 6; j += 1) {
      const fx = fxAt(B, 24 + j)!;
      if (fx.split) expect(stages.some((s) => s.startsWith(`rgbashift=rh=${fx.split}:`) && new RegExp(`between\\(n,\\d+,\\d+\\)`).test(s))).toBe(true);
    }
    expect(stages.every((s) => !/between\(n,(6|7|8|9|10|11),/.test(s))).toBe(true);
    // An HDR export leaves the split out (the notes say so).
    expect(fxStages(B, 24, per, true).some((s) => s.startsWith('rgbashift'))).toBe(false);
  });
});

// ---------------------------------------------------------------- same path, through ffmpeg

const ffmpeg = findTool('ffmpeg');
let dir = '';
let black = '';
let white = '';
let jobs = 0;

function run(args: string[], timeout = 120_000) {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-1500)}`);
  return r.stdout as Buffer;
}

beforeAll(() => {
  if (!ffmpeg || process.env.CUTROOM_QUICK_TESTS) return;
  dir = mkdtempSync(join(tmpdir(), 'cutroom-r2-trans-'));
  black = join(dir, 'black.mov');
  white = join(dir, 'white.mov');
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=0x202020:s=${W}x${H}:r=${F}:d=4`, '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', black]);
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=white:s=${W}x${H}:r=${F}:d=4`, '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', white]);
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function exportDoc(doc: Doc, name: string): { frames: Buffer[]; graph: string } {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `${name}.mp4`);
  const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
  const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  let graph = '';
  for (const step of planRuns(plan)) {
    for (const f of step.files) {
      writeFileSync(f.path, f.content);
      graph += f.content;
    }
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (crf >= 0) args.splice(crf, 2, '-qp', '0');
    run(args, 300_000);
  }
  const raw = run(['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const frames: Buffer[] = [];
  for (let off = 0; off + W * H * 3 <= raw.length; off += W * H * 3) frames.push(raw.subarray(off, off + W * H * 3));
  return { frames, graph };
}

/** The columns where the middle row is white (the incoming clip), as [x0, x1). */
function whiteSpan(px: Buffer): [number, number] | null {
  const y = H >> 1;
  let x0 = -1;
  let x1 = -1;
  for (let x = 0; x < W; x += 1) {
    if (px[(y * W + x) * 3] > 128) {
      if (x0 < 0) x0 = x;
      x1 = x + 1;
    }
  }
  return x0 < 0 ? null : [x0, x1];
}

const heavy = !ffmpeg || process.env.CUTROOM_QUICK_TESTS ? it.skip : it;

describe('transition effects: the export shows the preview\'s frames (ffmpeg)', () => {
  heavy('a push and a slide put the incoming picture where the core says, frame by frame', () => {
    for (const [effect, direction] of [['push', 'left'], ['slide', 'right']] as const) {
      const { ed, exec } = project(black, white);
      exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 10, effect, direction });
      const derived = withTransitionFx(ed.doc);
      const { frames } = exportDoc(ed.doc, `${effect}-${direction}`);
      for (let f = 18; f < 32; f += 1) {
        const B = derived.clips.find((c) => c.id === 'B')!;
        const shows = f >= 20 && f < clipEnd(B);
        const span = whiteSpan(frames[f]);
        if (!shows) {
          expect(span, `frame ${f}`).toBeNull();
          continue;
        }
        const p = clipPlacementAt(B, derived.media[1], derived.settings, f);
        const want: [number, number] = [Math.max(0, Math.round(p.cx - p.w / 2)), Math.min(W, Math.round(p.cx + p.w / 2))];
        if (want[1] - want[0] < 2) continue;
        expect(span, `${effect} frame ${f}`).not.toBeNull();
        expect(Math.abs(span![0] - want[0]), `${effect} frame ${f} left edge`).toBeLessThanOrEqual(1);
        expect(Math.abs(span![1] - want[1]), `${effect} frame ${f} right edge`).toBeLessThanOrEqual(1);
      }
    }
  });

  heavy('a dip to red turns the picture red in the middle, and a whip, blur, zoom and glitch export', () => {
    const { ed, exec } = project(black, white);
    exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 9, effect: 'dip', color: '#ff0000' });
    const { frames } = exportDoc(ed.doc, 'dip');
    // Frame 25 is the middle of the dip (j = 4 of 9): the outgoing picture fully red.
    const mid = frames[25];
    const c = ((H >> 1) * W + (W >> 1)) * 3;
    expect(mid[c]).toBeGreaterThan(200);
    expect(mid[c + 1]).toBeLessThan(60);
    expect(mid[c + 2]).toBeLessThan(60);
    // Before and after: the pictures as they are.
    expect(frames[15][c]).toBeLessThan(60);
    expect(frames[40][c]).toBeGreaterThan(200);
    for (const effect of ['whip', 'blur', 'zoomIn', 'glitch'] as const) {
      const p = project(black, white);
      p.exec({ type: 'setClipTransition', clipId: 'B', edge: 'in', kind: 'crossfade', length: 8, effect });
      const r = exportDoc(p.ed.doc, effect);
      expect(r.frames.length, effect).toBe(60);
      if (effect !== 'zoomIn') expect(r.graph, effect).toMatch(effect === 'glitch' ? /rgbashift=rh=\d+:bh=-\d+:edge=smear:enable='between\(n,\d+,\d+\)'/ : /gblur=sigma=[\d.]+:sigmaV=[\d.]+:enable='between\(n,\d+,\d+\)'/);
      // After the transition: the incoming picture, whole and as it is.
      expect(whiteSpan(r.frames[45]), effect).toEqual([0, W]);
    }
  });
});

describe('text motion: the export places an animated title where the preview does, frame by frame (ffmpeg)', () => {
  heavy('a Slam In, a Shake Loop and a Fade Out: size, place and opacity on every frame', () => {
    const png = join(dir, 'cell.png');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=white:s=40x20', '-frames:v', '1', png]);
    const ed = new Editor();
    const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: F } });
    exec({ type: 'addMedia', media: { id: 'a', path: black, name: 'a.mov', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'A', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'a', start: 0, in: 0, out: 60 } });
    exec({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 't1', trackId: 'tx', mediaId: null, text: 'Hi', start: 10, in: 0, out: 40 } });
    exec({ type: 'setTextAnimation', clipId: 't1', animation: { in: { preset: 'slam', length: 12 }, out: { preset: 'fade', length: 8 }, loop: { preset: 'shake', length: 10 } } });
    const img = { clipId: 't1', path: png, width: 40, height: 20, cx: 80, cy: 45, scale: 1, rotation: 0, restWidth: 40, restHeight: 20 };
    const workDir = join(dir, `work-${(jobs += 1)}`);
    mkdirSync(workDir, { recursive: true });
    const out = join(dir, 'title.mp4');
    const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
    const plan = buildExportPlan(ed.doc, opts, { texts: [img], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, out);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    for (const step of planRuns(plan)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      const args = step.args.filter((x, i, all) => !(x === '-progress' || all[i - 1] === '-progress' || x === '-stats_period' || all[i - 1] === '-stats_period'));
      const crf = args.indexOf('-crf');
      if (crf >= 0) args.splice(crf, 2, '-qp', '0');
      run(args, 300_000);
    }
    const raw = run(['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const frame = (f: number) => raw.subarray(f * W * H * 3, (f + 1) * W * H * 3);
    const clip = ed.doc.clips.find((c) => c.id === 't1')!;
    let checked = 0;
    for (let f = 10; f < 50; f += 1) {
      // THE numbers the preview's transform uses.
      const m = textMotionAt(clip, f, 40, 20);
      const w = Math.max(2, Math.round(40 * m.scale));
      const x0 = Math.round(80 + m.x - w / 2);
      const yc = Math.round(45 + m.y);
      const px = frame(f);
      if (m.opacity >= 0.95) {
        let a = -1;
        let b = -1;
        for (let x = 0; x < W; x += 1) {
          if (px[(yc * W + x) * 3] > 128) {
            if (a < 0) a = x;
            b = x + 1;
          }
        }
        expect(Math.abs(a - Math.max(0, x0)), `frame ${f} left`).toBeLessThanOrEqual(1);
        expect(Math.abs(b - Math.min(W, x0 + w)), `frame ${f} right`).toBeLessThanOrEqual(1);
        checked += 1;
      } else {
        // Faded: the middle is between the background (0x20) and white by the core's opacity.
        const v = px[(yc * W + Math.round(80 + m.x)) * 3];
        expect(Math.abs(v - (32 + (255 - 32) * m.opacity)), `frame ${f} opacity`).toBeLessThan(14);
      }
    }
    expect(checked).toBeGreaterThan(25);
    // Before and after the clip: no title.
    expect(frame(5)[(45 * W + 80) * 3]).toBeLessThan(60);
    expect(frame(55)[(45 * W + 80) * 3]).toBeLessThan(60);
  });
});
