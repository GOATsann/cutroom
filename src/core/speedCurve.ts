/**
 * Speed: constant speeds from 0.1x to 100x, and speed curves (speed ramps, CapCut's
 * "Curve" speed): a clip whose speed changes as it plays.
 *
 * THE TIME MAP. A clip covers timeline frames [start, start + length) and shows source frames
 * [in, out). Everything that turns a timeline frame into a source frame or back (toClipTime,
 * toTimelineTime, sourceSeconds in time.ts; keyPos and keyFrame in keyframes.ts; captions, linked
 * audio, splits and trims in apply.ts; the export; the preview) goes through the functions here when
 * the clip has a curve, and through the plain speed (source frames per timeline frame) when not.
 *
 * A curve is a list of points: `at` is a share of the clip's play time (0 is its first frame, 1 its
 * end), `speed` is the speed there (0.1x to 100x), and `ease` shapes the change to the next point,
 * with the same easings as keyframes (ease.ts). The source played by a share x of the clip is the
 * area under the speed line up to x, worked out in closed form (easeIntegral), so the map is exact
 * and the same everywhere; only its inverse (a source frame to the timeline) is found by Newton's method.
 *
 * The clip's length follows the curve: length = source frames / mean speed.
 *
 * THE SCALE IS STORED, never re-derived from rounded frames. A clip plays the part [from, to] of its
 * curve (default [0, 1]) over its `length` frames, so curve position v moves linearly with the
 * timeline frame. The source played at v is `lead + scale x (area(v) - area(from))` source frames from
 * the clip's first source frame in play order (its in point, or its out point when reversed): `scale`
 * is source frames per unit of area, `lead` the fraction of a frame before the first picture. A split
 * or trim works these out exactly for the frames that stay (curvePart) and only then rounds the in
 * and out points outwards, so trimming to 3 frames and back, or splitting, gives exactly the clip
 * again. Past either end of the curve the first or last speed holds.
 */
import { EASES, easeIntegral, easeValue, type Ease } from './ease';
import type { Clip } from './types';

/** Speed limits (constant speeds and curve points). Files and pasted clips get a little leeway for rounding. */
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 100;

/**
 * Above this speed a clip's audio is muted by default. Speech at 4x is already hard to
 * follow, and above it atempo's pitch-kept sound turns into a stutter of tiny grains: a 20x
 * time-lapse would only add noise. It is also where Chromium's media element stops playing sound
 * (it plays pitch-kept audio from 0.5x to 4x and mutes outside that). A constant-speed clip set
 * faster is muted (the person can turn its audio back on); the parts of a speed curve above it are
 * silent.
 */
export const AUDIO_MAX_SPEED = 4;

/**
 * Above this constant speed the preview plays a sped-up preview copy of the clip (made in the
 * background, never part of the project; the export reads the original file). A media element
 * decodes every source frame on its way, so at 4x a 1080p file is already 120 decoded frames a second
 * and stutters on most computers; Chromium also stops at 16x. Clips with a speed curve always get a
 * copy, and play the original file with the element's rate following the curve until it is ready.
 */
export const PREVIEW_COPY_SPEED = 4;

/** The speed sheet's preset speeds. */
export const SPEED_PRESETS = [0.1, 0.5, 2, 5, 10, 20, 50, 100] as const;

export const CURVE_PRESETS = ['montage', 'hero', 'bullet', 'jumpCut', 'flashIn', 'flashOut'] as const;
export type CurvePreset = (typeof CURVE_PRESETS)[number];
export type CurveKind = CurvePreset | 'custom';
export const CURVE_KINDS: readonly CurveKind[] = [...CURVE_PRESETS, 'custom'];

/** Names as CapCut and the speed sheet show them. */
export const CURVE_NAME: Record<CurveKind, string> = {
  montage: 'Montage',
  hero: 'Hero',
  bullet: 'Bullet',
  jumpCut: 'Jump cut',
  flashIn: 'Flash in',
  flashOut: 'Flash out',
  custom: 'Custom',
};

