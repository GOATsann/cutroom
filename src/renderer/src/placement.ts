import { clipEnd, type Clip } from '../../core';

/**
 * The start frame nearest to `desired` where a clip of `length` frames fits on
 * a track without overlapping `clips` (the clips already on that track).
 * Ties go to the later spot, so a new clip lands after the playhead rather
 * than before it.
 */
export function nearestFreeStart(clips: readonly Clip[], desired: number, length: number): number {
  const fits = (s: number) => s >= 0 && clips.every((c) => s + length <= c.start || s >= clipEnd(c));
  const want = Math.max(0, Math.round(desired));
  if (fits(want)) return want;
  const candidates = [0];
  for (const c of clips) candidates.push(clipEnd(c), c.start - length);
  let best: number | null = null;
  for (const s of candidates) {
    if (!fits(s)) continue;
    const d = Math.abs(s - want);
    const bd = best === null ? Infinity : Math.abs(best - want);
    if (d < bd || (d === bd && s > (best ?? -1))) best = s;
  }
  return best ?? clips.reduce((end, c) => Math.max(end, clipEnd(c)), 0);
}

/** Where a clip dropped on an occupied spot goes, and what moves to make room. */
export interface RippleInsert {
  /** The new clip's start: right after the clip it was dropped on. */
  start: number;
  /** The clip it goes after. */
  after: Clip;
  /** Later clips on the track, moved right together by just enough to make room (none when a gap after `after` is long enough). */
  moves: { clipId: string; trackId: string; start: number }[];
}

/**
 * A drop of `length` frames at `start` on a track with `clips`. Null when the spot is free (the
 * clip goes exactly where it was dropped). Otherwise the clip goes right AFTER the first clip it
 * overlaps, and every later clip on the track moves right by the same amount, so their gaps and
 * order stay as they were (a ripple insert). Nothing before the new clip moves.
 */
export function rippleInsert(clips: readonly Clip[], start: number, length: number): RippleInsert | null {
  const hit = clips.filter((c) => start < clipEnd(c) && c.start < start + length).sort((a, b) => a.start - b.start)[0];
  if (!hit) return null;
  const at = clipEnd(hit);
  const later = clips.filter((c) => c.id !== hit.id && c.start >= at).sort((a, b) => a.start - b.start);
  const shift = later.length ? Math.max(0, at + length - later[0].start) : 0;
  return { start: at, after: hit, moves: shift ? later.map((c) => ({ clipId: c.id, trackId: c.trackId, start: c.start + shift })) : [] };
}
