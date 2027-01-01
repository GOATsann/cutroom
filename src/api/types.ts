/**
 * The Cutroom API: what an agent's script can call as `cutroom.*` inside
 * run_script. Every edit goes through the same validated timeline commands
 * the editor uses; a whole script lands as ONE undo step tagged with the
 * agent's name. If the script throws, nothing changes.
 *
 * Times: a number is a frame count at the project frame rate. A string can be
 * "2.5s" (seconds), "75f" (frames), "01:02.5" (minutes:seconds), "00:01:02.5"
 * (hours:minutes:seconds) or "00:01:02:15" (timecode with frames).
 * References: clips, tracks, media and comments are passed by id, or as the
 * object a call returned (anything with an `id`). A media file also by its exact name,
 * { media: "intro.mp4" }, when no other file has it. Tracks can also be named by
 * code: "V1" is the lowest video track, "A1" the first audio track, "C1"
 * captions, "T1" text (codes count from the bottom, like stacking order).
 *
 * Edits go ON the clip (setFilter, setColor, setSpeed, setAudio, setFrame, setTransition...): the
 * person sees each as a badge with your name and can reset it alone (resetEdit). New tracks are for
 * NEW on-screen assets (titles, captions, logos, overlays, extra footage) or when asked for a layer.
 * To change a range of a clip, use an adjustment: pass { range: { start, end } } (timeline times) to
 * setFilter, setColor, setAudio (volume) or setFrame (opacity), on a clip, a list of clips, or a
 * track ("V1": every clip on it under the range). Never split a clip just to apply an edit. An
 * adjustment sticks to the footage it was put on (it moves, splits and changes speed with it; trimmed
 * away it hides, and comes back when the clip grows again). The person's words are the ones in
 * CapCut, Premiere and Resolve: a range (In/Out), an adjustment (on a range), ripple delete (remove
 * with ripple), slip, freeze frame, transform, canvas (background), separate audio (detachAudio).
 *
 * This file is the source of api_docs (scripts/gen-api-docs.mjs).
 */

/** Frames (number) or a time string such as "2.5s", "75f", "01:02.5" or "00:00:12:10". */
export type Time = number | string;
export type ClipRef = string | { id: string };
export type TrackRef = string | { id: string };
/** A media file: the object, its id, or its exact name when no other file has that name. */
export type MediaRef = string | { id: string };
export type CommentRef = string | { id: string };
/** A timeline by id, by name, or as an object with an id. */
export type TimelineRef = string | { id: string };

export type TrackKind = 'video' | 'audio' | 'captions' | 'text';
export type ClipKind = 'video' | 'image' | 'audio' | 'caption' | 'title';

export interface TrackInfo {
  id: string;
  /** "V1", "A2", "C1", "T1": kind letter and number counted from the bottom. */
  code: string;
  name: string;
  kind: TrackKind;
  muted?: boolean;
  solo?: boolean;
  /** Ids of the clips on it, in time order. */
  clips: string[];
  /** Auto ducking: this track is lowered by `amount` dB while the `voice` track (its code) has speech. See setDucking. */
  ducking?: { voice: string; amount: number; attack: number; release: number };
}

export interface ClipInfo {
  id: string;
  kind: ClipKind;
  trackId: string;
  /** Track code, for example "V1". */
  track: string;
  /** Media id (media clips only). */
  media?: string;
  mediaName?: string;
  /** Text of a caption or title. */
  text?: string;
  /** Timeline frames: the clip covers [start, end). */
  start: number;
  end: number;
  length: number;
  /** Source frames shown: [in, out). */
  in: number;
  out: number;
  /** Source frames per timeline frame (1 normal, 0 for a freeze frame; the mean speed with a speed curve). */
  speed: number;
  /** A speed curve (speed ramp). */
  curve?: SpeedCurveInfo;
  reverse?: boolean;
  /** A freeze frame (shows source frame `in`). */
  hold?: boolean;
  /** Audio gain 0 to 2 (1 as recorded). */
  volume?: number;
  /** Its audio is off (Mute); the volume and volume keyframes stay. */
  muted?: boolean;
  /** Audio fades in timeline frames. */
  fadeIn?: number;
  fadeOut?: number;
  /** Its audio was separated (Separate audio) onto an audio track. */
  audioDetached?: boolean;
  /** Separated audio: the picture clip it follows (moves, trims, speed, split, ripple delete). */
  linkedTo?: string;
  transform?: Transform;
  crop?: Crop;
  fit?: 'fit' | 'fill';
  opacity?: number;
  background?: Background;
  color?: Color;
  filter?: string;
  transitionIn?: Transition;
  transitionOut?: Transition;
  style?: TextStyle;
  /** Who last changed it: "You", or the agent's name. */
  editedBy: string;
  /** Edits on the clip and who set each (for example { look: "Claude", speed: "You" }). */
  edits?: Record<string, string>;
  /** Ids of the adjustments on a range of this clip (see adjustments in read_project). */
  adjustments?: string[];
  /** Keyframes by property, with `at` in timeline frames (where each sits now). See animate. */
  keyframes?: Partial<Record<KeyProp, { at: number; value: number; ease?: Ease }[]>>;
  /** Auto captions: each word's [start, end) in timeline frames, the n-th word of the text with the n-th time. */
  words?: [number, number][];
  /** Auto captions: the clip the words were spoken in (the caption follows its footage). */
  captionOf?: string;
  /** Bleeps: each [start, end) in timeline frames (they follow the footage), a tone or silence. See bleep. */
  bleeps?: { start: number; end: number; mode: 'tone' | 'silence' }[];
  /** Beat markers in timeline frames (they follow the footage), and the detected tempo. See detectBeats. */
  beats?: number[];
  /** Drop markers in timeline frames: the beats where the music drops (not also in beats). */
  drops?: number[];
  bpm?: number;
  /** Enhance voice is on. See enhanceVoice. */
  enhance?: true;
  /** An animation clip: its recipe (without the code; getAnimation has it) and whether it is rendered. */
  animation?: AnimationInfo;
  /** A mask on the picture. See setMask. */
  mask?: Mask;
  /** A border, round corners and a drop shadow. See setClipFrame. */
  clipFrame?: ClipFrame;
  /** Chroma key (green screen). See setChromaKey. */
  chromaKey?: ChromaKey;
  /** Remove background is on, and how far its cut-out is. See removeBackground. */
  removeBackground?: RemoveBackgroundInfo;
  /** A text, counter or shape clip's animation, lengths in timeline frames. See setTextAnimation. */
  textAnim?: { in?: { preset: TextAnimPreset; length: number; ease?: Ease }; out?: { preset: TextAnimPreset; length: number; ease?: Ease }; loop?: { preset: TextAnimPreset; length: number; ease?: Ease } };
  /** A number counter (its text is the label, {n} the number). See addCounter. */
  counter?: { from: number; to: number; decimals?: number; separator?: boolean; ease?: Ease; length?: number };
  /** A shape clip (project pixels). See addShape. */
  shape?: { kind: ShapeKind; width: number; height: number; color: string; stroke: number; fill?: boolean; opacity?: number };
  /** In a template this clip stays the same (a logo, an intro). See setKeepInTemplate. */
  keep?: true;
}

/**
 * A mask on a clip's picture (it moves, scales and turns with the clip, and sticks to the footage).
 * Sizes and places are in shape units: the picture's SHORTER side is 1, so a circle stays round.
 * x, y: the centre's offset from the picture's centre (y grows down). width, height: the size (a
 * "line" ignores both and keeps the part below it; a "mirror" is a band `height` thick). rotation:
 * degrees clockwise. feather: soft edge width (0 to 1). round: a rectangle's round corners (0 to 1).
 * invert: show the outside instead.
 */
export interface Mask {
  shape: 'rectangle' | 'ellipse' | 'line' | 'mirror' | 'heart' | 'star';
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  feather: number;
  round?: number;
  invert?: boolean;
}

