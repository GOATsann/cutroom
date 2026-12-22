/**
 * Pacing and cut checks (core/pacingCheck.ts): flash frames (and the fast-montage exception),
 * black flashes on the main track, text too short to read, cuts nearly on the beat (not in speech), the
 * same shot twice, cuts mid-word and hard sound cuts. Each fix is applied and the finding is gone; and
 * what run_script gives agents.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUT_SOUND_RATE, CUT_SOUND_SECONDS, Editor, checkPacing, cutJump, cutSoundAsks, pacingFixCommand, type Author, type CommandBody, type CutSoundAsk, type MediaItem, type PacingKind, noteRange, notePlace } from '../../src/core';
import { CutSoundReader, readCutSound } from '../../src/main/cutSound';
import { findTool } from '../../src/main/ffprobe';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { buildSandboxWorker } from './workerBuild';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };

/** 30 fps, 1920x1080; talk.mp4 (60 s, with sound), broll.mp4 (60 s, no sound), music.mp3 (60 s). */
function project() {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: 30, width: 1920, height: 1080 } });
  const media: MediaItem[] = [
    { id: 'talk', path: '/p/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: true, width: 1920, height: 1080, fps: 30 }, proxy: null },
    { id: 'broll', path: '/p/broll.mp4', name: 'broll.mp4', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: false, width: 1920, height: 1080, fps: 30 }, proxy: null },
    { id: 'music', path: '/p/music.mp3', name: 'music.mp3', kind: 'audio', probe: { durationSec: 60, hasVideo: false, hasAudio: true }, proxy: null },
  ];
  for (const m of media) exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  const clip = (id: string, mediaId: string, start: number, inF: number, len: number, trackId = video) => exec({ type: 'addClip', clip: { id, trackId, mediaId, start, in: inF, out: inF + len } });
  return { ed, exec, video, audio, captions, clip };
}

/**
 * A few ms of a sine (CUT_SOUND_RATE): 'start' begins at `phase`; 'end' stops one sample before the
 * wave reaches `phase` (the cut), so a tone ending and another starting at phase 0 meet at a zero crossing.
 */
function tone(freq: number, amp: number, phase: number, side: 'start' | 'end', n = Math.round(CUT_SOUND_SECONDS * CUT_SOUND_RATE)): Float32Array {
  const w = (2 * Math.PI * freq) / CUT_SOUND_RATE;
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin(side === 'start' ? phase + w * i : phase - w * (n - i)));
}

/** The sound lookup for one cut: the window that ends at the cut gets `before`, the other `after`. */
function cutSound(asks: CutSoundAsk[], before: Float32Array, after: Float32Array) {
  const first = asks[0];
  return (a: CutSoundAsk) => (a.key === first.key ? before : asks.some((x) => x.key === a.key) ? after : undefined);
}

const kinds = (ed: Editor, clipIds?: string[]) => checkPacing(ed.doc, clipIds ? { clipIds } : {}).map((i) => i.kind);
function fixFirst(ed: Editor, kind: PacingKind) {
  const i = checkPacing(ed.doc).find((x) => x.kind === kind)!;
  expect(i.fix).toBeDefined();
  ed.apply(pacingFixCommand(i.fix!), { author: USER, baseVersion: ed.version });
}

