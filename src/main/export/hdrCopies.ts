import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { clipEnd, clipPlacement, clipPlacementAt, crossfadeLead, hasPictureEffects, placedPerFrame, sourceOffsetAt, type Clip, type Doc, type MediaItem } from '../../core';
import { exportFrameSize, type ExportOptions } from '../../shared/export';

/**
 * The converted copies of HDR footage that an SDR export reads (macOS: Apple's engine, src/main/appleCopy.ts).
 *
 * Making them was more than half of such an export, and every export made them again. Now:
 *
 * - only the parts of a file the timeline shows are converted (with a margin, on whole seconds, parts
 *   close to each other as one piece), not everything between the first and the last frame used;
 * - a piece is made at the size the timeline shows it, when that is smaller than the file (a 4K
 *   clip in a 1080 x 1920 timeline is read, converted and written at a quarter of the pixels);
 * - pieces are kept in a cache folder, so the next export of the same timeline, and the other
 *   timelines of the project that use the same footage, find them made.
 *
 * - a clip that plays much faster than its footage gets a copy of only the frames it shows
 *   (plan.ts sparseFrames), not of all the footage it runs over.
 *
 * A cache file's name holds hashes and numbers only: of the file's path, of its identity (size
 * and change time) with the engine's version, the short side, and the seconds it covers
 * (or a hash of the frames it holds). Nothing
 * in the folder says which file a copy came from, and nothing of it leaves the computer.
 */

/** Seconds kept before and after each part the timeline uses (the export opens its inputs up to a second early). */
export const PIECE_MARGIN_SEC = 2;
/** Parts closer together than this are one piece (their margins would nearly touch). */
export const PIECE_MERGE_GAP_SEC = 4;
/** Total size the kept pieces may take on disk (the preview's copies have the same limit). */
export const HDR_COPY_CACHE_BYTES = 8 * 1024 ** 3;
/** The short sides a copy is made at: the first that is at least what the timeline shows. */
export const COPY_SHORT_SIDES = [540, 720, 1080, 1440, 2160, 2880, 4320] as const;

/**
 * The parts of a file the timeline shows forwards, in source frames at the project rate, one per
 * clip (a crossfade into a clip shows frames from before its in point; a freeze frame shows one).
 * Reversed clips read their own reversed copies and are left out.
 */
export function usedSourceRanges(doc: Pick<Doc, 'clips'>, mediaId: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const c of doc.clips) {
    if (c.mediaId !== mediaId || (c.reverse && !c.hold)) continue;
    if (c.hold) {
      out.push({ from: c.in, to: c.in + 1 });
      continue;
    }
    const lead = crossfadeLead(c);
    const from = Math.max(0, Math.min(c.in, c.in + (lead ? sourceOffsetAt(c, -lead) : 0)));
    out.push({ from, to: Math.max(c.out, from + 1) });
  }
  return out;
}

/**
 * What each range needs of the file: the range with the margin on both sides, widened to whole
 * seconds (so a small trim still finds its piece made). In seconds of the file, sorted.
 */
export function copySpans(ranges: readonly { from: number; to: number }[], fps: number): { fromSec: number; toSec: number }[] {
  return ranges
    .filter((r) => r.to > r.from && fps > 0)
    .map((r) => ({ fromSec: Math.max(0, Math.floor(r.from / fps - PIECE_MARGIN_SEC)), toSec: Math.ceil(r.to / fps + PIECE_MARGIN_SEC) }))
    .sort((a, b) => a.fromSec - b.fromSec);
}

/**
 * The pieces to convert for these spans: a span is joined with the next when less than the merge
 * gap lies between them. An export asks for the spans no kept copy holds (job.ts), so a timeline
 * that shows a little more of a file than the last one converts only that part.
 */
export function mergeSpans(sorted: readonly { fromSec: number; toSec: number }[]): { fromSec: number; toSec: number }[] {
  const spans = [...sorted].sort((a, b) => a.fromSec - b.fromSec);
  const out: { fromSec: number; toSec: number }[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.fromSec - last.toSec < PIECE_MERGE_GAP_SEC) last.toSec = Math.max(last.toSec, s.toSec);
    else out.push({ ...s });
  }
  return out;
}

