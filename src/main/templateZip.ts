/**
 * The zip container of a shared template: a ".cutroom-template" file is a plain zip with
 * the template's project file and its pinned media. Node's own zlib does the compression; the zip
 * records are written and read here, so every check on an imported file is ours and in one place.
 *
 * Writing: no zip64 (a template is at most a few GB), UTF-8 names, media stored as they are (video
 * and audio are compressed already), text deflated.
 *
 * Reading is for UNTRUSTED files and strict: one end record with the exact comment length, no zip64,
 * no encryption, only stored or deflated entries, every name a plain relative path ("a/b", no "..",
 * no "/" or "\" at the start, no drive letters, no control characters, no two names that differ only
 * in case), no links or other special files, the local header agreeing with the central directory,
 * entries that never overlap, and limits on the count, each size, the total and the compression
 * ratio. Extraction never writes more than an entry says it holds (a counting stream stops it), checks
 * the CRC, and only creates new files (never over anything).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, open, rename, stat, unlink } from 'node:fs/promises';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32, deflateRawSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64_LOCATOR = 0x07064b50;
const MAX_U32 = 0xffffffff;

export interface ZipInput {
  /** The entry's name in the zip ("media/intro.mp4"). */
  name: string;
  /** A file to store (as it is). */
  path?: string;
  /** Bytes to deflate. */
  data?: Buffer;
}

/** DOS time and date of now (zip's own format). */
function dosTime(d = new Date()): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

async function fileCrc(path: string): Promise<number> {
  let crc = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) crc = crc32(chunk as Buffer, crc);
  return crc;
}

/**
 * Write a zip to `dest` (made next to it under a temp name, then renamed into place; never over an
 * existing file unless `replace`). Files are stored, data deflated.
 */
