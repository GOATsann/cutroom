/**
 * Text animations, number counters and shapes, CapCut's "Animation" panel for text:
 * an In animation as the clip appears, an Out animation as it goes, and a Loop animation in between.
 *
 * Everything here is a pure function of a clip and a whole timeline frame, so the preview and the
 * export get the same state on every frame: the text renderer (renderer/src/preview/textAnimRender.ts)
 * draws a frame from it, the preview shows that drawing, and the export overlays the same drawing,
 * picked per frame from a sprite (the path word-timed captions already use).
 */
import { easeValue, EASES, type Ease } from './ease';
import { clipLength } from './time';
import type { Clip } from './types';

export const TEXT_ANIM_PRESETS = ['fade', 'pop', 'slam', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'typewriter', 'wipe', 'bounce', 'zoom', 'shake', 'blurIn'] as const;
export type TextAnimPreset = (typeof TEXT_ANIM_PRESETS)[number];

/** The names people see (CapCut's words where it has them). */
export const TEXT_ANIM_LABEL: Record<TextAnimPreset, string> = {
  fade: 'Fade',
  pop: 'Pop',
  slam: 'Slam',
  slideUp: 'Slide up',
  slideDown: 'Slide down',
  slideLeft: 'Slide left',
  slideRight: 'Slide right',
  typewriter: 'Typewriter',
  wipe: 'Wipe',
  bounce: 'Bounce',
  zoom: 'Zoom',
  shake: 'Shake',
  blurIn: 'Blur in',
};

/** One part of a text animation: a preset over `length` timeline frames (a Loop's period), eased. */
export interface TextAnimPart {
  preset: TextAnimPreset;
  length: number;
  ease?: Ease;
}

/** A text clip's animation: In as it appears, Out as it goes, Loop in between. */
export interface TextAnimation {
  in?: TextAnimPart;
  out?: TextAnimPart;
  loop?: TextAnimPart;
}

/**
 * How a text clip is drawn on one frame, on top of its look. Two kinds of change:
 *  - its MOTION (opacity, a move, a size): applied when the picture is placed, per frame, by the
 *    preview's transform and the export's per-frame tables (textMotionAt), so it is smooth at the
 *    project's frame rate whatever the size of the text;
 *  - its PICTURE (the letters typed so far, the share wiped on, a blur): drawn into the picture
 *    itself (the export's sprite cells; textPictureKey).
 * Offsets are shares of the box at rest (dx of its width, dy of its height); blur is a share of the
 * box height; reveal is the share of the characters shown (typewriter) and wipe the share of the box
 * shown from the left.
 */
export interface TextAnimState {
  opacity: number;
  dx: number;
  dy: number;
  scale: number;
  reveal: number;
  wipe: number;
  blur: number;
}

export const REST_STATE: TextAnimState = { opacity: 1, dx: 0, dy: 0, scale: 1, reveal: 1, wipe: 1, blur: 0 };

