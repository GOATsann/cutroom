/**
 * Keyframes. A keyframe pins a value of a clip's property at a moment of its footage;
 * between keyframes Cutroom moves the value from one to the next along an easing curve. Before the
 * first keyframe the value is the first one's, after the last the last one's.
 *
 * THE RULE, the same as edits on part of a clip (core/ranges.ts): keyframes stick to the footage.
 * Each keyframe's `at` is a position in the clip's SOURCE frames (fractional, so a keyframe put on a
 * slowed clip sits exactly on the timeline frame it was put on). So trims, moves, footage shifts,
 * splits, speed changes and reverse keep every keyframe on the same picture; a split copies the
 * keyframes to both halves (each half then animates exactly as before); deleting the clip deletes
 * them. A frame-rate change converts them like every other time. Replace swaps the footage itself,
 * so there each keyframe keeps its place on the timeline. A freeze frame shows one source frame:
 * its keyframes count from the still's own start (source frame `in` at its first frame, one per
 * timeline frame), so a still can be animated (a stamp slam on a frozen frame).
 *
 * The preview and the export both get every value from the functions here, frame by frame.
 */
import { DEFAULT_TRANSFORM, type ClipCrop, type ClipTransform } from './frame';
import { NEUTRAL_ADJUST, type ClipAdjust } from './adjust';
import type { Clip } from './types';
import type { ClipMask } from './effects';
import { EASES, easeValue, type Ease } from './ease';
import { curveSourceOffset, curveTimelineOffset } from './speedCurve';
import { fxAt, tfxSpan } from './transitionFx';

export const KEY_PROPS = [
  'x', 'y', 'scale', 'rotation', 'cropLeft', 'cropTop', 'cropRight', 'cropBottom', 'opacity', 'exposure', 'contrast', 'saturation', 'temperature', 'volume',
  // The mask (core/effects.ts), in shape units (the picture's shorter side is 1) and degrees.
  'maskX', 'maskY', 'maskWidth', 'maskHeight', 'maskRotation', 'maskFeather',
] as const;
export type KeyProp = (typeof KEY_PROPS)[number];

// The easings live in ease.ts (shared with speed curves); re-exported here as before.
export { EASES, DEFAULT_EASE, easeValue, type Ease } from './ease';

export interface Keyframe {
  /** Position in the clip's source frames (fractional allowed, rounded to 1/1000 of a frame). */
  at: number;
  value: number;
  /** How the value moves from this keyframe to the next. Default "inOut". */
  ease?: Ease;
}

export type ClipKeyframes = Partial<Record<KeyProp, Keyframe[]>>;

/** Allowed values per property (the same limits as the values without keyframes). */
export const KEY_RANGE: Record<KeyProp, readonly [number, number]> = {
  x: [-32768, 32768],
  y: [-32768, 32768],
  scale: [0.05, 10],
  rotation: [-360, 360],
  cropLeft: [0, 0.9],
  cropTop: [0, 0.9],
  cropRight: [0, 0.9],
  cropBottom: [0, 0.9],
  opacity: [0, 1],
  exposure: [-2, 2],
  contrast: [0, 2],
  saturation: [0, 2],
  temperature: [-1, 1],
  volume: [0, 2],
  maskX: [-10, 10],
  maskY: [-10, 10],
  maskWidth: [0.001, 20],
  maskHeight: [0.001, 20],
  maskRotation: [-360, 360],
  maskFeather: [0, 1],
};

/** Most keyframes on one property, on one clip, and in a project. */
export const MAX_KEYS_PER_PROP = 100;
export const MAX_KEYS_PER_CLIP = 400;
export const MAX_KEYS_PER_PROJECT = 50_000;

