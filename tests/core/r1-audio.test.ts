/**
 * Audio kit: envelope math, the preview's gain against the export's (rendered by ffmpeg),
 * beat detection on synthetic clicks at known tempos, bleeps that follow trims, speed, splits and
 * frame-rate changes, loudness normalization, and the sound effects library.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Editor,
  PROJECT_SCHEMA,
  audioKitGainAt,
  beatCuts,
  bleepSpans,
  bleepToneAt,
  captionWordSeconds,
  clipSpeed,
  presetCurve,
  timelinePos,
  clipBeatFrames,
  clipGainAt,
  detectBeats,
  duckEnvelope,
  duckEnvelopes,
  duckGain,
  envelopeAt,
  envelopeExpr,
  mergeBleeps,
  rmsLevels,
  snapToBeat,
  sourceToTimeline,
  speechSpans,
  timelineToSource,
  validateCommand,
  validateProjectFile,
  type Author,
  type Clip,
  type CommandBody,
  type Doc,
  type MediaItem,
  type SpeechMap,
} from '../../src/core';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, planRuns, type ExportOptions } from '../../src/main/export/plan';
import { kitGainParts } from '../../src/main/export/audioKitPlan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { loudnessGain, loudnessNote, loudnormFilter, measureLoudness, measureMix, parseLoudnorm, withGain } from '../../src/main/export/loudness';
import { masterLimiter } from '../../src/main/export/plan';
import { audioKitInputs } from '../../src/main/export/job';
import { NoProjectFolderError, RmsStream, SharedJobs, copySoundEffect, enhanceDelay, enhancedCopy, enhancedName, soundEffectPath, soundEffectsDir } from '../../src/main/audioKit';
import { SOUND_EFFECTS, searchSoundEffects, soundEffect } from '../../src/shared/sfx';
import { cleanExportOptions } from '../../src/shared/export';

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const F = 30;
let dir = '';

function ff(args: string[], timeout = 120_000): Buffer {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-800)}`);
  return r.stdout as Buffer;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-r1-audio-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function audioMedia(id: string, path: string, sec: number): MediaItem {
  return { id, path, name: `${id}.wav`, kind: 'audio', probe: { durationSec: sec, hasVideo: false, hasAudio: true }, proxy: null };
}

/** Voice on A1 (clip "v"), music on A2 (clip "m"), both from 0. */
function twoTracks(voicePath = '/m/voice.wav', musicPath = '/m/music.wav', sec = 10) {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: F, width: 64, height: 36 } });
  exec({ type: 'addMedia', media: audioMedia('voice', voicePath, sec) });
  exec({ type: 'addMedia', media: audioMedia('music', musicPath, sec) });
  exec({ type: 'addTrack', track: { id: 'a1', name: 'Voice', kind: 'audio' } });
  exec({ type: 'addTrack', track: { id: 'a2', name: 'Music', kind: 'audio' } });
  exec({ type: 'addClip', clip: { id: 'v', trackId: 'a1', mediaId: 'voice', start: 0, in: 0, out: sec * F } });
  exec({ type: 'addClip', clip: { id: 'm', trackId: 'a2', mediaId: 'music', start: 0, in: 0, out: sec * F } });
  return { ed, exec };
}

describe('the one footage-to-timeline mapping', () => {
  it('maps source frames through start, trim, speed and reverse, and back', () => {
    const c = { start: 100, in: 30, out: 90 } as Clip;
    expect(sourceToTimeline(c, 30)).toBe(100);
    expect(sourceToTimeline(c, 60)).toBe(130);
    const fast = { start: 100, in: 30, out: 90, length: 30, speed: 2 } as Clip;
    expect(sourceToTimeline(fast, 60)).toBe(115);
    expect(timelineToSource(fast, 115)).toBe(60);
    const rev = { start: 0, in: 0, out: 60, reverse: true } as Clip;
    expect(sourceToTimeline(rev, 60)).toBe(0);
    expect(sourceToTimeline(rev, 15)).toBe(45);
    expect(timelineToSource(rev, 45)).toBe(15);
  });
});

