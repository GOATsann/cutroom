import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { availableParallelism, freemem } from 'node:os';

/**
 * How many segments of an export render side by side on this computer.
 *
 * Measured on a 10-core laptop and a 32-thread desktop: libx264 already fills the cores of a small
 * computer (two at once gained 3 to 9% on 10 cores), and past four at once nothing more is gained
 * anywhere. A hardware encoder leaves the processor to the filter graphs, so a second segment pays
 * off from six cores. Every ffmpeg runs at low priority, so the editor stays usable meanwhile.
 */

/** Memory one segment's ffmpeg takes at most: measured 0.8 to 2.8 GB for an SDR segment. */
export const SEGMENT_BYTES = 1.5 * 1024 ** 3;
/** The same when a tone map of footage up to 1440p runs in the graph. */
export const TONEMAP_SEGMENT_BYTES = 3 * 1024 ** 3;
/** The same when a tone map of larger footage (4K) runs in the graph: measured 8.5 to 9 GB. */
export const TONEMAP_4K_SEGMENT_BYTES = 9 * 1024 ** 3;
/** Never more than this many at once. */
export const MAX_AT_ONCE = 4;

export interface AtOnceInput {
  /** Logical processors. */
  cores: number;
  /** Memory that can be used without swapping, in bytes. */
  freeBytes: number;
  /** A hardware encoder encodes the picture. */
  hardware: boolean;
  /** Most encodes this encoder runs side by side. */
  sessions: number;
  /** What one segment's ffmpeg takes, in bytes. */
  segmentBytes: number;
}

/** By processors alone. */
export function atOnceByCores(cores: number, hardware: boolean): number {
  if (hardware) return cores >= 24 ? 4 : cores >= 16 ? 3 : cores >= 6 ? 2 : 1;
  return cores >= 12 ? Math.min(MAX_AT_ONCE, Math.floor(cores / 6)) : 1;
}

/**
 * The rule: by processors, then no more than the encoder's sessions, then lowered until the
 * segments together fit in half of the free memory. At least one.
 */
export function segmentsAtOnce(o: AtOnceInput): number {
  let n = Math.min(MAX_AT_ONCE, atOnceByCores(o.cores, o.hardware), Math.max(1, Math.floor(o.sessions)));
  const room = Math.floor(o.freeBytes / 2 / Math.max(1, o.segmentBytes));
  n = Math.min(n, room);
  return Math.max(1, Number.isFinite(n) ? n : 1);
}

/**
 * Shortest piece a short timeline is cut into so that pieces can run side by side, in seconds.
 * Measured on 32 threads with 15 to 20 s timelines: four pieces of 5 s were 5 to 9% faster than
 * two of 10 s; shorter ones were not tried, because every piece decodes a second or two before
 * its first frame and starts its own ffmpeg.
 */
export const MIN_PIECE_SEC = 5;
/** Longest segment, in seconds (plan.ts cuts every timeline at least this often). */
export const MAX_PIECE_SEC = 20;

/**
 * The longest segment, in seconds, for a timeline of `totalSec` that renders `atOnce` segments side
 * by side: short enough that there is a piece for each, never under MIN_PIECE_SEC, never over
 * MAX_PIECE_SEC.
 *
 * `toneMapped`: a tone map runs in the segments' graphs. It follows the brightness of the frames
 * before (tonemap.ts), so a segment that starts elsewhere shows its first frames a little
 * differently. Such an export keeps the cuts of an export that runs one segment after another, and
 * is the same picture; its segments still run side by side.
 */
export function pieceSeconds(totalSec: number, atOnce: number, toneMapped = false): number {
  if (atOnce <= 1 || toneMapped) return MAX_PIECE_SEC;
  return Math.max(MIN_PIECE_SEC, Math.min(MAX_PIECE_SEC, Math.ceil(totalSec / atOnce)));
}

/** "Pages free: 123." lines of vm_stat, in pages. */
export function vmStatFreeBytes(text: string): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  if (!page) return null;
  const pages = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1] ?? 0);
  // What macOS gives back without swapping: free, inactive, speculative and purgeable pages.
  const n = pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable');
  return n > 0 ? n * page : null;
}

/** "MemAvailable: 123 kB" of /proc/meminfo, in bytes. */
export function memAvailableBytes(text: string): number | null {
  const kb = Number(/^MemAvailable:\s+(\d+)\s+kB/m.exec(text)?.[1]);
  return kb > 0 ? kb * 1024 : null;
}

/**
 * Memory this computer can give without swapping. Node's freemem() counts only pages nothing has
 * touched, which on macOS and Linux is a small part of what is really available (the file cache
 * is given back on demand), so those two are asked directly; anything else, or a failed read, is
 * freemem().
 */
export async function availableMemory(platform: NodeJS.Platform = process.platform): Promise<number> {
  try {
    if (platform === 'linux') return memAvailableBytes(await readFile('/proc/meminfo', 'utf8')) ?? freemem();
    if (platform === 'darwin') {
      const text = await new Promise<string>((resolve) => execFile('/usr/bin/vm_stat', [], { timeout: 5000 }, (err, out) => resolve(err ? '' : String(out))));
      return vmStatFreeBytes(text) ?? freemem();
    }
  } catch {
    // Not readable here.
  }
  return freemem();
}

/** This computer's numbers for the rule. */
export async function machineLoad(): Promise<{ cores: number; freeBytes: number }> {
  return { cores: availableParallelism(), freeBytes: await availableMemory() };
}
