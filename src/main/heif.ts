import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, extname, isAbsolute, join } from 'node:path';
import type { ProbeResult } from '../shared/api';
import { findTool, probeFile, toolOverrideIsAllowed } from './ffprobe';
import { spawnTool } from './guardedSpawn';
import { logLine } from './logLine';
import { fileStamp } from './mediaAccess';
import { pruneProxies } from './reverseProxy';
import { pickToneMapPath, toneMapOn } from './tonemap';

/**
 * HEIC / HEIF photos (iPhone photos, and Canon's .hif). Chromium, the preview's engine, can't draw
 * them, so each one gets a display copy on import: a full-size, high-quality sRGB JPEG with the
 * orientation applied, in Cutroom's cache (`<userData>/stills`), named by the file's path and
 * stamp (size and modified time). The project keeps the original; everything that reads the
 * picture (the preview through the media protocol, filmstrips, Home's and templates' pictures,
 * Remove background, the agent's media operations and the export) reads the copy instead
 * (`readablePath`). The copy is made again whenever it is missing (cache cleared, another computer).
 *
 * The file's own boxes are read here (`readHeifInfo`): the primary image, its size, its
 * orientation (irot / imir; the EXIF orientation only when the file has neither, as libheif and
 * ffmpeg also ignore it then), its colour (an nclx box or an ICC profile: Display P3 or sRGB) and
 * whether it carries an HDR gain map. Three engines make the copy, first that works wins:
 *
 * - `sips` (macOS, always there): Apple's own decoder and ColorSync convert to sRGB; ffmpeg then
 *   applies the orientation and writes the JPEG.
 * - `ffmpeg` (Cutroom's own, 7.1 or later reads iPhone grid images): decodes the primary image
 *   (a tile grid is put together by ffmpeg) with its irot / imir applied, then zimg converts
 *   Display P3 (or whatever the nclx box says) to sRGB. A PQ or HLG photo goes through THE tone
 *   map (tonemap.ts), the same SDR rule as HDR video.
 * - `libheif` (`heif-dec`, or the older `heif-convert`, when installed): decodes to PNG with the
 *   orientation applied; ffmpeg converts the colour as above.
 *
 * Order: macOS sips, ffmpeg, libheif; elsewhere ffmpeg, libheif. A PQ / HLG photo tries ffmpeg
 * first (the tone map). Every copy is checked: its size must be the photo's (turned when the
 * orientation turns it), or the next engine is tried.
 *
 * HDR gain maps (iPhone 12 and later, ISO 21496-1): the copy is the SDR base image, which is what
 * Photos shows on an SDR screen. The gain map is not applied (Cutroom's preview and an SDR export
 * are SDR).
 */

export const HEIF_EXTENSIONS = ['heic', 'heif', 'hif'] as const;
/** Part of every copy's name: a change of the recipe makes new copies. */
export const HEIF_COPY_VERSION = 1;
const COPY_NAME = /^still-[0-9a-f]{32}\.jpg$/;
/** The stills folder's size cap (copies are made again when needed). */
export const STILL_CACHE_BYTES = 4 * 1024 ** 3;
const SRGB_PROFILE = '/System/Library/ColorSync/Profiles/sRGB Profile.icc';
const MOV_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2';

export function isHeifPath(path: string): boolean {
  return (HEIF_EXTENSIONS as readonly string[]).includes(extname(path).slice(1).toLowerCase());
}

export class HeifError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HeifError';
  }
}

// ------------------------------------------------------------------ reading the file's boxes

export interface NclxColour {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
}

export type IccSpace = 'srgb' | 'p3' | 'other';

/** One transform of the primary image, in the order the file lists them. */
export type HeifTransform = { rotate: number } | { mirror: 0 | 1 };

export interface HeifInfo {
  primary: number;
  /** The primary item's type: 'hvc1' (one picture), 'grid' (tiles, every iPhone photo), 'av01', ... */
  primaryType: string;
  /** The primary image's size as stored (before the orientation). */
  width?: number;
  height?: number;
  transforms: HeifTransform[];
  /** The EXIF orientation (1-8), when the file has an Exif item that says one. */
  exifOrientation?: number;
  nclx?: NclxColour;
  icc?: IccSpace;
  /** An HDR gain map (Apple's auxiliary image or an ISO 21496-1 'tmap' item). */
  gainMap: boolean;
  /** A clean aperture crop ('clap'): engines may crop, so the size check is relaxed. */
  clap: boolean;
}

