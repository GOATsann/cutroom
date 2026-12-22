/**
 * One queue for all background ffmpeg work (waveforms, reversed copies,
 * exports), so a busy project never starts dozens of encoders at once. At most
 * `limit` jobs run together; the rest wait their turn. Every job gets an abort
 * signal: a cancelled job that has not started never starts, and a running one
 * is told to stop (its ffmpeg is killed and its files removed by the job).
 */

export interface QueuedJob<T> {
  promise: Promise<T>;
  cancel(): void;
}

interface Entry {
  first: boolean;
  abort: AbortController;
  start: () => void;
  settled: Promise<unknown>;
}

export class JobQueue {
  private running = new Set<Entry>();
  private waiting: Entry[] = [];

  constructor(private readonly limit = 2) {}

  /** Jobs running or waiting. */
  get size(): number {
    return this.running.size + this.waiting.length;
  }

  /**
   * Add a job. A job cancelled before it starts resolves with `whenCancelled`. `first`: it waits ahead
   * of the jobs that are not first (the person's own work before agents').
   */
  add<T>(work: (signal: AbortSignal) => Promise<T>, whenCancelled: T, opts: { first?: boolean } = {}): QueuedJob<T> {
    const abort = new AbortController();
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const entry: Entry = {
      first: opts.first === true,
      abort,
      settled: promise.catch(() => undefined),
      start: () => {
        if (abort.signal.aborted) {
          resolve(whenCancelled);
          return;
        }
        this.running.add(entry);
        work(abort.signal)
          .then(resolve, reject)
          .finally(() => {
            this.running.delete(entry);
            this.next();
          });
      },
    };
    if (entry.first) {
      const at = this.waiting.findIndex((e) => !e.first);
      this.waiting.splice(at < 0 ? this.waiting.length : at, 0, entry);
    } else this.waiting.push(entry);
    abort.signal.addEventListener('abort', () => {
      const i = this.waiting.indexOf(entry);
      if (i >= 0) {
        this.waiting.splice(i, 1);
        resolve(whenCancelled);
      }
    });
    this.next();
    return { promise, cancel: () => abort.abort() };
  }

  private next(): void {
    while (this.running.size < this.limit && this.waiting.length) this.waiting.shift()!.start();
  }

  /** Cancel everything and wait (at most `waitMs`) for running jobs to stop and clean up. */
  async cancelAll(waitMs: number): Promise<void> {
    const running = [...this.running];
    for (const e of [...this.waiting, ...running]) e.abort.abort();
    await Promise.race([Promise.all(running.map((e) => e.settled)), new Promise((r) => setTimeout(r, waitMs))]);
  }
}
