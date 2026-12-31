/**
 * Cutroom project model.
 *
 * All times are integer frames at the project frame rate. A clip's `in` and
 * `out` are positions in the clip's own source ("clip time"); `start` is where
 * the clip begins on the timeline. A clip covers timeline frames
 * [start, start + (out - in)).
 */

import type { Slot } from './slots';
import type { ClipBackground, ClipCrop, ClipTransform } from './frame';
import type { ClipAdjust } from './adjust';
import type { ClipTransition } from './transition';
import type { TextStyle } from './textStyle';
import type { ClipEdit } from './edits';
import type { RangeEdit } from './ranges';
import type { ClipKeyframes } from './keyframes';
import type { CaptionLink, Transcript } from './captions';
import type { SpeedCurve } from './speedCurve';
import type { ClipAudioKit, Ducking } from './audioKit';
import type { MediaAnimation } from './animation';
import type { TimelineEntry } from './timelineChecks';
import type { ChromaKey, ClipFrameStyle, ClipMask } from './effects';
import type { Counter, Shape, TextAnimation } from './textAnim';
import type { TfxWindow } from './transitionFx';
import type { ProjectKit } from './templates';
import type { Platform } from './safeZones';

export const PROJECT_SCHEMA = 1;

/**
 * Track kinds. Track order is stacking order: a higher track draws in front of
 * every lower one, in the preview and the export. "captions" tracks hold
 * subtitles; "text" tracks hold titles and free text.
 */
export type TrackKind = 'video' | 'audio' | 'captions' | 'text';

export const TRACK_KINDS: readonly TrackKind[] = ['video', 'audio', 'captions', 'text'];

/**
 * Tracks that hold text clips (no media): captions (subtitles, speech-synced)
 * and text (titles and free text, any style and position). Later overlay clip
 * types (animated text, library stickers) will be more clip kinds on overlay tracks.
 */
export function holdsText(kind: TrackKind): boolean {
  return kind === 'captions' || kind === 'text';
}

/** Images (PNG, JPEG, WebP, GIF) are stills: they go on video tracks for stickers and logos. */
export type MediaKind = 'video' | 'audio' | 'image';

export interface Author {
  kind: 'user' | 'agent';
  /** Display name, for example "You" or "Claude". */
  name: string;
  /** Agent session id, when an agent made the change. */
  session?: string;
}

export interface ProbeInfo {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Display width and height: what you see after any rotation. */
  width?: number;
  height?: number;
  /** Display rotation in degrees (90, 180 or 270) when the file is stored sideways, as phone footage often is. */
  rotation?: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  sizeBytes?: number;
  /** HDR picture (PQ or HLG); the export can tone-map it to SDR. */
  hdr?: boolean;
}

export interface ProxyInfo {
  path: string;
  status: 'pending' | 'ready' | 'failed';
}

export interface MediaItem {
  id: string;
  /** Absolute path in memory. Stored relative to the project folder on disk when possible. */
  path: string;
  name: string;
  kind: MediaKind;
  probe: ProbeInfo;
  /** Light preview copy. Not generated yet. */
  proxy: ProxyInfo | null;
  /** An animation clip's media: its recipe, and whether it is still a placeholder (core/animation.ts). */
  animation?: MediaAnimation;
  /** It came with the project's template (projectFromTemplate): the Media panel lists only the files a person or an agent added. */
  fromTemplate?: boolean;
}

export interface Track {
  id: string;
  name: string;
  kind: TrackKind;
  /**
   * Cutroom chose the name ("Video", "Video 2"), so it follows the track codes when
   * tracks are added, removed or reordered. A name you type is never changed.
   */
  autoName?: boolean;
  /** The track's sound is off. */
  muted?: boolean;
  /** Only solo tracks are heard while any track is solo. */
  solo?: boolean;
  /** Auto ducking (audio kit): this track is lowered while the voice track has speech (core/audioKit.ts). */
  duck?: Ducking;
}

