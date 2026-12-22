/**
 * Masks, clip frames (border, round corners, drop shadow) and chroma key.
 *
 * Everything here is on the clip and works in the clip's own PICTURE (its source frame, as the file
 * shows it): a mask is drawn on the footage, so it moves, scales and turns with the clip's transform,
 * and its keyframes (maskX ... maskFeather, core/keyframes.ts) stick to the footage like every other
 * keyframe. The shadow is the exception: it is cast by the placed picture (in the project frame).
 *
 * THE MATH is defined once, here, in plain numbers:
 *   - shape units: the picture's shorter side is 1. A point of the picture is (u, v) from its centre
 *     (v grows downwards), so a circle stays round on any picture.
 *   - a shape's signed distance d(u, v) (negative inside), feathered by a smoothstep over the feather
 *     width (at least one source pixel, so a hard edge is still smooth), inverted if asked.
 *   - a border is an inner stroke along the edge, laid over the footage (see effectPixel for the
 *     composite: the key, then the look, then the mask, then the border, then the shadow).
 *   - the chroma key compares 8-bit chroma (BT.709, full range) with the key colour's, as ffmpeg's
 *     chromakey does (same normalization), and spill removal pulls the key's main channel down to
 *     the mean of the other two.
 * The export draws the mask and border as pictures from these functions (main/export/effectRasters.ts)
 * and keys with filters that compute the same numbers; the preview's shader (renderer/src/preview/
 * effectLayer.ts) is a line-by-line copy of maskDistance, maskAlphaAt and keyAlpha.
 */
import type { Author, Clip, Doc, MediaItem, ProjectSettings } from './types';
import { CommandError } from './commands';
import { clipPlacement } from './frame';
import { CROP_PROPS, cropAt, hasKeys, interpolate, keyPos, keysOf, type KeyProp } from './keyframes';

export const MASK_SHAPES = ['rectangle', 'ellipse', 'line', 'mirror', 'heart', 'star'] as const;
export type MaskShape = (typeof MASK_SHAPES)[number];

/** Mask shapes in people's words (History lines, the sheet). */
export const MASK_LABEL: Record<MaskShape, string> = {
  rectangle: 'Rectangle',
  ellipse: 'Circle',
  line: 'Split',
  mirror: 'Mirror',
  heart: 'Heart',
  star: 'Star',
};

export interface ClipMask {
  shape: MaskShape;
  /** Centre offset from the picture's centre, in shape units (the picture's shorter side is 1; y grows down). */
  x: number;
  y: number;
  /** Size in shape units (a line ignores both; a mirror's band is `height` thick). */
  width: number;
  height: number;
  /** Clockwise, in degrees. */
  rotation: number;
  /** Soft edge width, in shape units (0 to 1). */
  feather: number;
  /** Rectangle: round corners, 0 (square) to 1 (fully round). */
  round?: number;
  /** Show the outside instead of the inside. */
  invert?: boolean;
}

export interface ClipBorder {
  /** Width in project pixels at the clip's own size (it scales with keyframed zooms). */
  width: number;
  /** #rrggbb */
  color: string;
}

export interface ClipShadow {
  /** #rrggbb */
  color: string;
  /** 0 to 1. */
  opacity: number;
  /** Blur radius in project pixels (a Gaussian with a standard deviation of half of it). */
  blur: number;
  /** Offset in project pixels (turns with the picture). */
  x: number;
  y: number;
}

/** A clip's frame: a border, round corners and a drop shadow. */
export interface ClipFrameStyle {
  border?: ClipBorder;
  /** Round corners of the picture (no mask), in project pixels at the clip's own size. */
  radius?: number;
  shadow?: ClipShadow;
}

export interface ChromaKey {
  /** The key colour, #rrggbb. */
  color: string;
  /** How much around the key colour goes see-through (ffmpeg's similarity), 0 to 1. */
  strength: number;
  /** Edge softness (ffmpeg's blend), 0 to 1. */
  softness: number;
  /** Spill removal, 0 (off) to 1 (all of it). */
  spill: number;
}

