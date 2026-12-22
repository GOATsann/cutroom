/**
 * Audio kit: bleeps, beats, enhance voice and auto ducking, in the core so the preview,
 * the export and agents share one set of rules.
 *
 * Everything that belongs to footage is stored on the clip in SOURCE SECONDS (`clip.audioKit`):
 * bleeps and beat markers follow the footage through moves, trims, slips, splits, speed changes and
 * frame-rate changes with no extra code, the way captions and keyframes stick to their footage.
 * Where they land on the timeline is worked out by ONE function, `sourceToTimeline` (and its
 * inverse `timelineToSource`), which use the clip's one time map (time.ts, speed curves included).
 *
 * Ducking is a setting of the track that is lowered (`track.duck`): the voice track, the amount and
 * the attack and release. The gain envelope comes from voice detection on the decoded audio
 * (`speechSpans`, RMS with an adaptive threshold) and is built here (`duckEnvelope`); the preview
 * reads it with `envelopeAt` and the export turns the SAME points into an ffmpeg expression
 * (`envelopeExpr`), so both apply the same gain at every moment.
 */
import { CommandError } from './commands';
import type { Author, Clip, Doc, Track } from './types';
import { clipEnd, clipLength, framesToSeconds, playedFrames, playedToTimeline, secondsToFrames, trackAudible } from './time';

// ------------------------------------------------------------------ the model

/** A stretch of footage to censor, in source seconds. Tone (the default) or silence. */
export interface Bleep {
  from: number;
  to: number;
  /** "silence" mutes the stretch; left out, a 1 kHz tone plays instead of the sound. */
  mode?: 'silence';
}

/** Audio kit edits that belong to a clip's footage (source seconds). */
export interface ClipAudioKit {
  bleeps?: Bleep[];
  /** Beat markers (detected or tapped), source seconds, in order. */
  beats?: number[];
  /**
   * Drop markers: the beats where the music drops, guessed by detectBeats or set by hand,
   * source seconds, in order. A marker is a beat or a drop, never both (a project from an earlier version
   * has only beats). Snapping and "Cut to the beat" count drops as beats too.
   */
  drops?: number[];
  /** Detected tempo, beats per minute (display only). */
  bpm?: number;
  /** Enhance voice: high-pass, denoise, gentle compressor and de-ess (ENHANCE_FILTERS). */
  enhance?: boolean;
}

/** Auto ducking on a track (the music): lowered while the voice track has speech. */
export interface Ducking {
  /** The track whose speech lowers this one. */
  voice: string;
  /** How much lower, in dB (negative). */
  amount: number;
  /** How long it takes to go down, in milliseconds (it is down when the voice starts). */
  attack: number;
  /** How long it takes to come back up after the voice stops, in milliseconds. */
  release: number;
}

export const DUCK_DEFAULTS = { amount: -12, attack: 150, release: 400 } as const;

export const AUDIO_KIT_LIMITS = {
  maxBleeps: 500,
  maxBeats: 20_000,
  minAmount: -40,
  maxAmount: -1,
  maxAttack: 2000,
  maxRelease: 4000,
  /** A bleep shorter than this is refused (a typo, not a word). */
  minBleep: 0.02,
} as const;

/** The bleep tone's frequency and level (times the clip's own gain): the classic -12 dBFS 1 kHz. */
export const BLEEP_TONE_HZ = 1000;
export const BLEEP_TONE_GAIN = 0.25;

/**
 * Enhance voice, as ffmpeg filters: the preview's processed copy and the export use exactly these
 * (the export reads the same copy). afftdn is built into ffmpeg; an RNNoise model is not bundled.
 */
export const ENHANCE_FILTERS = [
  'highpass=f=80',
  'afftdn=nr=12:nf=-50:tn=1',
  'acompressor=threshold=-20dB:ratio=3:attack=10:release=200:makeup=2',
  'deesser=i=0.4:m=0.5:f=0.5',
] as const;

// ------------------------------------------------------------------ footage to timeline (THE mapping)

type Timed = Pick<Clip, 'start' | 'in' | 'out'> & Partial<Pick<Clip, 'length' | 'speed' | 'reverse' | 'hold' | 'curve'>>;

/**
 * Where a moment of a clip's footage plays on the timeline: source frame (fractional, clip time) to
 * timeline frame (fractional). Every audio kit link (bleeps, beats, ducking voice) goes through
 * here. It uses the clip's ONE time map (time.ts playedToTimeline: a constant speed, or the speed
 * curve's exact map in speedCurve.ts), so bleeps and beats follow speed curves too.
 */
export function sourceToTimeline(clip: Timed, srcFrame: number): number {
  if (clip.hold) return clip.start;
  const off = clip.reverse ? clip.out - srcFrame : srcFrame - clip.in;
  return clip.start + playedToTimeline(clip, off);
}

/** The inverse: the source frame (fractional) playing at a timeline frame (fractional), through the same time map. */
export function timelineToSource(clip: Timed, frame: number): number {
  if (clip.hold) return clip.in;
  const off = playedFrames(clip, frame - clip.start);
  return clip.reverse ? clip.out - off : clip.in + off;
}

/** A stretch of source seconds as timeline frames [from, to) inside the clip, or null when trimmed away. */
export function sourceSpanOnTimeline(clip: Timed, fromSec: number, toSec: number, fps: number): [number, number] | null {
  const a = Math.max(secondsToFrames(fromSec, fps), clip.in);
  const b = Math.min(secondsToFrames(toSec, fps), clip.out);
  if (b <= a) return null;
  let x = sourceToTimeline(clip, a);
  let y = sourceToTimeline(clip, b);
  if (x > y) [x, y] = [y, x];
  x = Math.max(x, clip.start);
  y = Math.min(y, clipEnd(clip));
  return y > x ? [x, y] : null;
}

// ------------------------------------------------------------------ bleeps

export interface BleepSpan {
  from: number;
  to: number;
  tone: boolean;
  /** Its place in the clip's bleep list (to change or remove that bleep). */
  index: number;
}

