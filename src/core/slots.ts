/**
 * Template slots. Make template keeps the whole video: every camera clip becomes a SLOT and stays as
 * the example of what goes there (its footage, look, place and length). Text, shapes, animations and
 * sound stay the same. In a project made from the template you put your own files in the slots, by hand
 * or with Claude ("make the video").
 *
 * A slot is EMPTY while its clip still shows a file that came with the template
 * (`MediaItem.fromTemplate`): there is no second state to keep in step.
 *
 * - `fit: 'talk'`: someone speaks in the example. The slot takes the length of the new speech, and
 *   everything after it moves (apply.ts fillSlot).
 * - `fit: 'picture'`: the slot keeps its length, so cuts stay on the beat. A time-lapse slot plays the
 *   whole file in it.
 * - `group`: fast cuts in a row. One file on the group gives each cut its own part, in order.
 */
import { clipEnd, clipLength, clipSpeed, mediaFrames, playedFrames } from './time';
import { transcriptWords } from './captions';
import type { Clip, Doc, MediaItem, TrackKind } from './types';

export interface Slot {
  fit: 'talk' | 'picture';
  /** Slots with the same group are fast cuts in a row, filled together. */
  group?: string;
  /** What the example says there (its first words), so a person or an agent knows what belongs in it. */
  says?: string;
  /** The template's own speed, kept while a file that was too short plays slower: the next file gets it back. */
  speed?: number;
  /** The freeze frame a fill made after this clip, because the file was too short: the next fill takes it away. */
  still?: string;
  /** The template's freeze frame after this clip, while it shows a photo (a photo has no frames to freeze). */
  freeze?: string;
  /** What had to play slower to cover this slot (a card, the picture under a talk), with its own speed: the next length starts from that. By clip id. */
  slowed?: Record<string, number>;
  /** Settings a photo or a silent file can't have, kept for the next file. */
  was?: Pick<Clip, 'muted' | 'volume' | 'reverse' | 'curve'>;
}

export const SLOT_SAYS_MAX = 200;
/** A run of this many touching cuts, each at most this long, is one group. */
const GROUP_MIN = 3;
const GROUP_CUT_SECONDS = 1;
/** A picture slot with too little footage plays it slower, down to this speed; then its last frame holds. */
export const SLOT_SLOWEST = 0.5;

/** A slot this fast is a time-lapse: it plays the whole file (or the part given) in its length. */
export const SLOT_TIMELAPSE = 4;

/** Put a file in a slot. `in` and `out`: the part of the file, in source frames. */
export interface SlotFill {
  clipId: string;
  mediaId: string;
  in?: number;
  out?: number;
  /** Id for the still that holds the last frame when the footage is too short (always given: only used then). */
  holdId: string;
}

export interface FillSlots {
  type: 'fillSlots';
  fills: SlotFill[];
}

/** How slots take their length: from the new speech, or as it is. */
export interface SetSlotFit {
  type: 'setSlotFit';
  clipIds: string[];
  fit: Slot['fit'];
}

/** A clip's place in the template: "stays the same" (`keep`), or a slot. */
export function isSlot(clip: Pick<Clip, 'slot' | 'keep' | 'mediaId'>): boolean {
  return Boolean(clip.slot && !clip.keep && clip.mediaId);
}

/** Can this clip be a slot: camera footage or a photo on a video track (not an animation)? */
export function canBeSlot(clip: Pick<Clip, 'mediaId' | 'trackId'>, kinds: ReadonlyMap<string, TrackKind>, media: ReadonlyMap<string, MediaItem>): boolean {
  if (!clip.mediaId || kinds.get(clip.trackId) !== 'video') return false;
  const m = media.get(clip.mediaId);
  return Boolean(m && m.kind !== 'audio' && !m.animation);
}

/** The freeze frames that belong to the clip before them, by id: they follow it and are not slots themselves. */
export function slotStills(doc: Pick<Doc, 'clips'>): Set<string> {
  const byId = new Map(doc.clips.map((c) => [c.id, c]));
  const byStart = new Map(doc.clips.filter((c) => c.hold).map((c) => [`${c.trackId} ${c.start}`, c]));
  const out = new Set<string>();
  for (const c of doc.clips) {
    if (!c.mediaId || c.hold) continue;
    const made = c.slot?.still ? byId.get(c.slot.still) : undefined;
    const own = made && isStillOf(c, made) ? made : undefined;
    if (own) out.add(own.id);
    const next = c.slot?.freeze ? byId.get(c.slot.freeze) : byStart.get(`${c.trackId} ${clipEnd(own ?? c)}`);
    if (next && isFreezeOf(c, own, next)) out.add(next.id);
  }
  return out;
}

