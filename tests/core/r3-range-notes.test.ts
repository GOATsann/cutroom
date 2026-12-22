import { describe, expect, it } from 'vitest';
import { MAIN_TIMELINE_ID, notePlace, noteRange, templateFrom, timelineData, validateCommand, validateProjectFile, type Comment, type Editor } from '../../src/core';
import { ScriptSession, type ScriptCommit } from '../../src/api/session';
import { AGENT, USER, basicEditor, run } from './helpers';

/**
 * A comment or marker over a range that crosses clips keeps the range the person picked.
 * Its start sits on the clip under the start, its end on the clip under the end (each in that clip's
 * footage), so edits to either clip carry that end along. Fallbacks: a deleted end clip leaves that
 * end at the timeline time it had; reordered clips flag the note; an empty range sits on the timeline.
 */

const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

/** c1 0-300, c2 300-600, c3 600-900 on V1 (each its footage 0-300 of one 10 s video). */
function threeClips(): Editor {
  const ed = basicEditor();
  run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 300, in: 0, out: 300 } });
  run(ed, { type: 'addClip', clip: { id: 'c3', trackId: 'v1', mediaId: 'm1', start: 600, in: 0, out: 300 } });
  return ed;
}

/** The note dragged from frame 100 (on c1) to 700 (on c3), added as the composer adds it. */
function spanning(kind?: 'marker'): Editor {
  const ed = threeClips();
  run(ed, { type: 'addComment', comment: { id: 'n', ...noteRange(ed.doc, 100, 700), text: 'tighten this part', ...(kind ? { kind } : {}) } });
  return ed;
}

const note = (ed: Editor, id = 'n'): Comment => ed.doc.comments.find((c) => c.id === id)!;
const place = (ed: Editor, id = 'n') => notePlace(ed.doc.clips, note(ed, id));

describe('a range across clips is anchored at both ends', () => {
  it('starts on the clip under its start and ends on the clip under its end, each in its own footage', () => {
    const ed = threeClips();
    expect(noteRange(ed.doc, 100, 700)).toEqual({ clipId: 'c1', at: 100, endClipId: 'c3', end: 100 });
    // Inside one clip it stays a one-clip range, as before (no end clip).
    expect(noteRange(ed.doc, 100, 200)).toEqual({ clipId: 'c1', at: 100, end: 200 });
    run(ed, { type: 'addComment', comment: { id: 'n', ...noteRange(ed.doc, 100, 700), text: 'x' } });
    expect(place(ed)).toEqual({ start: 100, end: 700 });
    expect(ed.history.at(-1)!.summary).toMatch(/^Commented on .* to .*: "x"$/);
  });

  it('a range over empty timeline sits on the timeline itself; one that runs off a clip ends on the timeline', () => {
    const ed = threeClips();
    expect(noteRange(ed.doc, 1000, 1100)).toEqual({ clipId: '', at: 1000, end: 1100 });
    expect(noteRange(ed.doc, 850, 1000)).toEqual({ clipId: 'c3', at: 250, endClipId: '', end: 1000 });
    // Dragged right to left: the same range.
    expect(noteRange(ed.doc, 950, 650)).toEqual({ clipId: 'c3', at: 50, endClipId: '', end: 950 });
    run(ed, { type: 'addComment', comment: { id: 'e', ...noteRange(ed.doc, 1000, 1100), text: 'empty' } });
    run(ed, { type: 'addComment', comment: { id: 'f', ...noteRange(ed.doc, 850, 1000), text: 'runs off' } });
    expect(place(ed, 'e')).toEqual({ start: 1000, end: 1100 });
    expect(place(ed, 'f')).toEqual({ start: 850, end: 1000 });
    // Moving c3 carries the start that sits on it; the timeline end stays.
    run(ed, { type: 'moveClip', clipId: 'c3', trackId: 'v1', start: 700 });
    expect(place(ed, 'f')).toEqual({ start: 950, end: 1000 });
    expect(place(ed, 'e')).toEqual({ start: 1000, end: 1100 });
  });

  it('refuses a range that ends before it starts, an end clip on a point, and an end outside its end clip', () => {
    const ed = threeClips();
    expect(() => run(ed, { type: 'addComment', comment: { id: 'a', clipId: 'c3', at: 100, endClipId: 'c1', end: 50, text: 'x' } })).toThrow(/end after it starts/);
    expect(() => run(ed, { type: 'addComment', comment: { id: 'b', clipId: 'c1', at: 100, endClipId: 'c3', text: 'x' } })).toThrow(/Only a range/);
    expect(() => run(ed, { type: 'addComment', comment: { id: 'c', clipId: 'c1', at: 100, endClipId: 'c3', end: 301, text: 'x' } })).toThrow(/inside its end clip/);
    expect(() => run(ed, { type: 'addComment', comment: { id: 'd', clipId: 'c1', at: 100, endClipId: 'c1', end: 200, text: 'x' } })).toThrow(/needs no end clip/);
    // The command checker takes the end clip (and the empty id for the timeline).
    expect(validateCommand({ type: 'addComment', comment: { id: 'v', clipId: '', at: 0, end: 10, endClipId: 'c3', text: 'x' } })).toMatchObject({ comment: { clipId: '', endClipId: 'c3' } });
  });
});

