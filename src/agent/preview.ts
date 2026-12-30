import { chmod, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CommandError, Editor, clipEnd, crossfadeLead, looseNote, exportAnimations, framesToSeconds, renderStatusText, tidyTransitions, timelineDuration, viewOf, type Clip, type CommandBody, type Doc, type ProjectFile, type RenderStatus } from '../core';
import { timelineByRef } from '../api/timelineApi';
import type { DynamicRange, TextDrawingMessage } from '../shared/export';
import { runExport } from '../main/export/job';
import { LocalFfmpegTarget } from '../main/export/target';
import type { JobQueue } from '../main/jobQueue';
import { runFfmpeg } from './mediaOps';
import type { CutSoundSource } from './pacing';
import { FORMAT_WHITELIST } from '../main/ffprobe';
import { toneMapFor } from '../main/tonemap';

/** Longest range render_preview renders. */
export const MAX_PREVIEW_SECONDS = 20;
/** Frames render_preview can return as pictures. */
export const MAX_PREVIEW_FRAMES = 6;

export interface PreviewRequest {
  from: number;
  to: number;
  /** The timeline to render (an id or a name); left out: the one the person sees. */
  timeline?: string;
  /** Still frames to return as JPEG pictures (0 to 6). */
  frames: number;
  /** Render as the SDR export does (the default) or as the HDR export does. */
  dynamicRange?: DynamicRange;
}

export interface PreviewResult {
  /** The rendered MP4 (on this computer). */
  path: string;
  from: number;
  to: number;
  seconds: number;
  frames: { at: number; jpeg: Buffer }[];
  notes: string[];
}

export interface PreviewEnv {
  /** Folder that keeps the last few previews. */
  dir: string;
  queue: JobQueue;
  /** The real path of a media file the preview may read, or null when it may not. */
  resolveMedia(path: string): Promise<string | null>;
  /** Size-and-time stamp of a file (for reversed copies). */
  stamp(path: string): Promise<string>;
  /** Caption and title pictures for a document, when the host can draw text (the app can). */
  drawTexts?(doc: Doc): Promise<TextDrawingMessage[]>;
  /** Where an animation still rendering is (the app's render queue), by its placeholder media id. */
  animationStatus?(mediaId: string): RenderStatus | null;
  /** Remove background's made mattes by clip id (the app has them; media paths as in the document). */
  cutouts?(doc: Doc): ReadonlyMap<string, { matte: string; from: number }>;
  /** The sound either side of cuts (look_at_footage's cuts view); absent: no levels. */
  cutSound?: CutSoundSource;
  signal?: AbortSignal;
}

const AUTHOR = { kind: 'user' as const, name: 'Preview' };

/**
 * The timeline cut down to [from, to) and moved to start at 0: clips are
 * trimmed at the edges (ids kept, so text pictures still match) and the rest
 * dropped. Uses the same commands as the editor, on a scratch copy. `crossfades`: what that did to
 * crossfades at the start of the range (crossfadeNotes).
 */
export function sliceDoc(file: ProjectFile, from: number, to: number): { doc: Doc; notes: string[]; crossfades: string[] } {
  // Clips outside the range are left out of the copy directly, not with Delete: a delete closes empty
  // time on every track (the void rule), which would move the clips this slice keeps.
  const ed = new Editor(withoutClips(structuredClone(file), new Set(file.doc.clips.filter((c) => clipEnd(c) <= from || c.start >= to).map((c) => c.id))));
  const notes: string[] = [];
  const apply = (body: CommandBody) => ed.apply(body, { author: AUTHOR, baseVersion: ed.version });
  const dropped = new Set<string>();
  for (const c of [...ed.doc.clips]) {
    try {
      if (c.start < from) apply({ type: 'trimClip', clipId: c.id, edge: 'start', delta: from - c.start });
      const now = ed.doc.clips.find((x) => x.id === c.id)!;
      if (clipEnd(now) > to) apply({ type: 'trimClip', clipId: c.id, edge: 'end', delta: to - clipEnd(now) });
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      dropped.add(c.id);
      notes.push(`One clip could not be cut at the range edge and is left out of this preview (${e.message})`);
    }
  }
  const sliced = dropped.size ? new Editor(withoutClips(ed.toFile(), dropped)) : ed;
  const move = (body: CommandBody) => sliced.apply(body, { author: AUTHOR, baseVersion: sliced.version });
  // (Their own list: a range render says them; look_at_footage, which slices every frame, has its own sentence.)
  const crossfades = crossfadeNotes(file.doc.clips, sliced.doc.clips, from);
  if (from > 0 && sliced.doc.clips.length) move({ type: 'moveClips', moves: sliced.doc.clips.map((c) => ({ clipId: c.id, trackId: c.trackId, start: c.start - from })) });
  return { doc: sliced.doc, notes, crossfades };
}

