/**
 * Timelines: several timelines in one project, as in Premiere and Resolve. The use case is
 * trial reels: variants of one video (different hooks) side by side, each exported on its own.
 *
 * - Every timeline is a FULLY INDEPENDENT copy: its own tracks, clips, comments and archived
 *   comments. An edit to one never changes another. All timelines share the project's settings
 *   (name, size, frame rate), its media and its transcripts.
 * - The shape on disk keeps today's: `doc.tracks`, `doc.clips`, `doc.comments` and
 *   `doc.archivedComments` are the ACTIVE timeline (so every command, the preview, the export and
 *   other code keep working on "the timeline" as before). `doc.timelines` lists every timeline in tab
 *   order; each entry but the active one carries its own data. A project without `timelines` (every
 *   project from before timelines existed) is one timeline called "Main".
 * - A proposal (Claude's version of a timeline) is a timeline copy with `proposal` set: hidden from
 *   the tabs, edited like any timeline, and merged back by replaying its recorded commands onto the
 *   person's current timeline (`mergeProposal`).
 *
 * Pure: no Node or browser imports.
 */
import { short } from './apply';
import { CommandError, type CommandBody } from './commands';
import { firstFreeName } from './projectName';
import type { Author, Clip, Comment, Doc } from './types';
import {
  MAIN_TIMELINE_ID,
  MAIN_TIMELINE_NAME,
  MAX_PROPOSAL_COMMANDS,
  MAX_TIMELINES,
  MAX_VERSIONS,
  TIMELINE_NAME_MAX,
  cleanTimelineName,
  type FullTimeline,
  type Proposal,
  type ProposalChange,
  type TimelineCommand,
  type TimelineData,
  type TimelineEntry,
} from './timelineChecks';

export * from './timelineChecks';


function fail(message: string): never {
  throw new CommandError(message);
}

// ------------------------------------------------------------------ reading

export function activeTimelineId(doc: Pick<Doc, 'activeTimeline'>): string {
  return doc.activeTimeline ?? MAIN_TIMELINE_ID;
}

export function timelineDataOf(doc: TimelineData): TimelineData {
  return { tracks: doc.tracks, clips: doc.clips, comments: doc.comments, archivedComments: doc.archivedComments };
}

/** Every timeline in tab order, with its data (the active one's from the doc's own fields). */
export function allTimelines(doc: Doc): FullTimeline[] {
  const active = activeTimelineId(doc);
  const list = doc.timelines ?? [{ id: MAIN_TIMELINE_ID, name: MAIN_TIMELINE_NAME }];
  return list.map((t) => {
    const data = t.id === active ? timelineDataOf(doc) : { tracks: t.tracks ?? [], clips: t.clips ?? [], comments: t.comments ?? [], archivedComments: t.archivedComments ?? [] };
    return { id: t.id, name: t.name, ...(t.proposal ? { proposal: t.proposal } : {}), data };
  });
}

/** Id, name and proposal of every timeline, in tab order (no data). */
export function timelineList(doc: Doc): { id: string; name: string; proposal?: Proposal }[] {
  return (doc.timelines ?? [{ id: MAIN_TIMELINE_ID, name: MAIN_TIMELINE_NAME }]).map((t) => ({ id: t.id, name: t.name, ...(t.proposal ? { proposal: t.proposal } : {}) }));
}

export function hasTimeline(doc: Doc, id: string): boolean {
  return timelineList(doc).some((t) => t.id === id);
}

export function findTimeline(doc: Doc, id: string): FullTimeline | undefined {
  return allTimelines(doc).find((t) => t.id === id);
}

/** A timeline's data (undefined when there is no such timeline). */
export function timelineData(doc: Doc, id: string): TimelineData | undefined {
  if (id === activeTimelineId(doc)) return timelineDataOf(doc);
  return findTimeline(doc, id)?.data;
}

