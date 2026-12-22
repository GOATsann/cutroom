/**
 * Edits on part of a clip ("range edits"). A person marks part of the video on
 * the ruler and picks a tool; an agent passes a time range. The edit then applies to just that
 * part, on one clip or across several clips on a track, without splitting anything.
 *
 * THE RULE (one mapping, like linked sound): a part edit lives on the clips it covers, as one
 * piece per clip, in that clip's SOURCE frames [from, to). So it sticks to the footage it was put
 * on: it moves, trims, slips, splits, speeds up and reverses with the clip, exactly like comments
 * do. After every edit each piece is cut to what its clip still shows (a piece whose footage was
 * trimmed away goes with it), and a deleted clip takes its pieces along. An edit made across
 * several clips is one edit: its pieces share one id (selecting, changing or resetting it does all
 * of them), and they keep following their own footage if the clips are moved apart later. Replace
 * is the one place the footage itself is swapped, so there each piece keeps its place on the
 * timeline instead (cut to the new clip). One rule, and no
 * "adjustment layer" that stays at a timeline position: when a clip moves, the edit on it goes with it.
 *
 * Supported kinds: look (filter and colour adjust), volume and opacity. They apply ON TOP of the
 * clip's own edits: looks compose (one colour matrix, the same in preview and export), volume and
 * opacity multiply. Speed, reverse, position, crop, background, transitions and sound fades stay
 * whole-clip edits.
 */
import { adjustMatrix, isNeutral, type ClipAdjust } from './adjust';
import { clipEnd, framesToSeconds, toClipTime } from './time';
import { clipPlacement, type Placement } from './frame';
import { PICTURE_PROPS, adjustAt, baseOpacityAt, cropAt, transformAt, type KeyProp } from './keyframes';
import type { Author, Clip, Doc, MediaItem, ProjectSettings } from './types';

export const RANGE_EDIT_KINDS = ['look', 'volume', 'opacity'] as const;
export type RangeEditKind = (typeof RANGE_EDIT_KINDS)[number];

/** Most pieces one clip may hold. */
export const MAX_RANGE_EDITS = 64;
/**
 * What the limits say, with the fix. `clip` reads after a clip's name ("Clip "x" has ..."); the rest
 * are whole sentences (see rangeProblemText).
 */
export const RANGE_LIMIT = {
  clip: 'has 64 adjustments, the most a clip can hold. Remove some first.',
  ids: 'This project has 1,000 adjustments, the most it can hold. Remove some adjustments first.',
  pieces: "This project's adjustments are on 16,000 clips in all, the most it can hold. Remove some adjustments first.",
  clips: 'An adjustment can cover at most 500 clips. Mark a shorter range, or edit fewer clips at once.',
} as const;

/** A problem from rangeProblem as a sentence: whole sentences as they are, the others after the clip's name. */
export function rangeProblemText(subject: string, problem: string): string {
  return /^[A-Z]/.test(problem) ? problem : `${subject} ${problem}`;
}

/** Most part edits (ids) in a project, pieces in a project, and clips one edit may cover. */
export const MAX_RANGE_IDS = 1000;
export const MAX_RANGE_PIECES = 16000;
export const MAX_CLIPS_PER_RANGE = 500;

/** What a part edit sets: `adjust` (and the `filter` name it came from) for look, `volume`, or `opacity`. */
export interface RangeValue {
  adjust?: ClipAdjust;
  filter?: string;
  /** Gain 0 to 2, multiplied with the clip's own volume. */
  volume?: number;
  /** 0 to 1, multiplied with the clip's own opacity. */
  opacity?: number;
}

/** One piece of a part edit, on one clip. Pieces with the same id on several clips are one edit. */
export interface RangeEdit extends RangeValue {
  id: string;
  edit: RangeEditKind;
  /** Source frames (clip time) the edit covers: [from, to). */
  from: number;
  to: number;
  by: Author;
}

type Timing = Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'hold' | 'reverse'>;

