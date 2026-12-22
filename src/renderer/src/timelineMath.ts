import { clipEnd, clipLength, clipSpeed, playedFrames, holdsText, mediaFrames, newId, nextTrackName, type Clip, type CommandBody, type Doc, type MediaItem, type Track, type TrackKind } from '../../core';

/** Layout metrics, matching the tokens in styles/tokens.css (checked by a unit test). */
export const HEAD_W = 156;
export const RULER_H = 24;
export const TRACK_H: Record<TrackKind, number> = { video: 56, audio: 44, captions: 32, text: 32 };
/** Smallest and largest height a track can be dragged to. */
export const TRACK_H_MIN: Record<TrackKind, number> = { video: 40, audio: 32, captions: 26, text: 26 };
export const TRACK_H_MAX = 180;

/** Pixels per frame. Small enough to fit hours of footage in view. */
export const MIN_ZOOM = 0.002;
export const MAX_ZOOM = 40;
export const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number.isFinite(z) && z > 0 ? z : 1));

/** What a wheel event does on the timeline. */
export type WheelAction = { kind: 'zoom'; factor: number } | { kind: 'pan'; dx: number } | { kind: 'native' };

/**
 * Mouse and trackpad on the timeline:
 * - Shift+scroll zooms around the pointer (a mouse wheel with Shift may arrive sideways, as
 *   deltaX, on some systems, so the larger delta counts); Cmd/Ctrl+scroll and a trackpad pinch
 *   (which arrives with ctrlKey) zoom too. Scrolling down or towards you zooms out.
 * - Option/Alt+scroll moves along the timeline (pans sideways).
 * - Plain scrolling is left to the browser: up and down through the tracks, and a trackpad's
 *   sideways swipe (deltaX) moves along the timeline.
 * Deltas in lines or pages are turned into pixels first. One step never zooms by more than 1.65x.
 */
export function wheelAction(e: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>, pageHeight: number): WheelAction {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(1, pageHeight) : 1;
  const dx = e.deltaX * unit;
  const dy = e.deltaY * unit;
  const main = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
  if (e.shiftKey || e.ctrlKey || e.metaKey) {
    if (main === 0) return { kind: 'native' };
    return { kind: 'zoom', factor: Math.exp(-Math.max(-100, Math.min(100, main)) * 0.005) };
  }
  if (e.altKey) return main === 0 ? { kind: 'native' } : { kind: 'pan', dx: main };
  return { kind: 'native' };
}

/** Space after the last clip, as a share of the visible lane width. */
export const TAIL_SHARE = 0.3;
/** Length that Fit shows when the timeline is empty. */
export const EMPTY_FIT_SECONDS = 30;
/** Snapping reaches this many pixels. */
export const SNAP_PX = 8;
/** Dropping a moved clip this close to where it started puts it back exactly. */
export const HOME_PX = 14;

/** End of the last clip, in frames (0 when empty). */
export function contentEnd(doc: Doc): number {
  return doc.clips.reduce((end, c) => Math.max(end, clipEnd(c)), 0);
}

/**
 * Width of the lanes. Content that fits in the view gives exactly the view (no
 * scrolling, so Fit never leaves a scrollbar). Longer content gets a tail of
 * about a third of the view after it, and no more: no endless empty scrolling.
 */
export function laneWidth(endFrame: number, zoom: number, visibleW: number): number {
  const vis = Math.max(0, visibleW);
  const content = Math.ceil(Math.max(0, endFrame) * zoom);
  if (content <= vis) return vis;
  return Math.ceil(content + vis * TAIL_SHARE);
}

/** Zoom that fits 0 to the content end (or a default length when empty) in the visible lane width. */
export function fitZoom(endFrame: number, visibleW: number, fps: number): number {
  const target = endFrame > 0 ? endFrame : Math.round(EMPTY_FIT_SECONDS * (fps > 0 ? fps : 30));
  const usable = Math.max(40, visibleW - 16); // a little air after the last clip
  return clampZoom(usable / target);
}

/** Nearest target within `threshold` frames of `value`, if any. */
export function nearestSnap(value: number, targets: readonly number[], threshold: number): number | null {
  let best: number | null = null;
  let dist = threshold;
  for (const t of targets) {
    const d = Math.abs(value - t);
    if (d < dist) {
      dist = d;
      best = t;
    }
  }
  return best;
}

