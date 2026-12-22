import { cutoutCovers, cutoutRange, mediaFrames, type Clip, type MediaItem, type TrackKind } from '../core';

/**
 * Remove background: what the editor, the main process, the job's utility process and the
 * locked page say to each other. The cut-out of a clip is two files made in the background
 * (src/main/cutout/job.ts), kept in Cutroom's data folder, never part of the project:
 *   - the MATTE (FFV1, grey, the model's size, frame j = source frame `from + j` at the project rate;
 *     a grey PNG for a still): the export multiplies the footage's alpha with it (the footage itself is
 *     never encoded again);
 *   - the PREVIEW COPY (VP9 with alpha in WebM, at most 720p, the same frames; a PNG with alpha for a
 *     still): the preview shows it instead of the file, a video's sound from the file in an element of
 *     its own.
 * Until both are made the clip shows its whole picture, with a note.
 */

/** Does this clip show a cut-out (Remove background on, a video or still image on a video track)? */
export function wantsCutout(clip: Clip, media: MediaItem | undefined, trackKind: TrackKind | undefined): boolean {
  return Boolean(clip.removeBg && media && (media.kind === 'video' || media.kind === 'image') && !media.animation && trackKind === 'video' && clip.mediaId);
}

/** A cut-out the editor asks for: a file, the source frames [from, to) at the project rate `fps` (a still: frame 0 only). */
export interface CutoutAsk {
  path: string;
  from: number;
  to: number;
  fps: number;
  /** A still image: one picture, whatever the clip's times. */
  still?: true;
}

/** The ask for a clip that has no cut-out yet (its frames with handles, or the whole short file). */
export function cutoutAsk(clip: Clip, media: MediaItem, fps: number): CutoutAsk {
  if (media.kind === 'image') return { path: media.path, from: 0, to: 1, fps, still: true };
  const r = cutoutRange(clip, mediaFrames(media.probe.durationSec, fps), fps);
  return { path: media.path, from: r.from, to: r.to, fps };
}

export const askKey = (a: CutoutAsk) => `${a.path}|${a.fps}|${a.from}|${a.to}${a.still ? '|still' : ''}`;

/** Does this ask hold the frames of a clip of its file at its rate? (A still's holds every clip of it.) */
export function askCovers(a: CutoutAsk, path: string, fps: number, clip: { in: number; out: number; hold?: boolean }): boolean {
  if (a.path !== path) return false;
  if (a.still) return true;
  return a.fps === fps && cutoutCovers(a, clip);
}

/** The first of these asks that holds the clip's frames, or null. */
export function coveringAsk<T extends CutoutAsk>(asks: Iterable<T>, clip: Clip, media: MediaItem, fps: number): T | null {
  for (const a of asks) if (askCovers(a, media.path, fps, clip) && Boolean(a.still) === (media.kind === 'image')) return a;
  return null;
}

/** An ask sent over IPC, checked: a path, whole frames in order, a frame rate. Null when it is not one. */
export function checkCutoutAsk(path: unknown, from: unknown, to: unknown, fps: unknown, still?: unknown): CutoutAsk | null {
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e8;
  if (typeof path !== 'string' || !path || path.length > 4096 || !whole(from) || !whole(to) || to <= from) return null;
  if (typeof fps !== 'number' || !(fps >= 1 && fps <= 240)) return null;
  if (still === true) return from === 0 && to === 1 ? { path, from, to, fps, still: true } : null;
  return { path, from, to, fps };
}

/** A made cut-out (the main process's answer). */
export interface CutoutFiles {
  /** The preview copy: WebM (VP9 with alpha) for a video, PNG with alpha for a still. */
  preview: string;
  /** The matte: FFV1 in Matroska for a video, a grey PNG for a still. */
  matte: string;
}

/** How far a cut-out is: in line, being made, made, failed, or stopped by the person (Tasks' Cancel). */
export type CutoutStatus = 'waiting' | 'working' | 'ready' | 'failed' | 'stopped';

/** One cut-out's state, as the main process sends it to the editor. */
export interface CutoutState {
  ask: CutoutAsk;
  status: CutoutStatus;
  /** 0 to 1 while working. */
  progress: number | null;
  /** Why it failed, in plain words. */
  error?: string;
  files?: CutoutFiles;
}

/** Where one cut-out is (Tasks rows carry it as their subject, so the editor can show progress). */
export function cutoutSubject(a: CutoutAsk): string {
  return `cutout:${askKey(a)}`;
}

// ---------------------------------------------------------------- the locked page

/** What the job tells the page when it starts. */
export interface CutoutPageJob {
  /** The model's input size (core/matte.ts modelSize). */
  modelWidth: number;
  modelHeight: number;
  /** The preview copy's size and rate (a still has no copy to encode). */
  previewWidth: number;
  previewHeight: number;
  fps: number;
  frames: number;
  /** onnxruntime's threads for WebAssembly (1 when the page is not cross-origin isolated). */
  threads: number;
}

/**
 * What the job's utility process sends the page over their MessagePort: the job first, then one piece of
 * work at a time (a picture to cut out, a frame to encode, the end), and `wrote` after each chunk of the
 * WebM it has written.
 */
export type CutoutToPage = { kind: 'job'; job: CutoutPageJob } | { kind: 'matte'; rgb: Uint8Array } | { kind: 'encode'; rgba: Uint8Array } | { kind: 'finish' } | { kind: 'stop' } | { kind: 'wrote' };

/** What the page sends back: ready (with the backend it runs on), a matte, an encoded frame, a chunk of the WebM, the end, a failure. */
export type CutoutFromPage =
  | { kind: 'ready'; backend: 'webgpu' | 'wasm'; threads: number }
  | { kind: 'matte'; alpha: Uint8Array }
  | { kind: 'encoded' }
  | { kind: 'chunk'; position: number; data: Uint8Array }
  | { kind: 'done'; size: number }
  | { kind: 'fail'; message: string };

/** The bridge the page's preload exposes as window.cutroomCutout (its MessagePort stays in the preload). */
export interface CutoutBridge {
  /** The next message from the job (waits until there is one). */
  next(): Promise<CutoutToPage>;
  /** Send a reply (not a chunk). */
  send(message: CutoutFromPage): void;
  /** One chunk of the WebM at its byte offset; resolves once the job has written it. */
  chunk(position: number, data: Uint8Array): Promise<void>;
}
