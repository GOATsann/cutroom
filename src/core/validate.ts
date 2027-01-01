import { EDIT_KEYS } from './edits';
import { clipAudioKitShape, duckShape, validateSetClipAudioKit, validateSetTrackDucking } from './audioKit';
import { chromaKeyShape, frameStyleShape, maskShape, validateEffectCommand } from './effects';
import { cleanCounter, cleanShape, cleanTextAnimation, shapeSizeProblem } from './textAnim';
import { TRANSITION_DIRECTIONS, TRANSITION_EFFECTS } from './transitionFx';
import { MAX_CLIPS_PER_RANGE, MAX_RANGE_EDITS, MAX_RANGE_PIECES, RANGE_EDIT_KINDS, RANGE_LIMIT, rangeProblem, rangeProblemText, type RangeEdit, type RangeEditKind, type RangeValue } from './ranges';
import { CommandError, type CommandBody } from './commands';
import { clipLength, clipTimes, formatTimecode } from './time';
import type { ClipBackground, ClipCrop, ClipTransform } from './frame';
import type { ClipAdjust } from './adjust';
import type { ClipTransition } from './transition';
import { SLOT_SAYS_MAX, type SlotFill } from './slots';
import { cleanTextStyle } from './textStyle';
import { MAX_SPEED, MIN_SPEED, clipProblem } from './clipRules';
import { parseCurve } from './speedCurve';
import { clipsBefore, transitionMax } from './transition';
import { FILTER_PRESETS } from './adjust';
import { EASES, KEY_PROPS, MAX_KEYS_PER_CLIP, MAX_KEYS_PER_PROJECT, MAX_KEYS_PER_PROP, keyCount, keyListProblem, type ClipKeyframes, type Keyframe, type KeyProp } from './keyframes';
import { PROJECT_NAME_MAX, safeProjectName } from './projectName';
import { PLATFORMS, type Platform } from './safeZones';
import { CAPTION_LIMITS, type CaptionLink, type Transcript } from './captions';
import { animationMediaProblem, mediaAnimationShape } from './animation';
import { validateTimelineCommand, validateTimelines } from './timelineChecks';
import { EXPORT_RATIOS, EXPORT_RESOLUTIONS, OLD_EXPORT_SIZES, fromOldSize } from './exportSize';
import { KIT_CAPTIONS, KIT_QUALITIES, KIT_RANGES, NOTES_MAX, cleanNotes, type HouseStyle, type KitExport, type ProjectKit } from './templates';
import {
  MARKER_COLORS,
  PROJECT_SCHEMA,
  TRACK_KINDS,
  type ArchiveReason,
  type ArchivedComment,
  type Author,
  type Clip,
  type Comment,
  type MarkerColor,
  type Doc,
  type HistoryEntry,
  type MediaItem,
  type ProbeInfo,
  type ProjectFile,
  type ProjectSettings,
  type Track,
} from './types';

/**
 * Runtime checks for everything that crosses a trust boundary: commands (from
 * the UI and from agents) and project files read from disk.
 * TypeScript types are not enough: these values arrive as plain JSON.
 */

export const LIMITS = {
  /** About 9 days at 120 fps. */
  maxFrames: 100_000_000,
  maxFps: 240,
  /** Slower than this, frame times (and timers built on them) stop making sense. */
  minFps: 1,
  minSize: 16,
  /** Media can be larger than a project: pictures are cropped to what shows before scaling. */
  maxSize: 16_384,
  /** Project (and so export) frames: at most 8K on a side. */
  maxProjectSize: 8192,
  maxDurationSec: 7 * 24 * 3600,
  idLength: 128,
  nameLength: 200,
  textLength: 10_000,
  noteLength: 2_000,
  pathLength: 4_096,
  timestampLength: 64,
  maxMedia: 10_000,
  maxTracks: 500,
  maxClips: 100_000,
  maxComments: 100_000,
  maxArchived: 100_000,
  maxHistory: 100_000,
  maxBatch: 5_000,
  maxVersion: 1_000_000_000,
} as const;

const ID_RE = /^[A-Za-z0-9_-]+$/;

export function isValidId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= LIMITS.idLength && ID_RE.test(v);
}
const ARCHIVE_REASONS: readonly ArchiveReason[] = [
  'clip-deleted',
  'cut-away',
  'clip-replaced',
  'track-deleted',
  'comment-deleted',
  'resolved',
];

type Fail = (message: string) => never;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Small checker bound to an error constructor and a path prefix for messages. */
class Check {
  constructor(readonly fail: Fail) {}

  obj(v: unknown, at: string, keys?: { required: string[]; optional?: string[] }): Record<string, unknown> {
    if (!isObj(v)) this.fail(`${at} must be an object.`);
    if (keys) {
      const allowed = new Set([...keys.required, ...(keys.optional ?? [])]);
      for (const k of Object.keys(v)) if (!allowed.has(k)) this.fail(`${at} has an unknown field "${k}".`);
      for (const k of keys.required) if (!Object.hasOwn(v, k)) this.fail(`${at} is missing "${k}".`);
    }
    return v;
  }

  arr(v: unknown, at: string, max: number): unknown[] {
    if (!Array.isArray(v)) this.fail(`${at} must be a list.`);
    if (v.length > max) this.fail(`${at} has too many entries (${v.length}, limit ${max}).`);
    return v;
  }

  str(v: unknown, at: string, max: number, { nonEmpty = false } = {}): string {
    if (typeof v !== 'string') this.fail(`${at} must be text.`);
    if (v.length > max) this.fail(`${at} is too long (limit ${max} characters).`);
    if (nonEmpty && !v.trim()) this.fail(`${at} must not be empty.`);
    return v;
  }

  id(v: unknown, at: string): string {
    const s = this.str(v, at, LIMITS.idLength, { nonEmpty: true });
    if (!ID_RE.test(s)) this.fail(`${at} may only use letters, digits, "_" and "-".`);
    return s;
  }

  bool(v: unknown, at: string): boolean {
    if (typeof v !== 'boolean') this.fail(`${at} must be true or false.`);
    return v;
  }

  /** Whole number within [min, max]. */
  int(v: unknown, at: string, min: number, max: number): number {
    if (typeof v !== 'number' || !Number.isInteger(v)) this.fail(`${at} must be a whole number.`);
    if (v < min || v > max) this.fail(`${at} must be between ${min} and ${max}.`);
    return v;
  }

  /** Finite number within [min, max]. */
  num(v: unknown, at: string, min: number, max: number, { exclusiveMin = false } = {}): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) this.fail(`${at} must be a finite number.`);
    if (exclusiveMin ? v <= min : v < min) this.fail(`${at} must be ${exclusiveMin ? 'above' : 'at least'} ${min}.`);
    if (v > max) this.fail(`${at} must be at most ${max}.`);
    return v;
  }

  oneOf<T extends string>(v: unknown, at: string, options: readonly T[]): T {
    if (typeof v !== 'string' || !options.includes(v as T)) this.fail(`${at} must be one of: ${options.join(', ')}.`);
    return v as T;
  }

  frame(v: unknown, at: string, { allowNegative = false } = {}): number {
    return this.int(v, at, allowNegative ? -LIMITS.maxFrames : 0, LIMITS.maxFrames);
  }
}

// ---------------------------------------------------------------- shared shapes

function author(c: Check, v: unknown, at: string): Author {
  const o = c.obj(v, at, { required: ['kind', 'name'], optional: ['session'] });
  const a: Author = { kind: c.oneOf(o.kind, `${at}.kind`, ['user', 'agent'] as const), name: c.str(o.name, `${at}.name`, LIMITS.nameLength, { nonEmpty: true }) };
  if (o.session !== undefined) a.session = c.str(o.session, `${at}.session`, LIMITS.nameLength);
  return a;
}

function probe(c: Check, v: unknown, at: string): ProbeInfo {
  const o = c.obj(v, at, {
    required: ['durationSec', 'hasVideo', 'hasAudio'],
    optional: ['width', 'height', 'rotation', 'fps', 'videoCodec', 'audioCodec', 'sizeBytes', 'hdr'],
  });
  const p: ProbeInfo = {
    durationSec: c.num(o.durationSec, `${at}.durationSec`, 0, LIMITS.maxDurationSec, { exclusiveMin: true }),
    hasVideo: c.bool(o.hasVideo, `${at}.hasVideo`),
    hasAudio: c.bool(o.hasAudio, `${at}.hasAudio`),
  };
  if (o.width !== undefined) p.width = c.int(o.width, `${at}.width`, 1, LIMITS.maxSize);
  if (o.height !== undefined) p.height = c.int(o.height, `${at}.height`, 1, LIMITS.maxSize);
  if (o.fps !== undefined) p.fps = c.num(o.fps, `${at}.fps`, 0, 1000, { exclusiveMin: true });
  if (o.videoCodec !== undefined) p.videoCodec = c.str(o.videoCodec, `${at}.videoCodec`, 64);
  if (o.audioCodec !== undefined) p.audioCodec = c.str(o.audioCodec, `${at}.audioCodec`, 64);
  if (o.sizeBytes !== undefined) p.sizeBytes = c.int(o.sizeBytes, `${at}.sizeBytes`, 0, Number.MAX_SAFE_INTEGER);
  if (o.hdr !== undefined) p.hdr = c.bool(o.hdr, `${at}.hdr`);
  if (o.rotation !== undefined) {
    p.rotation = c.oneOf(String(o.rotation), `${at}.rotation`, ['0', '90', '180', '270'] as const) === '0' ? 0 : Number(o.rotation);
  }
  return p;
}