/** Which edit on the clip each property belongs to (its badge, its sheet's Reset, who set it). */
export const KEY_EDIT: Record<KeyProp, 'position' | 'crop' | 'opacity' | 'look' | 'volume' | 'mask'> = {
  x: 'position',
  y: 'position',
  scale: 'position',
  rotation: 'position',
  cropLeft: 'crop',
  cropTop: 'crop',
  cropRight: 'crop',
  cropBottom: 'crop',
  opacity: 'opacity',
  exposure: 'look',
  contrast: 'look',
  saturation: 'look',
  temperature: 'look',
  volume: 'volume',
  maskX: 'mask',
  maskY: 'mask',
  maskWidth: 'mask',
  maskHeight: 'mask',
  maskRotation: 'mask',
  maskFeather: 'mask',
};

/** Property names in people's words (History lines, refusals). */
export const KEY_WORD: Record<KeyProp, string> = {
  x: 'position',
  y: 'position',
  scale: 'scale',
  rotation: 'rotation',
  cropLeft: 'crop',
  cropTop: 'crop',
  cropRight: 'crop',
  cropBottom: 'crop',
  opacity: 'opacity',
  exposure: 'exposure',
  contrast: 'contrast',
  saturation: 'saturation',
  temperature: 'temperature',
  volume: 'volume',
  maskX: 'mask position',
  maskY: 'mask position',
  maskWidth: 'mask size',
  maskHeight: 'mask size',
  maskRotation: 'mask rotation',
  maskFeather: 'mask feather',
};

export const TRANSFORM_PROPS = ['x', 'y', 'scale', 'rotation'] as const satisfies readonly KeyProp[];
export const CROP_PROPS = ['cropLeft', 'cropTop', 'cropRight', 'cropBottom'] as const satisfies readonly KeyProp[];
export const LOOK_PROPS = ['exposure', 'contrast', 'saturation', 'temperature'] as const satisfies readonly KeyProp[];
/** Properties that change the picture's size, place or shape (the export places such a picture per frame). */
export const GEOMETRY_PROPS: readonly KeyProp[] = [...TRANSFORM_PROPS, ...CROP_PROPS];
/** Properties of a picture (the rest is volume). */
export const PICTURE_PROPS: readonly KeyProp[] = KEY_PROPS.filter((p) => p !== 'volume');

const MASK_FIELDS = { maskX: 'x', maskY: 'y', maskWidth: 'width', maskHeight: 'height', maskRotation: 'rotation', maskFeather: 'feather' } as const;

const CROP_SIDE: Record<(typeof CROP_PROPS)[number], keyof ClipCrop> = { cropLeft: 'left', cropTop: 'top', cropRight: 'right', cropBottom: 'bottom' };

/** A keyframe time as stored: 1/1000 of a source frame. */
export function roundKey(at: number): number {
  return Math.round(at * 1000) / 1000 + 0;
}

type KTiming = Pick<Clip, 'start' | 'in' | 'out'> & Partial<Pick<Clip, 'length' | 'hold' | 'reverse' | 'curve'>>;

function speedOf(clip: KTiming): number {
  if (clip.hold) return 1;
  return clip.length === undefined ? 1 : (clip.out - clip.in) / clip.length;
}

/**
 * The footage position (source frames, fractional) a timeline frame shows, for keyframes: continuous
 * (a slowed clip moves smoothly between its source frames). Frames before the clip (a crossfade shows
 * the clip early) take its first frame's. A freeze frame counts on from its source frame, one per
 * timeline frame.
 */
export function keyPos(clip: KTiming, frame: number): number {
  const k = Math.max(0, frame - clip.start);
  if (clip.hold) return clip.in + k;
  if (clip.curve) {
    // A speed curve: the same time map as toClipTime, continuous.
    const d = curveSourceOffset(clip, k);
    return clip.reverse ? clip.out - 1 - d : clip.in + d;
  }
  const s = speedOf(clip);
  return clip.reverse ? clip.out - 1 - k * s : clip.in + k * s;
}

