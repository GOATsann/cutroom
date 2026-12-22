import { describe, expect, it } from 'vitest';
import { CommandError, Editor, clipGainAt, gainToDb, trackAudible, validateCommand, validateProjectFile, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude' };

function media(id: string, kind: 'video' | 'audio', hasAudio = true): MediaItem {
  return { id, path: `/m/${id}`, name: id, kind, probe: { durationSec: 10, hasVideo: kind === 'video', hasAudio, fps: 30 }, proxy: null };
}

function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  run({ type: 'addMedia', media: media('v', 'video') });
  run({ type: 'addMedia', media: media('silent', 'video', false) });
  run({ type: 'addMedia', media: media('s', 'audio') });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'v', start: 0, in: 0, out: 90 } });
  run({ type: 'addClip', clip: { id: 'q', trackId: video, mediaId: 'silent', start: 100, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'k', trackId: captions, mediaId: null, text: 'x', start: 0, in: 0, out: 30 } });
  return { ed, run, video, audio, captions };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;

describe('setClipAudio', () => {
  it('sets volume and fades, keeps defaults out of the file, and undoes', () => {
    const { ed, run } = setup();
    run({ type: 'setClipAudio', clipId: 'a', volume: 1.5, fadeIn: 15, fadeOut: 30 }, AGENT);
    expect(clip(ed, 'a')).toMatchObject({ volume: 1.5, fadeIn: 15, fadeOut: 30, editedBy: AGENT });
    run({ type: 'setClipAudio', clipId: 'a', volume: 1, fadeIn: 0 });
    expect('volume' in clip(ed, 'a')).toBe(false);
    expect('fadeIn' in clip(ed, 'a')).toBe(false);
    expect(clip(ed, 'a').fadeOut).toBe(30);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(clip(ed, 'a').volume).toBe(1.5);
  });
  it('refuses bad values, captions and media without sound', () => {
    const { run } = setup();
    expect(() => run({ type: 'setClipAudio', clipId: 'a', volume: 2.5 })).toThrow(/at most 2/);
    expect(() => run({ type: 'setClipAudio', clipId: 'a', fadeIn: 60, fadeOut: 40 })).toThrow(/longer than the clip/);
    expect(() => run({ type: 'setClipAudio', clipId: 'k', volume: 1 })).toThrow(/Caption/);
    expect(() => run({ type: 'setClipAudio', clipId: 'q', volume: 0.5 })).toThrow(/no audio/);
    expect(() => run({ type: 'setClipAudio', clipId: 'a' })).toThrow(/Nothing/);
    expect(() => validateCommand({ type: 'setClipAudio', clipId: 'a', volume: -1 })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'setClipAudio', clipId: 'a', fadeIn: 1.5 })).toThrow(CommandError);
  });
  it('keeps fades that fit after a split or trim', () => {
    const { ed, run } = setup();
    run({ type: 'setClipAudio', clipId: 'a', fadeIn: 20, fadeOut: 20 });
    run({ type: 'splitClip', clipId: 'a', at: 45, newClipId: 'b' });
    expect(clip(ed, 'a')).toMatchObject({ fadeIn: 20 });
    expect(clip(ed, 'a').fadeOut).toBeUndefined();
    expect(clip(ed, 'b')).toMatchObject({ fadeOut: 20 });
    expect(clip(ed, 'b').fadeIn).toBeUndefined();
    run({ type: 'trimClip', clipId: 'b', edge: 'end', delta: -35 }); // 10 frames left
    expect(clip(ed, 'b').fadeOut).toBe(10);
  });
});

describe('the gain the preview and export use', () => {
  it('ramps the fades linearly and applies the volume', () => {
    const c = { start: 100, in: 0, out: 100, volume: 2, fadeIn: 10, fadeOut: 20 };
    expect(clipGainAt(c, 99)).toBe(0);
    expect(clipGainAt(c, 100)).toBe(0);
    expect(clipGainAt(c, 105)).toBeCloseTo(1);
    expect(clipGainAt(c, 150)).toBe(2);
    expect(clipGainAt(c, 190)).toBeCloseTo(1);
    expect(clipGainAt(c, 200)).toBe(0);
    expect(gainToDb(2)).toBeCloseTo(6.02, 1);
    expect(gainToDb(0)).toBe(-Infinity);
  });
});

