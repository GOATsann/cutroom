/**
 * Templates. Any project can become a template: "Make template" saves a COPY of it,
 * so editing the project later never changes the template; to change a template,
 * open the template itself and edit it.
 *
 * A template is the whole video, as it is on the timeline shown:
 * - Text, shapes, animations, sounds and music STAY THE SAME (with their media copied in).
 * - Camera clips and photos on video tracks become SLOTS (core/slots.ts): the next video's own files go
 *   there. The old footage stays in the slot as its example, as a small copy (src/main/templates.ts). A
 *   camera clip with `keep` ("Stays the same": a logo, an intro) is no slot.
 * - LEFT OUT: the captions (they are made again from the new speech, in the template's caption style),
 *   comments, transcripts and History. Markers (a named flag on the ruler, a tag rather than a to-do)
 *   stay with their clip, and so do a music clip's beats and drops (its audioKit).
 *
 * Templates made before slots keep only pinned clips; they open and work as they did (no slots).
 *
 * The house styles are taken from the project when the template is made (the caption style, the
 * text style and animation of titles, the filter and Adjust of the footage, the crossfade between
 * clips) and live in the project's kit. A project made from the template applies them as footage is
 * added (see houseCommands, applied by the core's addClip), and uses them as the default style of
 * new captions and text.
 *
 * Everything here is pure: the files are copied by the main process (src/main/templates.ts).
 */
import type { ClipAdjust } from './adjust';
import type { TextStyle } from './textStyle';
import type { TextAnimation } from './textAnim';
import type { TransitionDirection, TransitionEffect } from './transitionFx';
import type { CommandBody } from './commands';
import { CommandError } from './commands';
import { isPlaceholder } from './animation';
import { activeTimelineId, bareTimeline } from './timelines';
import { canBeSlot, slotsFor, staysTheSame } from './slots';
import { clipEnd } from './time';
import { looseNote, noteClipIds } from './notes';
import type { ExportRatio, ExportResolution } from './exportSize';
import { PROJECT_SCHEMA, isMarker, type Clip, type Doc, type MediaItem, type ProjectFile, type TrackKind } from './types';

/** Notes for Claude: at most this many characters. */
export const NOTES_MAX = 4000;

export const KIT_QUALITIES = ['high', 'medium', 'small'] as const;
export const KIT_CAPTIONS = ['video', 'srt', 'both', 'off'] as const;
export const KIT_RANGES = ['sdr', 'hdr'] as const;

/**
 * The export settings a project keeps (the Export dialog starts from them). The same shape as
 * shared/export's ExportOptions. Settings saved with the older single `size` are read as a ratio and
 * resolution (core/exportSize.ts, fromOldSize) and kept in the new shape.
 */
export interface KitExport {
  /** The frame's shape (Project: the project's). */
  ratio: ExportRatio;
  /** The frame's short side (Project: the project's). */
  resolution: ExportResolution;
  /** Frames per second (left out: the project's rate). */
  fps?: number;
  quality: (typeof KIT_QUALITIES)[number];
  captions: (typeof KIT_CAPTIONS)[number];
  dynamicRange?: (typeof KIT_RANGES)[number];
  loudness?: -14 | -16;
  /** "quality": the slower encoder with the smallest file (shared/export.ts EncoderChoice). Left out: automatic. */
  encoder?: 'quality';
}

/** The house styles a template carries (taken from the project it was made from). */
export interface HouseStyle {
  /** The style of new captions (auto captions and captions typed by hand). */
  caption?: TextStyle;
  /** The style and animation of new text (titles). */
  text?: TextStyle;
  textAnim?: TextAnimation;
  /** The color of new footage: a filter and its Adjust values. */
  look?: { filter?: string; adjust?: ClipAdjust };
  /** The crossfade (with its look) between new footage and the clip it touches, in seconds. */
  transition?: { seconds: number; effect?: TransitionEffect; direction?: TransitionDirection; color?: string };
  /** A fade from black on new footage that is the first clip of its track, in seconds. */
  fadeIn?: { seconds: number };
}

