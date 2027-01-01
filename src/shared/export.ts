/**
 * Export settings and messages shared by the editor window and the main
 * process. Everything from the page is checked here before the job uses it.
 */
import { clipLength, framesToSeconds } from '../core/time';
import { EM, plainCaptionText } from '../core/captions';
import { EXPORT_RATIOS, EXPORT_RESOLUTIONS, OLD_EXPORT_SIZES, exportFrameSize, fromOldSize, shortSideName, type ExportRatio, type ExportResolution, type OldExportSize } from '../core/exportSize';

import { timelineData } from '../core/timelines';
import type { Doc } from '../core/types';

export { EXPORT_RATIOS, EXPORT_RESOLUTIONS, exportFrameSize, resolutionShortSide, shortSideName, type ExportRatio, type ExportResolution } from '../core/exportSize';
export type Quality = 'high' | 'medium' | 'small';
/**
 * How an SDR export's picture is encoded. "auto": the fastest encoder whose measured picture is at
 * least today's on real timelines (a hardware encoder for Medium and Small where one is proven on
 * this computer, else a faster libx264 setting; files come out a little larger). "quality": libx264
 * at its slower setting, the smallest file and the reference picture.
 */
export type EncoderChoice = 'auto' | 'quality';
export const ENCODER_CHOICES: EncoderChoice[] = ['auto', 'quality'];

export interface ExportOptions {
  /** The frame's shape (Aspect ratio): the project's, or 9:16, 3:4, 4:5, 1:1, 16:9 (the project is fitted inside, with black bars). */
  ratio: ExportRatio;
  /** The frame's short side: the project's, or 1080p (HD), 1440p (2K), 2160p (4K). core/exportSize.ts has the math. */
  resolution: ExportResolution;
  /** Output frame rate (frames per second). */
  fps: number;
  quality: Quality;
  /**
   * The dynamic range of the exported video. "sdr": H.264, BT.709; HDR clips are
   * converted to SDR. "hdr": HEVC Main 10, HLG with BT.2020 (what iPhones record); SDR clips, images,
   * captions and text are placed at HDR reference white.
   */
  dynamicRange: DynamicRange;
  /**
   * What happens to the Captions tracks: drawn into the picture ("video"), saved
   * as a subtitle file next to the video ("srt"), both, or left out ("off").
   * Text-track titles are always drawn.
   */
  captions: CaptionsMode;
  /**
   * Normalize loudness (audio kit): the finished file is brought to -14 LUFS (social) or -16 LUFS
   * with two-pass loudnorm (src/main/export/loudness.ts). Left out: as mixed.
   */
  loudness?: -14 | -16;
  /** The encoder of an SDR export (EncoderChoice). Left out: automatic. An HDR export has one encoder and ignores it. */
  encoder?: EncoderChoice;
}

export const LOUDNESS_CHOICES = [-14, -16] as const;

export type DynamicRange = 'sdr' | 'hdr';
export const DYNAMIC_RANGES: DynamicRange[] = ['sdr', 'hdr'];

/** The parts of a project the dynamic range default looks at. */
export interface RangeDoc {
  tracks: { id: string; kind: string }[];
  media: { id: string; kind: string; probe: { hdr?: boolean; hasVideo?: boolean } }[];
  clips: { trackId: string; mediaId: string | null; start: number; in: number; out: number; length?: number }[];
}

/**
 * How much picture footage is on the timeline, in frames: all of it (videos and images on video
 * tracks; captions and text are not footage) and the HDR part of it.
 */
export function footageRange(doc: RangeDoc): { hdr: number; total: number } {
  const video = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  const media = new Map(doc.media.map((m) => [m.id, m]));
  let hdr = 0;
  let total = 0;
  for (const c of doc.clips) {
    const m = c.mediaId ? media.get(c.mediaId) : undefined;
    if (!m || !video.has(c.trackId) || m.kind === 'audio') continue;
    const frames = clipLength(c as Parameters<typeof clipLength>[0]);
    total += frames;
    if (m.kind === 'video' && m.probe.hdr) hdr += frames;
  }
  return { hdr, total };
}