/** The timeline frame (fractional) where the footage position `at` shows: where a keyframe sits on the clip. */
export function keyFrame(clip: KTiming, at: number): number {
  if (clip.hold) return clip.start + (at - clip.in);
  if (clip.curve) return clip.start + curveTimelineOffset(clip, clip.reverse ? clip.out - 1 - at : at - clip.in);
  const s = speedOf(clip);
  return clip.start + (clip.reverse ? clip.out - 1 - at : at - clip.in) / s;
}

/** The keyframe position for a timeline frame (rounded as stored). */
export function keyAt(clip: KTiming, frame: number): number {
  return roundKey(keyPos(clip, frame));
}

/**
 * The value at footage position p from a sorted list of keyframes. Easing is in timeline time: each
 * keyframe's ease shapes the move to the keyframe that comes NEXT ON THE TIMELINE. On a reversed clip
 * (`reversed`) the footage plays backwards, so that is the keyframe before it in footage order, and an
 * ease in still starts slowly as the clip plays.
 */
export function interpolate(list: readonly Keyframe[], p: number, reversed = false): number {
  const n = list.length;
  if (p <= list[0].at) return list[0].value;
  if (p >= list[n - 1].at) return list[n - 1].value;
  let lo = 0;
  let hi = n - 1;
  // list[lo].at <= p < list[hi].at
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (list[mid].at <= p) lo = mid;
    else hi = mid;
  }
  const a = list[lo];
  const b = list[hi];
  if (reversed) {
    // b shows first on the timeline: the move goes from b to a, shaped by b's ease.
    const u = (b.at - p) / (b.at - a.at);
    return b.value + (a.value - b.value) * easeValue(b.ease, u);
  }
  const u = (p - a.at) / (b.at - a.at);
  return a.value + (b.value - a.value) * easeValue(a.ease, u);
}

/** Easing names as people read them (History, menus). */
export const EASE_LABEL: Record<Ease, string> = { linear: 'Linear', in: 'Ease in', out: 'Ease out', inOut: 'Ease in and out' };

type KeyedClip = KTiming & Pick<Clip, 'keyframes'>;

export function keysOf(clip: Pick<Clip, 'keyframes'>, prop: KeyProp): readonly Keyframe[] | undefined {
  const list = clip.keyframes?.[prop];
  return list && list.length ? list : undefined;
}

/** Does the clip have keyframes (on any of these properties)? */
export function hasKeys(clip: Pick<Clip, 'keyframes'>, props: readonly KeyProp[] = KEY_PROPS): boolean {
  const kf = clip.keyframes;
  if (!kf) return false;
  for (const p of props) if (kf[p]?.length) return true;
  return false;
}

/** The value of a property without keyframes (the clip's own setting, or the default). */
export function baseValue(clip: Pick<Clip, 'transform' | 'crop' | 'opacity' | 'adjust' | 'volume'> & { mask?: ClipMask }, prop: KeyProp): number {
  switch (prop) {
    case 'maskX':
    case 'maskY':
    case 'maskWidth':
    case 'maskHeight':
    case 'maskRotation':
    case 'maskFeather':
      return clip.mask?.[MASK_FIELDS[prop]] ?? 0;
    case 'x':
    case 'y':
    case 'scale':
    case 'rotation':
      return (clip.transform ?? DEFAULT_TRANSFORM)[prop];
    case 'cropLeft':
    case 'cropTop':
    case 'cropRight':
    case 'cropBottom':
      return clip.crop?.[CROP_SIDE[prop]] ?? 0;
    case 'opacity':
      return clip.opacity ?? 1;
    case 'volume':
      return clip.volume ?? 1;
    default:
      return (clip.adjust ?? NEUTRAL_ADJUST)[prop as (typeof LOOK_PROPS)[number]];
  }
}

/** A property's value at a timeline frame: from its keyframes, or its own setting when it has none. */
export function valueAt(clip: KeyedClip & Pick<Clip, 'transform' | 'crop' | 'opacity' | 'adjust' | 'volume'> & { mask?: ClipMask }, prop: KeyProp, frame: number): number {
  const list = keysOf(clip, prop);
  return list ? interpolate(list, keyPos(clip, frame), Boolean(clip.reverse)) : baseValue(clip, prop);
}

