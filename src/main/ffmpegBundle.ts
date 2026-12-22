import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sttPathIsSafe } from './sttCheck';
import { SttSetupError, downloadVerified, sha256File, type SetupOptions } from './stt/setup';

/**
 * Cutroom's own ffmpeg.
 *
 * The HDR to SDR tone map is libplacebo's (the library mpv and VLC draw with), and the ffmpeg most
 * people have installed is built without it (Homebrew's, most Linux distributions'). So Cutroom
 * uses an ffmpeg and ffprobe of its own, pinned by version and SHA-256:
 *
 * - Linux and Windows: BtbN's static GPL build of the 9.1 release branch (github.com/BtbN/
 *   FFmpeg-Builds, the month-end build of 2026-11-30, which is kept; the hashes are the ones GitHub
 *   publishes for each asset). Downloaded once into `userData/ffmpeg`, checked as it streams, and
 *   only then unpacked. Windows is written from the same pattern and was not run.
 * - macOS: no published ffmpeg for macOS has libplacebo, so it is built (scripts/build-ffmpeg-mac.sh:
 *   ffmpeg 9.1, libplacebo, MoltenVK next to the command). A release ships that build inside the
 *   app (`resources/ffmpeg`); in development it is in `~/.cutroom/ffmpeg/<build>`.
 *
 * Nothing here is committed to git. Until Cutroom's own ffmpeg is there, the system's ffmpeg is
 * used (findTool in ffprobe.ts), and HDR footage is converted with whatever standard path that one
 * has (tonemap.ts).
 */

/** The folder name of the installed build: a new pin gets a new folder. */
export const FFMPEG_BUILD = 'btbn-n9.1-7-gb19b76de55';
const BTBN_TAG = 'autobuild-2026-11-30-12-45';
/** The local macOS build scripts/build-ffmpeg-mac.sh makes (its BUILD). */
export const FFMPEG_MAC_BUILD = 'mac-9.1-placebo7.387-1';

export interface FfmpegRelease {
  file: string;
  sha256: string;
  bytes: number;
}

/** BtbN's archives by `${process.platform}-${process.arch}`. */
export const FFMPEG_RELEASES: Readonly<Record<string, FfmpegRelease>> = {
  'linux-x64': { file: 'ffmpeg-n9.1-7-gb19b76de55-linux64-gpl-9.1.tar.xz', sha256: '1baa4ab43583a6c9882e7c7e61ed3bf16f8f09254c9a4265d616c30fe1fdf173', bytes: 64_532_092 },
  'linux-arm64': { file: 'ffmpeg-n9.1-7-gb19b76de55-linuxarm64-gpl-9.1.tar.xz', sha256: '4d1269102e02fc809d6564c8c914b955e8210c7cda4a0ae6abaa8601a6388c0f', bytes: 54_513_760 },
  'win32-x64': { file: 'ffmpeg-n9.1-7-gb19b76de55-win64-gpl-9.1.zip', sha256: '9eed0a1d7afe36f2ecb44c03104a545c62ef87cc017f7d862ea18bffe0204a14', bytes: 204_967_991 },
};

export const ffmpegReleaseUrl = (file: string) => `https://github.com/BtbN/FFmpeg-Builds/releases/download/${BTBN_TAG}/${file}`;

export interface BundledTools {
  ffmpeg: string;
  ffprobe: string;
}

const exe = (name: string, platform: NodeJS.Platform = process.platform) => (platform === 'win32' ? `${name}.exe` : name);

interface InstallRecord {
  build: string;
  files: Record<string, { sha256: string; size: number; mtimeMs: number }>;
}

/**
 * The installed build in `dir`, when it is there and untouched since it was installed: both
 * commands are regular files of yours in folders only you can write (never links), with the size
 * and time they had when their hashes were recorded.
 */
export async function installedFfmpeg(dir: string, build = FFMPEG_BUILD): Promise<BundledTools | null> {
  const root = join(dir, build);
  try {
    const rec = JSON.parse(await readFile(join(root, 'ffmpeg.json'), 'utf8')) as InstallRecord;
    if (rec.build !== build) return null;
    const out: Record<string, string> = {};
    for (const name of ['ffmpeg', 'ffprobe']) {
      const path = join(root, exe(name));
      const want = rec.files[name];
      if (!want || !(await sttPathIsSafe(dir, path))) return null;
      const st = await lstat(path);
      if (st.size !== want.size || st.mtimeMs !== want.mtimeMs) return null;
      out[name] = path;
    }
    return out as unknown as BundledTools;
  } catch {
    return null;
  }
}