export const MASK_PROPS = ['maskX', 'maskY', 'maskWidth', 'maskHeight', 'maskRotation', 'maskFeather'] as const satisfies readonly KeyProp[];
type MaskProp = (typeof MASK_PROPS)[number];
const MASK_FIELD: Record<MaskProp, 'x' | 'y' | 'width' | 'height' | 'rotation' | 'feather'> = {
  maskX: 'x',
  maskY: 'y',
  maskWidth: 'width',
  maskHeight: 'height',
  maskRotation: 'rotation',
  maskFeather: 'feather',
};

export const EFFECT_LIMITS = {
  offset: 10,
  size: [0.001, 20] as const,
  feather: 1,
  borderWidth: 400,
  radius: 4000,
  shadowBlur: 400,
  shadowOffset: 2000,
} as const;

export const DEFAULT_KEY: Omit<ChromaKey, 'color'> = { strength: 0.12, softness: 0.08, spill: 0.5 };
export const DEFAULT_SHADOW: ClipShadow = { color: '#000000', opacity: 0.5, blur: 24, x: 0, y: 8 };
export const DEFAULT_BORDER: ClipBorder = { width: 8, color: '#d4a62a' };

/** The mask a shape starts with on a picture of this size: centred, 60% of the picture (a circle: of the shorter side). */
export function defaultMask(shape: MaskShape, picW: number, picH: number): ClipMask {
  const S = Math.min(picW, picH);
  const w = (0.6 * picW) / S;
  const h = (0.6 * picH) / S;
  const base = { shape, x: 0, y: 0, rotation: 0, feather: 0 };
  switch (shape) {
    case 'rectangle':
      return { ...base, width: w, height: h, round: 0 };
    case 'ellipse':
    case 'heart':
    case 'star':
      return { ...base, width: 0.6, height: 0.6 };
    case 'line':
      return { ...base, width: w, height: 0.2 };
    case 'mirror':
      return { ...base, width: w, height: 0.3 };
  }
}

// ---------------------------------------------------------------- values at a frame

type Timing = Pick<Clip, 'start' | 'in' | 'out'> & Partial<Pick<Clip, 'length' | 'hold' | 'reverse' | 'curve' | 'keyframes'>>;

/** A mask keyframe property's value without keyframes. */
export function maskBaseValue(clip: Pick<Clip, 'mask'>, prop: MaskProp): number {
  return clip.mask?.[MASK_FIELD[prop]] ?? 0;
}

/** The clip's mask at a timeline frame (its keyframed values eased, as every keyframe is). */
export function maskAt(clip: Timing & Pick<Clip, 'mask'>, frame: number): ClipMask | undefined {
  const m = clip.mask;
  if (!m) return undefined;
  if (!hasKeys(clip, MASK_PROPS)) return m;
  const p = keyPos(clip, frame);
  const out: ClipMask = { ...m };
  for (const k of MASK_PROPS) {
    const list = keysOf(clip, k);
    if (list) out[MASK_FIELD[k]] = interpolate(list, p, Boolean(clip.reverse));
  }
  out.width = Math.max(EFFECT_LIMITS.size[0], out.width);
  out.height = Math.max(EFFECT_LIMITS.size[0], out.height);
  out.feather = Math.max(0, out.feather);
  return out;
}

/** Does the clip's picture go through the effect pass (mask, key, border or round corners)? A shadow alone does not. */
export function hasPictureEffects(clip: Pick<Clip, 'mask' | 'chromaKey' | 'frameStyle'>): boolean {
  return Boolean(clip.mask || clip.chromaKey || clip.frameStyle?.border || clip.frameStyle?.radius);
}

/** Do the mask or border pictures change from frame to frame (keyframed mask, or the frame follows a keyframed crop)? */
export function effectsAnimated(clip: Pick<Clip, 'mask' | 'frameStyle' | 'keyframes'>): boolean {
  if (clip.mask) return hasKeys(clip, MASK_PROPS);
  return Boolean((clip.frameStyle?.border || clip.frameStyle?.radius) && hasKeys(clip, CROP_PROPS));
}

/** The shape the mask, border and corners follow at one frame, in shape units. */
export interface EffectShape {
  /** Picture size in source pixels and its shorter side. */
  W: number;
  H: number;
  S: number;
  /** The mask (null: the frame's rectangle below). */
  mask: ClipMask | null;
  /** No mask: the cropped picture's rectangle (centre and half sizes) and its corner radius. */
  rect: { cx: number; cy: number; hw: number; hh: number; r: number } | null;
  /** Border width (0: none), in shape units. */
  border: number;
  /** One source pixel, in shape units (the smallest edge). */
  aa: number;
}

