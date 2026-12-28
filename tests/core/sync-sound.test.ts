/**
 * Sync by audio: matching recordings of one moment (core/soundSync.ts), the moves on the timeline
 * (core/syncClips.ts), the files' sound (main/audioKit.ts) and the script call.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CommandError, Editor, clipEnd, planSync, syncClips, type Author, type Clip, type CommandBody, type MediaItem } from '../../src/core';
import { SYNC_RATE, SoundPrinter, lineUpSounds, matchSound } from '../../src/core/soundSync';
import { ScriptSession, type MediaHost } from '../../src/api/session';
import { soundStarts } from '../../src/main/audioKit';

const USER: Author = { kind: 'user', name: 'You' };
const F = 30;

/** Random numbers that are the same on every run. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A room with something happening: short sounds of random pitch, length and level at random moments. */
function room(seconds: number, seed: number): Float32Array {
  const r = seeded(seed);
  const out = new Float32Array(seconds * SYNC_RATE);
  for (let t = 0.2; t < seconds; t += 0.1 + r() * 0.7) {
    const hz = 200 + r() * 3000;
    const level = 0.05 + r() * 0.3;
    const from = Math.floor(t * SYNC_RATE);
    const n = Math.floor((0.04 + r() * 0.2) * SYNC_RATE);
    for (let i = 0; i < n && from + i < out.length; i += 1) out[from + i] += level * Math.exp((-4 * i) / n) * Math.sin((2 * Math.PI * hz * i) / SYNC_RATE);
  }
  return out;
}

/** What one microphone recorded of it: a part, at its own level, with an echo and its own hiss. */
function heard(sound: Float32Array, from: number, to: number, level: number, hiss: number, seed: number): Float32Array {
  const r = seeded(seed);
  const a = Math.round(from * SYNC_RATE);
  const out = sound.slice(a, Math.round(to * SYNC_RATE));
  const late = Math.round(0.023 * SYNC_RATE);
  for (let i = out.length - 1; i >= 0; i -= 1) out[i] = level * (out[i] + (i >= late ? 0.4 * out[i - late] : 0)) + hiss * (r() - 0.5);
  return out;
}

const print = (x: Float32Array) => {
  const p = new SoundPrinter();
  // In uneven chunks, as they come from a pipe.
  for (let i = 0; i < x.length; i += 1777) p.push(x.subarray(i, i + 1777));
  return p.finish();
};

describe('matching the sound of two recordings', () => {
  const party = room(90, 7);
  const camera = heard(party, 0, 70, 1, 0.01, 1);

  it('finds where a quieter, noisier recording starts, to less than half a frame', () => {
    const m = matchSound(print(camera), print(heard(party, 12.345, 60, 0.2, 0.02, 2)))!;
    expect(m.sure).toBe(true);
    expect(Math.abs(m.shift - 12.345)).toBeLessThan(0.016);
  });

  it('finds one that began earlier (a negative start) and one that only overlaps at the end', () => {
    const late = print(heard(party, 20, 60, 1, 0.01, 3));
    expect(matchSound(late, print(heard(party, 5, 50, 0.5, 0.01, 4)))!.shift).toBeCloseTo(-15, 1);
    expect(matchSound(late, print(heard(party, 50, 90, 0.5, 0.01, 5)))!.shift).toBeCloseTo(30, 1);
  });

  it('is not sure about recordings of different moments, and has no answer for silence or a scrap', () => {
    for (let seed = 20; seed < 32; seed += 1) expect(matchSound(print(camera), print(room(40, seed)))!.sure).toBe(false);
    expect(matchSound(print(camera), print(new Float32Array(20 * SYNC_RATE)))).toBeNull();
    expect(matchSound(print(camera), print(camera.slice(0, SYNC_RATE)))).toBeNull();
  });

  it('is not sure when the same bar of music repeats all the way through', () => {
    const bar = room(2, 50);
    const loop = new Float32Array(40 * SYNC_RATE);
    for (let i = 0; i < loop.length; i += 1) loop[i] = bar[i % bar.length];
    expect(matchSound(print(loop), print(heard(loop, 6, 26, 0.6, 0.01, 6)))!.sure).toBe(false);
  });

  it('lines up a chain: the third overlaps only the second', async () => {
    const at = await lineUpSounds([print(heard(party, 0, 35, 1, 0.01, 8)), print(heard(party, 60, 90, 0.6, 0.01, 9)), print(heard(party, 25, 75, 0.6, 0.01, 10)), print(room(30, 99)), null]);
    expect(at[0]).toBe(0);
    expect(at[2]).toBeCloseTo(25, 1);
    expect(at[1]).toBeCloseTo(60, 1);
    expect(at.slice(3)).toEqual([null, null]);
  });
});

