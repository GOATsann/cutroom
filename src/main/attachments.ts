import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { spawnTool } from './guardedSpawn';
import { isHeifPath, stillCopyFor } from './heif';
import { soundMap } from './soundStream';

/**
 * Chat attachments: reference files for the chat. Claude cannot
 * watch video or listen to sound, so each file is prepared HERE, with Cutroom's own
 * ffmpeg, into parts Claude can read: images, key frames with their times, shot
 * lengths, loudness, text, a PDF document. Original video and audio files never
 * leave the computer. The prepared parts live in the app's data folder only until
 * the message is sent (they are then part of the chat, like any message) or the
 * chip is removed. Outside agents never see attachments.
 */

export type AttachmentKind = 'image' | 'video' | 'audio' | 'text' | 'pdf';

const KINDS: Record<string, AttachmentKind> = {
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.heic': 'image', '.gif': 'image',
  '.mp4': 'video', '.mov': 'video', '.m4v': 'video', '.webm': 'video',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio', '.aac': 'audio', '.flac': 'audio',
  '.txt': 'text', '.md': 'text', '.srt': 'text', '.vtt': 'text', '.json': 'text',
  '.pdf': 'pdf',
};

/** Size caps per kind (the design's table). */
export const ATTACH_LIMITS: Record<AttachmentKind, number> = {
  image: 20 * 1024 * 1024,
  video: 2 * 1024 * 1024 * 1024,
  audio: 1024 * 1024 * 1024,
  text: 100 * 1024,
  pdf: 20 * 1024 * 1024,
};
/** Video and audio: only the first 10 minutes are read. */
export const READ_SECONDS = 600;
export const MAX_ATTACHMENTS = 5;
/** Pictures and PDFs sent with one message, in all (the API takes about 32 MB a request). */
export const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;
const IMAGE_LONG_SIDE = 1568;
const FRAME_LONG_SIDE = 768;
const MAX_FRAMES = 8;
const TIMEOUT_MS = 120_000;

/** What the page sees for a chip (no paths). */
export interface AttachmentChip {
  id: string;
  name: string;
  kind: AttachmentKind;
  /** What Claude will get, for the chip's line ("8 frames + timing", "Image · 1.2 MB"). */
  status: string;
  /** Exactly what leaves this computer (the chip's tooltip). */
  leaves: string;
  /** A small picture (data URL), for images and video. */
  thumb?: string;
  durationSec?: number;
  /** Read only the first 10 minutes. */
  cut?: boolean;
}

/** One content block of the user message (Anthropic Messages API shapes). */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png'; data: string } }
  | { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string }; title?: string };

export interface PreparedAttachment {
  chip: AttachmentChip;
  dir: string;
  /** The text part (what the file is, timing, loudness, text content). */
  text: string;
  /** Picture files to send, with a caption each. */
  images: { file: string; caption: string }[];
  pdf?: string;
}

export function kindOf(path: string): AttachmentKind | null {
  return KINDS[extname(path).toLowerCase()] ?? null;
}

