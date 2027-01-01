import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { readFrames } from './export/frames';
import { fpsArg } from '../core';
import type { HdrEncoder } from './export/hdrEncoder';
import { killLeftover, spawnTool } from './guardedSpawn';
import { toneMapFilters, toneMapGlobal, type ToneMapPath } from './tonemap';

/**
 * Reversed proxies: media elements cannot play backwards, so a reversed clip
 * plays a preview-quality copy of its source range rendered backwards, forwards.
 * Proxy frame j is source frame (out - 1 - j), at the project frame rate.
 *
 * An SDR file gives H.264. An HDR file's preview copy is SDR too, made by THE tone map
 * (tonemap.ts) like its forward preview copy, so a reversed HDR clip looks like the clip played
 * forwards; the export's copy ("master") is ten-bit and keeps the file's own colour tags.
 */

/** Seconds per chunk: the reverse filter holds a chunk in memory, so it stays small. */
const CHUNK_SECONDS = 10;
/** Proxy picture height (preview quality). */
const PROXY_HEIGHT = 540;
/** Longest source range we reverse (30 minutes), and the time limit for one proxy. */
export const MAX_REVERSE_SECONDS = 30 * 60;
const TIMEOUT_MS = 10 * 60_000;
/** More time per second of footage: a long 4K recording takes a slow computer longer than the base limit. */
const TIMEOUT_PER_SECOND_MS = 15_000;

export interface ReverseRequest {
  /** "master": full size and quality, for the export. Default: preview quality. */
  quality?: 'preview' | 'master';
  /** Real path of a granted media file. */
  path: string;
  /** File identity (size and modified time), so a changed file gets a new proxy. */
  stamp: string;
  in: number;
  out: number;
  fps: number;
  /**
   * Only these source frames, in play order (falling, none twice): the copy's frame k is frames[k].
   * A clip at 90x shows one frame in 90, so its copy is made from those, not from the whole range.
   */
  frames?: readonly number[];
  /** The file is HDR and this is the export's copy ("master"): ten-bit, and it stays HDR. */
  hdr?: { encoder: HdrEncoder } | null;
  /** The file is HDR and this is the preview's copy: SDR, made by THE tone map (tonemap.ts) like the forward copy. */
  toneMap?: { path: ToneMapPath; key: string } | null;
}

/** Cache file name for a request: same file, range and frame rate give the same proxy. */
export function reverseProxyName(r: ReverseRequest): string {
  // "exact": proxies made since frames are read at exact rates (older ones could be a frame late at 29.97).
  const hdr = r.quality !== 'master' && r.toneMap ? ['sdr', r.toneMap.key] : r.hdr ? ['hdr', r.quality === 'master' ? '10-bit' : r.hdr.encoder.name] : [];
  const key = JSON.stringify([r.path, r.stamp, r.in, r.out, r.fps, 'exact', ...(r.quality === 'master' ? ['master'] : []), ...hdr, ...(r.frames ? [{ frames: r.frames }] : [])]);
  return `reverse-${createHash('sha256').update(key).digest('hex').slice(0, 32)}.mp4`;
}

/** Two kept frames further apart than this (in seconds) are read on their own: seeking is faster than decoding what lies between. */
const SPARSE_GAP_SECONDS = 1;
/** So many chunks of a sparse copy are read at once (most of each is decoding up to the frame wanted). */
const SPARSE_AT_ONCE = 3;

/**
 * The chunks a sparse copy is made from: kept source frames in rising order, at most `size` together
 * (the reverse filter holds them in memory), split where the next one is far away.
 */
export function sparseChunks(frames: readonly number[], size: number, fps: number): number[][] {
  const out: number[][] = [];
  for (const f of [...frames].sort((x, y) => x - y)) {
    const last = out[out.length - 1];
    if (last && last.length < size && f - last[last.length - 1] <= SPARSE_GAP_SECONDS * fps) last.push(f);
    else out.push([f]);
  }
  return out;
}

/**
 * ffmpeg arguments for one reversed chunk: source frames [a, b) at `fps`, backwards, without sound.
 * With `only`, just those of them (rising), one after the other. `chip`: a Mac's video chip decodes.
 */
