/**
 * Masks, clip frames and chroma key for agents. Each call merges the change with what the
 * clip has and sends ONE core command (core/effects.ts), so it is validated, undoable and part of the
 * script's one undo step.
 */
import {
  CommandError,
  DEFAULT_BORDER,
  DEFAULT_KEY,
  DEFAULT_SHADOW,
  KEY_WORD,
  MASK_SHAPES,
  chromaKeyShape,
  keysOf,
  defaultMask,
  effectsAllowed,
  frameStyleShape,
  maskShape,
  type ChromaKey,
  type Clip,
  type ClipFrameStyle,
  type ClipMask,
  type CommandBody,
  type Doc,
  type KeyProp,
  type MaskShape,
} from '../core';
import type { ClipInfo } from './types';

function fail(message: string): never {
  throw new CommandError(message);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function opts(v: unknown, what: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isObj(v)) fail(`${what} must be an object (or null to remove it).`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`${what} has an unknown field "${k.slice(0, 40)}". Allowed: ${allowed.join(', ')}.`);
  return v;
}

export interface EffectsContext {
  doc(): Doc;
  clipById(ref: unknown): Clip;
  run(body: CommandBody): void;
  clipOut(id: string): ClipInfo;
}

type Handler = (...args: unknown[]) => unknown;

function pictureClip(c: EffectsContext, ref: unknown): { clip: Clip; w: number; h: number } {
  const doc = c.doc();
  const clip = c.clipById(ref);
  if (!effectsAllowed(doc, clip)) fail('Masks, clip frames and chroma key go on video and image clips (on a video track).');
  const m = doc.media.find((x) => x.id === clip.mediaId)!;
  return { clip, w: m.probe.width ?? doc.settings.width, h: m.probe.height ?? doc.settings.height };
}

const thrower = (m: string): never => fail(m);

export function effectsHandlers(c: EffectsContext): Map<string, Handler> {
  const h = new Map<string, Handler>();

  h.set('setMask', (ref, raw) => {
    const { clip, w, h: ph } = pictureClip(c, ref);
    if (raw === null) {
      if (!clip.mask) return c.clipOut(clip.id);
      c.run({ type: 'setMask', clipId: clip.id, mask: null });
      return c.clipOut(clip.id);
    }
    const o = opts(raw, 'setMask options', ['shape', 'x', 'y', 'width', 'height', 'size', 'rotation', 'feather', 'round', 'invert']);
    // A value with keyframes is changed through its keyframes (as setFrame and setColor refuse).
    const keyedField: Record<string, KeyProp> = { x: 'maskX', y: 'maskY', width: 'maskWidth', height: 'maskHeight', size: 'maskWidth', rotation: 'maskRotation', feather: 'maskFeather' };
    for (const [field, prop] of Object.entries(keyedField)) {
      if (o[field] !== undefined && keysOf(clip, prop)) fail(`The ${KEY_WORD[prop]} has keyframes. Change it with cutroom.animate(clip, "${prop}", ...), or take its keyframes off first.`);
      if (field === 'size' && o.size !== undefined && keysOf(clip, 'maskHeight')) fail(`The mask size has keyframes. Change it with cutroom.animate(clip, "maskHeight", ...), or take its keyframes off first.`);
    }
    let shape = o.shape as string | undefined;
    const circle = shape === 'circle';
    if (circle) shape = 'ellipse';
    if (shape !== undefined && !(MASK_SHAPES as readonly string[]).includes(shape)) fail(`shape must be one of: ${[...MASK_SHAPES, 'circle'].join(', ')}.`);
    const fresh = !clip.mask || (shape !== undefined && shape !== clip.mask.shape);
    const base: ClipMask = fresh ? { ...defaultMask((shape ?? 'rectangle') as MaskShape, w, ph), ...(clip.mask ? { x: clip.mask.x, y: clip.mask.y, rotation: clip.mask.rotation, feather: clip.mask.feather, ...(clip.mask.invert ? { invert: true } : {}) } : {}) } : { ...clip.mask! };
    const next: Record<string, unknown> = { ...base };
    for (const k of ['x', 'y', 'width', 'height', 'rotation', 'feather', 'round', 'invert'] as const) if (o[k] !== undefined) next[k] = o[k];
    if (o.size !== undefined) {
      if (o.width !== undefined || o.height !== undefined) fail('Give size, or width and height, not both.');
      next.width = o.size;
      next.height = o.size;
    } else if (circle && o.width === undefined && o.height === undefined) next.height = next.width;
    if (circle && o.width !== undefined && o.height === undefined) next.height = o.width;
    if (circle && o.height !== undefined && o.width === undefined) next.width = o.height;
    const mask = maskShape(next, 'mask', thrower);
    c.run({ type: 'setMask', clipId: clip.id, mask });
    return c.clipOut(clip.id);
  });

  h.set('setClipFrame', (ref, raw) => {
    const { clip } = pictureClip(c, ref);
    if (raw === null) {
      if (!clip.frameStyle) return c.clipOut(clip.id);
      c.run({ type: 'setFrameStyle', clipId: clip.id, style: null });
      return c.clipOut(clip.id);
    }
    const o = opts(raw, 'setClipFrame options', ['border', 'radius', 'shadow']);
    const cur: ClipFrameStyle = clip.frameStyle ?? {};
    const next: Record<string, unknown> = { ...cur };
    if (o.border === null) delete next.border;
    else if (o.border !== undefined) next.border = { ...(cur.border ?? DEFAULT_BORDER), ...opts(o.border, 'border', ['width', 'color']) };
    if (o.radius === null) delete next.radius;
    else if (o.radius !== undefined) next.radius = o.radius;
    if (o.shadow === null) delete next.shadow;
    else if (o.shadow !== undefined) next.shadow = { ...(cur.shadow ?? DEFAULT_SHADOW), ...opts(o.shadow, 'shadow', ['color', 'opacity', 'blur', 'x', 'y']) };
    const style = frameStyleShape(next, 'clip frame', thrower) ?? null;
    if (!style && !clip.frameStyle) return c.clipOut(clip.id);
    c.run({ type: 'setFrameStyle', clipId: clip.id, style });
    return c.clipOut(clip.id);
  });

  h.set('setChromaKey', (ref, raw) => {
    const { clip } = pictureClip(c, ref);
    if (raw === null) {
      if (!clip.chromaKey) return c.clipOut(clip.id);
      c.run({ type: 'setChromaKey', clipId: clip.id, key: null });
      return c.clipOut(clip.id);
    }
    const o = opts(raw, 'setChromaKey options', ['color', 'strength', 'softness', 'spill']);
    const cur: ChromaKey = clip.chromaKey ?? { color: '#00ff00', ...DEFAULT_KEY };
    const key = chromaKeyShape({ ...cur, ...o }, 'chroma key', thrower);
    c.run({ type: 'setChromaKey', clipId: clip.id, key });
    return c.clipOut(clip.id);
  });

  // Remove background (core/matte.ts; the cut-out itself is made by the app, src/main/cutout/).
  h.set('removeBackground', (ref, raw) => {
    const clip = c.clipById(ref);
    if (!effectsAllowed(c.doc(), clip)) fail('Remove background works on video and image clips (on a video track).');
    if (raw !== undefined && typeof raw !== 'boolean') thrower('removeBackground takes true or false (true when left out).');
    const on = raw === undefined ? true : (raw as boolean);
    if (on === Boolean(clip.removeBg)) return c.clipOut(clip.id);
    c.run({ type: 'setRemoveBackground', clipId: clip.id, on });
    return c.clipOut(clip.id);
  });

  return h;
}
