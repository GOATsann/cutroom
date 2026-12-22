import { randomBytes } from 'node:crypto';
import { link, lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CommandError } from '../core';
import { alive } from './access';

/**
 * One writer per project file. A lock file next to the project
 * (".<name>.lock") names the process that may write it: the app holds it
 * while the project is open there; the headless server takes it just for each
 * write.
 *
 * - Taking it is atomic: the owner's pid is written to a private temporary
 *   file, which is then hard-linked to the lock path. link() fails if the lock
 *   exists, so a lock is never seen half written and two processes can never
 *   both create it.
 * - A lock whose process is gone is removed only under a second lock
 *   (".<name>.lock.takeover", taken the same way), after checking again that it
 *   is the very same file (same inode) and still stale. Only one process can
 *   do that at a time, and nobody else ever deletes a lock it does not own.
 * - A lock that cannot be read (not ours, a link, or garbage) counts as held
 *   for a grace period after it last changed, so it is never removed while a
 *   writer may still be filling it in.
 */

export interface ProjectLock {
  path: string;
  release(): Promise<void>;
}

/** How long an unreadable lock is respected before it may be taken over. */
export const LOCK_GRACE_MS = 5000;
/** A takeover lock older than this is left over from a crash and may be removed. */
const TAKEOVER_STALE_MS = 10_000;

export function lockPathFor(projectPath: string): string {
  return join(dirname(projectPath), `.${basename(projectPath)}.lock`);
}

interface LockState {
  ino: number;
  mtimeMs: number;
  pid: number | null;
}

/** The lock as it is on disk (never follows a link), or null when there is none. */
async function readLock(path: string): Promise<LockState | null> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return null;
  }
  if (!st.isFile()) return { ino: st.ino, mtimeMs: st.mtimeMs, pid: null };
  try {
    const v = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown };
    return { ino: st.ino, mtimeMs: st.mtimeMs, pid: typeof v.pid === 'number' ? v.pid : null };
  } catch {
    return { ino: st.ino, mtimeMs: st.mtimeMs, pid: null };
  }
}

/** Create `path` holding our pid, atomically; false when it already exists. */
async function createExclusive(path: string, pid: number): Promise<boolean> {
  const tmp = `${path}.${pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify({ pid, at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
  try {
    await link(tmp, path);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    throw e;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

function stale(state: LockState, now = Date.now()): boolean {
  if (state.pid !== null) return !alive(state.pid);
  return now - state.mtimeMs > LOCK_GRACE_MS;
}

/**
 * Remove a stale lock, but only the one we judged stale (same inode), and only
 * while holding the takeover lock.
 */
async function takeOver(path: string, judged: LockState, pid: number): Promise<void> {
  const guard = `${path}.takeover`;
  if (!(await createExclusive(guard, pid))) {
    const g = await readLock(guard);
    // A takeover that crashed half way leaves its guard behind: clear it after a while.
    if (g && Date.now() - g.mtimeMs > TAKEOVER_STALE_MS && (g.pid === null || !alive(g.pid))) await unlink(guard).catch(() => undefined);
    return;
  }
  try {
    const now = await readLock(path);
    if (now && now.ino === judged.ino && stale(now)) await unlink(path).catch(() => undefined);
  } finally {
    await unlink(guard).catch(() => undefined);
  }
}

/** Take the lock, waiting up to `waitMs` for another writer to finish. */
export async function acquireProjectLock(projectPath: string, waitMs = 3000, pid = process.pid): Promise<ProjectLock> {
  const path = lockPathFor(projectPath);
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await createExclusive(path, pid)) {
      let released = false;
      return {
        path,
        release: async () => {
          if (released) return;
          released = true;
          // Only our own lock is ever removed by us (and nobody removes a live one).
          if ((await readLock(path))?.pid === pid) await unlink(path).catch(() => undefined);
        },
      };
    }
    const state = await readLock(path);
    if (state) {
      if (state.pid === pid) throw new CommandError('This process already holds the project lock.');
      if (stale(state)) {
        await takeOver(path, state, pid);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CommandError(state.pid !== null ? `The project is being written by another Cutroom process (pid ${state.pid}). Try again in a moment.` : 'The project is locked by another program. Try again in a moment.');
      }
    }
    await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
  }
}

/** The process holding a project's lock, if it is still running. */
export async function lockHolder(projectPath: string): Promise<number | null> {
  const state = await readLock(lockPathFor(projectPath));
  return state && state.pid !== null && alive(state.pid) ? state.pid : null;
}
