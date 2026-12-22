import { describe, expect, it } from 'vitest';
import {
  CURVE_PRESETS,
  CommandError,
  Editor,
  MAX_SPEED,
  MIN_SPEED,
  clipEnd,
  clipGainAt,
  clipLength,
  curveLength,
  curveMean,
  curveProblem,
  curvePartPoints,
  curveUnwarp,
  curveWarp,
  describeCommand,
  keyFrame,
  keyPos,
  placeCaption,
  playedFrames,
  playedToTimeline,
  presetCurve,
  sourceOffsetAt,
  speedAt,
  timelinePos,
  toClipTime,
  toTimelineTime,
  validateCommand,
  validateProjectFile,
  valueAt,
  type Author,
  type Clip,
  type MediaItem,
  type SpeedCurve,
} from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude' };

function media(id: string, sec = 60, hasAudio = true): MediaItem {
  return { id, path: `/m/${id}`, name: `${id}.mp4`, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio, fps: 30 }, proxy: null };
}

/** Video: a [0,300) from source 0-300, b right after it from source 600-660. Media is 1800 frames. */
function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  run({ type: 'addMedia', media: media('m') });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 300 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 300, in: 600, out: 660 } });
  return { ed, run, video, audio };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;

/** Every timeline frame's source frame of a clip. */
const frames = (c: Clip) => Array.from({ length: clipLength(c) }, (_, k) => toClipTime(c, c.start + k));

describe('the time map of a speed curve', () => {
  it('maps the whole clip: warp(0) = 0, warp(1) = 1, and unwarp undoes warp, for every preset', () => {
    for (const p of CURVE_PRESETS) {
      const c = presetCurve(p);
      expect(curveProblem(c)).toBeNull();
      expect(curveWarp(c, 0)).toBe(0);
      expect(curveWarp(c, 1)).toBeCloseTo(1, 12);
      for (let x = -0.3; x <= 1.3; x += 0.01) {
        expect(curveUnwarp(c, curveWarp(c, x))).toBeCloseTo(x, 9);
        if (x > 0) expect(curveWarp(c, x)).toBeGreaterThan(curveWarp(c, x - 0.01)); // always moves forwards
      }
    }
  });

  it('round-trips timeline and source frames on a curved clip, forwards and reversed', () => {
    for (const p of CURVE_PRESETS) {
      for (const reverse of [false, true]) {
        const curve = presetCurve(p);
        const c = { start: 40, in: 100, out: 400, length: curveLength(300, curve), curve, ...(reverse ? { reverse } : {}) };
        const fs = frames(c as Clip);
        expect(fs[0]).toBe(reverse ? 399 : 100);
        for (let k = 0; k < fs.length; k += 1) {
          const t = c.start + k;
          // The timeline frame where that source frame shows is at or before this frame, and shows it.
          const back = toTimelineTime(c, fs[k]);
          expect(back).toBeLessThanOrEqual(t);
          expect(toClipTime(c, back)).toBe(fs[k]);
          // Continuous: playedToTimeline undoes playedFrames.
          expect(playedToTimeline(c, playedFrames(c, k + 0.37))).toBeCloseTo(k + 0.37, 6);
          if (k > 0) expect(reverse ? fs[k] <= fs[k - 1] : fs[k] >= fs[k - 1]).toBe(true);
        }
        // The last frame shows the end of the source (to rounding of the length).
        expect(Math.abs(fs[fs.length - 1] - (reverse ? 100 : 399))).toBeLessThanOrEqual(Math.ceil(speedAt(c as Clip, clipLength(c as Clip) - 1)) + 1);
      }
    }
  });

  it('a curve with one speed gives exactly the frames of that constant speed', () => {
    for (const speed of [0.1, 0.5, 2, 7, 20, 100]) {
      const curve: SpeedCurve = { preset: 'custom', points: [{ at: 0, speed }, { at: 1, speed }] };
      const span = 3000;
      const len = curveLength(span, curve);
      expect(len).toBe(Math.max(1, Math.round(span / speed)));
      const curved = { start: 0, in: 0, out: span, length: len, curve } as Clip;
      const plain = { start: 0, in: 0, out: span, length: len, speed } as Clip;
      for (let k = 0; k < len; k += 1) expect(sourceOffsetAt(curved, k)).toBe(sourceOffsetAt(plain, k));
    }
  });

  it('the length follows the curve: source frames / mean speed', () => {
    const hero = presetCurve('hero');
    expect(curveLength(300, hero)).toBe(Math.round(300 / curveMean(hero)));
    const jump = presetCurve('jumpCut');
    expect(curveMean(jump)).toBeGreaterThan(1);
    expect(curveLength(300, jump)).toBeLessThan(300);
  });

  it('refuses bad curves', () => {
    expect(curveProblem({ preset: 'hero', points: [{ at: 0, speed: 1 }] })).toMatch(/two points/);
    expect(curveProblem({ preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 1, speed: 200 }] })).toMatch(/0.1x to 100x/);
    expect(curveProblem({ preset: 'custom', points: [{ at: 0.1, speed: 1 }, { at: 1, speed: 2 }] })).toMatch(/start at 0/);
    expect(curveProblem({ preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 2 }, { at: 0.5, speed: 2 }, { at: 1, speed: 1 }] })).toMatch(/two points at the same time/);
    expect(curveProblem({ preset: 'zoom', points: [{ at: 0, speed: 1 }, { at: 1, speed: 2 }] })).toMatch(/preset/);
    expect(curveProblem({ preset: 'custom', points: [{ at: 0, speed: 1, ease: 'bounce' }, { at: 1, speed: 2 }] })).toMatch(/ease/);
    expect(() => validateCommand({ type: 'setSpeedCurve', clipId: 'a', curve: { preset: 'hero', points: [], extra: 1 } })).toThrow(CommandError);
  });
});

