import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, lstatSync, mkdirSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, posix } from 'node:path';
import type { RenderMachine } from '../../shared/machines';
import { shq, sshArgs } from './quote';
import { sha256Of } from './validate';

/**
 * How Cutroom talks to a render machine: the system's own ssh, one process per command, with
 * the person's config, known hosts and key agent (quote.ts sshArgs). Uploads and downloads go over the
 * same SSH connection kind (no scp, sftp or rsync needed on either side):
 *
 * - upload: the file is appended to "<name>.part" on the machine through `cat >>`; a dropped
 *   connection resumes from the part's size (up to three tries), then the machine's sha256 of the
 *   part must match this computer's before it is renamed into place;
 * - download: `tail -c +N` streams from where a dropped download stopped, never past the size limit;
 *   the caller then checks size, type and hash (validate.ts).
 *
 * Unit tests use a fake with the same interface (tests/core/r4-render.test.ts).
 */

export type Address = Pick<RenderMachine, 'host' | 'user' | 'port'>;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Transport {
  /** Run a command on the machine and collect its output (at most `maxOut` characters of each). */
  exec(m: Address, command: string, o?: { input?: string | Buffer; timeoutMs?: number; signal?: AbortSignal; maxOut?: number; connectTimeoutSec?: number }): Promise<ExecResult>;
  /** Run a command whose stdout is read as it comes; stdin stays open until it ends (the worker stops when it closes). */
  stream(m: Address, command: string, o: { onStdout(chunk: string): void; signal: AbortSignal; timeoutMs?: number }): Promise<ExecResult>;
  /** Copy a local file to `remote` (relative to the SSH user's home), resumably; progress in bytes. */
  upload(m: Address, local: string, remote: string, o: { signal: AbortSignal; progress?(sent: number, total: number): void; fresh?: boolean }): Promise<void>;
  /** Copy `remote` to a local file, refusing more than `maxBytes`. */
  download(m: Address, remote: string, local: string, o: { signal: AbortSignal; maxBytes: number; progress?(got: number): void }): Promise<void>;
}

/** ssh's own exit code when it could not connect (or the connection broke). */
export const SSH_FAILED = 255;

export class TransportError extends Error {
  constructor(
    message: string,
    readonly offline = false,
  ) {
    super(message);
  }
}

/** A remote sha256 command that works with GNU coreutils and macOS (shasum). */
export function remoteSha256(path: string): string {
  const p = shq(path);
  return `(sha256sum ${p} 2>/dev/null || shasum -a 256 ${p}) | cut -c1-64`;
}

/**
 * The folder for ssh's shared connections: /tmp/cutroom-ssh-<uid> (short, as a socket path must be),
 * made 0700 and used only when it is a real folder of this user that nobody else can open. Null: every
 * command makes its own connection.
 */
export function controlDir(): string | null {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return null;
  const dir = `/tmp/cutroom-ssh-${process.getuid()}`;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch {
    // There already.
  }
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) return null;
    return dir;
  } catch {
    return null;
  }
}

export class SshTransport implements Transport {
  constructor(
    private readonly ssh = 'ssh',
    private readonly control: string | null = controlDir(),
    private readonly scp = 'scp',
  ) {}

