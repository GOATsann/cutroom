import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync, statSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { exactFps, fpsArg } from '../core';
import { FORMAT_WHITELIST, findTool, probeSlot, toolOverrideIsAllowed } from './ffprobe';
import { spawnGuarded } from './guardedSpawn';
import { logLine } from './logLine';

/**
 * macOS: the preview's SDR copy of an HDR file made by Apple's own engine.
 * Compared side by side with QuickTime on real iPhone HDR clips, the
 * libplacebo copy looked brighter and flatter; a copy read frame by frame through AVFoundation,
 * with its H.264 stream tagged sRGB, matched QuickTime.
 *
 * Three steps, all checked:
 * 1. The helper (native/mac/cutroom-sdrcopy.swift) reads the file through AVFoundation as SDR
 *    BT.709 frames and writes them as H.264, picture only, each frame at its own time.
 * 2. ffmpeg copies that stream (no re-encode) with the transfer tagged sRGB in the stream and the
 *    container, and adds the sound from the original. Why sRGB: Chromium on macOS draws BT.709
 *    video with a mid-tone lift (Apple's BT.709 gamma); an sRGB tag makes it draw the values as
 *    they are, which is what QuickTime shows for this picture.
 * 3. The copy's frame times are read back and compared with the original's: the same number of
 *    frames at exactly the same times, or the copy is thrown away and libplacebo makes it.
 *
 * Linux and Windows never come here: their copies are libplacebo's, BT.709, as before.
 */

/** Part of a copy's cache name with the helper's own hash: a change here or in the Swift source makes new copies. */
export const APPLE_COPY_VERSION = 1;
const HELPER_NAME = 'cutroom-sdrcopy';
/** What the helper says to `--version`: a file that does not say it is not run as the helper. */
const HELPER_SAYS = 'cutroom-sdrcopy 1';

export interface AppleHelper {
  /** The compiled helper. */
  path: string;
  /** For cache names: the version of this recipe and the hash of the helper's source. */
  key: string;
}

/** Bit rate of the helper's H.264: 720 x 1280 gets about 8 Mbit/s (the rate used in that comparison). */
export function appleBitrate(pixels: number): number {
  return Math.max(1_000_000, Math.round(pixels * 8.7));
}

export function appleHelperKey(source: string | Buffer): string {
  return `apple${APPLE_COPY_VERSION}-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
}

function run(file: string, args: string[], timeoutMs: number, cwd?: string): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, ...(cwd ? { cwd } : {}) }, (error, stdout, stderr) => resolve({ ok: !error, out: String(stdout), err: String(stderr) || (error ? error.message : '') }));
  });
}

/** A regular file of the user's own that others cannot write (never a link): safe to run. */
function ownExecutable(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || (st.mode & 0o022) !== 0) return false;
    return typeof process.getuid !== 'function' || st.uid === process.getuid();
  } catch {
    return false;
  }
}

async function answers(helper: string): Promise<boolean> {
  const r = await run(helper, ['--version'], 20_000);
  return r.ok && r.out.trim() === HELPER_SAYS;
}

export interface BuildOptions {
  /** The Swift compiler (tests name one that is not there). */
  swiftc?: string;
  /** Whether Apple's command line tools are installed (asked of xcode-select unless given). */
  hasTools?: () => Promise<boolean>;
}

/** `/usr/bin/swiftc` is a stub that opens an install dialog without the tools: ask xcode-select first. */
async function hasDeveloperTools(): Promise<boolean> {
  const r = await run('/usr/bin/xcode-select', ['-p'], 10_000);
  return r.ok && existsSync(r.out.trim());
}

/**
 * Development: compile the helper once into `root/<source hash>/`, and reuse it for as long as the
 * source is the same. Returns the reason as a string when it cannot be built (no compiler, a
 * compile error, a helper that does not answer).
 */
export async function buildAppleHelper(source: string, root: string, o: BuildOptions = {}): Promise<AppleHelper | string> {
  let text: Buffer;
  try {
    text = readFileSync(source);
  } catch {
    return `the helper's source is not at ${source}`;
  }
  const key = appleHelperKey(text);
  const dir = join(root, key);
  const helper = join(dir, HELPER_NAME);
  if (ownExecutable(helper) && (await answers(helper))) return { path: helper, key };
  const swiftc = o.swiftc ?? '/usr/bin/swiftc';
  if (!existsSync(swiftc) || !(await (o.hasTools ?? hasDeveloperTools)())) return "Apple's command line tools (swiftc) are not installed";
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const tmp = join(dir, `build-${randomBytes(4).toString('hex')}`);
  try {
    const built = await run(swiftc, ['-O', '-suppress-warnings', '-o', tmp, source], 300_000, dir);
    if (!built.ok) return `swiftc failed: ${built.err.trim().split('\n').slice(0, 3).join(' | ').slice(0, 400)}`;
    await chmod(tmp, 0o700);
    await rename(tmp, helper);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  if (!ownExecutable(helper) || !(await answers(helper))) return 'the built helper does not run';
  return { path: helper, key };
}