interface BoxRef {
  type: string;
  /** Offset of the box's content (after its header). */
  body: number;
  /** Offset just after the box. */
  end: number;
}

function* boxesIn(buf: Buffer, from: number, to: number): Generator<BoxRef> {
  let p = from;
  while (p + 8 <= to) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let head = 8;
    if (size === 1) {
      if (p + 16 > to) return;
      size = Number(buf.readBigUInt64BE(p + 8));
      head = 16;
    } else if (size === 0) size = to - p;
    if (size < head || p + size > to) return;
    yield { type, body: p + head, end: p + size };
    p += size;
  }
}

function child(buf: Buffer, parent: { body: number; end: number }, type: string, skip = 0): BoxRef | undefined {
  for (const b of boxesIn(buf, parent.body + skip, parent.end)) if (b.type === type) return b;
  return undefined;
}

/** Reference primaries (D50 XYZ of the red, green and blue colorants) of the ICC profiles we know. */
const ICC_REFERENCES: { space: Exclude<IccSpace, 'other'>; xyz: number[] }[] = [
  { space: 'srgb', xyz: [0.4361, 0.2225, 0.0139, 0.3851, 0.7169, 0.0971, 0.1431, 0.0606, 0.7141] },
  { space: 'p3', xyz: [0.5151, 0.2412, -0.0011, 0.2919, 0.6922, 0.0419, 0.1571, 0.0666, 0.7841] },
];

/** Which RGB space an ICC profile describes, from its colorants (the profile's name is not trusted). */
export function iccSpace(icc: Buffer): IccSpace {
  try {
    if (icc.length < 132 || icc.toString('latin1', 16, 20) !== 'RGB ') return 'other';
    const count = icc.readUInt32BE(128);
    const tags = new Map<string, number>();
    for (let i = 0; i < Math.min(count, 200); i += 1) {
      const at = 132 + i * 12;
      if (at + 12 > icc.length) break;
      tags.set(icc.toString('latin1', at, at + 4), icc.readUInt32BE(at + 4));
    }
    const xyz: number[] = [];
    for (const t of ['rXYZ', 'gXYZ', 'bXYZ']) {
      const off = tags.get(t);
      if (off === undefined || off + 20 > icc.length || icc.toString('latin1', off, off + 4) !== 'XYZ ') return 'other';
      for (let k = 0; k < 3; k += 1) xyz.push(icc.readInt32BE(off + 8 + k * 4) / 65536);
    }
    for (const r of ICC_REFERENCES) if (r.xyz.every((v, i) => Math.abs(v - xyz[i]) < 0.01)) return r.space;
    return 'other';
  } catch {
    return 'other';
  }
}

/** The EXIF orientation from an Exif item's payload (4-byte offset to the TIFF header, then TIFF), or undefined. */
export function exifOrientation(payload: Buffer): number | undefined {
  try {
    const t = 4 + payload.readUInt32BE(0);
    const order = payload.toString('latin1', t, t + 2);
    if (order !== 'II' && order !== 'MM') return undefined;
    const le = order === 'II';
    const u16 = (o: number) => (le ? payload.readUInt16LE(o) : payload.readUInt16BE(o));
    const u32 = (o: number) => (le ? payload.readUInt32LE(o) : payload.readUInt32BE(o));
    const ifd = t + u32(t + 4);
    const n = u16(ifd);
    for (let i = 0; i < Math.min(n, 500); i += 1) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : undefined;
      }
    }
  } catch {
    // Not a readable Exif block.
  }
  return undefined;
}

interface ItemLocation {
  construction: number;
  extents: { offset: number; length: number }[];
}

/**
 * The boxes of a HEIF file's 'meta' (its content after the FullBox header) and, for the Exif item,
 * a reader of its bytes. Null when there is no primary image.
 */
