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

/** Marks that sit on the letter before them, selectors, joiners and other signs that are not drawn, and emoji skin tones. */
const NO_WIDTH = /[\p{M}\p{Cf}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{1F3FB}-\u{1F3FF}]/u;
const JOINER = '\u200d';
/** The two letters of a flag are drawn as one picture. */
const FLAG_LETTER = /[\u{1F1E6}-\u{1F1FF}]/u;

/**
 * A text's width in ems. Combining marks, variation selectors and joiners take no room (an accent
 * is on its letter), an emoji joined from several (a family, a flag) counts as one picture, not as
 * each of its parts.
 */
export function textEm(s: string): number {
  let n = 0;
  let joined = false;
  for (const ch of s) {
    if (ch === JOINER) {
      joined = true;
      continue;
    }
    if (NO_WIDTH.test(ch)) continue;
    // What a joiner ties to the picture before it is part of that picture.
    if (joined) {
      joined = false;
      continue;
    }
    n += FLAG_LETTER.test(ch) ? charEm(ch) / 2 : charEm(ch);
  }
  return n;
}
