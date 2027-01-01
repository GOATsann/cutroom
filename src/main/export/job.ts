import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { exactFps, framesToSeconds, timelineDuration, type Clip, type Doc } from '../../core';
import type { ExportOptions, PreparingWhat, TextDrawingMessage } from '../../shared/export';
import { colorReading, type ColorReading } from '../../shared/colorMatrix';
import { colorTags } from '../colorTags';
import { makeReverseProxy } from '../reverseProxy';
import { logLine } from '../logLine';
import { buildExportPlan, reversedFrames, sparseFrames, type HdrPlan, type SdrPiece, type TextImage } from './plan';
import { filterGraphFlag, limiterHasLatency, type RenderTarget, type StepVideo } from './target';
import { SEGMENT_BYTES, TONEMAP_4K_SEGMENT_BYTES, TONEMAP_SEGMENT_BYTES, pieceSeconds } from './atOnce';
import { HdrCopyCache, type CopyRequest, copySpans, mergeSpans, shownShortSide, sizeAtShortSide, usedSourceRanges } from './hdrCopies';
import { ensureHdrExportLuts, hdrInfo, toneMapFor } from '../tonemap';
import { pickHdrEncoder, type HdrEncoder } from './hdrEncoder';
import { findAppleHelper, makeAppleExportCopy, makeAppleFramesCopy, type AppleHelper } from '../appleCopy';
import type { HdrTransfer } from '../../core/hdr';
import { duckEnvelopes, voiceMediaIds } from '../../core/audioKit';
import { enhancedCopy, speechOf } from '../audioKit';
import { loudnessGain, loudnessNote, measureLoudness, measureMix, withGain } from './loudness';
import type { AudioKitInputs } from './audioKitPlan';
import { prepareEffectRasters } from './effectRasters';
import { isHeifPath, stillCopyFor } from '../heif';
import { namedSoundStream } from '../soundStream';

export interface ExportJobInput {
  doc: Doc;
  options: ExportOptions;
  texts: readonly TextDrawingMessage[];
  /** Final file (absolute). The export writes a temporary file next to it and renames it when done. */
  outFile: string;
  /** Working folder for this job (deleted afterwards). */
  workDir: string;
  /** Stamp per media path (file identity), so reversed copies are redone when a file changes. */
  stamps: ReadonlyMap<string, string>;
  /** The encoder of an HDR export (tests and measurements); by default the one picked for this computer. */
  hdrEncoder?: HdrEncoder;
  /**
   * macOS: Apple's engine for the SDR copies of HDR clips in an SDR export (tests and measurements;
   * null: never). By default the helper the app found (none on other systems, or when it is not there).
   */
  apple?: AppleHelper | null;
  /** Where a line about the engine goes (the terminal by default). */
  log?: (line: string) => void;
  /**
   * macOS: the cache folder of the SDR copies of HDR clips (export/hdrCopies.ts), shared by every
   * export. Left out: the working folder, so the copies go with it.
   */
  hdrCopyDir?: string;
  /** Audio kit: where Enhance voice copies are kept (the preview's folder, so they are made once). */
  enhancedDir?: string;
  /** Remove background's made mattes by clip id (src/main/cutout/manager.ts forExport). */
  cutouts?: ReadonlyMap<string, { matte: string; from: number }>;
  /** Why a clip's cut-out is missing (its note says so): still being made, failed, stopped. */
  cutoutProblems?: ReadonlyMap<string, 'working' | 'failed' | 'stopped'>;
}

/**
 * The audio kit's inputs for an export: the voice detection of every voice track's files (the same
 * core speechSpans the preview gets) turned into ducking envelopes, and the Enhance voice copies (the
 * files the preview plays), made now when the preview has not made them yet.
 */
