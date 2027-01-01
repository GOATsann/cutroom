import { CommandError, type CommandBody } from './commands';
import { TEXT_ANIM_LABEL, shapeSizeProblem, textClipLabel } from './textAnim';
import { TRANSITION_EFFECT_LABEL } from './transitionFx';
import { applySetClipAudioKit, applySetTrackDucking, audioKitForSeparatedAudio, describeAudioKit } from './audioKit';
import { applyEffectCommand, describeEffect } from './effects';
import { applyTemplateCommand, describeTemplateCommand, houseCommands } from './templates';
import { SLOT_SLOWEST, SLOT_TIMELAPSE, describeSlots, isSlot, isFreezeOf, isStillOf, type Slot, type SlotFill } from './slots';
import { TRANSFORM_LIMITS } from './frame';
import { ADJUST_LIMITS, FILTER_PRESETS, isNeutral } from './adjust';
import { defaultTransitionLength, tidyTransitions } from './transition';
import { cleanTextStyle } from './textStyle';
import { MAX_VOLUME, clipEnd, clipLength, clipSpeed, formatTimecode, framesToSeconds, mediaFrames, playedFrames, sourcePos, timelinePos, toClipTime, toTimelineTime, trimTiming } from './time';
import { AUDIO_MAX_SPEED, PREVIEW_COPY_SPEED, curveLength, curvePart, curveProblem, fitCurve, roundCurve, sameCurve, wholeCurve } from './speedCurve';
import { muteForSpeed, speedCurveLine, speedWillMute } from './speedRules';
import { PROJECT_SCHEMA, TRACK_KINDS, holdsText } from './types';
import { ProjectFileError, validateProjectFile } from './validate';
import { changeFrameRate, changeSize, fpsLabel } from './projectSettings';
import { platformNames } from './safeZones';
import { EDIT_LABEL, editValue, type EditKey } from './edits';
import { MAX_RANGE_EDITS, RANGE_LIMIT, fitRangeEdits, keepOwnRanges, keyPropsFor, rangeEditsById, rangeKindsFor, rangeSpan, shortRange, shortTime, sourceRangeFor, type RangeEdit, type RangeEditKind, type RangeValue } from './ranges';
import {
  CROP_PROPS,
  KEY_EDIT,
  KEY_PROPS,
  KEY_WORD,
  EASE_LABEL,
  keyFrame,
  LOOK_PROPS,
  MAX_KEYS_PER_CLIP,
  TRANSFORM_PROPS,
  adjustAt,
  baseOpacityAt,
  baseValue,
  cropAt,
  hasKeys,
  keyCount,
  keysOf,
  omitKeys,
  pickKeys,
  remapKeys,
  roundKey,
  shiftKeys,
  transformAt,
  type ClipKeyframes,
  type KeyProp,
} from './keyframes';
import { CAPTION_LIMITS, captionTokens, placeCaption, realignWords, tokensToText, type CaptionLink } from './captions';
import { ANIMATION_SPEED_REFUSAL, applySwapAnimation, describeSwapAnimation, isAnimationClip } from './animation';
import { isMarker } from './types';
import { clampSpanning, looseNote, notePlace, noteClipIds, renameNoteClip, spansClips, splitNote } from './notes';
import type {
  ArchiveReason,
  ArchivedComment,
  Author,
  Clip,
  Comment,
  Doc,
  MediaItem,
  Track,
} from './types';

export interface ApplyContext {
  commandId: string;
  author: Author;
  timestamp: string;
  /** Things the change did that the person should hear about (a crossfade made shorter or overlapped). */
  notes?: ApplyNote[];
}

/** A crossfade the core had to shorten (clips too short) or overlap (no spare footage). */
export interface CrossfadeNote {
  kind: 'crossfade';
  clipId: string;
  requested: number;
  length: number;
  overlap: number;
  /** The clip already had a crossfade (its length changed): "Crossfade updated". */
  updated?: boolean;
}

/** A delete left time empty on every track, and it closed: `gaps` spans, `frames` in all. */
export interface VoidNote {
  kind: 'void';
  frames: number;
  gaps: number;
}

export type ApplyNote = CrossfadeNote | VoidNote;

/**
 * What the History line adds for closed voids ("Closed an empty gap (1.5 s)", "Closed 2 empty gaps
 * (1.67 s)": the time taken out in all, never how far any one clip moved). Not a toast: people see
 * the clips move; agents read it in their change line.
 */
export function describeVoidNotes(notes: readonly ApplyNote[], fps: number): string | null {
  const voids = notes.filter((n): n is VoidNote => n.kind === 'void');
  const total = voids.reduce((s, n) => s + n.frames, 0);
  const gaps = voids.reduce((s, n) => s + n.gaps, 0);
  if (total <= 0 || gaps <= 0) return null;
  const secs = `${Number(framesToSeconds(total, fps).toFixed(2))} s`;
  return gaps === 1 ? `Closed an empty gap (${secs})` : `Closed ${gaps} empty gaps (${secs})`;
}

/**
 * What the notes say, in plain words: one sentence group for the History line and the toast.
 * One crossfade: "It's 0.13 s because the clip is short. The clips overlap by 0.5 s." Several:
 * "Clips moved back 1 s in total." Empty when nothing needs saying.
 */
export function describeNotes(notes: readonly ApplyNote[], fps: number): { title: string; text: string } | null {
  const xf = notes.filter((n): n is CrossfadeNote => n.kind === 'crossfade');
  if (xf.length === 0) return null;
  const secs = (f: number) => `${Number(framesToSeconds(f, fps).toFixed(2))} s`;
  const parts: string[] = [];
  if (xf.length === 1) {
    const n = xf[0];
    if (n.length < n.requested) parts.push(`It's ${secs(n.length)} because the clip is short.`);
    if (n.overlap > 0) parts.push(`The clips overlap by ${secs(n.overlap)}.`);
    return parts.length ? { title: n.updated ? 'Crossfade updated.' : 'Crossfade added.', text: parts.join(' ') } : null;
  }
  const total = xf.reduce((s, n) => s + n.overlap, 0);
  const short = xf.filter((n) => n.length < n.requested).length;
  if (total > 0) parts.push(`Clips moved back ${secs(total)} in total.`);
  if (short > 0) parts.push(short === 1 ? 'One is shorter because its clip is short.' : `${short} are shorter because their clips are short.`);
  return parts.length ? { title: xf.every((n) => n.updated) ? 'Crossfades updated.' : 'Crossfades added.', text: parts.join(' ') } : null;
}

function fail(message: string): never {
  throw new CommandError(message);
}

function findTrack(doc: Doc, trackId: string): Track {
  return doc.tracks.find((t) => t.id === trackId) ?? fail('That track no longer exists (it may have been deleted).');
}

function findClip(doc: Doc, clipId: string): Clip {
  return doc.clips.find((c) => c.id === clipId) ?? fail('That clip no longer exists (it may have been deleted).');
}

function findMedia(doc: Doc, mediaId: string): MediaItem {
  return doc.media.find((m) => m.id === mediaId) ?? fail('That media is no longer in the project.');
}

function findComment(doc: Doc, commentId: string): Comment {
  return doc.comments.find((c) => c.id === commentId) ?? fail('That comment no longer exists.');
}

function assertInt(value: number, what: string): void {
  if (!Number.isInteger(value)) fail(`${what} must be a whole number of frames (got ${value}).`);
}

function assertUniqueId(ids: Iterable<string>, id: string, what: string): void {
  for (const existing of ids) if (existing === id) fail(`Another ${what.toLowerCase()} already uses that id.`);
}

/** Can this media (or a caption clip when media is null) go on this track? */
function assertCompatible(track: Track, media: MediaItem | null): void {
  if (!TRACK_KINDS.includes(track.kind)) fail(`Unknown track kind "${track.kind}".`);
  if (holdsText(track.kind)) {
    if (media) fail(`Track "${track.name}" is a ${track.kind} track; it only takes text clips.`);
    return;
  }
  if (!media) fail(`Text clips can only go on captions or text tracks, not on "${track.name}".`);
  if (track.kind === 'video' && media.kind === 'audio') {
    fail(`"${media.name}" has no picture, so it can't go on video track "${track.name}". Put it on an audio track.`);
  }
  if (track.kind === 'audio' && (media.kind === 'image' || !media.probe.hasAudio)) {
    fail(`"${media.name}" has no audio, so it can't go on audio track "${track.name}". Put it on a video track.`);
  }
}

/** What Cutroom says when a clip with a picture is moved onto an audio track. */
export const VIDEO_ON_AUDIO_TRACK = 'Video clips go on video tracks. To use only the audio, right-click the clip and choose Separate audio.';

/**
 * A clip on a video track (video or image) never moves onto an audio track:
 * it would lose its picture. Its sound goes there with Detach audio instead.
 * (A sound clip made by Detach audio may move between audio tracks.)
 */
function assertNotPictureToSound(doc: Doc, clip: Clip, to: Track): void {
  if (to.kind !== 'audio') return;
  const from = doc.tracks.find((t) => t.id === clip.trackId);
  if (from?.kind === 'video') fail(VIDEO_ON_AUDIO_TRACK);
}

/** Source limits for a clip: media clips are bounded by the media length. */
function assertSourceRange(doc: Doc, clip: Pick<Clip, 'mediaId' | 'in' | 'out'>): void {
  assertInt(clip.in, 'Clip in');
  assertInt(clip.out, 'Clip out');
  if (clip.out - clip.in < 1) fail('A clip must be at least one frame long. Trim it less.');
  if (clip.mediaId) {
    const media = findMedia(doc, clip.mediaId);
    const max = mediaFrames(media.probe.durationSec, doc.settings.fps);
    if (clip.in < 0) fail(`The clip can't start before the beginning of "${media.name}". Trim or shift it less.`);
    if (clip.out > max) fail(`The clip can't run past the end of "${media.name}" (it is ${(max / doc.settings.fps).toFixed(1)} s long). Trim or shift it less.`);
  }
}

/** A clip's sound settings make sense for it: media with sound, volume in range, fades that fit. */
function assertClipAudio(doc: Doc, clip: Clip): void {
  const touched = clip.volume !== undefined || clip.muted !== undefined || clip.fadeIn !== undefined || clip.fadeOut !== undefined || clip.audioDetached !== undefined;
  if (!touched) return;
  if (!clip.mediaId) fail(`${isA(doc, clip)}; captions and text have no audio.`);
  const media = findMedia(doc, clip.mediaId);
  if (!media.probe.hasAudio || media.kind === 'image') fail(`"${media.name}" has no audio.`);
  if (clip.volume !== undefined && !(clip.volume >= 0 && clip.volume <= MAX_VOLUME)) fail('Volume must be between 0% and 200%.');
  const len = clipLength(clip);
  for (const [name, v] of [['Fade in', clip.fadeIn], ['Fade out', clip.fadeOut]] as const) {
    if (v === undefined) continue;
    assertInt(v, name);
    if (v < 0) fail(`${name} cannot be negative.`);
  }
  if ((clip.fadeIn ?? 0) + (clip.fadeOut ?? 0) > len) fail('The fades are longer than the clip. Make them shorter.');
  if (clip.audioDetached && media.kind !== 'video') fail(`${isA(doc, clip)}; only video clips have audio to separate.`);
}

/** Picture placement values in range (the validator checks shapes; this checks meaning). */
function assertClipFrame(clip: Clip): void {
  const c = clip.crop;
  if (c) {
    for (const v of [c.left, c.top, c.right, c.bottom]) if (!(v >= 0 && v <= TRANSFORM_LIMITS.crop)) fail('Crop must be between 0% and 90% on each side.');
    if (c.left + c.right > 0.95 || c.top + c.bottom > 0.95) fail('Crop must leave at least 5% of the picture.');
  }
  const t = clip.transform;
  if (t) {
    if (!(t.scale >= TRANSFORM_LIMITS.scale[0] && t.scale <= TRANSFORM_LIMITS.scale[1])) fail('Scale must be between 5% and 1000%.');
    if (!(Math.abs(t.rotation) <= 360)) fail('Rotation must be between -360 and 360 degrees.');
    if (!(Math.abs(t.x) <= TRANSFORM_LIMITS.offset && Math.abs(t.y) <= TRANSFORM_LIMITS.offset)) fail('The transform puts the picture too far outside the frame.');
  }
  if (clip.opacity !== undefined && !(clip.opacity >= 0 && clip.opacity <= 1)) fail('Opacity must be between 0% and 100%.');
  if (clip.background?.kind === 'color' && !/^#[0-9a-f]{6}$/i.test(clip.background.color ?? '')) fail('A canvas color must look like #1a2b3c.');
}

/** After a trim or split: shorten fades that no longer fit (fade-in first keeps its length). */
function fitFades(clip: Clip): Clip {
  const len = clipLength(clip);
  let fi = clip.fadeIn;
  let fo = clip.fadeOut;
  if (fi !== undefined && fi > len) fi = len;
  if (fo !== undefined && (fi ?? 0) + fo > len) fo = Math.max(0, len - (fi ?? 0));
  const next = { ...clip };
  if (fi === undefined || fi === 0) delete next.fadeIn;
  else next.fadeIn = fi;
  if (fo === undefined || fo === 0) delete next.fadeOut;
  else next.fadeOut = fo;
  return next;
}

export { MAX_SPEED, MIN_SPEED } from './clipRules';
import { MAX_SPEED, MIN_SPEED } from './clipRules';

/** A clip's timing fields make sense: whole lengths, speeds in range, holds of one source frame. */
function assertClipTiming(clip: Clip): void {
  if (clip.length !== undefined) {
    assertInt(clip.length, 'Clip length');
    if (clip.length < 1) fail('A clip must be at least one frame long. Make it longer.');
  }
  if (clip.hold) {
    if (clip.length === undefined) fail('A freeze frame needs a length.');
    if (clip.out - clip.in !== 1) fail('A freeze frame shows exactly one source frame.');
    if (clip.reverse) fail('A freeze frame cannot be reversed.');
    return;
  }
  if (clip.length !== undefined) {
    const speed = (clip.out - clip.in) / clip.length;
    if (speed < MIN_SPEED * 0.8 || speed > MAX_SPEED * 1.25) fail(`Clip speed must be between ${MIN_SPEED}x and ${MAX_SPEED}x.`);
  }
}

/** Move every clip on a track that starts at or after `from` by `by` frames (ripple). */
function shiftAfter(doc: Doc, trackId: string, from: number, by: number, ignoreId: string, ctx: ApplyContext): Doc {
  if (by === 0) return doc;
  return {
    ...doc,
    clips: doc.clips.map((c) => (c.trackId === trackId && c.id !== ignoreId && c.start >= from ? { ...c, start: c.start + by, editedBy: ctx.author } : c)),
  };
}

/** Leave `length` out when the clip plays at normal speed (it is the source length then). */
function normalizeTiming(clip: Clip): Clip {
  if (clip.length !== undefined && !clip.hold && !clip.curve && clip.length === clip.out - clip.in && (clip.speed === undefined || clip.speed === 1)) {
    const next = { ...clip };
    delete next.length;
    delete next.speed;
    delete next.speedShift;
    return next;
  }
  return clip;
}

/**
 * A clip trimmed by `delta` timeline frames at one edge. At other speeds the
 * source moves by delta times the speed; a reversed clip's timeline start is
 * its source end; a held frame only changes length.
 */
function trimmed(clip: Clip, edge: 'start' | 'end', delta: number, ctx: ApplyContext): Clip {
  const t = trimTiming(clip, edge, delta) ?? fail('A clip must be at least one frame long. Trim it less.');
  const next: Clip = { ...clip, start: t.start, in: t.in, out: t.out, editedBy: ctx.author };
  if (t.length === undefined) delete next.length;
  else next.length = t.length;
  // The speed stays what it was (pinned on first trim for clips that have none recorded).
  if (t.speed !== undefined) next.speed = t.speed;
  if (t.curve) next.curve = t.curve;
  return next;
}

/** The two halves of a clip cut `k` timeline frames in (source ranges and lengths). */
function splitTiming(clip: Clip, k: number): [Clip, Clip] {
  const len = clipLength(clip);
  if (clip.hold) return [{ ...clip, length: k }, { ...clip, length: len - k }];
  if (clip.length === undefined && !clip.reverse) {
    const cut = clip.in + k;
    return [{ ...clip, out: cut }, { ...clip, in: cut }];
  }
  const span = clip.out - clip.in;
  if (span < 2) fail('This clip is too short to split there at its speed. Split it at another point.');
  if (clip.curve) {
    // A speed curve: each half plays its own part of the curve, so every frame shows
    // the same picture as before the split.
    // (Exact parts with the stored scale; each half's source range is rounded outwards on its own.)
    const halves = [curvePart(clip, 0, k), curvePart(clip, k, len)].map((p, i): Clip => {
      const playIn = clip.reverse ? clip.out - p.first - p.span : clip.in + p.first;
      return { ...clip, in: playIn, out: playIn + p.span, length: i === 0 ? k : len - k, curve: p.curve };
    });
    return [halves[0], halves[1]];
  }
  // Both halves keep the clip's speed: the cut sits where each half's source range
  // stays within one frame of its length times the speed.
  const speed = clip.speed ?? span / len;
  const err = span - len * speed;
  const off = Math.max(1, Math.min(span - 1, Math.round(k * speed + err / 2)));
  // The left half plays first: the start of the source, or its end when reversed.
  const left: Clip = clip.reverse ? { ...clip, in: clip.out - off, length: k } : { ...clip, out: clip.in + off, length: k };
  const right: Clip = clip.reverse ? { ...clip, out: clip.out - off, length: len - k } : { ...clip, in: clip.in + off, length: len - k };
  return [normalizeTiming(left), normalizeTiming(right)];
}

function assertNoOverlap(doc: Doc, trackId: string, start: number, end: number, ignoreIds: string[] = []): void {
  if (start < 0) fail("A clip can't start before the beginning of the timeline. Move it later.");
  for (const other of doc.clips) {
    if (other.trackId !== trackId || ignoreIds.includes(other.id)) continue;
    if (start < clipEnd(other) && other.start < end) {
      const fps = doc.settings.fps;
      fail(`That would overlap ${clipLabel(doc, other)} (${formatTimecode(other.start, fps)} to ${formatTimecode(clipEnd(other), fps)}) on the same track. Move it to a free spot or another track.`);
    }
  }
}

function replaceClip(doc: Doc, clip: Clip): Doc {
  return { ...doc, clips: doc.clips.map((c) => (c.id === clip.id ? clip : c)) };
}

function archive(
  comment: Comment,
  reason: ArchiveReason,
  note: string,
  ctx: ApplyContext,
  clip: Clip | undefined,
): ArchivedComment {
  const a: ArchivedComment = {
    comment,
    reason,
    note,
    commandId: ctx.commandId,
    by: ctx.author,
    archivedAt: ctx.timestamp,
  };
  // Where it pointed on the timeline, so clicking it in History can go back there.
  if (comment.clipId === '') a.timelineAt = Math.max(0, comment.at);
  else if (clip) {
    const at = clip.id === comment.clipId ? Math.round(toTimelineTime(clip, comment.at)) : clip.start;
    if (Number.isFinite(at)) a.timelineAt = Math.max(0, at);
  }
  return a;
}

/** The clip a note's History line points back to: its start clip, else its end clip. */
function noteClip(doc: Doc, c: Comment): Clip | undefined {
  const ids = noteClipIds(c);
  return ids.map((id) => doc.clips.find((x) => x.id === id)).find((x) => x !== undefined);
}

/**
 * After a command: a range that crosses clips keeps the range the person picked. An end
 * whose clip left the timeline keeps the timeline time it had (`before`), marked loose; a range
 * whose end now comes before its start (the clips were reordered) is flagged once.
 */
function settleNotes(before: Doc, after: Doc, ctx: ApplyContext): Doc {
  if (!after.comments.some(spansClips)) return after;
  const now = new Map(after.clips.map((c) => [c.id, c]));
  const was = new Map(before.clips.map((c) => [c.id, c]));
  const gone = (id: string) => id !== '' && !now.has(id);
  let changed = false;
  const kept: Comment[] = [];
  const archived: ArchivedComment[] = [];
  for (const c of after.comments) {
    if (!spansClips(c)) {
      kept.push(c);
      continue;
    }
    let next = looseNote(c, gone, (id) => was.get(id) ?? now.get(id), true);
    if (!next) {
      archived.push(archive(c, 'clip-deleted', 'The clips it spanned were deleted.', ctx, noteClip(before, c)));
      changed = true;
      continue;
    }
    if (!next.reordered && next.endClipId) {
      const place = notePlace(now, next);
      if (place?.flipped) next = { ...next, reordered: true };
    }
    if (next !== c) changed = true;
    kept.push(next);
  }
  if (!changed) return after;
  return { ...after, comments: kept, archivedComments: archived.length ? [...after.archivedComments, ...archived] : after.archivedComments };
}

/**
 * After a clip's source range changed, keep comments that are still inside it
 * (clamping ranges) and move the rest to history as cut away.
 */
function reconcileClipComments(doc: Doc, clip: Clip, ctx: ApplyContext, how: string): Doc {
  const kept: Comment[] = [];
  const archived: ArchivedComment[] = [];
  let clamped = false;
  for (const c of doc.comments) {
    if (spansClips(c)) {
      // A range across clips: an end whose footage was cut away follows the clip's new edge.
      const next = clampSpanning(c, clip);
      if (next !== c) clamped = true;
      kept.push(next);
      continue;
    }
    if (c.clipId !== clip.id) {
      kept.push(c);
      continue;
    }
    if (c.end === undefined) {
      if (c.at >= clip.in && c.at < clip.out) kept.push(c);
      else archived.push(archive(c, 'cut-away', `The moment it pointed at was cut away (${how}).`, ctx, clip));
      continue;
    }
    const at = Math.max(c.at, clip.in);
    const end = Math.min(c.end, clip.out);
    if (end > at) {
      // A range the trim cut into is clamped to what the clip still shows (it was kept unclamped
      // in earlier versions when nothing else went to history, leaving it outside its clip).
      if (at !== c.at || end !== c.end) clamped = true;
      kept.push(at === c.at && end === c.end ? c : { ...c, at, end });
    } else archived.push(archive(c, 'cut-away', `The range it covered was cut away (${how}).`, ctx, clip));
  }
  if (archived.length === 0 && !clamped) return doc;
  return { ...doc, comments: kept, archivedComments: [...doc.archivedComments, ...archived] };
}

/** Move every comment on the given clips to history. */
function archiveCommentsOnClips(
  doc: Doc,
  clipIds: Set<string>,
  reason: ArchiveReason,
  note: string,
  ctx: ApplyContext,
): Doc {
  const kept: Comment[] = [];
  const archived: ArchivedComment[] = [];
  let loosened = false;
  for (const c of doc.comments) {
    // A range across clips stays while a clip it sits on stays: the going end keeps its timeline time.
    const next = looseNote(c, (id) => clipIds.has(id), (id) => doc.clips.find((x) => x.id === id));
    if (!next) archived.push(archive(c, reason, note, ctx, noteClip(doc, c)));
    else {
      if (next !== c) loosened = true;
      kept.push(next);
    }
  }
  if (archived.length === 0 && !loosened) return doc;
  return { ...doc, comments: kept, archivedComments: [...doc.archivedComments, ...archived] };
}

/** Shorten text for a label, with an ellipsis when it was cut. */
export function short(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** What kind of clip this is, in words people use. */
function clipKind(doc: Doc, clip: Clip): 'caption' | 'title' | 'image' | 'audio clip' | 'video clip' {
  if (!clip.mediaId) return doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? 'title' : 'caption';
  const media = doc.media.find((m) => m.id === clip.mediaId);
  if (media?.kind === 'image') return 'image';
  if (media?.kind === 'audio' || doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'audio') return 'audio clip';
  return 'video clip';
}

/** "Clip "logo.png" is an image" style openings for refusals. */
function isA(doc: Doc, clip: Clip): string {
  const kind = clipKind(doc, clip);
  return `${clipTitle(doc, clip)} is ${kind === 'image' || kind === 'audio clip' ? `an ${kind}` : kind === 'title' ? 'a text clip' : `a ${kind}`}`;
}

/** A clip as people name it, to start a sentence: Clip "talk.mp4", Caption "Hello", Text "Title". */
export function clipTitle(doc: Doc, clip: Clip): string {
  const label = clipLabel(doc, clip);
  return clip.mediaId ? `Clip ${label}` : label[0].toUpperCase() + label.slice(1);
}

function clipLabel(doc: Doc, clip: Clip): string {
  if (!clip.mediaId) {
    const kind = doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? 'text' : 'caption';
    return `${kind} "${short(textClipLabel(clip), 24)}"`;
  }
  const media = doc.media.find((m) => m.id === clip.mediaId);
  return media ? `"${media.name}"` : 'clip';
}

/**
 * How many timeline frames a crossfade of `length` into `clip` must overlap the clip before it:
 * the part of the fade its footage before the cut cannot cover (0 when it has enough, and for
 * stills and freeze frames, which need none).
 */
export function crossfadeOverlap(doc: Doc, clip: Clip, length: number): number {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  if (!media || media.kind !== 'video' || clip.hold) return 0;
  if (hasCrossfadeHandle(clip, length)) return 0;
  // The fewest frames to trim from the clip's start (with the same trim a trimClip makes, so this
  // plan and the edit can never disagree at other speeds) until it has the footage the fade shows.
  // Trimming more never takes footage away, so the first trim that works is found by halving.
  const ok = (o: number) => {
    const t = trimmedStart(clip, o);
    return t !== null && hasCrossfadeHandle(t, length);
  };
  // The most that can be trimmed and still leave a clip (at slow speeds the last frames round to nothing).
  let lo = 1;
  let hi = clipLength(clip) - 1;
  if (hi < 1 || trimmedStart(clip, 1) === null) return Infinity;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (trimmedStart(clip, mid) !== null) lo = mid;
    else hi = mid - 1;
  }
  hi = lo;
  // The footage before the in point grows with every frame trimmed, but the speed the fade uses
  // (source frames over timeline frames) wobbles a little with rounding, so "enough footage" is
  // not strictly monotonic. Halve on a looser test that is (it never rejects a trim that works:
  // the wobble is under a quarter of a frame for any fade at most half the clip), then step up to
  // the first trim that really works (a few frames at most).
  // (Footage before the clip at the speed it starts with: a speed curve runs on at its first speed.)
  const need = Math.ceil(-playedFrames(clip, -length)) - 1;
  const loose = (o: number) => {
    const t = trimmedStart(clip, o);
    return t !== null && t.in >= need;
  };
  if (!loose(hi)) return Infinity;
  lo = 1;
  let top = hi;
  while (lo < top) {
    const mid = Math.floor((lo + top) / 2);
    if (loose(mid)) top = mid;
    else lo = mid + 1;
  }
  for (let o = lo; o <= hi; o += 1) if (ok(o)) return o;
  return Infinity;
}

/** A crossfade of `length` shows the clip that many timeline frames early: is there that much footage before its in point? */
function hasCrossfadeHandle(clip: Clip, length: number): boolean {
  return clip.in - Math.ceil(-playedFrames(clip, -length)) >= 0;
}

/** The clip with `o` timeline frames trimmed from its start, exactly as trimClip makes it (null: nothing would be left). */
function trimmedStart(clip: Clip, o: number): Clip | null {
  if (o === 0) return clip;
  const t = trimTiming(clip, 'start', o);
  if (!t) return null;
  const next: Clip = { ...clip, start: t.start, in: t.in, out: t.out };
  if (t.length === undefined) delete next.length;
  else next.length = t.length;
  if (t.speed !== undefined) next.speed = t.speed;
  if (t.curve) next.curve = t.curve;
  return normalizeTiming(next);
}

/**
 * The crossfade into `clip` from `before` for a wanted length: the longest fade up to `requested`
 * that never takes more than half of either clip (after the overlap it may need), and the overlap
 * (timeline frames the clips must overlap because `clip` has too little footage before its start;
 * spare footage is used first). Null when not even one frame fits. A longer fade never needs less
 * overlap, so whether a length fits only changes once: the longest is found by halving.
 */
export function planCrossfade(doc: Doc, clip: Clip, before: Clip, requested: number): { length: number; overlap: number } | null {
  const fits = (length: number) => {
    const overlap = crossfadeOverlap(doc, clip, length);
    return Number.isFinite(overlap) && length <= Math.floor((clipLength(clip) - overlap) / 2) ? overlap : null;
  };
  let lo = 1;
  let hi = Math.min(requested, Math.floor(clipLength(before) / 2));
  if (hi < 1 || fits(1) === null) return null;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid) !== null) lo = mid;
    else hi = mid - 1;
  }
  return { length: lo, overlap: fits(lo)! };
}