function project() {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: F } });
  const add = (id: string, sec: number, sound = true, kind: 'video' | 'audio' = 'video') => {
    const m: MediaItem = { id, path: `/p/media/${id}.mp4`, name: `${id}.mp4`, kind, probe: { durationSec: sec, hasVideo: kind === 'video', hasAudio: sound, width: 64, height: 36, fps: F }, proxy: null };
    exec({ type: 'addMedia', media: m });
  };
  add('game', 100, false);
  add('cam', 100);
  add('phone', 60);
  add('mic', 80, true, 'audio');
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  const clip = (id: string, mediaId: string, trackId: string, start: number, from: number, to: number) => exec({ type: 'addClip', clip: { id, trackId, mediaId, start, in: from, out: to } });
  const at = (id: string) => ed.doc.clips.find((c) => c.id === id)!;
  const sync = (anchor: string, ids: string[], starts: Record<string, number | null>) => {
    const { clips } = syncClips(ed.doc, ids, anchor);
    const plan = planSync(ed.doc, clips, anchor, new Map(Object.entries(starts)));
    if (plan.commands.length) exec({ type: 'batch', label: 'Sync', commands: plan.commands });
    return plan;
  };
  return { ed, exec, video, audio, clip, at, sync };
}

/** The timeline frame at which a file's second `sec` plays in a clip. */
const plays = (c: Clip, sec: number) => c.start + sec * F - c.in;

