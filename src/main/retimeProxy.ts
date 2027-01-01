import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fpsArg, framesToSeconds, type Clip } from '../core';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { readFrames } from './export/frames';
import { curvePicture, curveSound } from './export/curve';
import { atempoChain } from './export/plan';
import { filterGraphFlagSync } from './export/target';
import { spawnTool } from './guardedSpawn';
import { namedSoundStream } from './soundStream';
import { toneMapFilters, toneMapGlobal, type ToneMapPath } from './tonemap';
import type { RetimeTiming } from '../shared/retime';

/**
 * Sped-up preview copies (src/shared/retime.ts says which clips get one). Copy frame j is
 * the clip's j-th frame, read by the same per-frame lookup the export uses (export/curve.ts) from
 * the core's time map, so the copy shows exactly the frames the export shows; its sound is stretched
 * the same way too (steps along a speed curve, or one atempo chain). Preview quality (540p H.264),
 * never part of the project, kept in the proxy folder under its size cap with the reversed copies.
 */

const PROXY_HEIGHT = 540;
/** Longest source a copy reads (2 hours: a 30x time-lapse of a long build), and the time limit for one copy. */
export const MAX_RETIME_SOURCE_SECONDS = 2 * 60 * 60;
const TIMEOUT_MS = 20 * 60_000;
const SAMPLE_RATE = 48000;

export interface RetimeRequest {
  /** Real path of a granted media file. */
  path: string;
  /** File identity (size and modified time), so a changed file gets a new copy. */
  stamp: string;
  timing: RetimeTiming;
  fps: number;
  /** The copy carries the clip's sound. */
  sound: boolean;
  /** Audio kit: the sound comes from this Enhance voice copy of the file (same times), not the file itself. */
  soundPath?: string;
  /** The copy carries the picture (default). False: a sound-only copy of an audio clip (separate audio, music). */
  picture?: boolean;
  /** The file is HDR: the copy is SDR, made by THE tone map (tonemap.ts) like its other preview copies. */
  toneMap?: { path: ToneMapPath; key: string } | null;
  /** The picture's short side at most this many pixels (a template's example), in place of the preview height. */
  shortSide?: number;
}

/** Cache file name for a request. */
export function retimeProxyName(r: RetimeRequest): string {
  const key = JSON.stringify([r.path, r.stamp, r.timing, r.fps, r.sound, r.toneMap?.key ?? null, 'v1', ...(r.picture === false ? ['sound-only'] : []), ...(r.soundPath ? [r.soundPath] : []), ...(r.shortSide ? [`short-${r.shortSide}`] : [])]);
  return `retime-${createHash('sha256').update(key).digest('hex').slice(0, 32)}.mp4`;
}

/** The clip a timing describes (at the start of the timeline), for the core's time map. */
function timingClip(t: RetimeTiming): Clip {
  const c: Clip = { id: 'c', trackId: 't', mediaId: 'm', start: 0, in: t.in, out: t.out, length: t.length, editedBy: { kind: 'user', name: 'You' } };
  if (t.curve) c.curve = t.curve;
  else if (t.speed !== undefined) c.speed = t.speed;
  return c;
}

