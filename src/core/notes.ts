import { clipEnd, toClipTime, toTimelineTime } from './time';
import type { Clip, Comment, Doc } from './types';

/**
 * Where notes (comments and markers) sit.
 *
 * A note on one moment, or a range inside one clip, sits on that clip's footage (`clipId`, `at`,
 * `end` in source frames) so it moves, trims and splits with the clip, as comments always have.
 * A range that crosses clips keeps the range the person picked: its START sits on the clip under the
 * start and its END on the clip under the end (`endClipId`), each in that clip's own footage, so
 * edits that move or trim either clip carry that end along. An end over empty timeline, or one whose
 * clip was deleted, sits on the timeline itself (an empty clip id; the frame is a timeline frame).
 */

type ClipLookup = (id: string) => Clip | undefined;

function lookup(clips: readonly Clip[] | ReadonlyMap<string, Clip>): ClipLookup {
  if (clips instanceof Map) return (id) => clips.get(id);
  const list = clips as readonly Clip[];
  let map: Map<string, Clip> | null = null;
  return (id) => (map ??= new Map(list.map((c) => [c.id, c]))).get(id);
}

/** Does this note's range cross clips (or sit on the timeline itself)? Older notes never do. */
export function spansClips(c: Pick<Comment, 'clipId' | 'endClipId'>): boolean {
  return c.endClipId !== undefined || c.clipId === '';
}

/** The clips a note sits on (one or two; none for a note on the timeline itself). */
export function noteClipIds(c: Pick<Comment, 'clipId' | 'endClipId'>): string[] {
  return [...new Set([c.clipId, c.endClipId ?? ''].filter((id) => id !== ''))];
}

/** The frame a clip-time frame first shows on the timeline. */
function startOn(clip: Clip, at: number): number {
  return Math.round(toTimelineTime(clip, at));
}

/**
 * Where a range that ends on this clip ends on the timeline (exclusive): `end - 1` is the footage
 * frame the range's last timeline frame shows, so the range runs to the last frame showing it.
 */
function endOn(clip: Clip, end: number): number {
  const s = end - 1;
  if (clip.hold) return clipEnd(clip);
  const next = clip.reverse ? s - 1 : s + 1;
  if (next < clip.in || next >= clip.out) return clipEnd(clip);
  return Math.min(clipEnd(clip), Math.max(startOn(clip, s) + 1, startOn(clip, next)));
}

/** A note's place on its timeline now, in timeline frames. */
export interface NotePlace {
  /** First frame. */
  start: number;
  /** End of a range (exclusive); left out for a note on one moment. */
  end?: number;
  /** Its end now comes before its start (the clips it spans were reordered): shown from the earlier end. */
  flipped?: boolean;
}

/**
 * Where a note is on the timeline now. Null when the clip it sits on is not among `clips` (another
 * timeline's note, or a clip gone this moment).
 */
export function notePlace(clips: readonly Clip[] | ReadonlyMap<string, Clip>, c: Comment): NotePlace | null {
  const find = lookup(clips);
  const clip = c.clipId === '' ? undefined : find(c.clipId);
  if (c.clipId !== '' && !clip) return null;
  const a = clip ? startOn(clip, c.at) : c.at;
  if (c.end === undefined) return { start: a };
  if (c.endClipId === undefined) {
    if (!clip) return { start: a, end: Math.max(a + 1, c.end) };
    // One clip (as always). A reversed clip shows its footage backwards: the range runs the other way.
    const b = startOn(clip, Math.min(c.end, clip.out) - 1);
    return { start: Math.min(a, b), end: Math.max(a, b) + 1 };
  }
  let b: number;
  if (c.endClipId === '') b = c.end;
  else {
    const endClip = find(c.endClipId);
    if (!endClip) return { start: a };
    b = endOn(endClip, c.end);
  }
  if (b > a) return { start: a, end: b };
  // Reordered: from the earlier end to the later one.
  return { start: b - 1, end: a + 1, flipped: true };
}

/** A note's timeline frame (its start), or null when its clip is not among `clips`. */
export function noteFrame(clips: readonly Clip[] | ReadonlyMap<string, Clip>, c: Comment): number | null {
  return notePlace(clips, c)?.start ?? null;
}

