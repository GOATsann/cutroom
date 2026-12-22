/**
 * The clip bar's tools: which groups and
 * tools a clip kind gets, which settings differ from their defaults, and how
 * far the bar's tool strip scrolls for an arrow. Pure functions, so
 * the rules are unit tested apart from the UI.
 */
import { CROP_PROPS, DEFAULT_TRANSFORM, LOOK_PROPS, NO_CROP, TRANSFORM_PROPS, clipSpeed, editValue, hasKeys, isNeutral, type Author, type Clip, type Doc, type EditKey, editAuthor } from '../../core';
import { REMOVE_BG, SILENT_FREEZE, SILENT_REVERSED } from './strings';

/**
 * The edits on the clip each tool sets (its sheet's Reset takes them off). Adjust holds the colour
 * and the opacity; Volume holds the volume and the sound fades.
 */
export const TOOL_EDITS: Partial<Record<ToolId, readonly EditKey[]>> = {
  speed: ['speed'],
  reverse: ['reverse'],
  position: ['position'],
  crop: ['crop'],
  background: ['background'],
  filters: ['look'],
  adjust: ['look', 'opacity'],
  start: ['transitionIn'],
  end: ['transitionOut'],
  volume: ['volume', 'fades'],
  style: ['style'],
  mask: ['mask'],
  border: ['border'],
  chromaKey: ['chromaKey'],
  removeBg: ['removeBg'],
};

export type ClipKindUI = 'video' | 'image' | 'audio' | 'title' | 'caption';
export type GroupId = 'edit' | 'layout' | 'look' | 'transitions' | 'sound' | 'text';
export type ToolId =
  | 'split'
  | 'speed'
  | 'reverse'
  | 'freeze'
  | 'duplicate'
  | 'replace'
  | 'position'
  /** Crop by dragging a box on the picture in the preview. */
  | 'crop'
  | 'background'
  | 'filters'
  /** Colour and opacity (whole clip, or the marked part). */
  | 'adjust'
  | 'start'
  | 'end'
  /** Volume and the sound fades. */
  | 'volume'
  | 'detach'
  | 'editText'
  | 'style'
  /** Auto captions: the sheet opened from the empty clip bar's Add group or a clip's menu. */
  | 'autoCaptions'
  /** Audio kit: Enhance voice (a switch), Bleep, Auto ducking and Beats (sheets). */
  | 'enhance'
  | 'bleep'
  | 'ducking'
  | 'beats'
  /** Cut the clips of this track to the beat markers of another track (acts at once). */
  | 'cutToBeat'
  /** A mask (handles in the preview), a border with round corners and a shadow, and chroma key. */
  | 'mask'
  | 'border'
  | 'chromaKey'
  /** Remove background, in the Color group (GroupId 'look'): a switch; a people model cuts the person out. */
  | 'removeBg'
  /** In, Out and Loop animations of a text, counter or shape clip, and its counter or shape (a sheet). */
  | 'animate';

// The words live in strings.ts (one place for wording audits); re-exported for the bar and sheets.
export { GROUP_LABEL, TOOL_LABEL, TOOL_BAR_LABEL } from './strings';

/** Tools that open a sheet (the rest act at once). */
export const SHEET_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>(['speed', 'freeze', 'replace', 'position', 'crop', 'background', 'filters', 'adjust', 'start', 'end', 'volume', 'editText', 'style', 'bleep', 'ducking', 'beats', 'mask', 'border', 'chromaKey', 'animate']);

/** Tools that make sense for one clip only; with several selected they are left out. */
const SINGLE_ONLY: ReadonlySet<ToolId> = new Set<ToolId>(['freeze', 'replace', 'editText', 'style', 'detach', 'position', 'crop', 'bleep', 'ducking', 'beats', 'mask', 'animate']);

export interface ToolDef {
  id: ToolId;
  group: GroupId;
  /** Why it cannot be used now (shown as its tooltip); the tool is disabled. */
  disabled?: string;
  /** Its setting is not the default, so its label is drawn at full strength. */
  changed?: boolean;
  /** Who set that edit (an agent's edit is tinted in the agent colour). */
  by?: Author;
}

export interface ToolGroup {
  id: GroupId;
  tools: ToolDef[];
  /** A note under the group's tools (for example "Silent (reversed)"). */
  note?: string;
}

/** What a clip is, in the clip bar's words. */
export function clipKindOf(doc: Doc, clip: Clip): ClipKindUI {
  const track = doc.tracks.find((t) => t.id === clip.trackId);
  if (!clip.mediaId) return track?.kind === 'text' ? 'title' : 'caption';
  const media = doc.media.find((m) => m.id === clip.mediaId);
  if (track?.kind === 'audio' || media?.kind === 'audio') return 'audio';
  return media?.kind === 'image' ? 'image' : 'video';
}

const isDefaultFrame = (c: Clip) => (!c.transform || JSON.stringify(c.transform) === JSON.stringify(DEFAULT_TRANSFORM)) && (c.fit ?? 'fit') === 'fit';
const isCropped = (c: Clip) => Boolean(c.crop && JSON.stringify(c.crop) !== JSON.stringify(NO_CROP));

