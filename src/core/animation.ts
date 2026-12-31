import { CommandError } from './commands';
import { framesToSeconds, mediaFrames } from './time';
import { clampSpanning, noteClipIds, spansClips } from './notes';
import type { ArchivedComment, Author, Clip, Comment, Doc, MediaItem } from './types';

/**
 * Animation clips: an agent writes an animation (a Remotion component, as code), and
 * Cutroom renders it to a see-through video in a locked page (src/main/animation/). The project
 * keeps the animation's RECIPE on its media item, so "Edit animation" can change its text or timing
 * and render again. Footage is never baked in: footage motion stays keyframes on the person's clip.
 *
 * - A placeholder is a video media item with `animation.placeholder`: no file yet (`path` is where
 *   the render will go). Its clips move and trim like any clip; the preview and the export leave
 *   them out, and the timeline draws them with the render's progress.
 * - When the render is done, `swapAnimation` puts the rendered media in the placeholder's place on
 *   every clip that uses it, as one undo step (History names the agent that wrote the animation).
 * - The rendered file is VP9 with alpha in WebM (the preview plays it); next to it, the same frames
 *   as ProRes 4444 with alpha (`.mov`, see alphaMasterPath), which the export reads, because not
 *   every ffmpeg reads the alpha of VP9.
 */

export const ANIMATION_LIMITS = {
  /** The recipe's source code. */
  codeLength: 100_000,
  titleLength: 80,
  /** Project files (models, images) one animation may load. */
  maxAssets: 24,
  assetPathLength: 512,
  /** Longest animation (seconds). */
  maxSeconds: 60,
  minSize: 16,
  maxSize: 3840,
  /** Editable values ("props": the texts and numbers people can change without new code). */
  maxProps: 40,
  propKey: 40,
  propText: 2_000,
  propList: 40,
} as const;

/** An editable value of an animation: a text, a number, a switch or a list of texts. */
export type AnimationPropValue = string | number | boolean | string[];

export interface AnimationRecipe {
  /** The animation's own id: it stays the same through edits and renders. */
  id: string;
  title: string;
  /**
   * The source: TypeScript or JavaScript with JSX, a Remotion component as the default export.
   * Untrusted: it only ever runs in the locked render page, never in Cutroom's own processes.
   */
  code: string;
  width: number;
  height: number;
  fps: number;
  /** Length in frames at `fps`. */
  frames: number;
  /** A see-through background (alpha), so it lays over the footage below it. */
  transparent: boolean;
  /** Editable values the component reads as its props (every on-screen text should be one). */
  props: Record<string, AnimationPropValue>;
  /** Project files it may load (relative to the project folder, for example "media/uno.glb"), read-only. */
  assets: string[];
  /** Who wrote it (its render lands under this name in History). */
  by: Author;
}

export interface MediaAnimation {
  recipe: AnimationRecipe;
  /** Not rendered yet: `path` is where the render will go and there is no file. */
  placeholder?: boolean;
}

/** Files a recipe may load, by extension: 3D models and pictures. */
export const ANIMATION_ASSET_EXTENSIONS = ['.glb', '.gltf', '.stl', '.png', '.jpg', '.jpeg', '.webp', '.bin', '.svg'] as const;

export function isPlaceholder(m: MediaItem | undefined | null): boolean {
  return Boolean(m?.animation?.placeholder);
}

/** Does the clip show an animation (placeholder or rendered)? */
export function isAnimationClip(doc: Pick<Doc, 'media'>, clip: Pick<Clip, 'mediaId'>): boolean {
  return Boolean(clip.mediaId && doc.media.find((m) => m.id === clip.mediaId)?.animation);
}

/**
 * Speed and animations (with speed curves): a clip faster than 4x or on a speed curve plays
 * a sped-up preview copy (H.264, shared/retime.ts), which has no see-through background, and a
 * placeholder has no file to copy yet. So an animation takes a constant speed from 0.1x to 4x and
 * never a curve; to change its pace, its recipe changes (Edit animation, or Claude).
 */
