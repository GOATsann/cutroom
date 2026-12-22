import type { Clip, Doc } from './types';
import { volumeAt } from './keyframes';
import { AUDIO_MAX_SPEED, curvePart, curveSourceOffset, curveSpeedAt, curveTimelineOffset, type SpeedCurve } from './speedCurve';

/** The parts of a clip that decide its timing. */
type Timing = Pick<Clip, 'in' | 'out'> & Partial<Pick<Clip, 'length' | 'speed' | 'reverse' | 'hold' | 'curve'>>;

/**
 * Timeline length in frames. Without `length` it is the source length
 * (`out - in`, normal speed); with it, the clip plays its source over that
 * many frames (faster or slower), or holds one frame that long.
 */
export function clipLength(clip: Timing): number {
  return clip.length ?? clip.out - clip.in;
}

export function clipEnd(clip: Timing & Pick<Clip, 'start'>): number {
  return clip.start + clipLength(clip);
}

/**
 * Playback speed: source frames per timeline frame (1 normal, 2 twice as fast, 0 for a held frame).
 * With a speed curve it is the clip's mean speed; speedAt gives the speed at a frame.
 */
export function clipSpeed(clip: Timing): number {
  if (clip.hold) return 0;
  return (clip.out - clip.in) / clipLength(clip);
}

/**
 * Timeline frame to clip-time (source) frame. Speed scales the offset, a
 * reversed clip counts back from its out, and a held frame is always its in.
 */
export function toClipTime(clip: Timing & Pick<Clip, 'start'>, timelineFrame: number): number {
  const k = timelineFrame - clip.start;
  if (clip.hold) return clip.in;
  const off = sourceOffsetAt(clip, k);
  return clip.reverse ? clip.out - 1 - off : clip.in + off;
}

/**
 * The whole source frames a clip has played k timeline frames in, in play order (toClipTime without
 * the in point or reversal): k times the speed, or along its speed curve, rounded down. The export
 * reads each frame's source frame from this.
 */
export function sourceOffsetAt(clip: Timing, k: number): number {
  if (clip.hold) return 0;
  if (clip.curve) return Math.floor(curveSourceOffset(clip, k) + 1e-9);
  return clip.length === undefined ? k : Math.floor((k * (clip.out - clip.in)) / clip.length + 1e-9);
}

/**
 * How many source frames (fractional) a clip has played k timeline frames in, in play order: k times
 * the speed, or along its speed curve. 0 for a held frame. The one map behind every other.
 */
export function playedFrames(clip: Timing, k: number): number {
  if (clip.hold) return 0;
  if (clip.curve) return curveSourceOffset(clip, k);
  return clip.length === undefined ? k : k * clipSpeed(clip);
}

/** The inverse of playedFrames: timeline frames (fractional) into the clip at which d source frames have played. */
export function playedToTimeline(clip: Timing, d: number): number {
  if (clip.hold) return 0;
  if (clip.curve) return curveTimelineOffset(clip, d);
  return clip.length === undefined ? d : d / clipSpeed(clip);
}

/** The speed (source frames per timeline frame) k timeline frames into a clip: constant, or along its curve. */
export function speedAt(clip: Timing, k: number): number {
  if (clip.hold) return 0;
  if (clip.curve) return curveSpeedAt(clip, k);
  return clipSpeed(clip);
}

/**
 * The fractional source frame (counted forwards from `in`, ignoring reverse) a forward clip shows at
 * fractional timeline frame t, and the inverse. Captions, linked audio and splits place things with these.
 */
export function sourcePos(clip: Timing & Pick<Clip, 'start'>, t: number): number {
  if (clip.curve && !clip.hold) return clip.in + curveSourceOffset(clip, t - clip.start);
  return clip.in + (t - clip.start) * clipSpeed(clip);
}
export function timelinePos(clip: Timing & Pick<Clip, 'start'>, x: number): number {
  if (clip.curve && !clip.hold) return clip.start + curveTimelineOffset(clip, x - clip.in);
  return clip.start + (x - clip.in) / clipSpeed(clip);
}

/**
 * A frame rate as an exact fraction. The NTSC rates people see as 23.976, 29.97, 59.94 (and 47.952,
 * 119.88) are 24000/1001, 30000/1001, 60000/1001: a project stores the short number, and every
 * conversion between frames and seconds goes through this, so frame n is at n × 1001 / 60000 s
 * (not n / 59.94, which drifts by a frame within hours and lands seeks just past frame edges).
 * Whole rates are n/1; any other rate is used as it is.
 */
