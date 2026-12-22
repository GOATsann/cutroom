import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { writeFileAtomic } from '../main/atomicWrite';

/**
 * The chat last used with each project, so opening a project reopens its chat (one chat per
 * project, or one chat per kind of video shared by several projects: the same session may be the last
 * one of many projects).
 *
 * Kept in the app's data folder (chat-last-session.json), never in the project file. The key is the
 * project file's real path. A Cutroom project file has no id of its own that lasts (the version
 * token's project id is made fresh each time a project opens), so a rename or move made by Cutroom
 * (Home's Rename, renaming the project in the editor) moves the entry with it, as workspace trust does;
 * a file moved by hand in the Finder or Explorer opens with a new chat.
 */

export interface LastChatEntry {
  /** The project file's real path. */
  project: string;
  /** The Claude Code session id. */
  session: string;
  /** When it was last used with that project (ISO). */
  at: string;
}

export const LAST_CHAT_FILE = 'chat-last-session.json';
/** The most projects remembered (the oldest go first). */
export const LAST_CHAT_MAX = 500;

const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Entries read from the file, tidied: well-formed, one per project, newest first, at most LAST_CHAT_MAX. */
export function cleanLastChats(raw: unknown): LastChatEntry[] {
  const list = Array.isArray((raw as { entries?: unknown } | null)?.entries) ? ((raw as { entries: unknown[] }).entries) : [];
  const seen = new Set<string>();
  const out: LastChatEntry[] = [];
  for (const e of list as Partial<LastChatEntry>[]) {
    if (typeof e?.project !== 'string' || !e.project || e.project.length > 4096 || typeof e.session !== 'string' || !SESSION_ID.test(e.session)) continue;
    if (seen.has(e.project)) continue;
    seen.add(e.project);
    out.push({ project: e.project, session: e.session, at: typeof e.at === 'string' ? e.at : '' });
  }
  return out.slice(0, LAST_CHAT_MAX);
}

/** The session last used with this project, or null. */
export function lastChatFor(list: readonly LastChatEntry[], project: string): string | null {
  return list.find((e) => e.project === project)?.session ?? null;
}

/** This session is now the project's last chat (first in the list; other projects keep theirs). */
export function recordLastChat(list: readonly LastChatEntry[], project: string, session: string, at: string): LastChatEntry[] {
  return [{ project, session, at }, ...list.filter((e) => e.project !== project)].slice(0, LAST_CHAT_MAX);
}

/**
 * A project file moved (renamed, or its folder renamed): its entry follows it, and so does every entry
 * inside a moved folder. A project that lands on a path with an entry of its own replaces that entry.
 */
export function movedLastChats(list: readonly LastChatEntry[], fromFile: string, toFile: string, folder: { from: string; to: string } | null = null): LastChatEntry[] {
  const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const moved = list.map((e) => {
    if (e.project === fromFile) return { ...e, project: toFile };
    if (folder && under(e.project, folder.from)) return { ...e, project: folder.to + e.project.slice(folder.from.length) };
    return e;
  });
  // One entry per project: the moved one wins over one the new path had.
  const movedPaths = new Set(moved.filter((e, i) => e !== list[i]).map((e) => e.project));
  return moved.filter((e, i) => !(e === list[i] && movedPaths.has(e.project)));
}

/** A session that is gone (its transcript was deleted): no project opens it any more. */
export function forgetSession(list: readonly LastChatEntry[], session: string): LastChatEntry[] {
  return list.filter((e) => e.session !== session);
}

/** The file-backed store (writes one at a time, atomically, readable only by you). */
export class LastChatStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dataDir: string) {}

  /** The key for a project file: its real path (the path itself when it can't be resolved). */
  static async key(path: string): Promise<string> {
    return realpath(path).catch(() => path);
  }

  async list(): Promise<LastChatEntry[]> {
    try {
      return cleanLastChats(JSON.parse(await readFile(join(this.dataDir, LAST_CHAT_FILE), 'utf8')));
    } catch {
      return [];
    }
  }

  async get(projectPath: string): Promise<string | null> {
    return lastChatFor(await this.list(), await LastChatStore.key(projectPath));
  }

  async set(projectPath: string, session: string): Promise<void> {
    if (!SESSION_ID.test(session)) return;
    const key = await LastChatStore.key(projectPath);
    await this.change((list) => (lastChatFor(list, key) === session && list[0]?.project === key ? null : recordLastChat(list, key, session, new Date().toISOString())));
  }

  /** Real paths, as the main process has them when Cutroom renames or moves a project. */
  async move(fromFile: string, toFile: string, folder: { from: string; to: string } | null = null): Promise<void> {
    await this.change((list) => movedLastChats(list, fromFile, toFile, folder));
  }

  async forget(session: string): Promise<void> {
    await this.change((list) => (list.some((e) => e.session === session) ? forgetSession(list, session) : null));
  }

  /** Read, change and write, one change at a time (null: nothing to write). */
  private change(f: (list: LastChatEntry[]) => LastChatEntry[] | null): Promise<void> {
    const next = this.queue.then(async () => {
      const out = f(await this.list());
      if (!out) return;
      await mkdir(this.dataDir, { recursive: true });
      await writeFileAtomic(join(this.dataDir, LAST_CHAT_FILE), JSON.stringify({ v: 1, entries: out }, null, 1), 0o600);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