/** The clip's bleeps as timeline frames (fractional), only the parts whose footage shows. */
export function bleepSpans(clip: Clip, fps: number): BleepSpan[] {
  const out: BleepSpan[] = [];
  for (const [index, b] of (clip.audioKit?.bleeps ?? []).entries()) {
    const s = sourceSpanOnTimeline(clip, b.from, b.to, fps);
    if (s) out.push({ from: s[0], to: s[1], tone: b.mode !== 'silence', index });
  }
  return out;
}

/** 0 inside a bleep (the sound is replaced by the tone or by silence), else 1. `frame` may be fractional. */
export function bleepGainAt(clip: Clip, frame: number, fps: number): number {
  for (const s of bleepSpans(clip, fps)) if (frame >= s.from && frame < s.to) return 0;
  return 1;
}

/** Is a tone bleep playing at this (fractional) frame? */
export function bleepToneAt(clip: Clip, frame: number, fps: number): boolean {
  return bleepSpans(clip, fps).some((s) => s.tone && frame >= s.from && frame < s.to);
}

/** Add bleeps to a list: overlapping or touching ones of the same mode merge; the result is sorted. */
export function mergeBleeps(list: readonly Bleep[], add: readonly Bleep[]): Bleep[] {
  const all = [...list, ...add].map((b) => ({ ...b })).sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Bleep[] = [];
  for (const b of all) {
    const last = out[out.length - 1];
    if (last && b.from <= last.to + 1e-6 && (last.mode ?? 'tone') === (b.mode ?? 'tone')) last.to = Math.max(last.to, b.to);
    else out.push(b);
  }
  return out;
}

/** The source seconds of a caption's words (by index) in the clip it was spoken in, or null when it is not linked. */
export function captionWordSeconds(doc: Pick<Doc, 'settings'>, caption: Clip, indices?: readonly number[]): { clip: string; spans: [number, number][] } | null {
  const link = caption.caption;
  if (!link) return null;
  const fps = doc.settings.fps;
  const pick = indices ?? link.words.map((_, i) => i);
  const spans: [number, number][] = [];
  for (const i of pick) {
    const w = link.words[i];
    if (!w) continue;
    spans.push([framesToSeconds(w[0], fps), framesToSeconds(w[1], fps)]);
  }
  return { clip: link.clip, spans };
}

// ------------------------------------------------------------------ voice detection

/** Activity hop: one RMS value per 10 ms. */
export const ACTIVITY_HOP = 0.01;

/** RMS level (dBFS) of each 10 ms of mono samples. */
export function rmsLevels(samples: Float32Array, sampleRate: number, hop = ACTIVITY_HOP): Float32Array {
  const n = Math.max(1, Math.round(sampleRate * hop));
  const count = Math.ceil(samples.length / n);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    let sum = 0;
    const end = Math.min(samples.length, (i + 1) * n);
    for (let j = i * n; j < end; j += 1) sum += samples[j] * samples[j];
    const rms = Math.sqrt(sum / Math.max(1, end - i * n));
    out[i] = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
  }
  return out;
}

export interface SpeechOptions {
  /** Fixed threshold in dBFS; left out, it adapts to the file (its noise floor plus 12 dB, kept between -50 and -24). */
  threshold?: number;
  /** Activity shorter than this is dropped (a click, not a word). */
  minSpeech?: number;
  /** Gaps shorter than this are filled (between words). */
  bridge?: number;
}

/**
 * Where the voice is, in seconds of the file: 10 ms RMS levels above a threshold, short gaps between
 * words bridged and short blips dropped. Deterministic, so the preview and the export get the same.
 */
export function speechSpans(levels: Float32Array, hop = ACTIVITY_HOP, o: SpeechOptions = {}): [number, number][] {
  if (!levels.length) return [];
  let threshold = o.threshold;
  if (threshold === undefined) {
    const sorted = Float32Array.from(levels).sort();
    const floor = sorted[Math.floor(sorted.length * 0.2)];
    threshold = Math.min(-24, Math.max(-50, floor + 12));
  }
  const minSpeech = o.minSpeech ?? 0.1;
  const bridge = o.bridge ?? 0.25;
  const raw: [number, number][] = [];
  let start = -1;
  for (let i = 0; i <= levels.length; i += 1) {
    const on = i < levels.length && levels[i] >= threshold;
    if (on && start < 0) start = i;
    if (!on && start >= 0) {
      raw.push([start * hop, i * hop]);
      start = -1;
    }
  }
  const merged: [number, number][] = [];
  for (const s of raw) {
    const last = merged[merged.length - 1];
    if (last && s[0] - last[1] < bridge) last[1] = s[1];
    else merged.push([s[0], s[1]]);
  }
  return merged.filter(([a, b]) => b - a >= minSpeech).map(([a, b]) => [round3(a), round3(b)]);
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

// ------------------------------------------------------------------ ducking

/** Speech in each media file (seconds), by media id: what the voice detection found. */
export type SpeechMap = ReadonlyMap<string, readonly (readonly [number, number])[]>;

/** A gain envelope: [timeline frame (fractional), gain] points in time order; 1 before the first and after the last. */
export type Envelope = [number, number][];

/** The clips on a track whose sound is heard (the voice of a ducking). */
function soundingClips(doc: Doc, trackId: string): Clip[] {
  if (!trackAudible(doc, trackId)) return [];
  const track = doc.tracks.find((t) => t.id === trackId);
  return doc.clips.filter((c) => {
    if (c.trackId !== trackId || !c.mediaId || c.hold || c.reverse || c.muted) return false;
    if (track?.kind === 'video' && c.audioDetached) return false;
    const m = doc.media.find((x) => x.id === c.mediaId);
    return Boolean(m && m.kind !== 'image' && m.probe.hasAudio);
  });
}

/** Where the voice track has speech, as merged timeline frame spans (fractional). */
export function voiceOnTimeline(doc: Doc, voiceTrackId: string, speech: SpeechMap): [number, number][] {
  const fps = doc.settings.fps;
  const spans: [number, number][] = [];
  for (const clip of soundingClips(doc, voiceTrackId)) {
    for (const [a, b] of speech.get(clip.mediaId!) ?? []) {
      const s = sourceSpanOnTimeline(clip, a, b, fps);
      if (s) spans.push(s);
    }
  }
  spans.sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push([s[0], s[1]]);
  }
  return out;
}

/** The gain a ducking lowers to (amount in dB). */
export function duckGain(amountDb: number): number {
  return 10 ** (amountDb / 20);
}