/** Default lengths: In and Out half a second, a Loop's period one second. */
export function defaultAnimLength(fps: number, part: 'in' | 'out' | 'loop'): number {
  return Math.max(1, Math.round(fps * (part === 'loop' ? 1 : 0.5)));
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** A bounce landing (the classic "bounce out" curve): 0 to 1 with three dropping hops. */
function bounceOut(u: number): number {
  const n = 7.5625;
  const d = 2.75;
  if (u < 1 / d) return n * u * u;
  if (u < 2 / d) return n * (u -= 1.5 / d) * u + 0.75;
  if (u < 2.5 / d) return n * (u -= 2.25 / d) * u + 0.9375;
  return n * (u -= 2.625 / d) * u + 0.984375;
}

/**
 * The state of an In animation at progress p (0: not shown yet, 1: at rest), after the easing.
 * Out animations play the same curve backwards (the text leaves the way it came).
 */
export function inState(preset: TextAnimPreset, p: number): TextAnimState {
  const e = clamp01(p);
  const s: TextAnimState = { ...REST_STATE };
  switch (preset) {
    case 'fade':
      s.opacity = e;
      break;
    case 'pop':
      // Grows past its size, then settles.
      s.scale = e < 0.7 ? 0.3 + (0.82 * e) / 0.7 : 1.12 - (0.12 * (e - 0.7)) / 0.3;
      s.opacity = clamp01(e * 3);
      break;
    case 'slam':
      // Stamped down from big: a hard landing a little under its size, then rest.
      s.scale = e < 0.8 ? 2.4 - (1.46 * e) / 0.8 : 0.94 + (0.06 * (e - 0.8)) / 0.2;
      s.opacity = clamp01(e * 2.5);
      break;
    case 'slideUp':
      s.dy = (1 - e) * 0.6;
      s.opacity = e;
      break;
    case 'slideDown':
      s.dy = -(1 - e) * 0.6;
      s.opacity = e;
      break;
    case 'slideLeft':
      s.dx = (1 - e) * 0.3;
      s.opacity = e;
      break;
    case 'slideRight':
      s.dx = -(1 - e) * 0.3;
      s.opacity = e;
      break;
    case 'typewriter':
      s.reveal = e;
      break;
    case 'wipe':
      s.wipe = e;
      break;
    case 'bounce':
      s.dy = -(1 - bounceOut(e)) * 1.2;
      s.opacity = clamp01(e * 4);
      break;
    case 'zoom':
      s.scale = 0.2 + 0.8 * e;
      s.opacity = e;
      break;
    case 'shake':
      s.dx = Math.sin(e * Math.PI * 6) * (1 - e) * 0.06;
      s.opacity = clamp01(e * 4);
      break;
    case 'blurIn':
      s.blur = (1 - e) * 0.25;
      s.opacity = e;
      break;
  }
  return s;
}

/** The state of a Loop animation at phase φ (0 to 1 through its period). */
export function loopState(preset: TextAnimPreset, phase: number): TextAnimState {
  const f = phase - Math.floor(phase);
  const w = Math.sin(2 * Math.PI * f);
  const s: TextAnimState = { ...REST_STATE };
  switch (preset) {
    case 'fade':
      s.opacity = 0.55 + 0.45 * Math.cos(2 * Math.PI * f);
      break;
    case 'pop':
      s.scale = 1 + 0.06 * w;
      break;
    case 'slam':
      // A beat: a quick hit at the start of each period.
      s.scale = 1 + 0.1 * Math.max(0, 1 - f * 4);
      break;
    case 'slideUp':
      s.dy = -0.08 * w;
      break;
    case 'slideDown':
      s.dy = 0.08 * w;
      break;
    case 'slideLeft':
      s.dx = -0.04 * w;
      break;
    case 'slideRight':
      s.dx = 0.04 * w;
      break;
    case 'typewriter':
      s.reveal = clamp01(f * 1.25);
      break;
    case 'wipe':
      s.wipe = clamp01(f * 1.25);
      break;
    case 'bounce':
      s.dy = -0.25 * Math.abs(Math.sin(Math.PI * f));
      break;
    case 'zoom':
      s.scale = 1 + 0.08 * w;
      break;
    case 'shake':
      s.dx = 0.03 * Math.sin(2 * Math.PI * f * 4);
      s.dy = 0.02 * Math.sin(2 * Math.PI * f * 3);
      break;
    case 'blurIn':
      s.blur = 0.05 * (0.5 - 0.5 * Math.cos(2 * Math.PI * f));
      break;
  }
  return s;
}

/**
 * The animation state of a clip at a timeline frame (whole frames). The In part runs over the clip's
 * first frames (frame 0 at progress 0, so the text appears from nothing), the Out part over its last
 * (the last frame at progress 0: gone), the Loop in between, counted from the end of the In part.
 * When In and Out together are longer than the clip, both are shortened in proportion.
 */
export function textAnimAt(clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'textAnim'>, frame: number): TextAnimState {
  const a = clip.textAnim;
  if (!a) return REST_STATE;
  const len = clipLength(clip);
  const k = Math.floor(frame) - clip.start;
  if (k < 0 || k >= len) return REST_STATE;
  let inLen = a.in?.length ?? 0;
  let outLen = a.out?.length ?? 0;
  if (inLen + outLen > len) {
    const f = len / (inLen + outLen);
    inLen = Math.floor(inLen * f);
    outLen = Math.floor(outLen * f);
  }
  if (a.in && inLen > 0 && k < inLen) return tidy(inState(a.in.preset, easeValue(a.in.ease ?? 'out', k / inLen)));
  if (a.out && outLen > 0 && k >= len - outLen) return tidy(inState(a.out.preset, easeValue(a.out.ease ?? 'in', (len - 1 - k) / outLen)));
  if (a.loop && a.loop.length > 0) {
    const t = (k - inLen) % a.loop.length;
    return tidy(loopState(a.loop.preset, easeValue(a.loop.ease ?? 'linear', t / a.loop.length)));
  }
  return REST_STATE;
}

/** Each value to 1/10,000 (and never -0): frames with the same key draw exactly the same. */
function tidy(s: TextAnimState): TextAnimState {
  const r = (v: number) => Math.round(v * 10000) / 10000 + 0;
  return { opacity: r(s.opacity), dx: r(s.dx), dy: r(s.dy), scale: r(s.scale), reveal: r(s.reveal), wipe: r(s.wipe), blur: r(s.blur) };
}

/** A state's picture part as a short key, so frames whose picture is the same share one drawing (the export's sprite cells). */
export function textPictureKey(s: TextAnimState): string {
  return `${s.reveal},${s.wipe},${s.blur}`;
}

/** The same state with its motion taken out (what goes into the picture itself). */
export function pictureOnly(s: TextAnimState): TextAnimState {
  return { ...REST_STATE, reveal: s.reveal, wipe: s.wipe, blur: s.blur };
}

/**
 * A text clip's motion on a frame, in project pixels: its move (from its box at rest of restW x
 * restH), its size (times the clip's own scale) and its opacity. THE numbers the preview's transform
 * and the export's per-frame tables both use.
 */
export interface TextMotion {
  x: number;
  y: number;
  scale: number;
  opacity: number;
}

export function textMotionAt(clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'textAnim'>, frame: number, restW: number, restH: number): TextMotion {
  const s = textAnimAt(clip, frame);
  const r = (v: number) => Math.round(v * 100) / 100 + 0;
  return { x: r(s.dx * restW), y: r(s.dy * restH), scale: s.scale, opacity: s.opacity };
}

/** Does the clip's animation move it, size it or fade it (not only change its picture)? */
export function textAnimMoves(clip: Pick<Clip, 'textAnim'>): boolean {
  const a = clip.textAnim;
  if (!a) return false;
  // Typewriter and Wipe only change the picture; every other preset moves, sizes or fades it.
  return [a.in, a.out, a.loop].some((p) => p && p.preset !== 'typewriter' && p.preset !== 'wipe');
}

// ---------------------------------------------------------------- Counters

/**
 * A number counter: a text clip that counts from `from` to `to` (CapCut's "number" text). The clip's
 * text is the label, with `{n}` where the number goes ("{n} views"); without `{n}` the number comes
 * before the text. It counts over `length` frames from the clip's start (the whole clip by default).
 */
export interface Counter {
  from: number;
  to: number;
  /** Digits after the point (0 to 3). */
  decimals?: number;
  /** Thousands separators ("10,000"). Default on. */
  separator?: boolean;
  ease?: Ease;
  length?: number;
}

export const COUNTER_TOKEN = '{n}';
const COUNTER_LIMIT = 1e12;

/** A number as the counter writes it: its decimals, with thousands separators unless they are off. */
export function formatCounter(value: number, c: Pick<Counter, 'decimals' | 'separator'>): string {
  const d = Math.max(0, Math.min(3, Math.round(c.decimals ?? 0)));
  const fixed = Math.abs(value).toFixed(d);
  const [whole, frac] = fixed.split('.');
  const grouped = c.separator === false ? whole : whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  // Never "-0" for a value that rounds to zero.
  const sign = value < 0 && Number(fixed) !== 0 ? '-' : '';
  return `${sign}${grouped}${frac !== undefined ? `.${frac}` : ''}`;
}

/** The counter's value at a timeline frame: `from` on the clip's first frame, `to` on the last counting frame and after. */
export function counterValueAt(clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'counter'>, frame: number): number {
  const c = clip.counter;
  if (!c) return 0;
  const len = clipLength(clip);
  const span = Math.max(1, Math.min(len, c.length ?? len));
  const k = Math.max(0, Math.floor(frame) - clip.start);
  const u = span <= 1 ? 1 : Math.min(1, k / (span - 1));
  return c.from + (c.to - c.from) * easeValue(c.ease ?? 'out', u);
}

/** The text a counter clip shows at a frame: its label with the number in place of {n}. */
export function counterTextAt(clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'counter' | 'text'>, frame: number): string {
  const n = formatCounter(counterValueAt(clip, frame), clip.counter ?? {});
  const label = clip.text ?? '';
  if (label.includes(COUNTER_TOKEN)) return label.split(COUNTER_TOKEN).join(n);
  return label.trim() ? `${n} ${label}` : n;
}

// ---------------------------------------------------------------- Shapes

export const SHAPE_KINDS = ['arrow', 'circle', 'rectangle', 'line', 'underline', 'highlight'] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];

