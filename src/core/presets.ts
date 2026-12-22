/**
 * Ready-made animations: each makes ordinary keyframes from the playhead, so they can
 * be changed afterwards like any others. The values start from where the picture is at that frame,
 * so a preset never jumps.
 *
 * - Picture in picture (shrinkToCorner): the picture shrinks into a corner of the frame over 0.5 s.
 * - Punch in: a quick zoom to 125% over 0.1 s (a cut-like punch).
 * - Slow push-in: a slow, steady zoom to 115% until the clip ends.
 * - Ken Burns: a slow zoom to 120% and a pan across, until the clip ends; the pan never goes further
 *   than the zoom covers, so no edge of the picture shows.
 * - Scroll: a tall picture (a screenshot) fills the frame's width and moves from its top to its bottom
 *   (or up), until the clip ends. It starts at the top (that is what a scroll shows first).
 * Every move but Scroll starts exactly at the values at the playhead, so nothing jumps.
 */
import { CommandError } from './commands';
import { clipPlacement } from './frame';
import { clipEnd } from './time';
import { roundKey, keyAt, keysOf, valueAt, type ClipKeyframes, type Ease, type Keyframe, type KeyProp } from './keyframes';
import type { Clip, Doc } from './types';
import type { CommandBody } from './commands';

export const PRESETS = ['shrinkToCorner', 'punchIn', 'pushIn', 'kenBurns', 'scroll'] as const;
export type PresetId = (typeof PRESETS)[number];
export const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;
export type Corner = (typeof CORNERS)[number];

export interface PresetOptions {
  /** Timeline frame the animation starts at (the playhead). */
  at: number;
  /** Shrink to corner: which corner. Default top-left. */
  corner?: Corner;
  /** Timeline frames the move takes (default per preset). */
  length?: number;
  /** Shrink to corner: the size it ends at, as a share of its size now (default 0.35). Zooms: the zoom (1.25, 1.15, 1.2). */
  amount?: number;
  /** Scroll: "down" (top to bottom, the default) or "up". */
  direction?: 'down' | 'up';
}

/** Plain words for refusals (a command refusal: the editor shows it, agents read it). */
export class PresetError extends CommandError {}

/**
 * The keyframes a preset makes on a clip: for each property it touches, the clip's list with the
 * preset's keyframes in place of any between its start and end.
 */
