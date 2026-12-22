/**
 * Timelines, effects and text animations working together.
 *  - masks, clip frames, chroma keys, text animations, counters, shapes and transition effects live on
 *    clips, so they duplicate with a timeline and replay exactly inside a version (Accept);
 *  - the seamless loop's copy carries the opening clip's mask, frame and key (and its mask keyframes);
 *  - the export's per-frame segment cuts (transition effects) and the mask pictures agree on frames.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  Editor,
  MAIN_TIMELINE_ID,
  allTimelines,
  checkLoop,
  crossfadeLead,
  effectShapeAt,
  planSeamlessLoop,
  previewMerge,
  timelineData,
  validateProjectFile,
  viewOf,
  withTransitionFx,
  type Author,
  type Clip,
  type ClipMask,
  type CommandBody,
  type MediaItem,
} from '../../src/core';
import { buildExportPlan, planRuns } from '../../src/main/export/plan';
import { prepareEffectRasters } from '../../src/main/export/effectRasters';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const F = 30;

const RING: ClipMask = { shape: 'ellipse', x: 0, y: 0, width: 0.6, height: 0.6, rotation: 0, feather: 0.02 };

/** A talking-head reel: two clips of one file, a title on a text track, at 160x90 (small for the export checks). */
function project() {
  const ed = new Editor();
  const exec = (body: CommandBody, author: Author = USER, timeline?: string) => ed.apply(body, { author, baseVersion: ed.version, ...(timeline ? { timeline } : {}) });
  exec({ type: 'setSettings', settings: { fps: F, width: 160, height: 90 } });
  const talk: MediaItem = { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: false, width: 160, height: 90, fps: F }, proxy: null };
  exec({ type: 'addMedia', media: talk });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'v1', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 150 } });
  // v2 has footage before its in point: a transition effect's handle.
  exec({ type: 'addClip', clip: { id: 'v2', trackId: video, mediaId: 'talk', start: 150, in: 200, out: 350 } });
  exec({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
  exec({ type: 'addClip', clip: { id: 't1', trackId: 'tx', mediaId: null, text: 'STOP scrolling', start: 0, in: 0, out: 60 } });
  exec({ type: 'addClip', clip: { id: 'n1', trackId: 'tx', mediaId: null, text: '{n} views', start: 60, in: 0, out: 60 } });
  return { ed, exec, talk };
}

/** Everything these features put on a clip, as `exec` runs it (on a timeline or a version). */
function decorate(exec: (b: CommandBody) => unknown) {
  exec({ type: 'setMask', clipId: 'v1', mask: RING });
  exec({ type: 'setKeyframes', clipId: 'v1', keyframes: { maskX: [{ at: 0, value: -0.2, ease: 'linear' }, { at: 40, value: 0.2 }] } });
  exec({ type: 'setFrameStyle', clipId: 'v1', style: { border: { width: 6, color: '#d4a62a' }, shadow: { color: '#000000', opacity: 0.5, blur: 12, x: 0, y: 6 } } });
  exec({ type: 'setChromaKey', clipId: 'v2', key: { color: '#00ff00', strength: 0.12, softness: 0.08, spill: 0.5 } });
  exec({ type: 'setTextAnimation', clipId: 't1', animation: { in: { preset: 'slam', length: 15 }, out: { preset: 'fade', length: 6 } } });
  exec({ type: 'setCounter', clipId: 'n1', counter: { from: 0, to: 10000, length: 30 } });
  exec({ type: 'setClipTransition', clipId: 'v2', edge: 'in', kind: 'crossfade', length: 9, effect: 'whip', direction: 'right' });
}

/** What these features keep on each clip (by id), to compare two timelines. */
function looks(clips: readonly Clip[]) {
  return Object.fromEntries(
    clips.map((c) => [c.id, { start: c.start, in: c.in, out: c.out, trackId: c.trackId, mask: c.mask, frameStyle: c.frameStyle, chromaKey: c.chromaKey, keyframes: c.keyframes, textAnim: c.textAnim, counter: c.counter, shape: c.shape, transitionIn: c.transitionIn, opacity: c.opacity, muted: c.muted }]),
  );
}

describe('features together: timelines', () => {
  it('a duplicate carries masks, frames, keys, text animations, counters and transition effects, and changes on its own', () => {
    const { ed, exec } = project();
    decorate(exec);
    exec({ type: 'addTimeline', timeline: { id: 'h2', name: 'Hook 2' }, from: MAIN_TIMELINE_ID });
    const main = timelineData(ed.doc, MAIN_TIMELINE_ID)!;
    const copy = timelineData(ed.doc, 'h2')!;
    expect(looks(copy.clips)).toEqual(looks(main.clips));
    expect(copy.clips.find((c) => c.id === 'v2')!.transitionIn).toEqual({ kind: 'crossfade', length: 9, effect: 'whip', direction: 'right' });
    // Changing the copy's mask, key and title animation leaves Main alone.
    const before = structuredClone(main);
    exec({ type: 'setMask', clipId: 'v1', mask: { ...RING, shape: 'heart' } }, USER, 'h2');
    exec({ type: 'setChromaKey', clipId: 'v2', key: null }, USER, 'h2');
    exec({ type: 'setTextAnimation', clipId: 't1', animation: { in: { preset: 'pop', length: 10 } } }, USER, 'h2');
    expect(timelineData(ed.doc, MAIN_TIMELINE_ID)).toEqual(before);
    expect(timelineData(ed.doc, 'h2')!.clips.find((c) => c.id === 'v1')!.mask!.shape).toBe('heart');
    // Saved with every timeline and opened again: the effects of a timeline that is not shown are checked and kept.
    const again = new Editor(validateProjectFile(JSON.parse(JSON.stringify(ed.toFile()))));
    expect(looks(timelineData(again.doc, 'h2')!.clips)).toEqual(looks(timelineData(ed.doc, 'h2')!.clips));
    // Export all draws each timeline's own mask (viewOf is what it exports).
    const m = ed.doc.media[0];
    expect(effectShapeAt(viewOf(ed.doc, 'h2').clips.find((c) => c.id === 'v1')!, m, ed.doc.settings, 0)!.mask!.shape).toBe('heart');
    expect(effectShapeAt(viewOf(ed.doc, MAIN_TIMELINE_ID).clips.find((c) => c.id === 'v1')!, m, ed.doc.settings, 0)!.mask!.shape).toBe('ellipse');
  });

  it('a version replays every one of these changes on Accept, the seamless loop included, onto the person\'s latest edits', () => {
    const { ed, exec } = project();
    exec({ type: 'addTimeline', timeline: { id: 'p1', name: "Claude's version" }, from: MAIN_TIMELINE_ID, proposal: true }, AGENT);
    decorate((b) => exec(b, AGENT, 'p1'));
    // The loop, planned on the version as it is (the opening clip has its mask now).
    let n = 0;
    const loop = planSeamlessLoop(viewOf(ed.doc, 'p1'), 10, (k) => `${k === 'track' ? 'lt' : 'lc'}${(n += 1)}`);
    exec({ type: 'batch', label: 'Made a seamless loop', commands: loop.commands }, AGENT, 'p1');
    const proposed = structuredClone(allTimelines(ed.doc).find((t) => t.id === 'p1')!.data);
    // Main is untouched until Accept.
    expect(ed.doc.clips.find((c) => c.id === 'v1')!.mask).toBeUndefined();
    // Meanwhile the person retypes the title on Main.
    exec({ type: 'setClipText', clipId: 't1', text: 'WAIT for it' });
    expect(previewMerge(ed.doc, 'p1').clashes).toEqual([]);
    exec({ type: 'acceptProposal', proposalId: 'p1' });
    expect(looks(ed.doc.clips)).toEqual(looks(proposed.clips));
    expect(ed.doc.clips.find((c) => c.id === 't1')!.text).toBe('WAIT for it');
    const copy = ed.doc.clips.find((c) => c.id === loop.copyId)!;
    expect(copy.mask).toEqual(RING);
    expect(checkLoop(ed.doc).continuous).toBe(true);
    // One undo step takes it all back.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 'v1')!.mask).toBeUndefined();
    expect(ed.doc.clips.some((c) => c.id === loop.copyId)).toBe(false);
  });
});

describe('features together: the seamless loop', () => {
  it('the copy carries the opening clip\'s mask, frame, key and mask keyframes: the same mask on the same footage frame', () => {
    const { ed, exec, talk } = project();
    decorate(exec);
    exec({ type: 'setChromaKey', clipId: 'v1', key: { color: '#00ff00', strength: 0.1, softness: 0.1, spill: 0.4 } });
    const opening = structuredClone(ed.doc.clips.find((c) => c.id === 'v1')!);
    let n = 0;
    const loop = planSeamlessLoop(ed.doc, 10, (k) => `${k === 'track' ? 'lt' : 'lc'}${(n += 1)}`);
    exec({ type: 'batch', label: 'Made a seamless loop', commands: loop.commands });
    const copy = ed.doc.clips.find((c) => c.id === loop.copyId)!;
    expect(copy.mask).toEqual(opening.mask);
    expect(copy.frameStyle).toEqual(opening.frameStyle);
    expect(copy.chromaKey).toEqual(opening.chromaKey);
    expect(copy.keyframes?.maskX).toEqual(opening.keyframes?.maskX);
    // Footage without sound: the copy is not marked muted (a clip of a silent file can't be).
    expect(copy.muted).toBeUndefined();
    // Frame j of the copy is footage frame j, as it was on the opening clip: the same mask picture.
    for (let j = 0; j < 10; j += 1) expect(effectShapeAt(copy, talk, ed.doc.settings, copy.start + j)).toEqual(effectShapeAt(opening, talk, ed.doc.settings, opening.start + j));
    expect(checkLoop(ed.doc).continuous).toBe(true);
  });
});

describe('features together: the export', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('a keyframed mask on a clip with a whip in: segments cut at the effect, and each reads the mask picture of its own first frame', async () => {
    const { ed, exec } = project();
    exec({ type: 'setMask', clipId: 'v2', mask: RING });
    // The mask moves on every frame, through the transition and after it.
    exec({ type: 'setKeyframes', clipId: 'v2', keyframes: { maskX: [{ at: 180, value: -0.3, ease: 'linear' }, { at: 260, value: 0.3 }] } });
    exec({ type: 'setClipTransition', clipId: 'v2', edge: 'in', kind: 'crossfade', length: 9, effect: 'whip' });
    const workDir = mkdtempSync(join(tmpdir(), 'cutroom-r2-joins-'));
    dirs.push(workDir);
    const effects = await prepareEffectRasters(ed.doc, workDir);
    const set = effects.get('v2')!;
    const v2 = ed.doc.clips.find((c) => c.id === 'v2')!;
    // The pictures start at the clip's first frame shown: under the transition, before its start.
    expect(set).toMatchObject({ animated: true, first: v2.start - crossfadeLead(v2) });
    expect(set.first).toBe(141);
    const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), workDir, effects }, join(workDir, 'out.mp4'));
    // The effect's frames [141, 150) are a segment of their own (on the unit grid, outwards).
    const tfx = withTransitionFx(ed.doc).clips.find((c) => c.id === 'v2')!.tfx!;
    expect(tfx[0].from).toBe(141);
    expect(plan.segments.some((s) => s.from <= 141 && s.to >= 150)).toBe(true);
    expect(plan.segments.some((s) => s.from < 141 && s.to > 141 && s.to < 150)).toBe(false);
    const runs = planRuns(plan);
    let checked = 0;
    plan.segments.forEach((seg, i) => {
      const args = runs[i].args;
      const at = args.findIndex((a, k) => a === '-i' && /effects-v2/.test(args[k + 1] ?? ''));
      const visible = seg.from < set.first + set.count && seg.to > set.first;
      if (!visible) {
        expect(at, `segment ${seg.from}-${seg.to}`).toBe(-1);
        return;
      }
      expect(at, `segment ${seg.from}-${seg.to}`).toBeGreaterThan(0);
      // The image sequence opens on the picture of the segment's first frame the clip shows.
      const k = args.lastIndexOf('-start_number', at);
      expect(Number(args[k + 1]), `segment ${seg.from}-${seg.to}`).toBe(Math.max(seg.from, set.first) - set.first);
      checked += 1;
    });
    expect(checked).toBeGreaterThanOrEqual(2);
  });
});
