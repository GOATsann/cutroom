import {
  ANIMATION_LIMITS,
  CommandError,
  animationMedia,
  animationRecipeShape,
  framesToSeconds,
  newId,
  nextTrackName,
  placeholderPath,
  type AnimationPropValue,
  type AnimationRecipe,
  type Author,
  type Clip,
  type CommandBody,
  type Doc,
  type MediaItem,
  type Track,
} from '../core';
import type { MediaHost } from './session';
import type { AnimationInfo, ClipInfo } from './types';

/**
 * Animation clips for agents: cutroom.makeAnimation, editAnimation, getAnimation and
 * animationAssets. The same calls back the make_animation tool (src/agent/tools.ts), so the chat
 * and outside agents go through one validated path: a placeholder clip lands at once as part of the
 * script's undo step, and its render starts when the script is committed (src/main/animation/).
 */

export interface AnimationApiContext {
  doc(): Doc;
  run(body: CommandBody, line?: (doc: Doc) => string): void;
  /** A time argument in project frames. */
  t(v: unknown, what: string): number;
  clip(ref: unknown): Clip;
  track(ref: unknown): Track;
  clipOut(id: string): ClipInfo;
  /** Media this script made itself (its file is Cutroom's, so an agent may add it). */
  markCreated(mediaId: string): void;
  host: MediaHost | null;
  author: Author;
  /** Placeholder media whose render starts once the script is committed. */
  renders: string[];
  failures?: RenderFailures;
}