/**
 * The ducking envelope of a track: down to the ducking's gain from `attack` before each stretch of
 * speech until it starts, held while it lasts, back up over `release` after it ends. Stretches whose
 * ramps would meet stay down in between. Null when the track has no ducking.
 */
export function duckEnvelope(doc: Doc, track: Pick<Track, 'duck'>, speech: SpeechMap): Envelope | null {
  const d = track.duck;
  if (!d || !doc.tracks.some((t) => t.id === d.voice)) return null;
  const fps = doc.settings.fps;
  const A = (d.attack / 1000) * secondsToFrames(1, fps);
  const R = (d.release / 1000) * secondsToFrames(1, fps);
  const g = duckGain(d.amount);
  const groups: [number, number][] = [];
  for (const [a, b] of voiceOnTimeline(doc, d.voice, speech)) {
    const last = groups[groups.length - 1];
    if (last && a - A <= last[1] + R) last[1] = Math.max(last[1], b);
    else groups.push([a, b]);
  }
  const pts: Envelope = [];
  for (const [a, b] of groups) pts.push([a - A, 1], [a, g], [b, g], [b + R, 1]);
  return pts.length ? pts : null;
}

/** The envelope's gain at a (fractional) timeline frame: straight lines between points, 1 outside. */
export function envelopeAt(env: Envelope | null | undefined, frame: number): number {
  if (!env || !env.length || frame < env[0][0] || frame >= env[env.length - 1][0]) return 1;
  // The last point at or before the frame (binary search), then a straight line to the next.
  let lo = 0;
  let hi = env.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (env[mid][0] <= frame) lo = mid;
    else hi = mid - 1;
  }
  const [x0, y0] = env[lo];
  const [x1, y1] = env[lo + 1];
  return x1 > x0 ? y0 + ((frame - x0) * (y1 - y0)) / (x1 - x0) : y1;
}

/**
 * The same envelope as an ffmpeg expression of the timeline frame `T` (an expression string), for the
 * part [from, to) of the timeline: one term per straight piece that touches it, each `gte*lt*line`,
 * so its value is exactly envelopeAt's. Commas are escaped for a filter argument. Null when the
 * envelope is 1 all through [from, to).
 */
export function envelopeExpr(env: Envelope | null | undefined, T: string, from: number, to: number): string | null {
  if (!env || env.length < 2) return null;
  const terms: string[] = [];
  let any = false;
  const num = (x: number) => String(Number(x.toFixed(9)));
  for (let i = 0; i + 1 < env.length; i += 1) {
    const [x0, y0] = env[i];
    const [x1, y1] = env[i + 1];
    if (x1 <= x0 || x1 <= from || x0 >= to) continue;
    if (y0 !== 1 || y1 !== 1) any = true;
    const line = y0 === y1 ? num(y0) : `(${num(y0)}+(${T}-${num(x0)})*${num((y1 - y0) / (x1 - x0))})`;
    terms.push(`gte(${T}\\,${num(x0)})*lt(${T}\\,${num(x1)})*${line}`);
  }
  if (!any) return null;
  const first = num(env[0][0]);
  const last = num(env[env.length - 1][0]);
  // Outside the envelope (before its first point, from its last) the gain is 1.
  terms.push(`lt(${T}\\,${first})`, `gte(${T}\\,${last})`);
  return `(${terms.join('+')})`;
}

/** Every ducked track's envelope, by track id. */
export function duckEnvelopes(doc: Doc, speech: SpeechMap): Map<string, Envelope> {
  const out = new Map<string, Envelope>();
  for (const t of doc.tracks) {
    const env = t.duck ? duckEnvelope(doc, t, speech) : null;
    if (env) out.set(t.id, env);
  }
  return out;
}

/** Media files whose speech a ducking needs (the clips on every voice track). */
export function voiceMediaIds(doc: Doc): string[] {
  const ids = new Set<string>();
  for (const t of doc.tracks) {
    if (!t.duck) continue;
    for (const c of soundingClips(doc, t.duck.voice)) ids.add(c.mediaId!);
  }
  return [...ids];
}

/**
 * The audio kit's gain for a clip at a (fractional) timeline frame: its bleeps (0 inside) times its
 * track's ducking. The preview multiplies it into clipGainAt; the export builds the same factors.
 */
export function audioKitGainAt(doc: Doc, clip: Clip, frame: number, envelopes: ReadonlyMap<string, Envelope>): number {
  return bleepGainAt(clip, frame, doc.settings.fps) * envelopeAt(envelopes.get(clip.trackId), frame);
}

// ------------------------------------------------------------------ beats

export interface BeatResult {
  bpm: number;
  /** Beat times in seconds of the file (the drops are not in this list). */
  beats: number[];
  /** The beats guessed to be drops (guessDrops), seconds of the file. */
  drops: number[];
}

export type MarkerKind = 'beat' | 'drop';

/**
 * Beats in mono samples: an onset curve (rises in low and high band energy, every ~11.6 ms), the tempo
 * from its autocorrelation (60 to 200 BPM, leaning to 120), then beats placed by dynamic programming
 * (Ellis 2007): each beat on a strong onset about one beat after the last. Plain JS, no native code.
 */
