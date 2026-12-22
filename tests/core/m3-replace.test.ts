import { describe, expect, it } from 'vitest';
import { CommandError, Editor, editAuthor, validateCommand, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };

function media(id: string, sec: number, kind: MediaItem['kind'] = 'video'): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind, probe: { durationSec: sec, hasVideo: kind !== 'audio', hasAudio: kind !== 'image', fps: 30 }, proxy: null };
}

/** Video track: a 0-60 (2 s of m), b 60-90, c 120-150. Media: m 10 s, s1 1 s, l4 4 s, img (a still). */
function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  for (const m of [media('m', 10), media('s1', 1), media('l4', 4), media('img', 86400, 'image')]) run({ type: 'addMedia', media: m });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 30, out: 90 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 60, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 120, in: 0, out: 30 } });
  return { ed, run, video };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;
const end = (ed: Editor, id: string) => clip(ed, id).start + (clip(ed, id).length ?? clip(ed, id).out - clip(ed, id).in);

describe('Replace: the new clip takes the same start', () => {
  it('keeps the length by default: same start and length, trimmed to fit', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'l4' });
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 'l4', start: 0, in: 30, out: 90 });
    expect(clip(ed, 'b').start).toBe(60);
    expect(ed.history.at(-1)!.summary).toBe('Replaced "m.mp4" with "l4.mp4" (same start and length)');
  });

  it('a shorter file plays in full and leaves the gap, saying so', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 's1', length: 'clip' });
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 's1', start: 0, in: 0, out: 30 });
    expect(clip(ed, 'b').start).toBe(60); // nothing moved: a 1 s gap
    expect(ed.history.at(-1)!.summary).toMatch(/1\.0 s shorter than the clip, so it plays in full and leaves a 1\.0 s gap/);
  });

  it('"Use the new clip\'s full length" ripples the rest of the track, longer and shorter', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'l4', length: 'media' });
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 'l4', start: 0, in: 0, out: 120 });
    expect(clip(ed, 'b').start).toBe(120);
    expect(clip(ed, 'c').start).toBe(180);
    expect(ed.history.at(-1)!.summary).toMatch(/at its full length \(4\.0 s\); later clips moved right by 2\.0 s/);
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 's1', length: 'media' });
    expect(end(ed, 'a')).toBe(30);
    expect(clip(ed, 'b').start).toBe(30);
    expect(clip(ed, 'c').start).toBe(90);
  });

  it('is one undo step, and comments on the clip go to history as "clip-replaced"', () => {
    const { ed, run } = setup();
    run({ type: 'addComment', comment: { id: 'k', clipId: 'a', at: 40, text: 'swap this shot' } });
    const v = ed.version;
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'l4', length: 'media' });
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments.at(-1)).toMatchObject({ reason: 'clip-replaced' });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.version).toBeGreaterThan(v);
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 'm', in: 30, out: 90 });
    expect(clip(ed, 'b').start).toBe(60);
    expect(ed.doc.comments).toHaveLength(1);
  });

  it('keeps the clip\'s speed: a 2x clip keeps its timeline length, or plays the whole new file at 2x', () => {
    const { ed, run } = setup();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true }); // a is 0-30, b 30-60, c 90-120
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'l4' });
    expect(end(ed, 'a')).toBe(30);
    expect(clip(ed, 'a').speed).toBe(2);
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'm', length: 'media' });
    expect(clip(ed, 'a')).toMatchObject({ in: 0, out: 300, length: 150, speed: 2 });
    expect(clip(ed, 'b').start).toBe(150);
  });

  it('a still keeps the clip\'s length even with "media" (a still has no length of its own)', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'b', mediaId: 'img', length: 'media' });
    expect(end(ed, 'b') - clip(ed, 'b').start).toBe(30);
    expect(clip(ed, 'c').start).toBe(120);
  });

  it('a freeze frame refuses "media" and keeps its length otherwise', () => {
    const { ed, run } = setup();
    run({ type: 'freezeFrame', clipId: 'a', at: 10, length: 30, holdClipId: 'h', restClipId: 'r' });
    expect(() => run({ type: 'replaceClipMedia', clipId: 'h', mediaId: 'l4', length: 'media' })).toThrow(/freeze frame/);
    run({ type: 'replaceClipMedia', clipId: 'h', mediaId: 's1' });
    expect(clip(ed, 'h')).toMatchObject({ mediaId: 's1', hold: true, length: 30 });
    expect(clip(ed, 'h').out - clip(ed, 'h').in).toBe(1);
  });

  it('validates the new length field', () => {
    expect(validateCommand({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'b', length: 'media' })).toEqual({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'b', length: 'media' });
    expect(() => validateCommand({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'b', length: 'all' })).toThrow(CommandError);
  });
});