export const ANIMATION_SPEED_REFUSAL = "An animation can't take a speed curve or play faster than 4x. Change its length in Edit animation, or ask Claude to change its pace.";

/**
 * Where a placeholder "is": no file, just a name no file system path can be (never read; the
 * render picks its own file). Kept as written in the project file.
 */
export function placeholderPath(recipeId: string, mediaId: string): string {
  return `cutroom-placeholder:${recipeId}/${mediaId}`;
}

/** The ProRes 4444 file with alpha next to a rendered animation's WebM (what the export reads). */
export function alphaMasterPath(webmPath: string): string {
  return /\.webm$/i.test(webmPath) ? webmPath.replace(/\.webm$/i, '.mov') : `${webmPath}.mov`;
}

/** The media item of a placeholder (no file yet) or of a finished render, from its recipe. */
export function animationMedia(recipe: AnimationRecipe, id: string, path: string, placeholder: boolean, sizeBytes?: number): MediaItem {
  const name = `${recipe.title.replace(/[/\\:*?"<>|]/g, ' ').trim() || 'Animation'}.webm`;
  return {
    id,
    path,
    name,
    kind: 'video',
    probe: {
      durationSec: framesToSeconds(recipe.frames, recipe.fps),
      hasVideo: true,
      hasAudio: false,
      width: recipe.width,
      height: recipe.height,
      fps: recipe.fps,
      ...(placeholder ? {} : { videoCodec: 'vp9' }),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    },
    proxy: null,
    animation: placeholder ? { recipe, placeholder: true } : { recipe },
  };
}

// ---------------------------------------------------------------- checks

type Fail = (message: string) => never;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PROP_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

/** A path inside the project folder: relative, forward slashes, no ".." and no hidden tricks. */
export function assetPathProblem(p: unknown): string | null {
  if (typeof p !== 'string' || !p.trim()) return 'must be a path inside the project folder, like "media/board.glb"';
  if (p.length > ANIMATION_LIMITS.assetPathLength) return 'is too long';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\\]/.test(p) || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'must be a relative path with "/" between folders, like "media/board.glb"';
  if (p.split('/').some((part) => part === '..' || part === '' || part === '.')) return 'must not use "..", "." or empty folder names';
  const dot = p.lastIndexOf('.');
  const ext = dot === -1 ? '' : p.slice(dot).toLowerCase();
  if (!(ANIMATION_ASSET_EXTENSIONS as readonly string[]).includes(ext)) return `must be a 3D model (GLB, glTF, STL) or a picture (PNG, JPEG, WebP, SVG)`;
  return null;
}

function cleanProps(v: unknown, at: string, fail: Fail): Record<string, AnimationPropValue> {
  if (!isObj(v)) fail(`${at} must be an object of texts, numbers, switches or lists of texts.`);
  const keys = Object.keys(v);
  if (keys.length > ANIMATION_LIMITS.maxProps) fail(`${at} has too many values (limit ${ANIMATION_LIMITS.maxProps}).`);
  const out: Record<string, AnimationPropValue> = {};
  for (const k of keys) {
    if (!PROP_KEY_RE.test(k)) fail(`${at}: "${k.slice(0, 40)}" is not a usable name (letters, digits and "_", starting with a letter).`);
    const x = v[k];
    if (typeof x === 'string') {
      if (x.length > ANIMATION_LIMITS.propText) fail(`${at}.${k} is too long (limit ${ANIMATION_LIMITS.propText} characters).`);
      out[k] = x;
    } else if (typeof x === 'number') {
      if (!Number.isFinite(x)) fail(`${at}.${k} must be a finite number.`);
      out[k] = x;
    } else if (typeof x === 'boolean') {
      out[k] = x;
    } else if (Array.isArray(x)) {
      if (x.length > ANIMATION_LIMITS.propList) fail(`${at}.${k} has too many entries (limit ${ANIMATION_LIMITS.propList}).`);
      out[k] = x.map((s, i) => {
        if (typeof s !== 'string') fail(`${at}.${k}[${i}] must be text.`);
        if (s.length > ANIMATION_LIMITS.propText) fail(`${at}.${k}[${i}] is too long.`);
        return s;
      });
    } else fail(`${at}.${k} must be a text, a number, true or false, or a list of texts.`);
  }
  return out;
}