export function detectBeats(samples: Float32Array, sampleRate: number): BeatResult {
  const hop = Math.max(1, Math.round(sampleRate * 0.0116));
  const frames = Math.floor(samples.length / hop);
  if (frames < 16) return { bpm: 0, beats: [], drops: [] };
  // Two bands by one-pole filters: lows (kick, bass) and highs (clicks, hats, snare).
  const aL = Math.exp((-2 * Math.PI * 200) / sampleRate);
  const aH = Math.exp((-2 * Math.PI * 2000) / sampleRate);
  let low = 0;
  let lp2 = 0;
  const eLow = new Float64Array(frames);
  const eHigh = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let sl = 0;
    let sh = 0;
    for (let j = f * hop; j < (f + 1) * hop; j += 1) {
      const x = samples[j];
      low = (1 - aL) * x + aL * low;
      lp2 = (1 - aH) * x + aH * lp2;
      const high = x - lp2;
      sl += low * low;
      sh += high * high;
    }
    eLow[f] = Math.log(1e-9 + sl / hop);
    eHigh[f] = Math.log(1e-9 + sh / hop);
  }
  const onset = new Float64Array(frames);
  for (let f = 1; f < frames; f += 1) onset[f] = Math.max(0, eLow[f] - eLow[f - 1]) + Math.max(0, eHigh[f] - eHigh[f - 1]);
  // Take away the local mean (about half a second) so a loud passage does not look like one long onset.
  const win = Math.max(1, Math.round(0.25 / (hop / sampleRate)));
  const prefix = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f += 1) prefix[f + 1] = prefix[f] + onset[f];
  const env = new Float64Array(frames);
  let sd = 0;
  for (let f = 0; f < frames; f += 1) {
    const a = Math.max(0, f - win);
    const b = Math.min(frames, f + win + 1);
    env[f] = Math.max(0, onset[f] - (prefix[b] - prefix[a]) / (b - a));
    sd += env[f] * env[f];
  }
  sd = Math.sqrt(sd / frames) || 1;
  for (let f = 0; f < frames; f += 1) env[f] /= sd;
  // Tempo: autocorrelation weighted toward 120 BPM (one octave either way loses about half).
  const fr = sampleRate / hop;
  const minLag = Math.max(1, Math.floor((60 / 200) * fr));
  const maxLag = Math.min(frames - 1, Math.ceil((60 / 60) * fr));
  let best = -1;
  let bestLag = 0;
  const score = new Float64Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag + 1 && lag < frames; lag += 1) {
    let s = 0;
    for (let f = lag; f < frames; f += 1) s += env[f] * env[f - lag];
    score[lag] = s / (frames - lag);
  }
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const bpm = (60 * fr) / lag;
    const w = Math.exp(-0.5 * (Math.log2(bpm / 120) / 1) ** 2);
    const s = score[lag] * w;
    if (s > best) {
      best = s;
      bestLag = lag;
    }
  }
  if (bestLag === 0 || best <= 0) return { bpm: 0, beats: [], drops: [] };
  // Sub-frame lag (a parabola through the peak and its neighbours).
  const y0 = score[bestLag - 1] ?? score[bestLag];
  const y1 = score[bestLag];
  const y2 = score[bestLag + 1] ?? score[bestLag];
  const den = y0 - 2 * y1 + y2;
  const period = bestLag + (den < 0 ? (0.5 * (y0 - y2)) / den : 0);
  // Beats: dynamic programming over the onset curve.
  const tight = 100;
  const cum = new Float64Array(frames);
  const back = new Int32Array(frames).fill(-1);
  for (let f = 0; f < frames; f += 1) {
    let bestPrev = -1;
    let bestVal = 0;
    const lo = Math.max(0, Math.floor(f - 2 * period));
    const hi = Math.floor(f - period / 2);
    for (let p = lo; p <= hi; p += 1) {
      const v = cum[p] - tight * Math.log((f - p) / period) ** 2;
      if (bestPrev < 0 || v > bestVal) {
        bestVal = v;
        bestPrev = p;
      }
    }
    cum[f] = env[f] + (bestPrev >= 0 ? bestVal : 0);
    back[f] = bestPrev;
  }
  // Start from the best score in the last beat period and follow the links back.
  let f = frames - 1;
  let top = -Infinity;
  for (let k = Math.max(0, Math.floor(frames - period)); k < frames; k += 1) {
    if (cum[k] > top) {
      top = cum[k];
      f = k;
    }
  }
  const idx: number[] = [];
  while (f >= 0) {
    idx.push(f);
    f = back[f];
  }
  idx.reverse();
  const all = idx.filter((i) => env[i] > 0.05 || idx.length < 4).map((i) => round3((i * hop) / sampleRate));
  const drops = guessDrops(samples, sampleRate, all);
  const isDrop = new Set(drops);
  return { bpm: Math.round(((60 * fr) / period) * 10) / 10, beats: all.filter((b) => !isDrop.has(b)), drops };
}

/** The rules of guessDrops (seconds and dB). */
export const DROP_RULES = {
  /** The stretch before a beat that is compared (the build-up or quiet part). */
  before: 4,
  /** The stretch after it (the drop itself). */
  after: 2,
  /** How much louder the stretch after must be: the mean of the whole band's and the low band's rise. */
  minRise: 6,
  /** The whole band alone must rise at least this much too. */
  minRiseAll: 3,
  /** The stretch after must be within this much of the music's loud level (its 90th percentile). */
  loudWithin: 6,
  /** Frames this far under the loud level are silence; a stretch before that is mostly silence is music starting, not a drop. */
  silence: 40,
  /** Drops at least this far apart (the strongest wins). */
  minSpacing: 8,
} as const;

/**
 * Guess which beats are drops: a drop is where the music suddenly gets louder and fuller
 * after a build-up or a quieter part. Short-term energy every 50 ms, of the whole band and of the low
 * band (under 150 Hz: kick and bass, which a build-up usually leaves out), is compared over the
 * DROP_RULES.before seconds before each beat and the DROP_RULES.after seconds after it, in dB. A beat
 * is a candidate when the mean of the two rises is at least minRise dB (the whole band at least
 * minRiseAll), the part after it is near the music's loud level, and the part before is not mostly
 * silence (music starting is not a drop; a short gap before a drop is fine). The strongest candidates win, at least minSpacing seconds apart.
 * Returns the chosen beat times (taken from `beats`), in order.
 */
