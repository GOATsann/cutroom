/**
 * Several timeline tabs at once: Delete and Duplicate act on every selected tab in ONE undo step,
 * and at least one timeline always stays.
 */
import { describe, expect, it } from 'vitest';
import { MAIN_TIMELINE_ID, timelineData, timelineList, type Editor } from '../../src/core';
import { NO_SELECTION, clickSelection } from '../../src/renderer/src/listSelection';
import { canDeleteTimelines, deleteTimelinesPlan, duplicateTimelinesPlan, tabIds } from '../../src/renderer/src/timelineTabs';
import { TIMELINES } from '../../src/renderer/src/strings';
import { AGENT, USER, basicEditor, run } from './helpers';

const undo = (ed: Editor) => ed.undo({ author: USER, baseVersion: ed.version });
const names = (ed: Editor) =>
  timelineList(ed.doc)
    .filter((t) => !t.proposal)
    .map((t) => t.name);

/** Main, Hook 2, Hook 3 and Hook 4 (copies of Main), Main shown. */
function project(): Editor {
  const ed = basicEditor();
  for (const n of [2, 3, 4]) run(ed, { type: 'addTimeline', timeline: { id: `tl_${n}`, name: `Hook ${n}` }, from: MAIN_TIMELINE_ID });
  return ed;
}

