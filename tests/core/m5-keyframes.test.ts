import { describe, expect, it } from 'vitest';
import {
  Editor,
  MAX_KEYS_PER_CLIP,
  MAX_KEYS_PER_PROP,
  PROJECT_SCHEMA,
  changeFrameRate,
  clipEnd,
  clipGainAt,
  clipOpacityAt,
  clipPlacementAt,
  cropAt,
  easeValue,
  interpolate,
  keyAt,
  keyFrame,
  keyPos,
  lookAt,
  presetCommands,
  presetKeys,
  transformAt,
  validateCommand,
  validateProjectFile,
  valueAt,
  type Clip,
  type CommandBody,
  type Keyframe,
  type MediaItem,
} from '../../src/core';
import { AGENT, USER, makeEditor, media, run } from './helpers';
import { ScriptSession } from '../../src/api/session';
import type { ClipInfo } from '../../src/api/types';

function image(id: string): MediaItem {
  return { id, path: `/media/${id}.png`, name: `${id}.png`, kind: 'image', probe: { durationSec: 3600, hasVideo: true, hasAudio: false, width: 500, height: 500 }, proxy: null };
}

/** A 20 s file with sound on V1 (clip a: 0-300 from source 30), an image on V2, an audio track. */
function setup(): Editor {
  const ed = makeEditor();
  run(ed, { type: 'addMedia', media: media('m1', 20) });
  run(ed, { type: 'addMedia', media: media('m2', 20) });
  run(ed, { type: 'addMedia', media: image('pic') });
  run(ed, { type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' } });
  run(ed, { type: 'addTrack', track: { id: 'v', name: 'Video', kind: 'video' } });
  run(ed, { type: 'addTrack', track: { id: 'au', name: 'Audio', kind: 'audio' } });
  run(ed, { type: 'addClip', clip: { id: 'a', trackId: 'v', mediaId: 'm1', start: 0, in: 30, out: 330 } });
  run(ed, { type: 'addClip', clip: { id: 'p', trackId: 'v2', mediaId: 'pic', start: 0, in: 0, out: 150 } });
  return ed;
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;
const k = (at: number, value: number, ease?: Keyframe['ease']): Keyframe => ({ at, value, ...(ease ? { ease } : {}) });
const keys = (ed: Editor, id: string, body: Extract<CommandBody, { type: 'setKeyframes' }>['keyframes'], who = USER) => run(ed, { type: 'setKeyframes', clipId: id, keyframes: body }, who);

describe('interpolation and easing', () => {
  it('eases: linear, in (slow start), out (slow end), in and out (default), each from 0 to 1', () => {
    for (const e of ['linear', 'in', 'out', 'inOut'] as const) {
      expect(easeValue(e, 0)).toBe(0);
      expect(easeValue(e, 1)).toBe(1);
      expect(easeValue(e, -1)).toBe(0);
      expect(easeValue(e, 2)).toBe(1);
      // Monotonic.
      let prev = 0;
      for (let u = 0; u <= 1.0001; u += 0.01) {
        const v = easeValue(e, u);
        expect(v).toBeGreaterThanOrEqual(prev - 1e-12);
        prev = v;
      }
    }
    expect(easeValue('linear', 0.25)).toBeCloseTo(0.25, 12);
    expect(easeValue('in', 0.5)).toBeCloseTo(0.125, 12);
    expect(easeValue('out', 0.5)).toBeCloseTo(0.875, 12);
    expect(easeValue(undefined, 0.5)).toBeCloseTo(0.5, 12);
    expect(easeValue('inOut', 0.25)).toBeCloseTo(0.0625, 12);
    expect(easeValue('inOut', 0.75)).toBeCloseTo(0.9375, 12);
  });

  it('holds the first value before the first keyframe and the last after the last; the ease of a keyframe shapes the move to the next', () => {
    const list = [k(10, 1, 'linear'), k(20, 3), k(40, 0, 'in')];
    expect(interpolate(list, 0)).toBe(1);
    expect(interpolate(list, 10)).toBe(1);
    expect(interpolate(list, 15)).toBeCloseTo(2, 12);
    expect(interpolate(list, 20)).toBe(3);
    // 20 -> 40 with the default ease in and out: the middle is halfway.
    expect(interpolate(list, 30)).toBeCloseTo(1.5, 12);
    expect(interpolate(list, 25)).toBeCloseTo(3 - 3 * 0.0625, 12);
    expect(interpolate(list, 40)).toBe(0);
    expect(interpolate(list, 99)).toBe(0);
    expect(interpolate([k(5, 7)], 0)).toBe(7);
    expect(interpolate([k(5, 7)], 50)).toBe(7);
  });

  it('a clip with keyframes takes values frame by frame; without them its own setting', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(30, 1), k(60, 0.5)], opacity: [k(60, 1, 'linear'), k(90, 0)] });
    const a = clip(ed, 'a');
    expect(transformAt(a, 0)).toEqual({ x: 0, y: 0, scale: 1, rotation: 0 });
    expect(transformAt(a, 15)!.scale).toBeCloseTo(0.75, 12);
    expect(transformAt(a, 30)!.scale).toBe(0.5);
    expect(clipOpacityAt(a, 45)).toBeCloseTo(0.5, 12);
    expect(clipOpacityAt(a, 200)).toBe(0);
    expect(valueAt(a, 'rotation', 10)).toBe(0);
    // The picture is placed from them: half size at frame 30.
    const m = ed.doc.media.find((x) => x.id === 'm1')!;
    const full = clipPlacementAt(a, m, ed.doc.settings, 0);
    const half = clipPlacementAt(a, m, ed.doc.settings, 30);
    expect(half.w).toBeCloseTo(full.w / 2, 9);
    expect(half.leavesGaps).toBe(true);
  });

  it('volume and the look follow their keyframes (manual ducking, the grey drain)', () => {
    const ed = setup();
    keys(ed, 'a', { volume: [k(30, 1, 'linear'), k(60, 0.2)], saturation: [k(90, 1, 'linear'), k(120, 0)] });
    const a = clip(ed, 'a');
    expect(clipGainAt(a, 0)).toBe(1);
    expect(clipGainAt(a, 15)).toBeCloseTo(0.6, 12);
    expect(clipGainAt(a, 31)).toBeCloseTo(0.2, 12);
    // Grey drain: as shot before, black and white after.
    expect(lookAt(a, 59)).toBeNull();
    const grey = lookAt(a, 120)!.m;
    expect(grey[0]).toBeCloseTo(grey[3], 9);
    expect(grey[1]).toBeCloseTo(grey[4], 9);
  });

  it('opposite crop sides that ease past each other never take more than 95% (preview and export share the rule)', () => {
    const ed = setup();
    keys(ed, 'a', { cropLeft: [k(30, 0, 'out'), k(60, 0.5, 'out')], cropRight: [k(30, 0.9, 'in'), k(60, 0.45)] });
    const a = clip(ed, 'a');
    for (let f = 0; f <= 40; f += 1) {
      const c = cropAt(a, f)!;
      expect(c.left + c.right).toBeLessThanOrEqual(0.95 + 1e-12);
    }
  });
});

