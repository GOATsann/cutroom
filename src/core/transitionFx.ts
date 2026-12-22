/**
 * Transition effects: whip, flash, zoom in and out, slide, push, dip to color, blur and
 * glitch, beyond the crossfade and the fades to black.
 *
 * A transition effect is a crossfade with a look: it is stored as `transitionIn: { kind: 'crossfade',
 * length, effect, direction?, color? }`, so everything a crossfade already does (the footage before
 * the in point, the overlap when there is none, tidying after edits, the length handles) holds for
 * every effect. During the crossfade's frames [start - length, start) the incoming clip is drawn over
 * the outgoing one, and both get a look from ONE function of the frame (`effectAt`): a move, a size,
 * an opacity, a blur, a tint toward a colour and an RGB split.
 *
 * The preview and the export read those looks the same way: `withTransitionFx(doc)` puts each clip's
 * per-frame looks on it (`clip.tfx`, never saved), the core's placement and opacity
 * (keyframes.ts transformAt, baseOpacityAt) add the move, size and opacity on those frames, and the
 * blur, tint and split are read per frame by the preview's filter and the export's filter stages.
 */
import { easeValue } from './ease';
import { clipEnd } from './time';
import { clipsBefore } from './transition';
import type { Clip, Doc } from './types';

export const TRANSITION_EFFECTS = ['whip', 'flash', 'zoomIn', 'zoomOut', 'slide', 'push', 'dip', 'blur', 'glitch'] as const;
export type TransitionEffect = (typeof TRANSITION_EFFECTS)[number];
export const TRANSITION_DIRECTIONS = ['left', 'right', 'up', 'down'] as const;
export type TransitionDirection = (typeof TRANSITION_DIRECTIONS)[number];

/** The names people see (CapCut, Premiere and Resolve call them this). */
export const TRANSITION_EFFECT_LABEL: Record<TransitionEffect, string> = {
  whip: 'Whip',
  flash: 'Flash',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  slide: 'Slide',
  push: 'Push',
  dip: 'Dip to color',
  blur: 'Blur',
  glitch: 'Glitch',
};

/** Effects that move the picture (and so take a direction). */
export const DIRECTED_EFFECTS: readonly TransitionEffect[] = ['whip', 'slide', 'push'];

/**
 * The look of one picture on one frame of a transition. dx, dy, blur and split are project pixels;
 * scale multiplies the picture's size; tint mixes the picture toward `tintColor` (0 to 1).
 */
export interface TransitionFx {
  alpha: number;
  dx: number;
  dy: number;
  scale: number;
  blurX: number;
  blurY: number;
  tint: number;
  tintColor: string;
  split: number;
}

export const NO_FX: TransitionFx = { alpha: 1, dx: 0, dy: 0, scale: 1, blurX: 0, blurY: 0, tint: 0, tintColor: '#000000', split: 0 };

/** A clip's transition looks on frames [from, from + fx.length) of the timeline (derived; never saved). */
export interface TfxWindow {
  from: number;
  fx: TransitionFx[];
}

const VEC: Record<TransitionDirection, [number, number]> = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };

/** Rounded so the same look always gives the same numbers (and the export's tables stay short). */
const r3 = (v: number) => Math.round(v * 1000) / 1000 + 0;

/**
 * The look of the incoming (`role` "in") or outgoing ("out") picture on frame j of a transition
 * `length` frames long (j from 0), at frame size W x H. u runs as the crossfade's opacity does:
 * (j + 1) / (length + 1), so neither picture is ever cut off at a frame.
 */
export function effectAt(effect: TransitionEffect, role: 'in' | 'out', j: number, length: number, W: number, H: number, direction: TransitionDirection = 'left', color = '#000000'): TransitionFx {
  const u = (j + 1) / (length + 1);
  const e = easeValue('inOut', u);
  const bump = Math.sin(Math.PI * u);
  const [mx, my] = VEC[direction];
  const span = mx !== 0 ? W : H;
  const fx: TransitionFx = { ...NO_FX };
  const move = (amount: number) => {
    fx.dx = r3(mx * amount * span);
    fx.dy = r3(my * amount * span);
  };
  switch (effect) {
    case 'whip': {
      // A fast pan: both pictures fly the same way, blurred along the move.
      move(role === 'in' ? -(1 - e) : e);
      const b = r3(0.05 * W * bump);
      if (mx !== 0) fx.blurX = b;
      else fx.blurY = r3(0.05 * H * bump);
      break;
    }
    case 'slide':
      if (role === 'in') move(-(1 - e));
      break;
    case 'push':
      move(role === 'in' ? -(1 - e) : e);
      break;
    case 'zoomIn':
      if (role === 'out') fx.scale = r3(1 + 0.6 * e);
      else {
        fx.scale = r3(1.4 - 0.4 * e);
        fx.alpha = r3(Math.max(0, Math.min(1, (u - 0.3) / 0.4)));
      }
      fx.blurX = fx.blurY = r3(0.01 * H * bump);
      break;
    case 'zoomOut':
      if (role === 'out') fx.scale = r3(1 - 0.4 * e);
      else {
        fx.scale = r3(1.3 - 0.3 * e);
        fx.alpha = r3(Math.max(0, Math.min(1, (u - 0.3) / 0.4)));
      }
      fx.blurX = fx.blurY = r3(0.01 * H * bump);
      break;
    case 'dip':
    case 'flash': {
      // Into the colour over the first half (the outgoing picture), out of it over the second (the incoming one).
      const half = u < 0.5;
      const t = half ? 2 * u : 2 * (1 - u);
      const tint = effect === 'flash' ? 1 - Math.pow(1 - t, 3) : easeValue('inOut', t);
      fx.tintColor = effect === 'flash' ? '#ffffff' : color;
      if (role === 'in') {
        fx.alpha = half ? 0 : 1;
        fx.tint = half ? 0 : r3(tint);
      } else fx.tint = half ? r3(tint) : 1;
      break;
    }
    case 'blur':
      if (role === 'in') fx.alpha = r3(e);
      fx.blurX = fx.blurY = r3(0.03 * H * bump);
      break;
    case 'glitch': {
      // A hard switch in the middle, under an RGB split and a jumpy sideways shake.
      if (role === 'in') fx.alpha = u >= 0.5 ? 1 : 0;
      fx.split = Math.round(0.02 * W * bump);
      const jitter = ((((j + 1) * 7919) % 5) - 2) / 2;
      fx.dx = r3(jitter * 0.01 * W * bump);
      break;
    }
  }
  return fx;
}