/**
 * The shape at a frame, or null when the picture has no mask, border or corners. Border and corner
 * sizes are project pixels at the clip's own (not keyframed) size, turned into source pixels here.
 */
export function effectShapeAt(clip: Clip, media: Pick<MediaItem, 'probe' | 'kind'>, settings: Pick<ProjectSettings, 'width' | 'height'>, frame: number): EffectShape | null {
  const fs = clip.frameStyle;
  if (!clip.mask && !fs?.border && !fs?.radius) return null;
  const W = media.probe.width ?? settings.width;
  const H = media.probe.height ?? settings.height;
  const S = Math.min(W, H);
  const base = clipPlacement(clip, media, settings);
  // Project pixels per source pixel at the clip's own size.
  const k = base.w / Math.max(1e-9, base.crop.w);
  const toUnits = (px: number) => px / (k * S);
  const border = fs?.border && fs.border.width > 0 ? toUnits(fs.border.width) : 0;
  const mask = maskAt(clip, frame) ?? null;
  let rect: EffectShape['rect'] = null;
  if (!mask) {
    const c = cropAt(clip, frame) ?? { left: 0, top: 0, right: 0, bottom: 0 };
    const x0 = W * c.left;
    const x1 = W * (1 - c.right);
    const y0 = H * c.top;
    const y1 = H * (1 - c.bottom);
    const hw = (x1 - x0) / 2 / S;
    const hh = (y1 - y0) / 2 / S;
    rect = { cx: ((x0 + x1) / 2 - W / 2) / S, cy: ((y0 + y1) / 2 - H / 2) / S, hw, hh, r: Math.min(toUnits(fs?.radius ?? 0), hw, hh) };
  }
  return { W, H, S, mask, rect, border, aa: 1 / S };
}

// ---------------------------------------------------------------- shapes

const dot2 = (x: number, y: number) => x * x + y * y;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