describe('flash frames and black flashes', () => {
  it('a 3-frame sliver between two clips is a flash frame; the fix extends the clip before it', () => {
    const { ed, clip } = project();
    clip('a', 'broll', 0, 0, 60);
    clip('s', 'broll', 60, 200, 3);
    clip('b', 'broll', 63, 300, 60);
    const i = checkPacing(ed.doc).find((x) => x.kind === 'flashFrame')!;
    expect(i).toMatchObject({ clipId: 's', at: 60, note: 'Flash frame: 3 frames long' });
    expect(i.message).toBe('Flash frame: broll.mp4 is only 3 frames (0.10 s) at 0:02, a sliver left by a trim or a split');
    expect(i.fix!.label).toBe('Extend the clip before');
    expect(i.fix!.call).toBe('await cutroom.replaceMedia("s", "broll", { in: 60, out: 63 });');
    fixFirst(ed, 'flashFrame');
    // The sliver now plays on from where "a" stopped: no jump, and "b" stays where it was.
    expect(ed.doc.clips.find((c) => c.id === 's')).toMatchObject({ in: 60, out: 63, start: 60 });
    expect(ed.doc.clips.find((c) => c.id === 'b')!.start).toBe(63);
    expect(kinds(ed)).not.toContain('flashFrame');
  });

  it('a fast montage (short neighbours) is on purpose; a long clip is not a flash frame', () => {
    const { ed, clip } = project();
    clip('m1', 'broll', 0, 0, 6);
    clip('m2', 'broll', 6, 100, 5);
    clip('m3', 'broll', 11, 200, 6);
    clip('long', 'broll', 17, 300, 90);
    expect(kinds(ed).filter((k) => k === 'flashFrame')).toEqual([]);
  });

  it('a 2-frame gap on the main video track is a black flash; the fix closes it; gaps on upper tracks are not', () => {
    const { ed, clip, exec } = project();
    clip('a', 'broll', 0, 0, 60);
    clip('b', 'broll', 62, 300, 60);
    exec({ type: 'addTrack', track: { id: 'v2', name: 'Overlay', kind: 'video' }, index: 0 });
    clip('o1', 'broll', 0, 0, 30, 'v2');
    clip('o2', 'broll', 32, 500, 30, 'v2');
    const gaps = checkPacing(ed.doc).filter((x) => x.kind === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ clipId: 'b', otherClipId: 'a', at: 60, note: 'Black flash: a 2-frame gap before it' });
    fixFirst(ed, 'gap');
    expect(ed.doc.clips.find((c) => c.id === 'a')!.out).toBe(62);
    expect(kinds(ed)).not.toContain('gap');
  });
});

describe('text too short to read', () => {
  it('4 words in 0.5 s are flagged (with numbers, longer); the fix extends up to the next text', () => {
    const { ed, exec, captions } = project();
    exec({ type: 'addClip', clip: { id: 't', trackId: captions, mediaId: null, text: 'This is way too fast', start: 0, in: 0, out: 15 } });
    exec({ type: 'addClip', clip: { id: 'n', trackId: captions, mediaId: null, text: 'Save 50%', start: 100, in: 0, out: 33 } });
    exec({ type: 'addClip', clip: { id: 'ok', trackId: captions, mediaId: null, text: 'Fine', start: 200, in: 0, out: 30 } });
    const list = checkPacing(ed.doc).filter((x) => x.kind === 'shortText');
    expect(list.map((x) => x.clipId)).toEqual(['t', 'n']);
    expect(list[0].note).toBe('Too short to read (0.5 s of 1.7 s)');
    // 2 words with a number: 1 s + 0.5 s = 45 frames.
    expect(list[1].note).toBe('Too short to read (1.1 s of 1.5 s)');
    fixFirst(ed, 'shortText');
    expect(ed.doc.clips.find((c) => c.id === 't')!.out - ed.doc.clips.find((c) => c.id === 't')!.in).toBe(50);
    expect(kinds(ed, ['t'])).toEqual([]);
  });
});

describe('cuts nearly on the beat', () => {
  it('a picture cut 2 frames off a beat is flagged and snapped; a cut on the beat, or in speech, is not', () => {
    const { ed, exec, clip, audio } = project();
    clip('mus', 'music', 0, 0, 600, audio);
    // Beats every second (source seconds of the music clip).
    exec({ type: 'setClipAudioKit', clipId: 'mus', beats: [1, 2, 3, 4] });
    clip('a', 'broll', 0, 0, 62);
    clip('b', 'broll', 62, 300, 28);
    clip('c', 'broll', 90, 500, 30);
    const near = checkPacing(ed.doc).filter((x) => x.kind === 'nearBeat');
    expect(near.map((x) => x.at)).toEqual([62]);
    expect(near[0].note).toBe('Cut 2 frames off the beat');
    fixFirst(ed, 'nearBeat');
    expect(ed.doc.clips.find((c) => c.id === 'a')!.out).toBe(60);
    expect(ed.doc.clips.find((c) => c.id === 'b')!.start).toBe(60);
    expect(kinds(ed)).not.toContain('nearBeat');
  });
});