export async function writeZip(dest: string, inputs: readonly ZipInput[], options: { replace?: boolean } = {}): Promise<void> {
  const tmp = `${dest}.${randomBytes(6).toString('hex')}.tmp`;
  const fh = await open(tmp, 'wx', 0o644);
  const central: Buffer[] = [];
  let offset = 0;
  const { time, date } = dosTime();
  try {
    const write = async (b: Buffer) => {
      await fh.write(b, 0, b.length, offset);
      offset += b.length;
    };
    for (const input of inputs) {
      const name = Buffer.from(input.name, 'utf8');
      let method: number;
      let crc: number;
      let size: number;
      let csize: number;
      let body: Buffer | null = null;
      if (input.data) {
        method = 8;
        crc = crc32(input.data);
        size = input.data.length;
        body = deflateRawSync(input.data, { level: 9 });
        csize = body.length;
      } else if (input.path) {
        const info = await stat(input.path);
        if (!info.isFile()) throw new ZipError(`${input.name} is not a file.`);
        method = 0;
        size = info.size;
        csize = size;
        crc = await fileCrc(input.path);
      } else throw new ZipError(`${input.name} has no content.`);
      if (size >= MAX_U32 || offset + csize + 30 + name.length >= MAX_U32) throw new ZipError('The template is too large to share (4 GB at most).');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(SIG_LOCAL, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc >>> 0, 14);
      local.writeUInt32LE(csize, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      const at = offset;
      await write(local);
      await write(name);
      if (body) await write(body);
      else {
        // Stream the file in (stored), checking it did not change size meanwhile.
        let copied = 0;
        for await (const chunk of createReadStream(input.path!, { highWaterMark: 1 << 20 })) {
          const b = chunk as Buffer;
          copied += b.length;
          if (copied > size) throw new ZipError(`${input.name} changed while it was being saved.`);
          await write(b);
        }
        if (copied !== size) throw new ZipError(`${input.name} changed while it was being saved.`);
      }
      const c = Buffer.alloc(46);
      c.writeUInt32LE(SIG_CENTRAL, 0);
      c.writeUInt16LE((3 << 8) | 20, 4);
      c.writeUInt16LE(20, 6);
      c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(method, 10);
      c.writeUInt16LE(time, 12);
      c.writeUInt16LE(date, 14);
      c.writeUInt32LE(crc >>> 0, 16);
      c.writeUInt32LE(csize, 20);
      c.writeUInt32LE(size, 24);
      c.writeUInt16LE(name.length, 28);
      // extra, comment, disk start, internal attributes: 0
      c.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      c.writeUInt32LE(at, 42);
      central.push(c, name);
    }
    const cdStart = offset;
    for (const b of central) await write(b);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(SIG_END, 0);
    end.writeUInt16LE(inputs.length, 8);
    end.writeUInt16LE(inputs.length, 10);
    end.writeUInt32LE(offset - cdStart, 12);
    end.writeUInt32LE(cdStart, 16);
    await write(end);
    await fh.sync();
    await fh.close();
  } catch (e) {
    await fh.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  try {
    if (!options.replace && (await lstat(dest).catch(() => null))) throw new ZipError('A file with that name is there already.');
    await rename(tmp, dest);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

export interface ZipLimits {
  /** The zip file itself. */
  maxZipBytes: number;
  maxEntries: number;
  /** One entry, uncompressed. */
  maxEntryBytes: number;
  /** All entries, uncompressed. */
  maxTotalBytes: number;
  /** Uncompressed size per compressed byte, for deflated entries over 64 KB (a zip bomb has thousands). */
  maxRatio: number;
  /** The longest entry name, in bytes. */
  maxNameBytes: number;
}

export interface ZipEntry {
  name: string;
  method: 0 | 8;
  crc: number;
  size: number;
  csize: number;
  /** Where its data starts in the zip, and ends. */
  dataStart: number;
  dataEnd: number;
}

const NAME_PART = /^[^\u0000-\u001f\u007f/\\:*?"<>|]+$/;
/** Names Windows keeps for devices, with or without an extension ("NUL", "con.txt", "COM1.mp4"). */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;
/** The index is a few KB for a template; more is refused before it is read. */
export const MAX_INDEX_BYTES = 1024 * 1024;
/** An entry's extra field and comment (Cutroom writes neither). */
const MAX_EXTRA_BYTES = 4096;

/** A plain relative name: "a" or "a/b", nothing that climbs out or names a drive. */
export function safeEntryName(name: string): boolean {
  if (!name || name.length > 400 || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) return false;
  const parts = name.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..' && NAME_PART.test(p) && !/[. ]$/.test(p) && !DEVICE_NAME.test(p.split('.')[0].trim()));
}

/**
 * The entries of an untrusted zip, after every check (see the top of this file). Directory entries
 * (names ending in "/", empty) are left out of the list.
 */
export async function readZipIndex(path: string, limits: ZipLimits): Promise<ZipEntry[]> {
  const info = await lstat(path);
  if (!info.isFile()) throw new ZipError('This is not a file.');
  if (info.size > limits.maxZipBytes) throw new ZipError(`This file is too large (${Math.round(limits.maxZipBytes / 1024 ** 2)} MB at most).`);
  if (info.size < 22) throw new ZipError('This is not a template file (it is not a zip).');
  const fh = await open(path, 'r');
  try {
    const read = async (at: number, n: number): Promise<Buffer> => {
      if (at < 0 || n < 0 || at + n > info.size) throw new ZipError('This template file is damaged (a record points outside the file).');
      const b = Buffer.alloc(n);
      const { bytesRead } = await fh.read(b, 0, n, at);
      if (bytesRead !== n) throw new ZipError('This template file is damaged (it ends too early).');
      return b;
    };
    const tailLen = Math.min(info.size, 22 + 0xffff);
    const tail = await read(info.size - tailLen, tailLen);
    let endAt = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === SIG_END && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        endAt = i;
        break;
      }
    }
    if (endAt < 0) throw new ZipError('This is not a template file (it is not a zip).');
    const endPos = info.size - tailLen + endAt;
    if (endPos >= 20 && (await read(endPos - 20, 4)).readUInt32LE(0) === SIG_END64_LOCATOR) throw new ZipError('This template file uses zip64, which Cutroom does not read.');
    const disk = tail.readUInt16LE(endAt + 4);
    const cdDisk = tail.readUInt16LE(endAt + 6);
    const onDisk = tail.readUInt16LE(endAt + 8);
    const count = tail.readUInt16LE(endAt + 10);
    const cdSize = tail.readUInt32LE(endAt + 12);
    const cdStart = tail.readUInt32LE(endAt + 16);
    if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw new ZipError('This template file is split over several files, which Cutroom does not read.');
    if (count === 0xffff || cdSize === MAX_U32 || cdStart === MAX_U32) throw new ZipError('This template file uses zip64, which Cutroom does not read.');
    if (count > limits.maxEntries) throw new ZipError(`This template file holds too many files (${count}; at most ${limits.maxEntries}).`);
    if (cdStart + cdSize !== endPos) throw new ZipError('This template file is damaged (its index is not where it says).');
    if (cdSize > MAX_INDEX_BYTES) throw new ZipError('This template file has an index far larger than a template needs. It was not opened.');
    const cd = await read(cdStart, cdSize);
    const entries: ZipEntry[] = [];
    const seen = new Set<string>();
    let total = 0;
    let p = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let i = 0; i < count; i += 1) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipError('This template file is damaged (its index is broken).');
      const madeBy = cd.readUInt16LE(p + 4);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      const csize = cd.readUInt32LE(p + 20);
      const size = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const diskStart = cd.readUInt16LE(p + 34);
      const external = cd.readUInt32LE(p + 38);
      const local = cd.readUInt32LE(p + 42);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw new ZipError('This template file is damaged (its index is broken).');
      if (extraLen > MAX_EXTRA_BYTES || commentLen > MAX_EXTRA_BYTES) throw new ZipError('This template file has a file record with too much extra data. It was not opened.');
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
      p += 46 + nameLen + extraLen + commentLen;
      if (flags & 0x0001 || flags & 0x0040) throw new ZipError('This template file is encrypted. Cutroom only opens plain template files.');
      if (method !== 0 && method !== 8) throw new ZipError('This template file uses a kind of compression Cutroom does not read.');
      if (diskStart !== 0) throw new ZipError('This template file is split over several files, which Cutroom does not read.');
      if (csize === MAX_U32 || size === MAX_U32 || local === MAX_U32) throw new ZipError('This template file uses zip64, which Cutroom does not read.');
      if (nameLen === 0 || nameLen > limits.maxNameBytes) throw new ZipError('This template file has a file with a name that is empty or too long.');
      let name: string;
      try {
        name = decoder.decode(nameBytes);
      } catch {
        throw new ZipError('This template file has a file name that is not valid text.');
      }
      // Links and other special files (Unix mode in the high 16 bits of the external attributes).
      const host = madeBy >> 8;
      const mode = external >>> 16;
      const type = mode & 0o170000;
      const isDir = name.endsWith('/');
      if (host === 3 && type !== 0 && type !== 0o100000 && !(isDir && type === 0o040000)) throw new ZipError(`This template file has a link or a special file ("${name.slice(0, 60)}"). Cutroom only takes plain files.`);
      if (isDir) {
        if (!safeEntryName(name.slice(0, -1)) || size !== 0) throw new ZipError(`This template file has an unsafe folder name ("${name.slice(0, 60)}").`);
        continue;
      }
      if (!safeEntryName(name)) throw new ZipError(`This template file has an unsafe file name ("${name.slice(0, 60)}"). Names must stay inside the template.`);
      const key = name.normalize('NFC').toLowerCase();
      if (seen.has(key)) throw new ZipError(`This template file has two files called "${name.slice(0, 60)}".`);
      seen.add(key);
      if (size > limits.maxEntryBytes) throw new ZipError(`"${name.slice(0, 60)}" in this template file is too large.`);
      total += size;
      if (total > limits.maxTotalBytes) throw new ZipError('This template file holds too much (its files are too large in all).');
      if (method === 0 && csize !== size) throw new ZipError('This template file is damaged (a stored file has two sizes).');
      if (method === 8 && size > 65_536 && size > csize * limits.maxRatio) throw new ZipError('This template file looks like a zip bomb (a file compresses far too well). It was not opened.');
      // The local header must agree with the index.
      const lh = await read(local, 30);
      if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new ZipError('This template file is damaged (a file header is missing).');
      const lNameLen = lh.readUInt16LE(26);
      const lExtraLen = lh.readUInt16LE(28);
      if (lExtraLen > MAX_EXTRA_BYTES) throw new ZipError('This template file has a file record with too much extra data. It was not opened.');
      if (lh.readUInt16LE(8) !== method || lNameLen !== nameLen || !(await read(local + 30, lNameLen)).equals(nameBytes)) throw new ZipError('This template file is damaged (a file header disagrees with the index).');
      if ((lh.readUInt16LE(6) & 0x0001) !== 0) throw new ZipError('This template file is encrypted. Cutroom only opens plain template files.');
      const dataStart = local + 30 + lNameLen + lExtraLen;
      const dataEnd = dataStart + csize;
      if (dataEnd > cdStart) throw new ZipError('This template file is damaged (a file runs into the index).');
      entries.push({ name, method: method as 0 | 8, crc, size, csize, dataStart, dataEnd });
    }
    if (p !== cd.length) throw new ZipError('This template file is damaged (its index has extra bytes).');
    // No two entries may share bytes (overlapping entries are how some zip bombs work).
    const sorted = [...entries].sort((a, b) => a.dataStart - b.dataStart);
    for (let i = 1; i < sorted.length; i += 1) if (sorted[i].dataStart < sorted[i - 1].dataEnd) throw new ZipError('This template file is damaged (two files overlap).');
    return entries;
  } finally {
    await fh.close();
  }
}

/** Counts bytes and the CRC, and stops past `max`. */
class Counter extends Transform {
  bytes = 0;
  crc = 0;
  constructor(private readonly max: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.max) {
      done(new ZipError('A file in this template holds more than it says (a zip bomb). It was not opened.'));
      return;
    }
    this.crc = crc32(chunk, this.crc);
    done(null, chunk);
  }
}