/**
 * Apply one command to a document. Pure: returns a new document or throws CommandError.
 * The void rule runs once for the whole command (a batch is compared before and after all of it).
 */
export function applyCommand(doc: Doc, body: CommandBody, ctx: ApplyContext): Doc {
  return settleNotes(doc, applyWhole(doc, body, ctx), ctx);
}

/** One command with the void rule, before notes that cross clips are settled. */
function applyWhole(doc: Doc, body: CommandBody, ctx: ApplyContext): Doc {
  const out = applyStep(doc, body, ctx);
  // A batch closes voids after each delete inside it, in order (the batch case), so it gives exactly
  // what its commands give one by one (an agent's script is committed as a batch of what it did).
  // A plain delete moves nothing: every clip left is as it was.
  if (body.type === 'deleteClip') return closeVoidsNear(doc, out, doc.clips.filter((c) => c.id === body.clipId), ctx, (c) => c);
  if (body.type === 'rippleDelete') {
    // The deleted clips, and the separate sound of a deleted picture (it goes too).
    const ids = new Set(body.clipIds);
    const removed = doc.clips.filter((c) => ids.has(c.id) || (c.linkedTo !== undefined && ids.has(c.linkedTo)));
    return closeVoidsNear(doc, out, removed, ctx, out.clips.some((c) => c.linkedTo) ? undefined : rippledFrom(removed));
  }
  return out;
}

/**
 * Where a clip was before a ripple delete (no separate sound in the project, so only the rippled
 * tracks moved): on a track that lost clips, a clip moved left by the lengths of the deleted clips
 * before it. Worked out from its new start, without looking every clip up.
 */
function rippledFrom(removed: readonly Clip[]): (c: Clip) => Pick<Clip, 'start' | 'in' | 'out' | 'length'> {
  const byTrack = new Map<string, { at: number; total: number }[]>();
  for (const g of [...removed].sort((x, y) => x.start - y.start)) {
    const list = byTrack.get(g.trackId) ?? [];
    const prior = list.length ? list[list.length - 1].total : 0;
    // Where the deleted clip's start is after the earlier deletes, and the total taken out from there.
    list.push({ at: g.start - prior, total: prior + clipLength(g) });
    byTrack.set(g.trackId, list);
  }
  return (c) => {
    const list = byTrack.get(c.trackId);
    if (!list) return c;
    let shift = 0;
    for (const p of list) if (p.at <= c.start) shift = p.total;
    return shift ? { ...c, start: c.start + shift } : c;
  };
}

/** One command (or one command of a batch), without the void rule. */
function applyStep(doc: Doc, body: CommandBody, ctx: ApplyContext): Doc {
  const out = fitRanges(doc, syncCaptions(doc, syncLinked(doc, applyOne(doc, body, ctx), body, ctx), body, ctx));
  // Audio above 4x is muted by default (speedRules.ts), on the clip and its separate audio.
  const speedEdit = body.type === 'setClipSpeed' || body.type === 'setSpeedCurve' || (body.type === 'resetClipEdit' && body.edit === 'speed');
  if (speedEdit) return muteForSpeed(doc, out, body.clipId, ctx.author);
  // A file in a time-lapse slot, too (the slot's own mute stays when the file plays slower).
  if (body.type === 'fillSlots') return body.fills.reduce((d, f) => (clipSpeed(findClip(d, f.clipId)) > AUDIO_MAX_SPEED ? muteForSpeed(doc, d, f.clipId, ctx.author) : d), out);
  return out;
}

/**
 * Several deleteClip commands in a row (in a batch), in one pass. Each clip's comments go to
 * history in the same order and with the same note as deleting them one by one; a missing or
 * repeated clip is refused the same way.
 */
function deleteRun(doc: Doc, subs: readonly Extract<CommandBody, { type: 'deleteClip' }>[], ctx: ApplyContext): Doc {
  const byId = new Map(doc.clips.map((c) => [c.id, c]));
  const gone = new Map<string, Clip>();
  for (const s of subs) {
    const clip = byId.get(s.clipId);
    if (!clip || gone.has(clip.id)) fail('That clip no longer exists (it may have been deleted).');
    gone.set(clip.id, clip);
  }
  const kept: Comment[] = [];
  const archived = new Map<string, ArchivedComment[]>();
  let loosened = false;
  for (const c of doc.comments) {
    const next = looseNote(c, (id) => gone.has(id), (id) => byId.get(id));
    if (next) {
      if (next !== c) loosened = true;
      kept.push(next);
      continue;
    }
    const clip = gone.get(noteClipIds(c)[0])!;
    const list = archived.get(clip.id) ?? [];
    list.push(archive(c, 'clip-deleted', `Clip ${clipLabel(doc, clip)} was deleted.`, ctx, clip));
    archived.set(clip.id, list);
  }
  const next: Doc = archived.size || loosened
    ? { ...doc, comments: kept, archivedComments: [...doc.archivedComments, ...[...gone.keys()].flatMap((id) => archived.get(id) ?? [])] }
    : doc;
  const out = { ...next, clips: next.clips.filter((c) => !gone.has(c.id)) };
  return fitRanges(doc, syncCaptions(doc, syncLinked(doc, out, subs[0], ctx), subs[0], ctx));
}

/** The parts of the timeline something is on (any track), merged and in order. */
function occupied(clips: readonly Clip[]): [number, number][] {
  const out: [number, number][] = [];
  for (const c of byStart(clips)) {
    const a = c.start;
    const b = clipEnd(c);
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Clips in time order (by start), remembered per clips list (lists are never changed in place):
 * a number sort of start and place packed in one key, several times quicker than comparing
 * objects, which matters when a batch runs the void rule after each of many deletes.
 */
const startOrderCache = new WeakMap<readonly Clip[], readonly Clip[]>();
function byStart(clips: readonly Clip[]): readonly Clip[] {
  const have = startOrderCache.get(clips);
  if (have) return have;
  const n = clips.length;
  let out: Clip[];
  if (n < 131_072 && clips.every((c) => c.start >= 0 && c.start < 2 ** 35)) {
    const keys = new Float64Array(n);
    for (let i = 0; i < n; i += 1) keys[i] = clips[i].start * 131_072 + i;
    keys.sort();
    out = new Array(n);
    for (let i = 0; i < n; i += 1) out[i] = clips[keys[i] % 131_072];
  } else out = [...clips].sort((a, b) => a.start - b.start);
  startOrderCache.set(clips, out);
  return out;
}

/** Is [a, b) free of every span in `spans` (merged, in order)? Binary search. */
function emptyIn(spans: readonly [number, number][], a: number, b: number): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid][1] <= a) lo = mid + 1;
    else hi = mid;
  }
  return lo === spans.length || spans[lo][0] >= b;
}

/**
 * THE VOID RULE: after a delete, a time span that is empty on EVERY track (a void,
 * also one at the very start) closes: everything after it moves left together, so tracks keep
 * their sync. Only voids the delete made close, and a void between a picture and its separate sound
 * stays (closing it would pull them apart). Gaps where any track still has something stay as they
 * are. Part of the same command, so one undo step; agents get the same rule.
 *
 * Which voids the delete made: a void is the time between the clips before it and the clips after
 * it. It was already there, and stays, when before the command those same clips had the same empty
 * time between them, empty on every track. So a gap that a ripple only moved along stays (A, B, a
 * gap, C: deleting A and closing its gap keeps the gap before C), and empty time touching the
 * deleted clip's time closes as one. O(n log n) per delete (in a batch: per delete, or per run of
 * plain deletes, in order).
 */
function closeVoids(before: Doc, after: Doc, ctx: ApplyContext, near?: readonly Clip[]): Doc {
  const n = after.clips.length;
  if (n === 0) return after;
  const order = byStart(after.clips);
  const was = clipsById(before.clips);
  // Before the command: the latest end of the clips before each place in `order`, and the earliest
  // start of the clips from there on (null: none of them existed before, so it is not the delete's doing).
  // (Typed arrays, NaN for "none", one lookup per clip: this runs after every delete in a batch.)
  const wStart = new Float64Array(n);
  const wEnd = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const c = order[i];
    const w = was.get(c.id);
    wStart[i] = w ? w.start : NaN;
    wEnd[i] = w ? clipEnd(w) : NaN;
  }
  const prefEnd = new Float64Array(n + 1);
  let maxEnd = 0;
  let any = false;
  for (let i = 0; i < n; i += 1) {
    if (wEnd[i] === wEnd[i]) {
      any = true;
      maxEnd = Math.max(maxEnd, wEnd[i]);
    }
    prefEnd[i + 1] = any ? maxEnd : NaN;
  }
  const sufStart = new Float64Array(n + 1);
  sufStart[n] = NaN;
  for (let i = n - 1; i >= 0; i -= 1) {
    const next = sufStart[i + 1];
    sufStart[i] = wStart[i] === wStart[i] ? (next === next ? Math.min(next, wStart[i]) : wStart[i]) : next;
  }
  const wasSpans = occupied(before.clips);
  // A picture and its separate sound: the time between them (worked out once).
  const pairGaps: [number, number][] = [];
  const linked = after.clips.filter((c) => c.linkedTo);
  const byId = linked.length ? clipsById(after.clips) : new Map<string, Clip>();
  for (const c of linked) {
    const p = c.linkedTo ? byId.get(c.linkedTo) : undefined;
    if (!p) continue;
    if (clipEnd(c) <= p.start) pairGaps.push([clipEnd(c), p.start]);
    else if (clipEnd(p) <= c.start) pairGaps.push([clipEnd(p), c.start]);
  }
  pairGaps.sort((x, y) => x[0] - y[0]);
  const reach: number[] = [];
  for (const [, g1] of pairGaps) reach.push(Math.max(reach.length ? reach[reach.length - 1] : -Infinity, g1));
  /** A picture and its sound on opposite sides of [a, b): a pair's gap starts at or before a and reaches b. */
  const splits = (a: number, b: number) => {
    let lo = 0;
    let hi = pairGaps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairGaps[mid][0] <= a) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && reach[lo - 1] >= b;
  };
  // Only voids at the deleted clips' time (touching it counts) are the delete's to close.
  const spans = near ? near.map((g) => [g.start, clipEnd(g)] as [number, number]).sort((x, y) => x[0] - y[0]) : null;
  const spanReach: number[] = [];
  for (const [, e] of spans ?? []) spanReach.push(Math.max(spanReach.length ? spanReach[spanReach.length - 1] : -Infinity, e));
  /** Some deleted clip's time [s, e] meets [a, b]: s <= b and e >= a (binary search, then the furthest end so far). */
  const isNear = spans
    ? (a: number, b: number) => {
        let lo = 0;
        let hi = spans.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (spans[mid][0] <= b) lo = mid + 1;
          else hi = mid;
        }
        return lo > 0 && spanReach[lo - 1] >= a;
      }
    : null;
  const closed: [number, number][] = [];
  let end = 0;
  for (let i = 0; i < n; i += 1) {
    const c = order[i];
    if (c.start > end) {
      const a = end;
      const b = c.start;
      const oldEnd = prefEnd[i];
      const oldStart = sufStart[i];
      if (oldEnd === oldEnd && oldStart === oldStart && (!isNear || isNear(a, b))) {
        const already = oldStart - oldEnd === b - a && emptyIn(wasSpans, oldEnd, oldStart);
        if (!already && !splits(a, b)) closed.push([a, b]);
      }
    }
    end = Math.max(end, clipEnd(c));
  }
  return closeSpans(after, closed, ctx);
}

/** Close these voids (in time order): everything after each moves left by it. Linear, no sort. */
function closeSpans(after: Doc, closed: readonly [number, number][], ctx: ApplyContext): Doc {
  if (closed.length === 0) return after;
  // Total closed up to each void's end, so a clip's shift is one binary search.
  const ends = closed.map(([, b]) => b);
  const total: number[] = [];
  let t = 0;
  for (const [a, b] of closed) total.push((t += b - a));
  const shiftAt = (start: number) => {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] <= start) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? 0 : total[lo - 1];
  };
  const order = startOrderCache.get(after.clips);
  const index = byIdCache.get(after.clips);
  const moved = order || index ? new Map<Clip, Clip>() : null;
  const clips = after.clips.map((c) => {
    const by = shiftAt(c.start);
    if (!by) return c;
    const next = { ...c, start: c.start - by, editedBy: ctx.author };
    moved?.set(c, next);
    return next;
  });
  // The shifts keep every clip's place in time order: the next delete of a batch reuses it.
  if (order && moved) startOrderCache.set(clips, order.map((c) => moved.get(c) ?? c));
  if (index && moved) {
    const next = new Map(index);
    for (const c of moved.values()) next.set(c.id, c);
    byIdCache.set(clips, next);
  }
  ctx.notes?.push({ kind: 'void', frames: t, gaps: closed.length });
  return { ...after, clips };
}

/**
 * The void rule after a delete, looking only near the deleted clips (`removed`): a void counts when
 * it is at a deleted clip's time (touching it counts), and closes when the delete made it (the test
 * of closeVoids). The same result as closeVoids with `near`, in a few passes over the clips and no
 * sort, so a batch can run it after each of many deletes. For a few deleted clips; more go
 * through closeVoids.
 */
function closeVoidsNear(before: Doc, after: Doc, removed: readonly Clip[], ctx: ApplyContext, beforeOf?: (c: Clip) => Pick<Clip, 'start' | 'in' | 'out' | 'length'> | undefined): Doc {
  if (after.clips.length === 0 || removed.length === 0) return after;
  if (removed.length > 8) return closeVoids(before, after, ctx, removed);
  // The voids at the deleted clips' time: for each, the clips just before, just after, and over it.
  const found = new Map<number, number>();
  for (const g of removed) {
    const s = g.start;
    const e = clipEnd(g);
    let left = 0;
    let right = Infinity;
    const over: [number, number][] = [];
    for (const c of after.clips) {
      const ce = clipEnd(c);
      if (ce < s) left = Math.max(left, ce);
      else if (c.start > e) right = Math.min(right, c.start);
      else over.push([c.start, ce]);
    }
    over.sort((x, y) => x[0] - y[0]);
    let at = left;
    for (const [a, b] of [...over, [right, right] as [number, number]]) {
      if (a > at && a !== Infinity && at <= e && a >= s) found.set(at, a);
      at = Math.max(at, b);
    }
  }
  if (found.size === 0) return after;
  const voids = [...found].sort((x, y) => x[0] - y[0]);
  // The test of closeVoids for each: before the command, the clips on either side of it had the
  // same empty time between them, empty on every track (then it stays).
  // Each clip as it was before the command (given by the caller when it knows, else looked up).
  const was = beforeOf ? null : clipsById(before.clips);
  const oldEnd = voids.map(() => 0);
  const anyLeft = voids.map(() => false);
  const survLeft = voids.map(() => false);
  const oldStart = voids.map(() => Infinity);
  for (const c of after.clips) {
    const w = was ? was.get(c.id) : beforeOf!(c);
    const ce = clipEnd(c);
    for (let k = 0; k < voids.length; k += 1) {
      const [a, b] = voids[k];
      if (ce <= a) {
        anyLeft[k] = true;
        if (w) {
          survLeft[k] = true;
          oldEnd[k] = Math.max(oldEnd[k], clipEnd(w));
        }
      } else if (c.start >= b && w) oldStart[k] = Math.min(oldStart[k], w.start);
    }
  }
  const pairs: [number, number][] = [];
  const linked = after.clips.filter((c) => c.linkedTo);
  if (linked.length) {
    const leadIds = new Set(linked.map((c) => c.linkedTo));
    const leads = new Map(after.clips.filter((c) => leadIds.has(c.id)).map((c) => [c.id, c]));
    for (const f of linked) {
      const c = leads.get(f.linkedTo!);
      if (!c) continue;
      if (clipEnd(c) <= f.start) pairs.push([clipEnd(c), f.start]);
      else if (clipEnd(f) <= c.start) pairs.push([clipEnd(f), c.start]);
    }
  }
  const closed: [number, number][] = [];
  voids.forEach(([a, b], k) => {
    if (anyLeft[k] && !survLeft[k]) return; // only clips this command made before it: not the delete's doing
    if (oldStart[k] === Infinity) return;
    const e0 = oldEnd[k];
    const s0 = oldStart[k];
    const already = s0 - e0 === b - a && !before.clips.some((c) => c.start < s0 && clipEnd(c) > e0);
    if (!already && !pairs.some(([x, y]) => x <= a && y >= b)) closed.push([a, b]);
  });
  return closeSpans(after, closed, ctx);
}

/**
 * Edits on part of a clip follow the footage (core/ranges.ts): after any edit, each changed clip's
 * pieces are cut to the source frames it still shows. One mapping, applied in one place.
 */