export async function audioKitInputs(doc: Doc, stamps: ReadonlyMap<string, string>, dir: string, signal: AbortSignal): Promise<AudioKitInputs & { notes: string[] }> {
  const speech = new Map<string, [number, number][]>();
  const notes: string[] = [];
  for (const id of voiceMediaIds(doc)) {
    const m = doc.media.find((x) => x.id === id);
    if (!m) continue;
    const spans = await speechOf(m.path, stamps.get(m.path) ?? '', signal);
    if (signal.aborted) throw new Error('Export canceled.');
    // Never silently: a voice file whose speech could not be read is named.
    if (spans) speech.set(id, spans);
    else notes.push(`Auto ducking could not read the speech in "${m.name}", so the music was not lowered under it.`);
  }
  const enhanced = new Map<string, string>();
  const want = new Set(doc.clips.filter((c) => c.audioKit?.enhance && c.mediaId).map((c) => c.mediaId!));
  for (const id of want) {
    const m = doc.media.find((x) => x.id === id);
    if (!m || m.kind === 'image' || !m.probe.hasAudio) continue;
    const copy = await enhancedCopy(m.path, stamps.get(m.path) ?? '', dir, signal);
    if (signal.aborted) throw new Error('Export canceled.');
    if (!copy) throw new Error(`Enhance voice could not process "${m.name}". Turn Enhance voice off for it, or try again.`);
    enhanced.set(id, copy);
  }
  return { envelopes: duckEnvelopes(doc, speech), enhanced, notes };
}

export type ExportPhase = 'planning' | 'preparing' | 'rendering';