/**
 * A clip frame: `border` (an inner stroke along the picture's edge, or along the mask when there is
 * one; width in project pixels at the clip's own size, color "#rrggbb"), `radius` (round corners of
 * the picture without a mask, project pixels) and `shadow` (a drop shadow under the placed picture:
 * color, opacity 0 to 1, blur and x/y offset in project pixels; the offset turns with the picture).
 */
export interface ClipFrame {
  border?: { width: number; color: string };
  radius?: number;
  shadow?: { color: string; opacity: number; blur: number; x: number; y: number };
}

/**
 * Chroma key: `color` "#rrggbb" goes see-through. `strength` (0 to 1, default 0.12): how far from the
 * key color still goes (measured on the color, not the brightness, so shadows on the screen key too).
 * `softness` (0 to 1, default 0.08): the soft edge. `spill` (0 to 1, default 0.5): removes the key
 * color's glow from the edges (hair, shoulders).
 */
export interface ChromaKey {
  color: string;
  strength: number;
  softness: number;
  spill: number;
}

/**
 * Remove background on a clip (removeBackground). The cut-out is made in the Cutroom app in the
 * background (a people model on this computer); until it is made the clip shows its whole picture.
 * `status`: "waiting" (in line, or the editor has not asked for it yet), "working" (`progress` 0 to 1),
 * "done" (the preview and the export show the cut-out), "failed" (`error` says why; Retry is in the
 * person's Tasks panel), "stopped" (the person cancelled it in Tasks; turn it off and on to start
 * again), "unavailable" (this server is not the app: the headless `cutroom mcp --project` server
 * cannot make cut-outs).
 */
export interface RemoveBackgroundInfo {
  on: true;
  status: 'waiting' | 'working' | 'done' | 'failed' | 'stopped' | 'unavailable';
  progress?: number;
  error?: string;
}

/**
 * An animation clip's recipe (makeAnimation). `status` "rendering": the clip is a placeholder until
 * its render lands (one undo step under the author's name); "rendered": it shows the render;
 * "failed": the render failed, `error` says why (an edit renders again).
 */
export interface AnimationInfo {
  id: string;
  title: string;
  status: 'rendering' | 'rendered' | 'failed';
  /** Why the render failed (status "failed"): fix the code with make_animation({ clip, code }). */
  error?: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
  seconds: number;
  transparent: boolean;
  /** The editable values the component gets as props (on-screen texts, numbers). */
  props: Record<string, string | number | boolean | string[]>;
  /** Project files it loads (relative to the project folder). */
  assets: string[];
  /** Who wrote it. */
  by: string;
  /** The source (getAnimation only). */
  code?: string;
}

/**
 * A property that takes keyframes: x, y (offset from the centre, project pixels), scale (1 = fits),
 * rotation (degrees), cropLeft/cropTop/cropRight/cropBottom (0 to 0.9), opacity (0 to 1), exposure,
 * contrast, saturation, temperature (as in Color), volume (gain 0 to 2), and a mask's values (see
 * setMask): maskX, maskY, maskWidth, maskHeight (shape units: the picture's shorter side is 1),
 * maskRotation (degrees), maskFeather (0 to 1). Mask keyframes need a mask on the clip first.
 */
export type KeyProp = 'x' | 'y' | 'scale' | 'rotation' | 'cropLeft' | 'cropTop' | 'cropRight' | 'cropBottom' | 'opacity' | 'exposure' | 'contrast' | 'saturation' | 'temperature' | 'volume' | 'maskX' | 'maskY' | 'maskWidth' | 'maskHeight' | 'maskRotation' | 'maskFeather';
/** How a value moves from a keyframe to the next: "linear", "in" (starts slowly), "out" (ends slowly), "inOut" (default). */
export type Ease = 'linear' | 'in' | 'out' | 'inOut';

/** Speed curve presets (CapCut's). */
export type SpeedCurvePreset = 'montage' | 'hero' | 'bullet' | 'jumpCut' | 'flashIn' | 'flashOut';

/** from, to: the part of the curve a split or trimmed clip plays. */
export interface SpeedCurveInfo {
  preset: SpeedCurvePreset | 'custom';
  points: { at: number; speed: number; ease?: Ease }[];
  from?: number;
  to?: number;
}

/** An adjustment: a color (filter or color values), volume or opacity change over a range, on one clip or across clips, with no split. */
export interface AdjustmentInfo {
  id: string;
  edit: 'look' | 'volume' | 'opacity';
  /** Timeline frames it covers now, over all its clips: [start, end). */
  start: number;
  end: number;
  /** Track code of its (first) clip. */
  track: string;
  /** Each clip it is on, with the timeline frames it covers there. */
  parts: { clip: string; start: number; end: number }[];
  filter?: string;
  color?: Color;
  /** Gain 0 to 2, on top of the clip's own volume. */
  volume?: number;
  /** 0 to 1, on top of the clip's own opacity. */
  opacity?: number;
  /** Who set it: "You", or the agent's name. */
  by: string;
  /** Set when Cutroom changed what you asked for (a range cut to the clips under it). */
  note?: string;
}

export interface MediaInfo {
  id: string;
  name: string;
  kind: 'video' | 'audio' | 'image';
  /** File path (absolute). */
  path: string;
  /** Length (not for images: a still has none; an image clip is 5 s unless you set in and out). */
  durationSec?: number;
  /** Length in project frames (not for images). */
  frames?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Clip ids that use it. */
  usedBy: string[];
  /** true: it came with the project's template (a slot's placeholder, a card, a sound), not from the person. */
  fromTemplate?: boolean;
}

export interface CommentInfo {
  id: string;
  /** Its start's clip ("" when none). */
  clipId: string;
  /** Timeline frame of the comment (follows its clip). */
  at: number;
  /** End of a range comment (timeline frame, exclusive). */
  end?: number;
  /** A range across clips: its end's clip ("" when none). */
  endClipId?: string;
  /** A clip it spanned was deleted (that end kept its time). */
  loose?: boolean;
  /** Its clips were reordered. */
  reordered?: boolean;
  text: string;
  author: string;
  authorKind: 'person' | 'agent';
  createdAt: string;
  kind: 'comment' | 'marker';
  color?: string;
  /** Set once edited. */
  editedAt?: string;
  /** Set when Cutroom changed what you asked for. */
  note?: string;
  /** With list's timeline option: the timeline it is on (a version's own id) and its name. */
  timeline?: string;
  timelineName?: string;
}

/** A background media job (from media.derive). */
export interface MediaJob {
  id: string;
  operation: string;
  /** Media id of the source. */
  source: string;
  sourceName: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  startedAt: string;
  finishedAt?: string;
  /** When done: the new file, not yet in the project (use cutroom.media.useJob). */
  file?: { path: string; name: string; kind: string; durationSec: number; width?: number; height?: number };
  error?: string;
  /** True once a script added the file to the project. */
  used: boolean;
}

export interface ViewInfo {
  /** Playhead (timeline frame). */
  playhead: number;
  /** Selected clip ids. */
  selection: string[];
  /** The range: In and Out marks (I and O); out is exclusive. */
  marks: { in: number | null; out: number | null };
}

/** A timeline. shown: the one the person sees; editing: the one this script's calls edit now. duration in frames. */
export interface TimelineInfo {
  id: string;
  name: string;
  shown: boolean;
  editing: boolean;
  clips: number;
  duration: number;
  /** Only on a proposal: the timeline it copies, who made it and how many changes it holds. */
  proposal?: { of: string; by: string; changes: number };
}

/** A proposal: its changes (History lines, in order) and what would not apply if the person accepted it now. */
export interface ProposalInfo {
  id: string;
  name: string;
  of: string;
  ofName: string;
  by: string;
  changes: string[];
  clashes: { change: string; reason: string }[];
}

/** Safe zones: the platforms a 9:16 video is made for (their apps cover the top, the bottom and the buttons on the right). */
export type Platform = 'instagram' | 'tiktok' | 'youtube';

