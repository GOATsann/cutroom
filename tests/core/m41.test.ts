import { describe, expect, it } from 'vitest';
import {
  Editor,
  applyCommand,
  clipEnd,
  clipLength,
  clipProblem,
  convertFrames,
  linkOffset,
  validateProjectFile,
  type Author,
  type Clip,
  type CommandBody,
  type Doc,
  type MediaItem,
} from '../../src/core';
import { ScriptSession } from '../../src/api/session';
import { sliceDoc } from '../../src/agent/preview';

/**
 * Feedback after the first real edit, core rules:
 * size and frame rate at any time, and a delete closes the void it leaves.
 */

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's' };

function media(id: string, sec: number, kind: 'video' | 'audio' = 'video'): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind, probe: { durationSec: sec, hasVideo: kind === 'video', hasAudio: true, width: 1920, height: 1080, fps: 30 }, proxy: null };
}

function rng(seed: number) {
  let s = seed;
  const next = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] };
}

function editor(fps = 30) {
  const ed = new Editor();
  const run = (body: CommandBody, author: Author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1920, height: 1080, fps } });
  for (const m of [media('m', 20), media('n', 9.5), media('song', 12, 'audio')]) run({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  return { ed, run, video, audio, captions };
}

/** A random project: clips with splits, speeds, reverses, freezes, separate sound, fades, transitions, part edits and comments. */
function randomProject(seed: number, fps = 30) {
  const r = rng(seed);
  const { ed, run, video, audio, captions } = editor(fps);
  let n = 0;
  const id = (p: string) => `${p}${(n += 1)}`;
  const tryRun = (body: CommandBody) => {
    try {
      run(body);
      return true;
    } catch {
      return false;
    }
  };
  let at = r.int(0, 20);
  for (let i = 0; i < r.int(2, 5); i += 1) {
    const m = r.pick(['m', 'n']);
    const max = m === 'm' ? 20 * fps : Math.floor(9.5 * fps);
    const inF = r.int(0, Math.floor(max / 2));
    const out = Math.min(max, inF + r.int(12, Math.floor(max / 2)));
    const cid = id('v');
    tryRun({ type: 'addClip', clip: { id: cid, trackId: video, mediaId: m, start: at, in: inF, out } });
    at += out - inF + (r.next() < 0.4 ? r.int(1, 25) : 0);
  }
  tryRun({ type: 'addClip', clip: { id: id('music'), trackId: audio, mediaId: 'song', start: r.int(0, 60), in: r.int(0, 30), out: r.int(60, 300) } });
  tryRun({ type: 'addClip', clip: { id: id('cap'), trackId: captions, mediaId: null, text: 'Hi', start: r.int(0, 90), in: 0, out: r.int(1, 60) } });
  for (let step = 0; step < 14; step += 1) {
    const pictures = ed.doc.clips.filter((c) => c.trackId === video);
    if (!pictures.length) break;
    const c = r.pick(pictures);
    const inside = c.start + r.int(1, Math.max(1, clipLength(c) - 1));
    const op = r.int(0, 11);
    if (op === 0) tryRun({ type: 'splitClip', clipId: c.id, at: inside, newClipId: id('s') });
    else if (op === 1) tryRun({ type: 'setClipSpeed', clipId: c.id, speed: r.pick([0.5, 1.5, 2, 0.75, 3]), ripple: true });
    else if (op === 2) tryRun({ type: 'reverseClip', clipId: c.id, reverse: !c.reverse });
    else if (op === 3) tryRun({ type: 'freezeFrame', clipId: c.id, at: inside, length: r.int(5, 40), holdClipId: id('h'), restClipId: id('r') });
    else if (op === 4) {
      // Separate sound onto a free audio track (a new one when needed).
      const t = id('a');
      tryRun({ type: 'batch', label: 'sep', commands: [{ type: 'addTrack', track: { id: t, name: t, kind: 'audio' } }, { type: 'detachAudio', clipId: c.id, newClipId: id('snd'), trackId: t }] });
    } else if (op === 5) tryRun({ type: 'setClipAudio', clipId: c.id, fadeIn: r.int(0, 10), fadeOut: r.int(0, 10) });
    else if (op === 6) tryRun({ type: 'setClipTransition', clipId: c.id, edge: r.pick(['in', 'out'] as const), kind: 'fadeBlack', length: r.int(2, 12) });
    else if (op === 7) tryRun({ type: 'setClipTransition', clipId: c.id, edge: 'in', kind: 'crossfade', length: r.int(3, 15) });
    else if (op === 8) tryRun({ type: 'setRangeEdit', id: id('p'), edit: r.pick(['look', 'opacity'] as const), value: { filter: 'vivid', opacity: 0.5 }, parts: [{ clipId: c.id, start: c.start + 1, end: inside + 1 }] });
    else if (op === 9) tryRun({ type: 'addComment', comment: { id: id('k'), clipId: c.id, at: Math.min(c.out - 1, c.in + r.int(0, 5)), ...(r.next() < 0.5 ? { end: c.out } : {}), text: 'note' } });
    else if (op === 10) tryRun({ type: 'trimClip', clipId: c.id, edge: r.pick(['start', 'end'] as const), delta: r.int(1, 6) });
    else tryRun({ type: 'slipClip', clipId: c.id, delta: r.int(-5, 5) || 1 });
  }
  return { ed, run, video, audio };
}

/** Everything about a clip's time (what a conversion changes). */
const timing = (d: Doc) => ({
  clips: d.clips.map((c) => ({ id: c.id, start: c.start, in: c.in, out: c.out, length: c.length, speedShift: c.speedShift, fadeIn: c.fadeIn, fadeOut: c.fadeOut, tin: c.transitionIn?.length, tout: c.transitionOut?.length, parts: c.rangeEdits?.map((p) => [p.from, p.to]) })),
  comments: d.comments.map((c) => [c.at, c.end]),
  archived: d.archivedComments.map((a) => [a.comment.at, a.comment.end, a.timelineAt]),
});

/** What is wrong with a project: the file check (overlaps, sizes, transitions, comments) and every clip's rules. */
function problems(ed: Editor): string[] {
  const out: string[] = [];
  try {
    validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));
  } catch (e) {
    out.push((e as Error).message);
  }
  for (const c of ed.doc.clips) {
    const p = clipProblem(c, ed.doc.tracks.find((t) => t.id === c.trackId), c.mediaId ? ed.doc.media.find((m) => m.id === c.mediaId) : null, ed.doc.settings.fps);
    if (p) out.push(`${c.id} ${p}`);
  }
  return out;
}