describe('speed limits: 0.1x to 100x', () => {
  it('accepts 0.1x and 100x, refuses outside', () => {
    expect(MIN_SPEED).toBe(0.1);
    expect(MAX_SPEED).toBe(100);
    const { ed, run } = setup();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 100, ripple: true });
    expect(clip(ed, 'a')).toMatchObject({ length: 3, speed: 100 });
    expect(clip(ed, 'b').start).toBe(3);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 0.1, ripple: true });
    expect(clip(ed, 'a').length).toBe(3000);
    expect(() => validateCommand({ type: 'setClipSpeed', clipId: 'a', speed: 0.09 })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'setClipSpeed', clipId: 'a', speed: 101 })).toThrow(CommandError);
    expect(() => ed.apply({ type: 'setClipSpeed', clipId: 'a', speed: 150 }, { author: USER, baseVersion: ed.version })).toThrow(/at most 100/);
    // A 20x time-lapse saves and opens again.
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    expect(validateProjectFile(JSON.parse(JSON.stringify(ed.toFile()))).doc.clips.find((c) => c.id === 'a')).toMatchObject({ length: 15, speed: 20 });
  });

  it('mutes the audio above 4x by default, and turns it back on when the speed goes down', () => {
    const { ed, run } = setup();
    expect(describeCommand(ed.doc, { type: 'setClipSpeed', clipId: 'a', speed: 20 })).toMatch(/Audio is muted above 4x/);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    expect(clip(ed, 'a')).toMatchObject({ muted: true, speedMuted: true });
    expect(clipGainAt(clip(ed, 'a'), 2)).toBe(0);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 4, ripple: true });
    expect(clip(ed, 'a').muted).toBeUndefined();
    expect(clip(ed, 'a').speedMuted).toBeUndefined();
    // Turned back on by hand at 20x: it stays on (the person's choice), and plays.
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    run({ type: 'setClipAudio', clipId: 'a', muted: false });
    expect(clip(ed, 'a').muted).toBeUndefined();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 30, ripple: true });
    expect(clip(ed, 'a').muted).toBeUndefined();
    expect(clipGainAt(clip(ed, 'a'), 2)).toBe(1);
  });

  it('a clip muted by hand stays muted when the speed goes down', () => {
    const { ed, run } = setup();
    run({ type: 'setClipAudio', clipId: 'a', muted: true });
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    expect(clip(ed, 'a').speedMuted).toBeUndefined();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 1, ripple: true });
    expect(clip(ed, 'a').muted).toBe(true);
  });
});

