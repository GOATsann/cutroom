import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fpsArg } from '../../core/time';
import { MATTE_MODEL_ID, MATTE_PIPELINE, MatteSmoother, modelSize, previewSize, type Size } from '../../core/matte';
import type { CutoutFiles, CutoutPageJob } from '../../shared/cutout';
import { MasterEncoder } from '../animation/master';
import { matteScale } from '../export/effectsPlan';
import { readFrames } from '../export/frames';
import { filterGraphFlagSync } from '../export/target';
import { FORMAT_WHITELIST } from '../ffprobe';
import { spawnTool } from '../guardedSpawn';
import { toneMapFilters, toneMapGlobal, type ToneMapPath } from '../tonemap';

/**
 * Remove background's job: a clip's frames cut out by the model, as two files in Cutroom's
 * data folder (src/shared/cutout.ts says what each is for). It runs in a utility process of its own
 * (src/main/cutout/utility.ts), never in Cutroom's main process. For a video, on frames [from, to) of
 * the file at the project rate, read by readFrames (the export's frame picker):
 *
 *   1. ffmpeg reads each frame at the model's size (core/matte.ts modelSize) as RGB; the locked page
 *      runs the model on it; the job smooths the mattes (MatteSmoother: MODNet's one-frame delay, an
 *      EMA with a motion guard, edge feathering) and writes them, lossless, as the MATTE (FFV1, grey,
 *      the model's size). Frames an earlier cut-out of the same file already holds (`reuse`) are copied
 *      from its matte instead: only new frames go through the model.
 *   2. ffmpeg reads the frames again at the preview's size with the matte scaled to it (bilinear) as
 *      their alpha, and hands them to the page, which encodes the PREVIEW COPY (VP9 with alpha, WebM)
 *      and streams it back in chunks, written straight to the file (never one big message).
 *   3. The export reads the matte scaled to the footage's size (bilinear, as in step 2) and multiplies
 *      the footage's alpha with it (src/main/export/plan.ts). The footage is never encoded again.
 *
 * A still is one picture: the model's matte (a grey PNG) and a PNG with alpha for the preview.
 * HDR files are read through THE tone map for the model and the preview copy. Files are written into
 * a work folder first and moved into place when both are made; a cancel or a failure leaves nothing.
 */

export interface CutoutRequest {
  /** Real path of a granted video or image file. */
  path: string;
  /** File identity (size and modified time), so a changed file gets a new cut-out. */
  stamp: string;
  /** Source frames [from, to) at the project rate `fps` (a still: 0 and 1). */
  from: number;
  to: number;
  fps: number;
  /** The file's picture size (as decoded, after its rotation). */
  width: number;
  height: number;
  /** How its Y'CbCr is read as RGB (src/shared/colorMatrix.ts); BT.709 limited after a tone map. */
  color: { matrix: string; range: 'tv' | 'pc' };
  /** An HDR file: read through THE tone map. */
  toneMap?: { path: ToneMapPath; key: string } | null;
  /** A still image (its codec picks how ffmpeg reads it: a GIF shows its first frame). */
  still?: { codec?: string };
  /** `path` is a segment of the file whose times are the file's minus this (render machines). */
  shiftSec?: number;
}

