import { isAbsolute, join } from 'node:path';
import { kitGainParts, toneSource, type AudioKitInputs } from './audioKitPlan';
import {
  BLUR_FILL,
  clipEnd,
  clipOpacityAt,
  clipLength,
  clipPlacement,
  clipPlacementAt,
  crossfadeLead,
  GEOMETRY_PROPS,
  KEY_PROPS,
  hasKeys,
  hasPictureEffects,
  keyFrame,
  keySpan,
  keysOf,
  exactFps,
  fpsArg,
  fpsFraction,
  framesToSeconds,
  lookAt,
  rangeCuts,
  rangeSpan,
  sourceOffsetAt,
  timelineDuration,
  trackAudible,
  type Clip,
  type Doc,
  type Ease,
  type MediaItem,
  type Placement,
  fxAt,
  hexUnitRgb,
  textAnimMoves,
  textMotionAt,
  withTransitionFx,
} from '../../core';
import { BT709_TO_BT2020, type HdrTransfer } from '../../core/hdr';
import { colorReading, type ColorReading } from '../../shared/colorMatrix';
import { captionsInPicture, exportFrameSize, type ExportOptions, type ExportRatio, type ExportResolution, type Quality } from '../../shared/export';
import type { StepVideo } from './target';
import { FORMAT_WHITELIST } from '../ffprobe';
import { filterValue } from '../tonemap';
import { readFrames } from './frames';
import { curvePicture, curveGain, curveSound } from './curve';
import { HDR_FRAME_TAGS, HDR_TAGS, type HdrEncoder } from './hdrEncoder';
import { referenceSdrEncoder, type SdrEncoder } from './sdrEncoder';
import { SEGMENT_BYTES } from './atOnce';
import { pieceFor } from './hdrCopies';
import type { EffectRasterSet } from './effectRasters';
import { HDR_KEY_NOTE, keyStage, matteScale, multiplyAlpha, pictureEffects, shadowLayer, shadowShift, type EffectGraph } from './effectsPlan';

/**
 * The export as ffmpeg runs, built from the same core functions the preview
 * uses (timing, placement, colour, transitions, sound), so exported frames
 * match the preview. Pure: it lists the files to write, but touches none.
 *
 * The timeline is rendered in segments: each segment is one ffmpeg run with
 * only the clips it shows (so long projects never open hundreds of decoders),
 * writing H.264 video and float PCM sound. A last run joins the video
 * segments without re-encoding and encodes the joined sound once (the limiter
 * runs there, over the whole mix).
 *
 * Dynamic range. An SDR export blends 8-bit R'G'B' (BT.709) and
 * writes H.264; HDR clips are converted to SDR first (`toneMaps`). An HDR export blends the HLG
 * signal in 10 bits (Y'CbCr 4:4:4 with alpha, BT.2020) and writes HEVC Main 10:
 *   - an HLG clip keeps its own signal, untouched when it has no look;
 *   - a PQ clip becomes HLG (the same light on a 1000-nit display);
 *   - SDR clips, images, captions, text and colour fills are made exactly as in an SDR export (their
 *     looks included), then placed at HDR reference white (core/hdr.ts sdrToHlgPixel);
 *   - a look on an HDR clip (Filters, Adjust, keyframed color) is the same colour matrix, applied to
 *     the HLG signal (R'G'B', BT.2020), as the preview applies it to the picture it plays;
 *   - opacity, fades, crossfades and the blurred fill work on the HLG signal, as they work on the SDR
 *     signal in an SDR export.
 */

export type { ExportOptions, ExportRatio, ExportResolution, Quality };

/** A text clip drawn by the renderer's text renderer: the image the preview shows. */
export interface TextImage {
  clipId: string;
  /** PNG file written by the export job. */
  path: string;
  /** Box size in project pixels and its centre after the clip's offset. */
  width: number;
  height: number;
  cx: number;
  cy: number;
  scale: number;
  rotation: number;
  /** Word timing: the PNG holds several pictures; `states[k]` is the one on the clip's k-th frame. */
  sprite?: { cols: number; cells: number; states: readonly number[] };
  /** An animated clip's box at rest, which its motion (core textMotionAt) is placed from. */
  restWidth?: number;
  restHeight?: number;
}

/** What the export says when a clip's background is not removed (still being made, failed, or stopped). */
export function cutoutNote(doc: Pick<Doc, 'media'>, clip: Pick<Clip, 'mediaId'>, problem: 'working' | 'failed' | 'stopped' = 'working'): string {
  const m = doc.media.find((x) => x.id === clip.mediaId);
  const name = `"${m?.name ?? 'a clip'}"`;
  if (problem === 'failed') return `The background of ${name} couldn't be removed, so the export shows its whole picture. Retry is in Tasks.`;
  if (problem === 'stopped') return `The background removal of ${name} was stopped, so the export shows its whole picture. Retry is in Tasks.`;
  return `The background of ${name} is still being removed, so the export shows its whole picture. Export again when it is done (see Tasks).`;
}

export interface PlanInputs {
  /** Text images by clip id. */
  texts: readonly TextImage[];
  /** Full-quality reversed copies by clip id (frame j = source frame out - 1 - j). */
  reversed: ReadonlyMap<string, string>;
  /**
   * Clips whose reversed copy already plays at the clip's speed (reversedFrames): its frame k is
   * clip frame k, and it holds no other.
   */
  reversedAtSpeed?: ReadonlySet<string>;
  /**
   * HDR media (by media id), for an SDR export: the filters that convert each to SDR (from
   * src/main/tonemap.ts: the same ones the filmstrips use). Media not listed here are SDR, whatever
   * the project file says.
   */
  toneMaps?: ReadonlyMap<string, readonly string[]>;
  /** Options before the inputs that those filters need (libplacebo's Vulkan device). */
  toneMapGlobal?: readonly string[];
  /**
   * macOS, an SDR export: HDR media (by media id) whose picture is read from an SDR copy made by
   * Apple's engine (src/main/appleCopy.ts makeAppleExportCopy), the engine of the preview's copies,
   * so the export shows what the preview showed. The copy holds the part of the file the timeline
   * uses, every frame at its own time in the file; it is BT.709, so no tone map runs on it (its
   * colour reading is `colorIn`'s `sdr:<media id>`). Reversed clips read their reversed copies as before.
   */
  sdrCopies?: ReadonlyMap<string, string>;
  /**
   * The same, as several copies of one file: each holds the frames from `fromSec` to `toSec` of the
   * file (a part the timeline uses, with a margin), at their own times. A clip reads the piece that
   * holds all the frames it shows (src/main/export/hdrCopies.ts makes and keeps them).
   */
  sdrPieces?: ReadonlyMap<string, readonly SdrPiece[]>;
  /**
   * The same, for a clip that plays much faster than its footage (sparseFrames), by clip id: a copy
   * of only the frames it shows, at the clip's speed: its frame k is clip frame k. Its size and its
   * colour reading are the other copies' of that file (`sdr:<media id>`).
   */
  sdrClips?: ReadonlyMap<string, string>;
  /**
   * The size of a video's picture as the graph gets it, when that is not the file's own size: an
   * SDR copy made smaller because the timeline never shows the clip larger (`sdr:<media id>`), or
   * a tone map that writes a smaller picture (the media id). Placement is by fractions of the
   * picture, so a clip lands on the same pixels of the frame at either size.
   */
  pictureSizes?: ReadonlyMap<string, { width: number; height: number }>;
  /** What one segment's ffmpeg takes at most, in bytes (export/atOnce.ts); the usual amount when left out. */
  segmentBytes?: number;
  /**
   * Stills read from a display copy (by media id): HEIC / HEIF photos (src/main/heif.ts), whose
   * full-size sRGB JPEG with the orientation applied is what the preview shows.
   */
  stillCopies?: ReadonlyMap<string, string>;
  /**
   * How each video input's YUV is read (src/shared/colorMatrix.ts), by media id, and by `rev:<clip id>`
   * for a reversed clip's copy. A video missing here is read as untagged (BT.709, limited range).
   */
  colorIn?: ReadonlyMap<string, ColorReading>;
  /** What an HDR export needs (required when `options.dynamicRange` is "hdr"). */
  hdr?: HdrPlan;
  /** Folder for segments, filter graphs and lists (the job's own working folder). */
  workDir: string;
  /** How this ffmpeg reads a filter graph from a file. */
  graphFlag?: '-/filter_complex' | '-filter_complex_script';
  /** At most this many inputs (clips shown or heard) in one segment. */
  maxInputs?: number;
  /** At most this many timeline frames in one segment. */
  maxSegmentFrames?: number;
  /** This ffmpeg's alimiter can take back its look-ahead (`latency`, FFmpeg 5.1 and later). Default true. */
  limiterLatency?: boolean;
  /**
   * The sound stream of a media file, by media id, counted among its audio streams, for files with
   * two or more (main/soundStream.ts: a phone's spatial-audio clip holds a stream ffmpeg cannot
   * decode beside the stereo one). It is then named in the graph, the first one too.
   */
  soundStreams?: ReadonlyMap<string, number>;
  /** Audio kit: ducking envelopes and Enhance voice copies (export/audioKitPlan.ts). */
  audioKit?: AudioKitInputs;
  /**
   * Remove background's mattes by clip id (src/main/cutout/job.ts): a grey matte whose frame j
   * is source frame `from + j` at the project rate. The footage's alpha is multiplied by it, scaled to
   * the footage's size (bilinear, as the preview copy's alpha was). A clip with Remove background on
   * and no matte here shows its whole picture (the export says so in its notes).
   */
  cutouts?: ReadonlyMap<string, { matte: string; from: number }>;
  /** Why a clip's matte is missing (for its note); "working" when not listed. */
  cutoutProblems?: ReadonlyMap<string, 'working' | 'failed' | 'stopped'>;
  /** Mask and border pictures by clip id (export/effectRasters.ts prepareEffectRasters). */
  effects?: ReadonlyMap<string, EffectRasterSet>;
}

/** What an HDR export needs beyond the project (made by the job, src/main/export/job.ts). */
export interface HdrPlan {
  encoder: HdrEncoder;
  /** HDR media, by media id: how each picture is coded (as ffprobe reads the file now). Media not listed are SDR. */
  sources: ReadonlyMap<string, HdrTransfer>;
  /** The 1D LUT files (core/hdr.ts): an SDR signal to light, SDR light to HLG, PQ to HLG. */
  luts: { sdrDecode: string; lightToHlg: string; pqToHlg: string };
}

/**
 * The end of an SDR export's picture: R'G'B' to BT.709 Y'CbCr in limited range (the matrix is named,
 * never left to ffmpeg's guess by picture size), and the same said on the frames, since ffmpeg writes
 * a file's colour tags from its frames.
 */