/**
 * The dynamic range an export starts with: HDR when the timeline is HDR footage only (every picture
 * clip, and no captions or text); otherwise SDR, because an HDR file of
 * a timeline with SDR parts shows those parts dimmer than the preview did on SDR screens.
 */
export function defaultDynamicRange(doc: RangeDoc): DynamicRange {
  const { hdr, total } = footageRange(doc);
  if (total === 0 || hdr < total) return 'sdr';
  const drawn = new Set(doc.tracks.filter((t) => t.kind === 'captions' || t.kind === 'text').map((t) => t.id));
  return doc.clips.some((c) => !c.mediaId && drawn.has(c.trackId)) ? 'sdr' : 'hdr';
}

/** The parts of a project the upscale check looks at. */
export interface FootageDoc {
  tracks: { id: string; kind: string }[];
  media: { id: string; kind: string; probe: { width?: number; height?: number } }[];
  clips: { trackId: string; mediaId: string | null }[];
}

/**
 * The sharpest picture footage on the timeline: the largest short side, in pixels, of the videos and
 * images on video tracks (an unused file in Media does not count). Null when there is none.
 */
export function sharpestFootage(doc: FootageDoc): number | null {
  const video = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  const media = new Map(doc.media.map((m) => [m.id, m]));
  let best: number | null = null;
  for (const c of doc.clips) {
    const m = c.mediaId ? media.get(c.mediaId) : undefined;
    if (!m || !video.has(c.trackId) || (m.kind !== 'video' && m.kind !== 'image')) continue;
    const { width, height } = m.probe;
    if (!width || !height) continue;
    best = Math.max(best ?? 0, Math.min(width, height));
  }
  return best;
}

/** The sharpest footage across several timelines of a project (the checked ones in the Export dialog). */
export function sharpestFootageAcross(doc: Doc, timelineIds: readonly string[]): number | null {
  let best: number | null = null;
  for (const id of timelineIds) {
    const data = timelineData(doc, id);
    if (!data) continue;
    const s = sharpestFootage({ tracks: data.tracks, clips: data.clips, media: doc.media });
    if (s !== null) best = Math.max(best ?? 0, s);
  }
  return best;
}

/**
 * An export sharper than its footage: the footage's short side, the export's (`chosen`), and the
 * resolution that fits the footage best (`instead`, with its short side `fit`).
 */
export interface UpscaleAdvice {
  footage: number;
  chosen: number;
  instead: ExportResolution;
  fit: number;
}

/**
 * Whether the chosen frame is sharper (a longer short side) than the sharpest footage, so the export
 * would only be scaled up: no extra detail, just a bigger file. `instead` is the sharpest resolution at
 * or under the footage (Project first when it is as sharp), or with footage under every choice the least
 * sharp one. Null when the chosen one is already the best fit, or there is no footage. The Export dialog
 * asks before such an export (components/UpscaleConfirm.tsx); an agent's call says it in words.
 */
export function upscaleAdvice(ratio: ExportRatio, resolution: ExportResolution, W: number, H: number, footage: number | null): UpscaleAdvice | null {
  if (footage === null) return null;
  const short = (res: ExportResolution) => {
    const f = exportFrameSize(ratio, res, W, H);
    return Math.min(f.w, f.h);
  };
  const chosen = short(resolution);
  if (chosen <= footage) return null;
  const all = EXPORT_RESOLUTIONS.map((res) => ({ res, s: short(res) }));
  const under = all.filter((x) => x.s <= footage);
  const pick = (list: typeof all, better: (a: number, b: number) => boolean) => list.reduce((a, b) => (better(b.s, a.s) ? b : a));
  const fit = under.length ? pick(under, (a, b) => a > b) : pick(all, (a, b) => a < b);
  if (fit.s >= chosen) return null;
  return { footage, chosen, instead: fit.res, fit: fit.s };
}

/**
 * For agents (read_project, export): whether the export the dialog starts from (the project's kept
 * settings, else its own size) is sharper than the footage of these timelines, in words; null when not.
 */