/** An unsafe area in project pixels from the top-left corner (areas never overlap). */
export interface SafeZoneArea {
  area: 'top' | 'bottom' | 'left' | 'right' | 'buttons';
  /** "Caption and username", "Buttons"... */
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A clip in an unsafe area, at its worst checked frame `at`: its box (project pixels), the areas it overlaps (largest first; share of its box) and the clip bar's words. */
export interface SafeZoneIssue {
  clip: string;
  track: string;
  kind: 'caption' | 'title' | 'sticker' | 'pictureInPicture';
  text?: string;
  at: number;
  box: { x: number; y: number; width: number; height: number };
  overlaps: { area: SafeZoneArea['area']; label: string; platforms: Platform[]; pixels: number; share: number }[];
  message: string;
}

/** read_project's safeZones (9:16 only). madeFor "default": never set (all three). issues: clips to fix. */
export interface SafeZonesBrief {
  platforms: Platform[];
  madeFor: Platform[] | 'default';
  rule: string | null;
  issues: SafeZoneIssue[];
}

/** cutroom.getSafeZones(). margins are shares of the frame; each button column runs from its `top` down. */
export interface SafeZonesInfo {
  platforms: Platform[];
  madeFor: Platform[] | 'default';
  vertical: boolean;
  rule: string | null;
  margins?: { top: number; bottom: number; left: number; right: number; buttons: { platform: Platform; width: number; top: number }[] };
  areas: SafeZoneArea[];
  /** Each platform's own numbers and sources (link, day read). */
  platformZones: { platform: Platform; name: string; top: number; bottom: number; left: number; right: number; buttons: { width: number; top: number }; notes: string; sources: { url: string; checked: string; says: string }[] }[];
}

/** One place in a template for the person's own file (see fillSlots). */
export interface SlotInfo {
  /** 1 for the first on the timeline. */
  n: number;
  /** Its clip ids. Several: fast cuts in a row, filled together. */
  clips: string[];
  /** "talk": someone speaks; the slot takes the new speech's length and the video after it moves. "picture": the slot keeps its length. */
  fit: 'talk' | 'picture';
  /** What the template's example says there. */
  says?: string;
  /** Timeline frames. */
  start: number;
  length: number;
  /** It still shows the template's example (media with fromTemplate), not the person's own footage. */
  empty: boolean;
}

export interface ProjectInfo {
  /** Version token ("<project id>:<version>"): pass it to run_script as `version`. */
  version: string;
  /** madeFor: the platforms a 9:16 project is made for (left out: all three; [] is None). See setSettings. */
  settings: { name: string; fps: number; width: number; height: number; madeFor?: Platform[] };
  /** Timeline length in frames. */
  duration: number;
  /** Top to bottom (the top track draws in front). */
  tracks: TrackInfo[];
  clips: ClipInfo[];
  media: MediaInfo[];
  /** Open comments (resolved ones are in history). */
  comments: CommentInfo[];
  /** Markers, when there are any. */
  markers?: CommentInfo[];
  /** Adjustments (edits on a range), when there are any. */
  adjustments?: AdjustmentInfo[];
  view: ViewInfo;
  /** With several timelines: the one read here, and every timeline (proposals: cutroom.proposals.list). */
  timeline?: TimelineInfo;
  timelines?: TimelineInfo[];
  /**
   * The template this project was made from (its name) and its notes for Claude: the house style for
   * every edit here (hook length, caption look, how it ends). Follow them unless the person says otherwise.
   */
  template?: { template?: string; notes?: string };
  /** The slots of the template this project was made from, in timeline order: where the person's own files go. See fillSlots. */
  slots?: SlotInfo[];
  /** The export settings this project keeps (the Export dialog starts from them). */
  exportSettings?: ExportSettings;
  /** Set when the export would only upscale this timeline's footage. */
  exportUpscale?: string;
  /** 9:16 projects: the safe-zone rule and the clips in an unsafe area now (fix them). */
  safeZones?: SafeZonesBrief;
}

/** Export settings. ratio "project" / resolution "project": the project's own. resolution is the SHORT side (1080p HD, 1440p 2K, 2160p 4K: 9:16 at 2160p = 2160x3840). Old `size` still accepted. */
export interface ExportSettings {
  ratio: 'project' | '9:16' | '3:4' | '4:5' | '1:1' | '16:9';
  resolution: 'project' | '1080p' | '1440p' | '2160p';
  fps?: number;
  quality: 'high' | 'medium' | 'small';
  captions: 'video' | 'srt' | 'both' | 'off';
  dynamicRange?: 'sdr' | 'hdr';
  loudness?: -14 | -16;
  /** SDR only. "auto" (default): the fastest encoder that looks as good; larger file. "quality": slower libx264, smallest file. */
  encoder?: 'auto' | 'quality';
}

/** Presets saved on their own (outside any project): a caption or text style, a text animation, export settings. */
export type PresetKind = 'captionStyle' | 'textAnimation' | 'exportSettings';

/** Transform (picture placement). x, y: offset of the center from the frame center in project pixels; scale 1 = fits; rotation in degrees. */
export interface Transform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
}

/** Share cut from each side, 0 to 0.9 (at least 5% must remain). */
export interface Crop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The canvas: what shows where the picture does not cover the frame (none: black, blur: a blurred copy, color). color is #rrggbb. */
export interface Background {
  kind: 'none' | 'blur' | 'color';
  color?: string;
}

/** Color adjust: exposure -2..2 stops, contrast 0..2, saturation 0..2, temperature -1..1 (neutral 0, 1, 1, 0). */
export interface Color {
  exposure: number;
  contrast: number;
  saturation: number;
  temperature: number;
}

export interface Transition {
  kind: 'crossfade' | 'fadeBlack';
  /** Timeline frames. */
  length: number;
  /** A crossfade with a look (see setTransition): its effect, and the direction or colour it takes. */
  effect?: TransitionEffect;
  direction?: 'left' | 'right' | 'up' | 'down';
  color?: string;
}

/** Transition effects: crossfades with a look. */
export type TransitionEffect = 'whip' | 'flash' | 'zoomIn' | 'zoomOut' | 'slide' | 'push' | 'dip' | 'blur' | 'glitch';

/** Text animation presets (CapCut's names): In, Out and Loop each take one. */
export type TextAnimPreset = 'fade' | 'pop' | 'slam' | 'slideUp' | 'slideDown' | 'slideLeft' | 'slideRight' | 'typewriter' | 'wipe' | 'bounce' | 'zoom' | 'shake' | 'blurIn';

/** One part of a text animation: a preset name, or the preset with its length (a Loop's period) and easing. */
export type TextAnimPart = TextAnimPreset | { preset: TextAnimPreset; length?: Time; ease?: Ease };

/** A text, counter or shape clip's animation: In as it appears, Out as it goes, Loop in between. */
export interface TextAnimation {
  in?: TextAnimPart;
  out?: TextAnimPart;
  loop?: TextAnimPart;
}

/** Shape clips. */
export type ShapeKind = 'arrow' | 'circle' | 'rectangle' | 'line' | 'underline' | 'highlight';

/** Text style. size is a share of the frame height (0.02 to 0.3); colors are #rrggbb. Words written *like this* use highlightColor. */
export interface TextStyle {
  font: string;
  weight: 400 | 600 | 700 | 800;
  size: number;
  color: string;
  outlineColor: string;
  /** Share of the text size, 0 to 0.3. */
  outlineWidth: number;
  shadow: boolean;
  boxColor: string;
  /** 0 = no box. */
  boxOpacity: number;
  /** "multi" wraps (up to 3 lines); "mono" keeps one line. */
  lines: 'multi' | 'mono';
  align: 'left' | 'center' | 'right';
  highlightColor: string;
  /** Word timing (captions with word times): "all" words (default), only the "line" being said, or only the "word". */
  wordMode?: 'all' | 'line' | 'word';
  /** Color of the word being said. */
  activeColor?: string;
  /** A box behind the word being said, in this color. */
  activeBox?: string;
  /** Opacity of words not said yet: 0 hides them until they are said. */
  upcoming?: number;
  /** Each word pops in as it is said. */
  pop?: boolean;
  /** Color of ~~struck~~ words (visible corrections: "~~2025~~ 2035"). */
  strikeColor?: string;
}