export interface Clip {
  id: string;
  trackId: string;
  /** Media id for video/audio clips; null for caption clips. */
  mediaId: string | null;
  /** Text for caption clips. */
  text?: string;
  /** Timeline frame where the clip starts. */
  start: number;
  /** Source frame where the clip begins (inclusive). */
  in: number;
  /** Source frame where the clip ends (exclusive). */
  out: number;
  /**
   * Timeline length in frames when it differs from the source length: the
   * source [in, out) plays faster or slower over this many frames (speed is
   * (out - in) / length). Absent means normal speed.
   */
  length?: number;
  /**
   * The speed you chose (source frames per timeline frame), kept with `length`.
   * Trims and splits size the source range from it, so repeated edits never drift
   * the speed. The range matches it to rounding (within one source frame).
   */
  speed?: number;
  /**
   * How far the clips after this one moved because of its speed changes, in frames (the sum of
   * every rippled speed change). Resetting the speed moves them back by exactly this much, so the
   * layout before the first speed edit comes back whatever mix of rippled and unrippled changes it had.
   */
  speedShift?: number;
  /**
   * A speed curve (speed ramp): the speed changes as the clip plays (core/speedCurve.ts).
   * The clip then has a `length` (it follows the curve) and no `speed`.
   */
  curve?: SpeedCurve;
  /** The clip's audio was muted because its speed went above 4x (it comes back when the speed goes down). */
  speedMuted?: boolean;
  /** Plays the source backwards (from out to in). Its sound is silent. */
  reverse?: boolean;
  /** A freeze frame: shows source frame `in` (out is in + 1) for `length` frames, silent. */
  hold?: boolean;
  /** Sound level as a gain: 1 is as recorded, 0 is silent, 2 is 200% (+6 dB). Default 1. */
  volume?: number;
  /** The clip's audio is off (Mute), apart from its volume and volume keyframes. */
  muted?: boolean;
  /** Sound fades in over this many timeline frames from the clip's start. Default 0. */
  fadeIn?: number;
  /** Sound fades out over this many timeline frames before the clip's end. Default 0. */
  fadeOut?: number;
  /** A video clip whose own sound is off because it was detached to an audio track. */
  audioDetached?: boolean;
  /**
   * A detached sound: the id of the picture clip it came from. It keeps in sync with that clip:
   * when the picture moves, is trimmed, slipped, split, sped up or ripple-deleted, and the sound
   * itself was not changed by the same edit, the sound follows (see syncLinked in apply.ts).
   */
  linkedTo?: string;
  /** Picture position, size and rotation (video clips). Default: centred, scale 1, no rotation. */
  transform?: ClipTransform;
  /** Share of the picture cut away at each side. */
  crop?: ClipCrop;
  /** Fit the whole picture in the frame (default) or fill the frame. */
  fit?: 'fit' | 'fill';
  /** 0 (invisible) to 1 (default). */
  opacity?: number;
  /** What shows where the picture does not cover the frame. Default none. */
  background?: ClipBackground;
  /** Colour adjustments (exposure, contrast, saturation, temperature). */
  adjust?: ClipAdjust;
  /** Name of the filter preset the adjust values came from, if any (for display). */
  filter?: string;
  /** Transition on the clip's start: a crossfade from the clip before it, or a fade from black. */
  transitionIn?: ClipTransition;
  /** Transition on the clip's end: a fade to black. */
  transitionOut?: ClipTransition;
  /** Look of a text clip (captions and titles). Default: the clean caption look, sized to fit. */
  style?: TextStyle;
  /** Who last created or changed this clip. */
  editedBy: Author;
  /** Who set each edit that is on the clip now (its look, speed, sound...): shown as badges, each resettable. */
  edits?: ClipEdit[];
  /**
   * Edits on part of the clip (look, volume, opacity), in source frames, so they stick to the
   * footage (see core/ranges.ts). Pieces with the same id on several clips are one edit.
   */
  rangeEdits?: RangeEdit[];
  /**
   * Keyframes per property: values pinned at moments of the footage (source frames),
   * eased in between (see core/keyframes.ts). A property with keyframes ignores its own setting.
   */
  keyframes?: ClipKeyframes;
  /**
   * Auto captions: each word's [start, end) in the clip's own time (the frames of its
   * in and out), the n-th word of the text with the n-th time. Words outside [in, out) are hidden.
   */
  words?: [number, number][];
  /** A caption made from footage: the clip it was spoken in, and where in that footage (core/captions.ts). */
  caption?: CaptionLink;
  /**
   * Captions made from this clip whose footage is all trimmed away: kept here,
   * hidden, and put back on their track when the clip shows that footage again.
   */
  hiddenCaptions?: Clip[];
  /** Audio kit: bleeps, beat markers and Enhance voice, in source seconds (core/audioKit.ts). */
  audioKit?: ClipAudioKit;
  /** A mask on the picture (core/effects.ts; its values can be keyframed: maskX ... maskFeather). */
  mask?: ClipMask;
  /** A border, round corners and a drop shadow (the agent API calls it the clip frame). */
  frameStyle?: ClipFrameStyle;
  /** Chroma key (green screen). */
  chromaKey?: ChromaKey;
  /**
   * Remove background (a person cut out of the shot, no green screen; core/matte.ts). The
   * cut-out itself is a matte made on this computer in the background, never saved in the project.
   */
  removeBg?: true;
  /** Text animation: In, Out and Loop presets on a text or shape clip (core/textAnim.ts). */
  textAnim?: TextAnimation;
  /** A number counter: the text clip counts from one number to another; its text is the label. */
  counter?: Counter;
  /** A shape clip: drawn in place of text on a Text track (arrow, circle, rectangle, line, underline, highlight). */
  shape?: Shape;
  /** "Stays the same": Make template keeps this clip as it is, so it is no slot (core/templates.ts). */
  keep?: boolean;
  /** A template's slot: this camera clip is the example of what goes here, for the person's own file (core/slots.ts). */
  slot?: Slot;
  /**
   * DERIVED, never saved or validated: the clip's transition looks per frame, put on by
   * withTransitionFx (core/transitionFx.ts) for the preview and the export only.
   */
  tfx?: TfxWindow[];
}

