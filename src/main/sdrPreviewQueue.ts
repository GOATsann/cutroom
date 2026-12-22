import { SDR_PREVIEW_MAX_WANTED, type SdrPreviewState, type SdrPreviewSummary, type SdrPreviewUpdate } from '../shared/sdrPreview';

/**
 * The queue of the preview's SDR copies.
 *
 * The page sends the files it wants, in order (near the playhead first: shared/sdrPreview.ts). The
 * queue keeps one entry per file, made as the request arrives, before anything is awaited: so a
 * file that is dropped from the next request always finds its entry and is cancelled, also while
 * it is still being checked. Checks (is it HDR, is a copy there already) run at once for every
 * file; copies are made ONE at a time, always the first waiting file in the latest order. A running
 * copy is never interrupted by a new order, only by its file being dropped.
 */

export type SdrCopyFailure = 'failed' | 'stopped' | 'space';

/** `again`: the file could not be read now (not granted yet): it is forgotten, and the next request checks it again. */
export type SdrCheck<C> = { hdr: false; again?: boolean } | { hdr: true; durationSec: number; ready?: string; ctx: C };

export interface SdrPreviewSteps<C> {
  /** Is the file HDR, and is its copy made already (`ready`)? Must give up when `signal` is aborted. */
  check(path: string, signal: AbortSignal): Promise<SdrCheck<C>>;
  /** Make the copy. `progress` gets 0..1. */
  copy(path: string, ctx: C, signal: AbortSignal, progress: (done: number) => void): Promise<{ path: string } | { failed: SdrCopyFailure }>;
}

interface Entry<C> {
  path: string;
  status: 'checking' | 'sdr' | 'waiting' | 'preparing' | 'ready' | 'failed';
  done: number;
  proxy?: string;
  problem?: 'space' | 'failed';
  durationSec: number;
  ctx?: C;
  abort: AbortController;
  /** Copies tried. A copy that fails is tried once more by itself, after the others. */
  tries: number;
  startedAt: number;
}

export class SdrPreviewQueue<C> {
  private entries = new Map<string, Entry<C>>();
  private order: string[] = [];
  private running: Entry<C> | null = null;
  private seq = 0;
  /** Footage seconds copied per second, from the copies made this session. */
  private rate: number | null = null;
  private readonly max: number;
  private readonly now: () => number;

  constructor(
    private readonly steps: SdrPreviewSteps<C>,
    private readonly emit: (u: SdrPreviewUpdate) => void,
    opts: { max?: number; now?: () => number } = {},
  ) {
    this.max = opts.max ?? SDR_PREVIEW_MAX_WANTED;
    this.now = opts.now ?? Date.now;
  }

