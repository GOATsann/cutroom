/**
 * Home's requests from the page, and the project tools agents get (list, open,
 * create). The page never sends a path: every row has an id this process gave it.
 */
import { realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { CommandError } from '../core/commands';
import type { HomeList, HomeProject } from '../shared/home';
import { TRASH_UNDO_MS } from '../shared/home';
import { lockHolder } from '../agent/projectLock';
import { spawnGuarded } from './guardedSpawn';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { checkProjectMedia, fileStamp, resolveMediaFile, type ProjectMediaCheck } from './mediaAccess';
import { TONEMAP_VERSION, toneMapFor } from './tonemap';
import { readablePath } from './heif';
import { JobQueue } from './jobQueue';
import {
  PendingTrash,
  ProjectIndex,
  RecentStore,
  RECENT_FILE,
  cachedHomeThumb,
  duplicateProjectAt,
  homeThumbArgs,
  homeThumbKey,
  homeThumbTemp,
  listProjects,
  renameProjectAt,
  storeHomeThumb,
  thumbFromPicks,
  trashTargets,
  type ThumbPick,
} from './homeList';

export interface HomeDeps {
  trusted(event: IpcMainInvokeEvent): boolean;
  userData: string;
  projectsRoot(): string;
  /** The project this window has open (null on Home). */
  openPath(): string | null;
  /** Which of a project's files open without asking (the open path's trust rule). */
  allowedMedia(projectPath: string, checks: ProjectMediaCheck[]): Promise<string[]>;
  /** Move to the Trash (tests: their own folder). */
  trash(path: string): Promise<void>;
  /** A project moved (Rename from Home): what was trusted for it moves too. */
  moved(fromReal: string, toReal: string, folder: { from: string; to: string } | null): Promise<void>;
  /** A copy Cutroom made of a project it saved is Cutroom's too. */
  copied(fromReal: string, toReal: string): Promise<void>;
  /** A project went to the Trash: forget what was trusted for it. */
  trashed(real: string): Promise<void>;
  /** How long Move to Trash waits for Undo (default TRASH_UNDO_MS; test builds wait less). */
  trashDelayMs?: number;
  /** Cutroom made (saved) this project: only then may Home act on its whole folder. */
  ours(realProjectPath: string): boolean;
  /** A template (in the save folder's Templates folder): never a project on Home, even after Edit opened it. */
  isTemplate?(path: string): Promise<boolean>;
}

export interface HomeService {
  list(): Promise<HomeList>;
  /** The real path of a row, or null when the id is not from the latest list. */
  pathOf(id: string): string | null;
  /** A project was opened or made here: first in the recent list. */
  opened(path: string): void;
  /** Cutroom quits: every project waiting for its Undo goes to the Trash now. */
  flushTrash(): Promise<void>;
  /** A project is being opened (Open…, a double-click, an agent): a Move to Trash waiting for it is called off. */
  keep(path: string): void;
}

/** Thumbnails of Home are made one at a time, on a queue of their own (Home shows when no project is open, so nothing else waits). */
const thumbQueue = new JobQueue(1);

export function registerHomeIpc(deps: HomeDeps): HomeService {
  const recents = new RecentStore(join(deps.userData, RECENT_FILE));
  // Kept on disk, so a launch reads only projects that changed.
  const index = new ProjectIndex(join(deps.userData, 'home-index.json'));
  const thumbDir = join(deps.userData, 'home-thumbs');
  const ids = new Map<string, string>();
  const byPath = new Map<string, string>();
  const making = new Map<string, Promise<string | null>>();
  const pending = new PendingTrash(
    async (path) => {
      // Checked again when the wait is over: a project opened (here, in another window or by an agent) meanwhile stays.
      if (path === deps.openPath() || (await lockHolder(path)) !== null) return;
      for (const t of await trashTargets(path, deps.projectsRoot(), deps.ours(path))) await deps.trash(t);
      index.forget(path);
      await recents.forget([path]);
      await deps.trashed(path).catch(() => undefined);
    },
    deps.trashDelayMs ?? TRASH_UNDO_MS,
  );
  void recents.load();

  const idFor = (path: string): string => {
    const had = byPath.get(path);
    if (had) return had;
    const id = `h${ids.size.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    ids.set(id, path);
    byPath.set(path, id);
    return id;
  };
  const pathOf = (id: unknown): string | null => (typeof id === 'string' ? (ids.get(id) ?? null) : null);
  const need = (id: unknown): string => pathOf(id) ?? fail('That project is not on Home any more. Look again.');

  /** The thumbnail's cache key for a picked frame (its file as it is now), or null when the file is gone. */
  const keyFor = async (pick: ThumbPick): Promise<{ real: string; stamp: string; key: string } | null> => {
    const real = await resolveMediaFile(pick.path);
    if (!real) return null;
    const stamp = await fileStamp(real);
    return { real, stamp, key: homeThumbKey({ real, stamp, seconds: pick.seconds, toneVersion: TONEMAP_VERSION }) };
  };

  const list = async (): Promise<HomeList> => {
    const root = deps.projectsRoot();
    const hidden = pending.paths;
    await recents.load();
    // The project open in this window is listed too (Home shows only when none is, but agents list from anywhere).
    const { rows: listed, gone, truncated } = await listProjects(root, recents.list(), index, { hidden });
    let rows = listed;
    if (gone.length) void recents.forget(gone);
    // Templates are not projects: one opened with Edit (so in the recent list) stays off Home.
    const templates = deps.isTemplate ? new Set((await Promise.all(rows.map(async (r) => ((await deps.isTemplate!(r.path)) ? r.path : null)))).filter((p): p is string => p !== null)) : new Set<string>();
    if (templates.size) {
      void recents.forget([...templates]);
      rows = rows.filter((r) => !templates.has(r.path));
    }
    // No pictures here (the list stays small and quick); the page asks home:thumb for each.
    const projects: HomeProject[] = rows.map(({ pick, ...r }) => ({ ...r, id: idFor(r.path), thumb: null, thumbPending: Boolean(pick) }));
    return { root, projects, ...(truncated ? { truncated } : {}) };
  };

  /**
   * Make one row's thumbnail (in the background queue): only from a file the project may read
   * without asking. When the picked file is gone or can't be read, the next picture on the timeline
   * is tried, under the same rule (thumbFromPicks).
   */
  const thumb = async (path: string): Promise<string | null> => {
    const meta = await index.meta(path);
    if (!meta?.pick) return null;
    const more = Array.isArray(meta.morePicks) ? meta.morePicks.filter((p) => p && typeof p.path === 'string' && typeof p.seconds === 'number' && (p.kind === 'video' || p.kind === 'image')) : [];
    return thumbFromPicks([meta.pick, ...more], {
      find: keyFor,
      cached: (k) => cachedHomeThumb(thumbDir, k.key),
      allowed: async (pick, k) => {
        const checks = await checkProjectMedia(dirname(path), [pick.path]);
        return (await deps.allowedMedia(path, checks)).includes(k.real);
      },
      make: makeThumb,
    });
  };

  /** The picture of one picked frame, made by ffmpeg (one at a time); null when the file gives no picture. */
  const makeThumb = (pick: ThumbPick, k: { real: string; stamp: string; key: string }): Promise<string | null> => {
    const running = making.get(k.key);
    if (running) return running;
    const job = thumbQueue.add(async (signal) => {
      const ffmpeg = findTool('ffmpeg');
      if (!ffmpeg || signal.aborted) return null;
      const tone = await toneMapFor(k.real, k.stamp).catch(() => null);
      // A HEIC / HEIF photo: its display copy (heif.ts).
      const src = await readablePath(k.real).catch(() => null);
      if (!src) return null;
      const tmp = await homeThumbTemp(thumbDir, k.key);
      const ok = await new Promise<boolean>((resolve) => {
        const g = spawnGuarded(ffmpeg, homeThumbArgs(src, pick.seconds, pick.kind === 'image', tmp, FORMAT_WHITELIST, tone), '');
        const timer = setTimeout(() => g.stop(), 30_000);
        const onAbort = () => g.stop();
        signal.addEventListener('abort', onAbort);
        const done = (v: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(v && !signal.aborted);
        };
        g.child.on('error', () => done(false));
        g.child.on('close', (code) => done(code === 0));
      });
      if (!ok) {
        await rm(tmp, { force: true }).catch(() => undefined);
        return null;
      }
      return storeHomeThumb(thumbDir, k.key, tmp);
    }, null).promise.finally(() => making.delete(k.key));
    making.set(k.key, job);
    return job;
  };

  /** A project another Cutroom (or a headless agent) is writing can't be renamed, copied or trashed now. */
  const notBusy = async (path: string) => {
    if (path === deps.openPath()) fail('That project is open. Go back to Home first.');
    if ((await lockHolder(path)) !== null) fail('Another Cutroom window or an agent is using that project now. Try again in a moment.');
  };

  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!deps.trusted(event)) throw new Error('Request refused: not from the editor window.');
      return fn(...args);
    });
  };
  handle('home:list', () => list());
  handle('home:thumb', (id) => {
    const p = pathOf(id);
    return p ? thumb(p) : null;
  });
  handle('home:rename', async (id, name) => {
    const from = need(id);
    await notBusy(from);
    const r = await renameProjectAt(from, String(name ?? '').slice(0, 400), deps.projectsRoot(), deps.ours(from));
    const to = await realpath(r.path).catch(() => r.path);
    index.forget(from);
    ids.set(String(id), to);
    byPath.delete(from);
    byPath.set(to, String(id));
    await recents.move(from, to);
    await deps.moved(from, to, r.moved.folder ? { from: await realpath(r.moved.folder.from).catch(() => r.moved.folder!.from), to: await realpath(r.moved.folder.to).catch(() => r.moved.folder!.to) } : null).catch(() => undefined);
    return { name: r.name };
  });
  handle('home:duplicate', async (id) => {
    const from = need(id);
    await notBusy(from);
    const r = await duplicateProjectAt(from, deps.projectsRoot(), deps.ours(from));
    const real = await realpath(r.path).catch(() => r.path);
    await deps.copied(from, real).catch(() => undefined);
    await recents.touch(real);
    return { name: r.name };
  });
  handle('home:reveal', (id) => {
    shell.showItemInFolder(need(id));
  });
  handle('home:trash', async (id) => {
    const path = need(id);
    await notBusy(path);
    return pending.schedule(path);
  });
  handle('home:untrash', (token) => (typeof token === 'string' ? pending.undo(token) : false));

  return {
    list,
    pathOf,
    opened: (path) => {
      void realpath(path)
        .catch(() => path)
        .then(async (real) => {
          // A template opened with Edit is not a recent project (Home lists projects only).
          if (deps.isTemplate && (await deps.isTemplate(real).catch(() => false))) return;
          await recents.touch(real);
        });
    },
    flushTrash: () => pending.flush(),
    keep: (path) => {
      void realpath(path)
        .catch(() => path)
        .then((real) => pending.cancelPath(real));
    },
  };
}

function fail(message: string): never {
  throw new CommandError(message);
}