const SDR_OUT = ['scale=out_color_matrix=bt709:out_range=tv', 'format=yuv420p', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv'];

/** The picture format an HDR export blends in: the HLG signal as 10-bit Y'CbCr 4:4:4 with alpha (BT.2020, limited range). */
const HDR_LAYER = 'yuva444p10le';
/** R'G'B' (HLG, BT.2020; float or 16-bit) to the HDR layer format. The 16-bit step clamps what a look pushed outside 0..1. */
const HDR_FROM_RGB = ['format=gbrap16le', 'scale=out_color_matrix=bt2020:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int', `format=${HDR_LAYER}`, HDR_FRAME_TAGS];

/**
 * ffmpeg's lut filters may work in 16 bits whatever they are given, so their expressions are written
 * with `maxval` and `minval` (right at any depth), and the format is named again after them.
 * FULL_ALPHA: an alpha that came from 8 bits is 1020 of 1023 when full; this makes full exactly full.
 */
const FULL_ALPHA = "lut=a='min(val*1023/1020,maxval)'";

/**
 * An SDR picture (8-bit R'G'B' with alpha, BT.709: a clip after its look, an image, a caption, a colour)
 * as an HDR layer: SDR white at HDR reference white (core/hdr.ts sdrToHlgPixel). The alpha is kept
 * (and full alpha is made exactly full again: FULL_ALPHA).
 */
export function sdrToHdrLayer(h: HdrPlan): string[] {
  const m = BT709_TO_BT2020.map((v) => v.toFixed(8));
  return [
    'format=gbrapf32le',
    `lut1d=file=${filterValue(h.luts.sdrDecode)}:interp=linear`,
    `colorchannelmixer=rr=${m[0]}:rg=${m[1]}:rb=${m[2]}:gr=${m[3]}:gg=${m[4]}:gb=${m[5]}:br=${m[6]}:bg=${m[7]}:bb=${m[8]}`,
    `lut1d=file=${filterValue(h.luts.lightToHlg)}:interp=linear`,
    ...HDR_FROM_RGB,
    FULL_ALPHA,
    `format=${HDR_LAYER}`,
  ];
}

/** One SDR copy of a part of an HDR file (PlanInputs.sdrPieces). */
export interface SdrPiece {
  path: string;
  /** The part of the file it holds, in seconds of the file's own time. */
  fromSec: number;
  toSec: number;
}

export interface PlanFile {
  path: string;
  content: string;
}

export interface PlanStep {
  /** ffmpeg arguments (the joining step); a segment builds its own with `build`. */
  args?: string[];
  /**
   * A segment: its ffmpeg arguments and the files they read (its filter graph), built when the step is
   * about to run. The runner writes the files, runs ffmpeg, then deletes them. An SDR segment is
   * encoded by `encoder` when one is named, else by the reference encoder (export/sdrEncoder.ts):
   * the canonical form, which a render machine rewrites for its own hardware.
   */
  build?: (encoder?: SdrEncoder) => { args: string[]; files: PlanFile[]; ends?: (number | undefined)[] };
  /** Output frames this step writes (for progress); the joining step writes none of its own. */
  frames: number;
  /** An SDR segment: what the target needs to pick its encoder and to run segments side by side (export/target.ts). */
  video?: StepVideo;
}

export interface ExportPlan {
  steps: PlanStep[];
  /** Files to write before running the steps. */
  files: PlanFile[];
  /** Frames in the export (at the output frame rate). */
  frames: number;
  fps: number;
  /** Timeline frame ranges of the segments. */
  segments: { from: number; to: number }[];
  /** Things the export could not do as asked (shown to the user). */
  notes: string[];
}

/**
 * On the mix: loud passages (clips up to 200%) are held under full scale instead of clipping. Matches the
 * preview's compressor. `latency=1` takes back the limiter's 5 ms look-ahead, so the sound stays on its
 * frames (without it every sound, fade and volume keyframe came 5 ms late).
 */
export const MASTER_LIMITER = 'alimiter=limit=0.97:attack=5:release=50:level=0:latency=1';

/**
 * The master limiter for this ffmpeg. Builds before FFmpeg 5.1 have no `latency`: there the sound is
 * moved 5 ms earlier by hand (the look-ahead cut from its start, its end padded), the same result.
 */
export function masterLimiter(latency: boolean): string {
  return latency ? MASTER_LIMITER : 'alimiter=limit=0.97:attack=5:release=50:level=0,atrim=start=0.005,asetpts=PTS-STARTPTS,apad=pad_dur=0.005';
}
const SAMPLE_RATE = 48000;
const MAX_INPUTS = 16;
/** Never more inputs than this in one ffmpeg run (a moment with very many clips, or long segments). */
export const HARD_MAX_INPUTS = 64;

/**
 * Input options for an SDR copy of part of a file (PlanInputs.sdrCopies): its frames keep the
 * original's times, so the copy starts later than 0. ffmpeg counts `-ss` from a file's first frame
 * unless told that it is a time in the file; with this, readFrames reads the copy exactly as it
 * reads the original.
 */
export const COPY_TIMES: readonly string[] = ['-seek_timestamp', '1'];
const MAX_SEGMENT_SEC = 20;

/** Output frame size for a ratio at a resolution (even numbers, as H.264 needs): core/exportSize.ts. */
export function outputSize(options: Pick<ExportOptions, 'ratio' | 'resolution'>, W: number, H: number): { w: number; h: number } {
  return exportFrameSize(options.ratio, options.resolution, W, H);
}

const fix = (v: number) => (Math.round(v * 1e6) / 1e6).toString();
const rad = (deg: number) => fix((deg * Math.PI) / 180);

/** atempo takes 0.5 to 2 per step; chain steps for other speeds (pitch kept, as in the preview). */
export function atempoChain(speed: number): string {
  const parts: string[] = [];
  let s = speed;
  while (s > 2) {
    parts.push('atempo=2');
    s /= 2;
  }
  while (s < 0.5) {
    parts.push('atempo=0.5');
    s /= 0.5;
  }
  parts.push(`atempo=${fix(s)}`);
  return parts.join(',');
}

/** A stretch of a clip's picture with one look and one opacity: stream frames [a, b) (frame j = clip frame kFrom + j). */
export interface Stretch {
  a: number;
  b: number;
  look: { m: number[]; offset: number[] } | null;
  opacity: number;
}

/** ffmpeg's colorchannelmixer takes gains from -2 to 2. */
const MIX_LIMIT = 2;
/** At most this many doubling stages: the core limits any stack of looks to a gain of 2^17 (MAX_LOOK_GAIN). */
export const MAX_DOUBLINGS = 16;

/**
 * The looks of a picture's stretches as colorchannelmixer stages that ffmpeg accepts for ANY
 * allowed look, in a bounded number of filters. Each stretch's look is ONE matrix already (the core's
 * lookAt composes the clip's look with its part looks, as the preview's SVG filter does). The picture
 * is in 32-bit float with an opaque alpha, so nothing clamps between stages: every stretch divides its
 * matrix and offset (on the alpha column) by the same 2^k so each gain is within ±2 (a stretch without a
 * look gets 1/2^k), then k shared stages multiply everything by 2 again. One clamp at the end, as in
 * the preview. So a clip needs one stage per stretch plus at most MAX_DOUBLINGS, however looks stack.
 */
export function mixStages(stretches: readonly Pick<Stretch, 'a' | 'b' | 'look'>[]): string[] {
  const looked = stretches.filter((st) => st.look);
  if (!looked.length) return [];
  const big = Math.max(...looked.flatMap((st) => [...st.look!.m, ...st.look!.offset].map(Math.abs)));
  let k = 0;
  while (big / 2 ** k > MIX_LIMIT && k < MAX_DOUBLINGS) k += 1;
  const s = 2 ** k;
  const whole = stretches.length === 1;
  const out: string[] = [];
  for (const st of stretches) {
    if (!st.look && k === 0) continue;
    const look = st.look ?? { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0] };
    const m = look.m.map((v) => v / s);
    const o = look.offset.map((v) => v / s);
    // Never past ffmpeg's range: the core's cap keeps every look within 2^17 = 2 * 2^MAX_DOUBLINGS.
    if (Math.max(...[...m, ...o].map(Math.abs)) > MIX_LIMIT + 1e-9) throw new Error('A color change is stronger than Cutroom can export. Remove a few adjustments on that clip.');
    const f = (v: number) => fix(v);
    const en = whole ? '' : `:enable='between(n,${st.a},${st.b - 1})'`;
    out.push(`colorchannelmixer=rr=${f(m[0])}:rg=${f(m[1])}:rb=${f(m[2])}:ra=${f(o[0])}:gr=${f(m[3])}:gg=${f(m[4])}:gb=${f(m[5])}:ga=${f(o[1])}:br=${f(m[6])}:bg=${f(m[7])}:bb=${f(m[8])}:ba=${f(o[2])}:aa=1${en}`);
  }
  for (let i = 0; i < k; i += 1) out.push('colorchannelmixer=rr=2:gg=2:bb=2');
  return out;
}

/**
 * The looks of a picture's stretches: to float with an opaque alpha, the stages (mixStages), then
 * back to 8 bits (the one clamp, as in the preview). Empty when nothing changes. The caller puts the
 * picture's own alpha back.
 */
export function lookFilters(stretches: readonly Pick<Stretch, 'a' | 'b' | 'look'>[]): string[] {
  const stages = mixStages(stretches);
  return stages.length ? ['format=gbrp', 'format=gbrapf32le', ...stages, 'format=gbrp'] : [];
}

/**
 * The looks of an HDR clip in an HDR export: the same stages, on the HLG signal (float R'G'B',
 * BT.2020). The clamp comes when the picture goes to the HDR layer format (HDR_FROM_RGB).
 */
export function hdrLookFilters(stretches: readonly Pick<Stretch, 'a' | 'b' | 'look'>[]): string[] {
  const stages = mixStages(stretches);
  return stages.length ? ['format=gbrapf32le', ...stages] : [];
}

/**
 * Transition ramps as fade filters, frame for frame the same as the core's
 * pictureAt. The picture stream's frame j is clip frame (kFrom + j); the fades
 * read a time shifted so frame j gets ramp step (kFrom + lead + j + 1).
 */
export function rampFilters(clip: Clip, fps: number, kFrom = -crossfadeLead(clip)): string[] {
  const sec = (f: number) => fix(framesToSeconds(f, fps));
  const lead = crossfadeLead(clip);
  const len = clipLength(clip);
  const out: string[] = [];
  // (A transition effect draws its own opacity, through the clip's opacity: core/transitionFx.ts.)
  if (lead > 0 && kFrom < 0 && !clip.transitionIn?.effect) out.push(`fade=t=in:st=0:d=${sec(lead + 1)}:alpha=1`);
  if (clip.transitionIn?.kind === 'fadeBlack' && kFrom < clip.transitionIn.length) out.push(`fade=t=in:st=${sec(lead)}:d=${sec(clip.transitionIn.length + 1)}`);
  if (clip.transitionOut?.kind === 'fadeBlack') {
    const n = clip.transitionOut.length;
    out.push(`fade=t=out:st=${sec(len - n + lead)}:d=${sec(n + 1)}`);
  }
  if (!out.length) return [];
  const shift = kFrom + lead + 1;
  return [`setpts=PTS+${shift}/((${fpsArg(fps)})*TB)`, ...out, `setpts=PTS-${shift}/((${fpsArg(fps)})*TB)`];
}

/**
 * The source frames a reversed clip shows, one per clip frame, when its copy can hold just those: it
 * plays faster than its footage all the way (no frame shows twice) and nothing crossfades into it
 * (that reads frames before its first). Null: its copy holds the whole range.
 */
export function reversedFrames(clip: Clip): number[] | null {
  if (!clip.reverse || clip.hold || crossfadeLead(clip) > 0) return null;
  const count = clipEnd(clip) - clip.start;
  if (!(count > 0) || count >= clip.out - clip.in) return null;
  const frames: number[] = [];
  for (let k = 0; k < count; k += 1) {
    const f = clip.out - 1 - sourceOffsetAt(clip, k);
    if (f < clip.in || (k > 0 && f >= frames[k - 1])) return null;
    frames.push(f);
  }
  return frames;
}

/**
 * From this many source frames per frame shown, an HDR clip's SDR copy holds only the frames shown:
 * Apple's engine takes about four times as long for a frame on its own as for one in a row.
 */
const SPARSE_FROM = 6;

/**
 * The source frames a forward clip shows, one per clip frame, when its SDR copy is made from just
 * those: it plays much faster than its footage, no frame shows twice, nothing crossfades into it
 * (that reads frames before its first), and its background stays (a matte is read by source frames).
 */
export function sparseFrames(clip: Clip): number[] | null {
  if (clip.reverse || clip.hold || clip.removeBg || crossfadeLead(clip) > 0) return null;
  const count = clipEnd(clip) - clip.start;
  if (!(count > 0) || clip.out - clip.in < count * SPARSE_FROM) return null;
  const frames: number[] = [];
  for (let k = 0; k < count; k += 1) {
    const f = clip.in + sourceOffsetAt(clip, k);
    if (f >= clip.out || (k > 0 && f <= frames[k - 1])) return null;
    frames.push(f);
  }
  return frames;
}

/** The core's source offset for clip frame k (toClipTime without the in point or reversal). */
function sourceOffset(clip: Clip, k: number): number {
  return sourceOffsetAt(clip, k);
}

/**
 * The part of a placed picture inside the frame (with a small margin): the
 * source rectangle to crop and where its centre lands. Cropping before scaling
 * means a big zoom never builds a giant frame. Null when nothing shows.
 */
export function visibleRegion(
  crop: { x: number; y: number; w: number; h: number },
  w: number,
  h: number,
  cx: number,
  cy: number,
  rotation: number,
  W: number,
  H: number,
): { src: { x: number; y: number; w: number; h: number }; w: number; h: number; cx: number; cy: number } | null {
  const th = (rotation * Math.PI) / 180;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const m = 2;
  const pts = [
    [-m, -m],
    [W + m, -m],
    [-m, H + m],
    [W + m, H + m],
  ].map(([X, Y]) => [(X - cx) * c + (Y - cy) * s, -(X - cx) * s + (Y - cy) * c]);
  const x0 = Math.max(-w / 2, Math.min(...pts.map((p) => p[0])));
  const x1 = Math.min(w / 2, Math.max(...pts.map((p) => p[0])));
  const y0 = Math.max(-h / 2, Math.min(...pts.map((p) => p[1])));
  const y1 = Math.min(h / 2, Math.max(...pts.map((p) => p[1])));
  if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null;
  if (x0 <= -w / 2 + 0.5 && x1 >= w / 2 - 0.5 && y0 <= -h / 2 + 0.5 && y1 >= h / 2 - 0.5) return { src: crop, w, h, cx, cy };
  // Snap the crop outwards to whole source pixels, then place that exact part.
  const kx = crop.w / w;
  const ky = crop.h / h;
  const sx0 = Math.max(crop.x, Math.floor(crop.x + (x0 + w / 2) * kx));
  const sx1 = Math.min(crop.x + crop.w, Math.ceil(crop.x + (x1 + w / 2) * kx));
  const sy0 = Math.max(crop.y, Math.floor(crop.y + (y0 + h / 2) * ky));
  const sy1 = Math.min(crop.y + crop.h, Math.ceil(crop.y + (y1 + h / 2) * ky));
  const lx0 = (sx0 - crop.x) / kx - w / 2;
  const lx1 = (sx1 - crop.x) / kx - w / 2;
  const ly0 = (sy0 - crop.y) / ky - h / 2;
  const ly1 = (sy1 - crop.y) / ky - h / 2;
  const mx = (lx0 + lx1) / 2;
  const my = (ly0 + ly1) / 2;
  return { src: { x: sx0, y: sy0, w: sx1 - sx0, h: sy1 - sy0 }, w: lx1 - lx0, h: ly1 - ly0, cx: cx + mx * c - my * s, cy: cy + mx * s + my * c };
}

