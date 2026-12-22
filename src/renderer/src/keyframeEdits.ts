/**
 * Keyframe edits in the editor: the commands behind the sheets' diamonds, the sliders on
 * an animated property, and the diamonds on the timeline. Pure functions over a clip and the playhead,
 * so the rules are unit tested apart from the UI. Every one is ONE undo step (a batch when it needs
 * several commands).
 */
import {
  CROP_PROPS,
  DEFAULT_TRANSFORM,
  KEY_PROPS,
  LOOK_PROPS,
  MASK_PROPS,
  NEUTRAL_ADJUST,
  TRANSFORM_PROPS,
  baseValue,
  clipEnd,
  keyAt,
  keyFrame,
  keysOf,
  roundKey,
  valueAt,
  type Clip,
  type CommandBody,
  type Ease,
  type Keyframe,
  type KeyProp,
} from '../../core';

/** The timeline frame a keyframe shows on (rounded), the frame its diamond sits on. */
export function keyTimelineFrame(clip: Clip, k: Keyframe): number {
  return Math.round(keyFrame(clip, k.at));
}

/** Index of the keyframe of `prop` on the playhead, or -1. */
export function keyIndexAt(clip: Clip, prop: KeyProp, frame: number): number {
  const list = keysOf(clip, prop);
  if (!list) return -1;
  return list.findIndex((k) => keyTimelineFrame(clip, k) === frame);
}

/** Is the playhead on the clip (where a keyframe can be put)? */
export function onClip(clip: Clip, frame: number): boolean {
  return frame >= clip.start && frame < clipEnd(clip);
}

/** The timeline frames that hold keyframes of these properties, sorted (one per frame). */
export function keyFramesOf(clip: Clip, props: readonly KeyProp[] = KEY_PROPS): number[] {
  const out = new Set<number>();
  for (const p of props) for (const k of keysOf(clip, p) ?? []) out.add(keyTimelineFrame(clip, k));
  return [...out].sort((a, b) => a - b);
}

/** The clip's own settings for these values (no keyframes): the commands that set them. */
function staticCommands(clip: Clip, values: Partial<Record<KeyProp, number>>): CommandBody[] {
  const out: CommandBody[] = [];
  const has = (props: readonly KeyProp[]) => props.some((p) => values[p] !== undefined);
  const v = (p: KeyProp) => values[p] ?? baseValue(clip, p);
  if (has(TRANSFORM_PROPS)) {
    const t = clip.transform ?? DEFAULT_TRANSFORM;
    out.push({ type: 'setClipFrame', clipId: clip.id, transform: { x: values.x ?? t.x, y: values.y ?? t.y, scale: values.scale ?? t.scale, rotation: values.rotation ?? t.rotation } });
  }
  if (has(CROP_PROPS)) out.push({ type: 'setClipFrame', clipId: clip.id, crop: { left: v('cropLeft'), top: v('cropTop'), right: v('cropRight'), bottom: v('cropBottom') } });
  if (values.opacity !== undefined) out.push({ type: 'setClipFrame', clipId: clip.id, opacity: values.opacity });
  if (has(LOOK_PROPS)) {
    const a = clip.adjust ?? NEUTRAL_ADJUST;
    out.push({ type: 'setClipAdjust', clipId: clip.id, adjust: { exposure: values.exposure ?? a.exposure, contrast: values.contrast ?? a.contrast, saturation: values.saturation ?? a.saturation, temperature: values.temperature ?? a.temperature } });
  }
  if (values.volume !== undefined) out.push({ type: 'setClipAudio', clipId: clip.id, volume: values.volume });
  // The mask's values (only when the clip has a mask).
  if (has(MASK_PROPS) && clip.mask) {
    const m = clip.mask;
    out.push({ type: 'setMask', clipId: clip.id, mask: { ...m, x: values.maskX ?? m.x, y: values.maskY ?? m.y, width: values.maskWidth ?? m.width, height: values.maskHeight ?? m.height, rotation: values.maskRotation ?? m.rotation, feather: values.maskFeather ?? m.feather } });
  }
  return out;
}

