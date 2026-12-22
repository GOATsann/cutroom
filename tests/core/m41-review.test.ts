import { describe, expect, it } from 'vitest';
import {
  Editor,
  clipEnd,
  convertFrames,
  exactFps,
  fpsFraction,
  framesToSeconds,
  mediaFrames,
  secondsToFrames,
  validateProjectFile,
  type Author,
  type CommandBody,
  type MediaItem,
  type ProjectFile,
} from '../../src/core';
import { toFrames } from '../../src/api/time';

/** Core: the void rule's speed and accuracy, frame rates. */

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's' };

function media(id: string, sec: number): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, width: 1920, height: 1080, fps: 30 }, proxy: null };
}

function editor(fps = 30) {
  const ed = new Editor();
  const run = (body: CommandBody, author: Author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1920, height: 1080, fps } });
  run({ type: 'addMedia', media: media('m', 600) });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  return { ed, run, video, audio, captions };
}
const starts = (ed: Editor) => Object.fromEntries(ed.doc.clips.map((c) => [c.id, c.start]));

/** n one-second clips, each followed by a one-frame gap (gaps everywhere), optionally with linked sound on every other one. */
function big(n: number, linked = false): Editor {
  const { ed, video, audio } = editor(30);
  const file = ed.toFile() as ProjectFile;
  const clips = [];
  for (let i = 0; i < n; i += 1) {
    clips.push({ id: `c${i}`, trackId: video, mediaId: 'm', start: i * 31, in: 0, out: 30, editedBy: USER });
    if (linked && i % 2 === 0) clips.push({ id: `s${i}`, trackId: audio, mediaId: 'm', start: i * 31, in: 0, out: 30, linkedTo: `c${i}`, editedBy: USER });
  }
  return new Editor({ ...file, doc: { ...file.doc, clips } });
}

describe('the void rule is quick, once per command', () => {
  it('10,000 clips, a batch of 1,000 deletes: under a second (also with separate sound), and every made void closed', () => {
    for (const linked of [false, true]) {
      const ed = big(10_000, linked);
      const body: CommandBody = { type: 'batch', label: 'Delete', commands: Array.from({ length: 1000 }, (_, i) => ({ type: 'deleteClip' as const, clipId: `c${i * 4 + 1}` })) };
      const t = performance.now();
      const entry = ed.apply(body, { author: AGENT, baseVersion: ed.version });
      const ms = performance.now() - t;
      expect(ms, `linked ${linked}: ${ms.toFixed(0)} ms`).toBeLessThan(1000);
      // Each delete left 32 frames (the clip and the gaps either side) empty on every track; they closed,
      // the one-frame gaps elsewhere stayed.
      expect(entry.summary).toBe('Delete. Closed 1000 empty gaps (1066.67 s)');
      expect(ed.doc.clips.find((c) => c.id === 'c2')!.start).toBe(2 * 31 - 32);
      expect(ed.doc.clips.find((c) => c.id === 'c4')!.start).toBe(4 * 31 - 32);
      expect(ed.doc.clips.find((c) => c.id === 'c6')!.start).toBe(6 * 31 - 64);
    }
  }, 60_000);

  it('2,000 deletes in one batch and one "delete and close the gap" of 2,000 clips stay quick', () => {
    const ed = big(10_000);
    const t = performance.now();
    ed.apply({ type: 'batch', label: 'x', commands: Array.from({ length: 2000 }, (_, i) => ({ type: 'deleteClip' as const, clipId: `c${i * 5}` })) }, { author: AGENT, baseVersion: ed.version });
    ed.apply({ type: 'rippleDelete', clipIds: Array.from({ length: 2000 }, (_, i) => `c${i * 5 + 2}`) }, { author: AGENT, baseVersion: ed.version });
    expect(performance.now() - t).toBeLessThan(1500);
  }, 60_000);

  it('a run of deletes in a batch gives the same project as one by one, refused the same way', () => {
    const one = editor(30);
    for (const [id, s, i] of [['a', 0, 0], ['b', 30, 30], ['c', 60, 60], ['d', 100, 100], ['e', 130, 130]] as const) one.run({ type: 'addClip', clip: { id, trackId: one.video, mediaId: 'm', start: s, in: i, out: i + 30 } });
    one.run({ type: 'addComment', comment: { id: 'k1', clipId: 'b', at: 35, text: 'x' } as never });
    one.run({ type: 'addComment', comment: { id: 'k2', clipId: 'a', at: 5, text: 'y' } as never });
    const file = one.ed.toFile();
    const two = new Editor(file);
    one.run({ type: 'batch', label: 'x', commands: [{ type: 'deleteClip', clipId: 'b' }, { type: 'deleteClip', clipId: 'a' }] });
    two.apply({ type: 'deleteClip', clipId: 'b' }, { author: USER, baseVersion: two.version });
    // One by one, the second delete is compared with the project after the first (which already closed).
    expect(one.ed.doc.archivedComments.map((a) => a.comment.id)).toEqual(['k1', 'k2']);
    expect(starts(one.ed)).toEqual({ c: 0, d: 40, e: 70 });
    expect(() => new Editor(file).apply({ type: 'batch', label: 'x', commands: [{ type: 'deleteClip', clipId: 'b' }, { type: 'deleteClip', clipId: 'b' }] }, { author: USER, baseVersion: file.version })).toThrow('That clip no longer exists');
    expect(() => new Editor(file).apply({ type: 'batch', label: 'x', commands: [{ type: 'deleteClip', clipId: 'b' }, { type: 'deleteClip', clipId: 'zz' }] }, { author: USER, baseVersion: file.version })).toThrow('That clip no longer exists');
  });
});

