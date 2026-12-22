import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { spawnGuarded } from './guardedSpawn';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { MAX_THUMBS, THUMB_INTERVALS, thumbInterval } from '../shared/thumbs';

/**
 * Filmstrip thumbnails for timeline clips: small JPEG frames every `interval`
 * seconds of a file, made once by ffmpeg (through the app's ffmpeg queue) and
 * kept in the app's data folder, so a file is only decoded again for a new
 * spacing. The page picks the spacing from the zoom (shared/thumbs.ts), so
 * zooming in asks for a closer spacing once, and the old one shows meanwhile.
 */

/** Height of every thumbnail in pixels (sharp on a 2x screen at the default track height). */
export const THUMB_HEIGHT = 96;
/** Widest a thumbnail may be (a panorama is scaled down to fit, not made 4000 px wide). */
export const THUMB_MAX_WIDTH = 384;
/** Longest ffmpeg run for one filmstrip. */
const TIMEOUT_MS = 180_000;
/*
 * Measured: "-hwaccel auto" made these small-frame passes
 * 3 to 15 times slower on a 5-minute 1080p file and a 4K clip (copying decoded frames
 * back from the GPU costs more than it saves), so decoding stays in software, which
 * works the same on every system.
 */
/** Filmstrips kept on disk, by count and by total size (the oldest go first). */
const MAX_CACHED = 300;
export const MAX_CACHE_BYTES = 500 * 1024 * 1024;

/**
 * ffmpeg arguments: small JPEG frames of a local file, one per `interval` seconds of
 * timeline, with each frame's real time printed by showinfo (parsed by parseFrameTimes).
 * The grid never drifts: a frame is taken at the first picture in each cell
 * [k·interval, (k+1)·interval), so frame times stay on the grid whatever the frame rate,
 * and with key frames only (long spacings) they are the key frames' own times.
 */
export function thumbnailArgs(absPath: string, interval: number, outPattern: string, still: boolean, toneMap: { filters: readonly string[]; global: readonly string[] } | null = null): string[] {
  if (!isAbsolute(absPath)) throw new Error('ffmpeg needs an absolute path.');
  // At most THUMB_MAX_WIDTH wide (a very wide file gets a shorter frame), THUMB_HEIGHT tall.
  // (Before a tone map the size is even: zimg, the tone map where libplacebo cannot run, refuses a
  // 4:2:0 picture of odd width, and a 16:9 file's strip frame is 171 wide. Found on Linux with an
  // ffmpeg without libplacebo: HDR clips had no filmstrip there.)
  const scale = `scale=w=${THUMB_MAX_WIDTH}:h=${THUMB_HEIGHT}:force_original_aspect_ratio=decrease${toneMap?.filters.length ? ':force_divisible_by=2' : ''}:flags=bilinear`;
  const pick = `select='isnan(prev_selected_t)+gte(floor(t/${interval})\\,floor(prev_selected_t/${interval})+1)'`;
  // HDR footage: the small frames go through THE tone map (tonemap.ts), like the preview's copy and an SDR export.
  const tm = toneMap?.filters.length ? `,${toneMap.filters.join(',')}` : '';
  return [
    '-hide_banner',
    '-nostats',
    // showinfo writes each frame's time at the info level; nothing else is read from it.
    '-v', 'info',
    '-nostdin',
    ...(toneMap?.global ?? []),
    '-protocol_whitelist', 'file',
    '-format_whitelist', FORMAT_WHITELIST,
    // Wide spacings only need key frames: much faster on long files (their real times are kept).
    ...(!still && interval >= 4 ? ['-skip_frame', 'nokey'] : []),
    '-i', `file:${absPath}`,
    '-an', '-sn', '-dn',
    '-vf', still ? `showinfo,${scale}${tm}` : `${pick},showinfo,${scale}${tm}`,
    ...(still ? [] : ['-fps_mode', 'vfr']),
    '-frames:v', String(still ? 1 : MAX_THUMBS),
    '-q:v', '7',
    '-f', 'image2',
    outPattern,
  ];
}

/** Each frame's time in seconds, from showinfo's lines (in output order). */
export function parseFrameTimes(log: string): number[] {
  const out: number[] = [];
  for (const m of log.matchAll(/Parsed_showinfo[^\n]*?\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:(-?[\d.]+(?:e-?\d+)?)/g)) {
    const t = Number(m[1]);
    if (Number.isFinite(t)) out.push(t);
  }
  return out;
}