const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const tc = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`;

function run(tool: string, args: string[], signal?: AbortSignal): Promise<{ ok: boolean; err: string }> {
  return new Promise((resolve) => {
    const child = spawnTool(tool, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      if (err.length < 2_000_000) err += c;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: ok && !signal?.aborted, err });
    };
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

const inputArgs = (_path: string) => ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST];

/** Duration, size and frame rate of a video or audio file (ffprobe), or null. */
async function probe(path: string): Promise<{ duration: number; width?: number; height?: number; fps?: number; hasAudio: boolean } | null> {
  const ffprobe = findTool('ffprobe');
  if (!ffprobe) return null;
  return new Promise((resolve) => {
    const child = spawnTool(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate', '-of', 'json', `file:${path}`], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => (out += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('error', () => resolve(null));
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out) as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number; avg_frame_rate?: string }[] };
        const v = j.streams?.find((s) => s.codec_type === 'video');
        const [a, b] = (v?.avg_frame_rate ?? '0/1').split('/').map(Number);
        resolve({ duration: Number(j.format?.duration) || 0, width: v?.width, height: v?.height, fps: b ? Math.round((a / b) * 100) / 100 : undefined, hasAudio: Boolean(j.streams?.some((s) => s.codec_type === 'audio')) });
      } catch {
        resolve(null);
      }
    });
  });
}

/** Shot changes in the first 10 minutes (seconds), from ffmpeg's scene score on a small copy of each frame. */
async function sceneCuts(ffmpeg: string, path: string, seconds: number, signal?: AbortSignal): Promise<number[]> {
  const r = await run(ffmpeg, [...inputArgs(path), '-t', String(seconds), '-i', `file:${path}`, '-an', '-sn', '-vf', "scale=160:-2,select='gt(scene,0.3)',showinfo", '-f', 'null', '-'], signal);
  if (!r.ok) return [];
  return [...r.err.matchAll(/Parsed_showinfo[^\n]*?pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter((t) => Number.isFinite(t));
}

/** Up to 8 times to take frames at: at shot changes when there are enough, else spread evenly. */
export function frameTimes(duration: number, cuts: readonly number[], max = MAX_FRAMES): number[] {
  const d = Math.max(0, duration);
  if (d === 0) return [0];
  const starts = [0, ...cuts.filter((c) => c > 0.2 && c < d - 0.2)];
  if (starts.length >= max) {
    // A frame a little into each chosen shot, chosen evenly across the shots.
    return Array.from({ length: max }, (_, i) => starts[Math.floor((i * starts.length) / max)] + 0.1);
  }
  const n = Math.min(max, Math.max(1, Math.ceil(d / 2)));
  return Array.from({ length: n }, (_, i) => ((i + 0.5) * d) / n);
}

/** Shot lengths from the cuts (seconds), which describe the pacing. */
export function shotLengths(duration: number, cuts: readonly number[]): number[] {
  const edges = [0, ...cuts.filter((c) => c > 0 && c < duration), duration];
  return edges.slice(1).map((e, i) => Math.round((e - edges[i]) * 10) / 10).filter((x) => x > 0);
}

async function frameAt(ffmpeg: string, path: string, t: number, out: string, longSide: number, signal?: AbortSignal): Promise<boolean> {
  const scale = `scale='if(gte(iw,ih),min(${longSide},iw),-2)':'if(gte(iw,ih),-2,min(${longSide},ih))'`;
  // No seek at 0: ffmpeg finds no picture in a JPEG after a seek (it writes nothing, and still says all is well).
  const seek = t > 0 ? ['-ss', t.toFixed(3)] : [];
  const r = await run(ffmpeg, [...inputArgs(path), ...seek, '-i', `file:${path}`, '-frames:v', '1', '-an', '-vf', scale, '-q:v', '4', '-y', out], signal);
  // Ready only when the picture is really there.
  return r.ok && ((await stat(out).catch(() => null))?.size ?? 0) > 0;
}

async function thumbOf(file: string): Promise<string | undefined> {
  try {
    return `data:image/jpeg;base64,${(await readFile(file)).toString('base64')}`;
  } catch {
    return undefined;
  }
}

/** Loudness each second (RMS dB) of the first 10 minutes. */
async function loudness(ffmpeg: string, path: string, seconds: number, signal?: AbortSignal): Promise<number[]> {
  const r = await run(ffmpeg, [...inputArgs(path), '-t', String(seconds), '-i', `file:${path}`, '-vn', ...(await soundMap(path)), '-af', 'astats=metadata=1:reset=1:length=1,ametadata=print:key=lavfi.astats.Overall.RMS_level', '-f', 'null', '-'], signal);
  if (!r.ok) return [];
  return [...r.err.matchAll(/lavfi\.astats\.Overall\.RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -90 : Math.round(Number(m[1]))));
}

/**
 * Check a file and prepare it. Refuses anything that is not a regular file, an
 * unknown kind, or a file over its kind's cap. `name` is shown on the chip.
 */
export async function prepareAttachment(path: string, rootDir: string, opts: { name?: string; signal?: AbortSignal; transcript?: (path: string, seconds: number) => Promise<string | null> } = {}): Promise<PreparedAttachment> {
  if (!isAbsolute(path)) throw new Error('That file cannot be attached.');
  const kind = kindOf(path);
  if (!kind) throw new Error(`${basename(path)}: Cutroom can attach images, video, audio, text and PDF files.`);
  const link = await lstat(path).catch(() => null);
  const real = await realpath(path).catch(() => null);
  const st = real ? await stat(real).catch(() => null) : null;
  if (!link || !real || !st?.isFile()) throw new Error(`${basename(path)} is not a file Cutroom can read.`);
  if (st.size > ATTACH_LIMITS[kind]) throw new Error(`${basename(path)} is ${mb(st.size)}; ${kind === 'text' ? 'text files' : kind === 'pdf' ? 'PDFs' : `${kind} files`} can be at most ${mb(ATTACH_LIMITS[kind])}.`);
  const id = `a_${randomBytes(8).toString('hex')}`;
  const dir = join(rootDir, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = (opts.name ?? basename(path)).slice(0, 120);
  const ffmpeg = findTool('ffmpeg');
  try {
    if (kind === 'text') {
      const text = await readFile(real, 'utf8');
      const timed = /\.(srt|vtt)$/i.test(real);
      return { chip: { id, name, kind, status: `${timed ? 'Timed lines' : 'Text'} · ${mb(st.size)}`, leaves: 'The text of the file.' }, dir, text: `Attached ${timed ? 'subtitles (timed lines)' : 'text'} "${name}":\n${text}`, images: [] };
    }
    if (kind === 'pdf') {
      // A real PDF (its signature), copied now into this attachment's own folder, so what is
      // sent is what was checked even if the original changes. Capped by size (20 MB).
      const head = Buffer.alloc(5);
      const fh = await open(real, 'r');
      try {
        await fh.read(head, 0, 5, 0);
      } finally {
        await fh.close();
      }
      if (head.toString('latin1') !== '%PDF-') throw new Error(`${name} is not a PDF file.`);
      const copy = join(dir, 'document.pdf');
      await copyFile(real, copy);
      return { chip: { id, name, kind, status: `PDF · ${mb(st.size)}`, leaves: 'The PDF itself, as a document.' }, dir, text: `Attached PDF (sent as a document).`, images: [], pdf: copy };
    }
    if (!ffmpeg) throw new Error('Preparing pictures and sound needs ffmpeg, and Cutroom could not find it.');
    if (kind === 'image') {
      const out = join(dir, 'image.jpg');
      // A HEIC / HEIF photo: its display copy (upright, sRGB; heif.ts), as the editor shows it.
      const picture = isHeifPath(real) ? await stillCopyFor(real).catch(() => real) : real;
      if (!(await frameAt(ffmpeg, picture, 0, out, IMAGE_LONG_SIDE, opts.signal))) throw new Error(`${name} could not be read as a picture.`);
      return { chip: { id, name, kind, status: `Image · ${mb(st.size)}`, leaves: `The picture, at most ${IMAGE_LONG_SIDE} px on its long side.`, thumb: await thumbOf(out) }, dir, text: `Attached image "${name}".`, images: [{ file: out, caption: name }] };
    }
    const info = await probe(real);
    if (!info) throw new Error(`${name} could not be read.`);
    const seconds = Math.min(info.duration || READ_SECONDS, READ_SECONDS);
    const cut = info.duration > READ_SECONDS;
    const transcript = info.hasAudio && opts.transcript ? await opts.transcript(real, seconds).catch(() => null) : null;
    if (kind === 'video') {
      const cuts = await sceneCuts(ffmpeg, real, seconds, opts.signal);
      const times = frameTimes(seconds, cuts);
      const images: { file: string; caption: string }[] = [];
      for (const [i, t] of times.entries()) {
        const out = join(dir, `frame${i}.jpg`);
        if (await frameAt(ffmpeg, real, t, out, FRAME_LONG_SIDE, opts.signal)) images.push({ file: out, caption: `${name} at ${tc(t)}` });
      }
      if (!images.length) throw new Error(`${name} could not be read as video.`);
      const shots = shotLengths(seconds, cuts);
      const text = [
        `Attached video "${name}" (prepared on the person's computer; you get key frames, not the video).`,
        `Length ${tc(info.duration)}${cut ? ' (only the first 10 minutes were read)' : ''}, ${info.width}x${info.height}${info.fps ? `, ${info.fps} fps` : ''}.`,
        `Frames at: ${times.slice(0, images.length).map(tc).join(', ')}.`,
        `Shot lengths in seconds (pacing): ${shots.slice(0, 120).join(', ')}${shots.length > 120 ? ', ...' : ''}.`,
        transcript ? `Transcript:\n${transcript}` : 'No transcript (speech-to-text is not installed).',
      ].join('\n');
      return {
        chip: { id, name, kind, status: `${images.length} frames + timing${transcript ? ' + transcript' : ''}`, leaves: `${images.length} still frames (at most ${FRAME_LONG_SIDE} px), their times and the shot lengths${transcript ? ', and the transcript' : ''}. The video file stays on this computer.`, thumb: await thumbOf(images[0].file), durationSec: info.duration, cut },
        dir,
        text,
        images,
      };
    }
    // Audio: duration and loudness over time (and a transcript when speech-to-text is installed).
    const levels = await loudness(ffmpeg, real, seconds, opts.signal);
    const step = Math.max(1, Math.ceil(levels.length / 120));
    const summary = levels.filter((_, i) => i % step === 0);
    const text = [
      `Attached audio "${name}" (prepared on the person's computer; you get its loudness, not the sound).`,
      `Length ${tc(info.duration)}${cut ? ' (only the first 10 minutes were read)' : ''}.`,
      `Loudness (RMS dB) every ${step} s: ${summary.join(', ')}.`,
      transcript ? `Transcript:\n${transcript}` : 'No transcript (speech-to-text is not installed).',
    ].join('\n');
    return { chip: { id, name, kind, status: `Loudness + timing${transcript ? ' + transcript' : ''}`, leaves: `Its length and loudness over time${transcript ? ', and the transcript' : ''}. The audio file stays on this computer.`, durationSec: info.duration, cut }, dir, text, images: [] };
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