/** The project's shared part: settings, media, transcripts and the kit. */
export function sharedOf(doc: Doc): Pick<Doc, 'settings' | 'media' | 'transcripts' | 'kit'> {
  return { settings: doc.settings, media: doc.media, ...(doc.transcripts ? { transcripts: doc.transcripts } : {}), ...(doc.kit ? { kit: doc.kit } : {}) };
}

/**
 * The project as one plain timeline: the shared part and that timeline's data, without the
 * `timelines` list. Commands run on this (they never see the other timelines).
 */
export function bareTimeline(doc: Doc, id: string): Doc {
  if (!doc.timelines && id === MAIN_TIMELINE_ID) return doc;
  const data = timelineData(doc, id) ?? fail(noTimeline(id));
  return { ...sharedOf(doc), ...data };
}

export function noTimeline(id: string): string {
  return `There is no timeline "${short(id, 40)}" (it may have been deleted). Read the project again.`;
}

/**
 * Put a project back together from the shared part of `shared`, the timelines in `list` (tab
 * order) and the active one. A project with only the "Main" timeline gets the plain shape of
 * every project from before timelines existed (no `timelines`).
 */
export function buildDoc(shared: Doc, list: readonly FullTimeline[], active: string): Doc {
  const act = list.find((t) => t.id === active) ?? list.find((t) => !t.proposal) ?? list[0];
  const { timelines: _t, activeTimeline: _a, ...rest } = shared;
  const out: Doc = { ...rest, ...act.data };
  const plain = list.length === 1 && act.id === MAIN_TIMELINE_ID && act.name === MAIN_TIMELINE_NAME && !act.proposal;
  if (!plain) {
    out.timelines = list.map((t) => {
      const meta: TimelineEntry = { id: t.id, name: t.name, ...(t.proposal ? { proposal: t.proposal } : {}) };
      return t.id === act.id ? meta : { ...meta, ...t.data };
    });
    out.activeTimeline = act.id;
  }
  return out;
}

/** The same project with another timeline active (shown). Pure: nothing else changes. */
export function viewOf(doc: Doc, id: string): Doc {
  if (id === activeTimelineId(doc)) return doc;
  const list = allTimelines(doc);
  if (!list.some((t) => t.id === id)) fail(noTimeline(id));
  return buildDoc(doc, list, id);
}

/** The project after a timeline's data changed (`bare` is what a command made of it; its shared part is taken too). */
export function withTimelineData(doc: Doc, id: string, bare: Doc): Doc {
  if (!doc.timelines && id === MAIN_TIMELINE_ID) return bare;
  const list = allTimelines(doc).map((t) => (t.id === id ? { ...t, data: timelineDataOf(bare) } : t));
  return buildDoc(bare, list, activeTimelineId(doc));
}

/** Same timeline (same data, name and proposal) in both projects, or absent from both. */
export function sameTimeline(a: Doc, b: Doc, id: string): boolean {
  const x = findTimeline(a, id);
  const y = findTimeline(b, id);
  if (!x || !y) return !x && !y;
  return (
    x.name === y.name &&
    x.proposal === y.proposal &&
    x.data.tracks === y.data.tracks &&
    x.data.clips === y.data.clips &&
    x.data.comments === y.data.comments &&
    x.data.archivedComments === y.data.archivedComments
  );
}

/** Media every timeline uses (clips and hidden captions), by id. */
export function mediaInUse(doc: Doc): Map<string, string[]> {
  const used = new Map<string, string[]>();
  for (const t of allTimelines(doc)) {
    const add = (c: Clip) => {
      if (!c.mediaId) return;
      const list = used.get(c.mediaId) ?? [];
      if (!list.includes(t.id)) list.push(t.id);
      used.set(c.mediaId, list);
    };
    for (const c of t.data.clips) {
      add(c);
      for (const h of c.hiddenCaptions ?? []) add(h);
    }
  }
  return used;
}

