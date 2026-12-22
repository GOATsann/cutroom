/**
 * Seamless loop: a looping reel whose end flows into its start. The classic way: the
 * opening clip's first N frames are copied onto a new track over the last N frames of the timeline,
 * fading in (opacity 0 to 1), and the first N frames of the timeline are cut away (every track moves
 * left by N). The last frame then shows the opening footage's frame N - 1 at full opacity and the
 * first frame its frame N: played on a loop, the picture runs on without a jump.
 */
import { clipEnd, clipLength, toClipTime } from './time';
import type { CommandBody } from './commands';
import { MAX_KEYS_PER_PROP, baseOpacityAt, type Keyframe } from './keyframes';
import type { Clip, Doc } from './types';

export interface LoopPlan {
  commands: CommandBody[];
  /** The opening clip and the copy of its first frames. */
  openingId: string;
  copyId: string;
  /** Frames cut from the start (and copied over the end). */
  length: number;
}

export interface LoopCheck {
  /** What the first and last frames of the timeline show: the top picture clip there and its source frame. */
  first: { clipId: string; mediaId: string; sourceFrame: number } | null;
  last: { clipId: string; mediaId: string; sourceFrame: number } | null;
  /** The last frame's picture is the source frame right before the first frame's, of the same file. */
  continuous: boolean;
}

function fail(message: string): never {
  throw new Error(message);
}

/** The opening clip: the picture at frame 0 on the lowest video track that has one. */
function openingClip(doc: Doc): Clip | undefined {
  const video = doc.tracks.filter((t) => t.kind === 'video').reverse();
  for (const t of video) {
    const c = doc.clips.find((x) => x.trackId === t.id && x.start === 0 && x.mediaId);
    if (c) return c;
  }
  return undefined;
}

/** The end of the picture: the last frame any clip on a video track shows (sound may run on past it). */
export function pictureEnd(doc: Doc): number {
  const video = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  return doc.clips.filter((c) => video.has(c.trackId) && c.mediaId).reduce((n, c) => Math.max(n, clipEnd(c)), 0);
}

/** A clip whose sound plays at normal speed (what the loop can copy and fade). */
function plainSound(doc: Doc, c: Clip): boolean {
  const m = c.mediaId ? doc.media.find((x) => x.id === c.mediaId) : undefined;
  const track = doc.tracks.find((t) => t.id === c.trackId);
  if (!m || !m.probe.hasAudio || m.kind === 'image' || !track || (track.kind !== 'audio' && track.kind !== 'video')) return false;
  if (c.muted || c.hold || c.reverse || c.curve || (c.length !== undefined && c.length !== c.out - c.in)) return false;
  return !(track.kind === 'video' && c.audioDetached);
}

/**
 * The commands that make the timeline loop seamlessly over `length` frames (one batch, one undo step).
 * `newId` makes the new tracks' and clips' ids. Throws a plain message when it can't be done.
 *
 * The picture: the opening clip's first N frames are copied (with its keyframes, mask, clip frame, chroma key, edits on parts and
 * opacity; the blend's 0-to-1 ramp multiplied into its opacity) over the last N frames of the picture.
 * The sound crossfades too: the first N frames of every sound at normal speed are copied over the
 * end, fading in, while the sounds that end there fade out. Then N frames are cut from the start of
 * every track: clips ending there are deleted (their separate audio and captions with them), clips
 * starting there are trimmed, and everything moves left by N (separate audio and captions follow).
 */
