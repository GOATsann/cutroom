import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { CommandError, activeTimelineId, checkPacing, clipEnd, cutSoundAsks, exportAnimations, framesToSeconds, mainPictureTrack, sourceSeconds, timelineDuration, timelineList, viewOf, type Clip, type Doc, type MediaItem, type ProjectFile, type TranscriptTuple } from '../core';
import { cleanLabel } from '../api/session';
import { unheardIn, voiceNote } from '../core/hearAgain';
import { toFrames } from '../api/time';
import { timelineByRef } from '../api/timelineApi';
import { colorReading } from '../shared/colorMatrix';
import { colorTags } from '../main/colorTags';
import { runExport } from '../main/export/job';
import { stillInput } from '../main/export/plan';
import { LocalFfmpegTarget } from '../main/export/target';
import { FORMAT_WHITELIST, findTool, probeSlot } from '../main/ffprobe';
import { spawnTool } from '../main/guardedSpawn';
import { HeifError, probeMediaFile, readablePath } from '../main/heif';
import { FfmpegStderr, ffmpegErrorText } from '../main/ffmpegError';
import { ToneMapUnavailable, toneMapFor, type ToneMap } from '../main/tonemap';
import { cutFrames, cutLevelAsks, cutReport, timelineCuts, type CutReport } from './footageCuts';
import { CUT_SIDE_TILES, TIME_SLACK, composeCutSheet, composeSheet, cutSheetLayout, flatten, frameOnScreen, fullSize, planSheets, sampleTimes, timeLabel, type Sample } from './footageSheet';
import { runFfmpeg } from './mediaOps';
import { privateDir, readyForExport, resolveUsedMedia, sliceDoc, type PreviewEnv } from './preview';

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
 * - The cuts of a timeline (`cuts`): each cut as a row of frames before and after it, rendered as one
 *   short range through the export path, with the facts about it (footageCuts.ts).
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
/** Cuts in one call (each is one short render), on at most this many sheets. */
export const LOOK_MAX_CUTS = 12;
export const LOOK_MAX_CUT_SHEETS = 4;
/** How long the cuts view waits for the sound at its cuts; what is not read by then is said. */
const CUTS_SOUND_WAIT_MS = 10_000;
/** The cut pictures are rendered no larger than this on the short side (the smallest size the export has): their tiles are small. */
const CUTS_RENDER_SHORT_SIDE = 1080;
/** A new cut is started only while the slowest one so far, half as long again, and this much for the sheets still fit the time limit. */
const CUTS_TIME_RESERVE_MS = 10_000;
/** Results kept in the previews folder (each a few hundred kilobytes); the oldest go first. */
export const LOOK_CACHE_RESULTS = 24;
/** A picture is at most this large as a file (the chat shows it as a thumbnail). */
const MAX_JPEG_BYTES = 900_000;
/** Part of every cache name: a change of how pictures are made makes new ones. */
const LOOK_VERSION = 1;
const FRAME_TIMEOUT_MS = 90_000;
/** One look takes at most this long, its wait for other ffmpeg work included; then it is stopped. */
export const LOOK_TIME_LIMIT_MS = 180_000;
/** A picture larger than this (twice 4K) is decoded by one ffmpeg at a time: each decoder holds several whole frames. */
export const ONE_DECODER_PIXELS = 4096 * 4096;
/** The frame grid of a file is at most this fine, whatever rate the file claims. */
const MAX_GRID_FPS = 240;
/** A shown picture this much older than the time asked for is said (a still stretch, or a part that cannot be read). */
const STILL_NOTE_SECONDS = 1;
const CANCELED = 'Looking at the footage was canceled.';
/** ffmpeg ran and gave no frame. */
const EMPTY = 'no frame';
/** A frame left for a later call (the cuts view, when its time runs low): its place stays empty and nothing is said about it. */
const LATER = 'later';

