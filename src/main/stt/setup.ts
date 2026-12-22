import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { STT_MODELS, WHISPER_BUILD, WHISPER_RELEASES, WHISPER_SOURCE, modelUrl, releaseUrl, type SttModelId } from './assets';
import { RELEASE_FILES } from './releaseFiles';
import { sttPathIsSafe } from '../sttCheck';
import { spawnGuarded } from '../guardedSpawn';

/**
 * Getting speech-to-text ready: the whisper.cpp command and a model, in a folder of
 * Cutroom's own (`dir`, normally userData/stt). Plain Node, so the app, the tests and the e2e setup
 * share it. Every download is checked against its pinned size and SHA-256 before it is kept (https
 * only, also after redirects); a file that does not match is deleted and never run.
 *
 *   dir/models/<model file>           the model, owner-only
 *   dir/models/<model file>.ok        its size, time and hash once checked (so it is not re-hashed each start)
 *   dir/bin/<build>/...               the command (and, on Linux and Windows, exactly the release's files)
 *   dir/bin/<build>/whisper.json      what was installed and how to check it, before every run
 */

export type BuildTool = 'tools' | 'cmake';
const BUILD_TOOL_NAMES: Record<BuildTool, string> = { tools: 'the Xcode Command Line Tools', cmake: 'cmake' };

export class SttSetupError extends Error {
  constructor(
    message: string,
    readonly reason: 'offline' | 'hash' | 'build-tools' | 'build' | 'unsupported' | 'stopped' | 'disk',
    /** With "build-tools": which of the two the Mac build needs are missing. */
    readonly missing: readonly BuildTool[] = [],
  ) {
    super(message);
    this.name = 'SttSetupError';
  }
}

export interface SetupOptions {
  signal?: AbortSignal;
  /** 0..1 */
  progress?(done: number): void;
  /** Where to look for cmake on macOS (tests can add folders). */
  extraPath?: readonly string[];
  /**
   * A release's prebuilt command (macOS: `resources/whisper`, built in CI by
   * scripts/build-whisper-mac.sh): `whisper-cli` and `whisper.json` ({ build, sha256 }). When it
   * is there and matches, it is installed instead of a download or a build.
   */
  packaged?: string;
}

/** Space a download leaves free on the disk, at least (never fill the disk). */
export const MIN_FREE_BYTES = 2 * 1024 ** 3;

function stopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw new SttSetupError('Stopped.', 'stopped');
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(path)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve())
      .on('error', reject);
  });
  return h.digest('hex');
}

/** Free bytes on the disk holding `dir` (Infinity when it can't be told). */
export async function freeBytes(dir: string): Promise<number> {
  try {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

/**
 * Download `url` to `dest`, checking its size and SHA-256 as it streams. The file appears at `dest`
 * only when it matches (it is written to `dest.part` first); a mismatch, a file larger than its pinned
 * size, a final address that is not https, or a disk that would keep less than 2 GB free deletes it
 * and throws. `allowHttp` is for tests on a local server only.
 */
export async function downloadVerified(url: string, dest: string, sha256: string, o: SetupOptions & { bytes?: number; allowHttp?: boolean } = {}): Promise<void> {
  stopped(o.signal);
  const name = url.split('/').pop();
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  if (o.bytes && (await freeBytes(dirname(dest))) < o.bytes + MIN_FREE_BYTES) throw new SttSetupError('There is not enough free disk space.', 'disk');
  const part = `${dest}.part`;
  await rm(part, { force: true });
  const https = (u: string) => u.startsWith('https://') || (o.allowHttp === true && u.startsWith('http://127.0.0.1:'));
  if (!https(url)) throw new SttSetupError(`Couldn't download ${name} (not a secure address).`, 'offline');
  let res: Response;
  try {
    res = await fetch(url, { signal: o.signal, redirect: 'follow' });
  } catch (e) {
    stopped(o.signal);
    throw new SttSetupError(`Couldn't download ${name} (${e instanceof Error ? e.message : String(e)}).`, 'offline');
  }
  if (!https(res.url || url)) throw new SttSetupError(`Couldn't download ${name} (it moved to an address that is not secure).`, 'offline');
  if (!res.ok || !res.body) throw new SttSetupError(`Couldn't download ${name} (HTTP ${res.status}).`, 'offline');
  const announced = Number(res.headers.get('content-length')) || 0;
  if (o.bytes && announced > o.bytes) throw new SttSetupError(`${name} is larger than it should be, so it was not downloaded.`, 'hash');
  const total = o.bytes || announced;
  const hash = createHash('sha256');
  const out = createWriteStream(part, { mode: 0o600 });
  let got = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      // Never past its pinned size.
      if (o.bytes && got > o.bytes) {
        await reader.cancel().catch(() => undefined);
        throw new SttSetupError(`${name} is larger than it should be, so it was deleted.`, 'hash');
      }
      hash.update(value);
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
      if (total) o.progress?.(Math.min(0.999, got / total));
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } catch (e) {
    out.destroy();
    await rm(part, { force: true });
    stopped(o.signal);
    if (e instanceof SttSetupError) throw e;
    if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'ENOSPC') throw new SttSetupError('The disk is full.', 'disk');
    throw new SttSetupError(`The download of ${name} broke off. Try again.`, 'offline');
  }
  const digest = hash.digest('hex');
  if (digest !== sha256 || (o.bytes && got !== o.bytes)) {
    await rm(part, { force: true });
    throw new SttSetupError(`${name} did not match its published checksum, so it was deleted.`, 'hash');
  }
  await rename(part, dest);
  o.progress?.(1);
}

