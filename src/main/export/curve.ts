/**
 * Speed curves in ffmpeg: the export and the preview's sped-up copies (retimeProxy.ts)
 * build a curved clip's picture and sound from these, and every number comes from the core's one
 * time map (core/speedCurve.ts through sourceOffsetAt and playedFrames), so they show the same frames
 * as the preview.
 *
 * PICTURE: a per-frame lookup, the way keyframes are exported (plan.ts frameTable). For the part of
 * the clip [kFrom, kTo) Cutroom works out, for every clip frame k, the source frame it shows
 * (sourceOffsetAt). Source frames no clip frame shows are dropped (`select`, a balanced tree of
 * comparisons on the input frame number), each kept frame is stamped with the first clip frame that
 * shows it (`setpts`, a tree on the kept frame's number), and `fps` repeats a frame until the next
 * one starts (slow parts). That is the same rule the constant-speed export uses in closed form, so a
 * curve with one speed gives exactly the frames of that speed.
 *
 * SOUND: pitch-kept time stretching (atempo) cannot follow a changing speed, so the sound is cut into
 * steps (a quarter second where the speed changes, at most 15% apart; one step for a stretch where
 * it holds steady; longer in slow parts, so each step stretches at least 0.2 s of source), each step
 * stretched by atempo to exactly its length on the timeline (each step cuts its source at exact
 * samples from one `asplit` of the source, with 0.15 s after it, so atempo's short output never
 * leaves a gap; a step at 1x is copied as it is; `atrim` makes each
 * step exact and a 10 ms crossfade joins it to the next), so the sound never drifts from the picture
 * and the joins don't click. Steps the gain silences (above 4x) are plain silence. Within a step the speed is the step's mean. The gain (volume, fades, keyframes,
 * and silence where the curve is above 4x) is a per-frame table from the core's clipGainAt.
 */
import { AUDIO_MAX_SPEED, clipGainAt, clipLength, framesToSeconds, playedFrames, sourceOffsetAt, speedAt, type Clip } from '../../core';

const fix = (v: number) => (Math.round(v * 1e6) / 1e6).toString();

/**
 * A value per index as a balanced tree of comparisons on `idx` (an ffmpeg expression), for indices
 * first .. first + values.length - 1. Runs where the value goes up one per index become one leaf
 * (`idx+c`), and runs of equal values one leaf, so long plain stretches cost nothing. Commas are
 * written "\," (the filter graph's escape inside a quoted option).
 */
export function indexTree(values: readonly number[], first: number, idx: string): string {
  type Run = { at: number; leaf: string };
  const runs: Run[] = [];
  let i = 0;
  while (i < values.length) {
    let j = i + 1;
    // A run of equal values, or of values that rise one per index (whichever is longer here).
    let eq = i + 1;
    while (eq < values.length && values[eq] === values[i]) eq += 1;
    let up = i + 1;
    while (up < values.length && values[up] === values[i] + (up - i)) up += 1;
    if (up > eq && up - i > 1) {
      j = up;
      const c = values[i] - (first + i);
      runs.push({ at: first + i, leaf: c === 0 ? idx : `(${idx}${c > 0 ? '+' : ''}${c})` });
    } else {
      j = eq;
      runs.push({ at: first + i, leaf: fix(values[i]) });
    }
    i = j;
  }
  if (!runs.length) return '0';
  const node = (lo: number, hi: number): string => {
    if (lo === hi) return runs[lo].leaf;
    const mid = (lo + hi + 1) >> 1;
    return `if(lt(${idx}\\,${runs[mid].at})\\,${node(lo, mid - 1)}\\,${node(mid, hi)})`;
  };
  return node(0, runs.length - 1);
}

/**
 * The frames of a curved clip's picture for clip frames [kFrom, kTo): which source frames are read
 * (offsets from the clip's first source frame in play order: [from, to)), and the filters that turn
 * the stream of those source frames (read by readFrames) into one frame per clip frame, frame j being
 * clip frame kFrom + j. `rate` is the project frame rate as ffmpeg reads it ("30", "30000/1001").
 */
export function curvePicture(clip: Clip, kFrom: number, kTo: number, rate: string): { from: number; to: number; filters: string[] } {
  const offs: number[] = [];
  for (let k = kFrom; k < kTo; k += 1) offs.push(sourceOffsetAt(clip, k));
  const from = offs[0];
  const to = offs[offs.length - 1] + 1;
  // Each source frame shown: the first clip frame (from kFrom) that shows it.
  const shown = new Map<number, number>();
  offs.forEach((n, j) => {
    if (!shown.has(n)) shown.set(n, j);
  });
  const keep: number[] = [];
  for (let n = from; n < to; n += 1) keep.push(shown.has(n) ? 1 : 0);
  const stamps = [...shown.entries()].sort((a, b) => a[0] - b[0]).map(([, j]) => j);
  const filters = [
    `select='${indexTree(keep, 0, 'n')}'`,
    `setpts='(${indexTree(stamps, 0, 'N')})/((${rate})*TB)'`,
    `fps=${rate}`,
    'trim=start=0',
    'setpts=PTS-STARTPTS',
  ];
  return { from, to, filters };
}