/** A part of the picture, as fractions of its width and height (0 to 1) from the top left corner. */
export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LookRequest {
  /** A file in Media: its id or its exact name. Left out: a timeline. */
  media?: string;
  /** A timeline (an id or a name); default the one the person sees. */
  timeline?: string;
  from?: unknown;
  to?: unknown;
  /** One frame, full size. */
  at?: unknown;
  /** Only this part of the picture (of every frame shown), in more detail. */
  area?: Area;
  frames?: number;
  /** A timeline's cuts: each as a row of frames before and after it, with the facts about it. */
  cuts?: boolean;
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
  /** Only this part of each frame is shown. */
  area?: Area;
  from: string;
  to: string;
  /** Seconds from one frame to the next (sheets only). */
  step?: number;
  pictures: LookPicture[];
  notes: string[];
  /** The cuts view: the cuts shown (six frames each, in order, in `pictures`), of how many, and how to see the next ones. */
  cuts?: CutReport & { track: string; inRange: number; onTimeline: number; next?: string };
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
function planRange(req: LookRequest, total: number, fps: number, frameOf: (v: unknown, what: string) => number, limits: { dflt: number; max: number }, what: string, file?: { frameOf: typeof frameOnScreen; seconds: (v: unknown) => number }): Range {
  const length = `${plainTime(total / fps)} long`;
  const notes: string[] = [];
  if (req.at !== undefined) {
    if (req.from !== undefined || req.to !== undefined) fail('Pass either at (one frame, full size) or from and to (a range as a sheet), not both.');
    const f = frameOf(req.at, 'at');
    if (f >= total) fail(`at is past the end: ${what} is ${length}. Pass a time before that.`);
    // A file is asked at the time itself (its frames need not be evenly spaced); a timeline at its frame.
    const seconds = file ? file.seconds(req.at) : f / fps;
    return { samples: [{ frame: f, seconds, label: timeLabel(seconds, 3) }], single: true, everyFrame: false, from: f, to: f + 1, notes };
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
  const samples = sampleTimes(from, to, count, fps, file?.frameOf);
  return { samples, single: samples.length === 1, everyFrame: to - from <= count, from, to, notes };
}

// ------------------------------------------------------------------ frames from ffmpeg

/** Run ffmpeg writing raw frames of `bytes` bytes to its output: the last whole frame, or what went wrong. */
export function grab(args: string[], bytes: number, signal?: AbortSignal): Promise<Buffer | string> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return Promise.resolve('ffmpeg was not found. Install ffmpeg to look at footage.');
  if (signal?.aborted) return Promise.resolve(CANCELED);
  return new Promise((resolve) => {
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let chunks: Buffer[] = [];
    let total = 0;
    const err = new FfmpegStderr();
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
    // What ffmpeg said, without what a graphics driver prints around it (kept whole lines: the end of
    // the output alone could begin inside the driver's lines, which then read as the error).
    child.stderr.on('data', (d: Buffer) => err.add(d));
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
      resolve(code === 0 ? EMPTY : `ffmpeg failed: ${ffmpegErrorText(err.text(), 300) || 'it stopped'}`);
    };
    child.on('error', () => finish(1));
    child.on('close', finish);
  });
}

/** The filters from a decoded picture to a `w` x `h` RGBA one (bars where the shape differs), in the colors the app shows. */
function pictureFilters(w: number, h: number, tone: ToneMap | null, read: { matrix: string; range: string } | null, part: Area | null = null): string {
  const fit = `${part ? `crop=${part.width}:${part.height}:${part.x}:${part.y}:exact=1,` : ''}scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease:flags=bicubic`;
  const pad = `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`;
  // HDR: the tone map leaves BT.709 in limited range, whatever the file's tags were.
  if (tone) return [`${fit}:force_divisible_by=2`, ...tone.filters, 'scale=in_color_matrix=bt709:in_range=tv', 'format=rgba', pad].join(',');
  return [`${fit}:in_color_matrix=${read?.matrix ?? 'auto'}:in_range=${read?.range ?? 'auto'}`, 'format=rgba', pad].join(',');
}

/** The part of a picture of this size that `area` names, in whole pixels inside it (at least 16 on a side). */
export function areaIn(size: { width: number; height: number }, area: Area): Area {
  const side = (from: number, length: number, all: number): [number, number] => {
    const n = Math.min(all, Math.max(16, Math.round(length * all)));
    return [Math.min(all - n, Math.max(0, Math.round(from * all))), n];
  };
  const [x, width] = side(area.x, area.width, size.width);
  const [y, height] = side(area.y, area.height, size.height);
  return { x, y, width, height };
}

interface Source {
  /** The file ffmpeg reads (a HEIC photo's display copy). */
  path: string;
  kind: 'video' | 'image';
  codec: string | undefined;
  fps: number;
  tone: ToneMap | null;
  read: { matrix: string; range: string } | null;
  /** Where the file's own clock starts (asked once, only when a frame has to be searched for). */
  start?: Promise<number>;
  /** Only this part of the picture. */
  part: Area | null;
}

const HEAD = ['-v', 'error', '-nostdin'];
const INPUT = ['-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST];
const RAW_OUT = ['-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'];

/** What ffprobe prints for these arguments about the file ('' when it cannot run). */
function probeText(path: string, args: string[], signal?: AbortSignal): Promise<string> {
  return probeSlot(
    () =>
      new Promise((resolve) => {
        const ffprobe = findTool('ffprobe');
        if (!ffprobe) return resolve('');
        // (A file cut off in the middle ends with an error after its good part: what was printed still counts.)
        execFile(ffprobe, ['-v', 'error', ...INPUT, ...args, `file:${path}`], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, signal }, (_err, stdout) => resolve(String(stdout ?? '')));
      }),
  );
}

