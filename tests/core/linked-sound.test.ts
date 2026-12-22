import { describe, expect, it } from 'vitest';
import { Editor, clipLength, clipSpeed, linkOffset, validateProjectFile, type Author, type Clip, type CommandBody, type MediaItem } from '../../src/core';
import { ScriptSession } from '../../src/api/session';

const USER: Author = { kind: 'user', name: 'You' };

function media(id: string, sec: number): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, fps: 30 }, proxy: null };
}

/**
 * Video: a 0-60 (m 30-90), b 60-120 (n 0-60, untrimmed), c 120-150 (m 0-30).
 * Every picture's sound detached to the audio track: sa, sb, sc.
 */
function setup() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  for (const m of [media('m', 10), media('n', 10)]) run({ type: 'addMedia', media: m });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 30, out: 90 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'n', start: 60, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 120, in: 0, out: 30 } });
  for (const id of ['a', 'b', 'c']) run({ type: 'detachAudio', clipId: id, newClipId: `s${id}`, trackId: audio });
  return { ed, run, video, audio };
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id);
const timing = (c: Clip | undefined) => (c ? { start: c.start, in: c.in, out: c.out, length: c.length, speed: c.speed } : undefined);
/** Every detached sound has exactly its picture's place and source. */
function inSync(ed: Editor) {
  for (const s of ed.doc.clips.filter((c) => c.linkedTo)) expect(timing(s), `${s.id} with ${s.linkedTo}`).toEqual(timing(clip(ed, s.linkedTo!)));
}

