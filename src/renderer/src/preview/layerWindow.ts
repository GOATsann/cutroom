/**
 * Which clips get a media element in the preview. One <video>, <audio> or <img>
 * per clip on the whole timeline made a project of 3,000 to 4,000 clips crash the page (every
 * element holds a decoder and its buffers). Only clips near the playhead need one: the clip under
 * it, the ones just before (for stepping back) and the next few seconds (cued before they start).
 * An element is kept while its clip stays within twice that distance, so playing back and forth
 * over a cut does not make and drop elements, and there are never more than `max`, nearest first.
 */

export interface Span {
  id: string;
  /** First timeline frame the clip shows (earlier during a crossfade into it). */
  from: number;
  /** Timeline frame after its last one. */
  to: number;
}

export interface WindowOptions {
  /** Seconds before the playhead (after it when playing backwards). */
  behindSec: number;
  /** Seconds after the playhead (before it when playing backwards). */
  aheadSec: number;
  /** An element already made is kept while its clip is within this many times the distance. */
  keepFactor: number;
  /** Elements at most. */
  max: number;
}

export const LAYER_WINDOW: WindowOptions = { behindSec: 3, aheadSec: 8, keepFactor: 2, max: 48 };

/** Frames between a clip and the playhead (0 when the clip is under it). */
function distance(s: Span, frame: number): number {
  if (frame < s.from) return s.from - frame;
  if (frame >= s.to) return frame - s.to + 1;
  return 0;
}

/** The clips that should have an element now. `current`: those that have one. `backwards`: playing in reverse. */
export function layerWindow(spans: readonly Span[], frame: number, fps: number, current: ReadonlySet<string>, backwards = false, o: WindowOptions = LAYER_WINDOW): Set<string> {
  const before = (backwards ? o.aheadSec : o.behindSec) * fps;
  const after = (backwards ? o.behindSec : o.aheadSec) * fps;
  const near = (s: Span, k: number) => s.to > frame - before * k && s.from <= frame + after * k;
  const picked = spans.filter((s) => near(s, 1) || (current.has(s.id) && near(s, o.keepFactor)));
  if (picked.length > o.max) picked.sort((a, b) => distance(a, frame) - distance(b, frame) || a.from - b.from).splice(o.max);
  return new Set(picked.map((s) => s.id));
}