  private spawnSsh(m: Address, command: string, connectTimeoutSec?: number) {
    return spawn(this.ssh, sshArgs(m, command, { connectTimeoutSec, ...(this.control ? { controlDir: this.control } : {}) }), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  }

  exec(m: Address, command: string, o: { input?: string | Buffer; timeoutMs?: number; signal?: AbortSignal; maxOut?: number; connectTimeoutSec?: number } = {}): Promise<ExecResult> {
    return new Promise((resolve) => {
      const child = this.spawnSsh(m, command, o.connectTimeoutSec);
      const max = o.maxOut ?? 64 * 1024;
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < max) stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < 8192) stderr += d.toString();
      });
      const kill = () => child.kill('SIGKILL');
      const timer = setTimeout(kill, o.timeoutMs ?? 60_000);
      o.signal?.addEventListener('abort', kill, { once: true });
      child.stdin.on('error', () => undefined);
      if (o.input !== undefined) child.stdin.end(o.input);
      else child.stdin.end();
      const done = (code: number) => {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', kill);
        resolve({ code, stdout: stdout.slice(0, max), stderr });
      };
      child.on('error', () => done(SSH_FAILED));
      child.on('close', (code) => done(code ?? SSH_FAILED));
    });
  }

  stream(m: Address, command: string, o: { onStdout(chunk: string): void; signal: AbortSignal; timeoutMs?: number }): Promise<ExecResult> {
    return new Promise((resolve) => {
      const child = this.spawnSsh(m, command);
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => o.onStdout(d));
      child.stderr.on('data', (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-8192);
      });
      child.stdin.on('error', () => undefined);
      // stdin stays open: when this process (or the connection) goes, the worker reads its end and
      // stops. A line every 15 s says Cutroom is still there: a connection that died without closing
      // (a laptop asleep, a dropped link) stops the worker after 90 s without one.
      const beat = setInterval(() => child.stdin.write('\n'), 15_000);
      const kill = () => child.kill('SIGKILL');
      const timer = setTimeout(kill, o.timeoutMs ?? 24 * 3600_000);
      o.signal.addEventListener('abort', kill, { once: true });
      if (o.signal.aborted) kill();
      const done = (code: number) => {
        clearTimeout(timer);
        clearInterval(beat);
        o.signal.removeEventListener('abort', kill);
        resolve({ code, stdout: '', stderr });
      };
      child.on('error', () => done(SSH_FAILED));
      child.on('close', (code) => done(code ?? SSH_FAILED));
    });
  }

  /** ssh for a bulk copy: a connection of its own (the shared one was half as fast for big files). */
  private spawnBulk(m: Address, command: string) {
    return spawn(this.ssh, sshArgs(m, command), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  }

  /** scp (SFTP) to a path relative to the SSH user's home; false when it failed (no SFTP there, a dropped link). */
  private scpTo(m: Address, local: string, remote: string, signal: AbortSignal): Promise<boolean> {
    const host = m.host.includes(':') ? `[${m.host}]` : m.host;
    const args = ['-q', '-B', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', ...(m.port !== 22 ? ['-P', String(m.port)] : []), ...(m.user ? ['-o', `User=${m.user}`] : []), '--', local, `${host}:${remote}`];
    return new Promise((resolve) => {
      const child = spawn(this.scp, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
      const kill = () => child.kill('SIGKILL');
      signal.addEventListener('abort', kill, { once: true });
      child.on('error', () => resolve(false));
      child.on('close', (code) => {
        signal.removeEventListener('abort', kill);
        resolve(code === 0);
      });
    });
  }

  /**
   * Upload: scp into "<name>.part" (the fastest copy measured), or, when that fails or a part is
   * there already, `cat >>` resuming from the part's size; then one command checks the SHA-256 (hashed
   * here while the file was read) and renames it into place. `fresh`: the folder was just made, so
   * there is no part to look for.
   */
  async upload(m: Address, local: string, remote: string, o: { signal: AbortSignal; progress?(sent: number, total: number): void; fresh?: boolean }): Promise<void> {
    const total = (await stat(local)).size;
    const part = `${remote}.part`;
    const want = await sha256Of(local);
    let scpTried = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (o.signal.aborted) throw new TransportError('Cancelled.');
      let from = 0;
      if (!(o.fresh && attempt === 0)) {
        // How much of the part is there already (a dropped upload resumes; a part too long starts over).
        const have = await this.exec(m, `umask 077 && mkdir -p ${shq(posix.dirname(remote))} && if [ -f ${shq(part)} ]; then printf 'CUTROOM:%s\\n' "$(wc -c < ${shq(part)})"; else echo CUTROOM:0; fi`, { signal: o.signal, timeoutMs: 60_000 });
        if (have.code === SSH_FAILED) {
          if (attempt === 3) throw new TransportError('The connection to the render machine was lost during an upload.', true);
          continue;
        }
        from = Number(marker(have.stdout)?.trim()) || 0;
        if (from > total) {
          await this.exec(m, `rm -f ${shq(part)}`, { signal: o.signal });
          from = 0;
        }
      }
      if (from === 0 && !scpTried) {
        scpTried = true;
        o.progress?.(0, total);
        if (await this.scpTo(m, local, part, o.signal)) from = total;
        if (o.signal.aborted) throw new TransportError('Cancelled.');
        if (from < total) continue;
      }
      if (from < total) {
        const sent = await new Promise<number>((resolve) => {
          const child = this.spawnBulk(m, `cat >> ${shq(part)}`);
          child.stdout.resume();
          child.stderr.resume();
          const src = createReadStream(local, { start: from });
          let n = from;
          src.on('data', (c) => {
            n += c.length;
            o.progress?.(n, total);
          });
          src.on('error', () => child.kill('SIGKILL'));
          src.pipe(child.stdin);
          child.stdin.on('error', () => undefined);
          const kill = () => {
            src.destroy();
            child.kill('SIGKILL');
          };
          o.signal.addEventListener('abort', kill, { once: true });
          child.on('error', () => resolve(SSH_FAILED));
          child.on('close', (code) => {
            o.signal.removeEventListener('abort', kill);
            resolve(code ?? SSH_FAILED);
          });
        });
        if (o.signal.aborted) throw new TransportError('Cancelled.');
        if (sent !== 0) continue;
      }
      o.progress?.(total, total);
      // One command: the hash, then the rename (or the part goes, when it is not this file).
      const p = shq(part);
      const done = await this.exec(m, `h=$(${remoteSha256(part)}); if [ "$h" = ${shq(want)} ]; then mv -f ${p} ${shq(remote)} && echo CUTROOM:ok; else rm -f ${p}; echo CUTROOM:bad; fi`, { signal: o.signal, timeoutMs: 10 * 60_000 });
      if (marker(done.stdout) === 'ok') return;
    }
    throw new TransportError('A file could not be copied to the render machine.');
  }

  async download(m: Address, remote: string, local: string, o: { signal: AbortSignal; maxBytes: number; progress?(got: number): void }): Promise<void> {
    await mkdir(dirname(local), { recursive: true });
    await rm(local, { force: true });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (o.signal.aborted) throw new TransportError('Cancelled.');
      const have = (await stat(local).catch(() => null))?.size ?? 0;
      const code = await new Promise<number>((resolve) => {
        const child = this.spawnBulk(m, `tail -c +${have + 1} ${shq(remote)}`);
        const out = createWriteStream(local, { flags: 'a', mode: 0o600 });
        let got = have;
        let over = false;
        child.stdout.on('data', (c: Buffer) => {
          got += c.length;
          if (got > o.maxBytes) {
            over = true;
            child.kill('SIGKILL');
            return;
          }
          out.write(c);
          o.progress?.(got);
        });
        child.stderr.resume();
        child.stdin.end();
        const kill = () => child.kill('SIGKILL');
        o.signal.addEventListener('abort', kill, { once: true });
        child.on('error', () => resolve(SSH_FAILED));
        child.on('close', (c) => {
          o.signal.removeEventListener('abort', kill);
          out.end(() => resolve(over ? -2 : (c ?? SSH_FAILED)));
        });
      });
      if (o.signal.aborted) throw new TransportError('Cancelled.');
      if (code === -2) throw new TransportError('A file from the render machine was larger than Cutroom accepts.');
      if (code === 0) return;
      if (code !== SSH_FAILED) throw new TransportError('A file could not be copied from the render machine.');
    }
    throw new TransportError('The connection to the render machine was lost during a download.', true);
  }
}

/**
 * A value a remote command printed as "CUTROOM:<value>" (the last one). Anything else on stdout (a
 * login shell's greeting, a .bashrc's echo) is ignored.
 */
export function marker(stdout: string): string | null {
  const m = [...stdout.matchAll(/^CUTROOM:(.*)$/gm)];
  return m.length ? m[m.length - 1][1].trim() : null;
}