/**
 * Comments and markers are one kind of note. A comment (the default; `kind` is left out,
 * so every older project's notes stay comments) is a to-do: open until it is resolved. A marker is
 * a tag: a colored flag on the ruler with a name (`text`), no open or resolved state.
 */
export type NoteKind = 'comment' | 'marker';
/** The marker colors (Premiere's and Resolve's marker palette, kept short). */
export const MARKER_COLORS = ['yellow', 'red', 'orange', 'green', 'blue', 'purple'] as const;
export type MarkerColor = (typeof MARKER_COLORS)[number];

export interface Comment {
  id: string;
  /**
   * The clip whose footage holds the note's start. Empty ('') when the start sits on the timeline
   * itself (a range picked over empty timeline, or a range end whose clip was deleted): then `at`
   * is a timeline frame (core/notes.ts).
   */
  clipId: string;
  /** Point in clip time (source frames), or a timeline frame when `clipId` is empty. */
  at: number;
  /**
   * Optional end of a range (exclusive). In `clipId`'s clip time when `endClipId` is left out (a
   * range on one clip, as always); else in `endClipId`'s clip time, or a timeline frame when
   * `endClipId` is empty.
   */
  end?: number;
  /**
   * A range that crosses clips: the clip under its end. Each end moves with its own clip's footage.
   * Empty ('') when the end sits on the timeline itself.
   */
  endClipId?: string;
  /** A clip one end of the range sat on was deleted (or replaced): that end kept its timeline time. */
  loose?: true;
  /** Edits put the range's end clip before its start clip: it is shown from the earlier to the later end. */
  reordered?: true;
  text: string;
  author: Author;
  createdAt: string;
  /** "marker" for a marker; left out for a comment. */
  kind?: 'marker';
  /** A marker's color (left out: yellow). Kept when a marker becomes a comment, so nothing is lost. */
  color?: MarkerColor;
  /** When its text (or a marker's name or color) was last edited; left out on a note never edited. */
  editedAt?: string;
}