/** Most points on one curve. */
export const MAX_CURVE_POINTS = 20;

export interface CurvePoint {
  /** Share of the clip's play time, 0 to 1. The first point is at 0 and the last at 1. */
  at: number;
  /** Speed at this point, 0.1 to 100. */
  speed: number;
  /** The shape of the change to the next point (the keyframe easings). Default "inOut". */
  ease?: Ease;
}

export interface SpeedCurve {
  /** Which preset it came from, or "custom" (points edited by hand). */
  preset: CurveKind;
  points: CurvePoint[];
  /** The part of the curve this clip plays (after a split or trim), as shares of the curve. Default 0 and 1. */
  from?: number;
  to?: number;
  /** Source frames per unit of area under the speed line (set when the curve is put on a clip). */
  scale?: number;
  /** The fraction of a source frame (0 to 1) between the clip's first source frame and where its curve part starts. */
  lead?: number;
}

const P = (at: number, speed: number): CurvePoint => ({ at, speed });

/** The preset shapes (CapCut's curve presets; speeds 0.2x to 8x). */
const PRESET_POINTS: Record<CurvePreset, CurvePoint[]> = {
  // Fast, slow, fast, slow: a beat-cut montage feel.
  montage: [P(0, 0.8), P(0.25, 2.5), P(0.5, 0.8), P(0.75, 2.5), P(1, 0.8)],
  // Rushes in, a long slow-motion middle (the hero moment), rushes out.
  hero: [P(0, 3), P(0.35, 0.4), P(0.65, 0.4), P(1, 3)],
  // Normal speed, nearly frozen in the middle (bullet time), normal again.
  bullet: [P(0, 1), P(0.38, 0.2), P(0.62, 0.2), P(1, 1)],
  // Normal speed with a sudden burst in the middle that jumps ahead.
  jumpCut: [P(0, 1), P(0.4, 1), P(0.5, 8), P(0.6, 1), P(1, 1)],
  // Starts fast and settles to normal speed.
  flashIn: [P(0, 8), P(0.35, 1), P(1, 1)],
  // Normal speed that speeds away at the end.
  flashOut: [P(0, 1), P(0.65, 1), P(1, 8)],
};

/** A preset as a curve (a fresh copy). */
export function presetCurve(preset: CurvePreset): SpeedCurve {
  return { preset, points: PRESET_POINTS[preset].map((p) => ({ ...p })) };
}

/** A curve as stored: point times to 1/10000, speeds to 1/1000. */
export function roundCurve(curve: SpeedCurve): SpeedCurve {
  const points = curve.points.map((p) => {
    const q: CurvePoint = { at: Math.round(p.at * 10000) / 10000 + 0, speed: Math.round(p.speed * 1000) / 1000 + 0 };
    if (p.ease && p.ease !== 'inOut') q.ease = p.ease;
    return q;
  });
  // Two points closer than the stored step would round onto each other: the later one moves on by a step.
  for (let i = 1; i < points.length - 1; i += 1) if (points[i].at <= points[i - 1].at) points[i].at = Math.round((points[i - 1].at + 0.0001) * 10000) / 10000;
  const out: SpeedCurve = { preset: curve.preset, points };
  if (curve.from !== undefined && Math.abs(curve.from) > 1e-12) out.from = curve.from;
  if (curve.to !== undefined && Math.abs(curve.to - 1) > 1e-12) out.to = curve.to;
  if (curve.scale !== undefined) out.scale = curve.scale;
  if (curve.lead !== undefined && curve.lead !== 0) out.lead = curve.lead;
  return out;
}

