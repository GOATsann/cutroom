/**
 * Edits on a clip. Assets live on tracks; edits to a
 * clip (its look, speed, reverse, sound, placement, background, transitions and
 * text style) stay ON the clip, are visible as badges, record who set them, and
 * can each be reset on their own (the resetClipEdit command) as one undo step.
 */
import type { Author, Clip, Doc } from './types';
import { CROP_PROPS, LOOK_PROPS, TRANSFORM_PROPS, pickKeys } from './keyframes';
import { MASK_PROPS } from './effects';

/**
 * One edit on a clip and who set it. The list form (not a map) leaves room for
 * ranged edits: the same edit kind more than once, each with a
 * time range inside the clip. A range is not accepted here (edits on part of a clip are in core/ranges.ts).
 */
export interface ClipEdit {
  edit: EditKey;
  by: Author;
  /** Reserved for ranged edits (clip time, end exclusive). */
  range?: { from: number; to: number };
}

/** Who set this edit on the clip (the whole-clip one), if anyone. */
export function editAuthor(clip: Pick<Clip, 'edits'>, key: EditKey): Author | undefined {
  return clip.edits?.find((e) => e.edit === key && !e.range)?.by;
}

/** (crop and opacity are edits of their own, so the Crop tool and Adjust can each reset theirs.) */
export const EDIT_KEYS = ['look', 'speed', 'reverse', 'position', 'crop', 'opacity', 'background', 'transitionIn', 'transitionOut', 'volume', 'fades', 'style', 'mask', 'border', 'chromaKey', 'removeBg'] as const;
export type EditKey = (typeof EDIT_KEYS)[number];

export const EDIT_LABEL: Record<EditKey, string> = {
  look: 'color',
  speed: 'speed',
  reverse: 'reverse',
  position: 'transform',
  crop: 'crop',
  opacity: 'opacity',
  background: 'canvas',
  transitionIn: 'start transition',
  transitionOut: 'end transition',
  volume: 'volume',
  fades: 'audio fades',
  style: 'text style',
  mask: 'mask',
  border: 'border and shadow',
  chromaKey: 'chroma key',
  removeBg: 'background removal',
};

/** The value of one edit on a clip (undefined: not set, the default). */
export function editValue(clip: Clip, key: EditKey): unknown {
  switch (key) {
    case 'look': {
      // Keyframes belong to the edit of their property: its badge, its Reset, who set it.
      const keys = pickKeys(clip.keyframes, LOOK_PROPS);
      return clip.adjust || clip.filter || keys ? [clip.filter ?? null, clip.adjust ?? null, ...(keys ? [keys] : [])] : undefined;
    }
    case 'speed':
      // A speed curve is a speed edit too, whatever its mean speed.
      if (clip.curve && !clip.hold) return clip.curve;
      return !clip.hold && clip.length !== undefined && clip.length !== clip.out - clip.in ? clip.speed ?? (clip.out - clip.in) / clip.length : undefined;
    case 'reverse':
      return clip.reverse ? true : undefined;
    case 'position': {
      // Values at their defaults are no edit (centred, scale 1, no rotation, fit).
      const t = clip.transform;
      const keys = pickKeys(clip.keyframes, TRANSFORM_PROPS) ?? undefined;
      const v = [t && (t.x !== 0 || t.y !== 0 || t.scale !== 1 || t.rotation !== 0) ? t : undefined, clip.fit === 'fill' ? 'fill' : undefined, keys];
      return v.some((x) => x !== undefined) ? v : undefined;
    }
    case 'crop': {
      const c = clip.crop;
      const keys = pickKeys(clip.keyframes, CROP_PROPS);
      if (keys) return [c ?? null, keys];
      return c && (c.left || c.right || c.top || c.bottom) ? c : undefined;
    }
    case 'opacity': {
      const keys = pickKeys(clip.keyframes, ['opacity']);
      if (keys) return [clip.opacity ?? 1, keys];
      return clip.opacity !== undefined && clip.opacity !== 1 ? clip.opacity : undefined;
    }
    case 'background':
      return clip.background && clip.background.kind !== 'none' ? clip.background : undefined;
    case 'transitionIn':
      return clip.transitionIn;
    case 'transitionOut':
      return clip.transitionOut;
    case 'volume': {
      const keys = pickKeys(clip.keyframes, ['volume']);
      if (keys || clip.muted) return [clip.volume ?? 1, keys ?? null, Boolean(clip.muted)];
      return clip.volume !== undefined && clip.volume !== 1 ? clip.volume : undefined;
    }
    case 'fades':
      return clip.fadeIn || clip.fadeOut ? [clip.fadeIn ?? 0, clip.fadeOut ?? 0] : undefined;
    case 'style':
      return clip.style;
    case 'mask': {
      // The mask and its keyframes are one edit (core/effects.ts).
      const keys = pickKeys(clip.keyframes, MASK_PROPS);
      return clip.mask ? (keys ? [clip.mask, keys] : clip.mask) : undefined;
    }
    case 'border':
      return clip.frameStyle;
    case 'chromaKey':
      return clip.chromaKey;
    case 'removeBg':
      return clip.removeBg;
  }
}

/** The edits set on a clip, in a fixed order. */
export function activeEdits(clip: Clip): EditKey[] {
  return EDIT_KEYS.filter((k) => editValue(clip, k) !== undefined);
}

/**
 * After a change: each edit that is new or changed on a clip is marked with the
 * author who made it, and edits that went back to their default lose their mark.
 * A new clip that copies edits (a split, a duplicate) keeps their marks.
 */
export function markEditAuthors(before: Doc, after: Doc, author: Author): Doc {
  const old = new Map(before.clips.map((c) => [c.id, c]));
  let changed = false;
  const clips = after.clips.map((clip) => {
    const prev = old.get(clip.id);
    if (prev === clip) return clip;
    const marks: Partial<Record<EditKey, Author>> = Object.fromEntries((clip.edits ?? []).filter((e) => !e.range).map((e) => [e.edit, e.by]));
    let touched = false;
    for (const k of EDIT_KEYS) {
      const now = editValue(clip, k);
      if (now === undefined) {
        if (marks[k]) {
          delete marks[k];
          touched = true;
        }
        continue;
      }
      const was = prev ? editValue(prev, k) : undefined;
      const same = prev ? JSON.stringify(was) === JSON.stringify(now) : Boolean(marks[k]);
      if (!same) {
        marks[k] = { kind: author.kind, name: author.name, ...(author.session ? { session: author.session } : {}) };
        touched = true;
      }
    }
    if (!touched) return clip;
    changed = true;
    const next = { ...clip };
    const list = EDIT_KEYS.filter((k) => marks[k]).map((k) => ({ edit: k, by: marks[k]! }));
    if (list.length) next.edits = list;
    else delete next.edits;
    return next;
  });
  return changed ? { ...after, clips } : after;
}