// ------------------------------------------------------------------ models

export function modelPath(dir: string, id: SttModelId): string {
  return join(dir, 'models', STT_MODELS[id].file);
}

/** The model is there and was checked (size and time unchanged since its hash was checked). */
export async function modelReady(dir: string, id: SttModelId): Promise<boolean> {
  const m = STT_MODELS[id];
  const path = modelPath(dir, id);
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size !== m.bytes) return false;
    const ok = JSON.parse(await readFile(`${path}.ok`, 'utf8')) as { size: number; mtimeMs: number; sha256: string };
    return ok.sha256 === m.sha256 && ok.size === st.size && ok.mtimeMs === st.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * Make sure a model is in `dir/models`, downloading it (and checking its size and hash) when it is
 * missing. A file that is there but never checked is hashed once.
 */
export async function ensureModel(dir: string, id: SttModelId, o: SetupOptions = {}): Promise<string> {
  const m = STT_MODELS[id];
  const path = modelPath(dir, id);
  if (await modelReady(dir, id)) return path;
  await mkdir(join(dir, 'models'), { recursive: true, mode: 0o700 });
  const st = await lstat(path).catch(() => null);
  if (st && (!st.isFile() || st.size !== m.bytes || (await sha256File(path)) !== m.sha256)) await rm(path, { force: true, recursive: true });
  if (!existsSync(path)) await downloadVerified(modelUrl(m), path, m.sha256, { ...o, bytes: m.bytes });
  await chmod(path, 0o600).catch(() => undefined);
  const now = await stat(path);
  await writeFile(`${path}.ok`, JSON.stringify({ size: now.size, mtimeMs: now.mtimeMs, sha256: m.sha256 }), { mode: 0o600 });
  return path;
}

// ------------------------------------------------------------------ the command

const EXE = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';

interface BinRecord {
  build: string;
  /** Path of whisper-cli relative to the build folder. */
  bin: string;
  /** A release's key (every file checked against RELEASE_FILES), or "built" (one command, its hash). */
  kind: string;
  sha256: string;
}

function binDir(dir: string): string {
  return join(dir, 'bin', WHISPER_BUILD);
}

/** Every file under `root` (relative, "/" separators), links listed as links. */
async function listTree(root: string): Promise<Map<string, { link?: string }>> {
  const out = new Map<string, { link?: string }>();
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(root, p).split(sep).join('/');
      if (e.isSymbolicLink()) out.set(rel, { link: await readlink(p) });
      else if (e.isDirectory()) await walk(p);
      else out.set(rel, {});
    }
  };
  await walk(root);
  return out;
}

/**
 * The release files under `root` are exactly the pinned ones (nothing added, nothing missing, every
 * size and hash, every link's target the pinned one and inside the folder). Null when they are.
 */
export async function releaseProblem(root: string, key: string): Promise<string | null> {
  const pinned = RELEASE_FILES[key];
  if (!pinned) return 'unknown release';
  const tree = await listTree(root);
  tree.delete('whisper.json');
  for (const name of tree.keys()) if (!(name in pinned.files)) return `unexpected file ${name}`;
  for (const [name, want] of Object.entries(pinned.files)) {
    const have = tree.get(name);
    if (!have) return `missing ${name}`;
    if (want.link !== undefined) {
      if (have.link !== want.link || want.link.includes('/') || want.link.includes('\\')) return `link ${name}`;
      continue;
    }
    if (have.link !== undefined) return `link ${name}`;
    const p = join(root, ...name.split('/'));
    const st = await lstat(p);
    if (st.size !== want.bytes || (await sha256File(p)) !== want.sha256) return `changed ${name}`;
  }
  return null;
}