/**
 * New-file media operations (the original file is never changed). Each runs as
 * a background JOB that writes a NEW file into the project's media/derived
 * folder; the script that starts it gets a job handle at once (the job is not
 * limited by the script's time limit). When the job is done, a later script
 * adds the file with cutroom.media.useJob(id). Results are at most 4K; larger
 * sources must be resized first. At most 2 jobs per agent and 4 in all wait or run at a time.
 * - color: { brightness?: -1..1, contrast?: 0..3, saturation?: 0..3, gamma?: 0.1..10 }
 * - denoise: { strength?: "light" | "medium" | "strong" } (picture and sound)
 * - stabilize: { strength?: "light" | "medium" | "strong" }
 * - loudness: { target?: -30..-5 LUFS, default -14 }
 * - extractAudio: {} (the audio as its own file)
 * - resize: { width: 16..4096, height: 16..4096 }, at most 3840x2160 pixels in all
 */
export type MediaOperation = 'color' | 'denoise' | 'stabilize' | 'loudness' | 'extractAudio' | 'resize';

/** The API inside run_script. Every call returns a Promise: use await. */
export interface CutroomApi {
  // ---------------- reading ----------------
  /** The whole project as the script sees it now (including the script's own changes so far). */
  project(): Promise<ProjectInfo>;
  clip(clip: ClipRef): Promise<ClipInfo>;
  track(track: TrackRef): Promise<TrackInfo>;
  /** Clips under a timeline time, top track first. Optionally only on one track. */
  clipsAt(at: Time, options?: { track?: TrackRef }): Promise<ClipInfo[]>;
  /** A time as frames. Durations like "2s" too. */
  frames(time: Time): Promise<number>;
  /** Frames as a timecode HH:MM:SS:FF. */
  timecode(frames: number): Promise<string>;

  // ---------------- project ----------------
  /**
   * Changes the frame size and/or frame rate (one undo step). A new size re-fits every picture (fit
   * or fill stays) and scales moved positions. A new rate converts every time (clips, fades,
   * transitions, adjustments, comments) to the nearest frame at that rate; read the project again after.
   * madeFor: the platforms a 9:16 video is made for (its safe zones; several = the union), [] for None.
   */
  setSettings(change: { width?: number; height?: number; fps?: number; madeFor?: Platform[] }): Promise<{ name: string; fps: number; width: number; height: number; madeFor?: Platform[] }>;
  /** The safe zones (9:16 only; Made for never set = all three): the rule, the areas in project pixels, the sources. */
  getSafeZones(): Promise<SafeZonesInfo>;
  /**
   * Captions, titles, stickers and pictures-in-picture in an unsafe area (box at the start and each
   * keyframe; text boxes estimated a little wide). Fix each: move it (setFrame transform) or shrink it.
   */
  checkSafeZones(options?: { clips?: ClipRef | ClipRef[]; start?: Time; end?: Time }): Promise<{ platforms: Platform[]; issues: SafeZoneIssue[] }>;
  /**
   * Renames the project (one undo step, under your name). The name is the project file's name
   * too, so Cutroom renames the file, and its folder when the project has one of its own in the
   * projects folder; media keeps working. Characters a file name can't hold (/ \ : * ? " < > |)
   * are left out and long names are cut to about 60 characters; a name another project has gets
   * a number ("Trip 2"). Returns the name the project got, with a `note` when it differs from the
   * one you asked for. Only while the project is open in Cutroom (not with Cutroom closed).
   * A new project is named after the first video imported into it until someone names it.
   */
  renameProject(name: string): Promise<{ name: string; note?: string }>;

  // ---------------- tracks ----------------
  /** A new track. index: position from the top (default: right above the other tracks of its kind, so it draws in front). */
  addTrack(kind: TrackKind, options?: { name?: string; index?: number }): Promise<TrackInfo>;
  /** Deletes a track and its clips (their comments go to history). */
  removeTrack(track: TrackRef): Promise<void>;
  renameTrack(track: TrackRef, name: string): Promise<TrackInfo>;
  /** Moves a track to a position from the top (stacking order). */
  moveTrack(track: TrackRef, index: number): Promise<TrackInfo>;
  setTrackAudio(track: TrackRef, change: { muted?: boolean; solo?: boolean }): Promise<TrackInfo>;