export interface ExportJobEvents {
  /** While footage is prepared, done and total are seconds of footage, over all of it. */
  progress(phase: ExportPhase, done: number, total: number, what?: PreparingWhat): void;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A temporary file next to the final one, with a random name, created
 * exclusively (never an existing file or a link someone placed there).
 */
async function exclusiveTemp(outFile: string): Promise<string> {
  for (let i = 0; i < 5; i += 1) {
    const path = join(dirname(outFile), `.${basename(outFile)}.${randomBytes(6).toString('hex')}.part.mp4`);
    try {
      const fh = await open(path, 'wx', 0o600);
      await fh.close();
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error('Could not create a temporary file next to the export.');
}

/**
 * One export: write the text images, prepare full-quality reversed copies,
 * build the segmented ffmpeg plan from the core math, render it on the target
 * and move the finished file into place. Returns notes for the user (empty
 * when all went as asked).
 */
export async function runExport(input: ExportJobInput, target: RenderTarget, events: ExportJobEvents, signal: AbortSignal): Promise<string[]> {
  const { doc, options, outFile, workDir } = input;
  // Say so at once: writing text images, probing colour tags and planning segments take a moment on long projects.
  events.progress('planning', 0, 1);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  let partial: string | null = null;
  let copies: HdrCopyCache | null = null;
  try {
    partial = await exclusiveTemp(outFile);
    const texts: TextImage[] = [];
    for (const [i, t] of input.texts.entries()) {
      if (!PNG_SIGNATURE.every((b, k) => t.png[k] === b)) throw new Error('A text image is not a PNG.');
      const path = join(workDir, `text-${i}.png`);
      await writeFile(path, t.png);
      const { png: _png, ...rest } = t;
      texts.push({ ...rest, path });
    }

    // Reversed clips play full-quality reversed copies of their source range.
    const reversed = new Map<string, string>();
    const reversedAtSpeed = new Set<string>();
    const toReverse = doc.clips.filter((c) => c.reverse && !c.hold && c.mediaId);

    // On a Mac an SDR export reads HDR clips through Apple's engine, the one that made the preview's
    // copies (appleCopy.ts), so the export shows what the preview showed: a copy of the part of each
    // file the timeline uses, in the working folder (deleted with it). Without the helper, or when
    // a copy fails, libplacebo converts that file as on other systems, and a line says so.
    const apple = options.dynamicRange === 'sdr' ? (input.apple !== undefined ? input.apple : await findAppleHelper()) : null;
    if (apple) copies = new HdrCopyCache(input.hdrCopyDir ?? join(workDir, 'sdr'));
    const hdrMedia = doc.media.filter((m) => m.kind === 'video' && doc.clips.some((c) => c.mediaId === m.id));
    // Looked up before anything is made, so one meter covers all the footage to prepare. Only the
    // parts the timeline shows are converted, each kept for the next export (hdrCopies.ts): what a
    // kept copy holds is read from it; the rest is converted, close parts as one piece. A clip that
    // plays much faster than its footage has a copy of its own, of the frames it shows only.
    const conversions = new Map<string, { kept: SdrPiece[]; parts: { fromSec: number; toSec: number }[]; clips: { clip: Clip; request: CopyRequest & { only: { frames: number[]; fps: number } } }[] }>();
    const sdrClips = new Map<string, string>();
    let framesFolder = 0;
    for (const m of apple && copies ? hdrMedia : []) {
      if (signal.aborted) throw new Error('Export canceled.');
      const stamp = input.stamps.get(m.path) ?? '';
      const { fps } = doc.settings;
      const sparse = new Map(doc.clips.filter((c) => c.mediaId === m.id).map((c) => [c.id, sparseFrames(c)]));
      const spans = copySpans(usedSourceRanges({ clips: doc.clips.filter((c) => !sparse.get(c.id)) }, m.id), fps);
      if ((!spans.length && ![...sparse.values()].some(Boolean)) || !(await hdrInfo(m.path, stamp))) continue;
      const source = { path: m.path, stamp, engine: apple!.key };
      const clips: NonNullable<ReturnType<typeof conversions.get>>['clips'] = [];
      for (const clip of doc.clips) {
        const frames = sparse.get(clip.id);
        if (!frames) continue;
        const request = { source, shortSide: shownShortSide(doc, m, options), fromSec: clip.in / fps, toSec: clip.out / fps, only: { frames, fps } };
        const found = await copies!.find(request);
        if (found) sdrClips.set(clip.id, found.path);
        else clips.push({ clip, request });
      }
      const kept: SdrPiece[] = [];
      const missing: typeof spans = [];
      for (const span of spans) {
        const found = await copies!.find({ source, shortSide: shownShortSide(doc, m, options), ...span });
        if (!found) missing.push(span);
        else if (!kept.some((x) => x.path === found.path)) kept.push({ path: found.path, fromSec: found.fromSec, toSec: found.toSec });
      }
      conversions.set(m.id, { kept, parts: mergeSpans(missing), clips });
    }
    // (A sped-up reversed clip's copy is made from the frames it shows only.)
    const shown = new Map(toReverse.map((c) => [c.id, reversedFrames(c)]));
    const secondsOf = (c: Clip) => (shown.get(c.id)?.length ?? Math.max(0, c.out - c.in)) / doc.settings.fps;
    const sparseSeconds = (x: { request: { only: { frames: number[]; fps: number } } }) => x.request.only.frames.length / x.request.only.fps;
    const footage = toReverse.reduce((n, c) => n + secondsOf(c), 0) + [...conversions.values()].reduce((n, c) => n + c.parts.reduce((k, p) => k + p.toSec - p.fromSec, 0) + c.clips.reduce((k, x) => k + sparseSeconds(x), 0), 0);
    let prepared = 0;
    const preparing = (what: PreparingWhat, now = 0) => events.progress('preparing', Math.min(footage, prepared + now), footage, what);

    for (const clip of toReverse) {
      if (signal.aborted) throw new Error('Export canceled.');
      preparing('reversed');
      const m = doc.media.find((x) => x.id === clip.mediaId);
      if (!m || m.kind !== 'video') continue;
      const stamp = input.stamps.get(m.path) ?? '';
      // (An HDR file's copy is ten-bit and keeps its colour tags: the export converts it like the file itself.)
      const frames = shown.get(clip.id);
      const copy = await makeReverseProxy(
        { path: m.path, stamp, in: clip.in, out: clip.out, fps: doc.settings.fps, quality: 'master', ...(frames ? { frames } : {}), hdr: (await hdrInfo(m.path, stamp)) ? { encoder: input.hdrEncoder ?? (await pickHdrEncoder()) } : null },
        join(workDir, 'reversed'),
        3,
        signal,
        (share) => preparing('reversed', share * secondsOf(clip)),
      );
      prepared += secondsOf(clip);
      if (signal.aborted) throw new Error('Export canceled.');
      if (!copy) throw new Error('A reversed clip could not be prepared.');
      reversed.set(clip.id, copy);
      if (frames) reversedAtSpeed.add(clip.id);
    }

    // How each video's YUV is read (src/shared/colorMatrix.ts): its tags, else as the preview shows it on this system.
    const colorIn = new Map<string, ColorReading>();
    for (const m of doc.media) {
      if (m.kind !== 'video' || !doc.clips.some((c) => c.mediaId === m.id)) continue;
      const c = await colorTags(m.path);
      colorIn.set(m.id, colorReading(c ? { matrix: c.matrix, range: c.range, pixFmt: c.pixFmt, height: c.height } : {}));
    }
    for (const [clipId, copy] of reversed) {
      const c = await colorTags(copy);
      if (c) colorIn.set(`rev:${clipId}`, colorReading({ matrix: c.matrix, range: c.range, pixFmt: c.pixFmt, height: c.height }));
    }
    // HDR footage (as ffprobe reads the file now). An SDR export converts it to SDR with THE tone map
    // (tonemap.ts: the call the preview's copy was made with, at the file's own size and with full
    // colour resolution); an HDR export keeps it, and brings everything else up to it.
    const toneMaps = new Map<string, readonly string[]>();
    let toneMapGlobal: readonly string[] = [];
    const sdrPieces = new Map<string, SdrPiece[]>();
    /** The files read from copies by Apple's engine. */
    const converted = new Set<string>();
    const pictureSizes = new Map<string, { width: number; height: number }>();
    const sources = new Map<string, HdrTransfer>();
    const hdrNotes: string[] = [];
    const say = input.log ?? logLine;
    /** The most pixels of a file whose tone map runs in the segments' graphs (it decides how much memory a segment takes). */
    let toneMapped = 0;
    for (const m of hdrMedia) {
      if (signal.aborted) throw new Error('Export canceled.');
      const stamp = input.stamps.get(m.path) ?? '';
      const info = await hdrInfo(m.path, stamp);
      if (info) {
        sources.set(m.id, info.transfer);
        if (options.dynamicRange === 'sdr') {
          // The clip is read at the size the timeline shows it, when that is smaller than the file.
          const short = shownShortSide(doc, m, options);
          const width = m.probe.width ?? 1920;
          const height = m.probe.height ?? 1080;
          const conversion = conversions.get(m.id);
          if (apple && copies && conversion) {
            const source = { path: m.path, stamp, engine: apple.key };
            const pieces = conversion.kept;
            const keep = (p: SdrPiece) => void (pieces.some((x) => x.path === p.path) || pieces.push({ path: p.path, fromSec: p.fromSec, toSec: p.toSec }));
            let failed: string | null = null;
            for (const part of conversion.parts) {
              const seconds = part.toSec - part.fromSec;
              preparing('hdr');
              const got = await copies.get(
                { source, shortSide: short, fromSec: part.fromSec, toSec: part.toSec },
                (out) => makeAppleExportCopy({ helper: apple, path: m.path, out, fromSec: part.fromSec, toSec: part.toSec, marginSec: 0, width, height, ...(short ? { shortSide: short } : {}), progress: (share) => preparing('hdr', share * seconds), signal }),
                signal,
              );
              if (signal.aborted || got === 'stopped') throw new Error('Export canceled.');
              prepared += seconds;
              if ('failed' in got) {
                // (Its other parts are not converted either: the meter counts them as done.)
                prepared += conversion.parts.slice(conversion.parts.indexOf(part) + 1).reduce((n, p) => n + p.toSec - p.fromSec, 0) + conversion.clips.reduce((n, x) => n + sparseSeconds(x), 0);
                failed = got.failed;
                break;
              }
              keep(got);
            }
            // The clips with a copy of their own (only the frames they show).
            for (const [i, x] of conversion.clips.entries()) {
              if (failed) break;
              preparing('hdr');
              const { frames } = x.request.only;
              const got = await copies.get(
                x.request,
                (out) => makeAppleFramesCopy({ helper: apple, path: m.path, out, workDir: join(workDir, `frames-${(framesFolder += 1)}`), frames, fps: doc.settings.fps, width, height, ...(short ? { shortSide: short } : {}), progress: (share) => preparing('hdr', share * sparseSeconds(x)), signal }),
                signal,
              );
              if (signal.aborted || got === 'stopped') throw new Error('Export canceled.');
              if ('failed' in got) {
                prepared += conversion.clips.slice(i).reduce((n, y) => n + sparseSeconds(y), 0);
                failed = got.failed;
              } else {
                prepared += sparseSeconds(x);
                sdrClips.set(x.clip.id, got.path);
              }
            }
            // The copy's real size is read from the copy (never taken from the file's probe: Apple's
            // engine rounds a picture with non-square pixels its own way).
            const own = doc.clips.filter((x) => x.mediaId === m.id && sdrClips.has(x.id)).map((x) => x.id);
            const c = failed ? null : await colorTags(pieces[0]?.path ?? sdrClips.get(own[0])!);
            if (!failed && !c) failed = 'the copy could not be read back';
            if (c) {
              if (pieces.length) sdrPieces.set(m.id, pieces);
              converted.add(m.id);
              colorIn.set(`sdr:${m.id}`, colorReading({ matrix: c.matrix, range: c.range, pixFmt: c.pixFmt, height: c.height }));
              if (c.width !== m.probe.width || c.height !== m.probe.height) pictureSizes.set(`sdr:${m.id}`, { width: c.width, height: c.height });
            } else {
              // One engine for all of a file's clips.
              for (const id of own) sdrClips.delete(id);
              say(`[cutroom] SDR export: libplacebo converts "${m.name}" (Apple's engine could not: ${failed})`);
            }
          }
          // libplacebo: without a copy, and for reversed clips (their reversed copies are HDR).
          if (!converted.has(m.id) || doc.clips.some((c) => c.mediaId === m.id && c.reverse && !c.hold)) {
            const size = short ? sizeAtShortSide(width, height, short) : null;
            const toneMap = (await toneMapFor(m.path, stamp, { format: 'yuv444p', ...(size ? { size } : {}) }))!;
            toneMaps.set(m.id, toneMap.filters);
            toneMapGlobal = toneMap.global;
            if (size) pictureSizes.set(m.id, size);
            toneMapped = Math.max(toneMapped, width * height);
          }
        }
      }
      // Marked HDR when it was imported, but its colours could not be read now: said, never silent.
      else if (m.probe.hdr) hdrNotes.push(`"${m.name}" was imported as HDR, but Cutroom could not read its colours now, so it was exported as an SDR clip.`);
    }
    // HEIC / HEIF photos are read from their display copies (heif.ts), made now if the cache lost them.
    const stillCopies = new Map<string, string>();
    for (const m of doc.media) {
      if (m.kind !== 'image' || !isHeifPath(m.path) || !doc.clips.some((c) => c.mediaId === m.id)) continue;
      if (signal.aborted) throw new Error('Export canceled.');
      try {
        stillCopies.set(m.id, await stillCopyFor(m.path));
      } catch (e) {
        throw new Error(`"${m.name}" couldn't be prepared for the export. ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // The sound of each file is its first stream ffmpeg can decode (soundStream.ts): not always the first.
    // (Asked once per file: a look_at_footage sheet runs this for every frame.)
    const soundStreams = new Map<string, number>();
    for (const m of doc.media) {
      if (m.kind === 'image' || !m.probe.hasAudio || !doc.clips.some((c) => c.mediaId === m.id)) continue;
      if (signal.aborted) throw new Error('Export canceled.');
      const stream = await namedSoundStream(m.path, input.stamps.get(m.path));
      if (stream !== undefined) soundStreams.set(m.id, stream);
    }
    // Audio kit: ducking envelopes and Enhance voice copies (only when the project uses them).
    const kit = doc.tracks.some((t) => t.duck) || doc.clips.some((c) => c.audioKit?.enhance) ? await audioKitInputs(doc, input.stamps, input.enhancedDir ?? join(workDir, 'enhanced'), signal) : undefined;
    let hdr: HdrPlan | undefined;
    if (options.dynamicRange === 'hdr') hdr = { encoder: input.hdrEncoder ?? (await pickHdrEncoder()), sources, luts: await ensureHdrExportLuts(join(workDir, 'hdr')) };
    // Mask and border pictures (only for clips that have them).
    // (Drawn in a worker thread next to the main bundle: export/effectsWorker.ts.)
    const effects = await prepareEffectRasters(doc, workDir, { signal, progress: (done, total) => events.progress('preparing', done, total, 'effects'), workerPath: join(__dirname, 'effectsWorker.js') });
    // How many segments the target renders side by side: a short timeline is cut into that many pieces.
    const segmentBytes = toneMapped > 2560 * 1440 ? TONEMAP_4K_SEGMENT_BYTES : toneMapped ? TONEMAP_SEGMENT_BYTES : SEGMENT_BYTES;
    const video: StepVideo = { quality: options.quality, encoder: options.encoder ?? 'auto', segmentBytes };
    const atOnce = options.dynamicRange === 'sdr' && target.atOnce ? await target.atOnce(video) : 1;
    const maxSegmentFrames = atOnce > 1 ? Math.round(pieceSeconds(framesToSeconds(timelineDuration(doc), doc.settings.fps), atOnce, toneMaps.size > 0) * exactFps(doc.settings.fps)) : undefined;
    const plan = buildExportPlan(doc, options, { texts, reversed, reversedAtSpeed, toneMaps, toneMapGlobal, sdrPieces, sdrClips, pictureSizes, segmentBytes, ...(maxSegmentFrames ? { maxSegmentFrames } : {}), stillCopies, soundStreams, colorIn, hdr, workDir, graphFlag: await filterGraphFlag(), limiterLatency: await limiterHasLatency(), audioKit: kit, effects, ...(input.cutouts ? { cutouts: input.cutouts } : {}), ...(input.cutoutProblems ? { cutoutProblems: input.cutoutProblems } : {}) }, partial);
    for (const f of plan.files) await writeFile(f.path, f.content);
    events.progress('planning', 1, 1);
    events.progress('rendering', 0, plan.frames);
    const progress = { progress: (f: number) => events.progress('rendering', f, plan.frames) };
    const loudNotes: string[] = [...(kit?.notes ?? [])];
    if (!options.loudness) await target.render(plan.steps, plan.frames, progress, signal);
    else {
      // Normalize loudness (audio kit): the segments first; pass 1 measures their mix (float WAVs,
      // nothing encoded yet); pass 2 is one gain in the final step, before the limiter.
      const last = plan.steps[plan.steps.length - 1];
      await target.render(plan.steps.slice(0, -1), plan.frames, progress, signal);
      const before = target.measureMix ? await target.measureMix(join(workDir, 'audio.txt'), options.loudness, signal) : await measureMix(join(workDir, 'audio.txt'), options.loudness, signal);
      if (signal.aborted) throw new Error('Export canceled.');
      const g = before ? loudnessGain(before, options.loudness) : null;
      await target.render([g ? { ...last, args: withGain(last.args ?? [], g.gainDb) } : last], plan.frames, { progress: () => events.progress('rendering', plan.frames, plan.frames) }, signal);
      if (before && g) loudNotes.push(loudnessNote(before, await measureLoudness(partial, options.loudness, signal), g.limited));
      else loudNotes.push('There was no sound to normalize.');
    }
    await rename(partial, outFile);
    partial = null;
    return [...hdrNotes, ...plan.notes, ...loudNotes];
  } finally {
    await target.close?.().catch(() => undefined);
    await copies?.release();
    if (partial) await rm(partial, { force: true }).catch(() => undefined);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
