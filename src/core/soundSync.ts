/**
 * Sync by audio: recordings of the same moment (two cameras, a phone and a microphone) are lined up
 * by what they heard. Pure: no files, no ffmpeg (the app decodes the sound and pushes the samples in).
 *
 * How it works: each recording is reduced to "how suddenly did it get louder" in five frequency
 * bands, 200 times a second. Two microphones in one room differ in level, tone and noise, but a
 * clap, a word or a door starts at the same moment in both. The two are slid past each other (a
 * cross-correlation) and the place where most sudden sounds agree is the time shift. A match counts
 * only when it stands clearly above every other place, so recordings of different moments are
 * refused instead of being put somewhere wrong.
 */

/** Sample rate the sound is decoded to for this. */
export const SYNC_RATE = 8000;
/** Longest stretch of one recording that is listened to. */
export const SYNC_MAX_SEC = 2 * 3600;
/** Feature frames a second, fine and coarse. */
const FINE = 200;
const HOP = SYNC_RATE / FINE;
const COARSE_STEP = 4;
const BAND_HZ = [300, 600, 1200, 2200, 3300] as const;
const BANDS = BAND_HZ.length;
/** The two recordings must share at least this much, in seconds. */
export const SYNC_MIN_OVERLAP = 3;
/** The best place must be this many times the usual level of chance agreement ... */
const MIN_STRENGTH = 8;
/** ... and this many times the second-best place (a song that repeats agrees in several places). */
const MIN_LEAD = 1.5;

/** What one recording sounded like, for matching. `bands`: per band, FINE values a second. */
export interface SoundPrint {
  frames: number;
  bands: Float32Array[];
}

/** Builds a SoundPrint while the samples stream in (mono, SYNC_RATE), so a long file is never held in memory. */
export class SoundPrinter {
  private readonly filters = BAND_HZ.map((hz) => {
    // A band-pass (RBJ, constant peak gain) one octave wide or so.
    const w = (2 * Math.PI * hz) / SYNC_RATE;
    const alpha = Math.sin(w) / (2 * 1.4);
    const a0 = 1 + alpha;
    return { b0: alpha / a0, b2: -alpha / a0, a1: (-2 * Math.cos(w)) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0, sum: 0 };
  });
  private readonly levels: number[][] = BAND_HZ.map(() => []);
  private count = 0;

  push(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i += 1) {
      const raw = samples[i];
      const x = Number.isFinite(raw) ? raw : 0;
      for (const f of this.filters) {
        const y = f.b0 * x + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
        f.x2 = f.x1;
        f.x1 = x;
        f.y2 = f.y1;
        f.y1 = y;
        f.sum += y * y;
      }
      this.count += 1;
      if (this.count === HOP) this.flush();
    }
  }

  private flush(): void {
    this.filters.forEach((f, b) => {
      // The floor keeps digital silence and very quiet hiss from making "sudden" sounds.
      this.levels[b].push(Math.log(f.sum / HOP + 1e-7));
      f.sum = 0;
    });
    this.count = 0;
  }

  finish(): SoundPrint {
    const frames = this.levels[0].length;
    const bands = this.levels.map((level) => {
      const rise = new Float32Array(frames);
      let mean = 0;
      for (let t = 0; t < frames; t += 1) {
        // Louder than the 40 ms before it: how much, capped so one bang does not decide everything.
        let before = 0;
        const from = Math.max(0, t - 8);
        for (let k = from; k < t; k += 1) before += level[k];
        const d = t > from ? level[t] - before / (t - from) : 0;
        rise[t] = Math.min(3, Math.max(0, d - 0.3));
        mean += rise[t];
      }
      mean /= Math.max(1, frames);
      for (let t = 0; t < frames; t += 1) rise[t] -= mean;
      return rise;
    });
    return { frames, bands };
  }
}

/** Where recording b starts on recording a's clock. */
export interface SoundMatch {
  /** Seconds: a sound at time t in b is at t + shift in a. */
  shift: number;
  /** How far the match stands above chance (MIN_STRENGTH is the least that counts). */
  strength: number;
  /** The match against the second-best place. */
  lead: number;
  /** True when it is clear enough to use. */
  sure: boolean;
}

/** In-place radix-2 FFT (n is a power of two). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = re[i];
      re[i] = re[j];
      re[j] = r;
      const m = im[i];
      im[i] = im[j];
      im[j] = m;
    }
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k += 1) {
    cos[k] = Math.cos((2 * Math.PI * k) / n);
    sin[k] = -Math.sin((2 * Math.PI * k) / n);
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let k = 0; k < half; k += 1) {
        const wr = cos[k * step];
        const wi = sin[k * step];
        const p = i + k;
        const q = p + half;
        const tr = re[q] * wr - im[q] * wi;
        const ti = re[q] * wi + im[q] * wr;
        re[q] = re[p] - tr;
        im[q] = im[p] - ti;
        re[p] += tr;
        im[p] += ti;
      }
    }
  }
}

function coarse(p: SoundPrint): Float32Array[] {
  const n = Math.floor(p.frames / COARSE_STEP);
  return p.bands.map((band) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) for (let k = 0; k < COARSE_STEP; k += 1) out[i] += band[i * COARSE_STEP + k];
    return out;
  });
}

/** Running sum of the squares of all bands: energy[i] is the energy before frame i. */
function energyOf(bands: Float32Array[]): Float64Array {
  const n = bands[0]?.length ?? 0;
  const e = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (const b of bands) s += b[i] * b[i];
    e[i + 1] = e[i] + s;
  }
  return e;
}

