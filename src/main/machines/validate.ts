import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { REMOTE_NAME_RE } from './quote';
import type { WorkerOutput } from './protocol';

/**
 * Checking what comes back from a render machine before anything of it is used: the files
 * the job was expected to make, no others, each within its size limit, written only into the job's own
 * download folder, with the size and SHA-256 the worker reported, and of the right type by its first
 * bytes. A picture's length and frame count are checked by the job that asked (ffprobe on this computer).
 */

export type OutputKind = 'webm' | 'mov' | 'mkv' | 'mp4' | 'png' | 'json' | 'any';

export interface ExpectedOutput {
  name: string;
  kind: OutputKind;
  /** Largest size accepted (bytes). */
  maxBytes: number;
  /** It may be missing (the job did not need to make it). */
  optional?: boolean;
}

export class ResultError extends Error {}

/** The worker's list against what the job expects: exactly those names (optional ones may be missing), sizes within limits. */
export function checkOutputs(outputs: readonly WorkerOutput[], expected: readonly ExpectedOutput[]): WorkerOutput[] {
  const want = new Map(expected.map((e) => [e.name, e]));
  for (const o of outputs) {
    const e = want.get(o.name);
    if (!e) throw new ResultError(`The render machine sent a file Cutroom did not ask for (${o.name}).`);
    if (o.size <= 0) throw new ResultError(`${o.name} came out empty on the render machine.`);
    if (o.size > e.maxBytes) throw new ResultError(`The render machine's ${o.name} is larger than Cutroom accepts for it.`);
  }
  for (const e of expected) if (!e.optional && !outputs.some((o) => o.name === e.name)) throw new ResultError(`The render machine did not send ${e.name}.`);
  return [...outputs];
}

/** Where a downloaded file goes: inside the job's own folder, by a name of Cutroom's form only. */
export function downloadPath(dir: string, name: string): string {
  if (!isAbsolute(dir) || !REMOTE_NAME_RE.test(name)) throw new ResultError('A file name from the render machine was refused.');
  const path = join(dir, name);
  const rel = relative(dir, path);
  if (!rel || rel.startsWith('..') || rel.includes(sep) || isAbsolute(rel)) throw new ResultError('A file name from the render machine was refused.');
  return path;
}

export async function sha256Of(path: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(path)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve())
      .on('error', reject);
  });
  return h.digest('hex');
}

const EBML = [0x1a, 0x45, 0xdf, 0xa3];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Is this file's start what its type says (WebM/Matroska: EBML; MP4/MOV: a known box; PNG; JSON)? */
export function magicMatches(head: Uint8Array, kind: OutputKind): boolean {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => head[at + i] === b);
  const box = String.fromCharCode(...head.subarray(4, 8));
  switch (kind) {
    case 'webm':
    case 'mkv':
      return starts(EBML);
    case 'mp4':
    case 'mov':
      return ['ftyp', 'moov', 'wide', 'free', 'mdat', 'skip'].includes(box);
    case 'png':
      return starts(PNG);
    case 'json': {
      const first = String.fromCharCode(...head.subarray(0, 16)).trimStart()[0];
      return first === '{' || first === '[';
    }
    default:
      return true;
  }
}

/** A downloaded file: a plain file (never a link), the reported size and hash, the right type. */
export async function checkDownloaded(path: string, reported: WorkerOutput, kind: OutputKind): Promise<void> {
  const st = await lstat(path).catch(() => null);
  if (!st?.isFile() || st.isSymbolicLink()) throw new ResultError(`${reported.name} did not arrive from the render machine.`);
  if (st.size !== reported.size) throw new ResultError(`${reported.name} arrived incomplete from the render machine.`);
  const fh = await open(path, 'r');
  const head = Buffer.alloc(16);
  try {
    await fh.read(head, 0, 16, 0);
  } finally {
    await fh.close();
  }
  if (!magicMatches(head, kind)) throw new ResultError(`${reported.name} from the render machine is not the kind of file Cutroom asked for.`);
  if ((await sha256Of(path)) !== reported.sha256) throw new ResultError(`${reported.name} changed on its way from the render machine.`);
}

/** Frames and seconds of a downloaded picture, as this computer's ffprobe reads them, against what was asked. */
export function checkLength(found: { frames: number | null; seconds: number | null }, want: { frames?: number; seconds?: number; fps?: number }): void {
  if (want.frames !== undefined) {
    if (found.frames === null || found.frames !== want.frames) throw new ResultError(`The result has ${found.frames ?? 'no'} frames; ${want.frames} were asked for.`);
  }
  if (want.seconds !== undefined) {
    const slack = Math.max(0.1, 2 / (want.fps ?? 25));
    if (found.seconds === null || Math.abs(found.seconds - want.seconds) > slack) throw new ResultError(`The result is ${found.seconds?.toFixed(2) ?? 'of no'} seconds long; ${want.seconds.toFixed(2)} were asked for.`);
  }
}
