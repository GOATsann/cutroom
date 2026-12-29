/**
 * How wide text is drawn, without a canvas (the agent side and the core have none): each
 * character's width is estimated from the font size (narrow, average and wide letters). The
 * estimate errs a little wide: what fits by it fits when drawn. Used by the safe-zone check (a text
 * clip's box) and by auto captions (lines that fit at the style's own size).
 */
import type { TextStyle } from './textStyle';

export const WEIGHT_FACTOR: Record<TextStyle['weight'], number> = { 400: 0.94, 600: 0.98, 700: 1, 800: 1.04 };

/** A character's width in ems (Inter-like sans serif, bold), erring wide. */
export function charEm(ch: string): number {
  if (ch === ' ') return 0.27;
  if ('iljI.,:;\'!|`'.includes(ch)) return 0.3;
  if ('ftr()[]{}"-/'.includes(ch)) return 0.42;
  if ('mwMW@%'.includes(ch)) return 0.9;
  if (/[A-Z0-9#$&?]/.test(ch)) return 0.7;
  if (/[a-z]/.test(ch)) return 0.58;
  // Other scripts, symbols and emoji: about a whole em.
  return (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 1.05 : 0.7;
}

export function textEm(s: string): number {
  let n = 0;
  for (const ch of s) n += charEm(ch);
  return n;
}