describe('only the voids the delete made close, and History says what moved', () => {
  it('A, B, a gap, C: deleting A and closing its gap keeps the gap before C (C at 20, not 10)', () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'A', trackId: video, mediaId: 'm', start: 0, in: 0, out: 10 } });
    run({ type: 'addClip', clip: { id: 'B', trackId: video, mediaId: 'm', start: 10, in: 10, out: 20 } });
    run({ type: 'addClip', clip: { id: 'C', trackId: video, mediaId: 'm', start: 30, in: 30, out: 40 } });
    run({ type: 'rippleDelete', clipIds: ['A'] });
    expect(starts(ed)).toEqual({ B: 0, C: 20 });
    expect(ed.history.at(-1)!.summary).toBe('Deleted "m.mp4" and closed the gap');
  });

  it('a gap the ripple only moved stays on every track; time the ripple emptied next to other tracks closes', () => {
    const { ed, run, video, captions } = editor(30);
    // Video: A B C; a caption from 25 to 35. Deleting B and closing its gap moves C to 10-20,
    // leaving 20-25 empty everywhere (the delete made it): it closes, the caption moves to 20.
    run({ type: 'addClip', clip: { id: 'A', trackId: video, mediaId: 'm', start: 0, in: 0, out: 10 } });
    run({ type: 'addClip', clip: { id: 'B', trackId: video, mediaId: 'm', start: 10, in: 10, out: 20 } });
    run({ type: 'addClip', clip: { id: 'C', trackId: video, mediaId: 'm', start: 20, in: 20, out: 30 } });
    run({ type: 'addClip', clip: { id: 'T', trackId: captions, mediaId: null, text: 'Hi', start: 25, in: 0, out: 10 } });
    run({ type: 'rippleDelete', clipIds: ['B'] });
    expect(starts(ed)).toEqual({ A: 0, C: 10, T: 20 });
    expect(ed.history.at(-1)!.summary).toBe('Deleted "m.mp4" and closed the gap. Closed an empty gap (0.17 s)');
  });

  it('the History line gives the empty time taken out, which is how far the title after it moved', () => {
    const { ed, run, video, captions } = editor(30);
    // A title after a gap of 2 s that was there on purpose, then a clip deleted before it with its gap closed.
    run({ type: 'addClip', clip: { id: 'A', trackId: video, mediaId: 'm', start: 0, in: 0, out: 50 } });
    run({ type: 'addClip', clip: { id: 'B', trackId: video, mediaId: 'm', start: 50, in: 50, out: 470 } });
    run({ type: 'addClip', clip: { id: 'T', trackId: captions, mediaId: null, text: 'Title', start: 470 + 60, in: 0, out: 30 } });
    run({ type: 'addClip', clip: { id: 'X', trackId: captions, mediaId: null, text: 'x', start: 0, in: 0, out: 100 } });
    run({ type: 'rippleDelete', clipIds: ['B'] });
    // Video now ends at 50, the caption X at 100; the title (still at 530) had 470-530 empty before it,
    // which was already empty: 100-530 holds old time (470-530) and time the delete emptied (100-470).
    const t = ed.doc.clips.find((c) => c.id === 'T')!;
    const moved = 530 - t.start;
    expect(ed.history.at(-1)!.summary).toBe(`Deleted "m.mp4" and closed the gap. Closed an empty gap (${Number((moved / 30).toFixed(2))} s)`);
    expect(t.start).toBe(100);
    // Two voids in one batch: "Closed 2 empty gaps", with the total.
    const two = editor(30);
    for (const [id, s] of [['a', 0], ['b', 30], ['c', 60], ['d', 90]] as const) two.run({ type: 'addClip', clip: { id, trackId: two.video, mediaId: 'm', start: s, in: s, out: s + 30 } });
    two.run({ type: 'batch', label: 'Delete 2 clips', commands: [{ type: 'deleteClip', clipId: 'a' }, { type: 'deleteClip', clipId: 'c' }] });
    expect(starts(two.ed)).toEqual({ b: 0, d: 30 });
    expect(two.ed.history.at(-1)!.summary).toBe('Delete 2 clips. Closed 2 empty gaps (2 s)');
  });

  it('plain delete: empty time touching the deleted clip closes as one; a gap elsewhere stays; a picture and its moved sound keep theirs', () => {
    const { ed, run, video, audio } = editor(30);
    run({ type: 'addClip', clip: { id: 'A', trackId: video, mediaId: 'm', start: 0, in: 0, out: 10 } });
    run({ type: 'addClip', clip: { id: 'B', trackId: video, mediaId: 'm', start: 10, in: 10, out: 20 } });
    run({ type: 'addClip', clip: { id: 'C', trackId: video, mediaId: 'm', start: 30, in: 30, out: 40 } });
    run({ type: 'addClip', clip: { id: 'D', trackId: video, mediaId: 'm', start: 60, in: 30, out: 40 } });
    run({ type: 'deleteClip', clipId: 'A' });
    expect(starts(ed)).toEqual({ B: 0, C: 20, D: 50 });
    run({ type: 'detachAudio', clipId: 'C', newClipId: 'S', trackId: audio });
    run({ type: 'moveClip', clipId: 'S', trackId: audio, start: 45 });
    run({ type: 'deleteClip', clipId: 'B' });
    // 0-20 was B and empty before it: it closes. C's sound sits 15 frames after C ends: that gap stays.
    expect(starts(ed)).toEqual({ C: 0, S: 25, D: 30 });
  });
});