/**
 * What a slice did to the crossfades into its clips (a crossfade is drawn in the frames before its
 * clip starts, over the clip before it, and goes or gets shorter when that clip is left out or cut:
 * tidyTransitions). Said, so nobody takes a missing crossfade in the pictures for a missing one in
 * the project. `kept`: the slice's clips, still at their project frames.
 */
function crossfadeNotes(all: readonly Clip[], kept: readonly Clip[], from: number): string[] {
  const was = new Map(all.map((c) => [c.id, c]));
  let ended = 0;
  let cut: { frames: number; whole: number } | null = null;
  for (const c of kept) {
    const o = was.get(c.id);
    const lead = o ? crossfadeLead(o) : 0;
    // (A clip that starts before the range has its crossfade before the range too.)
    if (!o || lead === 0 || o.start < from || crossfadeLead(c) === lead) continue;
    if (o.start === from) ended += 1;
    else if (!cut || o.start - lead < cut.whole) cut = { frames: o.start - from, whole: o.start - lead };
  }
  const notes: string[] = [];
  if (ended) notes.push(`${ended === 1 ? 'A crossfade ends' : `${ended} crossfades end`} exactly where this range starts, so ${ended === 1 ? 'it is' : 'they are'} not in these pictures: the first frame shows the clip after ${ended === 1 ? 'it' : 'them'}, as the project does at that frame. Start the range earlier to see ${ended === 1 ? 'the crossfade' : 'them'}`);
  if (cut) notes.push(`This range starts inside a crossfade, which is drawn shorter or not at all here: its first ${cut.frames} frame${cut.frames === 1 ? '' : 's'} do not look as they do in the project. Start the range at frame ${cut.whole} or earlier to see the crossfade as it is`);
  return notes;
}

/** One sentence per animation in the document that is not rendered yet (its placeholder is on a clip). */
export function pendingAnimations(doc: Doc, env: Pick<PreviewEnv, 'animationStatus'>): string[] {
  const used = new Set(doc.clips.map((c) => c.mediaId));
  return doc.media.filter((m) => m.animation?.placeholder && used.has(m.id)).map((m) => renderStatusText(m.animation!.recipe.title, env.animationStatus?.(m.id) ?? null));
}

/** A project file without some clips (and their comments, their links and the crossfades from them), for a scratch copy. */
function withoutClips(file: ProjectFile, ids: ReadonlySet<string>): ProjectFile {
  if (ids.size === 0) return file;
  const clips = file.doc.clips.filter((c) => !ids.has(c.id)).map((c) => {
    if (!c.linkedTo || !ids.has(c.linkedTo)) return c;
    const { linkedTo: _gone, ...rest } = c;
    return rest;
  });
  return {
    ...file,
    // A crossfade needs the clip before it. When that clip ends where the range starts it is left out,
    // and the crossfade (all of it before the range) goes with it, as after any edit: kept, it made the
    // copy a file that does not open ("a transition at its start that does not fit").
    doc: tidyTransitions({
      ...file.doc,
      clips,
      comments: file.doc.comments.flatMap((cm) => {
        // A range across clips keeps the end on a clip that stays.
        const n = looseNote(cm, (id) => ids.has(id), (id) => file.doc.clips.find((c) => c.id === id), true);
        return n ? [n] : [];
      }),
    }),
  };
}