/** Where development builds of the helper are kept (shared by every checkout, like the ffmpeg build). */
export function appleHelperRoot(home = homedir()): string {
  return join(home, '.cutroom', 'sdrcopy');
}

export interface AppleHelperPlaces {
  /** A release's folder with the prebuilt, signed helper and `cutroom-sdrcopy.key` (its source's key). */
  packagedDir?: string;
  /** Where the Swift source may be (the first that exists is used). */
  sources: readonly string[];
  root?: string;
}

let places: AppleHelperPlaces | null = null;
let found: Promise<AppleHelper | null> | null = null;
let say: (line: string) => void = logLine;

/** Tell where the helper is (the app does, at startup). Until then no helper is used. */
export function setAppleHelperPlaces(p: AppleHelperPlaces | null, log?: (line: string) => void): void {
  places = p;
  found = null;
  if (log) say = log;
}

/**
 * The helper on this computer, or null: not macOS, switched off (CUTROOM_APPLE_COPY=off in
 * development and tests), or it cannot be built. Asked once per run of the app, and logged, so it
 * is always clear which engine makes the copies.
 */
export function findAppleHelper(): Promise<AppleHelper | null> {
  if (process.platform !== 'darwin' || !places) return Promise.resolve(null);
  if (toolOverrideIsAllowed() && process.env.CUTROOM_APPLE_COPY === 'off') return Promise.resolve(null);
  const p = places;
  found ??= (async () => {
    if (p.packagedDir) {
      const helper = join(p.packagedDir, HELPER_NAME);
      try {
        const key = readFileSync(join(p.packagedDir, `${HELPER_NAME}.key`), 'utf8').trim();
        if (/^apple\d+-[0-9a-f]{16}$/.test(key) && existsSync(helper) && (await answers(helper))) {
          say(`[cutroom] HDR preview copies: Apple's engine, with ${helper}`);
          return { path: helper, key };
        }
      } catch {
        // No packaged helper: development.
      }
    }
    const source = p.sources.find((s) => existsSync(s));
    const built = source ? await buildAppleHelper(source, p.root ?? appleHelperRoot(), toolOverrideIsAllowed() && process.env.CUTROOM_SWIFTC ? { swiftc: process.env.CUTROOM_SWIFTC } : {}) : "the helper's source is not here";
    if (typeof built === 'string') {
      say(`[cutroom] HDR preview copies: libplacebo (Apple's engine is not available: ${built})`);
      return null;
    }
    say(`[cutroom] HDR preview copies: Apple's engine, with ${built.path}`);
    return built;
  })();
  return found;
}

/**
 * ffmpeg arguments of step 2: the helper's picture copied as it is with the sRGB tag (in the H.264
 * stream's VUI by the bitstream filter, and in the container), plus the original's sound.
 */