/** Is this look the picture as it is? */
export function isNoFx(fx: TransitionFx): boolean {
  return fx.alpha === 1 && fx.dx === 0 && fx.dy === 0 && fx.scale === 1 && fx.blurX === 0 && fx.blurY === 0 && fx.tint === 0 && fx.split === 0;
}

/** For each clip, the clip that starts exactly where it ends on its track. */
function clipsAfter(clips: readonly Clip[]): (clip: Clip) => Clip | undefined {
  const byStart = new Map<string, Clip>();
  for (const c of clips) byStart.set(`${c.trackId}\u0000${c.start}`, c);
  return (clip) => {
    const a = byStart.get(`${clip.trackId}\u0000${clipEnd(clip)}`);
    return a && a.id !== clip.id ? a : undefined;
  };
}

/** The windows of looks a clip takes part in: its own transition in (incoming) and the next clip's (outgoing). */
function windowsFor(clip: Clip, next: Clip | undefined, W: number, H: number, hasBefore: boolean): TfxWindow[] {
  const out: TfxWindow[] = [];
  const own = clip.transitionIn;
  if (own?.kind === 'crossfade' && own.effect && hasBefore) {
    const L = own.length;
    out.push({ from: clip.start - L, fx: Array.from({ length: L }, (_, j) => effectAt(own.effect!, 'in', j, L, W, H, own.direction, own.color)) });
  }
  const t = next?.transitionIn;
  if (next && t?.kind === 'crossfade' && t.effect) {
    const L = t.length;
    out.push({ from: next.start - L, fx: Array.from({ length: L }, (_, j) => effectAt(t.effect!, 'out', j, L, W, H, t.direction, t.color)) });
  }
  return out.filter((w) => w.fx.some((f) => !isNoFx(f)));
}

const derived = new WeakMap<Doc, Doc>();

/**
 * The document as the preview and the export draw it: each clip in a transition effect carries its
 * looks for those frames (`tfx`). The same document comes back when there are no effects, and the
 * same derived document for the same document (it is worked out once).
 */
export function withTransitionFx(doc: Doc): Doc {
  if (!doc.clips.some((c) => c.transitionIn?.kind === 'crossfade' && c.transitionIn.effect)) return doc;
  const hit = derived.get(doc);
  if (hit) return hit;
  const before = clipsBefore(doc.clips);
  const after = clipsAfter(doc.clips);
  const { width: W, height: H } = doc.settings;
  const clips = doc.clips.map((c) => {
    const ws = windowsFor(c, after(c), W, H, Boolean(before(c)));
    return ws.length ? { ...c, tfx: ws } : c;
  });
  const out = { ...doc, clips };
  derived.set(doc, out);
  return out;
}

/** A clip's transition look at a timeline frame (null when it has none there). */
export function fxAt(clip: Pick<Clip, 'tfx'>, frame: number): TransitionFx | null {
  if (!clip.tfx) return null;
  const f = Math.floor(frame);
  for (const w of clip.tfx) if (f >= w.from && f < w.from + w.fx.length) return w.fx[f - w.from];
  return null;
}

/** Does the clip's place change from frame to frame (keyframed placement, or a moving transition)? */
export function tfxMoves(clip: Pick<Clip, 'tfx'>): boolean {
  return Boolean(clip.tfx?.some((w) => w.fx.some((f) => f.dx !== 0 || f.dy !== 0 || f.scale !== 1)));
}

/** The timeline frames [from, to) where a clip's transition looks change, or null. */
export function tfxSpan(clip: Pick<Clip, 'tfx'>): { from: number; to: number } | null {
  if (!clip.tfx?.length) return null;
  return { from: Math.min(...clip.tfx.map((w) => w.from)), to: Math.max(...clip.tfx.map((w) => w.from + w.fx.length)) };
}

/** "#ff8800" as 0 to 1 channels (core/effects.ts hexRgb gives 0 to 255). */
export function hexUnitRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
