import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { CommandError, activeTimelineId, clipEnd, framesToSeconds, sourceSeconds, timelineDuration, timelineList, viewOf, type Clip, type Doc, type MediaItem, type ProjectFile, type TranscriptTuple } from '../core';
import { cleanLabel } from '../api/session';
import { toFrames } from '../api/time';
import { timelineByRef } from '../api/timelineApi';
import { colorReading } from '../shared/colorMatrix';
import { colorTags } from '../main/colorTags';
import { runExport } from '../main/export/job';
import { stillInput } from '../main/export/plan';
import { LocalFfmpegTarget } from '../main/export/target';
import { FORMAT_WHITELIST, findTool } from '../main/ffprobe';
import { spawnTool } from '../main/guardedSpawn';
import { HeifError, probeMediaFile, readablePath } from '../main/heif';
import { ToneMapUnavailable, toneMapFor, type ToneMap } from '../main/tonemap';
import { composeSheet, flatten, fullSize, planSheets, sampleTimes, timeLabel, type Sample } from './footageSheet';
import { runFfmpeg } from './mediaOps';
import { readyForExport, sliceDoc, type PreviewEnv } from './preview';

/**
 * look_at_footage: the pictures of a media file or of a timeline, for an agent to look at. One
 * call covers every distance: a contact sheet of the whole thing, the same for a short range (down
 * to every frame), or one frame full size.
 *
 * - A media file is read with one seek per frame (ffmpeg's input seeking: only the frames from the
 *   key frame before are decoded), a few at a time, so a long 4K clip gives its first sheet in
 *   seconds. HDR footage goes through THE tone map (tonemap.ts), other footage is read with the
 *   matrix the preview shows it with (shared/colorMatrix.ts), and a HEIC photo from its display copy.
 * - A timeline is rendered through the export path, one frame at a time, so the pictures show what
 *   the viewer sees (crop, text, overlays, color).
 * - Pictures are kept in the previews folder by what made them (the file's stamp, the frames, the
 *   size), so asking again costs nothing; only the newest few results stay.
 */

/** Frames of a media file in one call, when not said: two sheets of 15 for a 16:9 file. */
export const LOOK_DEFAULT_FRAMES = 30;
/** Most frames in one call (four sheets of a 16:9 file). */
export const LOOK_MAX_FRAMES = 60;
/** A timeline's frames are each a small render, so there are fewer. */
export const LOOK_TIMELINE_FRAMES = 12;
export const LOOK_TIMELINE_MAX_FRAMES = 24;
/** Results kept in the previews folder (each a few hundred kilobytes); the oldest go first. */
export const LOOK_CACHE_RESULTS = 24;
/** A picture is at most this large as a file (the chat shows it as a thumbnail). */
const MAX_JPEG_BYTES = 900_000;
/** Part of every cache name: a change of how pictures are made makes new ones. */
const LOOK_VERSION = 1;
const FRAME_TIMEOUT_MS = 90_000;
const CANCELED = 'Looking at the footage was canceled.';
/** ffmpeg ran and gave no frame. */
const EMPTY = 'no frame';

export interface LookRequest {
  /** A file in Media: its id or its exact name. Left out: a timeline. */
  media?: string;
  /** A timeline (an id or a name); default the one the person sees. */
  timeline?: string;
  from?: unknown;
  to?: unknown;
  /** One frame, full size. */
  at?: unknown;
  frames?: number;
}

export interface LookFrame {
  /** Its time as printed under its tile: file time for a media file, timeline time for a timeline. */
  at: string;
  seconds: number;
  /** Timeline frames (a timeline only). */
  frame?: number;
  /** The top picture clip there (a timeline only). */
  clip?: string;
  /** The words said from this frame to the next (one frame alone: around it), when there is a transcript. */
  words?: string[];
}

export interface LookPicture {
  jpeg: Buffer;
  width: number;
  height: number;
  frames: LookFrame[];
}

export interface LookResult {
  media?: { id: string; name: string; kind: 'video' | 'image'; seconds?: number; width: number; height: number; fps?: number; hdr?: true };
  timeline?: { id: string; name: string; seconds: number; fps: number; width: number; height: number };
  /** One picture full size (`at`, a still image, or a range of one frame). */
  single: boolean;
  /** Every frame of the range is shown. */
  everyFrame: boolean;
  from: string;
  to: string;
  /** Seconds from one frame to the next (sheets only). */
  step?: number;
  pictures: LookPicture[];
  notes: string[];
}

