import { SRGB_PRIMARIES, primariesMatrix, type Primaries } from '../core/hdr';

/**
 * The screen's colours and a clip's look.
 *
 * Without a forced colour profile the window draws in the screen's own colours, and Chromium applies
 * a clip's colour filter to the picture after it has been converted to them. On a wide-gamut screen
 * (Display P3 on every recent Mac) the look would then work on other numbers than the export's
 * (which are sRGB / BT.709), and a saturating filter would look stronger in the preview than in the
 * file: 19 of 255 on the Vivid filter, measured. So the look is wrapped: the screen's colours to
 * sRGB, the look, and back. The two conversions are plain colour matrices in linear light, worked
 * out from the screen's primaries as the system names them.
 */
const KNOWN: Record<string, Primaries> = {
  P3: { r: [0.68, 0.32], g: [0.265, 0.69], b: [0.15, 0.06] },
  SMPTEST432_1: { r: [0.68, 0.32], g: [0.265, 0.69], b: [0.15, 0.06] },
  ADOBE_RGB: { r: [0.64, 0.33], g: [0.21, 0.71], b: [0.15, 0.06] },
  BT2020: { r: [0.708, 0.292], g: [0.17, 0.797], b: [0.131, 0.046] },
};

export interface DisplayGamut {
  /** Linear RGB in the screen's primaries to linear sRGB (row-major 3 x 3). */
  toSrgb: number[];
  /** And back. */
  fromSrgb: number[];
}

/**
 * The conversions for a screen, from its colour space as Electron describes it
 * ("{primaries:P3, transfer:SRGB, ...}"). Null for an sRGB screen and for one whose primaries have
 * no name here (the look is then applied to the picture as drawn, as on an sRGB screen).
 */
export function displayGamut(colorSpace: string | null | undefined): DisplayGamut | null {
  const name = /primaries:\s*([A-Za-z0-9_]+)/.exec(colorSpace ?? '')?.[1]?.toUpperCase();
  const p = name ? KNOWN[name] : undefined;
  if (!p) return null;
  return { toSrgb: primariesMatrix(p, SRGB_PRIMARIES), fromSrgb: primariesMatrix(SRGB_PRIMARIES, p) };
}
