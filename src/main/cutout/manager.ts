import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Doc } from '../../core/types';
import { askCovers, askKey, cutoutSubject, type CutoutAsk, type CutoutFiles, type CutoutState, type CutoutStatus } from '../../shared/cutout';
import type { TaskRegistry } from '../tasks';
import type { TaskWhere } from '../../shared/tasks';
import { CutoutError, madeCutout, type CutoutRequest } from './job';

export type { CutoutState, CutoutStatus };

/**
 * Remove background's jobs, one at a time at low priority, listed in the Tasks panel with
 * progress, Cancel and Retry. The editor says which cut-outs its clips need (`want`, the whole list each
 * time, from every timeline and proposal of the project). A waiting job no clip wants any more is
 * dropped; a running one finishes (an Undo, a tab switch or an agent's edit on a hidden timeline never
 * throws its work away) and is kept. Each state goes back to the editor (`onChange`), agents read it in
 * read_project (`statusFor`), the export reads a made cut-out's matte (`exportMattes`).
 *
 * A made cut-out is tied to its file's identity: when the file changes on disk it is made again. A new
 * cut-out of frames an older one of the same file partly holds reuses that one's mattes (only the new
 * frames go through the model). The model and its runtime are downloaded on first use (assets.ts): a
 * Tasks row of their own.
 */

/** What a job needs from the app: run one cut-out (in a utility process, runner.ts; a stand-in in tests). */
export type RunCutout = (r: CutoutRequest, o: { signal: AbortSignal; progress(p: number): void; reuse: { matte: string; from: number; to: number } | null; where?(w: TaskWhere): void }) => Promise<CutoutFiles>;

export interface CutoutManagerDeps {
  tasks: TaskRegistry;
  run: RunCutout;
  /** Cutroom's cache folder for cut-outs. */
  dir: string;
  /** The request for an ask (the real file, its identity, size, colours, tone map), or a plain reason it can't be made. */
  describe(ask: CutoutAsk): Promise<CutoutRequest | string>;
  /** Make sure the model and runtime are there (downloading them with a progress callback); throws a plain message. */
  assets(progress: (p: number) => void, signal: AbortSignal): Promise<void>;
  /** Are the model and runtime there already (no download row needed)? */
  assetsReady(): Promise<boolean>;
  /** A made file may be read by the preview. */
  grant(path: string): void;
  /** Keep the cache folder under its cap (files in use stay). */
  prune(keep: ReadonlySet<string>): void;
  onChange?(states: CutoutState[]): void;
}

interface Entry {
  state: CutoutState;
  task: string | null;
  abort: AbortController | null;
  /** Wanted by the editor now. */
  wanted: boolean;
  /** The file it was made from (real path) and that file's identity then. */
  real?: string;
  stamp?: string;
}

