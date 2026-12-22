/**
 * Notes and History lines by timeline. The Comments and History panels (and agents'
 * `comments.list` and `history` reads) show the timeline on screen ("This timeline", the default)
 * or every timeline at once ("All timelines").
 *
 * - A note belongs to the timeline it is on. A duplicate copies its timeline's notes (with the same
 *   ids), and each copy is a to-do of its own: both are listed, each under its own timeline.
 * - Claude's version (a proposal) is not a tab. In All, its notes show under its timeline with a
 *   "Claude's version" tag, and only the ones its timeline does not have: a version starts as a
 *   copy, so the rest are the timeline's own notes, listed once (with the timeline's).
 * - History lines carry the timeline they landed on (`timeline`; a one-timeline project's lines have
 *   none and are all Main's). A line on Claude's version shows under its timeline with the tag.
 * - What needs the person (the rail's Comments badge) is their own open comments, never markers and
 *   never an agent's notes (`personComments`), on every timeline.
 *
 * Pure: no Node or browser imports.
 */
import { notePlace } from './notes';
import { activeTimelineId, allTimelines } from './timelines';
import { MAIN_TIMELINE_ID, type FullTimeline } from './timelineChecks';
import { personComments, type ArchivedComment, type Clip, type Comment, type Doc, type HistoryEntry } from './types';

export type TimelineScope = 'this' | 'all';

/** Where a listed item is: its timeline (a version: the version itself, `of` and `by` say whose). */
export interface ScopePlace {
  /** The timeline's id (Claude's version: the version's own id). */
  id: string;
  /** The tab's name (Claude's version: its timeline's name). */
  name: string;
  /** Claude's version: the timeline it is a version of, and who made it. */
  version?: { of: string; by: string };
  /** It is the timeline on screen. */
  shown: boolean;
}

export interface ScopedNote {
  comment: Comment;
  place: ScopePlace;
  /** Its clip on its timeline (undefined when the clip is gone). */
  clip?: Clip;
  /** Its time on its timeline, in frames (0 when its clip is gone). */
  at: number;
  /** The end of a range on its timeline (exclusive), when it is a range. */
  end?: number;
  /** A range across clips: the clip under its end (undefined on the timeline itself). */
  endClip?: Clip;
}

export interface ScopedArchived {
  archived: ArchivedComment;
  place: ScopePlace;
}

export interface ScopedEntry {
  entry: HistoryEntry;
  /** null: a timeline that was deleted since. */
  place: ScopePlace | null;
}

function placeOf(t: FullTimeline, names: Map<string, string>, shown: string): ScopePlace {
  return t.proposal
    ? { id: t.id, name: names.get(t.proposal.of) ?? t.name, version: { of: t.proposal.of, by: t.proposal.by.name }, shown: t.id === shown }
    : { id: t.id, name: t.name, shown: t.id === shown };
}

/** The timelines in a scope: the one shown, or every timeline in tab order, each followed by its versions. */
export function timelinesInScope(doc: Doc, scope: TimelineScope): FullTimeline[] {
  const list = allTimelines(doc);
  const shown = activeTimelineId(doc);
  if (scope === 'this') return list.filter((t) => t.id === shown);
  const out: FullTimeline[] = [];
  for (const t of list) {
    if (t.proposal) continue;
    out.push(t, ...list.filter((p) => p.proposal?.of === t.id));
  }
  // (A version whose timeline is gone cannot be: deleting a timeline deletes its versions.)
  for (const t of list) if (!out.includes(t)) out.push(t);
  return out;
}

/** Where each timeline in a scope is (id, tab name, version), by id. */
function places(doc: Doc, list: readonly FullTimeline[]): Map<string, ScopePlace> {
  const all = allTimelines(doc);
  const names = new Map(all.filter((t) => !t.proposal).map((t) => [t.id, t.name]));
  const shown = activeTimelineId(doc);
  return new Map(list.map((t) => [t.id, placeOf(t, names, shown)]));
}