  // ---------------- clips ----------------
  /** Puts media on a track. Default track: the first video track (audio track for sound), made if missing. Default range: the whole file (images: 5 s). */
  addClip(options: { media: MediaRef; start: Time; track?: TrackRef; in?: Time; out?: Time }): Promise<ClipInfo>;
  /**
   * A caption (kind "caption", on a captions track) or a title (kind "title", on a text track).
   * Give end or length (default 2 s). Without `track` it goes on the first track of that kind
   * (top first) that is free for that time, or on a new one. track "new": a new track of its
   * own on top of the others of its kind (pass the returned trackId to later calls to keep
   * adding there). style: a preset name ("Clean", "Bold outline", "Boxed", "One line",
   * "Yellow", "Title") or style fields.
   */
  addText(options: { text: string; start: Time; end?: Time; length?: Time; kind?: 'caption' | 'title'; track?: TrackRef | 'new'; style?: string | Partial<TextStyle>; position?: { x?: number; y?: number; scale?: number } }): Promise<ClipInfo>;
  /** Moves a clip in time and/or to another track. */
  move(clip: ClipRef, to: { start?: Time; track?: TrackRef }): Promise<ClipInfo>;
  /** Moves several clips at once (checked for overlaps after all moved). */
  moveMany(moves: { clip: ClipRef; start?: Time; track?: TrackRef }[]): Promise<ClipInfo[]>;
  /**
   * Reorder: puts clips right `before` or `after` another clip, on that clip's track (give one of the two).
   * Later clips there move right by the moved clips' length, and the gap on the track they left closes;
   * their separate audio and captions follow. Several clips (of one track) go in time order, end to end.
   */
  moveBeside(clips: ClipRef | ClipRef[], where: { before?: ClipRef; after?: ClipRef }): Promise<ClipInfo[]>;
  /** Trims edges to new timeline positions (start and/or end). */
  trim(clip: ClipRef, to: { start?: Time; end?: Time }): Promise<ClipInfo>;
  /** Splits at a timeline time inside the clip. Returns [left, right]. */
  split(clip: ClipRef, at: Time): Promise<[ClipInfo, ClipInfo]>;
  /** Deletes clips. ripple: a ripple delete (later clips on the same track move left to close the gap). Either way, time left empty on EVERY track closes: everything after it moves left together (in sync). */
  remove(clips: ClipRef | ClipRef[], options?: { ripple?: boolean }): Promise<void>;
  /** Moves every clip on a track left so no gaps are left. */
  closeGaps(track: TrackRef): Promise<void>;
  /** Slip: slides the footage inside a clip by a signed number of source frames; the clip stays put. */
  slip(clip: ClipRef, by: Time): Promise<ClipInfo>;
  /**
   * Swaps a clip's media; it keeps its start. Comments on it go to history. length "clip" (default) keeps
   * its length (a shorter file plays in full, leaving a gap); "media" uses the new file's full length and
   * moves the later clips on the track. Or pick in/out. A folder file: media.import it in the same script.
   * overlay: true leaves the clip and puts the new media on a NEW track above it, same place, silent; returns the new clip.
   */
  replaceMedia(clip: ClipRef, media: MediaRef, options?: { in?: Time; out?: Time; overlay?: boolean; length?: 'clip' | 'media' }): Promise<ClipInfo>;
  /**
   * Copy, then edit: copies a video-track clip (or its part from start to end) onto a NEW track right
   * above it and returns the copy (silent). Change the copy (setColor, setFilter, setFrame...); the
   * original stays below. name: the new track's name.
   */
  layer(clip: ClipRef, options?: { start?: Time; end?: Time; name?: string }): Promise<ClipInfo>;
  /** Copies clips onto new tracks right above their tracks, at the same times. */
  duplicate(clips: ClipRef | ClipRef[]): Promise<ClipInfo[]>;
  /** Speed 0.1 to 100 (audio keeps its pitch; muted by default above 4x). Replaces a speed curve. ripple (default true): later clips on the track move with its end. */
  setSpeed(clip: ClipRef, speed: number, options?: { ripple?: boolean }): Promise<ClipInfo>;
  /** Speed curve (speed ramp); the clip's length follows it. A preset, or { points } (at: share of the clip 0 to 1, first 0, last 1; speed 0.1 to 100; ease as keyframes), or null for 1x. Parts above 4x are silent. ripple as setSpeed. */
  setSpeedCurve(clip: ClipRef, curve: SpeedCurvePreset | { preset?: SpeedCurvePreset | 'custom'; points?: { at: number; speed: number; ease?: Ease }[] } | null, options?: { ripple?: boolean }): Promise<ClipInfo>;
  reverse(clip: ClipRef, on?: boolean): Promise<ClipInfo>;
  /** Freeze frame: inserts a still of the frame at `at` for `length`; later clips on the track move right. Returns the still. */
  freeze(clip: ClipRef, at: Time, length: Time): Promise<ClipInfo>;
  /** Volume 0 to 2 (1 as recorded); fades as times. With range: only volume, on that range (an adjustment; target a clip, clips or a track). */
  setAudio(clip: ClipRef | ClipRef[] | TrackRef, change: { volume?: number; muted?: boolean; fadeIn?: Time; fadeOut?: Time }, options?: { range?: { start: Time; end: Time } }): Promise<ClipInfo | AdjustmentInfo>;
  /** Separate audio: moves a video clip's audio to an audio track as its own clip, linked: it follows the picture's moves, trims and speed. Returns the new audio clip. */
  detachAudio(clip: ClipRef, options?: { track?: TrackRef }): Promise<ClipInfo>;
  /** Transform, crop, fit, opacity and canvas (background); fields you leave out stay; null resets one. Transform fields merge with the current ones. With range: only opacity, on that range (an adjustment). */
  setFrame(clip: ClipRef | ClipRef[] | TrackRef, change: { transform?: Partial<Transform> | null; crop?: Crop | null; fit?: 'fit' | 'fill'; opacity?: number; background?: Background | null }, options?: { range?: { start: Time; end: Time } }): Promise<ClipInfo | AdjustmentInfo>;
  /** Color adjust (fields merge with the current values); null resets to as shot. With range: an adjustment on that range (on top of the clip's own color), returns AdjustmentInfo. */
  setColor(clip: ClipRef | ClipRef[] | TrackRef, color: Partial<Color> | null, options?: { range?: { start: Time; end: Time } }): Promise<ClipInfo | AdjustmentInfo>;
  /** A named filter: "vivid", "mono", "warm", "cool", "faded", "punch"; null removes it. With range: an adjustment on that range (on a clip, clips, or a track such as "V1"). */
  setFilter(clip: ClipRef | ClipRef[] | TrackRef, filter: string | null, options?: { range?: { start: Time; end: Time } }): Promise<ClipInfo | AdjustmentInfo>;
  /**
   * Transition on a clip edge: "in" takes crossfade (from the touching clip before it), fadeBlack, or an
   * effect: "whip" (a fast pan with motion blur), "flash" (white), "zoomIn", "zoomOut", "slide", "push",
   * "dip" (dip to color), "blur" or "glitch" (RGB split); "out" takes fadeBlack. kind null removes it.
   * Default length 0.5 s (whip and flash look best at 0.2 to 0.4 s). An effect is a crossfade with a look:
   * it needs the touching clip before, and is never longer than half of either clip (a longer length is
   * shortened to the longest that fits; the History line says so). A crossfade into a clip with too
   * little footage before its start overlaps the two clips (that clip and the ones after it on its track
   * move back by the missing part), in the same step. options.direction ("left" default, "right", "up",
   * "down": the way the picture moves) for whip, slide and push; options.color (#rrggbb, default black) for dip.
   */
  setTransition(clip: ClipRef, edge: 'in' | 'out', kind: 'crossfade' | 'fadeBlack' | TransitionEffect | null, length?: Time, options?: { direction?: 'left' | 'right' | 'up' | 'down'; color?: string }): Promise<ClipInfo>;
  /**
   * Text animation (CapCut's Animation for text) on a title, caption, counter or shape clip: `in` as it
   * appears, `out` as it goes, `loop` in between (its length is the period). Each part is a preset name
   * ("fade", "pop", "slam" (stamped down from big: a hook title), "slideUp", "slideDown", "slideLeft",
   * "slideRight", "typewriter", "wipe", "bounce", "zoom", "shake", "blurIn") or { preset, length, ease }.
   * Defaults: In and Out 0.5 s, a Loop's period 1 s; ease "out" for In, "in" for Out. null takes it off.
   * The preview and the export draw every frame of it the same way.
   */
  setTextAnimation(clip: ClipRef, animation: TextAnimation | null): Promise<ClipInfo>;
  /**
   * A shape as its own clip on a Text track (like addText for titles): "arrow" (points right; turn it
   * with setFrame's transform.rotation), "circle", "rectangle", "line", "underline" or "highlight" (a
   * see-through marker). Sizes in project pixels (defaults fit a 1080-high frame); color #rrggbb;
   * stroke: line thickness; fill: filled instead of outlined. animation: as setTextAnimation (a "wipe"
   * In draws it on). Returns the new clip.
   */
  addShape(options: { shape: ShapeKind; start: Time; end?: Time; length?: Time; track?: TrackRef | 'new'; position?: { x?: number; y?: number; scale?: number }; color?: string; width?: number; height?: number; stroke?: number; fill?: boolean; opacity?: number; animation?: TextAnimation }): Promise<ClipInfo>;
  /**
   * A number counter as a title clip: counts from `from` to `to` over `countFor` (default the whole
   * clip), eased ("out" by default). `label` is its text with {n} where the number goes (default "{n}"),
   * for example "{n} views" gives "0 views" … "10,000 views". decimals 0 to 3; separator (default true)
   * writes 10,000. style and position as addText; animation as setTextAnimation. Returns the new clip.
   */
  addCounter(options: { from: number; to: number; start: Time; end?: Time; length?: Time; label?: string; decimals?: number; separator?: boolean; ease?: Ease; countFor?: Time; track?: TrackRef | 'new'; style?: string | Partial<TextStyle>; position?: { x?: number; y?: number; scale?: number }; animation?: TextAnimation }): Promise<ClipInfo>;
  /**
   * Seamless loop for a looping reel: the end flows into the start. The opening clip's first `length`
   * frames (default 0.5 s) are copied onto a new track over the last ones, fading in, and that much is
   * cut from the start of every track, so the last frame shows the footage right before the first
   * frame's. Returns what the first and last frames show and `continuous` (true when they run on).
   * One undo step. Refused when the opening clip is reversed, frozen or sped up, or too short.
   */
  makeSeamlessLoop(options?: { length?: Time }): Promise<{ blend: number; copy: ClipInfo; first: { clipId: string; mediaId: string; sourceFrame: number } | null; last: { clipId: string; mediaId: string; sourceFrame: number } | null; continuous: boolean }>;
  /** Text of a caption or title. */
  setText(clip: ClipRef, text: string): Promise<ClipInfo>;
  /** Style of a caption or title: a preset name, style fields (merged with the current style), or null for the default. */
  setTextStyle(clip: ClipRef, style: string | Partial<TextStyle> | null): Promise<ClipInfo>;
  /** Takes one edit off a clip, back to its default; its other edits stay. edit: "look", "speed", "reverse", "position", "crop", "opacity", "background", "transitionIn", "transitionOut", "volume", "fades", "style", "mask", "border" (the clip frame: border, corners, shadow), "chromaKey" or "removeBg" (Remove background). */
  resetEdit(clip: ClipRef, edit: string): Promise<ClipInfo>;