describe('repeats, mid-word cuts and hard sound cuts', () => {
  it('the same part of a file twice in a row is flagged (a plain split is not)', () => {
    const { ed, clip } = project();
    clip('a', 'broll', 0, 100, 60);
    clip('b', 'broll', 60, 120, 60);
    clip('c', 'broll', 120, 180, 60);
    expect(checkPacing(ed.doc).filter((x) => x.kind === 'repeatShot').map((x) => x.clipId)).toEqual(['b']);
    fixFirst(ed, 'repeatShot');
    expect(ed.doc.clips.map((c) => c.id).sort()).toEqual(['a', 'c']);
  });

  it('a cut inside a word (the transcript) is flagged; Finish the word rolls the cut to its end', () => {
    const { ed, exec, clip } = project();
    exec({ type: 'setTranscript', transcript: { mediaId: 'talk', language: 'en', model: 'small', covered: [[0, 60]], words: [['Hello', 0.1, 0.6], ['everyone', 0.7, 1.4], ['today', 5, 5.5]], createdAt: '2026-12-21T00:00:00Z' } });
    clip('a', 'talk', 0, 0, 30);
    clip('b', 'talk', 30, 200, 60);
    const i = checkPacing(ed.doc).find((x) => x.kind === 'midWord')!;
    expect(i).toMatchObject({ clipId: 'a', note: 'Cuts off "everyone"' });
    fixFirst(ed, 'midWord');
    expect(ed.doc.clips.find((c) => c.id === 'a')!.out).toBe(42);
    expect(kinds(ed)).not.toContain('midWord');
  });

  it('a hard cut where the sound jumps is a pop; a tiny fade fixes it; footage without sound is not', () => {
    const { ed, clip } = project();
    clip('a', 'talk', 0, 0, 60);
    clip('b', 'talk', 60, 300, 60);
    clip('c', 'broll', 120, 0, 60);
    // Only the cut a|b has sound on both sides: its two windows are asked for.
    const asks = cutSoundAsks(ed.doc);
    expect(asks.map((a) => [a.path, a.from, a.seconds])).toEqual([
      ['/p/talk.mp4', 1.995, 0.005],
      ['/p/talk.mp4', 10, 0.005],
    ]);
    const sound = cutSound(asks, tone(440, 0.8, Math.PI / 2, 'end'), tone(660, 0.8, -Math.PI / 2, 'start'));
    const pops = checkPacing(ed.doc, { sound }).filter((x) => x.kind === 'audioPop');
    expect(pops.map((x) => x.clipId)).toEqual(['b']);
    expect(pops[0].note).toBe('Sound jumps at the cut: may click');
    // Sound not read (yet): never flagged.
    expect(checkPacing(ed.doc).some((x) => x.kind === 'audioPop')).toBe(false);
    const i = pops[0];
    ed.apply(pacingFixCommand(i.fix!), { author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 'a')!.fadeOut).toBe(1);
    expect(ed.doc.clips.find((c) => c.id === 'b')!.fadeIn).toBe(1);
    // The 1-frame fades: no longer a hard cut, nothing to read.
    expect(cutSoundAsks(ed.doc)).toEqual([]);
    expect(checkPacing(ed.doc, { sound }).some((x) => x.kind === 'audioPop')).toBe(false);
  });

  it('only cuts likely to pop: two loud different tones flag; silence, or a zero crossing at the same level, do not', () => {
    const { ed, clip } = project();
    clip('a', 'talk', 0, 0, 60);
    clip('b', 'talk', 60, 300, 60);
    const asks = cutSoundAsks(ed.doc);
    const pops = (before: Float32Array, after: Float32Array) => checkPacing(ed.doc, { sound: cutSound(asks, before, after) }).filter((x) => x.kind === 'audioPop').length;
    // Two loud tones, cut at opposite peaks: the sound jumps.
    expect(pops(tone(440, 0.8, Math.PI / 2, 'end'), tone(660, 0.8, -Math.PI / 2, 'start'))).toBe(1);
    // ...and at an arbitrary phase.
    expect(pops(tone(440, 0.7, 2.2, 'end'), tone(1000, 0.7, 3.6, 'start'))).toBe(1);
    // A cut in silence.
    expect(pops(new Float32Array(240), new Float32Array(240))).toBe(0);
    // Both sides at the same level, cut where each crosses zero going up.
    expect(pops(tone(440, 0.8, 0, 'end'), tone(660, 0.8, 0, 'start'))).toBe(0);
    // Quiet room tone either side: well under a click.
    expect(pops(tone(300, 0.01, Math.PI / 2, 'end'), tone(300, 0.01, -Math.PI / 2, 'start'))).toBe(0);
    // The clip's volume counts: the same jump turned right down does not click.
    ed.apply({ type: 'setClipAudio', clipId: 'a', volume: 0.05 }, { author: USER, baseVersion: ed.version });
    ed.apply({ type: 'setClipAudio', clipId: 'b', volume: 0.05 }, { author: USER, baseVersion: ed.version });
    expect(pops(tone(440, 0.8, Math.PI / 2, 'end'), tone(660, 0.8, -Math.PI / 2, 'start'))).toBe(0);
  });

  it('cutJump: 0 in silence and at a matching zero crossing, large between opposite peaks', () => {
    expect(cutJump(new Float32Array(240), new Float32Array(240))).toBe(0);
    expect(cutJump(tone(440, 0.8, 0, 'end'), tone(440, 0.8, 0, 'start'))).toBe(0);
    expect(cutJump(tone(440, 0.8, Math.PI / 2, 'end'), tone(660, 0.8, -Math.PI / 2, 'start'))).toBeGreaterThan(1.4);
    expect(cutJump(new Float32Array(0), tone(440, 0.8, 0, 'start'))).toBe(0);
  });

  it('a reversed clip plays silent: no pop asked for or flagged', () => {
    const { ed, clip } = project();
    clip('a', 'talk', 0, 0, 60);
    clip('b', 'talk', 60, 300, 60);
    ed.apply({ type: 'reverseClip', clipId: 'b', reverse: true }, { author: USER, baseVersion: ed.version });
    expect(cutSoundAsks(ed.doc)).toEqual([]);
  });

  it('filters by clip and range', () => {
    const { ed, clip } = project();
    clip('a', 'broll', 0, 0, 60);
    clip('s', 'broll', 60, 200, 3);
    clip('b', 'broll', 63, 300, 60);
    clip('s2', 'broll', 123, 500, 2);
    clip('c', 'broll', 125, 700, 60);
    expect(checkPacing(ed.doc, { clipIds: ['s2'] }).map((x) => x.clipId)).toEqual(['s2']);
    expect(checkPacing(ed.doc, { from: 100, to: 200 }).map((x) => x.clipId)).toEqual(['s2']);
  });
});