export function presetKeys(doc: Pick<Doc, 'media' | 'settings'>, clip: Clip, preset: PresetId, o: PresetOptions): Partial<Record<KeyProp, Keyframe[]>> {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  if (!media) throw new PresetError('Animations work on video and image clips. Pick one.');
  const fps = doc.settings.fps;
  const end = clipEnd(clip);
  const a = Math.round(o.at);
  if (a < clip.start || a >= end - 1) throw new PresetError('Put the playhead inside the clip, before its last frame, where the animation should start.');
  const frames = (sec: number) => Math.max(1, Math.round(sec * fps));
  const W = doc.settings.width;
  const H = doc.settings.height;
  const now = (p: KeyProp) => valueAt(clip, p, a);
  const keys: { prop: KeyProp; from: number; to: number; ease: Ease }[] = [];
  let b: number;
  switch (preset) {
    case 'shrinkToCorner': {
      b = Math.min(end - 1, a + (o.length ?? frames(0.5)));
      const size = o.amount ?? 0.35;
      if (!(size > 0.05 && size <= 1)) throw new PresetError('The size must be more than 5% and at most 100%.');
      const scale = Math.max(0.05, now('scale') * size);
      // Where the corner is for the picture at its end size (with its crop and rotation as they are then).
      const p = clipPlacement({ ...clip, transform: { x: 0, y: 0, scale, rotation: now('rotation') } }, media, doc.settings);
      const quarter = ((Math.round(now('rotation') / 90) % 4) + 4) % 4;
      const [w, h] = quarter % 2 ? [p.h, p.w] : [p.w, p.h];
      const margin = Math.round(Math.min(W, H) * 0.04);
      const corner = o.corner ?? 'top-left';
      const x = Math.round((corner.endsWith('left') ? -1 : 1) * (W / 2 - margin - w / 2));
      const y = Math.round((corner.startsWith('top') ? -1 : 1) * (H / 2 - margin - h / 2));
      keys.push({ prop: 'scale', from: now('scale'), to: scale, ease: 'inOut' }, { prop: 'x', from: now('x'), to: x, ease: 'inOut' }, { prop: 'y', from: now('y'), to: y, ease: 'inOut' });
      break;
    }
    case 'punchIn': {
      b = Math.min(end - 1, a + (o.length ?? frames(0.1)));
      keys.push({ prop: 'scale', from: now('scale'), to: Math.min(10, now('scale') * (o.amount ?? 1.25)), ease: 'out' });
      break;
    }
    case 'pushIn': {
      b = o.length !== undefined ? Math.min(end - 1, a + o.length) : end - 1;
      keys.push({ prop: 'scale', from: now('scale'), to: Math.min(10, now('scale') * (o.amount ?? 1.15)), ease: 'linear' });
      break;
    }
    case 'kenBurns': {
      b = o.length !== undefined ? Math.min(end - 1, a + o.length) : end - 1;
      const s0 = now('scale');
      const s1 = Math.min(10, s0 * (o.amount ?? 1.2));
      // The pan goes only as far as the picture covers the frame at its end size, so no edge shows
      // (scale and pan both move linearly from the values now, so every frame between stays covered).
      const p1 = clipPlacement({ ...clip, transform: { x: 0, y: 0, scale: s1, rotation: now('rotation') } }, media, doc.settings);
      const p0 = clipPlacement({ ...clip, transform: { x: 0, y: 0, scale: s0, rotation: now('rotation') } }, media, doc.settings);
      const x0 = now('x');
      const room0 = (p0.w - W) / 2 - Math.abs(x0);
      const room1 = (p1.w - W) / 2 - Math.abs(x0);
      const pan = room0 >= -0.5 ? Math.max(0, Math.min(W * 0.05, room1)) : 0;
      keys.push({ prop: 'scale', from: s0, to: s1, ease: 'linear' });
      if (pan > 0.5) keys.push({ prop: 'x', from: x0, to: x0 - pan, ease: 'linear' });
      break;
    }
    case 'scroll': {
      b = o.length !== undefined ? Math.min(end - 1, a + o.length) : end - 1;
      // Filling the frame (see presetCommands), how far the picture reaches past the top and the bottom.
      const p = clipPlacement({ ...clip, fit: 'fill', transform: { x: 0, y: 0, scale: now('scale'), rotation: 0 } }, media, doc.settings);
      const over = (p.h - H) / 2;
      if (over < 1) throw new PresetError("This picture isn't taller than the frame, so there is nothing to scroll. Use Ken Burns for a slow move.");
      const down = (o.direction ?? 'down') === 'down';
      keys.push({ prop: 'y', from: down ? over : -over, to: down ? -over : over, ease: 'linear' });
      break;
    }
    default:
      throw new PresetError('Unknown animation. Use shrinkToCorner, punchIn, pushIn or kenBurns.');
  }
  if (b <= a) throw new PresetError('The clip is too short after the playhead for this animation. Put the playhead earlier.');
  const pa = keyAt(clip, a);
  const pb = keyAt(clip, b);
  const [lo, hi] = pa < pb ? [pa, pb] : [pb, pa];
  const out: Partial<Record<KeyProp, Keyframe[]>> = {};
  for (const k of keys) {
    // A reversed clip plays its footage backwards: its first keyframe on the timeline is the later footage.
    // The first value exactly as it is (never rounded): the move starts where the picture is.
    const first: Keyframe = { at: pa, value: k.from, ...(k.ease !== 'inOut' ? { ease: k.ease } : {}) };
    const last: Keyframe = { at: pb, value: round(k.prop, k.to), ...(k.ease !== 'inOut' ? { ease: k.ease } : {}) };
    const kept = (keysOf(clip, k.prop) ?? []).filter((x) => x.at < lo || x.at > hi);
    out[k.prop] = [...kept, first, last].sort((x, y) => x.at - y.at).map((x) => ({ ...x, at: roundKey(x.at) }));
  }
  return out;
}

function round(prop: KeyProp, v: number): number {
  if (prop === 'x' || prop === 'y') return Math.round(v * 10) / 10;
  return Math.round(v * 10000) / 10000;
}

/**
 * The commands a preset makes (one undo step as a batch): its keyframes, and for Scroll the picture
 * set to fill the frame.
 */
export function presetCommands(doc: Pick<Doc, 'media' | 'settings'>, clip: Clip, preset: PresetId, o: PresetOptions): CommandBody[] {
  const fill = preset === 'scroll' && clip.fit !== 'fill';
  const keyframes = presetKeys(doc, fill ? { ...clip, fit: 'fill' } : clip, preset, o);
  return [...(fill ? [{ type: 'setClipFrame' as const, clipId: clip.id, fit: 'fill' as const }] : []), { type: 'setKeyframes', clipId: clip.id, keyframes }];
}

/** Names people read (the Transform sheet, History). */
export const PRESET_LABEL: Record<PresetId, string> = {
  shrinkToCorner: 'Picture in picture',
  punchIn: 'Punch in',
  pushIn: 'Slow push-in',
  kenBurns: 'Ken Burns',
  scroll: 'Scroll',
};

export type { ClipKeyframes };