/** The clips under a timeline frame, top track first. */
function clipsUnder(doc: Pick<Doc, 'tracks' | 'clips'>, frame: number): Clip[] {
  return doc.tracks.flatMap((t) => doc.clips.filter((c) => c.trackId === t.id && frame >= c.start && frame < clipEnd(c)));
}

/** The clip a note at this frame goes on: the one asked for, else the top picture clip there, else the top clip. */
function pickClip(doc: Pick<Doc, 'tracks' | 'clips' | 'media'>, frame: number, prefer: readonly (string | null | undefined)[], preferTrack?: string): Clip | undefined {
  const under = clipsUnder(doc, frame);
  if (!under.length) return undefined;
  const picture = (c: Clip) => {
    const m = c.mediaId ? doc.media.find((x) => x.id === c.mediaId) : undefined;
    return Boolean(m && m.kind !== 'audio');
  };
  for (const id of prefer) {
    const hit = id != null ? under.find((c) => c.id === id) : undefined;
    if (hit) return hit;
  }
  return (preferTrack !== undefined ? under.find((c) => c.trackId === preferTrack) : undefined) ?? under.find(picture) ?? under[0];
}

/** A frame of a clip in its footage, kept inside the footage (a reversed or sped-up clip too). */
function footageAt(clip: Clip, frame: number): number {
  return Math.min(Math.max(Math.round(toClipTime(clip, frame)), clip.in), clip.out - 1);
}

/**
 * Where a note (a marker added with M, or a comment) goes at a timeline frame: the clip there that
 * you selected, else the top picture clip there, else the top clip. Null when no clip is at that frame.
 */
export function noteSpot(doc: Pick<Doc, 'tracks' | 'clips' | 'media'>, frame: number, preferClipId?: string | null): { clipId: string; at: number } | null {
  const pick = pickClip(doc, frame, [preferClipId]);
  return pick ? { clipId: pick.id, at: footageAt(pick, frame) } : null;
}

/** Where a range note sits: the fields of a Comment. */
export interface NoteAnchor {
  clipId: string;
  at: number;
  end: number;
  endClipId?: string;
}

/**
 * Where a range note over timeline frames [from, to) goes. Inside one clip: on that clip,
 * as always. Across clips: its start on the clip under the start (the one asked for if it is there)
 * and its end on the clip under its last frame (on the start clip's track when there is one there),
 * each in its own footage. An end over empty timeline sits on the timeline itself.
 */
export function noteRange(doc: Pick<Doc, 'tracks' | 'clips' | 'media'>, from: number, to: number, preferClipId?: string | null): NoteAnchor {
  const a = Math.max(0, Math.round(Math.min(from, to)));
  const b = Math.max(a + 1, Math.round(Math.max(from, to)));
  const first = pickClip(doc, a, [preferClipId]);
  if (first && b <= clipEnd(first)) {
    // In source frames. A reversed clip runs its source backwards, so take the lower end as the start.
    const s1 = footageAt(first, a);
    const s2 = footageAt(first, b - 1);
    const at = Math.min(s1, s2);
    return { clipId: first.id, at, end: Math.max(s1, s2) + 1 };
  }
  const last = pickClip(doc, b - 1, [preferClipId], first?.trackId);
  if (!first && !last) return { clipId: '', at: a, end: b };
  return {
    clipId: first ? first.id : '',
    at: first ? footageAt(first, a) : a,
    endClipId: last ? last.id : '',
    end: last ? footageAt(last, b - 1) + 1 : b,
  };
}

/**
 * The note with the ends on clips that are going (`gone`) moved to the timeline frames they had
 * (`find` looks clips up as they were), marked `loose`. Null when every clip it sits on is going (it
 * leaves the timeline, as before). An older note on one clip is never loosened: it goes with its clip.
 * An end whose clip can't be found is left as it is (unless `force`: then it takes the other end's frame).
 */