/** What is wrong with a curve, or null. Messages read after "The speed curve ". */
export function curveProblem(curve: unknown): string | null {
  if (!curve || typeof curve !== 'object' || Array.isArray(curve)) return 'must be an object with points.';
  const c = curve as Partial<SpeedCurve>;
  if (!CURVE_KINDS.includes(c.preset as CurveKind)) return `has an unknown preset. Use ${CURVE_KINDS.map((k) => `"${k}"`).join(', ')}.`;
  const pts = c.points;
  if (!Array.isArray(pts) || pts.length < 2) return 'needs at least two points.';
  if (pts.length > MAX_CURVE_POINTS) return `has ${pts.length} points; a curve can hold at most ${MAX_CURVE_POINTS}.`;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i] as Partial<CurvePoint> | null;
    if (!p || typeof p !== 'object') return 'has a point that is not an object.';
    if (typeof p.at !== 'number' || !Number.isFinite(p.at) || p.at < 0 || p.at > 1) return 'has a point outside 0 to 1 (at is a share of the clip).';
    if (typeof p.speed !== 'number' || !Number.isFinite(p.speed) || p.speed < MIN_SPEED || p.speed > MAX_SPEED) return `has a speed outside ${MIN_SPEED}x to ${MAX_SPEED}x.`;
    if (p.ease !== undefined && !EASES.includes(p.ease)) return `has an unknown ease. Use ${EASES.map((e) => `"${e}"`).join(', ')}.`;
    if (i > 0 && p.at === (pts[i - 1] as CurvePoint).at) return 'has two points at the same time. Move one of them.';
    if (i > 0 && !(p.at > (pts[i - 1] as CurvePoint).at)) return 'has points out of order (each later than the one before).';
  }
  if (pts[0].at !== 0 || pts[pts.length - 1].at !== 1) return 'must start at 0 and end at 1.';
  for (const k of ['from', 'to'] as const) {
    const v = c[k];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1000)) return 'has a bad part (from and to).';
  }
  if (!(win(c as SpeedCurve).t > win(c as SpeedCurve).f)) return 'has a bad part (from and to).';
  if (c.scale !== undefined && !(typeof c.scale === 'number' && Number.isFinite(c.scale) && c.scale > 0 && c.scale < 1e9)) return 'has a bad scale.';
  if (c.lead !== undefined && !(typeof c.lead === 'number' && c.lead >= 0 && c.lead <= 1)) return 'has a bad lead.';
  return null;
}

// ------------------------------------------------------------------ the curve itself

function win(c: SpeedCurve): { f: number; t: number } {
  return { f: c.from ?? 0, t: c.to ?? 1 };
}

/** Cumulative area (source played, in shares of play time times speed) at each point. */
const areaCache = new WeakMap<readonly CurvePoint[], number[]>();
function cumulative(points: readonly CurvePoint[]): number[] {
  let cum = areaCache.get(points);
  if (cum) return cum;
  cum = [0];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const d = b.at - a.at;
    cum.push(cum[i] + a.speed * d + (b.speed - a.speed) * d * easeIntegral(a.ease, 1));
  }
  areaCache.set(points, cum);
  return cum;
}

/** The segment a curve position falls in (index of its first point). */
function segmentOf(points: readonly CurvePoint[], v: number): number {
  let lo = 0;
  let hi = points.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid].at <= v) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The speed at curve position v (shares of the whole curve; the end speeds hold outside 0 to 1). */
export function curveSpeed(curve: SpeedCurve, v: number): number {
  const pts = curve.points;
  if (v <= pts[0].at) return pts[0].speed;
  const last = pts[pts.length - 1];
  if (v >= last.at) return last.speed;
  const i = segmentOf(pts, v);
  const a = pts[i];
  const b = pts[i + 1];
  return a.speed + (b.speed - a.speed) * easeValue(a.ease, (v - a.at) / (b.at - a.at));
}

