/**
 * Timelines: the shapes, limits and checks, apart from the logic in timelines.ts so the
 * project file checks (validate.ts) can use them without importing the editing code.
 *
 * Pure: no Node or browser imports.
 */
import { CommandError, type CommandBody } from './commands';
import { safeProjectName } from './projectName';
import type { ArchivedComment, Author, Clip, Comment, Track } from './types';

export const MAIN_TIMELINE_ID = 'main';
export const MAIN_TIMELINE_NAME = 'Main';
/** Timelines per project (proposals count). */
export const MAX_TIMELINES = 40;
/** Versions waiting for review (proposals) per project, on top of the timelines. */
export const MAX_VERSIONS = 10;
/** The largest project file Cutroom writes or opens (the main process uses the same number). */
export const MAX_PROJECT_FILE_BYTES = 32 * 1024 * 1024;
/** Timeline names are file names too (an export of several names each file after its timeline). */
export const TIMELINE_NAME_MAX = 60;
/** Commands a proposal records (the change set its merge replays). */
export const MAX_PROPOSAL_COMMANDS = 20_000;

/** What each timeline has of its own. */
export interface TimelineData {
  tracks: Track[];
  clips: Clip[];
  comments: Comment[];
  archivedComments: ArchivedComment[];
}

/** One change made inside a proposal: its History line and the commands it ran (replayed by the merge). */
export interface ProposalChange {
  /** The History entry that made it. */
  id: string;
  summary: string;
  by: Author;
  commands: CommandBody[];
}

/** A proposal: a copy of timeline `of` that an agent (or the person) edits, to accept or reject later. */
export interface Proposal {
  of: string;
  by: Author;
  createdAt: string;
  changes: ProposalChange[];
}

/** A timeline as the project file keeps it. The active one has no data here (it is the doc's own tracks, clips...). */
export interface TimelineEntry extends Partial<TimelineData> {
  id: string;
  name: string;
  proposal?: Proposal;
}

/** A timeline with its data, wherever it is kept. */
export interface FullTimeline {
  id: string;
  name: string;
  proposal?: Proposal;
  data: TimelineData;
}

/** Commands about timelines themselves (handled by the Editor around applyCommand). */
export type TimelineCommand =
  /**
   * A new timeline: a copy of `from` (Duplicate; every clip keeps its id, so a proposal's commands
   * replay onto the original), or empty with `tracks`. `proposal`: a hidden copy to edit and then
   * accept or reject. `activate`: show it now.
   */
  | { type: 'addTimeline'; timeline: { id: string; name: string }; from?: string; tracks?: Track[]; proposal?: boolean; activate?: boolean }
  | { type: 'renameTimeline'; timelineId: string; name: string }
  /** Delete a timeline (its proposals go with it). The last visible timeline can't be deleted. */
  | { type: 'removeTimeline'; timelineId: string }
  /** Run these commands on that timeline (in a batch, the next commands are back on the batch's own). */
  | { type: 'onTimeline'; timelineId: string; commands: CommandBody[] }
  /** Apply a proposal's change set onto its timeline as it is now (what can't apply is listed), then drop the copy. */
  | { type: 'acceptProposal'; proposalId: string };

export const TIMELINE_COMMANDS: readonly TimelineCommand['type'][] = ['addTimeline', 'renameTimeline', 'removeTimeline', 'onTimeline', 'acceptProposal'];

export function isTimelineCommand(body: CommandBody): body is TimelineCommand {
  return (TIMELINE_COMMANDS as readonly string[]).includes(body.type);
}

/** Does the command (or a batch) change timelines or name one? */
export function hasTimelineCommand(body: CommandBody): boolean {
  return isTimelineCommand(body) || (body.type === 'batch' && body.commands.some(isTimelineCommand));
}

function fail(message: string): never {
  throw new CommandError(message);
}

/** A timeline name as typed, made safe (it is a file name when exported): empty when nothing usable is left. */
export function cleanTimelineName(raw: unknown): string {
  return typeof raw === 'string' ? safeProjectName(raw, TIMELINE_NAME_MAX) : '';
}

