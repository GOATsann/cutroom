/**
 * The bundled sound effects are fit for video (long enough, start at once, peaks under
 * -1 dBTP), and beat markers come in two kinds, beats and drops (markers, detection, snapping, cuts,
 * the agent API).
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  Editor,
  addMarker,
  beatCuts,
  clipMarkers,
  detectBeats,
  guessDrops,
  nearestMarker,
  removeBeat,
  setBeatKind,
  snapToBeat,
  timelineBeats,
  timelineDrops,
  validateProjectFile,
  type Author,
  type CommandBody,
  type MediaItem,
} from '../../src/core';
import { ScriptSession, type MediaHost } from '../../src/api/session';
import { findTool } from '../../src/main/ffprobe';
import { soundEffectPath } from '../../src/main/audioKit';
import { SOUND_EFFECTS } from '../../src/shared/sfx';

const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');

/** A file's samples as float32 (every channel, interleaved) at `rate`. */
function decode(path: string, rate: number): Float32Array {
  const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', path, '-ar', String(rate), '-f', 'f32le', '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  if (r.status !== 0) throw new Error(`ffmpeg could not decode ${path}: ${String(r.stderr).slice(-400)}`);
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

function channels(path: string): number {
  const probe = spawnSync(ffprobe!, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', path], { encoding: 'utf8', timeout: 60_000 });
  return Number(String(probe.stdout).trim()) || 1;
}

describe('bundled sound effects are usable in a video edit', () => {
  it.skipIf(!ffmpeg || !ffprobe)('each is at least 0.15 s, starts within 5 ms, peaks at or under -1 dBTP, and has no DC offset', () => {
    const problems: string[] = [];
    for (const s of SOUND_EFFECTS) {
      const path = soundEffectPath(s.name)!;
      const ch = channels(path);
      const x = decode(path, 48000);
      const frames = x.length / ch;
      const seconds = frames / 48000;
      let peak = 0;
      let sum = 0;
      for (const v of x) {
        peak = Math.max(peak, Math.abs(v));
        sum += v;
      }
      // No DC offset: the mean sample is (nearly) zero.
      const mean = sum / x.length;
      // Where the sound starts: the first sample at 1% of the peak (-40 dB).
      let first = 0;
      while (first < x.length && Math.abs(x[first]) < peak * 0.01) first += 1;
      const leadMs = (Math.floor(first / ch) / 48000) * 1000;
      // True peak: 4x oversampled (decoded at 192 kHz).
      let tp = 0;
      for (const v of decode(path, 192000)) tp = Math.max(tp, Math.abs(v));
      const tpDb = 20 * Math.log10(tp);
      if (seconds < 0.15) problems.push(`${s.name} is ${seconds.toFixed(3)} s long (at least 0.15 s)`);
      if (leadMs > 5) problems.push(`${s.name} starts after ${leadMs.toFixed(1)} ms of silence (at most 5 ms)`);
      if (tpDb > -1) problems.push(`${s.name} peaks at ${tpDb.toFixed(2)} dBTP (at most -1 dBTP)`);
      if (Math.abs(mean) >= 1e-3) problems.push(`${s.name} has a DC offset (mean sample ${mean.toExponential(2)}, under 1e-3 wanted)`);
      if (peak < 0.05) problems.push(`${s.name} is nearly silent (peak ${peak.toFixed(3)})`);
      if (Math.abs(seconds - s.seconds) > 0.05) problems.push(`${s.name} is ${seconds.toFixed(3)} s but the list says ${s.seconds} s`);
    }
    expect(problems).toEqual([]);
  }, 120_000);
});

// ------------------------------------------------------------------ beats and drops

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const F = 30;
const SR = 22050;

/** A small deterministic noise source. */
function noise(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1664525 + 1013904223) % 4294967296;
    return x / 2147483648 - 1;
  };
}

/**
 * Synthetic dance music at 120 BPM: `parts` of [seconds, "quiet" | "loud" | "silent"]. Quiet parts are a
 * build-up (soft hats on every beat getting louder, a high pad, no kick or bass); loud parts have a
 * kick on every beat, a 55 Hz bass and louder hats.
 */
