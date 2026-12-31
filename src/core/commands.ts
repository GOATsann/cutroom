import type { ClipBackground, ClipCrop, ClipTransform } from './frame';
import type { ClipAdjust } from './adjust';
import type { TextStyle } from './textStyle';
import type { EditKey } from './edits';
import type { RangeEditKind, RangeValue } from './ranges';
import type { Keyframe, KeyProp } from './keyframes';
import type { Clip, Comment, MarkerColor, MediaItem, ProjectSettings, Track } from './types';
import type { Transcript } from './captions';
import type { SpeedCurve } from './speedCurve';
import type { SetClipAudioKit, SetTrackDucking } from './audioKit';
import type { TimelineCommand } from './timelineChecks';
import type { EffectCommand } from './effects';
import type { Counter, Shape, TextAnimation } from './textAnim';
import type { TransitionDirection, TransitionEffect } from './transitionFx';
import type { TemplateCommand } from './templates';
import type { FillSlots, SetSlotFit } from './slots';

/**
 * Every change to a project is one of these commands. Commands carry the ids
 * of anything they create, so applying a command is deterministic.
 */
export type CommandBody =
  /**
   * Project name, frame size and frame rate, at any time. A new rate converts every time in the
   * project to the nearest frame at that rate (core/projectSettings.ts); a new size re-fits the
   * pictures and scales hand-moved positions. One undo step.
   */
  | { type: 'setSettings'; settings: Partial<ProjectSettings> }
  | { type: 'addMedia'; media: MediaItem }
  | { type: 'removeMedia'; mediaId: string }
  | { type: 'addTrack'; track: Track; index?: number }
  | { type: 'removeTrack'; trackId: string }
  | { type: 'renameTrack'; trackId: string; name: string }
  | { type: 'moveTrack'; trackId: string; toIndex: number }
  /** `house`: new footage from Media or an import, so a template's house styles apply (core/templates.ts); never on a paste or a duplicate. */
  | { type: 'addClip'; clip: Omit<Clip, 'editedBy'>; house?: true }
  | { type: 'moveClip'; clipId: string; trackId: string; start: number }
  /** Move several clips at once (a group move). Overlaps are checked after all of them moved. */
  | { type: 'moveClips'; moves: { clipId: string; trackId: string; start: number }[] }
  /**
   * Reorder: put clips right before or after another clip (on that clip's track). Later clips there
   * move right by the moved clips' length; on the track they left, the gap closes. Their separate
   * audio and captions follow (apply.ts, planInsertClips).
   */
  | { type: 'insertClips'; clipIds: string[]; targetId: string; side: 'before' | 'after' }
  | { type: 'trimClip'; clipId: string; edge: 'start' | 'end'; delta: number }
  | { type: 'splitClip'; clipId: string; at: number; newClipId: string }
  | { type: 'deleteClip'; clipId: string }
  /** Delete clips and close the gaps they leave: later clips on the same track move left. */
  | { type: 'rippleDelete'; clipIds: string[] }
  /** Move every clip on a track left so no gaps are left (the first one goes to 0). */
  | { type: 'closeGaps'; trackId: string }
  /** Move the source in and out inside a clip by `delta` source frames; the clip stays put on the timeline. */
  | { type: 'slipClip'; clipId: string; delta: number }
  | { type: 'replaceClipSource'; clipId: string; mediaId: string; in: number; out: number }
  /**
   * Swap a clip's media; the clip keeps its start. `length` "clip" (default) keeps its
   * length (same source start when the new file is long enough; a shorter file plays in
   * full and leaves a gap). "media" uses the new file's full length and moves the rest
   * of the track with the clip's end. One undo step; comments on the clip go to history.
   */
  | { type: 'replaceClipMedia'; clipId: string; mediaId: string; length?: 'clip' | 'media' }
  | { type: 'setClipText'; clipId: string; text: string }
  /** Take one edit off a clip (its look, speed, a transition...), back to the default; the other edits stay. */
  | { type: 'resetClipEdit'; clipId: string; edit: EditKey }
  /**
   * An edit on part of the video: `edit` with its `value` over timeline frames
   * [start, end) of each listed clip (cut to the clip). Pieces on several clips share the id and
   * are one edit. If the id exists, this replaces it (all its pieces); without `parts` it keeps the
   * pieces it has and changes only the value. Pieces are stored in source frames (they follow the footage).
   */
  | {
      type: 'setRangeEdit';
      id: string;
      edit: RangeEditKind;
      value: RangeValue;
      parts?: { clipId: string; start: number; end: number }[];
      /** With parts: replace only the pieces on this track (dragging a band's end); pieces on other tracks stay, with the new value. */
      onTrack?: string;
    }
  /** Take an edit on part of the video off (every clip it is on). */
  | { type: 'removeRangeEdit'; id: string }
  /**
   * Keyframes: the whole list of each property given (sorted by time, each time once,
   * times in source frames), or null to take a property's keyframes off. Other properties stay.
   */
  | { type: 'setKeyframes'; clipId: string; keyframes: Partial<Record<KeyProp, Keyframe[] | null>> }
  /** Clip sound: volume (gain 0 to 2) and fade lengths in timeline frames. Only the given fields change. */
  | { type: 'setClipAudio'; clipId: string; volume?: number; fadeIn?: number; fadeOut?: number; muted?: boolean }
  /** Track sound: mute and solo. Only the given fields change. */
  | { type: 'setTrackAudio'; trackId: string; muted?: boolean; solo?: boolean }
  /**
   * Play a clip faster or slower (0.25 to 4). Its timeline length becomes
   * source length / speed. With `ripple`, later clips on the track move with its end.
   */
  | { type: 'setClipSpeed'; clipId: string; speed: number; ripple?: boolean }
  /**
   * A speed curve (speed ramp; core/speedCurve.ts), or null to play at normal speed again.
   * The clip's length follows the curve; with `ripple`, later clips on the track move with its end.
   */
  | { type: 'setSpeedCurve'; clipId: string; curve: SpeedCurve | null; ripple?: boolean }
  /** Play a clip's source backwards (or forwards again). */
  | { type: 'reverseClip'; clipId: string; reverse: boolean }
  /**
   * Insert a still of the frame at timeline frame `at` (inside the clip), `length`
   * frames long: the clip is split there, the still goes between the halves, and
   * everything after it on the track moves right by `length`.
   */
  | { type: 'freezeFrame'; clipId: string; at: number; length: number; holdClipId: string; restClipId: string }
  /** Picture placement of a video clip; only the given fields change (null resets one to its default). */
  | {
      type: 'setClipFrame';
      clipId: string;
      transform?: ClipTransform | null;
      crop?: ClipCrop | null;
      fit?: 'fit' | 'fill';
      opacity?: number;
      background?: ClipBackground | null;
    }
  /**
   * Colour of a video or image clip. `filter` names a preset (its values are
   * used unless `adjust` is given too); `adjust: null` resets to as shot.
   */
  | { type: 'setClipAdjust'; clipId: string; adjust?: ClipAdjust | null; filter?: string | null }
  /**
   * A transition on a clip edge: "in" takes a crossfade (from the clip right
   * before it on the same track) or a fade from black; "out" takes a fade to
   * black. `kind: null` removes it.
   */
  | {
      type: 'setClipTransition';
      clipId: string;
      edge: 'in' | 'out';
      kind: 'crossfade' | 'fadeBlack' | null;
      length?: number;
      /** A crossfade with a look (core/transitionFx.ts); with its direction or colour. */
      effect?: TransitionEffect;
      direction?: TransitionDirection;
      color?: string;
    }
  /** A text or shape clip's In, Out and Loop animation (core/textAnim.ts); null takes it off. */
  | { type: 'setTextAnimation'; clipId: string; animation: TextAnimation | null }
  /** A number counter on a text clip; null makes it plain text again. */
  | { type: 'setCounter'; clipId: string; counter: Counter | null }
  /** A shape clip's shape (kind, size, colour, line). */
  | { type: 'setShape'; clipId: string; shape: Shape }
  /** The look of a text clip (caption or title); null goes back to the default look. */
  | { type: 'setTextStyle'; clipId: string; style: TextStyle | null }
  /** Put a video clip's sound on an audio track as its own clip, and turn the video clip's sound off. */
  | { type: 'detachAudio'; clipId: string; newClipId: string; trackId: string }
  | { type: 'addComment'; comment: Omit<Comment, 'author' | 'createdAt' | 'editedAt'> }
  /** New text (a marker's name) and/or, on a marker, a color: one edit, one undo step. Keeps place, kind, author. */
  | { type: 'editComment'; commentId: string; text?: string; color?: MarkerColor }
  | { type: 'deleteComment'; commentId: string }
  | { type: 'resolveComment'; commentId: string; note?: string }
  /** A comment becomes a marker or a marker a comment; nothing else changes (text, place, color stay). */
  | { type: 'setNoteKind'; commentId: string; kind: 'comment' | 'marker' }
  /** A marker's color. */
  | { type: 'setMarkerColor'; commentId: string; color: MarkerColor }
  /** What speech-to-text heard in a media file: replaces that file's transcript. */
  | { type: 'setTranscript'; transcript: Transcript }
  /** Audio kit: a clip's bleeps, beat markers and Enhance voice (core/audioKit.ts). */
  | SetClipAudioKit
  /** Audio kit: auto ducking on a track, or null to turn it off. */
  | SetTrackDucking
  /**
   * Animation clips: `media` (a finished render, or a new placeholder after an edit) takes
   * the place of the animation `fromMediaId` on every clip that uses it (core/animation.ts).
   */
  | { type: 'swapAnimation'; fromMediaId: string; media: MediaItem }
  /** Timelines and proposals (core/timelines.ts): handled by the Editor around applyCommand. */
  | TimelineCommand
  /** A clip's mask, its frame (border, corners, shadow) and its chroma key (core/effects.ts). */
  | EffectCommand
  /** "Keep in template" on clips, and the project's kit (notes for Claude, house styles, export settings; core/templates.ts). */
  | TemplateCommand
  /** The person's files put in a template's slots (core/slots.ts). */
  | FillSlots
  | SetSlotFit
  | { type: 'batch'; label: string; commands: CommandBody[] };

export type CommandType = CommandBody['type'];

/** Thrown when a command cannot be applied. The project is left unchanged. */
export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandError';
  }
}

/** Thrown when a command was based on an older project version. */
export class StaleVersionError extends CommandError {
  constructor(
    public readonly baseVersion: number,
    public readonly currentVersion: number,
  ) {
    super(
      `Command was based on version ${baseVersion} but the project is at version ${currentVersion}. Re-read the project and try again.`,
    );
    this.name = 'StaleVersionError';
  }
}