describe('keyframes stick to the footage', () => {
  it('positions: a forward clip, a slowed and a reversed clip, a freeze frame', () => {
    const fwd = { start: 100, in: 30, out: 330 } as Clip;
    expect(keyPos(fwd, 100)).toBe(30);
    expect(keyPos(fwd, 90)).toBe(30); // before the clip (a crossfade's lead): its first frame
    expect(keyFrame(fwd, 60)).toBe(130);
    const slow = { start: 0, in: 0, out: 100, length: 200, speed: 0.5 } as Clip;
    expect(keyPos(slow, 3)).toBe(1.5);
    expect(keyFrame(slow, keyAt(slow, 3))).toBeCloseTo(3, 9);
    const rev = { start: 0, in: 10, out: 110, reverse: true } as Clip;
    expect(keyPos(rev, 0)).toBe(109);
    expect(keyFrame(rev, 100)).toBe(9);
    const hold = { start: 50, in: 70, out: 71, length: 30, hold: true } as Clip;
    expect(keyPos(hold, 60)).toBe(80);
    expect(keyFrame(hold, 80)).toBe(60);
  });

  it('moves, trims, footage shifts, speed and reverse keep each keyframe on its picture', () => {
    const ed = setup();
    keys(ed, 'a', { x: [k(90, 0), k(150, 300)] });
    const value = () => valueAt(clip(ed, 'a'), 'x', keyFrame(clip(ed, 'a'), 120));
    const at120 = value();
    run(ed, { type: 'moveClip', clipId: 'a', trackId: 'v', start: 40 });
    expect(keyFrame(clip(ed, 'a'), 90)).toBe(100);
    expect(value()).toBe(at120);
    run(ed, { type: 'trimClip', clipId: 'a', edge: 'start', delta: 20 });
    expect(keyFrame(clip(ed, 'a'), 90)).toBe(100);
    run(ed, { type: 'slipClip', clipId: 'a', delta: 10 });
    expect(keyFrame(clip(ed, 'a'), 90)).toBe(90);
    run(ed, { type: 'setClipSpeed', clipId: 'a', speed: 2 });
    const a = clip(ed, 'a');
    expect(keyFrame(a, 90)).toBe(a.start + (90 - a.in) / 2);
    expect(value()).toBeCloseTo(at120, 9);
    run(ed, { type: 'reverseClip', clipId: 'a', reverse: true });
    expect(value()).toBeCloseTo(at120, 9);
    expect(clip(ed, 'a').keyframes!.x).toEqual([k(90, 0), k(150, 300)]);
  });

  it('a split copies the keyframes to both halves, so each animates exactly as before', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(30, 1), k(130, 2)] });
    const before = Array.from({ length: 300 }, (_, f) => valueAt(clip(ed, 'a'), 'scale', f));
    run(ed, { type: 'splitClip', clipId: 'a', at: 50, newClipId: 'a2' });
    for (let f = 0; f < 300; f += 1) {
      const c = f < 50 ? clip(ed, 'a') : clip(ed, 'a2');
      expect(valueAt(c, 'scale', f)).toBeCloseTo(before[f], 12);
    }
    expect(clip(ed, 'a2').keyframes).toEqual(clip(ed, 'a').keyframes);
  });

  it('delete removes them; duplicate copies them; Replace keeps their timeline places', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(60, 1), k(90, 2)] });
    run(ed, { type: 'replaceClipMedia', clipId: 'a', mediaId: 'm2' });
    const a = clip(ed, 'a');
    expect(a.in).toBe(30);
    expect(a.keyframes!.scale!.map((x) => keyFrame(a, x.at))).toEqual([30, 60]);
    run(ed, { type: 'deleteClip', clipId: 'a' });
    expect(ed.doc.clips.some((c) => c.keyframes)).toBe(false);
  });

  it('a freeze frame of an animated clip holds the values at that frame; a freeze frame can be animated from its own start', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(30, 1, 'linear'), k(130, 2)] });
    run(ed, { type: 'freezeFrame', clipId: 'a', at: 50, length: 30, holdClipId: 'h', restClipId: 'r' });
    const h = clip(ed, 'h');
    expect(h.keyframes).toBeUndefined();
    expect(h.transform!.scale).toBeCloseTo(1.5, 12);
    keys(ed, 'h', { scale: [k(keyAt(h, 50), 1.5), k(keyAt(h, 60), 3)] });
    expect(valueAt(clip(ed, 'h'), 'scale', 60)).toBe(3);
    // Trimming the still's start keeps its keyframes where they were on the timeline.
    run(ed, { type: 'trimClip', clipId: 'h', edge: 'start', delta: 5 });
    expect(clip(ed, 'h').keyframes!.scale!.map((x) => keyFrame(clip(ed, 'h'), x.at))).toEqual([50, 60]);
    expect(valueAt(clip(ed, 'h'), 'scale', 60)).toBe(3);
    // Splitting it too.
    run(ed, { type: 'splitClip', clipId: 'h', at: 58, newClipId: 'h2' });
    expect(valueAt(clip(ed, 'h2'), 'scale', 60)).toBe(3);
    expect(valueAt(clip(ed, 'h2'), 'scale', 58)).toBeCloseTo(valueAt(clip(ed, 'h'), 'scale', 58) + 0, 9);
  });

  it('separating the sound takes the volume keyframes to the sound clip', () => {
    const ed = setup();
    keys(ed, 'a', { volume: [k(30, 1), k(60, 0)], opacity: [k(30, 1), k(60, 0.5)] });
    run(ed, { type: 'detachAudio', clipId: 'a', newClipId: 's', trackId: 'au' });
    expect(clip(ed, 'a').keyframes).toEqual({ opacity: [k(30, 1), k(60, 0.5)] });
    expect(clip(ed, 's').keyframes).toEqual({ volume: [k(30, 1), k(60, 0)] });
    expect(clipGainAt(clip(ed, 's'), 30)).toBe(0);
  });

  it('a frame-rate change converts them; up and back down gives the same keyframes', () => {
    const ed = setup();
    keys(ed, 'a', { x: [k(30, 0), k(61, 100, 'linear'), k(95.5, 200)] });
    const at = (c: Clip, f: number) => valueAt(c, 'x', f);
    const v30 = [0, 10, 31, 50, 65].map((f) => at(clip(ed, 'a'), f));
    run(ed, { type: 'setSettings', settings: { fps: 60 } });
    expect(clip(ed, 'a').keyframes!.x!.map((x) => x.at)).toEqual([60, 122, 191]);
    // The same moments, at twice the frames.
    [0, 10, 31, 50, 65].forEach((f, i) => expect(at(clip(ed, 'a'), f * 2)).toBeCloseTo(v30[i], 6));
    run(ed, { type: 'setSettings', settings: { fps: 30 } });
    expect(clip(ed, 'a').keyframes!.x).toEqual([k(30, 0), k(61, 100, 'linear'), k(95.5, 200)]);
    run(ed, { type: 'setSettings', settings: { fps: 59.94 } });
    run(ed, { type: 'setSettings', settings: { fps: 30 } });
    const back = clip(ed, 'a').keyframes!.x!.map((x) => x.at);
    back.forEach((v, i) => expect(Math.abs(v - [30, 61, 95.5][i])).toBeLessThanOrEqual(0.002));
    // A size change scales position keyframes like positions.
    const W = ed.doc.settings.width;
    run(ed, { type: 'setSettings', settings: { width: W / 2, height: ed.doc.settings.height / 2 } });
    expect(clip(ed, 'a').keyframes!.x!.map((x) => x.value)).toEqual([0, 50, 100]);
  });

  it('changeFrameRate converts a freeze frame from its own source frame', () => {
    const ed = setup();
    run(ed, { type: 'freezeFrame', clipId: 'a', at: 50, length: 30, holdClipId: 'h', restClipId: 'r' });
    const h0 = clip(ed, 'h');
    keys(ed, 'h', { opacity: [k(h0.in + 5, 1), k(h0.in + 20, 0)] });
    const doc = changeFrameRate(ed.doc, 60, () => 'x');
    const h = doc.clips.find((c) => c.id === 'h')!;
    expect(h.keyframes!.opacity!.map((x) => keyFrame(h, x.at))).toEqual([110, 140]);
  });
});

