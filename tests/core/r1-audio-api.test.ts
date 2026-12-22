/**
 * Audio kit for agents: addSoundEffect, setDucking, bleep (captions and ranges),
 * enhanceVoice, detectBeats and cutToBeats, each one undo step through the ordinary commands.
 */
import { describe, expect, it } from 'vitest';
import { Editor, type Author, type CommandBody, type MediaItem } from '../../src/core';
import { ScriptSession, type MediaHost } from '../../src/api/session';
import { soundEffectPath } from '../../src/main/audioKit';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
const F = 30;

function project() {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: F } });
  const talk: MediaItem = { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 64, height: 36, fps: F }, proxy: null };
  const song: MediaItem = { id: 'song', path: '/p/media/song.mp3', name: 'song.mp3', kind: 'audio', probe: { durationSec: 30, hasVideo: false, hasAudio: true }, proxy: null };
  exec({ type: 'addMedia', media: talk });
  exec({ type: 'addMedia', media: song });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  exec({ type: 'addClip', clip: { id: 'v1', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 100 } });
  exec({ type: 'addClip', clip: { id: 'v2', trackId: video, mediaId: 'talk', start: 100, in: 200, out: 290 } });
  exec({ type: 'addClip', clip: { id: 'v3', trackId: video, mediaId: 'talk', start: 190, in: 300, out: 400 } });
  exec({ type: 'addClip', clip: { id: 'mu', trackId: audio, mediaId: 'song', start: 0, in: 0, out: 600 } });
  // A linked auto caption over the first clip: words at frames 30-45, 45-60 of talk.mp4.
  exec({ type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' }, index: 0 });
  exec({ type: 'addClip', clip: { id: 'c1', trackId: 'cap', mediaId: null, text: 'oh darn', start: 30, in: 0, out: 30, words: [[0, 15], [15, 30]], caption: { clip: 'v1', from: 30, to: 60, words: [[30, 45], [45, 60]] } } });
  return { ed, video, audio };
}

const host: MediaHost = {
  probe: async () => ({ durationSec: 1, hasVideo: false, hasAudio: true }),
  derive: async () => {
    throw new Error('no');
  },
  importFile: async () => {
    throw new Error('no');
  },
  soundEffect: async (name) => ({ path: soundEffectPath(name)!, name: `${name}.ogg`, kind: 'audio', probe: { durationSec: 0.9, hasVideo: false, hasAudio: true, audioCodec: 'vorbis' } }),
  // Beats every half second (120 BPM) from 0.
  beats: async () => ({ bpm: 120, beats: Array.from({ length: 60 }, (_, i) => i * 0.5), drops: [] }),
};

function session(ed: Editor) {
  return new ScriptSession(ed.toFile(), VIEW, AGENT, host);
}

/** Commit a script's batch to the editor, as the app does. */
function commit(ed: Editor, s: ScriptSession) {
  const c = s.finish('test')!;
  ed.apply(c.body, { author: AGENT, baseVersion: c.baseVersion, viaImport: c.viaImport });
  return c;
}

describe('audio kit API', () => {
  it('addSoundEffect puts the effect at the time asked, on a free audio track', async () => {
    const { ed } = project();
    const s = session(ed);
    const clip = (await s.call('addSoundEffect', [{ name: 'Whoosh', at: '1s' }])) as { start: number; track: string; length: number };
    // A1 holds the music there, so it goes on a new audio track.
    expect(clip).toMatchObject({ start: 30, track: 'A2', length: 27 });
    await expect(s.call('addSoundEffect', [{ name: 'kazoo', at: 0 }])).rejects.toThrow(/no sound effect called "kazoo"/);
    await expect(s.call('addSoundEffect', [{ name: 'pop', at: 0, track: 'V1' }])).rejects.toThrow(/audio track/);
    const c = commit(ed, s);
    expect(c.changes).toContain('Added the "Whoosh" sound effect');
    expect(ed.doc.media.some((m) => m.name === 'whoosh.ogg')).toBe(true);
    // One undo step.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.media.some((m) => m.name === 'whoosh.ogg')).toBe(false);
  });

  it('setDucking finds the voice track and reads back as track info', async () => {
    const { ed } = project();
    const s = session(ed);
    const t = (await s.call('setDucking', ['A1', { amount: 9 }])) as { ducking: unknown };
    expect(t.ducking).toEqual({ voice: 'V1', amount: -9, attack: 150, release: 400 });
    const off = (await s.call('setDucking', ['A1', null])) as { ducking?: unknown };
    expect(off.ducking).toBeUndefined();
  });

  it('bleep: a caption word at its footage time, a range on a clip, and silence', async () => {
    const { ed } = project();
    const s = session(ed);
    const v = (await s.call('bleep', ['c1', { words: [1] }])) as { id: string; bleeps: unknown };
    expect(v.id).toBe('v1');
    expect(v.bleeps).toEqual([{ start: 45, end: 60, mode: 'tone' }]);
    const v2 = (await s.call('bleep', ['v2', { range: { start: 110, end: 120 }, mode: 'silence' }])) as { bleeps: unknown };
    expect(v2.bleeps).toEqual([{ start: 110, end: 120, mode: 'silence' }]);
    await expect(s.call('bleep', ['c1', { range: { start: 0, end: 5 } }])).rejects.toThrow(/by its words/);
    commit(ed, s);
    // The bleep sticks to the footage: moving the clip moves it.
    ed.apply({ type: 'moveClip', clipId: 'v2', trackId: ed.doc.clips.find((c) => c.id === 'v2')!.trackId, start: 500 }, { author: USER, baseVersion: ed.version });
    const s2 = session(ed);
    expect(((await s2.call('clip', ['v2'])) as { bleeps: unknown }).bleeps).toEqual([{ start: 510, end: 520, mode: 'silence' }]);
    expect(((await s2.call('removeBleeps', ['v2'])) as { bleeps?: unknown }).bleeps).toBeUndefined();
  });

  it('enhanceVoice and detectBeats mark the clip', async () => {
    const { ed } = project();
    const s = session(ed);
    expect(((await s.call('enhanceVoice', ['v1'])) as { enhance?: boolean }).enhance).toBe(true);
    expect(((await s.call('enhanceVoice', ['v1', false])) as { enhance?: boolean }).enhance).toBeUndefined();
    const r = (await s.call('detectBeats', ['mu'])) as { bpm: number; beats: number[] };
    expect(r.bpm).toBe(120);
    expect(r.beats.slice(0, 4)).toEqual([0, 15, 30, 45]);
    await expect(s.call('detectBeats', ['c1'])).rejects.toThrow(/no audio/);
  });

  it('cutToBeats lays the clips of a track end to end on beats, in one undo step', async () => {
    const { ed } = project();
    const s = session(ed);
    await s.call('detectBeats', ['mu']);
    const r = (await s.call('cutToBeats', ['V1', { every: 2 }])) as { cut: number; clips: { id: string; start: number; end: number }[] };
    // Beats every 15 frames; every 2 beats = 30 frames: v1 (100) -> 30, v2 (90) -> 30, v3 (100) -> 30.
    expect(r.clips.map((c) => [c.id, c.start, c.end])).toEqual([['v1', 0, 30], ['v2', 30, 60], ['v3', 60, 90]]);
    expect(r.cut).toBe(3);
    const before = ed.version;
    commit(ed, s);
    expect(ed.version).toBe(before + 1);
    expect(ed.doc.clips.find((c) => c.id === 'v3')).toMatchObject({ start: 60 });
  });
});
