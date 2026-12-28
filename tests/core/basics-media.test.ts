/**
 * The Media panel's edits: removing files from the project (never while a clip on ANY timeline
 * uses them, and one Undo brings everything back), selecting several rows, and adding several files
 * to the timeline in the list's order as one undo step.
 */
import { describe, expect, it } from 'vitest';
import { MAIN_TIMELINE_ID, mediaUseRefusal, mediaUses, packWords, timelineData, unusedMedia, type CommandBody, type Editor } from '../../src/core';
import { NO_SELECTION, arrowSelection, clickSelection, menuSelection, pruneSelection, selectAll } from '../../src/renderer/src/listSelection';
import { addMediaPlan, removeMediaPlan } from '../../src/renderer/src/mediaActions';
import { MEDIA } from '../../src/renderer/src/strings';
import { AGENT, USER, basicEditor, media, newProjectEditor, run } from './helpers';

const undo = (ed: Editor) => ed.undo({ author: USER, baseVersion: ed.version });
const redo = (ed: Editor) => ed.redo({ author: USER, baseVersion: ed.version });
const duplicate = (ed: Editor, id: string, name: string, activate = false) => run(ed, { type: 'addTimeline', timeline: { id, name }, from: MAIN_TIMELINE_ID, ...(activate ? { activate } : {}) });
const transcript = (mediaId: string) => ({ mediaId, language: 'en', model: 'small', covered: [[0, 10]] as [number, number][], words: packWords([{ text: 'hello', start: 0, end: 0.5 }]), createdAt: '2026-01-01T00:00:00Z' });
const ids = (ed: Editor) => ed.doc.media.map((m) => m.id);

/** Main with c1 (m1) and a second clip of m1; a tab "Hook 2" that is a copy; m2 and m3 in Media, on no timeline. */
function project(): Editor {
  const ed = basicEditor();
  run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 300, in: 0, out: 100 } });
  run(ed, { type: 'addMedia', media: media('m2') });
  run(ed, { type: 'addMedia', media: media('m3', 10, 'audio') });
  duplicate(ed, 'tl_b', 'Hook 2');
  return ed;
}