/** A file's identity now (as mediaAccess.fileStamp writes it), or "missing". */
export function stampNow(real: string): string {
  try {
    const s = statSync(real);
    return `${s.size}-${Math.floor(s.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

const RANK: Record<CutoutStatus, number> = { ready: 5, working: 4, waiting: 3, failed: 2, stopped: 1 };

export class CutoutManager {
  private readonly entries = new Map<string, Entry>();
  private queue: string[] = [];
  private running: string | null = null;

  constructor(private readonly deps: CutoutManagerDeps) {}

  /** The editor's list of wanted cut-outs. New ones are queued; waiting ones no longer wanted are dropped. */
  want(asks: readonly CutoutAsk[]): void {
    const keys = new Set<string>();
    for (const a of asks) {
      const key = askKey(a);
      keys.add(key);
      const e = this.entries.get(key);
      if (e) {
        e.wanted = true;
        // A made cut-out whose file changed since: made again.
        if (e.state.status === 'ready' && !this.fresh(e)) {
          delete e.state.files;
          this.enqueue(key);
        }
        continue;
      }
      this.entries.set(key, { state: { ask: { ...a }, status: 'waiting', progress: null }, task: null, abort: null, wanted: true });
      this.enqueue(key);
    }
    for (const [key, e] of [...this.entries]) {
      if (keys.has(key)) continue;
      e.wanted = false;
      // A running job finishes (and is kept); made ones stay known (Undo, another timeline); the rest go.
      if (e.state.status === 'working' || e.state.status === 'ready') continue;
      if (e.state.status === 'waiting') this.queue = this.queue.filter((k) => k !== key);
      this.forget(key);
    }
    this.changed();
  }

  /** Every state (the editor's copy). */
  states(): CutoutState[] {
    return [...this.entries.values()].map((e) => ({ ...e.state, ask: { ...e.state.ask } }));
  }

  /** Is a made cut-out still of the file as it is (same identity) and are its files there? */
  private fresh(e: Entry): boolean {
    if (!e.state.files || !existsSync(e.state.files.matte) || !existsSync(e.state.files.preview)) return false;
    return !e.real || stampNow(e.real) === e.stamp;
  }

  /** The best state for a clip of `path` at `fps`: a made (and current) cut-out holding its frames, else one on the way, else null. */
  statusFor(path: string, fps: number, clip: { in: number; out: number; hold?: boolean }): CutoutState | null {
    let best: CutoutState | null = null;
    for (const e of this.entries.values()) {
      if (!askCovers(e.state.ask, path, fps, clip)) continue;
      const state = e.state.status === 'ready' && !this.fresh(e) ? { ...e.state, status: 'waiting' as const } : e.state;
      if (!best || RANK[state.status] > RANK[best.status]) best = state;
    }
    return best;
  }

  /** The matte the export reads for a clip, and the source frame its first frame is (null: not made, or out of date). */
  forExport(path: string, fps: number, clip: { in: number; out: number; hold?: boolean }): { matte: string; from: number } | null {
    const s = this.statusFor(path, fps, clip);
    return s?.status === 'ready' && s.files ? { matte: s.files.matte, from: s.ask.from } : null;
  }

  /** The export's mattes (by clip id) for every clip of a timeline with Remove background on whose cut-out is made. */
  exportMattes(doc: Pick<Doc, 'clips' | 'media' | 'settings'>): Map<string, { matte: string; from: number }> {
    const out = new Map<string, { matte: string; from: number }>();
    for (const c of doc.clips) {
      if (!c.removeBg || !c.mediaId) continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      const made = m ? this.forExport(m.path, doc.settings.fps, c) : null;
      if (made) out.set(c.id, made);
    }
    return out;
  }

  /** Why a clip's cut-out is not in the export: still being made, failed, or stopped (by clip id). */
  exportProblems(doc: Pick<Doc, 'clips' | 'media' | 'settings'>): Map<string, 'working' | 'failed' | 'stopped'> {
    const out = new Map<string, 'working' | 'failed' | 'stopped'>();
    for (const c of doc.clips) {
      if (!c.removeBg || !c.mediaId) continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      const s = m ? this.statusFor(m.path, doc.settings.fps, c) : null;
      if (s?.status === 'ready') continue;
      out.set(c.id, s?.status === 'failed' ? 'failed' : s?.status === 'stopped' ? 'stopped' : 'working');
    }
    return out;
  }

  /** The project closing: stop everything. */
  stopAll(): void {
    for (const key of [...this.entries.keys()]) {
      const e = this.entries.get(key)!;
      e.abort?.abort();
      this.forget(key);
    }
    this.queue = [];
    this.changed();
  }

  private enqueue(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    e.state.status = 'waiting';
    e.state.progress = null;
    delete e.state.error;
    const a = e.state.ask;
    if (e.task) this.deps.tasks.remove(e.task);
    e.task = this.deps.tasks.add({
      kind: 'cutout',
      title: `Removing the background of ${basename(a.path)}`,
      by: 'Cutroom',
      state: 'waiting',
      subject: cutoutSubject(a),
      cancel: () => this.cancel(key),
      retry: () => this.retry(key),
    });
    this.queue.push(key);
    void this.pump();
  }

  private retry(key: string): void {
    const e = this.entries.get(key);
    if (e && (e.state.status === 'failed' || e.state.status === 'stopped')) {
      e.task = null; // (Tasks removed the old row.)
      this.enqueue(key);
      this.changed();
    }
  }

  /** Tasks' Cancel: the job stops; its row stays as "Stopped." with Retry (the clip shows its whole picture). */
  private cancel(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.queue = this.queue.filter((k) => k !== key);
    e.abort?.abort();
    e.abort = null;
    e.state.status = 'stopped';
    e.state.progress = null;
    const a = e.state.ask;
    e.task = this.deps.tasks.add({ kind: 'cutout', title: `Removing the background of ${basename(a.path)}`, by: 'Cutroom', state: 'running', subject: cutoutSubject(a), retry: () => this.retry(key) });
    this.deps.tasks.fail(e.task, 'Stopped.');
    this.changed();
  }

  private forget(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    if (e.task) this.deps.tasks.remove(e.task);
    this.entries.delete(key);
  }

  /** A made cut-out of the same file (identity, rate) whose frames overlap these: its mattes are reused. */
  private reusable(r: CutoutRequest, a: CutoutAsk): { matte: string; from: number; to: number } | null {
    if (a.still) return null;
    let best: { matte: string; from: number; to: number } | null = null;
    for (const e of this.entries.values()) {
      const b = e.state.ask;
      if (e.state.status !== 'ready' || !e.state.files || b.still || b.fps !== a.fps || e.real !== r.path || e.stamp !== r.stamp || !this.fresh(e)) continue;
      const overlap = Math.min(a.to, b.to) - Math.max(a.from, b.from);
      if (overlap > 0 && (!best || overlap > Math.min(a.to, best.to) - Math.max(a.from, best.from))) best = { matte: e.state.files.matte, from: b.from, to: b.to };
    }
    return best;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const key = this.queue.shift();
    if (!key) return;
    const e = this.entries.get(key);
    if (!e || e.state.status !== 'waiting') return void this.pump();
    this.running = key;
    const abort = new AbortController();
    e.abort = abort;
    try {
      e.state.status = 'working';
      e.state.progress = 0;
      if (e.task) this.deps.tasks.update(e.task, { state: 'running', progress: 0 });
      this.changed();
      const files = await this.make(e, abort.signal);
      if (abort.signal.aborted) throw new CutoutError('Cancelled.');
      for (const f of [files.preview, files.matte]) this.deps.grant(realpathSync(f));
      e.state = { ask: e.state.ask, status: 'ready', progress: 1, files };
      if (e.task) this.deps.tasks.finish(e.task);
      e.task = null;
      this.deps.prune(this.inUse());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (abort.signal.aborted || msg === 'Cancelled.') {
        // (Tasks' Cancel set it to stopped with its row; the project closing forgot it.)
      } else {
        e.state.status = 'failed';
        e.state.progress = null;
        e.state.error = msg;
        if (e.task) this.deps.tasks.fail(e.task, msg);
      }
      // Not wanted any more and not made: nothing keeps it.
      if (!e.wanted && this.entries.get(key) === e) this.forget(key);
    } finally {
      e.abort = null;
      this.running = null;
      this.changed();
      void this.pump();
    }
  }

  private async make(e: Entry, signal: AbortSignal): Promise<CutoutFiles> {
    const r = await this.deps.describe(e.state.ask);
    if (typeof r === 'string') throw new CutoutError(r);
    e.real = r.path;
    e.stamp = r.stamp;
    // Made in an earlier session (the same file, frames, model and steps): at once.
    const made = madeCutout(r, this.deps.dir);
    if (made) return made;
    await this.ensureAssets(signal);
    return this.deps.run(r, {
      signal,
      reuse: this.reusable(r, e.state.ask),
      where: (w) => {
        if (e.task) this.deps.tasks.where(e.task, w);
      },
      progress: (p) => {
        e.state.progress = p;
        if (e.task) this.deps.tasks.update(e.task, { progress: p });
        this.changed();
      },
    });
  }

  /** The first job downloads the model and runtime, with a row of its own. */
  private async ensureAssets(signal: AbortSignal): Promise<void> {
    if (await this.deps.assetsReady()) return;
    const id = this.deps.tasks.add({ kind: 'cutout', title: 'Downloading the Remove background model (55 MB)', by: 'Cutroom', state: 'running', subject: 'cutout:model' });
    try {
      await this.deps.assets((p) => this.deps.tasks.update(id, { progress: p }), signal);
      this.deps.tasks.finish(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (signal.aborted) this.deps.tasks.remove(id);
      else this.deps.tasks.fail(id, msg);
      throw new CutoutError(signal.aborted ? 'Cancelled.' : `The Remove background model could not be downloaded: ${msg}`);
    }
  }

  private inUse(): Set<string> {
    const keep = new Set<string>();
    for (const e of this.entries.values()) if (e.state.files) for (const f of [e.state.files.preview, e.state.files.matte]) keep.add(f);
    return keep;
  }

  private pending: ReturnType<typeof setTimeout> | null = null;
  private changed(): void {
    const send = this.deps.onChange;
    if (!send || this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      send(this.states());
    }, 150);
    this.pending.unref?.();
  }
}