describe('setTrackAudio', () => {
  it('mutes and solos tracks; solo wins over the rest', () => {
    const { ed, run, video, audio, captions } = setup();
    expect(trackAudible(ed.doc, video)).toBe(true);
    run({ type: 'setTrackAudio', trackId: audio, solo: true });
    expect(trackAudible(ed.doc, video)).toBe(false);
    expect(trackAudible(ed.doc, audio)).toBe(true);
    run({ type: 'setTrackAudio', trackId: audio, solo: false, muted: true });
    expect(trackAudible(ed.doc, audio)).toBe(false);
    expect(trackAudible(ed.doc, video)).toBe(true);
    expect(ed.doc.tracks.find((t) => t.id === audio)).toEqual(expect.not.objectContaining({ solo: expect.anything() }));
    expect(() => run({ type: 'setTrackAudio', trackId: captions, muted: true })).toThrow(/no audio/);
  });
});

describe('detachAudio', () => {
  it('puts the sound on an audio track with the same timing and silences the video clip', () => {
    const { ed, run, audio } = setup();
    run({ type: 'setClipAudio', clipId: 'a', volume: 0.5, fadeIn: 10 });
    run({ type: 'detachAudio', clipId: 'a', newClipId: 'snd', trackId: audio }, AGENT);
    expect(clip(ed, 'snd')).toMatchObject({ trackId: audio, mediaId: 'v', start: 0, in: 0, out: 90, volume: 0.5, fadeIn: 10, editedBy: AGENT });
    expect(clip(ed, 'a')).toMatchObject({ audioDetached: true });
    expect(clip(ed, 'a').volume).toBeUndefined();
    expect(() => run({ type: 'detachAudio', clipId: 'a', newClipId: 'snd2', trackId: audio })).toThrow(/already on its own track/);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.some((c) => c.id === 'snd')).toBe(false);
    expect(clip(ed, 'a').audioDetached).toBeUndefined();
  });
  it('refuses silent media, non-audio tracks and taken spots', () => {
    const { run, video, audio } = setup();
    expect(() => run({ type: 'detachAudio', clipId: 'q', newClipId: 'x', trackId: audio })).toThrow(/no audio/);
    expect(() => run({ type: 'detachAudio', clipId: 'a', newClipId: 'x', trackId: video })).toThrow(/audio track/);
    run({ type: 'addClip', clip: { id: 'busy', trackId: audio, mediaId: 's', start: 50, in: 0, out: 30 } });
    expect(() => run({ type: 'detachAudio', clipId: 'a', newClipId: 'x', trackId: audio })).toThrow(/overlap/);
  });
});

describe('project files with sound settings', () => {
  it('round-trip, and damaged sound settings are refused', () => {
    const { ed, run, audio } = setup();
    run({ type: 'setClipAudio', clipId: 'a', volume: 1.25, fadeOut: 15 });
    run({ type: 'setTrackAudio', trackId: audio, muted: true });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(validateProjectFile(file).doc.clips.find((c) => c.id === 'a')).toMatchObject({ volume: 1.25, fadeOut: 15 });
    expect(validateProjectFile(file).doc.tracks.find((t) => t.id === audio)).toMatchObject({ muted: true });
    const bad = JSON.parse(JSON.stringify(file));
    bad.doc.clips.find((c: { id: string }) => c.id === 'a').fadeIn = 500;
    expect(() => validateProjectFile(bad)).toThrow(/fades longer/);
    const bad2 = JSON.parse(JSON.stringify(file));
    bad2.doc.clips.find((c: { id: string }) => c.id === 'k').volume = 1;
    expect(() => validateProjectFile(bad2)).toThrow(/captions and text have no audio/);
  });
});

describe('waveform peaks (main process)', async () => {
  const { PeakCollector, PEAKS_PER_SECOND, readWaveform, waveformArgs } = await import('../../src/main/waveform');
  const { join } = await import('node:path');
  it('takes the loudest sample of each slice, across chunk borders', () => {
    const c = new PeakCollector();
    const samples = new Int16Array(40 * 2 + 3);
    samples[5] = 16384; // half scale in the first slice
    samples[50] = -32768; // full scale in the second
    const bytes = Buffer.from(samples.buffer);
    c.push(bytes.subarray(0, 33)); // odd split: a sample cut in half
    c.push(bytes.subarray(33));
    expect([...c.finish()]).toEqual([128, 255, 0]);
  });
  it('only ever reads a local file by absolute path', () => {
    expect(() => waveformArgs('relative.wav')).toThrow();
    const args = waveformArgs('/tmp/x.wav');
    expect(args).toContain('-protocol_whitelist');
    expect(args[args.indexOf('-i') + 1]).toBe('file:/tmp/x.wav');
  });
  it('reads real peaks from the test tone with ffmpeg', async () => {
    const w = await readWaveform(join(__dirname, '..', 'fixtures', 'tone-2s.wav'));
    expect(w).not.toBeNull();
    expect(w!.peaksPerSecond).toBe(PEAKS_PER_SECOND);
    expect(w!.peaks.length).toBeGreaterThanOrEqual(99);
    expect(Math.max(...w!.peaks)).toBeGreaterThan(20);
  });
});
