import { execFile } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RenderMachine } from '../../shared/machines';
import { sshArgs } from './quote';

/**
 * Host keys: Cutroom never turns host-key checking off. A machine already in the person's
 * known_hosts is used as it is; a key that CHANGED is refused (never offered to accept). For a machine
 * ssh has never seen, Cutroom reads its key (ssh-keyscan), shows the fingerprint in the consent
 * question, and only after a yes connects once with exactly that key (a known-hosts file of its own)
 * and then adds it to the person's known_hosts, as ssh itself would after "yes".
 */

type Address = Pick<RenderMachine, 'host' | 'user' | 'port'>;

function run(cmd: string, args: string[], timeoutMs = 20_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((err as unknown as { code: number }).code) : 255) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export type HostCheck = { state: 'ok' } | { state: 'unknown' } | { state: 'changed' } | { state: 'denied' } | { state: 'offline'; why: string } | { state: 'noKnownHosts' };

/** Can Cutroom log in with the person's ssh as it is (key known, login allowed)? */
export async function checkHost(m: Address, ssh = 'ssh'): Promise<HostCheck> {
  const r = await run(ssh, sshArgs(m, 'true', { connectTimeoutSec: 8 }), 30_000);
  if (r.code === 0) return { state: 'ok' };
  const e = r.stderr;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed/i.test(e)) return { state: 'changed' };
  if (/host key verification failed|no .*host key is known/i.test(e)) {
    // "Never connected" only when known_hosts has no key at all for it: a key of another type there
    // (ssh says it doesn't know this one) is a changed key, never offered to accept.
    const h = await resolveHost(m, ssh);
    if (h.knownHosts === '/dev/null') return { state: 'noKnownHosts' };
    for (const name of [h.hostname, `[${h.hostname}]:${h.port}`, m.host, `[${m.host}]:${h.port}`]) {
      const f = await run('ssh-keygen', ['-F', name, '-f', h.knownHosts]);
      if (f.code === 0 && f.stdout.trim()) return { state: 'changed' };
    }
    return { state: 'unknown' };
  }
  if (/permission denied/i.test(e)) return { state: 'denied' };
  return { state: 'offline', why: e.trim().split('\n').slice(-1)[0]?.slice(0, 200) ?? '' };
}

/** The name and port ssh really connects to for this address (its config applied), and its known_hosts file. */
export async function resolveHost(m: Address, ssh = 'ssh'): Promise<{ hostname: string; port: number; knownHosts: string }> {
  const r = await run(ssh, ['-G', ...(m.port !== 22 ? ['-p', String(m.port)] : []), ...(m.user ? ['-l', m.user] : []), '--', m.host]);
  const get = (k: string) => r.stdout.split('\n').find((l) => l.toLowerCase().startsWith(`${k} `))?.slice(k.length + 1).trim();
  const hostname = get('hostname') || m.host;
  const port = Number(get('port')) || m.port;
  const known = (get('userknownhostsfile') ?? '~/.ssh/known_hosts').split(/\s+/)[0].replace(/^~(?=\/)/, homedir());
  return { hostname, port, knownHosts: known };
}

export interface ScannedKey {
  /** known_hosts lines, as ssh-keyscan printed them. */
  lines: string[];
  /** "SHA256:... (ED25519)" for each. */
  fingerprints: string[];
}

/** Read the machine's host keys (nothing is trusted yet). */
export async function scanHost(m: Address, tools = { ssh: 'ssh', keyscan: 'ssh-keyscan', keygen: 'ssh-keygen' }): Promise<ScannedKey | null> {
  const h = await resolveHost(m, tools.ssh);
  if (!/^[A-Za-z0-9_.:-]+$/.test(h.hostname) || h.hostname.startsWith('-')) return null;
  const scan = await run(tools.keyscan, ['-T', '8', '-p', String(h.port), h.hostname], 30_000);
  const lines = scan.stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return null;
  const dir = await mkdtemp(join(tmpdir(), 'cutroom-hostkey-'));
  try {
    const file = join(dir, 'keys');
    await writeFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    const fp = await run(tools.keygen, ['-l', '-E', 'sha256', '-f', file]);
    const fingerprints = fp.stdout
      .split('\n')
      .map((l) => /(SHA256:[A-Za-z0-9+/=]+).*\((\w+)\)\s*$/.exec(l.trim()))
      .filter((x): x is RegExpExecArray => Boolean(x))
      .map((x) => `${x[1]} (${x[2]})`);
    return fingerprints.length ? { lines, fingerprints } : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** After a yes: connect once with exactly the scanned keys; when that works, add them to the person's known_hosts. */
export async function trustScannedKey(m: Address, key: ScannedKey, ssh = 'ssh'): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'cutroom-hostkey-'));
  try {
    const file = join(dir, 'known_hosts');
    await writeFile(file, `${key.lines.join('\n')}\n`, { mode: 0o600 });
    const r = await run(ssh, sshArgs(m, 'true', { knownHostsFile: file }), 30_000);
    if (r.code !== 0) return false;
    const h = await resolveHost(m, ssh);
    await mkdir(dirname(h.knownHosts), { recursive: true, mode: 0o700 });
    await appendFile(h.knownHosts, `${key.lines.join('\n')}\n`, { mode: 0o600 });
    await chmod(h.knownHosts, 0o600).catch(() => undefined);
    return true;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