export const SHAPE_LABEL: Record<ShapeKind, string> = { arrow: 'Arrow', circle: 'Circle', rectangle: 'Rectangle', line: 'Line', underline: 'Underline', highlight: 'Highlight' };

/**
 * A shape clip: drawn by the text renderer in place of text, on a Text track, with the same
 * position, animations and export path as titles. Sizes in project pixels; an arrow points right
 * (turn it with the clip's rotation).
 */
export interface Shape {
  kind: ShapeKind;
  width: number;
  height: number;
  color: string;
  /** Line thickness in project pixels (outlines, lines and arrows). */
  stroke: number;
  /** Filled instead of outlined (rectangles and circles). */
  fill?: boolean;
  /** 0 to 1 (a highlight is see-through by default). */
  opacity?: number;
}

/** A shape's look before anyone changes it, for a frame of height H. */
export function defaultShape(kind: ShapeKind, H: number): Shape {
  const u = H / 1080;
  const r = (v: number) => Math.max(1, Math.round(v * u));
  switch (kind) {
    case 'arrow':
      return { kind, width: r(420), height: r(90), color: '#ffffff', stroke: r(18) };
    case 'circle':
      return { kind, width: r(320), height: r(320), color: '#ff3b30', stroke: r(14) };
    case 'rectangle':
      return { kind, width: r(520), height: r(300), color: '#ff3b30', stroke: r(12) };
    case 'line':
      return { kind, width: r(520), height: r(12), color: '#ffffff', stroke: r(12) };
    case 'underline':
      return { kind, width: r(520), height: r(26), color: '#ffd34d', stroke: r(26), fill: true };
    case 'highlight':
      return { kind, width: r(520), height: r(90), color: '#ffd34d', stroke: r(10), fill: true, opacity: 0.45 };
  }
}