export function reverseChunkArgs(path: string, a: number, b: number, fps: number, outFile: string, master = false, hdr: { encoder: HdrEncoder } | null = null, toneMap: { path: ToneMapPath } | null = null, only: readonly number[] | null = null, chip = false): string[] {
  if (!isAbsolute(path) || !isAbsolute(outFile)) throw new Error('ffmpeg needs absolute paths.');
  // The same frames the preview shows and the export reads (export/frames.ts).
  const read = readFrames(a, b, fps);
  const gop = String(Math.max(1, Math.round(fps / 2)));
  // An HDR file's preview copy: small and SDR in one step (the tone map), then H.264 like any SDR file's.
  if (toneMap && !master) hdr = null;
  const sdr = toneMap && !master ? toneMapFilters(toneMap.path, { shortSide: PROXY_HEIGHT }) : null;
  // The picture's own colour tags stay on the frames, and ffmpeg writes them into the copy.
  const codec = !hdr
    ? ['-c:v', 'libx264', '-preset', master ? 'fast' : 'veryfast', '-crf', master ? '14' : '23', '-g', gop, '-pix_fmt', 'yuv420p']
    : master
      ? ['-c:v', 'libx264', '-preset', 'fast', '-crf', '14', '-g', gop, '-pix_fmt', 'yuv420p10le']
      : [...hdr.encoder.codec('high', Math.round((PROXY_HEIGHT * 16) / 9), PROXY_HEIGHT, fps), '-g', gop, '-tag:v', 'hvc1'];
  // Small first, then backwards: `reverse` holds every frame of the chunk in memory, and ten seconds
  // of 4K HDR at full size are 7 GB (the copy failed on such clips). The master copy keeps its size.
  const small = master ? [] : sdr ? [...sdr, 'format=yuv420p'] : [`scale=-2:'min(${PROXY_HEIGHT},ih)'`];
  const kept = only ? [`select='${only.map((f) => `eq(n\\,${f - a})`).join('+')}'`, `setpts='N/((${fpsArg(fps)})*TB)'`] : [];
  const filters = [...read.filters, ...kept, ...small, 'reverse', ...(!master && !sdr && hdr ? hdr.encoder.filters : [])];
  return [
    '-v', 'error',
    '-nostdin',
    '-y',
    ...(hdr && !master ? hdr.encoder.global : []),
    ...(sdr ? toneMapGlobal(toneMap!.path) : []),
    '-protocol_whitelist', 'file',
    '-format_whitelist', FORMAT_WHITELIST,
    ...(chip ? ['-hwaccel', 'videotoolbox'] : []),
    ...read.input,
    '-i', `file:${path}`,
    '-an', '-sn', '-dn',
    '-vf', filters.join(','),
    ...codec,
    '-r', fpsArg(fps),
    `file:${outFile}`,
  ];
}

/** Run ffmpeg; false on failure, timeout or cancel (the child is killed at once). */
function run(tool: string, args: string[], deadline: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawnTool(tool, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), Math.min(2_147_483_647, Math.max(1, deadline - Date.now())));
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(ok && !signal?.aborted);
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

let workCount = 0;

/**
 * Render (or reuse) the reversed proxy for a source range in `dir`. Returns its
 * path, or null if ffmpeg is missing, the range is too long, or it failed or
 * timed out. Chunks are reversed one by one and joined last-first.
 */