/** Which part-edit kinds a clip can take: look and opacity on pictures, volume on clips with sound. */
export function rangeKindsFor(doc: Pick<Doc, 'media' | 'tracks'>, clip: Pick<Clip, 'mediaId' | 'trackId' | 'audioDetached' | 'hold'>): RangeEditKind[] {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  const track = doc.tracks.find((t) => t.id === clip.trackId);
  if (!media || !track) return [];
  const out: RangeEditKind[] = [];
  if (track.kind === 'video' && media.kind !== 'audio') out.push('look');
  const sound = media.kind !== 'image' && media.probe.hasAudio && !clip.hold && !(track.kind === 'video' && clip.audioDetached);
  if (sound) out.push('volume');
  if (track.kind === 'video' && media.kind !== 'audio') out.push('opacity');
  return out;
}

/** First t in [lo, hi) where pred(t) holds (pred goes false then true), or hi. */
function firstTrue(lo: number, hi: number, pred: (t: number) => boolean): number {
  let a = lo;
  let b = hi;
  while (a < b) {
    const mid = Math.floor((a + b) / 2);
    if (pred(mid)) b = mid;
    else a = mid + 1;
  }
  return a;
}

/** Does this piece apply at a timeline frame? Only inside the clip [start, end), where it shows a covered source frame. */
export function coversFrame(clip: Timing, piece: Pick<RangeEdit, 'from' | 'to'>, frame: number): boolean {
  if (frame < clip.start || frame >= clipEnd(clip)) return false;
  const src = toClipTime(clip, frame);
  return src >= piece.from && src < piece.to;
}

/**
 * The timeline frames where a piece applies: [start, end), or null when it covers none of what the
 * clip shows. Exactly the frames for which coversFrame is true (they are always one run).
 */
export function rangeSpan(clip: Timing, piece: Pick<RangeEdit, 'from' | 'to'>): { start: number; end: number } | null {
  const s = clip.start;
  const e = clipEnd(clip);
  if (clip.hold) return clip.in >= piece.from && clip.in < piece.to ? { start: s, end: e } : null;
  const f = (t: number) => toClipTime(clip, t);
  let a: number;
  let b: number;
  if (clip.reverse) {
    a = firstTrue(s, e, (t) => f(t) < piece.to);
    b = firstTrue(s, e, (t) => f(t) < piece.from);
  } else {
    a = firstTrue(s, e, (t) => f(t) >= piece.from);
    b = firstTrue(s, e, (t) => f(t) >= piece.to);
  }
  return a < b ? { start: a, end: b } : null;
}

/**
 * Timeline frames [start, end) to the source frames a piece on this clip should cover, cut to the
 * clip. Null when the range misses the clip. A freeze frame shows one source frame, so a piece on it
 * covers the whole still.
 */
export function sourceRangeFor(clip: Timing, start: number, end: number): { from: number; to: number } | null {
  const a = Math.max(start, clip.start);
  const b = Math.min(end, clipEnd(clip));
  if (b <= a) return null;
  if (clip.hold) return { from: clip.in, to: clip.in + 1 };
  const x = toClipTime(clip, a);
  const y = toClipTime(clip, b - 1);
  // Up to the frame shown right after the range, so a fast clip's skipped frames are covered too
  // (the part stays the same footage if the speed changes later).
  const e = clipEnd(clip);
  if (clip.reverse) return { from: b < e ? Math.min(y, toClipTime(clip, b) + 1) : clip.in, to: x + 1 };
  return { from: x, to: b < e ? Math.max(y + 1, toClipTime(clip, b)) : clip.out };
}

/**
 * The pieces that apply at a timeline frame, in the clip's order. Frames a crossfade shows before
 * the clip's start (footage before its in point) take the look at its first frame, in the preview
 * and the export alike.
 */
export function rangesAt(clip: Timing & Pick<Clip, 'rangeEdits'>, frame: number, kind?: RangeEditKind): RangeEdit[] {
  if (!clip.rangeEdits?.length) return [];
  const f = Math.max(frame, clip.start);
  return clip.rangeEdits.filter((r) => (!kind || r.edit === kind) && coversFrame(clip, r, f));
}