/** Linked sounds against their pictures: the offset (in seconds) at each end. */
function offsets(d: Doc): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of d.clips.filter((c) => c.linkedTo)) {
    const p = d.clips.find((c) => c.id === s.linkedTo);
    const o = p ? linkOffset(s, p) : null;
    if (o !== null) out.set(s.id, o / d.settings.fps);
  }
  return out;
}

describe('the frame rate can change at any time', () => {
  it('converts every kind of time to the nearest frame, as one undo step, with a plain History line', () => {
    const { ed, run, video, audio } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 15, out: 105 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 90, in: 200, out: 290 } });
    run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 15 });
    run({ type: 'setClipAudio', clipId: 'a', fadeIn: 9 });
    run({ type: 'detachAudio', clipId: 'a', newClipId: 'sa', trackId: audio });
    run({ type: 'setRangeEdit', id: 'p1', edit: 'look', value: { filter: 'vivid' }, parts: [{ clipId: 'b', start: 100, end: 130 }] });
    run({ type: 'addComment', comment: { id: 'k', clipId: 'b', at: 215, end: 245, text: 'here' } });
    run({ type: 'setSettings', settings: { fps: 60 } });
    const c = (id: string) => ed.doc.clips.find((x) => x.id === id)!;
    expect(c('a')).toMatchObject({ start: 0, in: 30, out: 210 });
    expect(c('sa')).toMatchObject({ start: 0, in: 30, out: 210, fadeIn: 18 });
    expect(c('b')).toMatchObject({ start: 180, transitionIn: { kind: 'crossfade', length: 30 } });
    expect(c('b').rangeEdits![0]).toMatchObject({ from: c('b').in + 20, to: c('b').in + 80 });
    expect(ed.doc.comments[0]).toMatchObject({ at: 430, end: 490 });
    expect(ed.history.at(-1)!.summary).toBe('Changed the frame rate to 60 fps');
    // One undo step back to 30 fps and the old times.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.settings.fps).toBe(30);
    expect(c('b').start).toBe(90);
  });

  it('refuses a clip that would be shorter than one frame, and says which and how to fix it', () => {
    const { ed, run, video } = editor(60);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 10, in: 0, out: 1 } });
    expect(() => run({ type: 'setSettings', settings: { fps: 24 } })).toThrow(/Clip "m\.mp4" at 00:00:00:10 is shorter than one frame at 24 fps\. Make it longer or delete it, then change the frame rate\./);
    expect(ed.doc.settings.fps).toBe(60);
  });

  it('property: random projects at every pair of rates stay valid, never overlap, keep linked sound in sync, and round trips are stable', () => {
    const pairs: [number, number][] = [[30, 24], [24, 30], [30, 60], [60, 30], [25, 30], [30, 25], [60, 24], [24, 60], [30, 59.94], [29.97, 30], [50, 25]];
    let converted = 0;
    for (let seed = 1; seed <= 160; seed += 1) {
      const [a, b] = pairs[seed % pairs.length];
      const { ed, run } = randomProject(seed * 7919, a);
      const d0 = ed.doc;
      const before = offsets(d0);
      const sameAsPicture = new Set(d0.clips.filter((s) => s.linkedTo && (() => {
        const p = d0.clips.find((x) => x.id === s.linkedTo);
        // (A reversed picture's sound plays forwards: it only follows the picture's moves.)
        return p && !p.reverse && p.start === s.start && p.in === s.in && p.out === s.out && p.length === s.length;
      })()).map((s) => s.id));
      try {
        run({ type: 'setSettings', settings: { fps: b } });
      } catch (e) {
        // Only a clip too short for the new rate may refuse it.
        expect((e as Error).message, `seed ${seed}`).toMatch(/shorter than one frame|too short to keep its speed/);
        continue;
      }
      converted += 1;
      expect(problems(ed), `seed ${seed} ${a}->${b}`).toEqual([]);
      // Linked sound: one that was exactly its picture's timing still is; any other stays within a frame.
      for (const s of ed.doc.clips.filter((c) => c.linkedTo)) {
        const p = ed.doc.clips.find((c) => c.id === s.linkedTo)!;
        if (sameAsPicture.has(s.id)) expect({ start: s.start, in: s.in, out: s.out, length: s.length }, `seed ${seed} ${s.id}`).toEqual({ start: p.start, in: p.in, out: p.out, length: p.length });
        const o = offsets(ed.doc).get(s.id);
        if (o !== undefined && before.has(s.id)) expect(Math.abs(o - before.get(s.id)!), `seed ${seed} ${s.id}`).toBeLessThanOrEqual(1.5 / Math.min(a, b));
      }
      // Clips that touched still touch; the order on every track is kept.
      for (const t of ed.doc.tracks) {
        const was = d0.clips.filter((c) => c.trackId === t.id).sort((x, y) => x.start - y.start);
        const now = was.map((c) => ed.doc.clips.find((x) => x.id === c.id)!);
        for (let i = 1; i < was.length; i += 1) {
          expect(now[i].start, `seed ${seed} order`).toBeGreaterThanOrEqual(clipEnd(now[i - 1]));
          if (was[i].start === clipEnd(was[i - 1])) expect(now[i].start, `seed ${seed} touch`).toBe(clipEnd(now[i - 1]));
        }
      }
      const d1 = timing(ed.doc);
      // Back and forth again: up then down is exact; down, up and down again is what the first conversion gave.
      run({ type: 'setSettings', settings: { fps: a } });
      expect(problems(ed), `seed ${seed} back`).toEqual([]);
      // Up and back down is exact for clips at normal speed and freeze frames (a clip at another speed
      // has its footage sized from the speed, so it can come back a frame different; see the next check).
      const plain = (d: Doc) => timing(d).clips.filter((c) => { const x = d.clips.find((y) => y.id === c.id)!; return x.length === undefined || x.hold; });
      if (b > a && Number.isInteger(a) && Number.isInteger(b)) expect(plain(ed.doc), `seed ${seed} ${a}->${b}->${a}`).toEqual(plain(d0));
      run({ type: 'setSettings', settings: { fps: b } });
      expect(timing(ed.doc), `seed ${seed} ${a}->${b}->${a}->${b}`).toEqual(d1);
    }
    expect(converted).toBeGreaterThan(120);
  });

  it('a new size re-fits the pictures and scales moved positions; agents get setSettings with the view moved to the new rate', async () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 90 } });
    run({ type: 'setClipFrame', clipId: 'a', transform: { x: 192, y: -108, scale: 1.5, rotation: 0 }, fit: 'fill' });
    run({ type: 'setSettings', settings: { width: 1080, height: 1920 } });
    expect(ed.doc.clips[0]).toMatchObject({ fit: 'fill', transform: { x: 108, y: -192, scale: 1.5 } });
    expect(ed.history.at(-1)!.summary).toBe('Changed the project size to 1080×1920');
    const s = new ScriptSession(ed.toFile(), { playhead: 45, selection: [], marks: { in: 30, out: 60 } }, AGENT, null);
    expect(await s.call('setSettings', [{ fps: 60, width: 1080, height: 1350 }])).toMatchObject({ fps: 60, width: 1080, height: 1350 });
    expect(await s.call('view.get', [])).toMatchObject({ playhead: 90, marks: { in: 60, out: 120 } });
    await expect(s.call('setSettings', [{ fps: 0 }])).rejects.toThrow(/fps must be a number from 1 to 240/);
    await expect(s.call('setSettings', [{}])).rejects.toThrow(/Give width, height, fps or madeFor/);
    const c = s.finish('Made it 4:5 at 60 fps')!;
    ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
    expect(ed.doc.settings).toMatchObject({ fps: 60, width: 1080, height: 1350 });
    expect(ed.doc.clips[0]).toMatchObject({ start: 0, out: 180 });
    expect(ed.history.at(-1)!.summary).toBe('Made it 4:5 at 60 fps');
    // convertFrames is exact for whole multiples and rounds to the nearest frame otherwise.
    expect([convertFrames(45, 30, 60), convertFrames(7, 30, 24), convertFrames(5, 24, 30)]).toEqual([90, 6, 6]);
  });
});

