import { describe, expect, it } from 'vitest';
import {
  CommandError,
  Editor,
  LIMITS,
  ProjectFileError,
  StaleVersionError,
  applyCommand,
  validateCommand,
  validateProjectFile,
  type CommandBody,
} from '../../src/core';
import { AGENT, USER, basicEditor, media, run } from './helpers';

/** Apply something that is not a well-typed command, as JSON from outside would be. */
function applyRaw(ed: Editor, body: unknown, author: unknown = USER, baseVersion: unknown = ed.version) {
  return ed.apply(body as CommandBody, { author: author as typeof USER, baseVersion: baseVersion as number });
}

describe('commands from outside are checked at runtime', () => {
  it('refuses an unknown command type and leaves the project and version alone', () => {
    const ed = basicEditor();
    const { doc, version } = ed;
    expect(() => applyRaw(ed, { type: 'formatDisk' })).toThrow(CommandError);
    expect(() => applyRaw(ed, { type: 'formatDisk' })).toThrow(/Unknown command type/);
    expect(ed.doc).toBe(doc);
    expect(ed.version).toBe(version);
    expect(ed.history).toHaveLength(3);
  });

  it('applyCommand itself fails on an unknown type instead of returning nothing', () => {
    const ed = basicEditor();
    expect(() =>
      applyCommand(ed.doc, { type: 'nope' } as unknown as CommandBody, {
        commandId: 'x',
        author: USER,
        timestamp: 't',
      }),
    ).toThrow(CommandError);
  });

  it('refuses unknown keys, wrong types and missing fields with CommandError, never TypeError', () => {
    const ed = basicEditor();
    const bad: unknown[] = [
      null,
      'deleteClip',
      [],
      { type: 'deleteClip' },
      { type: 'deleteClip', clipId: 'c1', extra: true },
      { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: '10' },
      { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: Number.NaN },
      { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: Infinity },
      { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 1.5 },
      { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: LIMITS.maxFrames + 1 },
      { type: 'moveClip', clipId: '../etc', trackId: 'v1', start: 0 },
      { type: 'addComment', comment: null },
      { type: 'addComment', comment: { id: 'k', clipId: 'c1', at: 1, text: 'x'.repeat(LIMITS.textLength + 1) } },
      { type: 'renameTrack', trackId: 'v1', name: 'x'.repeat(LIMITS.nameLength + 1) },
      { type: 'setSettings', settings: { fps: -30 } },
      { type: 'setSettings', settings: { width: 0 } },
      { type: 'trimClip', clipId: 'c1', edge: 'middle', delta: 1 },
      { type: 'batch', label: 'x', commands: 'all' },
      { type: 'batch', label: 'x', commands: [{ type: 'batch', label: 'y', commands: [] }] },
    ];
    for (const body of bad) {
      let error: unknown;
      try {
        applyRaw(ed, body);
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(body)?.slice(0, 80)).toBeInstanceOf(CommandError);
    }
    expect(ed.version).toBe(3);
  });

  it('refuses a missing or non-number base version and a bad author', () => {
    const ed = basicEditor();
    expect(() => applyRaw(ed, { type: 'deleteClip', clipId: 'c1' }, USER, null)).toThrow(CommandError);
    expect(() => ed.apply({ type: 'deleteClip', clipId: 'c1' }, { author: USER } as never)).toThrow(CommandError);
    expect(() => applyRaw(ed, { type: 'deleteClip', clipId: 'c1' }, USER, '3')).toThrow(CommandError);
    expect(() => applyRaw(ed, { type: 'deleteClip', clipId: 'c1' }, USER, 2)).toThrow(StaleVersionError);
    expect(() => applyRaw(ed, { type: 'deleteClip', clipId: 'c1' }, { kind: 'root', name: 'x' })).toThrow(CommandError);
    expect(() => applyRaw(ed, { type: 'deleteClip', clipId: 'c1' }, { kind: 'user', name: 'x', admin: true })).toThrow(CommandError);
    expect(ed.doc.clips).toHaveLength(1);
  });

  it('returns a clean copy of a valid command', () => {
    const body = validateCommand({ type: 'addTrack', track: { id: 't9', name: 'T', kind: 'audio' }, index: 1 });
    expect(body).toEqual({ type: 'addTrack', track: { id: 't9', name: 'T', kind: 'audio' }, index: 1 });
  });

  it('only lets agents add media through the host import', () => {
    const ed = basicEditor();
    expect(() => run(ed, { type: 'addMedia', media: media('m9') }, AGENT)).toThrow(/media import/);
    expect(() =>
      run(ed, { type: 'batch', label: 'sneaky', commands: [{ type: 'addMedia', media: media('m9') }] }, AGENT),
    ).toThrow(/media import/);
    ed.apply({ type: 'addMedia', media: media('m9') }, { author: AGENT, baseVersion: ed.version, viaImport: true });
    run(ed, { type: 'addMedia', media: media('m10') }, USER);
    expect(ed.doc.media.map((m) => m.id)).toEqual(['m1', 'm9', 'm10']);
  });
});