function cacheKey(realPath: string, stamp: string, interval: number, tone = ''): string {
  return createHash('sha256').update(`${realPath}|${stamp}|${interval}|${THUMB_HEIGHT}|${THUMB_MAX_WIDTH}|grid-times${tone ? `|${tone}` : ''}`).digest('hex').slice(0, 32);
}

/**
 * One spacing from a closer one, without decoding again: for each cell
 * [k·interval, (k+1)·interval) the first frame of the closer strip that falls in
 * it. Spacings are powers of two, so every cell is made of whole cells of the
 * closer strip, and this picks exactly the frame a direct run at `interval` would
 * (the first picture in the cell; key frames when the closer strip was key frames
 * only). Returns the indices kept.
 */
export function downsampleIndices(times: readonly number[], interval: number): number[] {
  const out: number[] = [];
  let lastCell = -Infinity;
  for (let i = 0; i < times.length; i += 1) {
    const cell = Math.floor(times[i] / interval + 1e-9);
    if (cell > lastCell) {
      out.push(i);
      lastCell = cell;
    }
  }
  return out;
}

/**
 * The spacing of the one full pass made per file: one frame a second (or wider
 * for files longer than MAX_THUMBS seconds), so every wider zoom is cut from it.
 */
export function baseInterval(durationSec: number): number {
  return thumbInterval(1, durationSec);
}

/** A filmstrip: the frames, and each frame's time in seconds from the start of the file. */
export interface Strip {
  frames: Uint8Array[];
  times: number[];
}

async function readStrip(dir: string): Promise<Strip | null> {
  try {
    await stat(join(dir, 'done'));
    const names = (await readdir(dir)).filter((n) => /^t\d+\.jpg$/.test(n)).sort();
    const times = JSON.parse(await readFile(join(dir, 'times.json'), 'utf8')) as unknown;
    if (!Array.isArray(times) || times.length !== names.length || !times.every((t) => typeof t === 'number' && Number.isFinite(t))) return null;
    const frames: Uint8Array[] = [];
    for (const n of names) frames.push(new Uint8Array(await readFile(join(dir, n))));
    return frames.length ? { frames, times: times as number[] } : null;
  } catch {
    return null;
  }
}

/** Total bytes of the files in one filmstrip folder. */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const n of await readdir(dir).catch(() => [] as string[])) total += (await stat(join(dir, n)).catch(() => null))?.size ?? 0;
  return total;
}

/**
 * Keep the cache under MAX_CACHED filmstrips and MAX_CACHE_BYTES in all,
 * removing the least recently used first (never the one just made).
 */
export async function pruneThumbnails(root: string, keep: string, limits = { count: MAX_CACHED, bytes: MAX_CACHE_BYTES }): Promise<void> {
  const names = (await readdir(root).catch(() => [] as string[])).filter((n) => !n.endsWith('.tmp'));
  const dated = await Promise.all(
    names.map(async (n) => ({ n, t: (await stat(join(root, n)).catch(() => null))?.mtimeMs ?? 0, bytes: await folderBytes(join(root, n)) })),
  );
  dated.sort((a, b) => a.t - b.t);
  let count = dated.length;
  let bytes = dated.reduce((s, d) => s + d.bytes, 0);
  for (const d of dated) {
    if (count <= limits.count && bytes <= limits.bytes) break;
    if (d.n === keep) continue;
    await rm(join(root, d.n), { recursive: true, force: true }).catch(() => undefined);
    count -= 1;
    bytes -= d.bytes;
  }
}

/**
 * The filmstrip of a file at a spacing: from the cache, or made now with
 * ffmpeg (from PATH). Null when it cannot be made (no ffmpeg, no picture,
 * stopped). `still` is for images: one frame, whatever the spacing.
 */