/** Check a recipe that came from JSON (a project file, a command). Returns a clean copy. */
export function animationRecipeShape(v: unknown, at: string, fail: Fail, author: (v: unknown, at: string) => Author): AnimationRecipe {
  if (!isObj(v)) fail(`${at} must be an object.`);
  const allowed = new Set(['id', 'title', 'code', 'width', 'height', 'fps', 'frames', 'transparent', 'props', 'assets', 'by']);
  for (const k of Object.keys(v)) if (!allowed.has(k)) fail(`${at} has an unknown field "${k.slice(0, 40)}".`);
  for (const k of allowed) if (!Object.hasOwn(v, k)) fail(`${at} is missing "${k}".`);
  if (typeof v.id !== 'string' || !ID_RE.test(v.id)) fail(`${at}.id may only use letters, digits, "_" and "-".`);
  if (typeof v.title !== 'string' || !v.title.trim() || v.title.length > ANIMATION_LIMITS.titleLength) fail(`${at}.title must be a short name (1 to ${ANIMATION_LIMITS.titleLength} characters).`);
  if (typeof v.code !== 'string' || !v.code.trim()) fail(`${at}.code must be the animation's source code.`);
  if (v.code.length > ANIMATION_LIMITS.codeLength) fail(`${at}.code is too long (limit ${ANIMATION_LIMITS.codeLength.toLocaleString('en-US')} characters).`);
  const int = (x: unknown, what: string, min: number, max: number) => {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < min || x > max) fail(`${at}.${what} must be a whole number from ${min} to ${max}.`);
    return x;
  };
  const width = int(v.width, 'width', ANIMATION_LIMITS.minSize, ANIMATION_LIMITS.maxSize);
  const height = int(v.height, 'height', ANIMATION_LIMITS.minSize, ANIMATION_LIMITS.maxSize);
  if (typeof v.fps !== 'number' || !Number.isFinite(v.fps) || v.fps < 1 || v.fps > 240) fail(`${at}.fps must be from 1 to 240.`);
  const fps = v.fps;
  const frames = int(v.frames, 'frames', 1, Math.ceil(ANIMATION_LIMITS.maxSeconds * fps));
  if (typeof v.transparent !== 'boolean') fail(`${at}.transparent must be true or false.`);
  if (!Array.isArray(v.assets) || v.assets.length > ANIMATION_LIMITS.maxAssets) fail(`${at}.assets must be a list of at most ${ANIMATION_LIMITS.maxAssets} project files.`);
  const assets = v.assets.map((p, i) => {
    const problem = assetPathProblem(p);
    if (problem) fail(`${at}.assets[${i}] ${problem}.`);
    return p as string;
  });
  if (new Set(assets).size !== assets.length) fail(`${at}.assets lists a file twice.`);
  return {
    id: v.id,
    title: v.title.trim(),
    code: v.code,
    width,
    height,
    fps,
    frames,
    transparent: v.transparent,
    props: cleanProps(v.props, `${at}.props`, fail),
    assets,
    by: author(v.by, `${at}.by`),
  };
}

/** Check a media item's `animation` field. */
export function mediaAnimationShape(v: unknown, at: string, fail: Fail, author: (v: unknown, at: string) => Author): MediaAnimation {
  if (!isObj(v)) fail(`${at} must be an object.`);
  for (const k of Object.keys(v)) if (k !== 'recipe' && k !== 'placeholder') fail(`${at} has an unknown field "${k.slice(0, 40)}".`);
  const out: MediaAnimation = { recipe: animationRecipeShape(v.recipe, `${at}.recipe`, fail, author) };
  if (v.placeholder !== undefined) {
    if (typeof v.placeholder !== 'boolean') fail(`${at}.placeholder must be true or false.`);
    if (v.placeholder) out.placeholder = true;
  }
  return out;
}