export function exportUpscaleNote(doc: Doc, timelineIds: readonly string[]): string | null {
  const kept = doc.kit?.exportSettings ?? { ratio: 'project' as const, resolution: 'project' as const };
  const a = upscaleAdvice(kept.ratio, kept.resolution, doc.settings.width, doc.settings.height, sharpestFootageAcross(doc, timelineIds));
  return a ? upscaleText(a) : null;
}

/** The upscale in words for an agent (read_project, export): the export would be scaled up. */
export function upscaleText(a: UpscaleAdvice): string {
  return `The export resolution (${shortSideName(a.chosen)}, ${a.chosen} px on the short side) is sharper than the sharpest footage on the timeline (${shortSideName(a.footage)}): it would be scaled up, adding no detail, only a bigger file. ${shortSideName(a.fit)} is the best fit (resolution "${a.instead}"). The person is asked before such an export.`;
}

export type CaptionsMode = 'video' | 'srt' | 'both' | 'off';
export const CAPTIONS_MODES: CaptionsMode[] = ['video', 'srt', 'both', 'off'];

/** Captions are drawn into the picture. */
export function captionsInPicture(mode: CaptionsMode): boolean {
  return mode === 'video' || mode === 'both';
}
/** A subtitle file (.srt) is saved next to the video. */
export function captionsAsFile(mode: CaptionsMode): boolean {
  return mode === 'srt' || mode === 'both';
}

export const QUALITIES: Quality[] = ['high', 'medium', 'small'];
export const EXPORT_FPS = [24, 25, 30, 50, 60];

/**
 * Several pictures of one caption in one PNG (word timing): cells of `cellW` x `cellH`
 * in rows of `cols`; `states[k]` is the cell to show on the clip's k-th frame. The box size above is
 * the cell's.
 */
export interface TextSprite {
  cols: number;
  cells: number;
  states: number[];
}

/** A text clip as the preview draws it: a PNG and where its box goes (project pixels). */
export interface TextDrawingMessage {
  clipId: string;
  png: Uint8Array;
  width: number;
  height: number;
  cx: number;
  cy: number;
  scale: number;
  rotation: number;
  /** A caption whose picture changes with its words (word timing). */
  sprite?: TextSprite;
  /**
   * An animated clip. The box at rest its motion is placed from (core textMotionAt), when
   * it differs from the drawn cell (which has room for a blur).
   */
  restWidth?: number;
  restHeight?: number;
}

/** Most frames a caption's picture table can cover (about 15 minutes at 120 fps). */
export const MAX_SPRITE_FRAMES = 120 * 60 * 15;

/**
 * What an export was started with: the dialog shows these while it runs,
 * never the project as it is now (it may have changed since).
 */
export interface ExportStarted {
  options: ExportOptions;
  /** The project's size and frame rate when the export started. */
  width: number;
  height: number;
  fps: number;
  /** The project had captions, and HDR footage on the timeline, when the export started. */
  hasCaptions: boolean;
  hasHdr: boolean;
}

/** A running export, as the main process knows it (the page asks again after a reload). */
export interface ExportRun {
  progress: ExportProgress;
  path: string;
  started: ExportStarted;
}

/** What an export makes ready before it renders: reversed copies, SDR copies of HDR clips, or drawn masks and borders. */
export type PreparingWhat = 'reversed' | 'hdr' | 'effects';

export type ExportProgress =
  | {
      id: number;
      state: 'planning' | 'preparing' | 'rendering';
      done: number;
      total: number;
      /** While it prepares: the footage being made ready (done and total are its seconds), or masks and borders being drawn. */
      what?: PreparingWhat;
      /** This export had footage to prepare first (kept while it renders, for one bar over both). */
      prepared?: boolean;
    }
  | { id: number; state: 'done'; path: string; notes: string[] }
  | { id: number; state: 'failed' | 'canceled'; message: string; details?: string };

/**
 * A plain message for a failed export, from the error text (ffmpeg's log or a
 * file system error). The raw text stays available as details.
 */