function fitRanges(before: Doc, after: Doc): Doc {
  if (after === before || !after.clips.some((c) => c.rangeEdits || c.keyframes)) return after;
  // Only clips with part edits or keyframes matter: which of them this edit left as they were.
  const same = new Set(before.clips.filter((c) => c.rangeEdits || c.keyframes));
  let changed = false;
  const clips = after.clips.map((c) => {
    if ((!c.rangeEdits && !c.keyframes) || same.has(c)) return c;
    const f = fitKeyframes(after, fitRangeEdits(after, c));
    if (f !== c) changed = true;
    return f;
  });
  return changed ? { ...after, clips } : after;
}

/**
 * Keyframes on properties the clip can no longer take are dropped (a freeze frame has no audio; a
 * replaced image no audio). Like adjustments, the rest keep their footage positions. Same object when unchanged.
 */
function fitKeyframes(doc: Pick<Doc, 'media' | 'tracks'>, clip: Clip): Clip {
  if (!clip.keyframes) return clip;
  const allowed = keyPropsFor(doc, clip);
  const gone = KEY_PROPS.filter((p) => clip.keyframes![p] && (!allowed.includes(p) || !clip.keyframes![p]!.length));
  if (!gone.length) return clip;
  const next = { ...clip };
  const kf = omitKeys(clip.keyframes, gone);
  if (kf) next.keyframes = kf;
  else delete next.keyframes;
  return next;
}

/** "The scale of "talk.mp4" is animated...": a value without keyframes can't be set on a property that has them. */
function assertNotKeyed(doc: Doc, clip: Clip, props: readonly KeyProp[], next: Pick<Clip, 'transform' | 'crop' | 'opacity' | 'adjust' | 'volume'>): void {
  for (const p of props) {
    if (!keysOf(clip, p)) continue;
    if (Math.abs(baseValue(next, p) - baseValue(clip, p)) > 1e-9) {
      fail(`The ${KEY_WORD[p]} of ${clipLabel(doc, clip)} is animated (it has keyframes). Change it at a keyframe, or take its keyframes off first.`);
    }
  }
}

/** A clip's keyframes with some properties replaced (null or [] takes a property's off). */
function withKeys(clip: Clip, change: Partial<Record<KeyProp, readonly { at: number; value: number; ease?: string }[] | null>>): Clip {
  const kf: ClipKeyframes = { ...(clip.keyframes ?? {}) };
  for (const p of KEY_PROPS) {
    if (!(p in change)) continue;
    const list = change[p];
    if (!list || list.length === 0) delete kf[p];
    else kf[p] = list.map((k) => ({ at: roundKey(k.at), value: k.value, ...(k.ease && k.ease !== 'inOut' ? { ease: k.ease as 'linear' | 'in' | 'out' } : {}) }));
  }
  const next = { ...clip };
  if (Object.keys(kf).length) next.keyframes = kf;
  else delete next.keyframes;
  return next;
}

/**
 * A clip whose footage was swapped (Replace): each piece keeps its place on the timeline, cut to
 * the new clip. (Everywhere else pieces keep their source frames; here the source is a new file.)
 */
function remapRanges(old: Clip, next: Clip): Clip {
  if (!old.rangeEdits?.length) return next;
  const list: RangeEdit[] = [];
  for (const r of old.rangeEdits) {
    const span = rangeSpan(old, r);
    const src = span ? sourceRangeFor(next, span.start, span.end) : null;
    if (src) list.push({ ...r, ...src });
  }
  const out = { ...next };
  if (list.length) out.rangeEdits = list;
  else delete out.rangeEdits;
  return out;
}

/** Replace: keyframes keep their place on the timeline (the footage they stuck to is gone). */
function remapKeyframes(old: Clip, next: Clip): Clip {
  if (!old.keyframes) return next;
  const out = { ...next };
  const kf = remapKeys(old, next);
  if (kf && Object.keys(kf).length) out.keyframes = kf;
  else delete out.keyframes;
  return out;
}

const RANGE_KIND_WORDS: Record<RangeEditKind, string> = { look: 'color', volume: 'volume', opacity: 'opacity' };

/** The value a part edit stores, checked like the whole-clip commands check theirs. */
function rangeValue(edit: RangeEditKind, v: RangeValue): RangeValue {
  if (edit === 'look') {
    if (v.filter !== undefined && !Object.hasOwn(FILTER_PRESETS, v.filter)) fail(`Unknown filter "${String(v.filter).slice(0, 30)}". Use one of: ${Object.keys(FILTER_PRESETS).join(', ')}.`);
    const adjust = v.adjust ?? (v.filter ? FILTER_PRESETS[v.filter] : undefined);
    if (!adjust) fail('Give a filter or color values for the adjustment.');
    for (const k of Object.keys(ADJUST_LIMITS) as (keyof typeof ADJUST_LIMITS)[]) {
      const [lo, hi] = ADJUST_LIMITS[k];
      if (!(adjust[k] >= lo && adjust[k] <= hi)) fail(`${k[0].toUpperCase()}${k.slice(1)} must be between ${lo} and ${hi}.`);
    }
    return { adjust: { ...adjust }, ...(v.filter ? { filter: v.filter } : {}) };
  }
  if (edit === 'volume') {
    if (!(typeof v.volume === 'number' && v.volume >= 0 && v.volume <= MAX_VOLUME)) fail('Volume must be between 0% and 200%.');
    return { volume: v.volume };
  }
  if (!(typeof v.opacity === 'number' && v.opacity >= 0 && v.opacity <= 1)) fail('Opacity must be between 0% and 100%.');
  return { opacity: v.opacity };
}

/** Why a clip cannot take this kind of edit on part of it, in plain words. */
function rangeRefusal(doc: Doc, clip: Clip, edit: RangeEditKind): string {
  if (edit === 'volume') {
    if (clip.hold) return 'A freeze frame has no audio. Change the volume of the clip it came from.';
    if (clip.audioDetached) return `The audio of ${clipLabel(doc, clip)} is on its own track: change the volume there.`;
    return `${isA(doc, clip)}; it has no audio. Pick a clip with audio.`;
  }
  return `${isA(doc, clip)}; only video and images have ${edit === 'look' ? 'color' : 'a picture'} to change. Pick a video or image clip.`;
}

/**
 * Clips by id, worked out once per clips list (lists are never changed in place). In a batch the
 * list after one command is the list before the next, so each list is indexed once.
 */
const byIdCache = new WeakMap<readonly Clip[], Map<string, Clip>>();
function clipsById(clips: readonly Clip[]): Map<string, Clip> {
  let m = byIdCache.get(clips);
  if (!m) {
    m = new Map();
    for (const c of clips) m.set(c.id, c);
    byIdCache.set(clips, m);
  }
  return m;
}

/** Timing fields a picture and its detached sound share. */
function sameTiming(a: Clip, b: Clip): boolean {
  return a.in === b.in && a.out === b.out && a.length === b.length && a.speed === b.speed && Boolean(a.hold) === Boolean(b.hold) && Boolean(a.reverse) === Boolean(b.reverse) && sameCurve(a.curve, b.curve);
}

/**
 * How far a linked sound sits from where its picture shows the same source frames, in timeline
 * frames (0 when in sync). The picture shows source frame x at L.start + (x - L.in) / speed, so a
 * sound starting on source frame F.in belongs at that time; the sound's start minus that is the
 * offset. Null for a held or reversed picture (no source mapping to follow).
 */
export function linkOffset(f: Clip, picture: Clip): number | null {
  if (picture.hold || picture.reverse) return null;
  return f.start - timelinePos(picture, f.in);
}

/**
 * Keep detached sound in sync with its picture: ONE mapping. Each linked sound piece keeps its
 * offset to the picture's source mapping (linkOffset). After an edit that changed a picture but
 * left its sound piece alone:
 * - the picture was deleted: a ripple delete takes its sound too (its time is gone); any other
 *   delete keeps the sound and drops the link (detach, then delete the picture, keeps the sound);
 * - the picture got other media: the link is dropped;
 * - otherwise the piece keeps its source frames, and an edge that lined up with the picture's
 *   (same source frame) follows a trim of that edge, unless that would leave it empty; it takes
 *   the picture's speed; and it goes where the picture now shows its first source frame (plus its
 *   offset). So moves, trims, slips, speed and ripples keep it in sync, a piece wholly after a
 *   cut point moves as a unit, one wholly before stays, and nothing is ever trimmed to nothing.
 * A ripple or gap close on the sound's own track that would pull a linked sound away from its
 * picture is refused (move the picture instead: its sound follows). A sound that would overlap
 * another clip on its track refuses the whole edit, naming that clip.
 */
function syncLinked(before: Doc, after: Doc, body: CommandBody, ctx: ApplyContext): Doc {
  if (after === before || !after.clips.some((c) => c.linkedTo)) return after;
  const was = clipsById(before.clips);
  const now = clipsById(after.clips);
  const changed = new Map<string, Clip | null>();
  for (const f of after.clips) {
    if (!f.linkedTo) continue;
    const f0 = was.get(f.id);
    const lead0 = was.get(f.linkedTo);
    const lead1 = now.get(f.linkedTo);
    if (f0 !== f) {
      // Changed by the edit itself. A ripple or gap close on its own track must not pull it out of sync.
      if ((body.type === 'rippleDelete' || body.type === 'closeGaps') && f0 && lead0 && lead1 && f0.linkedTo === f.linkedTo) {
        const o0 = linkOffset(f0, lead0);
        const o1 = linkOffset(f, lead1);
        if (o0 !== null && o1 !== null && Math.abs(o1 - o0) > 0.5) {
          const track = after.tracks.find((t) => t.id === f.trackId)?.name ?? 'its track';
          fail(
            `${body.type === 'closeGaps' ? 'Closing the gaps' : 'A ripple delete'} on "${track}" would pull the separate audio of ${clipLabel(after, lead1)} away from its picture. Move or delete the picture instead (its audio follows), or move that audio by hand first.`,
          );
        }
      }
      continue;
    }
    if (!lead0 || lead0 === lead1) continue;
    if (!lead1) {
      if (body.type === 'rippleDelete') changed.set(f.id, null);
      else {
        const next = { ...f, editedBy: ctx.author };
        delete next.linkedTo;
        changed.set(f.id, next);
      }
      continue;
    }
    if (lead1.mediaId !== lead0.mediaId) {
      const next = { ...f, editedBy: ctx.author };
      delete next.linkedTo;
      changed.set(f.id, next);
      continue;
    }
    const off = linkOffset(f, lead0);
    const off1 = linkOffset(f, lead1);
    let next: Clip;
    if (off === null || off1 === null) {
      // A held or reversed picture: the sound only follows its moves.
      next = { ...f, start: f.start + (lead1.start - lead0.start), editedBy: ctx.author };
    } else if (sameTiming(lead0, lead1)) {
      // Moved only: the same shift (exact, no rounding).
      next = { ...f, start: f.start + (lead1.start - lead0.start), editedBy: ctx.author };
    } else if (f.in === lead0.in && f.out === lead0.out && f.length === lead0.length && f.speed === lead0.speed && sameCurve(f.curve, lead0.curve) && Math.abs(off) < 0.5) {
      // The whole sound of the picture: it takes the picture's timing exactly.
      next = { ...f, start: lead1.start, in: lead1.in, out: lead1.out, editedBy: ctx.author };
      if (lead1.length !== undefined) next.length = lead1.length;
      else delete next.length;
      if (lead1.speed !== undefined) next.speed = lead1.speed;
      else delete next.speed;
      if (lead1.curve) next.curve = lead1.curve;
      else delete next.curve;
    } else if (lead1.curve) {
      // A piece under a picture with a speed curve: its own source frames, played along the part of
      // the picture's curve that shows them (edges that lined up follow the picture's trims).
      let inF = f.in;
      let outF = f.out;
      if (f.in === lead0.in && lead1.in < outF) inF = lead1.in;
      if (f.out === lead0.out && lead1.out > inF) outF = lead1.out;
      const t0 = timelinePos(lead1, inF) - lead1.start;
      const t1 = timelinePos(lead1, outF) - lead1.start;
      const length = Math.max(1, Math.round(t1 - t0));
      // The picture's curve between those frames, its scale kept; the piece starts on its own first frame.
      const curve = curvePart(lead1, t0, t1).curve;
      delete curve.lead;
      next = { ...f, in: inF, out: outF, start: Math.round(lead1.start + t0 + off), length, curve, editedBy: ctx.author };
      delete next.speed;
    } else {
      // A piece: its own source frames, edges that lined up follow the picture's trims.
      let inF = f.in;
      let outF = f.out;
      if (f.in === lead0.in && lead1.in < outF) inF = lead1.in;
      if (f.out === lead0.out && lead1.out > inF) outF = lead1.out;
      const speed = clipSpeed(lead1);
      next = { ...f, in: inF, out: outF, start: Math.round(lead1.start + (inF - lead1.in) / speed + off), editedBy: ctx.author };
      delete next.curve;
      if (lead1.speed !== undefined) next.speed = lead1.speed;
      else delete next.speed;
      const span = outF - inF;
      if (Math.abs(speed - 1) < 1e-9 && lead1.speed === undefined) delete next.length;
      else next.length = Math.max(1, Math.round(span / speed));
    }
    delete next.speedShift;
    next = fitFades(normalizeTiming(next));
    assertSourceRange(after, next);
    if (next.start === f.start && sameTiming(next, f)) continue;
    changed.set(f.id, next);
  }
  // Sounds this edit made (a split, a freeze) are checked with the ones that followed.
  for (const f of after.clips) if (f.linkedTo && !was.has(f.id) && !changed.has(f.id) && body.type !== 'detachAudio' && body.type !== 'addClip') changed.set(f.id, f);
  if (changed.size === 0) return after;
  // Removed sounds take their comments to history, like any deleted clip.
  const gone = new Set([...changed].filter(([, f]) => !f).map(([id]) => id));
  const base = gone.size ? archiveCommentsOnClips(after, gone, 'clip-deleted', 'Its picture was deleted and the gap closed, so its separate audio went too.', ctx) : after;
  const clips = base.clips.flatMap((c) => (changed.has(c.id) ? (changed.get(c.id) ? [changed.get(c.id)!] : []) : [c]));
  const out = { ...base, clips };
  if (base.clips === after.clips) {
    // The next command of a batch looks these clips up too: index them from `now`, changed only where they changed.
    const index = new Map(now);
    for (const [id, f] of changed) {
      if (f) index.set(id, f);
      else index.delete(id);
    }
    byIdCache.set(clips, index);
  }
  const tracks = new Set<string>();
  for (const f of changed.values()) {
    if (!f) continue;
    tracks.add(f.trackId);
    const picture = now.get(f.linkedTo!) ?? f;
    if (f.start < 0) fail(`The separate audio of ${clipLabel(out, picture)} can't move before the beginning of the timeline. Move the picture later.`);
  }
  // A sound that moved must not overlap anything on its track: one sorted sweep per track (not
  // every changed sound against every clip, which a batch of many deletes made slow).
  for (const trackId of tracks) {
    const list = clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start);
    let furthest: Clip | null = null;
    for (const c of list) {
      if (furthest && c.start < clipEnd(furthest)) {
        const f = changed.get(c.id) ? c : changed.get(furthest.id) ? furthest : null;
        if (f) {
          const other = f === c ? furthest : c;
          const picture = now.get(f.linkedTo!) ?? f;
          const track = out.tracks.find((t) => t.id === trackId)?.name ?? 'its track';
          fail(`The separate audio of ${clipLabel(out, picture)} would overlap ${clipTitle(out, other)} on "${track}". Move or trim that clip first.`);
        }
      }
      if (!furthest || clipEnd(c) > clipEnd(furthest)) furthest = c;
    }
  }
  return out;
}

const sameWords = (a: readonly [number, number][] | undefined, b: readonly [number, number][] | undefined) =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((w, i) => w[0] === b![i][0] && w[1] === b![i][1]);

/**
 * Keep auto captions on their footage (core/captions.ts): ONE mapping. After an edit,
 * a caption whose footage clip changed (or whose link this edit made) is placed again from its
 * link: moves, trims, slips, speed changes, splits and ripples of the footage keep each word on
 * the same picture. A trim that cuts all of a caption's footage away removes it (undo brings it
 * back); one that cuts part of it hides those words. The footage clip deleted: a ripple delete
 * takes its captions too (their time is gone), any other delete leaves them where they are,
 * unlinked; footage replaced by another file unlinks them. A held or reversed clip: its captions
 * only follow its moves. A caption moved by hand keeps its link that far from its footage; one
 * trimmed by hand is unlinked (you took over its timing). A caption that would overlap another clip
 * on its track refuses the whole edit, naming that clip.
 */
function syncCaptions(before: Doc, after: Doc, body: CommandBody, ctx: ApplyContext): Doc {
  if (after === before || body.type === 'batch' || !after.clips.some((c) => c.caption || c.hiddenCaptions)) return after;
  const was = clipsById(before.clips);
  const now = clipsById(after.clips);
  const changed = new Map<string, Clip | null>();
  /** Captions whose footage is all trimmed away: kept hidden with the clip they were spoken in, by its id. */
  const hide = new Map<string, Clip[]>();
  for (const c of after.clips) {
    const link = c.caption;
    if (!link) continue;
    const c0 = was.get(c.id);
    const lead0 = was.get(c0?.caption?.clip ?? link.clip);
    const lead1 = now.get(link.clip);
    const selfChanged = c0 !== c;
    const linkChanged = !c0 || c0.caption !== link;
    const leadChanged = lead0 !== lead1;
    if (!selfChanged && !leadChanged) continue;
    const unlink = () => {
      const n = { ...c };
      delete n.caption;
      changed.set(c.id, n);
    };
    if (!lead1) {
      if (body.type === 'rippleDelete') changed.set(c.id, null);
      else unlink();
      continue;
    }
    if (lead0 && lead1.mediaId !== lead0.mediaId) {
      unlink();
      continue;
    }
    if (!leadChanged && !linkChanged && c0) {
      // The caption itself was changed by this edit (its footage was not).
      if (c.in === c0.in && c.out === c0.out && c.start !== c0.start) {
        const shift = (link.shift ?? 0) + c.start - c0.start;
        const next: CaptionLink = { ...link };
        if (shift) next.shift = shift;
        else delete next.shift;
        changed.set(c.id, { ...c, caption: next });
      } else if (c.in !== c0.in || c.out !== c0.out) unlink();
      continue;
    }
    if (lead1.hold || lead1.reverse) {
      // A held or reversed picture has no forward footage to follow: its captions follow its moves.
      if (lead0 && lead0.start !== lead1.start && !selfChanged) changed.set(c.id, { ...c, start: c.start + lead1.start - lead0.start });
      continue;
    }
    const placed = placeCaption(link, lead1);
    if (!placed) {
      // All its footage is trimmed away: it waits, hidden, with its clip (it comes back when the clip grows).
      changed.set(c.id, null);
      hide.set(lead1.id, [...(hide.get(lead1.id) ?? []), c]);
      continue;
    }
    if (placed.start === c.start && placed.in === c.in && placed.out === c.out && sameWords(placed.words, c.words)) continue;
    changed.set(c.id, { ...c, start: placed.start, in: placed.in, out: placed.out, words: placed.words });
  }
  // Hidden captions of clips this edit changed: those whose footage shows again come back.
  const restore: Clip[] = [];
  const leadUpdate = new Map<string, Clip[] | null>();
  for (const lead of after.clips) {
    const stash = lead.hiddenCaptions;
    const add = hide.get(lead.id) ?? [];
    if (!stash?.length && !add.length) continue;
    const keep: Clip[] = [];
    const lead0 = was.get(lead.id);
    if (lead0 && lead0.mediaId !== lead.mediaId) {
      // Other footage now: its hidden captions were about the old file.
      if (stash?.length) leadUpdate.set(lead.id, null);
      continue;
    }
    if (stash?.length && lead0 !== lead) {
      if (lead.hold || lead.reverse) keep.push(...stash);
      else
        for (const h of stash) {
          const placed = h.caption ? placeCaption(h.caption, lead) : null;
          if (placed && !now.has(h.id)) restore.push({ ...h, start: placed.start, in: placed.in, out: placed.out, words: placed.words });
          else keep.push(h);
        }
    } else keep.push(...(stash ?? []));
    keep.push(...add);
    if (keep.length !== (stash?.length ?? 0) || add.length || keep.some((h, i) => h !== stash?.[i])) leadUpdate.set(lead.id, keep.length ? keep : null);
  }
  if (changed.size === 0 && leadUpdate.size === 0) return after;
  const gone = new Set([...changed].filter(([, f]) => !f).map(([id]) => id));
  const base = gone.size ? archiveCommentsOnClips(after, gone, 'cut-away', 'Its footage was trimmed away, so its caption is hidden with its clip.', ctx) : after;
  let clips = base.clips.flatMap((c) => {
    let x = changed.has(c.id) ? changed.get(c.id) : c;
    if (!x) return [];
    if (leadUpdate.has(c.id)) {
      x = { ...x };
      const list = leadUpdate.get(c.id);
      if (list) x.hiddenCaptions = list;
      else delete x.hiddenCaptions;
    }
    return [x];
  });
  // A caption coming back where something else now is stays hidden.
  for (const r of restore) {
    const blocked = clips.some((o) => o.trackId === r.trackId && o.start < clipEnd(r) && r.start < clipEnd(o)) || !base.tracks.some((t) => t.id === r.trackId);
    if (blocked) {
      clips = clips.map((l) => (l.id === r.caption!.clip ? { ...l, hiddenCaptions: [...(l.hiddenCaptions ?? []), r] } : l));
      continue;
    }
    clips.push(r);
  }
  const out = { ...base, clips };
  const tracks = new Set<string>();
  for (const f of changed.values()) {
    if (!f) continue;
    tracks.add(f.trackId);
    if (f.start < 0) fail(`A caption of ${clipLabel(out, now.get(f.caption?.clip ?? '') ?? f)} can't move before the beginning of the timeline. Move the clip later.`);
  }
  for (const trackId of tracks) {
    const list = clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start);
    let furthest: Clip | null = null;
    for (const c of list) {
      if (furthest && c.start < clipEnd(furthest)) {
        const f = changed.get(c.id) ? c : changed.get(furthest.id) ? furthest : null;
        if (f) {
          const other = f === c ? furthest : c;
          const lead = now.get(f.caption?.clip ?? '');
          const track = out.tracks.find((t) => t.id === trackId)?.name ?? 'its track';
          fail(`The captions of ${lead ? clipLabel(out, lead) : 'that clip'} would overlap ${clipTitle(out, other)} on "${track}". Move or delete that caption first.`);
        }
      }
      if (!furthest || clipEnd(c) > clipEnd(furthest)) furthest = c;
    }
  }
  return out;
}

