import { clipEnd, clipLength, playedToTimeline } from './time';
import type { Clip } from './types';
import type { TransitionDirection, TransitionEffect } from './transitionFx';

/**
 * Transitions on a clip's edges (picture). A crossfade sits on a clip's start:
 * the clip fades in over the end of the clip right before it on the same track,
 * using `length` frames of its own footage from before its in point (so it
 * needs that much footage). Fades go from or to black.
 */
export interface ClipTransition {
  kind: 'crossfade' | 'fadeBlack';
  /** Timeline frames. */
  length: number;
  /**
   * A crossfade with a look (whip, flash, zoom, slide, push, dip to color, blur, glitch;
   * core/transitionFx.ts). It needs and does everything a crossfade does; the look replaces the fade.
   */
  effect?: TransitionEffect;
  /** Which way whip, slide and push move (default left). */
  direction?: TransitionDirection;
  /** Dip to color: the colour (#rrggbb, default black). */
  color?: string;
}

/** Default transition length: half a second at the given frame rate. */
export function defaultTransitionLength(fps: number): number {
  return Math.max(1, Math.round(fps / 2));
}

/** Frames a crossfade draws the clip before its start (0 without one). */
export function crossfadeLead(clip: Pick<Clip, 'transitionIn'>): number {
  return clip.transitionIn?.kind === 'crossfade' ? clip.transitionIn.length : 0;
}

/** First timeline frame the clip's picture shows (earlier than start during a crossfade into it). */
export function visibleStart(clip: Pick<Clip, 'start' | 'transitionIn'>): number {
  return clip.start - crossfadeLead(clip);
}

/**
 * How the clip's picture shows at a timeline frame: `alpha` (opacity from a
 * crossfade) and `brightness` (from fades to or from black), both 0 to 1, or
 * null when it does not show. Linear ramps, the same in preview and export.
 */
export function pictureAt(
  clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'hold' | 'reverse' | 'transitionIn' | 'transitionOut'>,
  frame: number,
): { alpha: number; brightness: number } | null {
  const end = clipEnd(clip);
  const lead = crossfadeLead(clip);
  if (frame < clip.start - lead || frame >= end) return null;
  const k = frame - clip.start;
  let alpha = 1;
  // (A transition effect draws its own opacity: core/transitionFx.ts, through the clip's opacity.)
  if (lead > 0 && k < 0 && !clip.transitionIn?.effect) alpha = (k + lead + 1) / (lead + 1);
  let brightness = 1;
  const tin = clip.transitionIn;
  if (tin?.kind === 'fadeBlack' && k < tin.length) brightness = Math.min(brightness, (k + 1) / (tin.length + 1));
  const tout = clip.transitionOut;
  const len = clipLength(clip);
  if (tout?.kind === 'fadeBlack' && k >= len - tout.length) brightness = Math.min(brightness, (len - k) / (tout.length + 1));
  return { alpha, brightness };
}

/**
 * The longest each transition on a clip may be (0: not allowed). A crossfade
 * needs the clip right before it on its track (touching), may be no longer
 * than either clip, and needs that much footage before the clip's in point;
 * reversed clips cannot crossfade. Fades to or from black fit inside the clip.
 */
export function transitionMax(
  clip: Pick<Clip, 'in' | 'out' | 'length' | 'hold' | 'reverse' | 'transitionIn'> & Partial<Pick<Clip, 'curve'>>,
  before: Pick<Clip, 'in' | 'out' | 'length'> | undefined,
  mediaKind: string | undefined,
): { in: number; out: number } {
  const len = clipLength(clip);
  if (clip.transitionIn?.kind !== 'crossfade') return { in: len, out: len };
  if (!before || clip.reverse) return { in: 0, out: len };
  // Timeline frames of footage before the clip (a speed curve runs on before it at its first speed).
  const handle = mediaKind !== 'video' || clip.hold ? Infinity : clip.curve ? Math.floor(-playedToTimeline(clip, -clip.in) + 1e-9) : Math.floor(clip.in / ((clip.out - clip.in) / len) + 1e-9);
  return { in: Math.min(len, clipLength(before), handle), out: len };
}

/** For each clip, the clip that ends exactly where it starts on the same track (one pass over the clips). */
export function clipsBefore<C extends Pick<Clip, 'id' | 'trackId' | 'start' | 'in' | 'out' | 'length'>>(clips: readonly C[]): (clip: C) => C | undefined {
  const byEnd = new Map<string, C>();
  for (const c of clips) byEnd.set(`${c.trackId}\u0000${clipEnd(c)}`, c);
  return (clip) => {
    const b = byEnd.get(`${clip.trackId}\u0000${clip.start}`);
    return b && b.id !== clip.id ? b : undefined;
  };
}

/**
 * After any edit: drop crossfades whose clip no longer touches the clip before
 * it (or lacks the footage for them), and shorten transitions that no longer
 * fit their clip. Transitions never outlive what they need. Linear time.
 */
export function tidyTransitions<D extends { clips: Clip[]; media: { id: string; kind: string }[] }>(doc: D): D {
  if (!doc.clips.some((c) => c.transitionIn || c.transitionOut)) return doc;
  let changed = false;
  const before = clipsBefore(doc.clips);
  const kinds = new Map(doc.media.map((m) => [m.id, m.kind]));
  const clips = doc.clips.map((clip) => {
    if (!clip.transitionIn && !clip.transitionOut) return clip;
    const next = { ...clip };
    const max = transitionMax(clip, before(clip), clip.mediaId ? kinds.get(clip.mediaId) : undefined);
    const tin = next.transitionIn;
    if (tin) {
      if (max.in < 1) delete next.transitionIn;
      else if (tin.length > max.in) next.transitionIn = { ...tin, length: max.in };
    }
    const tout = next.transitionOut;
    if (tout && tout.length > max.out) next.transitionOut = { ...tout, length: max.out };
    if (next.transitionIn !== clip.transitionIn || next.transitionOut !== clip.transitionOut) {
      changed = true;
      return next;
    }
    return clip;
  });
  return changed ? { ...doc, clips } : doc;
}