/** The pieces to convert when nothing is kept yet: every range's span, merged. */
export function copyPieces(ranges: readonly { from: number; to: number }[], fps: number): { fromSec: number; toSec: number }[] {
  return mergeSpans(copySpans(ranges, fps));
}

/**
 * Of these pieces, the one a clip that shows [fromSec, toSec) of the file reads: one that holds
 * all of it, with the most room around it (pieces of several exports may overlap). The start of
 * the file needs no room before it.
 */
export function pieceFor<T extends { fromSec: number; toSec: number }>(pieces: readonly T[], fromSec: number, toSec: number): T | undefined {
  const room = (p: T) => Math.min(p.fromSec === 0 ? Infinity : fromSec - p.fromSec, p.toSec - toSec);
  return pieces.filter((p) => p.fromSec <= fromSec && p.toSec >= toSec).sort((a, b) => room(b) - room(a))[0];
}

/**
 * The short side, in pixels, at which a video is read for this export, or null for its own size.
 * It is the largest any clip of it is ever shown in the exported frame (every frame of a keyframed
 * zoom or a transition effect counts), taken up to the next of COPY_SHORT_SIDES, so the picture is never scaled up from
 * a copy. Its own size when that is no smaller, and when a clip of it has a mask, a border, round
 * corners, a shadow, a chroma key or a removed background: those are drawn in the file's own pixels.
 */
export function shownShortSide(doc: Pick<Doc, 'clips' | 'tracks' | 'settings'>, m: MediaItem, options: Pick<ExportOptions, 'ratio' | 'resolution'>): number | null {
  const mw = m.probe.width;
  const mh = m.probe.height;
  if (!mw || !mh) return null;
  const short = Math.min(mw, mh);
  const { width: W, height: H } = doc.settings;
  const out = exportFrameSize(options.ratio, options.resolution, W, H);
  // The project's frame inside the exported one (plan.ts fits it, never stretches).
  const fit = Math.min(out.w / W, out.h / H);
  const video = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  let k = 0;
  for (const c of doc.clips) {
    if (c.mediaId !== m.id || !video.has(c.trackId)) continue;
    if (hasPictureEffects(c) || c.frameStyle || c.removeBg) return null;
    if (placedPerFrame(c)) {
      const end = clipEnd(c);
      for (let f = c.start - crossfadeLead(c); f < end; f += 1) {
        const p = clipPlacementAt(c, m, doc.settings, f);
        k = Math.max(k, p.w / p.crop.w, p.h / p.crop.h);
      }
    } else {
      const p = clipPlacement(c as Clip, m, doc.settings);
      k = Math.max(k, p.w / p.crop.w, p.h / p.crop.h);
    }
  }
  if (!(k > 0) || !Number.isFinite(k)) return null;
  const need = short * k * fit;
  const step = COPY_SHORT_SIDES.find((s) => s >= need - 0.5);
  return step !== undefined && step < short ? step : null;
}

/** A picture's size with its short side brought down to `shortSide` (even numbers, as the encoders need). */
export function sizeAtShortSide(width: number, height: number, shortSide: number): { width: number; height: number } {
  const s = Math.min(1, shortSide / Math.min(width, height));
  const even = (v: number) => Math.max(2, Math.round((v * s) / 2) * 2);
  return { width: even(width), height: even(height) };
}

// ------------------------------------------------------------------ the cache

export interface CopySource {
  /** The file's real path. */
  path: string;
  /** Its identity (size and change time): a changed file gets new copies. */
  stamp: string;
  /** The engine and its version (appleCopy.ts AppleHelper.key). */
  engine: string;
}

export interface CopyRequest {
  source: CopySource;
  /** The copy's short side in pixels, or null for the file's own size. */
  shortSide: number | null;
  fromSec: number;
  toSec: number;
  /** Only these source frames at `fps`, in this order (a clip's sparseFrames): such a copy serves the same frames only. */
  only?: { frames: readonly number[]; fps: number };
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 20);
const NAME = /^([0-9a-f]{20})-([0-9a-f]{20})-(full|\d+)-(\d+)-(\d+)\.mp4$/;
/** A copy of chosen frames: the hash of the frames in place of the seconds. */
const FRAMES_NAME = /^([0-9a-f]{20})-([0-9a-f]{20})-(?:full|\d+)-frames-[0-9a-f]{20}\.mp4$/;
const PART = /\.part\.mp4$/;