/** Extract one checked entry to `dest`, a new file (never over anything). */
export async function extractEntry(zipPath: string, entry: ZipEntry, dest: string): Promise<void> {
  const counter = new Counter(entry.size);
  const source = entry.csize > 0 ? createReadStream(zipPath, { start: entry.dataStart, end: entry.dataEnd - 1 }) : null;
  const out = createWriteStream(dest, { flags: 'wx', mode: 0o644 });
  try {
    if (!source) {
      await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
    } else if (entry.method === 8) await pipeline(source, createInflateRaw(), counter, out);
    else await pipeline(source, counter, out);
  } catch (e) {
    await unlink(dest).catch(() => undefined);
    if (e instanceof ZipError) throw e;
    throw new ZipError(`"${entry.name.slice(0, 60)}" in this template file could not be read (${e instanceof Error ? e.message : String(e)}).`);
  }
  if (counter.bytes !== entry.size || (counter.crc >>> 0) !== entry.crc >>> 0) {
    await unlink(dest).catch(() => undefined);
    throw new ZipError(`"${entry.name.slice(0, 60)}" in this template file is damaged (its size or checksum is wrong).`);
  }
}

/** Read one small checked entry into memory. */
export async function readEntry(zipPath: string, entry: ZipEntry, max: number): Promise<Buffer> {
  if (entry.size > max) throw new ZipError(`"${entry.name.slice(0, 60)}" in this template file is too large.`);
  const counter = new Counter(entry.size);
  const chunks: Buffer[] = [];
  counter.on('data', (c: Buffer) => chunks.push(c));
  if (entry.csize > 0) {
    const source = createReadStream(zipPath, { start: entry.dataStart, end: entry.dataEnd - 1 });
    try {
      if (entry.method === 8) await pipeline(source, createInflateRaw(), counter);
      else await pipeline(source, counter);
    } catch (e) {
      if (e instanceof ZipError) throw e;
      throw new ZipError(`"${entry.name.slice(0, 60)}" in this template file could not be read.`);
    }
  }
  const out = Buffer.concat(chunks);
  if (out.length !== entry.size || (counter.crc >>> 0) !== entry.crc >>> 0) throw new ZipError(`"${entry.name.slice(0, 60)}" in this template file is damaged (its size or checksum is wrong).`);
  return out;
}