/**
 * What a project keeps beside its timelines (shared by every timeline, like the size): the notes for
 * Claude, the house styles, the export settings, and the name of the template it was made from.
 */
export interface ProjectKit {
  notes?: string;
  house?: HouseStyle;
  exportSettings?: KitExport;
  /** The template this project was made from (its name when it was made). */
  template?: string;
}

/** The kit command: only the given fields change; null takes one off. */
export interface SetKit {
  type: 'setKit';
  notes?: string | null;
  house?: HouseStyle | null;
  exportSettings?: KitExport | null;
}

/** "Keep in template" on clips (a pin badge on each). */
export interface SetKeep {
  type: 'setKeep';
  clipIds: string[];
  keep: boolean;
}

export type TemplateCommand = SetKit | SetKeep;

function fail(message: string): never {
  throw new CommandError(message);
}

/**
 * Notes as kept: trimmed, at most NOTES_MAX characters; control characters (but new lines and tabs),
 * bidirectional controls and zero-width characters out (they could hide text from the person who reads
 * the notes while Claude still reads it).
 */
export function cleanNotes(raw: string): string {
  return (
    raw
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, '')
      .trim()
      .slice(0, NOTES_MAX)
  );
}

/** Why a clip can't be kept in a template, or null. */
export function keepProblem(doc: Pick<Doc, 'tracks' | 'media'>, clip: Clip): string | null {
  const kind = doc.tracks.find((t) => t.id === clip.trackId)?.kind;
  if (kind === 'captions') return "Captions aren't kept in a template: their words change with each video. Their style is kept.";
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  if (isPlaceholder(media)) return 'This animation is still rendering. Try again once it has rendered.';
  return null;
}

export function applyTemplateCommand(doc: Doc, body: TemplateCommand): Doc {
  if (body.type === 'setKeep') {
    if (!body.clipIds.length) fail('Pick at least one clip.');
    const ids = new Set(body.clipIds);
    const found = doc.clips.filter((c) => ids.has(c.id));
    if (found.length !== ids.size) fail('That clip no longer exists (it may have been deleted).');
    if (body.keep) {
      for (const c of found) {
        const problem = keepProblem(doc, c);
        if (problem) fail(problem);
      }
    }
    return {
      ...doc,
      clips: doc.clips.map((c) => {
        if (!ids.has(c.id)) return c;
        if (body.keep) return c.keep ? c : { ...c, keep: true };
        if (!c.keep) return c;
        const { keep: _k, ...rest } = c;
        return rest;
      }),
    };
  }
  const kit: ProjectKit = { ...(doc.kit ?? {}) };
  if (body.notes !== undefined) {
    const notes = body.notes === null ? '' : cleanNotes(body.notes);
    if (notes) kit.notes = notes;
    else delete kit.notes;
  }
  if (body.house !== undefined) {
    if (body.house && Object.keys(body.house).length) kit.house = body.house;
    else delete kit.house;
  }
  if (body.exportSettings !== undefined) {
    if (body.exportSettings) kit.exportSettings = body.exportSettings;
    else delete kit.exportSettings;
  }
  const out: Doc = { ...doc };
  if (Object.keys(kit).length) out.kit = kit;
  else delete out.kit;
  return out;
}

export function describeTemplateCommand(doc: Doc, body: TemplateCommand, title: (c: Clip) => string): string {
  if (body.type === 'setKeep') {
    const clips = doc.clips.filter((c) => body.clipIds.includes(c.id));
    const what = clips.length === 1 ? title(clips[0]) : `${body.clipIds.length} clips`;
    return body.keep ? `${what} ${clips.length === 1 ? 'stays' : 'stay'} the same in a template` : `${what} can be replaced in a template`;
  }
  const parts: string[] = [];
  if (body.notes !== undefined) parts.push(body.notes ? 'Changed the notes for Claude' : 'Removed the notes for Claude');
  if (body.exportSettings !== undefined) parts.push(body.exportSettings ? 'Changed the export settings' : 'Removed the export settings');
  if (body.house !== undefined) parts.push(body.house ? 'Changed the template styles' : 'Removed the template styles');
  return parts.join('. ') || 'Changed the template settings';
}