export function appleRetagArgs(video: string, original: string, outFile: string, audio: { map: string; copy: boolean } | null): string[] {
  if (!isAbsolute(video) || !isAbsolute(original) || !isAbsolute(outFile)) throw new Error('ffmpeg needs absolute paths.');
  return [
    '-v', 'error', '-nostdin', '-y',
    '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2',
    '-i', `file:${video}`,
    ...(audio ? ['-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-i', `file:${original}`] : []),
    '-map', '0:v:0',
    ...(audio ? ['-map', audio.map.replace(/^0:/, '1:')] : []),
    '-sn', '-dn',
    '-c:v', 'copy',
    '-bsf:v', 'h264_metadata=transfer_characteristics=13',
    '-color_primaries', 'bt709', '-color_trc', 'iec61966-2-1', '-colorspace', 'bt709', '-color_range', 'tv',
    ...(audio ? (audio.copy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2']) : []),
    '-map_metadata', '-1',
    '-movflags', '+faststart',
    '-f', 'mp4',
    `file:${outFile}`,
  ];
}

export interface FrameTimes {
  timeBase: string;
  /** Every frame's time in the stream's time base, in order. */
  pts: number[];
}

/** The times of every frame of a file's first video stream (ffprobe reads the packets, decodes nothing). */
export function frameTimes(path: string): Promise<FrameTimes | null> {
  return probeSlot(() => new Promise((resolve) => {
    const ffprobe = findTool('ffprobe');
    if (!ffprobe || !isAbsolute(path)) return resolve(null);
    const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'v:0', '-show_entries', 'packet=pts:stream=time_base', '-print_format', 'json', `file:${path}`];
    execFile(ffprobe, args, { timeout: 300_000, maxBuffer: 512 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(stdout) as { streams?: { time_base?: string }[]; packets?: { pts?: number | string }[] };
        const pts = (j.packets ?? []).map((p) => Number(p.pts));
        if (!pts.length || pts.some((v) => !Number.isFinite(v))) return resolve(null);
        resolve({ timeBase: String(j.streams?.[0]?.time_base ?? ''), pts: pts.sort((a, b) => a - b) });
      } catch {
        resolve(null);
      }
    });
  }));
}

function seconds(t: FrameTimes): number[] | null {
  const [n, d] = t.timeBase.split('/').map(Number);
  if (!n || !d) return null;
  return t.pts.map((v) => (v * n) / d);
}

/**
 * Whether a copy has the original's frames at the original's times. In the same time base (the
 * helper writes the file's own): the very same numbers. In another one: within half a tick of the
 * coarser time base, which is the closest it can be written.
 */
export function sameFrameTimes(original: FrameTimes | null, copy: FrameTimes | null): boolean {
  if (!original || !copy || original.pts.length !== copy.pts.length || !original.pts.length) return false;
  if (original.timeBase === copy.timeBase) return original.pts.every((v, i) => v === copy.pts[i]);
  const a = seconds(original);
  const b = seconds(copy);
  if (!a || !b) return false;
  const tick = (t: FrameTimes) => {
    const [n, d] = t.timeBase.split('/').map(Number);
    return n / d;
  };
  const tolerance = Math.max(tick(original), tick(copy)) / 2 + 1e-9;
  return a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
}

export type AppleCopyResult = 'ok' | 'stopped' | 'space' | { failed: string };

export interface AppleCopyJob {
  helper: AppleHelper;
  /** The original (absolute path). */
  path: string;
  /** Where the finished copy goes (the caller renames it into place). */
  part: string;
  shortSide: number;
  /** Pixels of the copy's picture (for the bit rate). */
  pixels: number;
  durationSec: number;
  audio: { map: string; copy: boolean } | null;
  maxBytes?: number;
  /** Test runs only: at the clip's own speed. */
  slow?: boolean;
  /** 0..1, forwards only (the caller sees to that). */
  progress(done: number): void;
  signal?: AbortSignal;
}

/** Seconds done, from one of the helper's lines ("progress 12.345"). */
export function appleProgressSeconds(line: string): number | null {
  const m = /^progress (\d+(?:\.\d+)?)$/.exec(line.trim());
  return m ? Number(m[1]) : null;
}