/** What a version has of its own: not the notes (or archived notes) its timeline has too. */
function ownOf(doc: Doc, t: FullTimeline, scope: TimelineScope): { comments: Comment[]; archived: ArchivedComment[] } {
  const base = scope === 'all' && t.proposal ? allTimelines(doc).find((x) => x.id === t.proposal!.of) : undefined;
  if (!base) return { comments: t.data.comments, archived: t.data.archivedComments };
  const ids = new Set([...base.data.comments.map((c) => c.id), ...base.data.archivedComments.map((a) => a.comment.id)]);
  const gone = new Set(base.data.archivedComments.map((a) => `${a.comment.id} ${a.commandId}`));
  return { comments: t.data.comments.filter((c) => !ids.has(c.id)), archived: t.data.archivedComments.filter((a) => !gone.has(`${a.comment.id} ${a.commandId}`)) };
}

/** The notes (comments and markers) in a scope: timeline by timeline in tab order, each in time order. */
export function notesInScope(doc: Doc, scope: TimelineScope): ScopedNote[] {
  const list = timelinesInScope(doc, scope);
  const where = places(doc, list);
  const out: ScopedNote[] = [];
  for (const t of list) {
    const clips = new Map(t.data.clips.map((c) => [c.id, c]));
    const notes = ownOf(doc, t, scope).comments.map((comment) => {
      const clip = clips.get(comment.clipId);
      const spot = notePlace(clips, comment);
      const endClip = comment.endClipId ? clips.get(comment.endClipId) : undefined;
      return { comment, place: where.get(t.id)!, clip, at: spot?.start ?? 0, ...(spot?.end !== undefined ? { end: spot.end } : {}), ...(endClip ? { endClip } : {}) };
    });
    out.push(...notes.sort((a, b) => a.at - b.at));
  }
  return out;
}

/** The comments that left the timelines in a scope (resolved, cut away...), newest first. */
export function archivedInScope(doc: Doc, scope: TimelineScope): ScopedArchived[] {
  const list = timelinesInScope(doc, scope);
  const where = places(doc, list);
  const out: (ScopedArchived & { n: number })[] = [];
  for (const t of list) for (const archived of ownOf(doc, t, scope).archived) out.push({ archived, place: where.get(t.id)!, n: out.length });
  // Newest first; one timeline's list is in the order they left (the same time keeps it).
  return out
    .sort((a, b) => (a.archived.archivedAt < b.archived.archivedAt ? 1 : a.archived.archivedAt > b.archived.archivedAt ? -1 : b.n - a.n))
    .map(({ archived, place }) => ({ archived, place }));
}

/** The timeline a History line landed on (a one-timeline project's lines: Main). */
export function entryTimeline(h: Pick<HistoryEntry, 'timeline'>): string {
  return h.timeline ?? MAIN_TIMELINE_ID;
}

/** History lines in a scope, in History's order (oldest first), each with where it landed. */
export function historyInScope(history: readonly HistoryEntry[], doc: Doc, scope: TimelineScope): ScopedEntry[] {
  const all = allTimelines(doc);
  const where = places(doc, all);
  const shown = activeTimelineId(doc);
  return history.filter((h) => scope === 'all' || entryTimeline(h) === shown).map((entry) => ({ entry, place: where.get(entryTimeline(entry)) ?? null }));
}

/** The person's open comments in a scope (what the rail's badge counts, on every timeline). */
export function openPersonComments(doc: Doc, scope: TimelineScope): number {
  return personComments(notesInScope(doc, scope).map((n) => n.comment)).length;
}

/** The project has more than one timeline (or a version waiting), so the scope switch shows. */
export function hasSeveralTimelines(doc: Pick<Doc, 'timelines'>): boolean {
  return (doc.timelines?.length ?? 1) > 1;
}