describe('edits carry each end with its clip', () => {
  it('moves: moving the end clip moves the end, moving the start clip moves the start', () => {
    const ed = spanning();
    run(ed, { type: 'moveClip', clipId: 'c3', trackId: 'v1', start: 1000 });
    expect(place(ed)).toEqual({ start: 100, end: 1100 });
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 2000 });
    // The start clip now comes after the end clip: reordered.
    expect(note(ed).reordered).toBe(true);
  });

  it('trims: an end whose footage is trimmed away follows the clip edge; one still on the clip stays', () => {
    const ed = spanning();
    // Trim c3's end by 150: its footage 0-150 still holds the end (frame 99).
    run(ed, { type: 'trimClip', clipId: 'c3', edge: 'end', delta: -150 });
    expect(place(ed)).toEqual({ start: 100, end: 700 });
    // Trim it to 50 frames: the end follows the clip's new end.
    run(ed, { type: 'trimClip', clipId: 'c3', edge: 'end', delta: -100 });
    expect(note(ed)).toMatchObject({ endClipId: 'c3', end: 50 });
    expect(place(ed)).toEqual({ start: 100, end: 650 });
    // Trim the start clip's head past the start: the start follows the clip's new start.
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: 150 });
    expect(note(ed)).toMatchObject({ clipId: 'c1', at: 150 });
    expect(place(ed)).toEqual({ start: 150, end: 650 });
    // Nothing went to History.
    expect(ed.doc.archivedComments).toEqual([]);
  });

  it('splits: either end goes to the half whose footage holds it; the range stays the same', () => {
    const ed = spanning();
    run(ed, { type: 'splitClip', clipId: 'c3', at: 650, newClipId: 'c3b' });
    expect(note(ed)).toMatchObject({ clipId: 'c1', endClipId: 'c3b' });
    expect(place(ed)).toEqual({ start: 100, end: 700 });
    run(ed, { type: 'splitClip', clipId: 'c1', at: 50, newClipId: 'c1b' });
    expect(note(ed)).toMatchObject({ clipId: 'c1b', at: 100 });
    expect(place(ed)).toEqual({ start: 100, end: 700 });
    run(ed, { type: 'splitClip', clipId: 'c1b', at: 200, newClipId: 'c1c' });
    expect(note(ed).clipId).toBe('c1b');
  });

  it('a split through a range on one clip makes it cross the two halves (no longer cut at the split)', () => {
    const ed = threeClips();
    run(ed, { type: 'addComment', comment: { id: 'k', clipId: 'c2', at: 50, end: 250, text: 'one clip' } });
    run(ed, { type: 'splitClip', clipId: 'c2', at: 400, newClipId: 'c2b' });
    expect(note(ed, 'k')).toMatchObject({ clipId: 'c2', at: 50, endClipId: 'c2b', end: 250 });
    expect(place(ed, 'k')).toEqual({ start: 350, end: 550 });
    // Undo puts it back on one clip.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(note(ed, 'k')).toMatchObject({ clipId: 'c2', at: 50, end: 250 });
    expect(note(ed, 'k').endClipId).toBeUndefined();
  });
});