// ---------------------------------------------------------------- Checks (commands and project files)

const MAX_ANIM_FRAMES = 100_000;
const HEX = /^#[0-9a-f]{6}$/i;

function partShape(raw: unknown, fail: (m: string) => never, at: string): TextAnimPart {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fail(`${at} must be an object.`)) as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['preset', 'length', 'ease'].includes(k)) fail(`${at} has an unknown field "${k}".`);
  if (!TEXT_ANIM_PRESETS.includes(o.preset as TextAnimPreset)) fail(`${at}.preset must be one of: ${TEXT_ANIM_PRESETS.join(', ')}.`);
  if (typeof o.length !== 'number' || !Number.isInteger(o.length) || o.length < 1 || o.length > MAX_ANIM_FRAMES) fail(`${at}.length must be a whole number of frames from 1.`);
  const p: TextAnimPart = { preset: o.preset as TextAnimPreset, length: o.length as number };
  if (o.ease !== undefined) {
    if (!EASES.includes(o.ease as Ease)) fail(`${at}.ease must be one of: ${EASES.join(', ')}.`);
    p.ease = o.ease as Ease;
  }
  return p;
}

/** A text animation from a command or a project file (throws through `fail`). Null when it has no parts. */
export function cleanTextAnimation(raw: unknown, fail: (m: string) => never, at = 'textAnim'): TextAnimation | null {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fail(`${at} must be an object.`)) as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['in', 'out', 'loop'].includes(k)) fail(`${at} has an unknown field "${k}".`);
  const a: TextAnimation = {};
  for (const k of ['in', 'out', 'loop'] as const) if (o[k] !== undefined && o[k] !== null) a[k] = partShape(o[k], fail, `${at}.${k}`);
  return a.in || a.out || a.loop ? a : null;
}