describe('what agents get', () => {
  let workerPath = '';
  let cleanup = () => {};
  beforeAll(async () => {
    ({ workerPath, cleanup } = await buildSandboxWorker());
  });
  afterAll(() => cleanup());

  it('run_script lists the flash frame its split left, with a fix call that works', async () => {
    const { ed, clip } = project();
    clip('a', 'broll', 0, 0, 60);
    clip('b', 'broll', 60, 300, 60);
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    let read = await svc.readProject();
    const r = await svc.runScript({ version: read.version, code: `await cutroom.trim('b', { end: 63 }); return 1;` }, AGENT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pacing!.issues.map((i) => i.kind)).toContain('flashFrame');
    const i = r.pacing!.issues.find((x) => x.kind === 'flashFrame')!;
    expect(i.time).toBe('0:02');
    expect(r.pacing!.note).toMatch(/fast montage/);
    read = await svc.readProject();
    const fix = await svc.runScript({ version: read.version, code: i.fix!.call }, AGENT);
    expect(fix.ok).toBe(true);
    expect(fix.ok && fix.pacing?.issues.some((x) => x.kind === 'flashFrame')).toBeFalsy();
    expect(await svc.pacingReport(0, 300)).toBeNull();
  });
});

describe('fixes keep range notes (a range keeps an end on each clip)', () => {
  it('removing a flash frame keeps a range across it, each end on its own clip; a range ending on the sliver keeps its time', () => {
    const { ed, exec, clip } = project();
    clip('a', 'broll', 0, 0, 60);
    clip('s', 'broll', 60, 200, 3);
    clip('b', 'broll', 63, 300, 60);
    // Neighbours that can't be extended over the sliver (reversed): the fix removes it and closes the gap.
    exec({ type: 'reverseClip', clipId: 'a', reverse: true });
    exec({ type: 'reverseClip', clipId: 'b', reverse: true });
    exec({ type: 'addComment', comment: { id: 'across', ...noteRange(ed.doc, 30, 90), text: 'tighten this' } });
    exec({ type: 'addComment', comment: { id: 'onto', ...noteRange(ed.doc, 30, 62), text: 'up to the sliver' } });
    expect(notePlace(ed.doc.clips, ed.doc.comments.find((c) => c.id === 'across')!)).toEqual({ start: 30, end: 90 });
    const i = checkPacing(ed.doc).find((x) => x.kind === 'flashFrame')!;
    expect(i.fix!.label).toBe('Remove it and close the gap');
    fixFirst(ed, 'flashFrame');
    expect(ed.doc.clips.find((c) => c.id === 'b')!.start).toBe(60);
    // The end sits on "b" and moved with it.
    expect(notePlace(ed.doc.clips, ed.doc.comments.find((c) => c.id === 'across')!)).toEqual({ start: 30, end: 87 });
    // The end that sat on the removed sliver kept its timeline time (a loose end), not the whole note gone.
    const onto = ed.doc.comments.find((c) => c.id === 'onto')!;
    expect(onto).toMatchObject({ clipId: 'a', endClipId: '', loose: true });
    expect(notePlace(ed.doc.clips, onto)).toEqual({ start: 30, end: 62 });
  });
});