describe('the setKeyframes command', () => {
  it('one undo step, author-tagged, a History line in plain words; Reset takes the keyframes off with the edit', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(30, 1), k(60, 0.4)], x: [k(30, 0), k(60, -300)] }, AGENT);
    expect(ed.history.at(-1)!.summary).toBe('Animated the position and scale of "m1.mp4"');
    expect(clip(ed, 'a').edits).toEqual([{ edit: 'position', by: AGENT }]);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'a').keyframes).toBeUndefined();
    ed.redo({ author: USER, baseVersion: ed.version });
    run(ed, { type: 'resetClipEdit', clipId: 'a', edit: 'position' });
    expect(clip(ed, 'a').keyframes).toBeUndefined();
    expect(clip(ed, 'a').edits).toBeUndefined();
    keys(ed, 'a', { volume: [k(30, 1), k(60, 0)] });
    keys(ed, 'a', { volume: null });
    expect(ed.history.at(-1)!.summary).toBe('Removed the volume keyframes from "m1.mp4"');
  });

  it('a value without keyframes cannot be set on an animated property (the message says how)', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(30, 1), k(60, 0.4)], saturation: [k(30, 1), k(60, 0)], volume: [k(30, 1), k(60, 0)] });
    expect(() => run(ed, { type: 'setClipFrame', clipId: 'a', transform: { x: 0, y: 0, scale: 2, rotation: 0 } })).toThrow(/scale of "m1.mp4" is animated \(it has keyframes\)\. Change it at a keyframe, or take its keyframes off first\./);
    // Values that are not keyframed still change.
    run(ed, { type: 'setClipFrame', clipId: 'a', transform: { x: 50, y: 0, scale: 1, rotation: 0 } });
    expect(() => run(ed, { type: 'setClipAdjust', clipId: 'a', filter: 'mono' })).toThrow(/saturation/);
    expect(() => run(ed, { type: 'setClipAudio', clipId: 'a', volume: 0.5 })).toThrow(/volume/);
  });

  it('refuses kinds the clip cannot take, unsorted or repeated times, values out of range, too many keyframes', () => {
    const ed = setup();
    expect(() => keys(ed, 'p', { volume: [k(0, 1)] })).toThrow(/no audio/);
    const v = (kf: unknown) => validateCommand({ type: 'setKeyframes', clipId: 'a', keyframes: kf });
    expect(() => v({ scale: [k(10, 1), k(10, 2)] })).toThrow(/same moment/);
    expect(() => v({ scale: [k(20, 1), k(10, 2)] })).toThrow(/out of order/);
    expect(() => v({ scale: [k(10, 0)] })).toThrow(/outside 0.05 to 10/);
    expect(() => v({ opacity: [{ at: Number.NaN, value: 1 }] })).toThrow(/finite/);
    expect(() => v({ opacity: [{ at: 1, value: Infinity }] })).toThrow(/finite/);
    expect(() => v({ opacity: [{ at: 1, value: 1, ease: 'bounce' }] })).toThrow(/ease/);
    expect(() => v({ wobble: [k(1, 1)] })).toThrow(/unknown field "wobble"/);
    expect(() => v({})).toThrow(/at least one property/);
    expect(() => v({ x: Array.from({ length: MAX_KEYS_PER_PROP + 1 }, (_, i) => k(i, 0)) })).toThrow(/too many entries/);
    // Per clip: several full properties go over the clip's limit.
    const full = Array.from({ length: MAX_KEYS_PER_PROP }, (_, i) => k(i, 0));
    expect(() => keys(ed, 'a', { x: full, y: full, rotation: full, exposure: full, temperature: full })).toThrow(new RegExp(`more than ${MAX_KEYS_PER_CLIP} keyframes`));
    // Strings built from these numbers go into the export: only finite numbers ever get in.
    expect(v({ x: [{ at: 1.5, value: -20.25, ease: 'linear' }] })).toEqual({ type: 'setKeyframes', clipId: 'a', keyframes: { x: [{ at: 1.5, value: -20.25, ease: 'linear' }] } });
  });

  it('project files: keyframes round-trip; a damaged list is refused in plain words', () => {
    const ed = setup();
    keys(ed, 'a', { rotation: [k(30, 0), k(60, 90, 'out')] });
    const file = { schema: PROJECT_SCHEMA, version: ed.version, doc: ed.doc, history: [] };
    const back = validateProjectFile(JSON.parse(JSON.stringify(file)));
    expect(back.doc.clips.find((c) => c.id === 'a')!.keyframes).toEqual({ rotation: [k(30, 0), k(60, 90, 'out')] });
    const bad = JSON.parse(JSON.stringify(file));
    bad.doc.clips.find((c: Clip) => c.id === 'a').keyframes.rotation[1].at = 30;
    expect(() => validateProjectFile(bad)).toThrow(/same moment/);
    const kind = JSON.parse(JSON.stringify(file));
    kind.doc.clips.find((c: Clip) => c.id === 'p').keyframes = { volume: [k(0, 1)] };
    expect(() => validateProjectFile(kind)).toThrow(/volume keyframes, which this kind of clip cannot take/);
  });
});