/** One timeline that uses a file in Media, and how many of its clips do. */
export interface MediaUse {
  timeline: string;
  /** The timeline's name (a version waiting for review: the name of the timeline it was made from). */
  name: string;
  clips: number;
  /** Set on a version waiting for review: whose it is. */
  versionBy?: string;
}

/** Where a file in Media is used: every timeline with clips of it (tab order; versions waiting for review too). */
export function mediaUses(doc: Doc, mediaId: string): MediaUse[] {
  const all = allTimelines(doc);
  const out: MediaUse[] = [];
  for (const t of all) {
    let clips = 0;
    for (const c of t.data.clips) {
      if (c.mediaId === mediaId) clips += 1;
      for (const h of c.hiddenCaptions ?? []) if (h.mediaId === mediaId) clips += 1;
    }
    if (!clips) continue;
    const of = t.proposal ? all.find((x) => x.id === t.proposal!.of) : undefined;
    out.push({ timeline: t.id, name: t.proposal ? (of?.name ?? t.name) : t.name, clips, ...(t.proposal ? { versionBy: t.proposal.by.name } : {}) });
  }
  return out;
}

/** The files in Media that no timeline uses (their ids, in Media's order). */
export function unusedMedia(doc: Doc): string[] {
  const used = mediaInUse(doc);
  return doc.media.filter((m) => !used.has(m.id)).map((m) => m.id);
}

/**
 * Why a file can't be removed from the project, or null when no timeline uses it:
 * `"talk.mp4" is still used on the timeline "Main" (3 clips) and on the timeline "Hook 2" (1 clip). Delete those clips first.`
 */
