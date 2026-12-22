import { describe, expect, it } from 'vitest';
import { CommandError, Editor, nextTrackName, type TrackKind } from '../../src/core';
import { AGENT, USER, media, newProjectEditor, run } from './helpers';

describe('default tracks', () => {
  it('starts a new project with one Captions, one Video and one Audio track at version 0', () => {
    const ed = newProjectEditor();
    expect(ed.doc.tracks.map((t) => [t.name, t.kind])).toEqual([
      ['Captions', 'captions'],
      ['Video', 'video'],
      ['Audio', 'audio'],
    ]);
    expect(new Set(ed.doc.tracks.map((t) => t.id)).size).toBe(3);
    expect(ed.version).toBe(0);
    expect(ed.history).toHaveLength(0);
  });

  it('gives each new project its own track ids', () => {
    const a = new Editor().doc.tracks.map((t) => t.id);
    const b = new Editor().doc.tracks.map((t) => t.id);
    expect(a.some((id) => b.includes(id))).toBe(false);
  });

  it('lets you rename, reorder and delete the default tracks, with undo', () => {
    const ed = newProjectEditor();
    const [captions, video, audio] = ed.doc.tracks;
    run(ed, { type: 'renameTrack', trackId: captions.id, name: 'Subtitles' });
    run(ed, { type: 'moveTrack', trackId: audio.id, toIndex: 0 });
    expect(ed.doc.tracks.map((t) => t.name)).toEqual(['Audio', 'Subtitles', 'Video']);
    run(ed, { type: 'removeTrack', trackId: video.id }, AGENT);
    expect(ed.doc.tracks.map((t) => t.name)).toEqual(['Audio', 'Subtitles']);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.tracks.map((t) => t.name)).toEqual(['Audio', 'Subtitles', 'Video']);
  });

  it('can remove every track and add any kind again', () => {
    const ed = newProjectEditor();
    for (const t of [...ed.doc.tracks]) run(ed, { type: 'removeTrack', trackId: t.id });
    expect(ed.doc.tracks).toHaveLength(0);
    for (const kind of ['captions', 'captions', 'video', 'audio'] as TrackKind[]) {
      run(ed, { type: 'addTrack', track: { id: `t_${ed.version}`, name: nextTrackName(ed.doc.tracks, kind), kind, autoName: true } });
    }
    // Names count from the bottom, like the codes (C1 is the lower captions track).
    expect(ed.doc.tracks.map((t) => t.name)).toEqual(['Captions 2', 'Captions', 'Video', 'Audio']);
  });

  it('refuses unknown track kinds', () => {
    const ed = newProjectEditor();
    expect(() => run(ed, { type: 'addTrack', track: { id: 'x', name: 'X', kind: 'sticker' as TrackKind } })).toThrow(
      CommandError,
    );
    expect(ed.doc.tracks).toHaveLength(3);
  });

  it('puts caption clips only on captions tracks and media only on media tracks', () => {
    const ed = newProjectEditor();
    const [captions, video, audio] = ed.doc.tracks;
    run(ed, { type: 'addMedia', media: media('m1') });
    run(ed, { type: 'addClip', clip: { id: 'cap', trackId: captions.id, mediaId: null, text: 'Hello', start: 0, in: 0, out: 30 } });
    run(ed, { type: 'addClip', clip: { id: 'vid', trackId: video.id, mediaId: 'm1', start: 0, in: 0, out: 30 } });
    run(ed, { type: 'addClip', clip: { id: 'aud', trackId: audio.id, mediaId: 'm1', start: 0, in: 0, out: 30 } });
    expect(() =>
      run(ed, { type: 'addClip', clip: { id: 'bad', trackId: video.id, mediaId: null, text: 'x', start: 100, in: 0, out: 30 } }),
    ).toThrow(/captions or text tracks/);
    expect(() => run(ed, { type: 'moveClip', clipId: 'vid', trackId: captions.id, start: 100 })).toThrow(/captions track/);
    run(ed, { type: 'setClipText', clipId: 'cap', text: 'Hello there' });
    expect(ed.doc.clips.find((c) => c.id === 'cap')?.text).toBe('Hello there');
  });
});