export function guessDrops(samples: Float32Array, sampleRate: number, beats: readonly number[]): number[] {
  const R = DROP_RULES;
  const hop = Math.max(1, Math.round(sampleRate * 0.05));
  /** One frame of energy, in seconds (the hop as the file's rate makes it, so long files never drift). */
  const step = hop / sampleRate;
  const n = Math.floor(samples.length / hop);
  if (n < 8 || !beats.length) return [];
  const a = Math.exp((-2 * Math.PI * 150) / sampleRate);
  let l1 = 0;
  let l2 = 0;
  const pAll = new Float64Array(n + 1);
  const pLow = new Float64Array(n + 1);
  const frameAll = new Float64Array(n);
  for (let f = 0; f < n; f += 1) {
    let sa = 0;
    let sl = 0;
    for (let j = f * hop; j < (f + 1) * hop; j += 1) {
      const x = samples[j];
      l1 = (1 - a) * x + a * l1;
      l2 = (1 - a) * l1 + a * l2;
      sa += x * x;
      sl += l2 * l2;
    }
    frameAll[f] = sa / hop;
    pAll[f + 1] = pAll[f] + sa / hop;
    pLow[f + 1] = pLow[f] + sl / hop;
  }
  const dB = (p: number) => 10 * Math.log10(p + 1e-12);
  const mean = (prefix: Float64Array, from: number, to: number) => {
    const x = Math.max(0, Math.min(n, Math.round(from / step)));
    const y = Math.max(0, Math.min(n, Math.round(to / step)));
    return y > x ? (prefix[y] - prefix[x]) / (y - x) : 0;
  };
  const sorted = Float64Array.from(frameAll).sort();
  const loud = dB(sorted[Math.min(n - 1, Math.floor(n * 0.9))]);
  // Silent frames counted up to each frame, to tell music starting from a drop.
  const quiet = new Int32Array(n + 1);
  for (let f = 0; f < n; f += 1) quiet[f + 1] = quiet[f] + (dB(frameAll[f]) < loud - R.silence ? 1 : 0);
  const mostlySilent = (from: number, to: number) => {
    const x = Math.max(0, Math.round(from / step));
    const y = Math.max(x, Math.min(n, Math.round(to / step)));
    return y === x || (quiet[y] - quiet[x]) * 2 > y - x;
  };
  const seconds = n * step;
  const found: { at: number; score: number }[] = [];
  for (const t of beats) {
    if (t < 1 || t > seconds - 0.5) continue;
    const bAll = dB(mean(pAll, t - R.before, t - step));
    const aAll = dB(mean(pAll, t, t + R.after));
    if (mostlySilent(t - R.before, t - step) || aAll < loud - R.loudWithin) continue;
    const riseAll = aAll - bAll;
    const riseLow = dB(mean(pLow, t, t + R.after)) - dB(mean(pLow, t - R.before, t - step));
    const score = (riseAll + Math.min(riseLow, 40)) / 2;
    if (riseAll >= R.minRiseAll && score >= R.minRise) found.push({ at: t, score });
  }
  found.sort((x, y) => y.score - x.score);
  const chosen: number[] = [];
  for (const c of found) if (chosen.every((d) => Math.abs(d - c.at) >= R.minSpacing)) chosen.push(c.at);
  return chosen.sort((x, y) => x - y);
}

/** A marker on a clip where it is on the timeline now: its frame (rounded), its kind, its footage seconds. */
export interface ClipMarker {
  frame: number;
  kind: MarkerKind;
  at: number;
}

/** A clip's beat and drop markers on the timeline, in time order; only those whose footage shows. */
export function clipMarkers(clip: Clip, fps: number): ClipMarker[] {
  const out: ClipMarker[] = [];
  const add = (list: readonly number[] | undefined, kind: MarkerKind) => {
    for (const s of list ?? []) {
      const src = secondsToFrames(s, fps);
      if (src < clip.in || src >= clip.out) continue;
      const t = Math.round(sourceToTimeline(clip, src));
      if (t >= clip.start && t < clipEnd(clip)) out.push({ frame: t, kind, at: s });
    }
  };
  add(clip.audioKit?.beats, 'beat');
  add(clip.audioKit?.drops, 'drop');
  return out.sort((a, b) => a.frame - b.frame);
}

/** A clip's beat markers (not its drops) as timeline frames (rounded), only those whose footage shows. */
export function clipBeatFrames(clip: Clip, fps: number): number[] {
  return clipMarkers(clip, fps).filter((m) => m.kind === 'beat').map((m) => m.frame);
}

/** A clip's drop markers as timeline frames (rounded), only those whose footage shows. */
export function clipDropFrames(clip: Clip, fps: number): number[] {
  return clipMarkers(clip, fps).filter((m) => m.kind === 'drop').map((m) => m.frame);
}

/** Every beat and drop marker on the timeline (sorted, each frame once): what snapping to beats snaps to. */
export function timelineBeats(doc: Doc): number[] {
  const set = new Set<number>();
  for (const c of doc.clips) for (const m of clipMarkers(c, doc.settings.fps)) set.add(m.frame);
  return [...set].sort((a, b) => a - b);
}

/** Every drop marker on the timeline (sorted, each frame once): what "Cut to the beat" on drops uses. */
export function timelineDrops(doc: Doc): number[] {
  const set = new Set<number>();
  for (const c of doc.clips) for (const f of clipDropFrames(c, doc.settings.fps)) set.add(f);
  return [...set].sort((a, b) => a - b);
}

/** Whether the clip has a beat or drop marker. */
export function hasMarkers(clip: Pick<Clip, 'audioKit'>): boolean {
  return Boolean(clip.audioKit?.beats?.length || clip.audioKit?.drops?.length);
}

/** The nearest beat to a frame within `within` frames, or null. */
export function snapToBeat(beats: readonly number[], frame: number, within: number): number | null {
  let best: number | null = null;
  for (const b of beats) {
    if (Math.abs(b - frame) <= within && (best === null || Math.abs(b - frame) < Math.abs(best - frame))) best = b;
  }
  return best;
}

/** Add one beat (source seconds) to a sorted list; a beat within 50 ms of another replaces it. */
export function addBeat(beats: readonly number[], at: number): number[] {
  return [...beats.filter((b) => Math.abs(b - at) >= 0.05), round3(at)].sort((a, b) => a - b);
}

/** A clip's markers as the two lists a setClipAudioKit command takes. */
export type MarkerLists = { beats: number[]; drops: number[] };

const listsOf = (kit: Pick<ClipAudioKit, 'beats' | 'drops'> | undefined): MarkerLists => ({ beats: [...(kit?.beats ?? [])], drops: [...(kit?.drops ?? [])] });

/** Add a beat or a drop (source seconds); any marker within 50 ms of it, of either kind, is replaced. */
export function addMarker(kit: Pick<ClipAudioKit, 'beats' | 'drops'> | undefined, at: number, kind: MarkerKind): MarkerLists {
  const l = listsOf(kit);
  const keep = (x: number) => Math.abs(x - at) >= 0.05;
  const beats = l.beats.filter(keep);
  const drops = l.drops.filter(keep);
  (kind === 'drop' ? drops : beats).push(round3(at));
  return { beats: beats.sort((a, b) => a - b), drops: drops.sort((a, b) => a - b) };
}

