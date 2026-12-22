import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CommandError, StaleVersionError, alphaMasterPath, animationMedia, newId, type AnimationRecipe, type CommandBody, type HistoryEntry, type MediaItem, type RenderStatus } from '../../core';
import type { ScriptCommit } from '../../api/session';
import type { ProjectSnapshot } from '../../agent/service';
import type { TaskRegistry } from '../tasks';
import type { TaskWhere } from '../../shared/tasks';
import { isInside } from '../mediaAccess';
import { animationsFolder, resolveAssets, type AssetRule, type ResolvedAsset } from './assets';

/**
 * Animation renders: one at a time, at low priority, behind a render target. The local
 * target is a locked page in this app (electronTarget.ts); a render machine (the GPU PC) can plug in
 * later as another AnimationRenderTarget, with nothing else changing (the seam the design asked for).
 *
 * A render: the placeholder's recipe and its project files go to the target, which writes the WebM
 * (VP9 with alpha, for the preview) and the ProRes 4444 master (for the export) into Cutroom's own
 * work folder; they then move into media/animations/ (read again then: the project may have been
 * renamed meanwhile). Finished files are kept there, named by a hash of everything that shapes the picture, so rendering
 * the same recipe again (Undo then Render, Retry after a cancel) takes no time. Then the render takes
 * the placeholder's place on the timeline: one undo step under the name of the agent that wrote it.
 */

/** Bump when the render page changes what a recipe draws (old kept renders are then made again). */
export const RENDERER_VERSION = 1;

export interface RenderJob {
  /** The placeholder it renders (a clip's "Render on <machine>" pins it). */
  placeholderId?: string;
  recipe: AnimationRecipe;
  assets: ResolvedAsset[];
  /** Where the target writes (temporary names; the caller moves them into place). */
  webm: string;
  master: string;
}

export interface RenderIo {
  /** 0 to 1. */
  progress(p: number): void;
  signal: AbortSignal;
  /** Where it renders (a render machine), or why it waits for one. */
  where?(w: TaskWhere): void;
}

export interface AnimationRenderTarget {
  /** Where it renders, for messages ("this computer"). */
  readonly name: string;
  /** Write job.webm and job.master; reject with a plain message on failure. Stops on the signal. */
  render(job: RenderJob, io: RenderIo): Promise<void>;
}

export interface AnimationRenderDeps {
  snapshot(): Promise<ProjectSnapshot>;
  commit(c: ScriptCommit): Promise<HistoryEntry | null>;
  target: AnimationRenderTarget;
  tasks: TaskRegistry;
  /** The read rule for project files (media/, or a trusted folder) of the project at this path. */
  assetRule(projectPath: string): AssetRule;
  /** The editor may read these new files. */
  grant(path: string): Promise<void>;
  /** Cutroom's own folder renders are written in before they move into the project (emptied at start). */
  workDir: string;
}

/** The kept file's name: everything that shapes the picture, hashed. */
export function recipeKey(recipe: AnimationRecipe, assets: readonly (ResolvedAsset & { mtimeMs?: number })[]): string {
  const h = createHash('sha256');
  h.update(JSON.stringify({ v: RENDERER_VERSION, code: recipe.code, w: recipe.width, h: recipe.height, fps: recipe.fps, frames: recipe.frames, t: recipe.transparent, props: recipe.props, assets: assets.map((a) => [a.path, a.sizeBytes, a.mtimeMs ?? 0]) }));
  return h.digest('hex').slice(0, 16);
}

/** A file-name-safe short form of a title. */
export function titleSlug(title: string): string {
  return (
    title
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .toLowerCase()
      .slice(0, 40)
      .replace(/-+$/, '') || 'animation'
  );
}

/** A render failure Cutroom words itself (shown as it is); anything else gets a plain sentence. */
export class RenderError extends Error {}

/** A render failure in words a person can act on: never a raw system message or a path. */
/**
 * What a person reads when the page's code threw. A 3D scene on a computer whose graphics give the
 * page no WebGL (no GPU, or a blocklisted driver) is not the code's fault: it says so instead.
 */
export function codeFailureText(message: string): string {
  if (/WebGL context/i.test(message)) return "This computer's graphics can't draw 3D animations here (WebGL is not available). Animations without 3D still render.";
  return `The animation's code failed: ${message.slice(0, 600)}`;
}

export function renderErrorText(e: unknown): string {
  if (e instanceof RenderError || e instanceof CommandError) {
    const text = e.message.replace(/\s+/g, ' ').trim().slice(0, 400);
    if (text) return text;
  } else console.warn(`[cutroom] An animation render failed: ${e instanceof Error ? e.message : String(e)}`);
  return 'The animation could not be rendered. Try again.';
}

/** A regular, non-empty file (never a link). */
async function plainFile(path: string): Promise<boolean> {
  const s = await lstat(path).catch(() => null);
  return Boolean(s?.isFile() && !s.isSymbolicLink() && s.size > 0);
}

