import { clipProblem } from './clipRules';
import { applyCommand, clipTitle, describeCommand, describeNotes, describeVoidNotes, type ApplyNote } from './apply';
import { tidyTransitions } from './transition';
import { markEditAuthors } from './edits';
import { rangeProblem, rangeProblemText } from './ranges';
import { CommandError, StaleVersionError, type CommandBody } from './commands';
import { newId } from './ids';
import { LIMITS, assertWithinLimits, isValidId, validateAuthor, validateCommand, validateProjectFile } from './validate';
import { applySwapAnimation } from './animation';
import {
  activeTimelineId,
  addTimeline,
  allTimelines,
  bareTimeline,
  buildDoc,
  describeClashes,
  describeTimelineCommand,
  findCommentAnywhere,
  hasTimeline,
  hasTimelineCommand,
  isTimelineCommand,
  mediaInUse,
  mediaUseRefusal,
  mergeProposal,
  remapVersionMedia,
  replayed,
  MAX_PROJECT_FILE_BYTES,
  VERSION_GONE,
  type MergePlan,
  noTimeline,
  recordProposalChange,
  removeTimeline,
  renameTimeline,
  sameTimeline,
  timelineData,
  timelineList,
  viewOf,
  withTimelineData,
  type TimelineCommand,
} from './timelines';

function containsAddMedia(body: CommandBody): boolean {
  return body.type === 'addMedia' || body.type === 'swapAnimation' || (body.type === 'batch' && body.commands.some(containsAddMedia));
}

/** Comments a command changes or deletes (resolving is allowed to anyone: it keeps the comment in history). */
function commentEdits(body: CommandBody): string[] {
  if (body.type === 'editComment' || body.type === 'deleteComment' || body.type === 'setNoteKind' || body.type === 'setMarkerColor') return [body.commentId];
  return body.type === 'batch' ? body.commands.flatMap(commentEdits) : [];
}

/** Is `path` the folder `dir` or inside it? (Either slash, so it works for every system's paths.) */
function isUnder(path: string, dir: string): boolean {
  if (!path.startsWith(dir)) return false;
  const next = path.charAt(dir.length);
  return next === '' || next === '/' || next === '\\' || dir.endsWith('/') || dir.endsWith('\\');
}

/** A path after folders moved: under the first `from` it is in, now under its `to` (else unchanged). */
export function movedPath(path: string, moves: readonly { from: string; to: string }[]): string {
  for (const m of moves) if (m.from && m.to && isUnder(path, m.from)) return m.to + path.slice(m.from.length);
  return path;
}

function isDoc(v: unknown): v is Doc {
  if (typeof v !== 'object' || v === null) return false;
  const d = v as Record<string, unknown>;
  return (
    typeof d.settings === 'object' &&
    d.settings !== null &&
    ['media', 'tracks', 'clips', 'comments', 'archivedComments'].every((k) => Array.isArray(d[k]))
  );
}
import {
  PROJECT_SCHEMA,
  type Author,
  type Doc,
  type HistoryEntry,
  type MediaItem,
  type ProjectFile,
  type Track,
  type TrackKind,
} from './types';

export interface ApplyOptions {
  author: Author;
  /**
   * The project version the caller's change is based on. If the project has
   * moved on since, the command is refused with StaleVersionError.
   */
  baseVersion: number;
  /** Optional fixed command id (otherwise one is generated). */
  id?: string;
  /**
   * The timeline the command edits: default the active one. Timeline commands
   * (`onTimeline`, `addTimeline`...) inside it can reach others.
   */
  timeline?: string;
  /**
   * Set only by the host's own media import, after it probed the file and
   * granted access to it. Agents cannot add raw media items without it.
   */
  viaImport?: boolean;
}

export interface EditorOptions {
  /** Clock for timestamps; tests pass a fixed one. */
  now?: () => Date;
}

interface UndoFrame {
  entryId: string;
  before: Doc;
  after: Doc;
  /** Timelines the step changed: undo puts these back as they were in `before`. */
  touched: string[];
  /** A step that added, removed or showed timelines: the timeline shown before it, and after it. */
  from?: string;
  land?: string;
}

/** What one command did while it ran (the Editor's bookkeeping for timelines). */
interface RunState {
  ctx: { commandId: string; author: Author; timestamp: string; notes: ApplyNote[] };
  touched: Set<string>;
  /** Commands that landed on proposals, by proposal id (recorded as that proposal's change). */
  proposals: Map<string, CommandBody[]>;
  /** A merge's clashes (Accept), said in the History line. */
  clashes: string[];
}

function flattenCommands(body: CommandBody): CommandBody[] {
  return body.type === 'batch' ? body.commands.flatMap(flattenCommands) : [body];
}

function multiTimeline(a: Doc, b: Doc): boolean {
  return Boolean(a.timelines || b.timelines);
}

/** The project file's size in bytes, as it would be saved now (a project with several timelines can grow fast). */
function projectBytes(doc: Doc, history: readonly HistoryEntry[]): number {
  return new TextEncoder().encode(JSON.stringify({ schema: PROJECT_SCHEMA, version: 0, doc, history })).length;
}