/**
 * A worded caption split at clip time `cut`: the words before the cut stay, the rest go to the new
 * half (`rightId`), each half with its own text and its own part of the link. Null when the words
 * can't be divided (no word times, or they don't match the text).
 */
function splitWordedCaption(c: Clip, cut: number, rightId: string, at?: number): [Clip, Clip] | null {
  const words = c.words;
  const tokens = captionTokens(c.text ?? '');
  if (!words?.length || tokens.length !== words.length || words.length < 2) return null;
  let k = at ?? words.findIndex(([a]) => a >= cut);
  if (k < 0) k = words.length;
  k = Math.max(1, Math.min(words.length - 1, k));
  const left: Clip = { ...c, text: tokensToText(tokens.slice(0, k)), words: words.slice(0, k) };
  const right: Clip = { ...c, id: rightId, text: tokensToText(tokens.slice(k)), words: words.slice(k) };
  if (c.caption) {
    const lw = c.caption.words.slice(0, k);
    const rw = c.caption.words.slice(k);
    // One cut in the footage: the left half shows until the first word of the right half starts.
    const cut = Math.max(c.caption.from + 1e-6, Math.min(c.caption.to - 1e-6, rw[0][0]));
    left.caption = { ...c.caption, to: cut, words: lw };
    right.caption = { ...c.caption, from: cut, words: rw };
  }
  return [left, right];
}

