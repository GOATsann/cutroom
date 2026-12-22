import { randomBytes } from 'node:crypto';
import { mkdir, rm, stat, statfs } from 'node:fs/promises';
import type { RenderMachine } from '../../shared/machines';
import { preRunFor, preRunWraps, type MachineJobType } from '../../shared/machines';
import { runWorker, sshProblem, type WorkerInstaller } from './install';
import { NODE_DIR, type SetupPart } from './pins';
import type { WorkerOutput } from './protocol';
import { MachineBusyError, MachineOfflineError } from './router';
import { JOB_ID_RE, REMOTE_NAME_RE, jobDir, shq, versionDir, workerCommand } from './quote';
import { SSH_FAILED, TransportError, marker, type Transport } from './transport';
import { copyEstimate, mbText, recordLink } from './units';
import { ResultError, checkDownloaded, checkOutputs, downloadPath, type ExpectedOutput, type OutputKind } from './validate';

/**
 * One job on a render machine:
 *
 *   1. the worker and the tools the job needs are made sure of (install.ts);
 *   2. a job folder of its own is made (jobs/<id>, a random id) and only what the job needs is
 *      uploaded into in/ (resumable), with its recipe (job.json);
 *   3. the worker runs it (through the machine's "run before each job" wrapper when it has one),
 *      telling progress as JSON lines (protocol.ts);
 *   4. the files it made are checked against what the job expects, downloaded into the job's own
 *      local folder and checked again (size, type, SHA-256: validate.ts);
 *   5. the job folder on the machine is deleted, always: after a failure and a Cancel too (the worker
 *      is stopped first). If the connection itself is gone, the worker notices its stdin closed,
 *      stops, and deletes the folder itself.
 */

export interface RemoteIo {
  signal: AbortSignal;
  /** 0 to 1 over the whole job (uploads, the run, downloads). */
  progress?(p: number): void;
  /** A short line for Tasks ("Downloading Chrome for animations"). */
  note?(text: string | null): void;
}

export interface JobFile {
  /** A local file to send. */
  local: string;
  /** Its name in the job's in/ folder (Cutroom's own form: "in-0.mov"). */
  name: string;
}

export interface RemoteRunResult {
  outputs: WorkerOutput[];
  result: unknown;
}

/** The worker's shell exits with this when the worker is not there (quote.ts workerCommand). */
export const WORKER_MISSING = 97;
export class WorkerMissingError extends Error {}

export class RemoteSession {
  readonly id = `j${randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '0').slice(0, 12).padEnd(12, '0')}`;
  private opened = false;
  /** Free space in the job's folder on the machine when it was made (null: unknown). */
  private freeBytes: number | null = null;
  private closed = false;
  private readonly sent = new Set<string>();

  constructor(
    private readonly t: Transport,
    private readonly m: RenderMachine,
    private readonly version: string,
    /** The job type, for the machine's "run before each job" (its per-type override, else its own). */
    private readonly type: MachineJobType | 'command' = 'command',
  ) {
    if (!JOB_ID_RE.test(this.id)) throw new Error('Bad job id.');
  }

  /** The job folder relative to the SSH user's home. */
  get remoteDir(): string {
    return `${versionDir(this.version)}/${jobDir(this.id)}`;
  }

  private async open(signal: AbortSignal): Promise<void> {
    if (this.opened) return;
    // The folder, and the free space there (in kB), in one round trip.
    const r = await this.t.exec(this.m, `umask 077 && mkdir -p ${shq(`${this.remoteDir}/in`)} ${shq(`${this.remoteDir}/out`)} ${shq(`${this.remoteDir}/work`)} && echo "CUTROOM:$(df -Pk ${shq(this.remoteDir)} | awk 'NR==2{print $4}')"`, { signal, timeoutMs: 60_000 });
    if (r.code === SSH_FAILED) throw new MachineOfflineError(sshProblem(r.stderr, this.m.name));
    if (r.code !== 0) throw new TransportError(`Cutroom could not make a job folder on ${this.m.name}. Its disk may be full.`);
    const kb = Number(marker(r.stdout));
    this.freeBytes = Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    this.opened = true;
  }