function one(commands: CommandBody[], label: string): CommandBody | null {
  if (!commands.length) return null;
  return commands.length === 1 ? commands[0] : { type: 'batch', label, commands };
}

/** A list with a keyframe at `at` set to `value` (changed when one is there, added in order when not). */
export function withKeyAt(list: readonly Keyframe[] | undefined, at: number, value: number, ease?: Ease): Keyframe[] {
  const a = roundKey(at);
  const out = [...(list ?? [])];
  const i = out.findIndex((k) => Math.abs(k.at - a) < 0.0005);
  if (i >= 0) {
    out[i] = { ...out[i], value };
    return out;
  }
  out.push({ at: a, value, ...(ease && ease !== 'inOut' ? { ease } : {}) });
  return out.sort((x, y) => x.at - y.at);
}

/**
 * Set values at the playhead: a property with keyframes gets a keyframe there (changed, or added
 * when there is none: the design's rule), the others change their own setting.
 */
export function valueChange(clip: Clip, frame: number, values: Partial<Record<KeyProp, number>>, label: string): CommandBody | null {
  const keyed: Partial<Record<KeyProp, Keyframe[]>> = {};
  const plain: Partial<Record<KeyProp, number>> = {};
  for (const p of KEY_PROPS) {
    const v = values[p];
    if (v === undefined) continue;
    const list = keysOf(clip, p);
    if (list) {
      // On a keyframe's frame (it may sit between source frames on a sped-up clip): that keyframe.
      const i = keyIndexAt(clip, p, frame);
      const at = i >= 0 ? list[i].at : keyAt(clip, frame);
      keyed[p] = withKeyAt(list, at, v);
    } else plain[p] = v;
  }
  const commands: CommandBody[] = [];
  if (Object.keys(keyed).length) commands.push({ type: 'setKeyframes', clipId: clip.id, keyframes: keyed });
  commands.push(...staticCommands(clip, plain));
  return one(commands, label);
}

/**
 * The diamond: on a keyframe, take it off (the last one of a property leaves its value as the
 * property's own setting, so nothing jumps); elsewhere, add one with the value shown now.
 */
export function toggleKeys(clip: Clip, props: readonly KeyProp[], frame: number, label: string): CommandBody | null {
  const on = props.some((p) => keyIndexAt(clip, p, frame) >= 0);
  if (on) {
    const keys: Partial<Record<KeyProp, Keyframe[] | null>> = {};
    const settle: Partial<Record<KeyProp, number>> = {};
    for (const p of props) {
      const list = keysOf(clip, p);
      const i = keyIndexAt(clip, p, frame);
      if (!list || i < 0) continue;
      const rest = list.filter((_, j) => j !== i);
      keys[p] = rest.length ? rest : null;
      if (!rest.length) settle[p] = list[i].value;
    }
    return one([{ type: 'setKeyframes', clipId: clip.id, keyframes: keys }, ...staticCommands(clip, settle)], label);
  }
  if (!onClip(clip, frame)) return null;
  const keys: Partial<Record<KeyProp, Keyframe[]>> = {};
  for (const p of props) keys[p] = withKeyAt(keysOf(clip, p), keyAt(clip, frame), valueAt(clip, p, frame));
  return { type: 'setKeyframes', clipId: clip.id, keyframes: keys };
}

/** The easing of the keyframes on the playhead (of these properties): one value, or null when they differ or there are none. */
export function easeAt(clip: Clip, props: readonly KeyProp[], frame: number): Ease | null {
  const found = new Set<Ease>();
  for (const p of props) {
    const i = keyIndexAt(clip, p, frame);
    if (i >= 0) found.add(keysOf(clip, p)![i].ease ?? 'inOut');
  }
  return found.size === 1 ? [...found][0] : null;
}