describe('setSpeedCurve', () => {
  it('sets a preset: the length follows the curve, later clips ripple, one undo step brings it back', () => {
    const { ed, run } = setup();
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true }, AGENT);
    const a = clip(ed, 'a');
    expect(a.curve?.preset).toBe('hero');
    expect(a.speed).toBeUndefined();
    expect(a.length).toBe(curveLength(300, presetCurve('hero')));
    expect(clip(ed, 'b').start).toBe(clipEnd(a));
    expect(a.editedBy).toEqual(AGENT);
    expect(describeCommand(ed.doc, { type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero') })).toBe('Set a Hero speed curve on "m.mp4"');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'a').curve).toBeUndefined();
    expect(clip(ed, 'b').start).toBe(300);
  });

  it('a constant speed replaces the curve, and Reset takes it off and moves later clips back', () => {
    const { ed, run } = setup();
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('bullet'), ripple: true });
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true });
    expect(clip(ed, 'a').curve).toBeUndefined();
    expect(clip(ed, 'a').length).toBe(150);
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('montage'), ripple: true });
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect(clip(ed, 'a').curve).toBeUndefined();
    expect(clip(ed, 'a').length).toBeUndefined();
    expect(clip(ed, 'b').start).toBe(300);
  });

  it('refuses captions, stills and freeze frames, and a clip that would run into the next without ripple', () => {
    const { run, video } = setup();
    expect(() => run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('bullet') })).toThrow(/overlap/);
    run({ type: 'freezeFrame', clipId: 'a', at: 10, length: 30, holdClipId: 'h', restClipId: 'r' });
    expect(() => run({ type: 'setSpeedCurve', clipId: 'h', curve: presetCurve('hero') })).toThrow(/freeze frame/);
    run({ type: 'addMedia', media: { id: 'img', path: '/m/p.png', name: 'p.png', kind: 'image', probe: { durationSec: 5, hasVideo: true, hasAudio: false }, proxy: null } });
    run({ type: 'addClip', clip: { id: 'i', trackId: video, mediaId: 'img', start: 5000, in: 0, out: 60 } });
    expect(() => run({ type: 'setSpeedCurve', clipId: 'i', curve: presetCurve('hero') })).toThrow(/still/);
  });

  it('custom points with the keyframe easings; a curve saves and opens again', () => {
    const { ed, run } = setup();
    const custom: SpeedCurve = { preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 10, ease: 'in' }, { at: 1, speed: 0.5, ease: 'linear' }] };
    run({ type: 'setSpeedCurve', clipId: 'a', curve: custom, ripple: true });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(validateProjectFile(file).doc.clips.find((c) => c.id === 'a')!.curve).toMatchObject(custom);
    file.doc.clips.find((c: { id: string }) => c.id === 'a').curve.points = [];
    expect(() => validateProjectFile(file)).toThrow(/speed curve/);
  });

  it('the parts of a curve above 4x are silent; the rest plays', () => {
    const { ed, run } = setup();
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('jumpCut'), ripple: true });
    const a = clip(ed, 'a');
    expect(a.muted).toBeUndefined();
    const len = clipLength(a);
    let silent = 0;
    for (let k = 0; k < len; k += 1) {
      const g = clipGainAt(a, a.start + k);
      if (speedAt(a, k) > 4) {
        expect(g).toBe(0);
        silent += 1;
      } else expect(g).toBe(1);
    }
    expect(silent).toBeGreaterThan(0);
  });
});