/**
 * Is this the template's own freeze frame of the clip before it: the same file, stopped where the clip
 * stops? It gets the last frame of every file the slot gets. (`still`: the one a fill made in between.)
 * With a photo in the slot it is that photo.
 */
export function isFreezeOf(clip: Clip, still: Clip | undefined, next: Clip): boolean {
  if (clip.hold || next.keep || next.trackId !== clip.trackId || next.mediaId !== clip.mediaId || next.start !== clipEnd(still ?? clip)) return false;
  if (!next.hold) return clip.slot?.freeze === next.id;
  const last = still ? still.in : clip.reverse ? clip.in : clip.out - 1;
  return Math.abs(next.in - last) <= Math.ceil(clipSpeed(clip)) + 1;
}

/** Is this freeze frame still the end of that slot (nobody moved it, gave it another file or pinned it)? */
export function isStillOf(slot: Clip, still: Clip): boolean {
  return slot.slot?.still === still.id && Boolean(still.hold) && !still.slot && !still.keep && still.trackId === slot.trackId && still.mediaId === slot.mediaId && still.start === clipEnd(slot);
}

/** The slot a clip belongs to: itself, or for a freeze frame at a slot's end the slot before it. */
export function slotOwner(doc: Pick<Doc, 'clips' | 'kit'>, clipId: string): string {
  const clip = doc.clips.find((c) => c.id === clipId);
  if (!clip || clip.slot || !clip.mediaId || !doc.kit?.template) return clipId;
  const owner = doc.clips.find((c) => {
    if (!isSlot(c) || c.trackId !== clip.trackId || c.start >= clip.start) return false;
    const made = c.slot!.still ? doc.clips.find((s) => isStillOf(c, s)) : undefined;
    return made?.id === clip.id || isFreezeOf(c, made, clip);
  });
  return owner?.id ?? clipId;
}

/** What the example says between its in and out points, or null when nobody is heard speaking. */
function spoken(doc: Pick<Doc, 'clips' | 'transcripts' | 'settings'>, clip: Clip): string | null {
  const sound = clip.audioDetached ? doc.clips.find((c) => c.linkedTo === clip.id) : clip;
  if (!sound || sound.muted || sound.volume === 0 || clip.hold || clip.reverse) return null;
  const t = doc.transcripts?.find((x) => x.mediaId === clip.mediaId);
  const fps = doc.settings.fps;
  if (t) {
    const words = transcriptWords(t).filter((w) => (w.start + w.end) / 2 >= clip.in / fps && (w.start + w.end) / 2 < clip.out / fps);
    if (words.length >= 2) return words.map((w) => w.text.trim()).join(' ');
    return null;
  }
  // Captions made from this clip: it speaks, even when the transcript is gone.
  const caps = doc.clips.filter((c) => c.caption?.clip === clip.id).sort((a, b) => a.start - b.start);
  return caps.length ? caps.map((c) => c.text ?? '').join(' ') : null;
}

const shorten = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= SLOT_SAYS_MAX ? one : `${one.slice(0, SLOT_SAYS_MAX - 1).trimEnd()}…`;
};

/** A picture on screen for at least this part of the video is a watermark or a frame, not footage. */
const WATERMARK_SHARE = 0.75;

/**
 * Camera clips that stay the same in a template: the ones set so (`keep`), and a picture that is on
 * screen for nearly the whole video (a watermark, a frame).
 *
 * Templates from before slots pinned their placeholders, and a file put in a pinned placeholder has the
 * pin too. So in a project made from such a template (no clip is a slot), a pin on your own file is not
 * a choice you made.
 */
export function staysTheSame(doc: Pick<Doc, 'clips' | 'media' | 'kit' | 'tracks'>): (clip: Clip) => boolean {
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const oldPins = Boolean(doc.kit?.template) && !doc.clips.some((c) => c.slot);
  const total = Math.max(0, ...doc.clips.map(clipEnd));
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  return (c) => {
    const m = c.mediaId ? media.get(c.mediaId) : undefined;
    if (c.keep && !(oldPins && canBeSlot(c, kinds, media) && !m!.fromTemplate)) return true;
    return m?.kind === 'image' && clipLength(c) >= total * WATERMARK_SHARE && doc.clips.some((o) => o.id !== c.id && o.start < clipEnd(c) && clipEnd(o) > c.start && canBeSlot(o, kinds, media));
  };
}

/**
 * The slots of a template: every camera clip that does not stay the same, with how it takes its length
 * and which fast cuts belong together. By clip id. A clip that is a slot already keeps how it takes its
 * length (and what its example says, when that is not known better).
 */
