import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, sep } from 'node:path';
import { CommandError, type MediaItem, type MediaKind } from '../core';
import type { MediaOperation } from '../api/types';
import { FORMAT_WHITELIST, findTool } from '../main/ffprobe';
import { FfmpegStderr, ffmpegErrorText } from '../main/ffmpegError';
import { spawnTool } from '../main/guardedSpawn';
import { soundStreamOf } from '../main/soundStream';

/**
 * Media functions for agents: a FIXED list of ffmpeg operations. An agent
 * names the operation and gives a few checked numbers; the ffmpeg arguments are
 * built here, never taken from the agent. Each writes a new file into the
 * project's media folder (media/derived/), so the original stays for undo.
 */

export const MEDIA_OPERATIONS: readonly MediaOperation[] = ['color', 'denoise', 'stabilize', 'loudness', 'extractAudio', 'resize'];

/** Longest source an operation may process (ffmpeg time grows with it). */
export const MAX_DERIVE_SECONDS = 15 * 60;
/** Largest picture a derived file may have (4K). Bigger sources must be resized first. */
export const MAX_DERIVE_SIDE = 4096;
export const MAX_DERIVE_PIXELS = 3840 * 2160;
/** Largest single derived file (ffmpeg stops writing there). */
export const MAX_DERIVE_FILE_BYTES = 4 * 1024 ** 3;
/** Largest total size of a project's media/derived folder. */
export const MAX_DERIVED_FOLDER_BYTES = 20 * 1024 ** 3;

/**
 * Time budget per source second for each operation (they run as background
 * jobs, outside the script's time limit), at least a minute, at most an hour.
 */
export function deriveTimeoutMs(operation: string, durationSec: number): number {
  const perSec: Record<string, number> = { stabilize: 20_000, denoise: 10_000, color: 6_000, resize: 6_000, loudness: 4_000, extractAudio: 2_000 };
  return Math.min(60 * 60_000, Math.max(60_000, 60_000 + durationSec * (perSec[operation] ?? 6_000)));
}

export interface DerivePlan {
  args: string[];
  /** File extension of the result. */
  ext: 'mp4' | 'm4a' | 'png';
  kind: MediaKind;
}

function fail(message: string): never {
  throw new CommandError(message);
}

function num(params: Record<string, unknown>, key: string, lo: number, hi: number, dflt: number): number {
  const v = params[key];
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) fail(`${key} must be a number from ${lo} to ${hi}.`);
  return v;
}

function int(params: Record<string, unknown>, key: string, lo: number, hi: number): number {
  const v = params[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) fail(`${key} must be a whole number from ${lo} to ${hi}.`);
  return v;
}

function strength(params: Record<string, unknown>): 'light' | 'medium' | 'strong' {
  const v = params.strength ?? 'medium';
  if (v !== 'light' && v !== 'medium' && v !== 'strong') fail('strength must be "light", "medium" or "strong".');
  return v;
}

function onlyKeys(params: Record<string, unknown>, keys: string[], op: string): void {
  for (const k of Object.keys(params)) if (!keys.includes(k)) fail(`${op} takes ${keys.length ? keys.join(', ') : 'no parameters'}, not "${k.slice(0, 30)}".`);
}

const f = (v: number) => Number(v.toFixed(4)).toString();

const VIDEO_OUT = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
const AUDIO_OUT = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'];

/**
 * The ffmpeg arguments for one operation (input and output are absolute
 * paths). Throws CommandError for an unknown operation, bad parameters, or
 * media the operation does not fit.
 */
