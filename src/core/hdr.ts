/**
 * HDR footage: which files are HDR, the HLG and PQ transfer functions, and SDR and PQ into HLG for
 * HDR exports (at the end of this file).
 *
 * Phone cameras record HDR by default (HEVC, BT.2020, HLG or PQ; iPhones add Dolby Vision 8.4
 * metadata on an HLG picture). The timeline works in SDR. Every SDR picture of an HDR file (the
 * preview's copy, filmstrips and poster frames, an SDR export, the pictures render_preview returns)
 * is made by one tone map: libplacebo's, the library mpv and VLC draw with, run by Cutroom's own
 * ffmpeg (src/main/tonemap.ts). There is no tone-map maths of Cutroom's own any more: the earlier
 * recipe (1D LUTs, a colour matrix and ffmpeg's tonemap filter) looked flat next
 * to QuickTime, with lifted blacks, and is gone.
 */

export type HdrTransfer = 'hlg' | 'pq';

export interface ToneMapSpec {
  transfer: HdrTransfer;
  /** Brightest light in the source, in units of 100 nits (10 = 1000 nits, the default for both). */
  peak: number;
}

/** Version of the HDR export's LUT files (part of their names). */
export const HDR_LUT_VERSION = 2;
/** Points in the 1D LUTs (lut1d's most): interpolated, they are within 0.05/255 of the exact curves (unit test). */
export const LUT_SIZE = 65536;
/** Peak when the file says nothing: 1000 nits. */
export const DEFAULT_PEAK = 10;

// ---- transfer functions ----

const PQ = { m1: 2610 / 16384, m2: (2523 / 4096) * 128, c1: 3424 / 4096, c2: (2413 / 4096) * 32, c3: (2392 / 4096) * 32 };
/** PQ signal (0..1) to light in units of 100 nits (0..100). */
export function pqToLinear(e: number): number {
  const x = Math.max(0, e) ** (1 / PQ.m2);
  return 100 * (Math.max(x - PQ.c1, 0) / (PQ.c2 - PQ.c3 * x)) ** (1 / PQ.m1);
}
/** Light in units of 100 nits to a PQ signal (for making test footage). */
export function linearToPq(l: number): number {
  const y = Math.max(0, l / 100) ** PQ.m1;
  return ((PQ.c1 + PQ.c2 * y) / (1 + PQ.c3 * y)) ** PQ.m2;
}

const HLG = { a: 0.17883277, b: 0.28466892, c: 0.55991073 };
/** HLG signal (0..1) to scene light (0..1): the inverse OETF of BT.2100. */
export function hlgToScene(e: number): number {
  const x = Math.max(0, e);
  return x <= 0.5 ? (x * x) / 3 : (Math.exp((x - HLG.c) / HLG.a) + HLG.b) / 12;
}
/** Scene light (0..1) to an HLG signal (for making test footage). */
export function sceneToHlg(l: number): number {
  const x = Math.max(0, l);
  return x <= 1 / 12 ? Math.sqrt(3 * x) : HLG.a * Math.log(12 * x - HLG.b) + HLG.c;
}

/**
 * HLG R'G'B' (BT.2020) to display light in units of 100 nits on a 1000-nit display: the inverse
 * OETF, then system gamma 1.2 on each channel. (zimg, behind ffmpeg's zscale, applies the OOTF per
 * channel rather than on luminance as BT.2100 writes it; measured against its output. Per channel
 * keeps neutrals identical and makes bright saturated colours a little richer.)
 */
export function hlgToDisplay(rgb: readonly [number, number, number]): [number, number, number] {
  return [10 * hlgToScene(rgb[0]) ** 1.2, 10 * hlgToScene(rgb[1]) ** 1.2, 10 * hlgToScene(rgb[2]) ** 1.2];
}

// ---- primaries ----