function sdRoundBox(px: number, py: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(px) - hw + r;
  const qy = Math.abs(py) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** An ellipse's distance, the usual first-order estimate (exact on circles, close near any edge). */
function sdEllipse(px: number, py: number, rx: number, ry: number): number {
  const k0 = Math.hypot(px / rx, py / ry);
  const k1 = Math.hypot(px / (rx * rx), py / (ry * ry));
  if (k1 < 1e-12) return -Math.min(rx, ry);
  return (k0 * (k0 - 1)) / k1;
}

/** Inigo Quilez's heart (tip at the origin, lobes up to y = 1.1036, x within 0.6036), y up. */
function sdHeart(x: number, y: number): number {
  x = Math.abs(x);
  if (y + x > 1) return Math.sqrt(dot2(x - 0.25, y - 0.75)) - Math.SQRT2 / 4;
  const m = 0.5 * Math.max(x + y, 0);
  return Math.sqrt(Math.min(dot2(x, y - 1), dot2(x - m, y - m))) * sign(x - y);
}

/** Inigo Quilez's five-point star (outer radius r, inner ratio rf), y up. */
function sdStar5(x: number, y: number, r: number, rf: number): number {
  const k1x = 0.809016994375;
  const k1y = -0.587785252292;
  const k2x = -k1x;
  const k2y = k1y;
  x = Math.abs(x);
  let d = 2 * Math.max(k1x * x + k1y * y, 0);
  x -= d * k1x;
  y -= d * k1y;
  d = 2 * Math.max(k2x * x + k2y * y, 0);
  x -= d * k2x;
  y -= d * k2y;
  x = Math.abs(x);
  y -= r;
  const bax = rf * -k1y - 0;
  const bay = rf * k1x - 1;
  const h = clamp((x * bax + y * bay) / (bax * bax + bay * bay), 0, r);
  return Math.hypot(x - bax * h, y - bay * h) * sign(y * bax - x * bay);
}

const HEART_W = 1.2071;
const HEART_H = 1.1036;
/** The star's inner radius against its outer one. */
export const STAR_INNER = 0.45;

/**
 * A mask's signed distance function (negative inside), before Invert, in shape units: its turn and
 * sizes worked out once, so a picture's worth of pixels calls only this.
 */
export function maskDistanceFn(m: ClipMask): (u: number, v: number) => number {
  const th = (m.rotation * Math.PI) / 180;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const hw = Math.max(1e-6, m.width / 2);
  const hh = Math.max(1e-6, m.height / 2);
  const mx = m.x;
  const my = m.y;
  // Into the shape's own frame: un-turn about its centre.
  const px = (u: number, v: number) => (u - mx) * c + (v - my) * s;
  const py = (u: number, v: number) => -(u - mx) * s + (v - my) * c;
  switch (m.shape) {
    case 'rectangle': {
      const r = clamp(m.round ?? 0, 0, 1) * Math.min(hw, hh);
      return (u, v) => sdRoundBox(px(u, v), py(u, v), hw, hh, r);
    }
    case 'ellipse':
      return (u, v) => sdEllipse(px(u, v), py(u, v), hw, hh);
    case 'line':
      // Keeps the side below the line (turned with it).
      return (u, v) => -py(u, v);
    case 'mirror':
      return (u, v) => Math.abs(py(u, v)) - hh;
    case 'heart': {
      const sx = (2 * hw) / HEART_W;
      const sy = (2 * hh) / HEART_H;
      const k = Math.min(sx, sy);
      return (u, v) => sdHeart(px(u, v) / sx, (hh - py(u, v)) / sy) * k;
    }
    case 'star': {
      const r = Math.min(hw, hh);
      return (u, v) => sdStar5(px(u, v) / hw, -py(u, v) / hh, 1, STAR_INNER) * r;
    }
  }
}

/** A mask's signed distance at (u, v) in shape units (negative inside), before Invert. */
export function maskDistance(m: ClipMask, u: number, v: number): number {
  return maskDistanceFn(m)(u, v);
}

/** The smoothstep the feather uses: 1 well inside, 0 well outside, over `width` around the edge. */
export function featherStep(d: number, width: number): number {
  const t = clamp(0.5 - d / width, 0, 1);
  return t * t * (3 - 2 * t);
}

/** The shape's distance (Invert applied) and its feather width, for a picture `aa` wide per pixel. */
function shapeOf(sh: EffectShape, aa: number): { dist: (u: number, v: number) => number; feather: number } {
  if (sh.mask) {
    const f = maskDistanceFn(sh.mask);
    const inv = Boolean(sh.mask.invert);
    return { dist: inv ? (u, v) => -f(u, v) : f, feather: Math.max(sh.mask.feather, aa) };
  }
  const r = sh.rect!;
  return { dist: (u, v) => sdRoundBox(u - r.cx, v - r.cy, r.hw, r.hh, r.r), feather: aa };
}

/**
 * The effect pass at one point of the picture (u, v in shape units): `mask`, the mask's alpha (the
 * feathered shape, or the frame's rounded rectangle), and `border`, how much of the border colour
 * covers the footage there (1 beyond the edge pulled in by the border's width; a crisp inner edge).
 *
 * THE COMPOSITE (preview and export): the footage (its own alpha times the key's, after its look)
 * times the mask; then the border colour, its alpha `border x mask`, laid over it (an ordinary "over").
 */
export function effectPixel(sh: EffectShape, u: number, v: number): { mask: number; border: number } {
  const { dist, feather } = shapeOf(sh, sh.aa);
  const d = dist(u, v);
  const mask = featherStep(d, feather);
  if (!(sh.border > 0)) return { mask, border: 0 };
  return { mask, border: 1 - featherStep(d + sh.border, sh.aa) };
}

/** The mask pictures' shorter side at most (the export scales them up to the footage's size). */
export const EFFECT_RASTER_SHORT = 1080;

/** The size of a footage's mask pictures (at most EFFECT_RASTER_SHORT on the shorter side). */
export function rasterSize(W: number, H: number, maxShort = EFFECT_RASTER_SHORT): { w: number; h: number } {
  const k = Math.min(1, maxShort / Math.min(W, H));
  return { w: Math.max(1, Math.round(W * k)), h: Math.max(1, Math.round(H * k)) };
}

/**
 * The effect pass as two 8-bit pictures (row by row, rasterSize of the footage): the mask's alpha, and
 * the border layer's alpha (`border x mask`; its colour is the border colour). A smaller picture than
 * the footage smooths its edges over one of its own pixels.
 */
export function effectRasters(sh: EffectShape, maxShort = EFFECT_RASTER_SHORT): { w: number; h: number; mask: Uint8Array; border: Uint8Array | null } {
  const { W, H, S } = sh;
  const { w, h } = rasterSize(W, H, maxShort);
  const aa = Math.max(sh.aa, Math.max(W / w, H / h) / S);
  const { dist, feather } = shapeOf(sh, aa);
  const bw = sh.border;
  const mask = new Uint8Array(w * h);
  const bord = bw > 0 ? new Uint8Array(w * h) : null;
  const sx = W / w;
  const sy = H / h;
  for (let j = 0; j < h; j += 1) {
    const v = ((j + 0.5) * sy - H / 2) / S;
    const row = j * w;
    for (let i = 0; i < w; i += 1) {
      const u = ((i + 0.5) * sx - W / 2) / S;
      const d = dist(u, v);
      const m = featherStep(d, feather);
      mask[row + i] = Math.round(m * 255);
      if (bord) bord[row + i] = Math.round((1 - featherStep(d + bw, aa)) * m * 255);
    }
  }
  return { w, h, mask, border: bord };
}

// ---------------------------------------------------------------- chroma key

/** #rrggbb as 0-255 numbers. */
export function hexRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Round half to even (as C's lrint, which ffmpeg's lookup tables use). */
function rint(v: number): number {
  const f = Math.floor(v);
  const r = v - f;
  if (r > 0.5) return f + 1;
  if (r < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** BT.709 full-range chroma weights (U row, then V row) and the offset (as alpha x 0.5). */
export const KEY_UV = { u: [-0.1146, -0.3854, 0.5], v: [0.5, -0.4542, -0.0458] } as const;

/** 8-bit chroma (u, v) of an 8-bit R'G'B' colour, as the export computes it (each term rounded, as colorchannelmixer). */
export function keyChroma(r: number, g: number, b: number): [number, number] {
  const ch = (w: readonly number[]) => clamp(rint(w[0] * r) + rint(w[1] * g) + rint(w[2] * b) + 128, 0, 255);
  return [ch(KEY_UV.u), ch(KEY_UV.v)];
}

/** How far two chroma pairs are, ffmpeg chromakey's measure (0 to 1). */
export function chromaDistance(u: number, v: number, ku: number, kv: number): number {
  return Math.sqrt(((u - ku) * (u - ku) + (v - kv) * (v - kv)) / (255 * 255 * 2));
}

/** The key's alpha (0 see-through to 1 solid) for 8-bit chroma (u, v). */
export function keyAlphaUV(key: Pick<ChromaKey, 'strength' | 'softness'>, u: number, v: number, ku: number, kv: number): number {
  const d = chromaDistance(u, v, ku, kv);
  if (key.softness > 1e-4) return clamp((d - key.strength) / key.softness, 0, 1);
  return d > key.strength ? 1 : 0;
}

/** The key's alpha for an 8-bit R'G'B' pixel. */
export function keyAlpha(key: ChromaKey, r: number, g: number, b: number): number {
  const [ku, kv] = keyChroma(...hexRgb(key.color));
  const [u, v] = keyChroma(r, g, b);
  return keyAlphaUV(key, u, v, ku, kv);
}

/** The key colour's strongest channel (0 red, 1 green, 2 blue): the one spill removal pulls down. */
export function spillChannel(color: string): 0 | 1 | 2 {
  const [r, g, b] = hexRgb(color);
  return g >= r && g >= b ? 1 : b >= r ? 2 : 0;
}

/** Spill removal on an 8-bit pixel: the key's channel goes no higher than a mix towards the mean of the other two. */
export function despill(key: ChromaKey, rgb: [number, number, number]): [number, number, number] {
  if (!(key.spill > 0)) return rgb;
  const c = spillChannel(key.color);
  const [p, q] = [0, 1, 2].filter((i) => i !== c);
  const mixed = clamp(rint((1 - key.spill) * rgb[c]) + rint((key.spill / 2) * rgb[p]) + rint((key.spill / 2) * rgb[q]), 0, 255);
  const out: [number, number, number] = [...rgb];
  out[c] = Math.min(rgb[c], mixed);
  return out;
}

// ---------------------------------------------------------------- checks

type Fail = (message: string) => never;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const HEX = /^#[0-9a-fA-F]{6}$/;

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], at: string, fail: Fail): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`${at} has an unknown field "${k.slice(0, 40)}". Allowed: ${allowed.join(', ')}.`);
}
function num(v: unknown, at: string, lo: number, hi: number, fail: Fail): number {
  if (!finite(v) || v < lo || v > hi) fail(`${at} must be a number from ${lo} to ${hi}.`);
  return v + 0;
}
function color(v: unknown, at: string, fail: Fail): string {
  if (typeof v !== 'string' || !HEX.test(v)) fail(`${at} must be a color like "#d4a62a".`);
  return v.toLowerCase();
}