export function mediaUseRefusal(doc: Doc, mediaId: string): string | null {
  const uses = mediaUses(doc, mediaId);
  if (!uses.length) return null;
  const name = doc.media.find((m) => m.id === mediaId)?.name ?? mediaId;
  const where = uses.map((u) => `on ${u.versionBy ? `${u.versionBy}'s version of "${short(u.name, 40)}"` : `the timeline "${short(u.name, 40)}"`} (${u.clips} clip${u.clips === 1 ? '' : 's'})`);
  const list = where.length > 1 ? `${where.slice(0, -1).join(', ')} and ${where[where.length - 1]}` : where[0];
  const total = uses.reduce((n, u) => n + u.clips, 0);
  return `"${short(name, 60)}" is still used ${list}. Delete ${total === 1 ? 'that clip' : 'those clips'} first.`;
}

/** Find a comment on any timeline. */
export function findCommentAnywhere(doc: Doc, id: string): Comment | undefined {
  for (const t of allTimelines(doc)) {
    const c = t.data.comments.find((x) => x.id === id);
    if (c) return c;
  }
  return undefined;
}

// ------------------------------------------------------------------ names

/** Visible timelines with this name (case does not count). Proposals are hidden, so their names never clash. */
function nameTaken(doc: Doc, name: string, except?: string): boolean {
  const n = name.toLowerCase();
  return timelineList(doc).some((t) => !t.proposal && t.id !== except && t.name.toLowerCase() === n);
}

/** The name, or the name with the first free number ("Main 2"), so every visible timeline has its own. */
export function uniqueTimelineName(doc: Doc, name: string, except?: string): string {
  const clean = cleanTimelineName(name) || 'Timeline';
  return firstFreeName(clean, (c) => nameTaken(doc, c, except));
}

/** The name a copy of a timeline gets: "Main copy", "Main copy 2"... */
export function copyName(doc: Doc, of: string): string {
  const base = timelineList(doc).find((t) => t.id === of)?.name ?? 'Timeline';
  return uniqueTimelineName(doc, `${base.slice(0, TIMELINE_NAME_MAX - 5)} copy`);
}

/** The name a new empty timeline gets: "Timeline 2", "Timeline 3"... */
export function newTimelineName(doc: Doc): string {
  const n = timelineList(doc).filter((t) => !t.proposal).length + 1;
  return uniqueTimelineName(doc, `Timeline ${n}`);
}

// ------------------------------------------------------------------ timeline commands (pure parts)

/** A new timeline (a copy, an empty one or a proposal). */
export function addTimeline(doc: Doc, body: Extract<TimelineCommand, { type: 'addTimeline' }>, by: Author, at: string): Doc {
  const list = allTimelines(doc);
  // Versions waiting for review are hidden, so they never count against the timelines.
  if (body.proposal) {
    if (list.filter((t) => t.proposal).length >= MAX_VERSIONS) fail(`There are already ${MAX_VERSIONS} versions waiting. Accept or reject one first.`);
  } else if (list.filter((t) => !t.proposal).length >= MAX_TIMELINES) fail(`A project can hold ${MAX_TIMELINES} timelines. Delete one you no longer need first.`);
  const { id } = body.timeline;
  if (list.some((t) => t.id === id)) fail('A timeline with that id already exists.');
  const name = cleanTimelineName(body.timeline.name);
  if (!name) fail('A timeline needs a name.');
  if (!body.proposal && nameTaken(doc, name)) fail(`There is already a timeline called "${name}". Pick another name.`);
  let data: TimelineData;
  let source: FullTimeline | undefined;
  if (body.from !== undefined) {
    if (body.tracks) fail('A copy takes its tracks from the timeline it copies.');
    source = list.find((t) => t.id === body.from) ?? fail(noTimeline(body.from));
    // The same lists: nothing is ever changed in place, so the copy is independent from here on.
    data = { ...source.data };
  } else {
    if (body.proposal) fail('A version is a copy of a timeline: say which one ("from").');
    const tracks = body.tracks ?? [];
    if (new Set(tracks.map((t) => t.id)).size !== tracks.length) fail('Two tracks of the new timeline share one id.');
    data = { tracks, clips: [], comments: [], archivedComments: [] };
  }
  let proposal: Proposal | undefined;
  if (body.proposal) {
    if (source!.proposal) fail(`A version can only be made from a timeline, not from ${source!.proposal.by.name}'s version.`);
    proposal = { of: source!.id, by, createdAt: at, changes: [] };
  }
  const entry: FullTimeline = { id, name, ...(proposal ? { proposal } : {}), data };
  // New timelines and copies go last (variants made one after another stay in order).
  return buildDoc(doc, [...list, entry], body.activate && !proposal ? id : activeTimelineId(doc));
}

export function renameTimeline(doc: Doc, timelineId: string, raw: string): Doc {
  const list = allTimelines(doc);
  const t = list.find((x) => x.id === timelineId) ?? fail(noTimeline(timelineId));
  const name = cleanTimelineName(raw);
  if (!name) fail('A timeline needs a name.');
  if (!t.proposal && nameTaken(doc, name, t.id)) fail(`There is already a timeline called "${name}". Pick another name.`);
  if (name === t.name) fail(`The timeline is already called "${name}".`);
  return buildDoc(doc, list.map((x) => (x.id === timelineId ? { ...x, name } : x)), activeTimelineId(doc));
}

/** Delete a timeline and the proposals made from it. The timeline shown next: its neighbor (a proposal: its own timeline). */
export function removeTimeline(doc: Doc, timelineId: string): Doc {
  const list = allTimelines(doc);
  const t = list.find((x) => x.id === timelineId) ?? fail(noTimeline(timelineId));
  const visible = list.filter((x) => !x.proposal);
  if (!t.proposal && visible.length <= 1) fail('A project keeps at least one timeline.');
  const gone = new Set([t.id, ...list.filter((x) => x.proposal?.of === t.id).map((x) => x.id)]);
  const rest = list.filter((x) => !gone.has(x.id));
  let active = activeTimelineId(doc);
  if (gone.has(active)) {
    if (t.proposal && !gone.has(t.proposal.of)) active = t.proposal.of;
    else {
      const i = visible.findIndex((x) => x.id === t.id);
      const left = visible.slice(0, i).reverse().find((x) => !gone.has(x.id));
      active = (left ?? visible.slice(i + 1).find((x) => !gone.has(x.id)) ?? rest[0]).id;
    }
  }
  return buildDoc(doc, rest, active);
}

/** A proposal's change set, recorded: the commands that landed on it, under the step that made them. */
export function recordProposalChange(doc: Doc, proposalId: string, change: ProposalChange): Doc {
  const list = allTimelines(doc);
  const t = list.find((x) => x.id === proposalId);
  if (!t?.proposal) return doc;
  const count = t.proposal.changes.reduce((n, c) => n + c.commands.length, 0) + change.commands.length;
  if (count > MAX_PROPOSAL_COMMANDS) fail(`${t.proposal.by.name}'s version can hold ${MAX_PROPOSAL_COMMANDS.toLocaleString('en-US')} changes. Accept or reject it, then start a new one.`);
  const proposal: Proposal = { ...t.proposal, changes: [...t.proposal.changes, change] };
  return buildDoc(doc, list.map((x) => (x.id === proposalId ? { ...x, proposal } : x)), activeTimelineId(doc));
}

// ------------------------------------------------------------------ the merge

/** A change of a proposal that could not apply (all or part of it), and why. */
export interface MergeClash {
  /** The change's History line. */
  change: string;
  /** Why (the first refusal, in the editor's words). */
  reason: string;
  /** How many of its commands could not apply. */
  skipped: number;
}

export interface MergePlan {
  /** The commands that apply, in order (one undo step on the person's timeline). */
  applied: CommandBody[];
  clashes: MergeClash[];
  /** Changes that applied in full. */
  clean: number;
  /** The person's timeline with everything that applied (a plain one-timeline project). */
  bare: Doc;
}

export const VERSION_GONE = 'That version is gone (it was accepted, rejected or undone).';

/** Commands a version records for its merge: not the ones about shared things (media, transcripts), which are the project's already. */
export function replayed(command: CommandBody): boolean {
  return command.type !== 'addMedia' && command.type !== 'setTranscript' && command.type !== 'swapAnimation';
}

/**
 * An animation's render landed (its placeholder `from` became `to`): the versions' recorded commands
 * name the render from now on, so Accept puts the rendered clip on the person's timeline.
 */
export function remapVersionMedia(doc: Doc, from: string, to: string): { doc: Doc; changed: string[] } {
  const map = (c: CommandBody): CommandBody => {
    if (c.type === 'addClip' && c.clip.mediaId === from) return { ...c, clip: { ...c.clip, mediaId: to } };
    if ((c.type === 'replaceClipMedia' || c.type === 'replaceClipSource') && c.mediaId === from) return { ...c, mediaId: to };
    return c;
  };
  const changed: string[] = [];
  const list = allTimelines(doc).map((t) => {
    if (!t.proposal) return t;
    let any = false;
    const changes = t.proposal.changes.map((ch) => {
      const commands = ch.commands.map((c) => {
        const m = map(c);
        if (m !== c) any = true;
        return m;
      });
      return any ? { ...ch, commands } : ch;
    });
    if (!any) return t;
    changed.push(t.id);
    return { ...t, proposal: { ...t.proposal, changes } };
  });
  return changed.length ? { doc: buildDoc(doc, list, activeTimelineId(doc)), changed } : { doc, changed };
}

/**
 * The merge rule (kept simple and predictable):
 *
 * 1. A proposal records every command that ran on it, in order, grouped by the step that made
 *    them (one script, one undo step).
 * 2. Accept replays those commands, one by one, onto the person's timeline AS IT IS NOW. Commands
 *    name clips by id, and a copy keeps every clip's id, so "trim clip X" trims the same clip.
 * 3. A command that can't apply there (a clip the person deleted, a spot that is now taken, a track
 *    that is gone) is skipped and listed with the editor's reason; the rest still apply. A later
 *    command that needed the skipped one's result fails the same way and is listed with it.
 * 4. What is shared needs no replay: media and transcripts are the project's, already there.
 *
 * `applyOne` applies one command to a plain timeline (it throws CommandError when it can't).
 */
export function mergeProposal(doc: Doc, proposalId: string, applyOne: (bare: Doc, command: CommandBody) => Doc): MergePlan {
  const p = findTimeline(doc, proposalId);
  if (!p?.proposal) fail(VERSION_GONE);
  const parent = p.proposal.of;
  if (!hasTimeline(doc, parent)) fail('The timeline this proposal was made from is gone.');
  let bare = bareTimeline(doc, parent);
  const applied: CommandBody[] = [];
  const clashes: MergeClash[] = [];
  let clean = 0;
  for (const change of p.proposal.changes) {
    let skipped = 0;
    let reason = '';
    for (const command of change.commands) {
      // Shared already: the file is in Media, the transcript is saved.
      if (command.type === 'addMedia' && bare.media.some((m) => m.id === command.media.id)) continue;
      if (command.type === 'setTranscript') continue;
      if (command.type === 'swapAnimation') continue;
      try {
        bare = applyOne(bare, command);
        applied.push(command);
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        skipped += 1;
        if (!reason) reason = e.message;
      }
    }
    if (skipped) clashes.push({ change: change.summary, reason, skipped });
    else clean += 1;
  }
  return { applied, clashes, clean, bare };
}

/** One line per clash, for a toast or a History line: "Trimmed the intro: That clip is not on the timeline." */
export function describeClashes(clashes: readonly MergeClash[]): string {
  return clashes.map((c) => `${short(c.change, 60).replace(/\.$/, '')}: ${c.reason.replace(/\.$/, '')}`).join('. ');
}

/** What changed between two timelines, clip by clip (for the proposal's short list). */
export function timelineDiff(a: TimelineData, b: TimelineData): { added: number; removed: number; changed: number } {
  const before = new Map(a.clips.map((c) => [c.id, c]));
  const after = new Map(b.clips.map((c) => [c.id, c]));
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [id, c] of after) {
    const old = before.get(id);
    if (!old) added += 1;
    else if (old !== c) changed += 1;
  }
  for (const id of before.keys()) if (!after.has(id)) removed += 1;
  return { added, removed, changed };
}