type M3 = [number, number, number, number, number, number, number, number, number];
function rgbToXyz(p: { r: [number, number]; g: [number, number]; b: [number, number] }): M3 {
  const W: [number, number] = [0.3127, 0.329];
  const col = ([x, y]: [number, number]) => [x / y, 1, (1 - x - y) / y];
  const [R, G, B] = [col(p.r), col(p.g), col(p.b)];
  const w = col(W);
  const m: M3 = [R[0], G[0], B[0], R[1], G[1], B[1], R[2], G[2], B[2]];
  const s = mul3(inv3(m), w);
  return [m[0] * s[0], m[1] * s[1], m[2] * s[2], m[3] * s[0], m[4] * s[1], m[5] * s[2], m[6] * s[0], m[7] * s[1], m[8] * s[2]];
}
function inv3(m: M3): M3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
function mul3(m: M3, v: readonly number[]): [number, number, number] {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
}
function mulM(a: M3, b: M3): M3 {
  const out = new Array(9).fill(0) as M3;
  for (let r = 0; r < 3; r += 1) for (let c = 0; c < 3; c += 1) for (let k = 0; k < 3; k += 1) out[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return out;
}
/** Linear BT.2020 RGB to linear BT.709 RGB (both D65). */
export const BT2020_TO_BT709: M3 = mulM(inv3(rgbToXyz({ r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06] })), rgbToXyz({ r: [0.708, 0.292], g: [0.17, 0.797], b: [0.131, 0.046] }));

/** A sane peak from a file's metadata (nits), else the default. Clamped to 100..10000 nits. */
export function peakFromNits(nits: number | undefined): number {
  if (!nits || !Number.isFinite(nits) || nits <= 0) return DEFAULT_PEAK;
  return Math.min(100, Math.max(1, nits / 100));
}

// ---- which files are HDR (from ffprobe's stream description) ----

/** What ffprobe says about a video stream's HDR (the fields Cutroom reads). */
export interface HdrStream {
  color_transfer?: string;
  color_primaries?: string;
  side_data_list?: {
    side_data_type?: string;
    dv_profile?: number;
    dv_bl_signal_compatibility_id?: number;
    max_luminance?: string;
    max_content?: number;
  }[];
}

export interface HdrInfo extends ToneMapSpec {
  /** Dolby Vision, when the file has a Dolby Vision configuration record (profile and base-layer compatibility). */
  dolbyVision?: { profile: number; compatibility: number };
}

function ratio(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const [n, d] = v.split('/').map(Number);
  const x = d ? n / d : n;
  return Number.isFinite(x) && x > 0 ? x : undefined;
}

/**
 * HDR from a video stream, or null for SDR. PQ (HDR10, and Dolby Vision on a PQ base) or HLG (the
 * default on phones). Dolby Vision 8.4 (iPhone) is an HLG picture with extra metadata: the HLG
 * picture is what every player that does not speak Dolby Vision shows, and what Cutroom uses.
 * Dolby Vision 8.1 is a PQ (HDR10) picture. Profile 5 has no standard picture under it: it is
 * read as PQ, so its colours are off (rare outside streaming services).
 */
export function hdrFromStream(s: HdrStream | undefined): HdrInfo | null {
  if (!s) return null;
  const dovi = s.side_data_list?.find((d) => d.side_data_type === 'DOVI configuration record' && typeof d.dv_profile === 'number');
  const dolbyVision = dovi ? { profile: dovi.dv_profile!, compatibility: dovi.dv_bl_signal_compatibility_id ?? 0 } : undefined;
  let transfer: HdrTransfer | null = s.color_transfer === 'arib-std-b67' ? 'hlg' : s.color_transfer === 'smpte2084' ? 'pq' : null;
  if (!transfer && dolbyVision) {
    // An untagged Dolby Vision file: its base layer says what it is (4: HLG, 1 or 6: PQ, 2: SDR, 0: none).
    if (dolbyVision.compatibility === 4) transfer = 'hlg';
    else if (dolbyVision.compatibility === 1 || dolbyVision.compatibility === 6 || dolbyVision.compatibility === 0) transfer = 'pq';
  }
  if (!transfer) return null;
  // The brightest the picture gets, when the file says (content light level, else the mastering display).
  const cll = s.side_data_list?.find((d) => d.side_data_type === 'Content light level metadata')?.max_content;
  const mastering = ratio(s.side_data_list?.find((d) => d.side_data_type === 'Mastering display metadata')?.max_luminance);
  const peak = transfer === 'hlg' ? DEFAULT_PEAK : peakFromNits(cll || mastering);
  return { transfer, peak, ...(dolbyVision ? { dolbyVision } : {}) };
}