/**
 * When the last picture at or before `limit` starts (seconds from the file's start), found by reading
 * the file's packets without decoding them: first the ten seconds before, then from the start. Null
 * when the file has no picture that early.
 */
async function pictureBefore(src: Source, limit: number, signal?: AbortSignal): Promise<number | null> {
  src.start ??= probeText(src.path, ['-show_entries', 'format=start_time', '-of', 'csv=p=0'], signal).then((t) => Number(t.trim()) || 0);
  const start = await src.start;
  for (const back of [10, Infinity]) {
    const from = Math.max(0, limit - back);
    // (Packets come in decoding order, so a later picture can come first: read some seconds past the time.)
    const text = await probeText(src.path, ['-select_streams', 'v:0', '-read_intervals', `${(from + start).toFixed(6)}%${(limit + start + 5).toFixed(6)}`, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0'], signal);
    let best: number | null = null;
    for (const line of text.split('\n')) {
      const at = Number.parseFloat(line) - start;
      if (at <= limit && (best === null || at > best)) best = at;
    }
    if (best !== null || from === 0 || signal?.aborted) return best;
  }
  return null;
}

/**
 * One frame of a media file as RGBA, `w` x `h`: the picture on screen at `seconds`, which is the
 * last one that starts at or before that time, however long before (a screen recording holds one
 * picture for a long time). One seek in a file with even frames; a search through the packets else.
 */
async function mediaFrame(src: Source, seconds: number, w: number, h: number, signal?: AbortSignal): Promise<Shot> {
  const filters = pictureFilters(w, h, src.tone, src.read, src.part);
  const global = src.tone?.global ?? [];
  if (src.kind === 'image') return { rgba: await grab([...HEAD, ...INPUT, ...stillInput(src.path, src.codec), '-i', `file:${src.path}`, '-frames:v', '1', '-vf', filters, ...RAW_OUT], w * h * 4, signal) };
  const read = (seek: string[], first: string, rest: string[]) => grab([...HEAD, ...global, ...INPUT, ...seek, '-i', `file:${src.path}`, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `${first}${filters}`, ...rest, ...RAW_OUT], w * h * 4, signal);
  // The last picture of the window [start, start + length), read with one seek.
  // (ffmpeg's -t on an input lets a first picture past the end through, so the filter cuts exactly; times count from the seek.)
  const lastIn = (start: number, length: number) => read(['-ss', start.toFixed(6), '-t', length.toFixed(6)], `trim=end=${length.toFixed(6)},`, ['-fps_mode', 'passthrough']);
  // Half a millisecond after the time still counts (a time printed to the millisecond names its own frame).
  const limit = seconds + TIME_SLACK;
  const near = Math.max(0, seconds - 1 / src.fps);
  const got = await lastIn(near, limit - near);
  if (got !== EMPTY) return { rgba: got };
  // No picture within a frame of the time: the file's frames are not evenly spaced. Find the one on screen.
  const at = await pictureBefore(src, limit, signal);
  if (at === null) {
    // The picture starts after this time (after the sound, in some files): its first picture, said.
    return { rgba: await read(['-ss', seconds.toFixed(6)], '', ['-frames:v', '1']), notes: ["This file's picture starts later than the file: a frame before its first picture shows that first picture."] };
  }
  const from = Math.max(0, at - 0.001);
  const still = seconds - at > STILL_NOTE_SECONDS ? [`The picture does not change after ${timeLabel(at, 3)} for a while: frames after it show that picture (a still stretch of the file, or a part that cannot be read).`] : [];
  return { rgba: await lastIn(from, at - from + 0.001), notes: still };
}

/** How many frames of a file of this size are read at the same time. */
export function decodersFor(width: number, height: number, cores = cpus().length): number {
  return width * height > ONE_DECODER_PIXELS ? 1 : Math.max(1, Math.min(4, Math.floor(cores / 2)));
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

/** Keep the newest `keep` results; remove the rest, and work files a stopped run left (older than ten minutes; an export's unfinished file starts with a dot). */
export async function pruneLooks(dir: string, keep = LOOK_CACHE_RESULTS): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith('look-') || n.startsWith('.look-work-'));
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
    await writeFile(raw, rgb, { mode: 0o600 });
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
  timeLimitMs: number,
  /** Sheets of its own kind (the cuts view): the tile size, the tiles a sheet holds, and the sheet of the tiles from `first`. */
  own?: { layout: { tileW: number; tileH: number }; perSheet: number; compose(first: number, tiles: readonly (Buffer | null)[]): { rgb: Buffer; width: number; height: number; count: number } | null },
): Promise<{ pictures: { jpeg: Buffer; width: number; height: number; count: number }[]; notes: string[] }> {
  const grid = single || own ? null : planSheets(size.width / size.height, samples.length);
  const plan = own ?? grid;
  const tile = plan ? { width: plan.layout.tileW, height: plan.layout.tileH } : fullSize(size.width, size.height);
  const key = createHash('sha256').update(JSON.stringify([LOOK_VERSION, keyParts, samples.map((s) => [s.frame, s.label]), single, tile])).digest('hex').slice(0, 32);
  await privateDir(env.dir);
  if (env.signal?.aborted) fail(CANCELED);
  const before = await readKept(env.dir, key);
  if (before) return { pictures: before.kept.pictures.map((p, i) => ({ ...p, jpeg: before.jpegs[i] })), notes: before.kept.notes };
  const job = env.queue.add(async (signal) => {
    const said = new Set<string>();
    const failed = new Map<string, string[]>();
    let seeThrough = false;
    const tiles = await pooled(samples, parallel, async (s) => {
      if (signal.aborted) return null;
      // One frame that fails (a broken part of a file, a render that cannot run) leaves its place empty and says why.
      const shot = await shoot(s, tile.width, tile.height, signal).catch((e: unknown): Shot => ({ rgba: e instanceof Error ? e.message : String(e) }));
      for (const n of shot.notes ?? []) said.add(n);
      if (shot.rgba === LATER) return null;
      if (typeof shot.rgba === 'string') {
        const why = cleanLabel(shot.rgba, 200).replace(/[.\s]+$/, '');
        if (!signal.aborted) failed.set(why, [...(failed.get(why) ?? []), s.label]);
        return null;
      }
      const flat = flatten(shot.rgba, tile.width);
      seeThrough ||= flat.seeThrough;
      return flat.rgb;
    });
    if (signal.aborted) return null;
    const failures = failureNotes(failed);
    if (tiles.every((t) => !t)) throw new CommandError(failures[0] ?? 'No frame could be read.');
    if (seeThrough) said.add('See-through parts are drawn as a gray checkerboard.');
    const notes = [...failures, ...said];
    const pictures: { jpeg: Buffer; width: number; height: number; count: number }[] = [];
    if (!plan) pictures.push({ jpeg: await toJpeg(env.dir, tiles[0]!, tile.width, tile.height, true, signal), ...tile, count: 1 });
    else {
      for (let i = 0; i < samples.length; i += plan.perSheet) {
        const count = Math.min(plan.perSheet, samples.length - i);
        const sheet = own ? own.compose(i, tiles.slice(i, i + plan.perSheet)) : { ...composeSheet(grid!.layout, samples.slice(i, i + plan.perSheet).map((s, k) => ({ rgb: tiles[i + k], label: s.label }))), count };
        if (sheet) pictures.push({ jpeg: await toJpeg(env.dir, sheet.rgb, sheet.width, sheet.height, false, signal), width: sheet.width, height: sheet.height, count: sheet.count });
      }
    }
    // Kept only when every frame was read (a failure may pass). The pictures first and their list last: a result is there only when it is whole.
    if (tiles.some((t) => !t)) return { pictures, notes };
    for (const [i, p] of pictures.entries()) await writeFile(join(env.dir, pictureName(key, i)), p.jpeg, { mode: 0o600 });
    await writeFile(join(env.dir, keptName(key)), JSON.stringify({ pictures: pictures.map(({ jpeg: _jpeg, ...p }) => p), notes } satisfies Kept), { mode: 0o600 });
    await pruneLooks(env.dir);
    return { pictures, notes };
  }, null);
  const onAbort = () => job.cancel();
  env.signal?.addEventListener('abort', onAbort);
  // Canceled while the parts before this were awaited: the event has passed and never comes again.
  if (env.signal?.aborted) onAbort();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    job.cancel();
  }, timeLimitMs);
  try {
    return (await job.promise) ?? fail(late ? `Looking took longer than ${Math.round(timeLimitMs / 1000)} seconds and was stopped. Ask for fewer frames or a shorter range.` : CANCELED);
  } finally {
    clearTimeout(timer);
    env.signal?.removeEventListener('abort', onAbort);
  }
}