/** The agreement of b placed `lag` frames into a, on the frames they share: -1 to 1. */
function agreement(a: SoundPrint, b: SoundPrint, lag: number): number {
  const from = Math.max(0, lag);
  const to = Math.min(a.frames, b.frames + lag);
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let k = 0; k < BANDS; k += 1) {
    const x = a.bands[k];
    const y = b.bands[k];
    for (let i = from; i < to; i += 1) {
      const u = x[i];
      const v = y[i - lag];
      ab += u * v;
      aa += u * u;
      bb += v * v;
    }
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/** Find where b sits on a's clock, or null when one of them is too short or silent. */
export function matchSound(a: SoundPrint, b: SoundPrint): SoundMatch | null {
  const ca = coarse(a);
  const cb = coarse(b);
  const na = ca[0].length;
  const nb = cb[0].length;
  const rate = FINE / COARSE_STEP;
  const least = Math.round(SYNC_MIN_OVERLAP * rate);
  if (na < least || nb < least) return null;
  const ea = energyOf(ca);
  const eb = energyOf(cb);
  if (!(ea[na] > 0) || !(eb[nb] > 0)) return null;

  let n = 1;
  while (n < na + nb) n *= 2;
  // Correlation of all bands together: the sum of A * conj(B). a and b go through one FFT as the real and imaginary part.
  const sumRe = new Float64Array(n);
  const sumIm = new Float64Array(n);
  for (let k = 0; k < BANDS; k += 1) {
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    re.set(ca[k]);
    im.set(cb[k]);
    fft(re, im);
    for (let i = 0; i < n; i += 1) {
      const j = (n - i) % n;
      const ar = (re[i] + re[j]) / 2;
      const ai = (im[i] - im[j]) / 2;
      const br = (im[i] + im[j]) / 2;
      const bi = (re[j] - re[i]) / 2;
      sumRe[i] += ar * br + ai * bi;
      sumIm[i] += ai * br - ar * bi;
    }
  }
  // Inverse through the forward transform of the conjugate (the result is real).
  for (let i = 0; i < n; i += 1) sumIm[i] = -sumIm[i];
  fft(sumRe, sumIm);

  // Each place's agreement on what the two share there, against chance (which falls with the square root of the shared length).
  const first = -(nb - least);
  const last = na - least;
  const z = new Float64Array(last - first + 1);
  for (let lag = first; lag <= last; lag += 1) {
    const from = Math.max(0, lag);
    const to = Math.min(na, nb + lag);
    const e = (ea[to] - ea[from]) * (eb[to - lag] - eb[from - lag]);
    z[lag - first] = e > 0 ? ((sumRe[(lag + n) % n] / n) / Math.sqrt(e)) * Math.sqrt(to - from) : 0;
  }
  let best = 0;
  for (let i = 1; i < z.length; i += 1) if (z[i] > z[best]) best = i;
  const sorted = Float64Array.from(z, Math.abs).sort();
  const usual = Math.max(1e-9, sorted[Math.floor(sorted.length / 2)] / 0.6745);
  const near = Math.round(0.3 * rate);
  let second = 0;
  for (let i = 0; i < z.length; i += 1) if (Math.abs(i - best) > near && z[i] > second) second = z[i];

  // To a few milliseconds: the fine features around the coarse place, and a parabola through the top three.
  const guess = (best + first) * COARSE_STEP;
  let lag = guess;
  let top = -Infinity;
  const at = new Map<number, number>();
  const read = (l: number) => {
    let v = at.get(l);
    if (v === undefined) at.set(l, (v = agreement(a, b, l)));
    return v;
  };
  for (let l = guess - 2 * COARSE_STEP; l <= guess + 2 * COARSE_STEP; l += 1) {
    const v = read(l);
    if (v > top) {
      top = v;
      lag = l;
    }
  }
  const l0 = read(lag - 1);
  const l2 = read(lag + 1);
  const bend = l0 - 2 * top + l2;
  const part = bend < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l0 - l2)) / bend)) : 0;
  const strength = z[best] / usual;
  const lead = second > 0 ? z[best] / second : Infinity;
  return { shift: (lag + part) / FINE, strength, lead, sure: strength >= MIN_STRENGTH && lead >= MIN_LEAD };
}

/**
 * Line several recordings up with the first one: where each starts on its clock, in seconds (null:
 * no clear match). One that does not match the first is tried against those already placed, so a
 * chain works too (the phone overlaps the camera, the camera overlaps the microphone). `pause` is
 * awaited between matches, so the app stays responsive.
 */
export async function lineUpSounds(prints: readonly (SoundPrint | null)[], pause: () => Promise<void> = async () => undefined): Promise<(number | null)[]> {
  const at: (number | null)[] = prints.map((p, i) => (i === 0 && p ? 0 : null));
  if (!prints[0]) return at;
  let placed = [0];
  while (placed.length) {
    const next: number[] = [];
    for (let i = 1; i < prints.length; i += 1) {
      const p = prints[i];
      if (at[i] !== null || !p) continue;
      let best: { shift: number; strength: number } | null = null;
      for (const j of placed) {
        const m = matchSound(prints[j]!, p);
        await pause();
        if (m?.sure && (!best || m.strength > best.strength)) best = { shift: at[j]! + m.shift, strength: m.strength };
      }
      if (best) {
        at[i] = best.shift;
        next.push(i);
      }
    }
    placed = next;
  }
  return at;
}
