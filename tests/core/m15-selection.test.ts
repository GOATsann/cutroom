import { describe, expect, it } from 'vitest';
import { CommandError, Editor, validateCommand, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude' };

function media(id: string, sec = 10): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, fps: 30 }, proxy: null };
}

function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  run({ type: 'addMedia', media: media('m') });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 30, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 100, in: 0, out: 30 } });
  return { ed, run, video, audio };
}

const at = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;

describe('moveClips (group move)', () => {
  it('moves several clips at once, even when they swap places', () => {
    const { ed, run, video } = setup();
    run({ type: 'moveClips', moves: [{ clipId: 'a', trackId: video, start: 30 }, { clipId: 'b', trackId: video, start: 0 }] });
    expect([at(ed, 'a').start, at(ed, 'b').start]).toEqual([30, 0]);
  });

  it('keeps the gap between moved clips and is one undo step', () => {
    const { ed, run, video } = setup();
    run({ type: 'moveClips', moves: [{ clipId: 'a', trackId: video, start: 200 }, { clipId: 'b', trackId: video, start: 230 }] }, AGENT);
    expect([at(ed, 'a').start, at(ed, 'b').start]).toEqual([200, 230]);
    expect(at(ed, 'a').editedBy).toEqual(AGENT);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect([at(ed, 'a').start, at(ed, 'b').start]).toEqual([0, 30]);
  });

  it('refuses overlaps with clips that stay, wrong tracks, and duplicates, changing nothing', () => {
    const { ed, run, video, audio } = setup();
    const v = ed.version;
    expect(() => run({ type: 'moveClips', moves: [{ clipId: 'a', trackId: video, start: 90 }, { clipId: 'b', trackId: video, start: 120 }] })).toThrow(CommandError);
    expect(() => run({ type: 'moveClips', moves: [{ clipId: 'a', trackId: video, start: 0 }, { clipId: 'a', trackId: video, start: 5 }] })).toThrow(/twice/);
    expect(() => run({ type: 'moveClips', moves: [] })).toThrow(/Nothing/);
    // A clip on a video track never moves onto an audio track (Detach audio does that); captions never.
    const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    expect(() => run({ type: 'moveClips', moves: [{ clipId: 'a', trackId: captions, start: 0 }] })).toThrow(/captions/);
    expect(() => run({ type: 'moveClips', moves: [{ clipId: 'a', trackId: audio, start: 0 }] })).toThrow(/Video clips go on video tracks/);
    expect(ed.version).toBe(v);
  });

  it('is validated like every other command', () => {
    expect(() => validateCommand({ type: 'moveClips', moves: [{ clipId: 'a', trackId: 't', start: -1 }] })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'moveClips', moves: [{ clipId: 'a', trackId: 't', start: 1, extra: 1 }] })).toThrow(/unknown field/);
    expect(validateCommand({ type: 'moveClips', moves: [{ clipId: 'a', trackId: 't', start: 1 }] })).toEqual({
      type: 'moveClips',
      moves: [{ clipId: 'a', trackId: 't', start: 1 }],
    });
  });
});

describe('copy, paste and duplicate are batches of addClip', () => {
  it('pastes several clips as one undo step and refuses a pasted overlap whole', () => {
    const { ed, run, video } = setup();
    run({
      type: 'batch',
      label: 'Pasted 2 clips',
      commands: [
        { type: 'addClip', clip: { id: 'a2', trackId: video, mediaId: 'm', start: 200, in: 0, out: 30 } },
        { type: 'addClip', clip: { id: 'b2', trackId: video, mediaId: 'm', start: 230, in: 0, out: 30 } },
      ],
    });
    expect(ed.doc.clips).toHaveLength(5);
    const v = ed.version;
    expect(() =>
      run({
        type: 'batch',
        label: 'Pasted 2 clips',
        commands: [
          { type: 'addClip', clip: { id: 'x', trackId: video, mediaId: 'm', start: 140, in: 0, out: 30 } },
          { type: 'addClip', clip: { id: 'y', trackId: video, mediaId: 'm', start: 110, in: 0, out: 30 } },
        ],
      }),
    ).toThrow(/overlap/);
    expect(ed.version).toBe(v);
    expect(ed.doc.clips).toHaveLength(5);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips).toHaveLength(3);
  });
});
