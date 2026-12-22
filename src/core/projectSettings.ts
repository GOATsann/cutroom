/**
 * Changing a project's size or frame rate while working.
 *
 * FRAME RATE. Every time in a project is a whole number of frames at the project's rate: clip
 * starts, ins and outs (source frames are counted at the project rate too), lengths, freeze frames,
 * speed shifts, fades, transitions, part edits, comments (open and in history). A new rate converts
 * each of them by ONE rule, rounding to the nearest frame at the new rate:
 *   - a clip keeps its place by its two timeline edges, each rounded on its own (start and end), so
 *     clips that touched still touch and clips that did not overlap never overlap (rounding is
 *     monotonic);
 *   - at normal speed the footage follows the clip's offset (timeline start minus source in), also
 *     rounded on its own, so a picture and its separate sound with the same offset stay exactly in
 *     sync, and one moved by hand stays within a frame;
 *   - at another speed the source keeps its first frame (its last when reversed) and its length is
 *     the new length times the clip's speed, as a trim sizes it;
 *   - a freeze frame keeps the nearest source frame.
 * Converting up and back down gives the original times exactly; down and back up and down again
 * gives what the first conversion gave (no drift on repeated round trips). A clip shorter than one
 * frame at the new rate refuses the change (it names the clip and the fix).
 *
 * SIZE. The picture placement is worked out from the frame size each time (fit or fill), so a new
 * size re-fits every picture by itself. Positions moved by hand (offsets from the centre, in
 * project pixels) scale with the frame: x with the width, y with the height.
 */
import { CommandError } from './commands';
import { TRANSFORM_LIMITS } from './frame';
import { clipEnd, clipTimes, fpsFraction, mediaFrames } from './time';
import { LIMITS } from './validate';
import { mapKeyTimes, KEY_RANGE } from './keyframes';
import { fitCurve } from './speedCurve';
import { placeCaption } from './captions';
import type { ArchivedComment, Clip, Comment, Doc, MediaItem } from './types';

function fail(message: string): never {
  throw new CommandError(message);
}

/** Frames at rate `from` to the nearest frame at rate `to`, with the exact rates (29.97 is 30000/1001). */
export function convertFrames(f: number, from: number, to: number): number {
  const a = fpsFraction(from);
  const b = fpsFraction(to);
  return Math.round((f * b.num * a.den) / (b.den * a.num));
}

/** "29.97 fps", "30 fps". */
export function fpsLabel(fps: number): string {
  return `${Number(fps.toFixed(3))} fps`;
}

/** Leave `length` out when the clip plays at normal speed (it is the source length then). */
function normal(clip: Clip): Clip {
  if (clip.length !== undefined && !clip.hold && clip.length === clip.out - clip.in && (clip.speed === undefined || clip.speed === 1)) {
    const next = { ...clip };
    delete next.length;
    delete next.speed;
    delete next.speedShift;
    return next;
  }
  return clip;
}

/** Shorten fades that no longer fit the clip (fade-in first keeps its length). */
function fitFades(clip: Clip): Clip {
  const len = clipEnd(clip) - clip.start;
  let fi = clip.fadeIn;
  let fo = clip.fadeOut;
  if (fi !== undefined && fi > len) fi = len;
  if (fo !== undefined && (fi ?? 0) + fo > len) fo = Math.max(0, len - (fi ?? 0));
  const next = { ...clip };
  if (!fi) delete next.fadeIn;
  else next.fadeIn = fi;
  if (!fo) delete next.fadeOut;
  else next.fadeOut = fo;
  return next;
}

/** Keep a source window [a, b) inside [0, max): move it (never shrink it) when rounding pushed it past an end. */
function inside(a: number, b: number, max: number): [number, number] {
  if (b > max) {
    a -= b - max;
    b = max;
  }
  if (a < 0) {
    b -= a;
    a = 0;
  }
  return [a, Math.min(b, max)];
}