/** The area under the speed line from 0 to v (negative before 0). */
export function curveArea(curve: SpeedCurve, v: number): number {
  const pts = curve.points;
  const cum = cumulative(pts);
  if (v <= 0) return v * pts[0].speed;
  if (v >= 1) return cum[cum.length - 1] + (v - 1) * pts[pts.length - 1].speed;
  const i = segmentOf(pts, v);
  const a = pts[i];
  const b = pts[i + 1];
  const d = b.at - a.at;
  const w = (v - a.at) / d;
  return cum[i] + a.speed * (v - a.at) + (b.speed - a.speed) * d * easeIntegral(a.ease, w);
}

/** The curve position whose area is `target` (the inverse of curveArea; bisection inside a segment). */
function positionOfArea(curve: SpeedCurve, target: number): number {
  const pts = curve.points;
  const cum = cumulative(pts);
  if (target <= 0) return target / pts[0].speed;
  const total = cum[cum.length - 1];
  if (target >= total) return 1 + (target - total) / pts[pts.length - 1].speed;
  let i = 0;
  while (i + 2 < cum.length && cum[i + 1] <= target) i += 1;
  // Newton's method (the derivative of the area is the speed, never below 0.1), kept inside the
  // segment by bisection; a handful of steps reach full precision.
  let lo = pts[i].at;
  let hi = pts[i + 1].at;
  let v = (lo + hi) / 2;
  for (let n = 0; n < 30; n += 1) {
    const f = curveArea(curve, v) - target;
    if (f === 0) return v;
    if (f < 0) lo = v;
    else hi = v;
    let next = v - f / curveSpeed(curve, v);
    if (!(next > lo && next < hi)) next = (lo + hi) / 2;
    if (Math.abs(next - v) < 1e-15) return next;
    v = next;
  }
  return v;
}

/** The mean speed over the part of the curve the clip plays. */
export function curveMean(curve: SpeedCurve): number {
  const { f, t } = win(curve);
  return (curveArea(curve, t) - curveArea(curve, f)) / (t - f);
}

/** The fastest speed in the part of the curve the clip plays. */
export function curvePeak(curve: SpeedCurve): number {
  const { f, t } = win(curve);
  let peak = Math.max(curveSpeed(curve, f), curveSpeed(curve, t));
  for (const p of curve.points) if (p.at > f && p.at < t) peak = Math.max(peak, p.speed);
  return peak;
}

/** The slowest speed in the part of the curve the clip plays. */
export function curveLow(curve: SpeedCurve): number {
  const { f, t } = win(curve);
  let low = Math.min(curveSpeed(curve, f), curveSpeed(curve, t));
  for (const p of curve.points) if (p.at > f && p.at < t) low = Math.min(low, p.speed);
  return low;
}

/**
 * THE MAP, normalized: the share of the clip's source played by share x of its play time (0 to 1;
 * outside it the end speeds hold). warp(0) = 0 and warp(1) = 1.
 */
export function curveWarp(curve: SpeedCurve, x: number): number {
  const { f, t } = win(curve);
  const a0 = curveArea(curve, f);
  return (curveArea(curve, f + x * (t - f)) - a0) / (curveArea(curve, t) - a0);
}

/** The inverse of curveWarp: the share of play time at which share u of the source shows. */
export function curveUnwarp(curve: SpeedCurve, u: number): number {
  const { f, t } = win(curve);
  const a0 = curveArea(curve, f);
  const v = positionOfArea(curve, a0 + u * (curveArea(curve, t) - a0));
  return (v - f) / (t - f);
}

/** The part of a curve between shares x0 and x1 of the clip (a split half, a trimmed clip). */
export function curveWindow(curve: SpeedCurve, x0: number, x1: number): SpeedCurve {
  const { f, t } = win(curve);
  const out: SpeedCurve = { ...curve, from: f + x0 * (t - f), to: f + x1 * (t - f) };
  if (Math.abs(out.from!) < 1e-12) delete out.from;
  if (Math.abs(out.to! - 1) < 1e-12) delete out.to;
  return out;
}