// ---------------------------------------------------------------- house styles

const isFootage = (doc: Pick<Doc, 'media' | 'tracks'>, c: Clip, kinds: Map<string, TrackKind>) => {
  if (!c.mediaId || kinds.get(c.trackId) !== 'video') return false;
  const m = doc.media.find((x) => x.id === c.mediaId);
  return Boolean(m && m.kind !== 'audio' && !m.animation);
};

/**
 * The house styles of a project: the first caption's style, the first title's style and animation,
 * the first footage's color, the first crossfade between footage. Unpinned clips first (the pinned
 * ones keep their own look in the template anyway). Over what the project's kit had already.
 */
export function deriveHouse(doc: Doc): HouseStyle {
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  const byTime = [...doc.clips].sort((a, b) => a.start - b.start);
  const prefer = (match: (c: Clip) => boolean) => byTime.find((c) => !c.keep && match(c)) ?? byTime.find(match);
  const out: HouseStyle = { ...(doc.kit?.house ?? {}) };
  const caption = byTime.find((c) => !c.mediaId && kinds.get(c.trackId) === 'captions' && c.style);
  if (caption?.style) out.caption = caption.style;
  const title = prefer((c) => !c.mediaId && kinds.get(c.trackId) === 'text' && !c.shape && !c.counter && Boolean(c.style || c.textAnim));
  if (title?.style) out.text = title.style;
  if (title?.textAnim) out.textAnim = title.textAnim;
  const looked = prefer((c) => isFootage(doc, c, kinds) && Boolean(c.filter || c.adjust));
  if (looked) out.look = { ...(looked.filter ? { filter: looked.filter } : {}), ...(looked.adjust ? { adjust: looked.adjust } : {}) };
  const first = byTime.find((c) => isFootage(doc, c, kinds) && c.transitionIn?.kind === 'fadeBlack');
  if (first?.transitionIn) out.fadeIn = { seconds: Math.round((first.transitionIn.length / doc.settings.fps) * 1000) / 1000 };
  const faded = prefer((c) => isFootage(doc, c, kinds) && c.transitionIn?.kind === 'crossfade');
  if (faded?.transitionIn) {
    const t = faded.transitionIn;
    out.transition = { seconds: Math.round((t.length / doc.settings.fps) * 1000) / 1000, ...(t.effect ? { effect: t.effect } : {}), ...(t.direction ? { direction: t.direction } : {}), ...(t.color ? { color: t.color } : {}) };
  }
  return out;
}

/**
 * What the house styles do to footage just added (the core's addClip runs these when the add says
 * `house`: footage imported, dropped or added by an agent, never a paste or a duplicate): a fresh video or
 * image on a video track (no color, no transition, no edits of its own) takes the house color, and
 * the house crossfade from the clip it touches on its track. Each runs as its own command and is
 * skipped if it can't apply (a crossfade with no footage to spare, a reversed clip).
 */