/** One clip at the new rate (comments are converted separately). */
function convertClip(c: Clip, media: MediaItem | undefined, from: number, to: number, describe: (c: Clip) => string): Clip {
  const T = (f: number) => convertFrames(f, from, to);
  const start = T(c.start);
  const len = T(clipEnd(c)) - start;
  if (len < 1) fail(`${describe(c)} is shorter than one frame at ${fpsLabel(to)}. Make it longer or delete it, then change the frame rate.`);
  const max = media ? mediaFrames(media.probe.durationSec, to) : Infinity;
  let next: Clip = { ...c, start };
  if (c.hold) {
    const at = Math.max(0, Math.min(T(c.in), max - 1));
    next = { ...next, in: at, out: at + 1, length: len };
  } else if (c.length === undefined) {
    // Normal speed: the footage keeps the clip's offset (rounded on its own), so linked sound stays in sync.
    // Past the footage's end (rounding at the new rate), the end is trimmed: the in point stays
    // where the offset puts it, so a round trip keeps it (moving the footage would shift it a frame).
    const offset = convertFrames(c.start - c.in, from, to);
    let [a, b] = [start - offset, start - offset + len];
    if (a < 0) [a, b] = inside(a, b, max);
    if (b > max) {
      b = max;
      if (b - a < 1) a = b - 1;
    }
    next = { ...next, in: a, out: b };
  } else {
    // Another speed: the source keeps the end that plays first and is sized from the speed.
    const speed = c.speed ?? (c.out - c.in) / c.length;
    const span = Math.max(1, Math.round(len * speed));
    const [a, b] = c.reverse ? inside(T(c.out) - span, T(c.out), max) : inside(T(c.in), T(c.in) + span, max);
    next = { ...next, in: a, out: b, length: len };
    // A speed curve is fitted to the converted source range (its stored scale counted old frames).
    if (c.curve) next.curve = fitCurve(c.curve, b - a);
    if (b - a < 1) fail(`${describe(c)} is too short to keep its speed at ${fpsLabel(to)}. Make it longer, then change the frame rate.`);
  }
  if (c.speedShift !== undefined) next.speedShift = T(c.speedShift);
  if (c.fadeIn !== undefined) next.fadeIn = T(c.fadeIn);
  if (c.fadeOut !== undefined) next.fadeOut = T(c.fadeOut);
  if (c.transitionIn) next.transitionIn = { ...c.transitionIn, length: Math.max(1, T(c.transitionIn.length)) };
  if (c.transitionOut) next.transitionOut = { ...c.transitionOut, length: Math.max(1, T(c.transitionOut.length)) };
  if (c.rangeEdits) {
    next.rangeEdits = c.rangeEdits.map((r) => {
      const a = T(r.from);
      return { ...r, from: a, to: Math.max(a + 1, T(r.to)) };
    });
  }
  if (c.keyframes) {
    // Keyframes are footage positions, converted exactly (they may sit between frames); a freeze
    // frame's count from its (converted) source frame.
    const a = fpsFraction(from);
    const b = fpsFraction(to);
    const r = (b.num * a.den) / (b.den * a.num);
    next.keyframes = c.hold ? mapKeyTimes(c.keyframes, (at) => next.in + (at - c.in) * r) : mapKeyTimes(c.keyframes, (at) => at * r);
  }
  // Caption word times: each word keeps its place on the timeline, rounded like the
  // clip's edges; the link's footage times convert exactly (they may sit between frames).
  if (c.words) {
    const base = c.start - c.in;
    const off = convertFrames(base, from, to);
    next.words = c.words.map(([a, b]) => {
      const s = T(base + a) - off;
      return [s, Math.max(s + 1, T(base + b) - off)];
    });
  }
  if (c.caption) {
    const a = fpsFraction(from);
    const b = fpsFraction(to);
    const r = (b.num * a.den) / (b.den * a.num);
    const x = (v: number) => Math.round(v * r * 1e6) / 1e6;
    next.caption = { ...c.caption, from: x(c.caption.from), to: x(c.caption.to), words: c.caption.words.map(([p, q]) => [x(p), x(q)]) };
    if (c.caption.shift) next.caption.shift = T(c.caption.shift);
  }
  // Hidden captions (footage trimmed away): their links convert exactly; their place is worked out when they come back.
  if (c.hiddenCaptions) {
    const a = fpsFraction(from);
    const b = fpsFraction(to);
    const r = (b.num * a.den) / (b.den * a.num);
    const x = (v: number) => Math.round(v * r * 1e6) / 1e6;
    next.hiddenCaptions = c.hiddenCaptions.map((h) => ({ ...h, caption: { ...h.caption!, from: x(h.caption!.from), to: x(h.caption!.to), words: h.caption!.words.map(([p, q]) => [x(p), x(q)] as [number, number]), ...(h.caption!.shift ? { shift: T(h.caption!.shift) } : {}) } }));
  }
  next = fitFades(normal(next));
  if (next.speedShift === 0 || next.length === undefined) delete next.speedShift;
  return next;
}