/** Run one tool under the watchdog until it ends. Lines of its stdout go to `onLine`; no line for two minutes stops it. */
function guarded(tool: string, args: string[], pidFile: string, signal: AbortSignal | undefined, onLine: (line: string, stop: () => void) => void): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const job = spawnGuarded(tool, args, pidFile);
    const child = job.child;
    let buf = '';
    let stall: ReturnType<typeof setTimeout>;
    const kick = () => {
      clearTimeout(stall);
      stall = setTimeout(job.stop, 120_000);
    };
    kick();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        kick();
        onLine(l, job.stop);
      }
      if (buf.length > 65536) buf = '';
    });
    const onAbort = () => job.stop();
    signal?.addEventListener('abort', onAbort);
    // Cancelled just before (a listener added after abort never fires).
    if (signal?.aborted) job.stop();
    const finish = (v: boolean) => {
      clearTimeout(stall);
      signal?.removeEventListener('abort', onAbort);
      resolve(v && !signal?.aborted);
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

/**
 * Make the copy at `job.part` with Apple's engine. Both tools run under the watchdog at low
 * priority with their pid files next to their outputs (`<part>.video.part.pid`, `<part>.pid`), so
 * a crash leaves nothing running and the next start removes the leftovers, exactly as for an
 * ffmpeg copy. On anything but 'ok', nothing is left.
 */
export async function makeAppleCopy(job: AppleCopyJob): Promise<AppleCopyResult> {
  const made = await appleCopySteps(job);
  if (made !== 'ok') rmSync(job.part, { force: true });
  return made;
}

async function appleCopySteps(job: AppleCopyJob): Promise<AppleCopyResult> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return { failed: 'no ffmpeg for the tag and the sound' };
  const video = `${job.part}.video.part`;
  const clean = () => {
    rmSync(video, { force: true });
    rmSync(job.part, { force: true });
  };
  const size = (f: string) => {
    try {
      return statSync(f).size;
    } catch {
      return 0;
    }
  };
  clean();
  try {
    if (job.signal?.aborted) return 'stopped';
    // Step 1: the picture, through AVFoundation.
    let full = false;
    let done = false;
    const args = [job.path, video, String(job.shortSide), String(appleBitrate(job.pixels)), ...(job.slow ? ['realtime'] : [])];
    const read = await guarded(job.helper.path, args, `${video}.pid`, job.signal, (line, stop) => {
      if (line.startsWith('done frames ')) done = true;
      const s = appleProgressSeconds(line);
      if (s === null) return;
      if (job.durationSec > 0) job.progress(Math.min(0.95, (s / job.durationSec) * 0.95));
      // The helper has no size limit of its own: it is stopped when its file passes the budget.
      if (job.maxBytes && size(video) > job.maxBytes) {
        full = true;
        stop();
      }
    });
    if (job.signal?.aborted) return 'stopped';
    if (full || (job.maxBytes && size(video) >= job.maxBytes * 0.98)) return 'space';
    if (!read || !done) return { failed: 'the helper stopped before the end of the file' };
    // Step 2: the sRGB tag and the sound, no re-encode.
    const tag = appleRetagArgs(video, job.path, job.part, job.audio);
    if (job.maxBytes) tag.splice(tag.lastIndexOf('-f'), 0, '-fs', String(Math.floor(job.maxBytes)));
    const tagged = await guarded(ffmpeg, tag, `${job.part}.pid`, job.signal, () => undefined);
    if (job.signal?.aborted) return 'stopped';
    if (!tagged) return { failed: 'ffmpeg could not tag the copy' };
    if (job.maxBytes && size(job.part) >= job.maxBytes * 0.98) return 'space';
    rmSync(video, { force: true });
    job.progress(0.97);
    // Step 3: the same frames at the same times as the original, or no copy.
    const [original, copy] = await Promise.all([frameTimes(job.path), frameTimes(job.part)]);
    if (job.signal?.aborted) return 'stopped';
    if (!sameFrameTimes(original, copy)) return { failed: `its frame times differ from the original's (${copy?.pts.length ?? 0} frames, the original has ${original?.pts.length ?? 0})` };
    return 'ok';
  } finally {
    rmSync(video, { force: true });
    rmSync(`${video}.pid`, { force: true });
  }
}