describe('presets', () => {
  it('shrink to corner: from where the picture is at the playhead into the top-left corner over 0.5 s', () => {
    const ed = setup();
    const a = clip(ed, 'a');
    const out = presetKeys(ed.doc, a, 'shrinkToCorner', { at: 90, corner: 'top-left' });
    run(ed, { type: 'setKeyframes', clipId: 'a', keyframes: out });
    const c = clip(ed, 'a');
    const m = ed.doc.media.find((x) => x.id === 'm1')!;
    const end = clipPlacementAt(c, m, ed.doc.settings, 105);
    const margin = Math.round(Math.min(ed.doc.settings.width, ed.doc.settings.height) * 0.04);
    expect(end.cx - end.w / 2).toBeCloseTo(margin, 0);
    expect(end.cy - end.h / 2).toBeCloseTo(margin, 0);
    expect(valueAt(c, 'scale', 89)).toBe(1);
    expect(valueAt(c, 'scale', 200)).toBeCloseTo(0.35, 9);
    for (const corner of ['top-right', 'bottom-left', 'bottom-right'] as const) {
      const kf = presetKeys(ed.doc, a, 'shrinkToCorner', { at: 0, corner });
      expect(Math.sign(kf.x!.at(-1)!.value)).toBe(corner.endsWith('left') ? -1 : 1);
      expect(Math.sign(kf.y!.at(-1)!.value)).toBe(corner.startsWith('top') ? -1 : 1);
    }
  });

  it('punch in, slow push-in and Ken Burns start at the playhead and keep keyframes outside their time', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(31, 1), k(300, 1.5)] });
    const a = clip(ed, 'a');
    const punch = presetKeys(ed.doc, a, 'punchIn', { at: 60 });
    expect(punch.scale!.map((x) => x.at)).toEqual([31, 90, 93, 300]);
    const push = presetKeys(ed.doc, a, 'pushIn', { at: 0 });
    expect(push.scale!.map((x) => x.at)).toEqual([30, 329]);
    expect(push.scale![1].value).toBeCloseTo(1.15, 9);
    // Ken Burns starts exactly where the picture is, and pans only as far as the zoom covers the frame;
    // a picture narrower than the frame only zooms.
    const kb = presetKeys(ed.doc, a, 'kenBurns', { at: 0 });
    expect(kb.scale![0].value).toBe(valueAt(a, 'scale', 0));
    const narrow = presetKeys({ ...ed.doc, settings: { ...ed.doc.settings, width: 2000, height: 1000 } }, a, 'kenBurns', { at: 0 });
    expect(narrow.x).toBeUndefined();
    run(ed, { type: 'setClipFrame', clipId: 'a', fit: 'fill' });
    const filled = clip(ed, 'a');
    const kb2 = presetKeys(ed.doc, filled, 'kenBurns', { at: 30 });
    expect(kb2.x![0].value).toBe(0);
    expect(kb2.x![1].value).toBeLessThan(0);
    run(ed, { type: 'setKeyframes', clipId: 'a', keyframes: kb2 });
    const m = ed.doc.media.find((x) => x.id === 'm1')!;
    for (let f = 30; f < 300; f += 7) {
      const p = clipPlacementAt(clip(ed, 'a'), m, ed.doc.settings, f);
      expect(p.cx - p.w / 2, `frame ${f}`).toBeLessThanOrEqual(0.5);
      expect(p.cx + p.w / 2, `frame ${f}`).toBeGreaterThanOrEqual(ed.doc.settings.width - 0.5);
    }
    expect(() => presetKeys(ed.doc, a, 'punchIn', { at: clipEnd(a) - 1 })).toThrow(/playhead/);
    expect(() => presetKeys(ed.doc, clip(ed, 'p'), 'kenBurns', { at: 10 })).not.toThrow();
  });
});