export async function makeThumbnails(
  opts: { realPath: string; stamp: string; interval: number; still: boolean; cacheDir: string; toneMap?: { key: string; filters: readonly string[]; global: readonly string[] } },
  signal?: AbortSignal,
): Promise<Strip | null> {
  const tone = opts.toneMap?.key ?? '';
  const key = cacheKey(opts.realPath, opts.stamp, opts.still ? 0 : opts.interval, tone);
  const dir = join(opts.cacheDir, key);
  const cached = await readStrip(dir);
  if (cached) {
    const now = new Date();
    await utimes(dir, now, now).catch(() => undefined); // used now: the least recently used go first
    return cached;
  }
  // A closer spacing of the same file already made (the one pass per file): cut this one from it.
  if (!opts.still) {
    for (const b of [...THUMB_INTERVALS].reverse()) {
      if (b >= opts.interval) continue;
      const closer = await readStrip(join(opts.cacheDir, cacheKey(opts.realPath, opts.stamp, b, tone)));
      if (!closer) continue;
      const keep = downsampleIndices(closer.times, opts.interval);
      const strip = { frames: keep.map((i) => closer.frames[i]), times: keep.map((i) => closer.times[i]) };
      await saveStrip(opts.cacheDir, key, strip).catch(() => undefined);
      return strip;
    }
  }
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg || !isAbsolute(opts.realPath) || signal?.aborted) return null;
  await mkdir(opts.cacheDir, { recursive: true });
  const tmp = join(opts.cacheDir, `.${key}.${randomBytes(4).toString('hex')}.tmp`);
  await mkdir(tmp, { recursive: true });
  let log = '';
  const ok = await new Promise<boolean>((resolve) => {
    // Under the watchdog: a filmstrip run dies with Cutroom, even when it is killed.
    const guarded = spawnGuarded(ffmpeg, thumbnailArgs(opts.realPath, opts.interval, join(tmp, 't%04d.jpg'), opts.still, opts.toneMap ?? null), '', { stderr: 'pipe' });
    const child = guarded.child as typeof guarded.child & { stderr: NodeJS.ReadableStream & { setEncoding(e: string): void } };
    // Only showinfo's lines are kept (a few hundred bytes per frame, at most MAX_THUMBS frames).
    let partial = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      if (partial.length > 65536) partial = '';
      for (const l of lines) if (l.includes('Parsed_showinfo') && l.includes('pts_time:')) log += l + '\n';
    });
    const timer = setTimeout(() => guarded.stop(), TIMEOUT_MS);
    const onAbort = () => guarded.stop();
    signal?.addEventListener('abort', onAbort);
    const done = (v: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(v && !signal?.aborted);
    };
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
  if (!ok) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    return null;
  }
  // Each frame's time, from the first frame (a file may start a little after 0).
  const raw = parseFrameTimes(log);
  const names = (await readdir(tmp).catch(() => [] as string[])).filter((n) => /^t\d+\.jpg$/.test(n));
  if (raw.length < names.length || names.length === 0) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    return null;
  }
  const times = raw.slice(0, names.length).map((t) => Math.max(0, t - raw[0]));
  await writeFile(join(tmp, 'times.json'), JSON.stringify(times));
  await writeFile(join(tmp, 'done'), '');
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await rename(tmp, dir).catch(() => undefined);
  await pruneThumbnails(opts.cacheDir, key);
  return (await readStrip(dir)) ?? (await readStrip(tmp));
}

/** Write a strip cut from another into the cache (frames t0001.jpg..., times.json, done). */
async function saveStrip(cacheDir: string, key: string, strip: Strip): Promise<void> {
  const tmp = join(cacheDir, `.${key}.${randomBytes(4).toString('hex')}.tmp`);
  await mkdir(tmp, { recursive: true });
  for (const [i, f] of strip.frames.entries()) await writeFile(join(tmp, `t${String(i + 1).padStart(4, '0')}.jpg`), f);
  await writeFile(join(tmp, 'times.json'), JSON.stringify(strip.times));
  await writeFile(join(tmp, 'done'), '');
  const dir = join(cacheDir, key);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await rename(tmp, dir);
  await pruneThumbnails(cacheDir, key);
}

/** Leftovers from a run that was stopped mid-way (unfinished folders). */
export async function cleanThumbnailLeftovers(cacheDir: string): Promise<void> {
  for (const n of await readdir(cacheDir).catch(() => [] as string[])) {
    if (n.endsWith('.tmp')) await rm(join(cacheDir, n), { recursive: true, force: true }).catch(() => undefined);
  }
}