const fail = (message: string): never => {
  throw new CommandError(message);
};

const shortName = (name: string) => cleanLabel(name, 80) || 'a file';

/** A file in Media by its id, or by its exact name when only one file has it. */
export function findMedia(doc: Pick<Doc, 'media'>, ref: string): MediaItem {
  const byId = doc.media.find((m) => m.id === ref);
  if (byId) return byId;
  const named = doc.media.filter((m) => m.name === ref);
  if (named.length === 1) return named[0];
  const list = (items: readonly MediaItem[]) => items.slice(0, 12).map((m) => `"${shortName(m.name)}" (id ${JSON.stringify(m.id.slice(0, 60))})`).join(', ');
  if (named.length > 1) return fail(`${named.length} files in Media are named "${shortName(ref)}". Pass the id of the one you mean: ${named.slice(0, 12).map((m) => `${JSON.stringify(m.id.slice(0, 60))} (${m.kind}, ${Math.round(m.probe.durationSec * 10) / 10} s)`).join(', ')}.`);
  const loose = doc.media.filter((m) => m.name.toLowerCase() === ref.toLowerCase());
  if (loose.length) return fail(`No file in Media is named exactly "${shortName(ref)}". Did you mean ${list(loose)}? Names must match exactly.`);
  if (!doc.media.length) return fail('Media is empty: there is no file to look at. Import one first (cutroom.media.import).');
  return fail(`No file in Media has the id or name "${shortName(ref)}". Media has: ${list(doc.media)}${doc.media.length > 12 ? ` and ${doc.media.length - 12} more (read_project lists them)` : ''}.`);
}

/** A time in a media file, in seconds: "2.5s", "01:02.5" and "1:02:03.5" as they are; a number or "75f" is frames at the project's rate. */
function toSeconds(value: unknown, fps: number, what: string): number {
  if (typeof value === 'string') {
    const s = value.trim();
    let m: RegExpExecArray | null;
    if ((m = /^(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?$/i.exec(s))) return Number(m[1]);
    if ((m = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s))) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if ((m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(s))) return Number(m[1]) * 60 + Number(m[2]);
  }
  return framesToSeconds(toFrames(value, fps, what), fps);
}

interface Range {
  samples: Sample[];
  single: boolean;
  everyFrame: boolean;
  from: number;
  to: number;
  notes: string[];
}

/** The frames a request asks for, of something `total` frames long at `fps`. `frameOf` turns a time argument into a frame. */
function planRange(req: LookRequest, total: number, fps: number, frameOf: (v: unknown, what: string) => number, limits: { dflt: number; max: number }, what: string): Range {
  const length = `${plainTime(total / fps)} long`;
  const notes: string[] = [];
  if (req.at !== undefined) {
    if (req.from !== undefined || req.to !== undefined) fail('Pass either at (one frame, full size) or from and to (a range as a sheet), not both.');
    const f = frameOf(req.at, 'at');
    if (f >= total) fail(`at is past the end: ${what} is ${length}. Pass a time before that.`);
    return { samples: [{ frame: f, seconds: f / fps, label: timeLabel(f / fps, 3) }], single: true, everyFrame: false, from: f, to: f + 1, notes };
  }
  const from = req.from === undefined ? 0 : frameOf(req.from, 'from');
  if (from >= total) fail(`from is past the end: ${what} is ${length}.`);
  const to = req.to === undefined ? total : Math.min(total, frameOf(req.to, 'to'));
  if (to <= from) fail('to must be after from.');
  let count = limits.dflt;
  if (req.frames !== undefined) {
    if (!Number.isFinite(req.frames) || req.frames < 1) fail(`frames must be a whole number from 1 to ${limits.max}.`);
    count = Math.min(limits.max, Math.round(req.frames));
    if (req.frames > limits.max) notes.push(`One call shows at most ${limits.max} frames of ${what === 'the timeline' ? 'a timeline' : 'a file'}: these are ${limits.max}. Call again with other from and to times for more.`);
  }
  const samples = sampleTimes(from, to, count, fps);
  return { samples, single: samples.length === 1, everyFrame: to - from <= count, from, to, notes };
}