/** The picture's position, size and rotation at a frame (the clip's own when nothing is keyframed). */
export function transformAt(clip: KeyedClip & Pick<Clip, 'transform'> & Partial<Pick<Clip, 'tfx'>>, frame: number): ClipTransform | undefined {
  // A transition effect's move and size on its frames (core/transitionFx.ts) go on top.
  const fx = fxAt(clip, frame);
  const moved = (t: ClipTransform | undefined): ClipTransform | undefined => {
    if (!fx || (fx.dx === 0 && fx.dy === 0 && fx.scale === 1)) return t;
    const b = t ?? DEFAULT_TRANSFORM;
    return { x: b.x + fx.dx, y: b.y + fx.dy, scale: b.scale * fx.scale, rotation: b.rotation };
  };
  if (!hasKeys(clip, TRANSFORM_PROPS)) return moved(clip.transform);
  const t = clip.transform ?? DEFAULT_TRANSFORM;
  const p = keyPos(clip, frame);
  const v = (k: (typeof TRANSFORM_PROPS)[number]) => {
    const list = keysOf(clip, k);
    return list ? interpolate(list, p, Boolean(clip.reverse)) : t[k];
  };
  return moved({ x: v('x'), y: v('y'), scale: v('scale'), rotation: v('rotation') });
}

/**
 * Is the picture placed anew on every frame: keyframed position, size, rotation or crop, or a
 * transition effect on some of its frames? The preview and the export both ask this.
 */
export function placedPerFrame(clip: Pick<Clip, 'keyframes'> & Partial<Pick<Clip, 'tfx'>>): boolean {
  return hasKeys(clip, GEOMETRY_PROPS) || Boolean(clip.tfx?.length);
}

/**
 * The crop at a frame. Two keyframed sides may ease past each other's room: opposite sides together
 * never take more than 95% (both are scaled back), the same in the preview and the export.
 */
export function cropAt(clip: KeyedClip & Pick<Clip, 'crop'>, frame: number): ClipCrop | undefined {
  if (!hasKeys(clip, CROP_PROPS)) return clip.crop;
  const p = keyPos(clip, frame);
  const side = (k: (typeof CROP_PROPS)[number]) => {
    const list = keysOf(clip, k);
    return list ? interpolate(list, p, Boolean(clip.reverse)) : clip.crop?.[CROP_SIDE[k]] ?? 0;
  };
  let left = side('cropLeft');
  let right = side('cropRight');
  let top = side('cropTop');
  let bottom = side('cropBottom');
  if (left + right > 0.95) {
    const k = 0.95 / (left + right);
    left *= k;
    right *= k;
  }
  if (top + bottom > 0.95) {
    const k = 0.95 / (top + bottom);
    top *= k;
    bottom *= k;
  }
  return { left, top, right, bottom };
}

/** The clip's own opacity at a frame (part opacities multiply on top: core/ranges.ts clipOpacityAt). */
export function baseOpacityAt(clip: KeyedClip & Pick<Clip, 'opacity'> & Partial<Pick<Clip, 'tfx'>>, frame: number): number {
  const list = keysOf(clip, 'opacity');
  const o = list ? interpolate(list, keyPos(clip, frame), Boolean(clip.reverse)) : clip.opacity ?? 1;
  // A transition effect's opacity on its frames.
  const fx = fxAt(clip, frame);
  return fx && fx.alpha !== 1 ? o * fx.alpha : o;
}