/** The previews folder, made when it is not there, for this user only (it holds frames of the person's footage). */
export async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
}

/**
 * Every media file the document's clips use, as the real path of a file the host may read (written
 * into the document), with each file's stamp. Throws for a file that is missing or not trusted.
 */
export async function resolveUsedMedia(doc: Doc, env: Pick<PreviewEnv, 'resolveMedia' | 'stamp'>): Promise<Map<string, string>> {
  const stamps = new Map<string, string>();
  const used = new Set(doc.clips.map((c) => c.mediaId).filter(Boolean));
  for (const m of doc.media) {
    if (!used.has(m.id)) continue;
    const real = await env.resolveMedia(m.path);
    if (!real) throw new CommandError(`"${m.name}" is missing or not trusted, so it cannot be rendered. Open the project in Cutroom and trust or relink it.`);
    m.path = real;
    stamps.set(real, await env.stamp(real).catch(() => ''));
  }
  return stamps;
}

/** Keep the newest few previews; remove the rest. */
async function prune(dir: string, keep: number): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith('preview-'));
  const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })));
  withTime.sort((a, b) => b.t - a.t);
  for (const { n } of withTime.slice(keep)) await rm(join(dir, n), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * A sliced document made ready for the export path (render_preview, and look_at_footage's timeline
 * frames): animations still rendering are named and left out, every media path becomes the real path
 * of a file the host may read, and the captions and titles are drawn. Adds to `notes`; throws when
 * nothing is left to render or a file may not be read.
 */
export async function readyForExport(doc: Doc, notes: string[], env: PreviewEnv): Promise<{ stamps: Map<string, string>; texts: TextDrawingMessage[]; cutouts: ReadonlyMap<string, { matte: string; from: number }> | undefined }> {
  // Animations still rendering (or failed) in the range: said by name, with how far they are, never as
  // an empty timeline (an agent that just made one would otherwise retry previews in a loop).
  const pending = pendingAnimations(doc, env);
  // Animations: their ProRes copies, as the export reads them; ones still rendering are left out.
  const animNotes = exportAnimations(doc);
  if (pending.length) notes.push(`${pending.join('. ')}. ${pending.length === 1 ? 'It is' : 'They are'} left out of this preview; wait_for_animation waits for a render to land.`);
  else notes.push(...animNotes);
  if (doc.clips.length === 0) {
    if (pending.length) throw new CommandError(`${pending.join('. ')}. ${pending.length === 1 ? 'It is' : 'They are'} the only thing in that range: preview it when it is done (wait_for_animation waits for it; get_animation shows its progress).`);
    throw new CommandError('Nothing is on the timeline in that range.');
  }
  // Remove background: the mattes the app made (looked up before the paths become real ones).
  const cutouts = env.cutouts?.(doc);
  // Only media the host may read; the export reads real paths.
  const stamps = await resolveUsedMedia(doc, env);
  let texts: TextDrawingMessage[] = [];
  const hasText = doc.clips.some((c) => !c.mediaId && c.text?.trim());
  if (hasText) {
    if (env.drawTexts) texts = await env.drawTexts(doc);
    else notes.push('Captions and titles are not drawn in this preview (Cutroom draws text in its window; open the project in the app to see them).');
  }
  return { stamps, texts, cutouts };
}

/**
 * Render a short range through the export path (queued with the other ffmpeg
 * work, with a timeout) and pull a few frames as JPEG pictures.
 */
export async function renderPreview(project: ProjectFile, req: PreviewRequest, env: PreviewEnv): Promise<PreviewResult> {
  const file = req.timeline ? { ...project, doc: viewOf(project.doc, timelineByRef(project.doc, req.timeline).id) } : project;
  const fps = file.doc.settings.fps;
  const total = timelineDuration(file.doc);
  if (total <= 0) throw new CommandError('The timeline is empty: there is nothing to render.');
  const from = Math.max(0, Math.min(req.from, total - 1));
  const to = Math.min(total, req.to);
  if (!(to > from)) throw new CommandError('The range must end after it starts (and start inside the timeline).');
  if (framesToSeconds(to - from, fps) > MAX_PREVIEW_SECONDS) throw new CommandError(`A preview is at most ${MAX_PREVIEW_SECONDS} seconds. Render a shorter range.`);
  const frameCount = Math.max(0, Math.min(MAX_PREVIEW_FRAMES, Math.round(req.frames)));
  const { doc, notes, crossfades } = sliceDoc(file, from, to);
  notes.push(...crossfades);
  const { stamps, texts, cutouts } = await readyForExport(doc, notes, env);
  await privateDir(env.dir);
  await prune(env.dir, 8);
  const id = `preview-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const outFile = join(env.dir, `${id}.mp4`);
  const workDir = join(env.dir, `${id}.work`);
  const seconds = framesToSeconds(to - from, fps);
  const dynamicRange = req.dynamicRange === 'hdr' ? 'hdr' : 'sdr';
  const target = new LocalFfmpegTarget({ timeoutMs: 120_000 + seconds * 20_000, stallMs: 60_000 });
  const job = env.queue.add(
    (signal) =>
      runExport(
        { doc, options: { ratio: 'project', resolution: 'project', fps: Math.min(60, Math.round(fps)), quality: 'small', dynamicRange, captions: 'video' }, texts, outFile, workDir, stamps, ...(cutouts ? { cutouts } : {}) },
        target,
        { progress: () => undefined },
        signal,
      ),
    null,
  );
  const onAbort = () => job.cancel();
  env.signal?.addEventListener('abort', onAbort);
  // Canceled while the parts before this were awaited: the event has passed and never comes again.
  if (env.signal?.aborted) onAbort();
  let exportNotes: string[] | null;
  try {
    exportNotes = await job.promise;
  } finally {
    env.signal?.removeEventListener('abort', onAbort);
  }
  if (exportNotes === null) throw new CommandError('The preview was canceled.');
  notes.push(...exportNotes);
  const frames: PreviewResult['frames'] = [];
  // The pictures are small SDR stills: frames of an HDR render are converted like filmstrips are.
  const toSdr = dynamicRange === 'hdr' && frameCount > 0 ? await toneMapFor(outFile, '').catch(() => null) : null;
  if (dynamicRange === 'hdr') notes.push('Rendered in HDR (HEVC, HLG). The pictures returned here are converted to SDR so they can be looked at.');
  for (let i = 0; i < frameCount; i += 1) {
    // Evenly spread, each in the middle of its share of the range.
    const at = Math.min(to - from - 1, Math.floor(((i + 0.5) * (to - from)) / frameCount));
    const jpg = join(env.dir, `${id}-${i}.jpg`);
    const err = await runFfmpeg(
      ['-v', 'error', '-nostdin', '-y', ...(toSdr?.global ?? []), '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-ss', framesToSeconds(at, fps).toFixed(4), '-i', `file:${outFile}`, '-frames:v', '1', '-vf', [...(toSdr?.filters ?? []), "scale='min(480,iw)':-2"].join(','), '-q:v', '5', '-f', 'image2', '-update', '1', `file:${jpg}`],
      30_000,
      env.signal,
    );
    if (err) {
      notes.push(`Frame ${i + 1} could not be read (${err}).`);
      continue;
    }
    frames.push({ at: from + at, jpeg: await readFile(jpg) });
    await rm(jpg, { force: true }).catch(() => undefined);
  }
  return { path: outFile, from, to, seconds, frames, notes };
}