function applyOne(doc: Doc, body: CommandBody, ctx: ApplyContext): Doc {
  switch (body.type) {
    case 'setSettings': {
      // Size and frame rate can change at any time (core/projectSettings.ts): every time in the
      // project moves to the new rate, and pictures re-fit the new size. One undo step.
      const next = { ...doc.settings, ...body.settings };
      // A project someone named (a person, an agent, or the first video) is never named again by Cutroom.
      if (body.settings.name !== undefined) delete next.autoName;
      if (!(next.fps > 0) || !(next.width > 0) || !(next.height > 0)) fail('Size and frame rate must be positive.');
      if (!Number.isInteger(next.width) || !Number.isInteger(next.height)) fail('Size must be whole pixels.');
      let out = changeFrameRate(doc, next.fps, (c) => `${clipTitle(doc, c)} at ${formatTimecode(c.start, doc.settings.fps)}`);
      // Transitions that no longer fit (rounding moved a clip's footage) are shortened, as after any edit.
      out = tidyTransitions({ ...changeSize(out, next.width, next.height), settings: next });
      // The converted project must pass the same check as a project file (lengths, fades,
      // transitions, part edits, comments, History), so it always saves and reopens.
      if (out.settings.fps !== doc.settings.fps) {
        try {
          validateProjectFile({ schema: PROJECT_SCHEMA, version: 0, doc: out, history: [] });
        } catch (err) {
          if (!(err instanceof ProjectFileError)) throw err;
          fail(`The project would not save at ${fpsLabel(next.fps)} (${err.message.replace(/^[^:]*:\s*/, '').replace(/\.$/, '')}). Pick another frame rate.`);
        }
      }
      return out;
    }

    case 'addMedia': {
      assertUniqueId(doc.media.map((m) => m.id), body.media.id, 'Media');
      if (!(body.media.probe.durationSec > 0)) fail(`"${body.media.name}" has no duration.`);
      return { ...doc, media: [...doc.media, body.media] };
    }

    case 'removeMedia': {
      findMedia(doc, body.mediaId);
      if (doc.clips.some((c) => c.mediaId === body.mediaId)) {
        fail('This media is still used by clips on the timeline. Delete those clips first.');
      }
      const transcripts = doc.transcripts?.filter((t) => t.mediaId !== body.mediaId);
      const out: Doc = { ...doc, media: doc.media.filter((m) => m.id !== body.mediaId) };
      if (transcripts?.length) out.transcripts = transcripts;
      else delete out.transcripts;
      return out;
    }

    case 'setTranscript': {
      const media = findMedia(doc, body.transcript.mediaId);
      if (media.kind === 'image' || !media.probe.hasAudio) fail(`"${media.name}" has no audio to transcribe.`);
      // A budget for all the project's transcripts together, so the project file stays small.
      const others = (doc.transcripts ?? []).filter((t) => t.mediaId !== media.id).reduce((n, t) => n + t.words.length, 0);
      if (others + body.transcript.words.length > CAPTION_LIMITS.maxProjectWords) fail(`This project already keeps the transcripts of many hours of speech (${CAPTION_LIMITS.maxProjectWords.toLocaleString('en-US')} words at most). Make captions for a range, or remove media you no longer use.`);
      return { ...doc, transcripts: [...(doc.transcripts ?? []).filter((t) => t.mediaId !== media.id), body.transcript] };
    }

    case 'swapAnimation':
      // Animation clips: the render (or an edit's placeholder) in place, see core/animation.ts.
      return applySwapAnimation(doc, body.fromMediaId, body.media, ctx);

    case 'addTrack': {
      assertUniqueId(doc.tracks.map((t) => t.id), body.track.id, 'Track');
      if (!body.track.name.trim()) fail('A track needs a name.');
      if (!TRACK_KINDS.includes(body.track.kind)) {
        fail(`Unknown track kind "${body.track.kind}". Use one of: ${TRACK_KINDS.join(', ')}.`);
      }
      const tracks = [...doc.tracks];
      const index = body.index === undefined ? tracks.length : Math.max(0, Math.min(tracks.length, body.index));
      tracks.splice(index, 0, { ...body.track });
      return { ...doc, tracks };
    }

    case 'removeTrack': {
      const track = findTrack(doc, body.trackId);
      const clipIds = new Set(doc.clips.filter((c) => c.trackId === track.id).map((c) => c.id));
      let next = archiveCommentsOnClips(doc, clipIds, 'track-deleted', `Track "${track.name}" was deleted.`, ctx);
      next = {
        ...next,
        tracks: next.tracks.filter((t) => t.id !== track.id),
        clips: next.clips.filter((c) => c.trackId !== track.id),
      };
      return next;
    }

    case 'renameTrack': {
      findTrack(doc, body.trackId);
      const name = body.name.trim();
      if (!name) fail('A track needs a name.');
      // A name you type is yours: it no longer follows the track codes.
      return { ...doc, tracks: doc.tracks.map((t) => (t.id === body.trackId ? (({ autoName: _a, ...rest }) => ({ ...rest, name }))(t) : t)) };
    }

    case 'moveTrack': {
      const track = findTrack(doc, body.trackId);
      const rest = doc.tracks.filter((t) => t.id !== track.id);
      const index = Math.max(0, Math.min(rest.length, body.toIndex));
      rest.splice(index, 0, track);
      return { ...doc, tracks: rest };
    }

    case 'addClip': {
      const clip: Clip = { ...body.clip, editedBy: ctx.author };
      // Edits on part of a copied clip are set by whoever adds the copy.
      if (clip.rangeEdits) clip.rangeEdits = clip.rangeEdits.map((r) => ({ ...r, by: ctx.author }));
      assertUniqueId(doc.clips.map((c) => c.id), clip.id, 'Clip');
      assertInt(clip.start, 'Clip start');
      const track = findTrack(doc, clip.trackId);
      const media = clip.mediaId ? findMedia(doc, clip.mediaId) : null;
      assertCompatible(track, media);
      if (!media && clip.text === undefined) clip.text = '';
      // A copy of a clip doesn't take its hidden captions (they belong to the original).
      delete clip.hiddenCaptions;
      // A caption's link to its footage holds only where the footage puts it (a copy pasted elsewhere is on its own).
      if (clip.caption) {
        const lead = doc.clips.find((c) => c.id === clip.caption!.clip);
        const placed = lead && !lead.hold && !lead.reverse ? placeCaption(clip.caption, lead) : null;
        if (!placed || placed.start !== clip.start || placed.in !== clip.in || placed.out !== clip.out) delete clip.caption;
      }
      assertSourceRange(doc, clip);
      assertClipTiming(clip);
      assertClipAudio(doc, clip);
      if (clip.transform || clip.crop || clip.fit || clip.opacity !== undefined || clip.background) {
        if (media?.kind === 'audio') fail(`"${media.name}" is audio; it has no picture to place.`);
        if (!media && (clip.crop || clip.fit || clip.opacity !== undefined || clip.background)) fail('Captions and text only have a position and size (the rest is their style).');
        assertClipFrame(clip);
      }
      assertNoOverlap(doc, clip.trackId, clip.start, clipEnd(clip));
      const added = { ...doc, clips: [...doc.clips, clip] };
      // A project made from a template gives new footage its house color and crossfade
      // (core/templates.ts). Each is skipped when it can't apply; the clip is added either way.
      let out = added;
      for (const cmd of body.house ? houseCommands(added, clip) : []) {
        try {
          out = applyOne(out, cmd, ctx);
        } catch (e) {
          if (!(e instanceof CommandError)) throw e;
        }
      }
      return out;
    }

    case 'moveClip': {
      const clip = findClip(doc, body.clipId);
      assertInt(body.start, 'Clip start');
      const track = findTrack(doc, body.trackId);
      assertNotPictureToSound(doc, clip, track);
      assertCompatible(track, clip.mediaId ? findMedia(doc, clip.mediaId) : null);
      assertNoOverlap(doc, track.id, body.start, body.start + clipLength(clip), [clip.id]);
      return replaceClip(doc, { ...clip, trackId: track.id, start: body.start, editedBy: ctx.author });
    }

    case 'moveClips': {
      if (body.moves.length === 0) fail('Nothing to move.');
      const ids = body.moves.map((m) => m.clipId);
      if (new Set(ids).size !== ids.length) fail('A clip is listed twice in one move.');
      const moved = new Map<string, Clip>();
      for (const m of body.moves) {
        const clip = findClip(doc, m.clipId);
        assertInt(m.start, 'Clip start');
        const track = findTrack(doc, m.trackId);
        assertNotPictureToSound(doc, clip, track);
        assertCompatible(track, clip.mediaId ? findMedia(doc, clip.mediaId) : null);
        if (m.start < 0) fail("A clip can't start before the beginning of the timeline. Move it later.");
        moved.set(clip.id, { ...clip, trackId: track.id, start: m.start, editedBy: ctx.author });
      }
      const clips = doc.clips.map((c) => moved.get(c.id) ?? c);
      // Every moved clip against everything else, including the other moved clips.
      for (const m of moved.values()) {
        for (const other of clips) {
          if (other.id === m.id || other.trackId !== m.trackId) continue;
          if (m.start < clipEnd(other) && other.start < clipEnd(m)) fail('The clips would overlap other clips on the same track. Move them to a free spot or another track.');
        }
      }
      return { ...doc, clips };
    }

    case 'insertClips': {
      const plan = planInsertClips(doc, body.clipIds, body.targetId, body.side);
      if (plan.unchanged) fail(`${plan.moved.length === 1 ? `${clipTitle(doc, findClip(doc, plan.moved[0].clipId))} is` : 'The clips are'} already right ${body.side} ${clipLabel(doc, findClip(doc, body.targetId))}.`);
      return withInsertPlan(doc, plan, ctx);
    }

    case 'trimClip': {
      const clip = findClip(doc, body.clipId);
      assertInt(body.delta, 'Trim amount');
      if (body.delta === 0) fail('Trim amount is zero.');
      let next: Clip = fitFades(normalizeTiming(trimmed(clip, body.edge, body.delta, ctx)));
      // A freeze frame's keyframes count from its start: trimming the start keeps them in place.
      if (clip.hold && clip.keyframes && body.edge === 'start') next = { ...next, keyframes: shiftKeys(clip.keyframes, -body.delta) };
      // A caption with word times trimmed by hand keeps every word of its text on screen (a start
      // handle dragged far right once left a caption one frame long with all its words hidden, so it
      // looked deleted). Its stored word times stay as they are: wordTimes() shows a cut-off word at
      // the caption's edge, and a caption dragged back longer has every word on its own frame again.
      assertSourceRange(doc, next);
      assertNoOverlap(doc, next.trackId, next.start, clipEnd(next), [clip.id]);
      const how = body.edge === 'start' ? 'start of the clip trimmed' : 'end of the clip trimmed';
      return reconcileClipComments(replaceClip(doc, next), next, ctx, how);
    }

    case 'splitClip': {
      const clip = findClip(doc, body.clipId);
      assertInt(body.at, 'Split point');
      assertUniqueId(doc.clips.map((c) => c.id), body.newClipId, 'Clip');
      if (clip.linkedTo && body.at === clipEnd(clip)) {
        // A detached sound already split there with its picture (split all, or a script that
        // splits the picture and then its sound): the piece after the cut takes the new id.
        const piece = doc.clips.find((c) => c.linkedTo && c.id !== clip.id && c.trackId === clip.trackId && c.mediaId === clip.mediaId && c.start === body.at && c.in === clip.out && !c.reverse);
        if (piece) {
          return {
            ...doc,
            clips: doc.clips.map((c) => (c.id === piece.id ? { ...c, id: body.newClipId, editedBy: ctx.author } : c)),
            comments: doc.comments.map((c) => renameNoteClip(c, piece.id, body.newClipId)),
          };
        }
      }
      if (body.at <= clip.start || body.at >= clipEnd(clip)) {
        fail('The split point must be inside the clip. Put the playhead inside the clip.');
      }
      // A caption with word times: each half gets its own words.
      if (!clip.mediaId && clip.words?.length) {
        const halves = splitWordedCaption(clip, clip.in + (body.at - clip.start), body.newClipId);
        const [lt, rt] = splitTiming(clip, body.at - clip.start);
        if (halves) {
          const left: Clip = { ...halves[0], in: lt.in, out: lt.out, editedBy: ctx.author };
          const right: Clip = { ...halves[1], start: body.at, in: rt.in, out: rt.out, editedBy: ctx.author };
          const clips = doc.clips.flatMap((c) => (c.id === clip.id ? [left, right] : [c]));
          const comments = doc.comments.map((c) => splitNote(c, clip, left, right));
          return { ...doc, clips, comments };
        }
      }
      const [leftPart, rightPart] = splitTiming(clip, body.at - clip.start);
      // The fade-in stays on the left half and the fade-out on the right half.
      // Each half keeps only the part edits on its own footage.
      const left: Clip = keepOwnRanges(doc, fitFades({ ...leftPart, fadeOut: undefined, transitionOut: undefined, editedBy: ctx.author }));
      const right: Clip = keepOwnRanges(doc, fitFades({ ...rightPart, id: body.newClipId, start: body.at, fadeIn: undefined, transitionIn: undefined, editedBy: ctx.author }));
      // Both halves keep every keyframe (so each animates exactly as before); a freeze frame's count from its start.
      if (clip.hold && clip.keyframes) right.keyframes = shiftKeys(clip.keyframes, -(body.at - clip.start));
      // Keep the file clean: no undefined transition keys.
      if (!left.transitionOut) delete left.transitionOut;
      if (!right.transitionIn) delete right.transitionIn;
      // How far its speed rippled the clips after it belongs to the whole clip, not to either half:
      // resetting a half's speed leaves the other clips where they are.
      delete left.speedShift;
      delete right.speedShift;
      const clips: Clip[] = [];
      for (const c of doc.clips) {
        if (c.id === clip.id) clips.push(left, right);
        else clips.push(c);
      }
      // Its detached sound splits at the same time, so each half keeps its own sound in sync.
      const soundSplits = new Map<string, [Clip, Clip]>();
      const taken = new Set(clips.map((c) => c.id));
      for (const f of doc.clips) {
        if (f.linkedTo !== clip.id) continue;
        // Where this piece plays the frame the picture is cut at (its offset kept).
        const off = linkOffset(f, clip);
        const cut = off === null ? body.at : Math.round(body.at + off);
        if (cut <= f.start) {
          // Wholly after the cut: it belongs to the right half now.
          clips.splice(clips.findIndex((c) => c.id === f.id), 1, { ...f, linkedTo: right.id, editedBy: ctx.author });
          continue;
        }
        if (cut >= clipEnd(f)) continue; // wholly before: it stays with the left half
        let id = `${body.newClipId.slice(0, 40)}-sound`;
        for (let n = 2; taken.has(id); n += 1) id = `${body.newClipId.slice(0, 40)}-sound${n}`;
        taken.add(id);
        const [fl, fr] = splitTiming(f, cut - f.start);
        const soundLeft: Clip = keepOwnRanges(doc, fitFades({ ...fl, fadeOut: undefined, editedBy: ctx.author }));
        const soundRight: Clip = keepOwnRanges(doc, fitFades({ ...fr, id, start: cut, fadeIn: undefined, linkedTo: right.id, editedBy: ctx.author }));
        for (const c of [soundLeft, soundRight]) {
          if (c.fadeIn === undefined) delete c.fadeIn;
          if (c.fadeOut === undefined) delete c.fadeOut;
        }
        clips.splice(clips.findIndex((c) => c.id === f.id), 1, soundLeft, soundRight);
        soundSplits.set(f.id, [soundLeft, soundRight]);
      }
      // Its captions: a caption wholly after the cut goes to the right half, one across
      // the cut is split between its words. (Their places are worked out again by syncCaptions.)
      // Hidden ones (footage trimmed away) go with the half whose footage they are in.
      if (clip.hiddenCaptions?.length) {
        const cutAt = sourcePos(clip, body.at);
        const toLeft = clip.hiddenCaptions.filter((h) => clip.hold || clip.reverse || (h.caption?.from ?? 0) < cutAt);
        const toRight = clip.hiddenCaptions.filter((h) => !toLeft.includes(h)).map((h) => ({ ...h, caption: { ...h.caption!, clip: right.id } }));
        if (toLeft.length) left.hiddenCaptions = toLeft;
        else delete left.hiddenCaptions;
        if (toRight.length) right.hiddenCaptions = toRight;
        else delete right.hiddenCaptions;
      }
      if (!clip.hold && !clip.reverse && doc.clips.some((c) => c.caption?.clip === clip.id)) {
        const cutSrc = sourcePos(clip, body.at);
        let n = 0;
        for (const cap of doc.clips) {
          if (cap.caption?.clip !== clip.id) continue;
          const link = cap.caption;
          const at = clips.findIndex((c) => c.id === cap.id);
          if (link.from >= cutSrc - 1e-6) {
            clips.splice(at, 1, { ...cap, caption: { ...link, clip: right.id } });
            continue;
          }
          if (link.to <= cutSrc + 1e-6) continue;
          // Across the cut: split it at the first word spoken after the cut, on its own words.
          const k = link.words.findIndex(([a]) => a >= cutSrc);
          if (k <= 0) {
            if (k === 0) clips.splice(at, 1, { ...cap, caption: { ...link, clip: right.id } });
            continue;
          }
          let id = `${body.newClipId.slice(0, 40)}-cap`;
          while (taken.has(id)) id = `${body.newClipId.slice(0, 40)}-cap${(n += 1) + 1}`;
          taken.add(id);
          const halves = splitWordedCaption(cap, 0, id, k);
          if (!halves) continue;
          const r = halves[1];
          clips.splice(at, 1, halves[0], { ...r, caption: { ...r.caption!, clip: right.id }, editedBy: ctx.author });
        }
      }
      // Comments follow the half whose source holds them (a held frame keeps them on
      // the left). A range is clamped to the end of that half's source.
      // A range the cut crosses now crosses the two halves.
      const comments = doc.comments.map((c) => {
        let next = splitNote(c, clip, left, right);
        for (const id of noteClipIds(next)) {
          const sound = soundSplits.get(id);
          if (sound) next = splitNote(next, doc.clips.find((x) => x.id === id)!, sound[0], sound[1]);
        }
        return next;
      });
      return { ...doc, clips, comments };
    }

    case 'deleteClip': {
      const clip = findClip(doc, body.clipId);
      const next = archiveCommentsOnClips(
        doc,
        new Set([clip.id]),
        'clip-deleted',
        `Clip ${clipLabel(doc, clip)} was deleted.`,
        ctx,
      );
      return { ...next, clips: next.clips.filter((c) => c.id !== clip.id) };
    }

    case 'rippleDelete': {
      if (body.clipIds.length === 0) fail('Nothing to delete.');
      if (new Set(body.clipIds).size !== body.clipIds.length) fail('A clip is listed twice.');
      const gone = body.clipIds.map((id) => findClip(doc, id));
      const goneIds = new Set(gone.map((c) => c.id));
      let next = archiveCommentsOnClips(
        doc,
        goneIds,
        'clip-deleted',
        gone.length === 1 ? `Clip ${clipLabel(doc, gone[0])} was deleted.` : `${gone.length} clips were deleted.`,
        ctx,
      );
      // Each remaining clip moves left by the length of the deleted clips before it on its track.
      const clips = next.clips
        .filter((c) => !goneIds.has(c.id))
        .map((c) => {
          const shift = gone.filter((g) => g.trackId === c.trackId && g.start < c.start).reduce((sum, g) => sum + clipLength(g), 0);
          return shift > 0 ? { ...c, start: c.start - shift, editedBy: ctx.author } : c;
        });
      next = { ...next, clips };
      return next;
    }

    case 'closeGaps': {
      const track = findTrack(doc, body.trackId);
      const onTrack = doc.clips.filter((c) => c.trackId === track.id).sort((a, b) => a.start - b.start);
      const moved = new Map<string, Clip>();
      let at = 0;
      for (const c of onTrack) {
        if (c.start !== at) moved.set(c.id, { ...c, start: at, editedBy: ctx.author });
        at += clipLength(c);
      }
      if (moved.size === 0) fail(`Track "${track.name}" has no gaps to close.`);
      return { ...doc, clips: doc.clips.map((c) => moved.get(c.id) ?? c) };
    }

    case 'slipClip': {
      const clip = findClip(doc, body.clipId);
      assertInt(body.delta, 'Slip amount');
      if (body.delta === 0) fail('Slip amount is zero.');
      if (!clip.mediaId) fail(`${isA(doc, clip)}; it has no footage to shift.`);
      const next: Clip = { ...clip, in: clip.in + body.delta, out: clip.out + body.delta, editedBy: ctx.author };
      assertSourceRange(doc, next);
      return reconcileClipComments(replaceClip(doc, next), next, ctx, 'the clip was slipped');
    }

    case 'replaceClipSource': {
      const clip = findClip(doc, body.clipId);
      const media = findMedia(doc, body.mediaId);
      const swapped = swapSource(doc, clip, media, body.in, body.out, ctx);
      const out = swapped.doc;
      let next = swapped.next;
      // A new source range at the same length is a new speed.
      if (next.speed !== undefined && next.length !== undefined) next.speed = (next.out - next.in) / next.length;
      // A speed curve is fitted to the new source range.
      if (next.curve) next.curve = fitCurve(next.curve, next.out - next.in);
      next = remapKeyframes(clip, remapRanges(clip, next));
      assertNoOverlap(doc, next.trackId, next.start, clipEnd(next), [clip.id]);
      return replaceClip(out, next);
    }

    case 'replaceClipMedia': {
      const clip = findClip(doc, body.clipId);
      if (!clip.mediaId) fail(`${isA(doc, clip)}; it has no media to replace (change its text instead).`);
      const media = findMedia(doc, body.mediaId);
      if (media.id === clip.mediaId) fail('The clip already uses that media. Pick a different file.');
      const plan = replacePlan(doc, clip, media, body.length ?? 'clip');
      // The swap itself (comments on the clip go to history, settings the new media cannot use are dropped).
      const swapped = swapSource(doc, clip, media, plan.in, plan.out, ctx);
      let out = swapped.doc;
      // The timeline length: the old one (same speed), or what the new source gives at the clip's speed.
      let next: Clip = { ...swapped.next };
      if (clip.hold) next.length = clipLength(clip);
      else if (plan.timelineLength === plan.out - plan.in && (clip.speed === undefined || clip.speed === 1)) {
        delete next.length;
        delete next.speed;
      } else {
        next.length = plan.timelineLength;
        // A speed curve stays (fitted to the new source range); otherwise the speed stays.
        if (clip.curve) {
          next.curve = fitCurve(clip.curve, next.out - next.in);
          delete next.speed;
        } else next.speed = clip.speed ?? clipSpeed(clip);
      }
      next = remapKeyframes(clip, remapRanges(clip, fitFades(normalizeTiming(next))));
      assertClipTiming(next);
      out = replaceClip(out, next);
      // "Use the new clip's full length": the rest of the track moves with the clip's end.
      if (plan.ripple) out = shiftAfter(out, clip.trackId, clipEnd(clip), clipEnd(next) - clipEnd(clip), clip.id, ctx);
      assertNoOverlap(out, next.trackId, next.start, clipEnd(next), [next.id]);
      return out;
    }

    case 'fillSlots': {
      if (!body.fills.length) fail('Pick at least one slot.');
      // In timeline order, each where the ones before it left it.
      const order = new Map(doc.clips.map((c) => [c.id, c.start]));
      return [...body.fills].sort((a, b) => (order.get(a.clipId) ?? 0) - (order.get(b.clipId) ?? 0)).reduce((d, f) => fillSlot(d, f, ctx), doc);
    }

    case 'setSlotFit': {
      const ids = new Set(body.clipIds);
      for (const id of ids) if (!isSlot(findClip(doc, id))) fail('That clip is not a slot of a template.');
      return { ...doc, clips: doc.clips.map((c) => (ids.has(c.id) && c.slot!.fit !== body.fit ? { ...c, slot: { ...c.slot!, fit: body.fit } } : c)) };
    }

    case 'resetClipEdit': {
      const clip = findClip(doc, body.clipId);
      if (editValue(clip, body.edit) === undefined) fail(`${isA(doc, clip)}; it has no ${EDIT_LABEL[body.edit]} to reset.`);
      const id = clip.id;
      const reset: Record<EditKey, CommandBody> = {
        look: { type: 'setClipAdjust', clipId: id, adjust: null, filter: null },
        // Back to normal speed, the way it was set: the clips after it move back only if they moved for it.
        // (Speed is handled below: back to normal, and the clips after it back where they were.)
        speed: { type: 'setClipSpeed', clipId: id, speed: 1, ripple: false },
        reverse: { type: 'reverseClip', clipId: id, reverse: false },
        position: clip.mediaId ? { type: 'setClipFrame', clipId: id, transform: null, fit: 'fit' } : { type: 'setClipFrame', clipId: id, transform: null },
        crop: { type: 'setClipFrame', clipId: id, crop: null },
        opacity: { type: 'setClipFrame', clipId: id, opacity: 1 },
        background: { type: 'setClipFrame', clipId: id, background: null },
        transitionIn: { type: 'setClipTransition', clipId: id, edge: 'in', kind: null },
        transitionOut: { type: 'setClipTransition', clipId: id, edge: 'out', kind: null },
        volume: { type: 'setClipAudio', clipId: id, volume: 1, muted: false },
        fades: { type: 'setClipAudio', clipId: id, fadeIn: 0, fadeOut: 0 },
        style: { type: 'setTextStyle', clipId: id, style: null },
        mask: { type: 'setMask', clipId: id, mask: null },
        border: { type: 'setFrameStyle', clipId: id, style: null },
        chromaKey: { type: 'setChromaKey', clipId: id, key: null },
        removeBg: { type: 'setRemoveBackground', clipId: id, on: false },
      };
      // Its keyframes go with it: a Reset takes the whole edit off.
      const keyed = KEY_PROPS.filter((p) => KEY_EDIT[p] === body.edit && keysOf(clip, p));
      if (keyed.length) {
        const bare = withKeys(clip, Object.fromEntries(keyed.map((p) => [p, null])));
        doc = replaceClip(doc, { ...bare, editedBy: ctx.author });
        if (editValue(bare, body.edit) === undefined) return doc;
      }
      if (body.edit !== 'speed') return applyCommand(doc, reset[body.edit], ctx);
      // Speed: normal speed without moving anything, then the clips after it move back by exactly
      // what its speed changes moved them, so the layout before the first speed edit comes back.
      const shift = clip.speedShift ?? 0;
      let out = shift !== 0 ? shiftAfter(doc, clip.trackId, clipEnd(clip), -shift, clip.id, ctx) : doc;
      out = applyOne(out, reset.speed, ctx);
      const after = out.clips.find((c) => c.id === clip.id)!;
      assertNoOverlap(out, after.trackId, after.start, clipEnd(after), [after.id]);
      // The clips after it may have been moved by hand since: they must still fit where they go back to.
      const onTrack = out.clips.filter((c) => c.trackId === clip.trackId).sort((a, b) => a.start - b.start);
      for (let i = 0; i < onTrack.length; i += 1) {
        if (onTrack[i].start < 0 || (i > 0 && onTrack[i].start < clipEnd(onTrack[i - 1]))) {
          fail("Later clips were moved since the speed changed, so they can't all go back. Set the speed to 1× instead.");
        }
      }
      return out;
    }

    case 'setRangeEdit': {
      const value = rangeValue(body.edit, body.value);
      const has = doc.clips.filter((c) => c.rangeEdits?.some((r) => r.id === body.id));
      if (!body.parts) {
        // Only the value changes; the pieces keep the footage they cover.
        if (!has.length) fail('That adjustment is gone (it may have been reset or its clips deleted). Mark the range again to make a new one.');
        const kind = has[0].rangeEdits!.find((r) => r.id === body.id)!.edit;
        if (kind !== body.edit) fail(`That adjustment is a ${RANGE_KIND_WORDS[kind]} adjustment, not a ${RANGE_KIND_WORDS[body.edit]} adjustment. Change its ${RANGE_KIND_WORDS[kind]} instead.`);
        const ids = new Set(has.map((c) => c.id));
        return {
          ...doc,
          clips: doc.clips.map((c) => (ids.has(c.id) ? { ...c, rangeEdits: c.rangeEdits!.map((r) => (r.id === body.id ? { id: r.id, edit: r.edit, from: r.from, to: r.to, by: ctx.author, ...value } : r)) } : c)),
        };
      }
      if (body.parts.length === 0) fail('Nothing to change.');
      if (new Set(body.parts.map((p) => p.clipId)).size !== body.parts.length) fail('A clip is listed twice in one edit. List each clip once.');
      // The edit is replaced as a whole: its old pieces go, the new ones are made from the parts.
      const pieces = new Map<string, RangeEdit>();
      for (const part of body.parts) {
        const clip = findClip(doc, part.clipId);
        if (!rangeKindsFor(doc, clip).includes(body.edit)) fail(rangeRefusal(doc, clip, body.edit));
        if (part.end <= part.start) fail('The range must end after it starts.');
        const src = sourceRangeFor(clip, part.start, part.end);
        if (!src) fail(`${shortRange(part.start, part.end, doc.settings.fps)} is not on ${clipLabel(doc, clip)}. Pick times inside the clip.`);
        const others = (clip.rangeEdits ?? []).filter((r) => r.id !== body.id);
        if (others.length >= MAX_RANGE_EDITS) fail(`${clipTitle(doc, clip)} ${RANGE_LIMIT.clip}`);
        pieces.set(clip.id, { id: body.id, edit: body.edit, ...src, by: ctx.author, ...value });
      }
      if (body.onTrack !== undefined) {
        findTrack(doc, body.onTrack);
        if (body.parts.some((p) => findClip(doc, p.clipId).trackId !== body.onTrack)) fail('Every piece of the adjustment must be on the track being changed.');
      }
      return {
        ...doc,
        clips: doc.clips.map((c) => {
          const piece = pieces.get(c.id);
          const had = c.rangeEdits?.some((r) => r.id === body.id);
          if (!piece && !had) return c;
          // Changing one track only: pieces of this edit on other tracks stay where they are (with the new value).
          if (!piece && body.onTrack !== undefined && c.trackId !== body.onTrack) {
            return { ...c, rangeEdits: c.rangeEdits!.map((r) => (r.id === body.id ? { id: r.id, edit: r.edit, from: r.from, to: r.to, by: ctx.author, ...value } : r)) };
          }
          const list = (c.rangeEdits ?? []).filter((r) => r.id !== body.id);
          if (piece) list.push(piece);
          const next = { ...c };
          if (list.length) next.rangeEdits = list;
          else delete next.rangeEdits;
          return next;
        }),
      };
    }

    case 'removeRangeEdit': {
      if (!doc.clips.some((c) => c.rangeEdits?.some((r) => r.id === body.id))) fail('That adjustment is already gone.');
      return {
        ...doc,
        clips: doc.clips.map((c) => {
          if (!c.rangeEdits?.some((r) => r.id === body.id)) return c;
          const next = { ...c };
          const list = c.rangeEdits.filter((r) => r.id !== body.id);
          if (list.length) next.rangeEdits = list;
          else delete next.rangeEdits;
          return next;
        }),
      };
    }

    case 'setKeyframes': {
      const clip = findClip(doc, body.clipId);
      const allowed = keyPropsFor(doc, clip);
      const props = KEY_PROPS.filter((p) => p in body.keyframes);
      if (!props.length) fail('Name at least one property to set keyframes on.');
      for (const p of props) {
        if (allowed.includes(p)) continue;
        if (p === 'volume') fail(clip.hold ? 'A freeze frame has no audio.' : `${isA(doc, clip)}; it has no audio to animate here.`);
        fail(`${isA(doc, clip)}; only video and images have a picture to animate.`);
      }
      const next = withKeys(clip, body.keyframes as Partial<Record<KeyProp, { at: number; value: number; ease?: string }[] | null>>);
      if (keyCount(next) > MAX_KEYS_PER_CLIP) fail(`${clipTitle(doc, clip)} would have more than ${MAX_KEYS_PER_CLIP} keyframes, the most a clip can hold. Remove some first.`);
      for (const p of props) {
        const list = next.keyframes?.[p];
        if (!list) continue;
        for (let i = 1; i < list.length; i += 1) if (!(list[i].at > list[i - 1].at)) fail('Two keyframes of one property are at the same moment. Move one of them.');
      }
      return replaceClip(doc, { ...next, editedBy: ctx.author });
    }

    case 'setClipText': {
      const clip = findClip(doc, body.clipId);
      if (clip.mediaId) fail(`${isA(doc, clip)}; only captions and titles have text.`);
      const next: Clip = { ...clip, text: body.text, editedBy: ctx.author };
      // Auto captions keep their word times through a text edit (core/captions.ts, realignWords):
      // words that stayed keep their times, new ones share the time of the words they replaced.
      if (clip.words?.length) {
        const words = realignWords(clip.text ?? '', clip.words, body.text);
        if (words.length) next.words = words;
        else delete next.words;
        if (clip.caption) {
          // The link's footage times move the same way (then the caption is placed again from them).
          const link = realignWords(clip.text ?? '', clip.caption.words, body.text, false);
          if (words.length && link.length === words.length) next.caption = { ...clip.caption, words: link };
          else delete next.caption;
        }
      }
      return replaceClip(doc, next);
    }

    case 'setClipSpeed': {
      const clip = findClip(doc, body.clipId);
      if (!clip.mediaId) fail(`${isA(doc, clip)}; captions and titles have no speed (drag their edges to change how long they show).`);
      if (clip.hold) fail('A freeze frame has no speed; change its length instead.');
      if (clipKind(doc, clip) === 'image') fail(`${isA(doc, clip)}; a still has no speed (drag its edges to change how long it shows).`);
      if (!(body.speed >= MIN_SPEED && body.speed <= MAX_SPEED)) fail(`Speed must be between ${MIN_SPEED}x and ${MAX_SPEED}x.`);
      // Faster than 4x a clip plays a sped-up preview copy, which has no see-through background.
      if (body.speed > PREVIEW_COPY_SPEED + 1e-9 && isAnimationClip(doc, clip)) fail(ANIMATION_SPEED_REFUSAL);
      const oldLen = clipLength(clip);
      // The source range stays as it is (the rule allows the length's rounding: half the speed in
      // frames), so changing the speed back, or Reset, gives exactly the clip again; trims size the
      // source from the speed.
      const newLen = Math.max(1, Math.round((clip.out - clip.in) / body.speed));
      const timed: Clip = { ...clip, length: newLen, speed: body.speed, editedBy: ctx.author };
      delete timed.curve; // one speed instead of a curve
      let next: Clip = fitFades(normalizeTiming(timed));
      // Remember how far the clips after it moved for its speed (resetting moves them back exactly).
      const shift = (clip.speedShift ?? 0) + (body.ripple ? newLen - oldLen : 0);
      if (next.length !== undefined && shift !== 0) next.speedShift = shift;
      else delete next.speedShift;
      let out = replaceClip(doc, next);
      if (body.ripple) out = shiftAfter(out, clip.trackId, clipEnd(clip), newLen - oldLen, clip.id, ctx);
      next = out.clips.find((c) => c.id === clip.id)!;
      assertNoOverlap(out, next.trackId, next.start, clipEnd(next), [next.id]);
      // Rippled clips keep their order, so they cannot overlap each other.
      return out;
    }

    case 'setSpeedCurve': {
      const clip = findClip(doc, body.clipId);
      if (!clip.mediaId) fail(`${isA(doc, clip)}; captions and titles have no speed (drag their edges to change how long they show).`);
      if (clip.hold) fail('A freeze frame has no speed; change its length instead.');
      if (clipKind(doc, clip) === 'image') fail(`${isA(doc, clip)}; a still has no speed (drag its edges to change how long it shows).`);
      if (body.curve === null) return applyOne(doc, { type: 'setClipSpeed', clipId: clip.id, speed: 1, ...(body.ripple ? { ripple: true } : {}) }, ctx);
      // A curved clip plays a sped-up preview copy, which has no see-through background.
      if (isAnimationClip(doc, clip)) fail(ANIMATION_SPEED_REFUSAL);
      // A new curve plays over the whole clip; the clip's length follows it.
      const rounded = roundCurve(wholeCurve(body.curve));
      const problem = curveProblem(rounded);
      if (problem) fail(`The speed curve ${problem}`);
      // The source range stays; the curve is fitted to it (its stored scale), the length follows it.
      const oldLen = clipLength(clip);
      const newLen = curveLength(clip.out - clip.in, rounded);
      const curve = fitCurve(rounded, clip.out - clip.in);
      const timed: Clip = { ...clip, length: newLen, curve, editedBy: ctx.author };
      delete timed.speed;
      let next: Clip = fitFades(timed);
      const shift = (clip.speedShift ?? 0) + (body.ripple ? newLen - oldLen : 0);
      if (shift !== 0) next.speedShift = shift;
      else delete next.speedShift;
      let out = replaceClip(doc, next);
      if (body.ripple) out = shiftAfter(out, clip.trackId, clipEnd(clip), newLen - oldLen, clip.id, ctx);
      next = out.clips.find((c) => c.id === clip.id)!;
      assertNoOverlap(out, next.trackId, next.start, clipEnd(next), [next.id]);
      return out;
    }

    case 'reverseClip': {
      const clip = findClip(doc, body.clipId);
      if (!clip.mediaId) fail(`${isA(doc, clip)}; only video can play backwards.`);
      if (clip.hold) fail("A freeze frame can't be reversed. Reverse the clip it came from instead.");
      if (body.reverse && clipKind(doc, clip) === 'image') fail(`${isA(doc, clip)}; only video can play backwards.`);
      if (body.reverse && clipKind(doc, clip) === 'audio clip') fail(`${isA(doc, clip)}; audio is never played backwards (reverse the video clip instead).`);
      // A reversed copy has no see-through background, so an animation is never reversed.
      if (body.reverse && doc.media.find((m) => m.id === clip.mediaId)?.animation) fail("An animation can't play backwards. Ask Claude to make it run the other way.");
      if (Boolean(clip.reverse) === body.reverse) fail(body.reverse ? 'The clip is already reversed.' : 'The clip is not reversed.');
      const next: Clip = { ...clip, editedBy: ctx.author };
      if (body.reverse) next.reverse = true;
      else delete next.reverse;
      return replaceClip(doc, next);
    }

    case 'freezeFrame': {
      const clip = findClip(doc, body.clipId);
      if (!clip.mediaId) fail(`${isA(doc, clip)}; it has no frames to freeze.`);
      const media = findMedia(doc, clip.mediaId);
      if (media.kind === 'image') fail(`${isA(doc, clip)}; it already shows a single frame.`);
      if (media.kind !== 'video' || clipKind(doc, clip) === 'audio clip') fail(`${isA(doc, clip)}; only video has frames to freeze.`);
      assertInt(body.at, 'Freeze point');
      assertInt(body.length, 'Freeze length');
      if (body.length < 1) fail('A freeze frame must be at least one frame long.');
      if (body.at < clip.start || body.at >= clipEnd(clip)) fail('The freeze point must be inside the clip. Put the playhead inside the clip.');
      if (body.at === clip.start && clip.transitionIn?.kind === 'crossfade') {
        fail('This clip starts with a crossfade. Freeze a later frame, or remove the crossfade first.');
      }
      if (body.holdClipId === body.restClipId) fail('The new clips need two different ids.');
      for (const id of [body.holdClipId, body.restClipId]) assertUniqueId(doc.clips.map((c) => c.id), id, 'Clip');
      const frame = toClipTime(clip, body.at);
      // Everything from the freeze point on moves right to make room.
      let next = shiftAfter(doc, clip.trackId, body.at + (body.at === clip.start ? 0 : 1), body.length, clip.id, ctx);
      const hold = stillOf(clip, body.at, { id: body.holdClipId, start: body.at, frame, length: body.length }, ctx);
      if (body.at === clip.start) {
        // Freezing the first frame: the whole clip moves after the still.
        next = replaceClip(next, { ...clip, start: clip.start + body.length, editedBy: ctx.author });
      } else {
        next = applyOne(next, { type: 'splitClip', clipId: clip.id, at: body.at, newClipId: body.restClipId }, ctx);
        next = replaceClip(next, { ...next.clips.find((c) => c.id === body.restClipId)!, start: body.at + body.length });
        // The rest's detached sound (split off with it) moves with it: silence under the still.
        // (Checked for overlaps once the other sounds have followed their pictures: see syncLinked.)
        next = { ...next, clips: next.clips.map((c) => (c.linkedTo === body.restClipId ? { ...c, start: c.start + body.length, editedBy: ctx.author } : c)) };
      }
      next = { ...next, clips: [...next.clips, keepOwnRanges(next, hold)] };
      assertNoOverlap(next, hold.trackId, hold.start, clipEnd(hold), [hold.id]);
      return next;
    }

    case 'setClipFrame': {
      const clip = findClip(doc, body.clipId);
      const media = clip.mediaId ? findMedia(doc, clip.mediaId) : null;
      // Text clips have a position and size (transform) but no picture to crop or fill.
      if (media?.kind === 'audio' || clipKind(doc, clip) === 'audio clip') fail(`${isA(doc, clip)}; it has no picture to place.`);
      if (!media && (body.crop !== undefined || body.fit !== undefined || body.opacity !== undefined || body.background !== undefined)) {
        fail('Text clips only have a position and size here; the rest is set with their style.');
      }
      const keys = ['transform', 'crop', 'fit', 'opacity', 'background'] as const;
      if (keys.every((k) => body[k] === undefined)) fail('Nothing to change.');
      const next: Clip = { ...clip, editedBy: ctx.author };
      for (const k of keys) {
        const v = body[k];
        if (v === undefined) continue;
        if (v === null) delete next[k];
        else (next as unknown as Record<string, unknown>)[k] = v;
      }
      assertClipFrame(next);
      if (clip.keyframes) assertNotKeyed(doc, clip, [...TRANSFORM_PROPS, ...CROP_PROPS, 'opacity'], next);
      // Defaults are left out of the file (a placement back at its defaults is no edit at all).
      if (next.transform && next.transform.x === 0 && next.transform.y === 0 && next.transform.scale === 1 && next.transform.rotation === 0) delete next.transform;
      if (next.crop && !next.crop.left && !next.crop.right && !next.crop.top && !next.crop.bottom) delete next.crop;
      if (next.fit === 'fit') delete next.fit;
      if (next.opacity === 1) delete next.opacity;
      if (next.background?.kind === 'none') delete next.background;
      return replaceClip(doc, next);
    }

    case 'setClipAdjust': {
      const clip = findClip(doc, body.clipId);
      const media = clip.mediaId ? findMedia(doc, clip.mediaId) : null;
      if (!media) fail(`${isA(doc, clip)}; set its colors in its Style.`);
      if (media.kind === 'audio' || clipKind(doc, clip) === 'audio clip') fail(`${isA(doc, clip)}; only video and images have color to adjust.`);
      if (body.adjust === undefined && body.filter === undefined) fail('Nothing to change.');
      const next: Clip = { ...clip, editedBy: ctx.author };
      if (body.filter !== undefined && body.filter !== null && !Object.hasOwn(FILTER_PRESETS, body.filter)) fail(`Unknown filter "${String(body.filter).slice(0, 30)}". Use one of: ${Object.keys(FILTER_PRESETS).join(', ')}.`);
      const adjust = body.adjust !== undefined ? body.adjust : body.filter ? FILTER_PRESETS[body.filter] : undefined;
      if (adjust === null || (adjust && isNeutral(adjust))) delete next.adjust;
      else if (adjust) {
        for (const k of Object.keys(ADJUST_LIMITS) as (keyof typeof ADJUST_LIMITS)[]) {
          const [lo, hi] = ADJUST_LIMITS[k];
          if (!(adjust[k] >= lo && adjust[k] <= hi)) fail(`${k[0].toUpperCase()}${k.slice(1)} must be between ${lo} and ${hi}.`);
        }
        next.adjust = { ...adjust };
      }
      if (body.filter) next.filter = body.filter;
      else delete next.filter; // hand-set values are not a named filter any more
      if (clip.keyframes) assertNotKeyed(doc, clip, LOOK_PROPS, next);
      return replaceClip(doc, next);
    }

    case 'setTextStyle': {
      const clip = findClip(doc, body.clipId);
      if (clip.mediaId) fail(`${isA(doc, clip)}; only captions and titles have a text style.`);
      const next: Clip = { ...clip, editedBy: ctx.author };
      if (body.style === null) delete next.style;
      else next.style = cleanTextStyle(body.style, fail);
      return replaceClip(doc, next);
    }

    case 'setTextAnimation':
    case 'setCounter':
    case 'setShape': {
      // core/textAnim.ts: animations on text and shape clips, counters on text, shapes on Text tracks.
      const clip = findClip(doc, body.clipId);
      if (clip.mediaId) fail(`${isA(doc, clip)}; only text, captions and shapes take ${body.type === 'setTextAnimation' ? 'text animations' : body.type === 'setCounter' ? 'a counter' : 'a shape'}.`);
      const next: Clip = { ...clip, editedBy: ctx.author };
      if (body.type === 'setTextAnimation') {
        if (body.animation) next.textAnim = body.animation;
        else delete next.textAnim;
      } else if (body.type === 'setCounter') {
        if (clip.shape) fail('A shape has no number to count. Use a text clip.');
        if (clip.words?.length) fail('A caption with word timing cannot count. Use a text clip.');
        if (body.counter) next.counter = body.counter;
        else delete next.counter;
      } else {
        if (doc.tracks.find((t) => t.id === clip.trackId)?.kind !== 'text') fail('Shapes go on Text tracks.');
        if (clip.counter) fail('This clip counts a number. Use a new clip for the shape.');
        const big = shapeSizeProblem(body.shape, doc.settings.width, doc.settings.height);
        if (big) fail(big);
        next.shape = body.shape;
      }
      return replaceClip(doc, next);
    }

    case 'setClipTransition': {
      const clip = findClip(doc, body.clipId);
      const media = clip.mediaId ? findMedia(doc, clip.mediaId) : null;
      if (!media || media.kind === 'audio' || clipKind(doc, clip) === 'audio clip') fail(`${isA(doc, clip)}; transitions are for pictures (video clips and images).`);
      const field = body.edge === 'in' ? 'transitionIn' : 'transitionOut';
      const next: Clip = { ...clip, editedBy: ctx.author };
      if (body.kind === null) {
        if (!clip[field]) fail('There is no transition there to remove.');
        delete next[field];
        return replaceClip(doc, next);
      }
      const requested = body.length ?? defaultTransitionLength(doc.settings.fps);
      assertInt(requested, 'Transition length');
      if (requested < 1) fail('A transition must be at least one frame long.');
      if (body.kind === 'crossfade') {
        if (body.edge !== 'in') fail('A crossfade goes on the start of the later clip. Select the later clip and add it there.');
        const before = doc.clips.find((c) => c.trackId === clip.trackId && c.id !== clip.id && clipEnd(c) === clip.start);
        if (!before) fail('A crossfade needs a clip right before this one, touching it, on the same track. Move the clips together first.');
        if (clip.reverse) fail("Reversed clips can't crossfade yet. Play the clip forwards, or use a fade from black.");
        // Every path (the sheet, the cut's button, the clip menu, agents) asks for the length it
        // wants; the core picks the longest fade that fits and says so when it is shorter.
        const plan = planCrossfade(doc, clip, before, requested);
        if (!plan) fail(`${clipLabel(doc, clip)} is too short for a crossfade. Choose a longer clip, or use a fade from black.`);
        ctx.notes?.push({ kind: 'crossfade', clipId: clip.id, requested, length: plan.length, overlap: plan.overlap, updated: clip.transitionIn?.kind === 'crossfade' });
        let d = doc;
        if (plan.overlap > 0) {
          // The clip shows `length` frames early, so it needs that much footage before its in point.
          // Without enough, the two clips overlap around the cut: the later clip's start is trimmed by
          // what is missing and it (with the clips after it on the track) moves back to touch the clip
          // before. The fade then blends the earlier clip's last frames with the later clip's first
          // ones: the same frames as trimming each clip by half the overlap. One undo step.
          const later = doc.clips.filter((c) => c.trackId === clip.trackId && c.start >= clip.start);
          d = applyCommand(d, { type: 'trimClip', clipId: clip.id, edge: 'start', delta: plan.overlap }, ctx);
          d = applyCommand(d, { type: 'moveClips', moves: later.map((l) => ({ clipId: l.id, trackId: l.trackId, start: l.id === clip.id ? clip.start : l.start - plan.overlap })) }, ctx);
        }
        const placed = findClip(d, clip.id);
        if (crossfadeOverlap(d, placed, plan.length) > 0) fail(`${clipLabel(doc, clip)} is too short for a crossfade. Choose a longer clip, or use a fade from black.`);
        // A look on the crossfade (core/transitionFx.ts); without one it is a plain crossfade.
        const look = body.effect ? { effect: body.effect, ...(body.direction ? { direction: body.direction } : {}), ...(body.color ? { color: body.color } : {}) } : {};
        return replaceClip(d, { ...placed, editedBy: ctx.author, transitionIn: { kind: 'crossfade', length: plan.length, ...look } });
      }
      const length = requested;
      if (length > clipLength(clip)) fail('That transition is longer than the clip. Make it shorter.');
      next[field] = { kind: body.kind, length };
      const other = body.edge === 'in' ? next.transitionOut : next.transitionIn;
      if (other && body.kind === 'fadeBlack' && other.kind === 'fadeBlack' && other.length + length > clipLength(clip)) fail('The fades are longer than the clip. Make them shorter.');
      return replaceClip(doc, next);
    }

    case 'setClipAudio': {
      const clip = findClip(doc, body.clipId);
      if (body.volume === undefined && body.fadeIn === undefined && body.fadeOut === undefined && body.muted === undefined) fail('Nothing to change.');
      const next: Clip = { ...clip, editedBy: ctx.author };
      if (body.volume !== undefined) next.volume = body.volume;
      // Mute is its own switch: the volume and its keyframes stay as they are.
      if (body.muted !== undefined) next.muted = body.muted;
      if (body.muted !== undefined) delete next.speedMuted; // set by hand now, not by the speed
      if (body.fadeIn !== undefined) next.fadeIn = body.fadeIn;
      if (body.fadeOut !== undefined) next.fadeOut = body.fadeOut;
      assertClipAudio(doc, next);
      if (clip.keyframes) assertNotKeyed(doc, clip, ['volume'], next);
      // Defaults are left out of the file.
      if (next.volume === 1) delete next.volume;
      if (!next.muted) delete next.muted;
      if (next.fadeIn === 0) delete next.fadeIn;
      if (next.fadeOut === 0) delete next.fadeOut;
      return replaceClip(doc, next);
    }

    case 'setTrackAudio': {
      const track = findTrack(doc, body.trackId);
      if (body.muted === undefined && body.solo === undefined) fail('Nothing to change.');
      if (holdsText(track.kind)) fail('Text and captions tracks have no audio.');
      const next: Track = { ...track };
      if (body.muted !== undefined) next.muted = body.muted;
      if (body.solo !== undefined) next.solo = body.solo;
      if (!next.muted) delete next.muted;
      if (!next.solo) delete next.solo;
      return { ...doc, tracks: doc.tracks.map((t) => (t.id === track.id ? next : t)) };
    }

    case 'setClipAudioKit':
      return applySetClipAudioKit(doc, body, ctx.author);
    case 'setMask':
    case 'setFrameStyle':
    case 'setChromaKey':
    case 'setRemoveBackground':
      return applyEffectCommand(doc, body, ctx.author);
    case 'setTrackDucking':
      return applySetTrackDucking(doc, body);
    case 'setKeep':
    case 'setKit':
      return applyTemplateCommand(doc, body);

    case 'detachAudio': {
      const clip = findClip(doc, body.clipId);
      if (!clip.mediaId) fail(`${isA(doc, clip)}; captions and text have no audio.`);
      const media = findMedia(doc, clip.mediaId);
      if (media.kind === 'image') fail(`${isA(doc, clip)}; it has no audio to separate.`);
      if (media.kind === 'audio' || clipKind(doc, clip) === 'audio clip') fail(`${isA(doc, clip)}, so its audio is already separate.`);
      if (!media.probe.hasAudio) fail(`"${media.name}" has no audio.`);
      if (clip.audioDetached) fail("This clip's audio is already on its own track.");
      if (clip.hold || clip.reverse) fail(clip.hold ? 'A freeze frame has no audio. Separate the audio of the clip it came from.' : 'A reversed clip plays without audio. Play it forwards to separate its audio.');
      const track = findTrack(doc, body.trackId);
      if (track.kind !== 'audio') fail(`Audio goes on an audio track, not on "${track.name}". Pick an audio track.`);
      assertUniqueId(doc.clips.map((c) => c.id), body.newClipId, 'Clip');
      assertNoOverlap(doc, track.id, clip.start, clipEnd(clip));
      const sound: Clip = { id: body.newClipId, trackId: track.id, mediaId: media.id, start: clip.start, in: clip.in, out: clip.out, linkedTo: clip.id, editedBy: ctx.author };
      // The sound keeps the clip's speed, so it stays in sync (its chosen speed too: trims and a new
      // frame rate size the source from it, the same for both).
      if (clip.length !== undefined) sound.length = clip.length;
      if (clip.speed !== undefined) sound.speed = clip.speed;
      if (clip.curve) sound.curve = clip.curve;
      if (clip.speedMuted) sound.speedMuted = true;
      if (clip.volume !== undefined) sound.volume = clip.volume;
      if (clip.muted) sound.muted = true;
      if (clip.fadeIn !== undefined) sound.fadeIn = clip.fadeIn;
      if (clip.fadeOut !== undefined) sound.fadeOut = clip.fadeOut;
      const video: Clip = { ...clip, audioDetached: true, editedBy: ctx.author };
      delete video.volume;
      delete video.muted;
      delete video.speedMuted;
      delete video.fadeIn;
      delete video.fadeOut;
      // Volume on part of the clip goes with the sound (same footage, same source frames).
      const vol = (clip.rangeEdits ?? []).filter((r) => r.edit === 'volume');
      if (vol.length) {
        sound.rangeEdits = vol.map((r) => ({ ...r }));
        const rest = clip.rangeEdits!.filter((r) => r.edit !== 'volume');
        if (rest.length) video.rangeEdits = rest;
        else delete video.rangeEdits;
      }
      // So do volume keyframes (same footage positions).
      const volKeys = pickKeys(clip.keyframes, ['volume']);
      if (volKeys) {
        sound.keyframes = volKeys;
        const rest = omitKeys(clip.keyframes, ['volume']);
        if (rest) video.keyframes = rest;
        else delete video.keyframes;
      }
      // Bleeps, beat markers and Enhance voice go with the audio (audio kit; same footage, same seconds).
      const kit = audioKitForSeparatedAudio(clip);
      if (kit) sound.audioKit = kit;
      delete video.audioKit;
      const withVideo = replaceClip(doc, video);
      return { ...withVideo, clips: [...withVideo.clips, sound] };
    }

    case 'addComment': {
      assertUniqueId(doc.comments.map((c) => c.id), body.comment.id, 'Comment');
      const { at, end, endClipId } = body.comment;
      assertInt(at, 'Comment position');
      if (!body.comment.text.trim()) fail('A comment needs text.');
      // A range across clips has its end on another clip ("endClipId"), and an end over
      // empty timeline sits on the timeline itself (an empty clip id, a timeline frame).
      if (body.comment.clipId === '') {
        if (end === undefined) fail('Only a range can start on empty timeline. Put the playhead on a clip.');
        if (at < 0) fail('The comment must start on the timeline.');
      } else {
        const clip = findClip(doc, body.comment.clipId);
        if (at < clip.in || at >= clip.out) fail('The comment must sit inside the clip. Put the playhead inside the clip.');
      }
      if (endClipId !== undefined && end === undefined) fail('Only a range has an end clip.');
      if (endClipId !== undefined && endClipId !== '' && endClipId === body.comment.clipId) fail('A range on one clip needs no end clip.');
      if (end !== undefined) {
        assertInt(end, 'Comment range end');
        if (endClipId === undefined && body.comment.clipId !== '') {
          const clip = findClip(doc, body.comment.clipId);
          if (end <= at) fail('A comment range must end after it starts.');
          if (end > clip.out) fail('The comment range must end inside the clip.');
        } else if (endClipId) {
          const endClip = findClip(doc, endClipId);
          if (end <= endClip.in || end > endClip.out) fail('The comment range must end inside its end clip.');
        } else if (end < 1) fail('A comment range must end after it starts.');
      }
      const comment: Comment = { ...body.comment, author: ctx.author, createdAt: ctx.timestamp };
      delete comment.loose;
      delete comment.reordered;
      if (spansClips(comment) && notePlace(doc.clips, comment)?.flipped) fail('A comment range must end after it starts.');
      return { ...doc, comments: [...doc.comments, comment] };
    }

    case 'editComment': {
      // The text (a marker's name) and/or a marker's color. Place, kind, author and links stay.
      const comment = findComment(doc, body.commentId);
      if (body.text === undefined && body.color === undefined) fail('An edit needs new text or a color.');
      if (body.text !== undefined && !body.text.trim()) fail(isMarker(comment) ? 'A marker needs a name.' : 'A comment needs text.');
      if (body.color !== undefined && !isMarker(comment)) fail('Only markers have a color. Make it a marker first.');
      const next: Comment = { ...comment, editedAt: ctx.timestamp };
      if (body.text !== undefined) next.text = body.text;
      if (body.color !== undefined) next.color = body.color;
      if (next.text === comment.text && (next.color ?? 'yellow') === (comment.color ?? 'yellow')) fail('Nothing to change: the note already says that.');
      return { ...doc, comments: doc.comments.map((c) => (c.id === comment.id ? next : c)) };
    }

    case 'setNoteKind': {
      // Comment <-> marker. Text, place, author and color stay, so nothing is lost.
      const comment = findComment(doc, body.commentId);
      if ((body.kind === 'marker') === isMarker(comment)) fail(body.kind === 'marker' ? 'That is a marker already.' : 'That is a comment already.');
      const next: Comment = { ...comment };
      if (body.kind === 'marker') next.kind = 'marker';
      else delete next.kind;
      return { ...doc, comments: doc.comments.map((c) => (c.id === comment.id ? next : c)) };
    }

    case 'setMarkerColor': {
      const comment = findComment(doc, body.commentId);
      if (!isMarker(comment)) fail('Only markers have a color. Make it a marker first.');
      return { ...doc, comments: doc.comments.map((c) => (c.id === comment.id ? { ...c, color: body.color } : c)) };
    }

    case 'deleteComment':
    case 'resolveComment': {
      const comment = findComment(doc, body.commentId);
      const resolved = body.type === 'resolveComment';
      if (resolved && isMarker(comment)) fail('A marker has no open or resolved state. Delete it, or make it a comment first.');
      const note = resolved
        ? body.note?.trim() || `Resolved by ${ctx.author.name}.`
        : `Deleted by ${ctx.author.name}.`;
      return {
        ...doc,
        comments: doc.comments.filter((c) => c.id !== comment.id),
        archivedComments: [
          ...doc.archivedComments,
          archive(comment, resolved ? 'resolved' : 'comment-deleted', note, ctx, noteClip(doc, comment)),
        ],
      };
    }

    case 'batch': {
      if (body.commands.length === 0) fail('A batch needs at least one command.');
      let next = doc;
      // Each command as if applied on its own, in order, the void rule after each delete: a batch
      // gives exactly what its commands give one by one.
      const subs = body.commands;
      for (let i = 0; i < subs.length; ) {
        let j = i;
        while (j < subs.length && subs[j].type === 'deleteClip') j += 1;
        if (j - i > 1) {
          // A run of plain deletes in one pass, then the void rule once for the run: the same result
          // as one by one (each delete's void touches its own time, and closing one never changes
          // which other voids a later delete makes), without a pass over the whole project for each.
          const before = next;
          const run = subs.slice(i, j) as Extract<CommandBody, { type: 'deleteClip' }>[];
          const after = deleteRun(before, run, ctx);
          const ids = new Set(run.map((r) => r.clipId));
          next = closeVoidsNear(before, after, before.clips.filter((c) => ids.has(c.id)), ctx, (c) => c);
          i = j;
        } else {
          next = applyCommand(next, subs[i], ctx);
          i += 1;
        }
      }
      return next;
    }

    default: {
      // Unreachable for typed callers; JSON from outside can still carry any type.
      const unknownType = (body as { type?: unknown }).type;
      return fail(`Unknown command type "${String(unknownType).slice(0, 40)}".`);
    }
  }
}