/**
 * A value per frame as an ffmpeg expression: the frame index is worked out from the
 * frame's own time (round(t * rate)), and the value found by a balanced tree of comparisons over the
 * runs of equal values, so a filter reads exactly the number Cutroom worked out for that frame (the
 * same one the preview uses). Built only from numbers. `first` is the index of values[0].
 */
export function frameTable(values: readonly number[], first: number, rate: string): string {
  const runs: { at: number; v: string }[] = [];
  values.forEach((v, i) => {
    const s = fix(v);
    if (!runs.length || runs[runs.length - 1].v !== s) runs.push({ at: first + i, v: s });
  });
  if (runs.length === 0) return '0';
  if (runs.length === 1) return runs[0].v;
  const node = (lo: number, hi: number): string => {
    if (lo === hi) return runs[lo].v;
    const mid = (lo + hi + 1) >> 1;
    return `if(lt(ld(0),${runs[mid].at}),${node(lo, mid - 1)},${node(mid, hi)})`;
  };
  return `st(0,round(t*(${rate})));${node(0, runs.length - 1)}`;
}

/** Runs of true values as an enable expression on the frame count n (frame index first + i). */
export function frameRuns(on: readonly boolean[], first: number): string | null {
  const parts: string[] = [];
  let start = -1;
  for (let i = 0; i <= on.length; i += 1) {
    if (i < on.length && on[i]) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      parts.push(`between(n,${first + start},${first + i - 1})`);
      start = -1;
    }
  }
  return parts.length ? parts.join('+') : null;
}

/** An easing as an ffmpeg expression of u (0 to 1), the same curves as the core's easeValue. */
function easeExpr(e: Ease | undefined, u: string): string {
  switch (e ?? 'inOut') {
    case 'linear':
      return u;
    case 'in':
      return `pow(${u}\,3)`;
    case 'out':
      return `(1-pow(1-${u}\,3))`;
    default:
      return `if(lt(${u}\,0.5)\,4*pow(${u}\,3)\,1-pow(2-2*${u}\,3)/2)`;
  }
}

/**
 * A clip's keyframed volume as an expression of the continuous clip frame K (audio plays forwards,
 * never held): the footage position is in + K x speed, eased between keyframes exactly as the core's
 * volumeAt. Only the stretches between keyframes that touch clip frames [kFrom, kTo) (this segment)
 * are in it, found by a balanced tree of comparisons, so a hundred keyframes nest about seven deep
 * (ffmpeg's expression parser stops at about a hundred levels). Its commas are written "\," as the
 * volume stage's other ramps are; inside volume='...' ffmpeg reads them as plain commas.
 */
export function volumeKeyExpr(clip: Clip, K: string, kFrom = -Infinity, kTo = Infinity): string | null {
  const list = keysOf(clip, 'volume');
  if (!list) return null;
  const ks = list.map((k) => keyFrame(clip, k.at) - clip.start);
  const n = list.length;
  // Region -1 is before the first keyframe, region i (0 to n-2) from keyframe i to i+1, region n-1 after the last.
  const start = (r: number) => (r < 0 ? -Infinity : ks[r]);
  const end = (r: number) => (r >= n - 1 ? Infinity : ks[r + 1]);
  const value = (r: number): string => {
    if (r < 0) return fix(list[0].value);
    if (r >= n - 1) return fix(list[n - 1].value);
    const a = list[r];
    const b = list[r + 1];
    const u = `((${K}-${fix(ks[r])})/${fix(ks[r + 1] - ks[r])})`;
    return `(${fix(a.value)}+${fix(b.value - a.value)}*${easeExpr(a.ease, u)})`;
  };
  const regions: number[] = [];
  for (let r = -1; r <= n - 1; r += 1) if (end(r) > kFrom && start(r) < kTo) regions.push(r);
  if (!regions.length) return fix(list[0].value);
  const node = (lo: number, hi: number): string => {
    if (lo === hi) return value(regions[lo]);
    const mid = (lo + hi + 1) >> 1;
    return `if(lt(${K}\,${fix(start(regions[mid]))})\,${node(lo, mid - 1)}\,${node(mid, hi)})`;
  };
  return node(0, regions.length - 1);
}

/** Opacity stages for a picture's stretches: one per run of stretches with the same opacity under 1. */
export function opacityStages(stretches: readonly Pick<Stretch, 'a' | 'b' | 'opacity'>[], hdr = false): string[] {
  const runs: { a: number; b: number; opacity: number }[] = [];
  for (const st of stretches) {
    const prev = runs[runs.length - 1];
    if (prev && prev.b === st.a && prev.opacity === st.opacity) prev.b = st.b;
    else runs.push({ a: st.a, b: st.b, opacity: st.opacity });
  }
  const whole = runs.length === 1;
  // (The HDR layer is Y'CbCr: its alpha plane is scaled with lut, which leaves the other planes as they are.)
  const stages = runs.filter((r) => r.opacity < 1).map((r) => `${hdr ? `lut=a='val*${fix(r.opacity)}'` : `colorchannelmixer=aa=${fix(r.opacity)}`}${whole ? '' : `:enable='between(n,${r.a},${r.b - 1})'`}`);
  return hdr && stages.length ? [...stages, `format=${HDR_LAYER}`] : stages;
}

/** How far apart two looks are, as the most any output channel can move (0 to 1 input values). */
function lookDistance(a: { m: number[]; offset: number[] } | null, b: { m: number[]; offset: number[] } | null): number {
  const I = { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0] };
  const x = a ?? I;
  const y = b ?? I;
  let worst = 0;
  for (let r = 0; r < 3; r += 1) {
    let d = Math.abs(x.offset[r] - y.offset[r]);
    for (let c = 0; c < 3; c += 1) d += Math.abs(x.m[r * 3 + c] - y.m[r * 3 + c]);
    worst = Math.max(worst, d);
  }
  return worst;
}

/** A stretch's look or opacity may differ from a frame's by at most this (one 8-bit step at the most). */
export const STRETCH_STEP = 1 / 255;

/**
 * A picture's stretches: runs of frames that get one look and one opacity (the core's lookAt and
 * clipOpacityAt). They are cut where an edit on part of the clip starts or ends, and, where the color
 * or opacity is keyframed, where the value has moved one 8-bit step from the stretch's first frame (so
 * every frame is within 1/255 of its own value). So the number of stages follows how far the value
 * travels, never the number of frames or the frame rate: a one-hour grey drain is a few hundred
 * stages, and the frames of a fast drain at 240 fps share stages when their values do.
 */
export function pictureStretches(clip: Clip): { from: number; to: number; look: { m: number[]; offset: number[] } | null; opacity: number }[] {
  const edges = [clip.start - crossfadeLead(clip), ...rangeCuts(clip), clipEnd(clip)];
  const moving = keySpan(clip, KEY_PROPS.filter((k) => k !== 'volume' && !GEOMETRY_PROPS.includes(k)));
  const out: { from: number; to: number; look: { m: number[]; offset: number[] } | null; opacity: number }[] = [];
  const push = (from: number, to: number) => {
    const look = lookAt(clip, from);
    const opacity = clipOpacityAt(clip, from);
    const prev = out[out.length - 1];
    if (prev && prev.to === from && prev.opacity === opacity && lookDistance(prev.look, look) === 0) prev.to = to;
    else out.push({ from, to, look, opacity });
  };
  for (let i = 0; i + 1 < edges.length; i += 1) {
    const a = edges[i];
    const b = edges[i + 1];
    const m0 = moving ? Math.max(a, moving.from) : b;
    const m1 = moving ? Math.min(b, moving.to + 1) : b;
    if (m1 <= m0) {
      push(a, b);
      continue;
    }
    if (m0 > a) push(a, m0);
    // Inside the moving span: walk the frames (a loop, never a list of every frame).
    let start = m0;
    let look = lookAt(clip, m0);
    let opacity = clipOpacityAt(clip, m0);
    for (let f = m0 + 1; f < m1; f += 1) {
      const l = lookAt(clip, f);
      const o = clipOpacityAt(clip, f);
      if (lookDistance(look, l) > STRETCH_STEP || Math.abs(o - opacity) > STRETCH_STEP) {
        out.push({ from: start, to: f, look, opacity });
        start = f;
        look = l;
        opacity = o;
      }
    }
    out.push({ from: start, to: m1, look, opacity });
    if (m1 < b) push(m1, b);
  }
  return out;
}

/** Most pixels an animated picture may be scaled to before it is placed (several frame sizes). */
const ANIMATED_BUDGET = 4;

type Rect = { x: number; y: number; w: number; h: number };

/** Where a keyframed picture is on each frame [a, b): the core's placement and the part of it in view. */
export interface FramePlace {
  p: Placement;
  v: ReturnType<typeof visibleRegion>;
}
export function animatedFrames(clip: Clip, m: MediaItem, settings: Doc['settings'], a: number, b: number): FramePlace[] {
  const per: FramePlace[] = [];
  for (let f = a; f < b; f += 1) {
    const p = clipPlacementAt(clip, m, settings, f);
    per.push({ p, v: visibleRegion(p.crop, p.w, p.h, p.cx, p.cy, p.rotation, settings.width, settings.height) });
  }
  return per;
}

function unionRect(r: Rect | null, s: Rect): Rect {
  if (!r) return { ...s };
  const x0 = Math.min(r.x, s.x);
  const y0 = Math.min(r.y, s.y);
  return { x: x0, y: y0, w: Math.max(r.x + r.w, s.x + s.w) - x0, h: Math.max(r.y + r.h, s.y + s.h) - y0 };
}

/**
 * Frames of a keyframed picture in groups (each group is one branch of the graph): the part of the
 * footage any frame of a group shows (their union, `U`) is cut out once, so a zoom never builds a
 * giant frame. A group grows while its union at its largest zoom (`k`) costs at most four frame sizes,
 * or twice the costliest single frame (a turned, zoomed picture can cost more than four frames on
 * its own: never one group a frame for that). `turns`: some frame is turned (its cost is its diagonal).
 */
export function frameGroups(per: readonly FramePlace[], W: number, H: number): { groups: { from: number; to: number; U: Rect; k: number }[]; turns: boolean } {
  const turns = per.some((x) => x.v && Math.abs(x.p.rotation) > 1e-9);
  const cost = (r: Rect, k: number) => (turns ? r.w * r.w + r.h * r.h : r.w * r.h) * k * k;
  let single = 0;
  for (const x of per) if (x.v) single = Math.max(single, cost(x.v.src, x.p.w / x.p.crop.w));
  const budget = Math.max(ANIMATED_BUDGET * W * H, 2 * single);
  const groups: { from: number; to: number; U: Rect; k: number }[] = [];
  let cur: { from: number; to: number; U: Rect; k: number } | null = null;
  for (let j = 0; j < per.length; j += 1) {
    const v = per[j].v;
    if (!v) continue;
    const k = per[j].p.w / per[j].p.crop.w;
    if (cur) {
      const U = unionRect(cur.U, v.src);
      const kk = Math.max(cur.k, k);
      if (cost(U, kk) <= budget) {
        cur = { from: cur.from, to: j + 1, U, k: kk };
        continue;
      }
      groups.push(cur);
    }
    cur = { from: j, to: j + 1, U: { ...v.src }, k };
  }
  if (cur) groups.push(cur);
  return { groups, turns };
}

/** Most groups of one keyframed picture in one segment; past it the segment is cut in time. */
export const MAX_GROUPS_PER_SEGMENT = 8;
/** Most colour or opacity stages a segment's pictures may have together; past it the segment is cut in time. */
export const MAX_STAGES_PER_SEGMENT = 400;

/**
 * Input options for a still image: one named file only, never a file-name
 * pattern (a "%d" in a name must not read sibling files). GIFs use their own
 * demuxer (which has no patterns); other stills the image reader with patterns off.
 */
export function stillInput(path: string, codec: string | undefined): string[] {
  if (codec === 'gif' || /\.gif$/i.test(path)) return ['-f', 'gif'];
  return ['-f', 'image2', '-pattern_type', 'none'];
}

/** Rational form of a frame rate (29.97 -> 30000/1001). */
function rational(fps: number): [number, number] {
  const exact = fpsFraction(fps);
  if (Number.isInteger(exact.num)) return [exact.num, exact.den];
  for (const d of [1, 2, 4, 5, 8, 10, 100, 1000]) {
    const n = Math.round(fps * d);
    if (Math.abs(n / d - fps) < 1e-6) return [n, d];
  }
  return [Math.round(fps * 1000), 1000];
}
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** Timeline frames per segment step so segment edges land on output frames too. */
export function segmentUnit(projectFps: number, outFps: number): number {
  const [fn, fd] = rational(projectFps);
  const [on, od] = rational(outFps);
  const a = fn * od;
  const b = fd * on;
  return a / gcd(a, b);
}