describe('detached sound stays with its picture', () => {
  it('detaching links the sound to its picture', () => {
    const { ed } = setup();
    expect(clip(ed, 'sb')).toMatchObject({ linkedTo: 'b', start: 60, in: 0, out: 60 });
    inSync(ed);
  });

  it('Make room (trim the start, move back, crossfade: one batch) trims and moves the sounds too', () => {
    const { ed, run, video } = setup();
    const v0 = ed.version;
    run({
      type: 'batch',
      label: 'Made room for a crossfade',
      commands: [
        { type: 'trimClip', clipId: 'b', edge: 'start', delta: 15 },
        { type: 'moveClips', moves: [{ clipId: 'b', trackId: video, start: 60 }, { clipId: 'c', trackId: video, start: 105 }] },
        { type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 15 },
      ],
    });
    expect(ed.version).toBe(v0 + 1);
    expect(timing(clip(ed, 'sb'))).toMatchObject({ start: 60, in: 15, out: 60 });
    expect(clip(ed, 'sc')!.start).toBe(105);
    inSync(ed);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timing(clip(ed, 'sb'))).toMatchObject({ start: 60, in: 0, out: 60 });
    expect(clip(ed, 'sc')!.start).toBe(120);
  });

  it('moves: a picture moved alone takes its sound; moving both together moves each once', () => {
    const { ed, run, video, audio } = setup();
    run({ type: 'moveClips', moves: [{ clipId: 'c', trackId: video, start: 200 }] });
    expect(clip(ed, 'sc')!.start).toBe(200);
    run({ type: 'moveClip', clipId: 'c', trackId: video, start: 180 });
    expect(clip(ed, 'sc')!.start).toBe(180);
    run({ type: 'moveClips', moves: [{ clipId: 'c', trackId: video, start: 240 }, { clipId: 'sc', trackId: audio, start: 240 }] });
    expect(clip(ed, 'sc')!.start).toBe(240);
    inSync(ed);
    // Moving the sound alone is your choice: the picture stays.
    run({ type: 'moveClip', clipId: 'sc', trackId: audio, start: 300 });
    expect(clip(ed, 'c')!.start).toBe(240);
  });

  it('ripple delete: the picture takes its sound, and the later sounds move with their pictures', () => {
    const { ed, run } = setup();
    run({ type: 'rippleDelete', clipIds: ['b'] });
    expect(clip(ed, 'sb')).toBeUndefined();
    expect(clip(ed, 'c')!.start).toBe(60);
    expect(clip(ed, 'sc')!.start).toBe(60);
    inSync(ed);
    // A plain delete keeps the sound (detach, then delete the picture, to keep only the sound).
    run({ type: 'deleteClip', clipId: 'a' });
    expect(clip(ed, 'sa')).toMatchObject({ start: 0 });
    expect(clip(ed, 'sa')!.linkedTo).toBeUndefined();
  });

  it('speed with ripple: the sound takes the speed, the later sounds move; reset puts all of it back', () => {
    const { ed, run } = setup();
    run({ type: 'setClipSpeed', clipId: 'a', speed: 2, ripple: true });
    expect(timing(clip(ed, 'sa'))).toMatchObject({ start: 0, length: 30, speed: 2 });
    expect(clip(ed, 'sb')!.start).toBe(30);
    expect(clip(ed, 'sc')!.start).toBe(90);
    inSync(ed);
    run({ type: 'resetClipEdit', clipId: 'a', edit: 'speed' });
    expect([clip(ed, 'sa')!.length, clip(ed, 'sb')!.start, clip(ed, 'sc')!.start]).toEqual([undefined, 60, 120]);
    inSync(ed);
  });

  it('trims, slips, closing gaps, split and freeze keep the sound in sync', () => {
    const { ed, run, video } = setup();
    run({ type: 'trimClip', clipId: 'c', edge: 'end', delta: -10 });
    run({ type: 'slipClip', clipId: 'a', delta: -10 });
    inSync(ed);
    run({ type: 'moveClip', clipId: 'c', trackId: video, start: 200 });
    run({ type: 'closeGaps', trackId: video });
    expect(clip(ed, 'sc')!.start).toBe(120);
    inSync(ed);
    run({ type: 'splitClip', clipId: 'b', at: 80, newClipId: 'b2' });
    expect(clip(ed, 'b2-sound')).toMatchObject({ linkedTo: 'b2', start: 80 });
    inSync(ed);
    // The right half moves alone: its own sound goes with it.
    run({ type: 'moveClip', clipId: 'b2', trackId: video, start: 400 });
    expect(clip(ed, 'b2-sound')!.start).toBe(400);
    expect(clip(ed, 'sb')!.start).toBe(60);
    run({ type: 'freezeFrame', clipId: 'a', at: 30, length: 20, holdClipId: 'h', restClipId: 'r' });
    expect(clip(ed, 'r')!.start).toBe(50);
    expect(clip(ed, 'r-sound')!.start).toBe(50); // silence under the still
    expect(clip(ed, 'sb')!.start).toBe(80);
    inSync(ed);
  });

  it('a move that would push a sound onto another clip is refused and says why', () => {
    const { ed, run, video, audio } = setup();
    run({ type: 'moveClip', clipId: 'sc', trackId: audio, start: 300 }); // the sound alone, out of the way
    run({ type: 'addClip', clip: { id: 'music', trackId: audio, mediaId: 'm', start: 400, in: 0, out: 60 } });
    expect(() => run({ type: 'moveClip', clipId: 'c', trackId: video, start: 220 })).toThrow(/separate audio of .* would overlap/);
    expect(clip(ed, 'c')!.start).toBe(120);
  });

  it('a project file keeps the link (and refuses a bad one)', () => {
    const { ed } = setup();
    const again = new Editor(JSON.parse(JSON.stringify(ed.toFile())));
    expect(again.doc.clips.find((c) => c.id === 'sb')!.linkedTo).toBe('b');
    const bad = JSON.parse(JSON.stringify(ed.toFile()));
    bad.doc ? (bad.doc.clips[3].linkedTo = 'no spaces allowed') : (bad.clips[3].linkedTo = 'no spaces allowed');
    expect(() => new Editor(bad)).toThrow(/linkedTo/);
  });
});