/**
 * A clip showing other media over source [in, out): settings the new media cannot use
 * are dropped (sound settings without sound, reversal without video) and the clip's
 * comments go to history. Timing and overlaps are the caller's to check.
 */
function swapSource(doc: Doc, clip: Clip, media: MediaItem, inF: number, outF: number, ctx: ApplyContext): { doc: Doc; next: Clip } {
  assertCompatible(findTrack(doc, clip.trackId), media);
  if (clip.hold && media.kind !== 'video') fail('A freeze frame can only show video.');
  const next: Clip = { ...clip, mediaId: media.id, in: inF, out: outF, editedBy: ctx.author };
  // The detached sound was the old file's: it stays on its track, unlinked (see syncLinked), and
  // the clip plays the new file's own sound.
  if (media.id !== clip.mediaId) delete next.audioDetached;
  // Bleeps, beat markers and Enhance voice belong to the old file's footage (audio kit).
  if (media.id !== clip.mediaId) delete next.audioKit;
  if (!media.probe.hasAudio || media.kind === 'image') {
    delete next.volume;
    delete next.muted;
    delete next.speedMuted;
    delete next.fadeIn;
    delete next.fadeOut;
    delete next.audioDetached;
    if (next.keyframes?.volume) {
      const { volume: _v, ...rest } = next.keyframes;
      if (Object.keys(rest).length) next.keyframes = rest;
      else delete next.keyframes;
    }
  }
  if (media.kind !== 'video') delete next.reverse;
  assertSourceRange(doc, next);
  const archived = archiveCommentsOnClips(doc, new Set([clip.id]), 'clip-replaced', `Clip ${clipLabel(doc, clip)} was replaced with "${media.name}".`, ctx);
  return { doc: archived, next };
}

/** Where a replaced clip's new source range goes, and how long it is on the timeline. */
interface ReplacePlan {
  in: number;
  out: number;
  /** Timeline frames the clip covers after the swap. */
  timelineLength: number;
  /** The rest of the track moves with the clip's end ("use the new clip's full length"). */
  ripple: boolean;
  /** Kept the clip's length was asked for, but the new file is shorter: it plays in full and leaves a gap. */
  shorter: boolean;
}

/**
 * Replace a clip's media. The clip keeps its start. "clip" (the default) keeps
 * its length: the same source start when the new file is long enough, its end
 * otherwise; a shorter file plays in full and leaves a gap. "media" uses the
 * new file's full length and moves the rest of the track with the clip's end.
 * The clip's speed stays. A freeze frame keeps its length (it shows one frame);
 * a still image has no length of its own, so it keeps the clip's.
 */
function replacePlan(doc: Doc, clip: Clip, media: MediaItem, mode: 'clip' | 'media'): ReplacePlan {
  const max = mediaFrames(media.probe.durationSec, doc.settings.fps);
  const len = clip.out - clip.in;
  const keep = clipLength(clip);
  if (clip.hold) {
    if (mode === 'media') fail('A freeze frame shows one frame, so it has no full length to use. Keep its length instead.');
    const at = Math.max(0, Math.min(clip.in, max - 1));
    return { in: at, out: at + 1, timelineLength: keep, ripple: false, shorter: false };
  }
  const speed = clipSpeed(clip) || 1;
  const fullLength = clip.curve ? curveLength(max, clip.curve) : Math.max(1, Math.round(max / speed));
  if (mode === 'media' && media.kind !== 'image') return { in: 0, out: max, timelineLength: fullLength, ripple: true, shorter: false };
  if (max >= len) {
    const start = clip.in + len <= max ? clip.in : max - len;
    return { in: start, out: start + len, timelineLength: keep, ripple: false, shorter: false };
  }
  return { in: 0, out: max, timelineLength: fullLength, ripple: false, shorter: true };
}

/** A freeze frame of a clip as it looks at timeline frame `at`: one source frame, held, silent. */
function stillOf(clip: Clip, at: number, place: { id: string; start: number; frame: number; length: number }, ctx: ApplyContext): Clip {
  const hold: Clip = { id: place.id, trackId: clip.trackId, mediaId: clip.mediaId, start: place.start, in: place.frame, out: place.frame + 1, length: place.length, hold: true, editedBy: ctx.author };
  if (clip.audioDetached) hold.audioDetached = true;
  // The still keeps the clip's picture placement.
  for (const k of ['transform', 'crop', 'fit', 'opacity', 'background', 'adjust', 'filter'] as const) if (clip[k] !== undefined) (hold as unknown as Record<string, unknown>)[k] = clip[k];
  // An animated picture freezes as it is at that frame: the still takes those values, without keyframes.
  if (hasKeys(clip, TRANSFORM_PROPS)) hold.transform = transformAt(clip, at);
  if (hasKeys(clip, CROP_PROPS)) hold.crop = cropAt(clip, at);
  if (hasKeys(clip, ['opacity'])) hold.opacity = baseOpacityAt(clip, at);
  if (hasKeys(clip, LOOK_PROPS)) {
    hold.adjust = adjustAt(clip, at);
    delete hold.filter;
  }
  // Edits on part of the clip that cover the held frame stay on the still (fitRanges cuts them to it).
  if (clip.rangeEdits) hold.rangeEdits = clip.rangeEdits.map((r) => ({ ...r }));
  return hold;
}

/**
 * Put a file in a template's slot (core/slots.ts). The clip keeps everything set on it: place, crop,
 * look, speed, transitions. What was the example's goes: its separate audio, the captions of its
 * words, a still that held its last frame.
 *
 * - A talk slot takes the length of the part of the file it gets, and the rest of the video moves with
 *   its end on every track (followSlot).
 * - A picture slot keeps its length. Too little footage plays slower, down to half speed; if that is
 *   still too short, the last frame holds.
 */