function mediaItem(c: Check, v: unknown, at: string): MediaItem {
  const o = c.obj(v, at, { required: ['id', 'path', 'name', 'kind', 'probe', 'proxy'], optional: ['animation', 'fromTemplate'] });
  let proxy: MediaItem['proxy'] = null;
  if (o.proxy !== null) {
    const p = c.obj(o.proxy, `${at}.proxy`, { required: ['path', 'status'] });
    proxy = {
      path: c.str(p.path, `${at}.proxy.path`, LIMITS.pathLength, { nonEmpty: true }),
      status: c.oneOf(p.status, `${at}.proxy.status`, ['pending', 'ready', 'failed'] as const),
    };
  }
  const item: MediaItem = {
    id: c.id(o.id, `${at}.id`),
    path: c.str(o.path, `${at}.path`, LIMITS.pathLength, { nonEmpty: true }),
    name: c.str(o.name, `${at}.name`, LIMITS.nameLength * 2, { nonEmpty: true }),
    kind: c.oneOf(o.kind, `${at}.kind`, ['video', 'audio', 'image'] as const),
    probe: probe(c, o.probe, `${at}.probe`),
    proxy,
  };
  // An animation clip's media: its recipe, checked in core/animation.ts.
  if (o.animation !== undefined) {
    item.animation = mediaAnimationShape(o.animation, `${at}.animation`, c.fail, (x, w) => author(c, x, w));
    const problem = animationMediaProblem(item);
    if (problem) c.fail(`${at} ${problem}.`);
  }
  if (o.fromTemplate !== undefined && c.bool(o.fromTemplate, `${at}.fromTemplate`)) item.fromTemplate = true;
  return item;
}

function track(c: Check, v: unknown, at: string): Track {
  const o = c.obj(v, at, { required: ['id', 'name', 'kind'], optional: ['muted', 'solo', 'autoName', 'duck'] });
  const t: Track = {
    id: c.id(o.id, `${at}.id`),
    name: c.str(o.name, `${at}.name`, LIMITS.nameLength, { nonEmpty: true }),
    kind: c.oneOf(o.kind, `${at}.kind`, TRACK_KINDS),
  };
  if (o.autoName !== undefined) t.autoName = c.bool(o.autoName, `${at}.autoName`);
  if (o.muted !== undefined) t.muted = c.bool(o.muted, `${at}.muted`);
  if (o.solo !== undefined) t.solo = c.bool(o.solo, `${at}.solo`);
  if (o.duck !== undefined) t.duck = duckShape(o.duck, `${at}.duck`, c.fail);
  return t;
}

/** Optional clip fields (sound, and more in later features): checked the same way in commands and files. */
const CLIP_OPTIONAL = ['words', 'caption', 'hiddenCaptions', 'edits', 'rangeEdits', 'keyframes', 'muted', 'speedShift', 'curve', 'speedMuted', 'linkedTo', 'text', 'volume', 'fadeIn', 'fadeOut', 'audioDetached', 'length', 'speed', 'reverse', 'hold', 'transform', 'crop', 'fit', 'opacity', 'background', 'adjust', 'filter', 'transitionIn', 'transitionOut', 'style', 'audioKit', 'mask', 'frameStyle', 'chromaKey', 'removeBg', 'textAnim', 'counter', 'shape', 'keep', 'slot'];

function transitionShape(c: Check, v: unknown, at: string): ClipTransition {
  const o = c.obj(v, at, { required: ['kind', 'length'], optional: ['effect', 'direction', 'color'] });
  const t: ClipTransition = { kind: c.oneOf(o.kind, `${at}.kind`, ['crossfade', 'fadeBlack'] as const), length: c.int(o.length, `${at}.length`, 1, LIMITS.maxFrames) };
  transitionLook(c, o, at, t);
  return t;
}