function music(parts: [number, 'quiet' | 'loud' | 'silent'][]): Float32Array {
  const total = parts.reduce((n, [d]) => n + d, 0);
  const out = new Float32Array(Math.round(total * SR));
  const rnd = noise(7);
  let t0 = 0;
  for (const [dur, kind] of parts) {
    const a = Math.round(t0 * SR);
    const b = Math.round((t0 + dur) * SR);
    for (let i = a; i < b; i += 1) {
      const t = i / SR;
      const local = t - t0;
      const sinceBeat = t % 0.5;
      let v = 0;
      if (kind === 'quiet') {
        const rise = 0.4 + 0.6 * (local / dur);
        v += 0.1 * rise * rnd() * Math.exp(-sinceBeat / 0.012);
        v += 0.02 * rise * Math.sin(2 * Math.PI * 880 * t);
      } else if (kind === 'loud') {
        v += 0.7 * Math.sin(2 * Math.PI * (50 * sinceBeat + 80 * 0.03 * (1 - Math.exp(-sinceBeat / 0.03)))) * Math.exp(-sinceBeat / 0.15);
        v += 0.25 * Math.sin(2 * Math.PI * 55 * t);
        v += 0.2 * rnd() * Math.exp(-sinceBeat / 0.012);
      }
      out[i] = v;
    }
    t0 += dur;
  }
  return out;
}

const near = (list: readonly number[], t: number, within = 0.07) => list.some((x) => Math.abs(x - t) <= within);

describe('drop detection on synthetic music', () => {
  it('finds the drop after each quiet build-up, and keeps the beats', () => {
    const r = detectBeats(music([[6, 'quiet'], [6, 'loud'], [6, 'quiet'], [6, 'loud']]), SR);
    expect(Math.abs(r.bpm - 120)).toBeLessThan(2);
    expect(r.drops.length).toBe(2);
    expect(near(r.drops, 6)).toBe(true);
    expect(near(r.drops, 18)).toBe(true);
    // A marker is a beat or a drop: the drops are not in the beats, and the beats go on.
    for (const d of r.drops) expect(r.beats.includes(d)).toBe(false);
    expect(r.beats.length).toBeGreaterThan(35);
    // A short gap of silence right before the drop (a common break) still counts.
    const gap = detectBeats(music([[5.5, 'quiet'], [0.5, 'silent'], [6, 'loud']]), SR);
    expect(gap.drops.length).toBe(1);
    expect(near(gap.drops, 6)).toBe(true);
  });

  it('finds no drop in music that stays the same, or where it starts after silence', () => {
    expect(detectBeats(music([[16, 'loud']]), SR).drops).toEqual([]);
    expect(detectBeats(music([[16, 'quiet']]), SR).drops).toEqual([]);
    const late = detectBeats(music([[3, 'silent'], [12, 'loud']]), SR);
    expect(late.drops).toEqual([]);
    expect(late.beats.length).toBeGreaterThan(15);
  });

  it('keeps drops at least 8 s apart, the strongest winning', () => {
    const x = music([[6, 'quiet'], [3, 'loud'], [1.5, 'quiet'], [6, 'loud']]);
    const beats = Array.from({ length: 33 }, (_, i) => i * 0.5);
    const drops = guessDrops(x, SR, beats);
    expect(drops.length).toBe(1);
    expect(drops[0]).toBeCloseTo(6, 1);
  });
});

