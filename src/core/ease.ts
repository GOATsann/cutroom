/**
 * Easing curves, shared by keyframes and speed curves: the shape of a move
 * from one point to the next. Ease in starts slowly, ease out ends slowly. Cubic curves; the export
 * uses the same numbers.
 */

export const EASES = ['linear', 'in', 'out', 'inOut'] as const;
export type Ease = (typeof EASES)[number];
export const DEFAULT_EASE: Ease = 'inOut';

/** The share of the move done at u (0 to 1) for an easing. */
export function easeValue(e: Ease | undefined, u: number): number {
  if (!(u > 0)) return 0;
  if (u >= 1) return 1;
  switch (e ?? DEFAULT_EASE) {
    case 'linear':
      return u;
    case 'in':
      return u * u * u;
    case 'out': {
      const v = 1 - u;
      return 1 - v * v * v;
    }
    default: {
      if (u < 0.5) return 4 * u * u * u;
      const v = -2 * u + 2;
      return 1 - (v * v * v) / 2;
    }
  }
}

/** The area under each easing from 0 to 1. */
const EASE_AREA: Record<Ease, number> = { linear: 0.5, in: 0.25, out: 0.75, inOut: 0.5 };

/**
 * The integral of easeValue from 0 to w (0 to 1), in closed form: how much of a value that eases
 * from 0 to 1 has built up by w. Speed curves use it to turn a speed into a distance (source frames
 * played) exactly, with no numeric steps.
 */
export function easeIntegral(e: Ease | undefined, w: number): number {
  if (!(w > 0)) return 0;
  if (w >= 1) return EASE_AREA[e ?? DEFAULT_EASE] + (w - 1);
  switch (e ?? DEFAULT_EASE) {
    case 'linear':
      return (w * w) / 2;
    case 'in':
      return (w * w * w * w) / 4;
    case 'out': {
      const v = 1 - w;
      return w - (1 - v * v * v * v) / 4;
    }
    default: {
      if (w < 0.5) return w * w * w * w;
      const v = 1 - w;
      return w - 0.5 + v * v * v * v;
    }
  }
}
