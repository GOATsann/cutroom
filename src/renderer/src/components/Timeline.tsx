import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { hasMarkers, snapToBeat, timelineBeats } from '../../../core/audioKit';
import { AudioKitMarks, MarkerLane } from './AudioKit';
import { AUDIO_KIT } from '../strings';
import { createPortal } from 'react-dom';
import {
  Pin,
  PinOff,
  Music4,
  ArrowDown,
  ArrowUp,
  AudioLines,
  Blend,
  Captions,
  Check,
  ChevronDown,
  Copy,
  CopyPlus,
  Crosshair,
  Bookmark,
  Droplet,
  Ellipsis,
  Film,
  FoldHorizontal,
  Gauge,
  Headphones,
  ListX,
  LocateFixed,
  Frame,
  Magnet,
  Move,
  Crop,
  Paintbrush,
  Palette,
  Spline,
  MessageSquare,
  MessageSquareDashed,
  MessageSquarePlus,
  MousePointer2,
  MoveHorizontal,
  Pencil,
  Plus,
  Replace,
  Rewind,
  Scissors,
  Slice,
  Snowflake,
  Sunrise,
  Sunset,
  SquareDashedMousePointer,
  Trash2,
  Type,
  Unlink,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  captionSourceProblem,
  clipEnd,
  clipLength,
  clipSpeed,
  CURVE_NAME,
  playedToTimeline,
  toClipTime,
  toTimelineTime,
  trimTiming,
  formatTimecode,
  mediaFrames,
  type Clip,
  type CommandBody,
  type Comment,
  type Doc,
  type Track,
  type TrackKind,
  holdsText,
  newId,
  activeEdits,
  editAuthor,
  EDIT_LABEL,
  type EditKey,
  rangeEditsById,
  rangeKindsFor,
  rangeSpan,
  rangeValueOf,
  shortRange,
  type RangeEdit,
  type RangeEditKind,
  type KeyProp,
  PICTURE_PROPS,
  framesToSeconds,
  planInsertClips,
  syncClips,
  TRANSITION_EFFECT_LABEL,
  textClipLabel,
  notePlace,
  noteRange,
  spansClips,
  canBeSlot,
  type NoteAnchor,
  type SlotInfo,
  slotOwner,
} from '../../../core';
import { MEDIA_DRAG_TYPE, ProblemLabel, type MediaDragInfo, type MediaProblem } from './MediaBin';
import { rulerStep, rulerTicks } from './ruler';
import { thumbInterval } from '../../../shared/thumbs';
import { ANIMATION, AUTO, HDR_PREVIEW, MARKERS, NOTE_EDIT, NOTE_RANGE, PART, SLOTS, TEMPLATES, TIMELINE, slotName, who } from '../strings';
import { animationStatusText, type AnimationStatus } from './AnimationTools';
import { usePlayheadValue, type PlayheadSource } from '../playhead';
import { countRender } from '../renderCount';
import { AgentChip, Avatar, Button, Kbd, Menu, Segmented, Who, ago, useAutoGrow, useDismiss, useMenu, type Icon, type MenuItem } from './ui';
import { KeyLane } from './KeyLane';
import {
  HEAD_W,
  HOME_PX,
  MAX_ZOOM,
  MIN_ZOOM,
  RULER_H,
  SNAP_PX,
  TRACK_H,
  TRACK_H_MAX,
  TRACK_H_MIN,
  acceptsMedia,
  canGoOn,
  filmstripTiles,
  followScroll,
  clampZoom,
  contentEnd,
  fitZoom,
  laneWidth,
  snapStart,
  snapTargets,
  wheelAction,
} from '../timelineMath';
import { viewKey, type TimelineView, type TimelineViews } from '../timelineViews';

/** Below this width a clip has no trim handles (the whole clip moves). */
export const HANDLE_MIN_PX = 16;
/** Below this width the handles are thin, leaving a middle to grab. */
export const NARROW_PX = 40;
const LABEL_MIN_PX = 28;
const DUR_MIN_PX = 64;
const AGENT_CHIP_MIN_PX = 96;
/** A comment pin is 16px wide; its head starts 2px left of the comment's frame. */
const PIN_W = 16;
const LABEL_GUESS_PX = 140;

/** Move a clip's name to the right of any pin that would sit on top of it. */
function labelOffset(clip: Clip, s: Clip, zoom: number, pins?: readonly Comment[]): number {
  let left = 4;
  const offsets = (pins ?? [])
    .filter((c) => c.clipId === clip.id && c.at >= s.in && c.at < s.out)
    .map((c) => (toTimelineTime(s, c.at) - s.start) * zoom - 2)
    .sort((a, b) => a - b);
  for (const x of offsets) {
    if (x < left + LABEL_GUESS_PX && x + PIN_W > left) left = x + PIN_W + 2;
  }
  return Math.max(4, Math.round(left));
}

/** Badges for edits on a clip (speed and reverse show in the speed tag, transitions as bars). */
const EDIT_BADGE: Partial<Record<EditKey, Icon>> = { look: Palette, position: Move, crop: Crop, opacity: Droplet, background: Frame, volume: Volume2, fades: Spline, style: Paintbrush };

const KIND_ICON: Record<TrackKind, Icon> = { video: Film, audio: AudioLines, captions: Captions, text: Type };
const KIND_LABEL: Record<TrackKind, string> = { video: 'Video', audio: 'Audio', captions: 'Captions', text: 'Text' };
const KIND_CLASS: Record<TrackKind, string> = { video: 'v', audio: 'a', captions: 'c', text: 'c t' };
const KIND_ID: Record<TrackKind, string> = { video: 'V', audio: 'A', captions: 'C', text: 'T' };

/** Quick actions on a clip (its right-click menu). */
export type ClipAction =
  | 'slotFit'
  | 'autoCaptions'
  | 'split'
  | 'delete'
  | 'rippleDelete'
  | 'duplicate'
  | 'comment'
  | 'copyTimecode'
  | 'reveal'
  | 'editText'
  | 'replace'
  | 'detachAudio'
  /** Line the selected clips up with this one by their sound. */
  | 'syncSound'
  | 'reverse'
  | 'freeze'
  | 'crossfade'
  | 'fadeIn'
  | 'fadeOut'
  | 'removeTransitions'
  /** Keep in template (on or off). */
  | 'keep'
  /** With part of the video marked: cut that part out of the selected clips and close the gap. */
  | 'deletePart';

/** Waveform peaks for one media file. */
type Wave = { peaksPerSecond: number; peaks: Uint8Array };

/**
 * A clip's waveform: one bar per two pixels (at most 2000) standing on the clip's bottom edge, from the peaks over
 * its source range, scaled by the clip's volume (a silent clip draws a flat line).
 * `band` draws it in the lower band of a video clip instead of filling the clip.
 */
function ClipWaveform({ wave, clipIn, clipOut, fps, width, reverse = false, gain = 1, band = false }: { wave: Wave; clipIn: number; clipOut: number; fps: number; width: number; reverse?: boolean; gain?: number; band?: boolean }) {
  const cols = Math.max(1, Math.min(2000, Math.floor(width / 2)));
  const d = useMemo(() => {
    const { peaks, peaksPerSecond: rate } = wave;
    const parts: string[] = [];
    for (let i = 0; i < cols; i += 1) {
      const a = Math.floor(framesToSeconds(clipIn + ((clipOut - clipIn) * i) / cols, fps) * rate);
      const b = Math.max(a + 1, Math.floor(framesToSeconds(clipIn + ((clipOut - clipIn) * (i + 1)) / cols, fps) * rate));
      let peak = 0;
      for (let k = a; k < b && k < peaks.length; k += 1) if (peaks[k] > peak) peak = peaks[k];
      // Decibel scale (48 dB range), as most editors draw it, so normal levels are clearly visible.
      const amp = Math.min(1, (peak / 255) * gain);
      const level = amp > 0 ? Math.max(0, (20 * Math.log10(amp) + 48) / 48) : 0;
      // Only the top half (the peak's size), standing on the bottom edge: 0 is the bottom, a full-scale peak the full height.
      const h = Math.max(1, level * 100);
      // A reversed clip plays its source backwards, so its waveform is mirrored.
      const x = reverse ? cols - 1 - i : i;
      parts.push(`M${x} 100V${(100 - h).toFixed(1)}h1V100Z`);
    }
    return parts.join('');
  }, [wave, clipIn, clipOut, fps, cols, reverse, gain]);
  return (
    <svg className={`wave${band ? ' band' : ''}`} data-testid="waveform" data-band={band ? 'true' : undefined} viewBox={`0 0 ${cols} 100`} preserveAspectRatio="none" aria-hidden>
      <path d={d} />
    </svg>
  );
}

/** Filmstrip frames for one file at one spacing, as data URLs (the page's CSP allows data: images). */
export type Strip = { interval: number; urls: string[]; times: number[] };