/** Keyframes on these timeline frames (all properties, or some), as [prop, index]. */
function keysOnFrames(clip: Clip, frames: ReadonlySet<number>, props: readonly KeyProp[] = KEY_PROPS): [KeyProp, number][] {
  const out: [KeyProp, number][] = [];
  for (const p of props) (keysOf(clip, p) ?? []).forEach((k, i) => frames.has(keyTimelineFrame(clip, k)) && out.push([p, i]));
  return out;
}

/** Set the easing of the keyframes on these frames. */
export function setEase(clip: Clip, frames: readonly number[], ease: Ease, props: readonly KeyProp[] = KEY_PROPS): CommandBody | null {
  const hits = keysOnFrames(clip, new Set(frames), props);
  if (!hits.length) return null;
  const keys: Partial<Record<KeyProp, Keyframe[]>> = {};
  for (const [p, i] of hits) {
    const list = keys[p] ?? [...keysOf(clip, p)!];
    const { ease: _old, ...rest } = list[i];
    list[i] = ease === 'inOut' ? rest : { ...rest, ease };
    keys[p] = list;
  }
  return { type: 'setKeyframes', clipId: clip.id, keyframes: keys };
}

/**
 * Take off the keyframes on these frames. A property left with none keeps the value it shows at the
 * playhead, so the picture under the playhead does not jump.
 */
export function deleteKeys(clip: Clip, frames: readonly number[], label: string, playhead = frames[0], props: readonly KeyProp[] = KEY_PROPS): CommandBody | null {
  const hits = keysOnFrames(clip, new Set(frames), props);
  if (!hits.length) return null;
  const keys: Partial<Record<KeyProp, Keyframe[] | null>> = {};
  const settle: Partial<Record<KeyProp, number>> = {};
  for (const p of KEY_PROPS) {
    const gone = new Set(hits.filter(([q]) => q === p).map(([, i]) => i));
    if (!gone.size) continue;
    const list = keysOf(clip, p)!;
    const rest = list.filter((_, i) => !gone.has(i));
    keys[p] = rest.length ? rest : null;
    if (!rest.length) settle[p] = valueAt(clip, p, playhead);
  }
  return one([{ type: 'setKeyframes', clipId: clip.id, keyframes: keys }, ...staticCommands(clip, settle)], label);
}

/**
 * Move the keyframes on these frames by `delta` timeline frames (dragging diamonds). A moved keyframe
 * lands on another keyframe of its property: it takes that one's place.
 */
export function moveKeys(clip: Clip, frames: readonly number[], delta: number, props: readonly KeyProp[] = KEY_PROPS): CommandBody | null {
  if (delta === 0) return null;
  const set = new Set(frames);
  const keys: Partial<Record<KeyProp, Keyframe[]>> = {};
  for (const p of props) {
    const list = keysOf(clip, p);
    if (!list) continue;
    const moved: Keyframe[] = [];
    const stay: Keyframe[] = [];
    for (const k of list) {
      const f = keyTimelineFrame(clip, k);
      if (set.has(f)) moved.push({ ...k, at: keyAt(clip, f + delta) });
      else stay.push(k);
    }
    if (!moved.length) continue;
    const taken = new Set(moved.map((k) => k.at));
    keys[p] = [...stay.filter((k) => !taken.has(roundKey(k.at))), ...moved].sort((a, b) => a.at - b.at);
  }
  return Object.keys(keys).length ? { type: 'setKeyframes', clipId: clip.id, keyframes: keys } : null;
}

/** The diamonds of a clip: one per timeline frame, with the properties keyframed there. */
export function diamondsOf(clip: Clip, props: readonly KeyProp[] = KEY_PROPS): { frame: number; props: KeyProp[] }[] {
  const byFrame = new Map<number, KeyProp[]>();
  for (const p of props) {
    for (const k of keysOf(clip, p) ?? []) {
      const f = keyTimelineFrame(clip, k);
      const list = byFrame.get(f);
      if (list) {
        if (!list.includes(p)) list.push(p);
      } else byFrame.set(f, [p]);
    }
  }
  return [...byFrame.entries()].sort((a, b) => a[0] - b[0]).map(([frame, props]) => ({ frame, props }));
}