/** A crossfade's look (core/transitionFx.ts): its effect, direction and colour. */
function transitionLook(c: Check, o: Record<string, unknown>, at: string, t: { kind: string | null; effect?: ClipTransition['effect']; direction?: ClipTransition['direction']; color?: string }): void {
  if (o.effect === undefined && o.direction === undefined && o.color === undefined) return;
  if (t.kind !== 'crossfade') c.fail(`${at} is not a crossfade, so it has no effect, direction or color.`);
  if (o.effect !== undefined) t.effect = c.oneOf(o.effect, `${at}.effect`, TRANSITION_EFFECTS);
  if (o.direction !== undefined) t.direction = c.oneOf(o.direction, `${at}.direction`, TRANSITION_DIRECTIONS);
  if (o.color !== undefined) {
    t.color = c.str(o.color, `${at}.color`, 7);
    if (!/^#[0-9a-f]{6}$/i.test(t.color)) c.fail(`${at}.color must look like #1a2b3c.`);
  }
  if (!t.effect && (t.direction || t.color)) c.fail(`${at} has a direction or color but no effect.`);
}

function adjustShape(c: Check, v: unknown, at: string): ClipAdjust {
  const o = c.obj(v, at, { required: ['exposure', 'contrast', 'saturation', 'temperature'] });
  return {
    exposure: c.num(o.exposure, `${at}.exposure`, -2, 2),
    contrast: c.num(o.contrast, `${at}.contrast`, 0, 2),
    saturation: c.num(o.saturation, `${at}.saturation`, 0, 2),
    temperature: c.num(o.temperature, `${at}.temperature`, -1, 1),
  };
}

function transformShape(c: Check, v: unknown, at: string): ClipTransform {
  const o = c.obj(v, at, { required: ['x', 'y', 'scale', 'rotation'] });
  return {
    x: c.num(o.x, `${at}.x`, -32768, 32768),
    y: c.num(o.y, `${at}.y`, -32768, 32768),
    scale: c.num(o.scale, `${at}.scale`, 0.05, 10),
    rotation: c.num(o.rotation, `${at}.rotation`, -360, 360),
  };
}
function cropShape(c: Check, v: unknown, at: string): ClipCrop {
  const o = c.obj(v, at, { required: ['left', 'top', 'right', 'bottom'] });
  return {
    left: c.num(o.left, `${at}.left`, 0, 0.9),
    top: c.num(o.top, `${at}.top`, 0, 0.9),
    right: c.num(o.right, `${at}.right`, 0, 0.9),
    bottom: c.num(o.bottom, `${at}.bottom`, 0, 0.9),
  };
}
function backgroundShape(c: Check, v: unknown, at: string): ClipBackground {
  const o = c.obj(v, at, { required: ['kind'], optional: ['color'] });
  const b: ClipBackground = { kind: c.oneOf(o.kind, `${at}.kind`, ['none', 'blur', 'color'] as const) };
  if (o.color !== undefined) {
    b.color = c.str(o.color, `${at}.color`, 7);
    if (!/^#[0-9a-f]{6}$/i.test(b.color)) c.fail(`${at}.color must look like #1a2b3c.`);
  }
  return b;
}

/** The value of a part edit: only the field its kind uses (look: adjust and an optional filter name). */
function rangeValueShape(c: Check, o: Record<string, unknown>, at: string, edit: RangeEditKind): RangeValue {
  const extra = (['adjust', 'filter', 'volume', 'opacity'] as const).filter((k) => o[k] !== undefined && !(edit === 'look' ? k === 'adjust' || k === 'filter' : k === edit));
  if (extra.length) c.fail(`${at} is a ${edit} edit, so it cannot set ${extra.join(' or ')}.`);
  if (edit === 'look') {
    const v: RangeValue = {};
    if (o.adjust !== undefined) v.adjust = adjustShape(c, o.adjust, `${at}.adjust`);
    if (o.filter !== undefined) {
      v.filter = c.str(o.filter, `${at}.filter`, 40, { nonEmpty: true });
      if (!Object.hasOwn(FILTER_PRESETS, v.filter)) c.fail(`${at}.filter must be one of: ${Object.keys(FILTER_PRESETS).join(', ')}.`);
    }
    return v;
  }
  if (edit === 'volume') return { volume: c.num(o.volume, `${at}.volume`, 0, 2) };
  return { opacity: c.num(o.opacity, `${at}.opacity`, 0, 1) };
}

/** One piece of a part edit as stored on a clip (source frames). */
function rangeEditShape(c: Check, v: unknown, at: string): RangeEdit {
  const o = c.obj(v, at, { required: ['id', 'edit', 'from', 'to', 'by'], optional: ['adjust', 'filter', 'volume', 'opacity'] });
  const edit = c.oneOf(o.edit, `${at}.edit`, RANGE_EDIT_KINDS);
  const r: RangeEdit = {
    id: c.id(o.id, `${at}.id`),
    edit,
    from: c.frame(o.from, `${at}.from`, { allowNegative: true }),
    to: c.frame(o.to, `${at}.to`, { allowNegative: true }),
    by: author(c, o.by, `${at}.by`),
    ...rangeValueShape(c, o, at, edit),
  };
  if (edit === 'look' && !r.adjust) c.fail(`${at} is a color adjustment without color values (adjust).`);
  if (r.to <= r.from) c.fail(`${at} must end after it starts.`);
  return r;
}

/** One keyframe list: finite times within the timeline, values in the property's range, sorted, each time once (core/keyframes.ts). */
function keyListShape(c: Check, v: unknown, at: string, prop: KeyProp): Keyframe[] {
  const list = c.arr(v, at, MAX_KEYS_PER_PROP).map((x, i) => {
    const o = c.obj(x, `${at}[${i}]`, { required: ['at', 'value'], optional: ['ease'] });
    const k: Keyframe = { at: c.num(o.at, `${at}[${i}].at`, -LIMITS.maxFrames, LIMITS.maxFrames), value: c.num(o.value, `${at}[${i}].value`, -LIMITS.maxFrames, LIMITS.maxFrames) };
    if (o.ease !== undefined) k.ease = c.oneOf(o.ease, `${at}[${i}].ease`, EASES);
    return k;
  });
  const problem = keyListProblem(prop, list, LIMITS.maxFrames);
  if (problem) c.fail(`${at} ${problem}`);
  return list;
}

/** A clip's keyframes: known properties, at most MAX_KEYS_PER_CLIP in all. */
function keyframesShape(c: Check, v: unknown, at: string): ClipKeyframes {
  const o = c.obj(v, at, { required: [], optional: [...KEY_PROPS] });
  const out: ClipKeyframes = {};
  for (const p of KEY_PROPS) {
    if (o[p] === undefined) continue;
    const list = keyListShape(c, o[p], `${at}.${p}`, p);
    if (list.length) out[p] = list;
  }
  if (keyCount({ keyframes: out }) > MAX_KEYS_PER_CLIP) c.fail(`${at} has more than ${MAX_KEYS_PER_CLIP} keyframes, the most a clip can hold.`);
  return out;
}

/** A caption's word times: [start, end) pairs of whole frames, in order of the words, each ending after it starts. */
function wordTimesShape(c: Check, v: unknown, at: string, whole: boolean): [number, number][] {
  return c.arr(v, at, CAPTION_LIMITS.maxWords).map((x, i) => {
    const p = c.arr(x, `${at}[${i}]`, 2);
    if (p.length !== 2) c.fail(`${at}[${i}] must be [start, end].`);
    const a = whole ? c.frame(p[0], `${at}[${i}][0]`, { allowNegative: true }) : c.num(p[0], `${at}[${i}][0]`, -LIMITS.maxFrames, LIMITS.maxFrames);
    const b = whole ? c.frame(p[1], `${at}[${i}][1]`, { allowNegative: true }) : c.num(p[1], `${at}[${i}][1]`, -LIMITS.maxFrames, LIMITS.maxFrames);
    if (b <= a) c.fail(`${at}[${i}] must end after it starts.`);
    return [a, b];
  });
}

/** A caption's link to its footage (core/captions.ts): times in that clip's source frames. */
function captionLinkShape(c: Check, v: unknown, at: string): CaptionLink {
  const o = c.obj(v, at, { required: ['clip', 'from', 'to', 'words'], optional: ['shift'] });
  const link: CaptionLink = {
    clip: c.id(o.clip, `${at}.clip`),
    from: c.num(o.from, `${at}.from`, -LIMITS.maxFrames, LIMITS.maxFrames),
    to: c.num(o.to, `${at}.to`, -LIMITS.maxFrames, LIMITS.maxFrames),
    words: wordTimesShape(c, o.words, `${at}.words`, false),
  };
  if (link.to <= link.from) c.fail(`${at} must end after it starts.`);
  if (o.shift !== undefined) {
    const shift = c.frame(o.shift, `${at}.shift`, { allowNegative: true });
    if (shift) link.shift = shift;
  }
  return link;
}

/** What speech-to-text heard in one media file. */
function transcriptShape(c: Check, v: unknown, at: string): Transcript {
  const o = c.obj(v, at, { required: ['mediaId', 'language', 'model', 'covered', 'words', 'createdAt'], optional: ['keywords', 'unheard'] });
  const sec = (x: unknown, w: string) => c.num(x, w, 0, LIMITS.maxDurationSec);
  const t: Transcript = {
    mediaId: c.id(o.mediaId, `${at}.mediaId`),
    language: c.str(o.language, `${at}.language`, 16, { nonEmpty: true }),
    model: c.str(o.model, `${at}.model`, 32, { nonEmpty: true }),
    covered: c.arr(o.covered, `${at}.covered`, 10_000).map((x, i) => {
      const p = c.arr(x, `${at}.covered[${i}]`, 2);
      if (p.length !== 2) c.fail(`${at}.covered[${i}] must be [start, end].`);
      return [sec(p[0], `${at}.covered[${i}][0]`), sec(p[1], `${at}.covered[${i}][1]`)] as [number, number];
    }),
    words: c.arr(o.words, `${at}.words`, CAPTION_LIMITS.maxTranscriptWords).map((x, i): [string, number, number] => {
      const w = c.arr(x, `${at}.words[${i}]`, 3);
      if (w.length !== 3) c.fail(`${at}.words[${i}] must be [text, start, end].`);
      return [c.str(w[0], `${at}.words[${i}][0]`, CAPTION_LIMITS.maxWordText), sec(w[1], `${at}.words[${i}][1]`), sec(w[2], `${at}.words[${i}][2]`)];
    }),
    createdAt: c.str(o.createdAt, `${at}.createdAt`, LIMITS.timestampLength),
  };
  if (!/^[a-z]{2,3}(-[a-z]{2,4})?$/.test(t.language)) c.fail(`${at}.language must be a language code such as "en".`);
  if (o.keywords !== undefined) t.keywords = c.str(o.keywords, `${at}.keywords`, CAPTION_LIMITS.maxKeywords);
  if (o.unheard !== undefined) {
    const unheard = c.arr(o.unheard, `${at}.unheard`, CAPTION_LIMITS.maxUnheard).map((x, i) => {
      const p = c.arr(x, `${at}.unheard[${i}]`, 2);
      if (p.length !== 2) c.fail(`${at}.unheard[${i}] must be [start, end].`);
      const pair: [number, number] = [sec(p[0], `${at}.unheard[${i}][0]`), sec(p[1], `${at}.unheard[${i}][1]`)];
      if (pair[1] < pair[0]) c.fail(`${at}.unheard[${i}] must not end before it starts.`);
      return pair;
    });
    if (unheard.length) t.unheard = unheard;
  }
  return t;
}

function clipExtras(c: Check, o: Record<string, unknown>, at: string, clip: Omit<Clip, 'editedBy'>): void {
  if (o.words !== undefined) {
    const words = wordTimesShape(c, o.words, `${at}.words`, true);
    for (let i = 1; i < words.length; i += 1) if (words[i][0] < words[i - 1][0]) c.fail(`${at}.words must be in time order.`);
    if (words.length) clip.words = words;
  }
  if (o.hiddenCaptions !== undefined) {
    const list = c.arr(o.hiddenCaptions, `${at}.hiddenCaptions`, CAPTION_LIMITS.maxWords).map((v, i) => {
      const h = c.obj(v, `${at}.hiddenCaptions[${i}]`, { required: ['id', 'trackId', 'mediaId', 'start', 'in', 'out', 'editedBy', 'caption'], optional: CLIP_OPTIONAL });
      if (h.hiddenCaptions !== undefined || h.mediaId !== null) c.fail(`${at}.hiddenCaptions[${i}] must be a caption.`);
      const { editedBy, ...rest } = h;
      return { ...clipBody(c, rest, `${at}.hiddenCaptions[${i}]`), editedBy: author(c, editedBy, `${at}.hiddenCaptions[${i}].editedBy`) } as Clip;
    });
    if (list.length) clip.hiddenCaptions = list;
  }
  if (o.caption !== undefined) {
    clip.caption = captionLinkShape(c, o.caption, `${at}.caption`);
    if (clip.caption.words.length !== (clip.words?.length ?? 0)) c.fail(`${at}.caption has ${clip.caption.words.length} word times but the caption has ${clip.words?.length ?? 0}.`);
  }
  if (o.keyframes !== undefined) {
    const kf = keyframesShape(c, o.keyframes, `${at}.keyframes`);
    if (Object.keys(kf).length) clip.keyframes = kf;
  }
  if (o.rangeEdits !== undefined) clip.rangeEdits = c.arr(o.rangeEdits, `${at}.rangeEdits`, MAX_RANGE_EDITS).map((v, i) => rangeEditShape(c, v, `${at}.rangeEdits[${i}]`));
  if (o.text !== undefined) clip.text = c.str(o.text, `${at}.text`, LIMITS.textLength);
  if (o.volume !== undefined) clip.volume = c.num(o.volume, `${at}.volume`, 0, 2);
  if (o.muted !== undefined && c.bool(o.muted, `${at}.muted`)) clip.muted = true;
  if (o.fadeIn !== undefined) clip.fadeIn = c.frame(o.fadeIn, `${at}.fadeIn`);
  if (o.fadeOut !== undefined) clip.fadeOut = c.frame(o.fadeOut, `${at}.fadeOut`);
  if (o.audioDetached !== undefined) clip.audioDetached = c.bool(o.audioDetached, `${at}.audioDetached`);
  if (o.linkedTo !== undefined) clip.linkedTo = c.id(o.linkedTo, `${at}.linkedTo`);
  if (o.length !== undefined) clip.length = c.int(o.length, `${at}.length`, 1, LIMITS.maxFrames);
  if (o.speed !== undefined) clip.speed = c.num(o.speed, `${at}.speed`, MIN_SPEED, MAX_SPEED);
  if (o.reverse !== undefined) clip.reverse = c.bool(o.reverse, `${at}.reverse`);
  if (o.curve !== undefined) clip.curve = parseCurve(o.curve, (m) => c.fail(m), `${at}.curve`);
  if (o.speedMuted !== undefined && c.bool(o.speedMuted, `${at}.speedMuted`)) clip.speedMuted = true;
  if (o.speedShift !== undefined) clip.speedShift = c.int(o.speedShift, `${at}.speedShift`, -LIMITS.maxFrames, LIMITS.maxFrames);
  if (o.hold !== undefined) clip.hold = c.bool(o.hold, `${at}.hold`);
  if (o.transform !== undefined) clip.transform = transformShape(c, o.transform, `${at}.transform`);
  if (o.crop !== undefined) clip.crop = cropShape(c, o.crop, `${at}.crop`);
  if (o.fit !== undefined) clip.fit = c.oneOf(o.fit, `${at}.fit`, ['fit', 'fill'] as const);
  if (o.opacity !== undefined) clip.opacity = c.num(o.opacity, `${at}.opacity`, 0, 1);
  if (o.background !== undefined) clip.background = backgroundShape(c, o.background, `${at}.background`);
  if (o.adjust !== undefined) clip.adjust = adjustShape(c, o.adjust, `${at}.adjust`);
  if (o.filter !== undefined) {
    clip.filter = c.str(o.filter, `${at}.filter`, 40, { nonEmpty: true });
    if (!Object.hasOwn(FILTER_PRESETS, clip.filter)) c.fail(`${at}.filter must be one of: ${Object.keys(FILTER_PRESETS).join(', ')}.`);
  }
  if (o.transitionIn !== undefined) clip.transitionIn = transitionShape(c, o.transitionIn, `${at}.transitionIn`);
  if (o.transitionOut !== undefined) clip.transitionOut = transitionShape(c, o.transitionOut, `${at}.transitionOut`);
  if (o.style !== undefined) clip.style = cleanTextStyle(o.style, c.fail, `${at}.style`);
  if (o.audioKit !== undefined) {
    const kit = clipAudioKitShape(o.audioKit, `${at}.audioKit`, c.fail);
    if (kit) clip.audioKit = kit;
  }
  // Mask, clip frame and chroma key (core/effects.ts).
  if (o.mask !== undefined) clip.mask = maskShape(o.mask, `${at}.mask`, c.fail);
  if (o.frameStyle !== undefined) {
    const fs = frameStyleShape(o.frameStyle, `${at}.frameStyle`, c.fail);
    if (fs) clip.frameStyle = fs;
  }
  if (o.chromaKey !== undefined) clip.chromaKey = chromaKeyShape(o.chromaKey, `${at}.chromaKey`, c.fail);
  // Remove background (core/matte.ts): only `true` is saved.
  if (o.removeBg !== undefined) {
    if (o.removeBg !== true) c.fail(`${at}.removeBg must be true when it is there.`);
    clip.removeBg = true;
  }
  // Text animations, counters and shapes (core/textAnim.ts).
  if (o.textAnim !== undefined) {
    const anim = cleanTextAnimation(o.textAnim, c.fail, `${at}.textAnim`);
    if (anim) clip.textAnim = anim;
  }
  if (o.counter !== undefined) clip.counter = cleanCounter(o.counter, c.fail, `${at}.counter`);
  if (o.shape !== undefined) clip.shape = cleanShape(o.shape, c.fail, `${at}.shape`);
  // "Keep in template" (core/templates.ts).
  if (o.keep !== undefined && c.bool(o.keep, `${at}.keep`)) clip.keep = true;
  // A template's slot (core/slots.ts).
  if (o.slot !== undefined) {
    const s = c.obj(o.slot, `${at}.slot`, { required: ['fit'], optional: ['group', 'says', 'speed', 'still', 'freeze', 'slowed', 'was'] });
    clip.slot = { fit: c.oneOf(s.fit, `${at}.slot.fit`, ['talk', 'picture'] as const) };
    if (s.speed !== undefined) clip.slot.speed = c.num(s.speed, `${at}.slot.speed`, MIN_SPEED * 0.8, MAX_SPEED * 1.25);
    if (s.group !== undefined) clip.slot.group = c.id(s.group, `${at}.slot.group`);
    if (s.still !== undefined) clip.slot.still = c.id(s.still, `${at}.slot.still`);
    if (s.freeze !== undefined) clip.slot.freeze = c.id(s.freeze, `${at}.slot.freeze`);
    if (s.slowed !== undefined) {
      const list = Object.entries(s.slowed && typeof s.slowed === 'object' && !Array.isArray(s.slowed) ? s.slowed : c.fail(`${at}.slot.slowed must be an object.`));
      if (list.length > 200) c.fail(`${at}.slot.slowed has too many clips.`);
      clip.slot.slowed = Object.fromEntries(list.map(([id, v]) => [c.id(id, `${at}.slot.slowed`), c.num(v, `${at}.slot.slowed`, MIN_SPEED * 0.8, MAX_SPEED * 1.25)]));
    }
    if (s.was !== undefined) {
      const w = c.obj(s.was, `${at}.slot.was`, { required: [], optional: ['muted', 'volume', 'reverse', 'curve'] });
      clip.slot.was = {};
      if (w.muted !== undefined && c.bool(w.muted, `${at}.slot.was.muted`)) clip.slot.was.muted = true;
      if (w.volume !== undefined) clip.slot.was.volume = c.num(w.volume, `${at}.slot.was.volume`, 0, 2);
      if (w.reverse !== undefined) clip.slot.was.reverse = c.bool(w.reverse, `${at}.slot.was.reverse`);
      if (w.curve !== undefined) clip.slot.was.curve = parseCurve(w.curve, (m) => c.fail(m), `${at}.slot.was.curve`);
    }
    if (s.says !== undefined) clip.slot.says = cleanNotes(c.str(s.says, `${at}.slot.says`, SLOT_SAYS_MAX));
  }
}

// ---------------------------------------------------------------- The project's kit

function kitExportShape(c: Check, v: unknown, at: string): KitExport {
  const o = c.obj(v, at, { required: ['quality', 'captions'], optional: ['ratio', 'resolution', 'size', 'fps', 'dynamicRange', 'loudness', 'encoder'] });
  // The frame: a ratio and a resolution, or (settings saved before those two) the old single size.
  let frame: Pick<KitExport, 'ratio' | 'resolution'>;
  if (o.size !== undefined) {
    if (o.ratio !== undefined || o.resolution !== undefined) c.fail(`${at} takes ratio and resolution, or the older size, not both.`);
    frame = fromOldSize(c.oneOf(o.size, `${at}.size`, OLD_EXPORT_SIZES));
  } else {
    if (o.ratio === undefined || o.resolution === undefined) c.fail(`${at} is missing "${o.ratio === undefined ? 'ratio' : 'resolution'}" (ratio: ${EXPORT_RATIOS.join(', ')}; resolution: ${EXPORT_RESOLUTIONS.join(', ')}).`);
    frame = { ratio: c.oneOf(o.ratio, `${at}.ratio`, EXPORT_RATIOS), resolution: c.oneOf(o.resolution, `${at}.resolution`, EXPORT_RESOLUTIONS) };
  }
  const out: KitExport = { ...frame, quality: c.oneOf(o.quality, `${at}.quality`, KIT_QUALITIES), captions: c.oneOf(o.captions, `${at}.captions`, KIT_CAPTIONS) };
  if (o.fps !== undefined) out.fps = c.num(o.fps, `${at}.fps`, LIMITS.minFps, LIMITS.maxFps);
  if (o.dynamicRange !== undefined) out.dynamicRange = c.oneOf(o.dynamicRange, `${at}.dynamicRange`, KIT_RANGES);
  if (o.loudness !== undefined) {
    if (o.loudness !== -14 && o.loudness !== -16) c.fail(`${at}.loudness must be -14 or -16.`);
    out.loudness = o.loudness;
  }
  // Automatic is the default and is not kept.
  if (o.encoder !== undefined && c.oneOf(o.encoder, `${at}.encoder`, ['auto', 'quality'] as const) === 'quality') out.encoder = 'quality';
  return out;
}

function houseShape(c: Check, v: unknown, at: string): HouseStyle {
  const o = c.obj(v, at, { required: [], optional: ['caption', 'text', 'textAnim', 'look', 'transition', 'fadeIn'] });
  const out: HouseStyle = {};
  if (o.caption !== undefined) out.caption = cleanTextStyle(o.caption, c.fail, `${at}.caption`);
  if (o.text !== undefined) out.text = cleanTextStyle(o.text, c.fail, `${at}.text`);
  if (o.textAnim !== undefined) {
    const a = cleanTextAnimation(o.textAnim, c.fail, `${at}.textAnim`);
    if (a) out.textAnim = a;
  }
  if (o.look !== undefined) {
    const l = c.obj(o.look, `${at}.look`, { required: [], optional: ['filter', 'adjust'] });
    const look: NonNullable<HouseStyle['look']> = {};
    if (l.filter !== undefined) {
      look.filter = c.str(l.filter, `${at}.look.filter`, 40, { nonEmpty: true });
      if (!Object.hasOwn(FILTER_PRESETS, look.filter)) c.fail(`${at}.look.filter must be one of: ${Object.keys(FILTER_PRESETS).join(', ')}.`);
    }
    if (l.adjust !== undefined) look.adjust = adjustShape(c, l.adjust, `${at}.look.adjust`);
    if (look.filter || look.adjust) out.look = look;
  }
  if (o.transition !== undefined) {
    const t = c.obj(o.transition, `${at}.transition`, { required: ['seconds'], optional: ['effect', 'direction', 'color'] });
    const tr: NonNullable<HouseStyle['transition']> & { kind: 'crossfade' } = { kind: 'crossfade', seconds: c.num(t.seconds, `${at}.transition.seconds`, 0.01, 10) };
    transitionLook(c, t, `${at}.transition`, tr);
    const { kind: _k, ...rest } = tr;
    out.transition = rest;
  }
  if (o.fadeIn !== undefined) {
    const f = c.obj(o.fadeIn, `${at}.fadeIn`, { required: ['seconds'] });
    out.fadeIn = { seconds: c.num(f.seconds, `${at}.fadeIn.seconds`, 0.01, 10) };
  }
  return out;
}

/** Export settings from an untrusted caller (a saved export preset, an agent): a clean copy, or a CommandError. */
export function validateKitExport(raw: unknown): KitExport {
  return kitExportShape(new Check(commandErr), raw, 'export settings');
}

/** The project's kit (notes for Claude, house styles, export settings, its template's name). */
function kitShape(c: Check, v: unknown, at: string): ProjectKit {
  const o = c.obj(v, at, { required: [], optional: ['notes', 'house', 'exportSettings', 'template'] });
  const out: ProjectKit = {};
  if (o.notes !== undefined) {
    // The same cleaning as the notes command (no hidden characters in what Claude is told).
    const n = cleanNotes(c.str(o.notes, `${at}.notes`, NOTES_MAX * 2));
    if (n) out.notes = n;
  }
  if (o.house !== undefined) {
    const h = houseShape(c, o.house, `${at}.house`);
    if (Object.keys(h).length) out.house = h;
  }
  if (o.exportSettings !== undefined) out.exportSettings = kitExportShape(c, o.exportSettings, `${at}.exportSettings`);
  if (o.template !== undefined) {
    const t = safeProjectName(c.str(o.template, `${at}.template`, LIMITS.nameLength * 4));
    if (t) out.template = t;
  }
  return out;
}

/** A clip body as sent in addClip (no editedBy). */
function clipBody(c: Check, v: unknown, at: string): Omit<Clip, 'editedBy'> {
  const o = c.obj(v, at, { required: ['id', 'trackId', 'mediaId', 'start', 'in', 'out'], optional: CLIP_OPTIONAL });
  const clip: Omit<Clip, 'editedBy'> = {
    id: c.id(o.id, `${at}.id`),
    trackId: c.id(o.trackId, `${at}.trackId`),
    mediaId: o.mediaId === null ? null : c.id(o.mediaId, `${at}.mediaId`),
    start: c.frame(o.start, `${at}.start`),
    in: c.frame(o.in, `${at}.in`, { allowNegative: true }),
    out: c.frame(o.out, `${at}.out`, { allowNegative: true }),
  };
  clipExtras(c, o, at, clip);
  if (clip.out <= clip.in) c.fail(`${at} must end after it starts.`);
  return clip;
}

function markerColor(c: Check, v: unknown, at: string): MarkerColor {
  if (typeof v !== 'string' || !(MARKER_COLORS as readonly string[]).includes(v)) c.fail(`${at} must be one of ${MARKER_COLORS.join(', ')}.`);
  return v as MarkerColor;
}

function commentBase(c: Check, o: Record<string, unknown>, at: string) {
  // An empty clip id puts that end on the timeline itself (a timeline frame).
  const anchor = (v: unknown, where: string) => (v === '' ? '' : c.id(v, where));
  const out: { id: string; clipId: string; at: number; end?: number; endClipId?: string; text: string; kind?: 'marker'; color?: MarkerColor } = {
    id: c.id(o.id, `${at}.id`),
    clipId: anchor(o.clipId, `${at}.clipId`),
    at: c.frame(o.at, `${at}.at`, { allowNegative: true }),
    text: c.str(o.text, `${at}.text`, LIMITS.textLength, { nonEmpty: true }),
  };
  if (o.end !== undefined) out.end = c.frame(o.end, `${at}.end`, { allowNegative: true });
  // A range across clips has its end on another clip.
  if (o.endClipId !== undefined) out.endClipId = anchor(o.endClipId, `${at}.endClipId`);
  // A marker. "comment" is the same as leaving it out (older files have neither).
  if (o.kind !== undefined) {
    if (o.kind !== 'marker' && o.kind !== 'comment') c.fail(`${at}.kind must be "comment" or "marker".`);
    if (o.kind === 'marker') out.kind = 'marker';
  }
  if (o.color !== undefined) out.color = markerColor(c, o.color, `${at}.color`);
  return out;
}

function comment(c: Check, v: unknown, at: string): Comment {
  const o = c.obj(v, at, { required: ['id', 'clipId', 'at', 'text', 'author', 'createdAt'], optional: ['end', 'endClipId', 'kind', 'color', 'editedAt', 'loose', 'reordered'] });
  const out: Comment = {
    ...commentBase(c, o, at),
    author: author(c, o.author, `${at}.author`),
    createdAt: c.str(o.createdAt, `${at}.createdAt`, LIMITS.timestampLength),
  };
  // When it was last edited (older files never have it).
  if (o.editedAt !== undefined) out.editedAt = c.str(o.editedAt, `${at}.editedAt`, LIMITS.timestampLength);
  if (o.loose !== undefined && c.bool(o.loose, `${at}.loose`)) out.loose = true;
  if (o.reordered !== undefined && c.bool(o.reordered, `${at}.reordered`)) out.reordered = true;
  return out;
}

// ---------------------------------------------------------------- commands

const commandErr: Fail = (m) => {
  throw new CommandError(m);
};

const SETTINGS_KEYS = ['name', 'fps', 'width', 'height', 'madeFor'];

/** "Made for" (safe zones): a list of known platforms, each once (an empty list is None). */
function madeForList(c: Check, v: unknown, at: string): Platform[] {
  const list = c.arr(v, at, PLATFORMS.length);
  const out: Platform[] = [];
  for (const p of list) {
    if (typeof p !== 'string' || !(PLATFORMS as readonly string[]).includes(p)) c.fail(`${at} may only name ${PLATFORMS.map((x) => `"${x}"`).join(', ')}.`);
    if (out.includes(p as Platform)) c.fail(`${at} names "${p}" twice.`);
    out.push(p as Platform);
  }
  return out;
}

/**
 * Check a command body from an untrusted caller. Unknown command types, unknown
 * keys, wrong types, out-of-range numbers and over-long strings are refused with
 * CommandError. Returns a clean copy.
 */
export function validateCommand(raw: unknown, depth = 0): CommandBody {
  const c = new Check(commandErr);
  const o = c.obj(raw, 'Command');
  const type = typeof o.type === 'string' ? o.type : '';
  const keys = (required: string[], optional: string[] = []) => c.obj(raw, `Command "${type}"`, { required: ['type', ...required], optional });
  switch (type) {
    case 'setSettings': {
      keys(['settings']);
      const s = c.obj(o.settings, 'settings', { required: [], optional: SETTINGS_KEYS });
      const settings: Partial<ProjectSettings> = {};
      if (s.name !== undefined) {
        settings.name = c.str(s.name, 'settings.name', LIMITS.nameLength, { nonEmpty: true });
        // The name is the file's name too: only names safe on every system.
        if (safeProjectName(settings.name) !== settings.name) c.fail(`"${settings.name.slice(0, 60)}" can't be a project name: names can't use / \\ : * ? " < > |, start or end with a dot or space, or be longer than ${PROJECT_NAME_MAX} characters.`);
      }
      if (s.fps !== undefined) settings.fps = c.num(s.fps, 'settings.fps', LIMITS.minFps, LIMITS.maxFps);
      if (s.width !== undefined) settings.width = c.int(s.width, 'settings.width', LIMITS.minSize, LIMITS.maxProjectSize);
      if (s.height !== undefined) settings.height = c.int(s.height, 'settings.height', LIMITS.minSize, LIMITS.maxProjectSize);
      if (s.madeFor !== undefined) settings.madeFor = madeForList(c, s.madeFor, 'settings.madeFor');
      return { type, settings };
    }
    case 'addMedia':
      keys(['media']);
      return { type, media: mediaItem(c, o.media, 'media') };
    case 'removeMedia':
      keys(['mediaId']);
      return { type, mediaId: c.id(o.mediaId, 'mediaId') };
    case 'addTrack': {
      keys(['track'], ['index']);
      const body: CommandBody = { type, track: track(c, o.track, 'track') };
      if (o.index !== undefined) body.index = c.int(o.index, 'index', 0, LIMITS.maxTracks);
      return body;
    }
    case 'removeTrack':
      keys(['trackId']);
      return { type, trackId: c.id(o.trackId, 'trackId') };
    case 'renameTrack':
      keys(['trackId', 'name']);
      return { type, trackId: c.id(o.trackId, 'trackId'), name: c.str(o.name, 'name', LIMITS.nameLength, { nonEmpty: true }) };
    case 'moveTrack':
      keys(['trackId', 'toIndex']);
      return { type, trackId: c.id(o.trackId, 'trackId'), toIndex: c.int(o.toIndex, 'toIndex', 0, LIMITS.maxTracks) };
    case 'addClip':
      keys(['clip'], ['house']);
      return { type, clip: clipBody(c, o.clip, 'clip'), ...(o.house !== undefined && c.bool(o.house, 'house') ? { house: true as const } : {}) };
    case 'moveClip':
      keys(['clipId', 'trackId', 'start']);
      return { type, clipId: c.id(o.clipId, 'clipId'), trackId: c.id(o.trackId, 'trackId'), start: c.frame(o.start, 'start') };
    case 'moveClips': {
      keys(['moves']);
      const list = c.arr(o.moves, 'moves', LIMITS.maxBatch);
      return {
        type,
        moves: list.map((v, i) => {
          const m = c.obj(v, `moves[${i}]`, { required: ['clipId', 'trackId', 'start'] });
          return { clipId: c.id(m.clipId, `moves[${i}].clipId`), trackId: c.id(m.trackId, `moves[${i}].trackId`), start: c.frame(m.start, `moves[${i}].start`) };
        }),
      };
    }
    case 'insertClips':
      keys(['clipIds', 'targetId', 'side']);
      return {
        type,
        clipIds: c.arr(o.clipIds, 'clipIds', LIMITS.maxBatch).map((v, i) => c.id(v, `clipIds[${i}]`)),
        targetId: c.id(o.targetId, 'targetId'),
        side: c.oneOf(o.side, 'side', ['before', 'after'] as const),
      };
    case 'trimClip':
      keys(['clipId', 'edge', 'delta']);
      return {
        type,
        clipId: c.id(o.clipId, 'clipId'),
        edge: c.oneOf(o.edge, 'edge', ['start', 'end'] as const),
        delta: c.frame(o.delta, 'delta', { allowNegative: true }),
      };
    case 'splitClip':
      keys(['clipId', 'at', 'newClipId']);
      return { type, clipId: c.id(o.clipId, 'clipId'), at: c.frame(o.at, 'at'), newClipId: c.id(o.newClipId, 'newClipId') };
    case 'deleteClip':
      keys(['clipId']);
      return { type, clipId: c.id(o.clipId, 'clipId') };
    case 'rippleDelete':
      keys(['clipIds']);
      return { type, clipIds: c.arr(o.clipIds, 'clipIds', LIMITS.maxBatch).map((v, i) => c.id(v, `clipIds[${i}]`)) };
    case 'closeGaps':
      keys(['trackId']);
      return { type, trackId: c.id(o.trackId, 'trackId') };
    case 'slipClip':
      keys(['clipId', 'delta']);
      return { type, clipId: c.id(o.clipId, 'clipId'), delta: c.frame(o.delta, 'delta', { allowNegative: true }) };
    case 'replaceClipSource':
      keys(['clipId', 'mediaId', 'in', 'out']);
      return {
        type,
        clipId: c.id(o.clipId, 'clipId'),
        mediaId: c.id(o.mediaId, 'mediaId'),
        in: c.frame(o.in, 'in'),
        out: c.frame(o.out, 'out'),
      };
    case 'replaceClipMedia': {
      keys(['clipId', 'mediaId'], ['length']);
      const body: Extract<CommandBody, { type: 'replaceClipMedia' }> = { type, clipId: c.id(o.clipId, 'clipId'), mediaId: c.id(o.mediaId, 'mediaId') };
      if (o.length !== undefined) body.length = c.oneOf(o.length, 'length', ['clip', 'media'] as const);
      return body;
    }
    case 'resetClipEdit':
      keys(['clipId', 'edit']);
      return { type, clipId: c.id(o.clipId, 'clipId'), edit: c.oneOf(o.edit, 'edit', EDIT_KEYS) };
    case 'setRangeEdit': {
      keys(['id', 'edit', 'value'], ['parts', 'onTrack']);
      const edit = c.oneOf(o.edit, 'edit', RANGE_EDIT_KINDS);
      const value = rangeValueShape(c, c.obj(o.value, 'value', { required: [], optional: ['adjust', 'filter', 'volume', 'opacity'] }), 'value', edit);
      const body: Extract<CommandBody, { type: 'setRangeEdit' }> = { type, id: c.id(o.id, 'id'), edit, value };
      if (o.parts !== undefined) {
        if (Array.isArray(o.parts) && o.parts.length > MAX_CLIPS_PER_RANGE) commandErr(RANGE_LIMIT.clips);
        body.parts = c.arr(o.parts, 'parts', MAX_CLIPS_PER_RANGE).map((v, i) => {
          const pt = c.obj(v, `parts[${i}]`, { required: ['clipId', 'start', 'end'] });
          return { clipId: c.id(pt.clipId, `parts[${i}].clipId`), start: c.frame(pt.start, `parts[${i}].start`), end: c.frame(pt.end, `parts[${i}].end`) };
        });
      }
      if (o.onTrack !== undefined) body.onTrack = c.id(o.onTrack, 'onTrack');
      return body;
    }
    case 'removeRangeEdit':
      keys(['id']);
      return { type, id: c.id(o.id, 'id') };
    case 'setKeyframes': {
      keys(['clipId', 'keyframes']);
      const k = c.obj(o.keyframes, 'keyframes', { required: [], optional: [...KEY_PROPS] });
      const out: Partial<Record<KeyProp, Keyframe[] | null>> = {};
      for (const p of KEY_PROPS) {
        if (k[p] === undefined) continue;
        out[p] = k[p] === null ? null : keyListShape(c, k[p], `keyframes.${p}`, p);
      }
      if (Object.keys(out).length === 0) commandErr('Name at least one property to set keyframes on.');
      return { type, clipId: c.id(o.clipId, 'clipId'), keyframes: out };
    }
    case 'setClipText':
      keys(['clipId', 'text']);
      return { type, clipId: c.id(o.clipId, 'clipId'), text: c.str(o.text, 'text', LIMITS.textLength) };
    case 'setTextStyle':
      keys(['clipId', 'style']);
      return { type, clipId: c.id(o.clipId, 'clipId'), style: o.style === null ? null : cleanTextStyle(o.style, c.fail) };
    case 'setClipTransition': {
      keys(['clipId', 'edge', 'kind'], ['length', 'effect', 'direction', 'color']);
      const body: Extract<CommandBody, { type: 'setClipTransition' }> = {
        type,
        clipId: c.id(o.clipId, 'clipId'),
        edge: c.oneOf(o.edge, 'edge', ['in', 'out'] as const),
        kind: o.kind === null ? null : c.oneOf(o.kind, 'kind', ['crossfade', 'fadeBlack'] as const),
      };
      if (o.length !== undefined) body.length = c.int(o.length, 'length', 1, LIMITS.maxFrames);
      transitionLook(c, o, 'transition', body);
      return body;
    }
    case 'setTextAnimation':
      keys(['clipId', 'animation']);
      return { type, clipId: c.id(o.clipId, 'clipId'), animation: o.animation === null ? null : cleanTextAnimation(o.animation, c.fail, 'animation') };
    case 'setCounter':
      keys(['clipId', 'counter']);
      return { type, clipId: c.id(o.clipId, 'clipId'), counter: o.counter === null ? null : cleanCounter(o.counter, c.fail) };
    case 'setShape':
      keys(['clipId', 'shape']);
      return { type, clipId: c.id(o.clipId, 'clipId'), shape: cleanShape(o.shape, c.fail) };
    case 'setClipAdjust': {
      keys(['clipId'], ['adjust', 'filter']);
      const body: Extract<CommandBody, { type: 'setClipAdjust' }> = { type, clipId: c.id(o.clipId, 'clipId') };
      if (o.adjust !== undefined) body.adjust = o.adjust === null ? null : adjustShape(c, o.adjust, 'adjust');
      if (o.filter !== undefined) body.filter = o.filter === null ? null : c.str(o.filter, 'filter', 40, { nonEmpty: true });
      return body;
    }
    case 'setClipFrame': {
      keys(['clipId'], ['transform', 'crop', 'fit', 'opacity', 'background']);
      const body: Extract<CommandBody, { type: 'setClipFrame' }> = { type, clipId: c.id(o.clipId, 'clipId') };
      if (o.transform !== undefined) body.transform = o.transform === null ? null : transformShape(c, o.transform, 'transform');
      if (o.crop !== undefined) body.crop = o.crop === null ? null : cropShape(c, o.crop, 'crop');
      if (o.fit !== undefined) body.fit = c.oneOf(o.fit, 'fit', ['fit', 'fill'] as const);
      if (o.opacity !== undefined) body.opacity = c.num(o.opacity, 'opacity', 0, 1);
      if (o.background !== undefined) body.background = o.background === null ? null : backgroundShape(c, o.background, 'background');
      return body;
    }
    case 'setClipSpeed': {
      keys(['clipId', 'speed'], ['ripple']);
      const body: CommandBody = { type, clipId: c.id(o.clipId, 'clipId'), speed: c.num(o.speed, 'speed', MIN_SPEED, MAX_SPEED) };
      if (o.ripple !== undefined) body.ripple = c.bool(o.ripple, 'ripple');
      return body;
    }
    case 'setSpeedCurve': {
      keys(['clipId', 'curve'], ['ripple']);
      const body: Extract<CommandBody, { type: 'setSpeedCurve' }> = { type, clipId: c.id(o.clipId, 'clipId'), curve: o.curve === null ? null : parseCurve(o.curve, (m) => c.fail(m), 'curve') };
      if (o.ripple !== undefined) body.ripple = c.bool(o.ripple, 'ripple');
      return body;
    }
    case 'reverseClip':
      keys(['clipId', 'reverse']);
      return { type, clipId: c.id(o.clipId, 'clipId'), reverse: c.bool(o.reverse, 'reverse') };
    case 'freezeFrame':
      keys(['clipId', 'at', 'length', 'holdClipId', 'restClipId']);
      return {
        type,
        clipId: c.id(o.clipId, 'clipId'),
        at: c.frame(o.at, 'at'),
        length: c.int(o.length, 'length', 1, LIMITS.maxFrames),
        holdClipId: c.id(o.holdClipId, 'holdClipId'),
        restClipId: c.id(o.restClipId, 'restClipId'),
      };
    case 'setClipAudio': {
      keys(['clipId'], ['volume', 'fadeIn', 'fadeOut', 'muted']);
      const body: CommandBody = { type, clipId: c.id(o.clipId, 'clipId') };
      if (o.volume !== undefined) body.volume = c.num(o.volume, 'volume', 0, 2);
      if (o.muted !== undefined) body.muted = c.bool(o.muted, 'muted');
      if (o.fadeIn !== undefined) body.fadeIn = c.frame(o.fadeIn, 'fadeIn');
      if (o.fadeOut !== undefined) body.fadeOut = c.frame(o.fadeOut, 'fadeOut');
      return body;
    }
    case 'setTrackAudio': {
      keys(['trackId'], ['muted', 'solo']);
      const body: CommandBody = { type, trackId: c.id(o.trackId, 'trackId') };
      if (o.muted !== undefined) body.muted = c.bool(o.muted, 'muted');
      if (o.solo !== undefined) body.solo = c.bool(o.solo, 'solo');
      return body;
    }
    case 'detachAudio':
      keys(['clipId', 'newClipId', 'trackId']);
      return { type, clipId: c.id(o.clipId, 'clipId'), newClipId: c.id(o.newClipId, 'newClipId'), trackId: c.id(o.trackId, 'trackId') };
    case 'addComment': {
      keys(['comment']);
      const co = c.obj(o.comment, 'comment', { required: ['id', 'clipId', 'at', 'text'], optional: ['end', 'endClipId', 'kind', 'color'] });
      return { type, comment: commentBase(c, co, 'comment') };
    }
    case 'setNoteKind': {
      keys(['commentId', 'kind']);
      if (o.kind !== 'comment' && o.kind !== 'marker') c.fail('kind must be "comment" or "marker".');
      return { type, commentId: c.id(o.commentId, 'commentId'), kind: o.kind as 'comment' | 'marker' };
    }
    case 'setMarkerColor':
      keys(['commentId', 'color']);
      return { type, commentId: c.id(o.commentId, 'commentId'), color: markerColor(c, o.color, 'color') };
    case 'editComment': {
      // New text (a marker's name) and/or a marker's color; the same limits as adding.
      keys(['commentId'], ['text', 'color']);
      if (o.text === undefined && o.color === undefined) c.fail('An edit needs new text or a color.');
      const body: CommandBody = { type, commentId: c.id(o.commentId, 'commentId') };
      if (o.text !== undefined) body.text = c.str(o.text, 'text', LIMITS.textLength, { nonEmpty: true });
      if (o.color !== undefined) body.color = markerColor(c, o.color, 'color');
      return body;
    }
    case 'deleteComment':
      keys(['commentId']);
      return { type, commentId: c.id(o.commentId, 'commentId') };
    case 'resolveComment': {
      keys(['commentId'], ['note']);
      const body: CommandBody = { type, commentId: c.id(o.commentId, 'commentId') };
      if (o.note !== undefined) body.note = c.str(o.note, 'note', LIMITS.noteLength);
      return body;
    }
    case 'setClipAudioKit':
      return validateSetClipAudioKit(o);
    case 'setMask':
    case 'setFrameStyle':
    case 'setChromaKey':
    case 'setRemoveBackground':
      return validateEffectCommand(o);
    case 'setTrackDucking':
      return validateSetTrackDucking(o);
    case 'setKeep': {
      keys(['clipIds', 'keep']);
      return { type, clipIds: c.arr(o.clipIds, 'clipIds', LIMITS.maxBatch).map((v, i) => c.id(v, `clipIds[${i}]`)), keep: c.bool(o.keep, 'keep') };
    }
    case 'setSlotFit': {
      keys(['clipIds', 'fit']);
      return { type, clipIds: c.arr(o.clipIds, 'clipIds', LIMITS.maxBatch).map((v, i) => c.id(v, `clipIds[${i}]`)), fit: c.oneOf(o.fit, 'fit', ['talk', 'picture'] as const) };
    }
    case 'fillSlots': {
      keys(['fills']);
      const fills = c.arr(o.fills, 'fills', LIMITS.maxBatch).map((v, i): SlotFill => {
        const f = c.obj(v, `fills[${i}]`, { required: ['clipId', 'mediaId', 'holdId'], optional: ['in', 'out'] });
        const fill: SlotFill = { clipId: c.id(f.clipId, `fills[${i}].clipId`), mediaId: c.id(f.mediaId, `fills[${i}].mediaId`), holdId: c.id(f.holdId, `fills[${i}].holdId`) };
        if (f.in !== undefined) fill.in = c.frame(f.in, `fills[${i}].in`);
        if (f.out !== undefined) fill.out = c.frame(f.out, `fills[${i}].out`);
        return fill;
      });
      return { type, fills };
    }
    case 'setKit': {
      keys([], ['notes', 'house', 'exportSettings']);
      const out: Extract<CommandBody, { type: 'setKit' }> = { type };
      if (o.notes !== undefined) out.notes = o.notes === null ? null : c.str(o.notes, 'notes', NOTES_MAX * 2);
      if (o.house !== undefined) out.house = o.house === null ? null : houseShape(c, o.house, 'house');
      if (o.exportSettings !== undefined) out.exportSettings = o.exportSettings === null ? null : kitExportShape(c, o.exportSettings, 'exportSettings');
      return out;
    }
    case 'setTranscript':
      keys(['transcript']);
      return { type, transcript: transcriptShape(c, o.transcript, 'transcript') };
    case 'swapAnimation':
      keys(['fromMediaId', 'media']);
      return { type, fromMediaId: c.id(o.fromMediaId, 'fromMediaId'), media: mediaItem(c, o.media, 'media') };
    case 'addTimeline':
    case 'renameTimeline':
    case 'removeTimeline':
    case 'onTimeline':
    case 'acceptProposal':
      // Timelines and proposals: core/timelineChecks.ts.
      return validateTimelineCommand(o, depth, validateCommand);
    case 'batch': {
      keys(['label', 'commands']);
      if (depth > 0) commandErr('A batch cannot contain another batch.');
      const list = c.arr(o.commands, 'commands', LIMITS.maxBatch);
      return {
        type,
        label: c.str(o.label, 'label', LIMITS.nameLength, { nonEmpty: true }),
        commands: list.map((sub) => validateCommand(sub, depth + 1)),
      };
    }
    default:
      return commandErr(`Unknown command type "${type.slice(0, 40)}".`);
  }
}

export function validateAuthor(raw: unknown): Author {
  return author(new Check(commandErr), raw, 'author');
}

// ---------------------------------------------------------------- project files

export class ProjectFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectFileError';
  }
}

