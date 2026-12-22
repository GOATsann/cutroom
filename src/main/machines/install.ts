import type { RenderMachine } from '../../shared/machines';
import { LineSplitter, cleanRemoteText, parseWorkerLine, type WorkerMessage } from './protocol';
import { NODE_DIR, NODE_PINS, type SetupPart } from './pins';
import { MachineOfflineError } from './router';
import { REMOTE_ROOT, shq, versionDir, workerCommand } from './quote';
import { SSH_FAILED, marker, remoteSha256, type Transport } from './transport';
import { sha256Of } from './validate';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Installing the Cutroom worker on a render machine, with no sudo and nothing but SSH:
 *
 *   ~/.cutroom-worker/tools/node-v22.24.0/   Node (pinned, hash-checked by the bootstrap script below)
 *   ~/.cutroom-worker/tools/ffmpeg|stt|ort|chrome|removebg/   the job tools, pinned (worker `setup`)
 *   ~/.cutroom-worker/<version>/worker.cjs   the job code, one bundled file (scripts/build-worker.mjs)
 *   ~/.cutroom-worker/<version>/anim/        the recipe player page (the same build as this computer's)
 *   ~/.cutroom-worker/<version>/jobs/<id>/   one folder per job: in/, out/, work/ (deleted after it)
 *
 * <version> is Cutroom's version and the first 8 hex digits of the worker file's SHA-256, so a new
 * build never runs an older worker. Older version folders are deleted once a new one is installed;
 * the pinned tools are shared between versions (each in a folder named by its own pin).
 */

export interface WorkerBundle {
  /** "0.1.0-3fa9c2d1" */
  version: string;
  /** This computer's built worker file and its SHA-256. */
  workerFile: string;
  /** The built recipe player as a .tgz (animation.html and its assets), or null when not built. */
  animPage: string | null;
  /**
   * macOS render machines: this Mac's own Cutroom ffmpeg folder (ffmpeg, ffprobe and the libraries
   * next to them), sent to a Mac of the same kind (no ffmpeg for macOS can be downloaded pinned).
   */
  macFfmpegDir?: string | null;
}

export interface MachineInfo {
  /** "Linux x86_64" */
  system: string;
  /** The worker's platform key ("linux-x64"), or null when Cutroom has no worker for it. */
  key: string | null;
  gpu: string | null;
  freeBytes: number | null;
}

/** The POSIX sh script (sent on stdin to `sh -s`) that puts the pinned Node in place, checked by its SHA-256. */
export function bootstrapScript(): string {
  const cases = Object.entries(NODE_PINS)
    .map(([k, p]) => `  ${k}${k === 'Linux-aarch64' ? '|Linux-arm64' : ''}) key=${p.key}; url=${shq(p.url)}; sum=${p.sha256}; top=${p.folder};;`)
    .join('\n');
  return `set -eu
umask 077
R=${REMOTE_ROOT}
mkdir -p "$R/tools"
fail() { printf '{"t":"error","message":"%s"}\\n' "$1"; exit 3; }
case "$(uname -s)-$(uname -m)" in
${cases}
  *) fail "Cutroom has no worker for this kind of computer ($(uname -s) $(uname -m))." ;;
esac
D="$R/${NODE_DIR}"
if [ -x "$D/bin/node" ] && [ "$(cat "$D/.ok" 2>/dev/null)" = "$sum" ]; then :; else
  P="$R/tools/node.part"
  rm -rf "$D" "$P"; mkdir -p "$P"
  F="$P/node.tar"
  if command -v curl >/dev/null 2>&1; then curl -fsSL --proto '=https' --tlsv1.2 -o "$F" "$url" || fail "Node could not be downloaded."
  elif command -v wget >/dev/null 2>&1; then wget -q --https-only -O "$F" "$url" || fail "Node could not be downloaded."
  else fail "The machine needs curl or wget to set up the Cutroom worker."; fi
  got=$( (sha256sum "$F" 2>/dev/null || shasum -a 256 "$F") | cut -c1-64)
  [ "$got" = "$sum" ] || { rm -rf "$P"; fail "The Node download was damaged, so it was deleted."; }
  tar -xf "$F" -C "$P" || fail "Node could not be unpacked (the machine needs tar with xz)."
  mv "$P/$top" "$D"; printf '%s' "$sum" > "$D/.ok"; rm -rf "$P"
fi
printf '{"t":"node","key":"%s"}\\n' "$key"
`;
}

/** The shell lines that read what Test reports: the system, the graphics chip and the free space in the home folder. */
export const INFO_COMMAND = [
  'echo "CUTROOM:S=$(uname -s) $(uname -m)"',
  'if command -v nvidia-smi >/dev/null 2>&1; then echo "CUTROOM:G=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1)"; elif [ "$(uname -s)" = Darwin ]; then echo "CUTROOM:G=$(system_profiler SPDisplaysDataType 2>/dev/null | awk -F\': \' \'/Chipset Model/{print $2; exit}\')"; fi',
  'echo "CUTROOM:F=$(df -Pk . | awk \'NR==2{print $4}\')"',
].join('; ');

const KEYS: Record<string, string> = { 'Linux x86_64': 'linux-x64', 'Linux aarch64': 'linux-arm64', 'Linux arm64': 'linux-arm64', 'Darwin arm64': 'darwin-arm64', 'Darwin x86_64': 'darwin-x64' };

/** INFO_COMMAND's answer, read. */
export function parseInfo(out: string): MachineInfo {
  // (Only Cutroom's own lines: a login shell's greeting is ignored.)
  const get = (k: string) => out.split('\n').find((l) => l.startsWith(`CUTROOM:${k}=`))?.slice(10).trim() ?? '';
  const system = cleanRemoteText(get('S'), 60);
  const gpu = cleanRemoteText(get('G'), 80) || null;
  const kb = Number(get('F'));
  return { system, key: KEYS[system] ?? null, gpu, freeBytes: Number.isFinite(kb) && kb > 0 ? kb * 1024 : null };
}

export class InstallError extends Error {}

export class WorkerInstaller {
  /** What is installed (this session), by machine and version. */
  private readonly done = new Map<string, Set<SetupPart | 'worker'>>();

  constructor(
    private readonly t: Transport,
    private readonly bundle: () => WorkerBundle,
  ) {}

  /** Test's report: reachable, the system, the GPU, the free space. Throws MachineOfflineError when it can't connect. */
  async info(m: RenderMachine, signal?: AbortSignal): Promise<MachineInfo> {
    const r = await this.t.exec(m, INFO_COMMAND, { timeoutMs: 30_000, signal });
    if (r.code === SSH_FAILED) throw new MachineOfflineError(sshProblem(r.stderr, m.name));
    return parseInfo(r.stdout);
  }

  /** Make sure the worker and the tools for these parts are on the machine (fast when they are). */
  /** One install at a time per machine (Test and a job's first run never install side by side). */
  private readonly locks = new Map<string, Promise<unknown>>();

  ensure(m: RenderMachine, parts: readonly SetupPart[], io: { signal: AbortSignal; note?(text: string): void; progress?(p: number): void }): Promise<void> {
    const prior = this.locks.get(m.id) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(() => this.ensureNow(m, parts, io));
    this.locks.set(m.id, next);
    void next.catch(() => undefined).finally(() => {
      if (this.locks.get(m.id) === next) this.locks.delete(m.id);
    });
    return next;
  }

  private async ensureNow(m: RenderMachine, parts: readonly SetupPart[], io: { signal: AbortSignal; note?(text: string): void; progress?(p: number): void }): Promise<void> {
    const b = this.bundle();
    const key = `${m.id}:${m.host}:${m.user}:${m.port}:${b.version}`;
    const have = this.done.get(key) ?? new Set();
    const need = parts.filter((p) => !have.has(p));
    if (have.has('worker') && !need.length) return;
    const vdir = versionDir(b.version);
    if (!have.has('worker')) {
      io.note?.('Setting up the Cutroom worker');
      const boot = await this.t.exec(m, 'sh -s', { input: bootstrapScript(), timeoutMs: 15 * 60_000, signal: io.signal });
      if (boot.code === SSH_FAILED) throw new MachineOfflineError(sshProblem(boot.stderr, m.name));
      const line = boot.stdout.split('\n').map((l) => l.trim()).find((l) => l.startsWith('{'));
      let parsed: { t?: string; message?: string } = {};
      try {
        parsed = line ? (JSON.parse(line) as typeof parsed) : {};
      } catch {
        parsed = {};
      }
      if (parsed.t !== 'node') throw new InstallError(cleanRemoteText(parsed.message) || `The Cutroom worker could not be set up on ${m.name}.`);
      // The worker file (its folder is named by its hash) and the player page.
      const ok = await this.t.exec(m, `test -f ${shq(`${vdir}/worker.ok`)} && echo "CUTROOM:$(${remoteSha256(`${vdir}/worker.cjs`)})"`, { signal: io.signal });
      const want = await sha256Of(b.workerFile);
      if (ok.code !== 0 || marker(ok.stdout) !== want) {
        await this.t.upload(m, b.workerFile, `${vdir}/worker.cjs`, { signal: io.signal });
        if (b.animPage) {
          await this.t.upload(m, b.animPage, `${vdir}/anim-page.tgz`, { signal: io.signal });
          const x = await this.t.exec(m, `cd ${shq(vdir)} && rm -rf anim && mkdir anim && tar -xzf anim-page.tgz -C anim && rm -f anim-page.tgz`, { signal: io.signal, timeoutMs: 120_000 });
          if (x.code !== 0) throw new InstallError(`The animation player could not be unpacked on ${m.name}.`);
        }
        await this.t.exec(m, `printf ok > ${shq(`${vdir}/worker.ok`)}`, { signal: io.signal });
        // Older workers go (the shared tools stay).
        await this.t.exec(m, workerCommand(b.version, NODE_DIR, ['clean-old']), { signal: io.signal, timeoutMs: 120_000 });
      }
      // A Mac render machine gets this Mac's own ffmpeg build (same architecture only).
      if (b.macFfmpegDir && process.platform === 'darwin') {
        const info = await this.info(m, io.signal);
        if (info.key === `darwin-${process.arch}`) {
          const has = await this.t.exec(m, `test -x ${shq(`${REMOTE_ROOT}/tools/ffmpeg-mac/ffmpeg`)}`, { signal: io.signal });
          if (has.code !== 0) {
            io.note?.('Sending ffmpeg to the Mac');
            const tgz = join(tmpdir(), `cutroom-ffmpeg-${process.pid}.tgz`);
            try {
              execFileSync('tar', ['-czf', tgz, '-C', b.macFfmpegDir, '.'], { timeout: 300_000 });
              await this.t.upload(m, tgz, `${REMOTE_ROOT}/tools/ffmpeg-mac.tgz`, { signal: io.signal });
              await this.t.exec(m, `cd ${shq(`${REMOTE_ROOT}/tools`)} && rm -rf ffmpeg-mac && mkdir ffmpeg-mac && tar -xzf ffmpeg-mac.tgz -C ffmpeg-mac && rm -f ffmpeg-mac.tgz`, { signal: io.signal, timeoutMs: 300_000 });
            } finally {
              rmSync(tgz, { force: true });
            }
          }
        }
      }
      have.add('worker');
    }
    if (need.length) {
      const result = await runWorker(this.t, m, workerCommand(b.version, NODE_DIR, ['setup', need.join(',')]), io);
      if (result.error) throw new InstallError(result.error);
      for (const p of need) have.add(p);
    }
    this.done.set(key, have);
  }

  /** Test's probe of what each job can use there (worker `probe`: the GPU paths that really work). */
  async probe(m: RenderMachine, io: { signal: AbortSignal; note?(text: string): void }): Promise<unknown> {
    const b = this.bundle();
    const r = await runWorker(this.t, m, workerCommand(b.version, NODE_DIR, ['probe']), { signal: io.signal, note: io.note, timeoutMs: 10 * 60_000 });
    if (r.error) throw new InstallError(r.error);
    return r.done && r.done.t === 'done' ? r.done.result : null;
  }

  /** Forget what was installed (Test always looks again). */
  forget(m: RenderMachine): void {
    for (const k of [...this.done.keys()]) if (k.startsWith(`${m.id}:`)) this.done.delete(k);
  }
}

/** What ssh said when it could not connect, in plain words. */
export function sshProblem(stderr: string, name: string): string {
  if (/host key verification failed|remote host identification has changed/i.test(stderr)) return `${name}'s host key does not match the one this computer knows, so Cutroom did not connect.`;
  if (/permission denied/i.test(stderr)) return `${name} refused the SSH login. Check that "ssh" to it works from Terminal with your key.`;
  if (/could not resolve hostname/i.test(stderr)) return `${name}'s host name could not be found.`;
  return `${name} could not be reached over SSH.`;
}

/** Run a worker command and read its lines (setup, or a job): progress and notes as they come, then the end. */
export async function runWorker(
  t: Transport,
  m: RenderMachine,
  command: string,
  io: { signal: AbortSignal; note?(text: string): void; progress?(p: number): void; onHello?(): void; timeoutMs?: number },
): Promise<{ code: number; hello: boolean; done: WorkerMessage | null; error: string | null; busy: boolean; stderr: string }> {
  let hello = false;
  let done: WorkerMessage | null = null;
  let error: string | null = null;
  let busy = false;
  const split = new LineSplitter((line) => {
    const msg = parseWorkerLine(line);
    if (!msg) return;
    if (msg.t === 'hello') {
      hello = true;
      io.onHello?.();
    } else if (msg.t === 'progress') io.progress?.(msg.p);
    else if (msg.t === 'note') io.note?.(msg.text);
    else if (msg.t === 'done') done = msg;
    else if (msg.t === 'error') {
      error = msg.message;
      busy = msg.busy === true;
    }
  });
  const r = await t.stream(m, command, { onStdout: (c) => split.push(c), signal: io.signal, timeoutMs: io.timeoutMs });
  split.end();
  return { code: r.code, hello, done, error, busy, stderr: r.stderr };
}