/** The timeline a step only edits (an onTimeline, or a batch of onTimelines on one timeline), or null. */
function editsOneTimeline(body: CommandBody): string | null {
  if (body.type === 'onTimeline') return body.timelineId;
  if (body.type !== 'batch' || !body.commands.length) return null;
  const ids = new Set(body.commands.map((c) => (c.type === 'onTimeline' ? c.timelineId : '')));
  const [only] = [...ids];
  return ids.size === 1 && only ? only : null;
}

/**
 * A clip the step changed on `timeline` (a History row on another timeline goes there): the
 * first clip a command names that is still there after it, else the first clip it added. Undefined
 * when it changed no clip that is still there (a delete, a track rename).
 */
function stepClip(body: CommandBody, before: Doc, after: Doc, timeline: string): string | undefined {
  const now = timelineData(after, timeline)?.clips;
  if (!now?.length) return undefined;
  const ids = new Set(now.map((c) => c.id));
  const walk = (b: CommandBody): string | undefined => {
    if (b.type === 'batch') {
      for (const x of b.commands) {
        const id = walk(x);
        if (id) return id;
      }
      return undefined;
    }
    if (b.type === 'onTimeline') return b.timelineId === timeline ? walk({ type: 'batch', label: '', commands: b.commands }) : undefined;
    const o = b as unknown as Record<string, unknown>;
    const named = [o.newClipId, o.clipId, Array.isArray(o.clipIds) ? o.clipIds[0] : undefined, (o.clip as { id?: unknown } | undefined)?.id, (o.comment as { clipId?: unknown } | undefined)?.clipId, o.holdClipId];
    return named.find((x): x is string => typeof x === 'string' && ids.has(x));
  };
  const named = walk(body);
  if (named) return named;
  const was = new Set((timelineData(before, timeline)?.clips ?? []).map((c) => c.id));
  return now.find((c) => !was.has(c.id))?.id;
}

function sameSettings(a: Doc['settings'], b: Doc['settings']): boolean {
  return a === b || (a.name === b.name && a.fps === b.fps && a.width === b.width && a.height === b.height && a.autoName === b.autoName && a.sizePicked === b.sizePicked);
}

/**
 * The shared part after a step on some timelines is undone (or redone) while other timelines
 * changed since: what the step changed comes back (`from` to `to`), and everything else stays as
 * it is now. Media the step added goes only when no timeline uses it any more.
 */
function mergeShared(now: Doc, from: Doc, to: Doc, restored: Doc): Pick<Doc, 'settings' | 'media' | 'transcripts' | 'kit'> {
  const settings = sameSettings(now.settings, from.settings) ? to.settings : now.settings;
  let media = now.media;
  if (from.media !== to.media) {
    const fromById = new Map(from.media.map((m) => [m.id, m]));
    const toById = new Map(to.media.map((m) => [m.id, m]));
    const nowIds = new Set(now.media.map((m) => m.id));
    const used = mediaInUse(restored);
    media = now.media.flatMap((m) => {
      const f = fromById.get(m.id);
      const t = toById.get(m.id);
      if (f && !t) return m === f && !used.has(m.id) ? [] : [m];
      if (f && t && m === f && f !== t) return [t];
      return [m];
    });
    for (const t of to.media) if (!nowIds.has(t.id) && !fromById.has(t.id)) media.push(t);
    // Nothing else changed the media: exactly the list as it was.
    if (now.media === from.media && media.length === to.media.length && media.every((m) => toById.get(m.id) === m)) media = to.media;
  }
  // A file removed from Media since then, that the timelines this step brings back use again, comes
  // back with them (at its old place in the list): a clip never points at a file that is not in Media.
  const have = new Set(media.map((m) => m.id));
  const back: MediaItem[] = [];
  for (const id of mediaInUse(restored).keys()) {
    if (have.has(id)) continue;
    const m = to.media.find((x) => x.id === id) ?? from.media.find((x) => x.id === id);
    if (m) back.push(m);
  }
  if (back.length) {
    media = [...media];
    for (const m of back) {
      const at = to.media.findIndex((x) => x.id === m.id);
      media.splice(at < 0 ? media.length : Math.min(at, media.length), 0, m);
    }
  }
  let transcripts = now.transcripts;
  if (now.transcripts === from.transcripts) transcripts = to.transcripts;
  else if (from.transcripts !== to.transcripts) {
    const fromBy = new Map((from.transcripts ?? []).map((t) => [t.mediaId, t]));
    const toBy = new Map((to.transcripts ?? []).map((t) => [t.mediaId, t]));
    const list = (now.transcripts ?? []).flatMap((t) => {
      const f = fromBy.get(t.mediaId);
      const b = toBy.get(t.mediaId);
      if (f && t === f) return b ? [b] : [];
      return [t];
    });
    for (const b of to.transcripts ?? []) if (!fromBy.has(b.mediaId) && !list.some((t) => t.mediaId === b.mediaId)) list.push(b);
    transcripts = list.length ? list : undefined;
  }
  // The transcripts of files that came back come back too (removing a file drops its transcript).
  if (back.length) {
    const kept = new Set((transcripts ?? []).map((t) => t.mediaId));
    const old = (to.transcripts ?? []).filter((t) => back.some((m) => m.id === t.mediaId) && !kept.has(t.mediaId));
    if (old.length) transcripts = [...(transcripts ?? []), ...old];
  }
  const ids = new Set(media.map((m) => m.id));
  if (transcripts) transcripts = transcripts.filter((t) => ids.has(t.mediaId));
  // The kit: as the step left it, unless it changed since.
  const kit = now.kit === from.kit ? to.kit : now.kit;
  return { settings, media, ...(transcripts?.length ? { transcripts } : {}), kit };
}