describe('Edits on the clip: who set each, and resetting one alone', () => {
  const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
  it('marks each edit with its author, keeps marks on split, and resetClipEdit takes off only that edit', () => {
    const { ed, run } = setup();
    ed.apply({ type: 'setClipAdjust', clipId: 'a', filter: 'warm' }, { author: AGENT, baseVersion: ed.version });
    run({ type: 'setClipAudio', clipId: 'a', volume: 0.5 });
    run({ type: 'setClipTransition', clipId: 'a', edge: 'out', kind: 'fadeBlack' });
    expect(clip(ed, 'a').edits).toEqual([{ edit: 'look', by: AGENT }, { edit: 'transitionOut', by: USER }, { edit: 'volume', by: USER }]);
    expect(clip(ed, 'a').editedBy).toEqual(USER);
    run({ type: 'splitClip', clipId: 'a', at: 30, newClipId: 'a2' });
    expect(editAuthor(clip(ed, 'a'), 'look')).toEqual(AGENT);
    expect(editAuthor(clip(ed, 'a2'), 'look')).toEqual(AGENT);
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'look' });
    expect(clip(ed, 'a').filter).toBeUndefined();
    expect(clip(ed, 'a').volume).toBe(0.5);
    expect(clip(ed, 'a').edits).toEqual([{ edit: 'volume', by: USER }]);
    expect(() => run({ type: 'resetClipEdit', clipId: 'a', edit: 'look' })).toThrow(/no color to reset/);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'a').filter).toBe('warm');
    // Speed resets with the clips after it following its end.
    run({ type: 'setClipSpeed', clipId: 'b', speed: 2, ripple: true });
    expect(clip(ed, 'c').start).toBe(105);
    run({ type: 'resetClipEdit', clipId: 'b', edit: 'speed' });
    expect(end(ed, 'b')).toBe(90);
    expect(clip(ed, 'c').start).toBe(120);
    expect(() => validateCommand({ type: 'resetClipEdit', clipId: 'a', edit: 'colour' })).toThrow(CommandError);
  });
  it('the marks survive saving and opening the project', () => {
    const { ed } = setup();
    ed.apply({ type: 'setClipAdjust', clipId: 'a', filter: 'warm' }, { author: AGENT, baseVersion: ed.version });
    const again = new Editor(JSON.parse(JSON.stringify(ed.toFile())));
    expect(again.doc.clips.find((c) => c.id === 'a')!.edits).toEqual([{ edit: 'look', by: AGENT }]);
    // The reserved `range` in this list was never used: edits on part of a clip live in rangeEdits.
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    file.doc.clips.find((c: { id: string }) => c.id === 'a').edits[0].range = { from: 0, to: 10 };
    expect(() => new Editor(file)).toThrow(/adjustments on a range are kept in rangeEdits/);
  });
});

describe('resetting an edit restores exactly what it changed', () => {
  it('a speed set WITH ripple resets with ripple; a speed set WITHOUT ripple resets without moving the clips after it', () => {
    const { ed, run } = setup(); // a 0-60, b 60-90, c 120-150
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true });
    expect(clip(ed, 'b').start).toBe(30);
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect([end(ed, 'a'), clip(ed, 'b').start, clip(ed, 'c').start]).toEqual([60, 60, 120]);
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: false });
    expect(clip(ed, 'a').speedShift).toBeUndefined(); // nothing moved for it
    expect([end(ed, 'a'), clip(ed, 'b').start]).toEqual([30, 60]); // a gap, nothing moved
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect([end(ed, 'a'), clip(ed, 'b').start, clip(ed, 'c').start]).toEqual([60, 60, 120]);
    expect(clip(ed, 'a').speedShift).toBeUndefined();
  });

  it('mixed speed changes (2x without ripple, then 1.5x with ripple) reset to exactly the first layout', () => {
    const { ed, run } = setup(); // a 0-60, b 60-90, c 120-150
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: false }); // a 0-30, b and c stay
    run({ type: 'setClipSpeed', clipId: 'a', speed: 1.5, ripple: true }); // a 0-40, b and c move +10
    expect([end(ed, 'a'), clip(ed, 'b').start, clip(ed, 'c').start]).toEqual([40, 70, 130]);
    expect(clip(ed, 'a').speedShift).toBe(10);
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect([end(ed, 'a'), clip(ed, 'b').start, clip(ed, 'c').start]).toEqual([60, 60, 120]);
    // The other way round too: rippled first, then not.
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true }); // a 0-30, b 30, c 90
    run({ type: 'setClipSpeed', clipId: 'a', speed: 3, ripple: false }); // a 0-20, b and c stay
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect([end(ed, 'a'), clip(ed, 'b').start, clip(ed, 'c').start]).toEqual([60, 60, 120]);
  });

  it('a position back at its defaults is no edit: no badge, no reset', () => {
    const { ed, run } = setup();
    run({ type: 'setClipFrame', clipId: 'a', transform: { x: 10, y: 0, scale: 1, rotation: 0 } });
    expect(editAuthor(clip(ed, 'a'), 'position')).toEqual(USER);
    run({ type: 'setClipFrame', clipId: 'a', transform: { x: 0, y: 0, scale: 1, rotation: 0 }, crop: { left: 0, top: 0, right: 0, bottom: 0 } });
    expect(clip(ed, 'a').transform).toBeUndefined();
    expect(clip(ed, 'a').crop).toBeUndefined();
    expect(editAuthor(clip(ed, 'a'), 'position')).toBeUndefined();
    expect(() => run({ type: 'resetClipEdit', clipId: 'a', edit: 'position' })).toThrow(/no transform to reset/);
  });
});