/** The same curve played over its whole length again (a new curve set on a clip), without a scale yet. */
export function wholeCurve(curve: SpeedCurve): SpeedCurve {
  const out = { ...curve };
  delete out.from;
  delete out.to;
  delete out.scale;
  delete out.lead;
  return out;
}

/** A curve part fitted to `span` source frames afresh (a new source range: Replace, a new frame rate, a new curve). */
export function fitCurve(curve: SpeedCurve, span: number): SpeedCurve {
  const { f, t } = win(curve);
  const out: SpeedCurve = { ...curve, scale: span / (curveArea(curve, t) - curveArea(curve, f)) };
  delete out.lead;
  return out;
}

/**
 * The points of the part of a curve a clip plays, as a whole curve of its own (0 to 1): what the
 * speed sheet shows and edits for a split or trimmed clip. The ends get the speed there; the ease of
 * a segment cut in two is kept (its shape inside the part is close, not exact).
 */
export function curvePartPoints(curve: SpeedCurve): CurvePoint[] {
  const { f, t } = win(curve);
  if (f === 0 && t === 1) return curve.points.map((p) => ({ ...p }));
  const map = (v: number) => Math.round(((v - f) / (t - f)) * 10000) / 10000;
  const pts = curve.points;
  const first: CurvePoint = { at: 0, speed: Math.round(curveSpeed(curve, f) * 1000) / 1000 };
  const seg = f <= pts[0].at || f >= pts[pts.length - 1].at ? -1 : segmentOf(pts, f);
  if (seg >= 0 && pts[seg].ease) first.ease = pts[seg].ease;
  const inner = pts.filter((p) => p.at > f && p.at < t && map(p.at) > 0 && map(p.at) < 1).map((p) => ({ ...p, at: map(p.at) }));
  return [first, ...inner, { at: 1, speed: Math.round(curveSpeed(curve, t) * 1000) / 1000 }];
}

/** Two curves are the same (preset, points and part). */
export function sameCurve(a: SpeedCurve | undefined, b: SpeedCurve | undefined): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

// ------------------------------------------------------------------ on a clip

type CurveTiming = Pick<Clip, 'in' | 'out'> & Partial<Pick<Clip, 'length' | 'curve'>>;

/** Timeline length for `span` source frames played along a curve: the clip's length follows the curve. */
export function curveLength(span: number, curve: SpeedCurve): number {
  return Math.max(1, Math.round(span / curveMean(curve)));
}

/** A curved clip's scale (source frames per unit of area) and lead; a curve without a stored scale fills its source range. */
function scaleOf(clip: CurveTiming): { scale: number; lead: number } {
  const c = clip.curve!;
  if (c.scale !== undefined) return { scale: c.scale, lead: c.lead ?? 0 };
  const { f, t } = win(c);
  return { scale: (clip.out - clip.in) / (curveArea(c, t) - curveArea(c, f)), lead: 0 };
}

/** The curve position k timeline frames into a curved clip. */
function positionAt(clip: CurveTiming, k: number): number {
  const { f, t } = win(clip.curve!);
  return f + ((t - f) * k) / (clip.length ?? clip.out - clip.in);
}

/**
 * The source offset (fractional source frames from the clip's first source frame in play order)
 * shown k timeline frames into a clip with a curve.
 */
export function curveSourceOffset(clip: CurveTiming, k: number): number {
  const c = clip.curve!;
  const { scale, lead } = scaleOf(clip);
  return lead + scale * (curveArea(c, positionAt(clip, k)) - curveArea(c, win(c).f));
}

/** The inverse: how many timeline frames into the clip a source offset d shows (fractional). */
export function curveTimelineOffset(clip: CurveTiming, d: number): number {
  const c = clip.curve!;
  const { f, t } = win(c);
  const { scale, lead } = scaleOf(clip);
  const v = positionOfArea(c, curveArea(c, f) + (d - lead) / scale);
  return ((v - f) / (t - f)) * (clip.length ?? clip.out - clip.in);
}

