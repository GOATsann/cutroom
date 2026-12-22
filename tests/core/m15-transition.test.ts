import { describe, expect, it } from 'vitest';
import { CommandError, Editor, pictureAt, validateCommand, validateProjectFile, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const media: MediaItem = { id: 'm', path: '/m', name: 'm', kind: 'video', probe: { durationSec: 10, hasVideo: true, hasAudio: false, width: 640, height: 360 }, proxy: null };

/** a [0,60) source 0-60, b [60,120) source 30-90 (30 frames of footage before its in point). */
function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addMedia', media });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 60, in: 30, out: 90 } });
  return { ed, run, video };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;

describe('pictureAt (shared by preview and export)', () => {
  it('shows a crossfading clip early and ramps its opacity', () => {
    const c = { start: 60, in: 100, out: 160, transitionIn: { kind: 'crossfade' as const, length: 9 } };
    expect(pictureAt(c, 50)).toBeNull();
    expect(pictureAt(c, 51)!.alpha).toBeCloseTo(0.1);
    expect(pictureAt(c, 59)!.alpha).toBeCloseTo(0.9);
    expect(pictureAt(c, 60)).toEqual({ alpha: 1, brightness: 1 });
  });
  it('ramps brightness for fades from and to black', () => {
    const c = { start: 0, in: 0, out: 30, transitionIn: { kind: 'fadeBlack' as const, length: 9 }, transitionOut: { kind: 'fadeBlack' as const, length: 9 } };
    expect(pictureAt(c, 0)!.brightness).toBeCloseTo(0.1);
    expect(pictureAt(c, 15)!.brightness).toBe(1);
    expect(pictureAt(c, 29)!.brightness).toBeCloseTo(0.1);
  });
});

describe('setClipTransition', () => {
  it('adds a crossfade from the touching clip before, with a default half second, and undoes', () => {
    const { ed, run } = setup();
    run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade' });
    expect(clip(ed, 'b').transitionIn).toEqual({ kind: 'crossfade', length: 15 });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'b').transitionIn).toBeUndefined();
  });
  it('refuses a crossfade without a touching clip, or on the end', () => {
    const { run } = setup();
    expect(() => run({ type: 'setClipTransition', clipId: 'a', edge: 'in', kind: 'crossfade' })).toThrow(/right before this one, touching it/);
    expect(() => run({ type: 'setClipTransition', clipId: 'b', edge: 'out', kind: 'crossfade' })).toThrow(/later clip/);
    expect(() => validateCommand({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'wipe' })).toThrow(CommandError);
  });
  it('without enough footage before the cut, the clips overlap: spare footage first, the rest from the later clip, one undo step', () => {
    const { ed, run } = setup();
    // c has 5 frames before its in point; the default 15-frame crossfade overlaps the clips by the missing 10.
    run({ type: 'addClip', clip: { id: 'c', trackId: clip(ed, 'b').trackId, mediaId: 'm', start: 120, in: 5, out: 65 } });
    run({ type: 'addClip', clip: { id: 'd', trackId: clip(ed, 'b').trackId, mediaId: 'm', start: 180, in: 100, out: 130 } });
    run({ type: 'setClipTransition', clipId: 'c', edge: 'in', kind: 'crossfade' });
    expect(clip(ed, 'c')).toMatchObject({ start: 120, in: 15, out: 65, transitionIn: { kind: 'crossfade', length: 15 } });
    expect(clip(ed, 'b')).toMatchObject({ start: 60, in: 30, out: 90 });
    expect(clip(ed, 'd').start).toBe(170); // later clips moved back with it
    expect(ed.history.at(-1)!.summary).toBe('Added a crossfade to "m". The clips overlap by 0.33 s');
    expect(ed.noteFor(ed.history.at(-1)!.id)).toEqual({ title: 'Crossfade added.', text: 'The clips overlap by 0.33 s.' });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'c')).toMatchObject({ start: 120, in: 5, out: 65 });
    expect(clip(ed, 'c').transitionIn).toBeUndefined();
    expect(clip(ed, 'd').start).toBe(180);
  });
  it('a crossfade never takes more than half of either clip: it uses the longest fade that fits and says so', () => {
    const { ed, run } = setup();
    // a and b are 60 frames: a 40-frame request becomes 30 (half), and the History line says why.
    run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 40 });
    expect(clip(ed, 'b').transitionIn).toEqual({ kind: 'crossfade', length: 30 });
    expect(ed.history.at(-1)!.summary).toBe(`Added a crossfade to "m". It's 1 s because the clip is short`);
    // A 10-frame clip with no footage before its start: a 3-frame fade overlapping by 3 is all that fits.
    run({ type: 'addClip', clip: { id: 'c', trackId: clip(ed, 'b').trackId, mediaId: 'm', start: 120, in: 0, out: 10 } });
    run({ type: 'setClipTransition', clipId: 'c', edge: 'in', kind: 'crossfade' });
    expect(clip(ed, 'c')).toMatchObject({ start: 120, in: 3, out: 10, transitionIn: { kind: 'crossfade', length: 3 } });
    expect(ed.noteFor(ed.history.at(-1)!.id)?.text).toBe("It's 0.1 s because the clip is short. The clips overlap by 0.1 s.");
  });
  it('refuses only when not even one frame fits, says how to fix it, and changes nothing', () => {
    const { ed, run } = setup();
    run({ type: 'addClip', clip: { id: 'c', trackId: clip(ed, 'b').trackId, mediaId: 'm', start: 120, in: 0, out: 1 } });
    const before = JSON.stringify(ed.doc.clips);
    expect(() => run({ type: 'setClipTransition', clipId: 'c', edge: 'in', kind: 'crossfade' })).toThrow(/too short for a crossfade\. Choose a longer clip, or use a fade from black\./);
    expect(JSON.stringify(ed.doc.clips)).toBe(before);
  });
  it('several crossfades at once (one undo step) sum up what moved', () => {
    const ed = new Editor();
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'addMedia', media });
    for (const [id, start] of [['a', 0], ['b', 60], ['c', 120]] as const) run({ type: 'addClip', clip: { id, trackId: video, mediaId: 'm', start, in: 0, out: 60 } });
    run({ type: 'batch', label: 'Added transitions', commands: ['b', 'c'].map((id) => ({ type: 'setClipTransition' as const, clipId: id, edge: 'in' as const, kind: 'crossfade' as const })) });
    expect(ed.history.at(-1)!.summary).toBe('Added transitions. Clips moved back 1 s in total');
    expect(ed.noteFor(ed.history.at(-1)!.id)).toEqual({ title: 'Crossfades added.', text: 'Clips moved back 1 s in total.' });
    expect(clip(ed, 'c')).toMatchObject({ start: 105, in: 15 }); // moved back by b's overlap, then took its own from its start
  });
  it('drops a crossfade when the clips stop touching, and splits keep each edge on its half', () => {
    const { ed, run, video } = setup();
    run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 10 });
    run({ type: 'setClipTransition', clipId: 'b', edge: 'out', kind: 'fadeBlack', length: 10 });
    run({ type: 'splitClip', clipId: 'b', at: 90, newClipId: 'b2' });
    expect(clip(ed, 'b').transitionIn?.kind).toBe('crossfade');
    expect(clip(ed, 'b').transitionOut).toBeUndefined();
    expect(clip(ed, 'b2').transitionOut?.kind).toBe('fadeBlack');
    expect(clip(ed, 'b2').transitionIn).toBeUndefined();
    run({ type: 'moveClip', clipId: 'b', trackId: video, start: 200 });
    expect(clip(ed, 'b').transitionIn).toBeUndefined(); // nothing touches it any more
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(validateProjectFile(file).doc.clips.find((c) => c.id === 'b2')?.transitionOut).toEqual({ kind: 'fadeBlack', length: 10 });
  });
});