/** Linked captions are placed again from their converted footage times, so they stay on the same words. */
function replaceCaptions(clips: Clip[]): Clip[] {
  if (!clips.some((c) => c.caption)) return clips;
  const byId = new Map(clips.map((c) => [c.id, c]));
  return clips.map((c) => {
    const lead = c.caption ? byId.get(c.caption.clip) : undefined;
    if (!c.caption || !lead || lead.hold || lead.reverse) return c;
    const placed = placeCaption(c.caption, lead);
    return placed ? { ...c, start: placed.start, in: placed.in, out: placed.out, words: placed.words } : c;
  });
}

/**
 * A clip at normal speed that ended on its footage's last frame still does at the new rate, when
 * nothing on its track is in the way of the frame or two that may take (rounding can leave it a
 * frame short); so 59.94 to 30 and back gives the same in and out.
 */
function keepFootageEnds(doc: Doc, clips: Clip[], from: number, to: number): Clip[] {
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const ends = doc.clips.map((c) => {
    const m = c.mediaId ? media.get(c.mediaId) : undefined;
    return Boolean(m && c.length === undefined && !c.hold && !c.reverse && c.out === mediaFrames(m.probe.durationSec, from));
  });
  if (!ends.some(Boolean)) return clips;
  const byTrack = new Map<string, Clip[]>();
  for (const c of clips) byTrack.set(c.trackId, [...(byTrack.get(c.trackId) ?? []), c]);
  return clips.map((c, i) => {
    if (!ends[i]) return c;
    const max = mediaFrames(media.get(c.mediaId!)!.probe.durationSec, to);
    if (c.out >= max || c.length !== undefined) return c;
    const end = c.start + (max - c.in);
    if ((byTrack.get(c.trackId) ?? []).some((o) => o.id !== c.id && o.start < end && clipEnd(o) > c.start)) return c;
    return { ...c, out: max };
  });
}

/** A comment's source frames at the new rate, kept inside its clip's (converted) footage. */
function convertComment(cm: Comment, clip: Clip | undefined, from: number, to: number, endClip?: Clip): Comment {
  const T = (f: number) => convertFrames(f, from, to);
  if (cm.endClipId !== undefined || cm.clipId === '') {
    // A range across clips: each end inside its own clip, or a timeline frame.
    const at = clip ? Math.max(clip.in, Math.min(clip.out - 1, T(cm.at))) : Math.max(0, T(cm.at));
    let end = cm.end !== undefined ? T(cm.end) : undefined;
    if (end !== undefined) end = endClip ? Math.max(endClip.in + 1, Math.min(endClip.out, end)) : cm.endClipId === undefined ? Math.max(at + 1, end) : Math.max(1, end);
    return { ...cm, at, ...(end !== undefined ? { end } : {}) };
  }
  let at = T(cm.at);
  let end = cm.end !== undefined ? T(cm.end) : undefined;
  if (clip) {
    at = Math.max(clip.in, Math.min(clip.out - 1, at));
    if (end !== undefined) end = Math.max(at + 1, Math.min(clip.out, end));
  } else if (end !== undefined) end = Math.max(at + 1, end);
  return { ...cm, at, ...(end !== undefined ? { end } : {}) };
}

