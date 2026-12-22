/**
 * Speed rules that sit beside the commands: audio muted by default above 4x, and the
 * History line of a speed curve. Kept out of apply.ts so the speed work stays in its own files.
 */
import { clipSpeed } from './time';
import { AUDIO_MAX_SPEED, CURVE_NAME, type SpeedCurve } from './speedCurve';
import type { Author, Clip, Doc } from './types';

/** Can this clip hold audio settings (mute) at all? */
function holdsSound(doc: Pick<Doc, 'media' | 'tracks'>, c: Clip): boolean {
  if (!c.mediaId || c.hold) return false;
  const m = doc.media.find((x) => x.id === c.mediaId);
  if (!m || m.kind === 'image' || !m.probe.hasAudio) return false;
  const track = doc.tracks.find((t) => t.id === c.trackId);
  // A picture whose audio is on its own track: that audio clip is the one muted.
  return !(c.audioDetached && track?.kind === 'video');
}

/**
 * After a speed change: a clip (and its separate audio) whose one speed goes above 4x is muted, marked
 * `speedMuted`, so the person sees Mute on and can turn the audio back on; when it plays at 4x or
 * slower again, a mute the speed set comes off. A speed curve is never muted as a whole: the parts
 * of the curve above 4x are silent (clipGainAt), the rest plays.
 */
export function muteForSpeed(before: Doc, doc: Doc, clipId: string, author: Author): Doc {
  let changed = false;
  const isFast = (c: Clip | undefined) => Boolean(c && !c.curve && !c.hold && clipSpeed(c) > AUDIO_MAX_SPEED + 1e-9);
  const clips = doc.clips.map((c) => {
    if (c.id !== clipId && c.linkedTo !== clipId) return c;
    const fast = isFast(c);
    // Only when the speed goes above 4x: audio the person turned back on at 20x stays on at 30x.
    const crossed = fast && !isFast(before.clips.find((x) => x.id === c.id));
    if (crossed && !c.muted && holdsSound(doc, c)) {
      changed = true;
      return { ...c, muted: true, speedMuted: true, editedBy: author };
    }
    if (!fast && c.speedMuted) {
      changed = true;
      const next = { ...c, editedBy: author };
      delete next.muted;
      delete next.speedMuted;
      return next;
    }
    return c;
  });
  return changed ? { ...doc, clips } : doc;
}

/** Will setting this constant speed mute the clip's audio (it goes above 4x, has audio, and is not muted)? */
export function speedWillMute(doc: Doc, clipId: string, speed: number): boolean {
  const c = doc.clips.find((x) => x.id === clipId);
  if (!c || c.muted || speed <= AUDIO_MAX_SPEED + 1e-9) return false;
  const was = !c.curve && !c.hold && clipSpeed(c) > AUDIO_MAX_SPEED + 1e-9;
  return !was && holdsSound(doc, c);
}

/** The History line of a speed curve command. */
export function speedCurveLine(name: string, curve: SpeedCurve | null): string {
  if (!curve) return `Set the speed of ${name} back to normal (1x)`;
  return `Set a ${CURVE_NAME[curve.preset]} speed curve on ${name}`;
}