describe('a higher frame rate that would not save is refused', () => {
  it('a long freeze frame: refused with a plain message and a next step; the project is unchanged and saves', () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'h', trackId: video, mediaId: 'm', start: 0, in: 10, out: 11, length: 60_000_000, hold: true } }, AGENT);
    expect(() => run({ type: 'setSettings', settings: { fps: 60 } }, AGENT)).toThrow('Clip "m.mp4" at 00:00:00:00 would run past the longest timeline Cutroom supports at 60 fps. Pick a lower frame rate, or shorten that clip or move it earlier first.');
    expect(ed.doc.settings.fps).toBe(30);
    expect(() => validateProjectFile(ed.toFile())).not.toThrow();
  });

  it('a deleted clip\'s comment far along the timeline (in History): refused, the project still saves', () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 90_000_000, in: 0, out: 30 } }, AGENT);
    run({ type: 'addComment', comment: { id: 'k', clipId: 'c', at: 5, text: 'x' } as never }, AGENT);
    run({ type: 'deleteClip', clipId: 'c' }, AGENT);
    expect(() => run({ type: 'setSettings', settings: { fps: 240 } }, AGENT)).toThrow('A resolved or deleted comment would be past the longest timeline Cutroom supports at 240 fps. Pick a lower frame rate.');
    expect(() => validateProjectFile(ed.toFile())).not.toThrow();
    // A lower rate is fine.
    run({ type: 'setSettings', settings: { fps: 24 } }, AGENT);
    expect(() => validateProjectFile(ed.toFile())).not.toThrow();
  });

  it('every converted time is checked like a project file: lengths, fades, transitions, part edits, comments', () => {
    const { ed, run, video } = editor(30);
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 49_000_000, in: 0, out: 300, fadeIn: 30 } }, AGENT);
    run({ type: 'addComment', comment: { id: 'k', clipId: 'a', at: 5, text: 'x' } as never }, AGENT);
    expect(() => run({ type: 'setSettings', settings: { fps: 120 } }, AGENT)).toThrow('would run past the longest timeline Cutroom supports at 120 fps');
    run({ type: 'setSettings', settings: { fps: 60 } }, AGENT);
    expect(() => validateProjectFile(ed.toFile())).not.toThrow();
    expect(ed.doc.clips[0]).toMatchObject({ start: 98_000_000, fadeIn: 60 });
  });
});