/** A mask from a file or a command. */
export function maskShape(v: unknown, at: string, fail: Fail): ClipMask {
  if (!isObj(v)) fail(`${at} must be an object.`);
  onlyKeys(v, ['shape', 'x', 'y', 'width', 'height', 'rotation', 'feather', 'round', 'invert'], at, fail);
  if (typeof v.shape !== 'string' || !(MASK_SHAPES as readonly string[]).includes(v.shape)) fail(`${at}.shape must be one of: ${MASK_SHAPES.join(', ')}.`);
  const m: ClipMask = {
    shape: v.shape as MaskShape,
    x: num(v.x, `${at}.x`, -EFFECT_LIMITS.offset, EFFECT_LIMITS.offset, fail),
    y: num(v.y, `${at}.y`, -EFFECT_LIMITS.offset, EFFECT_LIMITS.offset, fail),
    width: num(v.width, `${at}.width`, EFFECT_LIMITS.size[0], EFFECT_LIMITS.size[1], fail),
    height: num(v.height, `${at}.height`, EFFECT_LIMITS.size[0], EFFECT_LIMITS.size[1], fail),
    rotation: num(v.rotation, `${at}.rotation`, -360, 360, fail),
    feather: num(v.feather, `${at}.feather`, 0, EFFECT_LIMITS.feather, fail),
  };
  if (v.round !== undefined) {
    const r = num(v.round, `${at}.round`, 0, 1, fail);
    if (r > 0) m.round = r;
  }
  if (v.invert !== undefined) {
    if (typeof v.invert !== 'boolean') fail(`${at}.invert must be true or false.`);
    if (v.invert) m.invert = true;
  }
  return m;
}