/** The colour stages at a frame: the clip's own look (keyframed or not), then each part look over it. */
export function lookStagesAt(clip: Timing & Pick<Clip, 'adjust' | 'rangeEdits' | 'keyframes'>, frame: number): ClipAdjust[] {
  const out: ClipAdjust[] = [];
  const own = adjustAt(clip, frame);
  if (!isNeutral(own)) out.push(own!);
  for (const r of rangesAt(clip, frame, 'look')) if (r.adjust && !isNeutral(r.adjust)) out.push(r.adjust);
  return out;
}

/**
 * Several colour adjustments as ONE matrix and offset (applied in order: out = M2 * (M1 * in + o1) + o2),
 * so the preview's SVG filter and the export's colorchannelmixer apply exactly the same thing. Null when nothing changes.
 */
export function composeAdjust(stages: readonly ClipAdjust[]): { m: number[]; offset: number[] } | null {
  if (stages.length === 0) return null;
  let m = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let o = [0, 0, 0];
  for (const a of stages) {
    const s = adjustMatrix(a);
    const nm = new Array<number>(9).fill(0);
    for (let r = 0; r < 3; r += 1) for (let c = 0; c < 3; c += 1) for (let k = 0; k < 3; k += 1) nm[r * 3 + c] += s.m[r * 3 + k] * m[k * 3 + c];
    const no = [0, 1, 2].map((r) => s.m[r * 3] * o[0] + s.m[r * 3 + 1] * o[1] + s.m[r * 3 + 2] * o[2] + s.offset[r]);
    m = nm;
    o = no;
  }
  // A stack of looks stronger than about four maximum looks is limited to the strongest look Cutroom
  // shows (a total gain of 2^17): the preview and the export both use this same matrix, and the
  // export never needs more than 16 doubling stages (export/plan.ts mixStages).
  const big = Math.max(...m.map(Math.abs), ...o.map(Math.abs));
  if (big > MAX_LOOK_GAIN) {
    m = m.map((v) => (v * MAX_LOOK_GAIN) / big);
    o = o.map((v) => (v * MAX_LOOK_GAIN) / big);
  }
  return { m, offset: o };
}

/** The strongest gain a look may have after stacking (preview and export alike). */
export const MAX_LOOK_GAIN = 2 ** 17;

/** The colour matrix at a frame (null: as shot). */
export function lookAt(clip: Timing & Pick<Clip, 'adjust' | 'rangeEdits' | 'keyframes'>, frame: number): { m: number[]; offset: number[] } | null {
  return composeAdjust(lookStagesAt(clip, frame));
}

/** The picture's opacity at a frame: its own opacity (keyframed or not) times every part opacity there. */
export function clipOpacityAt(clip: Timing & Pick<Clip, 'opacity' | 'rangeEdits' | 'keyframes'>, frame: number): number {
  let o = baseOpacityAt(clip, frame);
  for (const r of rangesAt(clip, frame, 'opacity')) o *= r.opacity ?? 1;
  return o;
}

/**
 * Where the picture is at a frame: the clip's placement with its keyframed position,
 * size, rotation, crop and opacity at that frame. The preview and the export both place from this.
 */
export function clipPlacementAt(
  clip: Timing & Pick<Clip, 'transform' | 'crop' | 'fit' | 'opacity' | 'background' | 'rangeEdits' | 'keyframes'>,
  media: Pick<MediaItem, 'probe'> & Partial<Pick<MediaItem, 'kind'>>,
  settings: Pick<ProjectSettings, 'width' | 'height'>,
  frame: number,
): Placement {
  return clipPlacement({ ...clip, transform: transformAt(clip, frame), crop: cropAt(clip, frame), opacity: clipOpacityAt(clip, frame) }, media, settings);
}

/** Which properties a clip can take keyframes on: the picture's on video and images, volume on clips with sound. */
export function keyPropsFor(doc: Pick<Doc, 'media' | 'tracks'>, clip: Pick<Clip, 'mediaId' | 'trackId' | 'audioDetached' | 'hold'>): KeyProp[] {
  const kinds = rangeKindsFor(doc, clip);
  const out: KeyProp[] = kinds.includes('opacity') ? [...PICTURE_PROPS] : [];
  if (kinds.includes('volume')) out.push('volume');
  return out;
}