describe('ducking envelope math', () => {
  const speech: SpeechMap = new Map([['voice', [[2, 3], [3.3, 4], [8, 8.5]]]]);
  it('goes down over the attack before speech, holds, and comes back over the release', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -12, attack: 200, release: 500 } });
    const env = duckEnvelope(ed.doc, ed.doc.tracks.find((t) => t.id === 'a2')!, speech)!;
    const g = duckGain(-12);
    // 2-3 s and 3.3-4 s are 0.3 s apart (< attack + release): one stretch. 8-8.5 s is its own.
    expect(env).toEqual([
      [54, 1], [60, g], [120, g], [135, 1],
      [234, 1], [240, g], [255, g], [270, 1],
    ]);
    expect(envelopeAt(env, 0)).toBe(1);
    expect(envelopeAt(env, 54)).toBe(1);
    expect(envelopeAt(env, 57)).toBeCloseTo((1 + g) / 2, 12);
    expect(envelopeAt(env, 60)).toBeCloseTo(g, 12);
    expect(envelopeAt(env, 100)).toBeCloseTo(g, 12);
    expect(envelopeAt(env, 127.5)).toBeCloseTo((1 + g) / 2, 12);
    expect(envelopeAt(env, 135)).toBe(1);
    expect(envelopeAt(env, 200)).toBe(1);
    expect(envelopeAt(env, 999)).toBe(1);
  });

  it('follows the voice clip when it moves, and ignores a muted voice track', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -6, attack: 0, release: 0 } });
    exec({ type: 'moveClip', clipId: 'v', trackId: 'a1', start: 30 });
    const env = duckEnvelopes(ed.doc, speech).get('a2')!;
    expect(env[1]).toEqual([90, duckGain(-6)]);
    // Zero attack: a step exactly at the voice.
    expect(envelopeAt(env, 89.999)).toBe(1);
    expect(envelopeAt(env, 90)).toBeCloseTo(duckGain(-6), 12);
    exec({ type: 'setTrackAudio', trackId: 'a1', muted: true });
    expect(duckEnvelopes(ed.doc, speech).size).toBe(0);
  });

  it('the export expression has the same value as the preview function everywhere', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -18, attack: 150, release: 400 } });
    const env = duckEnvelope(ed.doc, ed.doc.tracks.find((t) => t.id === 'a2')!, speech)!;
    const expr = envelopeExpr(env, 'T', 0, 300)!.replace(/\\,/g, ',');
    // A tiny evaluator for the functions the expression uses (gte, lt), checked on 3,001 frames.
    const evalAt = (T: number) => Function('T', 'gte', 'lt', `return ${expr};`)(T, (a: number, b: number) => (a >= b ? 1 : 0), (a: number, b: number) => (a < b ? 1 : 0)) as number;
    for (let f = 0; f <= 300; f += 0.1) expect(evalAt(f)).toBeCloseTo(envelopeAt(env, f), 7);
  });

  it('refuses a track ducking under itself, or two tracks ducking under each other', () => {
    const { exec } = twoTracks();
    expect(() => exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a2', amount: -12, attack: 100, release: 100 } })).toThrow(/own voice/);
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -12, attack: 100, release: 100 } });
    expect(() => exec({ type: 'setTrackDucking', trackId: 'a1', ducking: { voice: 'a2', amount: -12, attack: 100, release: 100 } })).toThrow(/already ducks/);
    expect(() => validateCommand({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: 5 } })).toThrow(/amount/);
  });
});

describe('voice detection', () => {
  it('finds speech bursts in quiet noise, bridging gaps between words', () => {
    const sr = 16000;
    const pcm = new Float32Array(sr * 6);
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = 0.002 * rnd();
    const burst = (a: number, b: number) => {
      for (let i = Math.round(a * sr); i < Math.round(b * sr); i += 1) pcm[i] += 0.2 * Math.sin((2 * Math.PI * 220 * i) / sr);
    };
    burst(1, 1.6);
    burst(1.75, 2.2); // 0.15 s gap: one stretch
    burst(4, 4.5);
    burst(5.5, 5.53); // 30 ms: a click, dropped
    const spans = speechSpans(rmsLevels(pcm, sr));
    expect(spans.length).toBe(2);
    expect(spans[0][0]).toBeCloseTo(1, 1);
    expect(spans[0][1]).toBeCloseTo(2.2, 1);
    expect(spans[1][0]).toBeCloseTo(4, 1);
    expect(spans[1][1]).toBeCloseTo(4.5, 1);
  });
});

