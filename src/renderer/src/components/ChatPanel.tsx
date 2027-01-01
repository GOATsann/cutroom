import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Bot,
  Check,
  KeyRound,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clapperboard,
  Download,
  Eye,
  FilePen,
  FileSearch,
  FileText,
  Globe,
  GraduationCap,
  ListChecks,
  Search,
  Settings2,
  ShieldQuestion,
  History as HistoryIcon,
  LocateFixed,
  MessageSquare,
  MessageSquareText,
  Paperclip,
  Pencil,
  Plug,
  Plus,
  Sparkle,
  Square,
  TerminalSquare,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import { CHAT_MODES, nextMode, type AccessLevel, type ApprovalState, type ChatEvent, type ChatMode, type ChatSessionInfo } from '../../../shared/chat';
import type { AttachResult } from '../../../shared/api';
import { CHAT_BUSY, CONFIRM_OPEN_COMMENTS, DO_OPEN_COMMENTS, PLAN_OPEN_COMMENTS } from '../../../shared/chat';
import { Button, Menu, useMenu, type Icon, type MenuItem } from './ui';
import { afterContent, afterJump, afterScroll, groupImages, groupState, groupToolCards, skillLabel, STICK_START, type StickState, type ToolLike, wasStopped } from '../chatView';
import { FeedbackCard } from './FeedbackCard';
import { Markdown } from './Markdown';
import { formatTimecode } from '../../../core';
import { usePlayheadValue, type PlayheadSource } from '../playhead';
import { DEFAULT_CHAT_MODEL, type ChatModel, type ChatModelOption } from '../../../shared/settings';
import { modelName, modelOptions, splitModels, useChatModels } from '../chatModels';
import { CHAT_ACCESS, CHAT_CONTINUED, CHAT_BUSY_LINE, CHAT_HELPERS, CHAT_NAME, CHAT_QUEUE, CHAT_SKILL, CHAT_STOPPED, CLAUDE_KEY } from '../strings';
import { SetupLinks, useChatSetup } from './ApiKeyField';


/** The first line of a text, for one-line rows. */
function firstLine(text: string): string {
  return text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}

/** "just now", "5 min ago", "3 h ago", "yesterday", or a date: when a chat was last used. */
export function relativeDate(iso: string, now = Date.now()): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 2 * 86400) return 'yesterday';
  return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Links in chat messages open in the system browser (http and https only; the main process checks again). */
function openLink(href: string): void {
  void window.cutroom.openExternal(href);
}

/** One row in the conversation. */
export type ChatItem =
  | { kind: 'user'; id: string; text: string; context: string[]; mode?: ChatMode }
  | { kind: 'text'; id: string; text: string }
  | { kind: 'tool'; id: string; name: string; state: 'running' | 'done' | 'error'; input?: Record<string, unknown>; result?: string; images?: string[] }
  | { kind: 'error'; id: string; message: string; login?: boolean }
  | { kind: 'notice'; id: string; text: string }
  /** A tool call waiting for you (or how it ended). */
  | { kind: 'approval'; id: string; tool: string; title: string; detail: string; always: boolean; tooLong?: boolean; paths?: string[]; reason?: string; lines?: number; state: ApprovalState };

export interface ChatState {
  items: ChatItem[];
  working: boolean;
  /** How many helper agents work now. */
  helpers?: number;
  sessionId: string | null;
  /** The mode and access level the next message goes with. */
  mode: ChatMode;
  access: AccessLevel;
  /** Opening the project reopened this chat (its last one): a quiet line says so. */
  continued?: boolean;
  /** Messages written while Claude works, in order: the first one goes when Claude is done. */
  queue?: QueuedMessage[];
  /** How many turns Claude finished (not the stopped ones). */
  turns?: number;
  /** Queued messages that did not go (you pressed Stop, or Claude had an error): the box takes them back. */
  returned?: QueuedMessage[];
}

/** An attachment that is ready to go with a message. */
export type ReadyAttachment = Extract<AttachResult, { id: string }>;

/** One message that waits for Claude: its text (with the comments it quotes) and its files. */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments: ReadyAttachment[];
  mode: 'normal' | 'plan';
  /** You wrote it (a button's own request does not come back to the box as text). */
  own: boolean;
}

/** What is in the message box: kept while the panel is closed. */
export interface ChatBox {
  draft: string;
  attached: ReadyAttachment[];
}

const INITIAL: ChatState = { items: [], working: false, sessionId: null, mode: 'default', access: 'web', continued: false };

type Action =
  | { type: 'event'; event: ChatEvent }
  | { type: 'clear' }
  | { type: 'queue'; message: QueuedMessage }
  | { type: 'unqueue'; id: string }
  /** The first queued message goes now: the chat counts as working until the turn says so itself. */
  | { type: 'sending'; id: string }
  | { type: 'notSent'; message: QueuedMessage; busy?: boolean }
  | { type: 'taken' };

/** Nothing queued goes by itself any more: every waiting message goes back to the box, in order. */
const giveBack = (s: ChatState, first: QueuedMessage[] = []): Pick<ChatState, 'queue' | 'returned'> => ({ queue: [], returned: [...(s.returned ?? []), ...first, ...(s.queue ?? [])] });

export function reduceChat(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case 'clear':
      return { ...INITIAL, mode: state.mode, access: state.access, turns: state.turns, ...giveBack(state) };
    case 'queue':
      return { ...state, queue: [...(state.queue ?? []), action.message] };
    case 'unqueue':
      return { ...state, queue: (state.queue ?? []).filter((m) => m.id !== action.id) };
    case 'sending':
      return { ...state, working: true, queue: (state.queue ?? []).filter((m) => m.id !== action.id) };
    case 'notSent':
      // (Refused because Claude works: it still does, and says itself when it is done.)
      return { ...state, working: Boolean(action.busy), ...giveBack(state, [action.message]) };
    case 'taken':
      return { ...state, returned: [] };
  }
  const e = action.event;
  switch (e.type) {
    case 'clear':
      // (Another chat or project opened: what waited was meant for the one before, so it does not go by itself.)
      return { ...INITIAL, sessionId: state.sessionId, mode: state.mode, access: state.access, turns: state.turns, ...giveBack(state) };
    case 'status':
      return { ...state, working: e.state === 'working', helpers: e.state === 'working' ? e.helpers : undefined, sessionId: e.sessionId };
    case 'mode':
      return { ...state, mode: e.mode, access: e.access };
    case 'opened':
      return { ...state, continued: e.continued };
    case 'approval': {
      const item: ChatItem = { kind: 'approval', id: e.id, tool: e.tool, title: e.title, detail: e.detail, always: e.always, tooLong: e.tooLong, paths: e.paths, reason: e.reason, lines: e.lines, state: e.state };
      const i = state.items.findIndex((x) => x.kind === 'approval' && x.id === e.id);
      if (i < 0) return e.state === 'cancelled' ? state : { ...state, items: [...state.items, item] };
      const items = [...state.items];
      const old = items[i] as Extract<ChatItem, { kind: 'approval' }>;
      // A cancel carries no text: keep the card's own.
      items[i] = { ...old, state: e.state, ...(e.title ? { title: e.title, detail: e.detail, paths: e.paths ?? old.paths, reason: e.reason ?? old.reason } : {}) };
      return { ...state, items };
    }
    case 'user':
      return { ...state, items: [...state.items, { kind: 'user', id: e.id, text: e.text, context: e.context, ...(e.mode ? { mode: e.mode } : {}) }] };
    case 'text': {
      const i = state.items.findIndex((x) => x.kind === 'text' && x.id === e.id);
      const item: ChatItem = { kind: 'text', id: e.id, text: e.text };
      if (i < 0) return { ...state, items: [...state.items, item] };
      const items = [...state.items];
      items[i] = item;
      return { ...state, items };
    }
    case 'tool': {
      const i = state.items.findIndex((x) => x.kind === 'tool' && x.id === e.id);
      if (i < 0) return { ...state, items: [...state.items, { kind: 'tool', id: e.id, name: e.name, state: e.state, input: e.input, result: e.result, images: e.images }] };
      const items = [...state.items];
      const old = items[i] as Extract<ChatItem, { kind: 'tool' }>;
      items[i] = { ...old, state: e.state, name: e.name || old.name, input: e.input ?? old.input, result: e.result ?? old.result, images: e.images ?? old.images };
      return { ...state, items };
    }
    case 'notice':
      return { ...state, items: [...state.items, { kind: 'notice', id: e.id, text: e.text }] };
    case 'error':
      return { ...state, ...giveBack(state), items: [...state.items, { kind: 'error', id: `e${state.items.length}`, message: e.message, login: e.login }] };
    case 'done':
      return {
        ...state,
        ...(e.stopped ? giveBack(state) : { turns: (state.turns ?? 0) + 1 }),
        sessionId: e.sessionId ?? state.sessionId,
        items: e.stopped && !(state.items.at(-1)?.kind === 'notice' && (state.items.at(-1) as { text?: string }).text === CHAT_STOPPED) ? [...state.items, { kind: 'notice', id: `s${state.items.length}`, text: CHAT_STOPPED }] : state.items,
      };
  }
  return state;
}