  // ---------------- masks, clip frames and chroma key ----------------
  /**
   * A mask on a video or image clip (CapCut, Premiere and Resolve call it a mask): `shape` "rectangle",
   * "ellipse" (or "circle": an ellipse with width = height), "line" (a split: keeps the part below the
   * line; turn it with rotation), "mirror" (a band), "heart" or "star". Fields merge with the current
   * mask (a new mask starts centred at 60% of the picture); `size` sets width and height at once.
   * Units: the picture's shorter side is 1 (see Mask). null removes it (and its keyframes). Animate
   * it with animate(clip, "maskX" | "maskY" | "maskWidth" | "maskHeight" | "maskRotation" |
   * "maskFeather", ...): the keyframes stick to the footage.
   */
  setMask(clip: ClipRef, mask: (Partial<Omit<Mask, 'shape'>> & { shape?: Mask['shape'] | 'circle'; size?: number }) | null): Promise<ClipInfo>;
  /**
   * The clip frame: a border (an inner stroke that follows the mask, or the picture's edge), round
   * corners and a drop shadow. Fields merge with the current frame; null in a field removes it; null
   * removes all. border: { width, color } (default color gold "#d4a62a"); radius: project pixels;
   * shadow: { color, opacity, blur, x, y } (default black, 0.5, 24 px blur, 8 px down). Picture in
   * picture with a gold ring: setMask(face, { shape: "circle", size: 0.8 }) then
   * setClipFrame(face, { border: { width: 10 }, shadow: {} }).
   */
  setClipFrame(clip: ClipRef, frame: { border?: Partial<ClipFrame['border'] & object> | null; radius?: number | null; shadow?: Partial<ClipFrame['shadow'] & object> | null } | null): Promise<ClipInfo>;
  /**
   * Chroma key (green screen) on a video or image clip: `color` (default "#00ff00"; pick the screen's
   * real color for a clean key), strength, softness and spill as in ChromaKey; fields merge with the
   * current key. null removes it. The preview and the export key the same way.
   */
  setChromaKey(clip: ClipRef, key: Partial<ChromaKey> | null): Promise<ClipInfo>;
  /**
   * Remove background (CapCut's name): cuts the person out of a video or image clip, no green screen needed
   * (a people model, MODNet, runs in the Cutroom app on this computer; nothing is uploaded). `on`
   * defaults to true; false puts the background back. One undo step; the person sees a badge with
   * your name and can Reset it. The cut-out is made in the background (the person's Tasks panel shows
   * it): read the clip's `removeBackground.status` in read_project ("done" when the preview and the
   * export show it). It is applied first: then the chroma key, the look, the mask and the border, so
   * a mask or a border on top works as usual. Put a new background on a track below the clip. Videos
   * play forwards at one speed up to 4x (no reverse, no speed curve).
   */
  removeBackground(clip: ClipRef, on?: boolean): Promise<ClipInfo>;