describe('where a file is used, on every timeline', () => {
  it('counts the clips on each timeline, the ones that are not shown too', () => {
    const ed = project();
    // Main keeps one clip of m1; Hook 2 (not shown) keeps both.
    run(ed, { type: 'deleteClip', clipId: 'c2' });
    expect(mediaUses(ed.doc, 'm1')).toEqual([
      { timeline: MAIN_TIMELINE_ID, name: 'Main', clips: 1 },
      { timeline: 'tl_b', name: 'Hook 2', clips: 2 },
    ]);
    expect(mediaUseRefusal(ed.doc, 'm1')).toBe('"m1.mp4" is still used on the timeline "Main" (1 clip) and on the timeline "Hook 2" (2 clips). Delete those clips first.');
    expect(mediaUses(ed.doc, 'm2')).toEqual([]);
    expect(mediaUseRefusal(ed.doc, 'm2')).toBeNull();
    expect(unusedMedia(ed.doc)).toEqual(['m2', 'm3']);
  });

  it('counts a version waiting for review, by whose it is', () => {
    const ed = basicEditor();
    ed.apply({ type: 'addTimeline', timeline: { id: 'p1', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true }, { author: AGENT, baseVersion: ed.version });
    run(ed, { type: 'deleteClip', clipId: 'c1' });
    expect(mediaUseRefusal(ed.doc, 'm1')).toBe('"m1.mp4" is still used on Claude\'s version of "Main" (1 clip). Delete that clip first.');
    expect(unusedMedia(ed.doc)).toEqual([]);
  });

  it('a file used only on a timeline that is not shown cannot be removed, and the refusal says where', () => {
    const ed = project();
    run(ed, { type: 'deleteClip', clipId: 'c1' });
    run(ed, { type: 'deleteClip', clipId: 'c2' });
    // Nothing on the shown timeline uses m1 any more; Hook 2 still does.
    expect(ed.doc.clips.some((c) => c.mediaId === 'm1')).toBe(false);
    expect(() => run(ed, { type: 'removeMedia', mediaId: 'm1' })).toThrow('"m1.mp4" is still used on the timeline "Hook 2" (2 clips). Delete those clips first.');
    // Several files in one step: one in use refuses the whole step (the panel leaves it out before asking).
    const both: CommandBody = { type: 'batch', label: 'Removed 2 files from the project', commands: [{ type: 'removeMedia', mediaId: 'm2' }, { type: 'removeMedia', mediaId: 'm1' }] };
    expect(() => run(ed, both)).toThrow(/still used on the timeline "Hook 2"/);
    expect(ids(ed)).toEqual(['m1', 'm2', 'm3']);
    // The other timeline's clips are untouched.
    expect(timelineData(ed.doc, 'tl_b')!.clips.map((c) => c.id)).toEqual(['c1', 'c2']);
  });
});

describe('removing files from the project', () => {
  it('takes the unused files out in one step and leaves the used ones, saying where each is used', () => {
    const ed = project();
    const plan = removeMediaPlan(ed.doc, ['m1', 'm2', 'm3'], MEDIA.removedLine);
    expect(plan.removed.map((m) => m.id)).toEqual(['m2', 'm3']);
    expect(plan.kept).toEqual([{ media: ed.doc.media[0], why: '"m1.mp4" is still used on the timeline "Main" (2 clips) and on the timeline "Hook 2" (2 clips). Delete those clips first.' }]);
    expect(plan.command).toEqual({ type: 'batch', label: 'Removed 2 files from the project', commands: [{ type: 'removeMedia', mediaId: 'm2' }, { type: 'removeMedia', mediaId: 'm3' }] });
    const entry = run(ed, plan.command!);
    expect(entry.summary).toBe('Removed 2 files from the project');
    expect(entry.author).toEqual(USER);
    expect(ids(ed)).toEqual(['m1']);
  });

  it('one Undo brings every removed file back, with its transcript, and Redo removes them again', () => {
    const ed = project();
    run(ed, { type: 'setTranscript', transcript: transcript('m2') });
    const before = ed.doc;
    run(ed, removeMediaPlan(ed.doc, ['m2', 'm3'], MEDIA.removedLine).command!);
    expect(ids(ed)).toEqual(['m1']);
    expect(ed.doc.transcripts).toBeUndefined();
    undo(ed);
    expect(ed.doc.media).toEqual(before.media);
    expect(ed.doc.transcripts).toEqual(before.transcripts);
    redo(ed);
    expect(ids(ed)).toEqual(['m1']);
  });

  it('one file is one plain command, and nothing in use gives no command at all', () => {
    const ed = project();
    expect(removeMediaPlan(ed.doc, ['m2'], MEDIA.removedLine).command).toEqual({ type: 'removeMedia', mediaId: 'm2' });
    const none = removeMediaPlan(ed.doc, ['m1', 'gone'], MEDIA.removedLine);
    expect(none.command).toBeNull();
    expect(none.removed).toEqual([]);
    expect(none.kept).toHaveLength(1);
  });

  it('a clip that comes back by Undo on another timeline brings its removed file back with it', () => {
    const ed = project();
    run(ed, { type: 'setTranscript', transcript: transcript('m1') });
    // On Hook 2: delete both clips of m1. On Main: the same. Now no timeline uses m1.
    ed.switchTimeline('tl_b');
    run(ed, { type: 'batch', label: 'Deleted 2 clips', commands: [{ type: 'deleteClip', clipId: 'c1' }, { type: 'deleteClip', clipId: 'c2' }] });
    ed.switchTimeline(MAIN_TIMELINE_ID);
    run(ed, { type: 'batch', label: 'Deleted 2 clips', commands: [{ type: 'deleteClip', clipId: 'c1' }, { type: 'deleteClip', clipId: 'c2' }] });
    run(ed, { type: 'removeMedia', mediaId: 'm1' });
    expect(ids(ed)).toEqual(['m2', 'm3']);
    // Undo on Hook 2 brings its clips back: they must not point at a file that is not in Media.
    ed.switchTimeline('tl_b');
    undo(ed);
    expect(ed.doc.clips.map((c) => c.mediaId)).toEqual(['m1', 'm1']);
    expect(ids(ed)).toEqual(['m1', 'm2', 'm3']);
    expect(ed.doc.transcripts?.map((t) => t.mediaId)).toEqual(['m1']);
    // And the file is in use again, so it cannot be removed.
    expect(() => run(ed, { type: 'removeMedia', mediaId: 'm1' })).toThrow(/still used on the timeline "Hook 2"/);
  });

  it('a clip that comes back by Redo on another timeline brings its removed file back too', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2') });
    duplicate(ed, 'tl_b', 'Hook 2', true);
    // Hook 2: add a clip of m2, then undo it (the step waits in Hook 2's redo).
    run(ed, { type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'm2', start: 300, in: 0, out: 60 } });
    undo(ed);
    ed.switchTimeline(MAIN_TIMELINE_ID);
    run(ed, { type: 'removeMedia', mediaId: 'm2' });
    expect(ids(ed)).toEqual(['m1']);
    ed.switchTimeline('tl_b');
    redo(ed);
    expect(ed.doc.clips.find((c) => c.id === 'x')?.mediaId).toBe('m2');
    expect(ids(ed)).toEqual(['m1', 'm2']);
  });

  it('the words say the file itself stays', () => {
    expect(MEDIA.remove).toBe('Remove from project');
    expect(MEDIA.removeHint(1)).toBe('The file stays on your computer.');
    expect(MEDIA.removeHint(3)).toBe('The files stay on your computer.');
    expect(MEDIA.removed(['a.mp4'])).toBe('Removed "a.mp4" from the project. The file is still on your computer.');
    expect(MEDIA.removed(['a.mp4', 'b.mp4'])).toBe('Removed 2 files from the project. The files are still on your computer.');
    expect(MEDIA.kept(['One.', 'Two.', 'Three.', 'Four.', 'Five.'])).toBe('One. Two. Three. 2 more files are still used too.');
    // The house rules for every word of the panel (docs/WORDING.md).
    const words = Object.entries(MEDIA).map(([key, v]) => (typeof v !== 'function' ? v : key === 'removed' || key === 'kept' ? (v as (list: string[]) => string)(['a.mp4', 'b.mp4']) : String((v as (...a: unknown[]) => unknown)(2, 'talk.mp4'))));
    for (const w of [...words, MEDIA.removed(['a.mp4']), MEDIA.kept(['One.'])]) {
      expect(w).not.toMatch(/—|!|\.\.\.|\bsound\b|\bdelete the file\b/i);
    }
  });
});