/** The plain text of an error that came from the main process. */
const plainError = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');

/** Chat state lives in the app (so closing the panel keeps the conversation, and queued messages still go). */
export function useChat(onNotice: (text: string) => void) {
  const [state, dispatch] = useReducer(reduceChat, INITIAL);
  const notice = useRef(onNotice);
  notice.current = onNotice;
  // Every message goes this one way, one at a time: at once when Claude is free, else when Claude is done.
  // Once each, also when React runs an effect twice.
  const next = state.working ? undefined : state.queue?.[0];
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (!next || sent.current === next.id) return;
    sent.current = next.id;
    dispatch({ type: 'sending', id: next.id });
    window.cutroom.chatSend(next.text, next.mode, next.attachments.map((a) => a.id)).then(
      (ok) => {
        if (!ok) dispatch({ type: 'notSent', message: next });
      },
      (e: unknown) => {
        const why = plainError(e);
        dispatch({ type: 'notSent', message: next, busy: why.startsWith(CHAT_BUSY) });
        notice.current(why);
      },
    );
  }, [next]);
  const queue = useCallback((message: Omit<QueuedMessage, 'id'>) => dispatch({ type: 'queue', message: { ...message, id: `q${Date.now()}-${Math.random()}` } }), []);
  const unqueue = useCallback((id: string) => dispatch({ type: 'unqueue', id }), []);
  const taken = useCallback(() => dispatch({ type: 'taken' }), []);
  useEffect(() => window.cutroom?.onChatEvent?.((event) => dispatch({ type: 'event', event })), []);
  // The mode and access level the chat starts with (later changes arrive as events).
  useEffect(() => {
    void window.cutroom?.chatMode?.().then((m) => dispatch({ type: 'event', event: { type: 'mode', ...m } })).catch(() => undefined);
  }, []);
  const clear = useCallback(() => dispatch({ type: 'clear' }), []);
  const box = useRef<ChatBox>({ draft: '', attached: [] });
  return { state, clear, queue, unqueue, taken, box };
}

/** What a script's result says (from run_script's JSON). */
export interface EditResult {
  ok: boolean;
  /** The version token ("<project id>:<version>"). */
  version?: string | number;
  changes?: string[];
  changedClipIds?: string[];
  error?: string;
  /** look_at_footage: the size of each picture it returned. */
  pictures?: { width?: number; height?: number }[];
}

function parseResult(text: string | undefined): EditResult | null {
  if (!text) return null;
  try {
    // (Claude Code can add lines of its own after the answer, for example where it saved the pictures.)
    const v = JSON.parse(text.startsWith('{"') ? text.split('\n', 1)[0] : text) as EditResult;
    return typeof v === 'object' && v !== null ? v : null;
  } catch {
    return null;
  }
}

const TOOL_LABELS: Record<string, { running: string; done: string; icon: Icon }> = {
  read_project: { running: 'Reading the project', done: 'Read the project', icon: FileSearch },
  api_docs: { running: 'Looking up how to edit', done: 'Looked up how to edit', icon: BookOpen },
  // (Its card names the skill: skillLabel.)
  open_skill: { running: CHAT_SKILL.opening, done: CHAT_SKILL.list, icon: GraduationCap },
  render_preview: { running: 'Previewing its work', done: 'Previewed its work', icon: Clapperboard },
  look_at_footage: { running: 'Looking at the footage', done: 'Looked at the footage', icon: Eye },
  run_script: { running: 'Editing the timeline', done: 'Edited the timeline', icon: Wand2 },
  // The web, downloads, and Claude Code's own tools at Full.
  download_to_media: { running: 'Downloading a file', done: 'Downloaded a file', icon: Download },
  WebSearch: { running: 'Searching the web', done: 'Searched the web', icon: Globe },
  WebFetch: { running: 'Opening a web page', done: 'Opened a web page', icon: Globe },
  Bash: { running: 'Running a command', done: 'Ran a command', icon: TerminalSquare },
  Read: { running: 'Reading a file', done: 'Read a file', icon: FileText },
  Write: { running: 'Writing a file', done: 'Wrote a file', icon: FilePen },
  Edit: { running: 'Changing a file', done: 'Changed a file', icon: FilePen },
  MultiEdit: { running: 'Changing a file', done: 'Changed a file', icon: FilePen },
  Glob: { running: 'Looking for files', done: 'Looked for files', icon: Search },
  Grep: { running: 'Searching files', done: 'Searched files', icon: Search },
  Task: { running: 'Running a helper agent', done: 'Ran a helper agent', icon: Bot },
  Agent: { running: 'Running a helper agent', done: 'Ran a helper agent', icon: Bot },
  Skill: { running: 'Using a skill', done: 'Used a skill', icon: Sparkle },
  TodoWrite: { running: 'Planning', done: 'Updated its to-do list', icon: ListChecks },
  NotebookEdit: { running: 'Changing a notebook', done: 'Changed a notebook', icon: FilePen },
  LS: { running: 'Looking in a folder', done: 'Looked in a folder', icon: Search },
  ToolSearch: { running: 'Looking for a tool', done: 'Looked for a tool', icon: Search },
  BashOutput: { running: 'Reading a command’s output', done: 'Read a command’s output', icon: TerminalSquare },
  KillShell: { running: 'Stopping a command', done: 'Stopped a command', icon: TerminalSquare },
  Monitor: { running: 'Watching a command', done: 'Watched a command', icon: TerminalSquare },
  ExitPlanMode: { running: 'Finishing its plan', done: 'Finished its plan', icon: ListChecks },
  EnterPlanMode: { running: 'Planning', done: 'Started a plan', icon: ListChecks },
  TaskCreate: { running: 'Adding a task', done: 'Added a task', icon: ListChecks },
  TaskUpdate: { running: 'Updating a task', done: 'Updated a task', icon: ListChecks },
  TaskList: { running: 'Listing tasks', done: 'Listed tasks', icon: ListChecks },
};

/** Plain words for a tool without its own label ("Used a built-in tool", or one from a server). */
function fallbackLabel(name: string, running: boolean): string {
  const m = /^mcp__(.+?)__/.exec(name);
  if (m) return running ? `Using a tool from ${m[1]}` : `Used a tool from ${m[1]}`;
  return running ? 'Using a built-in tool' : 'Used a built-in tool';
}

/** A tool's label when done (a group adds "×4"). */
function doneLabel(name: string): string {
  return TOOL_LABELS[name]?.done ?? fallbackLabel(name, false);
}

/** A contact sheet has its own shape, not the project's: width / height of each picture (0: not known). */
function pictureShapes(item: Extract<ChatItem, { kind: 'tool' }>): number[] | undefined {
  if (item.name !== 'look_at_footage') return undefined;
  const pictures = parseResult(item.result)?.pictures ?? [];
  return (item.images ?? []).map((_, i) => (pictures[i]?.width && pictures[i]?.height ? pictures[i].width! / pictures[i].height! : 0));
}