/** The two files' common name: the file, its identity, the frames, the rate, the tone map, the model and the steps. */
export function cutoutName(r: CutoutRequest): string {
  const key = JSON.stringify([r.path, r.stamp, r.from, r.to, r.fps, r.width, r.height, r.color, r.toneMap?.key ?? null, r.still ? 'still' : 'video', MATTE_MODEL_ID, MATTE_PIPELINE]);
  return `cutout-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

export const CUTOUT_FILE = /^cutout-[0-9a-f]{32}(\.webm|\.mkv|\.png|-matte\.png)$/;

/** The files of a request in `dir`, made or not. */
export function cutoutFiles(r: CutoutRequest, dir: string): CutoutFiles {
  const name = cutoutName(r);
  return r.still ? { preview: join(dir, `${name}.png`), matte: join(dir, `${name}-matte.png`) } : { preview: join(dir, `${name}.webm`), matte: join(dir, `${name}.mkv`) };
}

/** The page and its model, as the job sees them (the locked window over a MessagePort, or a stand-in in tests). */
export interface CutoutPage {
  /** How many threads the model runs on, and on what (for the record). */
  threads: number;
  backend: 'webgpu' | 'wasm';
  /** The model's matte (model size, 8 bits) of one RGB picture (model size). */
  matte(rgb: Uint8Array): Promise<Uint8Array>;
  /** One preview frame (RGBA, preview size, straight alpha), encoded into the WebM. */
  encode(rgba: Uint8Array): Promise<void>;
  /** The WebM is finished and written to the file `open` was given; resolves with its size. */
  finish(): Promise<number>;
  /** Always called at the end: the page goes. */
  close(): Promise<void>;
}

export interface CutoutEngine {
  /** Start the page for a job; the preview copy it encodes is written to `webm` as it streams. */
  open(job: CutoutPageJob, signal: AbortSignal, webm: string): Promise<CutoutPage>;
}

export class CutoutError extends Error {}

/** The largest preview copy accepted: an eighth of the raw pixels (VP9 makes far less), at most 8 GB. */
export function maxPreviewBytes(job: Pick<CutoutPageJob, 'frames' | 'previewWidth' | 'previewHeight'>): number {
  return Math.min(8 * 1024 ** 3, Math.max(1024 * 1024, (job.frames * job.previewWidth * job.previewHeight * 4) / 8));
}

/** ffmpeg's input options and filters for frames [from, to) of the file at `size`, as `pixFmt` (exactly to - from frames). */
export function sourceRead(r: CutoutRequest, size: Size, pixFmt: string, flags = 'bicubic', from = r.from, to = r.to): { input: string[]; filters: string[] } {
  const n = to - from;
  const read = readFrames(from, to, r.fps, r.shiftSec ?? 0);
  const FR = fpsArg(r.fps);
  const color = r.toneMap ? { matrix: 'bt709', range: 'tv' } : r.color;
  return {
    input: [...read.input, '-i', `file:${r.path}`],
    filters: [
      ...read.filters,
      // (A file that ends early holds its last frame: always exactly n frames.)
      `tpad=stop_mode=clone:stop=${n}`,
      `trim=end_frame=${n}`,
      `setpts=N/((${FR})*TB)`,
      ...(r.toneMap ? toneMapFilters(r.toneMap.path) : []),
      `scale=${size.width}:${size.height}:in_color_matrix=${color.matrix}:in_range=${color.range}:flags=${flags}`,
      'setsar=1',
      `format=${pixFmt}`,
    ],
  };
}

const head = (r: CutoutRequest) => ['-v', 'error', '-nostdin', ...(r.toneMap ? toneMapGlobal(r.toneMap.path) : []), '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST];

/** Step 1's reader: the model's RGB pictures of frames [from, to) on stdout. */
export function modelReadArgs(r: CutoutRequest, model: Size, from = r.from, to = r.to): string[] {
  const s = sourceRead(r, model, 'rgb24', 'bilinear', from, to);
  return [...head(r), ...s.input, '-vf', s.filters.join(','), '-an', '-sn', '-dn', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'];
}

/** Frames [a, b) of an earlier matte (its own frame numbers), grey, on stdout. */
export function matteReadArgs(matte: string, a: number, b: number): string[] {
  return ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', 'matroska', '-i', `file:${matte}`, '-vf', `trim=start_frame=${a}:end_frame=${b},setpts=PTS-STARTPTS,format=gray`, '-an', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'];
}

/** Step 1's writer: the smoothed mattes, lossless (FFV1 in Matroska, grey, every frame a key frame). */
export function matteWriteArgs(model: Size, fps: number, out: string): string[] {
  return ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${model.width}x${model.height}`, '-framerate', fpsArg(fps), '-i', 'pipe:0', '-c:v', 'ffv1', '-level', '3', '-g', '1', '-pix_fmt', 'gray', '-an', '-f', 'matroska', `file:${out}`];
}