function untar(tar: string, archive: string, out: string, members: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(tar, ['-xf', archive, '-C', out, ...members], { timeout: 180_000, windowsHide: true }, (err) => resolve(!err));
  });
}

export interface EnsureFfmpegOptions extends SetupOptions {
  /** Tests only: another release table and where its files are (a local server). */
  releases?: Readonly<Record<string, FfmpegRelease>>;
  url?: (file: string) => string;
  allowHttp?: boolean;
  build?: string;
  key?: string;
}

/**
 * Make sure Cutroom's ffmpeg and ffprobe are in `dir`, downloading the pinned archive when they
 * are not. The archive is checked against its pinned size and SHA-256 while it streams and is
 * deleted when it does not match; only `bin/ffmpeg` and `bin/ffprobe` are taken out of it. Throws
 * SttSetupError: "unsupported" when there is no download for this system (macOS: see above),
 * "offline", "hash", "disk", "build" (it could not be unpacked) or "stopped".
 */
export async function ensureBundledFfmpeg(dir: string, o: EnsureFfmpegOptions = {}): Promise<BundledTools> {
  const build = o.build ?? FFMPEG_BUILD;
  const have = await installedFfmpeg(dir, build);
  if (have) return have;
  const key = o.key ?? `${process.platform}-${process.arch}`;
  const rel = (o.releases ?? FFMPEG_RELEASES)[key];
  if (!rel) throw new SttSetupError(`Cutroom has no ffmpeg download for ${key}.`, 'unsupported');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const root = join(dir, build);
  await rm(root, { recursive: true, force: true });
  // Work folders a setup left when Cutroom was killed in the middle of it.
  for (const n of await readdir(dir).catch(() => [] as string[])) if (/^work-[A-Za-z0-9]+$/.test(n)) await rm(join(dir, n), { recursive: true, force: true }).catch(() => undefined);
  const work = await mkdtemp(join(dir, 'work-'));
  try {
    const archive = join(work, rel.file);
    await downloadVerified((o.url ?? ffmpegReleaseUrl)(rel.file), archive, rel.sha256, { signal: o.signal, bytes: rel.bytes, allowHttp: o.allowHttp, progress: (v) => o.progress?.(v * 0.9) });
    const out = join(work, 'x');
    await mkdir(out);
    const folder = rel.file.replace(/\.(tar\.xz|zip)$/, '');
    const win = key.startsWith('win32');
    const names = ['ffmpeg', 'ffprobe'].map((n) => (win ? `${n}.exe` : n));
    // bsdtar (Windows 10 and later) reads zip; GNU tar and bsdtar read tar.xz.
    const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : existsSync('/usr/bin/tar') ? '/usr/bin/tar' : '/bin/tar';
    if (!(await untar(tar, archive, out, names.map((n) => `${folder}/bin/${n}`)))) throw new SttSetupError(`Couldn't unpack ${rel.file}.`, 'build');
    if (o.signal?.aborted) throw new SttSetupError('Stopped.', 'stopped');
    await mkdir(root, { mode: 0o700 });
    const rec: InstallRecord = { build, files: {} };
    for (const [i, n] of names.entries()) {
      const from = join(out, folder, 'bin', n);
      const st = await lstat(from).catch(() => null);
      if (!st?.isFile()) throw new SttSetupError(`${rel.file} has no ${n}.`, 'build');
      const to = join(root, n);
      await rename(from, to);
      await chmod(to, 0o700).catch(() => undefined);
      const now = await lstat(to);
      rec.files[['ffmpeg', 'ffprobe'][i]] = { sha256: await sha256File(to), size: now.size, mtimeMs: now.mtimeMs };
    }
    await writeFile(join(root, 'ffmpeg.json'), JSON.stringify(rec), { mode: 0o600 });
    const ok = await installedFfmpeg(dir, build);
    if (!ok) throw new SttSetupError("Cutroom's ffmpeg could not be set up safely in its folder.", 'build');
    o.progress?.(1);
    return ok;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A folder holding both commands (a release's `resources/ffmpeg`, or the local macOS build). */
export function toolsIn(dir: string): BundledTools | null {
  const ffmpeg = join(dir, exe('ffmpeg'));
  const ffprobe = join(dir, exe('ffprobe'));
  return existsSync(ffmpeg) && existsSync(ffprobe) ? { ffmpeg, ffprobe } : null;
}

/** Where scripts/build-ffmpeg-mac.sh puts its build. */
export function localMacBuildDir(home = homedir()): string {
  return join(home, '.cutroom', 'ffmpeg', FFMPEG_MAC_BUILD);
}