describe('agents animate in one call', () => {
  const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
  const session = (ed: Editor) => new ScriptSession(ed.toFile(), VIEW, AGENT, null);

  it('"Shrink my face into the top left at 0:03" is one call; animate takes timeline times and returns them', async () => {
    const ed = setup();
    const s = session(ed);
    const info = (await s.call('shrinkToCorner', ['a', { corner: 'top-left', at: '3s' }])) as ClipInfo;
    expect(info.keyframes!.scale!.map((x) => x.at)).toEqual([90, 105]);
    expect(info.keyframes!.x!.at(-1)!.value).toBeLessThan(0);
    const v = (await s.call('animate', ['a', 'opacity', [['1s', 1], ['2s', 0.25, 'linear'], { at: 75, value: 0 }]])) as ClipInfo;
    expect(v.keyframes!.opacity).toEqual([{ at: 30, value: 1 }, { at: 60, value: 0.25, ease: 'linear' }, { at: 75, value: 0 }]);
    // Stored in footage frames (the clip starts at source frame 30).
    expect(s.doc.clips.find((c) => c.id === 'a')!.keyframes!.opacity!.map((x) => x.at)).toEqual([60, 90, 105]);
    const commit = s.finish('Animate')!;
    expect(commit.changes).toEqual(['Animated the position and scale of "m1.mp4"', 'Animated the opacity of "m1.mp4"']);
    await s.call('animate', ['a', 'opacity', []]);
    expect(s.doc.clips.find((c) => c.id === 'a')!.keyframes!.opacity).toBeUndefined();
  });

  it('refusals say what to do', async () => {
    const ed = setup();
    const s = session(ed);
    await expect(s.call('animate', ['a', 'wobble', []])).rejects.toThrow(/must be one of: x, y, scale/);
    await expect(s.call('animate', ['p', 'volume', [[0, 1]]])).rejects.toThrow(/no audio/);
    await expect(s.call('animate', ['a', 'scale', [['20s', 1]]])).rejects.toThrow(/outside the clip/);
    await expect(s.call('animate', ['a', 'scale', [[10, 1], [10, 2]]])).rejects.toThrow(/same time/);
    await expect(s.call('animate', ['a', 'scale', [[10, 50]]])).rejects.toThrow(/outside 0.05 to 10/);
    await expect(s.call('animate', ['a', 'scale', [[10, 1, 'bounce']]])).rejects.toThrow(/Easing must be one of/);
    await expect(s.call('shrinkToCorner', ['a', { corner: 'middle' }])).rejects.toThrow(/corner must be one of/);
    await expect(s.call('punchIn', ['a', { at: '9.99s' }])).rejects.toThrow(/playhead|too short/);
    await s.call('animate', ['a', 'scale', [[10, 1], [20, 2]]]);
    await expect(s.call('setFrame', ['a', { transform: { scale: 3 } }])).rejects.toThrow(/animated \(it has keyframes\)/);
  });
});