/** The clip's own color values at a frame (undefined: as shot). */
export function adjustAt(clip: KeyedClip & Pick<Clip, 'adjust'>, frame: number): ClipAdjust | undefined {
  if (!hasKeys(clip, LOOK_PROPS)) return clip.adjust;
  const a = clip.adjust ?? NEUTRAL_ADJUST;
  const p = keyPos(clip, frame);
  const v = (k: (typeof LOOK_PROPS)[number]) => {
    const list = keysOf(clip, k);
    return list ? interpolate(list, p, Boolean(clip.reverse)) : a[k];
  };
  return { exposure: v('exposure'), contrast: v('contrast'), saturation: v('saturation'), temperature: v('temperature') };
}

/** The clip's own volume at a (fractional) timeline frame. */
export function volumeAt(clip: KeyedClip & Pick<Clip, 'volume'>, frame: number): number {
  const list = keysOf(clip, 'volume');
  return list ? interpolate(list, keyPos(clip, frame), Boolean(clip.reverse)) : clip.volume ?? 1;
}

/**
 * The timeline frames [from, to) inside the clip where these properties may change from frame to
 * frame (between their first and last keyframe, as shown), or null when they hold still everywhere.
 */
export function keySpan(clip: KeyedClip, props: readonly KeyProp[]): { from: number; to: number } | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of props) {
    const list = keysOf(clip, p);
    if (!list || list.length < 2) continue;
    for (const k of [list[0], list[list.length - 1]]) {
      const f = keyFrame(clip, k.at);
      lo = Math.min(lo, f);
      hi = Math.max(hi, f);
    }
  }
  // A transition effect's opacity changes on its frames.
  const fx = props.includes('opacity') ? tfxSpan(clip as Partial<Pick<Clip, 'tfx'>>) : null;
  if (fx) {
    lo = Math.min(lo, fx.from);
    hi = Math.max(hi, fx.to);
  }
  if (!(hi > lo)) return null;
  return { from: Math.floor(lo), to: Math.ceil(hi) + 1 };
}

/** Every keyframe on the clip, with its timeline frame (fractional), by property. */
export function keyList(clip: KeyedClip): { prop: KeyProp; index: number; key: Keyframe; frame: number }[] {
  const out: { prop: KeyProp; index: number; key: Keyframe; frame: number }[] = [];
  if (!clip.keyframes) return out;
  for (const prop of KEY_PROPS) {
    const list = clip.keyframes[prop];
    if (!list) continue;
    list.forEach((key, index) => out.push({ prop, index, key, frame: keyFrame(clip, key.at) }));
  }
  return out;
}

/** How many keyframes a clip holds. */
export function keyCount(clip: Pick<Clip, 'keyframes'>): number {
  let n = 0;
  if (clip.keyframes) for (const p of KEY_PROPS) n += clip.keyframes[p]?.length ?? 0;
  return n;
}

/**
 * What is wrong with a list of keyframes for a property, or null: the count, finite times within the
 * timeline's limits, values within the property's range, times sorted and each used once, known easings.
 */
export function keyListProblem(prop: KeyProp, list: readonly Keyframe[], maxFrames = 100_000_000): string | null {
  if (list.length > MAX_KEYS_PER_PROP) return `has ${list.length} ${KEY_WORD[prop]} keyframes; a property can hold at most ${MAX_KEYS_PER_PROP}. Remove some first.`;
  const [lo, hi] = KEY_RANGE[prop];
  let prev = -Infinity;
  for (const k of list) {
    if (typeof k.at !== 'number' || !Number.isFinite(k.at) || Math.abs(k.at) > maxFrames) return 'has a keyframe at a time outside the timeline.';
    if (typeof k.value !== 'number' || !Number.isFinite(k.value) || k.value < lo || k.value > hi) return `has a ${KEY_WORD[prop]} keyframe outside ${lo} to ${hi}.`;
    if (k.ease !== undefined && !EASES.includes(k.ease)) return 'has a keyframe with an unknown easing.';
    if (!(k.at > prev)) return 'has two keyframes at the same moment, or keyframes out of order.';
    prev = k.at;
  }
  return null;
}

