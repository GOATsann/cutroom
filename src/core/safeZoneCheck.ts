/**
 * The safe-zone check (core/safeZones.ts has the zones): which captions, titles, stickers and
 * pictures-in-picture sit in a platform's unsafe areas, by their box at their keyframes. Claude gets
 * the list after its edits and with render_preview (so it fixes them itself); the person sees the same
 * words in the clip bar ("Covered by Instagram's caption area").
 *
 * THE BOX. Pictures are placed exactly as the preview and the export place them (clipPlacementAt).
 * Text is measured without a canvas (the agent side has none): each character's width is estimated
 * from the font size (narrow, average and wide letters), then the text is wrapped and shrunk the way
 * the drawing does (core TEXT_MAX_WIDTH, at most three lines, nine tenths of the frame high). The
 * estimate errs a little wide, so a caption close to an edge is flagged rather than missed. The box is
 * the visible text (and its box, when it has one), not its shadow.
 *
 * WHEN. A clip is checked at its start, and at each of its position, size and rotation keyframes (and
 * its end when it has some); its worst moment is reported. Text animations (slides, pops) are passing
 * moves and are not checked. Video that fills most of the frame (80% or more) is the footage itself,
 * not a picture-in-picture, and is never flagged; animation clips (make_animation) are see-through
 * full-frame pictures and are not checked either.
 */
import { captionTokens, tokenText } from './captions';
import { DEFAULT_TRANSFORM } from './frame';
import { TRANSFORM_PROPS, hasKeys, keyFrame, keysOf, transformAt } from './keyframes';
import { clipPlacementAt } from './ranges';
import { CAPTION_BOTTOM, TEXT_MAX_WIDTH, activePlatforms, safeZoneMessage, unsafeAreas, zoneSet, type AreaKind, type Platform } from './safeZones';
import { counterTextAt } from './textAnim';
import { effectiveTextStyle, type TextStyle } from './textStyle';
import { clipEnd } from './time';
import type { Clip, Doc, Track } from './types';

export type SafeItemKind = 'caption' | 'title' | 'sticker' | 'pictureInPicture';

/** A clip's place in project pixels (x0, y0 the top-left corner). */
export interface PixelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SafeZoneOverlap {
  area: AreaKind;
  /** The platforms whose own area this is ("Caption and username" of Instagram and TikTok). */
  platforms: Platform[];
  /** Square project pixels of the clip's box inside the area (the most of any of those platforms). */
  pixels: number;
  /** That as a share of the clip's box (0 to 1). */
  share: number;
}

export interface SafeZoneIssue {
  clipId: string;
  kind: SafeItemKind;
  /** The timeline frame checked where it covers the most (its start, or a keyframe). */
  at: number;
  box: PixelBox;
  /** Largest first. */
  overlaps: SafeZoneOverlap[];
  /** "Covered by Instagram's caption area" (from the largest overlap). */
  message: string;
}

/** Less than this share of a clip's box in an area is not reported (an outline or a shadow's edge). */
export const MIN_SAFE_SHARE = 0.02;
/** Footage covering at least this share of the frame is the picture itself, not a picture-in-picture. */
const FULL_FRAME = 0.8;
/** At most this many moments are checked per clip. */
const MAX_SAMPLES = 64;

const LINE_HEIGHT = 1.15;
const MAX_LINES = 3;
const MAX_HEIGHT = 0.9;
const WEIGHT_FACTOR: Record<TextStyle['weight'], number> = { 400: 0.94, 600: 0.98, 700: 1, 800: 1.04 };