describe('a clip that ends at its footage\'s end keeps its in and out on a round trip', () => {
  it('property: down and back up (59.94, 30, 29.97, 24, 23.976, 60): the footage end never moves the in point, and the clip still ends there', () => {
    const phone: MediaItem = { id: 'p', path: '/m/p.mov', name: 'p.mov', kind: 'video', probe: { durationSec: 40.006633, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 59.94 }, proxy: null };
    let checked = 0;
    for (const [hi, lo] of [[59.94, 30], [59.94, 29.97], [60, 30], [29.97, 23.976], [30, 24], [59.94, 24]] as const) {
      const max = mediaFrames(40.006633, hi);
      for (let start = 0; start < 200; start += 13) {
        for (const inF of [0, 1, 719, 1198, 1199, 1200, 1201, 1799]) {
          if (inF >= max - 61) continue;
          const { ed, run, video } = editor(hi);
          run({ type: 'addMedia', media: phone });
          run({ type: 'addTrack', track: { id: 'v2', name: 'V2', kind: 'video' } });
          run({ type: 'addClip', clip: { id: 'end', trackId: video, mediaId: 'p', start, in: inF, out: max } });
          // The same clip ending earlier in its footage: what the in point does without the footage end.
          run({ type: 'addClip', clip: { id: 'ref', trackId: 'v2', mediaId: 'p', start, in: inF, out: max - 60 } });
          run({ type: 'setSettings', settings: { fps: lo } });
          expect(validateProjectFile(ed.toFile())).toBeTruthy();
          run({ type: 'setSettings', settings: { fps: hi } });
          const c = ed.doc.clips.find((x) => x.id === 'end')!;
          const ref = ed.doc.clips.find((x) => x.id === 'ref')!;
          expect([c.start, c.in, c.out], `${hi}->${lo}->${hi} start ${start} in ${inF}`).toEqual([ref.start, ref.in, max]);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(400);
  });

  it('in 1199 at 59.94 stays 1199 after 30 fps and back (it was 1198)', () => {
    const { ed, run, video } = editor(59.94);
    const phone: MediaItem = { id: 'p', path: '/m/p.mov', name: 'p.mov', kind: 'video', probe: { durationSec: 40.006633, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 59.94 }, proxy: null };
    run({ type: 'addMedia', media: phone });
    const max = mediaFrames(40.006633, 59.94);
    run({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'p', start: 0, in: 1199, out: max } });
    run({ type: 'setSettings', settings: { fps: 30 } });
    run({ type: 'setSettings', settings: { fps: 59.94 } });
    expect(ed.doc.clips[0]).toMatchObject({ start: 0, in: 1199, out: max });
  });
});

describe('exact frame rates', () => {
  it('29.97, 59.94, 23.976 (and the long forms) are 30000/1001, 60000/1001, 24000/1001; whole rates are themselves', () => {
    expect(fpsFraction(29.97)).toEqual({ num: 30000, den: 1001 });
    expect(fpsFraction(59.94)).toEqual({ num: 60000, den: 1001 });
    expect(fpsFraction(23.976)).toEqual({ num: 24000, den: 1001 });
    expect(fpsFraction(30000 / 1001)).toEqual({ num: 30000, den: 1001 });
    expect(fpsFraction(119.88)).toEqual({ num: 120000, den: 1001 });
    expect(fpsFraction(25)).toEqual({ num: 25, den: 1 });
    expect(fpsFraction(12.5)).toEqual({ num: 12.5, den: 1 });
    expect(exactFps(59.94)).toBeCloseTo(60000 / 1001, 12);
    // Frame 607 at 59.94: 607 × 1001 / 60000 s, not 607 / 59.94.
    expect(framesToSeconds(607, 59.94)).toBe((607 * 1001) / 60000);
    // A ten-hour 29.97 project: the frame at 10 h is where the file has it (n / 29.97 would be 1.08 frames late).
    const n = 1_078_921;
    expect(Math.abs(framesToSeconds(n, 29.97) - (n * 1001) / 30000)).toBeLessThan(1e-9);
    expect(secondsToFrames(framesToSeconds(n, 29.97), 29.97)).toBeCloseTo(n, 6);
    expect(mediaFrames(40.006633, 59.94)).toBe(2397);
  });

  it('frame-rate changes use the exact rates (30 to 29.97 keeps the same frames), agents\' times too', () => {
    expect(convertFrames(500, 30, 29.97)).toBe(500);
    expect(convertFrames(30_000, 30, 29.97)).toBe(29_970);
    expect(convertFrames(1001, 29.97, 30)).toBe(1002);
    expect(convertFrames(600, 29.97, 59.94)).toBe(1200);
    // Timecodes read back exactly as they are written (whole seconds of 30 frames at 29.97).
    expect(toFrames('00:01:40:00', 29.97)).toBe(3000);
    expect(toFrames('100s', 29.97)).toBe(2997);
  });
});

/** Shared with other suites. */
export { clipEnd };