describe('everything follows the curve', () => {
  it('a split keeps every frame on the same picture (both halves play their part of the curve)', () => {
    for (const reverse of [false, true]) {
      const { ed, run } = setup();
      if (reverse) run({ type: 'reverseClip', clipId: 'a', reverse: true });
      run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true });
      const before = frames(clip(ed, 'a'));
      const at = Math.round(clipLength(clip(ed, 'a')) * 0.42);
      run({ type: 'splitClip', clipId: 'a', at, newClipId: 'a2' });
      const after = [...frames(clip(ed, 'a')), ...frames(clip(ed, 'a2'))];
      expect(after.length).toBe(before.length);
      // Every frame the same picture, to one source frame (the cut's source frame is a whole frame).
      const off = after.map((f, i) => Math.abs(f - before[i]));
      expect(Math.max(...off)).toBeLessThanOrEqual(1);
    }
  });

  it('a trim keeps the frames that stay on the same picture, and trimming back gives the clip back', () => {
    const { ed, run } = setup();
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true });
    const a0 = clip(ed, 'a');
    const before = frames(a0);
    run({ type: 'trimClip', clipId: 'a', edge: 'end', delta: -20 });
    const end = frames(clip(ed, 'a'));
    end.forEach((f, i) => expect(Math.abs(f - before[i])).toBeLessThanOrEqual(1));
    run({ type: 'trimClip', clipId: 'a', edge: 'start', delta: 15 });
    const start = frames(clip(ed, 'a'));
    start.forEach((f, i) => expect(Math.abs(f - before[i + 15])).toBeLessThanOrEqual(1));
    run({ type: 'trimClip', clipId: 'a', edge: 'start', delta: -15 });
    run({ type: 'trimClip', clipId: 'a', edge: 'end', delta: 20 });
    expect(clip(ed, 'a')).toMatchObject({ in: a0.in, out: a0.out, length: a0.length });
  });

  it('keyframes are stored in source frames: they stay on their picture when a curve is set and when the clip is split', () => {
    const { ed, run } = setup();
    run({ type: 'setKeyframes', clipId: 'a', keyframes: { scale: [{ at: 60, value: 1 }, { at: 240, value: 2 }] } });
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('bullet'), ripple: true });
    const a = clip(ed, 'a');
    expect(a.keyframes!.scale!.map((k) => k.at)).toEqual([60, 240]);
    // The keyframe shows on the timeline frame whose picture is source frame 60.
    const f60 = keyFrame(a, 60);
    expect(keyPos(a, f60)).toBeCloseTo(60, 6);
    expect(toClipTime(a, Math.ceil(f60 - 1e-9))).toBeGreaterThanOrEqual(60);
    const values = Array.from({ length: clipLength(a) }, (_, k) => valueAt(a, 'scale', a.start + k));
    run({ type: 'splitClip', clipId: 'a', at: Math.round(clipLength(a) / 2), newClipId: 'a2' });
    const split = [clip(ed, 'a'), clip(ed, 'a2')].flatMap((c) => Array.from({ length: clipLength(c) }, (_, k) => valueAt(c, 'scale', c.start + k)));
    split.forEach((v, i) => expect(v).toBeCloseTo(values[i], 2));
  });

  it('separate audio follows its picture: a curve, a trim and a split keep it on the same source frames', () => {
    const { ed, run, audio } = setup();
    run({ type: 'detachAudio', clipId: 'a', trackId: audio, newClipId: 's' });
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true });
    const same = () => {
      const pics = ed.doc.clips.filter((c) => c.trackId === clip(ed, 'a').trackId && c.mediaId === 'm' && c.in < 600);
      for (const p of pics) {
        const s = ed.doc.clips.find((c) => c.linkedTo === p.id)!;
        expect(s).toBeTruthy();
        expect(s.start).toBe(p.start);
        expect(clipLength(s)).toBe(clipLength(p));
        expect(frames(s)).toEqual(frames(p));
      }
    };
    expect(clip(ed, 's').curve).toEqual(clip(ed, 'a').curve);
    same();
    run({ type: 'trimClip', clipId: 'a', edge: 'end', delta: -10 });
    same();
    run({ type: 'splitClip', clipId: 'a', at: 40, newClipId: 'a2' });
    same();
    run({ type: 'moveClip', clipId: 'a2', trackId: clip(ed, 'a').trackId, start: 2000 });
    same();
  });

  it('a piece of separate audio under a curved picture keeps its own source frames on the same pictures', () => {
    const { ed, run, audio } = setup();
    run({ type: 'detachAudio', clipId: 'a', trackId: audio, newClipId: 's' });
    run({ type: 'trimClip', clipId: 's', edge: 'start', delta: 50 }); // a piece: source 50-300
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('flashIn'), ripple: true });
    const a = clip(ed, 'a');
    const s = clip(ed, 's');
    expect(s.start).toBe(Math.round(timelinePos(a, 50)));
    // Each frame of the piece plays the source frame the picture shows there, to the rounding of its
    // start to a whole timeline frame (half a frame: at 8x that is up to 4 source frames).
    for (let t = s.start; t < clipEnd(s); t += 1) expect(Math.abs(toClipTime(s, t) - toClipTime(a, t))).toBeLessThanOrEqual(Math.ceil(speedAt(a, t - a.start) / 2) + 1);
  });

  it('captions are linked to the footage: a curve puts each word where its picture shows', () => {
    const { ed, run } = setup();
    const cap = ed.doc.tracks.find((t) => t.kind === 'captions')?.id ?? (run({ type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' } }), 'cap');
    const link = { clip: 'a', from: 90, to: 150, words: [[90, 110], [120, 150]] as [number, number][] };
    const placed = placeCaption(link, clip(ed, 'a'))!;
    run({ type: 'addClip', clip: { id: 'c', trackId: cap, mediaId: null, text: 'Hello there', start: placed.start, in: placed.in, out: placed.out, words: placed.words, caption: link } });
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('bullet'), ripple: true });
    const a = clip(ed, 'a');
    const c = clip(ed, 'c');
    const at = (x: number) => Math.round(timelinePos(a, x) + 1e-9);
    expect(c.start).toBe(at(90));
    expect(c.start + (c.words![1][0] - c.in)).toBe(at(120));
    expect(clipEnd(c)).toBe(at(150));
  });

  it('a freeze frame of a curved clip holds the frame shown there; reverse works with a curve', () => {
    const { ed, run } = setup();
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true });
    const at = 37;
    const shown = toClipTime(clip(ed, 'a'), at);
    run({ type: 'freezeFrame', clipId: 'a', at, length: 30, holdClipId: 'h', restClipId: 'r' });
    expect(clip(ed, 'h').in).toBe(shown);
    expect(toClipTime(clip(ed, 'r'), clip(ed, 'r').start)).toBeGreaterThanOrEqual(shown);
    run({ type: 'reverseClip', clipId: 'r', reverse: true });
    const r = clip(ed, 'r');
    expect(r.curve).toBeTruthy();
    expect(toClipTime(r, r.start)).toBe(r.out - 1);
  });
});