/** Has this tool's setting been changed from its default on this clip? */
export function toolChanged(id: ToolId, c: Clip): boolean {
  switch (id) {
    case 'speed':
      // (Any speed curve counts, whatever its mean speed.)
      return !c.hold && (Boolean(c.curve) || Math.abs(clipSpeed(c) - 1) > 1e-6);
    case 'reverse':
      return Boolean(c.reverse);
    case 'freeze':
      return Boolean(c.hold);
    case 'position':
      return !isDefaultFrame(c) || hasKeys(c, TRANSFORM_PROPS);
    case 'crop':
      return isCropped(c) || hasKeys(c, CROP_PROPS);
    case 'background':
      return Boolean(c.background && c.background.kind !== 'none');
    case 'filters':
      return Boolean(c.filter);
    case 'adjust':
      return (!c.filter && !isNeutral(c.adjust)) || (c.opacity ?? 1) !== 1 || hasKeys(c, [...LOOK_PROPS, 'opacity']);
    case 'start':
      return Boolean(c.transitionIn);
    case 'end':
      return Boolean(c.transitionOut);
    case 'volume':
      return (c.volume ?? 1) !== 1 || Boolean(c.fadeIn || c.fadeOut) || hasKeys(c, ['volume']) || Boolean(c.muted);
    case 'style':
      return Boolean(c.style);
    case 'enhance':
      return Boolean(c.audioKit?.enhance);
    case 'bleep':
      return Boolean(c.audioKit?.bleeps?.length);
    case 'beats':
      return Boolean(c.audioKit?.beats?.length || c.audioKit?.drops?.length);
    case 'mask':
      return Boolean(c.mask);
    case 'border':
      return Boolean(c.frameStyle);
    case 'chromaKey':
      return Boolean(c.chromaKey);
    case 'removeBg':
      return Boolean(c.removeBg);
    case 'animate':
      return Boolean(c.textAnim || c.counter);
    default:
      return false;
  }
}

/** Why Remove background can't be turned on for this clip now (its tooltip), or undefined. Turning it off always works. */
export function removeBgBlocked(clip: Clip, media: { animation?: unknown } | undefined): string | undefined {
  if (clip.removeBg) return undefined;
  if (media?.animation) return REMOVE_BG.blockedAnimation;
  if (clip.reverse) return REMOVE_BG.blockedReverse;
  if (clip.curve) return REMOVE_BG.blockedCurve;
  if (!clip.hold && clipSpeed(clip) > 4 + 1e-6) return REMOVE_BG.blockedFast;
  return undefined;
}

/** The groups and tools for one clip, in the bar's order. Groups without tools are left out. */
export function groupsForClip(doc: Doc, clip: Clip): ToolGroup[] {
  const kind = clipKindOf(doc, clip);
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  const t = (id: ToolId, group: GroupId, disabled?: string): ToolDef => {
    // Auto ducking is a setting of the clip's track.
    const changed = id === 'ducking' ? Boolean(doc.tracks.find((x) => x.id === clip.trackId)?.duck) : toolChanged(id, clip);
    // Who set it: the first of the tool's edits that is on the clip and has an author.
    const by = changed ? (TOOL_EDITS[id] ?? []).map((k) => (editValue(clip, k) !== undefined ? editAuthor(clip, k) : undefined)).find(Boolean) : undefined;
    return { id, group, ...(disabled ? { disabled } : {}), ...(changed ? { changed: true } : {}), ...(by ? { by } : {}) };
  };
  const groups: ToolGroup[] = [];
  // Cut to the beat shows once another track has beat markers.
  const beatCut = doc.clips.some((c) => c.trackId !== clip.trackId && (c.audioKit?.beats?.length || c.audioKit?.drops?.length)) ? [t('cutToBeat', 'edit')] : [];
  if (kind === 'video') {
    const edit = clip.hold
      ? [t('split', 'edit'), t('freeze', 'edit'), t('duplicate', 'edit'), t('replace', 'edit')]
      : [t('split', 'edit'), t('speed', 'edit'), t('reverse', 'edit'), t('freeze', 'edit'), t('duplicate', 'edit'), t('replace', 'edit'), ...beatCut];
    groups.push({ id: 'edit', tools: edit });
    groups.push({ id: 'layout', tools: [t('position', 'layout'), t('crop', 'layout'), t('mask', 'layout'), t('border', 'layout'), t('background', 'layout')] });
    groups.push({ id: 'look', tools: [t('filters', 'look'), t('adjust', 'look'), t('chromaKey', 'look'), t('removeBg', 'look', removeBgBlocked(clip, media))] });
    groups.push({ id: 'transitions', tools: [t('start', 'transitions'), t('end', 'transitions')] });
    // Sound: only for a file with sound whose sound is still on the clip. Reversed and frozen clips are silent.
    if (media?.probe.hasAudio && !clip.audioDetached) {
      const silent = clip.hold ? SILENT_FREEZE : clip.reverse ? SILENT_REVERSED : undefined;
      groups.push({
        id: 'sound',
        tools: [t('volume', 'sound', silent), t('detach', 'sound', silent), t('enhance', 'sound', silent), t('bleep', 'sound', silent)],
        ...(silent ? { note: silent } : {}),
      });
    }
  } else if (kind === 'image') {
    groups.push({ id: 'edit', tools: [t('split', 'edit'), t('duplicate', 'edit'), t('replace', 'edit'), ...beatCut] });
    groups.push({ id: 'layout', tools: [t('position', 'layout'), t('crop', 'layout'), t('mask', 'layout'), t('border', 'layout'), t('background', 'layout')] });
    groups.push({ id: 'look', tools: [t('filters', 'look'), t('adjust', 'look'), t('chromaKey', 'look'), t('removeBg', 'look', removeBgBlocked(clip, media))] });
    groups.push({ id: 'transitions', tools: [t('start', 'transitions'), t('end', 'transitions')] });
  } else if (kind === 'audio') {
    groups.push({ id: 'edit', tools: [t('split', 'edit'), t('speed', 'edit'), t('duplicate', 'edit'), t('replace', 'edit'), ...beatCut] });
    groups.push({ id: 'sound', tools: [t('volume', 'sound'), t('enhance', 'sound'), t('bleep', 'sound'), t('ducking', 'sound'), t('beats', 'sound')] });
  } else if (kind === 'title') {
    groups.push({ id: 'edit', tools: [t('split', 'edit'), t('duplicate', 'edit')] });
    groups.push({ id: 'layout', tools: [t('position', 'layout')] });
    // (A shape has no words or style: its sheet is Animate, which holds the shape too.)
    groups.push({ id: 'text', tools: clip.shape ? [t('animate', 'text')] : [t('editText', 'text'), t('style', 'text'), t('animate', 'text')] });
  } else {
    groups.push({ id: 'edit', tools: [t('split', 'edit'), t('duplicate', 'edit')] });
    // An auto caption can bleep its words (on the clip it was spoken in).
    groups.push({ id: 'text', tools: [t('editText', 'text'), t('style', 'text'), t('animate', 'text'), ...(clip.caption ? [t('bleep', 'text')] : [])] });
  }
  return groups;
}

