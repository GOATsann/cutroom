import { MAX_VOLUME, clipLength, mediaFrames } from './time';
import { holdsText, type Clip, type MediaItem, type Track } from './types';
import { KEY_PROPS, KEY_WORD, keyCount, keyListProblem, MAX_KEYS_PER_CLIP } from './keyframes';
import { curveProblem, curveSpanProblem, MAX_SPEED, MIN_SPEED, PREVIEW_COPY_SPEED } from './speedCurve';

/** Speed limits for setClipSpeed (0.1x to 100x; core/speedCurve.ts). */
export { MAX_SPEED, MIN_SPEED };

/**
 * What is wrong with a clip as part of a project, or null when it fits. One
 * set of rules for project files and for every editor command, so an edit can
 * never produce a project that will not save, reopen or export. The message
 * reads after the clip's name ("Clip "x" has ...").
 */
export function clipProblem(
  clip: Omit<Clip, 'editedBy'>,
  track: Track | undefined,
  media: MediaItem | null | undefined,
  fps: number,
): string | null {
  if (!track) return 'is on a track that does not exist.';
  if (clip.mediaId !== null && !media) return 'uses media that does not exist.';
  const text = clip.mediaId === null;
  if (holdsText(track.kind) !== text) return `does not fit its ${track.kind} track.`;
  if (media) {
    if (track.kind === 'video' && media.kind === 'audio') return 'has no picture but is on a video track.';
    if (track.kind === 'audio' && (media.kind === 'image' || !media.probe.hasAudio)) return 'has no audio but is on an audio track.';
    if (clip.in < 0) return 'starts before its media.';
    const max = mediaFrames(media.probe.durationSec, fps);
    if (clip.out > max) return `runs past the end of its media (${max} frames).`;
  }
  if (clip.out - clip.in < 1) return 'is shorter than one frame.';
  if (text && clip.text === undefined) return 'is text but has no text.';
  if (!text && clip.text !== undefined) return 'has text but is not a text clip.';

  // Sound: only clips whose media has sound; fades that fit inside the clip.
  const sound = clip.volume !== undefined || clip.muted !== undefined || clip.fadeIn !== undefined || clip.fadeOut !== undefined || clip.audioDetached !== undefined;
  if (sound) {
    if (!media) return 'has audio settings, but captions and text have no audio.';
    if (!media.probe.hasAudio || media.kind === 'image') return 'has audio settings, but it has no audio.';
    if (clip.volume !== undefined && !(clip.volume >= 0 && clip.volume <= MAX_VOLUME)) return 'has a volume outside 0% to 200%.';
    if ((clip.fadeIn ?? 0) + (clip.fadeOut ?? 0) > clipLength(clip)) return 'has fades longer than the clip.';
    if (clip.audioDetached && (media.kind !== 'video' || track.kind !== 'video')) return 'is marked as having its audio on its own track, but only video clips have audio to separate.';
  }

  // Picture: placement, colour and transitions only on video tracks (video and images).
  const picture =
    clip.crop || clip.fit || clip.opacity !== undefined || clip.background || clip.adjust || clip.filter !== undefined || clip.transitionIn || clip.transitionOut;
  if (picture && track.kind === 'audio') return 'is a video clip on an audio track. Video clips go on video tracks. To use only the audio, right-click the clip and choose Separate audio.';
  if (picture && track.kind !== 'video') return 'has picture settings (transform, color or transitions), but captions and text only take a position and a style.';
  if (clip.transform && track.kind === 'audio') return 'has a position, but audio has no picture to place.';
  if (clip.crop && (clip.crop.left + clip.crop.right > 0.95 || clip.crop.top + clip.crop.bottom > 0.95)) return 'crops away the whole picture.';
  if (clip.style && !text) return 'has a text style, but only captions and titles have one.';
  if ((clip.words || clip.caption) && !text) return 'has word times, but only captions and titles have words.';
  if (clip.hiddenCaptions && text) return 'is a caption holding hidden captions, which only footage can hold.';

  // Timing: speed, reverse and freeze frames are for footage (video, or its sound).
  const timed = clip.length !== undefined || clip.speed !== undefined || clip.reverse || clip.hold || clip.curve !== undefined;
  if (timed && text) return 'has speed settings, but captions and titles have no speed.';
  if (clip.reverse && media?.kind !== 'video') return 'is reversed, but only video can play backwards.';
  if (clip.hold && media?.kind !== 'video') return 'is a freeze frame, but only video has frames to freeze.';
  if (clip.speed !== undefined && (clip.length === undefined || clip.hold)) return 'has a speed but no length on the timeline.';
  if (clip.curve !== undefined) {
    if (clip.hold) return 'is a freeze frame with a speed curve; a still has no speed.';
    if (clip.length === undefined) return 'has a speed curve but no length on the timeline.';
    if (clip.speed !== undefined) return 'has both a speed and a speed curve.';
    if (media?.kind === 'image') return 'is a still with a speed curve; a still has no speed.';
    // A curve plays a sped-up preview copy, which has no see-through background (core/animation.ts).
    if (media?.animation) return "is an animation with a speed curve, which an animation can't take.";
    const problem = curveProblem(clip.curve);
    if (problem) return `has a speed curve that ${problem}`;
    const span = curveSpanProblem(clip);
    if (span) return span;
  }
  if (clip.speedMuted !== undefined && (clip.speedMuted !== true || !clip.muted)) return 'is marked as muted for its speed, but its audio is on.';
  // Remove background (core/matte.ts), on videos and stills. Its cut-out preview copy plays the clip's frames
  // forwards at the clip's speed: a reversed or sped-up preview copy has no see-through background.
  if (clip.removeBg) {
    if (!media || (media.kind !== 'video' && media.kind !== 'image') || media.animation || track.kind !== 'video' || media.probe.hasVideo === false) return 'has Remove background on, which works on video and image clips only.';
    if (clip.reverse) return "has Remove background on, so it can't play backwards. Turn Remove background off first.";
    if (clip.curve !== undefined) return 'has Remove background on, which takes no speed curve. Use one speed from 0.1x to 4x.';
    if (!clip.hold && clip.length !== undefined && (clip.speed ?? (clip.out - clip.in) / clip.length) > PREVIEW_COPY_SPEED + 1e-6) return 'has Remove background on, which plays at most 4x. Turn Remove background off for a faster speed.';
  }
  // Keyframes: picture properties on pictures, volume on clips with sound.
  if (clip.keyframes) {
    if (keyCount(clip) > MAX_KEYS_PER_CLIP) return `has more than ${MAX_KEYS_PER_CLIP} keyframes, the most a clip can hold.`;
    const pictureOk = Boolean(media) && track.kind === 'video' && media!.kind !== 'audio';
    const soundOk = Boolean(media) && media!.kind !== 'image' && media!.probe.hasAudio && !clip.hold && !(track.kind === 'video' && clip.audioDetached);
    for (const p of KEY_PROPS) {
      const list = clip.keyframes[p];
      if (!list?.length) continue;
      if (p === 'volume' ? !soundOk : !pictureOk) return `has ${KEY_WORD[p]} keyframes, which this kind of clip cannot take.`;
      // The file's own rules on every command too (counts, times inside the timeline, ranges, order).
      const problem = keyListProblem(p, list);
      if (problem) return problem;
    }
  }
  if (clip.hold) {
    if (clip.length === undefined || clip.out - clip.in !== 1 || clip.reverse) return 'is a freeze frame with bad timing.';
  } else if (clip.length !== undefined) {
    const speed = (clip.out - clip.in) / clip.length;
    if (speed < MIN_SPEED * 0.8 || speed > MAX_SPEED * 1.25) return 'plays at a speed Cutroom does not support.';
    // The source range follows the chosen speed (to rounding).
    // (The length rounds to a frame, so the range may differ from length x speed by half the speed.)
    if (clip.speed !== undefined && Math.abs(clip.out - clip.in - clip.length * clip.speed) > Math.max(1, clip.speed / 2) + 1e-9) return 'has a source range that does not match its speed.';
  }
  return null;
}