function fillSlot(doc: Doc, fill: SlotFill, ctx: ApplyContext): Doc {
  const inDoc = findClip(doc, fill.clipId);
  // (With the settings that the file in it now can't have.)
  const slot: Clip = inDoc.slot?.was ? { ...inDoc, ...inDoc.slot.was } : inDoc;
  if (!isSlot(slot)) fail(`${isA(doc, slot)}; it is not a slot of a template. Use Replace instead.`);
  const media = findMedia(doc, fill.mediaId);
  if (media.fromTemplate) fail(`"${media.name}" is the template's example. Put your own file in the slot.`);
  const max = mediaFrames(media.probe.durationSec, doc.settings.fps);
  // A photo has no parts, speed or frames to freeze: it is on screen for the slot's length.
  const photo = media.kind === 'image';
  const from = photo ? 0 : fill.in ?? 0;
  const to = photo ? max : fill.out ?? max;
  if (from >= 0 && to <= from) fail(`That part ends before it starts: out must be after in (both in the file's own time).`);
  if (from >= max || to > max) fail(`That part is not in "${media.name}" (it is ${(max / doc.settings.fps).toFixed(1)} s long).`);

  // What was made from the footage that leaves, with the still an earlier fill made for its end.
  const still = slot.slot!.still ? doc.clips.find((c) => isStillOf(slot, c)) : undefined;
  const linked = doc.clips.filter((c) => c.linkedTo === slot.id);
  const sounds = new Set(linked.map((c) => c.id));
  const others = new Set(doc.clips.filter((c) => c.linkedTo === slot.id || c.caption?.clip === slot.id || (c.caption && sounds.has(c.caption.clip))).map((c) => c.id));
  if (still) others.add(still.id);
  // Separate sound stays separate, on its track with its mix: it plays the new file. (One that was cut in pieces can't.)
  const sound = linked.length === 1 && !slot.hold && !photo && media.probe.hasAudio ? linked[0] : undefined;
  // The template's freeze frame after the slot shows the new file's last frame.
  const freeze = doc.clips.find((c) => isFreezeOf(inDoc, still, c));
  const changed = freeze ? new Set([...others, freeze.id]) : others;
  // Markers are tags of the video ("hook ends"), not of the footage: they stay at their place in it.
  const onSlot = (id: string | undefined) => id === slot.id || (still !== undefined && id === still.id);
  const tags = doc.comments.filter((c) => isMarker(c) && noteClipIds(c).some(onSlot) && !noteClipIds(c).some((id) => !onSlot(id) && changed.has(id)));
  const order = doc.comments;
  if (tags.length) doc = { ...doc, comments: doc.comments.filter((c) => !tags.includes(c)) };
  let base = changed.size ? archiveCommentsOnClips(doc, changed, 'clip-replaced', `The slot got "${media.name}".`, ctx) : doc;
  base = others.size ? { ...base, clips: base.clips.filter((c) => !others.has(c.id)) } : base;
  const oldEnd = still ? clipEnd(still) : clipEnd(slot);
  const room = oldEnd - slot.start;

  const own = slot.hold ? 1 : slot.slot!.speed ?? (clipSpeed(slot) || 1);
  const speed = photo ? 1 : own;
  const talk = slot.slot!.fit === 'talk' && media.kind === 'video' && !slot.hold;
  let inF = from;
  let outF = to;
  // A crossfade into the slot shows footage from before its in point: start later when the file has room.
  if (!talk && !photo && speed < SLOT_TIMELAPSE && fill.in === undefined && fill.out === undefined && slot.transitionIn?.kind === 'crossfade') {
    const before = slot.curve ? Math.ceil(-playedFrames(slot, -slot.transitionIn.length)) : Math.ceil(slot.transitionIn.length * speed);
    // (A file that is short for the slot gives a quarter of itself at most; it plays a little slower.)
    inF = Math.max(0, Math.min(before + 1, Math.max(max - Math.round(room * speed), Math.floor(max / 4))));
  }
  let length = room;
  let held = 0;
  if (slot.hold && !photo) outF = inF + 1;
  else if (talk) length = Math.max(1, slot.curve ? curveLength(outF - inF, slot.curve) : Math.round((outF - inF) / speed));
  else {
    const need = Math.max(1, Math.round(room * speed));
    // A time-lapse shows all of the file, faster or slower (up to the fastest speed there is).
    if (speed >= SLOT_TIMELAPSE && (!slot.curve || photo) && outF - inF >= room) outF = Math.min(outF, inF + Math.floor(room * MAX_SPEED));
    else if (outF - inF >= need) outF = inF + need;
    else {
      length = Math.min(room, Math.max(1, Math.floor((outF - inF) / Math.min(speed, SLOT_SLOWEST))));
      held = room - length;
    }
  }
  const shape: Clip = { ...slot };
  if (photo) {
    delete shape.hold;
    delete shape.curve;
  }
  // Without its separate sound (above) the clip plays its own again, also when it is the same file as before.
  delete shape.audioDetached;
  if (fillsFrame(doc, slot) && !sameShape(doc.settings, media)) shape.fit = 'fill';
  const swapped = swapSource(base, shape, media, inF, outF, ctx);
  let next: Clip = { ...swapped.next };
  delete next.hiddenCaptions;
  delete next.speedShift;
  if (shape.hold) next.length = room;
  else {
    next.length = length;
    if (shape.curve) {
      next.curve = fitCurve(shape.curve, outF - inF);
      delete next.speed;
      next.slot = { ...next.slot! };
      delete next.slot.speed;
    } else {
      const now = (outF - inF) / length;
      const other = Math.abs(now - own) * length > 1;
      next.speed = Math.abs(now - speed) * length > 1 ? now : speed;
      next.slot = { ...slot.slot! };
      if (other) next.slot.speed = own;
      else delete next.slot.speed;
    }
  }
  next.slot = { ...next.slot! };
  if (held) next.slot.still = fill.holdId;
  else delete next.slot.still;
  delete next.slot.freeze;
  if (freeze && photo) next.slot.freeze = freeze.id;
  delete next.slot.was;
  const was: NonNullable<Slot['was']> = {};
  if (slot.muted && !slot.speedMuted && !next.muted) was.muted = true;
  if (slot.volume !== undefined && next.volume === undefined) was.volume = slot.volume;
  if (slot.reverse && !next.reverse) was.reverse = true;
  if (slot.curve && !next.curve) was.curve = slot.curve;
  if (Object.keys(was).length) next.slot.was = was;
  // The fade to black was on the still that held the last file's end: the slot has it again.
  if (still?.transitionOut) next.transitionOut = still.transitionOut;
  // (A photo needs no footage before its in point.)
  if (next.transitionIn?.kind === 'crossfade' && !photo) next = fitCrossfade(next);
  if (sound) next.audioDetached = true;
  const fadeOut = next.transitionOut;
  if (held) delete next.transitionOut;
  next = remapKeyframes(inDoc, remapRanges(inDoc, fitFades(normalizeTiming(next))));
  assertClipTiming(next);
  let out = replaceClip(swapped.doc, next);
  if (held) {
    assertUniqueId(doc.clips.map((c) => c.id), fill.holdId, 'Clip');
    const last = stillOf(next, clipEnd(next) - 1, { id: fill.holdId, start: clipEnd(next), frame: next.reverse ? next.in : next.out - 1, length: held }, ctx);
    if (fadeOut) last.transitionOut = fadeOut;
    out = { ...out, clips: [...out.clips, keepOwnRanges(out, last)] };
  }
  if (sound) {
    const own: Clip = { ...sound, mediaId: media.id, start: next.start, in: next.in, out: next.out, editedBy: ctx.author };
    for (const k of ['length', 'speed', 'curve', 'reverse'] as const) {
      if (next[k] === undefined) delete own[k];
      else Object.assign(own, { [k]: next[k] });
    }
    delete own.speedShift;
    // Bleeps, beat markers and Enhance voice were made for the old sound (as in swapSource).
    if (media.id !== sound.mediaId) delete own.audioKit;
    out = { ...out, clips: [...out.clips, remapKeyframes(sound, remapRanges(sound, fitFades(normalizeTiming(own))))] };
  }
  const newEnd = clipEnd(next) + held;
  if (newEnd !== oldEnd) out = followSlot(out, next.id, slot.start, oldEnd, newEnd, ctx);
  assertNoOverlap(out, next.trackId, next.start, clipEnd(next), [next.id]);
  // (The separate sound of later clips follows its picture after this: syncLinked.)
  if (sound) assertNoOverlap({ ...out, clips: out.clips.filter((c) => !c.linkedTo) }, sound.trackId, next.start, clipEnd(next));
  if (freeze) {
    const last = out.clips.find((c) => c.id === next.id)!;
    const at = held ? out.clips.find((c) => c.id === fill.holdId)!.in : last.reverse ? last.in : last.out - 1;
    out = { ...out, clips: out.clips.map((c) => {
      if (c.id !== freeze.id) return c;
      const f: Clip = { ...c, mediaId: media.id, in: photo ? 0 : at, out: photo ? clipLength(c) : at + 1, length: clipLength(c), hold: true, editedBy: ctx.author };
      if (shape.fit) f.fit = shape.fit;
      delete f.rangeEdits;
      if (!photo) return f;
      delete f.hold;
      return normalizeTiming(f);
    }) };
  }
  if (tags.length) {
    // The frame of the new footage at the marker's place (the same share of the slot when its length changed).
    const placed = out.clips.find((c) => c.id === next.id)!;
    const sourceAt = (note: Comment, end: 'start' | 'end') => {
      const clip = still && (end === 'start' ? note.clipId : note.endClipId ?? note.clipId) === still.id ? still : inDoc;
      const t = toTimelineTime(clip, end === 'start' ? note.at : note.end! - 1);
      const f = placed.start + Math.round(((t - slot.start) * (newEnd - slot.start)) / (oldEnd - slot.start));
      return toClipTime(placed, Math.max(placed.start, Math.min(clipEnd(placed) - 1, f)));
    };
    const moved = new Map(tags.map((n) => {
      const m: Comment = { ...n };
      if (onSlot(n.clipId)) Object.assign(m, { clipId: placed.id, at: sourceAt(n, 'start') });
      if (n.end !== undefined && onSlot(n.endClipId ?? n.clipId)) {
        m.end = sourceAt(n, 'end') + 1;
        if (n.endClipId !== undefined) m.endClipId = placed.id;
        // Both ends in this clip: in source order (it can play in reverse).
        if (m.clipId === placed.id) {
          delete m.endClipId;
          [m.at, m.end] = [Math.min(m.at, m.end - 1), Math.max(m.at, m.end - 1) + 1];
        }
      }
      return [n.id, m];
    }));
    const left = new Map(out.comments.map((c) => [c.id, c]));
    out = { ...out, comments: order.flatMap((c) => moved.get(c.id) ?? left.get(c.id) ?? []) };
  }
  return out;
}

/** A crossfade into a clip needs footage before its in point: shorter when there is less, none when there is nothing. */
function fitCrossfade(clip: Clip): Clip {
  const t = clip.transitionIn!;
  let length = Math.min(t.length, Math.floor(clipLength(clip) / 2));
  while (length > 0 && !hasCrossfadeHandle(clip, length)) length -= 1;
  if (length === t.length) return clip;
  const next = { ...clip };
  if (length < 2) {
    delete next.transitionIn;
    if (next.edits) next.edits = next.edits.filter((e) => e.edit !== 'transitionIn');
    if (next.edits && !next.edits.length) delete next.edits;
  } else next.transitionIn = { ...t, length };
  return next;
}

/** Does the slot's file cover the whole picture as it is (no place, crop or shape set)? Then a file of another shape is cropped to do so too. */
function fillsFrame(doc: Doc, clip: Clip): boolean {
  const media = doc.media.find((m) => m.id === clip.mediaId);
  const t = clip.transform;
  const placed = t && (t.x !== 0 || t.y !== 0 || t.scale !== 1 || t.rotation !== 0);
  return Boolean(media && sameShape(doc.settings, media) && clip.fit !== 'fill' && !placed && !clip.crop && !clip.mask && !clip.frameStyle && !hasKeys(clip, TRANSFORM_PROPS) && !hasKeys(clip, CROP_PROPS));
}

/** Is this file's picture as wide for its height as the video (within 3 %)? */
function sameShape(settings: Doc['settings'], media: MediaItem): boolean {
  const { width, height } = media.probe;
  if (!width || !height) return true;
  return Math.abs((width / height) / (settings.width / settings.height) - 1) <= 0.03;
}

/**
 * A slot's end moved from `oldEnd` to `newEnd`: the rest of the video follows, on every track.
 * - What starts after the slot moves with its end.
 * - What covers the whole slot (a text, music, the picture under a talking face) still covers it: more
 *   of its file, then slower (half speed at most).
 * - What starts in the slot and runs past its end (a whoosh on the cut) keeps its distance to the end.
 * - What lies inside keeps its length and its place in the slot, and never runs past its end; texts that
 *   touched each other or the slot's end still do. What started before the slot stays.
 * Separate sound goes with its picture (syncLinked, after this).
 */
function followSlot(doc: Doc, slotId: string, start: number, oldEnd: number, newEnd: number, ctx: ApplyContext): Doc {
  const by = newEnd - oldEnd;
  const { trackId: track, slot: info } = doc.clips.find((c) => c.id === slotId)!;
  const slowed: Record<string, number> = {};
  const ids = new Set(doc.clips.map((c) => c.id));
  const follows = (c: Clip) => c.linkedTo !== undefined && ids.has(c.linkedTo);
  const media = new Map(doc.media.map((m) => [m.id, m]));
  // The start of the next clip on each clip's track.
  const nextStart = new Map<string, number>();
  const lines = new Map<string, Clip[]>();
  for (const c of doc.clips) {
    const list = lines.get(c.trackId);
    if (list) list.push(c);
    else lines.set(c.trackId, [c]);
  }
  for (const list of lines.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 0; i + 1 < list.length; i += 1) nextStart.set(list[i].id, list[i + 1].start);
  }
  const at = (t: number) => start + Math.round(((t - start) * (newEnd - start)) / (oldEnd - start));
  const resized = (c: Clip, to: number, length: number): Clip => {
    const placed = to === c.start ? c : { ...c, start: to, editedBy: ctx.author };
    const change = Math.max(1, length) - clipLength(c);
    return change ? fitFades(normalizeTiming(trimmed(placed, 'end', change, ctx))) : placed;
  };
  const moved = doc.clips.map((c) => {
    const end = clipEnd(c);
    if (c.id === slotId || follows(c) || end <= start || (c.trackId === track && c.start < oldEnd)) return c;
    if (c.start >= oldEnd) return { ...c, start: c.start + by, editedBy: ctx.author };
    const own = clipLength(c);
    const file = c.mediaId ? media.get(c.mediaId) : undefined;
    const sound = file?.kind === 'audio';
    const speed = info?.slowed?.[c.id];
    // It covered the slot until an earlier fill was too long for it even at its slowest: it still covers it.
    const ranOut = speed !== undefined && end < oldEnd && file !== undefined && clipSpeed(c) <= SLOT_SLOWEST * 1.02 && c.out >= mediaFrames(file.probe.durationSec, doc.settings.fps) - 1;
    if (c.start <= start && (end >= oldEnd || ranOut)) {
      const long = ranOut ? newEnd - c.start : own + by;
      // At its own speed again first, when an earlier fill slowed it down.
      const frames0 = c.out - c.in;
      const b = speed && !c.curve && !c.hold ? { ...c, length: Math.max(1, Math.round(frames0 / speed)), speed } : c;
      if (long <= clipLength(b) || !file || file.kind === 'image' || c.hold) {
        const r = resized(b, c.start, long);
        return b === c ? r : remapKeyframes(c, remapRanges(c, fitFades(normalizeTiming({ ...r, editedBy: ctx.author }))));
      }
      const spare = c.curve ? 0 : Math.floor((c.reverse ? c.in : mediaFrames(file.probe.durationSec, doc.settings.fps) - c.out) / (clipSpeed(b) || 1));
      const longer = resized(b, c.start, clipLength(b) + Math.min(long - clipLength(b), Math.max(0, spare)));
      const left = long - clipLength(longer);
      if (left <= 0 || sound || c.curve) return longer;
      const frames = longer.out - longer.in;
      const length = Math.min(long, Math.floor(frames / Math.min(clipSpeed(longer), SLOT_SLOWEST)));
      if (length <= clipLength(longer)) return longer;
      slowed[c.id] = speed ?? clipSpeed(c);
      const slower: Clip = { ...longer, length, speed: frames / length, editedBy: ctx.author };
      if (c.slot) slower.slot = { ...c.slot, speed: c.slot.speed ?? clipSpeed(b) };
      return remapKeyframes(c, remapRanges(c, fitFades(normalizeTiming(slower))));
    }
    if (c.start < start) return sound || end <= newEnd ? c : resized(c, c.start, newEnd - c.start);
    if (end > oldEnd) return resized(c, Math.max(sound ? start : at(c.start), c.start + by), own);
    if (sound) return resized(c, at(c.start), own);
    // (Two things in a row over a slot that got short share the room as they did.)
    const next = nextStart.get(c.id);
    const room = next !== undefined && next < oldEnd ? at(next) : newEnd;
    // A video that ended with the slot still does; so does a text, which also still meets the next one on its track.
    if (file && file.kind !== 'image' && !c.hold) {
      const to = end === oldEnd ? Math.max(at(c.start), newEnd - own) : at(c.start);
      return resized(c, to, Math.min(own, room - to));
    }
    const to = Math.min(at(c.start), newEnd - 1);
    return resized(c, to, end === oldEnd || next === end ? at(end) - to : Math.min(own, room - to));
  });
  // Two short things over a slot that got shorter can meet: the first gives way.
  const byTrack = new Map<string, Clip[]>();
  for (const c of moved) {
    if (follows(c)) continue;
    const list = byTrack.get(c.trackId);
    if (list) list.push(c);
    else byTrack.set(c.trackId, [c]);
  }
  const cut = new Map<string, Clip>();
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 0; i + 1 < list.length; i += 1) {
      const over = clipEnd(list[i]) - list[i + 1].start;
      if (over <= 0) continue;
      if (clipLength(list[i]) - over < 1) fail(`${isA(doc, list[i])} and the next one on its track no longer fit over this slot. Move one of them first.`);
      cut.set(list[i].id, fitFades(normalizeTiming(trimmed(list[i], 'end', -over, ctx))));
    }
  }
  const marked = (c: Clip): Clip => {
    if (c.id !== slotId || !c.slot || (!c.slot.slowed && !Object.keys(slowed).length)) return c;
    const { slowed: _old, ...rest } = c.slot;
    return { ...c, slot: { ...rest, ...(Object.keys(slowed).length ? { slowed } : {}) } };
  };
  return { ...doc, clips: moved.map((c) => marked(cut.get(c.id) ?? c)) };
}

/**
 * A keyframe change in plain words when it is one kind of change: "Added a scale keyframe at 0:03",
 * "Removed the opacity keyframe at 0:02", "Changed the volume keyframe at 0:05", "Moved the scale
 * keyframe to 0:04", "Changed easing to Ease out". Null for anything bigger (a preset, several kinds).
 */
function keyChangeLine(clip: Clip, change: Partial<Record<KeyProp, readonly { at: number; value: number; ease?: string }[] | null>>, fps: number, words: (p: KeyProp[]) => string): string | null {
  const added: { p: KeyProp; at: number }[] = [];
  const removed: { p: KeyProp; at: number }[] = [];
  const changed: { p: KeyProp; at: number }[] = [];
  const eased: string[] = [];
  for (const p of KEY_PROPS) {
    if (!(p in change)) continue;
    const before = clip.keyframes?.[p] ?? [];
    const after = change[p] ?? [];
    const at = (x: number) => roundKey(x);
    const was = new Map(before.map((k) => [at(k.at), k]));
    const now = new Map(after.map((k) => [at(k.at), k]));
    for (const [t, k] of now) {
      const old = was.get(t);
      if (!old) added.push({ p, at: t });
      else if (old.value !== k.value) changed.push({ p, at: t });
      else if ((old.ease ?? 'inOut') !== (k.ease ?? 'inOut')) eased.push(k.ease ?? 'inOut');
    }
    for (const t of was.keys()) if (!now.has(t)) removed.push({ p, at: t });
  }
  const when = (t: number) => shortTime(Math.round(keyFrameOn(clip, t)), fps);
  const sameMoment = (list: { at: number }[]) => list.every((x) => x.at === list[0].at);
  const n = added.length + removed.length + changed.length + eased.length;
  if (n === 0) return null;
  if (eased.length === n && new Set(eased).size === 1) return `Changed easing to ${EASE_LABEL[eased[0] as keyof typeof EASE_LABEL] ?? eased[0]}`;
  const article = (w: string) => (/^[aeiou]/i.test(w) ? 'an' : 'a');
  if (added.length === n && sameMoment(added)) {
    const w = words(added.map((x) => x.p));
    return added.length === 1 || new Set(added.map((x) => KEY_WORD[x.p])).size === 1 ? `Added ${article(w)} ${w} keyframe at ${when(added[0].at)}` : `Added ${w} keyframes at ${when(added[0].at)}`;
  }
  if (removed.length === n && sameMoment(removed)) {
    const w = words(removed.map((x) => x.p));
    return `Removed the ${w} keyframe${new Set(removed.map((x) => KEY_WORD[x.p])).size > 1 ? 's' : ''} at ${when(removed[0].at)}`;
  }
  if (changed.length === n && sameMoment(changed)) return `Changed the ${words(changed.map((x) => x.p))} keyframe${new Set(changed.map((x) => KEY_WORD[x.p])).size > 1 ? 's' : ''} at ${when(changed[0].at)}`;
  // A drag: as many removed as added, all at one moment each.
  if (added.length && added.length === removed.length && !changed.length && !eased.length && sameMoment(added) && sameMoment(removed)) {
    return `Moved the ${words(added.map((x) => x.p))} keyframe${new Set(added.map((x) => KEY_WORD[x.p])).size > 1 ? 's' : ''} to ${when(added[0].at)}`;
  }
  return null;
}

/** The timeline frame a footage position shows on (core/keyframes.ts keyFrame). */
function keyFrameOn(clip: Clip, at: number): number {
  return keyFrame(clip, at);
}

/** Where a reorder puts things (the command `insertClips`). The timeline draws its insert line from the same plan. */
export interface InsertPlan {
  /** The track the clips land on (the target's). */
  trackId: string;
  /** Where the first moved clip starts once the command has run: the insert line. */
  at: number;
  /** The moved clips in order, end to end from `at`. */
  moved: { clipId: string; start: number }[];
  /** Other clips on the two tracks that move: to make room, or to close the gap the moved clips left. */
  shifted: { clipId: string; start: number }[];
  /** Whether the gap on the track the clips left closes. */
  closed: boolean;
  /** The clips are already there: nothing would move (the command refuses; a drag just goes home). */
  unchanged: boolean;
}