export function looseNote(c: Comment, gone: (id: string) => boolean, find: ClipLookup, force = false): Comment | null {
  const ids = noteClipIds(c);
  if (!ids.some(gone)) return c;
  if (!spansClips(c) || ids.every(gone)) return null;
  const clip = c.clipId === '' ? undefined : find(c.clipId);
  const endClip = c.endClipId ? find(c.endClipId) : undefined;
  const startFrame = c.clipId === '' ? c.at : clip ? startOn(clip, c.at) : undefined;
  const endFrame = c.end === undefined ? undefined : c.endClipId === '' ? c.end : endClip ? endOn(endClip, c.end) : undefined;
  const next: Comment = { ...c };
  if (c.clipId !== '' && gone(c.clipId)) {
    const f = startFrame ?? (force && endFrame !== undefined ? endFrame - 1 : undefined);
    if (f === undefined) return c;
    next.clipId = '';
    next.at = Math.max(0, f);
  }
  if (c.endClipId && gone(c.endClipId)) {
    const f = endFrame ?? (force && startFrame !== undefined ? startFrame + 1 : undefined);
    if (f === undefined) return next.clipId === c.clipId ? c : next;
    next.endClipId = '';
    next.end = Math.max(1, f);
  }
  // Both ends on the timeline now: a plain timeline range (in order).
  if (next.clipId === '' && next.endClipId === '') {
    delete next.endClipId;
    if (next.end !== undefined && next.end <= next.at) [next.at, next.end] = [Math.max(0, next.end - 1), next.at + 1];
  }
  next.loose = true;
  return next;
}

/**
 * The note after a clip it sits on got new footage bounds (a trim, a slip, a new animation length):
 * a range that crosses clips keeps each end inside its clip (an end whose footage was cut away
 * follows the clip's new edge). Only for notes that cross clips; others are the caller's.
 */
export function clampSpanning(c: Comment, clip: Clip): Comment {
  if (!spansClips(c)) return c;
  let next = c;
  if (c.clipId === clip.id) {
    const at = Math.min(Math.max(c.at, clip.in), clip.out - 1);
    if (at !== c.at) next = { ...next, at };
  }
  if (c.endClipId === clip.id && c.end !== undefined) {
    const end = Math.min(Math.max(c.end, clip.in + 1), clip.out);
    if (end !== c.end) next = { ...next, end };
  }
  return next;
}

/**
 * The note after `clip` was split into `left` (keeps its id) and `right`: each end goes to the half
 * whose footage holds it (a held frame keeps them on the left). A range on one clip that the cut
 * crosses now crosses the two halves (a reversed clip's range is cut to its half, as before).
 */
export function splitNote(c: Comment, clip: Clip, left: Clip, right: Clip): Comment {
  const half = (src: number) => (!clip.hold && src >= right.in && src < right.out ? right : left);
  if (spansClips(c)) {
    let next = c;
    if (c.clipId === clip.id) next = { ...next, clipId: half(c.at).id };
    if (c.endClipId === clip.id && c.end !== undefined) next = { ...next, endClipId: half(c.end - 1).id };
    return next;
  }
  if (c.clipId !== clip.id) return c;
  const h = half(c.at);
  if (c.end === undefined) return h.id === c.clipId ? c : { ...c, clipId: h.id };
  const eh = half(c.end - 1);
  if (eh.id !== h.id && !clip.reverse) return { ...c, clipId: h.id, endClipId: eh.id };
  const end = c.end > h.out ? h.out : c.end;
  return { ...c, clipId: h.id, end };
}

/** The note with every anchor on clip `from` moved to clip `to` (the same footage under a new id). */
export function renameNoteClip(c: Comment, from: string, to: string): Comment {
  if (c.clipId !== from && c.endClipId !== from) return c;
  return { ...c, ...(c.clipId === from ? { clipId: to } : {}), ...(c.endClipId === from ? { endClipId: to } : {}) };
}

/** A new marker's name: "Marker 3" (the first number no marker has). */
export function nextMarkerName(doc: Doc, name: (n: number) => string = (n) => `Marker ${n}`): string {
  const taken = new Set(doc.comments.filter((c) => c.kind === 'marker').map((c) => c.text));
  let n = doc.comments.filter((c) => c.kind === 'marker').length + 1;
  while (taken.has(name(n))) n += 1;
  return name(n);
}