  /** Send files into in/ (each name once per job); progress in bytes of all of them. */
  async put(files: readonly JobFile[], io: { signal: AbortSignal; progress?(p: number): void; note?(text: string | null): void }): Promise<void> {
    await this.open(io.signal);
    const todo = files.filter((f) => !this.sent.has(f.name));
    for (const f of todo) if (!REMOTE_NAME_RE.test(f.name)) throw new Error('Bad input name.');
    const sizes = await Promise.all(todo.map(async (f) => (await stat(f.local)).size));
    const total = sizes.reduce((a, b) => a + b, 0) || 1;
    // A plain "disk full" before anything is sent (the job's own files need room too: 512 MB more).
    if (this.freeBytes !== null && this.freeBytes < total + 512 * 1024 ** 2) throw new TransportError(`${this.m.name}'s disk is too full for this job: ${mbText(this.freeBytes)} free, about ${mbText(total + 512 * 1024 ** 2)} needed.`);
    let before = 0;
    const est = copyEstimate(this.m.id, total);
    if (total > 4 * 1024 ** 2) io.note?.(`Sending ${mbText(total)} to ${this.m.name}${est ? `, ${est}` : ''}`);
    const t0 = Date.now();
    for (const [i, f] of todo.entries()) {
      await this.t.upload(this.m, f.local, `${this.remoteDir}/in/${f.name}`, { signal: io.signal, fresh: true, progress: (sent) => io.progress?.((before + sent) / total) });
      before += sizes[i];
      this.sent.add(f.name);
    }
    recordLink(this.m.id, total, Date.now() - t0);
    if (total > 4 * 1024 ** 2) io.note?.(null);
    io.progress?.(1);
  }

  /** Write a recipe (JSON) as `name` in the job folder. */
  async putJson(name: string, value: unknown, signal: AbortSignal): Promise<void> {
    await this.open(signal);
    if (!/^[a-z0-9-]{1,32}\.json$/.test(name)) throw new Error('Bad recipe name.');
    const r = await this.t.exec(this.m, `umask 077 && cat > ${shq(`${this.remoteDir}/${name}`)}`, { input: JSON.stringify(value), signal, timeoutMs: 120_000 });
    if (r.code !== 0) throw r.code === SSH_FAILED ? new MachineOfflineError(sshProblem(r.stderr, this.m.name)) : new TransportError(`The job could not be sent to ${this.m.name}.`);
  }

  /**
   * Run one recipe of this job. A wrapping "run before each job" (a lock command ending with --) goes in front: when
   * it exits before the worker said hello, the machine is busy (MachineBusyError: the job waits).
   */
  async exec(recipe: string, io: RemoteIo & { timeoutMs?: number }): Promise<RemoteRunResult> {
    const pre = preRunFor(this.m, this.type);
    const wrap = preRunWraps(pre) ? pre : '';
    const command = workerCommand(this.version, NODE_DIR, ['run', jobDir(this.id), recipe], wrap);
    const r = await runWorker(this.t, this.m, command, { signal: io.signal, progress: io.progress, note: io.note, timeoutMs: io.timeoutMs });
    if (io.signal.aborted) throw new TransportError('Cancelled.');
    if (!r.hello) {
      if (r.code === SSH_FAILED) throw new MachineOfflineError(sshProblem(r.stderr, this.m.name));
      if (r.code === WORKER_MISSING) throw new WorkerMissingError(`The Cutroom worker is missing on ${this.m.name}.`);
      // 126 and 127: the shell could not run the "run before each job" command (not found, not allowed).
      if (wrap && (r.code === 126 || r.code === 127)) throw new ResultError(`The "run before each job" command could not run on ${this.m.name} (it was not found or is not allowed). Fix it in Settings > Render machines.`);
      if (wrap && r.code !== 0) throw new MachineBusyError(`${this.m.name} is busy.`);
      throw new TransportError(r.error ?? `The Cutroom worker could not start on ${this.m.name}.`);
    }
    if (r.busy) throw new MachineBusyError(`${this.m.name} is busy.`);
    if (r.error) throw new ResultError(r.error);
    const done = r.done;
    if (!done || done.t !== 'done') throw new TransportError(r.code === SSH_FAILED ? `The connection to ${this.m.name} was lost during the job.` : `The job stopped on ${this.m.name} before it was finished.`);
    return { outputs: done.outputs, result: done.result };
  }