export function deriveArgs(media: Pick<MediaItem, 'kind' | 'probe'>, operation: unknown, rawParams: unknown, input: string, output: string, soundStream = 0): DerivePlan {
  if (!isAbsolute(input) || !isAbsolute(output)) throw new Error('ffmpeg needs absolute paths.');
  if (typeof operation !== 'string' || !(MEDIA_OPERATIONS as readonly string[]).includes(operation)) {
    fail(`Unknown media operation "${String(operation).slice(0, 30)}". Use one of: ${MEDIA_OPERATIONS.join(', ')}.`);
  }
  const params = (rawParams ?? {}) as Record<string, unknown>;
  if (typeof params !== 'object' || Array.isArray(params)) fail('params must be an object.');
  const isVideo = media.kind === 'video' && media.probe.hasVideo;
  const hasAudio = media.kind !== 'image' && media.probe.hasAudio;
  if (media.kind !== 'image' && media.probe.durationSec > MAX_DERIVE_SECONDS) fail(`Media operations take files up to ${MAX_DERIVE_SECONDS / 60} minutes.`);
  const big = (media.probe.width ?? 0) > MAX_DERIVE_SIDE || (media.probe.height ?? 0) > MAX_DERIVE_SIDE;
  if (big && operation !== 'resize') fail(`This file is larger than 4K. Resize it to 3840x2160 or smaller first (operation "resize"), then run ${String(operation)} on the result.`);
  // A still is one file: never read its name as a numbered pattern ("a%d.png").
  const still = media.kind === 'image' ? ['-pattern_type', 'none'] : [];
  const head = ['-v', 'error', '-nostdin', '-n', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, ...still, '-i', `file:${input}`, '-sn', '-dn', '-map_metadata', '-1', '-fs', String(MAX_DERIVE_FILE_BYTES)];
  const out = `file:${output}`;
  // The file's sound: its first stream that can be decoded (main/soundStream.ts), the first for most files.
  const sound = `0:a:${soundStream}`;
  switch (operation as MediaOperation) {
    case 'color': {
      onlyKeys(params, ['brightness', 'contrast', 'saturation', 'gamma'], 'color');
      if (!isVideo) fail('color works on video files (for images and quick looks use cutroom.setColor).');
      const eq = `eq=brightness=${f(num(params, 'brightness', -1, 1, 0))}:contrast=${f(num(params, 'contrast', 0, 3, 1))}:saturation=${f(num(params, 'saturation', 0, 3, 1))}:gamma=${f(num(params, 'gamma', 0.1, 10, 1))}`;
      return { ext: 'mp4', kind: 'video', args: [...head, '-map', '0:v:0', ...(hasAudio ? ['-map', `${sound}?`, '-c:a', 'copy'] : ['-an']), '-vf', eq, ...VIDEO_OUT, out] };
    }
    case 'denoise': {
      onlyKeys(params, ['strength'], 'denoise');
      const s = strength(params);
      const v = { light: 'hqdn3d=2:1.5:3:2.25', medium: 'hqdn3d=4:3:6:4.5', strong: 'hqdn3d=8:6:12:9' }[s];
      const a = { light: 'afftdn=nr=6', medium: 'afftdn=nr=12', strong: 'afftdn=nr=20' }[s];
      if (isVideo) return { ext: 'mp4', kind: 'video', args: [...head, '-map', '0:v:0', ...(hasAudio ? ['-map', `${sound}?`, '-af', a, ...AUDIO_OUT] : ['-an']), '-vf', v, ...VIDEO_OUT, out] };
      if (hasAudio) return { ext: 'm4a', kind: 'audio', args: [...head, '-vn', '-map', sound, '-af', a, ...AUDIO_OUT, out] };
      return fail('denoise works on video and audio files.');
    }
    case 'stabilize': {
      onlyKeys(params, ['strength'], 'stabilize');
      if (!isVideo) fail('stabilize works on video files.');
      const r = { light: 16, medium: 32, strong: 64 }[strength(params)];
      return { ext: 'mp4', kind: 'video', args: [...head, '-map', '0:v:0', ...(hasAudio ? ['-map', `${sound}?`, '-c:a', 'copy'] : ['-an']), '-vf', `deshake=rx=${r}:ry=${r}`, ...VIDEO_OUT, out] };
    }
    case 'loudness': {
      onlyKeys(params, ['target'], 'loudness');
      if (!hasAudio) fail('loudness needs a file with audio.');
      const af = `loudnorm=I=${f(num(params, 'target', -30, -5, -14))}:TP=-1.5:LRA=11`;
      if (isVideo) return { ext: 'mp4', kind: 'video', args: [...head, '-map', '0:v:0', '-map', sound, '-c:v', 'copy', '-af', af, ...AUDIO_OUT, '-movflags', '+faststart', out] };
      return { ext: 'm4a', kind: 'audio', args: [...head, '-vn', '-map', sound, '-af', af, ...AUDIO_OUT, out] };
    }
    case 'extractAudio': {
      onlyKeys(params, [], 'extractAudio');
      if (!hasAudio) fail('This file has no audio to extract.');
      return { ext: 'm4a', kind: 'audio', args: [...head, '-vn', '-map', sound, ...AUDIO_OUT, out] };
    }
    case 'resize': {
      onlyKeys(params, ['width', 'height'], 'resize');
      const w = int(params, 'width', 16, MAX_DERIVE_SIDE);
      const h = int(params, 'height', 16, MAX_DERIVE_SIDE);
      if (w * h > MAX_DERIVE_PIXELS) fail('A derived file may be at most 4K (3840x2160 pixels).');
      // -update 1: write exactly this one file (its name is never a pattern either).
      if (media.kind === 'image') return { ext: 'png', kind: 'image', args: [...head, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-f', 'image2', '-update', '1', '-c:v', 'png', out] };
      if (!isVideo) fail('resize works on video and image files.');
      if (w % 2 || h % 2) fail('Video sizes must be even numbers.');
      return { ext: 'mp4', kind: 'video', args: [...head, '-map', '0:v:0', ...(hasAudio ? ['-map', `${sound}?`, '-c:a', 'copy'] : ['-an']), '-vf', `scale=${w}:${h}`, ...VIDEO_OUT, out] };
    }
  }
  return fail('Unknown media operation.');
}

/** A safe base name for a derived file: letters, digits, dashes and underscores. */
export function derivedName(source: string, operation: string, ext: string): string {
  const base = basename(source, extname(source)).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'media';
  return `${base}-${operation}-${randomBytes(4).toString('hex')}.${ext}`;
}

/** Run ffmpeg with a hard deadline and an abort signal; resolves with an error text or null. */
export function runFfmpeg(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return Promise.resolve('ffmpeg was not found. Install ffmpeg to use media operations.');
  if (signal?.aborted) return Promise.resolve('Canceled.');
  return new Promise((resolve) => {
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const err = new FfmpegStderr();
    child.stderr.on('data', (d: Buffer) => err.add(d));
    const timer = setTimeout(() => child.kill('SIGKILL'), Math.min(2_147_483_647, timeoutMs));
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    const finish = (msg: string | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(signal?.aborted ? 'Canceled.' : msg);
    };
    child.on('error', (e) => finish(e.message));
    child.on('close', (code, sig) => finish(code === 0 ? null : sig === 'SIGKILL' ? 'The media operation took too long and was stopped.' : `ffmpeg failed: ${ffmpegErrorText(err.text(), 300) || `exit code ${code}`}`));
  });
}

/** Total size of the files directly in a folder (0 when it does not exist). */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) total += (await stat(join(dir, name)).catch(() => null))?.size ?? 0;
  return total;
}