describe('fallbacks', () => {
  it('a deleted end clip: the end keeps the timeline time it had, the note is marked loose, nothing goes to History', () => {
    const ed = spanning();
    const before = note(ed);
    run(ed, { type: 'deleteClip', clipId: 'c3' });
    expect(note(ed)).toMatchObject({ clipId: 'c1', at: 100, endClipId: '', end: 700, loose: true });
    expect(place(ed)).toEqual({ start: 100, end: 700 });
    expect(ed.doc.archivedComments).toEqual([]);
    // Undo brings the clip and the anchored end back.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(note(ed)).toEqual(before);
  });

  it('a deleted start clip (ripple delete too): the start keeps its timeline time', () => {
    const ed = spanning();
    run(ed, { type: 'rippleDelete', clipIds: ['c1'] });
    // c3 moved left by 300 with the ripple; the start stays at frame 100 on the timeline.
    expect(note(ed)).toMatchObject({ clipId: '', at: 100, endClipId: 'c3', loose: true });
    expect(place(ed)).toEqual({ start: 100, end: 400 });
  });

  it('every clip it spans deleted: it goes to History as before; a one-clip note still goes with its clip', () => {
    const ed = spanning();
    run(ed, { type: 'addComment', comment: { id: 'p', clipId: 'c2', at: 10, text: 'point' } });
    run(ed, { type: 'batch', label: 'Delete', commands: [{ type: 'deleteClip', clipId: 'c1' }, { type: 'deleteClip', clipId: 'c3' }, { type: 'deleteClip', clipId: 'c2' }] });
    expect(ed.doc.comments).toEqual([]);
    expect(ed.doc.archivedComments.map((a) => [a.comment.id, a.reason])).toEqual(
      expect.arrayContaining([
        ['n', 'clip-deleted'],
        ['p', 'clip-deleted'],
      ]),
    );
  });

  it('a removed track or a replaced clip under one end: that end keeps its timeline time', () => {
    const ed = threeClips();
    run(ed, { type: 'addTrack', track: { id: 'v2', name: 'V2', kind: 'video' } });
    run(ed, { type: 'addClip', clip: { id: 'top', trackId: 'v2', mediaId: 'm1', start: 500, in: 0, out: 300 } });
    run(ed, { type: 'addComment', comment: { id: 'n', clipId: 'c1', at: 100, endClipId: 'top', end: 100, text: 'x' } });
    expect(place(ed)).toEqual({ start: 100, end: 600 });
    run(ed, { type: 'removeTrack', trackId: 'v2' });
    expect(note(ed)).toMatchObject({ clipId: 'c1', endClipId: '', end: 600, loose: true });
  });

  it('reordering: the range shows from the earlier end to the later one, flagged once', () => {
    const ed = spanning();
    run(ed, { type: 'insertClips', clipIds: ['c3'], targetId: 'c1', side: 'before' });
    // c3 is now first (0-300), c1 at 300-600: the end (c3's frame 99) comes before the start.
    expect(note(ed).reordered).toBe(true);
    expect(place(ed)).toMatchObject({ start: 99, end: 401, flipped: true });
    const flagged = note(ed);
    run(ed, { type: 'moveClip', clipId: 'c2', trackId: 'v1', start: 1200 });
    expect(note(ed)).toBe(flagged);
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(note(ed).reordered).toBeUndefined();
  });
});