/**
 * macOS, an SDR export: the export reads an HDR clip through the same
 * engine that made its preview copy, so the exported picture is the previewed one. The helper
 * writes a part of the file the timeline uses (a little more on each side) at the file's own
 * size, or smaller when the timeline never shows it larger (export/hdrCopies.ts), as BT.709
 * H.264 at a high bit rate, every frame at its own time in the file. That file
 * goes into the export's graph in place of the original (export/plan.ts); it stays tagged BT.709
 * (the sRGB tag is only for the preview's video element) and has no sound (the export takes the
 * sound from the original).
 */
export interface AppleExportCopyJob {
  helper: AppleHelper;
  /** The original (absolute path). */
  path: string;
  /** The copy (in the export's working folder, which the export deletes when it ends). */
  out: string;
  /** The part of the file the timeline shows, in seconds. */
  fromSec: number;
  toSec: number;
  width: number;
  height: number;
  /**
   * The copy's short side in pixels, when the timeline never shows the clip larger (the helper
   * never makes a picture larger than the file). Left out: the file's own size.
   */
  shortSide?: number;
  /** Seconds kept before and after the part (EXPORT_COPY_MARGIN_SEC unless said; 0 when the part already has its margin). */
  marginSec?: number;
  /** How much of the copy is made, 0 to 1 (about twice a second). */
  progress?(share: number): void;
  signal?: AbortSignal;
}

/** Seconds kept before and after the part the timeline uses (the export opens its inputs up to a second early). */
export const EXPORT_COPY_MARGIN_SEC = 2;

/** Bit rate of an export's copy: about 80 Mbit/s at 1080p (the export encodes its own file from it). */
export function appleExportBitrate(pixels: number): number {
  return Math.min(200_000_000, Math.max(8_000_000, Math.round(pixels * 40)));
}

/**
 * The frames an export's copy must hold: from the last frame that starts at or before `fromSec`
 * less the margin, up to (not including) the first frame at or after `toSec` plus the margin, in
 * the file's own ticks. Null when the time base is not 1/n.
 */
export function exportCopyRange(times: FrameTimes, fromSec: number, toSec: number, marginSec = EXPORT_COPY_MARGIN_SEC): { from: number; to: number; scale: number; pts: number[] } | null {
  const [n, d] = times.timeBase.split('/').map(Number);
  if (n !== 1 || !Number.isInteger(d) || d <= 0 || d > 2 ** 31 - 1 || !times.pts.length) return null;
  const lo = (fromSec - marginSec) * d;
  const hi = (toSec + marginSec) * d;
  let from = times.pts[0];
  for (const p of times.pts) if (p <= lo) from = p;
  const last = times.pts[times.pts.length - 1];
  // To the end of the file: one frame's length past the last frame.
  const to = times.pts.find((p) => p >= hi) ?? last + Math.max(1, times.pts.length > 1 ? last - times.pts[times.pts.length - 2] : 1);
  if (from < 0 || to <= from) return null;
  return { from, to, scale: d, pts: times.pts.filter((p) => p >= from && p < to) };
}

/** Make the copy at `job.out`. On anything but 'ok' nothing is left, and the export converts the original itself. */
export async function makeAppleExportCopy(job: AppleExportCopyJob): Promise<'ok' | 'stopped' | { failed: string }> {
  const clean = () => rmSync(job.out, { force: true });
  clean();
  let ok = false;
  try {
    if (job.signal?.aborted) return 'stopped';
    const original = await frameTimes(job.path);
    const range = original && exportCopyRange(original, job.fromSec, job.toSec, job.marginSec);
    if (!original || !range) return { failed: "its frame times could not be read" };
    let done = false;
    // The bit rate follows the pixels the copy really has.
    const shrink = job.shortSide ? Math.min(1, job.shortSide / Math.max(1, Math.min(job.width, job.height))) : 1;
    const args = [job.path, job.out, String(job.shortSide ?? 1000000), String(appleExportBitrate(job.width * job.height * shrink * shrink)), 'range', String(range.from), String(range.to), String(range.scale)];
    const read = await guarded(job.helper.path, args, `${job.out}.pid`, job.signal, (line) => {
      if (line.startsWith('done frames ')) done = true;
      // (The helper says the time in the file of the frame it wrote.)
      const at = appleProgressSeconds(line);
      if (at !== null) job.progress?.(Math.max(0, Math.min(1, (at * range.scale - range.from) / (range.to - range.from))));
    });
    if (job.signal?.aborted) return 'stopped';
    if (!read || !done) return { failed: 'the helper stopped before the end' };
    // The same frames at the same times as that part of the original, or no copy.
    const copy = await frameTimes(job.out);
    if (job.signal?.aborted) return 'stopped';
    if (!sameFrameTimes({ timeBase: original.timeBase, pts: range.pts }, copy)) return { failed: `its frame times differ from the original's (${copy?.pts.length ?? 0} frames, that part of the original has ${range.pts.length})` };
    ok = true;
    return 'ok';
  } finally {
    rmSync(`${job.out}.pid`, { force: true });
    if (!ok) clean();
  }
}

