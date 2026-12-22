import type { RenderMachine } from '../../shared/machines';

/**
 * Commands for a render machine. Everything sent over SSH is built here, from Cutroom's own
 * names and the person's settings, and every argument is quoted for the remote shell: a machine's name
 * is never in a command, file names on the machine are Cutroom's own ("in-0.mov", "job.json"), never the
 * person's, and the host and user are checked (shared/machines.ts) and passed to ssh as arguments after
 * "--", never through a shell on this computer.
 */

/** Where the worker lives on a machine, relative to the SSH user's home folder (ssh starts there). */
export const REMOTE_ROOT = '.cutroom-worker';

/** A worker version folder name ("0.1.0-3fa9c2d1"). */
export const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
/** A job's id ("j" and 12 letters or digits). */
export const JOB_ID_RE = /^j[a-z0-9]{12}$/;
/** A file name Cutroom uses on a machine (inputs, outputs, the recipe). */
export const REMOTE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * One argument for the login shell ssh runs commands in: single quotes, a quote inside written as
 * '\''. POSIX shells (sh, bash, zsh, dash) and csh read that the same way; fish reads a backslash inside
 * single quotes as an escape, so a backslash is refused (no Cutroom argument has one, and a "run before
 * each job" command may not either). Also refuses NUL and line breaks (csh ends a command at a line break
 * even inside quotes).
 */
export function shq(s: string): string {
  if (/[\0\n\r\\]/.test(s)) throw new Error('A command argument has a line break, a backslash or a NUL.');
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A command line of quoted arguments. */
export function shellLine(argv: readonly string[]): string {
  return argv.map(shq).join(' ');
}

/** A job's folder on the machine, relative to the worker's version folder. */
export function jobDir(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) throw new Error('Bad job id.');
  return `jobs/${jobId}`;
}

/** The version folder on the machine (relative to home). */
export function versionDir(version: string): string {
  if (!VERSION_RE.test(version)) throw new Error('Bad worker version.');
  return `${REMOTE_ROOT}/${version}`;
}

/**
 * The remote command that runs the worker (`node worker.cjs <args>`) in its version folder. The person's
 * "run before each job" command, when it wraps the job (ends with "--"), goes in front as they wrote it:
 * it is their own shell command, kept as one line (shared/machines.ts cleanPreRun).
 */
export function workerCommand(version: string, nodeDir: string, args: readonly string[], wrap = ''): string {
  const dir = versionDir(version);
  if (!/^tools\/node-v[0-9.]+$/.test(nodeDir)) throw new Error('Bad Node folder.');
  for (const a of args) if (!/^[A-Za-z0-9._/:=,-]{1,200}$/.test(a)) throw new Error('Bad worker argument.');
  const node = `../${nodeDir}/bin/node`;
  const cmd = shellLine([node, 'worker.cjs', ...args]);
  // The worker checked before the person's command wraps it: a missing worker exits 97, never "busy".
  return `cd ${shq(dir)} 2>/dev/null && [ -x ${shq(node)} ] && [ -f worker.cjs ] || exit 97; ${wrap ? `${wrap} ` : ''}${cmd}`;
}

/** The "run before each job" check on the machine (a non-zero exit is "busy"). */
export function preRunCheckCommand(preRun: string): string {
  return `sh -c ${shq(preRun)}`;
}

/**
 * ssh's arguments for one command on a machine. The person's own ssh, config and key agent; never a
 * password prompt (BatchMode), host keys always checked against their known_hosts, the agent never
 * forwarded to the machine, no port forwarding from the config, no terminal.
 */
export function sshArgs(m: Pick<RenderMachine, 'host' | 'user' | 'port'>, command: string, o: { connectTimeoutSec?: number; knownHostsFile?: string; controlDir?: string } = {}): string[] {
  return [
    '-T',
    // One connection per machine, shared by a job's commands for a minute (a folder only this user can open).
    ...(o.controlDir ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${o.controlDir}/%C`, '-o', 'ControlPersist=60'] : []),
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    ...(o.knownHostsFile ? ['-o', `UserKnownHostsFile=${o.knownHostsFile}`, '-o', 'GlobalKnownHostsFile=/dev/null'] : []),
    '-o', `ConnectTimeout=${o.connectTimeoutSec ?? 8}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RequestTTY=no',
    '-o', 'LogLevel=ERROR',
    ...(m.port !== 22 ? ['-p', String(m.port)] : []),
    ...(m.user ? ['-l', m.user] : []),
    '--',
    m.host,
    command,
  ];
}