/** One step of a curved clip's sound: clip frames [k0, k1) play source offsets [d0, d1) (fractional frames). */
export interface SoundStep {
  k0: number;
  k1: number;
  d0: number;
  d1: number;
}

/**
 * Steps: where the speed changes, at most STEP_SEC long and at most STEP_CHANGE between its slowest
 * and fastest frame; where it holds steady (within STEADY), one step for the whole stretch, so a steady
 * part has no joins at all.
 */
const STEP_SEC = 0.25;
const STEP_CHANGE = 1.15;
const STEADY = 1.001;
/** Joins between steps: a crossfade this long (seconds). */
const XFADE_SEC = 0.01;
/**
 * A step this close to 1x is copied as it is (no atempo). A curve's 1x part plays within half a frame
 * per clip length of 1x (the length is rounded), so a run of copies drifts at most half a frame.
 */
const SAME_SPEED = 2e-3;
/**
 * The least source sound one step stretches (seconds). atempo works on windows of about 40 ms of
 * its input and fades each run in, so a step of a slow part with only a few milliseconds of source
 * came out nearly silent (measured: a Bullet ramp at 0.2x had silent frames). A step grows until it
 * has this much source, up to STEP_MAX_SEC on the timeline.
 */
const STEP_MIN_SOURCE_SEC = 0.2;
/**
 * Source read past each step's end (seconds). atempo's output falls short of input / tempo by up to
 * about 75 ms of its output (measured with ffmpeg 9: 1 s at 0.2x gave 0.925 s), and padding that with
 * silence left a gap at the end of every step. Each step reads this much more source, is stretched,
 * and is then cut to its exact length, so it ends on sound.
 */
const STEP_MARGIN_SEC = 0.15;

/** The steps of a curved clip's sound for clip frames [kFrom, kTo). */
export function soundSteps(clip: Clip, kFrom: number, kTo: number, fps: number): SoundStep[] {
  const most = Math.max(1, Math.round(STEP_SEC * fps));
  const minSource = STEP_MIN_SOURCE_SEC * fps;
  const steps: SoundStep[] = [];
  let k0 = kFrom;
  while (k0 < kTo) {
    let k1 = k0 + 1;
    let lo = speedAt(clip, k0);
    let hi = lo;
    const d0 = playedFrames(clip, k0);
    while (k1 < kTo) {
      // Too little source yet (a slow part): keep growing whatever the speed does.
      const short = playedFrames(clip, k1) - d0 < minSource;
      const s = speedAt(clip, k1);
      const nlo = Math.min(lo, s);
      const nhi = Math.max(hi, s);
      // Past a quarter second only while the speed holds steady (or the step is still too short).
      if (!short && k1 - k0 >= most && nhi / nlo > STEADY) break;
      // A steady stretch ends where the speed starts to change.
      if (!short && k1 - k0 >= most && hi / lo <= STEADY && nhi / nlo > STEADY) break;
      if (!short && nhi / nlo > STEP_CHANGE) break;
      lo = nlo;
      hi = nhi;
      k1 += 1;
    }
    steps.push({ k0, k1, d0: playedFrames(clip, k0), d1: playedFrames(clip, k1) });
    k0 = k1;
  }
  return steps;
}

/** atempo takes 0.5 to 100 per filter (ffmpeg 5+); chain halving steps below 0.5. Pitch kept. */
function tempo(ratio: number): string[] {
  const out: string[] = [];
  let r = ratio;
  while (r < 0.5) {
    out.push('atempo=0.5');
    r /= 0.5;
  }
  while (r > 100) {
    out.push('atempo=100');
    r /= 100;
  }
  out.push(`atempo=${fix(r)}`);
  return out;
}

/**
 * A curved clip's sound for clip frames [kFrom, kTo), as filter-graph lines: `input` is the label of
 * the source audio already cut to start at source offset steps[0].d0 (in the format `aformat` below
 * gives), and the result is written to `output`, exactly (kTo - kFrom) frames long. `label` makes
 * fresh labels. Returns the lines and the source range read, in seconds from the clip's in point.
 */