/** Time spans empty on every track that something comes after (voids). */
function voids(d: Doc): [number, number][] {
  const spans = d.clips.map((c) => [c.start, clipEnd(c)] as [number, number]).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  let at = 0;
  for (const [a, b] of spans) {
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
  }
  return out;
}

describe('a delete closes the void it leaves', () => {
  it('split, delete the first part: the rest starts at 0; one undo step; the History line says so', () => {
    const { ed, run, video, audio } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 300 } });
    run({ type: 'detachAudio', clipId: 'a', newClipId: 'sa', trackId: audio });
    run({ type: 'splitClip', clipId: 'a', at: 90, newClipId: 'b' });
    const v = ed.version;
    run({ type: 'deleteClip', clipId: 'a' });
    // The picture went, its sound stays (unlinked, plain delete): no void, nothing moves.
    expect(ed.doc.clips.find((c) => c.id === 'b')!.start).toBe(90);
    run({ type: 'deleteClip', clipId: 'sa' });
    expect(ed.doc.clips.find((c) => c.id === 'b')!.start).toBe(0);
    expect(ed.doc.clips.find((c) => c.id === 'b-sound')!.start).toBe(0);
    expect(ed.history.at(-1)!.summary).toBe('Deleted "m.mp4". Closed an empty gap (3 s)');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 'b')!.start).toBe(90);
    expect(ed.version).toBe(v + 3);
  });

  it('a gap where any track still has something stays; a void that was already empty before stays; a void between a picture and its moved sound stays', () => {
    const { ed, run, video, audio, captions } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 60, in: 60, out: 120 } });
    run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 150, in: 200, out: 260 } }); // 120-150 left empty on purpose
    run({ type: 'addClip', clip: { id: 'k', trackId: captions, mediaId: null, text: 'Hi', start: 70, in: 0, out: 20 } });
    run({ type: 'deleteClip', clipId: 'b' });
    // 60-70 and 90-120 are empty on every track now; 70-90 has the caption. 120-150 was already empty
    // but touches 90-120, so that whole void closes: c moves left by 10 + 60.
    expect(ed.doc.clips.map((x) => [x.id, x.start])).toEqual([['a', 0], ['c', 80], ['k', 60]]);
    // A void the delete did not make stays (deleting the caption leaves c's own gap... none here).
    run({ type: 'addClip', clip: { id: 'd', trackId: video, mediaId: 'n', start: 200, in: 0, out: 30 } }); // 140-200 empty on purpose
    run({ type: 'addClip', clip: { id: 'e', trackId: captions, mediaId: null, text: 'x', start: 10, in: 0, out: 5 } });
    run({ type: 'deleteClip', clipId: 'e' });
    expect(ed.doc.clips.find((x) => x.id === 'd')!.start).toBe(200);
    // A sound moved away from its picture: the void between them stays (closing it would pull them apart).
    run({ type: 'detachAudio', clipId: 'd', newClipId: 'sd', trackId: audio });
    run({ type: 'moveClip', clipId: 'sd', trackId: audio, start: 260 });
    run({ type: 'addClip', clip: { id: 'f', trackId: captions, mediaId: null, text: 'y', start: 235, in: 0, out: 10 } });
    run({ type: 'deleteClip', clipId: 'f' });
    expect(ed.doc.clips.find((x) => x.id === 'sd')!.start).toBe(260);
    expect(ed.doc.clips.find((x) => x.id === 'd')!.start).toBe(200);
  });

  it('agents get the same rule, and their change line says it', async () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 60, in: 60, out: 120 } });
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, null);
    await s.call('remove', ['a']);
    expect(((await s.call('clip', ['b'])) as { start: number }).start).toBe(0);
    const c = s.finish()!;
    expect(c.changes).toEqual(['Deleted "m.mp4". Closed an empty gap (2 s)']);
  });

  it('render_preview slices are not moved by the rule (clips outside the range are left out, not deleted)', () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: 90, in: 100, out: 160 } });
    const { doc } = sliceDoc(ed.toFile(), 70, 120);
    // b is 20 frames into the slice (90 - 70), its first 30 frames.
    expect(doc.clips.map((c) => [c.id, c.start, c.in, c.out])).toEqual([['b', 20, 100, 130]]);
  });

  it('property: random deletes keep the project valid, no overlaps, linked sound in sync, part edits on their footage, and leave no new void', () => {
    let deletes = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const r = rng(seed * 104729);
      const { ed, run } = randomProject(seed * 31, 30);
      expect(problems(ed), `seed ${seed} start`).toEqual([]);
      for (let step = 0; step < 6 && ed.doc.clips.length > 1; step += 1) {
        const before = ed.doc;
        const pick = r.pick(before.clips);
        const ripple = r.next() < 0.4;
        const body: CommandBody = ripple ? { type: 'rippleDelete', clipIds: [pick.id] } : { type: 'deleteClip', clipId: pick.id };
        try {
          run(body);
        } catch {
          continue; // a ripple that would pull a separate sound away is refused, as before
        }
        deletes += 1;
        const after = ed.doc;
        expect(problems(ed), `seed ${seed}`).toEqual([]);
        // Linked sound keeps its offset to its picture.
        const o0 = offsets(before);
        for (const [id, o] of offsets(after)) if (o0.has(id)) expect(Math.abs(o - o0.get(id)!), `seed ${seed} ${id}`).toBeLessThan(1e-6);
        // Part edits stay on the footage they were put on (source frames unchanged on every clip that stays).
        for (const c of after.clips) {
          const was = before.clips.find((x) => x.id === c.id);
          if (was) expect(c.rangeEdits?.map((p) => [p.id, p.from, p.to]), `seed ${seed} ${c.id}`).toEqual(was.rangeEdits?.map((p) => [p.id, p.from, p.to]));
        }
        // No void is left that was not wholly empty before (at the same times) or that lies between a picture and its sound.
        const wasBusy = (a: number, b: number) => before.clips.some((c) => c.start < b && a < clipEnd(c));
        const linked = (a: number, b: number) =>
          after.clips.some((s) => {
            const p = s.linkedTo ? after.clips.find((x) => x.id === s.linkedTo) : undefined;
            return p && ((clipEnd(s) <= a && p.start >= b) || (clipEnd(p) <= a && s.start >= b));
          });
        for (const [a, b] of voids(after)) {
          if (ripple) continue;
          // The void as it was before the delete: clips after it moved by the same amount as clips before it.
          const next = after.clips.find((c) => c.start === b);
          const was = next && before.clips.find((c) => c.id === next.id);
          const s = was ? was.start - next!.start : 0;
          expect(wasBusy(a + s, b + s) && !linked(a, b), `seed ${seed} void ${a}-${b}`).toBe(false);
        }
        // Every track keeps its order; moved clips all moved by the same amount past each void (sync).
        const moved = after.clips.map((c) => (before.clips.find((x) => x.id === c.id)?.start ?? c.start) - c.start);
        expect(moved.every((m) => m >= 0) || ripple, `seed ${seed}`).toBe(true);
      }
    }
    expect(deletes).toBeGreaterThan(400);
  });
});