/** Frames that could not be read, as one note for each reason (never one for each frame). */
export function failureNotes(failed: ReadonlyMap<string, readonly string[]>): string[] {
  return [...failed].slice(0, 4).map(([why, at]) => (at.length === 1 ? `The frame at ${at[0]} could not be read (${why}).` : `${at.length} frames could not be read (${why}): the ones at ${at.slice(0, 6).join(', ')}${at.length > 6 ? ` and ${at.length - 6} more` : ''}.`));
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

/**
 * Voice without words on a timeline between two of its frames, in timeline seconds: each clip's
 * part of its file's stretches, put where the clip plays them (as timelineWords places the words).
 */
function timelineUnheard(doc: Doc, a: number, b: number): [number, number][] {
  const fps = doc.settings.fps;
  const out: [number, number][] = [];
  for (const clip of doc.clips) {
    if (!clip.mediaId || clip.audioDetached || clip.hold || clip.start >= b || clipEnd(clip) <= a) continue;
    const stretches = doc.transcripts?.find((t) => t.mediaId === clip.mediaId)?.unheard;
    if (!stretches?.length) continue;
    const from = Math.max(a, clip.start);
    const to = Math.min(b, clipEnd(clip));
    const s0 = sourceSeconds(clip, from, fps);
    const s1 = sourceSeconds(clip, to, fps);
    if (s0 === s1) continue;
    const at = (s: number) => (from + ((s - s0) / (s1 - s0)) * (to - from)) / fps;
    for (const [x, y] of unheardIn(stretches, Math.min(s0, s1), Math.max(s0, s1))) {
      const p = at(Math.max(Math.min(s0, s1), x));
      const q = at(Math.min(Math.max(s0, s1), y));
      out.push([Math.min(p, q), Math.max(p, q)]);
    }
  }
  return out.sort((x, y) => x[0] - y[0]);
}

// ------------------------------------------------------------------ a media file

async function lookAtMedia(file: ProjectFile, req: LookRequest, env: PreviewEnv, timeLimitMs: number): Promise<LookResult> {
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
  const fps = kind === 'video' && probe.fps && probe.fps > 0 ? Math.min(MAX_GRID_FPS, probe.fps) : 30;
  const projectFps = file.doc.settings.fps;
  // An image is one picture; a video has at least one frame, however short it is.
  const total = kind === 'image' ? 1 : Math.max(1, Math.round(probe.durationSec * fps));
  // The frame on screen at a time: a time inside the file is never past its last frame.
  const frameIn = (t: number) => (t < probe.durationSec ? Math.min(total - 1, frameOnScreen(t, fps)) : Math.max(total, frameOnScreen(t, fps)));
  const range =
    kind === 'image'
      ? { samples: [{ frame: 0, seconds: 0, label: timeLabel(0, 0) }], single: true, everyFrame: false, from: 0, to: 1, notes: [] }
      : planRange(req, total, fps, (v, what) => frameIn(toSeconds(v, projectFps, what)), { dflt: LOOK_DEFAULT_FRAMES, max: LOOK_MAX_FRAMES }, `"${name}"`, { frameOf: frameOnScreen, seconds: (v) => toSeconds(v, projectFps, 'at') });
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
  const part = req.area ? areaIn(size, req.area) : null;
  const src: Source = { path, kind, codec: probe.videoCodec, fps, tone, read, part };
  const made = await makePictures(env, ['media', real, stamp, tone?.key ?? '', read, part], range.samples, part ?? size, range.single, decodersFor(size.width, size.height), (s, w, h, signal) => mediaFrame(src, s.seconds, w, h, signal), timeLimitMs);
  notes.push(...made.notes);
  // The words, from the project as it is now (the pictures may be kept ones).
  const transcript = kind === 'video' ? file.doc.transcripts?.find((t) => t.mediaId === item.id) : undefined;
  if (kind === 'video' && probe.hasAudio && !transcript) notes.push('No words are listed: this file has no transcript yet. cutroom.generateCaptions on a clip of it makes one.');
  // Voice in the part looked at that the transcript has no words for (a line said twice, a laugh).
  const first = range.samples[0]?.seconds ?? 0;
  const voice = transcript ? voiceNote(unheardIn(transcript.unheard, range.single ? first - WORDS_AROUND_ONE_FRAME : first, range.single ? first + WORDS_AROUND_ONE_FRAME : range.to / fps)) : '';
  if (voice) notes.push(`${voice[0].toUpperCase()}${voice.slice(1)} (the words listed there are not all that is said).`);
  const frames: LookFrame[] = range.samples.map((s, i) => {
    const until = range.single ? s.seconds + WORDS_AROUND_ONE_FRAME : (range.samples[i + 1]?.seconds ?? range.to / fps);
    const words = transcript ? wordsBetween(transcript.words, range.single ? s.seconds - WORDS_AROUND_ONE_FRAME : s.seconds, until) : [];
    return { at: s.label, seconds: Math.round(s.seconds * 1000) / 1000, ...(words.length ? { words } : {}) };
  });
  return {
    media: { id: item.id, name, kind, ...(kind === 'video' ? { seconds: Math.round(probe.durationSec * 1000) / 1000, fps: Math.round(fps * 1000) / 1000 } : {}), ...size, ...(probe.hdr ? { hdr: true as const } : {}) },
    ...share(range, fps, frames, made.pictures),
    ...(req.area ? { area: req.area } : {}),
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

async function lookAtTimeline(file: ProjectFile, req: LookRequest, env: PreviewEnv, timeLimitMs: number): Promise<LookResult> {
  const doc = req.timeline ? viewOf(file.doc, timelineByRef(file.doc, req.timeline).id) : file.doc;
  const id = activeTimelineId(doc);
  const fps = doc.settings.fps;
  const total = timelineDuration(doc);
  if (total <= 0) fail('The timeline is empty: there is nothing to look at. To look at a file in Media (also one that is on no timeline), pass media: its id or exact name.');
  // The API's rule for a time (the nearest frame); a time inside the timeline is never past its last frame.
  const frameIn = (v: unknown, what: string) => {
    const f = toFrames(v, fps, what);
    return f === total && toSeconds(v, fps, what) < total / fps ? total - 1 : f;
  };
  const range = planRange(req, total, fps, frameIn, { dflt: LOOK_TIMELINE_FRAMES, max: LOOK_TIMELINE_MAX_FRAMES }, 'the timeline');
  const notes = new Set(range.notes);
  const size = { width: doc.settings.width, height: doc.settings.height };
  const viewed: ProjectFile = { ...file, doc };
  const shown = (f: number) => doc.clips.filter((c) => c.start <= f && f < clipEnd(c));
  // Before anything is shown, also a kept picture: every file the frames use must be one the host may
  // read now, as render_preview asks (the files as the export reads them, so an animation's copy).
  const there = new Set(range.samples.flatMap((s) => shown(s.frame)).map((c) => c.id));
  const asked = structuredClone({ ...doc, clips: doc.clips.filter((c) => there.has(c.id)) });
  exportAnimations(asked);
  const real = await resolveUsedMedia(asked, env);
  // What makes the pictures: the timeline as it is, its files (the real ones) as they are, and what the host can draw.
  const part = req.area ? areaIn(size, req.area) : null;
  const keyParts = ['timeline', part, doc.settings, doc.tracks, doc.clips, doc.media, [...real], Boolean(env.drawTexts), [...(env.cutouts?.(doc) ?? [])]];
  const made = await makePictures(env, keyParts, range.samples, part ?? size, range.single, 1, async (s, w, h, signal) => {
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
      return { notes: said, rgba: await grab([...HEAD, ...INPUT, '-i', `file:${outFile}`, '-map', '0:v:0', '-an', '-frames:v', '1', '-vf', pictureFilters(w, h, null, { matrix: 'bt709', range: 'tv' }, part), ...RAW_OUT], w * h * 4, signal), };
    } finally {
      await rm(outFile, { force: true }).catch(() => undefined);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, timeLimitMs);
  for (const n of made.notes) notes.add(n);
  // Voice in the part looked at that the transcripts have no words for, where the timeline plays it.
  const around = range.single ? Math.round(WORDS_AROUND_ONE_FRAME * fps) : 0;
  const voice = range.samples.length ? voiceNote(timelineUnheard(doc, range.samples[0].frame - around, range.single ? range.samples[0].frame + around : range.to), ' (timeline time)') : '';
  if (voice) notes.add(`${voice[0].toUpperCase()}${voice.slice(1)} (the words listed there are not all that is said).`);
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
    ...(req.area ? { area: req.area } : {}),
    notes: [...notes],
  };
}

// ------------------------------------------------------------------ the cuts of a timeline

/** The export's own notes, in this tool's words. */
const pictureNote = (n: string) => n.replace(/this preview/g, 'these pictures');

async function lookAtCuts(file: ProjectFile, req: LookRequest, env: PreviewEnv, timeLimitMs: number): Promise<LookResult> {
  const doc = req.timeline ? viewOf(file.doc, timelineByRef(file.doc, req.timeline).id) : file.doc;
  const id = activeTimelineId(doc);
  const fps = doc.settings.fps;
  const total = timelineDuration(doc);
  if (total <= 0) fail('The timeline is empty: there is no cut to look at.');
  const from = req.from === undefined ? 0 : toFrames(req.from, fps, 'from');
  const to = req.to === undefined ? total : toFrames(req.to, fps, 'to');
  if (to <= from) fail('to must be after from.');
  const began = Date.now();
  const size = { width: doc.settings.width, height: doc.settings.height };
  const all = timelineCuts(doc);
  const inRange = all.filter((c) => c.at >= from && c.at < to);
  const layout = cutSheetLayout(size.width / size.height);
  const most = Math.min(LOOK_MAX_CUTS, layout.rows * LOOK_MAX_CUT_SHEETS);
  let cuts = inRange.slice(0, most);
  const perCut = CUT_SIDE_TILES * 2;
  const label = (frame: number) => timeLabel(frame / fps, 2);
  const samples = cuts.flatMap((cut) => cutFrames(cut, fps).map((frame): Sample => ({ frame, seconds: frame / fps, label: label(frame) })));
  const viewed: ProjectFile = { ...file, doc };
  const notes = new Set<string>();
  let made: Awaited<ReturnType<typeof makePictures>> = { pictures: [], notes: [] };
  if (cuts.length) {
    // The range rendered for a cut: from its first frame shown to its last.
    const span = (i: number) => [samples[i * perCut].frame, samples[(i + 1) * perCut - 1].frame + 1] as const;
    // As for a timeline's frames: every file these ranges use must be one the host may read now, also for kept pictures.
    const there = new Set(cuts.flatMap((_, i) => doc.clips.filter((c) => c.start < span(i)[1] && clipEnd(c) > span(i)[0])).map((c) => c.id));
    const asked = structuredClone({ ...doc, clips: doc.clips.filter((c) => there.has(c.id)) });
    exportAnimations(asked);
    const real = await resolveUsedMedia(asked, env);
    const keyParts = ['cuts', doc.settings, doc.tracks, doc.clips, doc.media, [...real], Boolean(env.drawTexts), [...(env.cutouts?.(doc) ?? [])], cuts.map((c) => c.n)];
    const outFps = Math.min(60, Math.round(fps));
    const resolution = Math.min(size.width, size.height) > CUTS_RENDER_SHORT_SIDE ? ('1080p' as const) : ('project' as const);
    // When the time for one look runs low, no new cut is started: the finished ones are shown, the rest is for the next call.
    let slowest = 0;
    let cutBegan = 0;
    let finished = cuts.length;
    // One short render for each cut, read frame by frame while its tiles are made (they come in order, one at a time).
    let open: { cut: number; outFile: string; workDir: string; failed?: string } | null = null;
    const close = async () => {
      if (!open) return;
      await rm(open.outFile, { force: true }).catch(() => undefined);
      await rm(open.workDir, { recursive: true, force: true }).catch(() => undefined);
      open = null;
    };
    const index = new Map(samples.map((s, i) => [s, i]));
    try {
      made = await makePictures(
        env,
        keyParts,
        samples,
        size,
        false,
        1,
        async (s, w, h, signal) => {
          const i = Math.floor(index.get(s)! / perCut);
          const [start, end] = span(i);
          const said: string[] = [];
          if (i >= finished) return { rgba: LATER };
          if (open?.cut !== i) {
            await close();
            if (i > 0) slowest = Math.max(slowest, Date.now() - cutBegan);
            if (i > 0 && Date.now() - began + slowest * 1.5 + CUTS_TIME_RESERVE_MS > timeLimitMs) {
              finished = i;
              return { rgba: LATER };
            }
            cutBegan = Date.now();
            const work = `look-work-${randomBytes(6).toString('hex')}`;
            const now = (open = { cut: i, outFile: join(env.dir, `${work}.mp4`), workDir: join(env.dir, `${work}.work`) } as NonNullable<typeof open>);
            try {
              const slice = sliceDoc(viewed, start, end);
              const ready = await readyForExport(slice.doc, slice.notes, { ...env, signal });
              const exportNotes = await runExport(
                { doc: slice.doc, options: { ratio: 'project', resolution, fps: outFps, quality: 'small', dynamicRange: 'sdr', captions: 'video' }, texts: ready.texts, outFile: now.outFile, workDir: now.workDir, stamps: ready.stamps, ...(ready.cutouts ? { cutouts: ready.cutouts } : {}) },
                new LocalFfmpegTarget({ timeoutMs: 120_000, stallMs: 60_000 }),
                { progress: () => undefined },
                signal,
              );
              said.push(...[...slice.notes, ...exportNotes].map(pictureNote));
            } catch (e) {
              now.failed = e instanceof Error ? e.message : String(e);
            }
          }
          if (open?.failed) return { rgba: open.failed };
          // The frame of the render that shows this timeline frame: read from just before its own time.
          const k = Math.round(((s.frame - start) / fps) * outFps);
          return { notes: said, rgba: await grab([...HEAD, ...INPUT, ...(k > 0 ? ['-ss', ((k - 0.5) / outFps).toFixed(5)] : []), '-i', `file:${open!.outFile}`, '-map', '0:v:0', '-an', '-frames:v', '1', '-vf', pictureFilters(w, h, null, { matrix: 'bt709', range: 'tv' }), ...RAW_OUT], w * h * 4, signal) };
        },
        timeLimitMs,
        {
          layout,
          perSheet: layout.rows * perCut,
          compose: (first, tiles) => {
            const rows = cuts.slice(first / perCut, Math.min(finished, (first + tiles.length) / perCut));
            if (!rows.length) return null;
            return { ...composeCutSheet(layout, rows.map((cut, r) => ({ label: `#${cut.n} ${label(cut.at)}`, tiles: tiles.slice(r * perCut, (r + 1) * perCut).map((rgb, t) => ({ rgb, label: samples[first + r * perCut + t].label })) }))), count: rows.length * perCut };
          },
        },
      );
    } finally {
      await close();
    }
    for (const n of made.notes) notes.add(n);
    cuts = cuts.slice(0, finished);
  }
  const outOfTime = cuts.length < Math.min(most, inRange.length);
  // The facts, from the project as it is now (the pictures may be kept ones).
  const first = cuts[0]?.at ?? 0;
  const last = (cuts[cuts.length - 1]?.at ?? 0) + 1;
  // Only the sound at the cuts shown is asked for, the levels last: when many wait, the reader lets the oldest go.
  const asks = env.cutSound && cuts.length ? [...cuts.flatMap((c) => cutSoundAsks(doc, { from: c.at, to: c.at + 1 })), ...cutLevelAsks(doc, cuts)] : [];
  const none = new Map<string, Float32Array | null>();
  let stopWait = () => {};
  const canceled = new Promise<typeof none>((resolve) => {
    stopWait = () => resolve(none);
    env.signal?.addEventListener('abort', stopWait);
  });
  const read = asks.length && !env.signal?.aborted ? await Promise.race([env.cutSound!.samples(asks, CUTS_SOUND_WAIT_MS).catch(() => none), canceled]) : none;
  env.signal?.removeEventListener('abort', stopWait);
  if (env.signal?.aborted) fail(CANCELED);
  if (cuts.length && !env.cutSound) notes.add('The sound at the cuts cannot be read here, so no level is given and no sound cut is flagged.');
  const sound = (a: { key: string }) => read.get(a.key) ?? undefined;
  const report = cutReport(doc, cuts, { sound, words: (a, b) => timelineWords(doc, a, b), issues: cuts.length ? checkPacing(doc, { from: first, to: last, sound }) : [] });
  if (cuts.length && !doc.transcripts?.length) notes.add('No words are listed and no sentence is checked: no file here has a transcript yet. cutroom.generateCaptions on a clip makes one.');
  const shown = cuts.length ? `Cuts ${cuts[0].n} to ${cuts[cuts.length - 1].n}` : 'No cut';
  const rest = inRange[cuts.length];
  const why = outOfTime ? 'the time for one call ran out after them' : `one call shows at most ${most}`;
  let next = 0;
  return {
    timeline: { id, name: cleanLabel(timelineList(file.doc).find((t) => t.id === id)?.name ?? '', 80), seconds: Math.round(framesToSeconds(total, fps) * 1000) / 1000, fps, ...size },
    single: false,
    everyFrame: false,
    from: plainTime(from / fps),
    to: plainTime(Math.min(to, total) / fps),
    pictures: made.pictures.map((p) => ({ jpeg: p.jpeg, width: p.width, height: p.height, frames: samples.slice(next, (next += p.count)).map((s) => ({ at: s.label, seconds: Math.round(s.seconds * 1000) / 1000, frame: s.frame })) })),
    notes: [...notes],
    cuts: {
      ...report,
      track: cleanLabel(mainPictureTrack(doc)?.name ?? '', 40),
      inRange: inRange.length,
      onTimeline: all.length,
      // (A frame number: a time rounded to hundredths could name the frame before the cut.)
      ...(rest ? { next: `${shown} are shown, of ${inRange.length} in this range: ${why}. The next ones: { cuts: true, from: ${rest.at} }.` } : {}),
    },
  };
}

/** Look at a media file (`media`) or at a timeline. Throws CommandError with what to do when the request cannot be met. */
export async function lookAtFootage(file: ProjectFile, req: LookRequest, env: PreviewEnv, timeLimitMs = LOOK_TIME_LIMIT_MS): Promise<LookResult> {
  if (req.media !== undefined && !req.media.trim()) fail('media is empty. Pass the id or exact name of a file in Media (read_project lists them), or leave media out to look at the timeline.');
  if (req.timeline !== undefined && !req.timeline.trim()) fail('timeline is empty. Pass the id or name of a timeline, or leave it out for the one the person sees.');
  if (req.media !== undefined && req.timeline !== undefined) fail('Pass either media (a file in Media, in its own time) or timeline (what the viewer sees, in timeline time), not both.');
  if (!findTool('ffmpeg')) fail('ffmpeg was not found. Install ffmpeg to look at footage.');
  if (req.area) {
    const { x, y, width, height } = req.area;
    if (![x, y, width, height].every((v) => Number.isFinite(v) && v >= 0 && v <= 1) || width === 0 || height === 0) fail('area is a part of the picture in fractions from 0 to 1: { x, y, width, height }, with x and y its top left corner. The upper right quarter is { x: 0.5, y: 0, width: 0.5, height: 0.5 }.');
  }
  if (req.cuts) {
    if (req.media !== undefined || req.at !== undefined || req.area || req.frames !== undefined) fail('cuts shows the cuts of a timeline: pass only timeline, from and to with it.');
    return lookAtCuts(file, req, env, timeLimitMs);
  }
  return req.media !== undefined ? lookAtMedia(file, req, env, timeLimitMs) : lookAtTimeline(file, req, env, timeLimitMs);
}