export interface AppleFramesCopyJob {
  helper: AppleHelper;
  /** The original (absolute path). */
  path: string;
  out: string;
  /** An empty folder of its own for the single frames (the caller deletes it). */
  workDir: string;
  /** The source frames wanted, counted at `fps`, in the order the copy holds them. */
  frames: readonly number[];
  fps: number;
  width: number;
  height: number;
  /** As in AppleExportCopyJob. */
  shortSide?: number;
  progress?(share: number): void;
  signal?: AbortSignal;
}

/** So many frames are converted at once (most of each is decoding up to the frame wanted). */
const FRAMES_AT_ONCE = 4;

/**
 * Run a tool for one frame (a fraction of a second, so without the watchdog, which would take as long
 * again to start): the lines it said, or null when it failed, took a minute, or was stopped.
 */
function quick(tool: string, args: string[], signal: AbortSignal): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(tool, args, { timeout: 60_000, killSignal: 'SIGKILL', signal }, (error, stdout) => resolve(error ? null : String(stdout).split(/\r?\n/)));
  });
}

/**
 * For each source frame (counted at `fps`), which of the file's pictures shows then: the last that
 * starts at or before the frame's middle, as the preview and export/frames.ts pick it. Given as
 * indexes into `times.pts`. Null when the time base is not 1/n.
 */
export function shownPictures(times: FrameTimes, frames: readonly number[], fps: number): number[] | null {
  const [n, d] = times.timeBase.split('/').map(Number);
  if (n !== 1 || !Number.isInteger(d) || d <= 0 || d > 2 ** 31 - 1 || !times.pts.length || times.pts[0] < 0) return null;
  const rate = exactFps(fps);
  return frames.map((f) => {
    // (Within a microsecond counts as "at", as in readFrames.)
    const mid = ((f + 0.5) / rate + 1e-6) * d;
    let lo = 0;
    let hi = times.pts.length - 1;
    while (lo < hi) {
      const k = (lo + hi + 1) >> 1;
      if (times.pts[k] <= mid) lo = k;
      else hi = k - 1;
    }
    return lo;
  });
}

/**
 * The same engine, for a clip that plays much faster than its footage: only the frames it shows are
 * converted, each by a run of the helper of its own, and joined (no re-encode) in the order given, one
 * per frame at `fps`. On anything but 'ok' nothing is left at `job.out`.
 */