const fileErr: Fail = (m) => {
  throw new ProjectFileError(`This project file is damaged: ${m}`);
};

function unique(ids: string[], what: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) fileErr(`two ${what.toLowerCase()}s share one id.`);
    seen.add(id);
  }
}

/**
 * Check a project file read from disk (or about to be written). Returns a clean
 * copy with only known fields. Throws ProjectFileError with a readable reason.
 */
export function validateProjectFile(raw: unknown): ProjectFile {
  const c = new Check(fileErr);
  const f = c.obj(raw, 'file', { required: ['schema', 'version', 'doc', 'history'] });
  if (f.schema !== PROJECT_SCHEMA) fileErr(`unsupported schema ${JSON.stringify(f.schema)?.slice(0, 20)} (this build reads ${PROJECT_SCHEMA}).`);
  const version = c.int(f.version, 'version', 0, LIMITS.maxVersion);
  const d = c.obj(f.doc, 'doc', { required: ['settings', 'media', 'tracks', 'clips', 'comments', 'archivedComments'], optional: ['transcripts', 'timelines', 'activeTimeline', 'kit'] });

  const s = c.obj(d.settings, 'settings', { required: ['name', 'fps', 'width', 'height'], optional: ['autoName', 'sizePicked', 'madeFor'] });
  const settings: ProjectSettings = {
    name: c.str(s.name, 'settings.name', LIMITS.nameLength),
    fps: c.num(s.fps, 'settings.fps', LIMITS.minFps, LIMITS.maxFps),
    width: c.int(s.width, 'settings.width', LIMITS.minSize, LIMITS.maxProjectSize),
    height: c.int(s.height, 'settings.height', LIMITS.minSize, LIMITS.maxProjectSize),
  };
  // A name Cutroom chose: the first video imported names the project.
  if (s.autoName !== undefined) {
    if (typeof s.autoName !== 'boolean') c.fail('settings.autoName must be true or false.');
    if (s.autoName) settings.autoName = true;
  }
  // A size picked for a new project: the first video sets only the frame rate.
  if (s.sizePicked !== undefined) {
    if (typeof s.sizePicked !== 'boolean') c.fail('settings.sizePicked must be true or false.');
    if (s.sizePicked) settings.sizePicked = true;
  }
  // Safe zones: the platforms a 9:16 video is made for; left out means the default.
  if (s.madeFor !== undefined) settings.madeFor = madeForList(c, s.madeFor, 'settings.madeFor');

  const media = c.arr(d.media, 'media', LIMITS.maxMedia).map((m, i) => mediaItem(c, m, `media[${i}]`));
  // Only a project made from a template has a template's files: elsewhere every file is listed in Media.
  if (!(d.kit as { template?: unknown } | undefined)?.template) for (const m of media) delete m.fromTemplate;
  unique(media.map((m) => m.id), 'Media');
  const tracks = c.arr(d.tracks, 'tracks', LIMITS.maxTracks).map((t, i) => track(c, t, `tracks[${i}]`));
  unique(tracks.map((t) => t.id), 'Track');

  const trackById = new Map(tracks.map((t) => [t.id, t]));
  const mediaById = new Map(media.map((m) => [m.id, m]));
  /** A clip as people see it, with where it is: clip "talk.mp4" at 00:00:05:00, caption "Hello" at ... */
  const clipName = (cl: Pick<Clip, 'mediaId' | 'trackId' | 'text' | 'start'>) => {
    const at = `at ${formatTimecode(cl.start, settings.fps)}`;
    if (cl.mediaId === null) {
      const kind = trackById.get(cl.trackId)?.kind === 'text' ? 'text' : 'caption';
      const words = (cl.text ?? '').trim();
      return `${kind} "${words.length > 24 ? `${words.slice(0, 24)}…` : words}" ${at}`;
    }
    const m = mediaById.get(cl.mediaId);
    return m ? `clip "${m.name}" ${at}` : `a clip ${at}`;
  };
  const clips: Clip[] = c.arr(d.clips, 'clips', LIMITS.maxClips).map((v, i) => {
    const at = `clips[${i}]`;
    const o = c.obj(v, at, { required: ['id', 'trackId', 'mediaId', 'start', 'in', 'out', 'editedBy'], optional: CLIP_OPTIONAL });
    const { editedBy, ...rest } = o;
    const body = clipBody(c, rest, at);
    // The same rules every editor command is held to (core/clipRules.ts).
    const problem = clipProblem(body, trackById.get(body.trackId), body.mediaId === null ? null : mediaById.get(body.mediaId), settings.fps);
    if (problem) fileErr(`${clipName(body)} ${problem}`);
    const out: Clip = { ...body, editedBy: author(c, editedBy, `${at}.editedBy`) };
    if (rest.edits !== undefined) {
      out.edits = c.arr(rest.edits, `${at}.edits`, EDIT_KEYS.length).map((v, i) => {
        const e = c.obj(v, `${at}.edits[${i}]`, { required: ['edit', 'by'], optional: ['range'] });
        // Edits on part of a clip live in rangeEdits (with their own author); `range` here was only ever reserved.
        if (e.range !== undefined) c.fail(`${at}.edits[${i}] has a time range; adjustments on a range are kept in rangeEdits.`);
        return { edit: c.oneOf(e.edit, `${at}.edits[${i}].edit`, EDIT_KEYS), by: author(c, e.by, `${at}.edits[${i}].by`) };
      });
    }
    return out;
  });
  unique([...clips.map((cl) => cl.id), ...clips.flatMap((cl) => (cl.hiddenCaptions ?? []).map((h) => h.id))], 'Clip');
  // A hidden caption belongs to the clip that holds it, on a captions track that exists.
  for (const cl of clips) for (const h of cl.hiddenCaptions ?? []) if (h.caption?.clip !== cl.id || trackById.get(h.trackId)?.kind !== 'captions') delete cl.hiddenCaptions;
  // Shapes no bigger than twice the frame (core/textAnim.ts).
  for (const cl of clips) {
    const big = cl.shape ? shapeSizeProblem(cl.shape, settings.width, settings.height) : null;
    if (big) fileErr(`${clipName(cl)}: ${big}`);
  }
  // Edits on part of a clip: inside its footage, fitting its kind, one value per edit (core/ranges.ts).
  for (const cl of clips) {
    if (!cl.rangeEdits) continue;
    const problem = rangeProblem({ clips: [cl], media, tracks });
    if (problem) fileErr(rangeProblemText(clipName(cl), problem));
  }
  {
    const problem = rangeProblem({ clips, media, tracks });
    if (problem) fileErr(rangeProblemText('a clip', problem));
  }
  if (clips.reduce((n, cl) => n + keyCount(cl), 0) > MAX_KEYS_PER_PROJECT) fileErr(`the clips hold more than ${MAX_KEYS_PER_PROJECT.toLocaleString('en-US')} keyframes in all.`);
  // Transitions within their limits: a crossfade only from a touching earlier clip, as long as
  // both clips and the footage before the in point allow; fades inside the clip.
  const before = clipsBefore(clips);
  for (const cl of clips) {
    if (!cl.transitionIn && !cl.transitionOut) continue;
    if (cl.transitionOut && cl.transitionOut.kind !== 'fadeBlack') fileErr(`${clipName(cl)} has a crossfade on its end (crossfades go on a clip's start).`);
    const max = transitionMax(cl, before(cl), cl.mediaId ? mediaById.get(cl.mediaId)?.kind : undefined);
    if (cl.transitionIn && cl.transitionIn.length > max.in) fileErr(`${clipName(cl)} has a transition at its start that does not fit (at most ${max.in} frames here).`);
    if (cl.transitionOut && cl.transitionOut.length > max.out) fileErr(`${clipName(cl)} has a fade at its end longer than the clip.`);
  }
  // No overlaps on a track. Linear grouping, then one sort per track.
  const byTrack = new Map<string, Clip[]>();
  for (const cl of clips) {
    const list = byTrack.get(cl.trackId);
    if (list) list.push(cl);
    else byTrack.set(cl.trackId, [cl]);
  }
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.start - b.start);
    let furthest = list[0];
    for (let i = 1; i < list.length; i += 1) {
      const end = furthest.start + clipLength(furthest);
      if (list[i].start < end) fileErr(`${clipName(furthest)} and ${clipName(list[i])} overlap on track "${trackById.get(furthest.trackId)?.name ?? ''}".`);
      if (list[i].start + clipLength(list[i]) > end) furthest = list[i];
    }
  }

  const clipById = new Map(clips.map((cl) => [cl.id, cl]));
  const comments = c.arr(d.comments, 'comments', LIMITS.maxComments).map((v, i) => comment(c, v, `comments[${i}]`));
  for (const cm of comments) {
    const said = `the comment "${cm.text.length > 24 ? `${cm.text.slice(0, 24)}…` : cm.text}"`;
    if (cm.endClipId !== undefined || cm.clipId === '') {
      // A range across clips (or on the timeline itself): each end inside its own clip.
      if (cm.end === undefined) fileErr(`${said} has an end clip but no end.`);
      if (cm.endClipId !== undefined && cm.endClipId !== '' && cm.endClipId === cm.clipId) fileErr(`${said} names one clip as both its start and its end clip.`);
      const startClip = cm.clipId === '' ? undefined : clipById.get(cm.clipId);
      if (cm.clipId !== '' && !startClip) fileErr(`${said} is on a clip that does not exist.`);
      if (startClip && (cm.at < startClip.in || cm.at >= startClip.out)) fileErr(`${said} is outside its clip (${clipName(startClip)}).`);
      if (!startClip && cm.at < 0) fileErr(`${said} starts before the timeline.`);
      const endClip = cm.endClipId ? clipById.get(cm.endClipId) : undefined;
      if (cm.endClipId && !endClip) fileErr(`${said} ends on a clip that does not exist.`);
      if (endClip && (cm.end! <= endClip.in || cm.end! > endClip.out)) fileErr(`${said} has a range outside its end clip (${clipName(endClip)}).`);
      if (!endClip && cm.end! < 1) fileErr(`${said} ends before the timeline.`);
      if (cm.clipId === '' && cm.endClipId === undefined && cm.end! <= cm.at) fileErr(`${said} has a range that ends before it starts.`);
      continue;
    }
    const clip = clipById.get(cm.clipId);
    if (!clip) fileErr(`${said} is on a clip that does not exist.`);
    if (cm.at < clip.in || cm.at >= clip.out) fileErr(`${said} is outside its clip (${clipName(clip)}).`);
    if (cm.end !== undefined && (cm.end <= cm.at || cm.end > clip.out)) fileErr(`${said} has a range outside its clip (${clipName(clip)}).`);
  }
  unique(comments.map((cm) => cm.id), 'Comment');

  const archivedComments: ArchivedComment[] = c.arr(d.archivedComments, 'archivedComments', LIMITS.maxArchived).map((v, i) => {
    const at = `archivedComments[${i}]`;
    const o = c.obj(v, at, { required: ['comment', 'reason', 'note', 'commandId', 'by', 'archivedAt'], optional: ['timelineAt'] });
    const a: ArchivedComment = {
      comment: comment(c, o.comment, `${at}.comment`),
      reason: c.oneOf(o.reason, `${at}.reason`, ARCHIVE_REASONS),
      note: c.str(o.note, `${at}.note`, LIMITS.noteLength),
      commandId: c.id(o.commandId, `${at}.commandId`),
      by: author(c, o.by, `${at}.by`),
      archivedAt: c.str(o.archivedAt, `${at}.archivedAt`, LIMITS.timestampLength),
    };
    if (o.timelineAt !== undefined) a.timelineAt = c.int(o.timelineAt, `${at}.timelineAt`, 0, LIMITS.maxFrames);
    return a;
  });

  const history: HistoryEntry[] = c.arr(f.history, 'history', LIMITS.maxHistory).map((v, i) => {
    const at = `history[${i}]`;
    const o = c.obj(v, at, { required: ['id', 'type', 'summary', 'author', 'timestamp', 'baseVersion', 'version'], optional: ['targetId', 'undone', 'timeline', 'clip'] });
    const h: HistoryEntry = {
      id: c.id(o.id, `${at}.id`),
      type: c.str(o.type, `${at}.type`, 64, { nonEmpty: true }),
      summary: c.str(o.summary, `${at}.summary`, LIMITS.noteLength),
      author: author(c, o.author, `${at}.author`),
      timestamp: c.str(o.timestamp, `${at}.timestamp`, LIMITS.timestampLength),
      baseVersion: c.int(o.baseVersion, `${at}.baseVersion`, 0, LIMITS.maxVersion),
      version: c.int(o.version, `${at}.version`, 0, LIMITS.maxVersion),
    };
    if (o.targetId !== undefined) h.targetId = c.id(o.targetId, `${at}.targetId`);
    if (o.undone !== undefined) h.undone = c.bool(o.undone, `${at}.undone`);
    if (o.timeline !== undefined) h.timeline = c.id(o.timeline, `${at}.timeline`);
    if (o.clip !== undefined) h.clip = c.id(o.clip, `${at}.clip`);
    return h;
  });

  const doc: Doc = { settings, media, tracks, clips, comments, archivedComments };
  // Transcripts: one per media file that is in the project.
  if (d.transcripts !== undefined) {
    const transcripts = c.arr(d.transcripts, 'transcripts', LIMITS.maxMedia).map((v, i) => transcriptShape(c, v, `transcripts[${i}]`));
    unique(transcripts.map((t) => t.mediaId), 'Transcript');
    for (const t of transcripts) if (!mediaById.has(t.mediaId)) fileErr('a transcript is for media that is not in the project.');
    if (transcripts.reduce((n, t) => n + t.words.length, 0) > CAPTION_LIMITS.maxProjectWords) fileErr('the transcripts hold too many words.');
    if (transcripts.length) doc.transcripts = transcripts;
  }
  // The project's kit (core/templates.ts).
  if (d.kit !== undefined) {
    const kit = kitShape(c, d.kit, 'kit');
    if (Object.keys(kit).length) doc.kit = kit;
  }
  // A ducking whose voice track is gone (or is the track itself) is dropped (audio kit).
  for (const t of tracks) if (t.duck && (t.duck.voice === t.id || !trackById.has(t.duck.voice))) delete t.duck;
  // A caption's link to a clip that is gone is dropped (the caption keeps its words and place).
  for (const cl of clips) {
    if (cl.caption && !clipById.has(cl.caption.clip)) delete cl.caption;
  }
  // Timelines: every other timeline is checked as a project of its own (same settings and
  // media), so each one opens, edits and exports exactly like the one shown.
  if (d.timelines !== undefined || d.activeTimeline !== undefined) {
    const shared = { settings: d.settings, media: d.media, ...(d.transcripts !== undefined ? { transcripts: d.transcripts } : {}) };
    const checked = validateTimelines(
      d.timelines,
      d.activeTimeline,
      fileErr,
      (o) => {
        const one = validateProjectFile({ schema: PROJECT_SCHEMA, version: 0, history: [], doc: { ...shared, tracks: o.tracks ?? [], clips: o.clips ?? [], comments: o.comments ?? [], archivedComments: o.archivedComments ?? [] } }).doc;
        return { tracks: one.tracks, clips: one.clips, comments: one.comments, archivedComments: one.archivedComments };
      },
      (x) => validateCommand(x, 1),
      (x) => author(c, x, 'proposal.by'),
    );
    doc.timelines = checked.timelines;
    doc.activeTimeline = checked.activeTimeline;
  }
  return { schema: PROJECT_SCHEMA, version, doc, history };
}

