import { LIMITS } from '../../core';

/**
 * The project's shape and frame rate in words people know:
 * the titlebar's chip and the Project popover both use these.
 */

/** Shapes called by their usual names (21:9 has a wider family of its own, below). */
export const NAMED_RATIOS = [
  [16, 9],
  [9, 16],
  [1, 1],
  [4, 5],
  [4, 3],
  [3, 4],
] as const;

/** A size this close to a named shape (as a share of the ratio) is called by that name. */
const NAMED_TOLERANCE = 0.01;
/** Ultrawide: long side ÷ short side in this range is "21:9" (2560×1080, 3440×1440, 3840×1600). */
const ULTRAWIDE = [2.3, 2.42] as const;
/** Longer than this, a shape always reads against 9 (9:18, 9:19.5, 9:20), so one family has one name. */
const LONG_SHAPE = 1.9;
/** Below that, an exact ratio with both terms at most this is simple enough to show as it is ("3:2", "8:5"). */
const SIMPLE_MAX = 20;

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** "19.5", "20": at most one decimal, none when it is whole. */
const short = (v: number) => String(Math.round(v * 10) / 10);

/** The short side as 9 and the long side to the nearest 0.5, the long side first when it is wide. */
function againstNine(width: number, height: number): string {
  const long = Math.round(Math.max(width / height, height / width) * 9 * 2) / 2;
  return width < height ? `9:${short(long)}` : `${short(long)}:9`;
}

/**
 * The shape of a width × height, resolved for any size, one name per family:
 * - a common shape by its name (16:9, 9:16, 1:1, 4:5, 4:3, 3:4), also when the pixels are a hair
 *   off (1366×768 is 16:9), and every ultrawide as 21:9 (9:21 standing);
 * - a shape longer than 1.9:1 against 9, to the nearest 0.5 (1080×2340 and 1170×2532 are both
 *   9:19.5, 1080×2160 is 9:18);
 * - else the exact ratio when it is simple (3:2, 8:5, 5:4);
 * - else against 9 again (2048×1080 is 17:9).
 * Anything but two finite, positive sides gives ''.
 */
export function aspectRatioLabel(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || !(width > 0) || !(height > 0)) return '';
  const r = width / height;
  for (const [w, h] of NAMED_RATIOS) if (Math.abs(r / (w / h) - 1) <= NAMED_TOLERANCE) return `${w}:${h}`;
  const long = Math.max(r, 1 / r);
  if (long >= ULTRAWIDE[0] && long <= ULTRAWIDE[1]) return width > height ? '21:9' : '9:21';
  if (long > LONG_SHAPE) return againstNine(width, height);
  const W = Math.round(width);
  const H = Math.round(height);
  const g = gcd(W, H) || 1;
  if (W / g <= SIMPLE_MAX && H / g <= SIMPLE_MAX) return `${W / g}:${H / g}`;
  return againstNine(width, height);
}

/** "59.94 fps", "30 fps". */
export const fpsText = (fps: number) => `${Number(fps.toFixed(3))} fps`;

/** "9:19.5 · 1320×2868 · 59.94 fps": always the shape, the size and the frame rate. */
export function formatLabel(s: { width: number; height: number; fps: number }): string {
  return `${aspectRatioLabel(s.width, s.height)} · ${s.width}×${s.height} · ${fpsText(s.fps)}`;
}

/** The usual frame rates, always offered in the Project popover. */
export const FRAME_RATES = [24, 25, 30, 50, 60] as const;

/** Two rates are the same (59.94 and 60000/1001 too). */
export const sameFps = (a: number, b: number) => Math.abs(a - b) < 0.0005;

/** "59.94", "23.976", "30". */
export const rateText = (fps: number) => String(Number(fps.toFixed(3)));

export interface RateChoice {
  fps: number;
  label: string;
  /** The first video's rate, offered because it is not one of the usual ones. */
  firstVideo: boolean;
  /** The project's rate now (exactly one choice is on). */
  on: boolean;
}

/**
 * The frame rate buttons: the usual rates; the first video's rate when it is not one of them; and
 * the project's own rate when it is neither (29.97 shows as its own button, so the rate in use is
 * always one that is on). Lowest first.
 */
export function frameRateChoices(current: number, firstVideo: number | null): RateChoice[] {
  const out: RateChoice[] = FRAME_RATES.map((fps) => ({ fps, label: String(fps), firstVideo: false, on: false }));
  // One button per rate as people read it: rates that round to the same label are one rate.
  const add = (fps: number, first: boolean) => {
    if (!out.some((c) => sameFps(c.fps, fps) || c.label === rateText(fps))) out.push({ fps, label: rateText(fps), firstVideo: first, on: false });
  };
  if (firstVideo !== null) add(firstVideo, true);
  add(current, false);
  const now = rateText(current);
  return out.map((c) => ({ ...c, on: c.label === now })).sort((a, b) => a.fps - b.fps);
}

/** A size the project can take: even, and inside the limits. */
export const evenSize = (v: number) => Math.max(LIMITS.minSize, Math.min(LIMITS.maxProjectSize, Math.round(v / 2) * 2));

/** The pictures "Match a clip" offers: only those whose size is not the project's now. */
export function matchSources<T extends { width: number; height: number }>(sources: readonly T[], s: { width: number; height: number }): T[] {
  return sources.filter((m) => evenSize(m.width) !== s.width || evenSize(m.height) !== s.height);
}
