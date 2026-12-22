/** Filmstrip spacing rules shared by the page (which picks one) and the main process (which makes it). */

/** At most this many frames per file and spacing (a long file gets a wider spacing). */
export const MAX_THUMBS = 400;
/** Spacings, in seconds (powers of two, so few filmstrips are made). 0 means a still image (one frame). */
export const THUMB_INTERVALS = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512];

/**
 * The spacing for a file at a zoom: the widest one that still gives each
 * filmstrip tile (`secondsPerTile` long) its own frame, widened until the
 * whole file needs at most MAX_THUMBS frames.
 */
export function thumbInterval(secondsPerTile: number, durationSec: number): number {
  let i = 0;
  while (i < THUMB_INTERVALS.length - 1 && THUMB_INTERVALS[i + 1] <= secondsPerTile + 1e-9) i += 1;
  while (i < THUMB_INTERVALS.length - 1 && durationSec / THUMB_INTERVALS[i] > MAX_THUMBS) i += 1;
  return THUMB_INTERVALS[i];
}