/**
 * REORDER: clips put right before or after `target`, on its track.
 * - The moved clips are the listed ones on ONE track, in time order, end to end. A listed separate
 *   audio or caption whose picture is listed too is left to follow it (syncLinked, syncCaptions).
 * - They are taken out first and the gap each left closes (later clips on that track move left by
 *   its length); then they go in at the target's start (before) or end (after), and the target
 *   track's clips from there on move right by their total length. On one track that is a plain
 *   reorder: only the clips between the old and the new spot change places.
 * - Separate audio and captions of every clip that moved follow by the usual rules. A clip that is
 *   itself separate audio or a linked caption is never dragged along by a shift: if closing the gap
 *   would pull one away from its picture, the gap stays open; if making room would, the move is
 *   refused (move the picture instead). The gap also stays open when the audio or captions of the
 *   clips closing it would run into another clip on their own track.
 * Throws CommandError when it can't be done; `unchanged` says the clips are already there.
 */
export function planInsertClips(doc: Doc, clipIds: readonly string[], targetId: string, side: 'before' | 'after'): InsertPlan {
  if (clipIds.length === 0) fail('Nothing to move.');
  const ids = new Set(clipIds);
  if (ids.size !== clipIds.length) fail('A clip is listed twice in one move.');
  const picked = clipIds.map((id) => findClip(doc, id));
  if (ids.has(targetId)) fail("A clip can't go before or after itself. Drop it on another clip.");
  const target = findClip(doc, targetId);
  const track = findTrack(doc, target.trackId);
  const moving = picked.filter((c) => !(c.linkedTo && ids.has(c.linkedTo)) && !(c.caption && ids.has(c.caption.clip))).sort((a, b) => a.start - b.start);
  const from = moving[0].trackId;
  if (moving.some((c) => c.trackId !== from)) fail('Clips from different tracks can\'t go before or after a clip together. Move the clips of one track at a time, or drop them in a gap.');
  for (const c of moving) {
    assertNotPictureToSound(doc, c, track);
    assertCompatible(track, c.mediaId ? findMedia(doc, c.mediaId) : null);
  }
  const movingIds = new Set(moving.map((c) => c.id));
  const total = moving.reduce((sum, c) => sum + clipLength(c), 0);
  const all = clipsById(doc.clips);
  /** Separate audio or a linked caption: it keeps its place against its picture, so a shift must not take it along. */
  const lead = (c: Clip) => all.get(c.linkedTo ?? '') ?? all.get(c.caption?.clip ?? '');
  const build = (close: boolean) => {
    // Each staying clip's start once the moved clips are out (and, with `close`, their gaps closed).
    const base = (c: Clip) => (close && c.trackId === from ? c.start - moving.reduce((sum, m) => (m.start < c.start ? sum + clipLength(m) : sum), 0) : c.start);
    const onTrack = doc.clips.filter((c) => c.trackId === track.id && !movingIds.has(c.id));
    const t0 = base(target);
    const isLater = (c: Clip) => (side === 'before' ? base(c) >= t0 : base(c) > t0);
    // Right after everything that stays before it (a crossfade can make clips overlap), never before the target's edge.
    const at = onTrack.reduce((m, c) => (isLater(c) ? m : Math.max(m, base(c) + clipLength(c))), side === 'before' ? t0 : t0 + clipLength(target));
    const firstLater = onTrack.reduce((m, c) => (isLater(c) ? Math.min(m, base(c)) : m), Infinity);
    const room = total + Math.max(0, at - firstLater);
    const shifted: { clip: Clip; start: number }[] = [];
    for (const c of doc.clips) {
      if (movingIds.has(c.id) || (c.trackId !== from && c.trackId !== track.id)) continue;
      const start = base(c) + (c.trackId === track.id && isLater(c) ? room : 0);
      if (start !== c.start) shifted.push({ clip: c, start });
    }
    return { at, shifted };
  };
  let closed = true;
  let plan = build(true);
  if (plan.shifted.some((x) => lead(x.clip))) {
    closed = false;
    plan = build(false);
  }
  const pulled = plan.shifted.find((x) => lead(x.clip));
  if (pulled) {
    const of = clipLabel(doc, lead(pulled.clip)!);
    fail(pulled.clip.linkedTo
      ? `Putting a clip there would pull the separate audio of ${of} away from its picture. Move the picture instead (its audio follows), or drop the clip in a gap.`
      : `Putting a clip there would pull a caption of ${of} away from its words. Move that clip instead (its captions follow), or drop the clip in a gap.`);
  }
  const finish = (p: typeof plan, isClosed: boolean): InsertPlan => {
    let at = p.at;
    const moved = moving.map((c) => {
      const start = at;
      at += clipLength(c);
      return { clipId: c.id, start };
    });
    const unchanged = p.shifted.length === 0 && moving.every((c, i) => c.trackId === track.id && c.start === moved[i].start);
    return { trackId: track.id, at: p.at, moved, shifted: p.shifted.map((x) => ({ clipId: x.clip.id, start: x.start })), closed: isClosed, unchanged };
  };
  const out = finish(plan, closed);
  if (!closed || out.unchanged) return out;
  // Clips that close the gap take their separate audio and captions along. Where those would then
  // run into another clip (a picture now plays over them on another track), the gap stays open.
  const open = finish(build(false), false);
  if (open.unchanged) return out;
  try {
    const body: CommandBody = { type: 'insertClips', clipIds: [...clipIds], targetId, side };
    const ctx: ApplyContext = { commandId: 'plan', author: { kind: 'user', name: 'plan' }, timestamp: '' };
    const after = withInsertPlan(doc, out, ctx);
    syncCaptions(doc, syncLinked(doc, after, body, ctx), body, ctx);
    return out;
  } catch (err) {
    if (err instanceof CommandError) return open;
    throw err;
  }
}

/** The document with a reorder's plan applied (before separate audio and captions follow). */
function withInsertPlan(doc: Doc, plan: InsertPlan, ctx: ApplyContext): Doc {
  const next = new Map<string, { trackId?: string; start: number }>();
  for (const m of plan.moved) next.set(m.clipId, { trackId: plan.trackId, start: m.start });
  for (const m of plan.shifted) next.set(m.clipId, { start: m.start });
  return {
    ...doc,
    clips: doc.clips.map((c) => {
      const n = next.get(c.id);
      return n ? { ...c, trackId: n.trackId ?? c.trackId, start: n.start, editedBy: ctx.author } : c;
    }),
  };
}

/** One plain sentence describing a command, for the history panel. */
export function describeCommand(doc: Doc, body: CommandBody): string {
  const fps = doc.settings.fps;
  const clipName = (clipId: string) => {
    const clip = doc.clips.find((c) => c.id === clipId);
    return clip ? clipLabel(doc, clip) : 'a clip';
  };
  const trackName = (trackId: string) => doc.tracks.find((t) => t.id === trackId)?.name ?? 'a track';
  /** "clip A", "clip A to clip B" (a range across clips), "the timeline". */
  const noteWhere = (c: Pick<Comment, 'clipId' | 'endClipId'>) => {
    const from = c.clipId === '' ? 'the timeline' : clipName(c.clipId);
    if (c.endClipId === undefined) return from;
    return `${from} to ${c.endClipId === '' ? 'the timeline' : clipName(c.endClipId)}`;
  };
  switch (body.type) {
    case 'setSettings': {
      // "Changed the project to 1080×1920 at 30 fps", or just the part that changed.
      const s = body.settings;
      const size = (s.width !== undefined && s.width !== doc.settings.width) || (s.height !== undefined && s.height !== doc.settings.height);
      const rate = s.fps !== undefined && s.fps !== doc.settings.fps;
      const w = s.width ?? doc.settings.width;
      const h = s.height ?? doc.settings.height;
      if (size && rate) return `Changed the project to ${w}×${h} at ${fpsLabel(s.fps!)}`;
      if (size) return `Changed the project size to ${w}×${h}`;
      if (rate) return `Changed the frame rate to ${fpsLabel(s.fps!)}`;
      if (s.name !== undefined && s.name !== doc.settings.name) return `Renamed the project to "${short(s.name, 40)}"`;
      if (s.madeFor !== undefined) return s.madeFor.length ? `Set Made for to ${platformNames(s.madeFor)}` : 'Set Made for to None';
      return 'Changed project settings';
    }
    case 'addMedia':
      return `Imported "${body.media.name}"`;
    case 'removeMedia':
      return `Removed media "${doc.media.find((m) => m.id === body.mediaId)?.name ?? body.mediaId}"`;
    case 'addTrack':
      return `Added ${body.track.kind} track "${body.track.name}"`;
    case 'removeTrack':
      return `Deleted track "${trackName(body.trackId)}"`;
    case 'renameTrack':
      return `Renamed track "${trackName(body.trackId)}" to "${body.name.trim()}"`;
    case 'moveTrack':
      return `Moved track "${trackName(body.trackId)}"`;
    case 'addClip': {
      const media = body.clip.mediaId ? doc.media.find((m) => m.id === body.clip.mediaId) : null;
      const textKind = doc.tracks.find((t) => t.id === body.clip.trackId)?.kind === 'text' ? 'text' : 'caption';
      const what = media ? `"${media.name}"` : `${textKind} "${short(body.clip.text ?? '', 24)}"`;
      return `Added ${what} to "${trackName(body.clip.trackId)}" at ${formatTimecode(body.clip.start, fps)}`;
    }
    case 'moveClip':
      return `Moved ${clipName(body.clipId)} to "${trackName(body.trackId)}" at ${formatTimecode(body.start, fps)}`;
    case 'moveClips':
      return body.moves.length === 1 ? `Moved ${clipName(body.moves[0].clipId)}` : `Moved ${body.moves.length} clips`;
    case 'insertClips': {
      // "Moved "b.mp4" before "a.mp4"", "Moved 2 clips after "a.mp4"" (clips that only follow, such as separate audio, are not counted).
      const ids = new Set(body.clipIds);
      const lead = doc.clips.filter((c) => ids.has(c.id) && !(c.linkedTo && ids.has(c.linkedTo)) && !(c.caption && ids.has(c.caption.clip)));
      return `Moved ${lead.length === 1 ? clipLabel(doc, lead[0]) : `${lead.length} clips`} ${body.side} ${clipName(body.targetId)}`;
    }
    case 'trimClip':
    {
      // In plain words: which end moved, and how much longer or shorter the clip got.
      const longer = body.edge === 'end' ? body.delta > 0 : body.delta < 0;
      const secs = framesToSeconds(Math.abs(body.delta), fps).toFixed(Math.abs(body.delta) < fps ? 2 : 1);
      return `Made ${clipName(body.clipId)} ${secs} s ${longer ? 'longer' : 'shorter'} at its ${body.edge}`;
    }
    case 'splitClip':
      return `Split ${clipName(body.clipId)} at ${formatTimecode(body.at, fps)}`;
    case 'deleteClip':
      return `Deleted ${clipName(body.clipId)}`;
    case 'rippleDelete':
      return body.clipIds.length === 1 ? `Deleted ${clipName(body.clipIds[0])} and closed the gap` : `Deleted ${body.clipIds.length} clips and closed the gaps`;
    case 'closeGaps':
      return `Closed the gaps on "${trackName(body.trackId)}"`;
    case 'slipClip':
      return `Shifted the footage in ${clipName(body.clipId)} by ${body.delta > 0 ? '+' : ''}${body.delta} frames`;
    case 'replaceClipSource':
      return `Replaced ${clipName(body.clipId)} with "${doc.media.find((m) => m.id === body.mediaId)?.name ?? 'media'}"`;
    case 'replaceClipMedia': {
      const clip = doc.clips.find((c) => c.id === body.clipId);
      const media = doc.media.find((m) => m.id === body.mediaId);
      const name = `"${media?.name ?? 'media'}"`;
      if (!clip || !media) return `Replaced ${clipName(body.clipId)} with ${name}`;
      let plan: ReplacePlan;
      try {
        plan = replacePlan(doc, clip, media, body.length ?? 'clip');
      } catch {
        return `Replaced ${clipName(body.clipId)} with ${name}`;
      }
      const secs = (f: number) => `${framesToSeconds(Math.abs(f), fps).toFixed(1)} s`;
      const diff = plan.timelineLength - clipLength(clip);
      const sound = doc.clips.find((c) => c.linkedTo === clip.id && c.mediaId === clip.mediaId);
      const track = sound ? doc.tracks.find((t) => t.id === sound.trackId)?.name ?? 'its track' : '';
      const soundNote =
        clip.audioDetached && sound && media.id !== clip.mediaId
          ? `. ${media.probe.hasAudio && media.kind !== 'image' ? "It plays the new file's audio; the" : 'The'} old separate audio stays on "${track}", no longer linked`
          : '';
      if (plan.ripple && diff !== 0) return `Replaced ${clipName(body.clipId)} with ${name} at its full length (${secs(plan.timelineLength)}); later clips moved ${diff > 0 ? 'right' : 'left'} by ${secs(diff)}${soundNote}`;
      if (plan.shorter) return `Replaced ${clipName(body.clipId)} with ${name}; it is ${secs(-diff)} shorter than the clip, so it plays in full and leaves a ${secs(-diff)} gap${soundNote}`;
      return `Replaced ${clipName(body.clipId)} with ${name} (same start and length)${soundNote}`;
    }
    case 'setClipText': {
      const clip = doc.clips.find((c) => c.id === body.clipId);
      const kind = clip && doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? 'text' : 'caption';
      return `Changed ${kind} to "${short(body.text, 24)}"`;
    }
    case 'resetClipEdit':
      return `Reset the ${EDIT_LABEL[body.edit]} of ${clipName(body.clipId)}`;
    case 'setRangeEdit':
    case 'removeRangeEdit': {
      // Where the edit is (or will be): its clips and its timeline range.
      const parts = body.type === 'setRangeEdit' && body.parts
        ? body.parts.flatMap((p) => {
            const clip = doc.clips.find((c) => c.id === p.clipId);
            return clip ? [{ clip, start: Math.max(p.start, clip.start), end: Math.min(p.end, clipEnd(clip)) }] : [];
          })
        : (rangeEditsById(doc).get(body.id) ?? []).flatMap(({ clip, piece }) => {
            const span = rangeSpan(clip, piece);
            return span ? [{ clip, ...span }] : [];
          });
      const kind = body.type === 'setRangeEdit' ? body.edit : rangeEditsById(doc).get(body.id)?.[0]?.piece.edit ?? 'look';
      const where = parts.length === 0
        ? 'a range'
        : `${shortRange(Math.min(...parts.map((p) => p.start)), Math.max(...parts.map((p) => p.end)), fps)} ${parts.length === 1 ? `of ${clipLabel(doc, parts[0].clip)}` : `across ${parts.length} clips`}`;
      if (body.type === 'removeRangeEdit') return `Removed the ${RANGE_KIND_WORDS[kind]} adjustment on ${where}`;
      const v = body.value;
      if (body.edit === 'look') return v.filter && !v.adjust ? `Applied the ${v.filter} filter to ${where}` : `Changed the color of ${where}`;
      if (body.edit === 'volume') return `Set the volume of ${where} to ${Math.round((v.volume ?? 1) * 100)}%`;
      return `Set the opacity of ${where} to ${Math.round((v.opacity ?? 1) * 100)}%`;
    }
    case 'setKeyframes': {
      // "Animated the scale and position of "talk.mp4"", "Removed the volume keyframes from ...".
      const words = (props: KeyProp[]) => {
        const w = [...new Set(props.map((p) => KEY_WORD[p]))];
        return w.length <= 1 ? w.join('') : `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}`;
      };
      const props = KEY_PROPS.filter((p) => p in body.keyframes);
      const set = props.filter((p) => body.keyframes[p]?.length);
      const off = props.filter((p) => !body.keyframes[p]?.length);
      // Say what happened, when it is one kind of change: a keyframe added, removed, changed, moved, or its easing.
      const clip = doc.clips.find((c) => c.id === body.clipId);
      if (clip) {
        const told = keyChangeLine(clip, body.keyframes, fps, words);
        if (told) return told;
      }
      if (!set.length) return `Removed the ${words(off)} keyframes from ${clipName(body.clipId)}`;
      return `Animated the ${words(set)} of ${clipName(body.clipId)}${off.length ? ` (removed the ${words(off)} keyframes)` : ''}`;
    }
    case 'setTextStyle':
      return body.style ? `Styled ${clipName(body.clipId)}` : `Reset the style of ${clipName(body.clipId)}`;
    case 'setClipTransition': {
      if (body.kind === null) return `Removed the transition from ${clipName(body.clipId)}`;
      // (A crossfade the core shortened or overlapped adds a note to this line: describeNotes.)
      if (body.kind === 'crossfade' && body.effect) {
        // "Added a whip transition to …", "Added a dip-to-black transition to …", "Added a dip-to-color transition (#ff8800) to …".
        const c = (body.color ?? '#000000').toLowerCase();
        const what = body.effect !== 'dip' ? `a ${TRANSITION_EFFECT_LABEL[body.effect].toLowerCase()} transition` : c === '#000000' ? 'a dip-to-black transition' : c === '#ffffff' ? 'a dip-to-white transition' : `a dip-to-color transition (${c})`;
        return `Added ${what} to ${clipName(body.clipId)}`;
      }
      return `Added a ${body.kind === 'crossfade' ? 'crossfade' : body.edge === 'in' ? 'fade from black' : 'fade to black'} to ${clipName(body.clipId)}`;
    }
    case 'setTextAnimation': {
      const a = body.animation;
      if (!a) return `Removed the animation from ${clipName(body.clipId)}`;
      const parts = (['in', 'out', 'loop'] as const).filter((k) => a[k]).map((k) => `${TEXT_ANIM_LABEL[a[k]!.preset]} ${k === 'loop' ? 'loop' : k}`);
      return `Animated ${clipName(body.clipId)} (${parts.join(', ')})`;
    }
    case 'setCounter':
      return body.counter ? `Made ${clipName(body.clipId)} count from ${body.counter.from} to ${body.counter.to}` : `Made ${clipName(body.clipId)} plain text again`;
    case 'setShape':
      return `Changed the shape of ${clipName(body.clipId)}`;
    case 'setClipAdjust':
      return body.filter ? `Applied the ${body.filter} filter to ${clipName(body.clipId)}` : `Adjusted the color of ${clipName(body.clipId)}`;
    case 'setClipFrame': {
      const only = (k: 'transform' | 'crop' | 'fit' | 'opacity' | 'background') => (['transform', 'crop', 'fit', 'opacity', 'background'] as const).every((x) => (x === k) === (body[x] !== undefined));
      if (only('background')) return `Changed the canvas of ${clipName(body.clipId)}`;
      if (only('crop')) return body.crop ? `Cropped ${clipName(body.clipId)}` : `Removed the crop from ${clipName(body.clipId)}`;
      if (only('opacity')) return `Set the opacity of ${clipName(body.clipId)} to ${Math.round((body.opacity ?? 1) * 100)}%`;
      return `Changed the position of ${clipName(body.clipId)}`;
    }
    case 'setClipSpeed':
      return `Set the speed of ${clipName(body.clipId)} to ${Number(body.speed.toFixed(2))}x${speedWillMute(doc, body.clipId, body.speed) ? '. Audio is muted above 4x' : ''}`;
    case 'setSpeedCurve':
      return speedCurveLine(clipName(body.clipId), body.curve);
    case 'reverseClip':
      return body.reverse ? `Reversed ${clipName(body.clipId)}` : `Played ${clipName(body.clipId)} forwards again`;
    case 'freezeFrame':
      return `Froze a frame of ${clipName(body.clipId)} for ${framesToSeconds(body.length, fps).toFixed(1)} s at ${formatTimecode(body.at, fps)}`;
    case 'setClipAudio': {
      const parts: string[] = [];
      if (body.muted !== undefined && body.volume === undefined && body.fadeIn === undefined && body.fadeOut === undefined) return `${body.muted ? 'Muted' : 'Unmuted'} ${clipName(body.clipId)}`;
      if (body.muted !== undefined) parts.push(body.muted ? 'muted' : 'unmuted');
      if (body.volume !== undefined) parts.push(`volume ${Math.round(body.volume * 100)}%`);
      if (body.fadeIn !== undefined) parts.push(`fade in ${framesToSeconds(body.fadeIn, fps).toFixed(1)} s`);
      if (body.fadeOut !== undefined) parts.push(`fade out ${framesToSeconds(body.fadeOut, fps).toFixed(1)} s`);
      return `Set ${parts.join(', ')} on ${clipName(body.clipId)}`;
    }
    case 'setTrackAudio': {
      const parts: string[] = [];
      if (body.muted !== undefined) parts.push(body.muted ? 'Muted' : 'Unmuted');
      if (body.solo !== undefined) parts.push(body.solo ? 'Soloed' : 'Unsoloed');
      return `${parts.join(' and ')} track "${trackName(body.trackId)}"`;
    }
    case 'detachAudio':
      return `Moved the audio of ${clipName(body.clipId)} to its own track, "${trackName(body.trackId)}"`;
    case 'addComment':
      return body.comment.kind === 'marker'
        ? `Added the marker "${short(body.comment.text, 40)}" on ${noteWhere(body.comment)}`
        : `Commented on ${noteWhere(body.comment)}: "${short(body.comment.text, 40)}"`;
    case 'editComment': {
      // "Edited a comment at 0:12" (its timeline time, while its clip is on this timeline).
      const note = doc.comments.find((c) => c.id === body.commentId);
      const place = note && notePlace(doc.clips, note);
      const where = place ? ` at ${shortTime(place.start, fps)}` : '';
      return `Edited a ${note && isMarker(note) ? 'marker' : 'comment'}${where}`;
    }
    case 'setNoteKind':
      return body.kind === 'marker' ? 'Made a comment into a marker' : 'Made a marker into a comment';
    case 'setMarkerColor':
      return `Made a marker ${body.color}`;
    case 'deleteComment':
      return doc.comments.find((c) => c.id === body.commentId && isMarker(c)) ? 'Deleted a marker' : 'Deleted a comment';
    case 'resolveComment':
      return 'Resolved a comment';
    case 'setClipAudioKit':
    case 'setTrackDucking':
      return describeAudioKit(doc, body);
    case 'swapAnimation':
      return describeSwapAnimation(doc, body.fromMediaId, body.media);
    case 'setMask':
    case 'setFrameStyle':
    case 'setChromaKey':
    case 'setRemoveBackground':
      return describeEffect(doc, body);
    case 'fillSlots':
    case 'setSlotFit':
      return describeSlots(doc, body);
    case 'setKeep':
    case 'setKit':
      return describeTemplateCommand(doc, body, (c) => clipLabel(doc, c));
    case 'setTranscript': {
      const m = doc.media.find((x) => x.id === body.transcript.mediaId);
      return `Saved the transcript of ${m ? `"${m.name}"` : 'a clip'}`;
    }
    case 'batch':
      return body.label;
    default:
      return 'Unknown change';
  }
}