export type EditorListener = (editor: Editor) => void;

/** Display names for tracks of each kind; more tracks get a number ("Video 2"). */
export const TRACK_BASE_NAMES: Record<TrackKind, string> = { video: 'Video', audio: 'Audio', captions: 'Captions', text: 'Text' };

/** The tracks a new project starts with, top to bottom. They are ordinary tracks: rename, move or delete them freely. */
export function defaultTracks(): Track[] {
  return [
    { id: newId('track'), name: TRACK_BASE_NAMES.captions, kind: 'captions', autoName: true },
    { id: newId('track'), name: TRACK_BASE_NAMES.video, kind: 'video', autoName: true },
    { id: newId('track'), name: TRACK_BASE_NAMES.audio, kind: 'audio', autoName: true },
  ];
}

/**
 * Keep default track names in line with the track codes, which count from the
 * bottom (V1 is the lowest video track): the lowest is "Video", the next
 * "Video 2", and so on. Tracks with names of their own keep them (and still
 * count). Used when tracks are added, removed or reordered.
 */
export function renumberTrackNames(doc: Doc): Doc {
  const count: Record<TrackKind, number> = { video: 0, audio: 0, captions: 0, text: 0 };
  const names = new Map<string, string>();
  for (const t of [...doc.tracks].reverse()) {
    const n = (count[t.kind] += 1);
    const base = TRACK_BASE_NAMES[t.kind];
    if (!t.autoName) continue;
    const want = n === 1 ? base : `${base} ${n}`;
    if (want !== t.name) names.set(t.id, want);
  }
  if (!names.size) return doc;
  return { ...doc, tracks: doc.tracks.map((t) => (names.has(t.id) ? { ...t, name: names.get(t.id)! } : t)) };
}