export function exportErrorMessage(raw: string): string {
  const t = raw.toLowerCase();
  if (/permission denied|eacces|eperm|read-only file system|erofs|operation not permitted/.test(t)) return "Cutroom can't write to that folder. Pick another.";
  if (/no space left|enospc|disk full|quota exceeded/.test(t)) return 'The disk is full. Free some space or pick another drive.';
  if (/ffmpeg was not found|enoent.*ffmpeg|spawn .*ffmpeg/.test(t)) return 'ffmpeg was not found. Install ffmpeg to export.';
  if (/took too long|stopped making progress/.test(t)) return 'The export stopped because it was taking too long. Try again, or export a shorter part.';
  if (/reversed clip/.test(t)) return 'A reversed clip could not be prepared. Check that its file is still there.';
  // (The folder is gone, for example a drive that was taken out.)
  if (/error opening output/.test(t) && /no such file/.test(t)) return "Cutroom can't write to that folder. Pick another.";
  if (/no such file|does not exist|enoent/.test(t)) return 'A media file is missing. Import it again, then export.';
  if (/not available\. relink|is not available/.test(t)) return raw;
  // Messages Cutroom wrote itself are already plain and say the fix (the plan's limits).
  if (/^too many clips play /.test(t)) return raw;
  return "The export didn't work. Try again. If it fails again, open Show details and send that text with your report.";
}

export const MAX_TEXT_DRAWINGS = 5000;
/** The largest text picture (PNG) the export takes from the page. */
export const MAX_PNG_BYTES = 32 * 1024 * 1024;

/** Check export options from the page; anything odd falls back to a safe default. */
export function cleanExportOptions(raw: unknown): ExportOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  // The frame: a ratio and a resolution; an older page's single size is read as them (core/exportSize.ts).
  const old = OLD_EXPORT_SIZES.includes(o.size as OldExportSize) ? fromOldSize(o.size as OldExportSize) : null;
  return {
    ratio: EXPORT_RATIOS.includes(o.ratio as ExportRatio) ? (o.ratio as ExportRatio) : (old?.ratio ?? 'project'),
    resolution: EXPORT_RESOLUTIONS.includes(o.resolution as ExportResolution) ? (o.resolution as ExportResolution) : (old?.resolution ?? 'project'),
    fps: typeof o.fps === 'number' && Number.isFinite(o.fps) && o.fps >= 1 && o.fps <= 120 ? o.fps : 30,
    quality: QUALITIES.includes(o.quality as Quality) ? (o.quality as Quality) : 'high',
    dynamicRange: o.dynamicRange === 'hdr' ? 'hdr' : 'sdr',
    captions: CAPTIONS_MODES.includes(o.captions as CaptionsMode) ? (o.captions as CaptionsMode) : 'video',
    ...(o.loudness === -14 || o.loudness === -16 ? { loudness: o.loudness } : {}),
    ...(o.encoder === 'quality' ? { encoder: 'quality' as const } : {}),
  };
}

/** "00:01:02,345": an SRT timestamp for a time in seconds (rounded to the millisecond). */
export function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

/** The parts of a project a subtitle file needs. */
export interface SrtDoc {
  settings: { fps: number };
  tracks: { id: string; kind: string }[];
  clips: { trackId: string; mediaId: string | null; text?: string; start: number; in: number; out: number; length?: number; words?: [number, number][] }[];
}

/**
 * A caption's text as SRT lines that players show as written and never read as
 * structure: highlight marks dropped; "-->" (a cue's timing arrow) becomes "→";
 * styling tags (<b>, <i>, <u>, <s>, <font>) and ASS override blocks ({\an8}) that some
 * players obey, and invisible or direction-changing characters, are removed (plain
 * < > { } text stays); blank lines (which end a cue) go.
 */
export function srtLines(text: string): string[] {
  // Invisible characters go first, so "<b" + an invisible character + ">" can never turn into a tag.
  return stripMarkup(text.replace(/\r\n?/g, '\n').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, ''))
    .replace(EM, '$1')
    // Only real markup goes (stripMarkup): the tags players read (<b>, <i>, <u>, <s>, <font ...> and
    // their closing tags) and ASS override blocks ({\an8}). "I <3 you", "a < b" and "{name}" stay.
    .replace(/-->/g, '→')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * Remove real markup until none is left: nested pieces such as "<<b>b>" or
 * "{{\\an8}\\an8}" would otherwise join up into a working tag after one pass.
 * A few passes always settle (each one shortens the text); the cap is a guard.
 */