/** The speed (source frames per timeline frame) k timeline frames into a clip with a curve. */
export function curveSpeedAt(clip: CurveTiming, k: number): number {
  const c = clip.curve!;
  const { f, t } = win(c);
  return (scaleOf(clip).scale * curveSpeed(c, positionAt(clip, k)) * (t - f)) / (clip.length ?? clip.out - clip.in);
}

/**
 * The part of a curved clip for its timeline frames [k0, k1) (a split half, a trimmed clip; k0 may be
 * negative and k1 past its length to grow it): the source frames it needs, counted in play order from
 * the clip's first source frame (`first`, whole, may be negative; `span` frames), and its curve: the
 * same points and scale, the part [v(k0), v(k1)], and the fraction of a frame before its first picture.
 * Every frame of the part shows exactly what the clip showed there.
 */
export function curvePart(clip: CurveTiming, k0: number, k1: number): { first: number; span: number; curve: SpeedCurve } {
  const c = clip.curve!;
  const { scale } = scaleOf(clip);
  const p0 = curveSourceOffset(clip, k0);
  const p1 = curveSourceOffset(clip, k1);
  const first = Math.floor(p0 + 1e-9);
  const lead = Math.min(1, Math.max(0, p0 - first));
  const span = Math.max(1, Math.ceil(p1 - first - 1e-9));
  const part: SpeedCurve = { ...c, from: positionAt(clip, k0), to: positionAt(clip, k1), scale };
  if (lead > 1e-12) part.lead = lead;
  else delete part.lead;
  if (Math.abs(part.from!) < 1e-12) delete part.from;
  if (Math.abs(part.to! - 1) < 1e-12) delete part.to;
  return { first, span, curve: part };
}

/** What is wrong with a curved clip's source range for its curve's scale, or null. */
export function curveSpanProblem(clip: CurveTiming): string | null {
  const c = clip.curve;
  if (!c || c.scale === undefined) return null;
  const want = Math.ceil(curveSourceOffset(clip, clip.length ?? clip.out - clip.in) - 1e-6);
  return Math.abs(clip.out - clip.in - want) > 1 ? 'has a source range that does not match its speed curve.' : null;
}

/**
 * A curve from a project file or a command, checked and copied with only its own keys (unknown keys
 * refused). `fail` throws with the message; `at` names the field ("clips[3].curve").
 */
export function parseCurve(v: unknown, fail: (message: string) => never, at: string): SpeedCurve {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${at} must be an object with a preset and points.`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['preset', 'points', 'from', 'to', 'scale', 'lead'].includes(k)) fail(`${at} has an unknown field "${k}".`);
  if (!Array.isArray(o.points)) fail(`${at}.points must be a list.`);
  if ((o.points as unknown[]).length > MAX_CURVE_POINTS) fail(`${at} has more than ${MAX_CURVE_POINTS} points; a curve can hold at most ${MAX_CURVE_POINTS}.`);
  const points = (o.points as unknown[]).map((p, i) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) fail(`${at}.points[${i}] must be an object.`);
    const q = p as Record<string, unknown>;
    for (const k of Object.keys(q)) if (!['at', 'speed', 'ease'].includes(k)) fail(`${at}.points[${i}] has an unknown field "${k}".`);
    const point = { at: q.at, speed: q.speed } as CurvePoint;
    if (q.ease !== undefined) point.ease = q.ease as Ease;
    return point;
  });
  const curve: SpeedCurve = { preset: o.preset as CurveKind, points };
  if (o.from !== undefined) curve.from = o.from as number;
  if (o.to !== undefined) curve.to = o.to as number;
  if (o.scale !== undefined) curve.scale = o.scale as number;
  if (o.lead !== undefined) curve.lead = o.lead as number;
  const problem = curveProblem(curve);
  if (problem) fail(`The speed curve ${problem}`);
  return curve;
}
