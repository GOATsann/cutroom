import { describe, expect, it } from 'vitest';
import { CommandError, Editor, clipPlacement, duplicateToNewTracks, validateCommand, validateProjectFile, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };

function media(id: string, kind: MediaItem['kind'], w = 1920, h = 1080): MediaItem {
  return { id, path: `/m/${id}`, name: id, kind, probe: { durationSec: kind === 'image' ? 86400 : 10, hasVideo: kind !== 'audio', hasAudio: kind === 'video', width: w, height: h }, proxy: null };
}

function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1080, height: 1920 } }); // a 9:16 project
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addMedia', media: media('wide', 'video') });
  run({ type: 'addMedia', media: media('logo', 'image', 400, 200) });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'wide', start: 0, in: 0, out: 90 } });
  return { ed, run, video };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;

describe('clip placement (shared by preview and export)', () => {
  it('fits a 16:9 picture in a 9:16 frame, leaving gaps for the background fill', () => {
    const p = clipPlacement({}, media('w', 'video'), { width: 1080, height: 1920 });
    expect(p.w).toBeCloseTo(1080);
    expect(p.h).toBeCloseTo(607.5);
    expect([p.cx, p.cy]).toEqual([540, 960]);
    expect(p.leavesGaps).toBe(true);
    expect(p.fill.h).toBeCloseTo(1920); // the blur fill covers the frame
  });
  it('fills, crops, moves and scales', () => {
    const fill = clipPlacement({ fit: 'fill' }, media('w', 'video'), { width: 1080, height: 1920 });
    expect(fill.h).toBeCloseTo(1920);
    expect(fill.leavesGaps).toBe(false);
    const p = clipPlacement({ crop: { left: 0.25, top: 0, right: 0.25, bottom: 0 }, transform: { x: 100, y: -50, scale: 0.5, rotation: 0 } }, media('w', 'video'), { width: 1080, height: 1920 });
    expect(p.crop).toEqual({ x: 480, y: 0, w: 960, h: 1080 });
    expect(p.w).toBeCloseTo(540); // 960 wide fits 1080, then half
    expect([p.cx, p.cy]).toEqual([640, 910]);
  });
});

describe('setClipFrame', () => {
  it('sets picture settings, leaves defaults out, resets with null, and undoes', () => {
    const { ed, run } = setup();
    run({ type: 'setClipFrame', clipId: 'a', transform: { x: 10, y: 20, scale: 1.5, rotation: 15 }, background: { kind: 'blur' }, opacity: 0.5 });
    expect(clip(ed, 'a')).toMatchObject({ transform: { x: 10, y: 20, scale: 1.5, rotation: 15 }, background: { kind: 'blur' }, opacity: 0.5 });
    run({ type: 'setClipFrame', clipId: 'a', transform: null, opacity: 1, background: { kind: 'none' } });
    expect(clip(ed, 'a').transform).toBeUndefined();
    expect(clip(ed, 'a').opacity).toBeUndefined();
    expect(clip(ed, 'a').background).toBeUndefined();
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'a').opacity).toBe(0.5);
  });
  it('refuses crops that leave nothing, bad colours and bad shapes', () => {
    const { run } = setup();
    expect(() => run({ type: 'setClipFrame', clipId: 'a', crop: { left: 0.5, top: 0, right: 0.5, bottom: 0 } })).toThrow(/at least 5%/);
    expect(() => run({ type: 'setClipFrame', clipId: 'a', background: { kind: 'color', color: 'red' } })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'setClipFrame', clipId: 'a', transform: { x: 0, y: 0, scale: 50, rotation: 0 } })).toThrow(CommandError);
    expect(() => run({ type: 'setClipFrame', clipId: 'a' })).toThrow(/Nothing/);
  });
});

describe('text tracks and images', () => {
  it('takes text clips on text tracks and images on video tracks, never the other way', () => {
    const { ed, run, video } = setup();
    run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 1 });
    run({ type: 'addClip', clip: { id: 't1', trackId: 'tx', mediaId: null, text: 'Title', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'img', trackId: video, mediaId: 'logo', start: 100, in: 0, out: 150 } });
    run({ type: 'setClipFrame', clipId: 'img', transform: { x: 300, y: -700, scale: 0.3, rotation: 0 } });
    expect(() => run({ type: 'addClip', clip: { id: 'bad', trackId: 'tx', mediaId: 'logo', start: 200, in: 0, out: 10 } })).toThrow(/text track/);
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    expect(() => run({ type: 'addClip', clip: { id: 'bad', trackId: audio, mediaId: 'logo', start: 200, in: 0, out: 10 } })).toThrow(/no audio/);
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(validateProjectFile(file).doc.clips.find((c) => c.id === 'img')?.transform?.scale).toBe(0.3);
  });
});

describe('duplicateToNewTracks', () => {
  it('makes a new track of the same kind right above each source track, copies at the same times, one undo step', () => {
    const { ed, run, video } = setup();
    const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    run({ type: 'addClip', clip: { id: 'k', trackId: captions, mediaId: null, text: 'hi', start: 30, in: 0, out: 30 } });
    run({ type: 'addComment', comment: { id: 'n', clipId: 'a', at: 10, text: 'note' } });
    let n = 0;
    const body = duplicateToNewTracks(ed.doc, ['a', 'k'], (p) => `${p}_new${(n += 1)}`)!;
    run(body);
    const kinds = ed.doc.tracks.map((t) => t.kind);
    expect(kinds).toEqual(['captions', 'captions', 'video', 'video', 'audio']);
    const newVideo = ed.doc.tracks[2];
    expect(newVideo.name).toBe('Video 2');
    const copies = ed.doc.clips.filter((c) => c.id.includes('_new'));
    expect(copies.map((c) => [c.trackId === newVideo.id || c.trackId === ed.doc.tracks[0].id, c.start]).sort()).toEqual([
      [true, 0],
      [true, 30],
    ]);
    expect(clip(ed, 'a').trackId).toBe(video);
    expect(ed.doc.comments).toHaveLength(1); // comments are not copied
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.tracks).toHaveLength(3);
    expect(ed.doc.clips).toHaveLength(2);
  });
});