export function curveSound(
  clip: Clip,
  kFrom: number,
  kTo: number,
  fps: number,
  sampleRate: number,
  input: string,
  output: string,
  label: (p: string) => string,
): { lines: string[]; srcFrom: number; srcTo: number } {
  const steps = soundSteps(clip, kFrom, kTo, fps);
  const d0 = steps[0].d0;
  const srcSamples = (d: number) => Math.round(framesToSeconds(d - d0, fps) * sampleRate);
  const outSamples = (k: number) => Math.round(framesToSeconds(k - kFrom, fps) * sampleRate);
  const margin = Math.round(STEP_MARGIN_SEC * sampleRate);
  const fmt = `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`;
  const lines: string[] = [];
  // Steps the gain silences throughout (the parts above 4x) are silence: no source is stretched for them.
  const heard = steps.map((s) => {
    for (let k = s.k0; k < s.k1; k += 1) if (clipGainAt(clip, clip.start + k) > 0) return true;
    return false;
  });
  const branches = heard.map((h) => (h ? label('cs') : null));
  const used = branches.filter((x): x is string => x !== null);
  if (!used.length) lines.push(`[${input}]anullsink`);
  else if (used.length === 1) lines.push(`[${input}]anull[${used[0]}]`);
  else lines.push(`[${input}]asplit=${used.length}${used.map((p) => `[${p}]`).join('')}`);
  // Each step but the last runs XFADE samples on (from the margin it read) and crossfades into the
  // next, which starts on its own first sample: no gap or click at a join, and the length stays exact.
  const xf = Math.max(1, Math.round(XFADE_SEC * sampleRate));
  // Steps at about 1x copy the source as it is, one after the other without a jump (their joins are
  // the same sound on both sides); the next stretched step starts on its own sample again.
  let copyEnd: number | null = null;
  const stretched = steps.map((s, i) => {
    const out = label('ct');
    const n = outSamples(s.k1) - outSamples(s.k0) + (i < steps.length - 1 ? xf : 0);
    const b = branches[i];
    const main = outSamples(s.k1) - outSamples(s.k0);
    if (!b) {
      copyEnd = null;
      lines.push(`anullsrc=r=${sampleRate}:cl=stereo,${fmt},atrim=end_sample=${n},asetpts=PTS-STARTPTS[${out}]`);
      return out;
    }
    const a0 = srcSamples(s.d0);
    const a1 = srcSamples(s.d1);
    const ratio = Math.max(1, a1 - a0) / Math.max(1, main);
    if (Math.abs(ratio - 1) < SAME_SPEED) {
      // At 1x: the source as it is.
      const from = copyEnd ?? a0;
      copyEnd = from + main;
      lines.push(`[${b}]atrim=start_sample=${from}:end_sample=${from + n},asetpts=PTS-STARTPTS,apad,atrim=end_sample=${n}[${out}]`);
      return out;
    }
    copyEnd = null;
    // The step's source and a little after it (atempo's output runs short), stretched, then cut to
    // exactly its length. (atempo starts on its first input sample, so the step starts on its own.)
    lines.push(`[${b}]${[`atrim=start_sample=${a0}:end_sample=${a1 + margin}`, 'asetpts=PTS-STARTPTS', ...tempo(ratio), `atrim=end_sample=${n}`, 'asetpts=PTS-STARTPTS', 'apad', `atrim=end_sample=${n}`].join(',')}[${out}]`);
    return out;
  });
  if (stretched.length === 1) lines.push(`[${stretched[0]}]anull[${output}]`);
  else {
    let acc = stretched[0];
    for (let i = 1; i < stretched.length; i += 1) {
      const to = i === stretched.length - 1 ? output : label('cx');
      lines.push(`[${acc}][${stretched[i]}]acrossfade=ns=${xf}:c1=tri:c2=tri[${to}]`);
      acc = to;
    }
  }
  return { lines, srcFrom: framesToSeconds(d0, fps), srcTo: framesToSeconds(steps[steps.length - 1].d1, fps) + STEP_MARGIN_SEC };
}

/**
 * A curved clip's gain as an expression of the clip frame `K` (continuous; the table steps per frame):
 * the core's clipGainAt for each clip frame of [kFrom, kTo) (volume, fades, keyframes, parts, and
 * silence where the curve is above 4x). Null when it is 1 throughout.
 */
export function curveGain(clip: Clip, kFrom: number, kTo: number, K: string): string | null {
  const values: number[] = [];
  for (let k = kFrom; k < kTo; k += 1) values.push(Math.round(clipGainAt(clip, clip.start + k) * 1e6) / 1e6);
  if (values.every((v) => v === 1)) return null;
  return `st(1\\,floor(${K}+1e-6))\\;${indexTree(values, kFrom, 'ld(1)')}`;
}

/** Is any part of this curved clip's sound heard (some step at 4x or slower)? */
export function curveHeard(clip: Clip): boolean {
  const len = clipLength(clip);
  for (let k = 0; k < len; k += 1) if (speedAt(clip, k) <= AUDIO_MAX_SPEED + 1e-9) return true;
  return false;
}