export function fpsFraction(fps: number): { num: number; den: number } {
  const whole = Math.round(fps);
  if (Math.abs(fps - whole) < 1e-6) return { num: whole, den: 1 };
  const ntsc = Math.round(fps * 1.001);
  if (Math.abs(fps * 1.001 - ntsc) < 0.0015) return { num: ntsc * 1000, den: 1001 };
  return { num: fps, den: 1 };
}

/** The exact frame rate (60000/1001 for 59.94). */
export function exactFps(fps: number): number {
  const { num, den } = fpsFraction(fps);
  return num / den;
}

/** The rate as ffmpeg reads it: "60000/1001", "30". */
export function fpsArg(fps: number): string {
  const { num, den } = fpsFraction(fps);
  return den === 1 ? String(num) : `${num}/${den}`;
}

/** Frames at the project rate to seconds (exact for NTSC rates). */
export function framesToSeconds(frames: number, fps: number): number {
  const { num, den } = fpsFraction(fps);
  return (frames * den) / num;
}

/** Seconds to (fractional) frames at the project rate; the caller rounds. */
export function secondsToFrames(seconds: number, fps: number): number {
  const { num, den } = fpsFraction(fps);
  return (seconds * num) / den;
}

/** Fractional source position in seconds at a (fractional) timeline frame, for playback. */
export function sourceSeconds(clip: Timing & Pick<Clip, 'start'>, timelineFrame: number, fps: number): number {
  const k = timelineFrame - clip.start;
  if (clip.hold) return framesToSeconds(clip.in + 0.5, fps);
  if (clip.curve) {
    const d = curveSourceOffset(clip, k);
    return framesToSeconds(clip.reverse ? clip.out - d : clip.in + d, fps);
  }
  const s = clipSpeed(clip);
  return framesToSeconds(clip.reverse ? clip.out - k * s : clip.in + k * s, fps);
}

/**
 * Where the preview seeks to show source frame `f`: the middle of that frame. The picture shown is
 * the last one of the file that starts at or before it. The export picks the same frame (it keeps,
 * for each frame, the last picture that starts before its middle), so both show the same picture.
 */
export function frameMiddleSeconds(f: number, fps: number): number {
  return framesToSeconds(f + 0.5, fps);
}

/** Clip-time (source) frame to timeline frame: where that source frame shows. */
export function toTimelineTime(clip: Timing & Pick<Clip, 'start'>, clipFrame: number): number {
  if (clip.hold) return clip.start;
  const len = clipLength(clip);
  const src = clip.out - clip.in;
  const off = clip.reverse ? clip.out - 1 - clipFrame : clipFrame - clip.in;
  // On a speed curve: the first frame that shows it (or the first after it, where the curve skips it).
  if (clip.curve) return clip.start + Math.ceil(curveTimelineOffset(clip, off) - 1e-6);
  return clip.start + (clip.length === undefined ? off : Math.floor((off * len) / src + 1e-9));
}

/** Every time a clip holds, in frames (timeline and source). */
export function clipTimes(c: Clip): number[] {
  const t = [c.start, c.in, c.out];
  if (c.length !== undefined) t.push(c.length);
  if (c.speedShift !== undefined) t.push(Math.abs(c.speedShift));
  if (c.fadeIn !== undefined) t.push(c.fadeIn);
  if (c.fadeOut !== undefined) t.push(c.fadeOut);
  if (c.transitionIn) t.push(c.transitionIn.length);
  if (c.transitionOut) t.push(c.transitionOut.length);
  for (const r of c.rangeEdits ?? []) t.push(r.from, r.to);
  for (const [a, b] of c.words ?? []) t.push(a, b);
  return t;
}

/** Total timeline length in frames (end of the last clip). */
export function timelineDuration(doc: Pick<Doc, 'clips'>): number {
  let end = 0;
  for (const c of doc.clips) end = Math.max(end, clipEnd(c));
  return end;
}

/** Source length of a media item in project frames. */
export function mediaFrames(durationSec: number, fps: number): number {
  return Math.max(1, Math.floor(secondsToFrames(durationSec, fps) + 1e-6));
}