describe('lining clips up on the timeline', () => {
  it('clips one after the other on one track go on top of each other, on their own tracks, in one undo step', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 3000);
    p.clip('b', 'phone', p.video, 3000, 0, 1800);
    p.clip('m', 'mic', p.audio, 0, 0, 2400);
    const before = p.ed.doc;
    const plan = p.sync('a', ['a', 'b', 'm'], { cam: 0, phone: 10, mic: 2.5 });
    expect(plan.synced.sort()).toEqual(['b', 'm']);
    expect(p.at('a')).toMatchObject({ start: 0, trackId: p.video });
    expect(p.at('b').start).toBe(300);
    expect(p.at('b').trackId).not.toBe(p.video);
    expect(p.at('m')).toMatchObject({ start: 75, trackId: p.audio });
    p.ed.undo({ author: USER, baseVersion: p.ed.version });
    expect(p.ed.doc.clips).toEqual(before.clips);
    expect(p.ed.doc.tracks).toEqual(before.tracks);
  });

  it('lands on whole frames, at every frame rate, before and after the anchor', () => {
    for (const fps of [24, 25, 29.97, 30, 59.94]) {
      for (const at of [1.99982, 52.706006, -0.0137, -12.3456]) {
        const p = project();
        p.exec({ type: 'setSettings', settings: { fps } });
        p.clip('a', 'cam', p.video, 1000, 0, 700);
        p.clip('b', 'phone', p.video, 2500, 0, 700);
        p.sync('a', ['a', 'b'], { cam: 0, phone: at });
        const start = p.at('b').start;
        expect(Number.isInteger(start)).toBe(true);
        expect(Math.abs((start - 1000) / fps - at)).toBeLessThan(0.55 / fps + Math.abs(at) * 0.0011);
      }
    }
  });

  it('keeps each piece of a cut recording on its own moment', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 60, 90, 3000);
    p.clip('b1', 'phone', p.audio, 0, 300, 600);
    p.clip('b2', 'phone', p.audio, 4000, 900, 1200);
    p.sync('a', ['a', 'b1', 'b2'], { cam: 0, phone: 10 });
    // The same instant of the room: second 25 of the camera is second 15 of the phone.
    expect(plays(p.at('b1'), 15)).toBe(plays(p.at('a'), 25));
    expect(plays(p.at('b2'), 35)).toBe(plays(p.at('a'), 45));
  });

  it('next to other clips the anchor stays, and what began before the timeline is trimmed', () => {
    const p = project();
    p.clip('g', 'game', p.video, 0, 0, 3000);
    p.exec({ type: 'addTrack', track: { id: 'v2', name: 'Cam', kind: 'video' }, index: 0 });
    p.clip('a', 'cam', 'v2', 0, 0, 1500);
    p.clip('b', 'phone', 'v2', 1500, 0, 1800);
    const plan = p.sync('a', ['g', 'a', 'b'], { cam: 0, phone: -4 });
    expect(plan.trimmed).toBe(120);
    expect(p.at('g').start).toBe(0);
    expect(p.at('a').start).toBe(0);
    expect(p.at('b')).toMatchObject({ start: 0, in: 120 });
    expect(plays(p.at('b'), 14)).toBe(plays(p.at('a'), 10));
  });

  it('with nothing else on the timeline all of them move right, and nothing is cut', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 1500);
    p.clip('b', 'phone', p.video, 1500, 0, 1800);
    const plan = p.sync('a', ['a', 'b'], { cam: 0, phone: -4 });
    expect(plan.trimmed).toBe(0);
    expect(p.at('a')).toMatchObject({ start: 120, in: 0 });
    expect(p.at('b')).toMatchObject({ start: 0, in: 0 });
  });

  it('separate audio moves with its picture, and stands for it when it is the one selected', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 1500);
    p.clip('b', 'phone', p.video, 1500, 0, 1800);
    p.clip('m', 'mic', p.audio, 0, 0, 900);
    p.exec({ type: 'detachAudio', clipId: 'b', newClipId: 'bs', trackId: p.audio });
    p.sync('a', ['a', 'bs'], { cam: 0, phone: 5 });
    expect(p.at('b').start).toBe(150);
    expect(p.at('bs').start).toBe(150);
    // Its old track is taken there by the microphone clip.
    expect(p.at('bs').trackId).not.toBe(p.audio);
    for (const x of p.ed.doc.clips) for (const y of p.ed.doc.clips) if (x.id < y.id && x.trackId === y.trackId) expect(x.start >= clipEnd(y) || y.start >= clipEnd(x)).toBe(true);
  });

  it('the menu opened on separate audio: its picture is the one that stays', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 1500);
    p.clip('b', 'phone', p.video, 1500, 0, 1800);
    p.exec({ type: 'detachAudio', clipId: 'a', newClipId: 'as', trackId: p.audio });
    const r = syncClips(p.ed.doc, ['as', 'b'], 'as');
    expect(r.anchorId).toBe('a');
    expect(planSync(p.ed.doc, r.clips, r.anchorId, new Map([['cam', 0], ['phone', 5]])).synced).toEqual(['b']);
  });

  it('captions of two recordings on one captions track end up on two, each still on its words', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 1500);
    p.clip('b', 'phone', p.video, 1500, 0, 1800);
    const cap = p.ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    const caption = (id: string, lead: string, start: number, from: number) => p.exec({ type: 'addClip', clip: { id, trackId: cap, mediaId: null, text: 'hi', start, in: 0, out: 60, words: [[0, 60]], caption: { clip: lead, from, to: from + 60, words: [[from, from + 60]] } } } as CommandBody);
    caption('ca', 'a', 300, 300);
    caption('cb', 'b', 1650, 150);
    caption('cb2', 'b', 2100, 600);
    p.sync('a', ['a', 'b'], { cam: 0, phone: 5 });
    expect(p.at('b').start).toBe(150);
    expect(p.at('ca')).toMatchObject({ start: 300, trackId: cap });
    expect([p.at('cb').start, p.at('cb2').start]).toEqual([300, 750]);
    expect(p.at('cb').trackId).not.toBe(cap);
    expect(p.at('cb2').trackId).toBe(p.at('cb').trackId);
    expect(p.at('cb').caption?.clip).toBe('b');
  });

  it('never puts a clip on a muted track it was not on', () => {
    const p = project();
    p.clip('a', 'cam', p.audio, 0, 0, 1500);
    p.clip('b', 'phone', p.audio, 1500, 0, 1800);
    p.exec({ type: 'addTrack', track: { id: 'quiet', name: 'Quiet', kind: 'audio' } });
    p.exec({ type: 'setTrackAudio', trackId: 'quiet', muted: true } as CommandBody);
    p.sync('a', ['a', 'b'], { cam: 0, phone: 5 });
    expect(p.at('b').start).toBe(150);
    expect([p.audio, 'quiet']).not.toContain(p.at('b').trackId);
  });

  it('leaves clips it knows nothing about where they are, and does nothing twice', () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 1500);
    p.clip('b', 'phone', p.video, 1500, 0, 1800);
    p.clip('m', 'mic', p.audio, 700, 0, 900);
    const first = p.sync('a', ['a', 'b', 'm'], { cam: 0, phone: 5, mic: null });
    expect(first.unmatched).toEqual(['m']);
    expect(p.at('m').start).toBe(700);
    const again = p.sync('a', ['a', 'b', 'm'], { cam: 0, phone: 5, mic: null });
    expect(again.commands).toEqual([]);
    expect(again.synced).toEqual(['b']);
  });

  it('a clip that would end before the timeline starts stays where it is', () => {
    const p = project();
    p.clip('g', 'game', p.video, 0, 0, 3000);
    p.clip('a', 'mic', p.audio, 0, 0, 1500);
    p.clip('b', 'phone', p.audio, 1500, 0, 90);
    const plan = p.sync('a', ['a', 'b'], { mic: 0, phone: -10 });
    expect(plan.outside).toEqual(['b']);
    expect(plan.commands).toEqual([]);
    expect(p.at('b').start).toBe(1500);
  });

  it('skips clips without sound and clips at another speed', () => {
    const p = project();
    p.clip('g', 'game', p.video, 0, 0, 900);
    p.clip('a', 'cam', p.video, 900, 0, 900);
    p.clip('b', 'phone', p.audio, 0, 0, 900);
    p.exec({ type: 'setClipSpeed', clipId: 'b', speed: 2 } as CommandBody);
    const r = syncClips(p.ed.doc, ['g', 'a', 'b'], 'a');
    expect(r.clips.map((c) => c.id)).toEqual(['a']);
    expect(r.skipped).toEqual([{ clipId: 'g', why: 'noSound' }, { clipId: 'b', why: 'speed' }]);
  });
});