/** The keyframes moved by `by` source frames (a freeze frame trimmed or split at its start). */
export function shiftKeys(kf: ClipKeyframes, by: number): ClipKeyframes {
  const out: ClipKeyframes = {};
  for (const p of KEY_PROPS) {
    const list = kf[p];
    if (list) out[p] = list.map((k) => ({ ...k, at: roundKey(k.at + by) }));
  }
  return out;
}

/** The keyframes with each time passed through `f` (a frame-rate change), kept sorted and unique. */
export function mapKeyTimes(kf: ClipKeyframes, f: (at: number) => number): ClipKeyframes {
  const out: ClipKeyframes = {};
  for (const p of KEY_PROPS) {
    const list = kf[p];
    if (!list) continue;
    const next: Keyframe[] = [];
    for (const k of list) {
      const at = roundKey(f(k.at));
      if (next.length && at <= next[next.length - 1].at) continue;
      next.push({ ...k, at });
    }
    out[p] = next;
  }
  return out;
}

/** Only these properties (null when none of them has keyframes). */
export function pickKeys(kf: ClipKeyframes | undefined, props: readonly KeyProp[]): ClipKeyframes | null {
  if (!kf) return null;
  const out: ClipKeyframes = {};
  let any = false;
  for (const p of props) {
    if (kf[p]?.length) {
      out[p] = kf[p];
      any = true;
    }
  }
  return any ? out : null;
}

/** Without these properties (undefined when nothing is left). */
export function omitKeys(kf: ClipKeyframes | undefined, props: readonly KeyProp[]): ClipKeyframes | undefined {
  if (!kf) return undefined;
  const out: ClipKeyframes = {};
  let any = false;
  for (const p of KEY_PROPS) {
    if (props.includes(p) || !kf[p]?.length) continue;
    out[p] = kf[p];
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Keyframes that keep their place on the timeline while the clip's footage changes (Replace): each
 * moves to the footage position the new clip shows at its old timeline frame.
 */
export function remapKeys(old: KeyedClip, next: KTiming): ClipKeyframes | undefined {
  if (!old.keyframes) return undefined;
  const moved = mapKeyTimes(old.keyframes, (at) => keyPos(next, keyFrame(old, at)));
  // Only the new footage the clip shows keeps keyframes: ones that land outside it are dropped and the
  // values at its ends are pinned there (the clip starts and ends on the values it showed), so no time
  // runs off past the file's limits (an agent repeating speed changes and replaces could push them far out).
  const lo = next.in;
  const hi = next.hold ? next.in + Math.max(0, (next.length ?? 1) - 1) : next.out - 1;
  const out: ClipKeyframes = {};
  for (const p of KEY_PROPS) {
    const list = moved[p];
    if (!list?.length) continue;
    const rev = Boolean(next.reverse);
    const inside = list.filter((k) => k.at >= lo && k.at <= hi);
    const kept: Keyframe[] = [];
    if (list[0].at < lo) kept.push({ at: roundKey(lo), value: interpolate(list, lo, rev), ...(rev ? {} : easeOf(list, lo)) });
    for (const k of inside) if (!kept.length || k.at > kept[kept.length - 1].at) kept.push(k);
    if (list[list.length - 1].at > hi && (!kept.length || hi > kept[kept.length - 1].at)) kept.push({ at: roundKey(hi), value: interpolate(list, hi, rev), ...(rev ? easeOf(list, hi, true) : {}) });
    if (kept.length) out[p] = kept;
  }
  return out;
}

/** The ease of the segment a position falls in, for a keyframe pinned there (on a reversed clip, its upper key's). */
function easeOf(list: readonly Keyframe[], p: number, reversed = false): { ease?: Ease } {
  let i = 0;
  while (i + 1 < list.length && list[i + 1].at <= p) i += 1;
  const k = reversed ? list[Math.min(list.length - 1, i + 1)] : list[i];
  return k.ease ? { ease: k.ease } : {};
}