/** The parts of a cache file's name (the cache keys): hashes of the path and of the identity with the engine, the size, the seconds. */
export function copyName(r: CopyRequest): string {
  const what = r.only ? `frames-${hash(JSON.stringify([r.only.fps, r.only.frames]))}` : `${Math.round(r.fromSec)}-${Math.round(r.toSec)}`;
  return `${hash(r.source.path)}-${hash(`${r.source.stamp}|${r.source.engine}`)}-${r.shortSide ?? 'full'}-${what}.mp4`;
}

interface Entry {
  name: string;
  pathKey: string;
  identKey: string;
  size: string;
  fromSec: number;
  toSec: number;
}

function parse(name: string): Entry | null {
  const m = NAME.exec(name);
  return m ? { name, pathKey: m[1], identKey: m[2], size: m[3], fromSec: Number(m[4]), toSec: Number(m[5]) } : null;
}

/** Of these cache file names, one that holds all of what `r` asks for (the smallest such). */
export function coveringCopy(names: readonly string[], r: CopyRequest): string | null {
  if (r.only) return names.find((n) => n === copyName(r)) ?? null;
  const want = parse(copyName(r));
  if (!want) return null;
  const fits = names
    .map(parse)
    .filter((e): e is Entry => e !== null && e.pathKey === want.pathKey && e.identKey === want.identKey && e.size === want.size && e.fromSec <= want.fromSec && e.toSec >= want.toSec)
    .sort((a, b) => a.toSec - a.fromSec - (b.toSec - b.fromSec));
  return fits[0]?.name ?? null;
}

/** Of these cache file names, the copies of the same file made from an older state of it or by an older engine. */
export function staleCopies(names: readonly string[], source: CopySource): string[] {
  const want = parse(copyName({ source, shortSide: null, fromSec: 0, toSec: 1 }))!;
  return names.filter((n) => {
    const m = NAME.exec(n) ?? FRAMES_NAME.exec(n);
    return m !== null && m[1] === want.pathKey && m[2] !== want.identKey;
  });
}

/**
 * Which files go so that the rest fit in `maxBytes`: the ones used longest ago first, never one in
 * use now.
 */
export function copiesToRemove(files: readonly { name: string; bytes: number; usedMs: number }[], maxBytes: number, inUse: (name: string) => boolean): string[] {
  let total = files.reduce((s, f) => s + f.bytes, 0);
  const out: string[] = [];
  for (const f of [...files].sort((a, b) => a.usedMs - b.usedMs)) {
    if (total <= maxBytes) break;
    if (inUse(f.name)) continue;
    out.push(f.name);
    total -= f.bytes;
  }
  return out;
}

export type MakeCopy = (out: string) => Promise<'ok' | 'stopped' | { failed: string }>;

/** Copies in use by a running export (by full path, counted), and copies being made, across every export of this run of the app. */
const held = new Map<string, number>();
const making = new Map<string, Promise<'ok' | 'stopped' | { failed: string }>>();

/**
 * One export's view of the cache folder. Every copy it gets is held until `release()`, so no
 * other export's clean-up removes a file this one is reading. Two exports that want the same
 * piece wait for one conversion. A piece is written under a temporary name and renamed when it is
 * whole, so a file with a cache name is always complete.
 */
export class HdrCopyCache {
  private readonly mine: string[] = [];

  constructor(
    private readonly dir: string,
    private readonly maxBytes = HDR_COPY_CACHE_BYTES,
  ) {}

  private async names(): Promise<string[]> {
    return readdir(this.dir).catch(() => [] as string[]);
  }

  private hold(path: string): void {
    held.set(path, (held.get(path) ?? 0) + 1);
    this.mine.push(path);
  }

