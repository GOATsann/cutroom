/**
 * Several timeline tabs at once: Delete and Duplicate from the tabs' menu act on every selected
 * tab as ONE command, so one Undo brings all of them back. Pure: the app dispatches what these
 * return, and a unit test runs them against the editor.
 */
import { copyName, timelineList, uniqueTimelineName, type CommandBody, type Doc } from '../../core';

/** The tabs: every timeline but the versions waiting for review, in tab order. */
export function tabIds(doc: Doc): string[] {
  return timelineList(doc)
    .filter((t) => !t.proposal)
    .map((t) => t.id);
}

/** May these tabs be deleted together? At least one timeline must stay. */
export function canDeleteTimelines(doc: Doc, ids: readonly string[]): boolean {
  const tabs = tabIds(doc);
  const gone = tabs.filter((id) => ids.includes(id));
  return gone.length > 0 && gone.length < tabs.length;
}

export interface DeleteTimelinesPlan {
  command: CommandBody;
  /** The names of the deleted timelines, in tab order. */
  names: string[];
}

/** Delete these tabs in one undo step. Null when none of them is a tab, or when no timeline would be left. */
export function deleteTimelinesPlan(doc: Doc, ids: readonly string[], label: (count: number) => string): DeleteTimelinesPlan | null {
  if (!canDeleteTimelines(doc, ids)) return null;
  const gone = timelineList(doc).filter((t) => !t.proposal && ids.includes(t.id));
  const commands: CommandBody[] = gone.map((t) => ({ type: 'removeTimeline', timelineId: t.id }));
  return { command: commands.length === 1 ? commands[0] : { type: 'batch', label: label(commands.length), commands }, names: gone.map((t) => t.name) };
}

export interface DuplicateTimelinesPlan {
  command: CommandBody;
  /** Each copy and the timeline it came from, in tab order. */
  copies: { from: string; id: string; name: string }[];
}

/**
 * A copy of each of these tabs in one undo step ("Main copy", "Hook 2 copy"...), added after the
 * last tab in the order of their originals. One copy is shown at once, as Duplicate always did;
 * several leave the tab on screen where it is.
 */
export function duplicateTimelinesPlan(doc: Doc, ids: readonly string[], newId: () => string, label: (count: number) => string): DuplicateTimelinesPlan | null {
  const from = timelineList(doc).filter((t) => !t.proposal && ids.includes(t.id));
  if (!from.length) return null;
  const taken = new Set<string>();
  const copies = from.map((t) => {
    // Two long names can shorten to the same copy name: the later one counts on.
    let name = copyName(doc, t.id);
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = uniqueTimelineName(doc, `${copyName(doc, t.id).slice(0, 56)} ${n}`);
    taken.add(name.toLowerCase());
    return { from: t.id, id: newId(), name };
  });
  const one = copies.length === 1;
  const commands: CommandBody[] = copies.map((c) => ({ type: 'addTimeline', timeline: { id: c.id, name: c.name }, from: c.from, ...(one ? { activate: true } : {}) }));
  return { command: one ? commands[0] : { type: 'batch', label: label(copies.length), commands }, copies };
}