// ------------------------------------------------------------------ frames from ffmpeg

/** Run ffmpeg writing raw frames of `bytes` bytes to its output: the last whole frame, or what went wrong. */
function grab(args: string[], bytes: number, signal?: AbortSignal): Promise<Buffer | string> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return Promise.resolve('ffmpeg was not found. Install ffmpeg to look at footage.');
  if (signal?.aborted) return Promise.resolve(CANCELED);
  return new Promise((resolve) => {
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let chunks: Buffer[] = [];
    let total = 0;
    let err = '';
    child.stdout.on('data', (d: Buffer) => {
      chunks.push(d);
      total += d.length;
      // Only the last whole frame is wanted: earlier ones go as soon as a later one is complete.
      if (total >= bytes * 3) {
        const drop = (Math.floor(total / bytes) - 1) * bytes;
        chunks = [Buffer.concat(chunks).subarray(drop)];
        total -= drop;
      }
    });
    // The end of what ffmpeg said (a graphics driver may print a lot before it).
    child.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString()).slice(-2000);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), FRAME_TIMEOUT_MS);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return resolve(CANCELED);
      const whole = Math.floor(total / bytes);
      if (whole > 0) return resolve(Buffer.concat(chunks).subarray((whole - 1) * bytes, whole * bytes));
      resolve(code === 0 ? EMPTY : `ffmpeg failed: ${err.trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'it stopped'}`);
    };
    child.on('error', () => finish(1));
    child.on('close', finish);
  });
}

/** The filters from a decoded picture to a `w` x `h` RGBA one (bars where the shape differs), in the colors the app shows. */
function pictureFilters(w: number, h: number, tone: ToneMap | null, read: { matrix: string; range: string } | null): string {
  const fit = `scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease:flags=bicubic`;
  const pad = `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`;
  // HDR: the tone map leaves BT.709 in limited range, whatever the file's tags were.
  if (tone) return [`${fit}:force_divisible_by=2`, ...tone.filters, 'scale=in_color_matrix=bt709:in_range=tv', 'format=rgba', pad].join(',');
  return [`${fit}:in_color_matrix=${read?.matrix ?? 'auto'}:in_range=${read?.range ?? 'auto'}`, 'format=rgba', pad].join(',');
}

interface Source {
  /** The file ffmpeg reads (a HEIC photo's display copy). */
  path: string;
  kind: 'video' | 'image';
  codec: string | undefined;
  fps: number;
  tone: ToneMap | null;
  read: { matrix: string; range: string } | null;
}

