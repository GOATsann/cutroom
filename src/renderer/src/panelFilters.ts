/**
 * The right-side panels' Filter menus (Comments, History, Tasks). One menu per panel holds
 * every choice (what to show, who wrote it, This timeline or All timelines); the button says what is
 * on and carries a dot when it is not on the defaults. The choices are kept per panel for the session
 * (the App's state), never in the project.
 */
import { allTimelines, hasSeveralTimelines, type Author, type Doc, type ScopePlace, type TimelineScope } from '../../core';
import type { TaskView } from '../../shared/tasks';
import { PANEL_FILTER } from './strings';

export type NoteShow = 'open' | 'markers' | 'resolved';
export type AuthorFilter = 'all' | 'user' | 'agent';
export type TaskState = 'all' | 'running' | 'finished';

export interface CommentsFilter {
  show: NoteShow;
  from: AuthorFilter;
  scope: TimelineScope;
}
export interface HistoryFilter {
  from: AuthorFilter;
  scope: TimelineScope;
}
export interface TasksFilter {
  state: TaskState;
  scope: TimelineScope;
}
export interface PanelFilters {
  comments: CommentsFilter;
  history: HistoryFilter;
  tasks: TasksFilter;
}

export const DEFAULT_FILTERS: PanelFilters = {
  comments: { show: 'open', from: 'all', scope: 'this' },
  history: { from: 'all', scope: 'this' },
  tasks: { state: 'all', scope: 'this' },
};

/** The scope a panel uses: a project with one timeline has nothing else to show. */
export function effectiveScope(doc: Pick<Doc, 'timelines'>, scope: TimelineScope): TimelineScope {
  return hasSeveralTimelines(doc) ? scope : 'this';
}

/**
 * How many choices differ from the defaults (the button's dot). The timeline choice counts only while
 * it can be seen (a project with several timelines).
 */
export function changedCount<K extends keyof PanelFilters>(panel: K, f: PanelFilters[K], several: boolean): number {
  const d = DEFAULT_FILTERS[panel] as unknown as Record<string, unknown>;
  return Object.entries(f as unknown as Record<string, unknown>).filter(([k, v]) => (k !== 'scope' || several) && d[k] !== v).length;
}

/** Notes by who wrote them. */
export function byAuthor(filter: AuthorFilter, author: Pick<Author, 'kind'>): boolean {
  return filter === 'all' || author.kind === filter;
}

const SHOW_LABEL: Record<NoteShow, string> = { open: PANEL_FILTER.open, markers: PANEL_FILTER.markers, resolved: PANEL_FILTER.resolved };
const FROM_LABEL: Record<AuthorFilter, string> = { all: PANEL_FILTER.everyone, user: PANEL_FILTER.you, agent: PANEL_FILTER.agentsShort };
const STATE_LABEL: Record<TaskState, string> = { all: PANEL_FILTER.allTasks, running: PANEL_FILTER.running, finished: PANEL_FILTER.finished };
const SCOPE_LABEL: Record<TimelineScope, string> = { this: PANEL_FILTER.thisTimeline, all: PANEL_FILTER.allTimelines };

/** What the Filter button says is on: "Open · This timeline", "You · All timelines". */
export function filterSummary<K extends keyof PanelFilters>(panel: K, f: PanelFilters[K], several: boolean): string {
  const parts: string[] = [];
  if (panel === 'comments') {
    const c = f as CommentsFilter;
    parts.push(SHOW_LABEL[c.show]);
    if (c.from !== 'all') parts.push(FROM_LABEL[c.from]);
  } else if (panel === 'history') parts.push(FROM_LABEL[(f as HistoryFilter).from]);
  else parts.push(STATE_LABEL[(f as TasksFilter).state]);
  if (several) parts.push(SCOPE_LABEL[f.scope]);
  return parts.join(' · ');
}

/** A row's timeline tag: "Hook B", or "Main · Claude's version". */
export function placeLabel(place: ScopePlace | null): string {
  if (!place) return PANEL_FILTER.deleted;
  return place.version ? PANEL_FILTER.version(place.name, place.version.by) : place.name;
}

/**
 * The timeline a task belongs to, when it belongs to one: an animation render whose clip is on one
 * timeline (or a version of it). Exports, preview copies and cut-outs work on the project's shared
 * files, so they belong to none.
 */
export function taskPlace(doc: Doc, task: Pick<TaskView, 'kind' | 'subject'>): ScopePlace | null {
  if (task.kind !== 'animation' || !task.subject || !hasSeveralTimelines(doc)) return null;
  const all = allTimelines(doc);
  const using = all.filter((t) => t.data.clips.some((c) => c.mediaId === task.subject));
  if (using.length !== 1) return null;
  const t = using[0];
  const shown = doc.activeTimeline ?? 'main';
  if (!t.proposal) return { id: t.id, name: t.name, shown: t.id === shown };
  const base = all.find((x) => x.id === t.proposal!.of);
  return { id: t.id, name: base?.name ?? t.name, version: { of: t.proposal.of, by: t.proposal.by.name }, shown: t.id === shown };
}

/** The tasks a filter shows, each with its timeline. This timeline leaves out only tasks of other timelines. */
export function tasksInScope(doc: Doc, tasks: readonly TaskView[], f: TasksFilter): { task: TaskView; place: ScopePlace | null }[] {
  const scope = effectiveScope(doc, f.scope);
  return tasks
    .map((task) => ({ task, place: taskPlace(doc, task) }))
    .filter(({ place }) => scope === 'all' || !place || place.shown)
    .filter(({ task }) => f.state === 'all' || (f.state === 'running') === (task.state === 'running' || task.state === 'waiting'));
}
