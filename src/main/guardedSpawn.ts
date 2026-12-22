import { ChildProcess, execFileSync, spawn, type ChildProcessWithoutNullStreams, type StdioNull, type StdioPipe } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';

/**
 * Long ffmpeg runs that must never outlive Cutroom. ffmpeg with
 * `-progress pipe:1` ignores SIGPIPE, so a crashed or force-quit app left it encoding on its own.
 *
 * - A tiny watchdog (this same executable run as Node) starts the tool and holds a pipe to Cutroom
 *   on its stdin. When that pipe closes, for any reason (a crash, SIGKILL, a normal stop), the
 *   watchdog kills the tool at once and exits. The watchdog also lowers the tool's priority, so a
 *   background job never competes with the editor or an export.
 * - The watchdog writes the tool's process id next to its output (`<file>.pid`), and at the next
 *   start killLeftover() stops a tool still running from an earlier session (the watchdog itself
 *   killed too, for example by a whole process group being killed at once).
 */
const WATCHDOG = `
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const [tool, pidFile, errMode, ...args] = process.argv.slice(1);
// The tool runs in the watchdog's own working folder (spawnGuarded's cwd): a folder of Cutroom's own,
// so a tool that loads libraries from its current folder can't pick up planted ones.
const c = spawn(tool, args, { stdio: ['ignore', 'inherit', errMode === 'pipe' ? 'inherit' : 'ignore'], windowsHide: true, cwd: process.cwd() });
try { os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
if (pidFile && c.pid) { try { fs.writeFileSync(pidFile, String(c.pid)); } catch {} }
const stop = () => { try { c.kill('SIGKILL'); } catch {} };
process.stdin.on('end', stop);
process.stdin.on('close', stop);
process.stdin.on('error', stop);
process.stdin.resume();
process.on('SIGTERM', () => { stop(); process.exit(1); });
c.on('error', () => process.exit(1));
c.on('exit', (code) => {
  if (pidFile) { try { fs.rmSync(pidFile, { force: true }); } catch {} }
  process.exit(code === null ? 1 : code);
});
`;

export interface GuardedChild {
  child: ChildProcess;
  /** Stop the tool now (the watchdog kills it and exits). */
  stop(): void;
}

/**
 * Start `tool args` under the watchdog. stdout is the tool's own stdout (a pipe); stdin belongs to
 * the watchdog. `pidFile`: where the tool's process id is kept while it runs ('' for none).
 * `stderr: 'pipe'` passes the tool's stderr through too (the filmstrip reads its frame times there).
 */
export function spawnGuarded(tool: string, args: readonly string[], pidFile: string, opts: { stderr?: 'pipe'; cwd?: string; env?: NodeJS.ProcessEnv } = {}): GuardedChild {
  // `env`: the tool's whole environment when given (a build runs with a minimal one).
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' };
  const err = opts.stderr === 'pipe' ? 'pipe' : 'ignore';
  const child = spawn(process.execPath, ['-e', WATCHDOG, '--', tool, pidFile, err, ...args], { stdio: ['pipe', 'pipe', err], env, windowsHide: true, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      child.stdin?.end();
    } catch {
      // Already closed.
    }
    // A watchdog that does not answer within 3 s is killed (its stdin is closed, so it kills the tool first).
    const t = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.once('close', () => clearTimeout(t));
  };
  return { child, stop };
}

/**
 * Every other tool Cutroom runs (filmstrips and poster frames, waveforms, reversed copies, exports,
 * attachments, agent media jobs, encoder and tone-map trials) under the same watchdog, so none outlives the app
 * (a crash, a force quit, SIGKILL). A drop-in for `spawn(tool, args, { stdio })`: stdin is the
 * watchdog's, stdout and stderr are the tool's own ('pipe' or 'ignore'), the exit code is the tool's
 * (1 when it could not start or was killed), and kill() stops the tool through the watchdog.
 */
export function spawnTool(tool: string, args: readonly string[], opts: { stdio: [StdioNull, StdioPipe | StdioNull, StdioPipe | StdioNull] }): ChildProcessWithoutNullStreams {
  const { child, stop } = spawnWatched(tool, args, '', opts.stdio[1], opts.stdio[2]);
  child.kill = () => {
    stop();
    return true;
  };
  // (Only the streams asked for as 'pipe' are there; callers use just those.)
  return child as ChildProcessWithoutNullStreams;
}

function spawnWatched(tool: string, args: readonly string[], pidFile: string, out: StdioPipe | StdioNull, err: StdioPipe | StdioNull): GuardedChild {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  // The watchdog passes the tool's stderr through only when there is one to pass (errMode, as in spawnGuarded).
  const errMode = err === 'ignore' ? 'ignore' : 'pipe';
  const child = spawn(process.execPath, ['-e', WATCHDOG, '--', tool, pidFile, errMode, ...args], { stdio: ['pipe', out, err], env, windowsHide: true });
  // A broken pipe to a watchdog that already exited is not an error worth crashing over.
  child.stdin?.on('error', () => undefined);
  let stopped = false;
  const realKill = ChildProcess.prototype.kill.bind(child);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      child.stdin?.end();
    } catch {
      // Already closed.
    }
    const t = setTimeout(() => realKill('SIGKILL'), 3000);
    child.once('close', () => clearTimeout(t));
  };
  return { child, stop };
}

/** Whether a process is alive and its command line contains `fragment` (the tool's own output path). */
function isOurProcess(pid: number, fragment: string): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      // Windows lists no command line without extra tools: the image name has to do.
      return /ffmpeg|whisper|cmake/i.test(execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true }));
    }
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).includes(fragment);
  } catch {
    return false;
  }
}

/** At startup: stop a tool an earlier session left running (its pid file next to `output`), and remove the pid file. */
export function killLeftover(pidFile: string, output: string): boolean {
  let killed = false;
  try {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && isOurProcess(pid, output)) {
      process.kill(pid, 'SIGKILL');
      killed = true;
    }
  } catch {
    // No pid file, or the process is gone.
  }
  rmSync(pidFile, { force: true });
  return killed;
}