/** In sync: every linked sound plays the source frames its picture shows at the same time (within a frame of rounding). */
function syncProblems(ed: Editor): string[] {
  const bad: string[] = [];
  for (const s of ed.doc.clips.filter((c) => c.linkedTo)) {
    const p = clip(ed, s.linkedTo!);
    if (!p) {
      bad.push(`${s.id}: its picture ${s.linkedTo} is gone`);
      continue;
    }
    const off = linkOffset(s, p);
    if (off === null) continue; // held or reversed picture
    // Both ends: where the sound starts and ends against where the picture shows those source frames
    // (integer frames at other speeds round each piece by up to a frame).
    const endOff = s.start + clipLength(s) - (p.start + (s.out - p.in) / clipSpeed(p));
    if (Math.abs(off) > 1) bad.push(`${s.id}: starts ${off.toFixed(2)} frames off ${p.id}`);
    if (Math.abs(endOff) > 1.5) bad.push(`${s.id}: ends ${endOff.toFixed(2)} frames off ${p.id} (speed ${clipSpeed(s)} vs ${clipSpeed(p)})`);
  }
  return bad;
}
/** Valid: the project file round-trips, no empty clips, no overlaps on a track. */
function validProblems(ed: Editor): string[] {
  const bad: string[] = [];
  try {
    validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));
  } catch (e) {
    bad.push((e as Error).message);
  }
  for (const c of ed.doc.clips) if (clipLength(c) < 1 || c.out <= c.in) bad.push(`${c.id} is empty`);
  for (const a of ed.doc.clips)
    for (const b of ed.doc.clips)
      if (a.id < b.id && a.trackId === b.trackId && a.start < b.start + clipLength(b) && b.start < a.start + clipLength(a)) bad.push(`${a.id} overlaps ${b.id}`);
  return bad;
}