/** Step 2's reader: the preview frames with the matte as their alpha, RGBA on stdout. */
export function previewReadArgs(r: CutoutRequest, preview: Size, matte: string): { args: string[]; graph: string } {
  const s = sourceRead(r, preview, 'gbrap');
  const n = r.to - r.from;
  const FR = fpsArg(r.fps);
  const graph = [`[0:v]${s.filters.join(',')}[c]`, `[1:v]setpts=N/((${FR})*TB),trim=end_frame=${n},${matteScale(preview).join(',')}[a]`, '[c][a]alphamerge,format=rgba[v]'].join(';');
  return { args: [...head(r), ...s.input, '-i', `file:${matte}`], graph };
}

/** A still's input options (a GIF shows its first frame, as in the export). */
function stillIn(r: CutoutRequest): string[] {
  const gif = r.still?.codec === 'gif' || /\.gif$/i.test(r.path);
  return [...(gif ? ['-f', 'gif'] : ['-f', 'image2', '-pattern_type', 'none']), '-i', `file:${r.path}`];
}

/** Exactly `size` bytes at a time from a stream (a raw video pipe), until it ends. */
export async function* rawFrames(stream: Readable, size: number): AsyncGenerator<Uint8Array> {
  let parts: Buffer[] = [];
  let have = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    parts.push(chunk);
    have += chunk.length;
    if (have < size) continue;
    const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
    let at = 0;
    // (Views into the chunk, no copies; the caller uses each frame before asking for the next.)
    while (have - at >= size) {
      yield all.subarray(at, at + size);
      at += size;
    }
    parts = at < have ? [all.subarray(at)] : [];
    have -= at;
  }
}

/** Run a reader (ffmpeg writing raw frames to stdout), feeding each frame to `each`. Rejects on failure or cancel. */
async function readEach(ffmpeg: string, args: string[], frameBytes: number, expect: number, signal: AbortSignal, each: (f: Uint8Array, i: number) => Promise<void>): Promise<void> {
  if (signal.aborted) throw new CutoutError('Cancelled.');
  if (expect <= 0) return;
  const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d: Buffer) => {
    if (err.length < 2000) err += d.toString();
  });
  const closed = new Promise<number>((resolve) => {
    child.on('error', () => resolve(-1));
    child.on('close', (code) => resolve(code ?? -1));
  });
  const onAbort = () => child.kill('SIGKILL');
  signal.addEventListener('abort', onAbort);
  let i = 0;
  try {
    for await (const f of rawFrames(child.stdout, frameBytes)) {
      if (signal.aborted || i >= expect) break;
      await each(f, i);
      i += 1;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (i < expect || signal.aborted) child.kill('SIGKILL');
  }
  const code = await closed;
  if (signal.aborted) throw new CutoutError('Cancelled.');
  if (i < expect) throw new CutoutError(`The clip's frames could not be read (${err.trim().slice(0, 200) || `ffmpeg exited with ${code}`}).`);
}

/** Run ffmpeg to the end (a still's PNGs). */
async function runTool(ffmpeg: string, args: string[], signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new CutoutError('Cancelled.');
  const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d: Buffer) => {
    if (err.length < 2000) err += d.toString();
  });
  const onAbort = () => child.kill('SIGKILL');
  signal.addEventListener('abort', onAbort);
  const code = await new Promise<number>((resolve) => {
    child.on('error', () => resolve(-1));
    child.on('close', (c) => resolve(c ?? -1));
  });
  signal.removeEventListener('abort', onAbort);
  if (signal.aborted) throw new CutoutError('Cancelled.');
  if (code !== 0) throw new CutoutError(`The picture could not be read (${err.trim().slice(0, 200) || `ffmpeg exited with ${code}`}).`);
}

export interface CutoutRun {
  ffmpeg: string;
  engine: CutoutEngine;
  signal: AbortSignal;
  /** 0 to 1. */
  progress?(done: number): void;
  /** Threads the page may use. */
  threads?: number;
  /** A folder of Cutroom's own for the encoder to run in. */
  cwd?: string;
  /** A made matte of the same file (identity, size, rate) holding some of these frames: copied, not made again. */
  reuse?: { matte: string; from: number; to: number } | null;
}

