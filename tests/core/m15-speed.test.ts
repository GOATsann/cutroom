import { describe, expect, it } from 'vitest';
import {
  CommandError,
  Editor,
  clipEnd,
  clipLength,
  clipSpeed,
  sourceSeconds,
  toClipTime,
  toTimelineTime,
  validateCommand,
  validateProjectFile,
  type Author,
  type MediaItem,
} from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude' };

function media(id: string, sec = 10): MediaItem {
  return { id, path: `/m/${id}`, name: id, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, fps: 30 }, proxy: null };
}

/** Video: a [0,120) from source 0-120, b [120,180) from source 200-260. Media is 300 frames. */
function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addMedia', media: media('m') });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 120 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 120, in: 200, out: 260 } });
  return { ed, run, video };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;

describe('time with speed, reverse and holds', () => {
  it('maps timeline to source and back', () => {
    const fast = { start: 100, in: 0, out: 120, length: 60 }; // 2x
    expect(clipSpeed(fast)).toBe(2);
    expect(toClipTime(fast, 100)).toBe(0);
    expect(toClipTime(fast, 130)).toBe(60);
    expect(toTimelineTime(fast, 60)).toBe(130);
    const back = { start: 0, in: 10, out: 40, reverse: true }; // 1x reversed
    expect(toClipTime(back, 0)).toBe(39);
    expect(toClipTime(back, 29)).toBe(10);
    expect(toTimelineTime(back, 39)).toBe(0);
    expect(sourceSeconds(back, 0, 30)).toBeCloseTo(40 / 30);
    const hold = { start: 50, in: 77, out: 78, length: 90, hold: true };
    expect(clipLength(hold)).toBe(90);
    expect(clipSpeed(hold)).toBe(0);
    expect(toClipTime(hold, 120)).toBe(77);
  });
});

describe('setClipSpeed', () => {
  it('changes the timeline length, and ripples later clips when asked', () => {
    const { ed, run } = setup();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true }, AGENT);
    expect(clip(ed, 'a')).toMatchObject({ in: 0, out: 120, length: 60, editedBy: AGENT });
    expect(clip(ed, 'b').start).toBe(60);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 1, ripple: true });
    expect(clip(ed, 'a').length).toBeUndefined(); // normal speed leaves length out
    expect(clip(ed, 'b').start).toBe(120);
  });
  it('refuses a slower clip that would run into the next one without ripple, and out-of-range speeds', () => {
    const { ed, run } = setup();
    expect(() => run({ type: 'setClipSpeed', clipId: 'a', speed: 0.5 })).toThrow(/overlap/);
    expect(() => run({ type: 'setClipSpeed', clipId: 'a', speed: 150 })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'setClipSpeed', clipId: 'a', speed: 0.05 })).toThrow(CommandError);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 0.5, ripple: true });
    expect(clip(ed, 'a').length).toBe(240);
    expect(clip(ed, 'b').start).toBe(240);
  });
  it('trims and splits a fast clip in timeline frames and keeps the halves exact', () => {
    const { ed, run } = setup();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true }); // [0,60) shows source 0-120
    run({ type: 'splitClip', clipId: 'a', at: 25, newClipId: 'a2' });
    expect(clip(ed, 'a')).toMatchObject({ start: 0, in: 0, out: 50, length: 25 });
    expect(clip(ed, 'a2')).toMatchObject({ start: 25, in: 50, out: 120, length: 35 });
    expect(clipEnd(clip(ed, 'a2'))).toBe(60);
    run({ type: 'trimClip', clipId: 'a2', edge: 'end', delta: -5 }); // 5 timeline frames = 10 source frames
    expect(clip(ed, 'a2')).toMatchObject({ out: 110, length: 30 });
    run({ type: 'trimClip', clipId: 'a2', edge: 'start', delta: 5 });
    expect(clip(ed, 'a2')).toMatchObject({ start: 30, in: 60, length: 25 });
  });
});