/** Preview frames in boxes of the project's shape (or each picture's own, when `shapes` has it), so the view never shifts while they load. */
function Thumbs({ images, aspect, shapes, compact, testId }: { images: string[]; aspect: number; shapes?: number[]; compact?: boolean; testId: string }) {
  return (
    <div className={`tool-thumbs${compact ? ' compact' : ''}`} data-testid={testId}>
      {images.map((src, i) => (
        <span key={i} className="thumb-box" style={{ aspectRatio: String(shapes && shapes[i] > 0 ? shapes[i] : aspect > 0 ? aspect : 16 / 9) }}>
          <img src={src} alt={`Preview frame ${i + 1}`} />
        </span>
      ))}
    </div>
  );
}

interface PanelProps {
  /** Opened over the editor (narrow windows) instead of beside it. */
  overlay?: boolean;
  chat: ChatState;
  /** The box's text and files, kept while the panel is closed. */
  box: { current: ChatBox };
  /** Send a message: it goes at once, or waits in the chat's queue while Claude works (it can be taken out again). */
  onQueue(message: Omit<QueuedMessage, 'id'>): void;
  onUnqueue(id: string): void;
  /** The box took back the messages that did not go. */
  onTaken(): void;
  onClear(): void;
  onClose(): void;
  /** Open comments right now (for the "Do open comments" action). */
  openComments: number;
  /** Open comments that came with the project file (not written by you in this session). */
  foreignComments: number;
  /** Chips for what is sent with the next message. */
  contextChips: string[];
  /** The playhead chip ("Playhead 00:00:04:12"): follows the playhead itself, also while it plays. */
  playhead?: { source: PlayheadSource; fps: number };
  /** Select what a script changed; refused (with a message) when the card is from another project. */
  onShowClips(ids: string[], token: string): string | null;
  /** Undo the script that made this version token; returns a message when it cannot. */
  onUndoEdit(token: string): string | null;
  /** What a card's edit is now (by its full version token: project id and version). */
  editState(token: string): EditState;
  onNotice(text: string): void;
  /** Comments put in with Ask Claude: yellow chips above the text; they go with the next message. */
  references?: { id: string; label: string; text: string }[];
  onRemoveReference?(id: string): void;
  onClearReferences?(): void;
  /** The chat's model (Settings), shown in the composer's agent picker. */
  model?: string;
  /** Change the chat's model (from the next message). */
  onModel?(model: ChatModel): void;
  /** Opens the Agents page. */
  onManageAgents?(): void;
  /** Open Settings > Agents at Access (the mode menu's last row). */
  onOpenAccess?(): void;
  /** Open Settings > Agents at the Anthropic API key (the setup card, and beside a setup error). */
  onOpenKey?(): void;
  /** A Media item's path and name, for dragging it onto the composer as a reference. */
  mediaRef?(mediaId: string): { path: string; name: string } | null;
  /** The project's width / height: preview frames get boxes of that shape before they load. */
  frameAspect?: number;
}

/**
 * A chat card's edit, matched by its full version token (the project id and the
 * version), never by the version number alone: a card from another project (a
 * resumed chat, or a project opened since) can never undo this project's history.
 */
export interface EditState {
  /** The card's edit was made in the project open now. */
  sameProject: boolean;
  /** Its History entry is there and was made by this chat's Claude. */
  found: boolean;
  undone: boolean;
}

interface CardProps {
  onShowClips(ids: string[], token: string): string | null;
  onUndoEdit(token: string): string | null;
  editState(token: string): EditState;
  onNotice(t: string): void;
  /** The project's width / height (preview frames are that shape). */
  aspect: number;
}