export async function parseHeifMeta(meta: Buffer, readAt: (offset: number, length: number) => Promise<Buffer>): Promise<HeifInfo | null> {
  const all = { body: 0, end: meta.length };
  const pitm = child(meta, all, 'pitm');
  if (!pitm) return null;
  const primary = meta[pitm.body] === 0 ? meta.readUInt16BE(pitm.body + 4) : meta.readUInt32BE(pitm.body + 4);
  // Item types.
  const types = new Map<number, string>();
  const iinf = child(meta, all, 'iinf');
  if (iinf) {
    const skip = meta[iinf.body] === 0 ? 6 : 8;
    for (const infe of boxesIn(meta, iinf.body + skip, iinf.end)) {
      if (infe.type !== 'infe') continue;
      const v = meta[infe.body];
      if (v < 2) continue;
      const id = v === 2 ? meta.readUInt16BE(infe.body + 4) : meta.readUInt32BE(infe.body + 4);
      const at = infe.body + 4 + (v === 2 ? 2 : 4) + 2;
      types.set(id, meta.toString('latin1', at, at + 4));
    }
  }
  // Properties and which item has which, in order.
  const props: BoxRef[] = [];
  const assoc = new Map<number, number[]>();
  const iprp = child(meta, all, 'iprp');
  const ipco = iprp && child(meta, iprp, 'ipco');
  const ipma = iprp && child(meta, iprp, 'ipma');
  if (ipco) for (const b of boxesIn(meta, ipco.body, ipco.end)) props.push(b);
  if (ipma) {
    const v = meta[ipma.body];
    const wide = (meta.readUInt32BE(ipma.body) & 1) === 1;
    let p = ipma.body + 4;
    const count = meta.readUInt32BE(p);
    p += 4;
    for (let i = 0; i < count && p < ipma.end; i += 1) {
      const id = v < 1 ? meta.readUInt16BE(p) : meta.readUInt32BE(p);
      p += v < 1 ? 2 : 4;
      const n = meta[p];
      p += 1;
      const list: number[] = [];
      for (let k = 0; k < n; k += 1) {
        list.push(wide ? meta.readUInt16BE(p) & 0x7fff : meta[p] & 0x7f);
        p += wide ? 2 : 1;
      }
      assoc.set(id, list);
    }
  }
  const propsOf = (id: number) => (assoc.get(id) ?? []).filter((i) => i > 0 && i <= props.length).map((i) => props[i - 1]);
  const info: HeifInfo = { primary, primaryType: types.get(primary) ?? '', transforms: [], gainMap: false, clap: false };
  for (const b of propsOf(primary)) {
    if (b.type === 'ispe') {
      info.width = meta.readUInt32BE(b.body + 4);
      info.height = meta.readUInt32BE(b.body + 8);
    } else if (b.type === 'irot') info.transforms.push({ rotate: meta[b.body] & 3 });
    else if (b.type === 'imir') info.transforms.push({ mirror: (meta[b.body] & 1) as 0 | 1 });
    else if (b.type === 'clap') info.clap = true;
    else if (b.type === 'colr') {
      const kind = meta.toString('latin1', b.body, b.body + 4);
      if (kind === 'nclx' && b.body + 11 <= b.end) {
        info.nclx = { primaries: meta.readUInt16BE(b.body + 4), transfer: meta.readUInt16BE(b.body + 6), matrix: meta.readUInt16BE(b.body + 8), fullRange: (meta[b.body + 10] & 0x80) !== 0 };
      } else if (kind === 'prof' || kind === 'rICC') info.icc = iccSpace(meta.subarray(b.body + 4, b.end));
    }
  }
  // An HDR gain map: Apple's (an auxiliary image of that type) or ISO 21496-1's 'tmap' item.
  for (const [id, type] of types) {
    if (type === 'tmap') info.gainMap = true;
    for (const b of propsOf(id)) if (b.type === 'auxC' && /hdrgainmap/i.test(meta.toString('latin1', b.body + 4, b.end))) info.gainMap = true;
  }
  // The EXIF orientation: read only when the picture has no transform of its own.
  const exifId = [...types].find(([, t]) => t === 'Exif')?.[0];
  if (exifId !== undefined && info.transforms.length === 0) {
    const loc = itemLocations(meta, all).get(exifId);
    if (loc && loc.extents.length) {
      const total = loc.extents.reduce((s, e) => s + e.length, 0);
      if (total > 0 && total <= 1024 * 1024) {
        let bytes: Buffer;
        if (loc.construction === 1) {
          const idat = child(meta, all, 'idat');
          bytes = idat ? Buffer.concat(loc.extents.map((e) => meta.subarray(idat.body + e.offset, idat.body + e.offset + e.length))) : Buffer.alloc(0);
        } else bytes = Buffer.concat(await Promise.all(loc.extents.map((e) => readAt(e.offset, e.length))));
        const o = exifOrientation(bytes);
        if (o) info.exifOrientation = o;
      }
    }
  }
  return info;
}