/** The marker nearest `at` (source seconds) within `within` seconds, or null. */
export function nearestMarker(kit: Pick<ClipAudioKit, 'beats' | 'drops'> | undefined, at: number, within: number): { at: number; kind: MarkerKind } | null {
  let best: { at: number; kind: MarkerKind } | null = null;
  for (const [list, kind] of [[kit?.beats, 'beat'], [kit?.drops, 'drop']] as const) {
    for (const x of list ?? []) if (Math.abs(x - at) <= within && (!best || Math.abs(x - at) < Math.abs(best.at - at))) best = { at: x, kind };
  }
  return best;
}

/** Make the marker at exactly `at` (source seconds, as stored) a beat or a drop; null when there is none. */
export function setBeatKind(kit: Pick<ClipAudioKit, 'beats' | 'drops'> | undefined, at: number, kind: MarkerKind): MarkerLists | null {
  const l = listsOf(kit);
  if (!l.beats.includes(at) && !l.drops.includes(at)) return null;
  const beats = l.beats.filter((x) => x !== at);
  const drops = l.drops.filter((x) => x !== at);
  (kind === 'drop' ? drops : beats).push(at);
  return { beats: beats.sort((a, b) => a - b), drops: drops.sort((a, b) => a - b) };
}

/** Take the marker at exactly `at` (source seconds, as stored) off. */
export function removeBeat(kit: Pick<ClipAudioKit, 'beats' | 'drops'> | undefined, at: number): MarkerLists {
  const l = listsOf(kit);
  return { beats: l.beats.filter((x) => x !== at), drops: l.drops.filter((x) => x !== at) };
}

/**
 * "Cut my clips to the beat": the clips of one track in time order, laid end to end from the first
 * one's start, each ending on a beat. A clip ends on the `every`-th beat after its start when its
 * footage is long enough, else on the last beat it reaches; a clip shorter than one beat keeps its
 * length. Returns each clip's new start and length (timeline frames), in order.
 */
export function beatCuts(clips: readonly Clip[], beats: readonly number[], every = 1): { id: string; start: number; length: number }[] {
  const list = [...clips].sort((a, b) => a.start - b.start);
  const out: { id: string; start: number; length: number }[] = [];
  let cursor = list.length ? list[0].start : 0;
  for (const c of list) {
    const len = clipLength(c);
    const after = beats.filter((b) => b > cursor);
    const fits = after.filter((b) => b <= cursor + len);
    let end: number;
    if (after.length >= every && after[every - 1] <= cursor + len) end = after[every - 1];
    else if (fits.length) end = fits[fits.length - 1];
    else end = cursor + len;
    out.push({ id: c.id, start: cursor, length: end - cursor });
    cursor = end;
  }
  return out;
}

// ------------------------------------------------------------------ checking (commands and files)

type Fail = (message: string) => never;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const MAX_SEC = 24 * 3600;

function onlyKeys(o: Record<string, unknown>, keys: readonly string[], at: string, fail: Fail): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(`${at} has an unknown field "${k}".`);
}

export function bleepsShape(v: unknown, at: string, fail: Fail): Bleep[] {
  if (!Array.isArray(v)) fail(`${at} must be a list.`);
  if (v.length > AUDIO_KIT_LIMITS.maxBleeps) fail(`${at} has more than ${AUDIO_KIT_LIMITS.maxBleeps} bleeps.`);
  return v.map((x, i) => {
    if (!isObj(x)) fail(`${at}[${i}] must be an object.`);
    onlyKeys(x, ['from', 'to', 'mode'], `${at}[${i}]`, fail);
    if (!finite(x.from) || !finite(x.to) || x.from < 0 || x.to > MAX_SEC || x.to <= x.from) fail(`${at}[${i}] must have a from and a later to, in seconds.`);
    if (x.mode !== undefined && x.mode !== 'silence' && x.mode !== 'tone') fail(`${at}[${i}].mode must be "tone" or "silence".`);
    const b: Bleep = { from: x.from as number, to: x.to as number };
    if (x.mode === 'silence') b.mode = 'silence';
    return b;
  });
}

export function beatsShape(v: unknown, at: string, fail: Fail): number[] {
  if (!Array.isArray(v)) fail(`${at} must be a list.`);
  if (v.length > AUDIO_KIT_LIMITS.maxBeats) fail(`${at} has more than ${AUDIO_KIT_LIMITS.maxBeats} beats.`);
  const out = v.map((x, i) => {
    if (!finite(x) || x < 0 || x > MAX_SEC) fail(`${at}[${i}] must be a time in seconds.`);
    return x as number;
  });
  for (let i = 1; i < out.length; i += 1) if (out[i] < out[i - 1]) fail(`${at} must be in time order.`);
  return out;
}