export function houseCommands(doc: Doc, clip: Clip): CommandBody[] {
  const h = doc.kit?.house;
  if (!h || (!h.look && !h.transition && !h.fadeIn)) return [];
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  if (!isFootage(doc, clip, kinds)) return [];
  if (clip.keep || clip.adjust || clip.filter || clip.transitionIn || clip.edits?.length || clip.hold) return [];
  const out: CommandBody[] = [];
  if (h.look && (h.look.filter || h.look.adjust)) out.push({ type: 'setClipAdjust', clipId: clip.id, ...(h.look.filter ? { filter: h.look.filter } : {}), ...(h.look.adjust ? { adjust: h.look.adjust } : {}) });
  if (h.fadeIn && !doc.clips.some((c) => c.id !== clip.id && c.trackId === clip.trackId && c.start < clip.start)) {
    out.push({ type: 'setClipTransition', clipId: clip.id, edge: 'in', kind: 'fadeBlack', length: Math.max(1, Math.round(h.fadeIn.seconds * doc.settings.fps)) });
  } else if (h.transition && !clip.reverse) {
    const touching = doc.clips.some((c) => c.id !== clip.id && c.trackId === clip.trackId && clipEnd(c) === clip.start && isFootage(doc, c, kinds));
    if (touching) {
      const t = h.transition;
      out.push({ type: 'setClipTransition', clipId: clip.id, edge: 'in', kind: 'crossfade', length: Math.max(1, Math.round(t.seconds * doc.settings.fps)), ...(t.effect ? { effect: t.effect } : {}), ...(t.direction ? { direction: t.direction } : {}), ...(t.color ? { color: t.color } : {}) });
    }
  }
  return out;
}

/** The style (and animation) new text of this kind starts with in this project: the house style, or nothing. */
export function houseText(doc: Pick<Doc, 'kit'>, kind: 'captions' | 'text'): { style?: TextStyle; textAnim?: TextAnimation } {
  const h = doc.kit?.house;
  if (!h) return {};
  if (kind === 'captions') return h.caption ? { style: h.caption } : {};
  return { ...(h.text ? { style: h.text } : {}), ...(h.textAnim ? { textAnim: h.textAnim } : {}) };
}

// ---------------------------------------------------------------- making and using templates

export interface TemplateMade {
  /** The template's project file (media paths still those of the project: the main process copies them). */
  file: ProjectFile;
  /** The slots marked (a group of fast cuts counts once). */
  slots: number;
  /** Clips left out because their animation was still rendering. */
  rendering: number;
}

/**
 * The template made from a project (Make template): its shown timeline, whole. Every camera clip
 * becomes a slot, with its footage as the example (core/slots.ts); clips set to stay the same, text,
 * shapes, animations and sound stay as they are. Left out: captions (their words are the old video's;
 * their style is kept), comments, transcripts, other timelines and History.
 */
export function templateFrom(source: ProjectFile, name: string): TemplateMade {
  const doc = bareTimeline(source.doc, activeTimelineId(source.doc));
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  const media = new Map(doc.media.map((m) => [m.id, m]));
  let rendering = 0;
  const kept = new Set<string>();
  for (const c of doc.clips) {
    if (kinds.get(c.trackId) === 'captions') continue;
    if (c.mediaId && isPlaceholder(media.get(c.mediaId))) {
      rendering += 1;
      continue;
    }
    kept.add(c.id);
  }
  const list = doc.clips.filter((c) => kept.has(c.id));
  const slots = slotsFor(doc);
  const same = staysTheSame(doc);
  const clips = list.map((c) => {
    const out: Clip = { ...c };
    delete out.hiddenCaptions;
    delete out.caption;
    // (A project made from a template: its slots are worked out again, from what is in them now.)
    const slot = slots.get(c.id);
    if (slot) {
      out.slot = slot;
      delete out.keep;
    } else {
      delete out.slot;
      // Only camera clips have the choice (text, cards and sounds always stay): others need no pin.
      if (!canBeSlot(c, kinds, media)) delete out.keep;
      else if (same(c)) out.keep = true;
    }
    if (out.linkedTo && !kept.has(out.linkedTo)) delete out.linkedTo;
    // A crossfade from a clip that is left out has nothing to fade from.
    if (out.transitionIn?.kind === 'crossfade' && !list.some((b) => b.id !== c.id && b.trackId === c.trackId && clipEnd(b) === c.start)) {
      delete out.transitionIn;
      if (out.edits) out.edits = out.edits.filter((e) => e.edit !== 'transitionIn');
      if (out.edits && !out.edits.length) delete out.edits;
    }
    return out;
  });
  const used = new Set(clips.map((c) => c.mediaId).filter((id): id is string => Boolean(id)));
  const house = deriveHouse(doc);
  const kit: ProjectKit = { ...(doc.kit ?? {}) };
  delete kit.template;
  if (Object.keys(house).length) kit.house = house;
  const out: Doc = {
    settings: { name, fps: doc.settings.fps, width: doc.settings.width, height: doc.settings.height },
    media: doc.media.filter((m) => used.has(m.id)).map(({ fromTemplate: _f, ...m }) => ({ ...m, proxy: null })),
    tracks: doc.tracks.map((t) => ({ ...t })),
    clips,
    // Markers on kept clips stay (tags such as "hook ends"); comments (to-dos) never do.
    // A marker across clips keeps the end on a kept clip; the other end keeps its timeline time.
    comments: doc.comments.flatMap((c) => {
      if (!isMarker(c)) return [];
      const next = looseNote(c, (id) => !kept.has(id), (id) => doc.clips.find((x) => x.id === id), true);
      return next ? [{ ...next }] : [];
    }),
    archivedComments: [],
  };
  if (Object.keys(kit).length) out.kit = kit;
  return { file: { schema: PROJECT_SCHEMA, version: 0, doc: out, history: [] }, slots: new Set([...slots].map(([id, s]) => s.group ?? id)).size, rendering };
}

