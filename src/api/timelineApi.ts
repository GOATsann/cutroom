/**
 * Timelines and proposals for agents. Each call is an ordinary command (core/timelines.ts),
 * so a script that makes three variants and edits each stays ONE undo step.
 */
import {
  CommandError,
  activeTimelineId,
  allTimelines,
  copyName,
  defaultTracks,
  newId,
  newTimelineName,
  previewMerge,
  timelineDuration,
  uniqueTimelineName,
  type Author,
  type CommandBody,
  type Doc,
  type Editor,
  type FullTimeline,
} from '../core';
import type { ProposalInfo, TimelineInfo } from './types';
import { currentExportTimeline, exportableTimelines, resolveExportTimelines } from '../shared/exportSelection';
import { exportUpscaleNote } from '../shared/export';

function fail(message: string): never {
  throw new CommandError(message);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function opts(v: unknown, what: string, allowed: string[]): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) fail(`${what} must be an object.`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`${what} has an unknown field "${k.slice(0, 40)}". Allowed: ${allowed.join(', ')}.`);
  return v;
}

/** A timeline by id, by name (case does not count) or as an object with an id. */
export function timelineByRef(doc: Doc, ref: unknown): FullTimeline {
  const list = allTimelines(doc);
  const key = typeof ref === 'string' ? ref : isObj(ref) && typeof ref.id === 'string' ? ref.id : fail('Pass a timeline id, its name, or a timeline object (with an id).');
  return (
    list.find((t) => t.id === key) ??
    list.find((t) => !t.proposal && t.name.toLowerCase() === key.toLowerCase()) ??
    fail(`No timeline "${key.slice(0, 60)}". cutroom.timelines.list() lists them.`)
  );
}

/** A timeline as agents read it. `shown`: the one the person sees; `editing`: the one this script edits. */
export function timelineInfo(doc: Doc, t: FullTimeline, shown: string): TimelineInfo {
  const info: TimelineInfo = {
    id: t.id,
    name: t.name,
    shown: t.id === shown,
    editing: t.id === activeTimelineId(doc),
    clips: t.data.clips.length,
    duration: timelineDuration({ ...doc, ...t.data }),
  };
  if (t.proposal) info.proposal = { of: t.proposal.of, by: t.proposal.by.name, changes: t.proposal.changes.length };
  return info;
}

/** Every visible timeline (proposals are listed by cutroom.proposals.list). */
export function timelineInfos(doc: Doc, shown: string): TimelineInfo[] {
  return allTimelines(doc)
    .filter((t) => !t.proposal)
    .map((t) => timelineInfo(doc, t, shown));
}

export function proposalInfo(doc: Doc, t: FullTimeline): ProposalInfo {
  const p = t.proposal ?? fail(`"${t.name}" is a timeline, not a version waiting for review.`);
  const parent = allTimelines(doc).find((x) => x.id === p.of);
  const plan = previewMerge(doc, t.id);
  return {
    id: t.id,
    name: t.name,
    of: p.of,
    ofName: parent?.name ?? '',
    by: p.by.name,
    changes: p.changes.map((c) => c.summary),
    clashes: plan.clashes.map((c) => ({ change: c.change, reason: c.reason })),
  };
}

/** What the session lends these calls. */
export interface TimelineContext {
  /** The script's own copy of the project (its active timeline is the one the script edits). */
  ed: Editor;
  author: Author;
  run(body: CommandBody, line?: (doc: Doc) => string): void;
  /** The timeline the person sees (and, with `id`, show this one when the script ends). */
  shown(id?: string): string;
  /**
   * Open the Export dialog with these timelines checked when the script ends. Null outside
   * the app (a project file with no window has no Export dialog).
   */
  openExport: ((ids: string[]) => void) | null;
}

type Handler = (...args: unknown[]) => unknown;