/**
 * Timeline frames inside the clip where a part edit starts or ends, sorted: between two of them
 * (and the clip's ends) every part edit is either on or off for the whole stretch. The export cuts there.
 */
export function rangeCuts(clip: Timing & Pick<Clip, 'rangeEdits'>): number[] {
  if (!clip.rangeEdits?.length) return [];
  const s = clip.start;
  const e = clipEnd(clip);
  const cuts = new Set<number>();
  for (const r of clip.rangeEdits) {
    const span = rangeSpan(clip, r);
    if (!span) continue;
    if (span.start > s) cuts.add(span.start);
    if (span.end < e) cuts.add(span.end);
  }
  return [...cuts].sort((a, b) => a - b);
}

/**
 * After every edit: kinds the clip can no longer take are dropped (a freeze frame has no sound, a
 * replaced image no sound). Pieces keep their whole source range even where the clip does not show
 * it now: they apply only where it does (coversFrame), so trimming a clip and growing it back brings
 * its part edit back with the footage. Returns the clip unchanged (same object) when nothing changed.
 */
export function fitRangeEdits(doc: Pick<Doc, 'media' | 'tracks'>, clip: Clip): Clip {
  const list = clip.rangeEdits;
  if (!list) return clip;
  const kinds = rangeKindsFor(doc, clip);
  const kept = list.filter((r) => kinds.includes(r.edit));
  if (kept.length === list.length && list.length > 0) return clip;
  const next = { ...clip };
  if (kept.length) next.rangeEdits = kept;
  else delete next.rangeEdits;
  return next;
}

/** Every part edit in the project, by id: its pieces in timeline order. */
export function rangeEditsById(doc: Pick<Doc, 'clips'>): Map<string, { clip: Clip; piece: RangeEdit }[]> {
  const out = new Map<string, { clip: Clip; piece: RangeEdit }[]>();
  for (const clip of doc.clips) {
    for (const piece of clip.rangeEdits ?? []) {
      const list = out.get(piece.id);
      if (list) list.push({ clip, piece });
      else out.set(piece.id, [{ clip, piece }]);
    }
  }
  for (const list of out.values()) list.sort((a, b) => (rangeSpan(a.clip, a.piece)?.start ?? a.clip.start) - (rangeSpan(b.clip, b.piece)?.start ?? b.clip.start));
  return out;
}

/** The value fields a part edit of this kind keeps (and only those). */
export function rangeValueOf(edit: RangeEditKind, v: RangeValue): RangeValue {
  if (edit === 'look') return { ...(v.adjust ? { adjust: { ...v.adjust } } : {}), ...(v.filter ? { filter: v.filter } : {}) };
  if (edit === 'volume') return { volume: v.volume };
  return { opacity: v.opacity };
}

/** Same edit and same value (pieces of one edit must agree). */
export function sameRangeValue(a: RangeEdit, b: RangeEdit): boolean {
  return a.edit === b.edit && JSON.stringify(rangeValueOf(a.edit, a)) === JSON.stringify(rangeValueOf(b.edit, b));
}

/**
 * What is wrong with the part edits in a project, or null. Pieces sit inside their clip's source,
 * each id is on a clip at most once, kinds fit the clip, and all pieces of one id agree on kind and value.
 */