describe('everywhere notes go', () => {
  it('markers too: a marker across clips is anchored the same way', () => {
    const ed = spanning('marker');
    run(ed, { type: 'moveClip', clipId: 'c3', trackId: 'v1', start: 1000 });
    expect(note(ed)).toMatchObject({ kind: 'marker', endClipId: 'c3' });
    expect(place(ed)).toEqual({ start: 100, end: 1100 });
  });

  it('saves and loads (a loose and a timeline note too); old projects load unchanged', () => {
    const ed = spanning();
    run(ed, { type: 'addComment', comment: { id: 'e', clipId: '', at: 1000, end: 1100, text: 'empty' } });
    run(ed, { type: 'deleteClip', clipId: 'c3' });
    const file = ed.toFile();
    const back = validateProjectFile(JSON.parse(JSON.stringify(file)));
    expect(back.doc.comments).toEqual(file.doc.comments);
    // An older project's one-clip note has none of the new fields.
    const old = basicEditor();
    run(old, { type: 'addComment', comment: { id: 'o', clipId: 'c1', at: 10, end: 20, text: 'old' } });
    const oc = validateProjectFile(JSON.parse(JSON.stringify(old.toFile()))).doc.comments[0];
    expect(Object.keys(oc).sort()).toEqual(['at', 'author', 'clipId', 'createdAt', 'end', 'id', 'text']);
    // A file whose end clip is missing is refused with a sentence.
    const bad = JSON.parse(JSON.stringify(spanning().toFile()));
    bad.doc.comments[0].endClipId = 'nope';
    expect(() => validateProjectFile(bad)).toThrow(/ends on a clip that does not exist/);
  });

  it('a duplicated timeline (and a version) keeps the note on its own copies of the clips', () => {
    const ed = spanning();
    run(ed, { type: 'addTimeline', timeline: { id: 'copy', name: 'Copy' }, from: MAIN_TIMELINE_ID, activate: true });
    expect(note(ed)).toMatchObject({ clipId: 'c1', endClipId: 'c3' });
    run(ed, { type: 'moveClip', clipId: 'c3', trackId: 'v1', start: 1000 });
    expect(place(ed)).toEqual({ start: 100, end: 1100 });
    // The original timeline is untouched.
    const main = timelineData(ed.doc, MAIN_TIMELINE_ID)!;
    expect(notePlace(main.clips, main.comments[0])).toEqual({ start: 100, end: 700 });
  });

  it('templates keep a marker across clips: the end on a left-out clip keeps its timeline time', () => {
    const ed = spanning('marker');
    run(ed, { type: 'setKeep', clipIds: ['c1'], keep: true });
    const d = templateFrom(ed.toFile(), 'T').file.doc;
    expect(d.comments).toHaveLength(1);
    expect(d.comments[0]).toMatchObject({ clipId: 'c1', at: 100, endClipId: '', end: 700, loose: true });
    expect(() => validateProjectFile(templateFrom(ed.toFile(), 'T').file)).not.toThrow();
  });

  it('the agent API adds a range across clips whole, and reports both ends', async () => {
    const ed = threeClips();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const c = (await s.call('comments.add', [{ at: 100, end: 700, text: 'Is this section too long?' }])) as Record<string, unknown>;
    expect(c).toMatchObject({ clipId: 'c1', at: 100, end: 700, endClipId: 'c3' });
    expect(c.note).toBeUndefined();
    const m = (await s.call('addMarker', [{ at: 950, end: 1000, name: 'Outro' }])) as Record<string, unknown>;
    expect(m).toMatchObject({ clipId: '', at: 950, end: 1000, kind: 'marker' });
    const commit = s.finish() as ScriptCommit;
    ed.apply(commit.body, { author: commit.author, baseVersion: commit.baseVersion, viaImport: commit.viaImport });
    expect(ed.doc.comments.find((x) => x.text === 'Is this section too long?')).toMatchObject({ clipId: 'c1', at: 100, endClipId: 'c3', end: 100 });
    // A point still needs a clip under it.
    const s2 = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    await expect(s2.call('comments.add', [{ at: 1500, text: 'x' }])).rejects.toThrow(/no clip at that time/);
  });
});