/** Snap targets for a timeline: 0, the playhead, and every clip's start and end (except `ignoreId`). */
export function snapTargets(doc: Doc, playhead: number, ignoreId?: string): number[] {
  const out = [0, playhead];
  for (const c of doc.clips) if (c.id !== ignoreId) out.push(c.start, clipEnd(c));
  return out;
}

/**
 * Where a clip of `length` frames lands when dropped at `frame`: snapped by its
 * start or its end to a target, and to 0 on an empty track. Returns the start
 * and the frame of the snap line (null when it did not snap).
 */
export function snapStart(
  frame: number,
  length: number,
  targets: readonly number[],
  thresholdFrames: number,
  trackEmpty: boolean,
): { start: number; snapAt: number | null } {
  const free = Math.max(0, Math.round(frame));
  if (trackEmpty) return { start: 0, snapAt: 0 };
  const byStart = nearestSnap(free, targets, thresholdFrames);
  const byEnd = nearestSnap(free + length, targets.filter((t) => t - length >= 0), thresholdFrames);
  const dStart = byStart === null ? Infinity : Math.abs(free - byStart);
  const dEnd = byEnd === null ? Infinity : Math.abs(free + length - byEnd);
  if (dStart === Infinity && dEnd === Infinity) return { start: free, snapAt: null };
  return dStart <= dEnd ? { start: byStart!, snapAt: byStart! } : { start: byEnd! - length, snapAt: byEnd! };
}

/** Track kinds a media item may be dropped on: video only on video tracks, audio only on audio tracks. */
export function acceptsMedia(track: Track, kind: MediaItem['kind']): boolean {
  return kind === 'audio' ? track.kind === 'audio' : track.kind === 'video';
}

/** Length a media item gets when added to the timeline: its whole length, or 5 seconds for a still image. */
export function defaultLength(media: Pick<MediaItem, 'kind' | 'probe'>, fps: number): number {
  return media.kind === 'image' ? Math.round(5 * fps) : mediaFrames(media.probe.durationSec, fps);
}

/** The topmost clip under a timeline frame (tracks are listed top first). */
export function clipAt(doc: Doc, frame: number): Clip | undefined {
  for (const track of doc.tracks) {
    const clip = doc.clips.find((c) => c.trackId === track.id && frame >= c.start && frame < clipEnd(c));
    if (clip) return clip;
  }
  return undefined;
}

/**
 * Where a new track of this kind goes: under the last track of the same kind,
 * otherwise captions at the top, text right under the captions, video above the
 * first audio track, audio at the bottom. (Higher tracks draw in front.)
 */
export function insertIndexFor(tracks: readonly Track[], kind: TrackKind): number {
  for (let i = tracks.length - 1; i >= 0; i -= 1) if (tracks[i].kind === kind) return i + 1;
  if (kind === 'captions') return 0;
  if (kind === 'text') {
    let i = 0;
    while (i < tracks.length && tracks[i].kind === 'captions') i += 1;
    return i;
  }
  if (kind === 'video') {
    const firstAudio = tracks.findIndex((t) => t.kind === 'audio');
    return firstAudio === -1 ? tracks.length : firstAudio;
  }
  return tracks.length;
}

/**
 * Commands that put freshly imported media on an empty timeline, in import
 * order from frame 0: videos one after another on the first video track, audio
 * on the first audio track (made if missing). Nothing when the timeline has clips.
 */
export function placeOnEmptyTimeline(doc: Doc, media: readonly MediaItem[], lengthOf: (m: MediaItem) => number): CommandBody[] {
  if (doc.clips.length > 0 || media.length === 0) return [];
  const commands: CommandBody[] = [];
  const tracks = [...doc.tracks];
  const next: Partial<Record<'video' | 'audio', { track: Track; at: number }>> = {};
  for (const m of media) {
    const kind: 'video' | 'audio' = m.kind === 'audio' ? 'audio' : 'video';
    let slot = next[kind];
    if (!slot) {
      let track = tracks.find((t) => t.kind === kind);
      if (!track) {
        track = { id: newId('track'), name: nextTrackName(tracks, kind), kind, autoName: true };
        const index = insertIndexFor(tracks, kind);
        commands.push({ type: 'addTrack', track, index });
        tracks.splice(index, 0, track);
      }
      slot = next[kind] = { track, at: 0 };
    }
    const length = lengthOf(m);
    if (length <= 0) continue;
    // Imported footage takes a template's house styles.
    commands.push({ type: 'addClip', clip: { id: newId('clip'), trackId: slot.track.id, mediaId: m.id, start: slot.at, in: 0, out: length }, house: true });
    slot.at += length;
  }
  return commands;
}

