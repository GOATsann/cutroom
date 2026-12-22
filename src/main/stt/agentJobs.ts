/**
 * Agents' speech-to-text jobs (generateCaptions), held like media jobs: at most
 * 2 running or waiting per agent connection and 4 in all; the same request joins the job already
 * running; a job stops when every agent waiting for it has disconnected (or Cutroom closes); a
 * finished result is kept a while for the agent's next call. The jobs themselves run on the speech
 * queue behind the person's own (SttService, agent: true).
 */

export const STT_JOBS_PER_AGENT = 2;
export const STT_JOBS_TOTAL = 4;

export interface AgentSttJob<R> {
  done: boolean;
  progress: number;
  result?: R;
  error?: string;
  promise: Promise<void>;
  abort: AbortController;
  /** The agent connections waiting for it. */
  owners: Set<string>;
}

export type AgentSttState<R> = { state: 'done'; result: R } | { state: 'running'; progress: number } | { state: 'failed'; error: string };

export class AgentSttJobs<R> {
  private jobs = new Map<string, AgentSttJob<R>>();

  constructor(
    private readonly o: { perAgent: number; total: number; keepMs: number; describe(e: unknown): string } = { perAgent: STT_JOBS_PER_AGENT, total: STT_JOBS_TOTAL, keepMs: 30 * 60_000, describe: (e) => (e instanceof Error ? e.message : String(e)) },
  ) {}

  get size(): number {
    return this.jobs.size;
  }

  /** Start (or join) the job for `key` and wait up to `waitMs` for it. */
  async request(key: string, owner: string, waitMs: number, start: (signal: AbortSignal, progress: (v: number) => void) => Promise<R>): Promise<AgentSttState<R>> {
    let job = this.jobs.get(key);
    const active = [...this.jobs.values()].filter((j) => !j.done);
    // Its own cap counts every job it waits for: one it started and one it joined (without this an
    // agent could join any number of other agents' running jobs). Asking again for a job it already
    // waits for is always fine.
    const waitsForThis = Boolean(job && !job.done && job.owners.has(owner));
    const startsOrJoins = !job || Boolean(job.done && job.error) || (!job.done && !waitsForThis);
    if (startsOrJoins && active.filter((j) => j.owners.has(owner)).length >= this.o.perAgent) {
      return { state: 'failed', error: `You already have ${this.o.perAgent} speech-to-text jobs running or waiting (the limit is ${this.o.perAgent} per agent, ${this.o.total} in all). Wait until one finishes and call generateCaptions again.` };
    }
    if (!job || (job.done && job.error)) {
      if (active.length >= this.o.total) return { state: 'failed', error: `Cutroom is already running ${this.o.total} speech-to-text jobs for agents. Wait until one finishes and call generateCaptions again.` };
      const abort = new AbortController();
      const entry = { done: false, progress: 0, abort, owners: new Set([owner]) } as AgentSttJob<R>;
      entry.promise = start(abort.signal, (v) => (entry.progress = v))
        .then((r) => {
          entry.result = r;
        })
        .catch((e: unknown) => {
          entry.error = this.o.describe(e);
        })
        .finally(() => {
          entry.done = true;
          const t = setTimeout(() => this.jobs.get(key) === entry && this.jobs.delete(key), this.o.keepMs);
          t.unref?.();
        });
      this.jobs.set(key, entry);
      job = entry;
    } else job.owners.add(owner);
    if (!job.done) await Promise.race([job.promise, new Promise((r) => setTimeout(r, Math.max(0, Math.min(25_000, waitMs))))]);
    if (!job.done) return { state: 'running', progress: job.progress };
    if (job.error || job.result === undefined) return { state: 'failed', error: job.error ?? "Couldn't make captions." };
    return { state: 'done', result: job.result };
  }

  /** An agent's connection ended (null: every agent, Cutroom closing): jobs nobody else waits for stop. */
  endOwner(owner: string | null): void {
    for (const [key, j] of this.jobs) {
      if (owner !== null) j.owners.delete(owner);
      if (owner === null || j.owners.size === 0) {
        j.abort.abort();
        this.jobs.delete(key);
      }
    }
  }
}