/** A clip's audioKit field from a file or a command; undefined when it holds nothing. */
export function clipAudioKitShape(v: unknown, at: string, fail: Fail): ClipAudioKit | undefined {
  if (!isObj(v)) fail(`${at} must be an object.`);
  onlyKeys(v, ['bleeps', 'beats', 'drops', 'bpm', 'enhance'], at, fail);
  const out: ClipAudioKit = {};
  if (v.bleeps !== undefined) {
    const b = bleepsShape(v.bleeps, `${at}.bleeps`, fail);
    if (b.length) out.bleeps = b;
  }
  if (v.beats !== undefined) {
    const b = beatsShape(v.beats, `${at}.beats`, fail);
    if (b.length) out.beats = b;
  }
  if (v.drops !== undefined) {
    const d = beatsShape(v.drops, `${at}.drops`, fail);
    if (d.length) out.drops = d;
  }
  if (v.bpm !== undefined) {
    if (!finite(v.bpm) || v.bpm < 0 || v.bpm > 1000) fail(`${at}.bpm must be a tempo in beats per minute.`);
    if (v.bpm > 0) out.bpm = v.bpm;
  }
  if (v.enhance !== undefined) {
    if (typeof v.enhance !== 'boolean') fail(`${at}.enhance must be true or false.`);
    if (v.enhance) out.enhance = true;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A track's ducking from a file or a command (filled in with the defaults). */
export function duckShape(v: unknown, at: string, fail: Fail): Ducking {
  if (!isObj(v)) fail(`${at} must be an object.`);
  onlyKeys(v, ['voice', 'amount', 'attack', 'release'], at, fail);
  if (typeof v.voice !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.voice)) fail(`${at}.voice must be a track id.`);
  const num = (x: unknown, name: string, lo: number, hi: number, def: number) => {
    if (x === undefined) return def;
    if (!finite(x) || x < lo || x > hi) fail(`${at}.${name} must be between ${lo} and ${hi}.`);
    return x as number;
  };
  return {
    voice: v.voice as string,
    amount: num(v.amount, 'amount', AUDIO_KIT_LIMITS.minAmount, AUDIO_KIT_LIMITS.maxAmount, DUCK_DEFAULTS.amount),
    attack: num(v.attack, 'attack', 0, AUDIO_KIT_LIMITS.maxAttack, DUCK_DEFAULTS.attack),
    release: num(v.release, 'release', 0, AUDIO_KIT_LIMITS.maxRelease, DUCK_DEFAULTS.release),
  };
}

// ------------------------------------------------------------------ commands

export interface SetClipAudioKit {
  type: 'setClipAudioKit';
  clipId: string;
  /** The clip's whole list (null or [] removes them). Fields left out stay as they are. */
  bleeps?: Bleep[] | null;
  beats?: number[] | null;
  /** Drop markers: the whole list, like beats. */
  drops?: number[] | null;
  bpm?: number | null;
  enhance?: boolean;
}

export interface SetTrackDucking {
  type: 'setTrackDucking';
  trackId: string;
  ducking: Ducking | null;
}

const err = (m: string): never => {
  throw new CommandError(m);
};

/** Check a setClipAudioKit command from an untrusted caller (validate.ts calls this). */
export function validateSetClipAudioKit(o: Record<string, unknown>): SetClipAudioKit {
  onlyKeys(o, ['type', 'clipId', 'bleeps', 'beats', 'drops', 'bpm', 'enhance'], 'Command "setClipAudioKit"', err);
  if (typeof o.clipId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(o.clipId)) err('clipId must be an id.');
  const body: SetClipAudioKit = { type: 'setClipAudioKit', clipId: o.clipId as string };
  if (o.bleeps !== undefined) body.bleeps = o.bleeps === null ? null : bleepsShape(o.bleeps, 'bleeps', err);
  if (o.beats !== undefined) body.beats = o.beats === null ? null : beatsShape(o.beats, 'beats', err);
  if (o.drops !== undefined) body.drops = o.drops === null ? null : beatsShape(o.drops, 'drops', err);
  if (o.bpm !== undefined) {
    if (o.bpm !== null && (!finite(o.bpm) || o.bpm < 0 || o.bpm > 1000)) err('bpm must be a tempo in beats per minute.');
    body.bpm = o.bpm as number | null;
  }
  if (o.enhance !== undefined) {
    if (typeof o.enhance !== 'boolean') err('enhance must be true or false.');
    body.enhance = o.enhance as boolean;
  }
  if (body.bleeps === undefined && body.beats === undefined && body.drops === undefined && body.bpm === undefined && body.enhance === undefined) err('Nothing to change.');
  return body;
}

/** Check a setTrackDucking command from an untrusted caller. */
export function validateSetTrackDucking(o: Record<string, unknown>): SetTrackDucking {
  onlyKeys(o, ['type', 'trackId', 'ducking'], 'Command "setTrackDucking"', err);
  if (typeof o.trackId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(o.trackId)) err('trackId must be an id.');
  if (!Object.hasOwn(o, 'ducking')) err('Command "setTrackDucking" is missing "ducking".');
  return { type: 'setTrackDucking', trackId: o.trackId as string, ducking: o.ducking === null ? null : duckShape(o.ducking, 'ducking', err) };
}

function clipName(doc: Doc, clip: Clip): string {
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  const name = m?.name ?? 'the clip';
  return `"${name.length > 40 ? `${name.slice(0, 39)}…` : name}"`;
}

/** Apply setClipAudioKit (apply.ts calls this). */
export function applySetClipAudioKit(doc: Doc, body: SetClipAudioKit, author: Author): Doc {
  const clip = doc.clips.find((c) => c.id === body.clipId) ?? err('No clip with that id (it may have been deleted).');
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  if (!m || m.kind === 'image' || !m.probe.hasAudio) err(`${clip.mediaId ? clipName(doc, clip) : 'Captions and text'} ${clip.mediaId ? 'has' : 'have'} no audio. Pick a clip with sound.`);
  if ((body.bleeps?.length || body.enhance) && clip.audioDetached) err(`The audio of ${clipName(doc, clip)} is on its own track. Change that audio clip instead.`);
  const kit: ClipAudioKit = { ...(clip.audioKit ?? {}) };
  const limit = m!.probe.durationSec + 1;
  if (body.bleeps !== undefined) {
    if (body.bleeps?.some((b) => b.from > limit)) err('A bleep is past the end of the footage. Pick times inside the clip.');
    if (body.bleeps?.some((b) => b.to - b.from < AUDIO_KIT_LIMITS.minBleep)) err('A bleep must be at least 0.02 s long.');
    if (body.bleeps?.length) kit.bleeps = mergeBleeps([], body.bleeps);
    else delete kit.bleeps;
  }
  if (body.beats !== undefined) {
    if (body.beats?.length) kit.beats = body.beats.filter((b) => b <= limit);
    else delete kit.beats;
  }
  if (body.drops !== undefined) {
    if (body.drops?.length) kit.drops = body.drops.filter((b) => b <= limit);
    else delete kit.drops;
  }
  if (body.beats !== undefined || body.drops !== undefined) {
    // A marker is a beat or a drop, never both: a beat within 50 ms of a drop goes.
    if (kit.beats && kit.drops) kit.beats = kit.beats.filter((b) => kit.drops!.every((d) => Math.abs(d - b) >= 0.05));
    if (!kit.beats?.length) delete kit.beats;
    if (!kit.beats?.length && !kit.drops?.length) delete kit.bpm;
  }
  if (body.bpm !== undefined) {
    if (body.bpm) kit.bpm = body.bpm;
    else delete kit.bpm;
  }
  if (body.enhance !== undefined) {
    if (body.enhance) kit.enhance = true;
    else delete kit.enhance;
  }
  const next: Clip = { ...clip, editedBy: author };
  if (Object.keys(kit).length) next.audioKit = kit;
  else delete next.audioKit;
  return { ...doc, clips: doc.clips.map((c) => (c.id === clip.id ? next : c)) };
}

/** Apply setTrackDucking (apply.ts calls this). */
export function applySetTrackDucking(doc: Doc, body: SetTrackDucking): Doc {
  const track = doc.tracks.find((t) => t.id === body.trackId) ?? err('No track with that id.');
  if (track.kind !== 'audio' && track.kind !== 'video') err('Text and captions tracks have no audio. Pick an audio track.');
  const next: Track = { ...track };
  if (body.ducking) {
    const voice = doc.tracks.find((t) => t.id === body.ducking!.voice) ?? err('The voice track does not exist. Pick another track.');
    if (voice.id === track.id) err('A track cannot duck under its own voice. Pick another track for the voice.');
    if (voice.kind !== 'audio' && voice.kind !== 'video') err(`"${voice.name}" has no audio. Pick an audio or video track for the voice.`);
    // Two tracks ducking under each other would never come back up.
    if (voice.duck?.voice === track.id) err(`"${voice.name}" already ducks under "${track.name}". Turn that off first.`);
    next.duck = { ...body.ducking };
  } else delete next.duck;
  return { ...doc, tracks: doc.tracks.map((t) => (t.id === track.id ? next : t)) };
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** History lines. */
export function describeAudioKit(doc: Doc, body: SetClipAudioKit | SetTrackDucking): string {
  if (body.type === 'setTrackDucking') {
    const track = doc.tracks.find((t) => t.id === body.trackId);
    const name = `"${track?.name ?? 'the track'}"`;
    if (!body.ducking) return `Turned off ducking on ${name}`;
    const voice = doc.tracks.find((t) => t.id === body.ducking!.voice);
    return `${track?.duck ? 'Changed ducking on' : 'Ducked'} ${name} under "${voice?.name ?? 'the voice'}" (${body.ducking.amount} dB)`;
  }
  const clip = doc.clips.find((c) => c.id === body.clipId);
  const name = clip ? clipName(doc, clip) : 'the clip';
  const lines: string[] = [];
  if (body.bleeps !== undefined) {
    const before = clip?.audioKit?.bleeps?.length ?? 0;
    const after = body.bleeps?.length ?? 0;
    lines.push(after === 0 ? `Removed the bleeps from ${name}` : after > before ? `Bleeped ${plural(after - before, 'part')} of ${name}` : `Changed the bleeps of ${name}`);
  }
  if (body.beats !== undefined || body.drops !== undefined) lines.push(describeMarkers(clip?.audioKit, body, name));
  if (body.enhance !== undefined) lines.push(body.enhance ? `Enhanced the voice in ${name}` : `Turned off Enhance voice on ${name}`);
  return lines.join('. ') || `Changed the audio of ${name}`;
}

/**
 * The History line of a change to a clip's beat and drop markers, from the lists value by value: one
 * marker added, removed or switched (and nothing else changed) is named; anything else (a new
 * detection) says how many of each there are now.
 */
function describeMarkers(kit: ClipAudioKit | undefined, body: SetClipAudioKit, name: string): string {
  const b0 = kit?.beats ?? [];
  const d0 = kit?.drops ?? [];
  const b1 = body.beats === undefined ? b0 : body.beats ?? [];
  const d1 = body.drops === undefined ? d0 : body.drops ?? [];
  if (b1.length + d1.length === 0) return `Removed the beat markers from ${name}`;
  const minus = (a: readonly number[], b: readonly number[]) => a.filter((x) => !b.includes(x));
  const addB = minus(b1, b0);
  const delB = minus(b0, b1);
  const addD = minus(d1, d0);
  const delD = minus(d0, d1);
  const only = (list: number[]) => list.length === 1 && [addB, delB, addD, delD].every((l) => l === list || l.length === 0);
  if (only(addB)) return `Added a beat on ${name}`;
  if (only(addD)) return `Added a drop on ${name}`;
  if (only(delB)) return `Removed a beat from ${name}`;
  if (only(delD)) return `Removed a drop from ${name}`;
  const moved = (from: number[], to: number[], others: number[][]) => from.length === 1 && to.length === 1 && from[0] === to[0] && others.every((l) => l.length === 0);
  if (moved(delB, addD, [addB, delD])) return `Made a beat on ${name} a drop`;
  if (moved(delD, addB, [addD, delB])) return `Made a drop on ${name} a beat`;
  return d1.length ? `Marked ${plural(b1.length, 'beat')} and ${plural(d1.length, 'drop')} on ${name}` : `Marked ${plural(b1.length, 'beat')} on ${name}`;
}

/** What separating a clip's audio takes along: bleeps, beats and Enhance voice go to the audio clip. */
export function audioKitForSeparatedAudio(clip: Clip): ClipAudioKit | undefined {
  return clip.audioKit ? structuredClone(clip.audioKit) : undefined;
}

/** For read_project: a clip's audio kit as agents see it (timeline frames). */
export function audioKitInfo(doc: Doc, clip: Clip): { bleeps?: { start: number; end: number; mode: 'tone' | 'silence' }[]; beats?: number[]; drops?: number[]; bpm?: number; enhance?: true } | null {
  const kit = clip.audioKit;
  if (!kit) return null;
  const fps = doc.settings.fps;
  const out: { bleeps?: { start: number; end: number; mode: 'tone' | 'silence' }[]; beats?: number[]; drops?: number[]; bpm?: number; enhance?: true } = {};
  if (kit.bleeps?.length) out.bleeps = bleepSpans(clip, fps).map((s) => ({ start: Math.floor(s.from), end: Math.ceil(s.to), mode: s.tone ? 'tone' : 'silence' }));
  if (kit.beats?.length) out.beats = clipBeatFrames(clip, fps);
  if (kit.drops?.length) out.drops = clipDropFrames(clip, fps);
  if (kit.bpm) out.bpm = kit.bpm;
  if (kit.enhance) out.enhance = true;
  return out;
}