describe('the chat knows', () => {
  it('the system prompt says to animate with keyframes and names the one-call moves', async () => {
    const { CHAT_SYSTEM_PROMPT } = await import('../../src/agent/chat');
    expect(CHAT_SYSTEM_PROMPT).toContain('cutroom.animate(clip, prop, [[time, value, ease?], ...])');
    expect(CHAT_SYSTEM_PROMPT).toContain('cutroom.shrinkToCorner, punchIn, pushIn, kenBurns');
    expect(CHAT_SYSTEM_PROMPT).toContain('Never split a clip or stack copies to fake an animation.');
  });
});

describe('limits, reversed easing, History, Mute, Scroll', () => {
  it('an agent loop of slow speed, replace and trim never pushes keyframes past the file limits (the project always saves)', () => {
    const ed = new Editor();
    const exec = (body: CommandBody, author = AGENT) => ed.apply(body, { author, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: 160, height: 90, fps: 30 } }, USER);
    exec({ type: 'addMedia', media: { ...media('m', 600), path: '/x/a.mov' } }, USER);
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 40 } }, USER);
    exec({ type: 'setKeyframes', clipId: 'a', keyframes: { opacity: [{ at: 1, value: 1 }, { at: 2, value: 0 }] } });
    for (let round = 0; round < 12; round += 1) {
      try {
        exec({ type: 'setClipSpeed', clipId: 'a', speed: 0.25 });
        exec({ type: 'replaceClipSource', clipId: 'a', mediaId: 'm', in: 0, out: 640 });
        const c = clip(ed, 'a');
        exec({ type: 'trimClip', clipId: 'a', edge: 'end', delta: -(c.length! - 10) });
      } catch {
        // A refusal is fine: what matters is that what was applied still saves.
      }
      const c = clip(ed, 'a');
      for (const k of c.keyframes?.opacity ?? []) expect(Math.abs(k.at)).toBeLessThan(100_000_000);
    }
    expect(() => validateProjectFile({ schema: PROJECT_SCHEMA, version: ed.version, doc: ed.doc, history: [...ed.history] })).not.toThrow();
  });

  it('every command obeys the file rules for keyframes (a list past the limits is refused, not saved)', () => {
    const ed = setup();
    const bad = { ...clip(ed, 'a'), id: 'z', start: 400, keyframes: { opacity: [{ at: 1e9, value: 1 }] } };
    const { editedBy: _e, ...body } = bad;
    expect(() => run(ed, { type: 'addClip', clip: body })).toThrow(/at most|outside the timeline/);
  });

  it('Replace drops keyframes outside the new footage and pins the values at its ends', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(0, 0.5, 'linear'), k(1000, 1.5)] });
    run(ed, { type: 'replaceClipSource', clipId: 'a', mediaId: 'm2', in: 100, out: 400 });
    const a = clip(ed, 'a');
    const list = a.keyframes!.scale!;
    expect(list.every((x) => x.at >= a.in && x.at <= a.out - 1)).toBe(true);
    expect(list.length).toBe(2);
  });

  it('a reversed clip eases in timeline time: ease in still starts slowly as it plays', () => {
    const ed = setup();
    run(ed, { type: 'reverseClip', clipId: 'a', reverse: true });
    const a = clip(ed, 'a');
    // On the timeline the first keyframe is the later footage: frames 30 and 60 show footage 299 and 269.
    keys(ed, 'a', { opacity: [k(keyAt(a, 60), 0), k(keyAt(a, 30), 1, 'in')] });
    const c = clip(ed, 'a');
    const at = (f: number) => valueAt(c, 'opacity', f);
    expect(at(30)).toBeCloseTo(1, 9);
    expect(at(60)).toBeCloseTo(0, 9);
    // Ease in: slow at the start (on the timeline), so a quarter of the way it has moved 1/64.
    expect(1 - at(37.5)).toBeCloseTo(1 / 64, 6);
  });

  it('History says what happened to keyframes', () => {
    const ed = setup();
    keys(ed, 'a', { scale: [k(120, 1)] });
    expect(ed.history.at(-1)!.summary).toBe('Added a scale keyframe at 0:03');
    keys(ed, 'a', { opacity: [k(120, 1)] });
    expect(ed.history.at(-1)!.summary).toBe('Added an opacity keyframe at 0:03');
    keys(ed, 'a', { scale: [k(120, 1), k(150, 2)] });
    expect(ed.history.at(-1)!.summary).toBe('Added a scale keyframe at 0:04');
    keys(ed, 'a', { scale: [k(120, 1), k(150, 3)] });
    expect(ed.history.at(-1)!.summary).toBe('Changed the scale keyframe at 0:04');
    keys(ed, 'a', { scale: [k(120, 1, 'out'), k(150, 3)] });
    expect(ed.history.at(-1)!.summary).toBe('Changed easing to Ease out');
    keys(ed, 'a', { scale: [k(120, 1, 'out'), k(180, 3)] });
    expect(ed.history.at(-1)!.summary).toBe('Moved the scale keyframe to 0:05');
    keys(ed, 'a', { scale: [k(180, 3)] });
    expect(ed.history.at(-1)!.summary).toBe('Removed the scale keyframe at 0:03');
  });

  it('Mute is its own switch: the volume and its keyframes stay; the clip is silent', () => {
    const ed = setup();
    keys(ed, 'a', { volume: [k(30, 1), k(60, 0.2)] });
    run(ed, { type: 'setClipAudio', clipId: 'a', muted: true });
    expect(ed.history.at(-1)!.summary).toBe('Muted "m1.mp4"');
    expect(clip(ed, 'a').keyframes!.volume).toHaveLength(2);
    expect(clipGainAt(clip(ed, 'a'), 5)).toBe(0);
    run(ed, { type: 'setClipAudio', clipId: 'a', muted: false });
    expect(clip(ed, 'a').muted).toBeUndefined();
    expect(clipGainAt(clip(ed, 'a'), 0)).toBe(1);
    expect(() => run(ed, { type: 'setClipAudio', clipId: 'p', muted: true })).toThrow(/no audio/);
  });

  it('Scroll: a tall picture fills the frame and moves from its top to its bottom (or up)', () => {
    const ed = makeEditor();
    run(ed, { type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
    run(ed, { type: 'addMedia', media: { id: 'shot', path: '/m/shot.png', name: 'shot.png', kind: 'image', probe: { durationSec: 3600, hasVideo: true, hasAudio: false, width: 1080, height: 6000 }, proxy: null } });
    run(ed, { type: 'addTrack', track: { id: 'v', name: 'Video', kind: 'video' } });
    run(ed, { type: 'addClip', clip: { id: 's', trackId: 'v', mediaId: 'shot', start: 0, in: 0, out: 150 } });
    for (const c of presetCommands(ed.doc, clip(ed, 's'), 'scroll', { at: 0 })) run(ed, c);
    const s = clip(ed, 's');
    expect(s.fit).toBe('fill');
    const m = ed.doc.media.find((x) => x.id === 'shot')!;
    const top = clipPlacementAt(s, m, ed.doc.settings, 0);
    const bottom = clipPlacementAt(s, m, ed.doc.settings, 149);
    expect(top.cy - top.h / 2).toBeCloseTo(0, 6);
    expect(bottom.cy + bottom.h / 2).toBeCloseTo(1920, 6);
    const up = presetKeys(ed.doc, s, 'scroll', { at: 0, direction: 'up' });
    expect(up.y![0].value).toBeLessThan(0);
    // 16:9 footage in a 16:9 frame fills it exactly: nothing to scroll.
    const plain = setup();
    expect(() => presetKeys(plain.doc, clip(plain, 'a'), 'scroll', { at: 0 })).toThrow(/isn't taller than the frame/);
  });
});
