/**
 * The mask and border pictures an export reads: the core's effect pass (core/effects.ts
 * effectRasters) drawn at the footage's own size, as 8-bit grey PNGs, so the export multiplies in
 * exactly the numbers the preview's shader computes. A clip whose mask (or framed crop) is keyframed
 * gets one picture per frame it shows (an image sequence); any other clip one picture.
 */
import { existsSync } from 'node:fs';
import { link, mkdir, writeFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { clipEnd, crossfadeLead, effectRasters, effectShapeAt, effectsAnimated, hasPictureEffects, type Clip, type Doc } from '../../core';

export interface EffectRasterSet {
  /** The mask's alpha (grey PNG): a file, or an image-sequence pattern ("...%06d.png") when animated. */
  mask: string;
  /** How much of the border colour lies over the footage (grey PNG, same naming). */
  border?: string;
  /** Animated: file number 0 is this timeline frame (the clip's first frame shown), one file per frame after it. */
  animated: boolean;
  first: number;
  count: number;
  /** The pictures' size, and the footage's (the export scales them up when they are smaller). */
  raster: { w: number; h: number };
  footage: { w: number; h: number };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** An 8-bit greyscale PNG of w x h values (row by row). */
export function grayPng(w: number, h: number, data: Uint8Array): Buffer {
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * w, w).copy(raw, y * (w + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 3 })), chunk('IEND', new Uint8Array(0))]);
}

/**
 * Most mask pixels one export draws (the distinct pictures' pixels, all clips): about 3,800 pictures
 * at 1920x1080, a few minutes of work in the background.
 */
export const MAX_EFFECT_PIXELS = 8_000_000_000;

export const TOO_MANY_MASKS = 'Too many keyframed masks to export. Remove some mask keyframes.';

/** A plain copy of what the drawing needs (it crosses into a worker thread). */
type Work = Pick<Doc, 'settings' | 'media' | 'tracks' | 'clips'>;

/**
 * Draw and write every effect picture the export needs into `workDir`, by clip id: a mask picture
 * (and a border picture) per clip, or for a keyframed mask one file per frame the clip shows, where a
 * frame whose mask is the same as the frame before is a hard link to it (drawn once). `progress(done,
 * total)` counts frames; `stopped()` is asked between pictures. Pure Node: runs inline or in a worker.
 */
export async function writeEffectRasters(doc: Work, workDir: string, progress: (done: number, total: number) => void, stopped: () => boolean): Promise<[string, EffectRasterSet][]> {
  const out: [string, EffectRasterSet][] = [];
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const video = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  const todo: { clip: Doc['clips'][number]; m: Doc['media'][number]; first: number; count: number; animated: boolean }[] = [];
  for (const clip of doc.clips) {
    if (!video.has(clip.trackId) || !clip.mediaId || !hasPictureEffects(clip)) continue;
    const m = media.get(clip.mediaId);
    if (!m || m.kind === 'audio') continue;
    const first = clip.start - crossfadeLead(clip);
    const count = clipEnd(clip) - first;
    if (!(count > 0)) continue;
    if (!effectShapeAt(clip, m, doc.settings, clip.start)) continue; // a key only: no pictures
    todo.push({ clip, m, first, count, animated: effectsAnimated(clip) });
  }
  const total = todo.reduce((n, t) => n + (t.animated ? t.count : 1), 0);
  let done = 0;
  let pixels = 0;
  for (const { clip, m, first, count, animated } of todo) {
    const dir = join(workDir, `effects-${clip.id}`);
    await mkdir(dir, { recursive: true });
    const frames = animated ? count : 1;
    let border = false;
    let size = { w: 0, h: 0, W: 0, H: 0 };
    let lastKey = '';
    let lastName = '';
    for (let j = 0; j < frames; j += 1) {
      if (stopped()) throw new Error('Export canceled.');
      const sh = effectShapeAt(clip as Clip, m, doc.settings, first + j)!;
      const name = animated ? `${String(j).padStart(6, '0')}.png` : 'still.png';
      const key = JSON.stringify([sh.mask, sh.rect, sh.border]);
      if (key === lastKey) {
        // The same mask as the frame before: the same picture, not drawn again.
        await link(join(dir, `p${lastName}`), join(dir, `p${name}`));
        if (border) await link(join(dir, `b${lastName}`), join(dir, `b${name}`));
      } else {
        const r = effectRasters(sh);
        if ((pixels += r.w * r.h) > MAX_EFFECT_PIXELS) throw new Error(TOO_MANY_MASKS);
        size = { w: r.w, h: r.h, W: sh.W, H: sh.H };
        await writeFile(join(dir, `p${name}`), grayPng(r.w, r.h, r.mask));
        if (r.border) {
          border = true;
          await writeFile(join(dir, `b${name}`), grayPng(r.w, r.h, r.border));
        }
        lastKey = key;
        lastName = name;
      }
      done += 1;
      if (done % 8 === 0 || done === total) progress(done, total);
    }
    const pattern = (p: string) => join(dir, animated ? `${p}%06d.png` : `${p}still.png`);
    out.push([clip.id, { mask: pattern('p'), ...(border ? { border: pattern('b') } : {}), animated, first, count, raster: { w: size.w, h: size.h }, footage: { w: size.W, h: size.H } }]);
  }
  return out;
}

/**
 * Every effect picture the export needs, by clip id. With `workerPath` (the built effectsWorker.js)
 * the drawing runs in a worker thread, so the app stays responsive on 4K or long clips; without it
 * (tests, or a missing file) it runs here. `signal` stops it (a cancelled export).
 */
export async function prepareEffectRasters(
  doc: Doc,
  workDir: string,
  opts: { signal?: AbortSignal; progress?: (done: number, total: number) => void; workerPath?: string } = {},
): Promise<Map<string, EffectRasterSet>> {
  const work: Work = { settings: doc.settings, media: doc.media, tracks: doc.tracks, clips: doc.clips.filter((c) => hasPictureEffects(c)) };
  if (!work.clips.length) return new Map();
  const progress = opts.progress ?? (() => undefined);
  if (opts.workerPath && existsSync(opts.workerPath)) {
    const worker = new Worker(opts.workerPath, { workerData: { doc: work, workDir } });
    try {
      return await new Promise<Map<string, EffectRasterSet>>((resolve, reject) => {
        const stop = () => {
          void worker.terminate();
          reject(new Error('Export canceled.'));
        };
        if (opts.signal?.aborted) return stop();
        opts.signal?.addEventListener('abort', stop, { once: true });
        worker.on('message', (msg: { progress?: [number, number]; result?: [string, EffectRasterSet][]; error?: string }) => {
          if (msg.progress) progress(...msg.progress);
          if (msg.result) resolve(new Map(msg.result));
          if (msg.error) reject(new Error(msg.error));
        });
        worker.on('error', reject);
        worker.on('exit', (code) => code !== 0 && reject(new Error(`The mask pictures could not be drawn (code ${code}).`)));
      });
    } finally {
      void worker.terminate();
    }
  }
  return new Map(await writeEffectRasters(work, workDir, progress, () => Boolean(opts.signal?.aborted)));
}
