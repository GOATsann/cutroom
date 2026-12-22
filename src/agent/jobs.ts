import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { CommandError, type MediaItem } from '../core';
import type { NewMediaFile } from '../api/session';
import type { JobQueue } from '../main/jobQueue';
import { deriveArgs } from './mediaOps';

/**
 * Background media jobs started by agents (media.derive). A job runs outside
 * the script that started it, so a long stabilize is not cut off by the
 * script's time limit: the script gets a job handle at once, and a later script
 * uses the finished file with cutroom.media.useJob(id), which adds it to the
 * project (one undo step, like any edit).
 *
 * - A job belongs to the agent connection that started it and to the project:
 *   only that connection sees it and can use its file.
 * - At most `maxPerOwner` jobs per agent and `maxActive` in all wait or run;
 *   more are refused, so one agent cannot starve the others.
 * - Jobs run in the app's one ffmpeg queue with the other background work.
 * - A job is cancelled (and its file removed) when the script that started it
 *   fails or is stopped, or when its agent's connection ends.
 * - A finished file nobody used is removed after `unusedTtlMs`, when its agent
 *   disconnects, or when Cutroom closes.
 */

/** The one rule for agent media jobs, everywhere (app, headless, docs): 2 per agent, 4 in all. */
export const JOBS_PER_AGENT = 2;
export const JOBS_TOTAL = 4;

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'canceled';

export interface JobView {
  id: string;
  operation: string;
  /** Media id of the source. */
  source: string;
  sourceName: string;
  status: JobStatus;
  startedAt: string;
  finishedAt?: string;
  /** When done: the new file (not in the project until useJob). */
  file?: { path: string; name: string; kind: string; durationSec: number; width?: number; height?: number };
  error?: string;
  /** True once a script added the file to the project. */
  used: boolean;
}

interface Job extends JobView {
  owner: string;
  projectId: string;
  result?: NewMediaFile;
  cancel(): void;
  /** Settles when the job's work has stopped (its ffmpeg ended and partial files are gone). */
  settled: Promise<void>;
  expires?: NodeJS.Timeout;
}

export interface StartJob {
  owner: string;
  projectId: string;
  media: MediaItem;
  operation: string;
  params: Record<string, unknown>;
  /** Runs the operation to the end (the host's ffmpeg derive); must stop on the signal. */
  run(signal: AbortSignal): Promise<NewMediaFile>;
}

function fail(message: string): never {
  throw new CommandError(message);
}

export class AgentJobs {
  private jobs = new Map<string, Job>();

  constructor(
    private readonly queue: JobQueue,
    private readonly options: { maxActive: number; maxPerOwner: number; unusedTtlMs: number } = { maxActive: JOBS_TOTAL, maxPerOwner: JOBS_PER_AGENT, unusedTtlMs: 60 * 60_000 },
  ) {}

  private active(owner?: string): Job[] {
    return [...this.jobs.values()].filter((j) => (j.status === 'queued' || j.status === 'running') && (owner === undefined || j.owner === owner));
  }

  /** A job as its owner sees it (another connection or project gets nothing). */
  private mine(id: unknown, owner: string, projectId: string): Job | undefined {
    const j = typeof id === 'string' ? this.jobs.get(id) : undefined;
    return j && j.owner === owner && j.projectId === projectId ? j : undefined;
  }