/**
 * The project's media/derived folder, made if needed. Its real path must be
 * inside the project folder's real path, and neither media/ nor derived/ may
 * be a link (so a project cannot point new files somewhere else).
 */
export async function derivedFolder(projectDir: string): Promise<string> {
  const realProject = await realpath(projectDir);
  const media = join(realProject, 'media');
  const derived = join(media, 'derived');
  for (const dir of [media, derived]) {
    await mkdir(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`The project's ${dir === media ? 'media' : 'media/derived'} folder is a link or not a folder, so Cutroom will not write new files there.`);
  }
  const real = await realpath(derived);
  if (!real.startsWith(realProject + sep)) fail('The media/derived folder is outside the project folder.');
  return real;
}

/**
 * Derive a new file: plan, run (with a time budget that grows with the source
 * length; the caller runs this as a background job), and return its path.
 * Partial output is removed on failure or cancel.
 */
export async function deriveFile(media: MediaItem, operation: unknown, params: unknown, realInput: string, projectDir: string, signal?: AbortSignal): Promise<{ path: string; kind: MediaKind }> {
  // Plan first with a placeholder to check the request and learn the extension.
  const probePlan = deriveArgs(media, operation, params, realInput, join(projectDir, 'x'));
  const dir = await derivedFolder(projectDir);
  if ((await folderBytes(dir)) > MAX_DERIVED_FOLDER_BYTES) fail(`This project's media/derived folder is over ${MAX_DERIVED_FOLDER_BYTES / 1024 ** 3} GB. Remove files you no longer use before making more.`);
  const output = join(dir, derivedName(media.name, operation as string, probePlan.ext));
  const plan = deriveArgs(media, operation, params, realInput, output, media.kind !== 'image' && media.probe.hasAudio ? await soundStreamOf(realInput) : 0);
  const seconds = media.kind === 'image' ? 1 : media.probe.durationSec;
  const error = await runFfmpeg(plan.args, deriveTimeoutMs(operation as string, seconds), signal);
  if (error) {
    await rm(output, { force: true }).catch(() => undefined);
    throw new CommandError(error);
  }
  if (((await stat(output).catch(() => null))?.size ?? 0) >= MAX_DERIVE_FILE_BYTES) {
    await rm(output, { force: true }).catch(() => undefined);
    throw new CommandError('The result would be larger than 4 GB, so it was not kept.');
  }
  return { path: output, kind: plan.kind };
}