/**
 * The installed command, when it is there, untouched since it was installed and safe to run (every
 * folder on the way and the command yours, nobody else can change them). A release is checked file
 * by file against the pinned list (its libraries load from the command's folder); a build has one
 * command, its hash as built. Checked before every run.
 */
export async function installedBinary(dir: string): Promise<string | null> {
  const root = binDir(dir);
  try {
    const rec = JSON.parse(await readFile(join(root, 'whisper.json'), 'utf8')) as BinRecord;
    if (rec.build !== WHISPER_BUILD || typeof rec.bin !== 'string' || rec.bin.includes('..')) return null;
    const bin = join(root, rec.bin);
    if (!(await sttPathIsSafe(dir, bin)) || !(await sttPathIsSafe(dir, join(root, 'whisper.json')))) return null;
    if (rec.kind === 'built') {
      const tree = await listTree(root);
      if (tree.size !== 2 || !tree.has(rec.bin) || !tree.has('whisper.json')) return null;
      if ((await sha256File(bin)) !== rec.sha256) return null;
      return bin;
    }
    const key = `${process.platform}-${process.arch}`;
    if (rec.kind !== key || (await releaseProblem(root, key))) return null;
    return bin;
  } catch {
    return null;
  }
}

/**
 * Why a build stopped, from its output: the first line that names an error and the lines under it
 * (cmake and make end with "errors occurred", which says nothing), else its last lines.
 */
export function buildReason(out: string): string {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^CMake Error|(^|\s)(fatal )?error:/i.test(l));
  return (at >= 0 ? lines.slice(at, at + 5) : lines.slice(-3)).join(' ').slice(0, 300);
}

/** A tool under the watchdog (it dies with Cutroom), with its own folder and environment. */
function runGuarded(cmd: string, args: readonly string[], o: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number }): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const run = spawnGuarded(cmd, args, '', { stderr: 'pipe', cwd: o.cwd, env: o.env });
    let out = '';
    const keep = (c: Buffer) => {
      out = (out + c.toString('utf8')).slice(-20_000);
    };
    run.child.stdout?.on('data', keep);
    run.child.stderr?.on('data', keep);
    const kill = () => run.stop();
    o.signal?.addEventListener('abort', kill, { once: true });
    const t = setTimeout(kill, o.timeoutMs);
    run.child.on('error', (e) => {
      clearTimeout(t);
      resolve({ code: -1, out: String(e) });
    });
    run.child.on('close', (code) => {
      clearTimeout(t);
      o.signal?.removeEventListener('abort', kill);
      resolve({ code, out });
    });
  });
}