function itemLocations(meta: Buffer, all: { body: number; end: number }): Map<number, ItemLocation> {
  const out = new Map<number, ItemLocation>();
  const iloc = child(meta, all, 'iloc');
  if (!iloc) return out;
  try {
    const v = meta[iloc.body];
    let p = iloc.body + 4;
    const sizes = meta.readUInt16BE(p);
    p += 2;
    const offSize = sizes >> 12;
    const lenSize = (sizes >> 8) & 15;
    const baseSize = (sizes >> 4) & 15;
    const idxSize = v === 1 || v === 2 ? sizes & 15 : 0;
    const read = (n: number) => {
      let value = 0;
      for (let k = 0; k < n; k += 1) value = value * 256 + meta[p + k];
      p += n;
      return value;
    };
    const count = v < 2 ? read(2) : read(4);
    for (let i = 0; i < count && p < iloc.end; i += 1) {
      const id = v < 2 ? read(2) : read(4);
      const construction = v === 1 || v === 2 ? read(2) & 15 : 0;
      read(2); // data reference index
      const base = read(baseSize);
      const n = read(2);
      const extents: { offset: number; length: number }[] = [];
      for (let k = 0; k < n; k += 1) {
        if (idxSize) read(idxSize);
        const offset = read(offSize);
        const length = read(lenSize);
        extents.push({ offset: base + offset, length });
      }
      out.set(id, { construction, extents });
    }
  } catch {
    // A short or odd iloc: no locations.
  }
  return out;
}

/** Read a HEIF file's top-level boxes and its 'meta'. Null when it is not a HEIF file Cutroom understands. */
export async function readHeifInfo(path: string): Promise<HeifInfo | null> {
  const fh = await open(path, 'r');
  try {
    const size = (await fh.stat()).size;
    const readAt = async (offset: number, length: number) => {
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
      if (buf.length) await fh.read(buf, 0, buf.length, offset);
      return buf;
    };
    let p = 0;
    for (let i = 0; i < 64 && p + 8 <= size; i += 1) {
      const head = await readAt(p, 16);
      let boxSize = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      let headLen = 8;
      if (boxSize === 1) {
        boxSize = Number(head.readBigUInt64BE(8));
        headLen = 16;
      } else if (boxSize === 0) boxSize = size - p;
      if (boxSize < headLen) return null;
      if (type === 'meta') {
        if (boxSize > 32 * 1024 * 1024) return null;
        const body = await readAt(p + headLen + 4, boxSize - headLen - 4);
        return await parseHeifMeta(body, readAt);
      }
      p += boxSize;
    }
    return null;
  } finally {
    await fh.close();
  }
}

// ------------------------------------------------------------------ orientation

type Mat = readonly [number, number, number, number];
/** EXIF orientation n as a matrix from stored to shown coordinates (x right, y down, centred). */
const EXIF_MATRIX: Record<number, Mat> = {
  1: [1, 0, 0, 1],
  2: [-1, 0, 0, 1],
  3: [-1, 0, 0, -1],
  4: [1, 0, 0, -1],
  5: [0, 1, 1, 0],
  6: [0, -1, 1, 0],
  7: [0, -1, -1, 0],
  8: [0, 1, -1, 0],
};

function mul(a: Mat, b: Mat): Mat {
  return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3]];
}

/**
 * The EXIF orientation (1-8) that a list of HEIF transforms makes, applied in order: irot turns
 * anticlockwise by 90 degrees per step; imir axis 0 flips top to bottom, axis 1 left to right (as
 * Apple writes them and ffmpeg and libheif read them; measured on the fixtures).
 */
export function orientationOf(transforms: readonly HeifTransform[]): number {
  let m: Mat = EXIF_MATRIX[1];
  for (const t of transforms) {
    if ('rotate' in t) for (let k = 0; k < (t.rotate & 3); k += 1) m = mul(EXIF_MATRIX[8], m);
    else m = mul(t.mirror === 0 ? EXIF_MATRIX[4] : EXIF_MATRIX[2], m);
  }
  for (const [n, e] of Object.entries(EXIF_MATRIX)) if (e.every((v, i) => v === m[i])) return Number(n);
  return 1;
}