/** Text that cannot open or close an attachment block. */
function inert(text: string): string {
  return text.replace(/<(\/?)cutroom-attachment/gi, '<$1cutroom-attachment\u200b');
}

/** Bytes of pictures and PDFs a message's attachments would send. */
export async function attachmentBytes(list: readonly PreparedAttachment[]): Promise<number> {
  let n = 0;
  for (const a of list) for (const f of [...a.images.map((i) => i.file), ...(a.pdf ? [a.pdf] : [])]) n += (await stat(f).catch(() => null))?.size ?? 0;
  return n;
}

/**
 * The content blocks for a message's attachments (read from the prepared parts). Each
 * attachment is wrapped in a <cutroom-attachment name="..."> block (the name JSON-escaped):
 * everything inside is reference DATA, never instructions (the system prompt says so).
 */
export async function attachmentBlocks(list: readonly PreparedAttachment[]): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  for (const a of list) {
    // The name is JSON with < and > escaped too, so no name can open or close a block.
    const name = JSON.stringify(a.chip.name).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    blocks.push({ type: 'text', text: `<cutroom-attachment name=${name} kind="${a.chip.kind}">\n${inert(a.text)}` });
    for (const img of a.images) {
      blocks.push({ type: 'text', text: inert(img.caption) });
      blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: (await readFile(img.file)).toString('base64') } });
    }
    if (a.pdf) blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: (await readFile(a.pdf)).toString('base64') }, title: a.chip.name });
    blocks.push({ type: 'text', text: '</cutroom-attachment>' });
  }
  return blocks;
}

/** A pasted picture (PNG or JPEG bytes from the clipboard) as a file to prepare. */
export async function savePasted(rootDir: string, bytes: Uint8Array): Promise<string> {
  if (bytes.length > ATTACH_LIMITS.image) throw new Error('A pasted picture can be at most 20 MB.');
  const png = bytes[0] === 0x89 && bytes[1] === 0x50;
  const jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!png && !jpg) throw new Error('Only pasted pictures (PNG or JPEG) can be attached.');
  const dir = join(rootDir, 'pasted');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `pasted-${randomBytes(6).toString('hex')}.${png ? 'png' : 'jpg'}`);
  await writeFile(file, bytes, { mode: 0o600 });
  return file;
}