/** A character's width in ems (Inter-like sans serif, bold), erring wide. */
function charEm(ch: string): number {
  if (ch === ' ') return 0.27;
  if ('iljI.,:;\'!|`'.includes(ch)) return 0.3;
  if ('ftr()[]{}"-/'.includes(ch)) return 0.42;
  if ('mwMW@%'.includes(ch)) return 0.9;
  if (/[A-Z0-9#$&?]/.test(ch)) return 0.7;
  if (/[a-z]/.test(ch)) return 0.58;
  // Other scripts, symbols and emoji: about a whole em.
  return (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 1.05 : 0.7;
}

function textEm(s: string): number {
  let n = 0;
  for (const ch of s) n += charEm(ch);
  return n;
}

/**
 * A text clip's drawn size without a canvas: `width` x `height` is the visible text (and its line
 * boxes), `boxHeight` the whole drawn picture's height (captions are placed by it).
 */
export function estimateTextBox(text: string, styleIn: TextStyle | undefined, kind: 'captions' | 'text', W: number, H: number, mode: 'all' | 'line' | 'word' = 'all'): { width: number; height: number; boxHeight: number } {
  const { style, autoFit } = effectiveTextStyle(styleIn, kind);
  const maxW = W * TEXT_MAX_WIDTH;
  const tokens = captionTokens(text);
  if (!tokens.length) return { width: 0, height: 0, boxHeight: 0 };
  const k = WEIGHT_FACTOR[style.weight] ?? 1;
  const words = tokens.map((t) => ({ em: textEm(tokenText(t)) * k, line: t.line }));
  const space = charEm(' ') * k;
  const single = style.lines === 'mono';
  const wrap = (px: number): number[] => {
    // Each line's width in ems (explicit line breaks kept; one-line looks never wrap).
    const out: number[] = [];
    const byLine = new Map<number, number[]>();
    for (const w of words) byLine.set(w.line, [...(byLine.get(w.line) ?? []), w.em]);
    for (const para of [...byLine.keys()].sort((a, b) => a - b).map((l) => byLine.get(l)!)) {
      let cur = -1;
      for (const em of para) {
        if (cur < 0) cur = em;
        else if (!single && (cur + space + em) * px > maxW) {
          out.push(cur);
          cur = em;
        } else cur += space + em;
      }
      out.push(Math.max(0, cur));
    }
    return out;
  };
  let px = Math.round(style.size * H);
  const minPx = Math.round((autoFit ? 0.035 : style.size * 0.25) * H);
  const maxLines = single ? 1 : MAX_LINES;
  let lines = wrap(px);
  const tooBig = () => lines.length > maxLines || lines.some((l) => l * px > maxW) || Math.min(lines.length, maxLines) * px * LINE_HEIGHT > H * MAX_HEIGHT;
  while (px > minPx && tooBig()) {
    px = Math.max(minPx, Math.floor(px * 0.92));
    lines = wrap(px);
  }
  lines = lines.slice(0, maxLines);
  const padX = style.boxOpacity > 0 ? px * 0.3 : 0;
  const padY = style.boxOpacity > 0 ? px * 0.08 : 0;
  const margin = Math.ceil(style.outlineWidth * px + (style.shadow ? px * 0.2 : 0) + 2);
  const lineH = px * LINE_HEIGHT;
  const widest = mode === 'word' ? Math.max(...words.map((w) => w.em)) : Math.max(...lines);
  const width = Math.min(maxW, widest * px) + 2 * padX;
  const rows = mode === 'all' ? lines.length : 1;
  const height = rows * (lineH + 2 * padY);
  return { width, height, boxHeight: height + 2 * margin };
}

/** The rotated box's outline, as an upright box. */
function upright(cx: number, cy: number, w: number, h: number, rotation: number): PixelBox {
  const r = (rotation * Math.PI) / 180;
  const c = Math.abs(Math.cos(r));
  const s = Math.abs(Math.sin(r));
  const bw = w * c + h * s;
  const bh = w * s + h * c;
  return { x0: cx - bw / 2, y0: cy - bh / 2, x1: cx + bw / 2, y1: cy + bh / 2 };
}

/**
 * What the clip is for the check, or null when it is not checked (sound, animations). A picture is a
 * sticker (an image) or a picture-in-picture (video); at a moment when it fills most of the frame it
 * is the footage itself, and that moment is not checked.
 */
export function safeItemKind(doc: Pick<Doc, 'media'>, clip: Clip, track: Track | undefined): SafeItemKind | null {
  if (!track) return null;
  if (track.kind === 'captions') return clip.text?.trim() ? 'caption' : null;
  if (track.kind === 'text') return clip.shape ? 'sticker' : clip.text?.trim() || clip.counter ? 'title' : null;
  if (track.kind !== 'video' || !clip.mediaId) return null;
  const m = doc.media.find((x) => x.id === clip.mediaId);
  if (!m || m.kind === 'audio' || m.animation) return null;
  return m.kind === 'image' ? 'sticker' : 'pictureInPicture';
}

/** The clip's box (project pixels) at a timeline frame, as the preview and the export place it. */
export function safeItemBox(doc: Pick<Doc, 'media' | 'settings'>, clip: Clip, track: Track, frame: number): PixelBox | null {
  const { width: W, height: H } = doc.settings;
  if (track.kind === 'video') {
    const m = doc.media.find((x) => x.id === clip.mediaId);
    if (!m) return null;
    const p = clipPlacementAt(clip, m, doc.settings, frame);
    return upright(p.cx, p.cy, p.w, p.h, p.rotation);
  }
  const kind = track.kind === 'captions' ? 'captions' : 'text';
  let w: number;
  let h: number;
  let boxH: number;
  if (clip.shape) {
    const s = clip.shape;
    w = s.width + s.stroke;
    h = (s.kind === 'arrow' ? Math.max(s.height, s.stroke * 3) : s.height) + s.stroke;
    boxH = h;
  } else {
    // A counter shows its label with the number: its longest text (counting up or down).
    const texts = clip.counter ? [counterTextAt(clip, clip.start), counterTextAt(clip, clipEnd(clip) - 1)] : [clip.text ?? ''];
    const mode = clip.words?.length ? clip.style?.wordMode ?? 'all' : 'all';
    const sized = texts.map((t) => estimateTextBox(t, clip.style, kind, W, H, mode)).sort((a, b) => b.width - a.width)[0];
    ({ width: w, height: h, boxHeight: boxH } = sized);
  }
  if (!(w > 0) || !(h > 0)) return null;
  const t = transformAt(clip, frame) ?? DEFAULT_TRANSFORM;
  // textPlacement: titles in the middle, captions with their bottom edge 12% up; then the transform.
  const cx = W / 2 + t.x;
  const cy = (kind === 'text' ? H / 2 : H * (1 - CAPTION_BOTTOM) - boxH / 2) + t.y;
  return upright(cx, cy, w * t.scale, h * t.scale, t.rotation);
}

/** The moments a clip is checked at: its start, each position or size keyframe (and its end when keyframed). */
export function safeCheckFrames(clip: Clip, from = -Infinity, to = Infinity): number[] {
  const a = Math.max(clip.start, Math.ceil(from));
  const b = Math.min(clipEnd(clip), Math.floor(to)) - 1;
  if (b < a) return [];
  const out = new Set<number>([a]);
  if (hasKeys(clip, TRANSFORM_PROPS)) {
    for (const p of TRANSFORM_PROPS) for (const k of keysOf(clip, p) ?? []) out.add(Math.max(a, Math.min(b, Math.round(keyFrame(clip, k.at)))));
    out.add(b);
  }
  return [...out].sort((x, y) => x - y).slice(0, MAX_SAMPLES);
}

function overlapPx(b: PixelBox, x0: number, y0: number, x1: number, y1: number): number {
  const w = Math.min(b.x1, x1) - Math.max(b.x0, x0);
  const h = Math.min(b.y1, y1) - Math.max(b.y0, y0);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Square pixels of the box in each kind of area of these platforms' zones. */
function overlapsByKind(box: PixelBox, platforms: readonly Platform[], W: number, H: number): Map<AreaKind, number> {
  const z = zoneSet(platforms);
  const out = new Map<AreaKind, number>();
  if (!z) return out;
  for (const a of unsafeAreas(z)) {
    const px = overlapPx(box, a.x0 * W, a.y0 * H, a.x1 * W, a.y1 * H);
    if (px > 0) out.set(a.kind, (out.get(a.kind) ?? 0) + px);
  }
  return out;
}

const round = (v: number) => Math.round(v);

/**
 * Captions, titles, stickers and pictures-in-picture in an unsafe area of the project's platforms (none
 * when the project is not 9:16 or Made for is None). `clipIds` limits the check to those clips, `from`
 * and `to` (timeline frames) to the clips and moments in that range.
 */
export function checkSafeZones(doc: Pick<Doc, 'settings' | 'tracks' | 'clips' | 'media'>, opts: { clipIds?: Iterable<string>; from?: number; to?: number } = {}): SafeZoneIssue[] {
  const platforms = activePlatforms(doc.settings);
  if (!platforms.length) return [];
  const { width: W, height: H } = doc.settings;
  const only = opts.clipIds ? new Set(opts.clipIds) : null;
  const tracks = new Map(doc.tracks.map((t) => [t.id, t]));
  const issues: SafeZoneIssue[] = [];
  for (const clip of doc.clips) {
    if (only && !only.has(clip.id)) continue;
    const track = tracks.get(clip.trackId);
    const kind = safeItemKind(doc, clip, track);
    if (!kind || !track) continue;
    let worst: { at: number; box: PixelBox; covered: number } | null = null;
    for (const at of safeCheckFrames(clip, opts.from, opts.to)) {
      const box = safeItemBox(doc, clip, track, at);
      if (!box) continue;
      const area = (box.x1 - box.x0) * (box.y1 - box.y0);
      if (!(area > 0)) continue;
      // Footage filling the frame at this moment is the picture itself, not an item on it.
      if (track.kind === 'video' && area >= FULL_FRAME * W * H) continue;
      const covered = [...overlapsByKind(box, platforms, W, H).values()].reduce((s, v) => s + v, 0) / area;
      if (!worst || covered > worst.covered) worst = { at, box, covered };
    }
    if (!worst || worst.covered < MIN_SAFE_SHARE) continue;
    const area = (worst.box.x1 - worst.box.x0) * (worst.box.y1 - worst.box.y0);
    // Each platform on its own: which of their areas the box is in, and how much.
    const byKind = new Map<AreaKind, SafeZoneOverlap>();
    for (const p of platforms) {
      for (const [k, px] of overlapsByKind(worst.box, [p], W, H)) {
        const share = px / area;
        if (share < MIN_SAFE_SHARE) continue;
        const o = byKind.get(k) ?? { area: k, platforms: [], pixels: 0, share: 0 };
        o.platforms.push(p);
        o.pixels = Math.max(o.pixels, round(px));
        o.share = Math.max(o.share, Math.round(share * 1000) / 1000);
        byKind.set(k, o);
      }
    }
    const overlaps = [...byKind.values()].sort((a, b) => b.share - a.share);
    if (!overlaps.length) continue;
    issues.push({
      clipId: clip.id,
      kind,
      at: worst.at,
      box: { x0: round(worst.box.x0), y0: round(worst.box.y0), x1: round(worst.box.x1), y1: round(worst.box.y1) },
      overlaps,
      message: safeZoneMessage(overlaps[0].area, overlaps[0].platforms),
    });
  }
  return issues;
}