describe('from files and from scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-sync-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const wav = (name: string, x: Float32Array) => {
    const b = Buffer.alloc(44 + x.length * 2);
    b.write('RIFF', 0);
    b.writeUInt32LE(36 + x.length * 2, 4);
    b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(SYNC_RATE, 24);
    b.writeUInt32LE(SYNC_RATE * 2, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write('data', 36);
    b.writeUInt32LE(x.length * 2, 40);
    x.forEach((v, i) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
    writeFileSync(join(dir, name), b);
    return join(dir, name);
  };

  it('reads the files, and a file that cannot be read has no start', async () => {
    const party = room(40, 7);
    const a = wav('a.wav', heard(party, 0, 30, 1, 0.01, 1));
    const b = wav('b.wav', heard(party, 8, 40, 0.3, 0.01, 2));
    const r = (await soundStarts([a, join(dir, 'missing.wav'), b]))!;
    expect(r[0]).toBe(0);
    expect(r[1]).toBeNull();
    expect(Math.abs(r[2]! - 8)).toBeLessThan(0.016);
  });

  it('syncByAudio: the first clip (or `to`) stays, and what it could not place is said', async () => {
    const p = project();
    p.clip('a', 'cam', p.video, 0, 0, 1500);
    p.clip('b', 'phone', p.video, 1500, 0, 1800);
    p.clip('m', 'mic', p.audio, 0, 0, 900);
    const no = async () => {
      throw new Error('no');
    };
    const asked: string[][] = [];
    const host: MediaHost = {
      probe: no,
      derive: no,
      importFile: no,
      soundStarts: async (list) => {
        asked.push(list.map((m) => m.id));
        return list.map((m, i) => (i === 0 ? 0 : m.id === 'mic' ? null : -5));
      },
    };
    const agent: Author = { kind: 'agent', name: 'Claude', session: 's1' };
    const s = new ScriptSession(p.ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, agent, host);
    const r = (await s.call('syncByAudio', [['a', 'b', 'm'], { to: 'b' }])) as { synced: { id: string }[]; notSynced: unknown[] };
    expect(asked).toEqual([['phone', 'cam', 'mic']]);
    expect(r.synced.map((c) => c.id)).toEqual(['a']);
    expect(r.notSynced).toEqual([{ id: 'm', reason: 'noMatch' }]);
    const c = s.finish('sync')!;
    p.ed.apply(c.body, { author: agent, baseVersion: c.baseVersion, viaImport: c.viaImport });
    expect(plays(p.at('a'), 10)).toBe(plays(p.at('b'), 5));
    await expect(Promise.resolve().then(() => s.call('syncByAudio', [['a']]))).rejects.toThrow(CommandError);
  });
});