describe('deleting several timelines', () => {
  it('is one step: one Undo brings all of them back, in their places', () => {
    const ed = project();
    const before = ed.history.length;
    const plan = deleteTimelinesPlan(ed.doc, ['tl_4', 'tl_2'], TIMELINES.deletedLine)!;
    expect(plan.names).toEqual(['Hook 2', 'Hook 4']);
    expect(plan.command).toEqual({ type: 'batch', label: 'Deleted 2 timelines', commands: [{ type: 'removeTimeline', timelineId: 'tl_2' }, { type: 'removeTimeline', timelineId: 'tl_4' }] });
    const entry = run(ed, plan.command);
    expect(entry.summary).toBe('Deleted 2 timelines');
    expect(ed.history.length).toBe(before + 1);
    expect(names(ed)).toEqual(['Main', 'Hook 3']);
    undo(ed);
    expect(names(ed)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4']);
    expect(timelineData(ed.doc, 'tl_2')!.clips.map((c) => c.id)).toEqual(['c1']);
    expect(timelineData(ed.doc, 'tl_4')!.clips.map((c) => c.id)).toEqual(['c1']);
  });

  it('with the shown timeline among them, a timeline that stays is shown, and Undo shows it again', () => {
    const ed = project();
    ed.switchTimeline('tl_3');
    run(ed, deleteTimelinesPlan(ed.doc, ['tl_3', 'tl_4', MAIN_TIMELINE_ID], TIMELINES.deletedLine)!.command);
    expect(names(ed)).toEqual(['Hook 2']);
    expect(ed.activeTimeline).toBe('tl_2');
    undo(ed);
    expect(names(ed)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4']);
    expect(ed.activeTimeline).toBe('tl_3');
  });

  it('at least one timeline stays: every tab at once is refused, by the plan and by the core', () => {
    const ed = project();
    const all = tabIds(ed.doc);
    expect(all).toEqual([MAIN_TIMELINE_ID, 'tl_2', 'tl_3', 'tl_4']);
    expect(canDeleteTimelines(ed.doc, all)).toBe(false);
    expect(deleteTimelinesPlan(ed.doc, all, TIMELINES.deletedLine)).toBeNull();
    expect(canDeleteTimelines(ed.doc, all.slice(1))).toBe(true);
    expect(canDeleteTimelines(ed.doc, [])).toBe(false);
    expect(canDeleteTimelines(ed.doc, ['gone'])).toBe(false);
    // The core's own rule, whatever asks: the step is refused whole and nothing is deleted.
    expect(() => run(ed, { type: 'batch', label: 'Deleted 4 timelines', commands: all.map((id) => ({ type: 'removeTimeline' as const, timelineId: id })) })).toThrow(/keeps at least one timeline/);
    expect(names(ed)).toHaveLength(4);
  });

  it('one tab is the plain command it always was; a version waiting for review is not a tab', () => {
    const ed = project();
    expect(deleteTimelinesPlan(ed.doc, ['tl_2'], TIMELINES.deletedLine)!.command).toEqual({ type: 'removeTimeline', timelineId: 'tl_2' });
    ed.apply({ type: 'addTimeline', timeline: { id: 'p1', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true }, { author: AGENT, baseVersion: ed.version });
    expect(tabIds(ed.doc)).not.toContain('p1');
    expect(deleteTimelinesPlan(ed.doc, ['p1'], TIMELINES.deletedLine)).toBeNull();
  });
});

describe('duplicating several timelines', () => {
  it('is one step: a copy of each after the last tab, and one Undo takes all the copies away', () => {
    const ed = project();
    let n = 0;
    const plan = duplicateTimelinesPlan(ed.doc, ['tl_3', MAIN_TIMELINE_ID], () => `copy_${(n += 1)}`, TIMELINES.duplicatedLine)!;
    expect(plan.copies).toEqual([
      { from: MAIN_TIMELINE_ID, id: 'copy_1', name: 'Main copy' },
      { from: 'tl_3', id: 'copy_2', name: 'Hook 3 copy' },
    ]);
    const before = ed.history.length;
    const entry = run(ed, plan.command);
    expect(entry.summary).toBe('Duplicated 2 timelines');
    expect(ed.history.length).toBe(before + 1);
    expect(names(ed)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4', 'Main copy', 'Hook 3 copy']);
    expect(timelineData(ed.doc, 'copy_2')!.clips.map((c) => c.id)).toEqual(['c1']);
    // The tab on screen stays where it is.
    expect(ed.activeTimeline).toBe(MAIN_TIMELINE_ID);
    undo(ed);
    expect(names(ed)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4']);
  });

  it('one tab is the plain command it always was (the copy is shown)', () => {
    const ed = project();
    const plan = duplicateTimelinesPlan(ed.doc, ['tl_2'], () => 'copy', TIMELINES.duplicatedLine)!;
    expect(plan.command).toEqual({ type: 'addTimeline', timeline: { id: 'copy', name: 'Hook 2 copy' }, from: 'tl_2', activate: true });
    expect(duplicateTimelinesPlan(ed.doc, ['gone'], () => 'x', TIMELINES.duplicatedLine)).toBeNull();
  });

  it('copies of long names that shorten to the same name each get their own', () => {
    const ed = basicEditor();
    const long = 'A very long timeline name that goes on and on and on, take';
    run(ed, { type: 'addTimeline', timeline: { id: 'l1', name: `${long} 1` }, from: MAIN_TIMELINE_ID });
    run(ed, { type: 'addTimeline', timeline: { id: 'l2', name: `${long} 2` }, from: MAIN_TIMELINE_ID });
    let n = 0;
    const plan = duplicateTimelinesPlan(ed.doc, ['l1', 'l2'], () => `copy_${(n += 1)}`, TIMELINES.duplicatedLine)!;
    expect(new Set(plan.copies.map((c) => c.name.toLowerCase())).size).toBe(2);
    run(ed, plan.command);
    expect(names(ed)).toHaveLength(5);
  });
});

describe('selecting tabs', () => {
  const order = [MAIN_TIMELINE_ID, 'tl_2', 'tl_3', 'tl_4'];
  it('Cmd or Ctrl+click starts from the tab on screen; Shift+click selects the run from it', () => {
    // What the tabs do on the first Cmd or Ctrl+click: the shown tab is part of the selection.
    const first = clickSelection(order, { ids: [MAIN_TIMELINE_ID], anchor: MAIN_TIMELINE_ID }, 'tl_3', { toggle: true });
    expect(first.ids).toEqual([MAIN_TIMELINE_ID, 'tl_3']);
    // And on the first Shift+click: from the shown tab to the clicked one.
    const run3 = clickSelection(order, { ids: [], anchor: MAIN_TIMELINE_ID }, 'tl_3', { range: true });
    expect(run3.ids).toEqual([MAIN_TIMELINE_ID, 'tl_2', 'tl_3']);
    expect(clickSelection(order, NO_SELECTION, 'tl_2').ids).toEqual(['tl_2']);
  });

  it('the menu says how many it acts on', () => {
    expect(TIMELINES.duplicateMany(3)).toBe('Duplicate 3 timelines');
    expect(TIMELINES.deleteMany(3)).toBe('Delete 3 timelines');
    expect(TIMELINES.deletedMany(3)).toBe('Deleted 3 timelines.');
    expect(TIMELINES.keepOne).toBe('A project keeps at least one timeline.');
  });
});