export async function makeReverseProxy(r: ReverseRequest, dir: string, chunkSeconds = CHUNK_SECONDS, signal?: AbortSignal, progress?: (share: number) => void): Promise<string | null> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg || !isAbsolute(r.path) || !(r.out > r.in) || !(r.fps > 0)) return null;
  if (r.frames && (!r.frames.length || r.frames.some((f, k) => !Number.isInteger(f) || f < r.in || f >= r.out || (k > 0 && f >= r.frames![k - 1])))) return null;
  if ((r.out - r.in) / r.fps > MAX_REVERSE_SECONDS) return null;
  mkdirSync(dir, { recursive: true });
  const target = join(dir, reverseProxyName(r));
  if (existsSync(target)) {
    // Mark it recently used, so the size cap removes older copies first.
    const now = new Date();
    try {
      utimesSync(target, now, now);
    } catch {
      // Not important.
    }
    return target;
  }
  // A folder of its own: a cancelled copy of the same clip may still be cleaning up when a new one starts.
  const work = `${target}.${(workCount += 1)}.parts`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const deadline = Date.now() + TIMEOUT_MS + ((r.out - r.in) / r.fps) * TIMEOUT_PER_SECOND_MS;
  try {
    const chunk = Math.max(1, Math.round(chunkSeconds * r.fps));
    const chunks: { a: number; b: number; only: number[] | null }[] = [];
    if (r.frames) for (const only of sparseChunks(r.frames, chunk, r.fps)) chunks.push({ a: only[0], b: only[only.length - 1] + 1, only });
    else for (let a = r.in; a < r.out; a += chunk) chunks.push({ a, b: Math.min(r.out, a + chunk), only: null });
    const parts = chunks.map((_, i) => join(work, `part-${String(i).padStart(5, '0')}.mp4`));
    // Chunks of single frames hold little memory, so a few are made at once; whole ranges one by one.
    const single = r.frames !== undefined && chunks.every((c) => c.only!.length === 1);
    const make = (i: number, chip: boolean) => {
      const { a, b, only } = chunks[i];
      return run(ffmpeg, reverseChunkArgs(r.path, a, b, r.fps, parts[i], r.quality === 'master', r.hdr ?? null, r.toneMap ?? null, only, chip), deadline, signal);
    };
    let next = 0;
    let made = 0;
    let ok = true;
    const worker = async () => {
      while (ok && next < chunks.length) {
        const i = next;
        next += 1;
        // (The chip can't decode every file: then the processor does.)
        if (!(process.platform === 'darwin' && single && (await make(i, true))) && !(await make(i, false))) ok = false;
        else progress?.((made += 1) / chunks.length);
      }
    };
    await Promise.all(Array.from({ length: single ? SPARSE_AT_ONCE : 1 }, worker));
    if (!ok) return null;
    // The last chunk, reversed, comes first.
    const list = join(work, 'list.txt');
    writeFileSync(list, parts.reverse().map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    const joined = join(work, 'joined.mp4');
    const joinedOk = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', `file:${list}`, '-c', 'copy', ...(r.hdr && r.quality !== 'master' ? ['-tag:v', 'hvc1'] : []), '-movflags', '+faststart', `file:${joined}`], deadline, signal);
    if (!joinedOk) return null;
    renameSync(joined, target);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Total size the preview's reversed copies may take; the least recently used are removed first. */
export const PROXY_CACHE_BYTES = 4 * 1024 ** 3;

/**
 * Keep the reversed-copy folder under `maxBytes`: delete the least recently
 * used copies (never those in `keep`). Unfinished work folders are removed too.
 */
export function pruneProxies(dir: string, keep: ReadonlySet<string>, maxBytes = PROXY_CACHE_BYTES, pattern = /^reverse-[0-9a-f]{32}\.mp4$/): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const files: { path: string; size: number; used: number }[] = [];
  for (const name of names) {
    const path = join(dir, name);
    if (!pattern.test(name)) continue;
    try {
      const st = statSync(path);
      files.push({ path, size: st.size, used: st.mtimeMs });
    } catch {
      // Gone already.
    }
  }
  let total = files.reduce((s, f) => s + f.size, 0);
  for (const f of files.sort((a, b) => a.used - b.used)) {
    if (total <= maxBytes) break;
    if (keep.has(f.path)) continue;
    rmSync(f.path, { force: true });
    total -= f.size;
  }
}

/**
 * A file Cutroom made in its own cache folder and may grant the preview: a regular file (never a
 * link someone put there) whose real path is inside the folder's real path.
 */
export function isOwnCacheFile(file: string, dir: string): boolean {
  try {
    if (!lstatSync(file).isFile()) return false;
    return dirname(realpathSync(file)) === realpathSync(dir);
  } catch {
    return false;
  }
}

/**
 * At startup: remove unfinished reversed and SDR preview copies left by a crash or a forced quit
 * (an SDR copy's ffmpeg still running is stopped first), and the full-size SDR copies Cutroom made
 * in earlier versions (`sdr-*`; the small ones made now are `preview-*`).
 */
export function cleanProxyLeftovers(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) if (name.endsWith('.part.pid')) killLeftover(join(dir, name), join(dir, name.slice(0, -'.pid'.length)));
  for (const name of names) if (name.endsWith('.parts') || name.endsWith('.part') || name.startsWith('sdr-')) rmSync(join(dir, name), { recursive: true, force: true });
}
