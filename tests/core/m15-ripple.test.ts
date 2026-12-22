import { describe, expect, it } from 'vitest';
import { CommandError, Editor, validateCommand, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude' };

function media(id: string, sec: number): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, fps: 30 }, proxy: null };
}

/** Video track: a 0-30, b 30-60, gap, c 100-130. Captions: k 40-70. Media m is 10 s (300 frames). */
function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  run({ type: 'addMedia', media: media('m', 10) });
  run({ type: 'addMedia', media: media('short', 0.5) });
  run({ type: 'addMedia', media: media('long', 20) });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 30, in: 100, out: 130 } });
  run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 100, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'k', trackId: captions, mediaId: null, text: 'hi', start: 40, in: 0, out: 30 } });
  return { ed, run, video, captions };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id);

describe('rippleDelete', () => {
  it('closes the gap on the same track only, as one undo step', () => {
    const { ed, run } = setup();
    run({ type: 'addComment', comment: { id: 'n', clipId: 'b', at: 110, text: 'cut this' } });
    run({ type: 'rippleDelete', clipIds: ['b'] }, AGENT);
    expect(clip(ed, 'b')).toBeUndefined();
    // The track closes its gap (c 100 -> 70); then the void that left on every track (30-40, before
    // the caption k) closes too, so everything after it moves left together by 10.
    expect(clip(ed, 'c')!.start).toBe(60);
    expect(clip(ed, 'c')!.editedBy).toEqual(AGENT);
    expect(clip(ed, 'k')!.start).toBe(30); // other tracks keep their place against the rest
    expect(ed.doc.archivedComments.at(-1)).toMatchObject({ reason: 'clip-deleted' });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'b')!.start).toBe(30);
    expect(clip(ed, 'c')!.start).toBe(100);
  });
  it('removes several clips and shifts each later clip by what was removed before it', () => {
    const { ed, run } = setup();
    run({ type: 'rippleDelete', clipIds: ['a', 'b'] });
    // c moves left by 60 on its track (to 40, beside the caption at 40); the void left at the start closes.
    expect(clip(ed, 'c')!.start).toBe(0);
    expect(clip(ed, 'k')!.start).toBe(0);
    expect(() => run({ type: 'rippleDelete', clipIds: [] })).toThrow(CommandError);
    expect(() => run({ type: 'rippleDelete', clipIds: ['nope'] })).toThrow(/no longer exists/);
  });
});

describe('closeGaps', () => {
  it('packs a track from 0 and refuses when there is nothing to close', () => {
    const { ed, run, video, captions } = setup();
    run({ type: 'closeGaps', trackId: video });
    expect(['a', 'b', 'c'].map((id) => clip(ed, id)!.start)).toEqual([0, 30, 60]);
    expect(() => run({ type: 'closeGaps', trackId: video })).toThrow(/no gaps/);
    run({ type: 'closeGaps', trackId: captions });
    expect(clip(ed, 'k')!.start).toBe(0);
  });
});

describe('slipClip', () => {
  it('moves the source inside the clip without moving it, within the media', () => {
    const { ed, run } = setup();
    run({ type: 'slipClip', clipId: 'b', delta: -40 });
    expect(clip(ed, 'b')).toMatchObject({ start: 30, in: 60, out: 90 });
    expect(() => run({ type: 'slipClip', clipId: 'b', delta: -61 })).toThrow(/before the beginning/);
    expect(() => run({ type: 'slipClip', clipId: 'b', delta: 211 })).toThrow(/past the end/);
    expect(() => run({ type: 'slipClip', clipId: 'k', delta: 1 })).toThrow(/Caption/);
  });
  it('moves comments that slid out of the clip to history', () => {
    const { ed, run } = setup();
    run({ type: 'addComment', comment: { id: 'n', clipId: 'b', at: 101, text: 'early' } });
    run({ type: 'slipClip', clipId: 'b', delta: 10 });
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments[0]).toMatchObject({ reason: 'cut-away' });
  });
});

describe('replaceClipMedia', () => {
  it('keeps the place and length, and the source start when it fits', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'b', mediaId: 'long' });
    expect(clip(ed, 'b')).toMatchObject({ mediaId: 'long', start: 30, in: 100, out: 130 });
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'long' });
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 'long', start: 0, in: 0, out: 30 });
  });
  it('slides the source back when the new file ends sooner; a shorter file plays in full and leaves a gap', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'b', mediaId: 'long' });
    run({ type: 'slipClip', clipId: 'b', delta: 400 }); // in 500
    run({ type: 'replaceClipMedia', clipId: 'b', mediaId: 'm' }); // m has 300 frames
    expect(clip(ed, 'b')).toMatchObject({ mediaId: 'm', in: 270, out: 300 });
    // "short" is 15 frames: the clip keeps its start, plays the whole file, and the rest is a gap.
    run({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'short' });
    expect(clip(ed, 'a')).toMatchObject({ mediaId: 'short', start: 0, in: 0, out: 15 });
    expect(clip(ed, 'b')!.start).toBe(30);
    expect(ed.history.at(-1)!.summary).toMatch(/0\.5 s shorter than the clip, so it plays in full and leaves a 0\.5 s gap/);
  });
});

describe('validation', () => {
  it('checks the new command shapes', () => {
    expect(() => validateCommand({ type: 'rippleDelete', clipIds: 'a' })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'slipClip', clipId: 'a', delta: 1.5 })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'closeGaps', trackId: 't', extra: true })).toThrow(/unknown field/);
    expect(validateCommand({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'b' })).toEqual({ type: 'replaceClipMedia', clipId: 'a', mediaId: 'b' });
  });
});