/** The filter graph and inputs of a copy. `soundStream`: the file's sound stream, for a file with two or more (soundStream.ts). */
export function retimeGraph(r: RetimeRequest, soundStream?: number): { inputs: string[]; graph: string; maps: string[] } {
  const clip = timingClip(r.timing);
  const len = r.timing.length;
  const FR = fpsArg(r.fps);
  const lines: string[] = [];
  const inputs: string[] = [];
  const maps: string[] = [];
  if (r.picture !== false) {
    // Only the source frames the clip uses are read (readFrames seeks to them, frame-exact).
    const pic = curvePicture(clip, 0, len, FR);
    const read = readFrames(r.timing.in + pic.from, r.timing.in + pic.to, r.fps);
    const size = r.toneMap ? toneMapFilters(r.toneMap.path, { shortSide: r.shortSide ?? PROXY_HEIGHT }) : [r.shortSide ? `scale=w='if(gte(iw,ih),-2,min(${r.shortSide},iw))':h='if(gte(iw,ih),min(${r.shortSide},ih),-2)'` : `scale=-2:'min(${PROXY_HEIGHT},ih)'`];
    lines.push(`[0:v]${[...read.filters, ...pic.filters, `tpad=stop_mode=clone:stop=${len}`, `trim=end_frame=${len}`, `setpts=N/((${FR})*TB)`, ...size, 'format=yuv420p'].join(',')}[v]`);
    inputs.push(...read.input, '-i', `file:${r.path}`);
    maps.push('-map', '[v]');
  }
  const ai = r.picture !== false ? 1 : 0;
  // (An Enhance voice copy holds one stream.)
  const sound = `${ai}:a${soundStream !== undefined && !r.soundPath ? `:${soundStream}` : ''}`;
  if (r.sound) {
    let n = 0;
    const label = (p: string) => `${p}${(n += 1)}`;
    const total = Math.round(framesToSeconds(len, r.fps) * SAMPLE_RATE);
    const fmt = `aformat=sample_fmts=fltp:sample_rates=${SAMPLE_RATE}:channel_layouts=stereo`;
    // (An Enhance voice copy has the file's times, so it is cut the same way.)
    const soundFile = r.soundPath ?? r.path;
    if (r.timing.curve) {
      const s = curveSound(clip, 0, len, r.fps, SAMPLE_RATE, 'ci', 'co', label);
      const from = framesToSeconds(r.timing.in, r.fps) + s.srcFrom;
      const seek = Math.max(0, from - 1);
      inputs.push('-ss', String(seek), '-t', String(s.srcTo - s.srcFrom + 2), '-i', `file:${soundFile}`);
      lines.push(`[${sound}]atrim=start=${from - seek}:duration=${s.srcTo - s.srcFrom},asetpts=PTS-STARTPTS,${fmt}[ci]`, ...s.lines, `[co]apad,atrim=end_sample=${total}[a]`);
    } else {
      const from = framesToSeconds(r.timing.in, r.fps);
      const dur = framesToSeconds(r.timing.out - r.timing.in, r.fps);
      const seek = Math.max(0, from - 1);
      inputs.push('-ss', String(seek), '-t', String(dur + 2), '-i', `file:${soundFile}`);
      lines.push(`[${sound}]atrim=start=${from - seek}:duration=${dur},asetpts=PTS-STARTPTS,${fmt},${atempoChain((r.timing.out - r.timing.in) / len)},apad,atrim=end_sample=${total}[a]`);
    }
    maps.push('-map', '[a]');
  }
  return { inputs, graph: lines.join(';\n'), maps };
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
 * Render (or reuse) the sped-up copy for a request in `dir`. Returns its path, or null when ffmpeg is
 * missing, the source is too long, or it failed, timed out or was cancelled (the clip then plays the
 * original file, its rate following the speed).
 */
export async function makeRetimeProxy(r: RetimeRequest, dir: string, signal?: AbortSignal): Promise<string | null> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg || !isAbsolute(r.path) || !(r.fps > 0) || (r.picture === false && !r.sound)) return null;
  if ((r.timing.out - r.timing.in) / r.fps > MAX_RETIME_SOURCE_SECONDS) return null;
  mkdirSync(dir, { recursive: true });
  const target = join(dir, retimeProxyName(r));
  if (existsSync(target)) {
    const now = new Date();
    try {
      utimesSync(target, now, now);
    } catch {
      // Not important.
    }
    return target;
  }
  // (A folder of its own, as in reverseProxy.ts.)
  const work = `${target}.${(workCount += 1)}.parts`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const { inputs, graph, maps } = retimeGraph(r, r.sound && !r.soundPath ? await namedSoundStream(r.path, r.stamp) : undefined);
    const graphFile = join(work, 'graph.txt');
    writeFileSync(graphFile, graph);
    const out = join(work, 'copy.mp4');
    const gop = String(Math.max(1, Math.round(r.fps / 2)));
    const args = [
      '-v', 'error',
      '-nostdin',
      '-y',
      ...(r.toneMap ? toneMapGlobal(r.toneMap.path) : []),
      '-protocol_whitelist', 'file',
      '-format_whitelist', FORMAT_WHITELIST,
      ...inputs,
      filterGraphFlagSync(ffmpeg), graphFile,
      ...maps,
      ...(r.picture !== false ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-g', gop, '-pix_fmt', 'yuv420p', '-r', fpsArg(r.fps)] : ['-vn']),
      ...(r.sound ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
      '-sn', '-dn',
      '-movflags', '+faststart',
      `file:${out}`,
    ];
    if (!(await run(ffmpeg, args, Date.now() + TIMEOUT_MS, signal))) return null;
    renameSync(out, target);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