describe('reverseClip', () => {
  it('plays the source backwards; trimming the timeline start cuts the source end', () => {
    const { ed, run } = setup();
    run({ type: 'reverseClip', clipId: 'a', reverse: true });
    expect(clip(ed, 'a').reverse).toBe(true);
    expect(toClipTime(clip(ed, 'a'), 0)).toBe(119);
    run({ type: 'trimClip', clipId: 'a', edge: 'start', delta: 20 });
    expect(clip(ed, 'a')).toMatchObject({ start: 20, in: 0, out: 100 });
    expect(toClipTime(clip(ed, 'a'), 20)).toBe(99);
    run({ type: 'splitClip', clipId: 'a', at: 50, newClipId: 'r' });
    // The left half plays first: the later part of the source.
    expect(clip(ed, 'a')).toMatchObject({ start: 20, in: 70, out: 100 });
    expect(clip(ed, 'r')).toMatchObject({ start: 50, in: 0, out: 70 });
    expect(() => run({ type: 'reverseClip', clipId: 'a', reverse: true })).toThrow(/already/);
    run({ type: 'reverseClip', clipId: 'a', reverse: false });
    expect(clip(ed, 'a').reverse).toBeUndefined();
  });
});

describe('freezeFrame', () => {
  it('splits the clip, inserts a still of the frame at the playhead, and moves the rest right', () => {
    const { ed, run } = setup();
    run({ type: 'freezeFrame', clipId: 'a', at: 40, length: 60, holdClipId: 'h', restClipId: 'a2' }, AGENT);
    expect(clip(ed, 'a')).toMatchObject({ start: 0, in: 0, out: 40 });
    expect(clip(ed, 'h')).toMatchObject({ start: 40, in: 40, out: 41, length: 60, hold: true, editedBy: AGENT });
    expect(clip(ed, 'a2')).toMatchObject({ start: 100, in: 40, out: 120 });
    expect(clip(ed, 'b').start).toBe(180);
    // The still keeps its frame when trimmed: only its length changes.
    run({ type: 'trimClip', clipId: 'h', edge: 'end', delta: -30 });
    expect(clip(ed, 'h')).toMatchObject({ in: 40, out: 41, length: 30 });
    // One undo puts everything back.
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.map((c) => c.id).sort()).toEqual(['a', 'b']);
    expect(clip(ed, 'b').start).toBe(120);
  });
  it('at the first frame, puts the still before the clip', () => {
    const { ed, run } = setup();
    run({ type: 'freezeFrame', clipId: 'b', at: 120, length: 30, holdClipId: 'h', restClipId: 'unused' });
    expect(clip(ed, 'h')).toMatchObject({ start: 120, in: 200, length: 30 });
    expect(clip(ed, 'b').start).toBe(150);
  });
  it('refuses captions, points outside the clip and bad lengths', () => {
    const { run } = setup();
    expect(() => run({ type: 'freezeFrame', clipId: 'a', at: 500, length: 30, holdClipId: 'h', restClipId: 'r' })).toThrow(/inside the clip/);
    expect(() => validateCommand({ type: 'freezeFrame', clipId: 'a', at: 5, length: 0, holdClipId: 'h', restClipId: 'r' })).toThrow(CommandError);
  });
});

describe('files and pasted clips with timing', () => {
  it('round-trip, and refuse impossible timing', () => {
    const { ed, run, video } = setup();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true });
    run({ type: 'freezeFrame', clipId: 'b', at: 70, length: 15, holdClipId: 'h', restClipId: 'b2' });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    const back = validateProjectFile(file);
    expect(back.doc.clips.find((c) => c.id === 'h')).toMatchObject({ hold: true, length: 15 });
    const bad = JSON.parse(JSON.stringify(file));
    bad.doc.clips.find((c: { id: string }) => c.id === 'h').out += 5;
    expect(() => validateProjectFile(bad)).toThrow(/freeze frame/);
    const fast = JSON.parse(JSON.stringify(file));
    fast.doc.clips.find((c: { id: string }) => c.id === 'a').length = 2;
    expect(() => validateProjectFile(fast)).toThrow(/speed/);
    // Overlaps are checked with the real (timeline) length.
    const overlap = JSON.parse(JSON.stringify(file));
    const oa = overlap.doc.clips.find((c: { id: string }) => c.id === 'a');
    oa.length = 100;
    delete oa.speed; // a hand-made file without a recorded speed
    expect(() => validateProjectFile(overlap)).toThrow(/overlap/);
    // A pasted copy of a fast clip keeps its speed.
    run({ type: 'addClip', clip: { id: 'p', trackId: video, mediaId: 'm', start: 500, in: 0, out: 120, length: 60 } });
    expect(clipEnd(clip(ed, 'p'))).toBe(560);
  });
});