export function planSeamlessLoop(doc: Doc, length: number, newId: (kind: 'track' | 'clip') => string): LoopPlan {
  const N = Math.round(length);
  if (!(N >= 2)) fail('A seamless loop needs at least 2 frames to blend.');
  const A = openingClip(doc) ?? fail('A seamless loop starts from the video clip at the very start of the timeline. Put a clip at 0:00 first.');
  const media = doc.media.find((m) => m.id === A.mediaId);
  if (!media || media.kind === 'audio') fail('A seamless loop needs a picture at the start of the timeline.');
  if (A.reverse || A.hold || A.curve || (A.length !== undefined && A.length !== A.out - A.in)) fail('The opening clip plays at another speed, reversed or frozen. Play it at normal speed first, then make the loop.');
  const T = pictureEnd(doc);
  if (clipLength(A) < 2 * N + 1) fail(`The opening clip is too short to blend ${N} frames. Use a shorter blend or a longer first clip.`);
  if (T < 3 * N) fail(`The video is too short to blend ${N} frames. Use a shorter blend.`);
  const ownOpacityKeys = A.keyframes?.opacity?.length ?? 0;
  if (ownOpacityKeys > 0 && N > MAX_KEYS_PER_PROP) fail(`The opening clip's opacity is animated: a blend of at most ${MAX_KEYS_PER_PROP} frames can follow it. Use a shorter blend.`);
  const commands: CommandBody[] = [];
  const end = T - N;
  // The picture's copy (built before anything moves).
  const trackId = newId('track');
  const copyId = newId('clip');
  const copy: Omit<Clip, 'editedBy'> = { id: copyId, trackId, mediaId: A.mediaId, start: end - N, in: A.in, out: A.in + N };
  for (const k of ['transform', 'crop', 'fit', 'background', 'adjust', 'filter', 'rangeEdits', 'volume', 'mask', 'frameStyle', 'chromaKey', 'removeBg'] as const) if (A[k] !== undefined) (copy as Record<string, unknown>)[k] = A[k];
  const keys = { ...(A.keyframes ?? {}) };
  delete keys.opacity;
  if (Object.keys(keys).length) copy.keyframes = keys;
  const sounds = plainSound(doc, A);
  if (sounds) copy.fadeIn = N;
  // (Footage without sound, or a still, has nothing to mute: a clip of it can't be marked muted.)
  else if (media.probe.hasAudio && media.kind !== 'image') copy.muted = true;
  // Its opacity: the opening clip's own on each frame, times the ramp (0 on the first frame, 1 on the last).
  const ramp = (j: number) => j / (N - 1);
  const opacity: Keyframe[] = ownOpacityKeys
    ? Array.from({ length: N }, (_, j) => ({ at: A.in + j, value: Math.round(baseOpacityAt(A, A.start + j) * ramp(j) * 10000) / 10000, ease: 'linear' as const }))
    : [{ at: A.in, value: 0, ease: 'linear' }, { at: A.in + N - 1, value: A.opacity ?? 1 }];
  // The sounds' copies: the first N frames of each sound at normal speed (but the opening clip's own,
  // which its picture's copy plays), each on a new audio track at the bottom, fading in.
  const soundCopies: Omit<Clip, 'editedBy'>[] = [];
  for (const c of doc.clips) {
    if (c.id === A.id || c.start >= N || clipEnd(c) <= c.start || !plainSound(doc, c)) continue;
    const len = Math.min(clipEnd(c), N) - c.start;
    soundCopies.push({ id: newId('clip'), trackId: newId('track'), mediaId: c.mediaId, start: end - N + c.start, in: c.in, out: c.in + len, fadeIn: len, ...(c.volume !== undefined ? { volume: c.volume } : {}) });
  }

  // Clips that follow another (separated audio, captions made from footage) trim and move with it.
  const leadOf = (c: Clip) => c.linkedTo ?? c.caption?.clip;
  const gone = new Set(doc.clips.filter((c) => c.id !== A.id && clipEnd(c) <= N).map((c) => c.id));
  const follows = (c: Clip) => {
    const lead = leadOf(c);
    return Boolean(lead && !gone.has(lead) && doc.clips.some((x) => x.id === lead));
  };
  // First the clips that end inside the cut-away part go, followers before the clips they follow
  // (the opening clip still covers that part, so no gap closes by itself).
  const deleted = doc.clips.filter((c) => gone.has(c.id)).sort((x, y) => Number(Boolean(leadOf(y))) - Number(Boolean(leadOf(x))));
  for (const c of deleted) commands.push({ type: 'deleteClip', clipId: c.id });
  // Then the clips that start inside it lose that part, followers first (so they are cut once, not
  // also again with the clip they follow).
  const trimmed = doc.clips.filter((c) => !gone.has(c.id) && c.start < N && clipEnd(c) > N).sort((x, y) => Number(follows(y)) - Number(follows(x)));
  for (const c of trimmed) commands.push({ type: 'trimClip', clipId: c.id, edge: 'start', delta: N - c.start });
  // Everything moves left by N (followers with the clips they follow).
  const moves = doc.clips.filter((c) => !gone.has(c.id) && !follows(c) && clipEnd(c) > N).map((c) => ({ clipId: c.id, trackId: c.trackId, start: Math.max(N, c.start) - N }));
  if (moves.length) commands.push({ type: 'moveClips', moves });
  // The sounds that end with the picture fade out under the copies.
  for (const c of doc.clips) {
    if (gone.has(c.id) || clipEnd(c) !== T || !plainSound(doc, c)) continue;
    const len = clipEnd(c) - Math.max(N, c.start);
    const fade = Math.min(N, len - (c.start < N ? 0 : c.fadeIn ?? 0));
    if (fade > (c.fadeOut ?? 0)) commands.push({ type: 'setClipAudio', clipId: c.id, fadeOut: fade });
  }
  // The copies, the picture's on a track of its own above the opening clip's.
  const index = doc.tracks.findIndex((t) => t.id === A.trackId);
  commands.push({ type: 'addTrack', track: { id: trackId, name: 'Loop blend', kind: 'video' }, index: Math.max(0, index) });
  commands.push({ type: 'addClip', clip: copy });
  commands.push({ type: 'setKeyframes', clipId: copyId, keyframes: { opacity } });
  soundCopies.forEach((c, i) => {
    commands.push({ type: 'addTrack', track: { id: c.trackId, name: i ? `Loop blend audio ${i + 1}` : 'Loop blend audio', kind: 'audio' } });
    commands.push({ type: 'addClip', clip: c });
  });
  return { commands, openingId: A.id, copyId, length: N };
}

/** What the first and last frames show (the top picture clip and its source frame), and whether they run on. */
export function checkLoop(doc: Doc): LoopCheck {
  const T = pictureEnd(doc);
  const order = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const video = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  const at = (f: number) => {
    const c = doc.clips
      .filter((x) => video.has(x.trackId) && x.mediaId && f >= x.start && f < clipEnd(x) && baseOpacityAt(x, f) > 0)
      .sort((a, b) => (order.get(a.trackId) ?? 0) - (order.get(b.trackId) ?? 0))[0];
    return c ? { clipId: c.id, mediaId: c.mediaId!, sourceFrame: toClipTime(c, f) } : null;
  };
  const first = T > 0 ? at(0) : null;
  const last = T > 0 ? at(T - 1) : null;
  return { first, last, continuous: Boolean(first && last && first.mediaId === last.mediaId && last.sourceFrame + 1 === first.sourceFrame) };
}