/** A counter from a command or a project file. */
export function cleanCounter(raw: unknown, fail: (m: string) => never, at = 'counter'): Counter {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fail(`${at} must be an object.`)) as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['from', 'to', 'decimals', 'separator', 'ease', 'length'].includes(k)) fail(`${at} has an unknown field "${k}".`);
  const num = (v: unknown, name: string) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= COUNTER_LIMIT ? v : fail(`${at}.${name} must be a number between -1e12 and 1e12.`));
  const c: Counter = { from: num(o.from, 'from'), to: num(o.to, 'to') };
  if (o.decimals !== undefined) {
    if (typeof o.decimals !== 'number' || !Number.isInteger(o.decimals) || o.decimals < 0 || o.decimals > 3) fail(`${at}.decimals must be 0, 1, 2 or 3.`);
    c.decimals = o.decimals as number;
  }
  if (o.separator !== undefined) {
    if (typeof o.separator !== 'boolean') fail(`${at}.separator must be true or false.`);
    c.separator = o.separator as boolean;
  }
  if (o.ease !== undefined) {
    if (!EASES.includes(o.ease as Ease)) fail(`${at}.ease must be one of: ${EASES.join(', ')}.`);
    c.ease = o.ease as Ease;
  }
  if (o.length !== undefined) {
    if (typeof o.length !== 'number' || !Number.isInteger(o.length) || o.length < 1 || o.length > MAX_ANIM_FRAMES) fail(`${at}.length must be a whole number of frames from 1.`);
    c.length = o.length as number;
  }
  return c;
}

/** A shape from a command or a project file. */
export function cleanShape(raw: unknown, fail: (m: string) => never, at = 'shape'): Shape {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fail(`${at} must be an object.`)) as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['kind', 'width', 'height', 'color', 'stroke', 'fill', 'opacity'].includes(k)) fail(`${at} has an unknown field "${k}".`);
  if (!SHAPE_KINDS.includes(o.kind as ShapeKind)) fail(`${at}.kind must be one of: ${SHAPE_KINDS.join(', ')}.`);
  const px = (v: unknown, name: string, lo: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= 8192 ? v : fail(`${at}.${name} must be ${lo} to 8192 pixels.`));
  if (typeof o.color !== 'string' || !HEX.test(o.color)) fail(`${at}.color must look like #1a2b3c.`);
  const s: Shape = { kind: o.kind as ShapeKind, width: px(o.width, 'width', 1), height: px(o.height, 'height', 1), color: o.color as string, stroke: px(o.stroke, 'stroke', 1) };
  if (o.fill !== undefined) {
    if (typeof o.fill !== 'boolean') fail(`${at}.fill must be true or false.`);
    if (o.fill) s.fill = true;
  }
  if (o.opacity !== undefined) {
    if (typeof o.opacity !== 'number' || !(o.opacity >= 0 && o.opacity <= 1)) fail(`${at}.opacity must be 0 to 1.`);
    s.opacity = o.opacity as number;
  }
  const strokeMax = Math.min(MAX_SHAPE_STROKE, Math.max(s.width, s.height) / 2);
  if (s.stroke > strokeMax) fail(`${at}.stroke must be at most ${Math.floor(strokeMax)} pixels (half the shape's size, ${MAX_SHAPE_STROKE} at most).`);
  return s;
}

/** The thickest line a shape may have, in project pixels. */
export const MAX_SHAPE_STROKE = 400;

/**
 * A shape's size against the frame (W x H): at most twice the frame's longer side each way, so its
 * picture stays a reasonable size. Null when it fits; the core checks it on setShape and in project files.
 */
export function shapeSizeProblem(s: Pick<Shape, 'width' | 'height'>, W: number, H: number): string | null {
  const max = 2 * Math.max(W, H);
  return s.width > max || s.height > max ? `A shape can be at most ${max} pixels wide or high here (twice the frame's longer side).` : null;
}

/**
 * What a text, counter or shape clip is called on the timeline and in History: its text, a counter's
 * final count in its label ("10,000 views", not "{n} views"), or the shape's name.
 */
export function textClipLabel(clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'text' | 'counter' | 'shape'>): string {
  if (clip.shape) return SHAPE_LABEL[clip.shape.kind];
  if (clip.counter) return counterTextAt(clip, clip.start + clipLength(clip) - 1);
  return clip.text ?? '';
}

/** Does this text clip change from frame to frame (an animation or a counter)? */
export function textMoves(clip: Pick<Clip, 'textAnim' | 'counter'>): boolean {
  return Boolean(clip.textAnim || clip.counter);
}