/** A clip frame (border, corners, shadow) from a file or a command; undefined when it holds nothing. */
export function frameStyleShape(v: unknown, at: string, fail: Fail): ClipFrameStyle | undefined {
  if (!isObj(v)) fail(`${at} must be an object.`);
  onlyKeys(v, ['border', 'radius', 'shadow'], at, fail);
  const out: ClipFrameStyle = {};
  if (v.border !== undefined && v.border !== null) {
    const b = v.border;
    if (!isObj(b)) fail(`${at}.border must be an object.`);
    onlyKeys(b, ['width', 'color'], `${at}.border`, fail);
    const width = num(b.width, `${at}.border.width`, 0, EFFECT_LIMITS.borderWidth, fail);
    if (width > 0) out.border = { width, color: color(b.color, `${at}.border.color`, fail) };
  }
  if (v.radius !== undefined && v.radius !== null) {
    const r = num(v.radius, `${at}.radius`, 0, EFFECT_LIMITS.radius, fail);
    if (r > 0) out.radius = r;
  }
  if (v.shadow !== undefined && v.shadow !== null) {
    const s = v.shadow;
    if (!isObj(s)) fail(`${at}.shadow must be an object.`);
    onlyKeys(s, ['color', 'opacity', 'blur', 'x', 'y'], `${at}.shadow`, fail);
    const shadow: ClipShadow = {
      color: color(s.color, `${at}.shadow.color`, fail),
      opacity: num(s.opacity, `${at}.shadow.opacity`, 0, 1, fail),
      blur: num(s.blur, `${at}.shadow.blur`, 0, EFFECT_LIMITS.shadowBlur, fail),
      x: num(s.x, `${at}.shadow.x`, -EFFECT_LIMITS.shadowOffset, EFFECT_LIMITS.shadowOffset, fail),
      y: num(s.y, `${at}.shadow.y`, -EFFECT_LIMITS.shadowOffset, EFFECT_LIMITS.shadowOffset, fail),
    };
    if (shadow.opacity > 0) out.shadow = shadow;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A chroma key from a file or a command. */
export function chromaKeyShape(v: unknown, at: string, fail: Fail): ChromaKey {
  if (!isObj(v)) fail(`${at} must be an object.`);
  onlyKeys(v, ['color', 'strength', 'softness', 'spill'], at, fail);
  return {
    color: color(v.color, `${at}.color`, fail),
    strength: num(v.strength, `${at}.strength`, 0, 1, fail),
    softness: num(v.softness, `${at}.softness`, 0, 1, fail),
    spill: num(v.spill, `${at}.spill`, 0, 1, fail),
  };
}

// ---------------------------------------------------------------- commands

export interface SetMask {
  type: 'setMask';
  clipId: string;
  /** The whole mask, or null to take it off (its keyframes go with it). */
  mask: ClipMask | null;
}
export interface SetFrameStyle {
  type: 'setFrameStyle';
  clipId: string;
  /** The whole frame (border, corners, shadow), or null to take it off. */
  style: ClipFrameStyle | null;
}
export interface SetChromaKey {
  type: 'setChromaKey';
  clipId: string;
  key: ChromaKey | null;
}
/** Remove background on (a person cut out of the shot, core/matte.ts) or off. */
export interface SetRemoveBackground {
  type: 'setRemoveBackground';
  clipId: string;
  on: boolean;
}
export type EffectCommand = SetMask | SetFrameStyle | SetChromaKey | SetRemoveBackground;

const err: Fail = (m) => {
  throw new CommandError(m);
};

function clipIdOf(o: Record<string, unknown>): string {
  if (typeof o.clipId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(o.clipId)) err('clipId must be an id.');
  return o.clipId as string;
}

/** Check an effect command from an untrusted caller (validate.ts calls this). */
export function validateEffectCommand(o: Record<string, unknown>): EffectCommand {
  switch (o.type) {
    case 'setMask':
      onlyKeys(o, ['type', 'clipId', 'mask'], 'Command "setMask"', err);
      if (!Object.hasOwn(o, 'mask')) err('Command "setMask" is missing "mask".');
      return { type: 'setMask', clipId: clipIdOf(o), mask: o.mask === null ? null : maskShape(o.mask, 'mask', err) };
    case 'setFrameStyle':
      onlyKeys(o, ['type', 'clipId', 'style'], 'Command "setFrameStyle"', err);
      if (!Object.hasOwn(o, 'style')) err('Command "setFrameStyle" is missing "style".');
      return { type: 'setFrameStyle', clipId: clipIdOf(o), style: o.style === null ? null : frameStyleShape(o.style, 'style', err) ?? null };
    case 'setRemoveBackground':
      onlyKeys(o, ['type', 'clipId', 'on'], 'Command "setRemoveBackground"', err);
      if (typeof o.on !== 'boolean') err('Command "setRemoveBackground" needs "on": true or false.');
      return { type: 'setRemoveBackground', clipId: clipIdOf(o), on: o.on as boolean };
    default:
      onlyKeys(o, ['type', 'clipId', 'key'], 'Command "setChromaKey"', err);
      if (!Object.hasOwn(o, 'key')) err('Command "setChromaKey" is missing "key".');
      return { type: 'setChromaKey', clipId: clipIdOf(o), key: o.key === null ? null : chromaKeyShape(o.key, 'key', err) };
  }
}

function clipName(doc: Doc, clip: Clip): string {
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  return m ? `"${m.name}"` : 'the clip';
}

/** Can this clip take masks, frames and keys? Only pictures: video and images on video tracks. */
export function effectsAllowed(doc: Pick<Doc, 'media' | 'tracks'>, clip: Pick<Clip, 'mediaId' | 'trackId'>): boolean {
  const track = doc.tracks.find((t) => t.id === clip.trackId);
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  return Boolean(track?.kind === 'video' && m && m.kind !== 'audio' && m.probe.hasVideo !== false);
}

/** Apply an effect command (apply.ts calls this; the edit's author is marked by markEditAuthors). */
export function applyEffectCommand(doc: Doc, body: EffectCommand, author: Author): Doc {
  const clip = doc.clips.find((c) => c.id === body.clipId) ?? err('No clip with that id (it may have been deleted).');
  if (!effectsAllowed(doc, clip)) err(`${clip.mediaId ? clipName(doc, clip) : 'A caption or title'} has no picture. Masks, frames and chroma key go on video and image clips.`);
  const next: Clip = { ...clip, editedBy: author };
  if (body.type === 'setRemoveBackground') {
    if (!body.on) {
      if (!clip.removeBg) return doc;
      delete next.removeBg;
    } else {
      if (clip.removeBg) return doc;
      next.removeBg = true;
    }
    return { ...doc, clips: doc.clips.map((c) => (c.id === clip.id ? next : c)) };
  }
  if (body.type === 'setMask') {
    if (body.mask) next.mask = body.mask;
    else {
      delete next.mask;
      // The mask's keyframes go with it.
      if (next.keyframes) {
        const kf = { ...next.keyframes };
        for (const p of MASK_PROPS) delete kf[p];
        if (Object.values(kf).some((l) => l?.length)) next.keyframes = kf;
        else delete next.keyframes;
      }
    }
  } else if (body.type === 'setFrameStyle') {
    if (body.style && Object.keys(body.style).length) next.frameStyle = body.style;
    else delete next.frameStyle;
  } else if (body.key) next.chromaKey = body.key;
  else delete next.chromaKey;
  return { ...doc, clips: doc.clips.map((c) => (c.id === clip.id ? next : c)) };
}

/** The History line of an effect command. */
export function describeEffect(doc: Doc, body: EffectCommand): string {
  const clip = doc.clips.find((c) => c.id === body.clipId);
  const name = clip ? clipName(doc, clip) : 'the clip';
  if (body.type === 'setRemoveBackground') return body.on ? `Removed the background of ${name}` : `Put the background of ${name} back`;
  if (body.type === 'setMask') {
    if (!body.mask) return `Removed the mask from ${name}`;
    const shape = MASK_LABEL[body.mask.shape].toLowerCase();
    return clip?.mask ? `Changed the ${shape} mask on ${name}` : `Added a ${shape} mask to ${name}`;
  }
  if (body.type === 'setFrameStyle') {
    if (!body.style) return `Removed the border and shadow from ${name}`;
    const parts = [body.style.border ? 'a border' : '', body.style.radius ? 'round corners' : '', body.style.shadow ? 'a shadow' : ''].filter(Boolean);
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? 'a frame';
    return clip?.frameStyle ? `Changed the frame of ${name} (${list})` : `Added ${list} to ${name}`;
  }
  if (!body.key) return `Removed the chroma key from ${name}`;
  return clip?.chromaKey ? `Changed the chroma key on ${name}` : `Keyed out ${body.key.color} on ${name}`;
}

/** What a clip's effects look like in read_project (agents). */
export function effectsInfo(clip: Pick<Clip, 'mask' | 'frameStyle' | 'chromaKey'>): { mask?: ClipMask; clipFrame?: ClipFrameStyle; chromaKey?: ChromaKey } {
  // (Remove background has a status that lives in the app: api/session.ts adds it.)
  const out: { mask?: ClipMask; clipFrame?: ClipFrameStyle; chromaKey?: ChromaKey } = {};
  if (clip.mask) out.mask = clip.mask;
  if (clip.frameStyle) out.clipFrame = clip.frameStyle;
  if (clip.chromaKey) out.chromaKey = clip.chromaKey;
  return out;
}

/** A shadow's offset in the project frame: it turns with the picture (as a CSS drop-shadow on a turned element). */
export function shadowOffset(shadow: ClipShadow, rotation: number): { dx: number; dy: number } {
  const th = (rotation * Math.PI) / 180;
  return { dx: shadow.x * Math.cos(th) - shadow.y * Math.sin(th), dy: shadow.x * Math.sin(th) + shadow.y * Math.cos(th) };
}