function stripMarkup(text: string): string {
  let t = text;
  for (let i = 0; i < 16; i += 1) {
    const next = t.replace(/<\/?(?:b|i|u|s|font)(?:\s[^<>\n]*)?>/gi, '').replace(/\{\\[^}\n]*\}/g, '');
    if (next === t) break;
    t = next;
  }
  return t;
}

/**
 * The Captions tracks as an SRT subtitle file: one cue per caption with text,
 * in time order (higher tracks first at the same start), numbered from 1.
 * Highlight marks (*word*) are dropped, line breaks are kept (blank lines would
 * end a cue, so they are squeezed), and CRLF line endings are used, as most
 * players expect. Overlapping captions stay separate cues (players show both).
 * Returns null when there is no caption with text.
 */
export function buildSrt(doc: SrtDoc): string | null {
  const fps = doc.settings.fps;
  const order = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  const cues = doc.clips
    .filter((c) => kinds.get(c.trackId) === 'captions' && !c.mediaId)
    .map((c) => ({
      start: c.start,
      end: c.start + (c.length ?? c.out - c.in),
      track: order.get(c.trackId) ?? 0,
      // Auto captions: only the words that show (none trimmed away), struck words left out.
      lines: srtLines(plainCaptionText(c.text ?? '', c.words, { in: c.in, out: c.out })),
    }))
    .filter((c) => c.lines.length > 0 && c.end > c.start)
    .sort((a, b) => a.start - b.start || a.track - b.track || a.end - b.end);
  if (cues.length === 0) return null;
  return `${cues.map((c, i) => `${i + 1}\r\n${srtTime(framesToSeconds(c.start, fps))} --> ${srtTime(framesToSeconds(c.end, fps))}\r\n${c.lines.join('\r\n')}`).join('\r\n\r\n')}\r\n`;
}

/** The subtitle file that goes with a video: same folder, same base name, ".srt". */
export function srtPathFor(videoPath: string): string {
  return videoPath.replace(/\.[^./\\]*$/, '') + '.srt';
}

/** Check text drawings from the page; throws on anything malformed. */
export function cleanTextDrawings(raw: unknown): TextDrawingMessage[] {
  if (!Array.isArray(raw) || raw.length > MAX_TEXT_DRAWINGS) throw new Error('Text drawings must be a list.');
  const num = (v: unknown, lo: number, hi: number) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error('A text drawing has a bad number.');
    return v;
  };
  return raw.map((t) => {
    const o = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
    if (typeof o.clipId !== 'string' || o.clipId.length > 128) throw new Error('A text drawing has no clip.');
    if (!(o.png instanceof Uint8Array) || o.png.length > MAX_PNG_BYTES) throw new Error('A text drawing is not an image.');
    const out: TextDrawingMessage = {
      clipId: o.clipId,
      png: o.png,
      width: num(o.width, 1, 32768),
      height: num(o.height, 1, 32768),
      cx: num(o.cx, -1e6, 1e6),
      cy: num(o.cy, -1e6, 1e6),
      scale: num(o.scale, 0.01, 100),
      rotation: num(o.rotation, -3600, 3600),
    };
    if (o.restWidth !== undefined) out.restWidth = num(o.restWidth, 1, 32768);
    if (o.restHeight !== undefined) out.restHeight = num(o.restHeight, 1, 32768);
    if (o.sprite !== undefined) {
      const sp = (o.sprite && typeof o.sprite === 'object' ? o.sprite : {}) as Record<string, unknown>;
      const cols = num(sp.cols, 1, 4096);
      const cells = num(sp.cells, 1, 65536);
      if (!Number.isInteger(cols) || !Number.isInteger(cells)) throw new Error('A text drawing has a bad number.');
      if (!Array.isArray(sp.states) || sp.states.length < 1 || sp.states.length > MAX_SPRITE_FRAMES) throw new Error('A text drawing has a bad picture table.');
      const states = sp.states.map((v) => {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= cells) throw new Error('A text drawing has a bad picture table.');
        return v;
      });
      out.sprite = { cols, cells, states };
    }
    return out;
  });
}