/** The photo's orientation as shown: its own transforms, else its EXIF orientation, else upright. */
export function shownOrientation(info: Pick<HeifInfo, 'transforms' | 'exifOrientation'>): number {
  return info.transforms.length ? orientationOf(info.transforms) : (info.exifOrientation ?? 1);
}

/** ffmpeg filters that turn a stored picture into the one shown for an EXIF orientation. */
export function orientationFilters(orientation: number): string[] {
  switch (orientation) {
    case 2: return ['hflip'];
    case 3: return ['hflip', 'vflip'];
    case 4: return ['vflip'];
    case 5: return ['transpose=cclock_flip'];
    case 6: return ['transpose=clock'];
    case 7: return ['transpose=clock_flip'];
    case 8: return ['transpose=cclock'];
    default: return [];
  }
}

export function turnsSideways(orientation: number): boolean {
  return orientation >= 5 && orientation <= 8;
}

// ------------------------------------------------------------------ colour

/** zimg's names for the nclx code points Cutroom converts from (others are read as BT.709 / sRGB). */
const ZIMG_PRIMARIES: Record<number, string> = { 1: '709', 4: '470m', 5: '470bg', 6: '170m', 7: '240m', 8: 'film', 9: '2020', 11: 'smpte431', 12: 'smpte432' };
const ZIMG_TRANSFER: Record<number, string> = { 1: '709', 4: '470m', 5: '470bg', 6: '601', 7: '240m', 8: 'linear', 13: 'iec61966-2-1', 14: '2020_10', 15: '2020_12' };

export type HdrPhoto = 'pq' | 'hlg' | null;

export function hdrPhoto(info: Pick<HeifInfo, 'nclx'>): HdrPhoto {
  if (info.nclx?.transfer === 16) return 'pq';
  if (info.nclx?.transfer === 18) return 'hlg';
  return null;
}

/** The photo's primaries and transfer as zimg names: its ICC profile first (Display P3 or sRGB), then its nclx box, else sRGB. */
export function sourceColour(info: Pick<HeifInfo, 'nclx' | 'icc'>): { primaries: string; transfer: string } {
  if (info.icc === 'p3') return { primaries: 'smpte432', transfer: 'iec61966-2-1' };
  if (info.icc === 'srgb') return { primaries: '709', transfer: 'iec61966-2-1' };
  const n = info.nclx;
  return { primaries: (n && ZIMG_PRIMARIES[n.primaries]) || '709', transfer: (n && ZIMG_TRANSFER[n.transfer]) || 'iec61966-2-1' };
}

/**
 * Filters from a decoded SDR picture to sRGB (BT.709 primaries, sRGB curve) RGB: through 16-bit RGB
 * and zimg when the colours differ; a straight RGB conversion when they are already sRGB.
 */
export function sdrColourFilters(c: { primaries: string; transfer: string }): string[] {
  if (c.primaries === '709' && c.transfer === 'iec61966-2-1') return ['format=gbrp'];
  return ['format=gbrp16le', `zscale=primariesin=${c.primaries}:transferin=${c.transfer}:primaries=709:transfer=iec61966-2-1`, 'format=gbrp'];
}