  // ---------------- keyframes (animation) ----------------
  /**
   * Animates one property of a video or image clip (volume: of a clip with sound) with keyframes: each
   * [time, value, ease?] pins the value at that timeline time (on the clip); in between it eases from one
   * to the next (ease of the earlier keyframe; default "inOut"); before the first and after the last it
   * holds. Replaces that property's keyframes ([] takes them off). Keyframes stick to the footage: trims,
   * moves, splits and speed changes keep them on the same picture. A property with keyframes can't be set
   * with setFrame, setColor or setAudio (refused); change its keyframes. One History line, under your name.
   */
  animate(clip: ClipRef, prop: KeyProp, keys: ([Time, number] | [Time, number, Ease] | { at: Time; value: number; ease?: Ease })[]): Promise<ClipInfo>;
  /** Picture in picture: the picture shrinks into a corner from `at` (default: the clip's start) over `length` (default 0.5 s), to `size` of its size then (default 0.35). */
  shrinkToCorner(clip: ClipRef, options?: { corner?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'; at?: Time; length?: Time; size?: number }): Promise<ClipInfo>;
  /** A quick zoom to `amount` (default 1.25) over `length` (default 0.1 s) from `at`. */
  punchIn(clip: ClipRef, options?: { at?: Time; amount?: number; length?: Time }): Promise<ClipInfo>;
  /** A slow, steady zoom to `amount` (default 1.15) from `at` until `end` (default: the clip's end). */
  pushIn(clip: ClipRef, options?: { at?: Time; end?: Time; amount?: number }): Promise<ClipInfo>;
  /** A slow zoom to `amount` (default 1.2) and a pan (only as far as the zoom covers, so no edge shows), from `at` until `end` (default: the clip's end). */
  kenBurns(clip: ClipRef, options?: { at?: Time; end?: Time; amount?: number }): Promise<ClipInfo>;
  /** A tall picture (a screenshot) fills the frame and scrolls from its top to its bottom ("down", default) or up, from `at` until `end` (default: the clip's end). */
  scroll(clip: ClipRef, options?: { at?: Time; end?: Time; direction?: 'down' | 'up' }): Promise<ClipInfo>;

  // ---------------- auto captions ----------------
  /**
   * Captions from the speech in a clip or a track, made on this computer with whisper.cpp (offline,
   * with word times), the same job and the same captions as the editor's Auto captions sheet.
   * `source`: a clip, or a track code such as "V1" (every clip with speech on it); left out, the one
   * track with speech. `language`: "auto" (default) or a code ("en", "es", "fr", "de", "pt", ...).
   * `keywords`: spelling hints for names and terms (a list or one string). `rules`: fillers (remove
   * um, uh), punctuation (remove it), censor (profanity as "f***"), numbers (spell out; an amount of
   * money such as "$5" stays in digits), latin
   * (write in Latin letters) and acronyms (expand them): the last two use Claude. `range`:
   * { start, end } or "marked" (the In/Out range): only that time. `style`: a preset ("Highlight",
   * "Karaoke", "Pop", "Word box", "Line by line", "Word by word", "Clean" or any text style) or
   * style fields. `maxChars` per line (default 24) and `lines` (1 or 2, default 2); a line runs up to
   * 20% over `maxChars` only to keep a short word from standing alone.
   * Captions are ordinary caption clips (edit their text with setText: word times are kept) on a
   * Captions track; they stick to the footage they were spoken in (moving, trimming, splitting,
   * speed and frame-rate changes keep them in sync). Generating again over the same clip and time
   * replaces the earlier captions; the transcript is saved in the project, so other rules or a
   * style never run speech-to-text again. Every caption of the set has one text size: in a narrow
   * project the lines are shorter than maxChars so that each fits at the style's size (for more
   * words in a caption, pass a style with a smaller size). What is said twice (a slip and a new start) is in the
   * words twice. Where voice is left that no word carries, `note` names those stretches in the
   * file's time ("voice without words in "talk.mov" (file time): 5.4–7.9 s; listen or look there"):
   * look there (look_at_footage with from and to) before you cut or trust the captions around it.
   * When speech-to-text is still running this returns
   * { status: "transcribing", progress } and changes nothing: call it again with the same options.
   */
  generateCaptions(options?: {
    source?: ClipRef | TrackRef;
    language?: string;
    keywords?: string | string[];
    rules?: { fillers?: boolean; punctuation?: boolean; censor?: boolean; numbers?: boolean; latin?: boolean; acronyms?: boolean };
    range?: { start: Time; end: Time } | 'marked';
    style?: string | Partial<TextStyle>;
    maxChars?: number;
    lines?: 1 | 2;
    /** How long this call waits for speech-to-text, in SECONDS (default 20, at most 25). */
    wait?: number;
  }): Promise<{ status: 'done'; language: string; captions: ClipInfo[]; note?: string } | { status: 'transcribing'; progress: number; note: string }>;

  // ---------------- audio kit: sound effects, ducking, bleeps, Enhance voice, beats ----------------
  /** The bundled sound effects (CC0): name, label, length in seconds and search tags. */
  soundEffects(): Promise<{ name: string; label: string; seconds: number; tags: string[] }[]>;
  /**
   * Adds a bundled sound effect ("whoosh", "pop", "click", "swoosh", "ding", "riser", "impact",
   * "typing", "camera-shutter", "notification", "bleep" and more: see soundEffects) at timeline time
   * `at`, on `track` (an audio track) or the first audio track free then (a new one when none is).
   * The file is copied into the project's media/sfx folder. Returns the new clip.
   */
  addSoundEffect(options: { name: string; at: Time; track?: TrackRef; volume?: number }): Promise<ClipInfo>;
  /**
   * Auto ducking: lowers this track (the music) while the `voice` track has speech, by `amount` dB
   * (default -12; 12 means the same), going down over `attack` ms (default 150; it is down when the
   * voice starts) and back up over `release` ms (default 400). `voice` may be left out when exactly
   * one other track has sound. Speech is found in the voice files' audio on this computer; the preview
   * and the export apply the same gain curve. `null` turns it off.
   */
  setDucking(track: TrackRef, options: { voice?: TrackRef; amount?: number; attack?: number; release?: number } | null): Promise<TrackInfo>;
  /**
   * Bleeps words: a caption (auto captions) bleeps its words (`words`: indexes, 0 is the first; all
   * when left out) at their own time in the footage; a clip with sound bleeps `range` (timeline
   * times). `mode`: "tone" (default, a 1 kHz bleep) or "silence". Bleeps stick to the footage like
   * captions do (moves, trims, splits, speed). Returns the clip with sound that holds them.
   */
  bleep(clip: ClipRef, options: { words?: number[]; range?: { start: Time; end: Time }; mode?: 'tone' | 'silence' }): Promise<ClipInfo>;
  /** Takes every bleep off a clip with sound. */
  removeBleeps(clip: ClipRef): Promise<ClipInfo>;
  /** Enhance voice on a clip with sound (high-pass, denoise, gentle compressor, de-ess), or off with false. */
  enhanceVoice(clip: ClipRef, on?: boolean): Promise<ClipInfo>;
  /**
   * Detects the beats of a music clip and marks them on it (they follow the footage). It also guesses
   * the drops (a sudden rise in loudness and bass after a build-up or a quieter part) and marks those
   * as drops. Returns the tempo, the beats and the drops in timeline frames.
   */
  detectBeats(clip: ClipRef): Promise<{ bpm: number; beats: number[]; drops: number[]; clip: ClipInfo }>;
  /** Adds a beat marker on a clip with sound at timeline time `at` (a marker within 50 ms is replaced). */
  addBeat(clip: ClipRef, at: Time): Promise<ClipInfo>;
  /** Adds a drop marker (where the music drops: "put the title slam on the drop") at timeline time `at`. */
  addDrop(clip: ClipRef, at: Time): Promise<ClipInfo>;
  /** Makes the marker nearest `at` (within 0.25 s) a "beat" or a "drop". */
  setBeatKind(clip: ClipRef, at: Time, kind: 'beat' | 'drop'): Promise<ClipInfo>;
  /** Takes the marker nearest `at` (within 0.25 s) off the clip. */
  removeBeat(clip: ClipRef, at: Time): Promise<ClipInfo>;
  /**
   * Sync by audio: lines up clips that recorded the same moment (cameras, a phone, a microphone).
   * `to` (default: the first) stays; the others move to it, on free or new tracks. `notSynced` clips
   * stay put ("speed": not at normal speed; "beforeStart": it would end before the timeline starts).
   */
  syncByAudio(clips: ClipRef[], options?: { to?: ClipRef }): Promise<{ synced: ClipInfo[]; notSynced: { id: string; reason: 'noMatch' | 'noSound' | 'speed' | 'beforeStart' }[]; trimmedFrames: number }>;
  /**
   * "Cut my clips to the beat": the clips (a list, a clip, or a track's clips) are laid end to end
   * from the first one's start, each ending on a marker: the `every`-th beat after its start
   * (default 1; drops count as beats) when its footage reaches it, else the last one it reaches.
   * `every: "drop"`: on the drops only. Clips only get shorter.
   * `beats`: the clip whose markers to use (default: every marker on the timeline).
   */
  cutToBeats(clips: ClipRef | ClipRef[] | TrackRef, options?: { every?: number | 'drop'; beats?: ClipRef }): Promise<{ cut: number; clips: ClipInfo[] }>;
  // ---------------- animation clips ----------------
  /**
   * An animation (a Remotion component you write: three.js, text, shapes) as a NEW clip. A placeholder
   * clip lands at once (on a new video track above the others unless `track` is given) and renders in
   * the background (the person sees its progress in Tasks); the render replaces it in place, as one
   * undo step under your name. `transparent` (default true): a see-through background over the footage.
   * `props`: the on-screen texts and numbers, passed to the component as props (people edit them in
   * "Edit animation"). `assets`: project files it loads (animationAssets lists them). The make_animation
   * tool's description is the guide to writing the code; prefer that tool (the code is a plain argument there).
   */
  makeAnimation(options: { title: string; code: string; start: Time; duration: Time; track?: TrackRef | 'new'; width?: number; height?: number; transparent?: boolean; props?: Record<string, string | number | boolean | string[]>; assets?: string[] }): Promise<ClipInfo>;
  /** Changes an animation clip's recipe (props are merged) and renders it again; the clip keeps its place. */
  editAnimation(clip: ClipRef, change: { title?: string; code?: string; duration?: Time; width?: number; height?: number; transparent?: boolean; props?: Record<string, string | number | boolean | string[]>; assets?: string[] }): Promise<ClipInfo>;
  /** An animation clip's recipe, with its code. */
  getAnimation(clip: ClipRef): Promise<AnimationInfo>;
  /** 3D models (GLB, glTF, STL) and pictures in the project folder an animation may load, by path. */
  animationAssets(): Promise<{ path: string; name: string; kind: 'model' | 'image'; sizeBytes: number }[]>;

  // ---------------- templates and presets ----------------
  /**
   * Templates: any project can become one (Make template saves a COPY: later edits to this project never
   * change it). A template is the whole video: text, shapes, animations, sounds and music stay as they are,
   * and every camera clip and photo on a video track becomes a SLOT for the next video's own footage, with
   * its place, look and length. The old footage stays in the slot as its example (a small copy). Camera
   * clips that must stay the same (a logo, an intro) are set with setKeepInTemplate. The captions' words,
   * comments and History are left out (the caption style is kept). Templates are never listed as projects
   * (list_projects).
   */
  listTemplates(): Promise<{ id: string; name: string; updated: number }[]>;
  /**
   * Saves a template from this project as it is at this call (default name: the project's). Templates,
   * new projects and presets are made only AFTER the script commits (a failed or repeated script leaves
   * nothing behind); the run_script logs say what was made ("After the script: ...").
   */
  makeTemplate(options?: { name?: string }): Promise<{ name: string; note: string }>;
  /** A new project from a template (by id or name), made in the save folder after the script; the person opens it. */
  newFromTemplate(template: string): Promise<{ template: string; note: string }>;
  /**
   * Puts the person's own files in slots of the template (read_project lists them under "slots").
   * slots: a slot's number, a clip of it, or a list. media: one file, or a list: one for each slot, in
   * timeline order (for one slot of fast cuts: up to one for each clip).
   * The look, position, crop and mix of the slot stay; a file of another shape is cropped to fill the
   * picture when the example did (look at it: setFrame moves the crop); a crossfade gets shorter when the
   * file has no footage before its in point. A "talk" slot takes the length of the file
   * (or of in to out, in the FILE's time) and everything after it moves; a "picture" slot keeps its length:
   * a file that is too short plays slower (half speed at most), then its last frame holds; a time-lapse slot
   * (4x or faster) plays all of the file, or of in to out, in its length. One file for
   * several clips (not several talk slots) gives each clip the next part of it, spread over the whole file (or over in to out).
   * A freeze frame after a slot follows it by itself. In a shot split by one, start the next part where the
   * one before it ended.
   * A filled slot can be filled again. Its old captions go: make new ones with generateCaptions.
   */
  fillSlots(slots: number | ClipRef | (number | ClipRef)[], media: MediaRef | MediaRef[], options?: { in?: Time; out?: Time }): Promise<ClipInfo[]>;
  /** Camera clips that stay the same in a template (a logo, an intro), in place of a slot (a clip, a list or a track code), or a slot again with false. Not for captions. */
  setKeepInTemplate(clips: ClipRef | ClipRef[] | TrackRef, keep?: boolean): Promise<ClipInfo[]>;
  /** The notes for Claude this project keeps (from its template): free text such as "hook in 2 s, karaoke captions, end on the CTA". */
  getTemplateNotes(): Promise<string>;
  /** Changes the notes (null or "" removes them); they go into a template made from this project. At most 4,000 characters. */
  setTemplateNotes(notes: string | null): Promise<string>;
  /** Saved presets by kind (their names). */
  listPresets(): Promise<{ captionStyle: string[]; textAnimation: string[]; exportSettings: string[] }>;
  /** Saves a preset (after the script): a caption or text clip's style (captionStyle) or animation (textAnimation, kept in seconds), or export settings (default: this project's). A name already saved is refused unless `replace: true`. */
  savePreset(kind: PresetKind, name: string, from?: ClipRef | ExportSettings | null, options?: { replace?: boolean }): Promise<{ name: string; note: string }>;
  /** Applies a saved preset: a style or animation to caption or text clips (a clip, a list or a track code), or export settings to this project. */
  applyPreset(kind: PresetKind, name: string, to?: ClipRef | ClipRef[] | TrackRef): Promise<ClipInfo[] | { exportSettings: ExportSettings }>;

  // ---------------- adjustments (edits on a range) ----------------
  adjustments: {
    /** Every adjustment, with where it is now. */
    list(): Promise<AdjustmentInfo[]>;
    /** Changes its value (filter, color, volume or opacity, by its kind) and/or its times (start, end: on every track it is on, it then covers the clips under them). */
    update(edit: string | { id: string }, change: { start?: Time; end?: Time; filter?: string; color?: Partial<Color>; volume?: number; opacity?: number }): Promise<AdjustmentInfo>;
    /** Takes an adjustment off (every clip it is on). */
    remove(edit: string | { id: string }): Promise<void>;
  };
  /** The old name of cutroom.adjustments (range edits): the same list, update and remove. */
  rangeEdits: CutroomApi['adjustments'];

  // ---------------- comments ----------------
  comments: {
    /** Comments (default), markers or "all"; by "person": their to-dos. timeline: an id, a name or "all" (default: the one you edit). */
    list(options?: { kind?: 'comment' | 'marker' | 'all'; by?: 'person' | 'agent'; timeline?: TimelineRef | 'all' }): Promise<CommentInfo[]>;
    /** A comment at a timeline time (a range with end), on the given clip or the top clip there. A range across clips is kept whole, each end moving with its clip. kind "marker": a marker. */
    add(options: { at: Time; end?: Time; text: string; clip?: ClipRef; kind?: 'comment' | 'marker'; color?: string }): Promise<CommentInfo>;
    /** Edits a note YOU wrote: new text (a marker: color too). */
    edit(comment: CommentRef, change: string | { text?: string; color?: string }): Promise<CommentInfo>;
    /** Resolves a comment with a reply that says what you did; it moves to history. */
    resolve(comment: CommentRef, reply?: string): Promise<void>;
    /** Deletes a note YOU wrote (resolve others' notes with a reply). */
    remove(comment: CommentRef): Promise<void>;
    /** Comment to marker or back (your own notes). */
    setKind(comment: CommentRef, kind: 'comment' | 'marker'): Promise<CommentInfo>;
  };

  /** A marker (a named flag on the ruler, on the clip there): for tags and notes to yourself; comments are for questions to the person. color: yellow (default), red, orange, green, blue, purple. */
  addMarker(options: { at: Time; name: string; color?: string; end?: Time; clip?: ClipRef }): Promise<CommentInfo>;
  /** Your marker's new name and/or color. */
  editMarker(marker: CommentRef, change: { name?: string; color?: string }): Promise<CommentInfo>;

  // ---------------- timelines and proposals ----------------
  /**
   * Timelines: versions of the video in one project (trial reels with different hooks). Each is an
   * independent copy; all share media, size and frame rate. A script edits the timeline it started on
   * (run_script's `timeline`; default the one shown); useTimeline switches the one the NEXT calls edit
   * and read. The script stays one undo step.
   */
  timelines: {
    list(): Promise<TimelineInfo[]>;
    /** A new empty timeline (Captions, Video and Audio tracks), or a copy of `from`. The person sees it after show. */
    create(options?: { name?: string; from?: TimelineRef }): Promise<TimelineInfo>;
    /** A copy of a timeline (default: the one being edited): every clip, edit, caption and comment. Default name "<name> copy". */
    duplicate(timeline?: TimelineRef, options?: { name?: string }): Promise<TimelineInfo>;
    rename(timeline: TimelineRef, name: string): Promise<TimelineInfo>;
    /** Deletes a timeline (the person can undo it). The last one can't be deleted. */
    remove(timeline: TimelineRef): Promise<void>;
    /** Shows a timeline to the person (applied when the script ends; not an undo step). */
    show(timeline: TimelineRef): Promise<void>;
  };
  /** Opens the Export dialog (after the script; app only) with these timelines checked (default: the one shown). The person starts it; several make a file each, named after it, in one folder. */
  export(options?: { timelines?: TimelineRef[] | 'all' }): Promise<{ timelines: string[]; note: string }>;
  /** The next calls edit (and cutroom.project() reads) this timeline. */
  useTimeline(timeline: TimelineRef): Promise<TimelineInfo>;
  /**
   * A proposal, for a BIG change (many clips, or "try a version"): a copy of the timeline (default: the
   * one being edited) that the next calls edit; later scripts reach it with run_script's timeline (its id).
   * The person compares their version with yours, then accepts (your changes replay onto their latest version as
   * one undo step; what can't apply is listed) or rejects. Small edits go straight on.
   */
  openProposal(options?: { timeline?: TimelineRef; name?: string }): Promise<TimelineInfo>;
  /** History lines, newest last (limit: default 20, at most 200): the timeline you edit, another (id or name), or "all". */
  history(options?: { timeline?: TimelineRef | 'all'; limit?: number }): Promise<{ summary: string; author: string; version: number; undone?: boolean; timeline?: string }[]>;
  proposals: {
    list(): Promise<ProposalInfo[]>;
    /** Its changes, and what would not apply if it were accepted now. */
    status(proposal: TimelineRef): Promise<ProposalInfo>;
    /** Drops a proposal you made (the person can undo it). */
    discard(proposal: TimelineRef): Promise<void>;
  };

  // ---------------- view (not undoable, not saved) ----------------
  view: {
    get(): Promise<ViewInfo>;
    /** Moves the playhead (applied when the script finishes). */
    setPlayhead(at: Time): Promise<void>;
    /** Sets the range (the In and Out marks); null clears it. */
    setMarks(marks: { in: Time; out: Time } | null): Promise<void>;
    /** Selects clips in the editor. */
    select(clips: ClipRef[]): Promise<void>;
  };

  // ---------------- media ----------------
  media: {
    list(): Promise<MediaInfo[]>;
    /** Probes the file again (duration, size, frame rate, codecs). */
    probe(media: MediaRef): Promise<MediaInfo & { videoCodec?: string; audioCodec?: string; sizeBytes?: number; hdr?: boolean }>;
    /**
     * Starts a background job that makes a NEW file from a media item with one allowed
     * operation (see MediaOperation) and returns the job at once. Works on the project's own folder (a new project has one from its first change).
     * If this script fails, the job is cancelled.
     */
    derive(media: MediaRef, operation: MediaOperation, params?: Record<string, unknown>): Promise<MediaJob>;
    /** Your media jobs on this project (other agents' jobs are not shown). */
    jobs(): Promise<MediaJob[]>;
    /** One of your jobs. Jobs are also listed under "jobs" in read_project. */
    job(id: string): Promise<MediaJob>;
    /** Adds a finished job's file to the project (one undo step with the rest of the script). Swap it into a clip with replaceMedia; the original stays for undo. */
    useJob(id: string): Promise<MediaInfo>;
    /** Media files you may import: in the project's media/ folder, and anywhere in the project folder when Cutroom saved it or you trusted it. Names and probe info only. */
    listFolder(): Promise<{ path: string; name: string; kind: 'video' | 'audio' | 'image'; durationSec?: number; width?: number; height?: number; inProject: boolean }[]>;
    /** Adds a media file from listFolder (path relative to the project folder). */
    import(path: string): Promise<MediaInfo>;
  };
}