/** A media item that holds an animation must match its recipe (a video of its size and length, no sound). */
export function animationMediaProblem(m: MediaItem): string | null {
  const a = m.animation;
  if (!a) return null;
  if (m.kind !== 'video' || !m.probe.hasVideo || m.probe.hasAudio) return 'is an animation but not a silent video';
  const want = framesToSeconds(a.recipe.frames, a.recipe.fps);
  if (Math.abs(m.probe.durationSec - want) > 1e-6 * Math.max(1, want)) return "does not last as long as its animation's recipe";
  return null;
}

// ---------------------------------------------------------------- the swap

function fail(message: string): never {
  throw new CommandError(message);
}

/**
 * `swapAnimation`: `media` (the rendered animation, or a new placeholder after an edit) takes the
 * place of `fromMediaId` on every clip that uses it, and `fromMediaId` leaves the project's media.
 * Both must be the same animation (one recipe id). Each clip keeps its place, its edits, keyframes
 * and comments; a clip that showed the whole animation shows the whole new one (longer or shorter,
 * up to the next clip on its track); another keeps its in and out as far as the new length allows.
 * Comments whose moment is no longer on the clip go to History ("Cut away").
 */
export function applySwapAnimation(doc: Doc, fromMediaId: string, media: MediaItem, ctx: { commandId: string; author: Author; timestamp: string }): Doc {
  const from = doc.media.find((m) => m.id === fromMediaId) ?? fail('That animation is no longer in the project (it may have been undone or deleted).');
  if (!from.animation || !media.animation) fail('Only an animation can take the place of an animation.');
  if (from.animation.recipe.id !== media.animation.recipe.id) fail('That is a different animation.');
  if (doc.media.some((m) => m.id === media.id)) fail('That media is already in the project.');
  const problem = animationMediaProblem(media);
  if (problem) fail(`"${media.name}" ${problem}.`);
  const fps = doc.settings.fps;
  const oldFrames = mediaFrames(from.probe.durationSec, fps);
  const newFrames = mediaFrames(media.probe.durationSec, fps);
  const moved = doc.clips.filter((c) => c.mediaId === from.id);
  const byId = new Map<string, Clip>();
  for (const c of moved) {
    const next: Clip = { ...c, mediaId: media.id, editedBy: ctx.author };
    const whole = c.in === 0 && c.out === oldFrames && c.length === undefined;
    let out = whole ? newFrames : Math.min(c.out, newFrames);
    let inF = Math.min(c.in, out - 1);
    if (next.hold) {
      inF = Math.min(c.in, newFrames - 1);
      out = inF + 1;
    }
    if (next.length === undefined && !next.hold) {
      // Never run into the next clip on the track (a longer animation grows only into free time).
      const after = doc.clips.filter((x) => x.trackId === c.trackId && x.id !== c.id && x.start >= c.start).reduce((n, x) => Math.min(n, x.start), Infinity);
      if (c.start + (out - inF) > after) out = Math.max(inF + 1, inF + (after - c.start));
    } else if (next.length !== undefined && next.speed !== undefined && !next.hold) {
      next.speed = (out - inF) / next.length;
    }
    next.in = inF;
    next.out = out;
    if (next.fadeIn !== undefined || next.fadeOut !== undefined) {
      delete next.fadeIn;
      delete next.fadeOut;
    }
    byId.set(c.id, next);
  }
  // Comments whose moment is no longer on their clip leave the timeline, with a reason.
  const kept: Comment[] = [];
  const archived: ArchivedComment[] = [];
  for (const cm of doc.comments) {
    if (spansClips(cm)) {
      // A range across clips keeps each end inside its clip's new length.
      kept.push(noteClipIds(cm).reduce((n, id) => (byId.has(id) ? clampSpanning(n, byId.get(id)!) : n), cm));
      continue;
    }
    const c = byId.get(cm.clipId);
    const outside = c && (cm.at < c.in || cm.at >= c.out || (cm.end !== undefined && cm.end > c.out));
    if (!outside) {
      kept.push(cm);
      continue;
    }
    archived.push({
      comment: cm,
      reason: 'cut-away',
      note: `The animation "${media.animation.recipe.title}" changed length, so this moment is no longer on its clip.`,
      commandId: ctx.commandId,
      by: ctx.author,
      archivedAt: ctx.timestamp,
      timelineAt: c!.start,
    });
  }
  const index = doc.media.findIndex((m) => m.id === from.id);
  const mediaList = [...doc.media];
  // A template's card stays the template's when its words change.
  mediaList.splice(index, 1, from.fromTemplate ? { ...media, fromTemplate: true } : media);
  return {
    ...doc,
    media: mediaList,
    clips: doc.clips.map((c) => byId.get(c.id) ?? c),
    comments: kept,
    archivedComments: archived.length ? [...doc.archivedComments, ...archived] : doc.archivedComments,
  };
}