  /** A kept copy that holds all of a request (held from now on), or null. */
  async find(r: CopyRequest): Promise<{ path: string; fromSec: number; toSec: number; made: boolean } | null> {
    // Names that turned out not to be a readable file (a damaged folder): never looked at twice.
    const unusable = new Set<string>();
    for (;;) {
      const names = (await this.names()).filter((n) => !unusable.has(n));
      // Copies of an older state of this file are of no use to anyone now.
      for (const n of staleCopies(names, r.source)) if (!held.has(join(this.dir, n))) await rm(join(this.dir, n), { force: true }).catch(() => undefined);
      const found = coveringCopy(names, r);
      if (!found) return null;
      const path = join(this.dir, found);
      this.hold(path);
      // Still there (another export's clean-up may have removed it before it was held)?
      if ((await stat(path).catch(() => null))?.isFile()) {
        const now = new Date();
        await utimes(path, now, now).catch(() => undefined);
        const e = parse(found) ?? r;
        return { path, fromSec: e.fromSec, toSec: e.toSec, made: false };
      }
      this.drop(path);
      unusable.add(found);
    }
  }

  /**
   * The copy for a request: one already in the folder that holds it all, else made now by `make`
   * (which writes the file it is given). 'stopped' when this export was canceled meanwhile.
   */
  async get(r: CopyRequest, make: MakeCopy, signal?: AbortSignal): Promise<{ path: string; fromSec: number; toSec: number; made: boolean } | 'stopped' | { failed: string }> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (;;) {
      if (signal?.aborted) return 'stopped';
      const kept = await this.find(r);
      if (kept) return kept;
      const name = copyName(r);
      const path = join(this.dir, name);
      let job = making.get(path);
      const own = !job;
      if (!job) {
        job = (async () => {
          const part = join(this.dir, `${name}.${randomBytes(6).toString('hex')}.part.mp4`);
          try {
            const made = await make(part);
            if (made === 'ok') await rename(part, path);
            return made;
          } catch (e) {
            return { failed: e instanceof Error ? e.message : String(e) };
          } finally {
            await rm(part, { force: true }).catch(() => undefined);
            await rm(`${part}.pid`, { force: true }).catch(() => undefined);
          }
        })();
        making.set(path, job);
        void job.finally(() => making.delete(path));
      }
      const made = await job;
      // Another export's conversion that was stopped with that export says nothing about this one: again.
      if (made === 'stopped' && !own && !signal?.aborted) continue;
      if (made !== 'ok') return made;
      this.hold(path);
      // (Removed again by a clean-up between its making and this hold: made again.)
      if (!(await stat(path).catch(() => null))?.isFile()) {
        this.drop(path);
        continue;
      }
      return { path, fromSec: Math.round(r.fromSec), toSec: Math.round(r.toSec), made: own };
    }
  }

  private drop(path: string): void {
    const i = this.mine.indexOf(path);
    if (i >= 0) this.mine.splice(i, 1);
    const n = (held.get(path) ?? 1) - 1;
    if (n > 0) held.set(path, n);
    else held.delete(path);
  }

  /** The export ended: its copies may be removed again, and the folder is brought back under its limit. */
  async release(): Promise<void> {
    for (const p of [...this.mine]) this.drop(p);
    await trimCopies(this.dir, this.maxBytes);
  }
}

/** Remove the copies used longest ago until the folder fits, and temporary files no conversion owns. Never throws. */
export async function trimCopies(dir: string, maxBytes = HDR_COPY_CACHE_BYTES): Promise<void> {
  try {
    const files: { name: string; bytes: number; usedMs: number }[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const st = await stat(join(dir, name)).catch(() => null);
      if (!st?.isFile()) continue;
      if (NAME.test(name) || FRAMES_NAME.test(name)) files.push({ name, bytes: st.size, usedMs: st.mtimeMs });
      // A conversion that a crash left half written (one that is running touches its file all the time).
      else if (PART.test(name) && Date.now() - st.mtimeMs > 3600_000) await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
    for (const name of copiesToRemove(files, maxBytes, (n) => held.has(join(dir, n)))) await rm(join(dir, name), { force: true }).catch(() => undefined);
  } catch {
    // A cache that cannot be tidied now is tidied by the next export.
  }
}