  /** Entries not settled: being checked, waiting or being made. */
  get active(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.status === 'checking' || e.status === 'waiting' || e.status === 'preparing') n += 1;
    return n;
  }

  /**
   * The files the page wants now, most wanted first (at most `max`; more are left out). Files not in
   * the list any more are cancelled and forgotten. Everything here happens before the call returns.
   */
  want(paths: readonly string[]): SdrPreviewUpdate {
    const order = [...new Set(paths)].slice(0, this.max);
    const keep = new Set(order);
    for (const [path, e] of [...this.entries]) {
      if (keep.has(path)) continue;
      this.entries.delete(path);
      e.abort.abort();
    }
    this.order = order;
    for (const path of order) {
      if (this.entries.has(path)) continue;
      const entry: Entry<C> = { path, status: 'checking', done: 0, durationSec: 0, abort: new AbortController(), tries: 0, startedAt: 0 };
      this.entries.set(path, entry);
      void this.check(entry);
    }
    this.pump();
    return this.snapshot();
  }

  private live(e: Entry<C>): boolean {
    return this.entries.get(e.path) === e && !e.abort.signal.aborted;
  }

  private async check(e: Entry<C>): Promise<void> {
    const got = await this.steps.check(e.path, e.abort.signal).catch((): SdrCheck<C> => ({ hdr: false }));
    if (!this.live(e)) return;
    if (!got.hdr) {
      if (got.again) this.entries.delete(e.path);
      e.status = 'sdr';
      this.emit(this.snapshot());
      this.pump();
      return;
    }
    e.durationSec = got.durationSec;
    e.ctx = got.ctx;
    if (got.ready) {
      e.status = 'ready';
      e.proxy = got.ready;
      e.done = 1;
    } else e.status = 'waiting';
    this.emit(this.snapshot());
    this.pump();
  }

  /**
   * Start the next copy when none runs: the first file in the order that waits for its first copy.
   * A file ahead of it that is still being checked is waited for (checks finish in any order, and
   * a later file must not go first because its check was quicker). Second tries come after all first tries.
   */
  private pump(): void {
    if (this.running) return;
    let next: Entry<C> | undefined;
    let again: Entry<C> | undefined;
    for (const path of this.order) {
      const e = this.entries.get(path);
      if (!e) continue;
      if (e.status === 'checking') return;
      if (e.status !== 'waiting') continue;
      if (e.tries === 0) {
        next = e;
        break;
      }
      again ??= e;
    }
    next ??= again;
    if (!next) return;
    this.running = next;
    next.status = 'preparing';
    next.tries += 1;
    next.startedAt = this.now();
    this.emit(this.snapshot());
    void this.steps
      .copy(next.path, next.ctx as C, next.abort.signal, (done) => {
        if (!this.live(next) || !(done > next.done)) return;
        const step = Math.floor(done * 100) !== Math.floor(next.done * 100);
        next.done = Math.min(0.99, done);
        if (step) this.emit(this.snapshot());
      })
      .catch((): { failed: SdrCopyFailure } => ({ failed: 'failed' }))
      .then((made) => {
        if (this.running === next) this.running = null;
        if (this.live(next)) {
          if ('path' in made) {
            const sec = (this.now() - next.startedAt) / 1000;
            if (sec > 0 && next.durationSec > 0) {
              const r = next.durationSec / sec;
              this.rate = this.rate === null ? r : this.rate * 0.5 + r * 0.5;
            }
            next.status = 'ready';
            next.proxy = made.path;
            next.done = 1;
          } else if (made.failed === 'space') {
            next.status = 'failed';
            next.problem = 'space';
          } else if (next.tries < 2) {
            next.status = 'waiting';
          } else {
            next.status = 'failed';
            next.problem = 'failed';
          }
          this.emit(this.snapshot());
        }
        this.pump();
      });
  }

  /** Try the failed copies again (the person asked). */
  retry(): SdrPreviewUpdate {
    for (const e of this.entries.values()) {
      if (e.status !== 'failed') continue;
      e.status = 'waiting';
      e.problem = undefined;
      e.tries = 1;
    }
    this.pump();
    return this.snapshot();
  }

  /** Stop everything (the project closed, or the app quits). Finished copies stay on disk. */
  cancelAll(): void {
    for (const e of this.entries.values()) e.abort.abort();
    this.entries.clear();
    this.order = [];
  }

  /** Every HDR file asked for, in the order, and the overall numbers. */
  snapshot(): SdrPreviewUpdate {
    const states: SdrPreviewState[] = [];
    let ready = 0;
    let failed = 0;
    let left = 0;
    let checking = 0;
    for (const path of this.order) {
      const e = this.entries.get(path);
      if (e?.status === 'checking') checking += 1;
      if (!e || e.status === 'checking' || e.status === 'sdr') continue;
      states.push({ path, status: e.status, done: e.done, ...(e.proxy ? { proxy: e.proxy } : {}), ...(e.problem ? { problem: e.problem } : {}) });
      if (e.status === 'ready') ready += 1;
      else if (e.status === 'failed') failed += 1;
      else left += e.durationSec * (1 - e.done);
    }
    // The speed: the running copy's own once it is under way, else the last copies' this session.
    let rate = this.rate;
    const run = this.running;
    if (run && run.done >= 0.05) {
      const sec = (this.now() - run.startedAt) / 1000;
      if (sec > 0) rate = (run.durationSec * run.done) / sec;
    }
    const summary: SdrPreviewSummary = { total: states.length, ready, failed, etaSec: rate && rate > 0 && left > 0 ? left / rate : null, checking };
    return { seq: (this.seq += 1), states, summary };
  }
}