/** The History line of a swap. */
export function describeSwapAnimation(doc: Doc, fromMediaId: string, media: MediaItem): string {
  const title = media.animation?.recipe.title ?? media.name;
  const from = doc.media.find((m) => m.id === fromMediaId);
  if (media.animation?.placeholder) return `Changed the animation "${title}" (it renders again)`;
  return from?.animation?.placeholder ? `Rendered the animation "${title}"` : `Replaced the animation "${title}"`;
}

/** Clips that show an animation (placeholder or rendered), with their media. */
export function animationClips(doc: Doc): { clip: Clip; media: MediaItem }[] {
  const byId = new Map(doc.media.map((m) => [m.id, m]));
  const out: { clip: Clip; media: MediaItem }[] = [];
  for (const c of doc.clips) {
    const m = c.mediaId ? byId.get(c.mediaId) : undefined;
    if (m?.animation) out.push({ clip: c, media: m });
  }
  return out;
}

/** Every file a media list reads: a placeholder none; a rendered animation its WebM and its export copy. */
export function mediaFiles(media: readonly MediaItem[]): string[] {
  return media.flatMap((m) => (m.animation?.placeholder ? [] : m.animation ? [m.path, alphaMasterPath(m.path)] : [m.path]));
}

/**
 * The project as the export (and render_preview) reads it: clips of animations still rendering are
 * left out (with a note), and a rendered animation is read from its ProRes 4444 copy, whose alpha
 * every ffmpeg reads (the preview plays the WebM). The doc is changed in place (it is the export's own copy).
 */
/** Where an animation's render is (the app's render queue; agents: render_preview's note and wait_for_animation). */
export type RenderStatus = { state: 'waiting' } | { state: 'rendering'; progress: number } | { state: 'failed'; error: string };

/** One sentence on an animation that is not rendered yet: its name, how far it is or why it failed. */
export function renderStatusText(title: string, status: RenderStatus | null): string {
  const name = `The animation "${title || 'Animation'}"`;
  if (status?.state === 'failed') return `${name} failed to render: ${status.error}`;
  if (status?.state === 'rendering') return `${name} is still rendering (${Math.round(status.progress * 100)}%)`;
  return `${name} is still waiting to render`;
}

export function exportAnimations(doc: Doc): string[] {
  const placeholders = new Set(doc.media.filter((m) => m.animation?.placeholder).map((m) => m.id));
  const notes: string[] = [];
  if (placeholders.size) {
    const before = doc.clips.length;
    doc.clips = doc.clips.filter((c) => !c.mediaId || !placeholders.has(c.mediaId));
    const left = before - doc.clips.length;
    if (left) notes.push(left === 1 ? 'An animation was still rendering, so it is not in this video.' : `${left} animations were still rendering, so they are not in this video.`);
    doc.media = doc.media.filter((m) => !placeholders.has(m.id));
  }
  for (const m of doc.media) if (m.animation) m.path = alphaMasterPath(m.path);
  return notes;
}