/** Name for a new track of this kind that no other track uses. */
export function nextTrackName(tracks: readonly Track[], kind: TrackKind): string {
  const base = TRACK_BASE_NAMES[kind];
  const used = new Set(tracks.map((t) => t.name));
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

/**
 * A blank document. New projects start with one Captions, one Video and one
 * Audio track; pass `defaultTracks: false` for a document with no tracks.
 */
export function emptyDoc(name = 'Untitled', options: { defaultTracks?: boolean } = {}): Doc {
  return {
    settings: { name, fps: 30, width: 1920, height: 1080 },
    media: [],
    tracks: options.defaultTracks === false ? [] : defaultTracks(),
    clips: [],
    comments: [],
    archivedComments: [],
  };
}

/**
 * One command on a plain one-timeline project, with every check an edit gets (the editor's own path,
 * and each command an Accept replays, so a version's change applies or is skipped on its own).
 */
export function checkedApply(before: Doc, body: CommandBody, ctx: { commandId: string; author: Author; timestamp: string; notes: ApplyNote[] }, historyLength: number): Doc {
  let after = tidyTransitions(applyCommand(before, body, ctx));
  // Tracks added, removed or reordered: default names follow the codes again.
  if (after.tracks.map((t) => t.id).join() !== before.tracks.map((t) => t.id).join()) after = renumberTrackNames(after);
  // Edits on clips remember who set them (badges, and the clip bar says who).
  after = markEditAuthors(before, after, ctx.author);
  if (!isDoc(after)) throw new CommandError('That change would break the project, so nothing was changed.');
  // Every new or changed clip must fit the project file rules, so the project always saves and reopens.
  const old = new Map(before.clips.map((c) => [c.id, c]));
  for (const c of after.clips) {
    if (old.get(c.id) === c) continue;
    const media = c.mediaId === null ? null : after.media.find((m) => m.id === c.mediaId);
    const problem = clipProblem(c, after.tracks.find((t) => t.id === c.trackId), media, after.settings.fps);
    if (problem) throw new CommandError(`${clipTitle(after, c)} ${problem} Nothing was changed.`);
    const parts = c.rangeEdits ? rangeProblem({ clips: [c], media: after.media, tracks: after.tracks }) : null;
    if (parts) throw new CommandError(`${rangeProblemText(clipTitle(after, c), parts)} Nothing was changed.`);
  }
  // One edit across several clips keeps one value (its pieces share an id).
  if (after.clips.some((c) => c.rangeEdits && old.get(c.id) !== c)) {
    const shared = rangeProblem(after);
    if (shared) throw new CommandError(`${rangeProblemText('A clip', shared)} Nothing was changed.`);
  }
  assertWithinLimits(after, historyLength);
  return after;
}

/** What Accept would do now (the bar over the preview and agents' status): nothing changes. The same checks as Accept. */
export function previewMerge(doc: Doc, proposalId: string): MergePlan {
  const by = timelineList(doc).find((t) => t.id === proposalId)?.proposal?.by ?? { kind: 'user' as const, name: 'You' };
  return mergeProposal(doc, proposalId, (bare, command) => checkedApply(bare, command, { commandId: 'preview', author: by, timestamp: new Date(0).toISOString(), notes: [] }, 0));
}

/**
 * The timeline core. Holds the document, a version number that goes up on
 * every change, the command log, and the undo and redo stacks. Undo history
 * is linear and shared by every author.
 */
export class Editor {
  private _doc: Doc;
  private _version: number;
  private _history: HistoryEntry[];
  /** Undo and redo steps per timeline: Cmd+Z undoes the shown timeline's last step. */
  private undoStacks = new Map<string, UndoFrame[]>();
  private redoStacks = new Map<string, UndoFrame[]>();
  private stack(map: Map<string, UndoFrame[]>, id: string): UndoFrame[] {
    let list = map.get(id);
    if (!list) map.set(id, (list = []));
    return list;
  }
  private get undoStack(): UndoFrame[] {
    return this.stack(this.undoStacks, activeTimelineId(this._doc));
  }
  private get redoStack(): UndoFrame[] {
    return this.stack(this.redoStacks, activeTimelineId(this._doc));
  }
  /** What recent changes need to tell the person (by history entry id; not saved in the file). */
  private _notes = new Map<string, { title: string; text: string }>();

  /** The note for a change, for its toast ("Crossfade added." + "The clips overlap by 0.5 s."). */
  noteFor(entryId: string): { title: string; text: string } | undefined {
    return this._notes.get(entryId);
  }
  /** What a change's History line adds without a toast (empty time a delete closed), for agents' change lines. */
  private _lineNotes = new Map<string, string>();
  lineNoteFor(entryId: string): string | undefined {
    return this._lineNotes.get(entryId);
  }
  private listeners = new Set<EditorListener>();
  private now: () => Date;

  constructor(file?: ProjectFile, options: EditorOptions = {}) {
    this.now = options.now ?? (() => new Date());
    if (file) {
      // Throws ProjectFileError for anything malformed, before any state is set.
      const clean = validateProjectFile(file);
      this._doc = clean.doc;
      this._version = clean.version;
      // Undo stacks are per session; a reopened project starts with none.
      this._history = clean.history;
    } else {
      this._doc = emptyDoc();
      this._version = 0;
      this._history = [];
    }
  }

  get doc(): Doc {
    return this._doc;
  }

  get version(): number {
    return this._version;
  }

  get history(): readonly HistoryEntry[] {
    return this._history;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Entry that the next undo would revert. */
  get nextUndo(): HistoryEntry | undefined {
    const frame = this.undoStack[this.undoStack.length - 1];
    return frame && this._history.find((h) => h.id === frame.entryId);
  }

  get nextRedo(): HistoryEntry | undefined {
    const frame = this.redoStack[this.redoStack.length - 1];
    return frame && this._history.find((h) => h.id === frame.entryId);
  }

  /** The step Undo would revert on a timeline (each timeline has its own undo). */
  nextUndoOn(timelineId: string): HistoryEntry | undefined {
    const list = this.undoStacks.get(timelineId);
    const frame = list?.[list.length - 1];
    return frame && this._history.find((h) => h.id === frame.entryId);
  }

  /** The timeline shown (its id). */
  get activeTimeline(): string {
    return activeTimelineId(this._doc);
  }

  /**
   * Show another timeline. Not an edit: no version, no History line, no undo step. The
   * tabs, the preview, Undo and new edits follow it. Throws CommandError when there is no such timeline.
   */
  switchTimeline(id: string): void {
    if (id === activeTimelineId(this._doc)) return;
    if (!hasTimeline(this._doc, id)) throw new CommandError(noTimeline(id));
    this._doc = viewOf(this._doc, id);
    this.emit();
  }

  subscribe(listener: EditorListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l(this);
  }

  private checkVersion(baseVersion: unknown): void {
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion)) {
      throw new CommandError('baseVersion must be the whole-number project version the change is based on.');
    }
    if (baseVersion !== this._version) throw new StaleVersionError(baseVersion, this._version);
  }

  /**
   * Apply a command. The command, author and version are checked at runtime
   * (they may come from outside as JSON). Throws CommandError and leaves the
   * project unchanged if anything is wrong.
   */
  apply(rawBody: CommandBody, options: ApplyOptions): HistoryEntry {
    if (!options || typeof options !== 'object') throw new CommandError('Missing apply options.');
    this.checkVersion(options.baseVersion);
    const author = validateAuthor(options.author);
    const body = validateCommand(rawBody);
    if (author.kind === 'agent' && !options.viaImport && containsAddMedia(body)) {
      throw new CommandError('Agents add media through the media import (which probes the file), not with raw media items.');
    }
    // An agent may change or delete only its own comments: a comment you wrote keeps your
    // words (it can never be passed off as yours with an agent's text) and never disappears
    // at an agent's hand. Agents reply by resolving it, which keeps it in history.
    if (author.kind === 'agent') {
      for (const id of commentEdits(body)) {
        const c = findCommentAnywhere(this._doc, id);
        if (c && (c.author.kind !== 'agent' || c.author.name !== author.name)) {
          throw new CommandError('Agents cannot change or delete comments someone else wrote. Resolve it with a reply that says what you did, or add a comment of your own.');
        }
      }
      // The person decides: an agent proposes, the person accepts.
      if (flattenCommands(body).some((b) => b.type === 'acceptProposal')) throw new CommandError("Only the person accepts a version. Tell them it is ready, or drop your own with cutroom.proposals.discard.");
    } else {
      // The person edits the words of their own notes; an agent's note keeps the agent's words.
      for (const b of flattenCommands(body)) {
        if (b.type !== 'editComment') continue;
        const c = findCommentAnywhere(this._doc, b.commentId);
        if (c && c.author.kind !== 'user') throw new CommandError(`You can edit only notes you wrote. This one is ${c.author.name}'s: reply by resolving it, or add your own.`);
      }
    }
    if (this._version >= LIMITS.maxVersion) throw new CommandError('This project has reached its version limit.');
    const id = options.id ?? newId('cmd');
    if (!isValidId(id)) throw new CommandError('Command id may only use letters, digits, "_" and "-".');
    const timestamp = this.now().toISOString();
    const before = this._doc;
    const target = options.timeline ?? activeTimelineId(before);
    if (!hasTimeline(before, target)) throw new CommandError(noTimeline(target));
    const state: RunState = { ctx: { commandId: id, author, timestamp, notes: [] }, touched: new Set(), proposals: new Map(), clashes: [] };
    let summary: string;
    let after: Doc;
    if (!hasTimelineCommand(body)) {
      const bare = bareTimeline(before, target);
      summary = describeCommand(bare, body);
      const out = this.runOn(before, target, body, state);
      after = out.doc;
      // History says the name the new track ended up with.
      if (body.type === 'addTrack') {
        const added = out.bare.tracks.find((t) => t.id === body.track.id);
        if (added && added.name !== body.track.name) summary = describeCommand(bare, { ...body, track: { ...body.track, name: added.name } });
      }
    } else {
      summary = body.type === 'batch' ? body.label : describeTimelineCommand(before, body as TimelineCommand, author);
      after = this.runTree(before, body, target, state);
    }
    after = this.followShared(before, after, body, state);
    const fps = after.settings.fps;
    const notes = state.ctx.notes;

    // A crossfade made shorter or overlapped says so in its History line (and the app's toast).
    const said = describeNotes(notes, fps);
    if (said) {
      summary = `${summary.replace(/[.\s]+$/, '')}. ${said.text.replace(/\.$/, '')}`;
      this._notes.set(id, said);
      if (this._notes.size > 50) this._notes.delete(this._notes.keys().next().value as string);
    }
    // A delete that closed empty time says so in its History line (no toast: the clips are seen moving).
    const closed = describeVoidNotes(notes, fps);
    if (closed) {
      summary = `${summary.replace(/[.\s]+$/, '')}. ${closed}`;
      this._lineNotes.set(id, closed);
      if (this._lineNotes.size > 50) this._lineNotes.delete(this._lineNotes.keys().next().value as string);
    }
    // Accept: what could not apply is listed (History line and toast).
    if (state.clashes.length) {
      const text = `Couldn't apply: ${state.clashes.join('. ')}`;
      summary = `${summary.replace(/[.\s]+$/, '')}. ${text}`;
      this._notes.set(id, { title: 'Some changes could not apply.', text: `${state.clashes.join('. ').replace(/\.$/, '')}.` });
    }
    if (summary.length > LIMITS.noteLength) summary = `${summary.slice(0, LIMITS.noteLength - 1)}…`;
    // Commands that landed on a version are its change set (what Accept replays).
    for (const [pid, commands] of state.proposals) {
      if (commands.length) after = recordProposalChange(after, pid, { id, summary, by: author, commands });
    }
    // Saved with its History, the project must still open (and its backup with it).
    if (multiTimeline(before, after) && projectBytes(after, this._history) > MAX_PROJECT_FILE_BYTES) {
      throw new CommandError(`This change would make the project file too large (over ${Math.round(MAX_PROJECT_FILE_BYTES / 1024 / 1024)} MB). Delete a timeline or a version you no longer need first.`);
    }

    this._doc = after;
    this._version += 1;
    const multi = Boolean(before.timelines || after.timelines);
    // (Edits wrapped in onTimeline are edits of that timeline, not a change to the timelines themselves.)
    const tree = hasTimelineCommand(body) && !editsOneTimeline(body);
    // An edit's step goes on the undo of the timeline it changed; a step on timelines themselves, on the one shown after it.
    const land = tree ? activeTimelineId(after) : (editsOneTimeline(body) ?? target);
    const clip = multi && !tree ? stepClip(body, before, after, land) : undefined;
    const entry: HistoryEntry = {
      id,
      type: body.type,
      summary,
      author,
      timestamp,
      baseVersion: options.baseVersion,
      version: this._version,
      ...(multi ? { timeline: land } : {}),
      ...(clip ? { clip } : {}),
    };
    this._history.push(entry);
    const touched = [...state.touched];
    this.stack(this.undoStacks, land).push({ entryId: id, before, after, touched, ...(tree ? { from: activeTimelineId(before), land } : {}) });
    // A new step ends the redo of the timeline it lands on and of every timeline it changed.
    for (const t of new Set([land, ...touched])) this.redoStacks.set(t, []);
    this.emit();
    return entry;
  }

  /**
   * One command on one timeline, as a plain project (it never sees the other timelines): the core
   * command, then the checks every edit gets. Returns the whole project and the timeline's result.
   */
  private runOn(doc: Doc, timeline: string, body: CommandBody, state: RunState): { doc: Doc; bare: Doc } {
    const entry = timelineList(doc).find((t) => t.id === timeline);
    // Shared things change at once for every timeline, so never inside a version waiting for review
    // (Reject could not bring them back).
    if (entry?.proposal) {
      const leaves = flattenCommands(body);
      const by = entry.proposal.by.name;
      if (leaves.some((b) => b.type === 'setSettings')) throw new CommandError(`The project name, size and frame rate are shared by every timeline, so they can't change in ${by}'s version.`);
      if (leaves.some((b) => b.type === 'removeMedia')) throw new CommandError(`Files in Media are shared by every timeline, so they can't be removed in ${by}'s version.`);
      if (leaves.some((b) => b.type === 'setKit')) throw new CommandError(`The notes for Claude, the template styles and the export settings are shared by every timeline, so they can't change in ${by}'s version.`);
    }
    // Removing files and nothing else: a file any timeline still uses stays, and the refusal names
    // every timeline that uses it and how many clips (the command itself sees only one timeline).
    const removals = flattenCommands(body);
    if (removals.every((b) => b.type === 'removeMedia')) {
      for (const b of removals) {
        const why = b.type === 'removeMedia' ? mediaUseRefusal(doc, b.mediaId) : null;
        if (why) throw new CommandError(why);
      }
    }
    const before = bareTimeline(doc, timeline);
    const after = checkedApply(before, body, state.ctx, this._history.length);
    state.touched.add(timeline);
    // A version records what its merge replays (shared things are the project's already).
    if (entry?.proposal) state.proposals.set(timeline, [...(state.proposals.get(timeline) ?? []), ...flattenCommands(body).filter(replayed)]);
    return { doc: withTimelineData(doc, timeline, after), bare: after };
  }

  /** A command with timeline commands in it: each part on its own timeline, in order. */
  private runTree(doc: Doc, body: CommandBody, target: string, state: RunState): Doc {
    if (!hasTimelineCommand(body)) return this.runOn(doc, target, body, state).doc;
    if (body.type === 'batch') {
      if (body.commands.length === 0) throw new CommandError('A batch needs at least one command.');
      let d = doc;
      let pending: CommandBody[] = [];
      const flush = () => {
        if (!pending.length) return;
        d = this.runOn(d, target, pending.length === 1 ? pending[0] : { type: 'batch', label: body.label, commands: pending }, state).doc;
        pending = [];
      };
      for (const sub of body.commands) {
        if (!isTimelineCommand(sub)) {
          pending.push(sub);
          continue;
        }
        flush();
        d = this.runTree(d, sub, target, state);
      }
      flush();
      return d;
    }
    const op = body as TimelineCommand;
    const { author, timestamp } = state.ctx;
    switch (op.type) {
      case 'onTimeline':
        if (!hasTimeline(doc, op.timelineId)) throw new CommandError(noTimeline(op.timelineId));
        return this.runOn(doc, op.timelineId, op.commands.length === 1 ? op.commands[0] : { type: 'batch', label: 'Edits', commands: op.commands }, state).doc;
      case 'addTimeline': {
        const out = addTimeline(doc, op, author, timestamp);
        state.touched.add(op.timeline.id);
        return out;
      }
      case 'renameTimeline':
        state.touched.add(op.timelineId);
        return renameTimeline(doc, op.timelineId, op.name);
      case 'removeTimeline': {
        const gone = allTimelines(doc).filter((t) => t.id === op.timelineId || t.proposal?.of === op.timelineId).map((t) => t.id);
        const out = removeTimeline(doc, op.timelineId);
        for (const t of gone) state.touched.add(t);
        return out;
      }
      case 'acceptProposal': {
        const p = allTimelines(doc).find((t) => t.id === op.proposalId);
        if (!p?.proposal) throw new CommandError(VERSION_GONE);
        const parent = p.proposal.of;
        // Claude's edits keep Claude's name on the clips (badges); the History line is the person's.
        // Each replayed command gets every check an edit gets: it applies, or it is skipped and listed.
        const plan = mergeProposal(doc, op.proposalId, (bare, command) => {
          const notes: ApplyNote[] = [];
          const out = checkedApply(bare, command, { ...state.ctx, author: p.proposal!.by, notes }, this._history.length);
          state.ctx.notes.push(...notes);
          return out;
        });
        let d = removeTimeline(doc, op.proposalId);
        state.touched.add(op.proposalId);
        if (activeTimelineId(doc) === op.proposalId) d = viewOf(d, parent);
        if (plan.applied.length) d = withTimelineData(d, parent, plan.bare);
        state.touched.add(parent);
        if (plan.clashes.length) state.clashes.push(describeClashes(plan.clashes));
        return d;
      }
    }
  }

  /**
   * What is shared follows on every timeline: a new size or frame rate converts the others too,
   * and an animation's render takes its placeholder's place on every timeline that uses it. Media
   * still used on another timeline can't be removed.
   */
  private followShared(before: Doc, after: Doc, body: CommandBody, state: RunState): Doc {
    if (!after.timelines && !before.timelines) return after;
    const s0 = before.settings;
    const s1 = after.settings;
    const resized = s0.fps !== s1.fps || s0.width !== s1.width || s0.height !== s1.height;
    // A version's recorded changes are at the old size and rate: they would replay in the wrong place.
    const waiting = allTimelines(after).find((t) => t.proposal);
    if (resized && waiting) throw new CommandError(`Accept or reject ${waiting.proposal!.by.name}'s version first. Its changes were made at this size and frame rate.`);
    let doc = after;
    // An animation's render (its placeholder becomes the render) names the render in the versions' changes.
    const swapLeaves = flattenCommands(body).filter((b): b is Extract<CommandBody, { type: 'swapAnimation' }> => b.type === 'swapAnimation');
    const isRender = (b: Extract<CommandBody, { type: 'swapAnimation' }>) => Boolean(before.media.find((m) => m.id === b.fromMediaId)?.animation?.placeholder) && !b.media.animation?.placeholder;
    for (const b of swapLeaves.filter(isRender)) {
      const r = remapVersionMedia(doc, b.fromMediaId, b.media.id);
      doc = r.doc;
      for (const t of r.changed) state.touched.add(t);
    }
    const others = allTimelines(doc).filter((t) => !state.touched.has(t.id));
    if (!others.length) return doc;
    if (resized) {
      for (const t of others) {
        const bare = { ...bareTimeline(doc, t.id), settings: s0, media: before.media };
        const out = applyCommand(bare, { type: 'setSettings', settings: { fps: s1.fps, width: s1.width, height: s1.height } }, state.ctx);
        doc = withTimelineData(doc, t.id, { ...out, settings: s1, media: after.media, ...(after.transcripts ? { transcripts: after.transcripts } : {}) });
        state.touched.add(t.id);
        // Its earlier steps were at the old size or rate: they can't be undone into this one.
        this.undoStacks.set(t.id, []);
        this.redoStacks.set(t.id, []);
      }
    }
    const kept = new Set(after.media.map((m) => m.id));
    const removed = before.media.filter((m) => !kept.has(m.id));
    if (!removed.length) return doc;
    // Only a render takes its placeholder's place everywhere; an edit of an animation (a new
    // placeholder) changes the timeline it was made on, and the others keep the animation they had.
    const renders = new Map(swapLeaves.filter(isRender).map((b) => [b.fromMediaId, b.media] as const));
    const edits = new Set(swapLeaves.filter((b) => !isRender(b)).map((b) => b.fromMediaId));
    const used = mediaInUse(doc);
    for (const m of removed) {
      const elsewhere = (used.get(m.id) ?? []).filter((tid) => !(state.touched.has(tid) && !others.some((o) => o.id === tid)));
      if (elsewhere.length && edits.has(m.id)) {
        // The old animation stays in Media for the timelines that still show it.
        const at = before.media.findIndex((x) => x.id === m.id);
        const list = [...doc.media];
        list.splice(Math.min(at, list.length), 0, m);
        doc = { ...doc, media: list };
        continue;
      }
      for (const tid of elsewhere) {
        const media = renders.get(m.id);
        const name = timelineList(doc).find((t) => t.id === tid)?.name ?? 'another timeline';
        if (!media) throw new CommandError(`"${m.name}" is still used on the timeline "${name}". Delete those clips first.`);
        const bare = { ...bareTimeline(doc, tid), media: before.media };
        const out = applySwapAnimation(bare, m.id, media, state.ctx);
        doc = withTimelineData(doc, tid, { ...out, media: doc.media, ...(doc.transcripts ? { transcripts: doc.transcripts } : {}) });
        state.touched.add(tid);
      }
    }
    return doc;
  }

  /** Can a step be undone (or redone) now? It refuses when a timeline it changed was changed again since. */
  private restore(frame: UndoFrame, dir: 'undo' | 'redo'): Doc {
    const from = dir === 'undo' ? frame.after : frame.before;
    const to = dir === 'undo' ? frame.before : frame.after;
    // Nothing else happened since: exactly the project as it was.
    if (this._doc === from) return to;
    for (const id of frame.touched) {
      if (!sameTimeline(this._doc, from, id)) {
        const name = timelineList(this._doc).find((t) => t.id === id)?.name ?? timelineList(from).find((t) => t.id === id)?.name ?? 'a timeline';
        throw new CommandError(`This step can't be ${dir === 'undo' ? 'undone' : 'redone'}: the timeline "${name}" changed after it. Undo the later changes there first.`);
      }
    }
    const now = allTimelines(this._doc);
    const want = allTimelines(to);
    const touched = new Set(frame.touched);
    // Touched timelines as they are in `to` (back where they were in its tab order); the rest as now.
    let list = now.filter((t) => !touched.has(t.id) || want.some((w) => w.id === t.id)).map((t) => (touched.has(t.id) ? want.find((w) => w.id === t.id)! : t));
    for (const [i, w] of want.entries()) {
      if (!touched.has(w.id) || list.some((t) => t.id === w.id)) continue;
      const prev = want.slice(0, i).reverse().find((x) => list.some((t) => t.id === x.id));
      const at = prev ? list.findIndex((t) => t.id === prev.id) + 1 : 0;
      list = [...list.slice(0, at), w, ...list.slice(at)];
    }
    const shown = (dir === 'undo' ? frame.from : frame.land) ?? activeTimelineId(this._doc);
    const active = list.some((t) => t.id === shown) ? shown : list.some((t) => t.id === activeTimelineId(this._doc)) ? activeTimelineId(this._doc) : list.find((t) => !t.proposal)!.id;
    const restored = buildDoc(this._doc, list, active);
    const merged: Doc = { ...restored, ...mergeShared(this._doc, from, to, restored) };
    if (!merged.kit) delete merged.kit;
    return buildDoc(merged, list, active);
  }

  /** Undo the most recent command (by anyone). Returns null when there is nothing to undo. */
  undo(options: { author: Author; baseVersion: number }): HistoryEntry | null {
    this.checkVersion(options?.baseVersion);
    const author = validateAuthor(options.author);
    if (this._history.length + 1 > LIMITS.maxHistory) throw new CommandError('This project has reached its history limit.');
    const stack = this.undoStack;
    const frame = stack[stack.length - 1];
    if (!frame) return null;
    this._doc = this.restore(frame, 'undo');
    stack.pop();
    this.redoStack.push(frame);
    return this.logUndoRedo('undo', frame.entryId, author, options.baseVersion);
  }

  redo(options: { author: Author; baseVersion: number }): HistoryEntry | null {
    this.checkVersion(options?.baseVersion);
    const author = validateAuthor(options.author);
    if (this._history.length + 1 > LIMITS.maxHistory) throw new CommandError('This project has reached its history limit.');
    const stack = this.redoStack;
    const frame = stack[stack.length - 1];
    if (!frame) return null;
    this._doc = this.restore(frame, 'redo');
    stack.pop();
    this.undoStack.push(frame);
    return this.logUndoRedo('redo', frame.entryId, author, options.baseVersion);
  }

  /** Logs the cleaned author (never the raw object the caller passed). */
  private logUndoRedo(type: 'undo' | 'redo', targetId: string, author: Author, baseVersion: number): HistoryEntry {
    const target = this._history.find((h) => h.id === targetId);
    if (target) target.undone = type === 'undo';
    this._version += 1;
    const entry: HistoryEntry = {
      id: newId('cmd'),
      type,
      summary: `${type === 'undo' ? 'Undid' : 'Redid'}: ${target?.summary ?? 'a change'}`.slice(0, LIMITS.noteLength),
      author,
      timestamp: this.now().toISOString(),
      baseVersion,
      version: this._version,
      targetId,
      ...(target?.timeline ? { timeline: target.timeline } : {}),
    };
    this._history.push(entry);
    this.emit();
    return entry;
  }

  /**
   * The project's folder moved (renaming a project renames its own folder).
   * Media paths are absolute in memory and relative to the folder on disk, so the files inside
   * it are where they were, under the new folder: every path under `from` now starts with `to`,
   * in the document and in every undo and redo step, so undoing never brings back a path that no
   * longer exists. Nothing in the project changed (no version, no History line); listeners are
   * told, as the paths the preview reads did change. Returns how many paths moved.
   */
  relocate(from: string, to: string): number {
    if (!from || !to || from === to) return 0;
    let moved = 0;
    const move = (p: string): string => {
      if (!isUnder(p, from)) return p;
      moved += 1;
      return to + p.slice(from.length);
    };
    // Steps share documents (one step's "after" is the next one's "before"): each is moved once.
    const done = new Map<Doc, Doc>();
    const doc = (d: Doc): Doc => {
      const seen = done.get(d);
      if (seen) return seen;
      const out = d.media.some((m) => isUnder(m.path, from) || (m.proxy && isUnder(m.proxy.path, from)))
        ? { ...d, media: d.media.map((m) => ({ ...m, path: move(m.path), proxy: m.proxy ? { ...m.proxy, path: move(m.proxy.path) } : null })) }
        : d;
      done.set(d, out);
      return out;
    };
    this._doc = doc(this._doc);
    const current = moved;
    for (const f of [...this.undoStacks.values(), ...this.redoStacks.values()].flat()) {
      f.before = doc(f.before);
      f.after = doc(f.after);
    }
    if (current > 0) this.emit();
    return current;
  }

  /**
   * The project's file had to take another name than the one asked for (undoing a
   * rename to a name another project took meanwhile gives "Alpha 2"): the project is called what its
   * file is called. Like relocate, this follows where the project is; it is not an edit (no version,
   * no History line). The name must be safe as a file name.
   */
  setPlacedName(name: string): void {
    if (!name || name === this._doc.settings.name || name.length > LIMITS.nameLength) return;
    const was = this._doc;
    this._doc = { ...was, settings: { ...was.settings, name } };
    // The undo and redo steps that hold this document hold it under its place's name too, so a redo
    // (or undo) from here starts from the project as it is: undo and redo restore the shared
    // settings only when nothing changed them since (mergeShared), and this is no change.
    for (const f of [...this.undoStacks.values(), ...this.redoStacks.values()].flat()) {
      if (f.before === was) f.before = this._doc;
      if (f.after === was) f.after = this._doc;
    }
    this.emit();
  }

  /** Serializable project (paths are left as they are; the host decides how to store them). */
  toFile(): ProjectFile {
    return {
      schema: PROJECT_SCHEMA,
      version: this._version,
      doc: this._doc,
      history: this._history.map((h) => ({ ...h })),
    };
  }
}
