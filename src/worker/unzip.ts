import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

/**
 * A small zip reader for the worker: Chrome's zip, NVIDIA's wheels and onnxruntime's NuGet
 * package are zips, and a rented GPU box or a container often has neither `unzip` nor Python. Stored
 * and deflated entries, zip64, streamed (a 500 MB library never sits in memory). Every name is checked
 * to stay inside the folder it is unpacked into; links are skipped.
 */

interface Entry {
  name: string;
  method: number;
  compSize: number;
  size: number;
  offset: number;
  mode: number;
}

async function readAt(fd: import('node:fs/promises').FileHandle, pos: number, len: number): Promise<Buffer> {
  const b = Buffer.alloc(len);
  const { bytesRead } = await fd.read(b, 0, len, pos);
  return b.subarray(0, bytesRead);
}

export async function zipEntries(file: string): Promise<Entry[]> {
  const fd = await open(file, 'r');
  try {
    const size = (await fd.stat()).size;
    const tailLen = Math.min(size, 66_000);
    const tail = await readAt(fd, size - tailLen, tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('Not a zip file.');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff || count === 0xffff) {
      const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]), eocd);
      if (loc < 0) throw new Error('A zip64 file without its locator.');
      const z64 = await readAt(fd, Number(tail.readBigUInt64LE(loc + 8)), 56);
      count = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }
    const cd = await readAt(fd, cdOffset, cdSize);
    const out: Entry[] = [];
    let p = 0;
    for (let i = 0; i < count; i += 1) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('A damaged zip directory.');
      const method = cd.readUInt16LE(p + 10);
      let compSize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const ext = cd.readUInt32LE(p + 38);
      let offset = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      // zip64 sizes and offset, in that order, for the fields that are full.
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (id === 1) {
          let q = x + 4;
          if (usize === 0xffffffff) (usize = Number(cd.readBigUInt64LE(q))), (q += 8);
          if (compSize === 0xffffffff) (compSize = Number(cd.readBigUInt64LE(q))), (q += 8);
          if (offset === 0xffffffff) offset = Number(cd.readBigUInt64LE(q));
        }
        x += 4 + len;
      }
      out.push({ name, method, compSize, size: usize, offset, mode: (ext >>> 16) & 0xffff });
      p = xEnd + commentLen;
    }
    return out;
  } finally {
    await fd.close();
  }
}

/**
 * Unpack the entries `want(name)` picks into `dir` (under the name `rename(name)` gives, default the
 * same). Returns the files written.
 */
export async function unzip(file: string, dir: string, want: (name: string) => boolean = () => true, rename: (name: string) => string = (n) => n): Promise<string[]> {
  const entries = await zipEntries(file);
  const fd = await open(file, 'r');
  const root = normalize(dir) + sep;
  const written: string[] = [];
  try {
    for (const e of entries) {
      if (e.name.endsWith('/') || !want(e.name)) continue;
      // A link (unix mode S_IFLNK) is never made.
      if ((e.mode & 0o170000) === 0o120000) continue;
      const to = normalize(join(dir, rename(e.name)));
      if (!to.startsWith(root)) throw new Error(`A zip entry points outside its folder (${e.name}).`);
      const head = await readAt(fd, e.offset, 30);
      if (head.readUInt32LE(0) !== 0x04034b50) throw new Error('A damaged zip entry.');
      const start = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
      await mkdir(dirname(to), { recursive: true });
      if (e.size === 0) {
        await (await open(to, 'w')).close();
      } else {
        const src = createReadStream(file, { start, end: start + e.compSize - 1 });
        if (e.method === 0) await pipeline(src, createWriteStream(to));
        else if (e.method === 8) await pipeline(src, createInflateRaw(), createWriteStream(to));
        else throw new Error(`A zip entry packed in a way Cutroom can't read (${e.name}).`);
      }
      await chmod(to, e.mode & 0o111 ? 0o700 : 0o600);
      written.push(to);
    }
  } finally {
    await fd.close();
  }
  return written;
}