describe('selecting several rows', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  it('a click selects one row; Cmd or Ctrl+click adds and removes; the result is in the list\'s order', () => {
    let s = clickSelection(order, NO_SELECTION, 'c');
    expect(s).toEqual({ ids: ['c'], anchor: 'c' });
    s = clickSelection(order, s, 'a', { toggle: true });
    expect(s).toEqual({ ids: ['a', 'c'], anchor: 'a' });
    s = clickSelection(order, s, 'e', { toggle: true });
    expect(s.ids).toEqual(['a', 'c', 'e']);
    s = clickSelection(order, s, 'c', { toggle: true });
    expect(s.ids).toEqual(['a', 'e']);
    // A plain click starts over.
    expect(clickSelection(order, s, 'b')).toEqual({ ids: ['b'], anchor: 'b' });
  });

  it('Shift+click selects from the row clicked last, in either direction, and again from the same row', () => {
    let s = clickSelection(order, NO_SELECTION, 'b');
    s = clickSelection(order, s, 'd', { range: true });
    expect(s).toEqual({ ids: ['b', 'c', 'd'], anchor: 'b' });
    s = clickSelection(order, s, 'a', { range: true });
    expect(s).toEqual({ ids: ['a', 'b'], anchor: 'b' });
    // With nothing clicked before, the row itself.
    expect(clickSelection(order, NO_SELECTION, 'c', { range: true })).toEqual({ ids: ['c'], anchor: 'c' });
    // Cmd or Ctrl held too: the run is added to the selection.
    const more = clickSelection(order, { ids: ['a'], anchor: 'c' }, 'e', { range: true, toggle: true });
    expect(more.ids).toEqual(['a', 'c', 'd', 'e']);
  });

  it('select all, clear, and rows that left the list', () => {
    expect(selectAll(order, NO_SELECTION).ids).toEqual(order);
    expect(selectAll([], NO_SELECTION)).toEqual({ ids: [], anchor: null });
    expect(pruneSelection(['a', 'c'], { ids: ['a', 'b', 'c'], anchor: 'b' })).toEqual({ ids: ['a', 'c'], anchor: null });
    const same = { ids: ['a'], anchor: 'a' };
    expect(pruneSelection(order, same)).toBe(same);
    expect(clickSelection(order, same, 'zz')).toBe(same);
  });

  it('arrows move the selection, Shift+arrow grows it, and they stop at the ends', () => {
    let s = clickSelection(order, NO_SELECTION, 'b');
    const down = arrowSelection(order, s, 'b', 1, false)!;
    expect(down).toEqual({ sel: { ids: ['c'], anchor: 'c' }, focus: 'c' });
    s = down.sel;
    const grown = arrowSelection(order, s, 'c', 1, true)!;
    expect(grown.sel).toEqual({ ids: ['c', 'd'], anchor: 'c' });
    expect(arrowSelection(order, s, 'e', 1, false)).toBeNull();
    expect(arrowSelection(order, s, 'a', -1, false)).toBeNull();
    // From the list itself (no row focused): the first row going down, the last going up.
    expect(arrowSelection(order, NO_SELECTION, null, 1, false)!.focus).toBe('a');
    expect(arrowSelection(order, NO_SELECTION, null, -1, false)!.focus).toBe('e');
  });

  it('a right-click on a selected row keeps the selection; on another row it selects that one', () => {
    const s = { ids: ['a', 'c'], anchor: 'a' };
    expect(menuSelection(order, s, 'c')).toBe(s);
    expect(menuSelection(order, s, 'd')).toEqual({ ids: ['d'], anchor: 'd' });
  });
});

