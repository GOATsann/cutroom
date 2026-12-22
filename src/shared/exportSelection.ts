/**
 * Which timelines an export makes: the Export dialog's "Timelines" checkboxes. Every
 * timeline is listed in tab order; Claude's versions waiting for review (proposals) never are. The
 * timeline shown is checked by default (a proposal shown counts as the timeline it was made from);
 * the set checked last for a project wins while the app runs. Pure, so the dialog, the agent call
 * and the tests share it.
 */

export interface ExportableTimeline {
  id: string;
  name: string;
  /** Its length in seconds (the Export dialog shows it on the timeline's row). */
  seconds?: number;
}

/** The timelines an export can make, in tab order (proposals left out). */
export function exportableTimelines(list: readonly { id: string; name: string; proposal?: { of: string } | unknown }[]): ExportableTimeline[] {
  return list.filter((t) => !t.proposal).map((t) => ({ id: t.id, name: t.name }));
}

/** The timeline "this timeline" means: the one shown, or the one a shown proposal was made from. */
export function currentExportTimeline(list: readonly { id: string; proposal?: { of: string } }[], shownId: string): string {
  const shown = list.find((t) => t.id === shownId);
  return shown?.proposal ? shown.proposal.of : shownId;
}

/** Ids kept in tab order, without duplicates or ids that are not (or no longer) timelines. */
export function inTabOrder(timelines: readonly ExportableTimeline[], ids: Iterable<string>): string[] {
  const want = new Set(ids);
  return timelines.filter((t) => want.has(t.id)).map((t) => t.id);
}

/**
 * The checked set when the dialog opens: `pick` (an agent's or "all") first, else the set checked last
 * for this project (what is left of it), else the current timeline.
 */
export function initialExportSelection(timelines: readonly ExportableTimeline[], current: string, o: { pick?: readonly string[] | 'all' | null; remembered?: readonly string[] | null } = {}): string[] {
  if (o.pick === 'all') return timelines.map((t) => t.id);
  if (o.pick) {
    const picked = inTabOrder(timelines, o.pick);
    if (picked.length) return picked;
  }
  if (o.remembered) {
    const kept = inTabOrder(timelines, o.remembered);
    if (kept.length) return kept;
  }
  return inTabOrder(timelines, [current]).length ? [current] : timelines.slice(0, 1).map((t) => t.id);
}

/** Check or uncheck one timeline (the result stays in tab order). */
export function toggleExportTimeline(timelines: readonly ExportableTimeline[], selected: readonly string[], id: string, on: boolean): string[] {
  const next = new Set(selected);
  if (on) next.add(id);
  else next.delete(id);
  return inTabOrder(timelines, next);
}

/**
 * Where the files go: none checked, nothing to do; one, the usual save dialog (named after the
 * timeline when the project has several); several, one folder picked once, a file per timeline.
 */
export function exportTargetFor(count: number): 'none' | 'file' | 'folder' {
  return count <= 0 ? 'none' : count === 1 ? 'file' : 'folder';
}

/**
 * An agent's `timelines` (cutroom.export): "all", or a list of ids or names (case does not
 * count). Returns the ids in tab order; an unknown one or a proposal is an error the agent reads.
 */
export function resolveExportTimelines(timelines: readonly ExportableTimeline[], proposals: readonly { id: string; name: string }[], arg: unknown): string[] {
  if (arg === 'all') return timelines.map((t) => t.id);
  if (!Array.isArray(arg) || arg.length === 0) throw new Error('timelines is "all" or a list of timeline ids or names.');
  if (arg.length > 200) throw new Error('At most 200 timelines.');
  const ids: string[] = [];
  for (const ref of arg) {
    const key = typeof ref === 'string' ? ref : typeof ref === 'object' && ref !== null && typeof (ref as { id?: unknown }).id === 'string' ? (ref as { id: string }).id : null;
    if (key === null) throw new Error('Each timeline is its id, its name, or a timeline object (with an id).');
    const t = timelines.find((x) => x.id === key) ?? timelines.find((x) => x.name.toLowerCase() === key.toLowerCase());
    if (!t) {
      if (proposals.some((p) => p.id === key)) throw new Error(`"${key.slice(0, 60)}" is a version waiting for review: accept it first, then export its timeline.`);
      throw new Error(`No timeline "${key.slice(0, 60)}". cutroom.timelines.list() lists them.`);
    }
    ids.push(t.id);
  }
  return inTabOrder(timelines, ids);
}