const HEAD = ['-v', 'error', '-nostdin'];
const INPUT = ['-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST];
const RAW_OUT = ['-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'];

/**
 * One frame of a media file as RGBA, `w` x `h`: the picture on screen at `seconds`, which is the
 * last one that starts at or before that time.
 */
async function mediaFrame(src: Source, seconds: number, w: number, h: number, signal?: AbortSignal): Promise<Buffer | string> {
  const filters = pictureFilters(w, h, src.tone, src.read);
  const global = src.tone?.global ?? [];
  if (src.kind === 'image') return grab([...HEAD, ...INPUT, ...stillInput(src.path, src.codec), '-i', `file:${src.path}`, '-frames:v', '1', '-vf', filters, ...RAW_OUT], w * h * 4, signal);
  const read = (seek: string[], first: string, rest: string[]) => grab([...HEAD, ...global, ...INPUT, ...seek, '-i', `file:${src.path}`, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `${first}${filters}`, ...rest, ...RAW_OUT], w * h * 4, signal);
  // A window from a frame before the time to a quarter frame after it (time stamps are never exact);
  // where a file with a changing frame rate has no picture that close, a wider one. The last picture
  // in it is the one on screen at that time.
  for (const back of [1 / src.fps, 3]) {
    const start = Math.max(0, seconds - back);
    const length = (seconds - start + 0.25 / src.fps).toFixed(6);
    // (ffmpeg's -t on an input lets a first picture past the end through, so the filter cuts exactly; times count from the seek.)
    const got = await read(['-ss', start.toFixed(6), '-t', length], `trim=end=${length},`, ['-fps_mode', 'passthrough']);
    if (got !== EMPTY) return got;
  }
  // No picture at or before that time (the picture starts after the sound): the first one after it.
  return read(['-ss', seconds.toFixed(6)], '', ['-frames:v', '1']);
}

/** Run `work` on every item, at most `limit` at a time, in order of the results. */
async function pooled<T, R>(items: readonly T[], limit: number, work: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

// ------------------------------------------------------------------ the kept pictures

interface Kept {
  pictures: { width: number; height: number; count: number }[];
  notes: string[];
}

const keptName = (key: string) => `look-${key}.json`;
const pictureName = (key: string, i: number) => `look-${key}-${i}.jpg`;

async function readKept(dir: string, key: string): Promise<{ kept: Kept; jpegs: Buffer[] } | null> {
  try {
    const kept = JSON.parse(await readFile(join(dir, keptName(key)), 'utf8')) as Kept;
    const jpegs: Buffer[] = [];
    for (let i = 0; i < kept.pictures.length; i += 1) jpegs.push(await readFile(join(dir, pictureName(key, i))));
    const now = new Date();
    await utimes(join(dir, keptName(key)), now, now).catch(() => undefined); // used now: the least recently used go first
    return { kept, jpegs };
  } catch {
    return null;
  }
}

/** Keep the newest `keep` results; remove the rest, and work files a stopped run left (older than ten minutes). */
export async function pruneLooks(dir: string, keep = LOOK_CACHE_RESULTS): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith('look-'));
  const age = async (n: string) => (await stat(join(dir, n)).catch(() => null))?.mtimeMs ?? 0;
  const results = await Promise.all(names.filter((n) => /^look-[0-9a-f]{32}\.json$/.test(n)).map(async (n) => ({ key: n.slice(5, 37), t: await age(n) })));
  results.sort((a, b) => b.t - a.t);
  const kept = new Set(results.slice(0, keep).map((r) => r.key));
  for (const n of names) {
    const key = /^look-([0-9a-f]{32})[.-]/.exec(n)?.[1];
    if (key ? kept.has(key) : Date.now() - (await age(n)) < 10 * 60_000) continue;
    await rm(join(dir, n), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Raw RGB to a JPEG: at the best quality that stays under MAX_JPEG_BYTES. */
async function toJpeg(dir: string, rgb: Buffer, width: number, height: number, single: boolean, signal?: AbortSignal): Promise<Buffer> {
  const id = `look-work-${randomBytes(6).toString('hex')}`;
  const raw = join(dir, `${id}.rgb`);
  const out = join(dir, `${id}.jpg`);
  try {
    await writeFile(raw, rgb);
    let jpeg: Buffer | null = null;
    // One frame alone keeps full color detail (4:4:4); a sheet's small tiles do not need it.
    for (const q of single ? [2, 4, 8, 14] : [3, 6, 10, 16]) {
      const err = await runFfmpeg([...HEAD, '-y', '-protocol_whitelist', 'file', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', `${width}x${height}`, '-i', `file:${raw}`, '-frames:v', '1', '-c:v', 'mjpeg', '-pix_fmt', single ? 'yuvj444p' : 'yuvj420p', '-q:v', String(q), '-f', 'image2', '-update', '1', `file:${out}`], 30_000, signal);
      if (err) throw new CommandError(signal?.aborted ? CANCELED : `The picture could not be written (${err}).`);
      jpeg = await readFile(out);
      if (jpeg.length <= MAX_JPEG_BYTES) break;
    }
    return jpeg!;
  } finally {
    await rm(raw, { force: true }).catch(() => undefined);
    await rm(out, { force: true }).catch(() => undefined);
  }
}

interface Shot {
  /** RGBA at the tile's (or the full) size, or why there is none. */
  rgba: Buffer | string;
  /** What to say about it (kept with the pictures). */
  notes?: string[];
}

function blackFrame(w: number, h: number): Buffer {
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return rgba;
}

/**
 * The pictures of a result: from the folder when the same ones were made before, else each frame
 * read by `shoot`, laid out, written as JPEG and kept. One job in the ffmpeg queue; `shoot` gets
 * its signal.
 */
async function makePictures(
  env: PreviewEnv,
  keyParts: unknown,
  samples: readonly Sample[],
  size: { width: number; height: number },
  single: boolean,
  parallel: number,
  shoot: (sample: Sample, w: number, h: number, signal: AbortSignal) => Promise<Shot>,
): Promise<{ pictures: { jpeg: Buffer; width: number; height: number; count: number }[]; notes: string[] }> {
  const plan = single ? null : planSheets(size.width / size.height, samples.length);
  const tile = plan ? { width: plan.layout.tileW, height: plan.layout.tileH } : fullSize(size.width, size.height);
  const key = createHash('sha256').update(JSON.stringify([LOOK_VERSION, keyParts, samples.map((s) => [s.frame, s.label]), single, tile])).digest('hex').slice(0, 32);
  await mkdir(env.dir, { recursive: true });
  if (env.signal?.aborted) fail(CANCELED);
  const before = await readKept(env.dir, key);
  if (before) return { pictures: before.kept.pictures.map((p, i) => ({ ...p, jpeg: before.jpegs[i] })), notes: before.kept.notes };
  const job = env.queue.add(async (signal) => {
    const said = new Set<string>();
    let seeThrough = false;
    const tiles = await pooled(samples, parallel, async (s) => {
      if (signal.aborted) return null;
      // One frame that fails (a broken part of a file, a render that cannot run) leaves its place empty and says why.
      const shot = await shoot(s, tile.width, tile.height, signal).catch((e: unknown): Shot => ({ rgba: e instanceof Error ? e.message : String(e) }));
      for (const n of shot.notes ?? []) said.add(n);
      if (typeof shot.rgba === 'string') {
        if (!signal.aborted) said.add(`The frame at ${s.label} could not be read (${shot.rgba.replace(/[.\s]+$/, '')}).`);
        return null;
      }
      const flat = flatten(shot.rgba, tile.width);
      seeThrough ||= flat.seeThrough;
      return flat.rgb;
    });
    if (signal.aborted) return null;
    if (tiles.every((t) => !t)) throw new CommandError([...said].pop() ?? 'No frame could be read.');
    if (seeThrough) said.add('See-through parts are drawn as a gray checkerboard.');
    const notes = [...said];
    const pictures: { jpeg: Buffer; width: number; height: number; count: number }[] = [];
    if (!plan) pictures.push({ jpeg: await toJpeg(env.dir, tiles[0]!, tile.width, tile.height, true, signal), ...tile, count: 1 });
    else {
      for (let i = 0; i < samples.length; i += plan.perSheet) {
        const sheet = composeSheet(plan.layout, samples.slice(i, i + plan.perSheet).map((s, k) => ({ rgb: tiles[i + k], label: s.label })));
        pictures.push({ jpeg: await toJpeg(env.dir, sheet.rgb, sheet.width, sheet.height, false, signal), width: sheet.width, height: sheet.height, count: Math.min(plan.perSheet, samples.length - i) });
      }
    }
    // Kept only when every frame was read (a failure may pass). The pictures first and their list last: a result is there only when it is whole.
    if (tiles.some((t) => !t)) return { pictures, notes };
    for (const [i, p] of pictures.entries()) await writeFile(join(env.dir, pictureName(key, i)), p.jpeg);
    await writeFile(join(env.dir, keptName(key)), JSON.stringify({ pictures: pictures.map(({ jpeg: _jpeg, ...p }) => p), notes } satisfies Kept));
    await pruneLooks(env.dir);
    return { pictures, notes };
  }, null);
  const onAbort = () => job.cancel();
  env.signal?.addEventListener('abort', onAbort);
  try {
    return (await job.promise) ?? fail(CANCELED);
  } finally {
    env.signal?.removeEventListener('abort', onAbort);
  }
}

// ------------------------------------------------------------------ words

const WORDS_AROUND_ONE_FRAME = 2;

function wordsBetween(words: readonly TranscriptTuple[], a: number, b: number): string[] {
  return words.filter(([, start]) => start >= a && start < b).map(([text]) => cleanLabel(text, 40)).filter(Boolean);
}

/** The words said on a timeline between two of its frames: through each clip there to its file's transcript. */
function timelineWords(doc: Doc, a: number, b: number): string[] {
  const fps = doc.settings.fps;
  const said: { at: number; word: string }[] = [];
  for (const clip of doc.clips) {
    // (A picture whose sound was separated: the sound clip has the words.)
    if (!clip.mediaId || clip.audioDetached || clip.hold || clip.start >= b || clipEnd(clip) <= a) continue;
    const transcript = doc.transcripts?.find((t) => t.mediaId === clip.mediaId);
    if (!transcript) continue;
    const from = Math.max(a, clip.start);
    const to = Math.min(b, clipEnd(clip));
    const s0 = sourceSeconds(clip, from, fps);
    const s1 = sourceSeconds(clip, to, fps);
    for (const [word, start] of transcript.words) if (start >= Math.min(s0, s1) && start < Math.max(s0, s1)) said.push({ at: from + ((start - s0) / (s1 - s0 || 1)) * (to - from), word: cleanLabel(word, 40) });
  }
  return said.sort((x, y) => x.at - y.at).map((w) => w.word).filter(Boolean);
}

// ------------------------------------------------------------------ a media file

async function lookAtMedia(file: ProjectFile, req: LookRequest, env: PreviewEnv): Promise<LookResult> {
  const item = findMedia(file.doc, req.media!);
  const name = shortName(item.name);
  if (item.animation?.placeholder) fail(`"${name}" is an animation that is still rendering: there is no picture yet. wait_for_animation waits for it.`);
  const real = (await env.resolveMedia(item.path)) ?? fail(`"${name}" is missing or not trusted, so it cannot be looked at. Open the project in Cutroom and trust or relink it.`);
  const stamp = await env.stamp(real).catch(() => '');
  // The file as it is now (never the project file's word for it); a HEIC photo is read from its display copy.
  const probed = await probeMediaFile(real);
  if (!probed.ok || !probed.probe || !probed.kind) fail(`"${name}" could not be read (${probed.error ?? 'unknown error'}).`);
  const probe = probed.probe!;
  if (probed.kind === 'audio') fail(`"${name}" is sound only: it has no picture to look at.${file.doc.transcripts?.some((t) => t.mediaId === item.id) ? '' : ' cutroom.generateCaptions on a clip of it writes down what is said.'}`);
  const kind = probed.kind === 'image' ? 'image' : 'video';
  let path: string;
  try {
    path = await readablePath(real);
  } catch (e) {
    return fail(`"${name}" could not be read (${e instanceof HeifError ? e.message : 'its display copy could not be made'}).`);
  }
  const size = { width: Math.max(2, probe.width ?? 1920), height: Math.max(2, probe.height ?? 1080) };
  const fps = kind === 'video' && probe.fps && probe.fps > 0 ? probe.fps : 30;
  const projectFps = file.doc.settings.fps;
  // An image is one picture; a video has at least one frame, however short it is.
  const total = kind === 'image' ? 1 : Math.max(1, Math.round(probe.durationSec * fps));
  const range =
    kind === 'image'
      ? { samples: [{ frame: 0, seconds: 0, label: timeLabel(0, 0) }], single: true, everyFrame: false, from: 0, to: 1, notes: [] }
      : planRange(req, total, fps, (v, what) => Math.round(toSeconds(v, projectFps, what) * fps), { dflt: LOOK_DEFAULT_FRAMES, max: LOOK_MAX_FRAMES }, `"${name}"`);
  const notes = [...range.notes];
  let tone: ToneMap | null = null;
  try {
    tone = await toneMapFor(path, stamp);
  } catch (e) {
    if (!(e instanceof ToneMapUnavailable)) throw e;
    notes.push("This file is HDR, and this computer's ffmpeg has no HDR to SDR conversion (neither libplacebo nor zscale), so its colors and brightness are off here. Judge what is in the picture, not its color or exposure.");
  }
  const tags = kind === 'video' && !tone ? await colorTags(path) : null;
  const read = tags ? colorReading({ matrix: tags.matrix, range: tags.range, pixFmt: tags.pixFmt, height: tags.height }) : null;
  const src: Source = { path, kind, codec: probe.videoCodec, fps, tone, read };
  const made = await makePictures(env, ['media', real, stamp, tone?.key ?? '', read], range.samples, size, range.single, Math.max(1, Math.min(4, Math.floor(cpus().length / 2))), async (s, w, h, signal) => ({ rgba: await mediaFrame(src, s.seconds, w, h, signal) }));
  notes.push(...made.notes);
  // The words, from the project as it is now (the pictures may be kept ones).
  const transcript = kind === 'video' ? file.doc.transcripts?.find((t) => t.mediaId === item.id) : undefined;
  if (kind === 'video' && probe.hasAudio && !transcript) notes.push('No words are listed: this file has no transcript yet. cutroom.generateCaptions on a clip of it makes one.');
  const frames: LookFrame[] = range.samples.map((s, i) => {
    const until = range.single ? s.seconds + WORDS_AROUND_ONE_FRAME : (range.samples[i + 1]?.seconds ?? range.to / fps);
    const words = transcript ? wordsBetween(transcript.words, range.single ? s.seconds - WORDS_AROUND_ONE_FRAME : s.seconds, until) : [];
    return { at: s.label, seconds: Math.round(s.seconds * 1000) / 1000, ...(words.length ? { words } : {}) };
  });
  return {
    media: { id: item.id, name, kind, ...(kind === 'video' ? { seconds: Math.round(probe.durationSec * 1000) / 1000, fps: Math.round(fps * 1000) / 1000 } : {}), ...size, ...(probe.hdr ? { hdr: true as const } : {}) },
    ...share(range, fps, frames, made.pictures),
    notes,
  };
}

/** A time in a sentence: whole seconds when it is whole, else tenths. */
const plainTime = (seconds: number) => timeLabel(seconds, Number.isInteger(Math.round(seconds * 10) / 10) ? 0 : 1);

/** The frames dealt out to the pictures that show them, and the range in words. */
function share(range: Range, fps: number, frames: LookFrame[], pictures: readonly { jpeg: Buffer; width: number; height: number; count: number }[]): Pick<LookResult, 'single' | 'everyFrame' | 'from' | 'to' | 'step' | 'pictures'> {
  let next = 0;
  return {
    single: range.single,
    everyFrame: range.everyFrame,
    from: plainTime(range.from / fps),
    to: plainTime(range.to / fps),
    ...(range.samples.length > 1 ? { step: (range.to - range.from) / fps / range.samples.length } : {}),
    pictures: pictures.map((p) => ({ jpeg: p.jpeg, width: p.width, height: p.height, frames: frames.slice(next, (next += p.count)) })),
  };
}

// ------------------------------------------------------------------ a timeline

/** Take what moves off a one-frame slice (a transition or a text animation would start over at its first frame). True when there was any. */
function holdStill(doc: Doc): boolean {
  let moved = false;
  doc.clips = doc.clips.map((c): Clip => {
    if (!c.transitionIn && !c.transitionOut && !c.textAnim && !c.tfx) return c;
    moved = true;
    const { transitionIn: _in, transitionOut: _out, textAnim: _anim, tfx: _fx, ...rest } = c;
    return rest;
  });
  return moved;
}

async function lookAtTimeline(file: ProjectFile, req: LookRequest, env: PreviewEnv): Promise<LookResult> {
  const doc = req.timeline ? viewOf(file.doc, timelineByRef(file.doc, req.timeline).id) : file.doc;
  const id = activeTimelineId(doc);
  const fps = doc.settings.fps;
  const total = timelineDuration(doc);
  if (total <= 0) fail('The timeline is empty: there is nothing to look at. To look at a file in Media (also one that is on no timeline), pass media: its id or exact name.');
  const range = planRange(req, total, fps, (v, what) => toFrames(v, fps, what), { dflt: LOOK_TIMELINE_FRAMES, max: LOOK_TIMELINE_MAX_FRAMES }, 'the timeline');
  const notes = new Set(range.notes);
  const size = { width: doc.settings.width, height: doc.settings.height };
  const viewed: ProjectFile = { ...file, doc };
  const shown = (f: number) => doc.clips.filter((c) => c.start <= f && f < clipEnd(c));
  // What makes the pictures: the timeline as it is, its files as they are, and what the host can draw.
  const used = new Set(doc.clips.map((c) => c.mediaId));
  const stamps: string[] = [];
  for (const m of doc.media) if (used.has(m.id)) stamps.push(await env.stamp(m.path).catch(() => ''));
  const keyParts = ['timeline', doc.settings, doc.tracks, doc.clips, doc.media, stamps, Boolean(env.drawTexts), [...(env.cutouts?.(doc) ?? [])]];
  const made = await makePictures(env, keyParts, range.samples, size, range.single, 1, async (s, w, h, signal) => {
    if (!shown(s.frame).length) return { rgba: blackFrame(w, h), notes: [`Nothing is on the timeline at ${s.label}: that picture is black.`] };
    const slice = sliceDoc(viewed, s.frame, s.frame + 1);
    const said = holdStill(slice.doc) ? ['Transitions and text animations are left out: each picture is one frame rendered on its own. render_preview shows a range with them.'] : [];
    const ready = await readyForExport(slice.doc, slice.notes, { ...env, signal });
    const work = `look-work-${randomBytes(6).toString('hex')}`;
    const outFile = join(env.dir, `${work}.mp4`);
    const workDir = join(env.dir, `${work}.work`);
    try {
      const exportNotes = await runExport(
        { doc: slice.doc, options: { ratio: 'project', resolution: 'project', fps: Math.min(60, Math.round(fps)), quality: range.single ? 'high' : 'small', dynamicRange: 'sdr', captions: 'video' }, texts: ready.texts, outFile, workDir, stamps: ready.stamps, ...(ready.cutouts ? { cutouts: ready.cutouts } : {}) },
        new LocalFfmpegTarget({ timeoutMs: 120_000, stallMs: 60_000 }),
        { progress: () => undefined },
        signal,
      );
      for (const n of [...slice.notes, ...exportNotes]) said.push(n.replace(/this preview/g, 'these pictures'));
      return { notes: said, rgba: await grab([...HEAD, ...INPUT, '-i', `file:${outFile}`, '-map', '0:v:0', '-an', '-frames:v', '1', '-vf', pictureFilters(w, h, null, { matrix: 'bt709', range: 'tv' }), ...RAW_OUT], w * h * 4, signal), };
    } finally {
      await rm(outFile, { force: true }).catch(() => undefined);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
  for (const n of made.notes) notes.add(n);
  const tracks = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const pictureClip = (f: number) =>
    shown(f)
      .filter((c) => c.mediaId && doc.media.find((m) => m.id === c.mediaId)?.kind !== 'audio')
      .sort((a, b) => (tracks.get(a.trackId) ?? 0) - (tracks.get(b.trackId) ?? 0))[0]?.id;
  const frames: LookFrame[] = range.samples.map((s, i) => {
    const words = range.single ? timelineWords(doc, s.frame - Math.round(WORDS_AROUND_ONE_FRAME * fps), s.frame + Math.round(WORDS_AROUND_ONE_FRAME * fps)) : timelineWords(doc, s.frame, range.samples[i + 1]?.frame ?? range.to);
    const clip = pictureClip(s.frame);
    return { at: s.label, seconds: Math.round(s.seconds * 1000) / 1000, frame: s.frame, ...(clip ? { clip } : {}), ...(words.length ? { words } : {}) };
  });
  return {
    timeline: { id, name: cleanLabel(timelineList(file.doc).find((t) => t.id === id)?.name ?? '', 80), seconds: Math.round(framesToSeconds(total, fps) * 1000) / 1000, fps, ...size },
    ...share(range, fps, frames, made.pictures),
    notes: [...notes],
  };
}

/** Look at a media file (`media`) or at a timeline. Throws CommandError with what to do when the request cannot be met. */
export async function lookAtFootage(file: ProjectFile, req: LookRequest, env: PreviewEnv): Promise<LookResult> {
  if (req.media !== undefined && req.timeline !== undefined) fail('Pass either media (a file in Media, in its own time) or timeline (what the viewer sees, in timeline time), not both.');
  if (!findTool('ffmpeg')) fail('ffmpeg was not found. Install ffmpeg to look at footage.');
  return req.media !== undefined ? lookAtMedia(file, req, env) : lookAtTimeline(file, req, env);
}