export function rangeProblem(doc: Pick<Doc, 'clips' | 'media' | 'tracks'>): string | null {
  const byId = new Map<string, RangeEdit>();
  const clipsPerId = new Map<string, number>();
  let pieces = 0;
  for (const clip of doc.clips) {
    pieces += clip.rangeEdits?.length ?? 0;
    if (pieces > MAX_RANGE_PIECES) return RANGE_LIMIT.pieces;
    const list = clip.rangeEdits;
    if (!list) continue;
    if (list.length === 0) return 'has an empty list of adjustments.';
    if (list.length > MAX_RANGE_EDITS) return RANGE_LIMIT.clip;
    const kinds = rangeKindsFor(doc, clip);
    const seen = new Set<string>();
    for (const r of list) {
      if (seen.has(r.id)) return 'has the same adjustment twice.';
      seen.add(r.id);
      // A piece may reach past what the clip shows now (it returns with the footage), never before the file starts.
      if (!(Number.isInteger(r.from) && Number.isInteger(r.to)) || r.from < 0 || r.to > 100_000_000 || r.to <= r.from) return 'has an adjustment outside its footage.';
      if (!kinds.includes(r.edit)) return `has a ${r.edit === 'look' ? 'color' : r.edit} adjustment, which this kind of clip cannot take.`;
      if (r.edit === 'look' && !r.adjust) return 'has a color adjustment without color values.';
      if (r.edit === 'volume' && !(typeof r.volume === 'number' && r.volume >= 0 && r.volume <= 2)) return 'has a volume adjustment outside 0% to 200%.';
      if (r.edit === 'opacity' && !(typeof r.opacity === 'number' && r.opacity >= 0 && r.opacity <= 1)) return 'has an opacity adjustment outside 0% to 100%.';
      const first = byId.get(r.id);
      if (!first) {
        byId.set(r.id, r);
        if (byId.size > MAX_RANGE_IDS) return RANGE_LIMIT.ids;
      } else if (!sameRangeValue(first, r)) return 'has an adjustment that disagrees with the rest of the same adjustment on other clips.';
      const n = (clipsPerId.get(r.id) ?? 0) + 1;
      clipsPerId.set(r.id, n);
      if (n > MAX_CLIPS_PER_RANGE) return RANGE_LIMIT.clips;
    }
  }
  return null;
}

/** "0:04" or "0:04.5": a time as people read it on the ruler. */
export function shortTime(frame: number, fps: number): string {
  // In tenths of a second, rounded once, so 59.98 s reads 1:00 (never 0:60).
  const tenths = Math.round(framesToSeconds(Math.max(0, frame), fps) * 10);
  const m = Math.floor(tenths / 600);
  const t = tenths - m * 600;
  const ss = t % 10 === 0 ? String(t / 10).padStart(2, '0') : (t / 10).toFixed(1).padStart(4, '0');
  return `${m}:${ss}`;
}

/** "0:04–0:09": a timeline range in people's words (an en dash between the times). */
export function shortRange(start: number, end: number, fps: number): string {
  return `${shortTime(start, fps)}–${shortTime(end, fps)}`;
}

/**
 * Copies of clips (duplicate, paste, a layer copy) get edits of their own: every part-edit id
 * in the copies is replaced by a new one (the same new id wherever the old one was, so an edit
 * copied across several clips stays one edit among the copies).
 */
export function freshRangeIds<C extends { rangeEdits?: RangeEdit[] }>(clips: readonly C[], makeId: (prefix: string) => string): C[] {
  const ids = new Map<string, string>();
  return clips.map((c) => {
    if (!c.rangeEdits?.length) return c;
    return {
      ...c,
      rangeEdits: c.rangeEdits.map((r) => {
        let id = ids.get(r.id);
        if (!id) ids.set(r.id, (id = makeId('part')));
        return { ...r, id };
      }),
    };
  });
}

/**
 * A clip made by cutting another (a split's halves, a freeze frame's still and rest) keeps only the
 * part edits on its own footage: pieces it can never show are dropped, so they never count toward
 * the limits. (A trim keeps them: growing the clip back shows them again.)
 */
export function keepOwnRanges(doc: Pick<Doc, 'media' | 'tracks'>, clip: Clip): Clip {
  if (!clip.rangeEdits) return clip;
  const lo = clip.in;
  const hi = clip.hold ? clip.in + 1 : clip.out;
  const kept = clip.rangeEdits.filter((r) => r.to > lo && r.from < hi);
  if (kept.length === clip.rangeEdits.length) return fitRangeEdits(doc, clip);
  const next = { ...clip };
  if (kept.length) next.rangeEdits = kept;
  else delete next.rangeEdits;
  return fitRangeEdits(doc, next);
}