/** A tool on PATH or in the usual install folders (apps started from the Finder have a short PATH). */
export function findBuildTool(name: string, extra: readonly string[] = []): string | null {
  const dirs = [...extra, ...(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) if (d && existsSync(join(d, name))) return join(d, name);
  return null;
}

/**
 * What the macOS build needs, checked for real: the Command Line Tools (xcode-select -p answers and
 * xcrun finds clang++; /usr/bin/clang++ alone is only a stub that offers to install them) and a cmake
 * that runs. Null when it is all there.
 */
export function macBuildTools(extra: readonly string[] = []): { cmake: string } | { missing: BuildTool[] } {
  const missing: BuildTool[] = [];
  const quiet = { stdio: 'ignore' as const, timeout: 15_000, env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' } };
  const clt = spawnSync('/usr/bin/xcode-select', ['-p'], quiet).status === 0 && spawnSync('/usr/bin/xcrun', ['--find', 'clang++'], quiet).status === 0;
  if (!clt) missing.push('tools');
  const cmake = findBuildTool('cmake', extra);
  if (!cmake || spawnSync(cmake, ['--version'], quiet).status !== 0) missing.push('cmake');
  return missing.length ? { missing } : { cmake: cmake! };
}

/** The error for a Mac without what the build needs, naming exactly what is missing. */
export function buildToolsError(missing: readonly BuildTool[]): SttSetupError {
  return new SttSetupError(`Speech-to-text is built once on this Mac, and that needs ${missing.map((m) => BUILD_TOOL_NAMES[m]).join(' and ')}.`, 'build-tools', missing);
}

/** The libraries a built command links: only the system's (/System and /usr/lib). Null when so. */
export function linkProblem(bin: string): string | null {
  const r = spawnSync('/usr/bin/otool', ['-L', bin], { encoding: 'utf8', timeout: 30_000, env: { PATH: '/usr/bin:/bin' } });
  if (r.status !== 0) return 'could not list its libraries';
  const libs = r.stdout.split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean);
  const bad = libs.filter((l) => !l.startsWith('/System/') && !l.startsWith('/usr/lib/'));
  return bad.length ? `links ${bad.join(', ')}` : null;
}

async function tighten(root: string, exe: string): Promise<void> {
  if (process.platform === 'win32') return;
  await chmod(root, 0o700);
  for (const e of await readdir(root, { withFileTypes: true })) {
    const p = join(root, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) await tighten(p, exe);
    else await chmod(p, p === exe || /\.(so|dylib)(\.\d+)*$/.test(e.name) || !/\./.test(e.name) ? 0o700 : 0o600);
  }
}

async function record(dir: string, root: string, bin: string, kind: string): Promise<string> {
  await tighten(root, bin);
  const rec: BinRecord = { build: WHISPER_BUILD, bin: relative(root, bin).split(sep).join('/'), kind, sha256: await sha256File(bin) };
  await writeFile(join(root, 'whisper.json'), JSON.stringify(rec), { mode: 0o600 });
  const ok = await installedBinary(dir);
  if (!ok) throw new SttSetupError('The speech-to-text command could not be set up safely in its folder.', 'build');
  return ok;
}

/**
 * The prebuilt command a release ships (`folder/whisper-cli` with `folder/whisper.json`), when it
 * is this build of whisper.cpp, a regular file (never a link) and its SHA-256 is the recorded one.
 * Null otherwise (development, or a changed file).
 */
export async function packagedWhisper(folder: string): Promise<{ bin: string; sha256: string } | null> {
  try {
    const rec = JSON.parse(await readFile(join(folder, 'whisper.json'), 'utf8')) as { build?: unknown; sha256?: unknown };
    if (rec.build !== WHISPER_BUILD || typeof rec.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(rec.sha256)) return null;
    const bin = join(folder, EXE);
    if (!(await lstat(bin)).isFile()) return null;
    if ((await sha256File(bin)) !== rec.sha256) return null;
    return { bin, sha256: rec.sha256 };
  } catch {
    return null;
  }
}

/**
 * Make sure the whisper.cpp command is installed in `dir/bin`, and return its path. A release's
 * prebuilt command (`o.packaged`, macOS) is copied in when it matches its recorded hash. Linux and
 * Windows download the official release archive (its size and hash pinned) and keep exactly its
 * pinned files; macOS builds the release's source once (the Command Line Tools and cmake are needed;
 * without them this fails with reason "build-tools"), in a minimal environment with the system's
 * clang, under the watchdog, and keeps the command only when it links nothing but system libraries.
 */
export async function ensureBinary(dir: string, o: SetupOptions = {}): Promise<string> {
  const have = await installedBinary(dir);
  if (have) return have;
  await mkdir(join(dir, 'bin'), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  await chmod(join(dir, 'bin'), 0o700).catch(() => undefined);
  const root = binDir(dir);
  await rm(root, { recursive: true, force: true });
  // Work folders a setup left when Cutroom was killed in the middle of it (one setup runs at a time).
  for (const n of await readdir(join(dir, 'bin')).catch(() => [] as string[])) if (/^work-[A-Za-z0-9]+$/.test(n)) await rm(join(dir, 'bin', n), { recursive: true, force: true }).catch(() => undefined);
  const work = await mkdtemp(join(dir, 'bin', 'work-'));
  const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? work, TMPDIR: work };
  try {
    // A release's own command (macOS): copied into Cutroom's folder, so the checks before every
    // run are the same as for a build (one command, its hash as installed).
    const shipped = o.packaged ? await packagedWhisper(o.packaged) : null;
    if (shipped && !(process.platform === 'darwin' && linkProblem(shipped.bin))) {
      await mkdir(root, { mode: 0o700 });
      await cp(shipped.bin, join(root, EXE));
      if ((await sha256File(join(root, EXE))) !== shipped.sha256) throw new SttSetupError("The speech-to-text command in Cutroom's folder is not the one it ships.", 'hash');
      o.progress?.(1);
      return await record(dir, root, join(root, EXE), 'built');
    }
    const key = `${process.platform}-${process.arch}`;
    const rel = WHISPER_RELEASES[key];
    if (rel) {
      const pinned = RELEASE_FILES[key];
      const archive = join(work, rel.file);
      await downloadVerified(releaseUrl(rel.file), archive, rel.sha256, { signal: o.signal, bytes: pinned.bytes, progress: (v) => o.progress?.(v * 0.8) });
      const out = join(work, 'x');
      await mkdir(out);
      // bsdtar (Windows 10+, macOS) and GNU tar both read these archives; Windows' tar reads zip too.
      const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : existsSync('/usr/bin/tar') ? '/usr/bin/tar' : '/bin/tar';
      const r = await runGuarded(tar, ['-xf', archive, '-C', out], { cwd: work, env: process.platform === 'win32' ? process.env : env, signal: o.signal, timeoutMs: 120_000 });
      stopped(o.signal);
      if (r.code !== 0) throw new SttSetupError(`Couldn't unpack ${rel.file}.`, 'build');
      const problem = await releaseProblem(out, key);
      if (problem) throw new SttSetupError(`${rel.file} is not the pinned release (${problem}).`, 'hash');
      const exe = Object.keys(pinned.files).find((f) => f.split('/').pop() === EXE);
      if (!exe) throw new SttSetupError(`${rel.file} has no ${EXE}.`, 'build');
      await rename(out, root);
      o.progress?.(1);
      return await record(dir, root, join(root, ...exe.split('/')), key);
    }
    if (process.platform !== 'darwin') throw new SttSetupError(`Speech-to-text has no build for ${key} yet.`, 'unsupported');
    // macOS: build the release's source (Metal on, its shaders built in, no OpenMP: system libraries only).
    const tools = macBuildTools(o.extraPath);
    if ('missing' in tools) throw buildToolsError(tools.missing);
    const cmake = tools.cmake;
    const archive = join(work, `${WHISPER_BUILD}.tar.gz`);
    await downloadVerified(WHISPER_SOURCE.url, archive, WHISPER_SOURCE.sha256, { signal: o.signal, bytes: WHISPER_SOURCE.bytes, progress: (v) => o.progress?.(v * 0.1) });
    const src = join(work, 'src');
    await mkdir(src);
    const x = await runGuarded('/usr/bin/tar', ['-xzf', archive, '-C', src], { cwd: work, env, signal: o.signal, timeoutMs: 120_000 });
    stopped(o.signal);
    if (x.code !== 0) throw new SttSetupError("Couldn't unpack the speech-to-text source.", 'build');
    const top = join(src, WHISPER_SOURCE.folder);
    const build = join(work, 'build');
    const buildEnv = { ...env, PATH: `${dirname(cmake)}:/usr/bin:/bin` };
    const conf = await runGuarded(
      cmake,
      [
        '-S', top, '-B', build,
        '-DCMAKE_BUILD_TYPE=Release',
        '-DCMAKE_C_COMPILER=/usr/bin/clang',
        '-DCMAKE_CXX_COMPILER=/usr/bin/clang++',
        '-DBUILD_SHARED_LIBS=OFF',
        '-DGGML_NATIVE=OFF',
        '-DGGML_OPENMP=OFF',
        '-DGGML_METAL=ON',
        '-DGGML_METAL_EMBED_LIBRARY=ON',
        '-DGGML_BLAS=OFF',
        '-DWHISPER_BUILD_TESTS=OFF',
        '-DWHISPER_BUILD_SERVER=OFF',
        '-DWHISPER_SDL2=OFF',
        '-DWHISPER_CURL=OFF',
      ],
      { cwd: work, env: buildEnv, signal: o.signal, timeoutMs: 10 * 60_000 },
    );
    stopped(o.signal);
    if (conf.code !== 0) throw new SttSetupError(`The speech-to-text build could not start: ${buildReason(conf.out)}`, 'build');
    o.progress?.(0.2);
    const jobs = String(Math.max(1, Math.floor(cpus().length / 2)));
    const b = await runGuarded(cmake, ['--build', build, '--config', 'Release', '--target', 'whisper-cli', '-j', jobs], { cwd: work, env: buildEnv, signal: o.signal, timeoutMs: 30 * 60_000 });
    stopped(o.signal);
    if (b.code !== 0) throw new SttSetupError(`The speech-to-text build failed: ${buildReason(b.out)}`, 'build');
    const exe = join(build, 'bin', EXE);
    if (!existsSync(exe)) throw new SttSetupError('The speech-to-text build made no command.', 'build');
    const links = linkProblem(exe);
    if (links) throw new SttSetupError(`The speech-to-text build is not self-contained (${links}).`, 'build');
    await mkdir(root, { mode: 0o700 });
    await cp(exe, join(root, EXE));
    o.progress?.(1);
    return await record(dir, root, join(root, EXE), 'built');
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