/**
 * The tools for a selection: one clip gets its own groups; several get only the
 * tools every one of them supports (so a change applies to all as one undo step).
 */
export function groupsForSelection(doc: Doc, clips: readonly Clip[]): ToolGroup[] {
  if (clips.length === 0) return [];
  if (clips.length === 1) return groupsForClip(doc, clips[0]);
  const per = clips.map((c) => groupsForClip(doc, c));
  const usable = (id: ToolId) => !SINGLE_ONLY.has(id) && per.every((gs) => gs.some((g) => g.tools.some((x) => x.id === id && !x.disabled)));
  return per[0]
    .map((g) => ({ id: g.id, tools: g.tools.filter((x) => usable(x.id)).map((x) => ({ ...x, changed: clips.some((c) => toolChanged(x.id, c)) || undefined })) }))
    .filter((g) => g.tools.length > 0);
}

/**
 * Tools that work on part of a clip: Filters, Adjust (colour and opacity), Volume.
 * Split and Freeze act at the playhead, as always.
 */
export const PART_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>(['filters', 'adjust', 'volume', 'split', 'freeze']);

/**
 * The tools for the marked part of these clips: only the tools that work on a part, in their groups
 * (no disabled whole-clip tools; a click outside the part or Escape brings them back).
 */
export function groupsForPart(doc: Doc, clips: readonly Clip[]): ToolGroup[] {
  return groupsForSelection(doc, clips)
    .map((g) => ({ ...g, tools: g.tools.filter((t) => PART_TOOLS.has(t.id)) }))
    .filter((g) => g.tools.length > 0);
}

/**
 * Where the clip bar's tool strip scrolls for one press of an arrow (the groups scroll sideways when
 * they don't fit): about one group that way. The next group cut off on that side comes fully into view,
 * `edge` px clear of the arrow, but a step never skips tools nobody has seen (at most a view, less both
 * edges). Group positions are in the strip's scroll coordinates; the result is clamped to the strip.
 */
export function stripStep(groups: readonly { left: number; width: number }[], scrollLeft: number, viewWidth: number, contentWidth: number, dir: 1 | -1, edge: number): number {
  const max = Math.max(0, contentWidth - viewWidth);
  const page = Math.max(1, viewWidth - 2 * edge);
  let target: number;
  if (dir > 0) {
    const g = groups.find((x) => x.left + x.width > scrollLeft + viewWidth - edge + 1);
    target = g ? Math.min(g.left + g.width - viewWidth + edge, scrollLeft + page) : max;
  } else {
    const g = [...groups].reverse().find((x) => x.left < scrollLeft + edge - 1);
    target = g ? Math.max(g.left - edge, scrollLeft - page) : 0;
  }
  return Math.min(max, Math.max(0, target));
}
