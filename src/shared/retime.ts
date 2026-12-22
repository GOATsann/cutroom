/**
 * Sped-up preview copies. A media element plays smoothly only up to a few times normal
 * speed (it decodes every frame on its way, and Chromium stops at 16x), and it cannot follow a speed
 * curve frame for frame. So a forward video clip faster than 4x, or with a speed curve, plays a
 * preview copy of exactly its own frames: copy frame j is the clip's j-th frame (the core's time
 * map), at the project frame rate, with its sound already stretched the way the export stretches it.
 * The copy is made in the background by the main process (src/main/retimeProxy.ts) and is never part
 * of the project; the export always reads the original file.
 *
 * Audio clips (separate audio, music) get a sound-only copy the same way when the element can't play
 * their speed: a speed curve, or a speed above 4x or below 0.5x (Chromium's media element mutes outside
 * 0.5x to 4x). Its sound is made by the export's own steps, so the preview sounds like the export,
 * the slow parts of a Bullet ramp included.
 */

/** Chromium's media element plays pitch-kept sound from 0.5x to 4x and mutes outside it. */
const ELEMENT_SOUND_MIN = 0.5;

/** Is this a clip whose sound alone plays (an audio file, or a clip on an audio track)? */
export function soundOnlyClip(media: MediaItem, trackKind?: TrackKind): boolean {
  return media.kind === 'audio' || trackKind === 'audio';
}
import { AUDIO_MAX_SPEED, PREVIEW_COPY_SPEED, clipSpeed, curveArea, curveSourceOffset, type Clip, type MediaItem, type SpeedCurve, type TrackKind } from '../core';

/** The timing a copy is made from (the clip's place on the timeline does not matter). */
export interface RetimeTiming {
  in: number;
  out: number;
  length: number;
  speed?: number;
  curve?: SpeedCurve;
}

/**
 * Does this clip play a sped-up preview copy? Forward video clips faster than 4x or with a speed
 * curve (or slower than 0.5x with their own sound on); audio clips (on an audio track) with a speed curve, or faster than 4x or slower than 0.5x,
 * whose sound is on.
 */
export function needsRetimeCopy(clip: Clip, media: MediaItem | undefined, trackKind?: TrackKind): boolean {
  if (!media || clip.hold || clip.reverse || !clip.mediaId || clip.length === undefined) return false;
  // An animation keeps its see-through background: it always plays its own render (the core refuses
  // curves and speeds above 4x on it; a re-render that changes its length may still leave it faster).
  if (media.animation) return false;
  // A clip with Remove background plays its cut-out (a sped-up copy has no see-through
  // background); the core keeps it at one speed up to 4x.
  if (clip.removeBg && !soundOnlyClip(media, trackKind)) return false;
  if (soundOnlyClip(media, trackKind)) {
    // (Mute is not asked: the preview applies the gain, so turning Mute on and off never makes a copy again.)
    if (!media.probe.hasAudio) return false;
    const s = clipSpeed(clip);
    return Boolean(clip.curve) || s > AUDIO_MAX_SPEED + 1e-9 || s < ELEMENT_SOUND_MIN - 1e-9;
  }
  if (media.kind !== 'video') return false;
  // A slow clip whose own sound plays (below 0.5x the element would mute it) gets one too.
  const s = clipSpeed(clip);
  return Boolean(clip.curve) || s > PREVIEW_COPY_SPEED + 1e-9 || (s < ELEMENT_SOUND_MIN - 1e-9 && media.probe.hasAudio && !clip.audioDetached);
}

/** Does the copy carry sound? When the clip's own sound plays (not muted, not on its own track). */
/**
 * Does the copy carry sound? Whenever the file has sound: the preview applies the clip's gain (Mute,
 * volume, the silent parts above 4x) to the copy, so Mute never makes a copy again.
 */
export function retimeWithSound(_clip: Clip, media: MediaItem, _trackKind?: TrackKind): boolean {
  return media.probe.hasAudio;
}

/** Does the copy carry a picture? Not for an audio clip's sound-only copy. */
export function retimeWithPicture(media: MediaItem, trackKind?: TrackKind): boolean {
  return !soundOnlyClip(media, trackKind);
}