export function timelineHandlers(ctx: TimelineContext): [string, Handler][] {
  const doc = () => ctx.ed.doc;
  const info = (id: string) => timelineInfo(doc(), allTimelines(doc()).find((t) => t.id === id)!, ctx.shown());
  const nameArg = (v: unknown): string | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !v.trim() || v.length > 200) fail('A timeline name must be text.');
    return v;
  };
  const add = (from: string | undefined, name: string, proposal = false) => {
    const id = newId(proposal ? 'prop' : 'tl');
    const body: CommandBody = { type: 'addTimeline', timeline: { id, name }, ...(from !== undefined ? { from } : { tracks: defaultTracks() }), ...(proposal ? { proposal } : {}) };
    ctx.run(body);
    return id;
  };
  const own = (t: FullTimeline) => {
    if (t.proposal && (t.proposal.by.kind !== ctx.author.kind || t.proposal.by.name !== ctx.author.name)) fail(`That version is ${t.proposal.by.name}'s: only they or the person can drop it.`);
  };
  return [
    ['timelines.list', () => timelineInfos(doc(), ctx.shown())],
    [
      'timelines.create',
      (o) => {
        const a = opts(o, 'options', ['name', 'from']);
        const from = a.from !== undefined ? timelineByRef(doc(), a.from) : undefined;
        if (from?.proposal) fail('Copy a timeline, not a version waiting for review.');
        const asked = nameArg(a.name);
        const name = asked ? uniqueTimelineName(doc(), asked) : from ? copyName(doc(), from.id) : newTimelineName(doc());
        return info(add(from?.id, name));
      },
    ],
    [
      'timelines.duplicate',
      (ref, o) => {
        const a = opts(o, 'options', ['name']);
        const from = ref === undefined || ref === null ? allTimelines(doc()).find((t) => t.id === activeTimelineId(doc()))! : timelineByRef(doc(), ref);
        if (from.proposal) fail('Copy a timeline, not a version waiting for review.');
        const asked = nameArg(a.name);
        return info(add(from.id, asked ? uniqueTimelineName(doc(), asked) : copyName(doc(), from.id)));
      },
    ],
    [
      'timelines.rename',
      (ref, name) => {
        const t = timelineByRef(doc(), ref);
        const asked = nameArg(name) ?? fail('Give the new name.');
        ctx.run({ type: 'renameTimeline', timelineId: t.id, name: uniqueTimelineName(doc(), asked, t.id) });
        return info(t.id);
      },
    ],
    [
      'timelines.remove',
      (ref) => {
        const t = timelineByRef(doc(), ref);
        own(t);
        ctx.run({ type: 'removeTimeline', timelineId: t.id });
        if (ctx.shown() === t.id || !allTimelines(doc()).some((x) => x.id === ctx.shown())) ctx.shown(activeTimelineId(doc()));
      },
    ],
    [
      'timelines.show',
      (ref) => {
        const t = timelineByRef(doc(), ref);
        ctx.shown(t.id);
      },
    ],
    [
      'useTimeline',
      (ref) => {
        const t = timelineByRef(doc(), ref);
        ctx.ed.switchTimeline(t.id);
        return info(t.id);
      },
    ],
    [
      'openProposal',
      (o) => {
        const a = opts(o, 'options', ['timeline', 'name']);
        const from = a.timeline !== undefined ? timelineByRef(doc(), a.timeline) : allTimelines(doc()).find((t) => t.id === activeTimelineId(doc()))!;
        if (from.proposal) fail('This is a version already: edit it directly.');
        const asked = nameArg(a.name);
        const id = add(from.id, asked ?? `${ctx.author.name}'s version`, true);
        ctx.ed.switchTimeline(id);
        return info(id);
      },
    ],
    [
      'export',
      (o) => {
        const a = opts(o, 'options', ['timelines']);
        const open = ctx.openExport ?? fail('Exporting needs the Cutroom app open with this project (the person picks where the files go).');
        const all = allTimelines(doc());
        const list = exportableTimelines(all);
        let ids: string[];
        try {
          ids = a.timelines === undefined ? [currentExportTimeline(all.map((t) => ({ id: t.id, ...(t.proposal ? { proposal: { of: t.proposal.of } } : {}) })), ctx.shown())] : resolveExportTimelines(list, all.filter((t) => t.proposal), a.timelines);
        } catch (e) {
          fail(e instanceof Error ? e.message : String(e));
        }
        open(ids);
        const names = list.filter((t) => ids.includes(t.id)).map((t) => t.name);
        // An export sharper than the footage is said here (the person is asked when they press Export).
        const upscale = exportUpscaleNote(doc(), ids);
        return {
          timelines: names,
          note: `When this script ends, the Export dialog opens with ${names.length === 1 ? `"${names[0]}"` : `${names.length} timelines`} checked. The person checks the settings and starts it (${names.length === 1 ? 'they pick the file' : 'they pick one folder: a file per timeline, named after it'}).${upscale ? ` ${upscale}` : ''}`,
        };
      },
    ],
    ['proposals.list', () => allTimelines(doc()).filter((t) => t.proposal).map((t) => proposalInfo(doc(), t))],
    ['proposals.status', (ref) => proposalInfo(doc(), timelineByRef(doc(), ref))],
    [
      'proposals.discard',
      (ref) => {
        const t = timelineByRef(doc(), ref);
        if (!t.proposal) fail(`"${t.name}" is a timeline, not a version waiting for review. To delete a timeline, use cutroom.timelines.remove.`);
        own(t);
        ctx.run({ type: 'removeTimeline', timelineId: t.id });
        if (!allTimelines(doc()).some((x) => x.id === ctx.shown())) ctx.shown(activeTimelineId(doc()));
      },
    ],
  ];
}