describe('beat detection on synthetic clicks', () => {
  function clicks(bpm: number, sec: number, sr: number, first: number): { pcm: Float32Array; times: number[] } {
    const pcm = new Float32Array(Math.round(sec * sr));
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = 0.003 * rnd();
    const times: number[] = [];
    for (let t = first; t < sec - 0.1; t += 60 / bpm) {
      times.push(t);
      const at = Math.round(t * sr);
      for (let j = 0; j < Math.round(0.03 * sr); j += 1) {
        const env = Math.exp(-j / (0.004 * sr));
        pcm[at + j] += env * (0.6 * Math.sin((2 * Math.PI * 60 * j) / sr) + 0.4 * rnd());
      }
    }
    return { pcm, times };
  }
  for (const [bpm, first] of [[120, 0.25], [90, 0.4], [140, 0.1]] as const) {
    it(`${bpm} BPM: the tempo and each click`, () => {
      const sr = 22050;
      const { pcm, times } = clicks(bpm, 20, sr, first);
      const r = detectBeats(pcm, sr);
      expect(Math.abs(r.bpm - bpm)).toBeLessThan(1.5);
      // Most clicks have a beat within 30 ms (the first or last may be left out).
      const hit = times.filter((t) => r.beats.some((b) => Math.abs(b - t) < 0.03)).length;
      expect(hit / times.length).toBeGreaterThan(0.9);
      // And no beat is far from a click.
      const stray = r.beats.filter((b) => !times.some((t) => Math.abs(b - t) < 0.03)).length;
      expect(stray).toBeLessThanOrEqual(1);
    });
  }
  it('snaps to the nearest beat within reach, and lays clips end to end on beats', () => {
    expect(snapToBeat([10, 25, 40], 23, 3)).toBe(25);
    expect(snapToBeat([10, 25, 40], 31, 3)).toBeNull();
    const clip = (id: string, start: number, len: number) => ({ id, trackId: 't', mediaId: 'x', start, in: 0, out: len }) as Clip;
    const beats = [15, 30, 45, 60, 75, 90, 105];
    // 40 frames ends on the last beat it reaches (30); every: 2 ends on the 2nd beat when it fits.
    expect(beatCuts([clip('a', 0, 40), clip('b', 40, 50), clip('c', 90, 5)], beats)).toEqual([
      { id: 'a', start: 0, length: 15 },
      { id: 'b', start: 15, length: 15 },
      { id: 'c', start: 30, length: 5 },
    ]);
    expect(beatCuts([clip('a', 0, 40), clip('b', 40, 50)], beats, 2)).toEqual([
      { id: 'a', start: 0, length: 30 },
      { id: 'b', start: 30, length: 30 },
    ]);
  });
  it('beat markers follow the clip on the timeline', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setClipAudioKit', clipId: 'm', beats: [0.5, 1, 1.5, 9.9], bpm: 120 });
    expect(clipBeatFrames(ed.doc.clips.find((c) => c.id === 'm')!, F)).toEqual([15, 30, 45, 297]);
    exec({ type: 'trimClip', clipId: 'm', edge: 'start', delta: 20 });
    exec({ type: 'moveClip', clipId: 'm', trackId: 'a2', start: 100 });
    // Trimmed 20 frames off the start (the beat at 15 is gone), then moved to 100: 1 s (frame 30) is at 100 + 10.
    expect(clipBeatFrames(ed.doc.clips.find((c) => c.id === 'm')!, F)).toEqual([110, 125, 377]);
  });
});