describe('a batch gives exactly what its commands give one by one', () => {
  const ctx = () => ({ commandId: 'c', author: AGENT, timestamp: 't' });
  const where = (d: Doc) => d.clips.map((c) => `${c.id}:${c.trackId}:${c.start}:${c.in}:${c.out}:${c.length ?? ''}:${c.linkedTo ?? ''}`).sort();

  it('delete then move: a script that removes the intro and leaves a pause before the outro commits what it saw', async () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'intro', trackId: video, mediaId: 'm', start: 0, in: 0, out: 90 } });
    run({ type: 'addClip', clip: { id: 'talk', trackId: video, mediaId: 'm', start: 90, in: 90, out: 300 } });
    run({ type: 'addClip', clip: { id: 'outro', trackId: video, mediaId: 'm', start: 300, in: 300, out: 390 } });
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, null);
    await s.call('remove', ['intro']);
    const talk = (await s.call('clip', ['talk'])) as { end: number };
    expect(((await s.call('move', ['outro', { start: talk.end + 60 }])) as { start: number }).start).toBe(270);
    const c = s.finish('Removed the intro; a pause before the outro')!;
    ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
    expect(ed.doc.clips.map((x) => [x.id, x.start])).toEqual([['talk', 0], ['outro', 270]]);
  });

  it('delete then add, and move then delete: the same as one by one (a pause left on purpose stays)', () => {
    const { ed, run, video } = editor(30);
    for (const [id, st] of [['A', 0], ['B', 10], ['C', 20], ['D', 30]] as const) run({ type: 'addClip', clip: { id, trackId: video, mediaId: 'm', start: st, in: st, out: st + 10 } });
    const doc0 = ed.doc;
    const cases: CommandBody[][] = [
      // Delete A, then add a clip right after D's new end with a pause.
      [{ type: 'deleteClip', clipId: 'A' }, { type: 'addClip', clip: { id: 'E', trackId: video, mediaId: 'm', start: 60, in: 0, out: 10 } }],
      // Move D later (a pause on purpose), then delete A: D keeps its pause (ends at 50, not 10).
      [{ type: 'moveClip', clipId: 'D', trackId: video, start: 50 }, { type: 'deleteClip', clipId: 'A' }],
    ];
    for (const cmds of cases) {
      let one = doc0;
      for (const b of cmds) one = applyCommand(one, b, ctx());
      const all = applyCommand(doc0, { type: 'batch', label: 'x', commands: cmds }, ctx());
      expect(where(all)).toEqual(where(one));
    }
    const moved = applyCommand(doc0, { type: 'batch', label: 'x', commands: cases[1] }, ctx());
    expect(clipEnd(moved.clips.find((c) => c.id === 'D')!)).toBe(50);
  });

  it('property: random mixed command lists, as a batch and one by one, give the same project', () => {
    let compared = 0;
    for (let seed = 1; seed <= 120; seed += 1) {
      const r = rng(seed * 7717);
      const { ed, video } = randomProject(seed * 13, 30);
      const doc0 = ed.doc;
      let n = 0;
      let doc = doc0;
      const cmds: CommandBody[] = [];
      for (let k = 0; k < r.int(2, 7); k += 1) {
        const c = r.pick(doc.clips);
        if (!c) break;
        const op = r.int(0, 6);
        const body: CommandBody =
          op <= 1 ? { type: 'deleteClip', clipId: c.id }
          : op === 2 ? { type: 'rippleDelete', clipIds: [c.id] }
          : op === 3 ? { type: 'moveClip', clipId: c.id, trackId: c.trackId, start: c.start + r.int(-20, 60) }
          : op === 4 ? { type: 'addClip', clip: { id: `x${(n += 1)}`, trackId: video, mediaId: 'n', start: r.int(0, 400), in: 0, out: r.int(5, 40) } }
          : op === 5 ? { type: 'trimClip', clipId: c.id, edge: r.pick(['start', 'end'] as const), delta: r.int(1, 5) }
          : { type: 'setClipAudio', clipId: c.id, volume: 0.5 };
        try {
          doc = applyCommand(doc, body, ctx());
          cmds.push(body);
        } catch {
          // a command refused on its own is left out of the list
        }
      }
      if (cmds.length < 2) continue;
      let one = doc0;
      for (const b of cmds) one = applyCommand(one, b, ctx());
      const all = applyCommand(doc0, { type: 'batch', label: 'x', commands: cmds }, ctx());
      expect(where(all), `seed ${seed}: ${cmds.map((b) => b.type).join(', ')}`).toEqual(where(one));
      compared += 1;
    }
    expect(compared).toBeGreaterThan(80);
  });
});

