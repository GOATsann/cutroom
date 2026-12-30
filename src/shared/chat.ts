/**
 * The chat's permission mode (the Agent SDK's own permissionMode values, as Claude Code has them)
 * and its access ("web": Project and Cutroom tools; "full": All files and tools). See src/agent/chatAccess.ts.
 */
export type ChatMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';
export type AccessLevel = 'web' | 'full';
/** Every mode the installed SDK has (sdk.d.ts PermissionMode), in the picker's order. */
export const CHAT_MODES: readonly ChatMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
/** Shift+Tab's cycle, as in Claude Code: Default, Accept edits, Plan mode, Auto mode, then Default again. */
const MODE_CYCLE: readonly ChatMode[] = ['default', 'acceptEdits', 'plan', 'auto'];
export function nextMode(mode: ChatMode): ChatMode {
  const i = MODE_CYCLE.indexOf(mode);
  return i < 0 ? 'default' : MODE_CYCLE[(i + 1) % MODE_CYCLE.length];
}
/** Where an approval card is: waiting for you, or how it ended. */
export type ApprovalState = 'waiting' | 'allowed' | 'always' | 'denied' | 'cancelled';

/** What the chat panel shows, streamed from the main process's Claude session. */
export type ChatEvent =
  /** helpers: how many helper agents work now (absent: none). */
  | { type: 'status'; state: 'working' | 'idle'; sessionId: string | null; helpers?: number }
  /** Start the conversation view over (a resumed chat replays its earlier messages after this). */
  | { type: 'clear' }
  /** Your message, with the context chips that went with it, and the mode it was sent in. */
  | { type: 'user'; id: string; text: string; context: string[]; mode?: ChatMode }
  /** The mode and access level the next message goes with (a new chat, a resumed one, a switch). */
  | { type: 'mode'; mode: ChatMode; access: AccessLevel }
  /**
   * A tool call that waits for you (a command, a file change, a web page, a download), with
   * the action in words and its whole input. `always`: the card offers "Always allow" (never for downloads).
   */
  | { type: 'approval'; id: string; tool: string; title: string; detail: string; always: boolean; tooLong?: boolean; paths?: string[]; reason?: string; lines?: number; state: ApprovalState }
  /** Claude's text so far for one block (replace, do not append). */
  | { type: 'text'; id: string; text: string }
  /** A tool call: running, then done or error with its result text. */
  | { type: 'tool'; id: string; name: string; state: 'running' | 'done' | 'error'; input?: Record<string, unknown>; result?: string; images?: string[] }
  | { type: 'error'; message: string; login?: boolean }
  /** Opening a project reopened the chat last used with it (the panel says so in a quiet line at the top). */
  | { type: 'opened'; continued: boolean }
  /** A quiet line in the conversation (for example: earlier messages not shown). */
  | { type: 'notice'; id: string; text: string }
  | { type: 'done'; sessionId: string | null; stopped?: boolean; costUsd?: number };

export interface ChatSessionInfo {
  id: string;
  title: string;
  /** Folder the session ran in (Claude Code keeps sessions per folder). */
  cwd: string;
  updatedAt: string;
  /** The chat's permission mode (left out: Default). */
  mode?: ChatMode;
  /** The project folder of the chat's last turn (a chat may go on in another project). */
  project?: string;
}

/** Longest chat name (a name you type is cut to this). */
export const CHAT_NAME_MAX = 60;

/**
 * A short name for a chat from its first message, worked out here with no model call: the
 * first sentence without quoted comments, greetings and "please / can you", its first six words,
 * capitalized. "Please do my open comments: make each change…" gives "Do my open comments".
 */
export function suggestChatName(first: string): string {
  let t = String(first ?? '')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('>'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  // The first sentence (or the part before a colon).
  t = t.split(/(?<=[.!?])\s|:\s/)[0] ?? t;
  const filler = /^(hi|hey|hello|ok|okay|so|please|pls|can you|could you|would you|will you|i want you to|i'd like you to|i would like you to|i want to|i'd like to|let's|lets)\b[,!]?\s*/i;
  for (let i = 0; i < 4 && filler.test(t); i += 1) t = t.replace(filler, '');
  const words = t.replace(/[.!?,;:]+$/, '').split(' ').filter(Boolean).slice(0, 6);
  let name = words.join(' ').replace(/[.!?,;:]+$/, '');
  if (name.length > CHAT_NAME_MAX) name = `${name.slice(0, CHAT_NAME_MAX - 1).trimEnd()}…`;
  // The same tidying as a name you type (no control or direction characters, one line, the length).
  const clean = cleanChatName(name);
  return clean ? clean[0].toUpperCase() + clean.slice(1) : 'Untitled chat';
}

/** A chat name you typed, tidied: one line, no control characters, at most CHAT_NAME_MAX characters. Null when nothing is left. */
export function cleanChatName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, CHAT_NAME_MAX).trim();
  return t || null;
}

/** The terminal command that reopens a chat session in Claude Code. */
export function resumeCommand(s: Pick<ChatSessionInfo, 'id' | 'cwd'>): string {
  const q = (p: string) => (/^[A-Za-z0-9_./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);
  return `cd ${q(s.cwd)} && claude --resume ${s.id}`;
}

/*
 * Messages the panel sends to Claude for you are written as you would write
 * them: in the first person ("my comments", "I wrote"), never "they" or "the user".
 */

/** The ready-made "Do open comments" request (all comments are yours). */
export const DO_OPEN_COMMENTS = 'Please do my open comments: make each change I asked for, then resolve each comment with a reply that says what you did.';
/** First step when some comments came with the project file: a plan, no edits. */
export const PLAN_OPEN_COMMENTS = 'Please look at the open comments. Some came with the project file, so I may not have written them. List the change you would make for each one, but do not edit anything yet. Wait for me to confirm.';
/** Your go-ahead after the plan. */
export const CONFIRM_OPEN_COMMENTS = 'Yes, go ahead: make the changes you listed for the open comments, then resolve each comment with a reply that says what you did.';

/** A message was refused because a turn runs. */
export const CHAT_BUSY = 'Claude is working. Press Stop, or wait until it is done.';