function toDataUrl(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(s)}`;
}

/**
 * Ticks and filmstrip tiles are drawn this far (px) past each side of the view, and the view is
 * re-rendered only after it moved half of it: panning re-renders the timeline every few hundred
 * pixels, not on every scroll event.
 */
const VIEW_MARGIN = 800;

/** Height of the sound band under the pictures on a video clip with sound. */
export const WAVE_BAND_PX = 14;

interface Props {
  /** Above the toolbar: the timeline tabs. */
  tabs?: React.ReactNode;
  doc: Doc;
  /** The playhead while paused (the editor's state; it does not change while playing). */
  frame: number;
  /** The playhead itself (the preview engine): read while playing, without re-rendering. */
  playhead: PlayheadSource;
  playing: boolean;
  /** "F": follow the playhead again and bring it into view (changes on every press). */
  followRequest: number;
  zoom: number;
  onZoom(z: number): void;
  /** Each timeline's own view (zoom and scroll), restored when its tab is shown again. */
  views: TimelineViews;
  selectedClipId: string | null;
  /** Every selected clip (the primary one is selectedClipId). */
  selectedClipIds: readonly string[];
  selectedCommentId: string | null;
  mediaProblems: ReadonlyMap<string, MediaProblem>;
  /** Snap to 0, clip edges and the playhead while dragging (N toggles it). */
  snapping: boolean;
  onToggleSnap(): void;
  /** Audio kit: cuts, clip edges and the playhead snap to beat markers too (with snapping on). */
  snapBeats?: boolean;
  onToggleSnapBeats?(): void;
  /** The clip whose Beats tool is open shows its marker strip even before it has markers. */
  markerLaneClipId?: string | null;
  /** For a reversed clip: its reversed copy is still rendering, or failed. */
  reverseStatus?(clip: Clip): 'pending' | 'failed' | null;
  /** For a clip of an HDR file whose SDR preview copy is not made yet: waiting in the queue, or how far it is. */
  sdrStatus?(clip: Clip): { status: 'waiting' | 'preparing'; done: number } | null;
  /** Animation placeholders: the render's status by placeholder media id, and Retry. */
  animationStatus?(mediaId: string): AnimationStatus | null;
  onRenderAnimation?(mediaId: string): void;
  /** In and out marks (I and O); out is exclusive. */
  marks: { in: number | null; out: number | null };
  /** Media being dragged from the bin right now, if any. */
  mediaDrag: MediaDragInfo | null;
  /** Select one clip ("replace"), or add or remove it ("toggle", Cmd or Shift click). */
  onSelectClip(id: string | null, mode?: 'replace' | 'toggle'): void;
  /** Select exactly these clips (marquee), or add them to the selection. */
  onSelectClips(ids: readonly string[], additive?: boolean): void;
  onSelectComment(id: string): void;
  onResolveComment(id: string): void;
  onDeleteComment(id: string): void;
  onSeek(frame: number): void;
  dispatch(body: CommandBody): boolean;
  /** Put media on a track at a frame (already snapped). */
  /** `slotClipId`: the slot under the pointer, when the file is dropped on one. */
  onDropMedia(mediaId: string, trackId: string, frame: number, slotClipId?: string): void;
  /** The slots of the project's template (core/slots.ts). */
  slots?: readonly SlotInfo[];
  /** How many slots are filled, and Make the video: a line under the tabs. */
  slotsBar?: React.ReactNode;
  onAddTrack(kind: TrackKind): void;
  /** A caption typed by hand at the playhead, on this Captions track (its menu). */
  onAddCaption?(trackId: string): void;
  onClipAction(action: ClipAction, clipId: string, frame: number): void;
  /**
   * Add a comment (clip time; a range when `end` is set; a range across clips has its end on
   * `endClipId`). Returns false if it was refused.
   */
  onAddRangeComment(clipId: string, at: number, end: number | undefined, text: string, endClipId?: string, kind?: NoteKind): boolean;
  /** Show a short message to the user (for example why a drag was refused). */
  onNotice(text: string): void;
  /** A quiet message (not an error). */
  onInfo(text: string): void;
  /**
   * Open the inline comment composer at `frame` (C, the Comment button, Add > Comment,
   * a clip's "Add comment here"); `n` changes on every request.
   */
  commentRequest: { n: number; frame: number; clipId?: string } | null;
  /** The toolbar's Comment button. */
  onComment(): void;
  /** Select (the default) or Blade: a click on a clip splits it there. */
  tool: 'select' | 'blade';
  onTool(tool: 'select' | 'blade'): void;
  /** "Add a transition here" on a cut: select the later clip and open its Start sheet. */
  onTransitionAt(clipId: string): void;
  /** Enter on a selected clip: focus the clip bar's first tool. */
  onFocusClipBar(): void;
  /** Filmstrips as they arrive (the clip bar shows a poster frame from them). */
  onStrips?(strips: ReadonlyMap<string, ReadonlyMap<number, Strip | null>>): void;
  /** Drawn under the lanes, taking its own room (the toast tray). */
  footer?: React.ReactNode;
  /** Mark part of the timeline (a drag on the ruler sets the in and out marks); null clears them. */
  onMarkRange(range: { from: number; to: number } | null): void;
  /** The first-time hint above the selected clip ("Drag on the ruler to edit just part of a clip"). */
  showPartHint: boolean;
  /** Click a part edit's band: select that edit (its clips, its time, its tool). */
  onSelectPart(id: string): void;
  /** The part edit being edited now: its band is lit and its ends can be dragged. */
  activePartId: string | null;
  /** A click on a clip under a marked part selected these clips on its track (the clicked one too). */
  onSelectPartClips(ids: readonly string[], clicked: string): void;
}

/** The small pin on a clip kept in the template. */
function KeepBadge() {
  return (
    <span className="keep-badge" data-testid="keep-badge" title={TEMPLATES.keepTip} aria-label={TEMPLATES.keepTip}>
      <Pin size={10} strokeWidth={2.25} aria-hidden />
    </span>
  );
}

/** The badge icon of each kind of edit on part of a clip. */
const PART_ICON: Record<RangeEditKind, Icon> = { look: Palette, volume: Volume2, opacity: Droplet };

/** What an adjustment does, in a band's tooltip ("Vivid", "Volume 50%", "Muted"). */
export function partWhat(r: RangeEdit): string {
  if (r.edit === 'look') return PART.look(r.filter);
  if (r.edit === 'volume') return PART.volume(Math.round((r.volume ?? 1) * 100));
  return PART.opacity(Math.round((r.opacity ?? 1) * 100));
}

/** The word on a strip ("Vivid", "Color", "Muted", "50%"). */
function partWord(r: RangeEdit): string {
  if (r.edit === 'look') return PART.chipLook(r.filter);
  if (r.edit === 'volume') return PART.chipVolume(Math.round((r.volume ?? 1) * 100));
  return `${Math.round((r.opacity ?? 1) * 100)}%`;
}

/** Part-edit strips: 12 px rows at the top of a clip, 1 px apart. */
const STRIP_TOP = 2;
const STRIP_STEP = 13;

/** move, trim the start or end, or slip (Option-drag: the footage moves inside the clip). */
type DragMode = 'move' | 'start' | 'end' | 'slip';

interface DragState {
  clipId: string;
  mode: DragMode;
  /** Frames moved (move) or trimmed (start/end). */
  delta: number;
  trackId: string;
  valid: boolean;
  /** Why the drop would be refused, when it would. */
  problem?: string;
  snapAt: number | null;
  moved: boolean;
  /** A group move: where every selected clip would go. */
  group?: { clipId: string; trackId: string; start: number }[];
  /** Over another clip: a drop puts the dragged clips before or after it (a reorder). `line` is where the insert line is drawn. */
  insert?: { clipIds: string[]; targetId: string; side: 'before' | 'after'; trackId: string; line: number; at: number };
}

/** A range being picked on the ruler, and the comment box that opens for it. */
interface RangeDraft {
  from: number;
  to: number;
  /** Set once the pointer is up: where the note goes (its start and end clips, in their footage). */
  target?: { note: NoteAnchor; anchor: DOMRect };
}

/** The inline composer: which clip, at which frame, and (with marks around the playhead) a range. */
interface ComposerState {
  clipId: string;
  frame: number;
  range: { note: NoteAnchor; from: number; to: number } | null;
}

/** A clip's short name for a note's place: its media's name, or a caption's or title's first line. */
function noteClipName(doc: Doc, clip: Clip | undefined): string {
  if (!clip) return NOTE_RANGE.timeline;
  return clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId)?.name ?? 'clip' : clip.text?.split('\n')[0] || 'Caption';
}

/** "IMG_9526.MOV 00:00:07:10 → IMG_9525.MOV 00:00:10:10": where a range across clips starts and ends. */
function spanWhere(doc: Doc, note: NoteAnchor, from: number, to: number, fps: number): string {
  const clip = (id: string | undefined) => (id ? doc.clips.find((c) => c.id === id) : undefined);
  const endClip = note.endClipId === undefined ? clip(note.clipId) : clip(note.endClipId);
  return `${noteClipName(doc, clip(note.clipId))} ${formatTimecode(from, fps)} → ${noteClipName(doc, endClip)} ${formatTimecode(to, fps)}`;
}

function overlaps(doc: Doc, trackId: string, start: number, end: number, ignoreId: string): boolean {
  return doc.clips.some((c) => c.id !== ignoreId && c.trackId === trackId && start < clipEnd(c) && c.start < end);
}

function rulerLabel(frame: number, fps: number, step: number): string {
  const tc = formatTimecode(frame, fps); // HH:MM:SS:FF
  const hms = tc.slice(0, 8).replace(/^00:/, '');
  return step < Math.round(fps) ? `${hms}:${tc.slice(9)}` : hms;
}

/**
 * Short track codes per kind, counted from the bottom up, like the stacking
 * order: V1 is the lowest video track and V2 draws in front of it.
 */
/**
 * Keys on a focused clip (shown in its tooltip; see DESIGN.md "Keyboard"): arrows move
 * between clips, Option+Left/Right slips the footage, Enter selects, S splits at the
 * playhead, Delete removes. Anywhere else, Left/Right step the playhead.
 */
export const CLIP_KEYS = TIMELINE.clipKeys;

function trackIds(tracks: readonly Track[]): Map<string, string> {
  const count: Record<TrackKind, number> = { video: 0, audio: 0, captions: 0, text: 0 };
  return new Map([...tracks].reverse().map((t) => [t.id, `${KIND_ID[t.kind]}${(count[t.kind] += 1)}`]));
}

/** A motion token from the stylesheet (0ms when the system asks for reduced motion). */
function motionToken(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/** The playhead's head on the ruler: a rounded pentagon. */
function PlayheadHead() {
  return (
    <svg className="playhead-head" viewBox="0 0 13 16" aria-hidden>
      <path d="M2 0.5h9a1.5 1.5 0 0 1 1.5 1.5v7.2a1.5 1.5 0 0 1-.5 1.1L7.4 14.6a1.4 1.4 0 0 1-1.8 0L1 10.3a1.5 1.5 0 0 1-.5-1.1V2A1.5 1.5 0 0 1 2 .5Z" />
    </svg>
  );
}

/** The speed tag on a clip: its speed ("20×"), or its speed curve's name ("Hero"); the tooltip says more. */
function speedTagText(clip: Clip, long: boolean): string {
  if (clip.curve) return long ? `${CURVE_NAME[clip.curve.preset]} speed curve, ${Number(clipSpeed(clip).toFixed(2))}× on average` : CURVE_NAME[clip.curve.preset];
  // The speed the person chose (a short clip's length rounds to a frame, so its measured rate can differ: 20x of 90 frames is 5 frames, 18x).
  const s = Number((clip.speed ?? clipSpeed(clip)).toFixed(2));
  return long ? `Speed ${s}×` : `${s}×`;
}

export function Timeline(p: Props) {
  countRender('timeline');
  const { doc, zoom } = p;
  const fps = doc.settings.fps;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ left: 0, width: 800 });
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  /** Where a dragged media file would land (track, start and snap line). */
  const [dropAt, setDropAt] = useState<{ trackId: string; start: number; snapAt: number | null; /** Over a template's slot: the file goes in it. */ slotId?: string } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [trackMenu, setTrackMenu] = useState<{ trackId: string; anchor: DOMRect } | null>(null);
  const [clipMenu, setClipMenu] = useState<{ clipId: string; frame: number; anchor: DOMRect } | null>(null);
  const addMenu = useMenu();
  const [openComment, setOpenComment] = useState<{ id: string; anchor: DOMRect } | null>(null);
  /** Track heights the user dragged (by track id); others use the default for their kind. */
  const [heights, setHeights] = useState<Record<string, number>>({});
  /** A clip flying back to where it started (Escape, or a refused drop). */
  const [returning, setReturning] = useState<{ clipId: string; dx: number; dy: number }[] | null>(null);
  /** The box being dragged on empty lanes to select clips (client coordinates). */
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [rangeTool, setRangeTool] = useState(false);
  /** Waveform peaks by media path (null: none available). Fetched for clips on audio tracks. */
  const [waves, setWaves] = useState<ReadonlyMap<string, Wave | null>>(new Map());
  /** A fade handle being dragged: the fade length it would set. */
  const [fadeDrag, setFadeDrag] = useState<{ clipId: string; which: 'fadeIn' | 'fadeOut'; value: number } | null>(null);
  const [range, setRange] = useState<RangeDraft | null>(null);
  /** The inline comment composer: a ghost pin on the target clip, the composer above it. */
  const [composer, setComposer] = useState<ComposerState | null>(null);
  /** Text typed in a closed composer, kept until the playhead moves. */
  const composerDraft = useRef<{ frame: number; text: string; kind: NoteKind } | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const [ghostRect, setGhostRect] = useState<DOMRect | null>(null);
  const scrollToStart = useRef(false);
  /** Height of the toast tray floating over the lanes (they get that much room below them). */
  const footerRef = useRef<HTMLDivElement>(null);
  const [footerH, setFooterH] = useState(0);
  useLayoutEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFooterH(Math.ceil(el.getBoundingClientRect().height)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const trackH = (t: Track) => heights[t.id] ?? TRACK_H[t.kind];
  const visibleW = Math.max(0, view.width - HEAD_W);
  const draggedEnd = drag ? (() => {
    const c = doc.clips.find((x) => x.id === drag.clipId);
    return c ? clipEnd(c) + Math.max(0, drag.delta) : 0;
  })() : 0;
  const endFrame = Math.max(contentEnd(doc), draggedEnd);
  const laneW = laneWidth(endFrame, zoom, visibleW);
  const ids = useMemo(() => trackIds(doc.tracks), [doc.tracks]);
  const tracksH = doc.tracks.reduce((h, t) => h + trackH(t), 0);
  const trackTop = (trackId: string) => {
    let top = 0;
    for (const t of doc.tracks) {
      if (t.id === trackId) return top;
      top += trackH(t);
    }
    return top;
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => setView((v) => (v.left === el.scrollLeft && v.width === el.clientWidth ? v : { left: el.scrollLeft, width: el.clientWidth }));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    // The view's width also changes when its vertical scroll bar comes or goes (the tracks grow taller or
    // shorter), which the scroll box's own observer does not report: watch the content's size too, so the
    // lanes never stay sized for the old width until the next scroll.
    if (gridRef.current) ro.observe(gridRef.current);
    return () => ro.disconnect();
  }, []);

  // The toast tray's room under the lanes is the grid's bottom margin, which no observer sees: when it
  // changes, the vertical scroll bar can come or go, so read the view's width again.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setView((v) => (v.width === el.clientWidth ? v : { left: el.scrollLeft, width: el.clientWidth }));
  }, [footerH]);

  // Fit scrolls back to the start once the new zoom is drawn.
  useLayoutEffect(() => {
    if (!scrollToStart.current || !scrollRef.current) return;
    scrollToStart.current = false;
    scrollRef.current.scrollLeft = 0;
  }, [zoom]);

  // Mouse and trackpad (see wheelAction): Shift+scroll and Cmd/Ctrl+scroll (and a trackpad pinch)
  // zoom around the pointer; Option/Alt+scroll moves along the timeline; plain scrolling is the
  // browser's own (up and down through the tracks, and a sideways swipe moves along). React's
  // wheel handler is passive (it can't stop the page scrolling), so this listener is added by
  // hand with passive: false.
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const onZoomRef = useRef(p.onZoom);
  onZoomRef.current = p.onZoom;
  /** Where a wheel zoom started: this frame stays under the pointer, `px` from the lanes' left edge. */
  const zoomAnchor = useRef<{ frame: number; px: number } | null>(null);
  /** The view was just placed around the pointer: the playhead does not pull it away this time. */
  const keepView = useRef(false);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const act = wheelAction(e, el.clientHeight);
      // Moving along the timeline or zooming by hand while it plays stops following (scrolling up and down does not).
      if (act.kind !== 'native' || Math.abs(e.deltaX) > Math.abs(e.deltaY)) handPanRef.current();
      if (act.kind === 'native') return;
      e.preventDefault();
      if (act.kind === 'pan') {
        el.scrollLeft = Math.max(0, el.scrollLeft + act.dx);
        return;
      }
      const z0 = zoomRef.current;
      const z1 = clampZoom(z0 * act.factor);
      if (z1 === z0) return;
      const px = Math.max(0, e.clientX - el.getBoundingClientRect().left - HEAD_W);
      zoomAnchor.current = { frame: (el.scrollLeft + px) / z0, px };
      onZoomRef.current(z1);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  /** A timeline's own view coming back (its tab shown again): its scroll, placed once its zoom is drawn. */
  const restoreScroll = useRef<{ left: number; top: number } | null>(null);
  const placeScroll = (el: HTMLDivElement, s: { left: number; top: number }) => {
    el.scrollLeft = s.left;
    el.scrollTop = s.top;
    // (A restored scroll is not one to settle on a track edge.)
    lastTop.current = el.scrollTop;
    setView({ left: el.scrollLeft, width: el.clientWidth });
    placePlayhead(nowFrame());
  };
  // After a wheel zoom is drawn, scroll so the frame that was under the pointer still is.
  // While playing and following, a zoom with the keys, buttons or slider keeps the playhead where it is on screen.
  const lastZoom = useRef(zoom);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const z0 = lastZoom.current;
    lastZoom.current = zoom;
    if (!el) return;
    const back = restoreScroll.current;
    if (back) {
      // A timeline's own view: exactly where it was, and the playhead does not pull it away.
      restoreScroll.current = null;
      zoomAnchor.current = null;
      keepView.current = true;
      placeScroll(el, back);
      return;
    }
    let a = zoomAnchor.current;
    if (!a && playingRef.current && followRef.current && z0 !== zoom) {
      const f = p.playhead.currentFrame;
      a = { frame: f, px: f * z0 - el.scrollLeft };
    }
    if (!a) return;
    zoomAnchor.current = null;
    keepView.current = true;
    el.scrollLeft = Math.max(0, a.frame * zoom - a.px);
    setView({ left: el.scrollLeft, width: el.clientWidth });
    placePlayhead(nowFrame());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  // ---- each timeline's own view ----
  // Every timeline keeps its zoom and scroll (Claude's version shares its timeline's). Showing another
  // tab puts back the view it had; one seen the first time keeps the view you came from, and an
  // empty one starts at Fit. The zoom and scroll change before the browser paints: no jump.
  const key = viewKey(doc);
  const keyRef = useRef(key);
  const viewsRef = useRef(p.views);
  const viewNow = (): TimelineView => {
    const el = scrollRef.current;
    return { zoom: zoomRef.current, left: el?.scrollLeft ?? 0, top: el?.scrollTop ?? 0 };
  };
  useLayoutEffect(() => {
    const was = keyRef.current;
    keyRef.current = key;
    if (viewsRef.current !== p.views) {
      // Another project: its views start from the one on screen.
      viewsRef.current = p.views;
      p.views.set(key, viewNow());
      return;
    }
    const el = scrollRef.current;
    if (was === key || !el) return;
    // (The scroll on screen may already be cut to the new timeline's length: the one left is the one recorded.)
    const left = p.views.get(was) ?? viewNow();
    const end = contentEnd(doc);
    const v = p.views.enter(key, left, { empty: end === 0, fitZoom: fitZoom(end, el.clientWidth - HEAD_W, fps) });
    if (v.zoom !== zoomRef.current) {
      restoreScroll.current = { left: v.left, top: v.top };
      p.onZoom(v.zoom);
    } else placeScroll(el, v);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, p.views]);
  // The shown timeline's zoom, kept as it changes (its scroll is kept on every scroll).
  useLayoutEffect(() => {
    p.views.update(keyRef.current, { zoom }, viewNow());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  // ---- The playhead and following it ----
  // While playing, the playhead moves outside React (playhead.ts): placePlayhead sets its transform on
  // every frame, and the view follows it by pages (followTo). Panning or zooming with the mouse or
  // trackpad while it plays stops following (handPan), so the view never fights you; playing again,
  // F, or the "Follow playhead" button starts it again. Paused, a frame change (a key, a click) keeps
  // the playhead in view as before.
  const playheadRef = useRef<HTMLDivElement>(null);
  /** The view follows the playhead while it plays. */
  const followRef = useRef(true);
  /** Following stopped because you panned or zoomed during playback (shows "Follow playhead"). */
  const [followOff, setFollowOff] = useState(false);
  const playingRef = useRef(p.playing);
  playingRef.current = p.playing;
  const nowFrame = () => p.playhead.currentFrame;
  /** Text clips under the playhead while it plays (state that changes only at their edges). */
  const liveTextKey = usePlayheadValue(p.playhead, (f) =>
    p.playing ? doc.clips.filter((c) => f >= c.start && f < clipEnd(c) && holdsText(doc.tracks.find((t) => t.id === c.trackId)?.kind ?? 'video')).map((c) => c.id).join(' ') : '',
  );
  const liveText = useMemo(() => new Set(liveTextKey.split(' ')), [liveTextKey]);
  const placePlayhead = (f: number) => {
    const el = playheadRef.current;
    const sc = scrollRef.current;
    if (!el || !sc) return;
    const x = f * zoomRef.current;
    el.style.transform = `translateX(${x}px)`;
    el.dataset.frame = String(f);
    // Under the sticky track headers it hides.
    el.style.visibility = x < sc.scrollLeft ? 'hidden' : 'visible';
  };
  const placeRef = useRef(placePlayhead);
  placeRef.current = placePlayhead;
  /** Page the view so the playhead stays in it: at the right edge it moves to a tenth from the left (backwards: the mirror). */
  const followTo = (f: number, rate: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const next = followScroll(f * zoomRef.current, el.scrollLeft, el.clientWidth - HEAD_W, rate);
    if (next !== null) el.scrollLeft = next;
  };
  const followToRef = useRef(followTo);
  followToRef.current = followTo;
  useEffect(
    () =>
      p.playhead.subscribe((s) => {
        if (s.playing && followRef.current && !dragRef.current) followToRef.current(s.frame, s.rate);
        placeRef.current(s.frame);
      }),
    [p.playhead],
  );
  // Pan or zoom by hand during playback: stop following.
  const handPan = useCallback(() => {
    if (!playingRef.current || !followRef.current) return;
    followRef.current = false;
    setFollowOff(true);
  }, []);
  const handPanRef = useRef(handPan);
  handPanRef.current = handPan;
  // Playing again follows again.
  useEffect(() => {
    if (!p.playing) return;
    followRef.current = true;
    setFollowOff(false);
  }, [p.playing]);
  /** F, or the button: follow again, and bring the playhead into view now. */
  const followPlayhead = () => {
    followRef.current = true;
    setFollowOff(false);
    const el = scrollRef.current;
    if (!el) return;
    const x = nowFrame() * zoom;
    const visible = el.clientWidth - HEAD_W;
    if (x < el.scrollLeft || x > el.scrollLeft + visible - 20) el.scrollLeft = Math.max(0, x - visible * 0.1);
  };
  const followReq = useRef(p.followRequest);
  useEffect(() => {
    if (p.followRequest === followReq.current) return;
    followReq.current = p.followRequest;
    followPlayhead();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.followRequest]);
  // Paused: a new frame (a key, a click, Undo) or a new zoom keeps the playhead in view, as before.
  // Stopping playback is not a new frame to show: the view stays where it is (where you put it, if
  // you moved it while it played), so pausing never throws the view back.
  const wasPlaying = useRef(p.playing);
  useEffect(() => {
    const el = scrollRef.current;
    const justPaused = wasPlaying.current && !p.playing;
    wasPlaying.current = p.playing;
    if (keepView.current) {
      keepView.current = false;
      return;
    }
    if (justPaused || p.playing || !el || dragRef.current || scrollToStart.current) return;
    const x = p.frame * zoom;
    const visible = el.clientWidth - HEAD_W;
    if (x < el.scrollLeft || x > el.scrollLeft + visible - 20) {
      el.scrollLeft = Math.max(0, x - visible * 0.25);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.frame, zoom, p.playing]);
  useLayoutEffect(() => placePlayhead(p.playing ? nowFrame() : p.frame));

  // A comment that left the timeline closes its card.
  useEffect(() => {
    if (openComment && !doc.comments.some((c) => c.id === openComment.id)) setOpenComment(null);
  }, [doc.comments, openComment]);

  // Waveforms for clips with sound (media the preview can read): audio clips, and video clips in a lower band.
  const wavePaths = useMemo(() => {
    const paths = new Set<string>();
    for (const c of doc.clips) {
      const kind = doc.tracks.find((t) => t.id === c.trackId)?.kind;
      if (!c.mediaId || (kind !== 'audio' && kind !== 'video')) continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      if (m && m.probe.hasAudio && m.kind !== 'image' && !p.mediaProblems.has(m.path)) paths.add(m.path);
    }
    return [...paths].sort();
  }, [doc.clips, doc.tracks, doc.media, p.mediaProblems]);

  // Filmstrips for clips on video tracks. The spacing follows the zoom once it settles (so a
  // slider drag does not ask for every step); until a closer one is ready, the nearest one shows.
  const [stripZoom, setStripZoom] = useState(zoom);
  useEffect(() => {
    const t = window.setTimeout(() => setStripZoom(zoom), 250);
    return () => window.clearTimeout(t);
  }, [zoom]);
  const [strips, setStrips] = useState<ReadonlyMap<string, ReadonlyMap<number, Strip | null>>>(new Map());
  const stripWanted = useMemo(() => {
    const out = new Map<string, number>();
    for (const c of doc.clips) {
      if (!c.mediaId || doc.tracks.find((t) => t.id === c.trackId)?.kind !== 'video') continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      if (!m || m.kind === 'audio' || m.animation?.placeholder || p.mediaProblems.has(m.path)) continue;
      if (m.kind === 'image') out.set(m.path, 0);
      else {
        const aspect = m.probe.width && m.probe.height ? m.probe.width / m.probe.height : 16 / 9;
        const tileW = Math.max(16, 48 * aspect);
        out.set(m.path, thumbInterval(framesToSeconds(tileW / stripZoom, fps), m.probe.durationSec || 1));
      }
    }
    return out;
  }, [doc.clips, doc.tracks, doc.media, p.mediaProblems, stripZoom, fps]);
  const wantedRef = useRef(stripWanted);
  wantedRef.current = stripWanted;
  /** Spacings already retried once after a failure (by "path|interval"). */
  const retried = useRef(new Set<string>());
  const [stripRetry, setStripRetry] = useState(0);
  useEffect(() => {
    // Spacings still being made that nobody wants any more (zoomed again, clip gone): let go of
    // them, so their job stops; they are asked for again if they are wanted again.
    for (const [path, byInterval] of strips) {
      for (const [interval, strip] of byInterval) {
        // (The first picture, interval 0, is kept for as long as the file is wanted.)
        if (strip !== null || stripWanted.get(path) === interval || (interval === 0 && stripWanted.has(path))) continue;
        void window.cutroom?.releaseThumbnails?.(path, interval).catch(() => undefined);
        setStrips((prev) => {
          const m = new Map(prev.get(path) ?? []);
          m.delete(interval);
          return new Map(prev).set(path, m);
        });
      }
    }
    // (Answers that arrive after the zoom moved on are still kept: they are the "closest one" later.)
    // A video's first picture first (its own quick job), so the clip shows a frame at once.
    for (const [path, interval] of stripWanted) {
      if (interval === 0 || strips.get(path)?.has(0)) continue;
      setStrips((prev) => new Map(prev).set(path, new Map(prev.get(path) ?? []).set(0, null)));
      void window.cutroom
        ?.thumbnails(path, 0)
        .then((st) => st && setStrips((prev) => new Map(prev).set(path, new Map(prev.get(path) ?? []).set(0, { interval: 0, urls: st.frames.map(toDataUrl), times: st.times }))))
        .catch(() => undefined);
    }
    for (const [path, interval] of stripWanted) {
      if (strips.get(path)?.has(interval)) continue;
      setStrips((prev) => new Map(prev).set(path, new Map(prev.get(path) ?? []).set(interval, null)));
      void window.cutroom
        ?.thumbnails(path, interval)
        .then((s) => {
          if (!s) {
            // Failed (or stopped): if it is still wanted, ask once more a little later.
            const key = `${path}|${interval}`;
            if (wantedRef.current.get(path) !== interval || retried.current.has(key)) return;
            retried.current.add(key);
            window.setTimeout(() => {
              setStrips((prev) => {
                const m = new Map(prev.get(path) ?? []);
                if (m.get(interval) === null) m.delete(interval);
                return new Map(prev).set(path, m);
              });
              setStripRetry((n) => n + 1);
            }, 3000);
            return;
          }
          const strip: Strip = { interval: s.interval, urls: s.frames.map(toDataUrl), times: s.times };
          setStrips((prev) => new Map(prev).set(path, new Map(prev.get(path) ?? []).set(interval, strip)));
        })
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stripWanted, stripRetry]);
  const onStripsRef = useRef(p.onStrips);
  onStripsRef.current = p.onStrips;
  useEffect(() => onStripsRef.current?.(strips), [strips]);
  /** The best filmstrip ready for a file: the wanted spacing, else the closest one already made. */
  const stripFor = (path: string): Strip | null => {
    const byInterval = strips.get(path);
    if (!byInterval) return null;
    const want = stripWanted.get(path) ?? 0;
    const exact = byInterval.get(want);
    if (exact) return exact;
    let best: Strip | null = null;
    for (const s of byInterval.values()) {
      // The first picture alone shows only until a real filmstrip of the file is ready.
      if (!s || (s.interval === 0 && want !== 0)) continue;
      if (!best || Math.abs(Math.log2((s.interval || 1) / (want || 1))) < Math.abs(Math.log2((best.interval || 1) / (want || 1)))) best = s;
    }
    return best ?? byInterval.get(0) ?? null;
  };
  useEffect(() => {
    // An answer is kept even if the clip list changed meanwhile: the path is marked as asked, so it is never asked again.
    for (const path of wavePaths) {
      if (waves.has(path)) continue;
      setWaves((prev) => new Map(prev).set(path, null));
      void window.cutroom
        ?.waveform(path)
        .then((w) => w && setWaves((prev) => new Map(prev).set(path, w)))
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wavePaths]);

  // The drop preview goes away when the media drag ends anywhere.
  useEffect(() => {
    if (!p.mediaDrag) setDropAt(null);
  }, [p.mediaDrag]);

  // A clip flying home: start where it was dropped and settle on its place (motion tokens; none with reduced motion).
  useLayoutEffect(() => {
    if (!returning) return;
    setReturning(null);
    const duration = parseFloat(motionToken('--dur-slow', '280ms')) || 0;
    const easing = motionToken('--ease-spring', 'cubic-bezier(0.34, 1.36, 0.64, 1)');
    for (const r of returning) {
      const el = document.querySelector<HTMLElement>(`[data-testid=clip][data-clip-id="${r.clipId}"]`);
      if (!el || (r.dx === 0 && r.dy === 0)) continue;
      if (duration <= 0 || typeof el.animate !== 'function') continue;
      el.dataset.returning = 'true';
      const anim = el.animate([{ transform: `translate(${r.dx}px, ${r.dy}px)` }, { transform: 'translate(0, 0)' }], { duration, easing });
      anim.id = 'fly-home';
      anim.onfinish = anim.oncancel = () => delete el.dataset.returning;
    }
  }, [returning]);

  const comments = useMemo(() => {
    const byClip = new Map<string, Comment[]>();
    // Markers are flags on the ruler, not pins on the clip.
    // A range across clips is drawn on its own (spanPins), from its start clip to its end clip.
    for (const c of doc.comments) if (c.kind !== 'marker' && !spansClips(c)) byClip.set(c.clipId, [...(byClip.get(c.clipId) ?? []), c]);
    return byClip;
  }, [doc.comments]);
  const clipById = useMemo(() => new Map(doc.clips.map((c) => [c.id, c])), [doc.clips]);

  // ---- vertical scrolling settles on track edges ----
  // After you stop scrolling up or down, the list rests on the nearest track edge,
  // so no track is left half under the ruler. Never during a drag, and only after
  // a vertical scroll (not when tracks are added or resized).
  const lastTop = useRef(0);
  const settleTimer = useRef(0);
  const settleTracks = (el: HTMLDivElement) => {
    if (el.scrollTop === lastTop.current) return;
    lastTop.current = el.scrollTop;
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      if (dragRef.current || p.mediaDrag || el.scrollTop === 0) return;
      const max = el.scrollHeight - el.clientHeight;
      if (el.scrollTop >= max - 1) return; // at the bottom: leave it
      let top = 0;
      let best = 0;
      for (const t of doc.tracks) {
        if (Math.abs(top - el.scrollTop) < Math.abs(best - el.scrollTop)) best = top;
        top += trackH(t);
      }
      if (Math.abs(best - el.scrollTop) > 0.5) {
        el.scrollTo({ top: best, behavior: 'smooth' });
        lastTop.current = best;
      }
    }, 140);
  };

  // ---- the inline comment composer ----
  /** Clips under a timeline frame, top track first. */
  const clipsUnder = (f: number): Clip[] =>
    doc.tracks.flatMap((t) => doc.clips.filter((c) => c.trackId === t.id && f >= c.start && f < clipEnd(c)));
  // Lookups by id and by "track, end frame", made once per change (finding the
  // clip before each cut by searching every clip made a 3,000-clip timeline slow to draw).
  const { isPicture, atCuts, endingAt } = useMemo(() => {
    const mediaKind = new Map(doc.media.map((m) => [m.id, m.kind]));
    const trackKind = new Map(doc.tracks.map((t) => [t.id, t.kind]));
    const picture = (c: Clip) => {
      const k = c.mediaId ? mediaKind.get(c.mediaId) : undefined;
      return Boolean(k && k !== 'audio' && trackKind.get(c.trackId) === 'video');
    };
    const ends = new Map<string, Clip>();
    const pictureEnds = new Set<string>();
    for (const c of doc.clips) {
      const key = `${c.trackId}\u0000${clipEnd(c)}`;
      if (!ends.has(key)) ends.set(key, c);
      if (picture(c)) pictureEnds.add(key);
    }
    /** Picture clips that start at a cut (a picture before them ends where they start): they carry the "Add a transition here" button. */
    const cuts = new Set(doc.clips.filter((c) => picture(c) && pictureEnds.has(`${c.trackId}\u0000${c.start}`)).map((c) => c.id));
    return { isPicture: picture, atCuts: cuts, endingAt: (trackId: string, frame: number) => ends.get(`${trackId}\u0000${frame}`) };
  }, [doc.clips, doc.media, doc.tracks]);
  /** The slot each clip belongs to. */
  const slotOf = useMemo(() => new Map((p.slots ?? []).flatMap((s) => s.clipIds.map((id) => [id, s] as const))), [p.slots]);
  /** The slot at a frame of a track (a file dropped there goes in it). */
  const slotUnder = (trackId: string, f: number) => {
    if (!slotOf.size) return undefined;
    const under = doc.clips.find((c) => c.trackId === trackId && c.start <= f && f < clipEnd(c));
    const id = under && slotOwner(doc, under.id);
    return id && slotOf.has(id) ? id : undefined;
  };
  const commentReq = p.commentRequest;
  useEffect(() => {
    if (!commentReq) return;
    const f = commentReq.frame;
    const under = clipsUnder(f);
    if (under.length === 0) {
      setComposer(null);
      p.onInfo('Move the playhead onto a clip to comment on it.');
      return;
    }
    // The selected clip if the playhead is on it, else the top picture clip there, else the top clip.
    const target =
      under.find((c) => c.id === commentReq.clipId) ?? under.find((c) => c.id === p.selectedClipId) ?? under.find(isPicture) ?? under[0];
    // In and out marks around the playhead: a range comment over the marks.
    let rangeOn: ComposerState['range'] = null;
    const m = p.marks;
    if (m.in !== null && m.out !== null && m.out > m.in && f >= m.in && f < m.out) {
      // The whole range you marked, across clips too (each end on the clip under it).
      rangeOn = { note: noteRange(doc, m.in, m.out, target.id), from: m.in, to: m.out };
    }
    setRange(null);
    setComposer({ clipId: rangeOn?.note.clipId || target.id, frame: f, range: rangeOn });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentReq?.n]);
  // The draft is kept until the playhead moves.
  useEffect(() => {
    if (composerDraft.current && composerDraft.current.frame !== p.frame) composerDraft.current = null;
  }, [p.frame]);
  // The composer's target left the timeline (undo, an agent): close it.
  useEffect(() => {
    if (composer && !doc.clips.some((c) => c.id === composer.clipId)) setComposer(null);
  }, [doc.clips, composer]);
  // The composer points at the ghost pin (or, for a range, at the band on the ruler).
  useLayoutEffect(() => {
    if (!composer) {
      setGhostRect(null);
      return;
    }
    const measure = () => {
      if (composer.range && rulerRef.current) {
        const box = rulerRef.current.getBoundingClientRect();
        setGhostRect(new DOMRect(box.left + composer.range.from * zoom, box.top, Math.max(2, (composer.range.to - composer.range.from) * zoom), box.height));
      } else if (ghostRef.current) setGhostRect(ghostRef.current.getBoundingClientRect());
    };
    measure();
    const el = scrollRef.current;
    el?.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    return () => {
      el?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [composer, zoom]);
  const closeComposer = (text: string, kind: NoteKind) => {
    composerDraft.current = text.trim() && composer ? { frame: composer.frame, text, kind } : null;
    setComposer(null);
  };

  // ---- scrubbing ----
  const frameFromClientX = (clientX: number, el: HTMLElement) =>
    Math.max(0, Math.floor((clientX - el.getBoundingClientRect().left) / zoom));

  /** Pick a range on the ruler (Shift+drag, or any drag with the range tool on); a comment box opens for it. */
  const startRange = (e: React.PointerEvent) => {
    const ruler = rulerRef.current;
    if (!ruler) return;
    e.preventDefault();
    e.stopPropagation();
    const from = frameFromClientX(e.clientX, ruler);
    setComposer(null);
    setRange({ from, to: from });
    const move = (ev: PointerEvent) => setRange({ from, to: frameFromClientX(ev.clientX, ruler) });
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setRangeTool(false);
      const to = frameFromClientX(ev.clientX, ruler);
      if (Math.abs(to - from) < 1) {
        setRange(null);
        p.onSeek(from);
        return;
      }
      // The range you picked, whole: its start on the clip under the start, its end on the
      // clip under the end (or on the timeline itself over empty timeline).
      const a = Math.min(from, to);
      const b = Math.max(from, to);
      const note = noteRange(doc, a, b, p.selectedClipId);
      const box = ruler.getBoundingClientRect();
      const anchor = new DOMRect(box.left + a * zoom, box.top, Math.max(2, (b - a) * zoom), box.height);
      setRange({ from: a, to: b, target: { note, anchor } });
      p.onSeek(a);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Where bands start and end on the timeline (snap points), leaving out clips that move and one edit. */
  /** `beatsOf`: the clips being dragged, whose own beat markers move with them (never snap targets). */
  const bandEdges = (skipClips: ReadonlySet<string> = new Set(), skipEdit?: string, beatsOf: ReadonlySet<string> = skipClips): number[] => [
    ...doc.clips.filter((c) => c.rangeEdits && !skipClips.has(c.id)).flatMap((c) =>
      c.rangeEdits!.flatMap((r) => {
        if (r.id === skipEdit) return [];
        const sp = rangeSpan(c, r);
        return sp ? [sp.start, sp.end] : [];
      }),
    ),
    // Audio kit: beat markers are snap points too while Snap to beat is on.
    ...(p.snapBeats ? timelineBeats({ ...doc, clips: doc.clips.filter((c) => !beatsOf.has(c.id)) }) : []),
  ];
  const onRulerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.shiftKey || rangeTool) {
      startRange(e);
      return;
    }
    // A press moves the playhead there. Dragging marks that part of the video (the playhead
    // follows the pointer, so you see where it ends). A click outside the marked part clears it; a
    // click inside it only moves the playhead, and a lone I or O mark stays (press I, click, press O).
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    // The edges of edits on part of a clip (bands) are snap points for the playhead and the marked part.
    const bands = bandEdges();
    const edges = p.snapping ? [0, ...doc.clips.flatMap((c) => [c.start, clipEnd(c)]), ...bands] : [];
    const near = (f: number, points: readonly number[]) => {
      let best = f;
      let dist = SNAP_PX / zoom;
      for (const x of points) {
        if (Math.abs(x - f) < dist) {
          best = x;
          dist = Math.abs(x - f);
        }
      }
      return best;
    };
    const snap = (f: number) => near(f, edges);
    const playhead = (f: number) => (p.snapping ? near(f, bands) : f);
    const f0 = frameFromClientX(x0, el);
    p.onSeek(playhead(f0));
    let ranging = false;
    let lastRange: { from: number; to: number } | null = null;
    const move = (ev: PointerEvent) => {
      const f = frameFromClientX(ev.clientX, el);
      if (!ranging && Math.abs(ev.clientX - x0) < 4) return;
      ranging = true;
      const a = snap(Math.min(f0, f));
      const b = snap(Math.max(f0, f));
      p.onSeek(playhead(f));
      if (b > a) p.onMarkRange((lastRange = { from: a, to: b }));
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      if (!ranging && marked && (f0 < marked.from || f0 >= marked.to)) p.onMarkRange(null);
      // The playhead goes to the part's start, so the preview shows the change as soon as it is made.
      if (ranging && lastRange) p.onSeek(lastRange.from);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  };

  /**
   * Drag the playhead itself (its handle on the ruler, or its line over the tracks): scrub. The
   * playhead moves with the pointer and the preview follows. Nothing else happens: no range is
   * marked (that is a drag on the ruler beside the playhead), no comment span is started (Shift+drag
   * on the ruler), no clip is picked or moved.
   */
  const [scrubbing, setScrubbing] = useState(false);
  /** A click on the playhead's line is being handed to what is under it (see startScrub). */
  const linePassThrough = useRef(false);
  /**
   * Whether a pointer is on the playhead's line where it can be grabbed: within 2px of it, over a
   * track or a clip's body. Never over a trim or fade handle, a strip, a keyframe, a comment pin
   * or any button (they keep their own presses), with Shift, or with the Split or Comment tool on.
   */
  const nearPlayheadLine = (e: React.PointerEvent): boolean => {
    if (linePassThrough.current || e.shiftKey || e.metaKey || e.ctrlKey || rangeTool || p.tool === 'blade') return false;
    const t = e.target as HTMLElement;
    const lane = t.closest?.('.lane');
    if (!lane || t.closest('.handle, .fade-handle, .part-band, .part-handle, .pin, .key-lane, button, input, textarea, [role=button]')) return false;
    return Math.abs(e.clientX - (lane.getBoundingClientRect().left + nowFrame() * zoom)) <= 2;
  };
  const startScrub = (e: React.PointerEvent<HTMLElement>) => {
    const ruler = rulerRef.current;
    if (e.button !== 0 || !ruler) return;
    // Shift (or the Comment tool) on the playhead's handle is still the ruler's range comment.
    if (e.shiftKey || rangeTool) {
      startRange(e);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    // The point that was grabbed stays under the pointer: a press alone never moves the playhead.
    const grab = e.clientX - (ruler.getBoundingClientRect().left + nowFrame() * zoom);
    const bands = p.snapping ? bandEdges() : [];
    setScrubbing(true);
    const x0 = e.clientX;
    const y0 = e.clientY;
    const pointerId = e.pointerId;
    /** Grabbed by its line: what was under the pointer (a clip's body or a track). */
    const under = el === e.target || (e.target as HTMLElement).closest('.playhead') ? null : (e.target as HTMLElement);
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      const free = Math.max(0, Math.round((ev.clientX - grab - ruler.getBoundingClientRect().left) / zoom));
      let f = free;
      let dist = SNAP_PX / zoom;
      for (const x of bands) {
        if (Math.abs(x - free) < dist) {
          f = x;
          dist = Math.abs(x - free);
        }
      }
      p.onSeek(f);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setScrubbing(false);
      if (moved) return;
      if (!under) {
        // A click on the handle (no drag) goes to the frame under the pointer, as a click on the ruler beside it would.
        p.onSeek(frameFromClientX(x0, ruler));
        return;
      }
      // A click on the line (no drag) is a click on what is under it: the clip is selected, or the
      // track is clicked, exactly as if the playhead were not there.
      if (!under.isConnected) return;
      linePassThrough.current = true;
      try {
        const at = { bubbles: true, cancelable: true, composed: true, clientX: x0, clientY: y0, button: 0, view: window };
        const pointer = { ...at, pointerId, pointerType: 'mouse', isPrimary: true };
        under.closest<HTMLElement>('.clip')?.focus({ preventScroll: true });
        under.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
        under.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0 }));
        under.dispatchEvent(new MouseEvent('click', { ...at, buttons: 0, detail: 1 }));
      } finally {
        linePassThrough.current = false;
      }
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  /**
   * Part edits laid out per track, once per change of the project: each edit's span on that track
   * (over all its clips there) and its row, so overlapping edits stack as separate strips and every
   * strip stays reachable.
   */
  const partLayout = useMemo(() => {
    const byTrack = new Map<string, Map<string, { start: number; end: number; row: number }>>();
    const spans = new Map<string, Map<string, { start: number; end: number }>>();
    for (const [id, pieces] of rangeEditsById(doc)) {
      for (const { clip, piece } of pieces) {
        const span = rangeSpan(clip, piece);
        if (!span) continue;
        const t = spans.get(clip.trackId) ?? new Map<string, { start: number; end: number }>();
        spans.set(clip.trackId, t);
        const cur = t.get(id);
        t.set(id, cur ? { start: Math.min(cur.start, span.start), end: Math.max(cur.end, span.end) } : span);
      }
    }
    for (const [trackId, edits] of spans) {
      const rows: number[] = [];
      const out = new Map<string, { start: number; end: number; row: number }>();
      for (const [id, sp] of [...edits].sort((a, b) => a[1].start - b[1].start || a[1].end - b[1].end)) {
        let row = rows.findIndex((end) => end <= sp.start);
        if (row < 0) row = rows.push(0) - 1;
        rows[row] = sp.end;
        out.set(id, { ...sp, row });
      }
      byTrack.set(trackId, out);
    }
    return byTrack;
  }, [doc]);
  /** The marked part (I and O, or a drag on the ruler), when it is set and not empty. */
  const marked = p.marks.in !== null && p.marks.out !== null && p.marks.out > p.marks.in ? { from: p.marks.in, to: p.marks.out } : null;

  // ---- edits on part of a clip: drag a band's end to change where it starts or ends ----
  const [partDrag, setPartDrag] = useState<{ id: string; trackId: string; start: number; end: number } | null>(null);
  /** The picked keyframe diamonds: their clip and timeline frames. */
  const [keySel, setKeySel] = useState<{ clipId: string; row: 'picture' | 'audio'; frames: readonly number[]; only?: readonly KeyProp[] } | null>(null);
  const keyCuts = useMemo(() => [...new Set(doc.clips.flatMap((c) => [c.start, clipEnd(c)]))], [doc.clips]);
  const startPartResize = (e: React.PointerEvent, id: string, edge: 'start' | 'end', trackId: string, piece: RangeEdit) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    // Only this track's part of the edit changes; its pieces on other tracks stay (onTrack).
    const span = partLayout.get(trackId)?.get(id);
    if (!span) return;
    const s0 = span.start;
    const e0 = span.end;
    const kind = piece.edit;
    const x0 = e.clientX;
    const edges = p.snapping ? [nowFrame(), ...doc.clips.filter((c) => c.trackId === trackId).flatMap((c) => [c.start, clipEnd(c)]), ...bandEdges(new Set(), id)] : [];
    let next = { id, trackId, start: s0, end: e0 };
    const move = (ev: PointerEvent) => {
      let f = (edge === 'start' ? s0 : e0) + Math.round((ev.clientX - x0) / zoom);
      for (const x of edges) if (Math.abs(x - f) * zoom < SNAP_PX) f = x;
      next = edge === 'start' ? { id, trackId, start: Math.max(0, Math.min(e0 - 1, f)), end: e0 } : { id, trackId, start: s0, end: Math.max(s0 + 1, f) };
      setPartDrag(next);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setPartDrag(null);
      if (next.start === s0 && next.end === e0) return;
      // The edit now covers the clips under its new times on its track (those that can take it).
      const clips = doc.clips.filter((c) => c.trackId === trackId && c.start < next.end && clipEnd(c) > next.start && rangeKindsFor(doc, c).includes(kind));
      if (!clips.length) return;
      const value = rangeValueOf(kind, piece);
      if (p.dispatch({ type: 'setRangeEdit', id, edit: kind, value, onTrack: trackId, parts: clips.map((c) => ({ clipId: c.id, start: next.start, end: next.end })) })) {
        p.onMarkRange({ from: Math.max(next.start, Math.min(...clips.map((c) => c.start))), to: Math.min(next.end, Math.max(...clips.map(clipEnd))) });
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Which track is under a y position (tracks have their own heights). */
  const trackAtY = (clientY: number, fallback: Track): Track => {
    const scroll = scrollRef.current!;
    const y = clientY - scroll.getBoundingClientRect().top - RULER_H + scroll.scrollTop;
    let top = 0;
    for (const t of doc.tracks) {
      const h = trackH(t);
      if (y < top + h) return t;
      top += h;
    }
    return doc.tracks[doc.tracks.length - 1] ?? fallback;
  };

  // ---- clip drag and trim ----
  const startDrag = (e: React.PointerEvent, clip: Clip, mode: DragMode, onClick?: () => void) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    // preventDefault stops the browser moving focus, so a text box being typed
    // in would never blur (and never save). Blur it ourselves first, then focus the clip.
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && !(e.currentTarget as HTMLElement).contains(active)) active.blur();
    // The blade: a click on a clip splits it there (one frame in from either edge at least).
    if (mode === 'move' && p.tool === 'blade' && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      const lane = (e.currentTarget as HTMLElement).closest('.lane') as HTMLElement | null;
      const free = lane ? frameFromClientX(e.clientX, lane) : nowFrame();
      // Snap to beat: the cut lands on the nearest beat marker in reach.
      const at = p.snapBeats && p.snapping ? snapToBeat(timelineBeats(doc), free, SNAP_PX / zoom) ?? free : free;
      p.onSelectClip(clip.id);
      if (at > clip.start && at < clipEnd(clip)) p.dispatch({ type: 'splitClip', clipId: clip.id, at, newClipId: newId('clip') });
      else p.onInfo('Click inside the clip to split it there.');
      return;
    }
    // Option (Alt) drag on a clip with footage slips it: the source moves, the clip stays.
    if (mode === 'move' && e.altKey && clip.mediaId) mode = 'slip';
    // Cmd, Ctrl or Shift click adds the clip to the selection or takes it out (no drag).
    if (mode === 'move' && (e.shiftKey || e.metaKey || e.ctrlKey)) {
      p.onSelectClip(clip.id, 'toggle');
      return;
    }
    // With part of the video marked, a click on a clip outside that part goes back to whole clips:
    // the mark clears and the clip is selected as usual.
    const laneEl = (e.currentTarget as HTMLElement).closest('.lane') as HTMLElement | null;
    const at = laneEl ? frameFromClientX(e.clientX, laneEl) : nowFrame();
    const inPart = Boolean(marked && !onClick && at >= marked.from && at < marked.to && clip.start < marked.to && clipEnd(clip) > marked.from);
    const leftPart = Boolean(marked && !onClick && mode === 'move' && !inPart);
    if (leftPart) p.onMarkRange(null);
    // Dragging a clip that is part of a multi-selection moves the whole group.
    const groupIds = mode === 'move' && !leftPart && p.selectedClipIds.length > 1 && p.selectedClipIds.includes(clip.id) ? [...p.selectedClipIds] : null;
    ((e.currentTarget as HTMLElement).closest('.clip') as HTMLElement | null)?.focus({ preventScroll: true });
    if (!groupIds) p.onSelectClip(clip.id);
    const startX = e.clientX;
    const startY = e.clientY;
    const len = clipLength(clip);
    const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : null;
    const maxOut = media ? mediaFrames(media.probe.durationSec, fps) : Infinity;
    const sameTrack = doc.clips.filter((c) => c.trackId === clip.trackId && c.id !== clip.id);
    const prevEnd = sameTrack.filter((c) => clipEnd(c) <= clip.start).reduce((m, c) => Math.max(m, clipEnd(c)), 0);
    const nextStart = sameTrack.filter((c) => c.start >= clipEnd(clip)).reduce((m, c) => Math.min(m, c.start), Infinity);
    const members = groupIds ? doc.clips.filter((c) => groupIds.includes(c.id)) : [clip];
    const memberIds = new Set(members.map((m) => m.id));
    // Snap to 0, the playhead and the edges of every clip and band (edit on part of a clip) that is not
    // moving. A trim leaves the clip's own bands where they are (they sit on its footage), so trimming
    // snaps to them too; a move or a slip takes them along, so those skip them.
    const ownBandsMove = mode === 'move' || mode === 'slip';
    const edges = p.snapping ? [0, nowFrame(), ...doc.clips.filter((c) => !memberIds.has(c.id)).flatMap((c) => [c.start, clipEnd(c)]), ...bandEdges(ownBandsMove ? memberIds : new Set(), undefined, memberIds)] : [];
    const trackIndex = (id: string) => doc.tracks.findIndex((t) => t.id === id);
    const groupMinStart = Math.min(...members.map((m) => m.start));
    const snapFrames = SNAP_PX / zoom;
    const homeFrames = HOME_PX / zoom;
    const ownTrack = doc.tracks.find((t) => t.id === clip.trackId)!;

    /**
     * The dragged clip covers another clip on `track`: a drop there is a reorder. The clip under the
     * pointer (or, with the pointer in a gap, the covered clip nearest to it) is the target: its
     * left half puts the dragged clips BEFORE it, its right half AFTER it. `home`: they are there
     * already. `problem`: the core's plain reason why it can't be done.
     */
    const insertOver = (ev: PointerEvent, track: Track, start: number): { insert?: DragState['insert']; home?: boolean; problem?: string } | null => {
      const pointer = at + (ev.clientX - startX) / zoom;
      const others = doc.clips.filter((c) => c.trackId === track.id && !memberIds.has(c.id));
      const dist = (c: Clip) => (pointer < c.start ? c.start - pointer : pointer >= clipEnd(c) ? pointer - clipEnd(c) : 0);
      const target = others.filter((c) => dist(c) === 0 || (start < clipEnd(c) && c.start < start + len)).sort((a, b) => dist(a) - dist(b))[0];
      if (!target) return null;
      const side = pointer < target.start + clipLength(target) / 2 ? 'before' : 'after';
      const clipIds = members.map((m) => m.id);
      try {
        const plan = planInsertClips(doc, clipIds, target.id, side);
        if (plan.unchanged) return { home: true };
        return { insert: { clipIds, targetId: target.id, side, trackId: track.id, line: side === 'before' ? target.start : clipEnd(target), at: plan.at } };
      } catch (err) {
        return { problem: err instanceof Error ? err.message : String(err) };
      }
    };

    const compute = (ev: PointerEvent): DragState => {
      const raw = Math.round((ev.clientX - startX) / zoom);
      const moved = Math.abs(ev.clientX - startX) > 2 || (mode === 'move' && Math.abs(ev.clientY - startY) > 4);
      if (mode === 'move' && groupIds) {
        const target = trackAtY(ev.clientY, ownTrack);
        let dIdx = trackIndex(target.id) - trackIndex(clip.trackId);
        // Tracks that cannot take every clip in the group are refused up front: the clips stay on their own tracks.
        if (dIdx !== 0 && members.some((m) => {
          const t = doc.tracks[trackIndex(m.trackId) + dIdx];
          return !t || !canGoOn(doc, m, t);
        })) dIdx = 0;
        let delta = Math.max(-groupMinStart, raw);
        let snapAt: number | null = null;
        if (dIdx === 0 && Math.abs(delta) <= homeFrames) delta = 0;
        else {
          const sn = snapStart(clip.start + delta, len, edges, snapFrames, false);
          if (sn.snapAt !== null && sn.start - clip.start >= -groupMinStart) {
            delta = sn.start - clip.start;
            snapAt = sn.snapAt;
          }
        }
        let problem: string | undefined;
        const group = members.map((m) => {
          const t = doc.tracks[trackIndex(m.trackId) + dIdx];
          if (!t) problem = 'The clips would go past the first or last track, so they stayed where they were.';
          else if (!canGoOn(doc, m, t)) problem = `A clip can't go on ${t.kind} track "${t.name}", so the clips stayed where they were.`;
          return { clipId: m.id, trackId: t?.id ?? m.trackId, start: m.start + delta };
        });
        if (!problem) {
          for (const g of group) {
            const m = members.find((x) => x.id === g.clipId)!;
            const end = g.start + clipLength(m);
            if (doc.clips.some((c) => !memberIds.has(c.id) && c.trackId === g.trackId && g.start < clipEnd(c) && c.start < end)) {
              problem = 'That spot is taken by other clips, so the clips stayed where they were.';
              break;
            }
          }
          // Over a clip: the group goes before or after it, in order (a reorder).
          if (problem) {
            const over = insertOver(ev, target, clip.start + delta);
            const trackId = group.find((g) => g.clipId === clip.id)!.trackId;
            if (over?.insert) return { clipId: clip.id, mode, delta, trackId, valid: true, snapAt: null, moved, group, insert: over.insert };
            // Already there: they go home, with nothing to say.
            if (over?.home) return { clipId: clip.id, mode, delta, trackId, valid: false, snapAt: null, moved, group };
            if (over?.problem) problem = over.problem;
          }
        }
        return { clipId: clip.id, mode, delta, trackId: group.find((g) => g.clipId === clip.id)!.trackId, valid: !problem, problem, snapAt, moved, group };
      }
      if (mode === 'move') {
        // A track that cannot take this clip is refused up front: the clip stays on its own track.
        const over = trackAtY(ev.clientY, ownTrack);
        const track = canGoOn(doc, clip, over) ? over : ownTrack;
        const free = Math.max(0, clip.start + raw);
        let start = free;
        let snapAt: number | null = null;
        if (track.id === clip.trackId && Math.abs(free - clip.start) <= homeFrames) {
          // Back over its ghost: it goes home exactly.
          start = clip.start;
        } else {
          const s = snapStart(free, len, edges, snapFrames, false);
          start = s.start;
          snapAt = s.snapAt;
        }
        let problem: string | undefined;
        if (!canGoOn(doc, clip, track)) {
          problem = `This clip can't go on ${track.kind} track "${track.name}", so it stayed where it was.`;
        } else if (overlaps(doc, track.id, start, start + len, clip.id)) {
          // Over a clip: it goes before or after that clip (a reorder), with an insert line where it lands.
          const over = insertOver(ev, track, start);
          if (over?.insert) return { clipId: clip.id, mode, delta: start - clip.start, trackId: track.id, valid: true, snapAt: null, moved, insert: over.insert };
          // Already there: it goes home, with nothing to say.
          if (over?.home) return { clipId: clip.id, mode, delta: start - clip.start, trackId: track.id, valid: false, snapAt: null, moved };
          problem = over?.problem ?? TIMELINE.moveBlocked;
        }
        return { clipId: clip.id, mode, delta: start - clip.start, trackId: track.id, valid: !problem, problem, snapAt, moved };
      }
      if (mode === 'slip') {
        // Dragging right brings earlier footage into view (the source slides right),
        // by as many source frames as the clip plays over that distance.
        const perFrame = clip.hold ? 1 : clipSpeed(clip);
        const d = Math.max(-clip.in, Math.min(maxOut - clip.out, Math.round(-raw * perFrame)));
        return { clipId: clip.id, mode, delta: d, trackId: clip.trackId, valid: true, snapAt: null, moved };
      }
      let lo: number;
      let hi: number;
      // How many timeline frames the clip can grow at each edge before running out of
      // source (a held frame can grow freely; a reversed clip's start is its source end).
      const sp = clipSpeed(clip);
      const before = clip.reverse ? maxOut - clip.out : clip.in;
      const after = clip.reverse ? clip.in : maxOut - clip.out;
      // A speed curve: through its time map (it runs on past its ends at its first and last speed).
      const roomBefore = !media || clip.hold ? Infinity : clip.curve ? Math.floor(-playedToTimeline(clip, -before) + 1e-9) : Math.floor(before / sp + 1e-9);
      const roomAfter = !media || clip.hold ? Infinity : clip.curve ? Math.floor(playedToTimeline(clip, clip.reverse ? clip.out : maxOut - clip.in) - len + 1e-9) : Math.floor(after / sp + 1e-9);
      if (mode === 'start') {
        lo = Math.max(-Math.min(roomBefore, clip.start), prevEnd - clip.start);
        hi = len - 1;
      } else {
        lo = -(len - 1);
        hi = Math.min(roomAfter, nextStart - clipEnd(clip));
      }
      let d = Math.max(lo, Math.min(hi, raw));
      let snapAt: number | null = null;
      const edgeAt = mode === 'start' ? clip.start + d : clipEnd(clip) + d;
      for (const edge of edges) {
        const nd = edge - (mode === 'start' ? clip.start : clipEnd(clip));
        if (Math.abs(edgeAt - edge) < snapFrames && nd >= lo && nd <= hi) {
          d = nd;
          snapAt = edge;
          break;
        }
      }
      return { clipId: clip.id, mode, delta: d, trackId: clip.trackId, valid: true, snapAt, moved };
    };

    /** Send the clip back to its start, animated from where it is drawn now. */
    const flyHome = (d: DragState | null) => {
      if (!d || d.mode !== 'move' || !d.moved) return;
      const moves = d.group ?? [{ clipId: clip.id, trackId: d.trackId, start: clip.start + d.delta }];
      setReturning(
        moves.map((g) => {
          const m = members.find((x) => x.id === g.clipId) ?? clip;
          return { clipId: g.clipId, dx: (g.start - m.start) * zoom, dy: trackTop(g.trackId) - trackTop(m.trackId) };
        }),
      );
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', key, true);
    };
    const move = (ev: PointerEvent) => {
      const next = compute(ev);
      dragRef.current = next;
      setDrag(next);
    };
    // Escape cancels the drag: the clip flies back to its ghost.
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
      const d = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      flyHome(d);
    };
    const up = () => {
      cleanup();
      const d = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!d || !d.moved) {
        // A click on a part edit's band selects that edit.
        if (onClick) return onClick();
        // With part of the video marked, a click on a clip under it selects every clip on its
        // track that the marked part touches, so that part lights up across them.
        if (mode === 'move' && marked && inPart) {
          p.onSelectPartClips(doc.clips.filter((c) => c.trackId === clip.trackId && c.start < marked.to && clipEnd(c) > marked.from).sort((a, b) => a.start - b.start).map((c) => c.id), clip.id);
          return;
        }
        // A plain click (no drag) on a clip inside a multi-selection selects just that clip.
        if (groupIds) p.onSelectClip(clip.id);
        return;
      }
      if (d.mode === 'move') {
        if (!d.valid) {
          if (d.problem) p.onNotice(d.problem);
          flyHome(d);
          return;
        }
        if (d.insert) {
          p.dispatch({ type: 'insertClips', clipIds: d.insert.clipIds, targetId: d.insert.targetId, side: d.insert.side });
        } else if (d.group) {
          if (d.delta !== 0 || d.trackId !== clip.trackId) p.dispatch({ type: 'moveClips', moves: d.group });
        } else if (d.delta !== 0 || d.trackId !== clip.trackId) {
          p.dispatch({ type: 'moveClip', clipId: clip.id, trackId: d.trackId, start: clip.start + d.delta });
        }
      } else if (d.mode === 'slip') {
        if (d.delta !== 0) p.dispatch({ type: 'slipClip', clipId: clip.id, delta: d.delta });
      } else if (d.delta !== 0) {
        p.dispatch({ type: 'trimClip', clipId: clip.id, edge: d.mode, delta: d.delta });
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', key, true);
  };

  // ---- track height ----
  const startResize = (e: React.PointerEvent, track: Track) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startH = trackH(track);
    const move = (ev: PointerEvent) => {
      const h = Math.round(Math.max(TRACK_H_MIN[track.kind], Math.min(TRACK_H_MAX, startH + ev.clientY - startY)));
      setHeights((prev) => ({ ...prev, [track.id]: h }));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ---- transitions: drag the bar's outer end to change its length ----
  const [transDrag, setTransDrag] = useState<{ clipId: string; edge: 'in' | 'out'; length: number } | null>(null);
  const startTransitionDrag = (e: React.PointerEvent, clip: Clip, edge: 'in' | 'out') => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const t = edge === 'in' ? clip.transitionIn! : clip.transitionOut!;
    const startX = e.clientX;
    let length = t.length;
    const move = (ev: PointerEvent) => {
      // The outer end moves: a crossfade (reaching back before the clip) and a fade-out grow
      // when dragged left; a fade-in grows when dragged right.
      const d = Math.round((ev.clientX - startX) / zoom);
      length = Math.max(1, Math.min(clipLength(clip), t.length + (edge === 'out' || t.kind === 'crossfade' ? -d : d)));
      setTransDrag({ clipId: clip.id, edge, length });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setTransDrag(null);
      // (A transition effect keeps its look.)
      if (length !== t.length) p.dispatch({ type: 'setClipTransition', clipId: clip.id, edge, kind: t.kind, length, ...(t.effect ? { effect: t.effect } : {}), ...(t.direction ? { direction: t.direction } : {}), ...(t.color ? { color: t.color } : {}) });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ---- sound fades: handles on the clip's top corners ----
  const startFade = (e: React.PointerEvent, clip: Clip, which: 'fadeIn' | 'fadeOut') => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    p.onSelectClip(clip.id);
    const startX = e.clientX;
    const len = clipLength(clip);
    const other = which === 'fadeIn' ? clip.fadeOut ?? 0 : clip.fadeIn ?? 0;
    const from = clip[which] ?? 0;
    let value = from;
    const move = (ev: PointerEvent) => {
      const d = Math.round((ev.clientX - startX) / zoom) * (which === 'fadeIn' ? 1 : -1);
      value = Math.max(0, Math.min(len - other, from + d));
      setFadeDrag({ clipId: clip.id, which, value });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setFadeDrag(null);
      if (value !== from) p.dispatch({ type: 'setClipAudio', clipId: clip.id, [which]: value });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ---- marquee selection on empty lane space ----
  /**
   * Press on an empty part of a lane: a click moves the playhead (and clears the
   * selection unless Shift or Cmd is held); a drag draws a box that selects every
   * clip it touches.
   */
  const startMarquee = (e: React.PointerEvent, lane: HTMLElement) => {
    if (e.button !== 0) return;
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const x0 = e.clientX;
    const y0 = e.clientY;
    if (!additive) p.onSelectClip(null);
    // A click on empty track space goes back to whole clips too (the marked part clears).
    if (marked) p.onMarkRange(null);
    let boxed = false;
    const move = (ev: PointerEvent) => {
      if (!boxed && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
      boxed = true;
      setMarquee({ x0, y0, x1: ev.clientX, y1: ev.clientY });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!boxed) {
        p.onSeek(frameFromClientX(x0, lane));
        return;
      }
      setMarquee(null);
      const left = Math.min(x0, ev.clientX);
      const right = Math.max(x0, ev.clientX);
      const top = Math.min(y0, ev.clientY);
      const bottom = Math.max(y0, ev.clientY);
      const ids: string[] = [];
      for (const el of Array.from(gridRef.current?.querySelectorAll<HTMLElement>('[data-testid=clip]') ?? [])) {
        const r = el.getBoundingClientRect();
        if (r.left < right && r.right > left && r.top < bottom && r.bottom > top && el.dataset.clipId) ids.push(el.dataset.clipId);
      }
      p.onSelectClips(ids, additive);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ---- right-click on a clip ----
  const openClipMenu = (e: React.MouseEvent | React.KeyboardEvent, clip: Clip) => {
    e.preventDefault();
    e.stopPropagation();
    const el = (e.currentTarget as HTMLElement).closest('.clip') as HTMLElement;
    const lane = el.parentElement as HTMLElement;
    const fromPointer = 'clientX' in e && (e.clientX !== 0 || e.clientY !== 0);
    let anchor: DOMRect;
    let at: number;
    if (fromPointer) {
      const me = e as React.MouseEvent;
      anchor = new DOMRect(me.clientX, me.clientY, 0, 0);
      at = Math.min(clipEnd(clip) - 1, Math.max(clip.start, frameFromClientX(me.clientX, lane)));
    } else {
      anchor = el.getBoundingClientRect();
      const f = nowFrame();
      at = f >= clip.start && f < clipEnd(clip) ? f : clip.start;
    }
    // On one of several selected clips the menu is for all of them, whichever was clicked last.
    if (!p.selectedClipIds.includes(clip.id)) p.onSelectClip(clip.id);
    setClipMenu({ clipId: clip.id, frame: at, anchor });
  };

  /**
   * Keyboard on a focused clip: Left and Right go to the previous or next clip
   * on the track, Up and Down to the nearest clip on the track above or below,
   * Enter edits a caption's text, Shift+F10 or the menu key opens its quick actions.
   * Delete and the other shortcuts are global.
   */
  const focusClip = (id: string) => {
    p.onSelectClip(id);
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-testid=clip][data-clip-id="${id}"]`)?.focus({ preventScroll: false }),
    );
  };
  /** How many strip rows a clip shows (the name and agent chip sit below them). */
  const stripRows = (clip: Clip, s: Clip): number => {
    let rows = 0;
    const lay = partLayout.get(s.trackId);
    for (const r of clip.rangeEdits ?? []) {
      const l = lay?.get(r.id);
      if (l && rangeSpan(s, r)) rows = Math.max(rows, l.row + 1);
    }
    return rows;
  };

  /** A clip's strips in time order (left to right, then top to bottom), as Tab and the arrows move through them. */
  const stripsByTime = (clipEl: HTMLElement | null): HTMLElement[] =>
    Array.from(clipEl?.querySelectorAll<HTMLElement>('[data-testid=part-band]') ?? []).sort((a, b) => a.offsetLeft - b.offsetLeft || a.offsetTop - b.offsetTop);

  /** Strip rows on either side of a cut (the clip starting there and the one ending there). */
  const cutStrips = (c: Clip): number => {
    const found = endingAt(c.trackId, c.start);
    const before = found && found.id !== c.id ? found : undefined;
    return Math.max(stripRows(c, c), before ? stripRows(before, before) : 0);
  };

  /** Keys on a part-edit strip: Enter opens it, Delete takes it off, arrows and Tab move between strips, Escape goes back to the clip. */
  const onPartKey = (e: React.KeyboardEvent, r: RangeEdit) => {
    const el = e.currentTarget as HTMLElement;
    const clipEl = el.closest<HTMLElement>('.clip');
    const strips = stripsByTime(clipEl);
    const i = strips.indexOf(el);
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === 'Enter' || e.key === ' ') {
      handled();
      p.onSelectPart(r.id);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      handled();
      p.dispatch({ type: 'removeRangeEdit', id: r.id });
      clipEl?.focus();
    } else if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey && i < strips.length - 1)) {
      handled();
      strips[Math.min(strips.length - 1, i + 1)]?.focus();
    } else if (e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey)) {
      handled();
      (i > 0 ? strips[i - 1] : clipEl)?.focus();
    } else if (e.key === 'Escape') {
      handled();
      clipEl?.focus();
    } else if (e.key !== 'Tab') e.stopPropagation(); // other keys stay with the strip (never the clip's Delete or S)
  };

  /** Shift+Left/Right on a clip: add the next clip on the track to the selection (to edit across a cut). */
  const extendTo = (id: string) => {
    p.onSelectClips([id], true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid=clip][data-clip-id="${id}"]`)?.focus({ preventScroll: false }));
  };

  const onClipKey = (e: React.KeyboardEvent, clip: Clip) => {
    const onTrack = (trackId: string) => doc.clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start);
    // Tab from a clip with part edits reaches its strips first (then on out of the timeline).
    if (e.key === 'Tab' && !e.shiftKey && e.target === e.currentTarget) {
      const strip = stripsByTime(e.currentTarget as HTMLElement)[0];
      if (strip) {
        e.preventDefault();
        e.stopPropagation();
        strip.focus();
        return;
      }
    }
    if (e.target !== e.currentTarget) return;
    // Cmd (Ctrl) with Left or Right belongs to the editor: Cmd+Shift+Left/Right reorders the selected clips (shortcuts.ts).
    if ((e.metaKey || e.ctrlKey) && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
    if (e.shiftKey && !e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const list = onTrack(clip.trackId);
      const next = list[list.findIndex((c) => c.id === clip.id) + (e.key === 'ArrowLeft' ? -1 : 1)];
      e.preventDefault();
      e.stopPropagation();
      if (next) extendTo(next.id);
      return;
    }
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      openClipMenu(e, clip);
    } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && clip.mediaId) {
      // Option+arrows slip the footage one frame (Shift: one second).
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? Math.round(fps) : 1) * (e.key === 'ArrowLeft' ? -1 : 1);
      p.dispatch({ type: 'slipClip', clipId: clip.id, delta: step });
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const list = onTrack(clip.trackId);
      const next = list[list.findIndex((c) => c.id === clip.id) + (e.key === 'ArrowLeft' ? -1 : 1)];
      e.preventDefault();
      e.stopPropagation();
      if (next) focusClip(next.id);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const ti = doc.tracks.findIndex((t) => t.id === clip.trackId);
      e.preventDefault();
      e.stopPropagation();
      for (let i = ti + (e.key === 'ArrowUp' ? -1 : 1); i >= 0 && i < doc.tracks.length; i += e.key === 'ArrowUp' ? -1 : 1) {
        const list = onTrack(doc.tracks[i].id);
        if (list.length === 0) continue;
        const nearest = list.reduce((a, b) => (Math.abs(b.start - clip.start) < Math.abs(a.start - clip.start) ? b : a));
        focusClip(nearest.id);
        break;
      }
    } else if (e.key === 'Enter') {
      // Enter moves to the clip bar's first tool (Left and Right move there, Escape comes back).
      e.preventDefault();
      e.stopPropagation();
      p.onSelectClip(clip.id);
      p.onFocusClipBar();
    }
  };

  /**
   * Roving tab stop: the timeline is one Tab stop. The selected clip holds it,
   * or else the first clip of the topmost track that has any; arrows move inside.
   */
  const tabStopId = (() => {
    if (p.selectedClipId && doc.clips.some((c) => c.id === p.selectedClipId)) return p.selectedClipId;
    for (const t of doc.tracks) {
      const first = doc.clips.filter((c) => c.trackId === t.id).sort((a, b) => a.start - b.start)[0];
      if (first) return first.id;
    }
    return null;
  })();

  /**
   * Clips drawn: only those in or near the view (VIEW_MARGIN past each side), plus every clip a
   * selection, drag, menu, comment box or the Tab stop needs (with 3,000 clips
   * the timeline drew all of them and panning stuttered).
   */
  const drawn = (() => {
    const from = (view.left - VIEW_MARGIN) / zoom;
    const to = (view.left + view.width + VIEW_MARGIN) / zoom;
    const always = new Set<string>([...p.selectedClipIds, ...(tabStopId ? [tabStopId] : []), ...(drag ? [drag.clipId, ...(drag.group?.map((g) => g.clipId) ?? [])] : []), ...(clipMenu ? [clipMenu.clipId] : []), ...(composer ? [composer.clipId] : [])]);
    return (c: Clip) => always.has(c.id) || (c.start < to && clipEnd(c) > from);
  })();

  /** Where a clip is drawn, taking an active drag into account. */
  const shown = (clip: Clip): Clip => {
    const member = drag?.group?.find((g) => g.clipId === clip.id);
    if (member) return { ...clip, trackId: member.trackId, start: member.start };
    if (!drag || drag.clipId !== clip.id) return clip;
    if (drag.mode === 'move') return { ...clip, trackId: drag.trackId, start: clip.start + drag.delta };
    if (drag.mode === 'slip') return { ...clip, in: clip.in + drag.delta, out: clip.out + drag.delta };
    // Trims use the same timing math as the command, so what you see is what you get.
    const t = trimTiming(clip, drag.mode, drag.mode === 'start' ? drag.delta : drag.delta);
    if (!t) return clip;
    const next: Clip = { ...clip, start: t.start, in: t.in, out: t.out };
    if (t.length === undefined) delete next.length;
    else next.length = t.length;
    return next;
  };

  /**
   * Pins of ranges that cross clips, on the lane of their start clip (else their end clip,
   * else the first video track), from the start to the end as the clips are drawn (a drag too).
   */
  const shownById = drag ? new Map(doc.clips.map((c) => [c.id, shown(c)])) : clipById;
  const spanPins = doc.comments.flatMap((c) => {
    if (c.kind === 'marker' || !spansClips(c)) return [];
    const host = clipById.get(c.clipId) ?? (c.endClipId ? clipById.get(c.endClipId) : undefined);
    const trackId = host ? shownById.get(host.id)!.trackId : (doc.tracks.find((t) => t.kind === 'video') ?? doc.tracks[0])?.id;
    const place = notePlace(shownById, c);
    if (!trackId || !place) return [];
    return [{ c, trackId, start: place.start, end: place.end ?? place.start + 1 }];
  });

  // ---- ruler ticks (visible range only) ----
  const step = rulerStep(zoom, fps);
  const minor = step * zoom >= 50 && step % 5 === 0 ? step / 5 : step * zoom >= 40 && step % 2 === 0 ? step / 2 : 0;
  const firstVisible = Math.max(0, Math.floor((view.left - VIEW_MARGIN) / zoom));
  // Never past the end of the lanes: ticks there would widen the scroll area.
  const lastVisible = Math.min(Math.ceil((view.left + view.width + VIEW_MARGIN) / zoom), Math.floor(laneW / zoom));
  const ticks = rulerTicks(firstVisible, lastVisible, step, minor);

  const setZoom = (z: number) => p.onZoom(clampZoom(z));
  /** Fit 0 to the end of the last clip (or a default length) in the visible lanes, and go to the start. */
  const fit = () => {
    const el = scrollRef.current;
    if (!el) return;
    scrollToStart.current = true;
    const z = fitZoom(contentEnd(doc), el.clientWidth - HEAD_W, fps);
    if (z === zoom) {
      scrollToStart.current = false;
      el.scrollLeft = 0;
    }
    p.onZoom(z);
  };

  const menuTrack = trackMenu ? doc.tracks.find((t) => t.id === trackMenu.trackId) : undefined;
  const menuIndex = menuTrack ? doc.tracks.indexOf(menuTrack) : -1;
  const openCommentData = openComment ? doc.comments.find((c) => c.id === openComment.id) : undefined;
  const menuClip = clipMenu ? doc.clips.find((c) => c.id === clipMenu.clipId) : undefined;
  /** Clips being moved, drawn as ghosts at their original spots. */
  const ghostClips = drag?.mode === 'move' && drag.moved ? doc.clips.filter((c) => (drag.group ? drag.group.some((g) => g.clipId === c.id) : c.id === drag.clipId)) : [];
  const selected = new Set(p.selectedClipIds);
  /** The clip being moved by a drag right now (for lighting up the tracks that take it). */
  const draggedClip = drag?.mode === 'move' && drag.moved ? doc.clips.find((c) => c.id === drag.clipId) ?? null : null;

  /** Timeline frames of a comment (start and end, the end clamped to its clip). */
  const commentSpan = (c: Comment): { start: number; end: number | null } | null => {
    // On the timeline (speed and reverse change where source frames show); a range across clips
    // runs from its start clip to its end clip.
    const place = notePlace(clipById, c);
    return place ? { start: place.start, end: place.end ?? null } : null;
  };
  const focusedComment = doc.comments.find((c) => c.id === (openComment?.id ?? p.selectedCommentId));
  const focusedSpan = focusedComment ? commentSpan(focusedComment) : null;
  /** Yellow band on the ruler: the range being picked, else the selected range comment. */
  const rulerBand = range
    ? { a: Math.min(range.from, range.to), b: Math.max(range.from, range.to) }
    : focusedSpan && focusedSpan.end !== null
      ? { a: focusedSpan.start, b: focusedSpan.end }
      : null;

  /** The lane a range note is drawn on: its start clip's, else its end clip's, else the first video track. */
  const hostTrack = (n: Pick<NoteAnchor, 'clipId' | 'endClipId'>): string | undefined =>
    (clipById.get(n.clipId) ?? (n.endClipId ? clipById.get(n.endClipId) : undefined))?.trackId ?? (doc.tracks.find((t) => t.kind === 'video') ?? doc.tracks[0])?.id;
  /** A comment's pin in its lane (with its range bar under it, when it is a range). */
  const commentPin = (c: Comment, left: number, rangeW: number) => {
    const open = openComment?.id === c.id || p.selectedCommentId === c.id;
    return (
      <div key={c.id} className={`pin${open ? ' open' : ''}`} style={{ left }}>
        {rangeW > 0 && <span className="range" data-testid="comment-range-bar" style={{ width: rangeW }} />}
        <button
          type="button"
          className="pin-head"
          data-testid="comment-marker"
          aria-label={`Comment by ${c.author.name}: ${c.text}`}
          title={`${c.author.name}: ${c.text}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            p.onSelectComment(c.id);
            setOpenComment({ id: c.id, anchor: e.currentTarget.getBoundingClientRect() });
          }}
        >
          <MessageSquare size={9} strokeWidth={2.5} aria-hidden />
        </button>
      </div>
    );
  };

  const clipMenuItems = (clip: Clip, at: number): MenuItem[] => wholeClipItems(clip, at, wholeClipMenu(clip, at));
  /**
   * With part of the video marked on this selected clip, the menu acts on that part: actions that
   * only change whole clips are disabled with the same note as the clip bar, and Delete deletes
   * the part (closing the gap). The playhead's actions (split, freeze, comment) stay.
   */
  const wholeClipItems = (clip: Clip, at: number, items: MenuItem[]): MenuItem[] => {
    const onPart = selected.has(clip.id) && marked && clip.start < marked.to && clipEnd(clip) > marked.from;
    if (!onPart) return items;
    const keep = new Set(['clip-menu-split', 'clip-menu-comment', 'clip-menu-copy-timecode', 'clip-menu-reveal', 'clip-menu-freeze']);
    return items.flatMap((it): MenuItem[] => {
      if (it.testId === 'clip-menu-delete') return [{ label: PART.deletePartMenu, icon: Trash2, shortcut: 'Delete', danger: true, title: PART.deletePartHint, testId: 'clip-menu-delete-part', onSelect: () => p.onClipAction('deletePart', clip.id, at) }];
      if (keep.has(it.testId ?? '')) return [it];
      return [{ ...it, disabled: true, title: PART.wholeClipOnly }];
    });
  };
  const wholeClipMenu = (clip: Clip, at: number): MenuItem[] => {
    const now = nowFrame();
    const inside = now > clip.start && now < clipEnd(clip);
    const items: MenuItem[] = [
      { label: 'Split at the playhead', icon: Scissors, shortcut: 'S', disabled: !inside, testId: 'clip-menu-split', onSelect: () => p.onClipAction('split', clip.id, at) },
      { label: 'Duplicate', icon: CopyPlus, testId: 'clip-menu-duplicate', onSelect: () => p.onClipAction('duplicate', clip.id, at) },
      { label: 'Add comment here', icon: MessageSquarePlus, shortcut: 'C', testId: 'clip-menu-comment', onSelect: () => p.onClipAction('comment', clip.id, at) },
      { label: `Copy timecode ${formatTimecode(at, fps)}`, icon: Copy, testId: 'clip-menu-copy-timecode', onSelect: () => p.onClipAction('copyTimecode', clip.id, at) },
    ];
    const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
    if (clip.mediaId) {
      // A template's own file is not in Media (MediaBin), so there is nothing to show.
      if (!media?.fromTemplate || p.mediaProblems.has(media.path)) items.push({ label: TIMELINE.showInMedia, icon: LocateFixed, testId: 'clip-menu-reveal', onSelect: () => p.onClipAction('reveal', clip.id, at) });
    } else {
      items.push({ label: 'Edit text', icon: Type, shortcut: 'Enter', testId: 'clip-menu-edit-text', onSelect: () => p.onClipAction('editText', clip.id, at) });
    }
    if (clip.mediaId) {
      // Replace...: pick a file from disk or from Media (the clip bar's Edit > Replace sheet).
      items.push({ label: 'Replace…', icon: Replace, testId: 'clip-menu-replace', onSelect: () => p.onClipAction('replace', clip.id, at) });
    }
    {
      const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
      // Only footage on a video track plays backwards (stills have no motion; sound is never reversed).
      if (media?.kind === 'video' && !clip.hold && doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'video') {
        items.push({ label: clip.reverse ? 'Play forwards' : 'Reverse', icon: Rewind, testId: 'clip-menu-reverse', onSelect: () => p.onClipAction('reverse', clip.id, at) });
      }
      if (media?.kind === 'video') {
        items.push({
          label: 'Freeze frame at the playhead (2 s)',
          icon: Snowflake,
          disabled: !(now >= clip.start && now < clipEnd(clip)),
          testId: 'clip-menu-freeze',
          onSelect: () => p.onClipAction('freeze', clip.id, at),
        });
      }
      if (media?.kind === 'video' && media.probe.hasAudio && !clip.audioDetached && !clip.hold && !clip.reverse) {
        items.push({ label: TIMELINE.separateSound, icon: Unlink, testId: 'clip-menu-detach-audio', onSelect: () => p.onClipAction('detachAudio', clip.id, at) });
      }
      // Sync by audio: greyed out (so it can be found) until a clip from another recording is selected too.
      const heard = media?.probe.hasAudio ? syncClips(doc, p.selectedClipIds.includes(clip.id) ? p.selectedClipIds : [], clip.id) : null;
      if (heard?.clips.length && syncClips(doc, doc.clips.map((c) => c.id), clip.id).media.length > 1) {
        items.push({ label: TIMELINE.syncSound, icon: AudioLines, disabled: heard.media.length < 2, title: heard.media.length < 2 ? TIMELINE.syncSoundPick : TIMELINE.syncSoundTip, testId: 'clip-menu-sync-sound', onSelect: () => p.onClipAction('syncSound', clip.id, at) });
      }
      // Auto captions from this clip's speech: opens the sheet with this clip as its source.
      if (!captionSourceProblem(doc, clip)) items.push({ label: AUTO.menu, icon: Captions, testId: 'clip-menu-auto-captions', onSelect: () => p.onClipAction('autoCaptions', clip.id, at) });
    }
    {
      const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
      if (media && media.kind !== 'audio') {
        const before = doc.clips.some((c) => c.trackId === clip.trackId && c.id !== clip.id && clipEnd(c) === clip.start);
        items.push({ label: 'Crossfade from the clip before', icon: Blend, disabled: !before || Boolean(clip.reverse), testId: 'clip-menu-crossfade', onSelect: () => p.onClipAction('crossfade', clip.id, at) });
        items.push({ label: 'Fade from black', icon: Sunrise, testId: 'clip-menu-fade-in', onSelect: () => p.onClipAction('fadeIn', clip.id, at) });
        items.push({ label: 'Fade to black', icon: Sunset, testId: 'clip-menu-fade-out', onSelect: () => p.onClipAction('fadeOut', clip.id, at) });
        if (clip.transitionIn || clip.transitionOut) {
          items.push({ label: 'Remove transitions', icon: X, testId: 'clip-menu-remove-transitions', onSelect: () => p.onClipAction('removeTransitions', clip.id, at) });
        }
      }
    }
    // In a template: a camera clip is a slot for the next video's clip, unless it stays the same.
    const slot = slotOf.get(clip.id);
    if (slot && !slot.group && media?.kind === 'video') {
      items.push({ label: slot.fit === 'talk' ? SLOTS.keepLength : SLOTS.followTalk, icon: MoveHorizontal, section: '', testId: 'clip-menu-slot-fit', onSelect: () => p.onClipAction('slotFit', clip.id, at) });
    }
    if (canBeSlot(clip, new Map(doc.tracks.map((t) => [t.id, t.kind])), new Map(doc.media.map((m) => [m.id, m])))) {
      items.push({ label: clip.keep ? TEMPLATES.stopKeeping : TEMPLATES.keep, icon: clip.keep ? PinOff : Pin, ...(slot && !slot.group ? {} : { section: '' }), testId: 'clip-menu-keep', onSelect: () => p.onClipAction('keep', clip.id, at) });
    }
    items.push({ label: TIMELINE.deleteCloseGap, icon: ListX, shortcut: 'Shift+Delete', danger: true, title: TIMELINE.deleteCloseGapTip, testId: 'clip-menu-ripple-delete', onSelect: () => p.onClipAction('rippleDelete', clip.id, at) });
    items.push({ label: 'Delete', icon: Trash2, shortcut: 'Delete', danger: true, testId: 'clip-menu-delete', onSelect: () => p.onClipAction('delete', clip.id, at) });
    return items;
  };

  return (
    <section className={`pane timeline${rangeTool ? ' range-mode' : ''}${p.tool === 'blade' ? ' blade-mode' : ''}`} aria-label="Timeline" data-testid="timeline">
      {p.tabs}
      {p.slotsBar}
      <div className="tl-bar">
        <div className="seg tool-seg" role="radiogroup" aria-label="Timeline tool">
          <button type="button" role="radio" aria-checked={p.tool === 'select'} className={`btn icon${p.tool === 'select' ? ' on' : ''}`} title={TIMELINE.selectTip} aria-label={TIMELINE.select} data-testid="tool-select" onClick={() => p.onTool('select')}>
            <MousePointer2 size={16} strokeWidth={1.75} aria-hidden />
          </button>
          <button type="button" role="radio" aria-checked={p.tool === 'blade'} className={`btn icon${p.tool === 'blade' ? ' on' : ''}`} title={TIMELINE.bladeTip} aria-label={TIMELINE.blade} data-testid="tool-blade" onClick={() => p.onTool('blade')}>
            <Slice size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
        <span className="vsep" />
        <Button icon={MessageSquarePlus} label={TIMELINE.commentTip} onClick={p.onComment} testId="timeline-comment">
          Comment <Kbd combo="C" />
        </Button>
        {/* First time: how to edit just part of a clip, beside the toolbar's tools (never over the ruler). */}
        {p.showPartHint && !marked && (
          <span className="part-hint" data-testid="part-hint">
            <MoveHorizontal size={12} strokeWidth={2} aria-hidden />
            {PART.hint}
          </span>
        )}
        <span className="grow" />
        {p.playing && followOff && (
          <Button icon={Crosshair} label={TIMELINE.followTip} onClick={followPlayhead} testId="follow-playhead">
            {TIMELINE.follow} <Kbd combo="F" />
          </Button>
        )}
        <Button icon={Magnet} label={p.snapping ? TIMELINE.snapOn : TIMELINE.snapOff} shortcut="N" active={p.snapping} onClick={p.onToggleSnap} testId="snap-toggle" />
        {p.onToggleSnapBeats && doc.clips.some(hasMarkers) && <Button icon={Music4} label={AUDIO_KIT.snapToBeatTip} active={Boolean(p.snapBeats && p.snapping)} onClick={p.onToggleSnapBeats} testId="snap-beats-toggle" />}
        <span className="vsep" />
        <Button icon={ZoomOut} label={TIMELINE.zoomOut} shortcut="-" onClick={() => setZoom(zoom / 1.25)} />
        <input
          className="slider"
          type="range"
          min={Math.log(MIN_ZOOM)}
          max={Math.log(MAX_ZOOM)}
          step={0.01}
          value={Math.log(zoom)}
          onChange={(e) => setZoom(Math.exp(Number(e.target.value)))}
          aria-label={TIMELINE.zoom}
          aria-describedby="timeline-scroll-help"
          title={TIMELINE.zoom}
          data-testid="zoom"
        />
        <span id="timeline-scroll-help" hidden>
          {TIMELINE.scrollHelp}
        </span>
        {/* The keys on a focused clip, for screen readers (the clip's tooltip says only its name). */}
        <span id="timeline-clip-keys" hidden>
          {CLIP_KEYS}
        </span>
        <Button icon={ZoomIn} label={TIMELINE.zoomIn} shortcut="=" onClick={() => setZoom(zoom * 1.25)} />
        <Button icon={MoveHorizontal} label={TIMELINE.fitTip} onClick={fit} testId="fit">
          {TIMELINE.fit}
        </Button>
      </div>
      <div
        className="tl-scroll"
        ref={scrollRef}
        data-testid="timeline-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          // Re-render (ticks, filmstrip tiles) only once the view has moved half the margin drawn around it.
          setView((v) => (Math.abs(v.left - el.scrollLeft) < VIEW_MARGIN / 2 && v.width === el.clientWidth ? v : { left: el.scrollLeft, width: el.clientWidth }));
          p.views.update(keyRef.current, { left: el.scrollLeft, top: el.scrollTop }, viewNow());
          placePlayhead(nowFrame());
          settleTracks(el);
        }}
        onPointerDown={(e) => {
          // A press on the scroll bars themselves (not on the content) is moving the view by hand.
          if (e.target === e.currentTarget) handPan();
        }}
      >
        <div
          className="tl-grid"
          ref={gridRef}
          style={{ width: HEAD_W + laneW, marginBottom: footerH }}
          onPointerMove={(e) => {
            // The left-right cursor shows where the playhead's line can be grabbed.
            e.currentTarget.classList.toggle('near-playhead', !drag && e.buttons === 0 && nearPlayheadLine(e));
          }}
          onPointerDownCapture={(e) => {
            // The playhead's line, pressed on a track or on a clip's body: scrub (before the clip or the lane takes the press).
            if (e.button === 0 && nearPlayheadLine(e)) {
              startScrub(e);
              return;
            }
            // With the range tool on, a drag anywhere over the lanes picks a range too.
            if (!rangeTool || e.button !== 0) return;
            const t = e.target as HTMLElement;
            if (t.closest('.lane') || t.closest('.ruler')) startRange(e);
          }}
        >
          <div className="ruler-row">
            <div className="corner mono">{Number(fps.toFixed(3))} fps</div>
            <div className="ruler" ref={rulerRef} style={{ width: laneW }} onPointerDown={onRulerDown} data-testid="ruler" title={TIMELINE.rulerTip}>
              {ticks.map(({ f, major }) => (
                <div key={f}>
                  <div className={`tick${major ? ' major' : ''}`} style={{ left: f * zoom }} />
                  {major && (
                    <div className="tick-label" style={{ left: f * zoom }}>
                      {rulerLabel(f, fps, step)}
                    </div>
                  )}
                </div>
              ))}
              {/* In and out marks: a band between them, and a bracket for each mark. */}
              {p.marks.in !== null && p.marks.out !== null && p.marks.out > p.marks.in && (
                <div className="ruler-marks" data-testid="ruler-marks" style={{ left: p.marks.in * zoom, width: (p.marks.out - p.marks.in) * zoom }} />
              )}
              {p.marks.in !== null && <div className="mark-in" data-testid="mark-in" style={{ left: p.marks.in * zoom }} title="Mark in (I)" />}
              {p.marks.out !== null && <div className="mark-out" data-testid="mark-out" style={{ left: p.marks.out * zoom }} title="Mark out (O)" />}
              {rulerBand && rulerBand.b > rulerBand.a && (
                <div className="ruler-range" data-testid="ruler-range" style={{ left: rulerBand.a * zoom, width: (rulerBand.b - rulerBand.a) * zoom }} />
              )}
              {/* Markers, colored flags with their names; a click goes there. */}
              {doc.comments
                .filter((c) => c.kind === 'marker')
                .map((c) => {
                  const clip = clipById.get(c.clipId);
                  if (!spansClips(c) && (!clip || c.at < clip.in || c.at >= clip.out)) return null;
                  const f = notePlace(clipById, c)?.start;
                  if (f === undefined) return null;
                  const time = formatTimecode(f, fps);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      className={`marker-flag${p.selectedCommentId === c.id ? ' sel' : ''}`}
                      data-testid="marker-flag"
                      data-marker-color={c.color ?? 'yellow'}
                      style={{ left: f * zoom }}
                      title={MARKERS.jump(c.text, time)}
                      aria-label={MARKERS.jump(c.text, time)}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        p.onSelectComment(c.id);
                        p.onSeek(f);
                      }}
                    >
                      {c.text}
                    </button>
                  );
                })}
            </div>
          </div>
          {/* The marked part runs down every track. */}
          {marked && <div className="part-column" data-testid="part-column" aria-hidden style={{ left: HEAD_W + marked.from * zoom, width: (marked.to - marked.from) * zoom, top: RULER_H, height: tracksH }} />}

          {doc.tracks.map((track) => {
            const KindIcon = KIND_ICON[track.kind];
            // While media or a clip is dragged, only the tracks that take it light up.
            const takesDrag = p.mediaDrag ? acceptsMedia(track, p.mediaDrag.kind) : draggedClip ? canGoOn(doc, draggedClip, track) : false;
            return (
              <div
                className={`track t-${track.kind}`}
                key={track.id}
                style={{ height: trackH(track) }}
                data-testid="track"
                data-track-id={track.id}
                data-track-kind={track.kind}
              >
                <div
                  className="thead"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTrackMenu({ trackId: track.id, anchor: new DOMRect(e.clientX, e.clientY, 0, 0) });
                  }}
                >
                  <KindIcon size={14} strokeWidth={1.75} className={`k-${track.kind}`} aria-label={`${KIND_LABEL[track.kind]} track`} />
                  <div className="tn" onDoubleClick={() => setRenaming(track.id)} title="Double-click to rename">
                    {renaming === track.id ? (
                      <input
                        className="input rename"
                        autoFocus
                        defaultValue={track.name}
                        aria-label="Track name"
                        data-testid="track-name-input"
                        onBlur={(e) => {
                          setRenaming(null);
                          const name = e.target.value.trim();
                          if (name && name !== track.name && p.dispatch({ type: 'renameTrack', trackId: track.id, name })) {
                            // Allowed, but two tracks with one name are easy to mix up: say so.
                            const twin = doc.tracks.find((t) => t.id !== track.id && t.name.toLowerCase() === name.toLowerCase());
                            if (twin) p.onNotice(`Another track is also called "${twin.name}". A different name makes them easier to tell apart.`);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                          if (e.key === 'Escape') setRenaming(null);
                        }}
                      />
                    ) : (
                      <b data-testid="track-name">{track.name}</b>
                    )}
                    {trackH(track) >= 40 && <span className="tid">{ids.get(track.id)}</span>}
                  </div>
                  {!holdsText(track.kind) && (
                    <>
                      <Button
                        icon={track.muted ? VolumeX : Volume2}
                        size="sm"
                        label={track.muted ? TIMELINE.unmute : TIMELINE.mute}
                        active={Boolean(track.muted)}
                        className={`tools sound${track.muted ? ' on' : ''}`}
                        testId="track-mute"
                        onClick={() => p.dispatch({ type: 'setTrackAudio', trackId: track.id, muted: !track.muted })}
                      />
                      <Button
                        icon={Headphones}
                        size="sm"
                        label={track.solo ? TIMELINE.unsolo : TIMELINE.solo}
                        active={Boolean(track.solo)}
                        className={`tools sound${track.solo ? ' on' : ''}`}
                        testId="track-solo"
                        onClick={() => p.dispatch({ type: 'setTrackAudio', trackId: track.id, solo: !track.solo })}
                      />
                    </>
                  )}
                  <Button
                    icon={Ellipsis}
                    size="sm"
                    label={TIMELINE.trackActions}
                    className="tools"
                    testId="track-menu"
                    ariaExpanded={trackMenu?.trackId === track.id}
                    onClick={(e) => setTrackMenu({ trackId: track.id, anchor: e.currentTarget.getBoundingClientRect() })}
                  />
                  <div
                    className="thead-resize"
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label={`Resize ${track.name}`}
                    title="Drag to resize the track"
                    data-testid="track-resize"
                    onPointerDown={(e) => startResize(e, track)}
                    onDoubleClick={() =>
                      setHeights((prev) => {
                        const next = { ...prev };
                        delete next[track.id];
                        return next;
                      })
                    }
                  />
                </div>
                <div
                  className={['lane', takesDrag ? 'drop-ok' : '', dropAt?.trackId === track.id || drag?.insert?.trackId === track.id ? 'drop' : ''].filter(Boolean).join(' ')}
                  role="listbox"
                  aria-label={`${track.name} clips`}
                  data-drop={takesDrag ? (dropAt?.trackId === track.id || drag?.insert?.trackId === track.id ? 'here' : 'ok') : undefined}
                  style={{ width: laneW }}
                  onPointerDown={(e) => startMarquee(e, e.currentTarget)}
                  onDragOver={(e) => {
                    // Only tracks that take this kind of media accept the drop (and light up).
                    const info = p.mediaDrag;
                    if (!e.dataTransfer.types.includes(MEDIA_DRAG_TYPE) || !info || !acceptsMedia(track, info.kind)) {
                      if (dropAt) setDropAt(null);
                      return;
                    }
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'copy';
                    const media = doc.media.find((m) => m.id === info.id);
                    const length = media ? Math.max(1, mediaFrames(media.probe.durationSec, fps)) : 1;
                    const raw = frameFromClientX(e.clientX, e.currentTarget);
                    const slot = slotUnder(track.id, raw);
                    if (slot) {
                      if (dropAt?.slotId !== slot) setDropAt({ trackId: track.id, start: raw, snapAt: null, slotId: slot });
                      return;
                    }
                    const empty = !doc.clips.some((c) => c.trackId === track.id);
                    const at = p.snapping ? snapStart(raw, length, snapTargets(doc, nowFrame()), SNAP_PX / zoom, empty) : { start: raw, snapAt: null };
                    if (!dropAt || dropAt.slotId || dropAt.trackId !== track.id || dropAt.start !== at.start || dropAt.snapAt !== at.snapAt) {
                      setDropAt({ trackId: track.id, ...at });
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropAt?.trackId === track.id) setDropAt(null);
                  }}
                  onDrop={(e) => {
                    const id = e.dataTransfer.getData(MEDIA_DRAG_TYPE);
                    const at = dropAt?.trackId === track.id ? dropAt.start : frameFromClientX(e.clientX, e.currentTarget);
                    const info = doc.media.find((m) => m.id === id);
                    const slot = info && acceptsMedia(track, info.kind) ? slotUnder(track.id, frameFromClientX(e.clientX, e.currentTarget)) : undefined;
                    setDropAt(null);
                    if (!id) return;
                    e.preventDefault();
                    p.onDropMedia(id, track.id, at, slot);
                  }}
                >
                  {/* A reorder: the thin line where the dragged clips will land (before or after the clip under the pointer). */}
                  {drag?.insert?.trackId === track.id && (
                    <div className="insert-line" data-testid="insert-line" data-side={drag.insert.side} data-target={drag.insert.targetId} data-at={drag.insert.at} style={{ left: drag.insert.line * zoom }} aria-hidden />
                  )}
                  {ghostClips
                    .filter((g) => g.trackId === track.id)
                    .map((g) => (
                      <div
                        key={`ghost-${g.id}`}
                        className={`clip-ghost ${KIND_CLASS[track.kind]}`}
                        data-testid="clip-ghost"
                        style={{ left: g.start * zoom, width: Math.max(2, clipLength(g) * zoom) }}
                        aria-hidden
                      />
                    ))}
                  {doc.clips
                    .filter((c) => shown(c).trackId === track.id && drawn(shown(c)))
                    .map((clip) => {
                      const s = shown(clip);
                      const len = clipLength(s);
                      const isDrag = drag?.clipId === clip.id || Boolean(drag?.group?.some((g) => g.clipId === clip.id));
                      const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : null;
                      // An animation still rendering has no file yet: it is a placeholder, never "missing".
                      const placeholder = Boolean(media?.animation?.placeholder);
                      const problem = media && !placeholder ? p.mediaProblems.get(media.path) : undefined;
                      const agent = clip.editedBy.kind === 'agent';
                      const live = holdsText(track.kind) && (p.playing ? liveText.has(clip.id) : p.frame >= s.start && p.frame < s.start + len);
                      const slotHere = slotOf.get(clip.id);
                      const emptySlot = Boolean(slotHere && media?.fromTemplate);
                      // An empty slot shows its number, not the name of the template's own file.
                      const label = emptySlot ? (slotHere!.clipIds[0] === clip.id ? slotName(slotHere!) : '') : media ? media.animation?.recipe.title ?? media.name : textClipLabel(clip) || 'Caption';
                      const widthPx = Math.max(2, len * zoom);
                      // Narrow clips: thinner handles, and none at all when tiny, so there is
                      // always a middle to grab and move. Labels that would not fit are left out.
                      const handles = widthPx >= HANDLE_MIN_PX;
                      const narrow = widthPx < NARROW_PX;
                      // At a cut, the "Add a transition here" button sits on the clip's start: the name starts after it.
                      const labelLeft = Math.max(labelOffset(clip, s, zoom, comments.get(clip.id)), atCuts.has(clip.id) && !drag ? 12 : 0);
                      // The marker strip, only on the clip whose Beats tool is open (elsewhere markers are only drawn).
                      const markerLane = p.markerLaneClipId === clip.id && Boolean(media?.probe.hasAudio) && media?.kind !== 'image' && widthPx >= 12;
                      return (
                        <div
                          key={clip.id}
                          className={[
                            'clip',
                            KIND_CLASS[track.kind],
                            selected.has(clip.id) ? 'sel' : '',
                            agent ? 'agent' : '',
                            live ? 'live' : '',
                            problem ? 'problem-clip' : '',
                            placeholder ? 'anim-placeholder' : '',
                            narrow ? 'narrow' : '',
                            emptySlot ? 'slot-empty' : '',
                            dropAt?.slotId && slotOf.get(dropAt.slotId)?.clipIds.includes(clip.id) ? 'slot-drop' : '',
                            markerLane ? 'marker-lane-on' : '',
                            isDrag ? 'dragging' : '',
                            isDrag && drag!.moved && drag!.mode === 'move' ? 'lifted' : '',
                            isDrag && !drag!.valid && drag!.problem ? 'invalid' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          style={{ left: s.start * zoom, width: widthPx, ['--strips' as string]: stripRows(clip, s) }}
                          data-testid="clip"
                          data-clip-id={clip.id}
                          data-agent={agent ? 'true' : 'false'}
                          data-media-state={problem ?? 'ok'}
                          tabIndex={clip.id === tabStopId ? 0 : -1}
                          role="option"
                          aria-selected={selected.has(clip.id)}
                          aria-haspopup="menu"
                          aria-label={`${emptySlot ? slotName(slotHere!) : label}, starts ${formatTimecode(s.start, fps)}, ${framesToSeconds(len, fps).toFixed(1)} seconds${agent ? `, edited by ${clip.editedBy.name}` : ''}`}
                          title={emptySlot ? SLOTS.emptyTip(slotHere!.says) : label}
                          aria-describedby="timeline-clip-keys"
                          onPointerDown={(e) => startDrag(e, clip, 'move')}
                          onContextMenu={(e) => openClipMenu(e, clip)}
                          onFocus={() => {
                            if (!selected.has(clip.id) && !dragRef.current) p.onSelectClip(clip.id);
                          }}
                          onKeyDown={(e) => onClipKey(e, clip)}
                        >
                          {(() => {
                            // HDR footage: its exact SDR preview copy is waiting or being made.
                            // A thin bar along the clip's foot; the clip plays and edits as always meanwhile.
                            const sdr = track.kind === 'video' ? p.sdrStatus?.(clip) : null;
                            if (!sdr) return null;
                            const pct = Math.floor(sdr.done * 100);
                            return (
                              <span
                                className="sdr-progress"
                                data-testid="sdr-progress"
                                data-state={sdr.status}
                                role="progressbar"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={sdr.status === 'preparing' ? pct : undefined}
                                aria-label={sdr.status === 'preparing' ? HDR_PREVIEW.preparingTip(pct) : HDR_PREVIEW.waitingTip}
                                title={sdr.status === 'preparing' ? HDR_PREVIEW.preparingTip(pct) : HDR_PREVIEW.waitingTip}
                              >
                                {sdr.status === 'preparing' ? <span className="fill" style={{ width: `${Math.max(2, pct)}%` }} /> : widthPx >= LABEL_MIN_PX && <span className="word">{HDR_PREVIEW.waiting}</span>}
                              </span>
                            );
                          })()}
                          {placeholder && (() => {
                            // The render's progress as a stripe across the placeholder; red with Retry when it failed.
                            const st = p.animationStatus?.(media!.id) ?? { state: 'idle' as const, progress: null };
                            const pct = Math.floor((st.progress ?? 0) * 100);
                            const words = animationStatusText(st);
                            return (
                              <span
                                className={`anim-stripe ${st.state}`}
                                data-testid="animation-placeholder"
                                data-state={st.state}
                                role="progressbar"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={st.state === 'running' ? pct : undefined}
                                aria-label={words}
                                title={st.state === 'failed' && st.error ? ANIMATION.failedTip(st.error) : words}
                              >
                                {st.state === 'running' && <span className="fill" style={{ width: `${Math.max(2, pct)}%` }} />}
                                {widthPx >= LABEL_MIN_PX && <span className="word">{words}</span>}
                                {(st.state === 'failed' || st.state === 'idle') && widthPx >= DUR_MIN_PX && (
                                  <button
                                    type="button"
                                    className="anim-retry"
                                    data-testid="animation-retry"
                                    title={st.state === 'failed' ? ANIMATION.retryTip : ANIMATION.renderTip}
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      p.onRenderAnimation?.(media!.id);
                                    }}
                                  >
                                    {st.state === 'failed' ? ANIMATION.retry : ANIMATION.render}
                                  </button>
                                )}
                              </span>
                            );
                          })()}
                          {/* The clip's name first, then its edits as small badges after it (tinted when an agent
                              set them; each resets in the clip bar): badges never cover the name, and when the
                              clip is short of room they are the ones cut off. */}
                          {holdsText(track.kind) ? (
                            <span className="clip-head text">
                              <span className="ctext">{label}</span>
                              {widthPx >= LABEL_MIN_PX && (() => {
                              const shownEdits = widthPx >= DUR_MIN_PX ? activeEdits(clip).filter((k) => EDIT_BADGE[k]) : [];
                              const speedTag = clip.hold || clip.reverse || Boolean(clip.curve) || clipSpeed(clip) !== 1;
                              if (!shownEdits.length && !speedTag) return null;
                              return (
                                <span className="edit-badges">
                                  {speedTag && (
                            <span className={`speed-tag mono${editAuthor(clip, 'speed')?.kind === 'agent' || editAuthor(clip, 'reverse')?.kind === 'agent' ? ' agent' : ''}`} data-testid="speed-tag" title={clip.hold ? 'Freeze frame' : `${speedTagText(clip, true)}${clip.reverse ? ', reversed' : ''}`}>
                              {clip.hold ? <Snowflake size={11} strokeWidth={2} aria-hidden /> : clip.reverse ? <Rewind size={11} strokeWidth={2} aria-hidden /> : <Gauge size={11} strokeWidth={2} aria-hidden />}
                              {clip.hold ? 'Freeze' : speedTagText(clip, false)}
                              {p.reverseStatus?.(clip) === 'pending' && <span data-testid="reverse-preparing"> · preparing</span>}
                            </span>
                          
                                  )}
                                  {shownEdits.map((k) => {
                                    const B = EDIT_BADGE[k]!;
                                    const by = editAuthor(clip, k);
                                    return (
                                      <span key={k} className={`edit-badge${by?.kind === 'agent' ? ' agent' : ''}`} data-testid="edit-badge" data-edit={k} data-by={by?.name} title={`${EDIT_LABEL[k][0].toUpperCase()}${EDIT_LABEL[k].slice(1)}${by ? `: set by ${who(by.name)}` : ''}`}>
                                        <B size={10} strokeWidth={2.25} aria-hidden />
                                      </span>
                                    );
                                  })}
                                </span>
                              );
                            })()}
                            </span>
                          ) : (
                            widthPx >= LABEL_MIN_PX && (
                              <span className="clip-head" style={{ left: labelLeft, maxWidth: `calc(100% - ${labelLeft + (track.kind === 'audio' && widthPx >= DUR_MIN_PX ? 44 : 4)}px)` }}>
                                {label && (
                                  <span className="lbl">
                                    {track.kind === 'audio' && <AudioLines size={12} strokeWidth={2} aria-hidden />}
                                    {label}
                                  </span>
                                )}
                                {clip.keep && <KeepBadge />}
                              {(() => {
                              const shownEdits = widthPx >= DUR_MIN_PX ? activeEdits(clip).filter((k) => EDIT_BADGE[k]) : [];
                              const speedTag = clip.hold || clip.reverse || Boolean(clip.curve) || clipSpeed(clip) !== 1;
                              if (!shownEdits.length && !speedTag) return null;
                              return (
                                <span className="edit-badges">
                                  {speedTag && (
                            <span className={`speed-tag mono${editAuthor(clip, 'speed')?.kind === 'agent' || editAuthor(clip, 'reverse')?.kind === 'agent' ? ' agent' : ''}`} data-testid="speed-tag" title={clip.hold ? 'Freeze frame' : `${speedTagText(clip, true)}${clip.reverse ? ', reversed' : ''}`}>
                              {clip.hold ? <Snowflake size={11} strokeWidth={2} aria-hidden /> : clip.reverse ? <Rewind size={11} strokeWidth={2} aria-hidden /> : <Gauge size={11} strokeWidth={2} aria-hidden />}
                              {clip.hold ? 'Freeze' : speedTagText(clip, false)}
                              {p.reverseStatus?.(clip) === 'pending' && <span data-testid="reverse-preparing"> · preparing</span>}
                            </span>
                          
                                  )}
                                  {shownEdits.map((k) => {
                                    const B = EDIT_BADGE[k]!;
                                    const by = editAuthor(clip, k);
                                    return (
                                      <span key={k} className={`edit-badge${by?.kind === 'agent' ? ' agent' : ''}`} data-testid="edit-badge" data-edit={k} data-by={by?.name} title={`${EDIT_LABEL[k][0].toUpperCase()}${EDIT_LABEL[k].slice(1)}${by ? `: set by ${who(by.name)}` : ''}`}>
                                        <B size={10} strokeWidth={2.25} aria-hidden />
                                      </span>
                                    );
                                  })}
                                </span>
                              );
                            })()}
                              </span>
                            )
                          )}
                          {!holdsText(track.kind) && widthPx >= DUR_MIN_PX && <span className="dur">{framesToSeconds(len, fps).toFixed(1)}s</span>}
                          {problem && widthPx >= LABEL_MIN_PX && (
                            <span className="clip-problem">
                              <ProblemLabel problem={problem} />
                            </span>
                          )}
                          {agent && widthPx >= AGENT_CHIP_MIN_PX && <AgentChip author={clip.editedBy} className="agent-tag" />}
                          {isDrag && drag!.mode === 'slip' && (
                            <span className="slip-tag mono" data-testid="slip-readout">
                              {TIMELINE.shiftFootage(drag!.delta, formatTimecode(s.in, fps))}
                            </span>
                          )}
                          {track.kind === 'audio' && media && waves.get(media.path) && !clip.hold && (
                            <ClipWaveform wave={waves.get(media.path)!} clipIn={s.in} clipOut={s.out} fps={fps} width={widthPx} reverse={Boolean(clip.reverse)} gain={clip.muted ? 0 : clip.volume ?? 1} />
                          )}
                          {track.kind === 'video' && media && media.kind !== 'audio' && !problem && !placeholder && (() => {
                            // Pictures across the clip, and its sound in a band under them (like other editors).
                            const sound = media.kind === 'video' && media.probe.hasAudio && !clip.audioDetached && !clip.hold && !clip.reverse;
                            const picH = Math.max(8, trackH(track) - 8 - (sound ? WAVE_BAND_PX : 0));
                            const aspect = media.probe.width && media.probe.height ? media.probe.width / media.probe.height : 16 / 9;
                            const tileW = Math.max(12, Math.round(picH * aspect));
                            const strip = stripFor(media.path);
                            const tiles = strip
                              ? filmstripTiles(s, { zoom, fps, tileW, times: strip.times, visLeft: view.left - s.start * zoom - VIEW_MARGIN, visRight: view.left + view.width - s.start * zoom + VIEW_MARGIN })
                              : [];
                            const wave = sound ? waves.get(media.path) : undefined;
                            return (
                              <>
                                <div className={`filmstrip${strip ? '' : ' loading'}`} data-testid="filmstrip" data-tiles={tiles.length} data-interval={strip?.interval} style={{ bottom: sound ? WAVE_BAND_PX : 0 }} aria-hidden>
                                  {tiles.map((t) => (
                                    <img key={t.x} src={strip!.urls[t.frame]} alt="" draggable={false} style={{ left: t.x, width: tileW }} />
                                  ))}
                                </div>
                                {sound && (
                                  <div className={`sound-band${wave ? '' : ' loading'}`} style={{ height: WAVE_BAND_PX }} aria-hidden>
                                    {wave && <ClipWaveform wave={wave} clipIn={s.in} clipOut={s.out} fps={fps} width={widthPx} gain={clip.muted ? 0 : clip.volume ?? 1} band />}
                                  </div>
                                )}
                              </>
                            );
                          })()}
                          {media?.probe.hasAudio && !clip.audioDetached && (() => {
                            const fi = fadeDrag?.clipId === clip.id && fadeDrag.which === 'fadeIn' ? fadeDrag.value : clip.fadeIn ?? 0;
                            const fo = fadeDrag?.clipId === clip.id && fadeDrag.which === 'fadeOut' ? fadeDrag.value : clip.fadeOut ?? 0;
                            const showHandles = widthPx >= 48 && (selected.has(clip.id) || fi > 0 || fo > 0);
                            return (
                              <>
                                {fi > 0 && <div className="fade-ramp in" data-testid="fade-in-ramp" style={{ width: fi * zoom }} />}
                                {fo > 0 && <div className="fade-ramp out" data-testid="fade-out-ramp" style={{ width: fo * zoom }} />}
                                {showHandles && (
                                  <>
                                    <div
                                      className="fade-handle in"
                                      data-testid="fade-in-handle"
                                      title={`Fade in ${framesToSeconds(fi, fps).toFixed(1)} s`}
                                      style={{ left: Math.max(6, fi * zoom) - 5 }}
                                      onPointerDown={(e) => startFade(e, clip, 'fadeIn')}
                                    />
                                    <div
                                      className="fade-handle out"
                                      data-testid="fade-out-handle"
                                      title={`Fade out ${framesToSeconds(fo, fps).toFixed(1)} s`}
                                      style={{ right: Math.max(6, fo * zoom) - 5 }}
                                      onPointerDown={(e) => startFade(e, clip, 'fadeOut')}
                                    />
                                  </>
                                )}
                                {fadeDrag?.clipId === clip.id && (
                                  <span className="slip-tag mono" data-testid="fade-readout">
                                    {fadeDrag.which === 'fadeIn' ? 'Fade in' : 'Fade out'} {framesToSeconds(fadeDrag.value, fps).toFixed(2)} s
                                  </span>
                                )}
                              </>
                            );
                          })()}
                          {/* The marked part lit on a selected clip: the rest of it dims. */}
                          {selected.has(clip.id) && marked && marked.from < s.start + len && marked.to > s.start && (() => {
                            const a = Math.max(marked.from, s.start) - s.start;
                            const b = Math.min(marked.to, s.start + len) - s.start;
                            return (
                              <>
                                {a > 0 && <div className="part-dim" style={{ left: 0, width: a * zoom }} aria-hidden />}
                                {b < len && <div className="part-dim" style={{ left: b * zoom, right: 0 }} aria-hidden />}
                                <div className="part-lit" data-testid="part-lit" style={{ left: a * zoom, width: Math.max(2, (b - a) * zoom) }} aria-hidden />
                              </>
                            );
                          })()}
                          {/*
                            Edits on part of the clip: a slim strip at the top of the clip for each one (overlapping
                            edits stack in rows), with its icon and word; a faint tint over that part of the clip.
                            Click a strip (or Tab to it and press Enter) to edit it; drag its ends when it is open;
                            the clip's body still selects and moves the clip.
                          */}
                          {(clip.rangeEdits ?? []).map((r) => {
                            const lay = partLayout.get(track.id)?.get(r.id);
                            const drag2 = partDrag?.id === r.id && partDrag.trackId === track.id ? partDrag : null;
                            let span = rangeSpan(s, r);
                            if (drag2) {
                              const a = Math.max(drag2.start, s.start);
                              const b = Math.min(drag2.end, s.start + len);
                              span = b > a ? { start: a, end: b } : null;
                            }
                            if (!span || !lay) return null;
                            const on = p.activePartId === r.id;
                            const Badge = PART_ICON[r.edit];
                            const agentBy = r.by.kind === 'agent';
                            const w = (span.end - span.start) * zoom;
                            const first = drag2 ? drag2.start : lay.start;
                            const last = drag2 ? drag2.end : lay.end;
                            // The tooltip and the accessible name say the same thing: this strip's own time.
                            const tip = PART.band(partWhat(r), shortRange(span.start, span.end, fps), r.by.name);
                            const left = (span.start - s.start) * zoom;
                            return [
                              <div key={`${r.id}-tint`} className={`part-tint${agentBy ? ' agent' : ''}${on ? ' on' : ''}`} style={{ left, width: Math.max(2, w) }} aria-hidden />,
                              <div
                                key={r.id}
                                role="button"
                                tabIndex={-1}
                                // One edit across a cut reads as one band: square, touching ends where it continues.
                                className={`part-band${agentBy ? ' agent' : ''}${on ? ' on' : ''}${span.start > first ? ' from-left' : ''}${span.end < last ? ' to-right' : ''}`}
                                data-testid="part-band"
                                data-part-id={r.id}
                                data-edit={r.edit}
                                data-by={r.by.name}
                                data-row={lay.row}
                                style={{ left, width: Math.max(3, w), top: STRIP_TOP + lay.row * STRIP_STEP }}
                                title={tip}
                                aria-label={tip}
                                onPointerDown={(e) => startDrag(e, clip, 'move', () => p.onSelectPart(r.id))}
                                onKeyDown={(e) => onPartKey(e, r)}
                              >
                                {/* The icon and word once per edit on a track: on its first piece (or the first piece in view). */}
                                {span.start === first && w >= 14 && <Badge size={10} strokeWidth={2.25} aria-hidden />}
                                {span.start === first && w >= 44 && <span className="part-word">{partWord(r)}</span>}
                                {on && span.start === first && <div className="part-handle l" data-testid="part-handle-start" title={PART.resizeEdge} onPointerDown={(e) => startPartResize(e, r.id, 'start', track.id, r)} />}
                                {on && span.end === last && <div className="part-handle r" data-testid="part-handle-end" title={PART.resizeEdge} onPointerDown={(e) => startPartResize(e, r.id, 'end', track.id, r)} />}
                              </div>,
                            ];
                          })}
                          {clip.audioKit && widthPx >= 6 && <AudioKitMarks clip={s} zoom={zoom} fps={fps} />}
                          {markerLane && <MarkerLane clip={s} zoom={zoom} fps={fps} playing={p.playing} blade={p.tool === 'blade'} dispatch={p.dispatch} onDrag={(e) => startDrag(e, clip, 'move')} />}
                          {clip.keyframes && media && widthPx >= 12 && (() => {
                            // Keyframe diamonds in two rows: the picture's over the pictures, the audio's on the audio band.
                            const soundBand = track.kind === 'video' && media.kind === 'video' && media.probe.hasAudio && !clip.audioDetached && !clip.hold && !clip.reverse;
                            const rows: { row: 'picture' | 'audio'; props: readonly KeyProp[]; bottom: number }[] = [
                              { row: 'picture', props: PICTURE_PROPS, bottom: soundBand ? WAVE_BAND_PX : 0 },
                              { row: 'audio', props: ['volume'], bottom: 0 },
                            ];
                            return rows.map((r) => (
                              <KeyLane
                                key={r.row}
                                clip={s}
                                props={r.props}
                                row={r.row}
                                zoom={zoom}
                                fps={fps}
                                bottom={r.bottom}
                                selected={new Set(keySel?.clipId === clip.id && keySel.row === r.row ? keySel.frames : [])}
                                only={keySel?.clipId === clip.id && keySel.row === r.row ? keySel.only : undefined}
                                onSelect={(frames, only) => setKeySel(frames.length ? { clipId: clip.id, row: r.row, frames, ...(only ? { only } : {}) } : null)}
                                onSeek={p.onSeek}
                                dispatch={p.dispatch}
                                snapping={p.snapping}
                                playhead={p.frame}
                                cuts={keyCuts}
                                snapPx={SNAP_PX}
                              />
                            ));
                          })()}
                          {handles && <div className="handle l" data-testid="trim-start" onPointerDown={(e) => startDrag(e, clip, 'start')} />}
                          {handles && <div className="handle r" data-testid="trim-end" onPointerDown={(e) => startDrag(e, clip, 'end')} />}
                        </div>
                      );
                    })}
                  {/* Transitions: striped bars on clip edges (a crossfade reaches back over the clip before). */}
                  {doc.clips
                    .filter((c) => c.trackId === track.id && (c.transitionIn || c.transitionOut))
                    .flatMap((c) =>
                      (['in', 'out'] as const).flatMap((edge) => {
                        const t = edge === 'in' ? c.transitionIn : c.transitionOut;
                        if (!t) return [];
                        const length = transDrag?.clipId === c.id && transDrag.edge === edge ? transDrag.length : t.length;
                        const from = edge === 'in' ? (t.kind === 'crossfade' ? c.start - length : c.start) : clipEnd(c) - length;
                        return [
                          <div
                            key={`${c.id}-${edge}`}
                            className={`transition-bar ${t.kind === 'crossfade' ? 'cross' : 'black'} ${edge}`}
                            data-testid={`transition-${edge}`}
                            data-clip-id={c.id}
                            title={`${t.kind === 'crossfade' ? (t.effect ? TRANSITION_EFFECT_LABEL[t.effect] : 'Crossfade') : edge === 'in' ? 'Fade from black' : 'Fade to black'}: ${framesToSeconds(length, fps).toFixed(2)} s`}
                            style={{ left: from * zoom, width: Math.max(4, length * zoom) }}
                          >
                            <div
                              className={`transition-handle ${edge === 'out' || t.kind === 'crossfade' ? 'start' : 'end'}`}
                              data-testid={`transition-${edge}-handle`}
                              onPointerDown={(e) => startTransitionDrag(e, c, edge)}
                            />
                          </div>,
                        ];
                      }),
                    )}
                  {/* The range being commented on, over its clip. */}
                  {range?.target && hostTrack(range.target.note) === track.id && (
                    <div className="range-band" data-testid="range-band" style={{ left: range.from * zoom, width: Math.max(2, (range.to - range.from) * zoom) }} />
                  )}
                  {/* The ghost pin of the comment being written: dashed, at the playhead, on its clip. */}
                  {composer && !composer.range && doc.clips.find((c) => c.id === composer.clipId)?.trackId === track.id && (
                    <div className="pin ghost" ref={ghostRef} style={{ left: composer.frame * zoom }} data-testid="comment-ghost">
                      <span className="pin-head" aria-hidden>
                        <MessageSquare size={9} strokeWidth={2.5} aria-hidden />
                      </span>
                    </div>
                  )}
                  {composer?.range && doc.clips.find((c) => c.id === composer.clipId)?.trackId === track.id && (
                    <div className="range-band" data-testid="range-band" style={{ left: composer.range.from * zoom, width: Math.max(2, (composer.range.to - composer.range.from) * zoom) }} />
                  )}
                  {/* "Add a transition here": a round button on each cut between two touching picture clips. */}
                  {track.kind === 'video' &&
                    !drag &&
                    doc.clips
                      .filter((c) => c.trackId === track.id && atCuts.has(c.id) && drawn(c))
                      .map((c) => (
                        <button
                          key={`cut-${c.id}`}
                          type="button"
                          className={`cut-btn${c.transitionIn?.kind === 'crossfade' ? ' has' : ''}`}
                          // Below any part-edit strips at this cut, so a click on a strip never adds a crossfade.
                          style={{ left: c.start * zoom, ...(cutStrips(c) ? { top: 4 + STRIP_TOP + cutStrips(c) * STRIP_STEP } : {}) }}
                          title="Add a transition here"
                          aria-label={`Add a transition at ${formatTimecode(c.start, fps)}`}
                          data-testid="cut-transition"
                          data-clip-id={c.id}
                          tabIndex={-1}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            p.onTransitionAt(c.id);
                          }}
                        >
                          <Blend size={11} strokeWidth={2} aria-hidden />
                        </button>
                      ))}
                  {/* Comment pins sit in the lane (not inside the clip) so they can rise above its top edge. */}
                  {doc.clips
                    .filter((c) => shown(c).trackId === track.id && drawn(shown(c)))
                    .flatMap((clip) => {
                      const s = shown(clip);
                      return (comments.get(clip.id) ?? [])
                        .filter((c) => c.at >= s.in && c.at < s.out)
                        .map((c) => {
                          const left = toTimelineTime(s, c.at) * zoom;
                          const rangeW =
                            c.end !== undefined ? Math.max(4, (Math.abs(toTimelineTime(s, Math.min(c.end, s.out) - 1) - toTimelineTime(s, c.at)) + 1) * zoom) : 0;
                          return commentPin(c, left, rangeW);
                        });
                    })}
                  {spanPins.filter((x) => x.trackId === track.id && x.end * zoom >= view.left - VIEW_MARGIN && x.start * zoom <= view.left + view.width + VIEW_MARGIN).map((x) => commentPin(x.c, x.start * zoom, Math.max(4, (x.end - x.start) * zoom)))}
                </div>
              </div>
            );
          })}

          <div className="addrow">
            <Button
              icon={Plus}
              size="sm"
              testId="add-track"
              label="Add a track"
              ariaExpanded={Boolean(addMenu.anchor)}
              onClick={(e) => addMenu.open(e.currentTarget)}
            >
              Add track <ChevronDown size={12} strokeWidth={2} aria-hidden />
            </Button>
          </div>

          {doc.clips.length === 0 && doc.tracks.length > 0 && (
            <div className="tl-empty" style={{ left: HEAD_W, top: RULER_H, height: tracksH, width: visibleW - 8 }}>
              <span>Drag a clip here, or double-click one in Media</span>
            </div>
          )}

          {marquee && gridRef.current && (() => {
            const g = gridRef.current.getBoundingClientRect();
            return (
              <div
                className="marquee"
                data-testid="marquee"
                style={{
                  left: Math.min(marquee.x0, marquee.x1) - g.left,
                  top: Math.min(marquee.y0, marquee.y1) - g.top,
                  width: Math.abs(marquee.x1 - marquee.x0),
                  height: Math.abs(marquee.y1 - marquee.y0),
                }}
              />
            );
          })()}
          <div
            className={`playhead${(drag?.snapAt ?? dropAt?.snapAt ?? null) === p.frame ? ' snapped' : ''}${scrubbing ? ' scrubbing' : ''}`}
            data-scrubbing={scrubbing ? 'true' : undefined}
            data-snapped={(drag?.snapAt ?? dropAt?.snapAt ?? null) === p.frame ? 'true' : undefined}
            // Its place (a transform) and whether it shows are set outside React (placePlayhead), so it moves every frame without re-rendering the timeline.
            style={{ left: HEAD_W, height: RULER_H + tracksH }}
            ref={playheadRef}
            data-testid="playhead"
          >
            {/* The head and its handle stay on the ruler (sticky, like the ruler row) when the tracks scroll down; the line still runs down every track. */}
            <div className="playhead-top" style={{ height: RULER_H }}>
              <PlayheadHead />
              {/* The playhead's handle on the ruler takes the pointer: a drag on it scrubs. */}
              <div className="playhead-grab head" data-testid="playhead-handle" title={TIMELINE.playheadTip} style={{ height: RULER_H }} onPointerDown={startScrub} />
            </div>
            {/* Where the line can be grabbed (see nearPlayheadLine): this strip takes no press itself, so the small controls under the playhead keep theirs. */}
            <div className="playhead-grab line" data-testid="playhead-line" aria-hidden style={{ top: RULER_H }} />
          </div>
          {(() => {
            const at = drag?.snapAt ?? dropAt?.snapAt ?? null;
            // A snap to the playhead lights the playhead up instead (see .playhead.snapped).
            return at !== null && at !== p.frame ? <div className="snap-line" data-testid="snap-line" style={{ left: HEAD_W + at * zoom, height: RULER_H + tracksH }} /> : null;
          })()}
        </div>
      </div>
      {/* The toast tray floats over the bottom right of the pane; the lanes get as much room
          below them, so every track can still be scrolled clear of it. */}
      <div className="tl-footer" ref={footerRef}>
        {p.footer}
      </div>

      {addMenu.anchor && (
        <Menu
          label="Add track"
          anchor={addMenu.anchor}
          onClose={addMenu.close}
          items={(['video', 'audio', 'text', 'captions'] as TrackKind[]).map((kind) => ({
            label: `${KIND_LABEL[kind]} track`,
            icon: KIND_ICON[kind],
            testId: `add-track-${kind}`,
            onSelect: () => p.onAddTrack(kind),
          }))}
        />
      )}
      {trackMenu && menuTrack && (
        <Menu
          label={`Track ${menuTrack.name}`}
          anchor={trackMenu.anchor}
          onClose={() => setTrackMenu(null)}
          items={[
            {
              label: TIMELINE.selectAllOnTrack,
              icon: SquareDashedMousePointer,
              testId: 'track-select-all',
              disabled: !doc.clips.some((c) => c.trackId === menuTrack.id),
              onSelect: () => p.onSelectClips(doc.clips.filter((c) => c.trackId === menuTrack.id).map((c) => c.id)),
            },
            {
              label: TIMELINE.closeAllGaps,
              icon: FoldHorizontal,
              testId: 'track-close-gaps',
              disabled: !doc.clips.some((c) => c.trackId === menuTrack.id),
              onSelect: () => p.dispatch({ type: 'closeGaps', trackId: menuTrack.id }),
            },
            // A caption typed by hand stays here (the clip bar's button is Auto captions now).
            ...(menuTrack.kind === 'captions' && p.onAddCaption ? [{ label: AUTO.addCaption, icon: Captions, testId: 'track-add-caption', onSelect: () => p.onAddCaption!(menuTrack.id) }] : []),
            { label: 'Rename', icon: Pencil, testId: 'track-rename', onSelect: () => setRenaming(menuTrack.id) },
            {
              label: 'Move up',
              icon: ArrowUp,
              testId: 'track-up',
              disabled: menuIndex <= 0,
              onSelect: () => p.dispatch({ type: 'moveTrack', trackId: menuTrack.id, toIndex: menuIndex - 1 }),
            },
            {
              label: 'Move down',
              icon: ArrowDown,
              testId: 'track-down',
              disabled: menuIndex >= doc.tracks.length - 1,
              onSelect: () => p.dispatch({ type: 'moveTrack', trackId: menuTrack.id, toIndex: menuIndex + 1 }),
            },
            {
              label: 'Delete track',
              icon: Trash2,
              danger: true,
              testId: 'track-delete',
              onSelect: () => p.dispatch({ type: 'removeTrack', trackId: menuTrack.id }),
            },
          ]}
        />
      )}
      {clipMenu && menuClip && (
        <Menu label="Clip actions" anchor={clipMenu.anchor} onClose={() => setClipMenu(null)} items={clipMenuItems(menuClip, clipMenu.frame)} />
      )}
      {range?.target && (
        <RangeCommentBox
          clipName={noteClipName(doc, clipById.get(range.target.note.clipId))}
          span={range.target.note.endClipId !== undefined || range.target.note.clipId === '' ? spanWhere(doc, range.target.note, range.from, range.to, fps) : null}
          from={range.from}
          to={range.to}
          fps={fps}
          anchor={range.target.anchor}
          onClose={() => setRange(null)}
          onSubmit={(text, kind) => {
            const n = range.target!.note;
            if (p.onAddRangeComment(n.clipId, n.at, n.end, text, n.endClipId, kind)) setRange(null);
          }}
        />
      )}
      {composer && ghostRect && (() => {
        const target = doc.clips.find((c) => c.id === composer.clipId);
        if (!target) return null;
        const candidates = composer.range ? [target] : clipsUnder(composer.frame);
        return (
          <CommentComposer
            key={composer.frame}
            doc={doc}
            target={target}
            candidates={candidates}
            frame={composer.frame}
            range={composer.range}
            fps={fps}
            anchor={ghostRect}
            initialText={composerDraft.current?.frame === composer.frame ? composerDraft.current.text : ''}
            initialKind={composerDraft.current?.frame === composer.frame ? composerDraft.current.kind : 'comment'}
            onTarget={(id) => setComposer({ ...composer, clipId: id })}
            onClose={closeComposer}
            onSubmit={(text, kind) => {
              const r = composer.range;
              const ok = r ? p.onAddRangeComment(r.note.clipId, r.note.at, r.note.end, text, r.note.endClipId, kind) : p.onAddRangeComment(target.id, toClipTime(target, composer.frame), undefined, text, undefined, kind);
              if (ok) {
                composerDraft.current = null;
                setComposer(null);
              }
            }}
          />
        );
      })()}
      {openComment && openCommentData && (
        <CommentCard
          comment={openCommentData}
          where={spansClips(openCommentData) ? NOTE_RANGE.clips(noteClipName(doc, clipById.get(openCommentData.clipId)), noteClipName(doc, openCommentData.endClipId ? clipById.get(openCommentData.endClipId) : undefined)) : undefined}
          fps={fps}
          span={commentSpan(openCommentData) ?? { start: 0, end: null }}
          anchor={openComment.anchor}
          onClose={() => setOpenComment(null)}
          onResolve={() => {
            setOpenComment(null);
            p.onResolveComment(openCommentData.id);
          }}
          onDelete={() => {
            setOpenComment(null);
            p.onDeleteComment(openCommentData.id);
          }}
        />
      )}
    </section>
  );
}

/** "00:00:01:10 → 00:00:03:00" for a range, or just the start time for a point. */
export function spanLabel(span: { start: number; end: number | null }, fps: number): string {
  return span.end !== null ? `${formatTimecode(span.start, fps)} → ${formatTimecode(span.end, fps)}` : formatTimecode(span.start, fps);
}

/** Popover placement under (or above) an anchor, kept inside the window. */
function usePopoverPlacement(ref: React.RefObject<HTMLDivElement>, anchor: DOMRect, preferBelow: boolean) {
  const [pos, setPos] = useState({ left: anchor.left - 12, top: anchor.top - 8, below: preferBelow });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const h = el.offsetHeight;
    const fitsAbove = anchor.top - h - 10 >= 8;
    const fitsBelow = anchor.bottom + 10 + h <= window.innerHeight - 8;
    const below = preferBelow ? fitsBelow || !fitsAbove : !fitsAbove;
    const top = below ? anchor.bottom + 10 : anchor.top - h - 10;
    const left = Math.max(8, Math.min(anchor.left - 12, window.innerWidth - el.offsetWidth - 8));
    setPos({ left, top, below });
  }, [anchor, preferBelow, ref]);
  return pos;
}

type NoteKind = 'comment' | 'marker';

/** Comment or marker, in the box where you write one. Focus goes back to the text, so Enter posts. */
function NoteKindSwitch({ kind, onChange, input }: { kind: NoteKind; onChange(kind: NoteKind): void; input: React.RefObject<HTMLTextAreaElement> }) {
  return (
    <Segmented
      label={MARKERS.kind}
      value={kind}
      options={[
        { value: 'comment', label: MARKERS.kindComment, title: MARKERS.kindCommentHint, testId: 'note-kind-comment' },
        { value: 'marker', label: MARKERS.kindMarker, title: MARKERS.kindMarkerHint, testId: 'note-kind-marker' },
      ]}
      onChange={(k) => {
        onChange(k);
        input.current?.focus();
      }}
    />
  );
}

/** The box that opens after picking a range: write the comment, Enter to post, Escape to drop it. */
function RangeCommentBox({
  clipName,
  span,
  from,
  to,
  fps,
  anchor,
  onClose,
  onSubmit,
}: {
  clipName: string;
  /** A range across clips: "A 00:00:07:10 → B 00:00:10:10". */
  span: string | null;
  from: number;
  to: number;
  fps: number;
  anchor: DOMRect;
  onClose(): void;
  onSubmit(text: string, kind: NoteKind): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<NoteKind>('comment');
  const pos = usePopoverPlacement(ref, anchor, false);
  // The field grows with its text (up to four lines, then it scrolls); above the range, the box's
  // bottom stays put so it grows upward and never jumps off the ruler.
  useAutoGrow(input, text);
  useDismiss(ref, onClose, { outsideClick: true });
  const caretLeft = Math.max(10, anchor.left + Math.min(anchor.width, 40) / 2 - pos.left - 5);
  const submit = () => {
    if (text.trim()) onSubmit(text.trim(), kind);
  };
  return createPortal(
    <div
      className={`popover comment-pop range-pop${pos.below ? ' below' : ''}`}
      ref={ref}
      role="dialog"
      aria-label="Comment on a range"
      style={{ left: pos.left, ...(pos.below ? { top: pos.top } : { bottom: window.innerHeight - anchor.top + 10 }), ['--caret-left' as string]: `${caretLeft}px` }}
      data-testid="range-comment-box"
    >
      <div className="pc-top">
        {kind === 'marker' ? <Bookmark size={14} strokeWidth={1.75} className="range-icon" aria-hidden /> : <MessageSquareDashed size={14} strokeWidth={1.75} className="range-icon" aria-hidden />}
        <span className="ellipsis grow">{kind === 'marker' ? MARKERS.on(clipName) : `Comment on ${clipName}`}</span>
      </div>
      <div className="pc-range mono" data-testid="range-comment-label">
        {spanLabel({ start: from, end: to }, fps)}
      </div>
      {span && (
        <div className="pc-note fg3 ellipsis" data-testid="range-comment-span">
          {span}
        </div>
      )}
      <textarea
        ref={input}
        className="input text-input"
        rows={1}
        autoFocus
        placeholder={kind === 'marker' ? MARKERS.nameField : 'Comment on this range'}
        aria-label={NOTE_EDIT.field(kind === 'marker')}
        data-testid="range-comment-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="pc-foot">
        <NoteKindSwitch kind={kind} onChange={setKind} input={input} />
        <span className="grow" />
        <Button size="sm" variant="secondary" onClick={onClose} testId="range-comment-cancel">
          Cancel
        </Button>
        <Button size="sm" variant="primary" icon={kind === 'marker' ? Bookmark : MessageSquarePlus} onClick={submit} disabled={!text.trim()} testId="range-comment-submit">
          {kind === 'marker' ? MARKERS.addNamed : 'Comment'}
        </Button>
      </div>
    </div>,
    document.body,
  );
}

/** The card that opens from a comment pin, anchored above it with a caret. */
function CommentCard({
  comment,
  where,
  span,
  fps,
  anchor,
  onClose,
  onResolve,
  onDelete,
}: {
  comment: Comment;
  /** A range across clips: "start clip → end clip". */
  where?: string;
  span: { start: number; end: number | null };
  fps: number;
  anchor: DOMRect;
  onClose(): void;
  onResolve(): void;
  onDelete(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pos = usePopoverPlacement(ref, anchor, false);
  useDismiss(ref, onClose, { outsideClick: true });
  const caretLeft = Math.max(10, anchor.left + anchor.width / 2 - pos.left - 5);
  return createPortal(
    <div
      className={`popover comment-pop${pos.below ? ' below' : ''}`}
      ref={ref}
      role="dialog"
      aria-label="Comment"
      style={{ left: pos.left, top: pos.top, ['--caret-left' as string]: `${caretLeft}px` }}
      data-testid="comment-popover"
    >
      <div className="pc-top">
        <Avatar author={comment.author} kind="note" />
        <Who author={comment.author} />
        {span.end === null && (
          <span className="mono fg3" data-testid="comment-popover-time">
            {spanLabel(span, fps)}
          </span>
        )}
        <span className="grow" />
        <Button icon={X} size="sm" label="Close" shortcut="Esc" onClick={onClose} />
      </div>
      {span.end !== null && (
        <div className="pc-range mono" data-testid="comment-popover-time">
          {spanLabel(span, fps)}
        </div>
      )}
      {where && (
        <div className="pc-note fg3 ellipsis" data-testid="comment-popover-span">
          {where}
        </div>
      )}
      {(comment.loose || comment.reordered) && (
        <div className="pc-note fg3" data-testid="note-span-note">
          {comment.reordered ? NOTE_RANGE.reordered : NOTE_RANGE.loose}
        </div>
      )}
      <div className="pc-text" data-testid="comment-popover-text">
        {comment.text}
        {comment.editedAt && (
          <span className="cc-edited fg3" data-testid="note-edited" title={NOTE_EDIT.editedTitle(comment.editedAt)}>
            {NOTE_EDIT.edited(ago(comment.editedAt))}
          </span>
        )}
      </div>
      <div className="pc-foot">
        <Button icon={Check} size="sm" onClick={onResolve} testId="popover-resolve">
          Resolve
        </Button>
        <Button icon={Trash2} size="sm" variant="danger" onClick={onDelete} testId="popover-delete">
          Delete
        </Button>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The inline comment composer: one header line (comment icon, the
 * target clip as a chip with a menu of every clip under the playhead, the timecode)
 * and a text field with the Comment button beside it; the field grows upward.
 * Enter posts, Shift+Enter adds a line, Tab moves to the next clip down, Escape closes.
 */
function CommentComposer({
  doc,
  target,
  candidates,
  frame,
  range,
  fps,
  anchor,
  initialText,
  initialKind,
  onTarget,
  onClose,
  onSubmit,
}: {
  doc: Doc;
  target: Clip;
  candidates: Clip[];
  frame: number;
  range: ComposerState['range'];
  fps: number;
  anchor: DOMRect;
  initialText: string;
  initialKind: NoteKind;
  onTarget(id: string): void;
  onClose(text: string, kind: NoteKind): void;
  onSubmit(text: string, kind: NoteKind): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(initialText);
  const [kind, setKind] = useState<NoteKind>(initialKind);
  const textRef = useRef(text);
  textRef.current = text;
  const kindRef = useRef(kind);
  kindRef.current = kind;
  const chipMenu = useMenu();
  useDismiss(ref, () => onClose(textRef.current, kindRef.current), { outsideClick: false });
  // A click outside closes it (the draft is kept), but not one in its own target menu.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!ref.current?.contains(t) && !t?.closest?.('.menu')) closeRef.current(textRef.current, kindRef.current);
    };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, []);
  const nameOf = (c: Clip) => noteClipName(doc, c);
  // Above the anchor with a caret pointing at it; the bottom stays put, so the field grows upward.
  const [w, setW] = useState(300);
  useLayoutEffect(() => {
    if (ref.current) setW(ref.current.offsetWidth);
  }, []);
  const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - 28, window.innerWidth - w - 8));
  const below = anchor.top < 160;
  const caretLeft = Math.max(10, anchor.left + Math.min(anchor.width, 40) / 2 - left - 5);
  useEffect(() => {
    input.current?.focus();
    const el = input.current;
    if (el) el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // The field grows with what you write (up to four lines, then it scrolls); it shrinks back as text
  // is deleted. The composer's edge on the ruler's side stays put, so it never jumps.
  useAutoGrow(input, text);
  const submit = () => {
    if (text.trim()) onSubmit(text.trim(), kind);
  };
  const KindIcon = target.mediaId ? (doc.media.find((m) => m.id === target.mediaId)?.kind === 'audio' ? AudioLines : Film) : Captions;
  return createPortal(
    <div
      className={`popover comment-pop comment-composer${below ? ' below' : ''}`}
      ref={ref}
      role="dialog"
      aria-label={range ? 'Comment on a range' : 'Comment at the playhead'}
      style={{ left, ...(below ? { top: anchor.bottom + 10 } : { bottom: window.innerHeight - anchor.top + 10 }), ['--caret-left' as string]: `${caretLeft}px` }}
      data-testid="comment-composer"
      data-mode={range ? 'range' : 'point'}
      onKeyDown={(e) => {
        // Tab stays in the composer (target, text, the switch, Comment), never jumping to the titlebar.
        // (With several clips Tab in the text picks the next clip: Shift+Tab goes to the switch.)
        if (e.key !== 'Tab' || e.defaultPrevented) return;
        const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), textarea') ?? []);
        if (items.length === 0) return;
        const i = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      }}
    >
      <div className="pc-top">
        {kind === 'marker' ? <Bookmark size={14} strokeWidth={1.75} className="comment-icon" aria-hidden /> : range ? <MessageSquareDashed size={14} strokeWidth={1.75} className="range-icon" aria-hidden /> : <MessageSquare size={14} strokeWidth={1.75} className="comment-icon" aria-hidden />}
        <button
          type="button"
          className="target-chip"
          data-testid="composer-target"
          aria-haspopup="menu"
          disabled={candidates.length < 2}
          title={candidates.length > 1 ? 'Comment on another clip here (Tab)' : undefined}
          onClick={(e) => chipMenu.open(e.currentTarget)}
        >
          <KindIcon size={12} strokeWidth={2} aria-hidden />
          <span className="ellipsis">{nameOf(target)}</span>
          {candidates.length > 1 && <ChevronDown size={12} strokeWidth={2} aria-hidden />}
        </button>
        <span className="grow" />
        <span className="mono fg3" data-testid="composer-time">
          {range ? spanLabel({ start: range.from, end: range.to }, fps) : formatTimecode(frame, fps)}
        </span>
      </div>
      {/* (No "Comment on the point instead": you chose the range.) A range
          across clips shows both clips; each end moves with its own clip. */}
      {range && (range.note.endClipId !== undefined || range.note.clipId === '') && (
        <div className="pc-note fg3 ellipsis" data-testid="composer-span">
          {spanWhere(doc, range.note, range.from, range.to, fps)}
        </div>
      )}
      <div className="cc-row">
        <textarea
          ref={input}
          className="input text-input"
          rows={1}
          placeholder={kind === 'marker' ? MARKERS.nameField : range ? 'Comment on this range' : 'Comment at the playhead'}
          aria-label={NOTE_EDIT.field(kind === 'marker')}
          data-testid="composer-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            } else if (e.key === 'Tab' && !e.shiftKey && candidates.length > 1) {
              // Tab: the next clip down under the playhead.
              e.preventDefault();
              const i = candidates.findIndex((c) => c.id === target.id);
              onTarget(candidates[(i + 1) % candidates.length].id);
            }
          }}
        />
      </div>
      <div className="pc-foot">
        <NoteKindSwitch kind={kind} onChange={setKind} input={input} />
        <span className="grow" />
        <Button size="sm" variant="primary" onClick={submit} disabled={!text.trim()} testId="composer-submit" label={kind === 'marker' ? MARKERS.addNamed : 'Post the comment'} shortcut="Enter">
          {kind === 'marker' ? MARKERS.addNamed : 'Comment'}
        </Button>
      </div>
      {chipMenu.anchor && (
        <Menu
          label="Comment on"
          anchor={chipMenu.anchor}
          onClose={chipMenu.close}
          items={candidates.map((c) => ({ label: nameOf(c), icon: c.id === target.id ? Check : undefined, testId: 'composer-target-option', onSelect: () => onTarget(c.id) }))}
        />
      )}
    </div>,
    document.body,
  );
}