export function retimeTiming(clip: Clip): RetimeTiming {
  const t: RetimeTiming = { in: clip.in, out: clip.out, length: clip.length ?? clip.out - clip.in };
  if (clip.curve) t.curve = clip.curve;
  else t.speed = clip.speed ?? clipSpeed(clip);
  return t;
}

/**
 * The Enhance voice copy (audio kit) a clip's sped-up copy takes its sound from, or null: with
 * Enhance voice on, the copy's sound is the processed voice, as the export plays it.
 */
export function retimeSoundPath(clip: Clip, media: MediaItem, enhanced: ReadonlyMap<string, string>): string | null {
  if (!clip.audioKit?.enhance || !media.probe.hasAudio) return null;
  return enhanced.get(media.path) ?? null;
}

/** Key of a clip's copy: same file, timing and sound (and the Enhance voice copy its sound comes from) give the same copy. */
export function retimeKey(path: string, clip: Clip, media: MediaItem, trackKind: TrackKind | undefined, fps: number, soundPath?: string | null): string {
  return `retime|${path}|${fps}|${JSON.stringify(retimeTiming(clip))}|${retimeWithSound(clip, media, trackKind) ? 'a' : '-'}|${retimeWithPicture(media, trackKind) ? 'v' : '-'}${soundPath ? `|sound:${soundPath}` : ''}`;
}

/**
 * A curved clip's copy as a stretch of its whole time map: clips with the same `family` (file, rate,
 * curve, scale, where its source starts, frames per unit of curve) show the same frames at the same
 * curve positions, so a copy made for a clip also serves the clip after a trim that only shrank it
 * (at a frame offset). Null for clips without a curve (their map changes with every trim).
 */
export interface RetimeShape {
  family: string;
  from: number;
  to: number;
  perUnit: number;
}
export function retimeShape(path: string, clip: Clip, media: MediaItem, trackKind: TrackKind | undefined, fps: number, soundPath?: string | null): RetimeShape | null {
  const c = clip.curve;
  if (!c || clip.reverse || clip.length === undefined) return null;
  const from = c.from ?? 0;
  const to = c.to ?? 1;
  const perUnit = clip.length / (to - from);
  // The source frame (fractional) at curve position 0, and source frames per unit of area.
  const origin = clip.in + curveSourceOffset(clip, 0) - (c.scale ?? 0) * curveArea(c, from);
  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  const family = JSON.stringify([path, fps, c.preset, c.points, r(c.scale ?? 0), r(origin), r(perUnit), retimeWithSound(clip, media, trackKind), retimeWithPicture(media, trackKind), ...(soundPath ? [soundPath] : [])]);
  return { family, from, to, perUnit };
}

/** The frame offset at which `parent`'s copy holds `child`'s frames, or null when it doesn't hold them all. */
export function retimeOffset(child: RetimeShape, parent: RetimeShape): number | null {
  if (child.family !== parent.family) return null;
  const eps = 1e-6 / child.perUnit;
  if (child.from < parent.from - eps || child.to > parent.to + eps) return null;
  const off = (child.from - parent.from) * child.perUnit;
  const whole = Math.round(off);
  return Math.abs(off - whole) < 1e-4 ? whole : null;
}

/** A timing sent over IPC, checked: whole frames, a speed in range, a valid curve. Null when it is not one. */
export function checkRetimeTiming(v: unknown, curveProblem: (c: unknown) => string | null): RetimeTiming | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const whole = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 1e8;
  if (!whole(o.in) || !whole(o.out) || !whole(o.length) || (o.out as number) <= (o.in as number) || (o.length as number) < 1) return null;
  for (const k of Object.keys(o)) if (!['in', 'out', 'length', 'speed', 'curve'].includes(k)) return null;
  const t: RetimeTiming = { in: o.in as number, out: o.out as number, length: o.length as number };
  if (o.curve !== undefined) {
    if (curveProblem(o.curve)) return null;
    t.curve = o.curve as SpeedCurve;
  } else {
    if (typeof o.speed !== 'number' || !(o.speed >= 0.1 && o.speed <= 100)) return null;
    t.speed = o.speed;
  }
  return t;
}