describe('project files are checked before use', () => {
  const good = () => JSON.parse(JSON.stringify(basicEditor().toFile()));

  it('accepts a saved project', () => {
    const f = good();
    expect(validateProjectFile(f)).toEqual(f);
    expect(new Editor(f).doc.clips).toHaveLength(1);
  });

  it('refuses unknown fields anywhere', () => {
    for (const mutate of [
      (f: any) => (f.extra = 1),
      (f: any) => (f.doc.extra = 1),
      (f: any) => (f.doc.settings.extra = 1),
      (f: any) => (f.doc.tracks[0].evil = 'x'),
      (f: any) => (f.doc.clips[0].evil = 'x'),
      (f: any) => (f.doc.media[0].probe.evil = 'x'),
      (f: any) => (f.history[0].evil = 'x'),
    ]) {
      const f = good();
      mutate(f);
      expect(() => validateProjectFile(f)).toThrow(/unknown field/);
    }
  });

  const cases: [string, (f: any) => void, RegExp][] = [
    ['not an object', (f) => Object.keys(f).forEach((k) => delete f[k]), /schema/],
    ['negative fps', (f) => (f.doc.settings.fps = -30), /fps/],
    ['NaN fps', (f) => (f.doc.settings.fps = 'NaN'), /fps/],
    ['huge fps', (f) => (f.doc.settings.fps = 1e9), /fps/],
    ['zero width', (f) => (f.doc.settings.width = 0), /width/],
    ['fractional frame', (f) => (f.doc.clips[0].start = 1.5), /start/],
    ['negative start', (f) => (f.doc.clips[0].start = -1), /start/],
    ['frames over the cap', (f) => (f.doc.clips[0].out = LIMITS.maxFrames + 1), /out/],
    ['out before in', (f) => (f.doc.clips[0].out = 0), /end after it starts/],
    ['clip on a missing track', (f) => (f.doc.clips[0].trackId = 'ghost'), /track that does not exist/],
    ['clip with missing media', (f) => (f.doc.clips[0].mediaId = 'ghost'), /media that does not exist/],
    ['duplicate track ids', (f) => f.doc.tracks.push({ ...f.doc.tracks[0] }), /share one id/],
    ['clips that overlap', (f) => f.doc.clips.push({ ...f.doc.clips[0], id: 'c2', start: 10 }), /overlap/],
    ['comment on a missing clip', (f) => f.doc.comments.push({ id: 'k', clipId: 'ghost', at: 0, text: 'x', author: USER, createdAt: 't' }), /clip that does not exist/],
    ['clips not a list', (f) => (f.doc.clips = {}), /list/],
    ['bad author kind', (f) => (f.doc.clips[0].editedBy = { kind: 'root', name: 'x' }), /kind/],
    ['zero media duration', (f) => (f.doc.media[0].probe.durationSec = 0), /durationSec/],
    ['unknown track kind', (f) => (f.doc.tracks[0].kind = 'sticker'), /kind/],
    ['wrong schema', (f) => (f.schema = 2), /schema/],
  ];
  for (const [name, mutate, message] of cases) {
    it(`refuses ${name}`, () => {
      const f = good();
      mutate(f);
      expect(() => validateProjectFile(f)).toThrow(ProjectFileError);
      expect(() => validateProjectFile(f)).toThrow(message);
      expect(() => new Editor(f)).toThrow(ProjectFileError);
    });
  }
});