/** Is this note a marker (a tag), not a comment (a to-do)? */
export function isMarker(c: Pick<Comment, 'kind'>): boolean {
  return c.kind === 'marker';
}

/**
 * Open comments the PERSON wrote: what "Do open comments" counts and what the chat tells
 * Claude about. Markers and notes an agent wrote (Claude's own questions) are not to-dos for it.
 */
export function personComments<T extends Pick<Comment, 'kind' | 'author'>>(comments: readonly T[]): T[] {
  return comments.filter((c) => !isMarker(c) && c.author.kind === 'user');
}

export type ArchiveReason =
  | 'clip-deleted'
  | 'cut-away'
  | 'clip-replaced'
  | 'track-deleted'
  | 'comment-deleted'
  | 'resolved';

export interface ArchivedComment {
  comment: Comment;
  reason: ArchiveReason;
  /** Human sentence describing what happened. */
  note: string;
  /** Id of the command that archived it. */
  commandId: string;
  by: Author;
  archivedAt: string;
  /** Timeline frame the comment pointed at when it left the timeline (so you can jump back there). */
  timelineAt?: number;
}

export interface ProjectSettings {
  /** The project's name, which is also its file's name (see core/projectName.ts). */
  name: string;
  fps: number;
  width: number;
  height: number;
  /**
   * Cutroom chose the name (a new "Untitled" project), so the first video imported names the
   * project. Naming the project (you, an agent, or that first video) clears it, for good.
   */
  autoName?: boolean;
  /**
   * The size was picked for this project (Home's New project, an agent's create_project), so
   * the first video imported sets only the frame rate, not the size.
   */
  sizePicked?: boolean;
  /**
   * Safe zones: the platforms this 9:16 video is made for (Instagram Reels, TikTok, YouTube Shorts;
   * several mean the union of their unsafe areas). Left out on a 9:16 project: all three. An
   * empty list: None. Other shapes have no safe zones, whatever this says (core/safeZones.ts).
   */
  madeFor?: Platform[];
}

/** The editable document state. Everything a command can change lives here. */
export interface Doc {
  settings: ProjectSettings;
  media: MediaItem[];
  /** Ordered top to bottom as shown in the UI. Upper tracks draw above lower ones. */
  tracks: Track[];
  clips: Clip[];
  comments: Comment[];
  archivedComments: ArchivedComment[];
  /** What speech-to-text heard in each media file, so changing rules or styles never runs it again. */
  transcripts?: Transcript[];
  /**
   * Timelines (core/timelines.ts): every timeline in tab order. The fields above (tracks,
   * clips, comments, archivedComments) are the ACTIVE one's; each other entry carries its own. Absent:
   * the project has one timeline, "Main" (every project from before timelines existed).
   */
  timelines?: TimelineEntry[];
  /** The timeline shown (its id; absent: "main"). */
  activeTimeline?: string;
  /**
   * What the project keeps beside its timelines, shared by all of them (core/templates.ts):
   * the notes for Claude, the house styles of its template, its export settings, its template's name.
   */
  kit?: ProjectKit;
}

export interface HistoryEntry {
  id: string;
  type: string;
  summary: string;
  author: Author;
  timestamp: string;
  /** Version the command was based on. */
  baseVersion: number;
  /** Version after the command. */
  version: number;
  /** For undo/redo entries: the command they undid or redid. */
  targetId?: string;
  /** True when this command is currently undone. */
  undone?: boolean;
  /** The timeline it changed (only in projects with several timelines). */
  timeline?: string;
  /** A clip the step changed, there (only in projects with several timelines): History's "go there". */
  clip?: string;
}

/** On-disk shape of project.cutroom.json. */
export interface ProjectFile {
  schema: number;
  version: number;
  doc: Doc;
  history: HistoryEntry[];
}