describe('bleeps stick to the footage', () => {
  const clipOf = (doc: Doc, id: string) => doc.clips.find((c) => c.id === id)!;
  it('through moves, trims, speed, splits, separate audio and a new frame rate', () => {
    const ed = new Editor();
    const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { fps: F } });
    exec({ type: 'addMedia', media: { id: 'talk', path: '/m/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 10, hasVideo: true, hasAudio: true, width: 64, height: 36, fps: F }, proxy: null } });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    exec({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 300 } });
    exec({ type: 'setClipAudioKit', clipId: 'c', bleeps: [{ from: 2, to: 2.5 }, { from: 6, to: 6.4, mode: 'silence' }] });
    const spans = (id = 'c') => bleepSpans(clipOf(ed.doc, id), ed.doc.settings.fps).map((s) => [s.from, s.to, s.tone]);
    expect(spans()).toEqual([[60, 75, true], [180, 192, false]]);
    exec({ type: 'moveClip', clipId: 'c', trackId: video, start: 30 });
    expect(spans()).toEqual([[90, 105, true], [210, 222, false]]);
    // Trim 1 s off the start: the clip starts later, the bleep stays on its words.
    exec({ type: 'trimClip', clipId: 'c', edge: 'start', delta: 30 });
    expect(spans()).toEqual([[90, 105, true], [210, 222, false]]);
    // Trim into the bleep: only the part whose footage shows is bleeped.
    exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: -(330 - 216) });
    expect(spans()).toEqual([[90, 105, true], [210, 216, false]]);
    exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 330 - 216 });
    // Twice as fast: the footage plays in half the time from the clip's start (60, footage from 1 s).
    exec({ type: 'setClipSpeed', clipId: 'c', speed: 2 });
    const c2 = clipOf(ed.doc, 'c');
    expect(c2.start).toBe(60);
    expect(spans()).toEqual([[75, 82.5, true], [135, 141, false]]);
    // The preview's gain inside and outside (the export uses the same spans).
    expect(audioKitGainAt(ed.doc, c2, 76, new Map())).toBe(0);
    expect(audioKitGainAt(ed.doc, c2, 82.5, new Map())).toBe(1);
    expect(bleepToneAt(c2, 80, F)).toBe(true);
    expect(bleepToneAt(c2, 136, F)).toBe(false);
    exec({ type: 'setClipSpeed', clipId: 'c', speed: 1 });
    // A split keeps each bleep on the half that shows its footage.
    exec({ type: 'splitClip', clipId: 'c', at: 150, newClipId: 'c2' });
    expect(spans('c')).toEqual([[90, 105, true]]);
    expect(spans('c2')).toEqual([[210, 222, false]]);
    // Separating the audio takes the bleeps to the audio clip.
    exec({ type: 'detachAudio', clipId: 'c2', newClipId: 's2', trackId: audio });
    expect(clipOf(ed.doc, 'c2').audioKit).toBeUndefined();
    expect(spans('s2')).toEqual([[210, 222, false]]);
    // A new frame rate: still the same seconds of footage.
    exec({ type: 'setSettings', settings: { fps: 60 } });
    expect(spans('c')).toEqual([[180, 210, true]]);
  });

  it('bleeps a caption word at its own footage time', () => {
    const doc = { settings: { fps: F } } as Doc;
    const caption = { id: 'cap', caption: { clip: 'c', from: 30, to: 90, words: [[30, 45], [45, 60], [62, 90]] } } as unknown as Clip;
    expect(captionWordSeconds(doc, caption, [1])).toEqual({ clip: 'c', spans: [[1.5, 2]] });
    expect(mergeBleeps([{ from: 1, to: 2 }], [{ from: 1.9, to: 2.5 }, { from: 3, to: 4, mode: 'silence' }])).toEqual([{ from: 1, to: 2.5 }, { from: 3, to: 4, mode: 'silence' }]);
  });

  it('is kept in the project file, and refused where it makes no sense', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setClipAudioKit', clipId: 'v', bleeps: [{ from: 1, to: 1.5 }], enhance: true });
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -12, attack: 150, release: 400 } });
    const file = validateProjectFile(JSON.parse(JSON.stringify({ schema: PROJECT_SCHEMA, version: ed.version, doc: ed.doc, history: [] })));
    expect(file.doc.clips.find((c) => c.id === 'v')!.audioKit).toEqual({ bleeps: [{ from: 1, to: 1.5 }], enhance: true });
    expect(file.doc.tracks.find((t) => t.id === 'a2')!.duck).toEqual({ voice: 'a1', amount: -12, attack: 150, release: 400 });
    // A ducking whose voice track is gone is dropped when the file is read.
    const broken = JSON.parse(JSON.stringify({ schema: PROJECT_SCHEMA, version: 1, doc: ed.doc, history: [] }));
    broken.doc.tracks.find((t: { id: string }) => t.id === 'a2').duck.voice = 'gone';
    expect(validateProjectFile(broken).doc.tracks.find((t) => t.id === 'a2')!.duck).toBeUndefined();
    expect(() => exec({ type: 'setClipAudioKit', clipId: 'v', bleeps: [{ from: 1, to: 1.01 }] })).toThrow(/0.02 s/);
    expect(() => validateCommand({ type: 'setClipAudioKit', clipId: 'v', bleeps: [{ from: 2, to: 1 }] })).toThrow(/later to/);
  });
});