describe('agents: setSpeed 0.1 to 100 and setSpeedCurve (validated, one undo step)', () => {
  it('sets a 20x time-lapse, a preset ramp and a custom ramp; refuses bad curves; undo takes the script back', async () => {
    const { ScriptSession } = await import('../../src/api/session');
    const { ed } = setup();
    const view = { playhead: 0, selection: [], marks: { in: null, out: null } };
    const s = new ScriptSession(ed.toFile(), view, AGENT, null);
    const fast = (await s.call('setSpeed', ['a', 20])) as { speed: number; length: number; muted?: boolean };
    expect(fast).toMatchObject({ speed: 20, length: 15, muted: true });
    const hero = (await s.call('setSpeedCurve', ['a', 'hero'])) as { curve: { preset: string }; length: number; muted?: boolean };
    expect(hero.curve.preset).toBe('hero');
    expect(hero.length).toBe(curveLength(300, presetCurve('hero')));
    expect(hero.muted).toBeUndefined(); // the speed's mute comes off with a curve
    const custom = (await s.call('setSpeedCurve', ['a', { points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 0.3, ease: 'linear' }, { at: 1, speed: 4 }] }])) as { curve: SpeedCurve };
    expect(custom.curve).toMatchObject({ preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 0.3, ease: 'linear' }, { at: 1, speed: 4 }] });
    await expect(s.call('setSpeedCurve', ['a', 'zoom'])).rejects.toThrow(/Unknown speed curve/);
    await expect(s.call('setSpeedCurve', ['a', { points: [{ at: 0, speed: 1 }, { at: 1, speed: 500 }] }])).rejects.toThrow(/0.1x to 100x/);
    await expect(s.call('setSpeedCurve', ['a', { points: [{ at: 0, speed: 1, wobble: 2 }, { at: 1, speed: 2 }] }])).rejects.toThrow(/wobble/);
    await expect(s.call('setSpeed', ['a', 0.05])).rejects.toThrow();
    const c = s.finish('Ramps')!;
    ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion, viaImport: c.viaImport });
    expect(clip(ed, 'a').curve?.preset).toBe('custom');
    expect(clip(ed, 'b').start).toBe(clipEnd(clip(ed, 'a')));
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'a').curve).toBeUndefined();
    expect(clip(ed, 'a').length).toBeUndefined();
    expect(clip(ed, 'b').start).toBe(300);
    const back = (await new ScriptSession(ed.toFile(), view, AGENT, null).call('setSpeedCurve', ['a', null])) as { speed: number };
    expect(back.speed).toBe(1);
  });
});