describe('adding files to the timeline', () => {
  let n = 0;
  const newId = (prefix: string) => `${prefix}_${(n += 1)}`;
  const apply = (ed: Editor, commands: CommandBody[]) => run(ed, commands.length === 1 ? commands[0] : { type: 'batch', label: MEDIA.addedLine(commands.length), commands });

  it('one file goes where it always went: the end of the first track of its kind, as one plain command', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2', 4) });
    const plan = addMediaPlan(ed.doc, ['m2'], { newId })!;
    expect(plan.commands).toEqual([{ type: 'addClip', clip: { id: plan.clipIds[0], trackId: 'v1', mediaId: 'm2', start: 300, in: 0, out: 120 }, house: true }]);
    expect(plan.insert).toBeUndefined();
    expect(addMediaPlan(ed.doc, ['nope'], { newId })).toBeNull();
  });

  it('several files go in the list\'s order, one after the other, as one undo step', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2', 4) });
    run(ed, { type: 'addMedia', media: media('m3', 2) });
    const before = ed.doc.clips;
    // The order asked for is the order on the timeline, not Media's own.
    const plan = addMediaPlan(ed.doc, ['m3', 'm1', 'm2'], { newId })!;
    apply(ed, plan.commands);
    const added = plan.clipIds.map((id) => ed.doc.clips.find((c) => c.id === id)!);
    expect(added.map((c) => [c.mediaId, c.start, c.out])).toEqual([
      ['m3', 300, 60],
      ['m1', 360, 300],
      ['m2', 660, 120],
    ]);
    expect(added.every((c) => c.trackId === 'v1')).toBe(true);
    undo(ed);
    expect(ed.doc.clips).toEqual(before);
  });

  it('files of both kinds each go to a track of their kind, made when there is none', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('song', 6, 'audio') });
    run(ed, { type: 'addMedia', media: media('m2', 4) });
    const plan = addMediaPlan(ed.doc, ['m2', 'song'], { newId })!;
    expect(plan.commands.map((c) => c.type)).toEqual(['addTrack', 'addClip', 'addClip']);
    apply(ed, plan.commands);
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!;
    expect(ed.doc.clips.find((c) => c.mediaId === 'song')).toMatchObject({ trackId: audio.id, start: 0, out: 180 });
    expect(ed.doc.clips.find((c) => c.mediaId === 'm2')).toMatchObject({ trackId: 'v1', start: 300 });
    // A project with its usual tracks: nothing is made.
    const usual = newProjectEditor();
    run(usual, { type: 'addMedia', media: media('song', 6, 'audio') });
    run(usual, { type: 'addMedia', media: media('m2', 4) });
    expect(addMediaPlan(usual.doc, ['m2', 'song'], { newId })!.commands.map((c) => c.type)).toEqual(['addClip', 'addClip']);
  });

  it('several files dropped on a spot that is taken go in after that clip, and the later clips move right by their whole length', () => {
    const ed = basicEditor();
    run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 300, in: 0, out: 100 } });
    run(ed, { type: 'addMedia', media: media('m2', 4) });
    run(ed, { type: 'addMedia', media: media('m3', 2) });
    run(ed, { type: 'addMedia', media: media('song', 6, 'audio') });
    const plan = addMediaPlan(ed.doc, ['m2', 'song', 'm3'], { trackId: 'v1', atFrame: 120, newId })!;
    expect(plan.insert).toMatchObject({ after: { id: 'c1' }, moved: 1 });
    apply(ed, plan.commands);
    const at = (id: string) => ed.doc.clips.find((c) => c.id === id)!;
    // m2 (120 frames) and m3 (60) right after c1; c2 moved right by 180.
    expect(plan.clipIds.map((id) => [at(id).mediaId, at(id).start])).toEqual([
      ['m2', 300],
      ['song', 0],
      ['m3', 420],
    ]);
    expect(at('c2').start).toBe(480);
    // The song does not fit a video track: it went to an audio track.
    expect(ed.doc.tracks.find((t) => t.id === at(plan.clipIds[1]).trackId)?.kind).toBe('audio');
    undo(ed);
    expect(at('c2').start).toBe(300);
    expect(ed.doc.clips).toHaveLength(2);
  });

  it('several files dropped on a free spot start exactly there', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2', 4) });
    run(ed, { type: 'addMedia', media: media('m3', 2) });
    const plan = addMediaPlan(ed.doc, ['m2', 'm3'], { trackId: 'v1', atFrame: 900, newId })!;
    expect(plan.insert).toBeUndefined();
    apply(ed, plan.commands);
    expect(plan.clipIds.map((id) => ed.doc.clips.find((c) => c.id === id)!.start)).toEqual([900, 1020]);
  });
});
