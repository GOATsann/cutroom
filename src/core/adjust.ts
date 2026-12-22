/**
 * Colour adjustments for a clip, as one colour matrix the preview and the
 * export both apply (to the picture's signal, values 0 to 1): out = M * in + offset.
 */

export interface ClipAdjust {
  /** Brightness in stops: -2 to 2 (0 as shot). */
  exposure: number;
  /** 0 (flat grey) to 2; 1 as shot. */
  contrast: number;
  /** 0 (black and white) to 2; 1 as shot. */
  saturation: number;
  /** -1 (cooler, blue) to 1 (warmer, orange); 0 as shot. */
  temperature: number;
}

export const NEUTRAL_ADJUST: ClipAdjust = { exposure: 0, contrast: 1, saturation: 1, temperature: 0 };
export const ADJUST_LIMITS = { exposure: [-2, 2], contrast: [0, 2], saturation: [0, 2], temperature: [-1, 1] } as const;

/** Named filters: presets over the same four adjust values (so an agent can set either). */
export const FILTER_PRESETS: Record<string, ClipAdjust> = {
  vivid: { exposure: 0, contrast: 1.1, saturation: 1.35, temperature: 0 },
  mono: { exposure: 0, contrast: 1.1, saturation: 0, temperature: 0 },
  warm: { exposure: 0.05, contrast: 1, saturation: 1.05, temperature: 0.35 },
  cool: { exposure: 0, contrast: 1, saturation: 0.95, temperature: -0.35 },
  faded: { exposure: 0.15, contrast: 0.85, saturation: 0.8, temperature: 0.05 },
  punch: { exposure: 0, contrast: 1.25, saturation: 1.15, temperature: 0 },
};

/** Luminance weights (Rec. 709), used for saturation. */
const LUMA = [0.2126, 0.7152, 0.0722];
/** How strongly temperature scales red and blue at its ends. */
const TEMPERATURE_GAIN = 0.15;

/**
 * The adjustment as a 3x3 matrix (row-major) and an offset, applied as
 * out = M * in + offset. Order: exposure, contrast, saturation, temperature.
 */
export function adjustMatrix(a: ClipAdjust): { m: number[]; offset: number[] } {
  const g = 2 ** a.exposure;
  const c = a.contrast;
  // Exposure then contrast: c * (g * x) + 0.5 * (1 - c).
  let m = [c * g, 0, 0, 0, c * g, 0, 0, 0, c * g];
  let o = [0.5 * (1 - c), 0.5 * (1 - c), 0.5 * (1 - c)];
  // Saturation: mix each channel with luminance.
  const s = a.saturation;
  const sat = [0, 1, 2].flatMap((row) => [0, 1, 2].map((col) => (1 - s) * LUMA[col] + (row === col ? s : 0)));
  m = mul(sat, m);
  o = apply(sat, o);
  // Temperature: warmer lifts red and lowers blue.
  const t = [1 + TEMPERATURE_GAIN * a.temperature, 1, 1 - TEMPERATURE_GAIN * a.temperature];
  m = m.map((v, i) => v * t[Math.floor(i / 3)]);
  o = o.map((v, i) => v * t[i]);
  return { m, offset: o };
}

function mul(a: number[], b: number[]): number[] {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r += 1) for (let c = 0; c < 3; c += 1) for (let k = 0; k < 3; k += 1) out[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return out;
}
function apply(m: number[], v: number[]): number[] {
  return [0, 1, 2].map((r) => m[r * 3] * v[0] + m[r * 3 + 1] * v[1] + m[r * 3 + 2] * v[2]);
}

/** True when the adjustment changes nothing. */
export function isNeutral(a: ClipAdjust | undefined): boolean {
  return !a || (a.exposure === 0 && a.contrast === 1 && a.saturation === 1 && a.temperature === 0);
}