// ---- SDR and PQ into HLG (the HDR export) ----

/**
 * Where SDR white sits in an HDR picture: 203 nits (BT.2408's HDR reference white), which is 75% of
 * the HLG signal on a 1000-nit display. Captions, text, images and SDR clips in an HDR export are
 * put there, so they are as bright next to HDR footage as a browser or a phone shows them.
 */
export const SDR_WHITE_NITS = 203;

/** An SDR signal (0..1) to SDR light (0..1, 1 = SDR white): the BT.1886 display curve, gamma 2.4. */
export function sdrDecode(v: number): number {
  return Math.min(1, Math.max(0, v)) ** 2.4;
}

/**
 * Display light to an HLG signal, for a 1000-nit display: `light` in units of `unitNits` nits. The
 * inverse of hlgToDisplay (system gamma 1.2 taken off each channel), then the HLG OETF. Light over
 * 1000 nits is clipped.
 */
export function displayToHlg(light: number, unitNits: number): number {
  const fd = Math.min(1, Math.max(0, (light * unitNits) / 1000));
  return sceneToHlg(fd ** (1 / 1.2));
}

/** Linear BT.709 RGB to linear BT.2020 RGB (both D65). */
export const BT709_TO_BT2020: M3 = inv3(BT2020_TO_BT709);

/**
 * One SDR pixel (R'G'B' in BT.709, 0..1) as an HLG pixel (R'G'B' in BT.2020, 0..1): display light by
 * gamma 2.4, BT.709 to BT.2020 primaries, SDR white at 203 nits, then the HLG signal (BT.2408's
 * display-referred mapping). White (1, 1, 1) becomes 0.75.
 */
export function sdrToHlgPixel(rgb: readonly [number, number, number]): [number, number, number] {
  const lin = mul3(BT709_TO_BT2020, [sdrDecode(rgb[0]), sdrDecode(rgb[1]), sdrDecode(rgb[2])]);
  return [displayToHlg(lin[0], SDR_WHITE_NITS), displayToHlg(lin[1], SDR_WHITE_NITS), displayToHlg(lin[2], SDR_WHITE_NITS)];
}

/** A PQ signal (0..1) as the HLG signal that shows the same light on a 1000-nit display (same primaries). */
export function pqToHlg(e: number): number {
  return displayToHlg(pqToLinear(e), 100);
}

function cube(title: string, f: (x: number) => number, size: number): string {
  const lines = [`TITLE "Cutroom ${title} v${HDR_LUT_VERSION}"`, `LUT_1D_SIZE ${size}`];
  for (let i = 0; i < size; i += 1) {
    const v = f(i / (size - 1)).toPrecision(9);
    lines.push(`${v} ${v} ${v}`);
  }
  return lines.join('\n') + '\n';
}

/** The 1D LUTs of the HDR export, as .cube files for lut1d: an SDR signal to SDR light, SDR light to HLG, PQ to HLG. */
export const sdrDecodeCube = (size = LUT_SIZE) => cube('SDR to light', sdrDecode, size);
export const lightToHlgCube = (size = LUT_SIZE) => cube('SDR light to HLG', (x) => displayToHlg(x, SDR_WHITE_NITS), size);
export const pqToHlgCube = (size = LUT_SIZE) => cube('PQ to HLG', pqToHlg, size);

// ---- a screen's colours (the preview's looks) ----

/** The chromaticities of a set of RGB primaries (white is D65 for all of these). */
export interface Primaries {
  r: [number, number];
  g: [number, number];
  b: [number, number];
}
export const SRGB_PRIMARIES: Primaries = { r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06] };

/** Linear RGB in one set of primaries to linear RGB in another (row-major 3 x 3). */
export function primariesMatrix(from: Primaries, to: Primaries): number[] {
  return mulM(inv3(rgbToXyz(to)), rgbToXyz(from));
}