function ToolCard({ item, onShowClips, onUndoEdit, editState, onNotice, aspect }: { item: Extract<ChatItem, { kind: 'tool' }> } & CardProps) {
  const known = TOOL_LABELS[item.name];
  const res = item.name === 'run_script' || item.name === 'render_preview' || item.name === 'look_at_footage' || item.name === 'download_to_media' ? parseResult(item.result) : null;
  const message = item.name === 'download_to_media' ? (res as { message?: string } | null)?.message : undefined;
  const failed = item.state === 'error' || res?.ok === false;
  let label = known ? (item.state === 'running' ? known.running : known.done) : fallbackLabel(item.name, item.state === 'running');
  const changes = res?.ok ? (res.changes ?? []) : [];
  if (item.name === 'run_script' && item.state !== 'running') {
    if (failed) label = "The edit didn't go through";
    else if (changes.length === 0) label = 'Made no changes';
    else label = `Edited the timeline · ${changes.length} change${changes.length === 1 ? '' : 's'}`;
  }
  if (item.name === 'render_preview' && failed) label = "The preview didn't work";
  if (item.name === 'look_at_footage' && failed) label = wasStopped(item.result) ? 'Stopped looking at the footage' : "Couldn't see the footage";
  const shapes = pictureShapes(item);
  if (item.name === 'open_skill') label = skillLabel([item]);
  const ToolIcon = known?.icon ?? Sparkle;
  // The version token this script made ("<project id>:<version>"); the number is shown.
  const token = typeof res?.version === 'string' ? res.version : undefined;
  const version = token ? Number(token.split(':').pop()) : undefined;
  const state = token ? editState(token) : { sameProject: false, found: false, undone: false };
  const isUndone = state.undone;
  const elsewhere = token !== undefined && !state.sameProject;
  return (
    <div className={`tool-card ${item.state}${failed ? ' failed' : ''}`} data-testid="tool-card" data-tool={item.name} data-state={failed ? 'error' : item.state}>
      <div className="tool-head">
        {item.state === 'running' ? (
          <ToolIcon size={14} strokeWidth={1.75} className="tool-icon running" aria-hidden />
        ) : failed ? (
          <CircleAlert size={14} strokeWidth={1.75} className="tool-icon failed" aria-hidden />
        ) : (
          <Check size={14} strokeWidth={2} className="tool-icon done" aria-hidden />
        )}
        <span className="tool-label" data-testid="tool-label">
          {label}
        </span>
        {isUndone && <span className="chip undone-chip">Undone</span>}
        {version !== undefined && !failed && item.name === 'run_script' && <span className="mono fg3 tool-meta">v{version}</span>}
      </div>
      {item.name === 'run_script' && typeof item.input?.description === 'string' && <div className="tool-desc">{item.input.description}</div>}
      {failed && res?.error && <div className="tool-error">{res.error}</div>}
      {message && <div className={failed ? 'tool-error' : 'tool-desc'} data-testid="tool-message">{message}</div>}
      {item.images && item.images.length > 0 && <Thumbs images={item.images} aspect={aspect} shapes={shapes} testId="tool-thumbs" />}
      {changes.length > 0 && (
        <>
          <ul className="tool-changes" data-testid="tool-changes">
            {changes.slice(0, 12).map((c, i) => (
              <li key={i}>{c}</li>
            ))}
            {changes.length > 12 && <li className="fg3">and {changes.length - 12} more</li>}
          </ul>
          <div className="tool-actions">
            <Button
              size="sm"
              icon={LocateFixed}
              disabled={!res?.changedClipIds?.length || !token || elsewhere}
              label={elsewhere ? 'This edit was made in another project' : undefined}
              onClick={() => {
                const why = onShowClips(res?.changedClipIds ?? [], token!);
                if (why) onNotice(why);
              }}
              testId="tool-show"
            >
              Show on timeline
            </Button>
            <Button
              size="sm"
              icon={Undo2}
              disabled={isUndone || !token || !state.found}
              label={elsewhere ? 'This edit was made in another project' : !state.found ? 'This edit is not in this session’s history' : undefined}
              onClick={() => {
                const why = onUndoEdit(token!);
                if (why) onNotice(why);
              }}
              testId="tool-undo"
            >
              Undo all
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** Two or more cards of one tool in a row: one card ("Previewed its work ×4"), closed until you open it. */
function ToolGroup({ id, name, items, open, onToggle, card }: { id: string; name: string; items: Extract<ChatItem, { kind: 'tool' }>[]; open: boolean; onToggle(id: string): void; card: CardProps }) {
  const state = groupState(items as ToolLike[]);
  const known = TOOL_LABELS[name];
  const ToolIcon = known?.icon ?? Sparkle;
  const label = name === 'open_skill' ? skillLabel(items) : state === 'running' ? `${known?.running ?? fallbackLabel(name, true)} ×${items.length}` : `${doneLabel(name)} ×${items.length}`;
  const images = groupImages(items as ToolLike[]);
  return (
    <div className={`tool-card tool-group ${state}${state === 'error' ? ' failed' : ''}`} data-testid="tool-group" data-tool={name} data-count={items.length} data-open={open ? 'true' : 'false'}>
      <button type="button" className="tool-head group-head" aria-expanded={open} title={open ? CHAT_ACCESS.hideEach : CHAT_ACCESS.showEach} onClick={() => onToggle(id)} data-testid="tool-group-toggle">
        {state === 'running' ? (
          <ToolIcon size={14} strokeWidth={1.75} className="tool-icon running" aria-hidden />
        ) : state === 'error' ? (
          <CircleAlert size={14} strokeWidth={1.75} className="tool-icon failed" aria-hidden />
        ) : (
          <Check size={14} strokeWidth={2} className="tool-icon done" aria-hidden />
        )}
        <span className="tool-label" data-testid="tool-group-label">
          {label}
        </span>
        {open ? <ChevronDown size={14} strokeWidth={2} aria-hidden /> : <ChevronRight size={14} strokeWidth={2} aria-hidden />}
      </button>
      {!open && images.length > 0 && <Thumbs images={images} aspect={card.aspect} shapes={name === 'look_at_footage' ? items.flatMap((t) => pictureShapes(t) ?? []) : undefined} compact testId="tool-group-thumbs" />}
      {open && (
        <div className="group-items">
          {items.map((t) => (
            <ToolCard key={t.id} item={t} {...card} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A tool call that waits for you, with the action in words and its whole input. */
function ApprovalCard({ item }: { item: Extract<ChatItem, { kind: 'approval' }> }) {
  const [busy, setBusy] = useState(false);
  const download = item.tool === 'download_to_media';
  const answer = (choice: 'once' | 'always' | 'deny') => {
    setBusy(true);
    void window.cutroom.chatApprove(item.id, choice).finally(() => setBusy(false));
  };
  const waiting = item.state === 'waiting';
  return (
    <div className={`approval-card ${item.state}`} data-approval-id={item.id} role={waiting ? 'alertdialog' : undefined} aria-label={item.title} data-testid="approval-card" data-tool={item.tool} data-state={item.state}>
      <div className="approval-head">
        {download ? <Download size={14} strokeWidth={1.75} aria-hidden /> : <ShieldQuestion size={14} strokeWidth={1.75} aria-hidden />}
        <span className="approval-title" data-testid="approval-title">
          {item.title}
        </span>
        {item.lines !== undefined && item.lines > 1 && (
          <span className="mono fg3 approval-lines" data-testid="approval-lines">
            {item.lines} lines
          </span>
        )}
      </div>
      {item.reason && (
        <div className="approval-reason" data-testid="approval-reason">
          {item.reason}
        </div>
      )}
      {item.paths && item.paths.length > 0 && (
        <ul className="approval-paths mono" data-testid="approval-paths">
          {item.paths.map((path) => (
            <li key={path}>{path}</li>
          ))}
        </ul>
      )}
      {item.detail && (
        <pre className="approval-detail mono" data-testid="approval-detail">
          {item.detail}
        </pre>
      )}
      {item.tooLong && <div className="tool-error">{CHAT_ACCESS.tooLong}</div>}
      {waiting ? (
        <div className="tool-actions">
          <Button size="sm" variant="primary" disabled={busy || item.tooLong} onClick={() => answer('once')} testId="approval-allow">
            {download ? CHAT_ACCESS.allow : CHAT_ACCESS.allowOnce}
          </Button>
          {item.always && !download && (
            <Button size="sm" variant="secondary" disabled={busy || item.tooLong} label={CHAT_ACCESS.alwaysTip} onClick={() => answer('always')} testId="approval-always">
              {CHAT_ACCESS.alwaysAllow}
            </Button>
          )}
          <Button size="sm" variant="danger" disabled={busy} onClick={() => answer('deny')} testId="approval-deny">
            {CHAT_ACCESS.deny}
          </Button>
        </div>
      ) : (
        <div className="approval-state fg3" data-testid="approval-state">
          {item.state === 'waiting' ? '' : CHAT_ACCESS.states[item.state]}
        </div>
      )}
    </div>
  );
}

const STARTERS = ['Do the open comments', 'Add a title that says "Day 1" for the first 2 seconds', 'Check the first 3 seconds and tell me what you see'];

export function ChatPanel(p: PanelProps) {
  // The live model list (this account's, from the SDK), with the SDK's descriptions.
  const models = useChatModels();
  const modelLabel = (id?: string) => modelName(models, id);
  const { box } = p;
  const [draft, setDraft] = useState(() => box.current.draft);
  /** Reference files for the next message (prepared in the main process), at most five. */
  const [attached, setAttached] = useState<(ReadyAttachment | { pending: string; name: string })[]>(() => box.current.attached);
  useEffect(() => {
    box.current = { draft, attached: attached.filter((a): a is ReadyAttachment => 'id' in a) };
  }, [box, draft, attached]);
  const [dropping, setDropping] = useState(false);
  const [privacySeen, setPrivacySeen] = useState(() => {
    try {
      return window.localStorage.getItem('cutroom.attachPrivacySeen') === '1';
    } catch {
      return false;
    }
  });
  const ready = attached.filter((a): a is Extract<AttachResult, { id: string }> => 'id' in a);
  const busyAttaching = attached.some((a) => 'pending' in a);
  /** Prepare files (a picker, a drop, a paste, a Media item): a chip shows "Reading…" meanwhile. */
  const attach = useCallback(
    async (label: string, job: () => Promise<AttachResult[]>) => {
      if (ready.length >= 5) {
        p.onNotice('Up to 5 attachments per message.');
        return;
      }
      const pending = `p${Date.now()}${Math.random()}`;
      setAttached((a) => [...a, { pending, name: label }]);
      try {
        const results = await job();
        setAttached((a) => {
          const rest = a.filter((x) => !('pending' in x && x.pending === pending));
          const room = Math.max(0, 5 - rest.length);
          const ok = results.filter((r): r is Extract<AttachResult, { id: string }> => 'id' in r);
          for (const extra of ok.slice(room)) void window.cutroom.attachRemove(extra.id);
          return [...rest, ...ok.slice(0, room)];
        });
        for (const r of results) if ('error' in r) p.onNotice(r.error);
        if (results.some((r) => 'id' in r) && !privacySeen) {
          setPrivacySeen(true);
          try {
            window.localStorage.setItem('cutroom.attachPrivacySeen', '1');
          } catch {
            // Not important.
          }
          p.onNotice('Attachments go to Anthropic as part of the chat: pictures, key frames, text and PDFs. Original video and audio files stay on this computer.');
        }
      } catch (e) {
        setAttached((a) => a.filter((x) => !('pending' in x && x.pending === pending)));
        p.onNotice(e instanceof Error ? e.message : String(e));
      }
    },
    [ready.length, privacySeen, p],
  );
  const removeAttachment = (id: string) => {
    setAttached((a) => a.filter((x) => !('id' in x && x.id === id)));
    void window.cutroom.attachRemove(id);
  };
  const [sessions, setSessions] = useState<(ChatSessionInfo & { resume: string })[]>([]);
  const menu = useMenu();
  const picker = useMenu();
  const modeMenu = useMenu();
  /** First run: the chat's setup card until a key is saved or this computer has a setup (or you close it). */
  const { setup } = useChatSetup();
  const [setupClosed, setSetupClosed] = useState(() => {
    try {
      return window.localStorage.getItem('cutroom.setupCardClosed') === '1';
    } catch {
      return false;
    }
  });
  const needsSetup = !setupClosed && setup !== null && setup.state === 'none';
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  // (A message that is about to go counts already: the status never says Idle in between.)
  const working = p.chat.working || Boolean(p.chat.queue?.length);

  // Stick to the bottom only while you are there. Scrolled up, nothing new moves the view;
  // "New messages" (or End) goes down and sticks again. The rule is chatView.ts's.
  const stickRef = useRef<StickState>(STICK_START);
  const [unseen, setUnseen] = useState(false);
  const setStick = useCallback((st: StickState) => {
    stickRef.current = st;
    setUnseen(st.unseen);
  }, []);
  const toBottom = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  useLayoutEffect(() => {
    const r = afterContent(stickRef.current);
    setStick(r.state);
    if (r.scrollToBottom) toBottom();
  }, [p.chat.items, setStick, toBottom]);
  // A message you just queued comes into view too.
  useLayoutEffect(() => {
    if (stickRef.current.stick) toBottom();
  }, [p.chat.queue, toBottom]);
  // Content that grows by itself (a card opening, a long reply wrapping): followed only while sticking.
  const list = useRef<HTMLDivElement>(null);
  const hasItems = p.chat.items.length > 0;
  useEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickRef.current.stick) toBottom();
    });
    ro.observe(el);
    // The view's own size too (the window, the composer growing, the confirm bar): still at the bottom after.
    if (scroller.current) ro.observe(scroller.current);
    return () => ro.disconnect();
  }, [hasItems, toBottom]);
  /** A card waiting for your answer, and whether it is out of view. */
  const waitingId = [...p.chat.items].reverse().find((x) => x.kind === 'approval' && x.state === 'waiting')?.id ?? null;
  const [waitingHidden, setWaitingHidden] = useState(false);
  const checkWaiting = useCallback(() => {
    const el = scroller.current;
    const card = waitingId ? el?.querySelector<HTMLElement>(`[data-approval-id="${waitingId}"]`) : null;
    if (!el || !card) return setWaitingHidden(false);
    const a = el.getBoundingClientRect();
    const b = card.getBoundingClientRect();
    setWaitingHidden(b.bottom < a.top + 8 || b.top > a.bottom - 8);
  }, [waitingId]);
  useLayoutEffect(() => checkWaiting(), [checkWaiting, p.chat.items]);
  const jumpToWaiting = useCallback(() => {
    const card = waitingId ? scroller.current?.querySelector<HTMLElement>(`[data-approval-id="${waitingId}"]`) : null;
    card?.scrollIntoView({ block: 'center' });
    card?.querySelector<HTMLElement>('[data-testid=approval-allow], [data-testid=approval-deny]')?.focus();
  }, [waitingId]);
  /** What a screen reader hears: a card that waits, and a mode switch. */
  const [announce, setAnnounce] = useState('');
  const waitingTitle = waitingId ? (p.chat.items.find((x) => x.id === waitingId) as Extract<ChatItem, { kind: 'approval' }> | undefined)?.title : undefined;
  useEffect(() => {
    if (waitingTitle) setAnnounce(`${CHAT_ACCESS.waiting}: ${waitingTitle}`);
  }, [waitingId, waitingTitle]);
  const firstMode = useRef(true);
  useEffect(() => {
    if (firstMode.current) {
      firstMode.current = false;
      return;
    }
    setAnnounce(`${CHAT_ACCESS.modeLabel}: ${CHAT_ACCESS.modes[p.chat.mode]}`);
  }, [p.chat.mode]);
  const jumpDown = useCallback(() => {
    setStick(afterJump());
    toBottom();
  }, [setStick, toBottom]);
  /** Groups of one tool's cards you opened. */
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const toggleGroup = useCallback((id: string) => setOpenGroups((g) => {
    const next = new Set(g);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);
  const setMode = useCallback((m: ChatMode) => void window.cutroom.chatSetMode(m).catch(() => undefined), []);
  /** Working with nothing new arriving for a moment: the sparkle pulses so you can see it is still busy. */
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    setQuiet(false);
    if (!working) return;
    const t = window.setTimeout(() => setQuiet(true), 1200);
    return () => window.clearTimeout(t);
  }, [working, p.chat.items]);

  /** Waiting for your go-ahead after Claude listed what it would do for the open comments. */
  const [confirmComments, setConfirmComments] = useState<{ after: number } | 'ready' | null>(null);
  const turns = p.chat.turns ?? 0;
  /** Messages that wait until Claude is done. */
  const queued = p.chat.working ? (p.chat.queue ?? []) : [];
  // Messages that did not go come back to the box, before what you type now, with their files.
  const { returned } = p.chat;
  const { onTaken, onNotice } = p;
  const back = useRef<QueuedMessage[] | null>(null);
  useEffect(() => {
    if (!returned?.length || back.current === returned) return;
    back.current = returned;
    const files = [...returned.flatMap((m) => m.attachments), ...ready];
    setDraft((d) => [...returned.map((m) => (m.own ? m.text : '')), d].filter((x) => x.trim()).join('\n\n'));
    setAttached((a) => [...files.slice(0, 5), ...a.filter((x) => 'pending' in x)]);
    for (const extra of files.slice(5)) void window.cutroom.attachRemove(extra.id);
    // The plan for the comments was never made: nothing to confirm.
    if (returned.some((m) => m.mode === 'plan')) setConfirmComments(null);
    if (files.length > 5) onNotice(CHAT_QUEUE.tooMany);
    onTaken();
  }, [returned, ready, onTaken, onNotice]);

  useEffect(() => {
    // Ready once the turn that makes the list is finished (counted: a fast turn may never show as working).
    if (confirmComments && confirmComments !== 'ready' && turns > confirmComments.after && !working) setConfirmComments('ready');
  }, [confirmComments, turns, working]);
  const send = useCallback(
    (text: string, mode: 'normal' | 'plan' = 'normal') => {
      const t = text.trim();
      if (!t) return;
      // The buttons' own requests are for now, not for later: they never wait behind other work.
      const own = t !== DO_OPEN_COMMENTS && t !== PLAN_OPEN_COMMENTS && t !== CONFIRM_OPEN_COMMENTS;
      if (!own && working) return;
      // Your own message always brings the view down (and sticks again).
      jumpDown();
      // Comments put in with Ask Claude go first, quoted, so Claude knows which ones you mean.
      const refs = mode === 'normal' && own ? p.references ?? [] : [];
      const message = refs.length ? `${refs.map((r) => `> ${r.text.replace(/\n/g, ' ')}`).join('\n>\n')}\n\n${t}` : t;
      // While Claude works it waits its turn, with its files and quoted comments. What can't go comes back to the box.
      p.onQueue({ text: message, attachments: mode === 'normal' ? ready : [], mode, own });
      if (refs.length) p.onClearReferences?.();
      if (mode === 'normal' && ready.length) setAttached((a) => a.filter((x) => 'pending' in x));
      if (t === draft.trim()) setDraft('');
    },
    // (The files and the text change without a new `p`: a send must see the ones on screen.)
    [working, p, jumpDown, ready, draft],
  );

  /** This chat's name (from its first message, or the one you gave it); a click renames it. */
  const [chatName, setChatName] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  useEffect(() => {
    const id = p.chat.sessionId;
    if (!id) {
      setChatName(null);
      setNaming(null);
      return;
    }
    if (p.chat.working) return;
    let live = true;
    void window.cutroom.chatSessions().then((list) => {
      if (live) setChatName(list.sessions.find((x) => x.id === id)?.title ?? null);
    });
    return () => {
      live = false;
    };
  }, [p.chat.sessionId, p.chat.working]);
  const saveName = async () => {
    const id = p.chat.sessionId;
    const name = naming?.trim();
    setNaming(null);
    if (!id || !name || name === chatName) return;
    if (await window.cutroom.chatRename(id, name)) setChatName(name.slice(0, 60));
    else p.onNotice(CHAT_NAME.failed);
  };

  const openSessions = async (el: Element) => {
    const list = await window.cutroom.chatSessions();
    setSessions(list.sessions);
    menu.open(el);
  };
  const earlier = sessions.filter((s) => s.id !== p.chat.sessionId).slice(0, 8);
  const newChat = () => void window.cutroom.chatNew().then(p.onClear);
  const menuItems: MenuItem[] = [
    { label: 'New chat', icon: Plus, testId: 'chat-new', disabled: working, onSelect: newChat },
    {
      label: p.chat.sessionId ? 'Copy command to resume in Claude Code' : 'Copy resume command (send a message first)',
      icon: TerminalSquare,
      testId: 'chat-copy-resume',
      disabled: !p.chat.sessionId,
      onSelect: () => void window.cutroom.chatCopyResume().then((ok) => ok && p.onNotice('Copied. Paste it in a terminal to continue this chat in Claude Code.')),
    },
    // Earlier chats: the first message on one line and when it was last used; a click resumes it.
    ...earlier.map((s, i) => ({
      label: firstLine(s.title) || 'Untitled chat',
      detail: relativeDate(s.updatedAt),
      icon: MessageSquare,
      testId: 'chat-resume',
      disabled: working,
      ...(i === 0 ? { section: 'Earlier chats' } : {}),
      // The panel fills with the earlier messages as they arrive from the main process.
      onSelect: () => void window.cutroom.chatResume(s.id),
    })),
  ];

  const card: CardProps = { onShowClips: p.onShowClips, onUndoEdit: p.onUndoEdit, editState: p.editState, onNotice: p.onNotice, aspect: p.frameAspect ?? 16 / 9 };

  // The model menu's rows: a check on the one in use.
  const { newest, older } = splitModels(modelOptions(models, p.model ?? DEFAULT_CHAT_MODEL));
  const modelRows = (list: readonly ChatModelOption[], section: string, hints: boolean): MenuItem[] =>
    list.map((m, i) => {
      const checked = m.id === (p.model ?? DEFAULT_CHAT_MODEL);
      return {
        label: m.label,
        // Only a text that fits on one line; Settings > Agents shows them all in full.
        ...(hints && m.description && m.description.length <= 45 ? { hint: m.description } : {}),
        checked,
        ...(checked ? { icon: Check } : {}),
        testId: `picker-model-${m.id}`,
        ...(i === 0 ? { section } : {}),
        onSelect: () => p.onModel?.(m.id as ChatModel),
      };
    });

  return (
    <aside
      className={`pane chat-pane${p.overlay ? ' overlay' : ''}`}
      data-testid="chat-panel"
      data-mode={p.overlay ? 'overlay' : 'dock'}
      aria-label="Chat with Claude"
      onDragOver={(e) => {
        const types = Array.from(e.dataTransfer.types);
        if (!types.includes('Files') && !types.includes('application/x-cutroom-media')) return;
        // Files dropped here are references for the chat, not imports.
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        if (!dropping) setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        setDropping(false);
        const mediaId = e.dataTransfer.getData('application/x-cutroom-media');
        const files = Array.from(e.dataTransfer.files ?? []);
        if (!mediaId && files.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (mediaId) {
          const ref = p.mediaRef?.(mediaId);
          if (ref) void attach(ref.name, () => window.cutroom.attachMedia(ref.path, ref.name));
        } else void attach(files.length === 1 ? files[0].name : `${files.length} files`, () => window.cutroom.attachDropped(files));
      }}
    >
      {dropping && (
        <div className="drop-overlay" data-testid="chat-drop-overlay">
          Drop to attach as a reference
        </div>
      )}
      <div className="chat-head">
        <span className={`av agent chat-av${working && quiet ? ' thinking' : ''}`} data-testid="chat-avatar" data-thinking={working && quiet ? 'true' : undefined} aria-hidden>
          <Sparkle size={14} fill="currentColor" strokeWidth={0} />
        </span>
        {/* The chat's name is the header's title; a click renames it in place. */}
        <h2 className="chat-title">
          {naming !== null ? (
            <input
              className="chat-name-input"
              aria-label={CHAT_NAME.field}
              data-testid="chat-name-input"
              value={naming}
              maxLength={60}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setNaming(e.target.value)}
              onBlur={() => void saveName()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void saveName();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setNaming(null);
                }
              }}
            />
          ) : p.chat.sessionId ? (
            <button type="button" className="chat-name-btn" title={CHAT_NAME.rename} data-testid="chat-name" onClick={() => setNaming(chatName ?? '')}>
              <span className="ellipsis">{chatName ?? CHAT_NAME.untitled}</span>
              <Pencil size={12} strokeWidth={2} className="chat-name-pencil" aria-hidden />
            </button>
          ) : (
            // A chat can be named once it has a first message (its name comes from that message).
            <span className="chat-name-btn static" title={CHAT_NAME.unsent} data-testid="chat-name">
              <span className="ellipsis">{CHAT_NAME.untitled}</span>
            </span>
          )}
        </h2>
        <span className={`status-chip ${working ? 'working' : 'idle'}`} data-testid="chat-status">
          <span className="status-dot" aria-hidden />
          {working ? (p.chat.helpers ? CHAT_HELPERS(p.chat.helpers) : 'Working') : 'Idle'}
        </span>
        <Button icon={HistoryIcon} label="Chats" onClick={(e) => void openSessions(e.currentTarget)} testId="chat-sessions" />
        <Button icon={X} label="Close chat" shortcut="Mod+J" onClick={p.onClose} testId="chat-close" />
      </div>
      {/* No surprises: opening the project reopened its last chat, and a new one is a click away. */}
      {p.chat.continued && p.chat.sessionId && (
        <div className="chat-continued" data-testid="chat-continued">
          <span className="ellipsis">{CHAT_CONTINUED.line}</span>
          <span aria-hidden>·</span>
          <button type="button" className="link" title={CHAT_CONTINUED.newChatTip} disabled={working} onClick={newChat} data-testid="chat-continued-new">
            {CHAT_CONTINUED.newChat}
          </button>
        </div>
      )}

      <div
        className="chat-scroll"
        ref={scroller}
        data-testid="chat-messages"
        data-stick={unseen ? 'false' : undefined}
        tabIndex={-1}
        onScroll={(e) => {
          setStick(afterScroll(stickRef.current, e.currentTarget));
          checkWaiting();
        }}
        onKeyDown={(e) => {
          // End (outside a text box): the newest message, sticking again.
          if (e.key === 'End' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            jumpDown();
          }
        }}
      >
        {p.chat.items.length === 0 && needsSetup ? (
          <div className="chat-empty setup-card" data-testid="chat-setup-card">
            <div className="empty-title">{CLAUDE_KEY.cardTitle}</div>
            <div className="empty-line">{CLAUDE_KEY.cardLine}</div>
            <Button size="sm" variant="primary" icon={KeyRound} testId="setup-card-key" onClick={() => p.onOpenKey?.()}>
              {CLAUDE_KEY.add}
            </Button>
            <SetupLinks testId="setup-card" />
            <div className="empty-line">
              {CLAUDE_KEY.cardOutside}{' '}
              <button type="button" className="link" onClick={() => p.onManageAgents?.()} data-testid="setup-card-agents">
                {CLAUDE_KEY.cardOutsideLink}
              </button>
            </div>
            <Button
              size="sm"
              variant="secondary"
              testId="setup-card-close"
              onClick={() => {
                setSetupClosed(true);
                try {
                  window.localStorage.setItem('cutroom.setupCardClosed', '1');
                } catch {
                  // Not important.
                }
              }}
            >
              {CLAUDE_KEY.cardClose}
            </Button>
          </div>
        ) : p.chat.items.length === 0 ? (
          <div className="chat-empty">
            <div className="empty-title">Ask Claude to edit this project</div>
            <div className="empty-line">Claude reads the timeline and your comments. Its edits go on your clips as badges with its name, and you can reset each one on its own.</div>
            <div className="starters">
              {STARTERS.map((s) => (
                <button key={s} type="button" className="starter" onClick={() => send(s === STARTERS[0] ? DO_OPEN_COMMENTS : s)} data-testid="chat-starter">
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="chat-list" ref={list}>
          {groupToolCards(p.chat.items).map((row) => {
            if (row.kind === 'group') {
              return <ToolGroup key={row.id} id={row.id} name={row.name} items={row.items as Extract<ChatItem, { kind: 'tool' }>[]} open={openGroups.has(row.id)} onToggle={toggleGroup} card={card} />;
            }
            const item = row.item;
            if (item.kind === 'approval') return <ApprovalCard key={item.id} item={item} />;
            if (item.kind === 'user') {
              return (
                <div key={item.id} className="msg-user" data-testid="chat-user">
                  <Markdown className="bubble" text={item.text} onLink={openLink} />
                  {(item.context.length > 0 || item.mode) && (
                    <div className="ctx-chips">
                      {item.mode && (
                        <span className={`ctx-chip mode-chip ${item.mode}`} data-testid="turn-mode" data-mode={item.mode} title={CHAT_ACCESS.modeTips[item.mode]}>
                          {CHAT_ACCESS.modes[item.mode]}
                        </span>
                      )}
                      {item.context.map((c) => (
                        <span key={c} className="ctx-chip">
                          {c}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            if (item.kind === 'text') {
              return (
                <div key={item.id} className="msg-agent" data-testid="chat-agent">
                  <Markdown text={item.text} onLink={openLink} />
                </div>
              );
            }
            if (item.kind === 'notice') {
              return (
                <div key={item.id} className="chat-notice" data-testid="chat-notice">
                  {item.text}
                </div>
              );
            }
            if (item.kind === 'error') {
              return (
                <div key={item.id} className={`chat-error${item.login ? ' login' : ''}`} role="alert" data-testid="chat-error">
                  <CircleAlert size={14} strokeWidth={1.75} aria-hidden />
                  <span>{item.message}</span>
                  {/* A setup problem: one click to the key (add one, or change the one that failed). */}
                  {item.login && p.onOpenKey && (
                    <Button size="sm" variant="secondary" icon={KeyRound} testId="chat-error-key" onClick={() => p.onOpenKey?.()}>
                      {setup?.key.saved ? CLAUDE_KEY.change : CLAUDE_KEY.add}
                    </Button>
                  )}
                </div>
              );
            }
            // A report about Cutroom: a card with its text and what to do with it.
            if (item.name === 'write_feedback') return <FeedbackCard key={item.id} id={item.id} state={item.state} result={item.result} onNotice={card.onNotice} />;
            return <ToolCard key={item.id} item={item} {...card} />;
          })}
          {/* Busy, right under the newest message (the header's mark is far from where you look). Screen readers hear the header's status. */}
          {working && (
            <div className={`chat-busy${waitingId ? ' waiting' : ''}`} data-testid="chat-busy" aria-hidden>
              <span className={`av agent chat-av${waitingId ? '' : ' thinking'}`}>
                <Sparkle size={11} fill="currentColor" strokeWidth={0} />
              </span>
              <span className="chat-busy-text">
                {waitingId ? CHAT_BUSY_LINE.waiting : p.chat.helpers ? CHAT_HELPERS(p.chat.helpers) : p.chat.items.some((x) => x.kind === 'tool' && x.state === 'running') ? CHAT_BUSY_LINE.working : CHAT_BUSY_LINE.thinking}
              </span>
            </div>
          )}
          {queued.map((m) => (
            <div key={m.id} className="msg-user queued" data-testid="chat-queued" title={p.chat.helpers ? CHAT_QUEUE.helpersTip : CHAT_QUEUE.tip}>
              <Markdown className="bubble" text={m.text} onLink={openLink} />
              <div className="ctx-chips">
                {m.attachments.map((a) => (
                  <span key={a.id} className="ctx-chip">
                    Attached {a.name}
                  </span>
                ))}
                <span className="ctx-chip queued-chip">
                  {p.chat.helpers ? CHAT_QUEUE.helpers : CHAT_QUEUE.queued}
                  <button
                    type="button"
                    className="chip-x"
                    aria-label={CHAT_QUEUE.remove}
                    title={CHAT_QUEUE.remove}
                    data-testid="chat-queued-remove"
                    onClick={() => {
                      p.onUnqueue(m.id);
                      for (const a of m.attachments) void window.cutroom.attachRemove(a.id);
                    }}
                  >
                    <X size={10} strokeWidth={2.25} aria-hidden />
                  </button>
                </span>
              </div>
            </div>
          ))}
          </div>
        )}
      </div>
      <div className="sr-only" aria-live="polite" data-testid="chat-announce">
        {announce}
      </div>
      {waitingHidden && (
        <button type="button" className="new-messages waiting" onClick={jumpToWaiting} data-testid="chat-jump-waiting">
          <ShieldQuestion size={12} strokeWidth={2} aria-hidden />
          {CHAT_ACCESS.waiting}
        </button>
      )}
      {unseen && !waitingHidden && (
        <button type="button" className="new-messages" title={CHAT_ACCESS.newMessagesTip} onClick={jumpDown} data-testid="chat-new-messages">
          <ArrowDown size={12} strokeWidth={2} aria-hidden />
          {CHAT_ACCESS.newMessages}
        </button>
      )}

      <div className="chat-foot">
        {confirmComments === 'ready' ? (
          <div className="confirm-bar" data-testid="chat-confirm-comments">
            <span>Some comments came with the project file. Check Claude’s list above, then:</span>
            <div className="tool-actions">
              <Button size="sm" variant="secondary" onClick={() => setConfirmComments(null)} testId="chat-confirm-cancel">
                Cancel
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={working}
                onClick={() => {
                  setConfirmComments(null);
                  send(CONFIRM_OPEN_COMMENTS);
                }}
                testId="chat-confirm-go"
              >
                Do them
              </Button>
            </div>
          </div>
        ) : (
          p.openComments > 0 && (
            <Button
              size="sm"
              variant="secondary"
              className="comment-action"
              icon={MessageSquareText}
              disabled={working}
              onClick={() => {
                // Comments that came with the file (maybe from someone else): plan first, act after you confirm.
                if (p.foreignComments > 0) {
                  setConfirmComments({ after: turns });
                  send(PLAN_OPEN_COMMENTS, 'plan');
                } else send(DO_OPEN_COMMENTS);
              }}
              testId="chat-do-comments"
            >
              Do open comments ({p.openComments})
            </Button>
          )
        )}
        <div className="composer">
          <div className="ctx-chips">
            {(p.references ?? []).map((r) => (
              <span key={r.id} className="ctx-chip comment-ref" data-testid="chat-comment-chip" title={r.text}>
                <MessageSquare size={11} strokeWidth={2} aria-hidden />
                <span className="ellipsis">{r.label}</span>
                <button type="button" className="chip-x" aria-label="Remove this comment from the message" onClick={() => p.onRemoveReference?.(r.id)}>
                  <X size={10} strokeWidth={2.25} aria-hidden />
                </button>
              </span>
            ))}
            {p.playhead && <PlayheadChip source={p.playhead.source} fps={p.playhead.fps} />}
            {p.contextChips.map((c) => (
              <span key={c} className="ctx-chip">
                {c}
              </span>
            ))}
          </div>
          {attached.length > 0 && (
            <div className="attach-chips" data-testid="attach-chips">
              {attached.map((a) =>
                'pending' in a ? (
                  <span key={a.pending} className="attach-chip pending" data-testid="attach-chip" data-state="reading">
                    <span className="attach-thumb" aria-hidden />
                    <span className="attach-text">
                      <span className="ellipsis">{a.name}</span>
                      <span className="attach-status">Reading…</span>
                    </span>
                  </span>
                ) : (
                  <span key={a.id} className="attach-chip" data-testid="attach-chip" data-kind={a.kind} data-state="ready" title={`What leaves this computer: ${a.leaves}${a.cut ? ' Only the first 10 minutes were read.' : ''}`}>
                    <span className="attach-thumb" aria-hidden>
                      {a.thumb ? <img src={a.thumb} alt="" /> : <Paperclip size={12} strokeWidth={2} />}
                      {a.durationSec ? <span className="attach-dur mono">{`${Math.floor(a.durationSec / 60)}:${String(Math.round(a.durationSec % 60)).padStart(2, '0')}`}</span> : null}
                    </span>
                    <span className="attach-text">
                      <span className="ellipsis">{a.name}</span>
                      <span className="attach-status" data-testid="attach-status">
                        {a.status}
                        {a.cut ? ' · first 10 min' : ''}
                      </span>
                    </span>
                    <button type="button" className="chip-x" aria-label={`Remove ${a.name}`} data-testid="attach-remove" onClick={() => removeAttachment(a.id)}>
                      <X size={11} strokeWidth={2.25} aria-hidden />
                    </button>
                  </span>
                ),
              )}
            </div>
          )}
          <textarea
            ref={input}
            className="composer-input"
            placeholder={ready.length ? CHAT_QUEUE.aboutFile : 'Ask Claude to edit…'}
            value={draft}
            rows={2}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              // A pasted picture becomes an attachment (text pastes as usual).
              const item = Array.from(e.clipboardData.items).find((i) => i.kind === 'file' && /^image\/(png|jpeg)$/.test(i.type));
              const file = item?.getAsFile();
              if (!file) return;
              e.preventDefault();
              void attach('Pasted image', async () => window.cutroom.attachPaste(new Uint8Array(await file.arrayBuffer())));
            }}
            onKeyDown={(e) => {
              // Shift+Tab switches the permission mode, as in Claude Code (Ask, Auto, Plan).
              if (e.key === 'Tab' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
                e.preventDefault();
                setMode(nextMode(p.chat.mode));
                return;
              }
              if (e.key.toLowerCase() === 'a' && e.shiftKey && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void attach('Files', () => window.cutroom.attachPick());
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send(draft);
              }
            }}
            data-testid="chat-input"
            aria-label="Message to Claude"
          />
          <div className="composer-row">
            <button
              type="button"
              className="btn ghost icon sm attach-btn"
              aria-label="Attach reference files"
              title={`Attach reference files (${navigator.platform.startsWith('Mac') ? '⇧⌘A' : 'Ctrl+Shift+A'})`}
              data-testid="chat-attach"
              disabled={ready.length >= 5}
              onClick={() => void attach('Files', () => window.cutroom.attachPick())}
            >
              <Paperclip size={16} strokeWidth={1.75} aria-hidden />
            </button>
            {/* The agent and its model, picked here like Claude.ai and Cursor do (was the header). */}
            <button
              type="button"
              className="agent-picker"
              aria-haspopup="menu"
              aria-expanded={Boolean(picker.anchor)}
              aria-label={`Agent and model: Claude, ${modelLabel(p.model)}`}
              title="Agent and model"
              data-testid="agent-picker"
              onClick={(e) => picker.open(e.currentTarget)}
            >
              <span className="ellipsis">
                Claude · <span data-testid="agent-picker-model">{modelLabel(p.model)}</span>
              </span>
              <ChevronDown size={12} strokeWidth={2} aria-hidden />
            </button>
            {/* The permission mode, Claude Code's own (Shift+Tab in the box cycles it). */}
            <button
              type="button"
              className={`agent-picker mode-picker ${p.chat.mode}`}
              aria-haspopup="menu"
              aria-expanded={Boolean(modeMenu.anchor)}
              aria-label={`${CHAT_ACCESS.modeLabel}: ${CHAT_ACCESS.modes[p.chat.mode]}`}
              title={CHAT_ACCESS.modeSwitch}
              data-testid="mode-picker"
              data-mode={p.chat.mode}
              onClick={(e) => modeMenu.open(e.currentTarget)}
            >
              <span className="ellipsis">{CHAT_ACCESS.modes[p.chat.mode]}</span>
              <ChevronDown size={12} strokeWidth={2} aria-hidden />
            </button>
            {attached.length > 0 && <span className="fg3 attach-note ellipsis">References only, not added to Media</span>}
            <span className="grow" />
            {working && (
              <button type="button" className="send-btn stop" onClick={() => void window.cutroom.chatStop()} aria-label="Stop" title="Stop" data-testid="chat-stop">
                <Square size={12} fill="currentColor" strokeWidth={0} aria-hidden />
              </button>
            )}
            {/* While Claude works, the arrow is there once you typed something: that message waits its turn. */}
            {(!working || draft.trim()) && (
              <button type="button" className="send-btn" disabled={!draft.trim() || busyAttaching} onClick={() => send(draft)} aria-label={working ? CHAT_QUEUE.send : 'Send'} title={working ? CHAT_QUEUE.send : 'Send (Enter)'} data-testid="chat-send">
                <ArrowUp size={16} strokeWidth={2} aria-hidden />
              </button>
            )}
          </div>
        </div>
      </div>
      {menu.anchor && <Menu anchor={menu.anchor} items={menuItems} onClose={menu.close} label="Chats" />}
      {modeMenu.anchor && (
        <Menu
          anchor={modeMenu.anchor}
          label={CHAT_ACCESS.modeLabel}
          onClose={modeMenu.close}
          items={[
            ...CHAT_MODES.map((m, i) => ({
              label: CHAT_ACCESS.modes[m],
              hint: CHAT_ACCESS.modeTips[m],
              checked: m === p.chat.mode,
              ...(m === p.chat.mode ? { icon: Check } : {}),
              ...(i === 0 ? { section: CHAT_ACCESS.modeLabel } : {}),
              testId: `mode-${m}`,
              onSelect: () => setMode(m),
            })),
            // The access (what Claude can reach) lives in Settings > Agents: a link to it, naming the current one.
            ...(p.onOpenAccess ? [{ label: CHAT_ACCESS.changeAccess, hint: p.chat.access === 'full' ? CHAT_ACCESS.full : CHAT_ACCESS.web, title: CHAT_ACCESS.changeAccessTip, icon: Settings2, section: CHAT_ACCESS.access, testId: 'mode-access', onSelect: () => p.onOpenAccess?.() }] : []),
          ]}
        />
      )}
      {picker.anchor && (
        <Menu
          anchor={picker.anchor}
          label="Agent and model"
          onClose={picker.close}
          items={[
            // The built-in chat runs Claude: pick the model (it applies from your next message).
            ...modelRows(newest, 'Claude · built-in', true),
            // Older versions: names only, so the list stays short.
            ...modelRows(older, 'Older models', false),
            // Other agents connect over MCP from their own apps; chatting with them here comes later.
            { label: 'Codex', detail: 'coming later', icon: Plug, disabled: true, section: 'Other agents in this chat', testId: 'picker-later-codex', onSelect: () => undefined },
            { label: 'Gemini CLI and others', detail: 'coming later', icon: Plug, disabled: true, testId: 'picker-later-acp', onSelect: () => undefined },
            { label: 'Manage agents…', icon: Plug, shortcut: 'Mod+Shift+K', section: '', testId: 'picker-manage', onSelect: () => p.onManageAgents?.() },
          ]}
        />
      )}
    </aside>
  );
}

/** The playhead chip: only this re-renders while the playhead moves. */
function PlayheadChip({ source, fps }: { source: PlayheadSource; fps: number }) {
  const frame = usePlayheadValue(source, (f) => f);
  return (
    <span className="ctx-chip" data-testid="playhead-chip">
      Playhead {formatTimecode(frame, fps)}
    </span>
  );
}