/** A finished render kept in the (real) animations folder: both files plain and really inside it. */
export async function keptRender(folder: string, base: string): Promise<{ webm: string; master: string } | null> {
  const webm = join(folder, `${base}.webm`);
  const master = alphaMasterPath(webm);
  for (const f of [webm, master]) {
    if (!(await plainFile(f))) return null;
    const real = await realpath(f).catch(() => '');
    if (!real || !isInside(folder, real)) return null;
  }
  return { webm, master };
}

/** Move a finished job's files into the (real) animations folder (copied when it is on another disk). */
async function placeRender(job: RenderJob, folder: string, base: string): Promise<{ webm: string; master: string }> {
  const webm = join(folder, `${base}.webm`);
  const master = alphaMasterPath(webm);
  const move = async (from: string, to: string) => {
    // A link put where the file goes is replaced, never followed.
    if ((await lstat(to).catch(() => null))?.isSymbolicLink()) await rm(to, { force: true });
    try {
      await rename(from, to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      await copyFile(from, to);
      await rm(from, { force: true });
    }
  };
  await move(job.master, master);
  await move(job.webm, webm);
  const files = await keptRender(folder, base);
  if (!files) throw new RenderError('The animation could not be saved in the project folder.');
  return files;
}

interface Running {
  taskId: string;
  abort: AbortController;
  /** 0 to 1 once it renders; left out while it waits its turn. */
  progress?: number;
}


export type { RenderStatus };

export class AnimationRenders {
  private chain: Promise<void> = Promise.resolve();
  private readonly running = new Map<string, Running>();
  /** Renders that failed, by placeholder, with the reason (agents read it: status "failed"). */
  private readonly failed = new Map<string, string>();
  private closed = false;
  /** Who waits for a placeholder's render to end (wait_for_animation). */
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(private readonly deps: AnimationRenderDeps) {}

  /** Queue the renders of these placeholders (each once; one that is already queued keeps its place). */
  render(placeholderIds: readonly string[], about?: (id: string) => { title: string; by: string } | null): void {
    for (const id of placeholderIds) {
      const a = about?.(id);
      this.queue(id, a?.title, a?.by);
    }
  }

  /** Placeholders waiting or rendering now. */
  active(): string[] {
    return [...this.running.keys()];
  }

  /** Stop one (Cancel in Tasks; the clip stays a placeholder, with Render in its clip bar). */
  cancel(placeholderId: string): void {
    const r = this.running.get(placeholderId);
    if (!r) return;
    this.running.delete(placeholderId);
    r.abort.abort();
    this.deps.tasks.remove(r.taskId);
    this.ended(placeholderId);
  }

  /** The project closed or Cutroom quits: stop everything (and forget what failed in it). */
  cancelAll(): void {
    for (const id of [...this.running.keys()]) this.cancel(id);
    this.failed.clear();
  }

  /** Where one placeholder's render is (null: not queued, not failed: rendered, undone or never asked). */
  status(placeholderId: string): RenderStatus | null {
    const r = this.running.get(placeholderId);
    if (r) return r.progress === undefined ? { state: 'waiting' } : { state: 'rendering', progress: r.progress };
    const error = this.failed.get(placeholderId);
    return error !== undefined ? { state: 'failed', error } : null;
  }

  /**
   * Resolves when this placeholder's render ends (landed, failed, cancelled), after `ms`, or when the
   * signal aborts, whichever is first. At once when it is not queued.
   */
  waitFor(placeholderId: string, ms: number, signal?: AbortSignal): Promise<void> {
    if (!this.running.has(placeholderId) || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const set = this.waiters.get(placeholderId) ?? new Set<() => void>();
      this.waiters.set(placeholderId, set);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (!set.size && this.waiters.get(placeholderId) === set) this.waiters.delete(placeholderId);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      signal?.addEventListener('abort', done);
      set.add(done);
    });
  }

  private ended(placeholderId: string): void {
    for (const w of [...(this.waiters.get(placeholderId) ?? [])]) w();
  }

  /** Renders that failed and were not tried again, by placeholder media id, with the reason. */
  failures(): ReadonlyMap<string, string> {
    return new Map(this.failed);
  }

  dispose(): void {
    this.closed = true;
    this.cancelAll();
  }

  /** Resolves when every queued render has ended (tests). */
  idle(): Promise<void> {
    return this.chain;
  }

  private queue(placeholderId: string, title = 'Animation', by = 'Claude'): void {
    if (this.closed || this.running.has(placeholderId)) return;
    this.failed.delete(placeholderId);
    const abort = new AbortController();
    const taskId = this.deps.tasks.add({
      kind: 'animation',
      title: `Animation "${title}"`,
      by,
      subject: placeholderId,
      state: 'waiting',
      cancel: () => this.cancel(placeholderId),
      retry: () => this.queue(placeholderId, title, by),
    });
    this.running.set(placeholderId, { taskId, abort });
    this.chain = this.chain.then(() => this.run(placeholderId, taskId, abort.signal)).catch(() => undefined);
  }

  private async run(placeholderId: string, taskId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const { tasks } = this.deps;
    const temps: string[] = [];
    const cancelled = () => new RenderError('Cancelled.');
    try {
      const snap = await this.deps.snapshot();
      const placeholder = snap.file.doc.media.find((m) => m.id === placeholderId);
      // Undone, deleted or already rendered meanwhile: nothing to do.
      if (!placeholder?.animation?.placeholder) {
        tasks.remove(taskId);
        return;
      }
      const recipe = placeholder.animation.recipe;
      tasks.update(taskId, { state: 'running', progress: 0, title: `Animation "${recipe.title}"`, by: recipe.by.name });
      const mine = this.running.get(placeholderId);
      if (mine?.taskId === taskId) mine.progress = 0;
      if (!snap.projectPath) throw new RenderError('This project has no folder yet, so the animation has nowhere to go. Make a change, then render it again.');
      const assets = await resolveAssets(dirname(snap.projectPath), recipe.assets, this.deps.assetRule(snap.projectPath));
      const stamped = await Promise.all(assets.map(async (a) => ({ ...a, mtimeMs: (await stat(a.file)).mtimeMs })));
      const base = `${titleSlug(recipe.title)}-${recipeKey(recipe, stamped)}`;
      let files = await keptRender(await this.folderNow(), base);
      if (!files) {
        // Rendered into Cutroom's own work folder, then moved into the project (which may have been
        // renamed or moved meanwhile: its folder is read again just before).
        await mkdir(this.deps.workDir, { recursive: true });
        const part = newId('part');
        const job: RenderJob = { placeholderId, recipe, assets, webm: join(this.deps.workDir, `${part}.webm`), master: join(this.deps.workDir, `${part}.mov`) };
        temps.push(job.webm, job.master);
        // (A Cancel that came while the files were being read stops here: a signal already aborted fires no event.)
        if (signal.aborted) throw cancelled();
        await this.deps.target.render(job, {
          progress: (p) => {
            const r = this.running.get(placeholderId);
            if (r?.taskId === taskId) r.progress = Math.min(0.99, p);
            tasks.update(taskId, { progress: Math.min(0.99, p) });
          },
          signal,
          where: (w) => {
            const r = this.running.get(placeholderId);
            // Waiting for a machine reads as waiting (agents' wait_for_animation too); a start, as rendering.
            if (r?.taskId === taskId && w.waiting !== undefined) r.progress = w.waiting ? undefined : 0;
            tasks.where(taskId, w);
          },
        });
        if (signal.aborted) throw cancelled();
        if (!(await plainFile(job.webm)) || !(await plainFile(job.master))) throw new RenderError('The animation stopped before it was finished.');
        files = await placeRender(job, await this.folderNow(), base);
      }
      if (signal.aborted) throw cancelled();
      await this.deps.grant(files.webm);
      await this.deps.grant(files.master);
      const size = (await stat(files.webm)).size;
      const rendered = animationMedia(recipe, newId('media'), files.webm, false, size);
      // Landed: done. The placeholder went meanwhile (undone, deleted, edited again): the row just goes.
      if (await this.land(placeholderId, rendered, signal)) {
        this.failed.delete(placeholderId);
        tasks.finish(taskId);
      } else tasks.remove(taskId);
    } catch (e) {
      if (signal.aborted) {
        tasks.remove(taskId);
        return;
      }
      const text = renderErrorText(e);
      this.failed.set(placeholderId, text);
      tasks.fail(taskId, text);
    } finally {
      for (const t of temps) await rm(t, { force: true }).catch(() => undefined);
      if (this.running.get(placeholderId)?.taskId === taskId) {
        this.running.delete(placeholderId);
        this.ended(placeholderId);
      }
    }
  }

  /** The project's animations folder as it is now (made when needed; read again before files move in). */
  private async folderNow(): Promise<string> {
    const snap = await this.deps.snapshot();
    if (!snap.projectPath) throw new RenderError('This project has no folder yet, so the animation has nowhere to go. Make a change, then render it again.');
    const folder = await animationsFolder(dirname(snap.projectPath), async (d) => void (await mkdir(d)));
    return realpath(folder);
  }

  /** The render takes the placeholder's place (one undo step under the animation's author); a few tries when someone edits meanwhile. */
  private async land(placeholderId: string, media: MediaItem, signal: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (signal.aborted) return false;
      const snap = await this.deps.snapshot();
      const placeholder = snap.file.doc.media.find((m) => m.id === placeholderId);
      if (!placeholder?.animation?.placeholder) return false;
      const recipe = media.animation!.recipe;
      const body: CommandBody = { type: 'batch', label: `Rendered the animation "${recipe.title}"`, commands: [{ type: 'swapAnimation', fromMediaId: placeholderId, media }] };
      const clips = snap.file.doc.clips.filter((c) => c.mediaId === placeholderId).map((c) => c.id);
      try {
        await this.deps.commit({
          body,
          baseVersion: snap.file.version,
          author: recipe.by,
          viaImport: true,
          view: null,
          changes: [`Rendered the animation "${recipe.title}"`],
          changedClipIds: clips,
          newFiles: [media.path, alphaMasterPath(media.path)],
          projectId: snap.projectId,
          usedJobs: [],
        });
        return true;
      } catch (e) {
        if (!(e instanceof StaleVersionError) || attempt === 3) throw e;
      }
    }
    return false;
  }
}
