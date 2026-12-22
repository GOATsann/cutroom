import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { FORMAT_WHITELIST, findTool } from '../ffprobe';
import { spawnTool } from '../guardedSpawn';

/**
 * Only the used part of a source file goes to a render machine: a stream-copied segment (no
 * new encode) from the key frame at or before the start, a little past the end, in the source's own
 * kind of container, its time stamps kept as they were (-copyts: every stream keeps its own offset, so
 * one constant holds for picture and sound), so the segment's own file time is the source's minus `shiftSec`; Cutroom measures that constant on the first key frame (the
 * same packet in both files, matched by size) and the machine seeks to `time - shiftSec` while the
 * frame picker keeps counting frames by the source's times (export/frames.ts readFrames). Frame for
 * frame the same pictures as the whole file (tests/core/r4-render.test.ts checks frame numbers).
 * Containers other than MP4/MOV/Matroska, or a segment whose shift can't be measured: the whole file.
 */

export interface Segment {
  file: string;
  /** Source file time = segment file time + shiftSec. */
  shiftSec: number;
  bytes: number;
}

interface Packet {
  pts: number;
  size: number;
  key: boolean;
}

function probe(path: string, args: string[]): Promise<string | null> {
  const ffprobe = findTool('ffprobe');
  if (!ffprobe) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, ...args, `file:${path}`], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : String(out)));
  });
}

async function startTime(path: string): Promise<number | null> {
  const out = await probe(path, ['-show_entries', 'format=start_time', '-of', 'csv=p=0']);
  const v = Number(out?.trim());
  return out !== null && Number.isFinite(v) ? v : out?.trim() === 'N/A' ? 0 : null;
}

/** The first video packets (decode order) of a file, or of a window of it. */
async function packets(path: string, interval?: string): Promise<Packet[]> {
  const out = await probe(path, ['-select_streams', 'v:0', ...(interval ? ['-read_intervals', interval] : ['-read_intervals', '%+#8']), '-show_entries', 'packet=pts_time,size,flags', '-of', 'csv=p=0']);
  return (out ?? '')
    .split('\n')
    .map((l) => l.trim().split(','))
    .filter((f) => f.length >= 3 && f[0] !== 'N/A')
    .map(([pts, size, flags]) => ({ pts: Number(pts), size: Number(size), key: flags.startsWith('K') }))
    .filter((p) => Number.isFinite(p.pts) && Number.isFinite(p.size));
}

/** The largest file time scale asked for (ticks per second); past it the muxer's own default stays. */
const MAX_TIMESCALE = 10_000_000;

/**
 * MP4 and MOV store where each track starts in the file's own time scale, 1/1000 s unless told
 * otherwise, and an ffmpeg before 7 rounds a track's start to it: the segment's sound then sits up
 * to a millisecond off the source's. With a scale that every picture and sound stream's own time
 * base divides (48000 for 48 kHz sound, say) each start is stored exactly, by any ffmpeg. Null:
 * nothing to ask for (the default is kept).
 */
async function movieTimescale(src: string): Promise<number | null> {
  const out = await probe(src, ['-show_entries', 'stream=codec_type,time_base', '-of', 'csv=p=0']);
  const gcd = (x: number, y: number): number => (y === 0 ? x : gcd(y, x % y));
  const bases = (out ?? '')
    .split('\n')
    .map((line) => /^(video|audio),1\/(\d+)$/.exec(line.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    // Sound first: it is the sound that has to be exact to the sample.
    .sort((x, y) => Number(y[1] === 'audio') - Number(x[1] === 'audio'));
  // Never coarser than the default.
  let scale = 1000;
  for (const m of bases) {
    const den = Number(m[2]);
    if (!Number.isSafeInteger(den) || den < 1) continue;
    const next = (scale / gcd(scale, den)) * den;
    // Too fine to ask for: the streams before this one keep theirs.
    if (next > MAX_TIMESCALE) continue;
    scale = next;
  }
  return scale > 1000 ? scale : null;
}

const FORMATS: Record<string, string> = { '.mp4': 'mov', '.m4v': 'mov', '.mov': 'mov', '.mkv': 'matroska', '.webm': 'matroska' };

/** The segment of `src` covering source file times [fromSec, toSec], written to `out` (its extension is the source's). Null: send the whole file. */
export async function cutSegment(src: string, fromSec: number, toSec: number, out: string, signal: AbortSignal): Promise<Segment | null> {
  const format = FORMATS[extname(src).toLowerCase()];
  const ffmpeg = findTool('ffmpeg');
  if (!format || !ffmpeg || !(toSec > fromSec)) return null;
  const a = Math.max(0, Math.floor(fromSec) - 1);
  const scale = format === 'mov' ? await movieTimescale(src) : null;
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawnTool(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-ss', String(a), '-t', (toSec - a + 2).toFixed(6), '-i', `file:${src}`, '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-copytb', '1', '-copyts', '-dn', '-sn', ...(scale ? ['-movie_timescale', String(scale)] : []), '-f', format, `file:${out}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.resume();
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      signal.removeEventListener('abort', kill);
      resolve(code === 0);
    });
  });
  if (!ok || signal.aborted) return null;
  const [s0, o0] = [await startTime(out), await startTime(src)];
  if (s0 === null || o0 === null) return null;
  // The segment's first key frame, found in the source by the sizes of the packets from it on.
  const seg = await packets(out);
  const k = seg.findIndex((p) => p.key);
  if (k < 0) return null;
  const sig = seg.slice(k, k + 4).map((p) => p.size);
  const near = await packets(src, `${Math.max(0, a - 10)}%${a + 2 + o0}`);
  for (let i = 0; i + sig.length <= near.length; i += 1) {
    if (!near[i].key || sig.some((size, j) => near[i + j].size !== size)) continue;
    const shift = near[i].pts - o0 - (seg[k].pts - s0);
    return { file: out, shiftSec: Math.round(shift * 1e6) / 1e6, bytes: (await stat(out)).size };
  }
  return null;
}