describe('bug fixes', () => {
  /** One clip of `span` frames on V1 (media 3000 frames), and its picture's audio. */
  function one(span: number, inF = 0) {
    const ed = new Editor();
    const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'addMedia', media: media('m', 100) });
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: inF, out: inF + span } });
    return { ed, run, video };
  }
  const file = (ed: Editor) => validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));

  it('any speed works on any length (spans that are not multiples of the speed), saves, and 1x gives the clip back', () => {
    for (const [span, speed] of [[1234, 20], [1234, 100], [302, 4], [1001, 7], [999, 33.3], [50, 100]] as const) {
      const { ed, run } = one(span);
      run({ type: 'setClipSpeed', clipId: 'a', speed, ripple: true });
      expect(clip(ed, 'a')).toMatchObject({ in: 0, out: span, speed, length: Math.max(1, Math.round(span / speed)) });
      expect(() => file(ed)).not.toThrow();
      // A trim sizes the source from the speed, and is valid too.
      if (clipLength(clip(ed, 'a')) > 1) {
        run({ type: 'trimClip', clipId: 'a', edge: 'end', delta: -1 });
        expect(() => file(ed)).not.toThrow();
      }
    }
    const { ed, run } = one(1234);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    run({ type: 'setClipSpeed', clipId: 'a', speed: 1, ripple: true });
    expect(clip(ed, 'a')).toMatchObject({ in: 0, out: 1234 });
    expect(clip(ed, 'a').length).toBeUndefined();
  });

  it('a curved clip trimmed to a few frames and back is exactly the clip again (the scale is stored)', () => {
    const ramp: SpeedCurve = { preset: 'custom', points: [{ at: 0, speed: 0.37 }, { at: 0.5, speed: 9 }, { at: 1, speed: 0.37 }] };
    for (const keep of [3, 7, 1]) {
      for (const edge of ['end', 'start'] as const) {
        const { ed, run } = one(1000, 500);
        run({ type: 'setSpeedCurve', clipId: 'a', curve: ramp, ripple: true });
        const a0 = clip(ed, 'a');
        const before = frames(a0);
        const len = clipLength(a0);
        run({ type: 'trimClip', clipId: 'a', edge, delta: edge === 'end' ? -(len - keep) : len - keep });
        const t = clip(ed, 'a');
        expect(t.in).toBeGreaterThanOrEqual(0);
        expect(frames(t)).toEqual(edge === 'end' ? before.slice(0, keep) : before.slice(len - keep));
        run({ type: 'trimClip', clipId: 'a', edge, delta: edge === 'end' ? len - keep : -(len - keep) });
        const back = clip(ed, 'a');
        expect({ in: back.in, out: back.out, length: back.length, start: back.start }).toEqual({ in: a0.in, out: a0.out, length: a0.length, start: a0.start });
        expect(frames(back)).toEqual(before);
        expect(() => file(ed)).not.toThrow();
      }
    }
  });

  it('a split of a curved clip shows exactly the frames it showed, and the halves join back by trims', () => {
    for (const p of CURVE_PRESETS) {
      const { ed, run } = one(777, 100);
      run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve(p), ripple: true });
      const before = frames(clip(ed, 'a'));
      run({ type: 'splitClip', clipId: 'a', at: Math.round(before.length * 0.37), newClipId: 'a2' });
      expect([...frames(clip(ed, 'a')), ...frames(clip(ed, 'a2'))]).toEqual(before);
      expect(() => file(ed)).not.toThrow();
    }
  });

  it('Replace keeps a speed curve (fitted to the new footage); its full length follows the curve', () => {
    const { ed, run } = one(600);
    run({ type: 'addMedia', media: media('n', 30) });
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true });
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'n' });
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 'n', curve: { preset: 'hero' } });
    expect(clip(ed, 'a').speed).toBeUndefined();
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'm', length: 'media' });
    expect(clipLength(clip(ed, 'a'))).toBe(curveLength(3000, presetCurve('hero')));
    expect(() => file(ed)).not.toThrow();
  });

  it('Reset of the speed turns back on the audio the speed muted', () => {
    const { ed, run } = one(600);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    expect(clip(ed, 'a').muted).toBe(true);
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect(clip(ed, 'a').muted).toBeUndefined();
    expect(clip(ed, 'a').speedMuted).toBeUndefined();
  });

  it('a crossfade into a curved clip never reaches for footage before the file starts', () => {
    for (const p of ['flashIn', 'hero'] as const) {
      const { ed, run, video } = one(300, 0);
      run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 300, in: 40, out: 400 } });
      run({ type: 'setSpeedCurve', clipId: 'b', curve: presetCurve(p), ripple: true });
      try {
        run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 30 });
      } catch {
        continue; // refused when not one frame fits: fine
      }
      const b = clip(ed, 'b');
      const lead = b.transitionIn?.length ?? 0;
      expect(toClipTime(b, b.start - lead)).toBeGreaterThanOrEqual(0);
      expect(() => file(ed)).not.toThrow();
    }
  });

  it('close curve points are nudged apart, not refused in a confusing way', () => {
    const { ed, run } = one(600);
    run({ type: 'setSpeedCurve', clipId: 'a', curve: { preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 0.50001, speed: 2 }, { at: 0.50002, speed: 3 }, { at: 1, speed: 1 }] }, ripple: true });
    const at = clip(ed, 'a').curve!.points.map((x) => x.at);
    for (let i = 1; i < at.length; i += 1) expect(at[i]).toBeGreaterThan(at[i - 1]);
    expect(curveProblem({ preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 2 }, { at: 0.5, speed: 3 }, { at: 1, speed: 1 }] })).toBe('has two points at the same time. Move one of them.');
  });

  it("the sheet edits a split clip's own part of the curve (its ends at the speeds it plays there)", () => {
    const { ed, run } = one(600);
    run({ type: 'setSpeedCurve', clipId: 'a', curve: presetCurve('hero'), ripple: true });
    run({ type: 'splitClip', clipId: 'a', at: Math.round(clipLength(clip(ed, 'a')) * 0.3), newClipId: 'a2' });
    const right = clip(ed, 'a2');
    const pts = curvePartPoints(right.curve!);
    expect(pts[0].at).toBe(0);
    expect(pts[pts.length - 1].at).toBe(1);
    expect(pts[pts.length - 1].speed).toBeCloseTo(3, 2); // Hero ends at 3x
    expect(curveProblem({ preset: 'custom', points: pts })).toBeNull();
  });

  it('the audio note and History line appear only when the speed really mutes the audio', () => {
    const ed = new Editor();
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'addMedia', media: media('q', 60, false) });
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'q', start: 0, in: 0, out: 600 } });
    expect(describeCommand(ed.doc, { type: 'setClipSpeed', clipId: 'a', speed: 20 })).not.toMatch(/muted/);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 20, ripple: true });
    expect(clip(ed, 'a').speedMuted).toBeUndefined();
  });
});