describe('beat and drop markers', () => {
  it('adds, switches and removes markers; one kind per marker', () => {
    let k = addMarker(undefined, 1, 'beat');
    k = addMarker(k, 2, 'drop');
    expect(k).toEqual({ beats: [1], drops: [2] });
    // A marker within 50 ms of another replaces it, whatever its kind.
    k = addMarker(k, 2.03, 'beat');
    expect(k).toEqual({ beats: [1, 2.03], drops: [] });
    k = setBeatKind(k, 1, 'drop')!;
    expect(k).toEqual({ beats: [2.03], drops: [1] });
    expect(setBeatKind(k, 5, 'drop')).toBeNull();
    expect(nearestMarker(k, 1.2, 0.25)).toEqual({ at: 1, kind: 'drop' });
    expect(nearestMarker(k, 1.5, 0.25)).toBeNull();
    expect(removeBeat(k, 1)).toEqual({ beats: [2.03], drops: [] });
  });

  function project() {
    const ed = new Editor();
    const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { fps: F } });
    const song: MediaItem = { id: 'song', path: '/p/media/song.mp3', name: 'song.mp3', kind: 'audio', probe: { durationSec: 30, hasVideo: false, hasAudio: true }, proxy: null };
    const talk: MediaItem = { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 64, height: 36, fps: F }, proxy: null };
    exec({ type: 'addMedia', media: song });
    exec({ type: 'addMedia', media: talk });
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    exec({ type: 'addClip', clip: { id: 'mu', trackId: audio, mediaId: 'song', start: 0, in: 0, out: 600 } });
    exec({ type: 'addClip', clip: { id: 'v1', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 200 } });
    exec({ type: 'addClip', clip: { id: 'v2', trackId: video, mediaId: 'talk', start: 200, in: 200, out: 400 } });
    return { ed, exec };
  }

  it('drops show in their own list, snap like beats, and History says what changed', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.5, 1, 1.5], drops: [2], bpm: 120 });
    const mu = () => ed.doc.clips.find((c) => c.id === 'mu')!;
    expect(clipMarkers(mu(), F).map((m) => [m.frame, m.kind])).toEqual([[15, 'beat'], [30, 'beat'], [45, 'beat'], [60, 'drop']]);
    expect(timelineBeats(ed.doc)).toEqual([15, 30, 45, 60]);
    expect(timelineDrops(ed.doc)).toEqual([60]);
    expect(snapToBeat(timelineBeats(ed.doc), 58, 3)).toBe(60);
    // Markers follow the footage: move the clip 10 frames right.
    exec({ type: 'moveClip', clipId: 'mu', trackId: mu().trackId, start: 10 });
    expect(timelineDrops(ed.doc)).toEqual([70]);
    exec({ type: 'moveClip', clipId: 'mu', trackId: mu().trackId, start: 0 });
    // History lines.
    exec({ type: 'setClipAudioKit', clipId: 'mu', ...addMarker(mu().audioKit, 3, 'drop') });
    expect(ed.history.at(-1)?.summary).toMatch(/Added a drop on "song.mp3"/);
    exec({ type: 'setClipAudioKit', clipId: 'mu', ...setBeatKind(mu().audioKit, 1, 'drop')! });
    expect(ed.history.at(-1)?.summary).toMatch(/Made a beat on "song.mp3" a drop/);
    exec({ type: 'setClipAudioKit', clipId: 'mu', ...removeBeat(mu().audioKit, 3) });
    expect(ed.history.at(-1)?.summary).toMatch(/Removed a drop from "song.mp3"/);
    // Lists compared value by value: a new detection with the same counts is not "made a beat a drop".
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.5, 1.5, 2.5], drops: [2] });
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.7, 1.5], drops: [1.1, 2] });
    expect(ed.history.at(-1)?.summary).toMatch(/Marked 2 beats and 2 drops on "song.mp3"/);
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.7], drops: [1.1, 1.5, 2] });
    expect(ed.history.at(-1)?.summary).toMatch(/Made a beat on "song.mp3" a drop/);
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.5, 1.5], drops: [1, 2] });
    // A beat set where a drop is goes (one kind per marker); the tempo stays while markers do.
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.5, 2.01] });
    expect(mu().audioKit).toMatchObject({ beats: [0.5], drops: [1, 2], bpm: 120 });
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: null });
    expect(mu().audioKit).toMatchObject({ drops: [1, 2], bpm: 120 });
    exec({ type: 'setClipAudioKit', clipId: 'mu', drops: null });
    expect(mu().audioKit).toBeUndefined();
  });

  it('Cut to the beat counts drops as beats, and can cut on drops only', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [1, 2, 4, 5], drops: [3, 6] });
    const clips = ed.doc.clips.filter((c) => c.id === 'v1' || c.id === 'v2');
    // Every 2 markers (beats and drops): 60 frames, then 120.
    expect(beatCuts(clips, timelineBeats(ed.doc), 2).map((p) => [p.id, p.start, p.length])).toEqual([['v1', 0, 60], ['v2', 60, 60]]);
    // On drops only: v1 ends on the drop at 3 s, v2 on the drop at 6 s.
    expect(beatCuts(clips, timelineDrops(ed.doc), 1).map((p) => [p.id, p.start, p.length])).toEqual([['v1', 0, 90], ['v2', 90, 90]]);
  });

  it('an old project (beats only) opens with every marker a beat; drops are kept in the file', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipAudioKit', clipId: 'mu', beats: [0.5, 1], bpm: 120 });
    const old = JSON.parse(JSON.stringify(ed.toFile()));
    const loaded = validateProjectFile(old);
    const mu = loaded.doc.clips.find((c) => c.id === 'mu')!;
    expect(clipMarkers(mu, F).every((m) => m.kind === 'beat')).toBe(true);
    exec({ type: 'setClipAudioKit', clipId: 'mu', drops: [2] });
    const again = validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));
    expect(again.doc.clips.find((c) => c.id === 'mu')!.audioKit).toEqual({ beats: [0.5, 1], drops: [2], bpm: 120 });
    expect(() => validateProjectFile({ ...old, doc: { ...old.doc, clips: old.doc.clips.map((c: { id: string }) => (c.id === 'mu' ? { ...c, audioKit: { drops: [2, 1] } } : c)) } })).toThrow(/time order/);
  });

  const host: MediaHost = {
    probe: async () => ({ durationSec: 1, hasVideo: false, hasAudio: true }),
    derive: async () => {
      throw new Error('no');
    },
    importFile: async () => {
      throw new Error('no');
    },
    beats: async () => ({ bpm: 120, beats: [0.5, 1, 1.5, 2.5, 3, 3.5], drops: [2, 4] }),
  };

  it('agents read beats and drops, add and switch them, and cut on drops', async () => {
    const { ed } = project();
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, host);
    const r = (await s.call('detectBeats', ['mu'])) as { beats: number[]; drops: number[] };
    expect(r.drops).toEqual([60, 120]);
    expect(r.beats).toEqual([15, 30, 45, 75, 90, 105]);
    let mu = (await s.call('addDrop', ['mu', '5s'])) as { drops: number[]; beats: number[] };
    expect(mu.drops).toEqual([60, 120, 150]);
    mu = (await s.call('addBeat', ['mu', '5.5s'])) as { drops: number[]; beats: number[] };
    expect(mu.beats).toContain(165);
    mu = (await s.call('setBeatKind', ['mu', 88, 'drop'])) as { drops: number[]; beats: number[] };
    expect(mu.drops).toEqual([60, 90, 120, 150]);
    mu = (await s.call('removeBeat', ['mu', '5s'])) as { drops: number[]; beats: number[] };
    expect(mu.drops).toEqual([60, 90, 120]);
    await expect(s.call('setBeatKind', ['mu', '9s', 'beat'])).rejects.toThrow(/no beat or drop marker within 0.25 s/);
    await expect(s.call('setBeatKind', ['mu', '1s', 'kick'])).rejects.toThrow(/"beat" or "drop"/);
    const cut = (await s.call('cutToBeats', ['V1', { every: 'drop' }])) as { clips: { id: string; start: number; end: number }[] };
    expect(cut.clips.map((c) => [c.id, c.start, c.end])).toEqual([['v1', 0, 60], ['v2', 60, 90]]);
    const c = s.finish('test')!;
    ed.apply(c.body, { author: AGENT, baseVersion: c.baseVersion, viaImport: c.viaImport });
    expect(ed.doc.clips.find((x) => x.id === 'mu')!.audioKit?.drops).toEqual([2, 3, 4]);
  });

  it('agents find a marker by its place on the timeline, also on a sped-up clip', async () => {
    const { ed } = project();
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, host);
    await s.call('detectBeats', ['mu']);
    await s.call('setSpeed', ['mu', 4]);
    // The drop at 4 s of the song plays at 1 s (frame 30); 0.1 s later on the timeline still finds it
    // (that is 0.4 s of the song, which a lookup within 0.25 s of song time would miss).
    const mu = (await s.call('setBeatKind', ['mu', '1.1s', 'beat'])) as { drops: number[]; beats: number[] };
    expect(mu.drops).toEqual([15]);
    expect(mu.beats).toContain(30);
  });
});