describe('the linked-sound rule as one mapping', () => {
  it('split all with a picture and its sound under the playhead works in either order, in a batch, and leaves one sound per half', () => {
    for (const order of ['picture first', 'sound first']) {
      const { ed, run } = setup();
      const cmds: CommandBody[] = [
        { type: 'splitClip', clipId: 'b', at: 90, newClipId: 'b2' },
        { type: 'splitClip', clipId: 'sb', at: 90, newClipId: 'sb2' },
      ];
      if (order === 'sound first') cmds.reverse();
      run({ type: 'batch', label: 'Split 2 clips', commands: cmds });
      expect(clip(ed, 'sb2'), order).toMatchObject({ start: 90, in: 30, out: 60, linkedTo: 'b2' });
      expect(clip(ed, 'sb'), order).toMatchObject({ start: 60, in: 0, out: 30, linkedTo: 'b' });
      expect(ed.doc.clips.filter((c) => c.linkedTo === 'b' || c.linkedTo === 'b2'), order).toHaveLength(2);
      expect(syncProblems(ed), order).toEqual([]);
      expect(validProblems(ed), order).toEqual([]);
    }
  });

  it('an agent script that splits the picture, then its sound, gets both halves of each', async () => {
    const { ed } = setup();
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } } as never, { kind: 'agent', name: 'Claude', session: 't' } as Author, null);
    const [, pr] = (await s.call('split', ['b', 90])) as { id: string }[];
    const [sl, sr] = (await s.call('split', ['sb', 90])) as { id: string; start: number; linkedTo?: string }[];
    expect(sl.id).toBe('sb');
    expect(sr).toMatchObject({ start: 90, linkedTo: pr.id });
    const c = s.finish('split')!;
    ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
    expect(syncProblems(ed)).toEqual([]);
  });

  it('the sound split alone first, then the picture at the same frame: each piece goes with its half', () => {
    const { ed, run } = setup();
    run({ type: 'splitClip', clipId: 'sb', at: 90, newClipId: 'sb2' });
    run({ type: 'splitClip', clipId: 'b', at: 90, newClipId: 'b2' });
    expect([clip(ed, 'sb')!.linkedTo, clip(ed, 'sb2')!.linkedTo]).toEqual(['b', 'b2']);
    expect(syncProblems(ed)).toEqual([]);
  });

  it('pieces wholly after a split or freeze move as a unit, end-trims never empty a piece', () => {
    {
      const { ed, run, video } = setup();
      run({ type: 'trimClip', clipId: 'sb', edge: 'start', delta: 30 }); // sb 90-120 [30-60]
      run({ type: 'splitClip', clipId: 'b', at: 75, newClipId: 'b2' });
      expect(clip(ed, 'sb')).toMatchObject({ start: 90, in: 30, out: 60, linkedTo: 'b2' });
      run({ type: 'moveClip', clipId: 'b2', trackId: video, start: 400 });
      expect(clip(ed, 'sb')!.start).toBe(415);
      expect(syncProblems(ed)).toEqual([]);
    }
    {
      const { ed, run } = setup();
      run({ type: 'trimClip', clipId: 'sb', edge: 'start', delta: 30 });
      run({ type: 'freezeFrame', clipId: 'b', at: 70, length: 10, holdClipId: 'h', restClipId: 'r' });
      expect(clip(ed, 'sb')).toMatchObject({ start: 100, in: 30, out: 60, linkedTo: 'r' });
      expect(syncProblems(ed)).toEqual([]);
      expect(validProblems(ed)).toEqual([]);
    }
    {
      const { ed, run } = setup();
      run({ type: 'trimClip', clipId: 'sb', edge: 'start', delta: 30 }); // sb 90-120 [30-60]
      run({ type: 'trimClip', clipId: 'b', edge: 'end', delta: -40 }); // b 60-80 [0-20]: the piece is past it
      expect(clip(ed, 'sb')).toMatchObject({ start: 90, in: 30, out: 60 });
      expect(syncProblems(ed)).toEqual([]);
      run({ type: 'trimClip', clipId: 'b', edge: 'end', delta: 20 }); // back to [0-40]: the piece is unchanged
      expect(clip(ed, 'sb')).toMatchObject({ start: 90, in: 30, out: 60 });
    }
  });

  it('a start trim keeps each piece at its own source frames; edges that lined up follow', () => {
    {
      const { ed, run, video } = setup();
      run({ type: 'splitClip', clipId: 'sb', at: 90, newClipId: 'sb2' });
      run({ type: 'moveClip', clipId: 'b', trackId: video, start: 300 });
      run({ type: 'trimClip', clipId: 'b', edge: 'start', delta: 10 });
      run({ type: 'trimClip', clipId: 'b', edge: 'end', delta: -10 });
      expect(clip(ed, 'sb')).toMatchObject({ start: 310, in: 10, out: 30 });
      expect(clip(ed, 'sb2')).toMatchObject({ start: 330, in: 30, out: 50 });
      expect(syncProblems(ed)).toEqual([]);
    }
    {
      const { ed, run } = setup();
      run({ type: 'trimClip', clipId: 'sb', edge: 'start', delta: 30 }); // sb 90-120 [30-60]
      run({ type: 'trimClip', clipId: 'b', edge: 'start', delta: 10 }); // b 70-120 [10-60]
      expect(clip(ed, 'sb')).toMatchObject({ start: 90, in: 30, out: 60 });
      expect(syncProblems(ed)).toEqual([]);
    }
  });

  it('a ripple delete or gap close on the audio track that would pull linked sounds away is refused, naming the picture', () => {
    const { ed, run, video, audio } = setup();
    const all = ['a', 'b', 'c'];
    run({ type: 'moveClips', moves: all.flatMap((id, i) => [{ clipId: id, trackId: video, start: 60 + i * 60 }, { clipId: `s${id}`, trackId: audio, start: 60 + i * 60 }]) });
    run({ type: 'addClip', clip: { id: 'music', trackId: audio, mediaId: 'm', start: 0, in: 0, out: 60 } });
    expect(() => run({ type: 'rippleDelete', clipIds: ['music'] })).toThrow(/^A ripple delete on "Audio" would pull the separate audio of "m\.mp4" away from its picture/);
    run({ type: 'deleteClip', clipId: 'music' });
    // Nothing was left on any track at 0-60, so that void closed: pictures and sounds moved together.
    expect(clip(ed, 'a')!.start).toBe(0);
    expect(syncProblems(ed)).toEqual([]);
    // A gap on the audio track only (the sound trimmed alone): closing it would pull the sound away.
    run({ type: 'trimClip', clipId: 'sa', edge: 'start', delta: 10 });
    expect(() => run({ type: 'closeGaps', trackId: audio })).toThrow(/Closing the gaps on "Audio" would pull/);
    // Closing the gaps on the video track moves the pictures, and their sounds follow.
    run({ type: 'moveClips', moves: [{ clipId: 'c', trackId: video, start: 150 }, { clipId: 'b', trackId: video, start: 90 }, { clipId: 'a', trackId: video, start: 30 }] });
    run({ type: 'closeGaps', trackId: video });
    expect(clip(ed, 'sa')!.start).toBe(10);
    expect(syncProblems(ed)).toEqual([]);
    run({ type: 'trimClip', clipId: 'sa', edge: 'start', delta: -10 });
    // Ripple-deleting a picture and its sound together keeps the rest in sync.
    run({ type: 'rippleDelete', clipIds: ['a', 'sa'] });
    expect(syncProblems(ed)).toEqual([]);
  });

  it('Replace: the picture plays the new file\'s sound, the old sound stays unlinked, and History says so', () => {
    const { ed, run } = setup();
    run({ type: 'replaceClipMedia', clipId: 'b', mediaId: 'm' });
    expect(clip(ed, 'b')!.audioDetached).toBeUndefined();
    expect(clip(ed, 'sb')!.linkedTo).toBeUndefined();
    expect(ed.history.at(-1)!.summary).toMatch(/It plays the new file's audio; the old separate audio stays on "Audio", no longer linked/);
  });

  it('property: random splits, trims, slips, speed, moves, freezes and ripples keep every linked sound in sync and the project valid', () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    let ok = 0;
    let refused = 0;
    for (let round = 0; round < 300; round += 1) {
      const { ed, run, video, audio } = setup();
      // Give each round a few gaps and pieces: the sound split or trimmed alone sometimes.
      if (rnd() < 0.5) run({ type: 'splitClip', clipId: 'sb', at: 75 + Math.floor(rnd() * 30), newClipId: `sbx${round}` });
      if (rnd() < 0.5) run({ type: 'trimClip', clipId: 'sa', edge: 'start', delta: 5 + Math.floor(rnd() * 20) });
      let n = 0;
      for (let step = 0; step < 25; step += 1) {
        const pictures = ed.doc.clips.filter((c) => c.trackId === video);
        const p = pick(pictures);
        const len = clipLength(p);
        const inside = p.start + 1 + Math.floor(rnd() * Math.max(1, len - 1));
        const kind = pick(['split', 'trimStart', 'trimEnd', 'slip', 'speed', 'move', 'freeze', 'ripple', 'closeGaps', 'speedReset'] as const);
        const body: CommandBody =
          kind === 'split'
            ? { type: 'splitClip', clipId: p.id, at: inside, newClipId: `p${round}x${(n += 1)}` }
            : kind === 'trimStart'
              ? { type: 'trimClip', clipId: p.id, edge: 'start', delta: pick([-10, -3, 2, 7, 15]) }
              : kind === 'trimEnd'
                ? { type: 'trimClip', clipId: p.id, edge: 'end', delta: pick([-12, -4, 3, 9]) }
                : kind === 'slip'
                  ? { type: 'slipClip', clipId: p.id, delta: pick([-9, -2, 4, 11]) }
                  : kind === 'speed'
                    ? { type: 'setClipSpeed', clipId: p.id, speed: pick([0.5, 0.75, 1.5, 2, 3]), ripple: rnd() < 0.6 }
                    : kind === 'speedReset'
                      ? { type: 'resetClipEdit', clipId: p.id, edit: 'speed' }
                      : kind === 'move'
                        ? { type: 'moveClip', clipId: p.id, trackId: video, start: Math.max(0, p.start + pick([-40, -7, 13, 90, 400])) }
                        : kind === 'freeze'
                          ? { type: 'freezeFrame', clipId: p.id, at: inside - 1, length: pick([5, 20]), holdClipId: `h${round}x${(n += 1)}`, restClipId: `r${round}x${(n += 1)}` }
                          : kind === 'ripple'
                            ? { type: 'rippleDelete', clipIds: [p.id] }
                            : { type: 'closeGaps', trackId: video };
        try {
          run(body);
          ok += 1;
        } catch {
          refused += 1;
          continue;
        }
        expect(syncProblems(ed), `round ${round} step ${step}: ${JSON.stringify(body)}`).toEqual([]);
        expect(validProblems(ed), `round ${round} step ${step}: ${JSON.stringify(body)}`).toEqual([]);
        if (ed.doc.clips.filter((c) => c.trackId === video).length === 0) break;
      }
      void audio;
    }
    // Most random edits go through (refusals are overlaps, source limits and the like).
    expect(ok).toBeGreaterThan(refused);
  }, 30_000);
});