export function slotsFor(doc: Doc): Map<string, Slot> {
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const out = new Map<string, Slot>();
  const same = staysTheSame(doc);
  const stills = slotStills(doc);
  const footage = doc.clips.filter((c) => canBeSlot(c, kinds, media) && !same(c) && !stills.has(c.id));
  let groups = 0;
  for (const track of doc.tracks) {
    if (track.kind !== 'video') continue;
    const list = footage.filter((c) => c.trackId === track.id).sort((a, b) => a.start - b.start);
    let run: Clip[] = [];
    const close = () => {
      if (run.length >= GROUP_MIN) {
        groups += 1;
        for (const c of run) out.set(c.id, { fit: 'picture', group: `cuts-${groups}` });
      }
      run = [];
    };
    for (const c of list) {
      if (clipLength(c) > Math.round(GROUP_CUT_SECONDS * doc.settings.fps)) {
        close();
        continue;
      }
      if (run.length && clipEnd(run[run.length - 1]) !== c.start) close();
      run.push(c);
    }
    close();
  }
  for (const c of footage) {
    if (out.has(c.id)) continue;
    const said = spoken(doc, c);
    // (A slot that got another file has other words, or none: never the old ones.)
    const says = said ? shorten(said) : media.get(c.mediaId!)?.fromTemplate || !doc.kit?.template ? c.slot?.says : undefined;
    const fit = c.slot && !c.slot.group ? c.slot.fit : says ? 'talk' : 'picture';
    out.set(c.id, { fit, ...(says ? { says } : {}), ...(c.slot?.still && stills.has(c.slot.still) ? { still: c.slot.still } : {}), ...(c.slot?.freeze && stills.has(c.slot.freeze) ? { freeze: c.slot.freeze } : {}), ...(c.slot?.slowed ? { slowed: c.slot.slowed } : {}) });
  }
  return out;
}

/** Footage kept around the part an example shows, for its transitions and small trims. */
const EXAMPLE_MARGIN_SECONDS = 0.5;

/** The part of a file a template's example needs. */
export interface ExamplePart {
  mediaId: string;
  /** Source frames. */
  from: number;
  to: number;
}

/**
 * The videos of a template that only slots show, and the part of each that is needed: Make template
 * saves a small copy of that part (src/main/templates.ts), so a template stays light. A file that a
 * clip which stays the same uses too is kept whole.
 */
export function exampleParts(doc: Doc): ExamplePart[] {
  const margin = Math.round(EXAMPLE_MARGIN_SECONDS * doc.settings.fps);
  const stills = slotStills(doc);
  return doc.media.flatMap((m) => {
    if (m.kind !== 'video' || m.animation) return [];
    const users = doc.clips.filter((c) => c.mediaId === m.id);
    const picture = users.filter((c) => !c.linkedTo);
    if (!picture.length || !picture.every((c) => isSlot(c) || stills.has(c.id)) || users.some((c) => c.linkedTo && !picture.some((p) => p.id === c.linkedTo))) return [];
    const max = mediaFrames(m.probe.durationSec, doc.settings.fps);
    // Beats, bleeps and speech cleanup are kept in seconds of the file: its start stays where it is.
    const fixed = users.some((c) => c.audioKit);
    // A crossfade shows footage from before the in point, at the speed the clip starts with (a ramp can start fast).
    const lead = Math.max(margin, ...users.map((c) => Math.ceil(-playedFrames(c, -(c.transitionIn?.length ?? 0)))));
    return [{ mediaId: m.id, from: fixed ? 0 : Math.max(0, Math.min(...users.map((c) => c.in)) - lead), to: Math.min(max, Math.max(...users.map((c) => c.out)) + margin) }];
  });
}

/** The template with a file's small copy in place of the file: everything counted in its frames moves with the new start. */
export function withExample(doc: Doc, part: ExamplePart, copy: { path: string; name: string; probe: MediaItem['probe'] }): Doc {
  const by = -part.from;
  const users = new Set(doc.clips.filter((c) => c.mediaId === part.mediaId).map((c) => c.id));
  return {
    ...doc,
    media: doc.media.map((m) => (m.id === part.mediaId ? { ...m, ...copy, proxy: null } : m)),
    clips: doc.clips.map((c) => {
      if (!users.has(c.id) || !by) return c;
      const next: Clip = { ...c, in: c.in + by, out: c.out + by };
      if (c.rangeEdits) next.rangeEdits = c.rangeEdits.map((r) => ({ ...r, from: r.from + by, to: r.to + by }));
      if (c.keyframes) next.keyframes = Object.fromEntries(Object.entries(c.keyframes).map(([k, list]) => [k, list?.map((x) => ({ ...x, at: x.at + by }))])) as Clip['keyframes'];
      return next;
    }),
    comments: doc.comments.map((n) => {
      const start = users.has(n.clipId);
      const end = n.endClipId === undefined ? start : users.has(n.endClipId);
      return by && (start || end) ? { ...n, at: start ? n.at + by : n.at, ...(n.end !== undefined && end ? { end: n.end + by } : {}) } : n;
    }),
  };
}

