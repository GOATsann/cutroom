import { facePlan, type FaceBox, type FaceTile } from '../../core/faceModel';
import type { FaceAsk } from '../../core';

/**
 * The "covers the subject" check's worker: finds the faces in footage frames, in the
 * background, ONE FRAME AT A TIME, and keeps what it found (per file, its stamp and the frame), so a
 * frame is read once. Asks never wait on each other's work longer than they asked to: what is not
 * found in time comes back missing ("pending") and is found for the next ask. Nothing here blocks
 * editing; the frames are read small (320 px wide) and the model is the 1.3 MB UltraFace.
 *
 * The engine (src/main/subject/setup.ts) reads a frame with ffmpeg and runs the model in the locked
 * face page; the tests give a stand-in.
 */

export interface SubjectEngine {
  /** Make sure the model and runtime are there (download and check them once). */
  ensureReady(signal: AbortSignal): Promise<void>;
  /** One footage frame as RGB (3 bytes a pixel), scaled to width x height. */
  readFrame(file: { real: string; still: boolean; seconds: number }, width: number, height: number, signal: AbortSignal): Promise<Uint8Array>;
  /** The faces in a frame (shares of it). */
  detect(rgb: Uint8Array, width: number, height: number, tiles: FaceTile[], signal: AbortSignal): Promise<FaceBox[]>;
  /** Nothing to do for a while: let the model page go. */
  idle(): void;
}

export interface SubjectServiceOptions {
  engine: SubjectEngine;
  /** The file behind a path (trusted, real path and stamp), or null when it is missing or not trusted. */
  resolve(path: string): Promise<{ real: string; stamp: string } | null>;
  /** Frames kept (default 4000). */
  cacheSize?: number;
  /** Let the page go after this long without work (default 60 s). */
  idleMs?: number;
  /** After the model could not be set up (offline), try again after this long (default 10 min). */
  retryMs?: number;
  /** At most this many frames wait (default 200; the oldest asks go first). */
  maxQueue?: number;
}

interface Pending {
  cacheKey: string;
  ask: FaceAsk;
  real: string;
  done: Promise<void>;
  finish(): void;
}

export class SubjectService {
  private readonly cache = new Map<string, FaceBox[] | null>();
  private readonly queue: Pending[] = [];
  private readonly waiting = new Map<string, Pending>();
  private running = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private failedAt = 0;
  private failure: string | null = null;
  private lastError = '';
  private abort = new AbortController();

  constructor(private readonly o: SubjectServiceOptions) {}

  /** Why the check is off for now (the model could not be set up), or null. */
  get unavailable(): string | null {
    return this.failure && Date.now() - this.failedAt < (this.o.retryMs ?? 600_000) ? this.failure : null;
  }

  /**
   * The faces in these frames, by ask key: found ones at once, the rest after they are read, waiting at
   * most `waitMs` (0: answer from what is known, and start reading the rest). Frames that could not be
   * read come back as null (no faces known); frames still waiting are left out.
   */
  async faces(asks: readonly FaceAsk[], waitMs = 0): Promise<Map<string, FaceBox[] | null>> {
    const out = new Map<string, FaceBox[] | null>();
    const waits: Promise<void>[] = [];
    const keyed: { ask: FaceAsk; cacheKey: string }[] = [];
    for (const ask of asks) {
      const file = await this.o.resolve(ask.path).catch(() => null);
      if (!file) {
        out.set(ask.key, null);
        continue;
      }
      const cacheKey = `${file.real}|${file.stamp}|${ask.still ? 'still' : ask.seconds.toFixed(1)}`;
      keyed.push({ ask, cacheKey });
      if (this.cache.has(cacheKey)) continue;
      if (this.unavailable) continue;
      let p = this.waiting.get(cacheKey);
      if (!p) {
        let finish!: () => void;
        const done = new Promise<void>((r) => (finish = r));
        p = { cacheKey, ask, real: file.real, done, finish };
        this.waiting.set(cacheKey, p);
        this.queue.push(p);
        const max = this.o.maxQueue ?? 200;
        while (this.queue.length > max) {
          const old = this.queue.shift()!;
          this.waiting.delete(old.cacheKey);
          old.finish();
        }
      }
      waits.push(p.done);
    }
    this.pump();
    if (waits.length && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(waits), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
      clearTimeout(timer);
    }
    for (const { ask, cacheKey } of keyed) {
      if (!this.cache.has(cacheKey)) continue;
      const v = this.cache.get(cacheKey)!;
      // Used: it moves to the newest end (the oldest go first when the cache is full).
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, v);
      out.set(ask.key, v);
    }
    return out;
  }

  /** The project closed (or Cutroom is closing): stop the work in hand and drop the queue; later asks start afresh. */
  stop(): void {
    this.abort.abort();
    this.abort = new AbortController();
    for (const p of this.queue.splice(0)) p.finish();
    this.waiting.clear();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.o.engine.idle();
  }

  private keep(key: string, v: FaceBox[] | null): void {
    this.cache.set(key, v);
    const max = this.o.cacheSize ?? 4000;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value as string);
  }

  private pump(): void {
    if (this.running || !this.queue.length || this.abort.signal.aborted) return;
    this.running = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    void this.work().finally(() => {
      this.running = false;
      if (this.queue.length && !this.unavailable) this.pump();
      else {
        // Asks left while the check is off are let go (they come back as pending).
        if (this.unavailable) for (const p of this.queue.splice(0)) (this.waiting.delete(p.cacheKey), p.finish());
        this.idleTimer = setTimeout(() => this.o.engine.idle(), this.o.idleMs ?? 60_000);
        this.idleTimer.unref?.();
      }
    });
  }

  private async work(): Promise<void> {
    const signal = this.abort.signal;
    try {
      await this.o.engine.ensureReady(signal);
      this.failure = null;
    } catch (e) {
      this.failure = e instanceof Error ? e.message : String(e);
      this.failedAt = Date.now();
      console.warn(`[cutroom] The face check is off for now: ${this.failure}`);
      return;
    }
    while (this.queue.length && !signal.aborted) {
      const p = this.queue.shift()!;
      try {
        const plan = facePlan(p.ask.width, p.ask.height);
        let rgb: Uint8Array | null = null;
        try {
          rgb = await this.o.engine.readFrame({ real: p.real, still: p.ask.still, seconds: p.ask.seconds }, plan.width, plan.height, signal);
        } catch {
          // A frame that cannot be read (past the end, a broken file) has no faces we know of.
          if (!signal.aborted) this.keep(p.cacheKey, null);
        }
        // The model failing (its page stopped) is not kept: the frame is read again on the next ask.
        if (rgb) this.keep(p.cacheKey, await this.o.engine.detect(rgb, plan.width, plan.height, plan.tiles, signal));
      } catch (e) {
        // Asked again later. Said once per kind of failure, so a broken model page shows in the log.
        const m = e instanceof Error ? e.message : String(e);
        if (m !== this.lastError && !signal.aborted) console.warn(`[cutroom] The face check could not read a frame: ${m}`);
        this.lastError = m;
      } finally {
        this.waiting.delete(p.cacheKey);
        p.finish();
      }
    }
  }
}