/** The files of a request in `dir` when both are made (null otherwise); their times are touched (the cache keeps them longest). */
export function madeCutout(r: CutoutRequest, dir: string): CutoutFiles | null {
  const files = cutoutFiles(r, dir);
  if (!existsSync(files.preview) || !existsSync(files.matte)) return null;
  const now = new Date();
  try {
    utimesSync(files.preview, now, now);
    utimesSync(files.matte, now, now);
  } catch {
    // Not important.
  }
  return files;
}

/** The parts of [from, to) to run through the model, and the part copied from `reuse` (if any). */
export function cutoutPlan(from: number, to: number, reuse?: { from: number; to: number } | null): { model: [number, number][]; copy: [number, number] | null } {
  const a = reuse ? Math.max(from, reuse.from) : 0;
  const b = reuse ? Math.min(to, reuse.to) : 0;
  if (!reuse || b <= a) return { model: [[from, to]], copy: null };
  const model: [number, number][] = [];
  if (from < a) model.push([from, a]);
  if (b < to) model.push([b, to]);
  return { model, copy: [a, b] };
}

/**
 * Make (or reuse) the cut-out of a request in `dir`. Returns both files, or throws a CutoutError with
 * a plain reason ("Cancelled." when stopped).
 */
export async function makeCutout(r: CutoutRequest, dir: string, run: CutoutRun): Promise<CutoutFiles> {
  const made = madeCutout(r, dir);
  if (made) return made;
  const frames = r.to - r.from;
  if (!(frames >= 1) || !(r.width > 0 && r.height > 0)) throw new CutoutError('This clip has no picture to cut out.');
  mkdirSync(dir, { recursive: true });
  const files = cutoutFiles(r, dir);
  const work = join(dir, `${cutoutName(r)}.parts`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const model = modelSize(r.width, r.height);
  const preview = r.still ? { width: r.width, height: r.height } : previewSize(r.width, r.height);
  const progress = (v: number) => run.progress?.(Math.max(0, Math.min(1, v)));
  let page: CutoutPage | null = null;
  let encoder: MasterEncoder | null = null;
  const webmFile = join(work, 'preview.webm');
  try {
    const job: CutoutPageJob = { modelWidth: model.width, modelHeight: model.height, previewWidth: preview.width, previewHeight: preview.height, fps: r.fps, frames, threads: run.threads ?? 4 };
    page = await run.engine.open(job, run.signal, webmFile);
    const p = page;
    const matteOf = async (rgb: Uint8Array) => {
      const raw = await p.matte(rgb);
      if (raw.length !== model.width * model.height) throw new CutoutError('The model gave a matte of the wrong size.');
      return raw;
    };
    if (r.still) {
      // A still: one matte (no smoothing over time; the edge is feathered the same way), two PNGs.
      const rgbFile = join(work, 'model.rgb');
      await runTool(run.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', ...stillIn(r), '-vf', `trim=end_frame=1,scale=${model.width}:${model.height}:in_color_matrix=auto:in_range=auto:flags=bilinear,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', `file:${rgbFile}`], run.signal);
      const smoother = new MatteSmoother(model.width, model.height);
      smoother.push(await matteOf(new Uint8Array(readFileSync(rgbFile))));
      const matte = smoother.flush()!;
      progress(0.6);
      const rawMatte = join(work, 'matte.gray');
      writeFileSync(rawMatte, matte);
      const matteFile = join(work, 'matte.png');
      await runTool(run.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${model.width}x${model.height}`, '-i', `file:${rawMatte}`, '-frames:v', '1', `file:${matteFile}`], run.signal);
      const previewFile = join(work, 'preview.png');
      const graph = `[0:v]trim=end_frame=1,scale=in_color_matrix=auto:in_range=auto,format=gbrap,split[c][c2];[c2]alphaextract[a0];[1:v]${matteScale(preview).join(',')}[m];[a0][m]blend=all_mode=multiply[a];[c][a]alphamerge,format=rgba[v]`;
      await runTool(run.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', ...stillIn(r), '-i', `file:${matteFile}`, '-filter_complex', graph, '-map', '[v]', '-frames:v', '1', `file:${previewFile}`], run.signal);
      renameSync(matteFile, files.matte);
      renameSync(previewFile, files.preview);
      progress(1);
      return files;
    }
    // 1. The mattes: the model on every new frame, smoothed, written as they come; reused frames copied.
    const matteFile = join(work, 'matte.mkv');
    encoder = new MasterEncoder(run.ffmpeg, { width: model.width, height: model.height, fps: r.fps, pixFmt: 'gray', out: matteFile, args: matteWriteArgs(model, r.fps, matteFile), bytesPerPixel: 1, ...(run.cwd ? { cwd: run.cwd } : {}) });
    const enc = encoder;
    const reuse = run.reuse && existsSync(run.reuse.matte) ? run.reuse : null;
    const plan = cutoutPlan(r.from, r.to, reuse);
    const modelFrames = plan.model.reduce((s, [a, b]) => s + b - a, 0);
    let done = 0;
    const segments = [...plan.model.map(([a, b]) => ({ kind: 'model' as const, a, b })), ...(plan.copy ? [{ kind: 'copy' as const, a: plan.copy[0], b: plan.copy[1] }] : [])].sort((x, y) => x.a - y.a);
    for (const seg of segments) {
      if (seg.kind === 'copy') {
        await readEach(run.ffmpeg, matteReadArgs(reuse!.matte, seg.a - reuse!.from, seg.b - reuse!.from), model.width * model.height, seg.b - seg.a, run.signal, (m) => enc.write(m));
        continue;
      }
      // (Each run through the model is smoothed on its own: the smoother starts fresh after a copied part.)
      const smoother = new MatteSmoother(model.width, model.height);
      await readEach(run.ffmpeg, modelReadArgs(r, model, seg.a, seg.b), model.width * model.height * 3, seg.b - seg.a, run.signal, async (rgb) => {
        const out = smoother.push(await matteOf(rgb));
        if (out) await enc.write(out);
        done += 1;
        progress((done / Math.max(1, modelFrames)) * 0.8);
      });
      const last = smoother.flush();
      if (last) await enc.write(last);
    }
    if (enc.frames !== frames) throw new CutoutError('The matte is missing frames.');
    await enc.finish();
    encoder = null;
    // 2. The preview copy: the frames at the preview's size with the matte as alpha, encoded by the page,
    //    which streams the WebM back in chunks (written to webmFile as they come).
    const { args, graph } = previewReadArgs(r, preview, matteFile);
    const graphFile = join(work, 'graph.txt');
    writeFileSync(graphFile, graph);
    const readArgs = [...args, filterGraphFlagSync(run.ffmpeg), graphFile, '-map', '[v]', '-an', '-sn', '-dn', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'];
    await readEach(run.ffmpeg, readArgs, preview.width * preview.height * 4, frames, run.signal, async (rgba, i) => {
      await p.encode(rgba);
      progress(0.8 + ((i + 1) / frames) * 0.19);
    });
    const size = await p.finish();
    if (run.signal.aborted) throw new CutoutError('Cancelled.');
    const st = existsSync(webmFile) ? statSync(webmFile) : null;
    if (!st || st.size !== size || size < 32 || size > maxPreviewBytes(job)) throw new CutoutError('The preview copy came out wrong.');
    const fh = await openFile(webmFile, 'r');
    const magic = Buffer.alloc(4);
    await fh.read(magic, 0, 4, 0);
    await fh.close();
    if (magic[0] !== 0x1a || magic[1] !== 0x45 || magic[2] !== 0xdf || magic[3] !== 0xa3) throw new CutoutError('The preview copy came out wrong.');
    renameSync(matteFile, files.matte);
    renameSync(webmFile, files.preview);
    progress(1);
    return files;
  } catch (e) {
    if (run.signal.aborted) throw new CutoutError('Cancelled.');
    throw e instanceof CutoutError ? e : new CutoutError(e instanceof Error ? e.message : String(e));
  } finally {
    if (encoder) await encoder.stop();
    if (page) await page.close().catch(() => undefined);
    rmSync(work, { recursive: true, force: true });
  }
}