/**
 * After a command: refuse results the project file could not hold, so an
 * edit can never leave a project that fails to save (list sizes, frame range).
 */
export function assertWithinLimits(doc: Doc, historyLength: number): void {
  const over = (what: string, n: number, max: number) => {
    if (n > max) commandErr(`This change would make the project too large (${what}: ${n}, limit ${max}).`);
  };
  over('media', doc.media.length, LIMITS.maxMedia);
  over('tracks', doc.tracks.length, LIMITS.maxTracks);
  over('clips', doc.clips.length, LIMITS.maxClips);
  over('comments', doc.comments.length, LIMITS.maxComments);
  over('archived comments', doc.archivedComments.length, LIMITS.maxArchived);
  over('history entries', historyLength + 1, LIMITS.maxHistory);
  if (doc.clips.reduce((n, cl) => n + (cl.rangeEdits?.length ?? 0), 0) > MAX_RANGE_PIECES) commandErr(RANGE_LIMIT.pieces);
  if (doc.clips.reduce((n, cl) => n + keyCount(cl), 0) > MAX_KEYS_PER_PROJECT) commandErr(`This project has ${MAX_KEYS_PER_PROJECT.toLocaleString('en-US')} keyframes, the most it can hold. Remove some keyframes first.`);
  for (const cl of doc.clips) {
    for (const v of clipTimes(cl)) {
      if (!Number.isInteger(v) || Math.abs(v) > LIMITS.maxFrames) commandErr('This change would move a clip past the longest timeline Cutroom supports.');
    }
    if (cl.start < 0) commandErr('A clip cannot start before the beginning of the timeline.');
  }
}