/** The display copy's encoding: a JPEG at quality about 95 with full colour resolution, no metadata. */
export const JPEG_OUT: readonly string[] = ['-frames:v', '1', '-an', '-sn', '-dn', '-map_metadata', '-1', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj444p', '-q:v', '2', '-f', 'image2', '-update', '1'];

/**
 * The input of the ffmpeg engine's graph: the primary item. A tile grid is a stream group, named by
 * its index (`gridGroup`: ffmpeg's "g:#id" names a stream inside the group, one tile).
 */
export function primaryInput(info: Pick<HeifInfo, 'primary' | 'primaryType'>, group: number | null): string {
  return info.primaryType === 'grid' ? `0:g:${group ?? 0}` : `0:i:${info.primary}`;
}

/** The index of the stream group ffmpeg made of a grid item, or null (an ffmpeg before 7.1 makes none). */
export function gridGroup(src: string, item: number): Promise<number | null> {
  const ffprobe = findTool('ffprobe');
  if (!ffprobe) return Promise.resolve(null);
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', MOV_FORMATS, '-show_entries', 'stream_group=index,id,type', '-print_format', 'json', `file:${src}`];
    execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const groups = (JSON.parse(stdout) as { stream_groups?: { index?: number; id?: string | number; type?: string }[] }).stream_groups ?? [];
        const g = groups.find((x) => Number(x.id) === item && /tile grid/i.test(x.type ?? ''));
        resolve(g && Number.isInteger(g.index) ? g.index! : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** ffmpeg arguments of the ffmpeg engine (decodes the HEIF itself; irot / imir are applied by ffmpeg). */
export function ffmpegEngineArgs(src: string, out: string, info: HeifInfo, toneMap: { global: readonly string[]; filters: readonly string[] } | null, group: number | null = null): string[] {
  if (!isAbsolute(src) || !isAbsolute(out)) throw new Error('ffmpeg needs absolute paths.');
  const hdr = hdrPhoto(info);
  const colour = hdr && toneMap
    ? [`setparams=color_primaries=bt2020:color_trc=${hdr === 'pq' ? 'smpte2084' : 'arib-std-b67'}:colorspace=bt2020nc:range=${info.nclx?.fullRange ? 'pc' : 'tv'}`, ...toneMap.filters, 'format=gbrp']
    : sdrColourFilters(sourceColour(info));
  // ffmpeg applies irot / imir itself; only an EXIF-only orientation is added here.
  const turn = info.transforms.length ? [] : orientationFilters(info.exifOrientation ?? 1);
  return [
    '-v', 'error', '-nostdin', '-y',
    ...(hdr && toneMap ? toneMap.global : []),
    '-protocol_whitelist', 'file', '-format_whitelist', MOV_FORMATS,
    '-i', `file:${src}`,
    '-filter_complex', `[${primaryInput(info, group)}]${[...colour, ...turn].join(',')}[v]`,
    '-map', '[v]',
    ...JPEG_OUT,
    `file:${out}`,
  ];
}

/**
 * ffmpeg arguments that finish a picture another engine decoded to PNG: its own orientation tag is
 * ignored (-noautorotate), `turn` is applied, then `colour`.
 */
export function finishArgs(png: string, out: string, turn: readonly string[], colour: readonly string[]): string[] {
  if (!isAbsolute(png) || !isAbsolute(out)) throw new Error('ffmpeg needs absolute paths.');
  return ['-v', 'error', '-nostdin', '-y', '-noautorotate', '-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none', '-i', `file:${png}`, '-vf', [...colour, ...turn].join(','), ...JPEG_OUT, `file:${out}`];
}

/** sips (macOS): decode with Apple's engine and convert to sRGB with ColorSync, to a PNG (orientation not applied). */
export function sipsArgs(src: string, png: string): string[] {
  return ['-s', 'format', 'png', '-m', SRGB_PROFILE, src, '--out', png];
}

// ------------------------------------------------------------------ engines

export type HeifEngine = 'sips' | 'ffmpeg' | 'libheif';

export function engineOrder(platform: NodeJS.Platform, info: Pick<HeifInfo, 'nclx'>, forced?: string): HeifEngine[] {
  const known: HeifEngine[] = ['sips', 'ffmpeg', 'libheif'];
  if (forced) return forced.split(',').map((s) => s.trim()).filter((s): s is HeifEngine => (known as string[]).includes(s));
  const mac = platform === 'darwin';
  // A PQ / HLG photo: ffmpeg first, for THE tone map (libheif's PNG would need one of its own).
  if (hdrPhoto(info)) return mac ? ['ffmpeg', 'sips'] : ['ffmpeg'];
  return mac ? ['sips', 'ffmpeg', 'libheif'] : ['ffmpeg', 'libheif'];
}

/** libheif's command line decoder on PATH (heif-dec, or heif-convert before libheif 1.17). */
export function findLibheif(env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? '').split(delimiter).filter((d) => d && isAbsolute(d));
  if (process.platform !== 'win32') dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  for (const name of ['heif-dec', 'heif-convert']) {
    for (const dir of dirs) {
      const p = join(dir, process.platform === 'win32' ? `${name}.exe` : name);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function run(tool: string, args: readonly string[], timeoutMs: number): Promise<{ ok: boolean; err: string }> {
  return new Promise((resolve) => {
    let err = '';
    let child: ReturnType<typeof spawnTool>;
    try {
      child = spawnTool(tool, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, err: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      if (err.length < 4000) err += d;
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, err: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, err });
    });
  });
}

const firstLine = (s: string) => s.trim().split('\n')[0]?.slice(0, 200) ?? '';

/** Make the copy at `out` with one engine. A string says why it could not. */
async function runEngine(engine: HeifEngine, src: string, out: string, info: HeifInfo, work: string): Promise<true | string> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return 'ffmpeg is not set up';
  if (engine === 'ffmpeg') {
    const hdr = hdrPhoto(info);
    let toneMap: { global: readonly string[]; filters: readonly string[] } | null = null;
    if (hdr) {
      const p = await pickToneMapPath();
      if (!p) return 'no tone map runs here for this HDR photo';
      toneMap = toneMapOn(p, { format: 'yuv444p' });
    }
    const group = info.primaryType === 'grid' ? await gridGroup(src, info.primary) : null;
    if (info.primaryType === 'grid' && group === null) return "this ffmpeg can't put a tiled photo together (ffmpeg 7.1 or later can)";
    const r = await run(ffmpeg, ffmpegEngineArgs(src, out, info, toneMap, group), 180_000);
    return r.ok ? true : `ffmpeg could not read it (${firstLine(r.err) || 'no message'})`;
  }
  const png = join(work, 'decoded.png');
  if (engine === 'sips') {
    if (process.platform !== 'darwin' || !existsSync('/usr/bin/sips')) return 'sips is macOS only';
    if (!existsSync(SRGB_PROFILE)) return 'the sRGB profile is missing';
    const r = await run('/usr/bin/sips', sipsArgs(src, png), 180_000);
    if (!r.ok || !existsSync(png)) return `sips could not read it (${firstLine(r.err) || 'no message'})`;
    // sips keeps the stored orientation (as a tag): every transform is applied here; the colour is sRGB already.
    const f = await run(ffmpeg, finishArgs(png, out, orientationFilters(shownOrientation(info)), ['format=gbrp']), 180_000);
    return f.ok ? true : `ffmpeg could not finish sips's picture (${firstLine(f.err)})`;
  }
  const heif = findLibheif();
  if (!heif) return "libheif's heif-dec is not installed";
  const r = await run(heif, [src, png], 180_000);
  if (!r.ok || !existsSync(png)) return `libheif could not read it (${firstLine(r.err) || 'no message'})`;
  // libheif applies irot / imir; an EXIF-only orientation is added here, then the colour.
  const turn = info.transforms.length ? [] : orientationFilters(info.exifOrientation ?? 1);
  const f = await run(ffmpeg, finishArgs(png, out, turn, sdrColourFilters(sourceColour(info))), 180_000);
  return f.ok ? true : `ffmpeg could not finish libheif's picture (${firstLine(f.err)})`;
}

/** The copy's size as ffprobe reads it. */
async function pictureSize(path: string): Promise<{ width: number; height: number } | null> {
  const r = await probeFile(path);
  return r.ok && r.probe?.width && r.probe.height ? { width: r.probe.width, height: r.probe.height } : null;
}

/** Whether a copy has the photo's full size (turned when its orientation turns it). */
export function rightSize(info: Pick<HeifInfo, 'width' | 'height' | 'clap' | 'transforms' | 'exifOrientation'>, got: { width: number; height: number }): boolean {
  if (!info.width || !info.height) return true;
  const sideways = turnsSideways(shownOrientation(info));
  const w = sideways ? info.height : info.width;
  const h = sideways ? info.width : info.height;
  if (info.clap) return got.width <= w && got.height <= h && got.width > 0 && got.height > 0;
  return got.width === w && got.height === h;
}

// ------------------------------------------------------------------ the cache

let cacheDir: string | null = null;
let log: (line: string) => void = logLine;

/** Where copies go (the app sets `<userData>/stills`); development tools default to ~/.cutroom/stills. */
export function setStillCacheDir(dir: string, logger?: (line: string) => void): void {
  cacheDir = dir;
  if (logger) log = logger;
}

export function stillCacheDir(): string {
  return cacheDir ?? join(homedir(), '.cutroom', 'stills');
}

export function stillCopyName(real: string, stamp: string): string {
  return `still-${createHash('sha256').update(JSON.stringify([real, stamp, HEIF_COPY_VERSION])).digest('hex').slice(0, 32)}.jpg`;
}

/** At startup: half-made copies go, and the folder is kept under its cap. */
export function cleanStillCache(dir = stillCacheDir()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) if (n.startsWith('work-') || n.endsWith('.part')) rmSync(join(dir, n), { recursive: true, force: true });
  pruneProxies(dir, new Set(), STILL_CACHE_BYTES, COPY_NAME);
}

const making = new Map<string, Promise<string>>();
/** At most two conversions at a time (a 48 MP photo takes a few seconds and a few hundred MB). */
const SLOTS = 2;
let busy = 0;
const waiting: (() => void)[] = [];
async function slot<T>(job: () => Promise<T>): Promise<T> {
  if (busy >= SLOTS) await new Promise<void>((r) => waiting.push(r));
  busy += 1;
  try {
    return await job();
  } finally {
    busy -= 1;
    waiting.shift()?.();
  }
}

/**
 * The display copy of a HEIF photo (a real path): from the cache, or made now. Throws HeifError
 * with a plain reason when no engine can make it.
 */
export async function stillCopyFor(path: string): Promise<string> {
  // Named by the real path, however the file is reached (a link, a project's relative path).
  const real = await realpath(path).catch(() => path);
  const stamp = await fileStamp(real);
  const dir = stillCacheDir();
  const final = join(dir, stillCopyName(real, stamp));
  const done = await stat(final).then((s) => s.isFile() && s.size > 0).catch(() => false);
  if (done) return final;
  const running = making.get(final);
  if (running) return running;
  const job = slot(() => makeCopy(real, final)).finally(() => making.delete(final));
  making.set(final, job);
  return job;
}

async function makeCopy(real: string, final: string): Promise<string> {
  const info = await readHeifInfo(real).catch(() => null);
  if (!info) throw new HeifError("It isn't a HEIC or HEIF photo Cutroom can read.");
  if (!['hvc1', 'grid', 'av01', 'iden'].includes(info.primaryType)) throw new HeifError(`Its picture is stored in a way Cutroom can't read ("${info.primaryType || 'unknown'}").`);
  const dir = stillCacheDir();
  await mkdir(dir, { recursive: true });
  const work = join(dir, `work-${randomBytes(6).toString('hex')}`);
  await mkdir(work);
  const part = `${final}.${randomBytes(4).toString('hex')}.part`;
  const forced = toolOverrideIsAllowed() ? process.env.CUTROOM_HEIF_ENGINES : undefined;
  const reasons: string[] = [];
  try {
    for (const engine of engineOrder(process.platform, info, forced)) {
      await rm(part, { force: true });
      const made = await runEngine(engine, real, part, info, work);
      if (made !== true) {
        reasons.push(`${engine}: ${made}`);
        continue;
      }
      const size = await pictureSize(part);
      if (!size || !rightSize(info, size)) {
        reasons.push(`${engine}: its picture came out ${size ? `${size.width}x${size.height}` : 'unreadable'}, not ${info.width}x${info.height}`);
        continue;
      }
      await rename(part, final);
      log(`[cutroom] HEIF photo ${basename(real)}: display copy by ${engine} (${size.width}x${size.height}${info.icc === 'p3' || info.nclx?.primaries === 12 ? ', Display P3 to sRGB' : ''}${info.gainMap ? ', SDR base image; its HDR gain map is not applied' : ''}${hdrPhoto(info) ? ', tone-mapped to SDR' : ''})`);
      return final;
    }
  } finally {
    await rm(part, { force: true }).catch(() => undefined);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
  log(`[cutroom] HEIF photo ${basename(real)}: no display copy (${reasons.join('; ')})`);
  throw new HeifError(`Cutroom couldn't convert this HEIC photo (${reasons.join('; ') || 'no converter here'}).`);
}

/** The file to read a picture from: a HEIF photo's display copy, any other file itself. */
export async function readablePath(real: string): Promise<string> {
  return isHeifPath(real) ? stillCopyFor(real) : real;
}

/**
 * Probe a media file for import: a HEIF photo is converted first and its copy probed (the result
 * keeps the photo's own path and name). A failed conversion is a plain message.
 */
export async function probeMediaFile(path: string): Promise<ProbeResult> {
  if (!isHeifPath(path)) return probeFile(path);
  const name = basename(path);
  let copy: string;
  try {
    copy = await stillCopyFor(path);
  } catch (e) {
    return { path, ok: false, name, error: e instanceof HeifError ? e.message : `Cutroom couldn't convert this HEIC photo (${e instanceof Error ? e.message : String(e)}).` };
  }
  const r = await probeFile(copy);
  if (!r.ok || r.kind !== 'image') return { path, ok: false, name, error: "Cutroom converted this HEIC photo, but couldn't read the result." };
  return { ...r, path, name };
}
