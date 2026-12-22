import { describe, expect, it } from 'vitest';
import { CommandError, Editor, StaleVersionError, formatTimecode, timelineDuration } from '../../src/core';
import { AGENT, USER, basicEditor, makeEditor, media, run } from './helpers';

describe('commands and versions', () => {
  it('increments the version and logs author, timestamp and versions', () => {
    const ed = makeEditor();
    expect(ed.version).toBe(0);
    const entry = run(ed, { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } }, AGENT);
    expect(ed.version).toBe(1);
    expect(entry).toMatchObject({ type: 'addTrack', author: AGENT, baseVersion: 0, version: 1 });
    expect(entry.timestamp).toMatch(/^2026-01-01T/);
    expect(ed.history).toHaveLength(1);
  });

  it('refuses a command based on an old version and leaves the project unchanged', () => {
    const ed = basicEditor();
    const old = ed.version;
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 10 });
    const before = ed.doc;
    expect(() =>
      ed.apply({ type: 'deleteClip', clipId: 'c1' }, { author: AGENT, baseVersion: old }),
    ).toThrow(StaleVersionError);
    expect(ed.doc).toBe(before);
    expect(ed.version).toBe(old + 1);
  });

  it('refuses stale undo and redo too', () => {
    const ed = basicEditor();
    expect(() => ed.undo({ author: USER, baseVersion: ed.version - 1 })).toThrow(StaleVersionError);
  });

  it('does not change anything when a command is invalid', () => {
    const ed = basicEditor();
    const v = ed.version;
    const doc = ed.doc;
    expect(() => run(ed, { type: 'deleteClip', clipId: 'nope' })).toThrow(CommandError);
    expect(ed.version).toBe(v);
    expect(ed.doc).toBe(doc);
  });

  it('tags clips with the author who last changed them', () => {
    const ed = basicEditor();
    expect(ed.doc.clips[0].editedBy).toEqual(USER);
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 30 }, AGENT);
    expect(ed.doc.clips[0].editedBy).toEqual(AGENT);
  });

  it('applies a batch as one undo step, all or nothing', () => {
    const ed = makeEditor();
    run(ed, {
      type: 'batch',
      label: 'Set up tracks',
      commands: [
        { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } },
        { type: 'addTrack', track: { id: 't1', name: 'T1', kind: 'captions' } },
      ],
    });
    expect(ed.doc.tracks).toHaveLength(2);
    expect(() =>
      run(ed, {
        type: 'batch',
        label: 'Broken',
        commands: [
          { type: 'renameTrack', trackId: 'v1', name: 'Main' },
          { type: 'deleteClip', clipId: 'missing' },
        ],
      }),
    ).toThrow(CommandError);
    expect(ed.doc.tracks[0].name).toBe('V1');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.tracks).toHaveLength(0);
  });
});

describe('undo and redo', () => {
  it('undoes and redoes in order, bumping the version each time', () => {
    const ed = basicEditor();
    const v = ed.version;
    run(ed, { type: 'splitClip', clipId: 'c1', at: 100, newClipId: 'c2' });
    expect(ed.doc.clips).toHaveLength(2);

    const u = ed.undo({ author: USER, baseVersion: ed.version })!;
    expect(ed.doc.clips).toHaveLength(1);
    expect(ed.version).toBe(v + 2);
    expect(u.type).toBe('undo');
    expect(ed.history.find((h) => h.id === u.targetId)?.undone).toBe(true);

    ed.redo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips).toHaveLength(2);
    expect(ed.version).toBe(v + 3);
    expect(ed.history.find((h) => h.id === u.targetId)?.undone).toBe(false);
  });

  it('clears redo after a new command', () => {
    const ed = basicEditor();
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 5 });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.canRedo).toBe(true);
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 9 });
    expect(ed.canRedo).toBe(false);
  });

  it('can undo an agent change as the user', () => {
    const ed = basicEditor();
    run(ed, { type: 'deleteClip', clipId: 'c1' }, AGENT);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.map((c) => c.id)).toEqual(['c1']);
  });

  it('returns null with nothing to undo', () => {
    const ed = makeEditor();
    expect(ed.undo({ author: USER, baseVersion: 0 })).toBeNull();
    expect(ed.version).toBe(0);
  });

  it('round-trips through the project file', () => {
    const ed = basicEditor();
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    const ed2 = new Editor(file);
    expect(ed2.version).toBe(ed.version);
    expect(ed2.doc).toEqual(ed.doc);
    expect(ed2.history).toHaveLength(ed.history.length);
    expect(ed2.canUndo).toBe(false);
  });
});