// ------------------------------------------------------------------ History lines

export function describeTimelineCommand(doc: Doc, body: TimelineCommand, by?: Author): string {
  const name = (id: string) => timelineList(doc).find((t) => t.id === id)?.name ?? 'a timeline';
  switch (body.type) {
    case 'addTimeline':
      if (body.proposal) return `Started ${by?.name ?? 'a'}'s version of "${short(name(body.from ?? ''), 40)}"`.replace("a's version", 'a version');
      return body.from !== undefined ? `Duplicated the timeline "${short(name(body.from), 40)}" as "${short(body.timeline.name, 40)}"` : `Added the timeline "${short(body.timeline.name, 40)}"`;
    case 'renameTimeline':
      return `Renamed the timeline "${short(name(body.timelineId), 40)}" to "${short(body.name, 40)}"`;
    case 'removeTimeline': {
      const t = timelineList(doc).find((x) => x.id === body.timelineId);
      return t?.proposal ? `Rejected ${t.proposal.by.name}'s version` : `Deleted the timeline "${short(name(body.timelineId), 40)}"`;
    }
    case 'onTimeline':
      return `Edited the timeline "${short(name(body.timelineId), 40)}"`;
    case 'acceptProposal': {
      const t = timelineList(doc).find((x) => x.id === body.proposalId);
      return t?.proposal ? `Accepted ${t.proposal.by.name}'s version` : 'Accepted a version';
    }
  }
}