describe('the sound either side of a cut', () => {
  it('agents get a pop only where the read sound jumps', async () => {
    const { workerPath, cleanup } = await buildSandboxWorker();
    try {
      const { ed, clip } = project();
      clip('a', 'talk', 0, 0, 60);
      clip('b', 'talk', 60, 300, 60);
      clip('c', 'talk', 120, 900, 60);
      // a|b jumps (opposite peaks); b|c meets at a zero crossing.
      const asks = cutSoundAsks(ed.doc);
      const windows = new Map<string, Float32Array>([
        [asks[0].key, tone(440, 0.8, Math.PI / 2, 'end')],
        [asks[1].key, tone(660, 0.8, -Math.PI / 2, 'start')],
        [asks[2].key, tone(440, 0.8, 0, 'end')],
        [asks[3].key, tone(660, 0.8, 0, 'start')],
      ]);
      const svc = new AgentService(new EditorHost(ed), { workerPath, cutSound: { samples: async (list) => new Map(list.map((a) => [a.key, windows.get(a.key) ?? null])) } });
      const r = await svc.pacingReport(0, 300);
      expect(r!.issues.map((x) => [x.kind, x.clip, x.at])).toEqual([['audioPop', 'b', 60]]);
      expect(r!.issues[0].message).toMatch(/^Audio pop: a hard sound cut at 0:02 between talk.mp4 and talk.mp4 jumps by \d+% of full scale/);
      // Without a sound reader (or nothing read), no cut is called a pop.
      expect(await new AgentService(new EditorHost(ed), { workerPath }).pacingReport(0, 300)).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('the reader reads each window once and answers what is not read in time on the next ask', async () => {
    let reads = 0;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const reader = new CutSoundReader({
      resolve: async (p) => (p.startsWith('/ok') ? { real: p, stamp: '1' } : null),
      read: async () => {
        reads += 1;
        await gate;
        return new Float32Array([0.5]);
      },
    });
    const ask = { key: 'k', path: '/ok/a.wav', from: 1, seconds: 0.005 };
    const bad = { key: 'x', path: '/nope.wav', from: 1, seconds: 0.005 };
    const first = await reader.samples([ask, bad], 20);
    expect(first.has('k')).toBe(false);
    expect(first.get('x')).toBeNull();
    release();
    const second = await reader.samples([ask], 1000);
    expect(Array.from(second.get('k')!)).toEqual([0.5]);
    await reader.samples([ask], 1000);
    expect(reads).toBe(1);
  });

  const ffmpeg = findTool('ffmpeg');
  it.skipIf(!ffmpeg)('ffmpeg reads the few ms at a source time (a real file)', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const dir = await mkdtemp(join(tmpdir(), 'cutroom-cutsound-'));
    try {
      // 1 s of silence, then 1 s of a loud 440 Hz tone.
      const file = join(dir, 'two.wav');
      const made = spawnSync(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1', '-filter_complex', '[1:a]volume=4[t];[0:a][t]concat=n=2:v=0:a=1', '-y', file]);
      expect(made.status).toBe(0);
      const quiet = await readCutSound(ffmpeg!, file, 0.5, CUT_SOUND_SECONDS);
      const loud = await readCutSound(ffmpeg!, file, 1.5, CUT_SOUND_SECONDS);
      expect(quiet!.length).toBeGreaterThan(200);
      expect(Math.max(...quiet!.map(Math.abs))).toBeLessThan(0.001);
      expect(Math.max(...loud!.map(Math.abs))).toBeGreaterThan(0.3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