describe('preview and export apply the same gain (ffmpeg)', () => {
  const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'off' };
  it.skipIf(!ffmpeg)('a ducked track and its bleeps: the rendered gain is the preview gain, sample by sample', () => {
    // Music: a constant 0.5 (so the output is the gain); voice: silence (its speech is given).
    const music = join(dir, 'dc.wav');
    const voice = join(dir, 'silence.wav');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.5:s=48000:d=6', '-c:a', 'pcm_f32le', music]);
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '6', '-c:a', 'pcm_f32le', voice]);
    const { ed, exec } = twoTracks(voice, music, 6);
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -12, attack: 150, release: 400 } });
    exec({ type: 'setClipAudioKit', clipId: 'm', bleeps: [{ from: 4.2, to: 4.6, mode: 'silence' }] });
    const speech: SpeechMap = new Map([['voice', [[1, 2], [3, 3.5]]]]);
    const envelopes = duckEnvelopes(ed.doc, speech);
    const workDir = join(dir, 'work-duck');
    mkdirSync(workDir, { recursive: true });
    const plan = buildExportPlan(ed.doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, audioKit: { envelopes, enhanced: new Map() } }, join(dir, 'duck.mp4'));
    for (const f of plan.files) writeFileSync(f.path, f.content);
    const runs = planRuns(plan);
    expect(runs.length).toBeGreaterThan(1);
    for (const step of runs.slice(0, -1)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      ff(step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')), 300_000);
    }
    const m = ed.doc.clips.find((c) => c.id === 'm')!;
    let worst = 0;
    let seg0 = 0;
    for (const [si, seg] of plan.segments.entries()) {
      const raw = ff(['-v', 'error', '-i', join(workDir, `segment-${si}.wav`), '-f', 'f32le', '-ac', '1', '-']);
      const n = raw.length / 4;
      for (let i = 0; i < n; i += 24) {
        const frame = seg.from + (i / 48000) * F;
        const preview = clipGainAt(m, Math.floor(frame)) * audioKitGainAt(ed.doc, m, frame, envelopes);
        const exported = raw.readFloatLE(i * 4) / 0.5;
        // The export steps its gain every 64 samples (1.3 ms); the steepest ramp moves 0.0065 in that time.
        worst = Math.max(worst, Math.abs(exported - preview));
      }
      seg0 += n;
    }
    expect(seg0).toBeGreaterThan(48000 * 5);
    expect(worst).toBeLessThan(0.012);
  });

  it.skipIf(!ffmpeg)('a tone bleep plays 1 kHz at a quarter of the clip gain, only inside the bleep', () => {
    const music = join(dir, 'dc2.wav');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0:s=48000:d=3', '-c:a', 'pcm_f32le', music]);
    const { ed, exec } = twoTracks(music, music, 3);
    exec({ type: 'setClipAudioKit', clipId: 'm', bleeps: [{ from: 1, to: 2 }] });
    const parts = kitGainParts(ed.doc.clips.find((c) => c.id === 'm')!, F, 'T', 0, 90, undefined);
    expect(parts.toneGate).toContain('gte(T\\,30)');
    const workDir = join(dir, 'work-tone');
    mkdirSync(workDir, { recursive: true });
    const plan = buildExportPlan(ed.doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, join(dir, 'tone.mp4'));
    for (const step of planRuns(plan).slice(0, -1)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      ff(step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')), 300_000);
    }
    const raw = ff(['-v', 'error', '-i', join(workDir, 'segment-0.wav'), '-f', 'f32le', '-ac', '1', '-']);
    const peak = (a: number, b: number) => {
      let p = 0;
      for (let i = Math.round(a * 48000); i < Math.round(b * 48000); i += 1) p = Math.max(p, Math.abs(raw.readFloatLE(i * 4)));
      return p;
    };
    expect(peak(0, 0.95)).toBeLessThan(1e-4);
    expect(peak(1.05, 1.95)).toBeCloseTo(0.25, 2);
    expect(peak(2.05, 2.9)).toBeLessThan(1e-4);
  });
});