function fail(message: string): never {
  throw new CommandError(message);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function opts(v: unknown, what: string, allowed: readonly string[]): Record<string, unknown> {
  if (v === undefined) return {};
  if (!isObj(v)) fail(`${what} must be an object.`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`${what} has an unknown field "${k.slice(0, 40)}". Allowed: ${allowed.join(', ')}.`);
  return v;
}

export const MAKE_OPTIONS = ['title', 'code', 'start', 'duration', 'track', 'width', 'height', 'transparent', 'props', 'assets'] as const;
export const EDIT_OPTIONS = ['title', 'code', 'duration', 'width', 'height', 'transparent', 'props', 'assets'] as const;

/** Renders that failed, by placeholder media id, with the reason (the app's render queue keeps them). */
export type RenderFailures = ReadonlyMap<string, string>;

/** What agents read about an animation clip (also on each clip in read_project, without the code). */
export function animationInfo(m: MediaItem, withCode = false, failures?: RenderFailures): AnimationInfo {
  const r = m.animation!.recipe;
  const failed = m.animation!.placeholder ? failures?.get(m.id) : undefined;
  return {
    id: r.id,
    title: r.title,
    status: failed !== undefined ? 'failed' : m.animation!.placeholder ? 'rendering' : 'rendered',
    ...(failed !== undefined ? { error: failed } : {}),
    width: r.width,
    height: r.height,
    fps: r.fps,
    frames: r.frames,
    seconds: Math.round(framesToSeconds(r.frames, r.fps) * 1000) / 1000,
    transparent: r.transparent,
    props: structuredClone(r.props),
    assets: [...r.assets],
    by: r.by.name,
    ...(withCode ? { code: r.code } : {}),
  };
}

/** A recipe checked like one read from a project file (the one rule for agents, files and edits). */
function checkedRecipe(raw: Omit<AnimationRecipe, 'props'> & { props: unknown }): AnimationRecipe {
  return animationRecipeShape(raw, 'animation', (m) => fail(m.replace(/^animation\.?/, '').replace(/^(\w)/, (c) => c.toUpperCase())), (a) => a as Author);
}

async function placeholderFor(ctx: AnimationApiContext, recipe: AnimationRecipe): Promise<MediaItem> {
  const host = ctx.host;
  // Renders run in the app only (its media host lists animation files; the headless server's does not).
  if (!host?.animationAssets || !host.checkAnimationAssets) fail('Animations render in the Cutroom app. Open this project in Cutroom, then ask again.');
  if (recipe.assets.length) await host.checkAnimationAssets(recipe.assets);
  const id = newId('media');
  return animationMedia(recipe, id, placeholderPath(recipe.id, id), true);
}

/** A new video track above every other video track (an animation is a new on-screen asset). */
function newTopVideoTrack(ctx: AnimationApiContext): Track {
  const tracks = ctx.doc().tracks;
  const firstVideo = tracks.findIndex((t) => t.kind === 'video');
  const firstAudio = tracks.findIndex((t) => t.kind === 'audio');
  const index = firstVideo >= 0 ? firstVideo : firstAudio >= 0 ? firstAudio : tracks.length;
  const track: Track = { id: newId('track'), name: nextTrackName(tracks, 'video'), kind: 'video', autoName: true };
  ctx.run({ type: 'addTrack', track, index });
  return ctx.doc().tracks.find((t) => t.id === track.id)!;
}

function lengthFrames(ctx: AnimationApiContext, v: unknown): number {
  const frames = ctx.t(v, 'duration');
  const fps = ctx.doc().settings.fps;
  if (frames < 1) fail('duration must be at least one frame.');
  if (frames > Math.ceil(ANIMATION_LIMITS.maxSeconds * fps)) fail(`An animation can be at most ${ANIMATION_LIMITS.maxSeconds} seconds long.`);
  return frames;
}

export function animationHandlers(ctx: AnimationApiContext): [string, (...args: unknown[]) => unknown][] {
  const animated = (ref: unknown) => {
    const clip = ctx.clip(ref);
    const m = clip.mediaId ? ctx.doc().media.find((x) => x.id === clip.mediaId) : undefined;
    if (!m?.animation) fail(`Clip "${clip.id}" is not an animation. Use makeAnimation to make one.`);
    return { clip, media: m };
  };
  return [
    [
      'makeAnimation',
      async (raw) => {
        const o = opts(raw, 'makeAnimation options', MAKE_OPTIONS);
        if (o.start === undefined) fail('makeAnimation needs a start (timeline time).');
        if (o.duration === undefined) fail('makeAnimation needs a duration, like "6s".');
        const d = ctx.doc();
        const start = ctx.t(o.start, 'start');
        const frames = lengthFrames(ctx, o.duration);
        const recipe = checkedRecipe({
          id: newId('anim'),
          title: typeof o.title === 'string' ? o.title.trim() : '',
          code: o.code as string,
          width: (o.width as number | undefined) ?? Math.min(d.settings.width, ANIMATION_LIMITS.maxSize),
          height: (o.height as number | undefined) ?? Math.min(d.settings.height, ANIMATION_LIMITS.maxSize),
          fps: d.settings.fps,
          frames,
          transparent: o.transparent === undefined ? true : (o.transparent as boolean),
          props: o.props ?? {},
          assets: (o.assets as string[] | undefined) ?? [],
          by: ctx.author,
        });
        const media = await placeholderFor(ctx, recipe);
        ctx.markCreated(media.id);
        const track = o.track === undefined || o.track === 'new' ? newTopVideoTrack(ctx) : ctx.track(o.track);
        if (track.kind !== 'video') fail(`An animation goes on a video track; ${track.name} is a ${track.kind} track.`);
        const clipId = newId('clip');
        ctx.run({ type: 'addMedia', media });
        ctx.run({ type: 'addClip', clip: { id: clipId, trackId: track.id, mediaId: media.id, start, in: 0, out: frames } });
        ctx.renders.push(media.id);
        return ctx.clipOut(clipId);
      },
    ],
    [
      'editAnimation',
      async (ref, raw) => {
        const { clip, media } = animated(ref);
        const o = opts(raw, 'editAnimation change', EDIT_OPTIONS);
        if (!Object.keys(o).length) fail('editAnimation needs something to change: code, title, duration, props, assets, size or transparent.');
        const old = media.animation!.recipe;
        // Props are merged: send only the texts or numbers that change.
        const props = o.props === undefined ? old.props : isObj(o.props) ? { ...old.props, ...(o.props as Record<string, AnimationPropValue>) } : o.props;
        const recipe = checkedRecipe({
          ...old,
          ...(o.title !== undefined ? { title: typeof o.title === 'string' ? o.title.trim() : '' } : {}),
          ...(o.code !== undefined ? { code: o.code as string } : {}),
          ...(o.width !== undefined ? { width: o.width as number } : {}),
          ...(o.height !== undefined ? { height: o.height as number } : {}),
          ...(o.transparent !== undefined ? { transparent: o.transparent as boolean } : {}),
          ...(o.assets !== undefined ? { assets: o.assets as string[] } : {}),
          ...(o.duration !== undefined ? { frames: lengthFrames(ctx, o.duration), fps: ctx.doc().settings.fps } : {}),
          props,
          by: ctx.author,
        });
        const next = await placeholderFor(ctx, recipe);
        ctx.markCreated(next.id);
        ctx.run({ type: 'swapAnimation', fromMediaId: media.id, media: next });
        ctx.renders.push(next.id);
        return ctx.clipOut(clip.id);
      },
    ],
    ['getAnimation', (ref) => animationInfo(animated(ref).media, true, ctx.failures)],
    [
      'animationAssets',
      async () => {
        const host = ctx.host;
        if (!host?.animationAssets) fail('Animations render in the Cutroom app. Open this project in Cutroom, then ask again.');
        return host.animationAssets();
      },
    ],
  ];
}