  /** Download checked outputs into `dir` (the job's own local folder), each checked again once here. */
  async get(outputs: readonly WorkerOutput[], expected: readonly ExpectedOutput[], dir: string, io: { signal: AbortSignal; progress?(p: number): void; ignoreExtra?: boolean; note?(text: string | null): void }): Promise<Map<string, string>> {
    // (Claude's commands: files it did not ask back are left on the machine, and deleted with the job.)
    const list = checkOutputs(io.ignoreExtra ? outputs.filter((o) => expected.some((e) => e.name === o.name)) : outputs, expected);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const need = list.reduce((s, o) => s + o.size, 0);
    const free = await statfs(dir).then((f) => f.bavail * f.bsize).catch(() => Infinity);
    if (free < need + 1024 ** 3) throw new TransportError(`This computer's disk is too full to bring the result back: ${mbText(free)} free, about ${mbText(need + 1024 ** 3)} needed.`);
    const kinds = new Map<string, OutputKind>(expected.map((e) => [e.name, e.kind]));
    const total = list.reduce((s, o) => s + o.size, 0) || 1;
    let before = 0;
    const files = new Map<string, string>();
    const est = copyEstimate(this.m.id, total);
    if (total > 4 * 1024 ** 2) io.note?.(`Bringing back ${mbText(total)} from ${this.m.name}${est ? `, ${est}` : ''}`);
    const t0 = Date.now();
    for (const o of list) {
      const local = downloadPath(dir, o.name);
      await this.t.download(this.m, `${this.remoteDir}/out/${o.name}`, local, { signal: io.signal, maxBytes: o.size, progress: (got) => io.progress?.((before + got) / total) });
      await checkDownloaded(local, o, kinds.get(o.name) ?? 'any');
      before += o.size;
      files.set(o.name, local);
    }
    recordLink(this.m.id, total, Date.now() - t0);
    if (total > 4 * 1024 ** 2) io.note?.(null);
    return files;
  }

  /** Stop the worker (if it still runs) and delete the job folder on the machine. Never throws. */
  async close(): Promise<void> {
    if (this.closed || !this.opened) return;
    this.closed = true;
    const stop = workerCommand(this.version, NODE_DIR, ['cancel', jobDir(this.id)]);
    // The worker's own cancel stops the job's processes and deletes the folder; plain rm (from the
    // home folder: the cancel ran in a subshell of its own) is the fallback.
    await this.t.exec(this.m, `( ${stop} ) ; rm -rf -- ${shq(this.remoteDir)}`, { timeoutMs: 60_000 }).catch(() => undefined);
  }
}

export interface RemoteJob {
  /** The job type (its "run before each job" may be the machine's per-type one). */
  type: MachineJobType | 'command';
  parts: readonly SetupPart[];
  /** The recipe (job.json). */
  job: Record<string, unknown>;
  inputs: readonly JobFile[];
  expected: readonly ExpectedOutput[];
  /** The job's own local download folder (emptied first). */
  downloadDir: string;
  timeoutMs?: number;
  /** Leave files the job did not ask for on the machine (Claude's commands) instead of failing. */
  ignoreExtra?: boolean;
}

export class RemoteRunner {
  constructor(
    readonly transport: Transport,
    readonly installer: WorkerInstaller,
    private readonly version: () => string,
  ) {}

  session(m: RenderMachine, type: MachineJobType | 'command' = 'command'): RemoteSession {
    return new RemoteSession(this.transport, m, this.version(), type);
  }

  /** One job, start to end (uploads 0 to 20%, the run to 95%, downloads to 100%). */
  async run(m: RenderMachine, spec: RemoteJob, io: RemoteIo): Promise<{ files: Map<string, string>; result: unknown }> {
    await this.installer.ensure(m, spec.parts, { signal: io.signal, note: io.note });
    const s = this.session(m, spec.type);
    await rm(spec.downloadDir, { recursive: true, force: true });
    try {
      await s.put(spec.inputs, { signal: io.signal, note: io.note, progress: (p) => io.progress?.(p * 0.2) });
      // (CUTROOM_RM_FORCE_CPU: the GPU-against-CPU measurements of scripts/render-machine-check.ts only.)
      await s.putJson('job.json', process.env.CUTROOM_RM_FORCE_CPU === '1' ? { ...spec.job, cpu: true } : spec.job, io.signal);
      const run = () => s.exec('job.json', { signal: io.signal, note: io.note, progress: (p) => io.progress?.(0.2 + p * 0.75), timeoutMs: spec.timeoutMs });
      // A worker that is gone (deleted by hand, a clean-up): installed again, once.
      const r = await run().catch(async (e) => {
        if (!(e instanceof WorkerMissingError)) throw e;
        this.installer.forget(m);
        await this.installer.ensure(m, spec.parts, { signal: io.signal, note: io.note });
        return run();
      });
      const files = await s.get(r.outputs, spec.expected, spec.downloadDir, { signal: io.signal, ignoreExtra: spec.ignoreExtra, note: io.note, progress: (p) => io.progress?.(0.95 + p * 0.05) });
      io.progress?.(1);
      return { files, result: r.result };
    } catch (e) {
      await rm(spec.downloadDir, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    } finally {
      await s.close();
    }
  }
}