export async function makeAppleFramesCopy(job: AppleFramesCopyJob): Promise<'ok' | 'stopped' | { failed: string }> {
  rmSync(job.out, { force: true });
  let ok = false;
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  job.signal?.addEventListener('abort', onAbort);
  try {
    const ffmpeg = findTool('ffmpeg');
    if (!ffmpeg) return { failed: 'no ffmpeg to join the frames' };
    const original = await frameTimes(job.path);
    const shown = original && shownPictures(original, job.frames, job.fps);
    if (job.signal?.aborted) return 'stopped';
    if (!original || !shown?.length) return { failed: 'its frame times could not be read' };
    await mkdir(job.workDir, { recursive: true });
    const { pts } = original;
    const scale = original.timeBase.split('/')[1];
    const shrink = job.shortSide ? Math.min(1, job.shortSide / Math.max(1, Math.min(job.width, job.height))) : 1;
    const size = [String(job.shortSide ?? 1000000), String(appleExportBitrate(job.width * job.height * shrink * shrink))];
    const file = (i: number) => join(job.workDir, `frame-${i}.mp4`);
    const raw = (i: number) => join(job.workDir, `frame-${i}.h264`);
    const todo = [...new Set(shown)];
    let next = 0;
    let made = 0;
    let failed: string | null = null;
    const worker = async () => {
      while (!failed && !ac.signal.aborted && next < todo.length) {
        const i = todo[next];
        next += 1;
        // (The last picture: one frame's length past it.)
        const end = pts[i + 1] ?? pts[i] + Math.max(1, i > 0 ? pts[i] - pts[i - 1] : 1);
        // With the picture before it: on some Macs (seen on macOS 15) Apple's engine makes the first
        // picture of a run brighter than all the others. The join keeps that one out of sight.
        const from = Math.max(0, i - 1);
        const said = await quick(job.helper.path, [job.path, file(i), ...size, 'range', String(pts[from]), String(end), scale], ac.signal);
        if (ac.signal.aborted) return;
        // Just these, from their own time in the file (the helper says it to the millisecond), or no copy.
        const at = said?.map(appleProgressSeconds).find((v) => v !== null);
        const right = said?.some((l) => l.startsWith(`done frames ${i - from + 1} `)) && typeof at === 'number';
        if (!right || Math.abs(at - pts[from] / Number(scale)) > 0.0011) {
          failed = right ? 'one of its frames came back at another time' : 'the helper could not convert one of its frames';
          ac.abort();
          return;
        }
        // Without its own time, for the join (here, side by side: one ffmpeg that opens all the files
        // takes as long as the conversion, because it decodes a picture of each).
        if (!(await quick(ffmpeg, rawFrameArgs(file(i), raw(i)), ac.signal))) {
          failed ??= 'one of its frames could not be read back';
          ac.abort();
          return;
        }
        job.progress?.((made += 1) / todo.length);
      }
    };
    await Promise.all(Array.from({ length: FRAMES_AT_ONCE }, worker));
    if (job.signal?.aborted) return 'stopped';
    if (failed) return { failed };
    const all = join(job.workDir, 'joined.h264');
    // (The file's very first picture has none before it: it stands in for itself.)
    for (const i of shown) for (let n = i ? 1 : 2; n > 0; n -= 1) await appendFile(all, await readFile(raw(i)));
    const joined = await guarded(ffmpeg, appleJoinArgs(all, job.out, job.fps), `${job.out}.pid`, ac.signal, () => undefined);
    if (job.signal?.aborted) return 'stopped';
    const copy = joined ? await frameTimes(job.out) : null;
    if (!copy || copy.pts.length !== 2 * shown.length) return { failed: `its frames could not be joined (${copy?.pts.length ?? 0} of ${2 * shown.length})` };
    ok = true;
    return 'ok';
  } finally {
    job.signal?.removeEventListener('abort', onAbort);
    rmSync(`${job.out}.pid`, { force: true });
    if (!ok) rmSync(job.out, { force: true });
  }
}

/** One converted frame, after the one before it, as a raw H.264 stream (no re-encode). */
function rawFrameArgs(file: string, raw: string): string[] {
  return ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-i', `file:${file}`, '-map', '0:v:0', '-c', 'copy', '-f', 'h264', `file:${raw}`];
}

/**
 * The raw pairs, one after the other (the same encoder and settings), as a video with frame k at
 * k / fps, without re-encoding. Both pictures of a pair belong to frame k, the wanted one 4 ticks
 * (about 3 microseconds) later, so the export's fps filter drops the other. A raw stream has no times
 * of its own and a fine time base (1/1200000), which holds any frame rate exactly enough, whatever the
 * file's own time base was.
 */
function appleJoinArgs(raw: string, out: string, fps: number): string[] {
  return ['-v', 'error', '-nostdin', '-y', '-framerate', fpsArg(fps), '-f', 'h264', '-protocol_whitelist', 'file', '-i', `file:${raw}`, '-c', 'copy', '-bsf:v', `setts=ts=round(floor(N/2)/((${fpsArg(fps)})*TB))+4*mod(N\\,2)`, '-f', 'mp4', `file:${out}`];
}