/** HH:MM:SS:FF timecode. */
export function formatTimecode(frame: number, fps: number): string {
  const f = Math.max(0, Math.round(frame));
  const fpsInt = Math.max(1, Math.round(fps));
  const totalSeconds = Math.floor(f / fpsInt);
  const ff = f % fpsInt;
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(hh)}:${p(mm)}:${p(ss)}:${p(ff)}`;
}

/** Highest clip volume (gain 2, about +6 dB). */
export const MAX_VOLUME = 2;

/**
 * The clip's sound gain at a timeline frame: its volume times the fade-in and
 * fade-out ramps (linear). 0 outside the clip. The preview and the export both use this.
 */
export function clipGainAt(clip: Timing & Pick<Clip, 'start' | 'volume' | 'fadeIn' | 'fadeOut'> & Partial<Pick<Clip, 'rangeEdits' | 'keyframes' | 'muted'>>, frame: number): number {
  // A held frame is silent, and so is a reversed clip (sound is not played backwards).
  if (clip.hold || clip.reverse || clip.muted) return 0;
  const len = clipLength(clip);
  const t = frame - clip.start;
  if (t < 0 || t >= len) return 0;
  // The parts of a speed curve above 4x are silent (core/speedCurve.ts AUDIO_MAX_SPEED).
  if (clip.curve && curveSpeedAt(clip, t) > AUDIO_MAX_SPEED + 1e-9) return 0;
  // The clip's own volume, keyframed or not.
  let g = volumeAt(clip, frame);
  // Volume on part of the clip (range edits): multiplied in where it covers the source frame shown.
  if (clip.rangeEdits?.length) {
    const src = toClipTime(clip, frame);
    for (const r of clip.rangeEdits) if (r.edit === 'volume' && src >= r.from && src < r.to) g *= r.volume ?? 1;
  }
  const fi = clip.fadeIn ?? 0;
  const fo = clip.fadeOut ?? 0;
  if (fi > 0 && t < fi) g *= t / fi;
  if (fo > 0 && t >= len - fo) g *= (len - t) / fo;
  return Math.max(0, g);
}

/** Is this track heard? Muted tracks are not; while any track is solo, only solo tracks are. */
export function trackAudible(doc: Pick<Doc, 'tracks'>, trackId: string): boolean {
  const track = doc.tracks.find((t) => t.id === trackId);
  if (!track || track.muted) return false;
  return doc.tracks.some((t) => t.solo) ? Boolean(track.solo) : true;
}

/** Volume gain as decibels, for display ("-inf" for silence). */
export function gainToDb(gain: number): number {
  return gain <= 0 ? -Infinity : 20 * Math.log10(gain);
}

/**
 * Timing after trimming `delta` timeline frames off (positive) or onto
 * (negative) one edge. At other speeds the source moves by delta times the
 * speed; a reversed clip's timeline start is its source end; a held frame only
 * changes length. Returns null when less than one frame would be left.
 */
export function trimTiming(
  clip: Timing & Pick<Clip, 'start'>,
  edge: 'start' | 'end',
  delta: number,
): { start: number; in: number; out: number; length: number | undefined; speed?: number; curve?: SpeedCurve } | null {
  const len = clipLength(clip);
  const newLen = edge === 'start' ? len - delta : len + delta;
  if (newLen < 1) return null;
  const start = edge === 'start' ? clip.start + delta : clip.start;
  if (clip.hold) return { start, in: clip.in, out: clip.out, length: newLen };
  if (clip.length === undefined) {
    // Normal speed: the source moves frame for frame (a reversed clip's timeline start is its source out).
    const forwardIn = (edge === 'start') !== Boolean(clip.reverse);
    const inF = forwardIn ? clip.in + (edge === 'start' ? delta : -delta) : clip.in;
    const out = forwardIn ? clip.out : clip.out + (edge === 'end' ? delta : -delta);
    return out - inF < 1 ? null : { start, in: inF, out, length: undefined };
  }
  if (clip.curve) {
    // A speed curve: the frames that stay keep their part of the curve and its stored scale (never
    // re-derived from the rounded source range), so every kept frame shows the same picture and a
    // trim back gives the clip back exactly. Growing runs the curve on past its end.
    const part = curvePart(clip, edge === 'start' ? delta : 0, edge === 'start' ? len : newLen);
    const playIn = clip.reverse ? clip.out - part.first - part.span : clip.in + part.first;
    return { start, in: playIn, out: playIn + part.span, length: newLen, curve: part.curve };
  }
  // Another speed: size the source from the clip's fixed speed (never from the last
  // rounded range, so repeated trims cannot drift it), keeping the untouched edge.
  const speed = clip.speed ?? clipSpeed(clip);
  const span = Math.round(newLen * speed);
  if (span < 1) return null;
  // The trimmed timeline edge moves the source in (forward start, reversed end) or the source out.
  const movesIn = (edge === 'start') !== Boolean(clip.reverse);
  const inF = movesIn ? clip.out - span : clip.in;
  const out = movesIn ? clip.out : clip.in + span;
  return { start, in: inF, out, length: newLen, speed };
}