  /** Start a job (checked at once: the operation, its parameters and the cap). */
  start(req: StartJob): JobView {
    deriveArgs(req.media, req.operation, req.params, '/x/in', '/x/out');
    if (this.active(req.owner).length >= this.options.maxPerOwner) {
      fail(`You already have ${this.options.maxPerOwner} media jobs waiting or running (the limit is ${this.options.maxPerOwner} per agent, ${this.options.maxActive} in all). Wait until one finishes (cutroom.media.jobs(), or "jobs" in read_project) and try again.`);
    }
    if (this.active().length >= this.options.maxActive) {
      fail(`Cutroom is already working on ${this.options.maxActive} media jobs for agents (the limit is ${this.options.maxPerOwner} per agent, ${this.options.maxActive} in all). Wait until one finishes and try again.`);
    }
    const id = `job_${randomBytes(6).toString('hex')}`;
    const job: Job = {
      id,
      owner: req.owner,
      projectId: req.projectId,
      settled: Promise.resolve(),
      operation: req.operation,
      source: req.media.id,
      sourceName: req.media.name,
      status: 'queued',
      startedAt: new Date().toISOString(),
      used: false,
      cancel: () => undefined,
    };
    this.jobs.set(id, job);
    const queued = this.queue.add(async (signal) => {
      job.status = 'running';
      return req.run(signal);
    }, null);
    job.cancel = queued.cancel;
    job.settled = queued.promise.then(
      () => undefined,
      () => undefined,
    );
    queued.promise.then(
      (file) => {
        job.finishedAt = new Date().toISOString();
        if (!file || job.status === 'canceled') {
          job.status = 'canceled';
          if (file) void rm(file.path, { force: true }).catch(() => undefined);
          return;
        }
        job.status = 'done';
        job.result = file;
        job.file = { path: file.path, name: file.name, kind: file.kind, durationSec: file.probe.durationSec, ...(file.probe.width ? { width: file.probe.width } : {}), ...(file.probe.height ? { height: file.probe.height } : {}) };
        job.expires = setTimeout(() => void this.discard(id), this.options.unusedTtlMs);
        job.expires.unref?.();
      },
      (e: unknown) => {
        job.finishedAt = new Date().toISOString();
        if (job.status !== 'canceled') {
          job.status = 'failed';
          job.error = e instanceof Error ? e.message : String(e);
        }
      },
    );
    return this.view(job);
  }

  private view(j: Job): JobView {
    const { owner: _o, projectId: _p, result: _r, cancel: _c, settled: _s, expires: _e, ...v } = j;
    return { ...v, ...(v.file ? { file: { ...v.file } } : {}) };
  }

  /** A job (any owner): for hosts and tests. */
  peek(id: string): JobView | undefined {
    const j = this.jobs.get(id);
    return j && this.view(j);
  }

  get(id: string, owner: string, projectId: string): JobView | undefined {
    const j = this.mine(id, owner, projectId);
    return j && this.view(j);
  }

  /** The caller's jobs on this project. */
  list(owner: string, projectId: string): JobView[] {
    return [...this.jobs.values()].filter((j) => j.owner === owner && j.projectId === projectId).map((j) => this.view(j));
  }

  /** The finished file of the caller's job, for a script to add to the project. */
  result(id: unknown, owner: string, projectId: string): NewMediaFile {
    const j = this.mine(id, owner, projectId);
    if (!j) fail(`No media job "${String(id).slice(0, 40)}" of yours on this project. Your jobs are listed by cutroom.media.jobs() and in read_project.`);
    if (j.status === 'queued' || j.status === 'running') fail(`Job ${j.id} is still ${j.status}. Check again later (cutroom.media.job(id) or read_project).`);
    if (j.status === 'failed') fail(`Job ${j.id} failed: ${j.error}`);
    if (j.status === 'canceled' || !j.result) fail(`Job ${j.id} was canceled; start it again.`);
    return j.result;
  }

  /** After a script that used the file was committed: keep the file for good. */
  markUsed(ids: string[]): void {
    for (const id of ids) {
      const j = this.jobs.get(id);
      if (!j) continue;
      j.used = true;
      if (j.expires) clearTimeout(j.expires);
    }
  }

  /**
   * Cancel a job and wait (up to a few seconds) until its ffmpeg has stopped and
   * its partial file is gone; a finished but unused file is removed.
   */
  async discard(id: string): Promise<void> {
    const j = this.jobs.get(id);
    if (!j || j.used) return;
    if (j.status === 'queued' || j.status === 'running') {
      j.status = 'canceled';
      j.cancel();
      await Promise.race([j.settled, new Promise((r) => setTimeout(r, 8000))]);
      if (j.result) await rm(j.result.path, { force: true }).catch(() => undefined);
      return;
    }
    if (j.status === 'done' && j.result) {
      j.status = 'canceled';
      if (j.expires) clearTimeout(j.expires);
      await rm(j.result.path, { force: true }).catch(() => undefined);
    }
  }

  /** An agent's connection ended (or the project closed): cancel its jobs and remove unused files. */
  async endOwner(owner: string | null): Promise<void> {
    for (const j of [...this.jobs.values()]) if (owner === null || j.owner === owner) await this.discard(j.id);
  }
}