interface Usage {
  from: number;
  to: number;
}

/**
 * Split the timeline into segments of at most `maxFrames`, each showing or
 * playing at most `maxInputs` clips (a moment with more than that gets a short
 * segment of its own). Edges are multiples of `unit`.
 */
export function chooseSegments(uses: readonly Usage[], total: number, unit: number, maxInputs: number, maxFrames: number): { from: number; to: number }[] {
  const sorted = [...uses].sort((a, b) => a.from - b.from);
  const edges = [...new Set(uses.flatMap((u) => [u.from, u.to]))].sort((a, b) => a - b);
  const snap = (v: number) => Math.floor(v / unit) * unit;
  const count = (s: number, e: number) => {
    let n = 0;
    for (const u of sorted) {
      if (u.from >= e) break;
      if (u.to > s) n += 1;
    }
    return n;
  };
  const out: { from: number; to: number }[] = [];
  let s = 0;
  const maxF = Math.max(unit, snap(maxFrames));
  while (s < total) {
    let e = Math.min(total, s + maxF);
    while (count(s, e) > maxInputs) {
      // Shrink to the last clip edge before e (or halve), on the unit grid.
      const prev = edges.filter((x) => x > s && x < e).pop();
      let next = prev !== undefined ? snap(prev) : snap(s + (e - s) / 2);
      if (next <= s) next = snap(s + (e - s) / 2);
      if (next <= s) break;
      e = next;
    }
    if (e <= s) e = Math.min(total, s + unit);
    out.push({ from: s, to: e });
    s = e;
  }
  return out;
}

/** Segments cut at these timeline frames (those inside a segment). */
export function cutSegments(segments: readonly { from: number; to: number }[], cuts: readonly number[]): { from: number; to: number }[] {
  if (!cuts.length) return [...segments];
  const at = [...new Set(cuts)].sort((x, y) => x - y);
  const out: { from: number; to: number }[] = [];
  for (const seg of segments) {
    let from = seg.from;
    for (const c of at) {
      if (c > from && c < seg.to) {
        out.push({ from, to: c });
        from = c;
      }
    }
    out.push({ from, to: seg.to });
  }
  return out;
}

/**
 * Is a picture placed per frame on timeline frames [a, b)? Keyframed placement (the whole clip), or a
 * transition effect whose frames meet [a, b) (only there; the rest of the clip as usual).
 */
export function perFrameIn(clip: Clip, a: number, b: number): boolean {
  if (hasKeys(clip, GEOMETRY_PROPS)) return true;
  return Boolean(clip.tfx?.some((w) => w.from < b && w.from + w.fx.length > a));
}

/** Cut segments in two (on the unit grid) while `heavy` says one is too much for one run. */
export function refineSegments(segments: readonly { from: number; to: number }[], unit: number, heavy: (from: number, to: number) => boolean): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const todo = [...segments].reverse();
  while (todo.length) {
    const seg = todo.pop()!;
    if (seg.to - seg.from > unit && heavy(seg.from, seg.to)) {
      let mid = Math.floor((seg.from + (seg.to - seg.from) / 2) / unit) * unit;
      if (mid <= seg.from) mid = seg.from + unit;
      if (mid < seg.to) {
        todo.push({ from: mid, to: seg.to }, { from: seg.from, to: mid });
        continue;
      }
    }
    out.push(seg);
  }
  return out;
}

/**
 * The blur, tint and RGB split of a transition effect on a picture's frames [a, a + per.length)
 * (stream frame j is timeline frame a + j), as filter stages switched on per run of frames with the
 * same value. Values come from the core (fxAt), as the preview's filter's do; blur and split are in
 * project pixels there, so they are divided by the frame's scale (the stream is the footage's own size).
 * An HDR export leaves out the tint and the split (fxNotes says so).
 */
export function fxStages(clip: Clip, a: number, per: readonly Pick<FramePlace, 'p'>[], hdr: boolean): string[] {
  if (!clip.tfx?.length) return [];
  type Run = { j0: number; j1: number; v: string };
  const runs = { blur: [] as Run[], tint: [] as Run[], split: [] as Run[] };
  const push = (list: Run[], j: number, v: string | null) => {
    if (v === null) return;
    const last = list[list.length - 1];
    if (last && last.j1 === j - 1 && last.v === v) last.j1 = j;
    else list.push({ j0: j, j1: j, v });
  };
  per.forEach((x, j) => {
    const fx = fxAt(clip, a + j);
    if (!fx) return;
    const k = x.p.w / x.p.crop.w || 1;
    const bx = fx.blurX / k;
    const by = fx.blurY / k;
    // (gblur's vertical sigma must not be 0: a tiny one is no blur.)
    push(runs.blur, j, bx > 0.05 || by > 0.05 ? `gblur=sigma=${fix(Math.max(0.01, bx))}:sigmaV=${fix(Math.max(0.01, by))}` : null);
    if (!hdr && fx.tint > 0) {
      const [r, g, b] = hexUnitRgb(fx.tintColor);
      const t = fx.tint;
      // Each colour mixed toward the tint's (its alpha kept), as the preview's colour matrix does.
      push(runs.tint, j, `lutrgb=r='val*${fix(1 - t)}+${fix(t * r)}*maxval':g='val*${fix(1 - t)}+${fix(t * g)}*maxval':b='val*${fix(1 - t)}+${fix(t * b)}*maxval'`);
    }
    const d = Math.round(fx.split / k);
    if (!hdr && d !== 0) push(runs.split, j, `rgbashift=rh=${d}:bh=${-d}:edge=smear`);
  });
  const out: string[] = [];
  for (const list of [runs.blur, runs.tint, runs.split]) for (const r of list) out.push(`${r.v}:enable='between(n,${r.j0},${r.j1})'`);
  // (Tint and split work on R'G'B'; the picture is that already in an SDR export.)
  return out.length && !hdr ? [...out, 'format=gbrap'] : out;
}

/** What an export leaves out of a transition effect on frames [a, b) (HDR: the tint and the split). */
export function fxNotes(clip: Clip, a: number, b: number, hdr: boolean): string[] {
  if (!hdr || !clip.tfx?.length) return [];
  for (let f = a; f < b; f += 1) {
    const fx = fxAt(clip, f);
    if (fx && (fx.tint > 0 || fx.split !== 0)) return ['An HDR export leaves out the color of flash and dip transitions and the color split of glitch transitions.'];
  }
  return [];
}

/** A sprite's cell for each frame of a text clip's part (clip frames k0 …), as a crop with per-frame tables. */
function spritePick(img: TextImage, k0: number, count: number, FR: string): string {
  const sp = img.sprite!;
  const cells = Array.from({ length: count }, (_, j) => sp.states[Math.min(sp.states.length - 1, k0 + j)] ?? 0);
  const xs = cells.map((c) => (c % sp.cols) * img.width);
  const ys = cells.map((c) => Math.floor(c / sp.cols) * img.height);
  return `crop=w=${img.width}:h=${img.height}:x='${frameTable(xs, 0, FR)}':y='${frameTable(ys, 0, FR)}',`;
}

/**
 * An animated text clip's motion on timeline frames [a, b), from the core's textMotionAt (the
 * numbers the preview's transform uses): the cell is sized by the clip's own scale and turned by its
 * rotation once, then sized per frame by the animation's scale, faded per frame, and placed per frame
 * by its centre (the box at rest's centre plus the move). `x`, `y` are the overlay's per-frame corners.
 */
export function textMotionTables(clip: Clip, img: Pick<TextImage, 'width' | 'height' | 'cx' | 'cy' | 'scale' | 'rotation' | 'restWidth' | 'restHeight'>, a: number, b: number) {
  const bw = Math.max(1, Math.round(img.width * img.scale));
  const bh = Math.max(1, Math.round(img.height * img.scale));
  const th = (img.rotation * Math.PI) / 180;
  const rw = img.rotation ? Math.ceil(Math.abs(bw * Math.cos(th)) + Math.abs(bh * Math.sin(th))) : bw;
  const rh = img.rotation ? Math.ceil(Math.abs(bw * Math.sin(th)) + Math.abs(bh * Math.cos(th))) : bh;
  const sw: number[] = [];
  const sh: number[] = [];
  const x: number[] = [];
  const y: number[] = [];
  const op: { a: number; b: number; opacity: number }[] = [];
  for (let f = a; f < b; f += 1) {
    const m = textMotionAt(clip, f, img.restWidth ?? img.width, img.restHeight ?? img.height);
    const w = Math.max(2, Math.round(rw * m.scale));
    const h = Math.max(2, Math.round(rh * m.scale));
    sw.push(w);
    sh.push(h);
    x.push(Math.round(img.cx + m.x - w / 2));
    y.push(Math.round(img.cy + m.y - h / 2));
    const j = f - a;
    const last = op[op.length - 1];
    if (last && last.opacity === m.opacity) last.b = j + 1;
    else op.push({ a: j, b: j + 1, opacity: m.opacity });
  }
  return {
    sw,
    sh,
    x,
    y,
    opacity: op,
    /** The filters after the cell is picked: the clip's size and turn, the fade, the per-frame size. */
    chain: (FR: string, layer: string, hdr: boolean): string[] => [
      `scale=${bw}:${bh}:flags=bicubic`,
      `format=${layer}`,
      ...(img.rotation ? [`rotate=${rad(img.rotation)}:ow=${rw}:oh=${rh}:c=none`] : []),
      ...opacityStages(op, hdr),
      `scale=w='${frameTable(sw, 0, FR)}':h='${frameTable(sh, 0, FR)}':eval=frame:flags=bicubic`,
      'setsar=1',
      `format=${layer}`,
    ],
  };
}

/**
 * Build the export: segment runs and the joining run. Inputs are opened by
 * absolute path with the file protocol only; still images are read as single
 * images (no file-name patterns). Pictures are drawn bottom track first, so
 * higher tracks end up in front (track order is stacking order), matching the
 * preview.
 */