/** A new project from a template: the template's doc under its new name, marked with the template it came from. */
export function projectFromTemplate(template: ProjectFile, name: string, templateName: string): ProjectFile {
  const doc = bareTimeline(template.doc, activeTimelineId(template.doc));
  const kit: ProjectKit = { ...(doc.kit ?? {}), template: templateName };
  // Worked out again here: a camera clip can be added, or set to stay the same, in the template itself.
  const slots = slotsFor(doc);
  const out: Doc = {
    settings: { name, fps: doc.settings.fps, width: doc.settings.width, height: doc.settings.height },
    media: doc.media.map((m) => ({ ...m, proxy: null, fromTemplate: true })),
    tracks: doc.tracks.map((t) => ({ ...t })),
    clips: doc.clips.map(({ slot: _s, ...c }) => ({ ...c, ...(slots.has(c.id) ? { slot: slots.get(c.id)! } : {}) })),
    // The template's markers come along (a template keeps no comments).
    comments: doc.comments.filter((c) => isMarker(c) && noteClipIds(c).every((id) => doc.clips.some((x) => x.id === id))).map((c) => ({ ...c })),
    archivedComments: [],
    kit,
  };
  return { schema: PROJECT_SCHEMA, version: 0, doc: out, history: [] };
}

/**
 * A project made before Cutroom marked a template's files: marks the files that are in the template
 * it was made from (the same media, or the same animation with other words). A file the template does
 * not have is never marked, so nothing a person added is hidden. Returns the same doc when there is
 * nothing to mark.
 */
export function markTemplateMedia(doc: Doc, template: Pick<Doc, 'media'>): Doc {
  if (!doc.kit?.template || doc.media.some((m) => m.fromTemplate)) return doc;
  const ids = new Set(template.media.map((m) => m.id));
  const recipes = new Set(template.media.flatMap((m) => (m.animation ? [m.animation.recipe.id] : [])));
  const own = (m: MediaItem) => ids.has(m.id) || Boolean(m.animation && recipes.has(m.animation.recipe.id));
  return doc.media.some(own) ? { ...doc, media: doc.media.map((m) => (own(m) ? { ...m, fromTemplate: true } : m)) } : doc;
}

/** What Claude is told about a project's template (read_project and the chat's system prompt), or null. */
export function templateBrief(doc: Pick<Doc, 'kit'>): { template?: string; notes?: string } | null {
  const k = doc.kit;
  if (!k || (!k.notes && !k.template)) return null;
  return { ...(k.template ? { template: k.template } : {}), ...(k.notes ? { notes: k.notes } : {}) };
}