/**
 * The whole document at a new frame rate (see the rule above). Throws CommandError when a clip would
 * be shorter than one frame there.
 */
export function changeFrameRate(doc: Doc, fps: number, describe: (c: Clip) => string): Doc {
  const from = doc.settings.fps;
  if (fps === from) return doc;
  const media = new Map(doc.media.map((m) => [m.id, m]));
  let clips = doc.clips.map((c) => convertClip(c, c.mediaId ? media.get(c.mediaId) : undefined, from, fps, describe));
  clips = replaceCaptions(keepFootageEnds(doc, clips, from, fps));
  const byId = new Map(clips.map((c) => [c.id, c]));
  const comments = doc.comments.map((cm) => convertComment(cm, byId.get(cm.clipId), from, fps, cm.endClipId ? byId.get(cm.endClipId) : undefined));
  const archivedComments = doc.archivedComments.map((a): ArchivedComment => {
    const next: ArchivedComment = { ...a, comment: convertComment(a.comment, undefined, from, fps) };
    if (a.timelineAt !== undefined) next.timelineAt = convertFrames(a.timelineAt, from, fps);
    return next;
  });
  const out = { ...doc, settings: { ...doc.settings, fps }, clips, comments, archivedComments };
  assertFits(doc, out, describe);
  return out;
}

/**
 * A higher rate makes every time a bigger number of frames. Refuse the rate when any of them would
 * pass the longest timeline a project file holds (it would not save), naming what and the fix.
 */
function assertFits(was: Doc, doc: Doc, describe: (c: Clip) => string): void {
  const max = LIMITS.maxFrames;
  const rate = fpsLabel(doc.settings.fps);
  const tooBig = (t: number) => !Number.isFinite(t) || Math.abs(t) > max;
  const old = new Map(was.clips.map((c) => [c.id, c]));
  for (const c of doc.clips) {
    if (clipTimes(c).some(tooBig)) {
      fail(`${describe(old.get(c.id) ?? c)} would run past the longest timeline Cutroom supports at ${rate}. Pick a lower frame rate, or shorten that clip or move it earlier first.`);
    }
  }
  const at = (cm: Comment) => [cm.at, ...(cm.end !== undefined ? [cm.end] : [])];
  if (doc.comments.some((cm) => at(cm).some(tooBig))) {
    fail(`A comment would be past the longest timeline Cutroom supports at ${rate}. Pick a lower frame rate.`);
  }
  if (doc.archivedComments.some((a) => at(a.comment).some(tooBig) || (a.timelineAt !== undefined && tooBig(a.timelineAt)))) {
    fail(`A resolved or deleted comment would be past the longest timeline Cutroom supports at ${rate}. Pick a lower frame rate.`);
  }
}

/** The document at a new frame size: pictures re-fit by themselves; hand-moved positions scale with the frame. */
export function changeSize(doc: Doc, width: number, height: number): Doc {
  const { width: W, height: H } = doc.settings;
  if (width === W && height === H) return doc;
  const lim = TRANSFORM_LIMITS.offset;
  const scaled = (v: number, k: number) => Math.max(-lim, Math.min(lim, Math.round(v * k * 10) / 10 + 0));
  const clips = doc.clips.map((c) => {
    let next = c.transform && (c.transform.x || c.transform.y) ? { ...c, transform: { ...c.transform, x: scaled(c.transform.x, width / W), y: scaled(c.transform.y, height / H) } } : c;
    // Position keyframes scale the same way.
    if (c.keyframes?.x || c.keyframes?.y) {
      const kf = { ...c.keyframes };
      const [lo, hi] = KEY_RANGE.x;
      if (kf.x) kf.x = kf.x.map((k) => ({ ...k, value: Math.max(lo, Math.min(hi, scaled(k.value, width / W))) }));
      if (kf.y) kf.y = kf.y.map((k) => ({ ...k, value: Math.max(lo, Math.min(hi, scaled(k.value, height / H))) }));
      next = { ...next, keyframes: kf };
    }
    return next;
  });
  return { ...doc, settings: { ...doc.settings, width, height }, clips };
}