export function buildExportPlan(project: Doc, options: ExportOptions, inputs: PlanInputs, outFile: string): ExportPlan {
  if (!isAbsolute(outFile) || !isAbsolute(inputs.workDir)) throw new Error('The export needs absolute paths.');
  // Transition effects as per-frame looks on the clips, read as the preview reads them.
  const doc = withTransitionFx(project);
  const W = doc.settings.width;
  const H = doc.settings.height;
  // The project rate: exact for arithmetic (60000/1001, not 59.94), as ffmpeg reads it, and frames to seconds.
  const fps = doc.settings.fps;
  const F = exactFps(fps);
  const FR = fpsArg(fps);
  const sec = (f: number) => fix(framesToSeconds(f, fps));
  const frames = timelineDuration(doc);
  if (frames <= 0) throw new Error('The timeline is empty: there is nothing to export.');
  const graphFlag = inputs.graphFlag ?? '-/filter_complex';
  const hdr = options.dynamicRange === 'hdr' ? inputs.hdr : undefined;
  if (options.dynamicRange === 'hdr' && !hdr) throw new Error('An HDR export needs its encoder and LUT files.');
  // The format layers are blended in, and how overlay blends them.
  const LAYER = hdr ? HDR_LAYER : 'gbrap';
  const OVERLAY = hdr ? 'yuv444p10' : 'gbrp';
  /** An SDR layer (8-bit R'G'B' with alpha) as this export blends it. */
  const fromSdr = hdr ? sdrToHdrLayer(hdr) : [];
  const notes = new Set<string>();
  if (hdr && doc.clips.some((c) => c.chromaKey)) notes.add(HDR_KEY_NOTE);
  // A clip whose background is still being removed shows its whole picture (as the preview does meanwhile).
  for (const c of doc.clips) if (c.removeBg && !inputs.cutouts?.has(c.id)) notes.add(cutoutNote(doc, c, inputs.cutoutProblems?.get(c.id)));
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const texts = new Map(inputs.texts.map((t) => [t.clipId, t]));
  const trackOrder = [...doc.tracks].reverse();
  /** A clip reads its HDR file's SDR copy (not a reversed clip: that reads its own reversed copy). */
  const readsCopy = (clip: Clip, m: MediaItem) => !hdr && m.kind === 'video' && !(clip.reverse && !clip.hold) && Boolean(inputs.sdrClips?.has(clip.id) || inputs.sdrCopies?.has(m.id) || inputs.sdrPieces?.has(m.id));
  /** The media as a clip's picture gets it: at the size of the copy or tone map it is read through (PlanInputs.pictureSizes). */
  const pictureMedia = (clip: Clip, m: MediaItem | undefined): MediaItem | undefined => {
    if (!m || hdr || m.kind !== 'video') return m;
    const size = inputs.pictureSizes?.get(readsCopy(clip, m) ? `sdr:${m.id}` : m.id);
    return size ? { ...m, probe: { ...m.probe, width: size.width, height: size.height } } : m;
  };

  // What each clip uses, and when: pictures from their visible start, text and sound while they play.
  // A picture with edits on parts of it is still ONE input: its stretches (cut where those edits start
  // and end) each have one look and one opacity (the core's lookAt and clipOpacityAt at their first
  // frame; frames a crossfade shows before the clip take its first frame's), applied to their frames only.
  type Use = Usage & { clip: Clip; kind: 'picture' | 'text' | 'sound'; m?: MediaItem; stretches?: { from: number; to: number; look: { m: number[]; offset: number[] } | null; opacity: number }[] };
  const uses: Use[] = [];
  for (const track of trackOrder) {
    for (const clip of doc.clips.filter((c) => c.trackId === track.id).sort((a, b) => a.start - b.start)) {
      const m = clip.mediaId ? pictureMedia(clip, media.get(clip.mediaId)) : undefined;
      if (track.kind === 'video' && m && m.kind !== 'audio' && m.probe.hasVideo) {
        const stretches = pictureStretches(clip);
        uses.push({ clip, kind: 'picture', m, from: stretches[0].from, to: clipEnd(clip), stretches });
      }
      if ((track.kind === 'text' || (track.kind === 'captions' && captionsInPicture(options.captions))) && !clip.mediaId && texts.has(clip.id)) {
        uses.push({ clip, kind: 'text', from: clip.start, to: clipEnd(clip) });
      }
    }
  }
  for (const clip of doc.clips) {
    if (!clip.mediaId || clip.hold || clip.reverse || clip.muted) continue; // freeze frames, reversed and muted clips are silent
    const m = media.get(clip.mediaId);
    const track = doc.tracks.find((t) => t.id === clip.trackId);
    if (!m || !track || !m.probe.hasAudio || m.kind === 'image') continue;
    if (track.kind === 'video' && clip.audioDetached) continue;
    if (track.kind !== 'video' && track.kind !== 'audio') continue;
    if (!trackAudible(doc, track.id)) continue;
    uses.push({ clip, kind: 'sound', m, from: clip.start, to: clipEnd(clip) });
  }

  const unit = segmentUnit(fps, options.fps);
  // Segments are cut shorter in time where keyframes would make one run too heavy: more than
  // MAX_STAGES_PER_SEGMENT colour and opacity stages, or a keyframed picture in more than
  // MAX_GROUPS_PER_SEGMENT groups (a fast zoom and turn).
  const load = (w0: number, w1: number) => {
    let stages = 0;
    let groups = 0;
    for (const u of uses) {
      if (u.kind !== 'picture' || u.from >= w1 || u.to <= w0) continue;
      for (const st of u.stretches ?? []) if (st.from < w1 && st.to > w0) stages += 1;
      if (perFrameIn(u.clip, w0, w1)) {
        const a = Math.max(u.from, w0);
        const b = Math.min(u.to, w1);
        groups = Math.max(groups, frameGroups(animatedFrames(u.clip, u.m!, doc.settings, a, b), W, H).groups.length);
      }
    }
    return stages > MAX_STAGES_PER_SEGMENT || groups > MAX_GROUPS_PER_SEGMENT;
  };
  // A transition effect's frames are placed per frame, the rest of its clips as usual: segments
  // are cut at the edges of every effect (on the unit grid, outwards), so a segment is wholly in one or out.
  const fxCuts = doc.clips.flatMap((c) => (c.tfx ?? []).flatMap((w) => [Math.floor(w.from / unit) * unit, Math.ceil((w.from + w.fx.length) / unit) * unit]));
  const segments = cutSegments(refineSegments(chooseSegments(uses, frames, unit, inputs.maxInputs ?? MAX_INPUTS, inputs.maxSegmentFrames ?? Math.round(MAX_SEGMENT_SEC * F)), unit, load), fxCuts);
  const out = outputSize(options, W, H);
  const fitW = Math.min(out.w, Math.round((W * out.h) / H / 2) * 2);
  const fitH = Math.min(out.h, Math.round((H * out.w) / W / 2) * 2);
  const outFrames = (f: number) => Math.round((f * exactFps(options.fps)) / F);
  const samples = (f: number) => Math.round(framesToSeconds(f, fps) * SAMPLE_RATE);

  const files: PlanFile[] = [];
  const steps: PlanStep[] = [];
  const videoParts: string[] = [];
  const audioParts: string[] = [];

  for (const [si, seg] of segments.entries()) {
    const { from: w0, to: w1 } = seg;
    const graphPath = join(inputs.workDir, `segment-${si}.graph`);
    const videoPath = join(inputs.workDir, `segment-${si}.mp4`);
    const audioPath = join(inputs.workDir, `segment-${si}.wav`);
    const segFrames = outFrames(w1) - outFrames(w0);
    // Checked now, before anything runs: each clip shown or heard here opens at most one input.
    const inSegNow = uses.filter((u) => u.from < w1 && u.to > w0);
    if (inSegNow.length > HARD_MAX_INPUTS) {
      const clips = new Set(inSegNow.map((u) => u.clip.id)).size;
      // With another frame rate the export works in longer pieces, so "at the same moment" may not be the whole story.
      throw new Error(
        options.fps !== fps
          ? `Too many clips play close together (${clips}). Export at the project's frame rate (${Number(fps.toFixed(3))} fps), or move some clips to a later time.`
          : `Too many clips play at the same moment (${clips}). Move some to a later time or remove a few.`,
      );
    }
    videoParts.push(videoPath);
    audioParts.push(audioPath);
    // The segment's graph and arguments are built only when it is about to run (and dropped after),
    // so a long export never holds every graph in memory at once.
    steps.push({ frames: segFrames, ...(hdr ? {} : { video: { quality: options.quality, encoder: options.encoder ?? 'auto', segmentBytes: inputs.segmentBytes ?? SEGMENT_BYTES } }), build: (named?: SdrEncoder) => {
    const L = w1 - w0;
    const sdrEncoder = named ?? referenceSdrEncoder(options.quality);
    const args: string[] = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-stats_period', '0.25', ...(hdr ? hdr.encoder.global : sdrEncoder.global), ...(!hdr && inputs.toneMaps?.size ? inputs.toneMapGlobal ?? [] : [])];
    const graph: string[] = [];
    let inputCount = 0;
    const ends: (number | undefined)[] = [];
    const addInput = (path: string, opts: string[] = [], end?: number) => {
      if (!isAbsolute(path)) throw new Error('Media paths must be absolute.');
      args.push(...opts, '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-i', `file:${path}`);
      ends.push(end);
      return inputCount++;
    };
    let n = 0;
    const label = (p: string) => `${p}${(n += 1)}`;
    // The frame starts black; everything is blended in RGB, as the preview does.
    graph.push(`color=c=black:s=${W}x${H}:r=${FR}:d=${sec(L)},${hdr ? `format=${HDR_LAYER},${HDR_FRAME_TAGS}` : 'format=gbrap'}[base0]`);
    let base = 'base0';
    const overlay = (top: string, x: string, y: string, t0: number, t1: number) => overlayWhen(top, x, y, `between(n,${t0},${t1 - 1})`);
    /**
     * `when` names segment frames ("between(n,a,b)"); the overlay is told them by their TIME (frame
     * f of the base is at f / rate, so t * rate is f, read half a frame to each side). An overlay
     * switched by `n` shows the wrong frames with ffmpeg 6.1 (measured on Ubuntu 24.04's 6.1.1: a
     * frame inside the range was left out; there `n` counts the frames the filter has taken in,
     * which runs ahead of the one being drawn), and switched by `t` it is right there and in 9.1.
     */
    const byTime = (when: string) => when.replace(/between\(n,(\d+),(\d+)\)/g, (_m, a: string, b: string) => `between(t*(${FR}),${Number(a) - 0.5},${Number(b) + 0.5})`);
    const overlayWhen = (top: string, x: string, y: string, when: string) => {
      const nb = label('base');
      graph.push(`[${base}][${top}]overlay=x='${x}':y='${y}':format=${OVERLAY}:eof_action=pass:enable='${byTime(when)}'[${nb}]`);
      base = nb;
    };
    /** Crop to what shows, size, rotate: a placed layer's filters, and where its centre goes. */
    const place = (crop: { x: number; y: number; w: number; h: number }, w: number, h: number, cx: number, cy: number, rotation: number) => {
      const v = visibleRegion(crop, w, h, cx, cy, rotation, W, H);
      if (!v) return null;
      const chain = [`crop=${fix(v.src.w)}:${fix(v.src.h)}:${fix(v.src.x)}:${fix(v.src.y)}`, `scale=${Math.max(1, Math.round(v.w))}:${Math.max(1, Math.round(v.h))}`, `format=${LAYER}`];
      if (rotation) chain.push(`rotate=${rad(rotation)}:ow=rotw(${rad(rotation)}):oh=roth(${rad(rotation)}):c=none`);
      return { chain, cx: v.cx, cy: v.cy };
    };

    /**
     * A layer's alpha as a grey picture, and a picture with a grey picture as its alpha. (alphaextract and
     * alphamerge are 8-bit only, so an HDR export takes and puts the plane itself.)
     */
    const alphaOf = hdr ? 'extractplanes=a' : 'alphaextract';
    const withAlpha = (color: string, alpha: string, out: string) => {
      if (!hdr) return `[${color}][${alpha}]alphamerge,format=gbrap[${out}]`;
      const c = label('pl');
      return `[${color}]format=yuv444p10le[${c}];\n[${c}][${alpha}]mergeplanes=0x00010210:${HDR_LAYER},${HDR_FRAME_TAGS}[${out}]`;
    };
    // Masks, clip frames and chroma key (export/effectsPlan.ts).
    const eg: EffectGraph = { graph, label, addInput, FR, hdr: Boolean(hdr), alphaOf, withAlpha, fromSdr, overlayFormat: OVERLAY, notes };
    const sizeOf = (m: MediaItem) => ({ w: m.probe.width ?? W, h: m.probe.height ?? H });
    /** A colour fill (the canvas colour behind a picture), for `d` seconds, as a layer. */
    const colorFill = (color: string | undefined, d: string) => [`color=c=0x${(color ?? '#000000').slice(1)}:s=${W}x${H}:r=${FR}:d=${d}`, 'format=gbrap', ...fromSdr];
    /**
     * The blurred fill: the middle of the cropped picture filling the frame (a little larger, so the
     * blur never shows an edge), cropped before it is scaled, then blurred and darkened. In an HDR
     * export the darkening is on the HLG signal's planes (the same as on its R'G'B').
     */
    const blurFill = (crop: Rect, fill: { w: number; h: number }) => {
      const over = 1.15;
      const bw = Math.max(W, Math.ceil(fill.w * over));
      const bh = Math.max(H, Math.ceil(fill.h * over));
      const cw = (W / bw) * crop.w;
      const ch = (H / bh) * crop.h;
      const b = BLUR_FILL.brightness;
      const cut = [`crop=${fix(cw)}:${fix(ch)}:${fix(crop.x + (crop.w - cw) / 2)}:${fix(crop.y + (crop.h - ch) / 2)}`, `scale=${W}:${H}`];
      const blur = `gblur=sigma=${fix(BLUR_FILL.radius * H)}`;
      return hdr
        ? [...cut, 'format=yuv444p10le', blur, `lutyuv=y='(val-minval)*${b}+minval':u='(val-(maxval+1)/2)*${b}+(maxval+1)/2':v='(val-(maxval+1)/2)*${b}+(maxval+1)/2'`, 'format=yuv444p10le', `format=${HDR_LAYER}`]
        : [...cut, 'format=gbrp', blur, `colorchannelmixer=rr=${b}:gg=${b}:bb=${b}`, 'format=gbrap'];
    };

    /** The source frames the last pictureColor read (and the timing filters after the read), for a matte to follow. */
    let lastRead: { from: number; to: number; after: string[] } | null = null;
    const readOf = (): { from: number; to: number; after: string[] } | null => lastRead;
    /**
     * Clip frames [kFrom, kTo) of a clip's picture, as a stream whose frame j is clip frame kFrom + j.
     * A clip with Remove background has its alpha multiplied by its matte, read frame for frame
     * as the footage is (the same source frames, the same speed filters) and scaled to the footage's size.
     * Its alpha only, so the order (remove background, then key, then look, then mask and border) holds:
     * the key multiplies the alpha too and the look leaves it alone.
     */
    const pictureStream = (clip: Clip, m: MediaItem, kFrom: number, kTo: number, stretches: readonly Stretch[]): string => {
      lastRead = null;
      const color = pictureColor(clip, m, kFrom, kTo, stretches);
      const cut = inputs.cutouts?.get(clip.id);
      if (!cut) return color;
      const count = kTo - kFrom;
      const tail = [`tpad=stop_mode=clone:stop=${count}`, `trim=end_frame=${count}`, `setpts=N/((${FR})*TB)`, ...matteScale({ width: sizeOf(m).w, height: sizeOf(m).h }), ...(hdr ? ['format=gray10le'] : [])];
      const ml = label('mt');
      if (m.kind === 'image') {
        // A still's matte: one grey picture, held like the still.
        const mi = addInput(cut.matte, stillInput(cut.matte, 'png'));
        graph.push(`[${mi}:v]${['trim=end_frame=1', 'setpts=PTS-STARTPTS', `fps=${FR}`, ...tail].join(',')}[${ml}]`);
        return multiplyAlpha(eg, color, [ml]);
      }
      const rd = readOf();
      if (!rd) return color;
      const read = readFrames(rd.from - cut.from, rd.to - cut.from, fps);
      const mi = addInput(cut.matte, read.input, read.end);
      graph.push(`[${mi}:v]${[...read.filters, ...rd.after, ...tail].join(',')}[${ml}]`);
      return multiplyAlpha(eg, color, [ml]);
    };
    /** A cut-out's blurred canvas fill is made from the cut-out (premultiplied: black where it is see-through), as the preview draws it. */
    const cutFill = (clip: Clip): string[] => (inputs.cutouts?.has(clip.id) ? ['premultiply=inplace=1'] : []);

    const pictureColor = (clip: Clip, m: MediaItem, kFrom: number, kTo: number, stretches: readonly Stretch[]): string => {
      const count = kTo - kFrom;
      const chain: string[] = [];
      let idx: number;
      // macOS, an SDR export: an HDR clip's picture comes from its SDR copy by Apple's engine (not a reversed clip's).
      // (One copy of the whole used part, or the piece that holds the frames read.)
      const copies = readsCopy(clip, m);
      const copyOf = (from: number, to: number): string | undefined => {
        if (!copies) return undefined;
        const pieces = inputs.sdrPieces?.get(m.id);
        if (!pieces) return inputs.sdrCopies?.get(m.id);
        const a = framesToSeconds(from, fps);
        const b = framesToSeconds(to, fps);
        const piece = pieceFor(pieces, a, b);
        if (!piece) throw new Error(`The converted copy of "${m.name}" does not hold the part a clip shows.`);
        return piece.path;
      };
      let sdrCopy: string | undefined;
      if (m.kind === 'image') {
        // A still: its first frame (animated GIFs show their first frame, as in the preview), held below.
        const still = inputs.stillCopies?.get(m.id) ?? m.path;
        idx = addInput(still, stillInput(still, m.probe.videoCodec));
        chain.push('trim=end_frame=1', 'setpts=PTS-STARTPTS', `fps=${FR}`);
      } else if (clip.hold) {
        // One source frame (the in point), held: the picture the preview shows for it.
        const read = readFrames(clip.in, clip.in + 1, fps);
        sdrCopy = copyOf(clip.in, clip.in + 1);
        idx = sdrCopy ? addInput(sdrCopy, [...COPY_TIMES, ...read.input], read.end) : addInput(m.path, read.input, read.end);
        chain.push(...read.filters);
        lastRead = { from: clip.in, to: clip.in + 1, after: [] };
      } else {
        const reversed = clip.reverse ? inputs.reversed.get(clip.id) : undefined;
        if (clip.reverse && !reversed) throw new Error('A reversed clip has no reversed copy.');
        // (A copy of only the frames shown, in the order shown.)
        const shownCopy = copies ? inputs.sdrClips?.get(clip.id) : undefined;
        const atSpeed = shownCopy !== undefined || (reversed !== undefined && Boolean(inputs.reversedAtSpeed?.has(clip.id)));
        const base0 = reversed || shownCopy ? 0 : clip.in;
        const O = atSpeed ? kFrom : sourceOffset(clip, kFrom);
        // A speed curve: a per-frame lookup from the core's time map (export/curve.ts).
        const curved = clip.curve && !atSpeed ? curvePicture(clip, kFrom, kTo, FR) : null;
        const from = base0 + O;
        const to = base0 + (curved ? curved.to : atSpeed ? kTo : sourceOffset(clip, kTo - 1) + 1);
        // Source frames [from, to), each the picture the preview shows for it (export/frames.ts).
        const read = readFrames(from, to, fps);
        sdrCopy = reversed ? undefined : (shownCopy ?? copyOf(from, to));
        idx = sdrCopy ? addInput(sdrCopy, [...COPY_TIMES, ...read.input], read.end) : addInput(reversed ?? m.path, read.input, read.end);
        chain.push(...read.filters);
        const after: string[] = [];
        if (curved) after.push(...curved.filters);
        else if (!atSpeed && clip.length !== undefined && clip.length !== clip.out - clip.in) {
          // Speed: frame i (offset i + O) first shows at clip frame k = ceil((i + O) * len / src);
          // frames no clip frame shows are dropped, and slow clips repeat frames (fps).
          const LEN = clip.length;
          const SRC = clip.out - clip.in;
          after.push(
            `setpts='(${-kFrom}+ceil((N+${O})*${LEN}/${SRC}-1e-6))/((${FR})*TB)'`,
            `select='eq(floor(ceil((n+${O})*${LEN}/${SRC}-1e-6)*${SRC}/${LEN}+1e-9)\\,n+${O})'`,
            `fps=${FR}`,
            'trim=start=0',
            'setpts=PTS-STARTPTS',
          );
        }
        chain.push(...after);
        // (A reversed clip reads its reversed copy: Remove background is refused on it.)
        if (!reversed) lastRead = { from, to, after };
      }
      // Hold the last frame if the source runs short, then cut to the part asked for. Frame j is
      // then stamped as frame j: older ffmpegs (measured: 6.1.1 and 7.0.2; not 9.1) give every held
      // copy the last frame's own time, because setpts above leaves the stream without a frame rate
      // for tpad to step by, and the copies were then never shown (black where a clip held its end).
      chain.push(`tpad=stop_mode=clone:stop=${count}`, `trim=end_frame=${count}`, `setpts=N/((${FR})*TB)`);
      const outLabel = label('src');
      const r = m.kind === 'video' ? (clip.reverse && !clip.hold ? inputs.colorIn?.get(`rev:${clip.id}`) : undefined) ?? (sdrCopy ? inputs.colorIn?.get(`sdr:${m.id}`) ?? colorReading({}) : inputs.colorIn?.get(m.id)) ?? colorReading({}) : null;
      const hdrSource = hdr && m.kind === 'video' ? hdr.sources.get(m.id) : undefined;
      if (hdrSource && r) {
        // An HDR clip in an HDR export keeps its picture. HLG without a look: its own values, only
        // brought to 4:4:4 (no conversion at all when the file is BT.2020 in limited range, as cameras
        // write it). Otherwise through R'G'B': PQ becomes HLG, and a look is applied to the HLG signal.
        const looks = hdrLookFilters(stretches);
        if (hdrSource === 'hlg' && !looks.length && r.matrix === 'bt2020' && r.range === 'tv') {
          chain.push('scale=flags=bicubic+accurate_rnd+full_chroma_int', `format=${HDR_LAYER}`, HDR_FRAME_TAGS);
        } else {
          chain.push(`scale=in_color_matrix=${r.matrix}:in_range=${r.range}:flags=bicubic+accurate_rnd+full_chroma_int`, 'format=gbrpf32le');
          if (hdrSource === 'pq') chain.push(`lut1d=file=${filterValue(hdr!.luts.pqToHlg)}:interp=linear`);
          chain.push(...looks, ...HDR_FROM_RGB);
        }
        graph.push(`[${idx}:v]${chain.join(',')}[${outLabel}]`);
        return outLabel;
      }
      // HDR to SDR with THE tone map (src/main/tonemap.ts: the call the preview's copy uses), in an SDR
      // export. It leaves BT.709 Y'CbCr in limited range, whatever the file's own tags were.
      const toneMap = !hdr && m.kind === 'video' && !sdrCopy ? inputs.toneMaps?.get(m.id) : undefined;
      if (toneMap) chain.push(...toneMap, 'scale=in_color_matrix=bt709:in_range=tv', 'format=gbrap');
      // To RGB with alpha, once, with the matrix and range named (src/shared/colorMatrix.ts: the file's
      // tags, else BT.709 as the preview shows it), never swscale's own default (BT.601 for everything).
      else if (r) chain.push(`scale=in_color_matrix=${r.matrix}:in_range=${r.range}`, 'format=gbrap');
      else chain.push('scale=in_color_matrix=auto:in_range=auto', 'format=gbrap');
      const looks = lookFilters(stretches);
      if (clip.chromaKey && !hdr) {
        // The chroma key on the colours before the look (export/effectsPlan.ts keyStage), then the look.
        const pre = label('pre');
        graph.push(`[${idx}:v]${chain.join(',')}[${pre}]`);
        const keyed = keyStage(eg, clip.chromaKey, pre);
        if (!looks.length) return keyed;
        const c = label('col');
        const al = label('al');
        const cc = label('lk');
        graph.push(`[${keyed}]split[${c}][${al}]`, `[${c}]${looks.join(',')}[${cc}]`, `[${al}]alphaextract[${al}x]`, `[${cc}][${al}x]alphamerge,format=gbrap[${outLabel}]`);
        return outLabel;
      }
      if (!looks.length) {
        graph.push(`[${idx}:v]${[...chain, ...fromSdr].join(',')}[${outLabel}]`);
      } else if (m.kind === 'video' && !m.animation) {
        // Video is opaque: the look, then an opaque alpha again (an animation keeps its alpha, as a still does).
        graph.push(`[${idx}:v]${[...chain, ...looks, 'format=gbrap', ...fromSdr].join(',')}[${outLabel}]`);
      } else {
        // A still may be see-through: its alpha is set aside and put back after the look.
        const pre = label('pre');
        const c = label('col');
        const al = label('al');
        const cc = label('lk');
        graph.push(`[${idx}:v]${chain.join(',')}[${pre}]`, `[${pre}]split[${c}][${al}]`, `[${c}]${looks.join(',')}[${cc}]`, `[${al}]alphaextract[${al}x]`, `[${cc}][${al}x]alphamerge,${['format=gbrap', ...fromSdr].join(',')}[${outLabel}]`);
      }
      return outLabel;
    };

    /**
     * A picture whose position, size, rotation or crop has keyframes, frames [a, b) of
     * the timeline. Every frame's placement comes from the core (clipPlacementAt, as in the preview).
     * The part of the footage any frame shows (their union, cropped before scaling, so a zoom never
     * builds a giant frame) is rotated, then scaled for each frame (scale with per-frame sizes) and
     * placed for each frame (overlay with per-frame positions), all read from per-frame tables
     * (frameTable). A keyframed crop is a mask on that part, drawn per frame. Frames are grouped so
     * no group needs more than a few frames' worth of pixels; most clips are one group.
     */
    const placeAnimated = (clip: Clip, m: MediaItem, a: number, b: number, stretches: readonly Stretch[]) => {
      const kFrom = a - clip.start;
      const count = b - a;
      const ramps = rampFilters(clip, fps, kFrom);
      // (Not from STARTPTS: a group's frames keep their own times, frame j at j / rate.)
      const shift = `setpts=PTS+${a - w0}/((${FR})*TB)`;
      const per = animatedFrames(clip, m, doc.settings, a, b);
      // The background fill is made from the clip's own crop (not keyframed), and shows on the frames
      // where the picture leaves gaps (the same in the preview).
      const still = clipPlacement(clip, m, doc.settings);
      const gapsOn = per.map((x) => x.p.leavesGaps);
      const fill = still.background.kind !== 'none' && gapsOn.some(Boolean);
      if (!per.some((x) => x.v) && !fill) return;
      let src = pictureStream(clip, m, kFrom, b - clip.start, stretches);
      if (fill) {
        const bg = label('bg');
        if (still.background.kind === 'color') {
          graph.push(`${[...colorFill(still.background.color, sec(count)), ...ramps, shift].join(',')}[${bg}]`);
        } else {
          const sa = label('sa');
          const sb = label('sb');
          graph.push(`[${src}]split[${sa}][${sb}]`);
          src = sa;
          graph.push(`[${sb}]${[...cutFill(clip), ...blurFill(still.crop, still.fill), ...ramps, shift].join(',')}[${bg}]`);
        }
        overlayWhen(bg, '0', '0', frameRuns(gapsOn, a - w0)!);
      }
      if (!per.some((x) => x.v)) return;
      src = pictureEffects(eg, clip, inputs.effects?.get(clip.id), src, a, count, sizeOf(m));
      // Opacity (keyframed or in parts) on the footage itself, before it is placed: one stage per stretch.
      const op = opacityStages(stretches, Boolean(hdr));
      if (op.length) {
        const o = label('op');
        graph.push(`[${src}]${op.join(',')}[${o}]`);
        src = o;
      }
      // A transition effect's blur, tint and RGB split, per frame (core fxAt, as the preview's filter).
      const fxs = fxStages(clip, a, per, Boolean(hdr));
      if (fxs.length) {
        const o = label('fx');
        graph.push(`[${src}]${fxs.join(',')}[${o}]`);
        src = o;
      }
      for (const n of fxNotes(clip, a, b, Boolean(hdr))) notes.add(n);
      // Groups of frames whose union, at its largest zoom, stays within the pixel budget (frameGroups).
      const { groups, turns } = frameGroups(per, W, H);
      const cropKeyed = hasKeys(clip, GEOMETRY_PROPS.filter((k) => k.startsWith('crop')));
      let branches = [src];
      if (groups.length > 1) {
        branches = groups.map(() => label('g'));
        graph.push(`[${src}]split=${groups.length}${branches.map((x) => `[${x}]`).join('')}`);
      }
      const rate = `${FR}`;
      const mw = m.probe.width ?? W;
      const mh = m.probe.height ?? H;
      for (const [gi, g] of groups.entries()) {
        // Whole source pixels of the union, kept inside the picture (rounding never reaches past its edge).
        const ux0 = Math.max(0, Math.floor(g.U.x + 1e-6));
        const uy0 = Math.max(0, Math.floor(g.U.y + 1e-6));
        const ux1 = Math.max(ux0 + 1, Math.min(mw, Math.ceil(g.U.x + g.U.w - 1e-6)));
        const uy1 = Math.max(uy0 + 1, Math.min(mh, Math.ceil(g.U.y + g.U.h - 1e-6)));
        const U = { x: ux0, y: uy0, w: ux1 - ux0, h: uy1 - uy0 };
        // A turned picture is scaled first and then turned on a canvas just big enough for its largest
        // frame. (Turning at the footage's size and scaling up after was cheaper for a zoom, but ffmpeg's
        // rotate spreads an edge by about a pixel, and the scaling multiplied that: 3 to 4 px off at 2x
        // with a quarter turn. The group's pixel budget already counts the turned, scaled size.)
        const idx = (j: number) => j >= g.from && j < g.to && per[j].v !== null;
        /** The size the group's part of the footage is scaled to on frame j (2 x 2 on a frame where it does not show). */
        const sizeAt = (j: number) => {
          const k = per[j].p.w / per[j].p.crop.w;
          return idx(j) ? { sw: Math.max(1, Math.round(U.w * k)), sh: Math.max(1, Math.round(U.h * k)) } : { sw: 2, sh: 2 };
        };
        /**
         * One canvas for all the group's frames, when their sizes differ (a zoom) or the picture turns:
         * each scaled frame is padded into it (see-through around it), so everything after the scaling
         * gets frames of one size. ffmpeg's filters take a frame size from their first frame; only a
         * few (scale, pad with eval=frame, format, setsar, setpts, overlay) take another size later,
         * and a newer ffmpeg (measured: 9.1; 6.1 went on) stops at any other ("Frame size or format
         * changed without filter graph reinitialization", "Error while filtering: Invalid argument"):
         * the fade of a transition, the drop shadow and the un-premultiplying of a masked picture all
         * come after the scaling.
         * A turned picture's canvas is a square big enough for its largest frame at any angle.
         */
        let maxW = 1;
        let maxH = 1;
        let varies = false;
        for (let j = g.from; j < g.to; j += 1) {
          const { sw, sh } = sizeAt(j);
          if (j > g.from && (sw !== sizeAt(g.from).sw || sh !== sizeAt(g.from).sh)) varies = true;
          maxW = Math.max(maxW, sw);
          maxH = Math.max(maxH, sh);
        }
        const C = turns ? Math.ceil(Math.hypot(U.w * g.k, U.h * g.k)) + 4 : 0;
        const onCanvas = turns || varies;
        const CW = turns ? C : maxW;
        const CH = turns ? C : maxH;
        const sizeW: number[] = [];
        const sizeH: number[] = [];
        const angle: number[] = [];
        const posX: number[] = [];
        const posY: number[] = [];
        const shown: boolean[] = [];
        const maskX: number[] = [];
        const maskY: number[] = [];
        const maskW: number[] = [];
        const maskH: number[] = [];
        for (let j = g.from; j < g.to; j += 1) {
          const { p } = per[j];
          const on = idx(j);
          shown.push(on);
          const k = p.w / p.crop.w;
          const th = (p.rotation * Math.PI) / 180;
          angle.push(th);
          // From the crop's centre (where the core puts the picture) to the middle of what is overlaid.
          let ex = (p.crop.x + p.crop.w / 2 - (U.x + U.w / 2)) * k;
          let ey = (p.crop.y + p.crop.h / 2 - (U.y + U.h / 2)) * k;
          const sw = Math.max(1, Math.round(U.w * k));
          const sh = Math.max(1, Math.round(U.h * k));
          let ow = sw;
          let oh = sh;
          if (onCanvas) {
            // Padded into the canvas at floor((canvas - size) / 2); a turned one is then turned about the canvas's middle.
            ex += Math.floor((CW - sw) / 2) + sw / 2 - CW / 2;
            ey += Math.floor((CH - sh) / 2) + sh / 2 - CH / 2;
            ow = CW;
            oh = CH;
          }
          sizeW.push(sizeAt(j).sw);
          sizeH.push(sizeAt(j).sh);
          const mx = p.cx - (ex * Math.cos(th) - ey * Math.sin(th));
          const my = p.cy - (ex * Math.sin(th) + ey * Math.cos(th));
          posX.push(on ? Math.round(mx - ow / 2) : -10);
          posY.push(on ? Math.round(my - oh / 2) : -10);
          if (cropKeyed) {
            const x0 = Math.max(0, Math.round(p.crop.x - U.x));
            const y0 = Math.max(0, Math.round(p.crop.y - U.y));
            const x1 = Math.min(U.w, Math.round(p.crop.x + p.crop.w - U.x));
            const y1 = Math.min(U.h, Math.round(p.crop.y + p.crop.h - U.y));
            const ok = x1 > x0 && y1 > y0;
            maskX.push(ok ? x0 : -4);
            maskY.push(ok ? y0 : -4);
            maskW.push(ok ? x1 - x0 : 1);
            maskH.push(ok ? y1 - y0 : 1);
          }
        }
        const T = (values: number[]) => frameTable(values, g.from, rate);
        const trim = groups.length > 1 ? [`trim=start_frame=${g.from}:end_frame=${g.to}`] : [];
        let cur2 = branches[gi];
        const head = label('ga');
        // (A keyed or masked picture is sized and turned premultiplied: no colour bleeds from its see-through part.)
        const cut = hasPictureEffects(clip) || Boolean(inputs.cutouts?.has(clip.id));
        graph.push(`[${cur2}]${[...trim, `crop=${U.w}:${U.h}:${U.x}:${U.y}`, `format=${LAYER}`, ...(cut ? ['premultiply=inplace=1'] : [])].join(',')}[${head}]`);
        cur2 = head;
        if (cropKeyed) {
          // The crop as a mask, per frame: a white box (scaled per frame) on black, multiplied into the alpha.
          const d = sec(count + 1);
          const mb = label('mb');
          const mr = label('mr');
          const mm = label('mm');
          const pc = label('pc');
          const pa = label('pa');
          const al = label('al');
          const am = label('am');
          const out2 = label('cm');
          const mtrim = groups.length > 1 ? `,trim=start_frame=${g.from}:end_frame=${g.to}` : `,trim=end_frame=${count}`;
          graph.push(
            `color=c=black:s=${U.w}x${U.h}:r=${FR}:d=${d}${mtrim},format=gbrp[${mb}]`,
            `color=c=white:s=2x2:r=${FR}:d=${d}${mtrim},format=gbrp,scale=w='${T(maskW)}':h='${T(maskH)}':eval=frame:flags=neighbor,setsar=1[${mr}]`,
            // (HDR: the mask as a 10-bit plane, exactly empty or full.)
            `[${mb}][${mr}]overlay=x='${T(maskX)}':y='${T(maskY)}':format=gbrp:eof_action=pass,extractplanes=g${hdr ? ",format=gray10le,lut=y='gte(val,maxval/2)*maxval',format=gray10le" : ''}[${mm}]`,
            `[${cur2}]split[${pc}][${pa}]`,
            `[${pa}]${alphaOf}[${al}]`,
            `[${al}][${mm}]blend=all_mode=multiply[${am}]`,
            withAlpha(pc, am, out2),
          );
          cur2 = out2;
        }
        /**
         * Turn colour and alpha apart and join them again: ffmpeg's rotate, given an angle that changes
         * from frame to frame, turns a picture's alpha by another angle than its colour (measured: a
         * sheared, half-see-through picture). Each plane alone turns right.
         */
        const turn = (size: number) => {
          const rc = label('rc');
          const ra = label('ra');
          const rcc = label('rcc');
          const raa = label('raa');
          const rot = label('rot');
          const A = T(angle);
          graph.push(
            `[${cur2}]split[${rc}][${ra}]`,
            `[${rc}]format=${hdr ? 'yuv444p10le' : 'gbrp'},rotate=a='${A}':ow=${size}:oh=${size}:c=black[${rcc}]`,
            // (HDR: the alpha is turned as an 8-bit grey picture, where "black" is exactly empty, then made 10-bit again.)
            `[${ra}]${hdr ? 'extractplanes=a,format=gray' : 'alphaextract'},rotate=a='${A}':ow=${size}:oh=${size}:c=black${hdr ? ",format=gray10le,lut=y='min(val*1023/1020,maxval)',format=gray10le" : ''}[${raa}]`,
            withAlpha(rcc, raa, rot),
          );
          cur2 = rot;
        };
        const sized = `scale=w='${T(sizeW)}':h='${T(sizeH)}':eval=frame:flags=bicubic,setsar=1,format=${LAYER}`;
        if (onCanvas) {
          const pd = label('pd');
          graph.push(`[${cur2}]${sized},pad=w=${CW}:h=${CH}:x='floor((ow-iw)/2)':y='floor((oh-ih)/2)':color=black@0:eval=frame[${pd}]`);
          cur2 = pd;
          if (turns) turn(C);
        }
        const chain: string[] = [...(onCanvas ? [] : [sized]), ...(cut ? ['unpremultiply=inplace=1'] : []), ...ramps, shift];
        let top = label('fg');
        graph.push(`[${cur2}]${chain.length ? chain.join(',') : 'null'}[${top}]`);
        const when = frameRuns(shown, a - w0 + g.from);
        if (!when) continue;
        const shadow = clip.frameStyle?.shadow;
        if (shadow) {
          // The drop shadow under the picture, frame by frame (its offset turns with the picture).
          const s2 = shadowLayer(eg, top, shadow);
          top = s2.picture;
          const sx = posX.map((x, j) => x - s2.pad + shadowShift(clip, per[g.from + j].p.rotation).dx);
          const sy = posY.map((y, j) => y - s2.pad + shadowShift(clip, per[g.from + j].p.rotation).dy);
          overlayWhen(s2.shadow, frameTable(sx, a - w0 + g.from, rate), frameTable(sy, a - w0 + g.from, rate), when);
        }
        overlayWhen(top, frameTable(posX, a - w0 + g.from, rate), frameTable(posY, a - w0 + g.from, rate), when);
      }
    };

    const inSeg = uses.filter((u) => u.from < w1 && u.to > w0);
    for (const u of inSeg) {
      if (u.kind === 'sound') continue;
      const clip = u.clip;
      const a = Math.max(u.from, w0);
      const b = Math.min(u.to, w1);
      if (u.kind === 'picture') {
        const m = u.m!;
        const kFrom = a - clip.start;
        const kTo = b - clip.start;
        // This segment's stretches, as stream frames (frame j is clip frame kFrom + j).
        const stretches: Stretch[] = (u.stretches ?? [])
          .filter((st) => st.from < b && st.to > a)
          .map((st) => ({ a: Math.max(st.from, a) - a, b: Math.min(st.to, b) - a, look: st.look, opacity: st.opacity }));
        if (perFrameIn(clip, a, b)) {
          placeAnimated(clip, m, a, b, stretches);
          continue;
        }
        const p = clipPlacement({ ...clip, opacity: stretches[0]?.opacity ?? clip.opacity }, m, doc.settings);
        const shift = `setpts=PTS-STARTPTS+${a - w0}/((${FR})*TB)`;
        const ramps = rampFilters(clip, fps, kFrom);
        const placed = place(p.crop, p.w, p.h, p.cx, p.cy, p.rotation);
        // The fill shows where the picture leaves gaps: some stretches may be see-through and others not.
        const gaps = stretches.filter((st) => clipPlacement({ ...clip, opacity: st.opacity }, m, doc.settings).leavesGaps);
        const fill = gaps.length > 0 && p.background.kind !== 'none';
        if (!placed && !fill) continue;
        let fg = pictureStream(clip, m, kFrom, kTo, stretches);
        if (fill) {
          const bg = label('bg');
          if (p.background.kind === 'color') {
            graph.push(`${[...colorFill(p.background.color, sec(b - a)), ...ramps, shift].join(',')}[${bg}]`);
          } else {
            const sa = label('sa');
            const sb = label('sb');
            graph.push(`[${fg}]split[${sa}][${sb}]`);
            fg = sa;
            graph.push(`[${sb}]${[...cutFill(clip), ...blurFill(p.crop, p.fill), ...ramps, shift].join(',')}[${bg}]`);
          }
          if (gaps.length === stretches.length) overlay(bg, '0', '0', a - w0, b - w0);
          else overlayWhen(bg, '0', '0', gaps.map((st) => `between(n,${st.a + a - w0},${st.b + a - w0 - 1})`).join('+'));
        }
        if (!placed) continue;
        fg = pictureEffects(eg, clip, inputs.effects?.get(clip.id), fg, a, b - a, sizeOf(m));
        // The picture: the part that shows, sized, rotated, see-through, with transition ramps, placed by its centre.
        // (A keyed or masked picture is sized premultiplied, so its see-through colour never bleeds into its edge.)
        const cut = hasPictureEffects(clip) || Boolean(inputs.cutouts?.has(clip.id));
        const chain = cut ? ['premultiply=inplace=1', ...placed.chain, 'unpremultiply=inplace=1'] : [...placed.chain];
        chain.push(...opacityStages(stretches, Boolean(hdr)));
        chain.push(...ramps, shift);
        let top = label('fg');
        graph.push(`[${fg}]${chain.join(',')}[${top}]`);
        if (clip.frameStyle?.shadow) {
          // The drop shadow: the placed picture's alpha, blurred and coloured, under it (export/effectsPlan.ts).
          const s2 = shadowLayer(eg, top, clip.frameStyle.shadow);
          const { dx, dy } = shadowShift(clip, p.rotation);
          overlay(s2.shadow, `${fix(placed.cx + dx)}-w/2`, `${fix(placed.cy + dy)}-h/2`, a - w0, b - w0);
          top = s2.picture;
        }
        overlay(top, `${fix(placed.cx)}-w/2`, `${fix(placed.cy)}-h/2`, a - w0, b - w0);
      } else {
        const img = texts.get(clip.id)!;
        // A text animation that moves, sizes or fades the clip: placed per frame (textMotionTables).
        if (img.restWidth !== undefined && textAnimMoves(clip)) {
          const count = b - a;
          const idx = addInput(img.path, stillInput(img.path, 'png'));
          const top = label('tx');
          const pick = img.sprite ? spritePick(img, a - clip.start, count, FR) : '';
          const mt = textMotionTables(clip, img, a, b);
          graph.push(`[${idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,fps=${FR},tpad=stop_mode=clone:stop=${count},trim=end_frame=${count},format=gbrap,${pick}${[...fromSdr, ...mt.chain(FR, LAYER, Boolean(hdr))].join(',')},setpts=PTS-STARTPTS+${a - w0}/((${FR})*TB)[${top}]`);
          overlay(top, frameTable(mt.x, a - w0, FR), frameTable(mt.y, a - w0, FR), a - w0, b - w0);
          continue;
        }
        const placed = place({ x: 0, y: 0, w: img.width, h: img.height }, img.width * img.scale, img.height * img.scale, img.cx, img.cy, img.rotation);
        if (!placed) continue;
        const count = b - a;
        const idx = addInput(img.path, stillInput(img.path, 'png'));
        const top = label('tx');
        // A caption with word timing: one picture per frame, cut out of the sprite by a per-frame table
        // (the same state the preview draws on that frame).
        const pick = img.sprite ? spritePick(img, a - clip.start, count, FR) : '';
        graph.push(`[${idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,fps=${FR},tpad=stop_mode=clone:stop=${count},trim=end_frame=${count},format=gbrap,${pick}${[...fromSdr, ...placed.chain].join(',')},setpts=PTS-STARTPTS+${a - w0}/((${FR})*TB)[${top}]`);
        overlay(top, `${fix(placed.cx)}-w/2`, `${fix(placed.cy)}-h/2`, a - w0, b - w0);
      }
    }
    // One more copy of the last frame before `fps`: older ffmpegs (measured: Ubuntu 24.04's 6.1.1
    // and a 7.0.2 build; not 9.1) end an overlay's output AT its last frame's time, not after it, and
    // `fps` then takes that frame for one of no length and drops it: every segment came out a frame
    // short with such a system ffmpeg. With the copy the real last frame always has its length;
    // "-frames:v" below ends the segment at its own count, so the copy itself is never written.
    const fitted = `scale=${fitW}:${fitH}:flags=bicubic,pad=${out.w}:${out.h}:(ow-iw)/2:(oh-ih)/2:black,tpad=stop_mode=clone:stop=1,fps=${fpsArg(options.fps)}`;
    if (hdr) graph.push(`[${base}]format=yuv444p10le,${HDR_FRAME_TAGS},${fitted},format=yuv420p10le,${[HDR_FRAME_TAGS, ...hdr.encoder.filters].join(',')}[vout]`);
    else graph.push(`[${base}]format=gbrp,${fitted},${[...SDR_OUT, ...sdrEncoder.filters].join(',')}[vout]`);

    // Sound: each clip's part in this segment, at its speed, with its gain (the core's clipGainAt), placed and mixed.
    const segSamples = samples(w1) - samples(w0);
    const sounds: string[] = [];
    // A curved clip's sound comes out of its step graph (export/curve.ts) under this label.
    const soundInput = new Map<string, string>();
    for (const u of inSeg) {
      if (u.kind !== 'sound') continue;
      const clip = u.clip;
      const a = Math.max(u.from, w0);
      const b = Math.min(u.to, w1);
      const len = clipLength(clip);
      const src = clip.out - clip.in;
      const kFrom = a - clip.start;
      const kTo = b - clip.start;
      // A speed curve: the sound in short steps, each stretched to its exact length (export/curve.ts).
      const ci = label('ci');
      const co = label('co');
      const curved = clip.curve ? curveSound(clip, kFrom, kTo, fps, SAMPLE_RATE, ci, co, label) : null;
      const srcStart = curved ? framesToSeconds(clip.in, fps) + curved.srcFrom : framesToSeconds(clip.in + (kFrom * src) / len, fps);
      const srcDur = curved ? curved.srcTo - curved.srcFrom : framesToSeconds(((kTo - kFrom) * src) / len, fps);
      const seek = Math.max(0, srcStart - 1);
      // Enhance voice: the processed copy the preview plays (same times as the file), never the filters again.
      const enhanced = clip.audioKit?.enhance ? inputs.audioKit?.enhanced.get(u.m!.id) : undefined;
      const idx = addInput(enhanced ?? u.m!.path, ['-ss', fix(seek), '-t', fix(srcDur + 2)]);
      // The file's sound: its first stream that can be decoded (an Enhance voice copy has one stream).
      const stream = enhanced ? undefined : inputs.soundStreams?.get(u.m!.id);
      const sound = stream !== undefined ? `${idx}:a:${stream}` : `${idx}:a`;
      const chain = [`atrim=start=${fix(srcStart - seek)}:duration=${fix(srcDur)}`, 'asetpts=PTS-STARTPTS', `aformat=sample_fmts=fltp:sample_rates=${SAMPLE_RATE}:channel_layouts=stereo`];
      if (curved) {
        // The steps run between the cut source and the rest of this chain.
        graph.push(`[${sound}]${chain.join(',')}[${ci}]`, ...curved.lines);
        chain.length = 0;
        chain.push('anull');
        soundInput.set(clip.id, co);
      } else if (src !== len) chain.push(atempoChain(src / len));
      chain.push('apad', `atrim=duration=${sec(kTo - kFrom)}`);
      const vol = clip.volume ?? 1;
      const fi = clip.fadeIn ?? 0;
      const fo = clip.fadeOut ?? 0;
      // Volume on parts of the clip: the clip frames where each applies (core rangeSpan), multiplied in.
      const partGains = (clip.rangeEdits ?? []).flatMap((r) => {
        if (r.edit !== 'volume') return [];
        const span = rangeSpan(clip, r);
        if (!span || span.end - clip.start <= kFrom || span.start - clip.start >= kTo) return [];
        return [{ a: span.start - clip.start, b: span.end - clip.start, v: r.volume ?? 1 }];
      });
      const K = `(${kFrom}+t*(${FR}))`;
      // Keyframed volume: eased between keyframes, by the continuous clip frame.
      const keyed = volumeKeyExpr(clip, K, kFrom, kTo);
      // Audio kit: ducking and bleeps, by the timeline frame (core/audioKit.ts, as the preview). On a
      // speed curve the bleep spans come through the curve's time map (audioKit.sourceToTimeline).
      const kit = kitGainParts(clip, fps, `(${clip.start}+${K})`, a, b, inputs.audioKit);
      let gainParts: string[] = [fix(vol)];
      if (clip.curve) {
        // A speed curve: the core's gain for each frame (it holds the volume, fades, keyframes, parts
        // and the silence above 4x), in brackets so its st();table sequence multiplies as one value.
        const g = curveGain(clip, kFrom, kTo, K);
        const parts = [...(g ? [`(${g})`] : []), ...(kit.duck ? [kit.duck] : [])];
        gainParts = parts.length ? parts : ['1'];
        if (parts.length || kit.mutes.length) chain.push('asetnsamples=n=64', `volume='max(0\\,${[...gainParts, ...kit.mutes].join('*')})':eval=frame`);
      } else if (vol !== 1 || fi > 0 || fo > 0 || partGains.length || keyed || kit.duck || kit.mutes.length) {
        // Gain by clip frame K (continuous), in small steps: the same ramps as clipGainAt.
        const parts = [keyed ?? fix(vol)];
        if (fi > 0) parts.push(`if(lt(${K}\\,${fi})\\,${K}/${fi}\\,1)`);
        if (fo > 0) parts.push(`if(gte(${K}\\,${len - fo})\\,(${len}-${K})/${fo}\\,1)`);
        for (const g of partGains) parts.push(`if(gte(${K}\\,${g.a})*lt(${K}\\,${g.b})\\,${fix(g.v)}\\,1)`);
        if (kit.duck) parts.push(kit.duck);
        gainParts = parts;
        chain.push('asetnsamples=n=64', `volume='max(0\\,${[...parts, ...kit.mutes].join('*')})':eval=frame`);
      }
      chain.push(`asetpts=PTS+${sec(a - w0)}/TB`, 'aresample=async=1:first_pts=0', 'apad', `atrim=end_sample=${segSamples}`);
      const al = label('a');
      graph.push(`[${soundInput.get(clip.id) ?? sound}]${chain.join(',')}[${al}]`);
      sounds.push(al);
      // The bleep tone, at the clip's gain, where its tone bleeps are (its t runs with the clip's part).
      if (kit.toneGate) {
        const tl = label('tone');
        graph.push(`${[...toneSource(sec(kTo - kFrom), SAMPLE_RATE, kit.toneGate, gainParts), `asetpts=PTS+${sec(a - w0)}/TB`, 'aresample=async=1:first_pts=0', 'apad', `atrim=end_sample=${segSamples}`].join(',')}[${tl}]`);
        sounds.push(tl);
      }
    }
    if (sounds.length) graph.push(`${sounds.map((x) => `[${x}]`).join('')}amix=inputs=${sounds.length}:normalize=0:dropout_transition=0,apad,atrim=end_sample=${segSamples}[aout]`);
    else graph.push(`anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=end_sample=${segSamples}[aout]`);

    const codec = hdr
      ? [...hdr.encoder.codec(options.quality, out.w, out.h, options.fps), ...HDR_TAGS]
      : [...sdrEncoder.codec];
    args.push(
      graphFlag, graphPath,
      '-map', '[vout]', ...codec,
      '-frames:v', String(segFrames), '-f', 'mp4', `file:${videoPath}`,
      '-map', '[aout]', '-c:a', 'pcm_f32le', '-f', 'wav', `file:${audioPath}`,
    );
    if (inputCount > HARD_MAX_INPUTS) throw new Error('Too many clips play at the same moment. Move some to a later time or remove a few.');
    return { args, files: [{ path: graphPath, content: graph.join(';\n') }], ends };
    } });
  }

  // Join: video segments copied as they are; the sound joined, limited and encoded once.
  const list = (paths: string[]) => paths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
  const vList = join(inputs.workDir, 'video.txt');
  const aList = join(inputs.workDir, 'audio.txt');
  files.push({ path: vList, content: list(videoParts) }, { path: aList, content: list(audioParts) });
  const total = framesToSeconds(frames, fps);
  steps.push({
    frames: 0,
    args: [
      '-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-stats_period', '0.25',
      '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', `file:${vList}`,
      '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', `file:${aList}`,
      '-map', '0:v', '-map', '1:a', '-c:v', 'copy', ...(hdr ? ['-tag:v', 'hvc1'] : []),
      '-af', masterLimiter(inputs.limiterLatency ?? true), '-c:a', 'aac', '-b:a', '192k',
      '-t', fix(total), '-movflags', '+faststart', '-f', 'mp4', `file:${outFile}`,
    ],
  });
  return { steps, files, frames: outFrames(frames), fps: options.fps, segments, notes: [...notes] };
}

/** Every step built at once, with its files (tests and tools; the export builds them one at a time). */
export function planRuns(plan: Pick<ExportPlan, 'steps'>): { args: string[]; files: PlanFile[]; frames: number }[] {
  return plan.steps.map((st) => ({ ...(st.build ? st.build() : { args: st.args ?? [], files: [] }), frames: st.frames }));
}