// ------------------------------------------------------------------ checks

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Check a timeline command from an untrusted caller (validate.ts calls this; `inner` checks nested commands). */
export function validateTimelineCommand(o: Record<string, unknown>, depth: number, inner: (raw: unknown, depth: number) => CommandBody): TimelineCommand {
  const type = o.type as TimelineCommand['type'];
  const only = (allowed: string[]) => {
    for (const k of Object.keys(o)) if (k !== 'type' && !allowed.includes(k)) fail(`Command "${type}" has an unknown field "${k.slice(0, 40)}".`);
  };
  const id = (v: unknown, what: string): string => (typeof v === 'string' && ID_RE.test(v) ? v : fail(`${what} must be an id (letters, digits, "_" and "-").`));
  const name = (v: unknown): string => {
    if (typeof v !== 'string' || v.length > 400) fail('A timeline name must be text.');
    const clean = cleanTimelineName(v);
    if (!clean) fail('A timeline needs a name.');
    return clean;
  };
  const bool = (v: unknown, what: string): boolean => (typeof v === 'boolean' ? v : fail(`${what} must be true or false.`));
  switch (type) {
    case 'addTimeline': {
      only(['timeline', 'from', 'tracks', 'proposal', 'activate']);
      const t = o.timeline;
      if (!t || typeof t !== 'object' || Array.isArray(t)) fail('timeline must be { id, name }.');
      const tt = t as Record<string, unknown>;
      for (const k of Object.keys(tt)) if (k !== 'id' && k !== 'name') fail(`timeline has an unknown field "${k.slice(0, 40)}".`);
      const body: Extract<TimelineCommand, { type: 'addTimeline' }> = { type, timeline: { id: id(tt.id, 'timeline.id'), name: name(tt.name) } };
      if (o.from !== undefined) body.from = id(o.from, 'from');
      if (o.tracks !== undefined) {
        if (!Array.isArray(o.tracks) || o.tracks.length > 500) fail('tracks must be a list of tracks.');
        body.tracks = o.tracks.map((tr) => (inner({ type: 'addTrack', track: tr }, 1) as { track: Track }).track);
      }
      if (o.proposal !== undefined) body.proposal = bool(o.proposal, 'proposal');
      if (o.activate !== undefined) body.activate = bool(o.activate, 'activate');
      return body;
    }
    case 'renameTimeline':
      only(['timelineId', 'name']);
      return { type, timelineId: id(o.timelineId, 'timelineId'), name: name(o.name) };
    case 'removeTimeline':
      only(['timelineId']);
      return { type, timelineId: id(o.timelineId, 'timelineId') };
    case 'acceptProposal':
      only(['proposalId']);
      return { type, proposalId: id(o.proposalId, 'proposalId') };
    case 'onTimeline': {
      only(['timelineId', 'commands']);
      if (depth > 1) fail('A timeline change cannot be nested that deep.');
      if (!Array.isArray(o.commands) || o.commands.length === 0 || o.commands.length > 5000) fail('onTimeline needs a list of commands (1 to 5,000).');
      const commands = o.commands.map((sub) => {
        const c = inner(sub, depth + 1);
        if (isTimelineCommand(c)) fail('onTimeline runs edits on one timeline; timeline changes go next to it, not inside.');
        return c;
      });
      return { type, timelineId: id(o.timelineId, 'timelineId'), commands };
    }
    default:
      return fail(`Unknown command type "${String(type).slice(0, 40)}".`);
  }
}

/** Checks the `timelines` list of a project file; `bare` validates one timeline's data as a whole project file would. */
export function validateTimelines(
  raw: unknown,
  rawActive: unknown,
  fileFail: (m: string) => never,
  bare: (data: Record<string, unknown>) => TimelineData,
  inner: (raw: unknown) => CommandBody,
  author: (raw: unknown) => Author,
): { timelines: TimelineEntry[]; activeTimeline: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TIMELINES + MAX_VERSIONS) fileFail(`timelines must be a list of 1 to ${MAX_TIMELINES + MAX_VERSIONS}.`);
  if (typeof rawActive !== 'string' || !ID_RE.test(rawActive)) fileFail('activeTimeline must be the id of a timeline.');
  const seen = new Set<string>();
  const names = new Set<string>();
  const out: TimelineEntry[] = raw.map((v, i) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fileFail(`timelines[${i}] must be an object.`);
    const o = v as Record<string, unknown>;
    const allowed = ['id', 'name', 'proposal', 'tracks', 'clips', 'comments', 'archivedComments'];
    for (const k of Object.keys(o)) if (!allowed.includes(k)) fileFail(`timelines[${i}] has an unknown field "${k.slice(0, 40)}".`);
    if (typeof o.id !== 'string' || !ID_RE.test(o.id)) fileFail(`timelines[${i}].id must be an id.`);
    if (seen.has(o.id)) fileFail('two timelines share one id.');
    seen.add(o.id);
    const name = typeof o.name === 'string' ? cleanTimelineName(o.name) : '';
    if (!name || name !== o.name) fileFail(`timelines[${i}].name must be a timeline name.`);
    const entry: TimelineEntry = { id: o.id, name };
    if (o.proposal !== undefined) {
      const p = o.proposal as Record<string, unknown>;
      if (!p || typeof p !== 'object' || typeof p.of !== 'string' || typeof p.createdAt !== 'string' || p.createdAt.length > 64 || !Array.isArray(p.changes)) fileFail(`timelines[${i}].proposal is damaged.`);
      let count = 0;
      const changes = (p.changes as unknown[]).map((cv, j) => {
        const c = cv as Record<string, unknown>;
        if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !ID_RE.test(c.id) || typeof c.summary !== 'string' || c.summary.length > 2000 || !Array.isArray(c.commands)) fileFail(`timelines[${i}].proposal.changes[${j}] is damaged.`);
        count += c.commands.length;
        if (count > MAX_PROPOSAL_COMMANDS) fileFail(`timelines[${i}].proposal holds too many changes.`);
        let commands: CommandBody[];
        try {
          commands = (c.commands as unknown[]).map((x) => inner(x));
        } catch (e) {
          return fileFail(`timelines[${i}].proposal.changes[${j}]: ${(e as Error).message}`);
        }
        return { id: c.id, summary: c.summary, by: author(c.by), commands };
      });
      entry.proposal = { of: p.of, by: author(p.by), createdAt: p.createdAt, changes };
    } else if (names.has(name.toLowerCase())) fileFail(`two timelines are called "${name}".`);
    if (!entry.proposal) names.add(name.toLowerCase());
    const hasData = ['tracks', 'clips', 'comments', 'archivedComments'].some((k) => o[k] !== undefined);
    if (o.id === rawActive) {
      if (hasData) fileFail('the active timeline keeps its data in the project itself, not in its timelines entry.');
    } else {
      Object.assign(entry, bare(o));
    }
    return entry;
  });
  if (!seen.has(rawActive)) fileFail('activeTimeline names no timeline.');
  for (const t of out) if (t.proposal && (!seen.has(t.proposal.of) || out.find((x) => x.id === t.proposal!.of)?.proposal)) fileFail(`the version "${t.name}" was made from a timeline that is not there.`);
  if (!out.some((t) => !t.proposal)) fileFail('the project has no timeline (only versions waiting for review).');
  return { timelines: out, activeTimeline: rawActive };
}