/** One slot of a project, or one group of fast cuts, in timeline order. */
export interface SlotInfo {
  /** 1 for the first on the timeline. */
  n: number;
  clipIds: string[];
  fit: 'talk' | 'picture';
  group?: string;
  says?: string;
  start: number;
  /** Timeline frames (a group: all its cuts together). */
  length: number;
  /** It still shows the template's example (a group: at least one of its cuts does). */
  empty: boolean;
}

/** The project's slots. Empty for a project that was not made from a template, and for the template itself. */
export function projectSlots(doc: Pick<Doc, 'clips' | 'media' | 'kit' | 'tracks'>): SlotInfo[] {
  if (!doc.kit?.template) return [];
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const order = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const list = doc.clips.filter(isSlot).sort((a, b) => a.start - b.start || (order.get(b.trackId) ?? 0) - (order.get(a.trackId) ?? 0));
  const out: SlotInfo[] = [];
  const byGroup = new Map<string, SlotInfo>();
  for (const c of list) {
    const empty = Boolean(media.get(c.mediaId!)?.fromTemplate);
    const slot = c.slot!;
    const open = slot.group ? byGroup.get(slot.group) : undefined;
    if (open) {
      open.clipIds.push(c.id);
      open.length += clipLength(c);
      open.empty ||= empty;
      continue;
    }
    const info: SlotInfo = { n: out.length + 1, clipIds: [c.id], fit: slot.fit, start: c.start, length: clipLength(c), empty, ...(slot.group ? { group: slot.group } : {}), ...(slot.says && empty ? { says: slot.says } : {}) };
    out.push(info);
    if (slot.group) byGroup.set(slot.group, info);
  }
  return out;
}

/**
 * Which part of which file goes in each of these slots (in timeline order):
 * - as many files as slots, or more: one each;
 * - fewer files than slots (one video on ten fast cuts): the slots are shared out over the files in
 *   order, and each file gives its slots one part from every equal stretch of it.
 * `part`: use only this part of the (one) file, in source frames.
 */
export function planFills(doc: Doc, clipIds: readonly string[], mediaIds: readonly string[], makeId: () => string, part: { in?: number; out?: number } = {}): SlotFill[] {
  const clips = clipIds.map((id) => doc.clips.find((c) => c.id === id)).filter((c): c is Clip => Boolean(c)).sort((a, b) => a.start - b.start);
  const files = mediaIds.map((id) => doc.media.find((m) => m.id === id)).filter((m): m is MediaItem => Boolean(m));
  if (!clips.length || !files.length) return [];
  const share = files.length >= clips.length ? clips.map((_, i) => i) : clips.map((_, i) => Math.floor((i * files.length) / clips.length));
  return clips.map((clip, i) => {
    const file = files[share[i]];
    const fill: SlotFill = { clipId: clip.id, mediaId: file.id, holdId: makeId() };
    const mates = share.flatMap((f, k) => (f === share[i] ? [k] : []));
    if (mates.length === 1 || file.kind === 'image' || clip.hold) return { ...fill, ...(part.in !== undefined ? { in: part.in } : {}), ...(part.out !== undefined ? { out: part.out } : {}) };
    const first = part.in ?? 0;
    const max = Math.min(part.out ?? Infinity, mediaFrames(file.probe.durationSec, doc.settings.fps));
    if (first >= max) return { ...fill, in: first, out: max };
    const stretch = (max - first) / mates.length;
    const need = Math.max(1, Math.round(clipLength(clip) * clipSpeed(clip)));
    const middle = first + (mates.indexOf(i) + 0.5) * stretch;
    fill.in = Math.max(first, Math.min(max - 1, Math.max(first, max - need), Math.round(middle - need / 2)));
    fill.out = Math.min(max, fill.in + need);
    return fill;
  });
}

/** The line in History. */
export function describeSlots(doc: Doc, body: FillSlots | SetSlotFit): string {
  if (body.type === 'setSlotFit') return body.fit === 'talk' ? "A slot's length follows the speech" : 'A slot keeps its length';
  const files = [...new Set(body.fills.map((f) => f.mediaId))].map((id) => doc.media.find((m) => m.id === id)?.name ?? 'a file');
  const what = files.length === 1 ? `"${files[0]}"` : `${files.length} files`;
  return `Put ${what} in ${body.fills.length === 1 ? 'a slot' : `${body.fills.length} slots`}`;
}