describe('loudness', () => {
  it('reads loudnorm numbers and builds both passes', () => {
    const log = 'blah\n[Parsed_loudnorm_0 @ 0x1]\n{\n\t"input_i" : "-23.51",\n\t"input_tp" : "-6.02",\n\t"input_lra" : "1.20",\n\t"input_thresh" : "-33.80",\n\t"output_i" : "-14.0",\n\t"target_offset" : "0.12"\n}\n';
    const m = parseLoudnorm(log)!;
    expect(m).toEqual({ i: -23.51, tp: -6.02, lra: 1.2, thresh: -33.8, offset: 0.12 });
    expect(loudnormFilter(-14)).toBe('loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json');
    expect(loudnormFilter(-16, m)).toContain('measured_I=-23.51:measured_TP=-6.02:measured_LRA=1.2:measured_thresh=-33.8:offset=0.12:linear=true');
    expect(parseLoudnorm('{"input_i": "-inf", "input_tp": "-inf", "input_lra": "0", "input_thresh": "-inf", "target_offset": "inf"}')).toBeNull();
    expect(cleanExportOptions({ loudness: -14 }).loudness).toBe(-14);
    expect(cleanExportOptions({ loudness: -9 }).loudness).toBeUndefined();
  });

  it('one plain gain before the limiter; peaks the limiter holds are said', () => {
    const m = { i: -30, tp: -3, lra: 2, thresh: -40, offset: 0 };
    expect(loudnessGain(m, -14)).toEqual({ gainDb: 16, limited: true });
    expect(loudnessGain({ ...m, tp: -20 }, -16)).toEqual({ gainDb: 14, limited: false });
    expect(withGain(['-i', 'x', '-af', 'alimiter=limit=0.97', '-c:a', 'aac'], 16)).toEqual(['-i', 'x', '-af', 'volume=16dB,alimiter=limit=0.97', '-c:a', 'aac']);
    expect(loudnessNote(m, { ...m, i: -14.04 }, true)).toBe('Loudness -14.0 LUFS (it was -30.0 LUFS). The loudest peaks were limited to stay under -1.5 dBTP.');
  });

  it.skipIf(!ffmpeg)('measures the float mix the export wrote, and one gain in the final step brings it to -14 or -16 LUFS (one AAC encode)', async () => {
    for (const [name, vol, target] of [['quiet', 0.03, -14], ['loud', 0.9, -16]] as const) {
      // Two segments of the mix as the plan writes them (float WAV), and their list.
      const segs = [0, 1].map((i) => join(dir, `${name}-seg${i}.wav`));
      for (const seg of segs) ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=6', '-af', `volume=${vol},apulsator=hz=0.5`, '-ac', '2', '-c:a', 'pcm_f32le', seg]);
      const list = join(dir, `${name}-audio.txt`);
      writeFileSync(list, segs.map((p) => `file '${p}'`).join('\n'));
      const before = await measureMix(list, target);
      expect(before).not.toBeNull();
      const g = loudnessGain(before!, target);
      const out = join(dir, `${name}.m4a`);
      const final = withGain(['-af', masterLimiter(true)], g.gainDb);
      ff(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', `file:${list}`, ...final, '-c:a', 'aac', '-b:a', '192k', out]);
      const after = await measureLoudness(out, target);
      expect(Math.abs(after!.i - target)).toBeLessThan(0.6);
      expect(g.limited).toBe(false);
    }
  }, 120_000);
});

describe('sound effects library', () => {
  it('has every listed file, CC0 sources for each, and stays small', () => {
    const root = soundEffectsDir();
    expect(root).not.toBeNull();
    const note = readFileSync(join(root!, '..', '..', 'LICENSES', 'sfx.md'), 'utf8');
    let total = 0;
    expect(SOUND_EFFECTS.length).toBeGreaterThanOrEqual(20);
    expect(SOUND_EFFECTS.length).toBeLessThanOrEqual(30);
    for (const s of SOUND_EFFECTS) {
      const p = soundEffectPath(s.name)!;
      expect(existsSync(p), s.name).toBe(true);
      total += statSync(p).size;
      expect(note).toContain(`| ${s.name}.ogg |`);
    }
    expect(total).toBeLessThan(3 * 1024 * 1024);
    for (const want of ['whoosh', 'pop', 'click', 'swoosh', 'ding', 'riser', 'impact', 'typing', 'camera-shutter', 'notification', 'bleep']) expect(soundEffect(want), want).not.toBeNull();
    expect(soundEffect('Camera shutter')?.name).toBe('camera-shutter');
    expect(searchSoundEffects('cens').map((s) => s.name)).toEqual(['bleep']);
    expect(searchSoundEffects('trans').map((s) => s.name)).toEqual(expect.arrayContaining(['whoosh', 'swoosh', 'riser']));
  });

  it('copies an effect into the project media folder once', async () => {
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    const a = await copySoundEffect('whoosh', project);
    expect(a).toBe(join(project, 'media', 'sfx', 'whoosh.ogg'));
    expect(statSync(a).size).toBe(statSync(soundEffectPath('whoosh')!).size);
    expect(await copySoundEffect('Whoosh', project)).toBe(a);
    await expect(copySoundEffect('nope', project)).rejects.toThrow(/no sound effect/);
  });

  it.skipIf(!ffmpeg)('Enhance voice: the copy keeps every sound at its time (the filters\' delay is taken out)', async () => {
    const delay = await enhanceDelay();
    expect(delay).toBeGreaterThan(0); // afftdn's own delay (1200 samples at 48 kHz with FFmpeg 7 and 8)
    // A click at exactly 1.000 s, in a 48 kHz file and in a 44.1 kHz one (the copy is made at 48 kHz).
    const copies = join(dir, 'enhanced');
    for (const [rate, within] of [[48000, 2], [44100, 24]] as const) {
      const input = join(dir, `click-${rate}.wav`);
      ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='0.5*between(n\\,${rate}\\,${rate + 9})':s=${rate}:d=3`, '-c:a', 'pcm_s16le', input]);
      const copy = await enhancedCopy(input, 'stamp-1', copies);
      expect(copy).toBe(join(copies, enhancedName(input, 'stamp-1')));
      const raw = ff(['-v', 'error', '-i', copy!, '-f', 'f32le', '-ac', '1', '-']);
      const n = raw.length / 4;
      let first = -1;
      for (let i = 24000; i < n; i += 1) if (Math.abs(raw.readFloatLE(i * 4)) > 0.02) { first = i; break; }
      // Exactly on time at 48 kHz; within half a millisecond after resampling (its filter rings a little), never 25 ms late.
      expect(Math.abs(first - 48000), `${rate} Hz`).toBeLessThanOrEqual(within);
      // Same length as the file.
      expect(Math.abs(n - 3 * 48000)).toBeLessThanOrEqual(48);
    }
    const input = join(dir, 'click-48000.wav');
    // The name changes with the version, filters and output settings (a key, not just the file).
    expect(enhancedName(input, 'stamp-1')).toMatch(/^enhanced-[0-9a-f]{24}\.flac$/);
    expect(enhancedName(input, 'stamp-2')).not.toBe(enhancedName(input, 'stamp-1'));
  }, 60_000);

  it('a sound effect never goes into a linked folder or over someone else\'s file, and a project without a folder gets none', async () => {
    await expect(copySoundEffect('pop', null)).rejects.toBeInstanceOf(NoProjectFolderError);
    // A shared project whose media/sfx is a link to elsewhere: refused, nothing written there.
    const evil = join(dir, 'evil-proj');
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(join(evil, 'media'), { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(evil, 'media', 'sfx'));
    await expect(copySoundEffect('pop', evil)).rejects.toThrow(/link/);
    expect(readdirSync(elsewhere)).toEqual([]);
    // A file of that name with other bytes stays; the copy gets a name of its own.
    const proj = join(dir, 'proj2');
    mkdirSync(join(proj, 'media', 'sfx'), { recursive: true });
    writeFileSync(join(proj, 'media', 'sfx', 'pop.ogg'), 'not ours');
    const p = await copySoundEffect('pop', proj);
    expect(p).toMatch(/pop-[0-9a-f]{8}\.ogg$/);
    expect(readFileSync(join(proj, 'media', 'sfx', 'pop.ogg'), 'utf8')).toBe('not ours');
    // A link in place of the file is left alone too.
    symlinkSync(soundEffectPath('ding')!, join(proj, 'media', 'sfx', 'ding.ogg'));
    expect(await copySoundEffect('ding', proj)).toMatch(/ding-[0-9a-f]{8}\.ogg$/);
    // A saved project never points into Cutroom's own sounds folder.
    expect(p.startsWith(soundEffectsDir()!)).toBe(false);
    expect(p.startsWith(proj)).toBe(true);
  });
});

describe('audio kit bug fixes', () => {
  it('voice levels stream in chunks and equal the whole-file levels', () => {
    const sr = 16000;
    const pcm = new Float32Array(sr * 2).map((_, i) => 0.3 * Math.sin(i / 7) * (i % 5000 < 2500 ? 1 : 0.01));
    const rms = new RmsStream(sr);
    for (let i = 0; i < pcm.length; i += 1234) rms.push(pcm.subarray(i, i + 1234));
    expect(Array.from(rms.finish())).toEqual(Array.from(rmsLevels(pcm, sr)));
  });

  it('a shared job runs on for the callers that stay, and stops when the last one leaves', async () => {
    const jobs = new SharedJobs<string>(true);
    let stopped = 0;
    const work = (s: AbortSignal) =>
      new Promise<string | null>((done) => {
        const t = setTimeout(() => done('made'), 50);
        s.addEventListener('abort', () => {
          clearTimeout(t);
          stopped += 1;
          done(null);
        });
      });
    const a = new AbortController();
    const first = jobs.run('k', work, a.signal);
    const second = jobs.run('k', work);
    a.abort();
    expect(await first).toBeNull();
    expect(await second).toBe('made');
    expect(stopped).toBe(0);
    // Kept: a later caller gets it at once. A job everyone leaves stops.
    expect(await jobs.run('k', work)).toBe('made');
    const b = new AbortController();
    const lone = jobs.run('k2', work, b.signal);
    b.abort();
    expect(await lone).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(stopped).toBe(1);
  });

  it.skipIf(!ffmpeg)('an export says so when the speech of a voice file cannot be read', async () => {
    const { ed, exec } = twoTracks(join(dir, 'no-such-voice.wav'), join(dir, 'no-such-music.wav'));
    exec({ type: 'setTrackDucking', trackId: 'a2', ducking: { voice: 'a1', amount: -12, attack: 150, release: 400 } });
    const r = await audioKitInputs(ed.doc, new Map(), join(dir, 'enh2'), new AbortController().signal);
    expect(r.notes).toEqual(['Auto ducking could not read the speech in "voice.wav", so the music was not lowered under it.']);
  });

  it('the bleep list keeps each bleep\'s place, so removing one after a trim removes that one', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setClipAudioKit', clipId: 'v', bleeps: [{ from: 1, to: 1.5 }, { from: 4, to: 4.5 }] });
    exec({ type: 'trimClip', clipId: 'v', edge: 'start', delta: 60 });
    const spans = bleepSpans(ed.doc.clips.find((c) => c.id === 'v')!, F);
    expect(spans.map((s) => s.index)).toEqual([1]);
  });

  it('swapping a clip\'s file drops its bleeps, beats and Enhance voice; the same file keeps them', () => {
    const { ed, exec } = twoTracks();
    exec({ type: 'setClipAudioKit', clipId: 'm', beats: [1, 2], enhance: true });
    exec({ type: 'replaceClipSource', clipId: 'm', mediaId: 'music', in: 30, out: 300 });
    expect(ed.doc.clips.find((c) => c.id === 'm')!.audioKit).toEqual({ beats: [1, 2], enhance: true });
    exec({ type: 'replaceClipSource', clipId: 'm', mediaId: 'voice', in: 0, out: 270 });
    expect(ed.doc.clips.find((c) => c.id === 'm')!.audioKit).toBeUndefined();
  });
});

describe('audio kit on a speed curve (one time map)', () => {
  const clipOf = (doc: Doc, id: string) => doc.clips.find((c) => c.id === id)!;

  it('a bleep follows the curve, not the mean speed, and maps back to its words', () => {
    const { ed, exec } = twoTracks();
    // Footage 5 s to 5.5 s is in the Hero curve's slow middle (0.4x); 1 s to 1.5 s in its fast start.
    exec({ type: 'setClipAudioKit', clipId: 'v', bleeps: [{ from: 1, to: 1.5 }, { from: 5, to: 5.5 }] });
    exec({ type: 'setSpeedCurve', clipId: 'v', curve: presetCurve('hero') });
    const c = clipOf(ed.doc, 'v');
    expect(c.curve?.preset).toBe('hero');
    const [early, s] = bleepSpans(c, F);
    // The speed branch's own map (time.ts timelinePos) puts the footage here.
    expect(s.from).toBeCloseTo(timelinePos(c, 150), 6);
    expect(s.to).toBeCloseTo(timelinePos(c, 165), 6);
    // 15 source frames at about 0.4x: much longer than at the clip's mean speed.
    expect(s.to - s.from).toBeGreaterThan(30);
    // The early bleep comes much sooner than at the clip's mean speed (the curve starts at 3x).
    expect(early.from).toBeCloseTo(timelinePos(c, 30), 6);
    expect(c.start + 30 / clipSpeed(c) - early.from).toBeGreaterThan(5);
    // And back: the bleep's edges show its first and last footage frames.
    expect(timelineToSource(c, s.from)).toBeCloseTo(150, 6);
    expect(timelineToSource(c, s.to)).toBeCloseTo(165, 6);
    // The preview's gain: silent inside, untouched just outside.
    expect(audioKitGainAt(ed.doc, c, (s.from + s.to) / 2, new Map())).toBe(0);
    expect(audioKitGainAt(ed.doc, c, s.from - 0.5, new Map())).toBe(1);
    expect(audioKitGainAt(ed.doc, c, s.to + 0.5, new Map())).toBe(1);
  });

  it('beat markers land where the curve plays them', () => {
    const { ed, exec } = twoTracks();
    const beats = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    exec({ type: 'setClipAudioKit', clipId: 'm', beats, bpm: 60 });
    exec({ type: 'setSpeedCurve', clipId: 'm', curve: presetCurve('montage') });
    const c = clipOf(ed.doc, 'm');
    const frames = clipBeatFrames(c, F);
    expect(frames).toEqual(beats.map((b) => Math.round(timelinePos(c, b * F))));
    // Evenly spaced footage beats are no longer even on the timeline: the montage speeds up and slows down.
    const gaps = frames.slice(1).map((f, i) => f - frames[i]);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeGreaterThan(10);
  });

  it.skipIf(!ffmpeg)('the export bleeps a curved clip where the preview does', () => {
    const silent = join(dir, 'curve-silent.wav');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0:s=48000:d=6', '-c:a', 'pcm_f32le', silent]);
    const { ed, exec } = twoTracks(silent, silent, 6);
    exec({ type: 'deleteClip', clipId: 'v' });
    exec({ type: 'setClipAudioKit', clipId: 'm', bleeps: [{ from: 2.8, to: 3.2 }] });
    exec({ type: 'setSpeedCurve', clipId: 'm', curve: presetCurve('hero') });
    const c = clipOf(ed.doc, 'm');
    const [s] = bleepSpans(c, F);
    const workDir = join(dir, 'work-curve-tone');
    mkdirSync(workDir, { recursive: true });
    const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'off' };
    const plan = buildExportPlan(ed.doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, join(dir, 'curve-tone.mp4'));
    for (const step of planRuns(plan).slice(0, -1)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      ff(step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')), 300_000);
    }
    expect(plan.segments.length).toBe(1);
    const raw = ff(['-v', 'error', '-i', join(workDir, 'segment-0.wav'), '-f', 'f32le', '-ac', '1', '-']);
    const peak = (a: number, b: number) => {
      let p = 0;
      for (let i = Math.round(a * 48000); i < Math.round(b * 48000); i += 1) p = Math.max(p, Math.abs(raw.readFloatLE(i * 4)));
      return p;
    };
    const from = s.from / F;
    const to = s.to / F;
    expect(peak(0, from - 0.05)).toBeLessThan(1e-4);
    expect(peak(from + 0.05, to - 0.05)).toBeCloseTo(0.25, 2);
    expect(peak(to + 0.05, raw.length / 4 / 48000)).toBeLessThan(1e-4);
  });
});