describe('timeline rules', () => {
  it('refuses overlapping clips on one track', () => {
    const ed = basicEditor();
    expect(() =>
      run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 299, in: 0, out: 10 } }),
    ).toThrow(/overlap/);
    run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 300, in: 0, out: 10 } });
    expect(timelineDuration(ed.doc)).toBe(310);
  });

  it('refuses clips past the end of the media and wrong track kinds', () => {
    const ed = basicEditor();
    run(ed, { type: 'addTrack', track: { id: 't1', name: 'T1', kind: 'captions' } });
    expect(() =>
      run(ed, { type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'm1', start: 400, in: 0, out: 301 } }),
    ).toThrow(/past the end/);
    expect(() =>
      run(ed, { type: 'addClip', clip: { id: 'x', trackId: 't1', mediaId: 'm1', start: 0, in: 0, out: 30 } }),
    ).toThrow(/captions track/);
    run(ed, { type: 'addMedia', media: media('a1', 5, 'audio') });
    expect(() =>
      run(ed, { type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'a1', start: 400, in: 0, out: 30 } }),
    ).toThrow(/no picture/);
  });

  it('trims both edges within the source', () => {
    const ed = basicEditor();
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: 30 });
    expect(ed.doc.clips[0]).toMatchObject({ start: 30, in: 30, out: 300 });
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -100 });
    expect(ed.doc.clips[0]).toMatchObject({ start: 30, in: 30, out: 200 });
    expect(() => run(ed, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: -31 })).toThrow();
    expect(() => run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: 101 })).toThrow(/past the end/);
  });

  it('splits a clip into two halves that cover the same frames', () => {
    const ed = basicEditor();
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 50 });
    run(ed, { type: 'splitClip', clipId: 'c1', at: 150, newClipId: 'c2' });
    const [a, b] = ed.doc.clips;
    expect(a).toMatchObject({ id: 'c1', start: 50, in: 0, out: 100 });
    expect(b).toMatchObject({ id: 'c2', start: 150, in: 100, out: 300 });
    expect(() => run(ed, { type: 'splitClip', clipId: 'c2', at: 150, newClipId: 'c3' })).toThrow(/inside/);
  });

  it('reorders, renames and removes tracks', () => {
    const ed = basicEditor();
    run(ed, { type: 'addTrack', track: { id: 'a1', name: 'A1', kind: 'audio' } });
    run(ed, { type: 'moveTrack', trackId: 'a1', toIndex: 0 });
    expect(ed.doc.tracks.map((t) => t.id)).toEqual(['a1', 'v1']);
    run(ed, { type: 'renameTrack', trackId: 'v1', name: '  Main  ' });
    expect(ed.doc.tracks[1].name).toBe('Main');
    run(ed, { type: 'removeTrack', trackId: 'v1' });
    expect(ed.doc.clips).toHaveLength(0);
  });

  it('changes the frame rate with clips on the timeline: times convert, one undo step', () => {
    const ed = basicEditor();
    run(ed, { type: 'setSettings', settings: { fps: 25 } });
    expect(ed.doc.settings.fps).toBe(25);
    expect(ed.doc.clips[0]).toMatchObject({ start: 0, in: 0, out: 250 });
    expect(ed.history.at(-1)!.summary).toBe('Changed the frame rate to 25 fps');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips[0]).toMatchObject({ start: 0, in: 0, out: 300 });
    run(ed, { type: 'setSettings', settings: { width: 1280, height: 720 } });
    expect(ed.doc.settings.width).toBe(1280);
  });

  it('formats timecode', () => {
    expect(formatTimecode(0, 30)).toBe('00:00:00:00');
    expect(formatTimecode(30 * 61 + 7, 30)).toBe('00:01:01:07');
  });
});