/**
 * Where a group of clips can go: the given offset if every clip fits on its
 * track there, otherwise the smallest later offset where they all fit (trying
 * the ends of the clips already on those tracks). Clips keep their spacing.
 */
export function freeOffset(doc: Doc, clips: readonly Pick<Clip, 'trackId' | 'start' | 'in' | 'out' | 'length' | 'hold'>[], wanted: number): number {
  const fits = (offset: number) =>
    clips.every((c) => {
      const s = c.start + offset;
      const e = s + clipLength(c);
      return s >= 0 && !doc.clips.some((o) => o.trackId === c.trackId && s < clipEnd(o) && o.start < e);
    });
  if (fits(wanted)) return wanted;
  const candidates = new Set<number>();
  for (const c of clips) for (const o of doc.clips) if (o.trackId === c.trackId) candidates.add(clipEnd(o) - c.start);
  for (const off of [...candidates].filter((x) => x > wanted).sort((x, y) => x - y)) if (fits(off)) return off;
  // After everything on those tracks always fits.
  return Math.max(wanted, ...[...candidates]);
}

/**
 * Can this clip be dragged onto this track? Same rules as the core: text on
 * text tracks, pictures on video tracks, and sound on audio tracks. A clip on a
 * video track never goes onto an audio track (it would lose its picture; Detach
 * audio does that), so those tracks do not even light up while it is dragged.
 */
export function canGoOn(doc: Doc, clip: Clip, track: Track): boolean {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : null;
  if (holdsText(track.kind)) return !media;
  if (!media) return false;
  if (track.kind === 'video') return media.kind !== 'audio';
  if (doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'video') return false;
  return media.probe.hasAudio && media.kind !== 'image';
}


/**
 * Which filmstrip frame each tile of a clip shows: tiles are `tileW` px wide
 * from the clip's left edge; each shows the source picture at its centre
 * (speed, reverse and freeze frames included): the latest filmstrip frame at or
 * before that time, by the frames' real times (never a later picture). Only tiles inside
 * [visLeft, visRight) (px from the clip's left edge) are listed, so a long clip
 * never draws thousands of pictures.
 */
export function filmstripTiles(
  clip: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'reverse' | 'hold' | 'speed'> & Partial<Pick<Clip, 'curve'>>,
  o: { zoom: number; fps: number; tileW: number; times: readonly number[]; visLeft: number; visRight: number },
): { x: number; frame: number }[] {
  const out: { x: number; frame: number }[] = [];
  const width = clipLength(clip as Clip) * o.zoom;
  const first = Math.max(0, Math.floor(o.visLeft / o.tileW));
  const last = Math.min(Math.ceil(width / o.tileW), Math.ceil(o.visRight / o.tileW));
  const speed = clipSpeed(clip as Clip);
  for (let i = first; i < last; i += 1) {
    const x = i * o.tileW;
    const t = Math.min(width, x + o.tileW / 2) / o.zoom; // timeline frames into the clip
    // Along the clip's time map (a speed curve too).
    const d = clip.curve ? playedFrames(clip as Clip, t) : t * speed;
    let src = clip.hold ? clip.in : clip.reverse ? clip.out - d : clip.in + d;
    src = Math.max(clip.in, Math.min(clip.out - 1, src));
    out.push({ x, frame: frameAt(o.times, src / o.fps) });
  }
  return out;
}


/** Index of the latest frame whose time is at or before `seconds` (times ascending); 0 before the first. */
export function frameAt(times: readonly number[], seconds: number): number {
  let lo = 0;
  let hi = times.length - 1;
  if (hi < 0 || seconds < times[0]) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= seconds + 1e-6) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Following the playhead while it plays: where the view scrolls to, or null to
 * stay. `x` is the playhead in the lanes, `left` the view's scroll, `visible` its width. Playing
 * forwards, once the playhead is within 5% (at most 40 px) of the right edge, or left of the view,
 * the view pages so the playhead sits a tenth of the way in; backwards, the mirror.
 */
export function followScroll(x: number, left: number, visible: number, rate: number): number | null {
  if (!(visible > 0)) return null;
  const edge = Math.min(40, visible * 0.05);
  const out = rate >= 0 ? x > left + visible - edge || x < left : x < left + edge || x > left + visible;
  if (!out) return null;
  return Math.max(0, rate >= 0 ? x - visible * 0.1 : x - visible * 0.9);
}