/** (A helper the tests above share with Clip types.) */
export type { Clip };

describe('crop by dragging a box (cropMath)', async () => {
  const m = await import('../../src/renderer/src/cropMath');
  it('the box is the core crop, both ways, and nothing cut is no crop', () => {
    const c = { left: 0.1, top: 0.2, right: 0.3, bottom: 0 };
    expect(m.cropFromRect(m.rectFromCrop(c))).toEqual(c);
    expect(m.isFull(m.rectFromCrop(undefined))).toBe(true);
  });
  it('handles: corners keep the opposite corner, edges the opposite edge; moving stays inside; limits as the core', () => {
    const r = { x0: 0.2, y0: 0.2, x1: 0.8, y1: 0.8 };
    expect(m.cropFromRect(m.dragCrop(r, 'se', 0.1, 0.05, null))).toEqual({ left: 0.2, top: 0.2, right: 0.1, bottom: 0.15 });
    expect(m.dragCrop(r, 'w', -0.5, 0, null)).toMatchObject({ x0: 0, x1: 0.8 });
    expect(m.dragCrop(r, 'e', -2, 0, null).x1).toBeCloseTo(0.25); // never past the opposite edge (5% stays)
    expect(m.cropFromRect(m.dragCrop(r, 'move', 0.5, -0.5, null))).toEqual({ left: 0.4, top: 0, right: 0, bottom: 0.4 });
    // A side never goes further in than 90%, the most the core allows.
    expect(m.dragCrop({ x0: 0.85, y0: 0, x1: 1, y1: 1 }, 'w', 0.1, 0, null).x0).toBeLessThanOrEqual(0.9);
    for (const h of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'move'] as const) {
      for (const [du, dv] of [[3, 3], [-3, -3], [0.4, -0.2]]) {
        const out = m.cropFromRect(m.dragCrop(r, h, du, dv, null));
        expect(out.left + out.right).toBeLessThanOrEqual(0.95 + 1e-9);
        expect(out.top + out.bottom).toBeLessThanOrEqual(0.95 + 1e-9);
        for (const v of [out.left, out.right, out.top, out.bottom]) expect(v).toBeGreaterThanOrEqual(0);
      }
    }
  });
  it('a shape (9:16 on 16:9 footage) holds on every handle and when drawn; choosing it fits the box', () => {
    const k = m.boxRatio(9 / 16, 1920, 1080); // box units: width over height as shares
    const r = m.fitAspect({ x0: 0, y0: 0, x1: 1, y1: 1 }, k);
    const ratio = (x: { x0: number; y0: number; x1: number; y1: number }) => ((x.x1 - x.x0) * 1920) / ((x.y1 - x.y0) * 1080);
    expect(ratio(r)).toBeCloseTo(9 / 16, 6);
    expect(r.y1 - r.y0).toBeCloseTo(1); // as tall as the picture, centred
    for (const h of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const) {
      const out = m.dragCrop(r, h, -0.1, 0.07, k);
      expect(ratio(out), h).toBeCloseTo(9 / 16, 6);
      expect(out.x0).toBeGreaterThanOrEqual(-1e-9);
      expect(out.x1).toBeLessThanOrEqual(1 + 1e-9);
      expect(out.y0).toBeGreaterThanOrEqual(-1e-9);
      expect(out.y1).toBeLessThanOrEqual(1 + 1e-9);
    }
    expect(ratio(m.drawCrop(0.6, 0.1, 0.2, 0.9, k))).toBeCloseTo(9 / 16, 6);
    expect(m.cropFromRect(m.drawCrop(0.2, 0.3, 0.5, 0.6, null))).toEqual({ left: 0.2, top: 0.3, right: 0.5, bottom: 0.4 });
  });
  it('pointer moves on a turned picture map onto its own axes', () => {
    const d = m.screenToBox(0, 100, 200, 100, 90);
    expect(d.du).toBeCloseTo(0.5);
    expect(d.dv).toBeCloseTo(0);
  });
});
