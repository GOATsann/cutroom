import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import type { RenderMachine } from '../../shared/machines';
import type { TranscriptWord } from '../../core/captions';
import type { RenderJob } from '../animation/renders';
import type { CutoutFiles } from '../../shared/cutout';
import { cutoutFiles, type CutoutRequest } from '../cutout/job';
import type { RenderEvents, RenderStep, RenderTarget, StepVideo } from '../export/target';
import type { Loudness, LoudnessTarget } from '../export/loudness';
import type { TranscribeResult } from '../stt/run';
import { findTool, FORMAT_WHITELIST } from '../ffprobe';
import { spawnTool } from '../guardedSpawn';
import { soundMap } from '../soundStream';
import { cleanRemoteText } from './protocol';
import { mbText } from './units';
import { cutSegment, type Segment } from './segment';
import type { RemoteIo, RemoteRunner, RemoteSession, JobFile } from './remote';
import { ResultError, checkLength, type ExpectedOutput } from './validate';

/**
 * Each Cutroom job type, sent to a render machine. Only what a job needs is uploaded:
 *
 * - an animation: its recipe and the project files it names;
 * - Remove background: the part of the clip's source file its frames need (segment.ts; a still goes whole),
 *   and the request (frames, rate, colours); the mattes and the preview copy come back;
 * - auto captions: only the sound of the range, cut on this computer to 16 kHz mono (a few hundred
 *   kB a minute), never the picture;
 * - an export: the files its steps read (sources, Cutroom's own work files), with every path in its
 *   arguments and lists rewritten to the job folder ("@JOB@", which the worker fills in).
 *
 * Every result is checked before it is used (validate.ts): the expected files only, size, type, hash,
 * and here the length: frames of a picture by this computer's ffprobe, seconds of an export.
 */

const GB = 1024 ** 3;

/** Frames (packets of the first video stream) and seconds of a file, by this computer's ffprobe. */
export function probeLength(path: string): Promise<{ frames: number | null; seconds: number | null }> {
  const ffprobe = findTool('ffprobe');
  if (!ffprobe) return Promise.resolve({ frames: null, seconds: null });
  return new Promise((resolve) => {
    execFile(
      ffprobe,
      ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets:format=duration', '-of', 'json', `file:${path}`],
      { timeout: 120_000, maxBuffer: 1024 * 1024 },
      (err, out) => {
        if (err) return resolve({ frames: null, seconds: null });
        try {
          const j = JSON.parse(out) as { streams?: { nb_read_packets?: string }[]; format?: { duration?: string } };
          const f = Number(j.streams?.[0]?.nb_read_packets);
          const s = Number(j.format?.duration);
          resolve({ frames: Number.isFinite(f) ? f : null, seconds: Number.isFinite(s) ? s : null });
        } catch {
          resolve({ frames: null, seconds: null });
        }
      },
    );
  });
}

/** A file name for the machine: "in-3.mov" (the source's own name never leaves this computer). */
export function inputName(i: number, file: string): string {
  const ext = extname(file).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 8);
  return `in-${i}${/^\.[a-z0-9]+$/.test(ext) ? ext : ''}`;
}

/** Move a file into place, across disks too (copy, then delete: a rename can't cross volumes). */
export async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
}

async function moveInto(from: string, to: string): Promise<void> {
  await rm(to, { force: true });
  await moveFile(from, to);
}

// ---------------------------------------------------------------- animations

export async function remoteAnimation(runner: RemoteRunner, m: RenderMachine, job: RenderJob, io: RemoteIo & { downloadDir: string }): Promise<void> {
  const r = job.recipe;
  const inputs: JobFile[] = job.assets.map((a, i) => ({ local: a.file, name: inputName(i, a.file) }));
  const raw = r.frames * r.width * r.height * 4;
  const expected: ExpectedOutput[] = [
    { name: 'anim.webm', kind: 'webm', maxBytes: Math.min(GB, Math.max(1024 * 1024, raw / 8)) },
    { name: 'anim.mov', kind: 'mov', maxBytes: Math.max(64 * 1024 * 1024, raw * 2) },
  ];
  const { files } = await runner.run(
    m,
    {
      type: 'animation',
      parts: ['animation'],
      // Without Chrome's sandbox only when the person said yes for this machine (asked once, at Test).
      job: { type: 'animation', allowNoSandbox: m.animationsWithoutSandbox === true, recipe: { code: r.code, width: r.width, height: r.height, fps: r.fps, frames: r.frames, transparent: r.transparent, props: r.props }, assets: job.assets.map((a, i) => ({ path: a.path, file: `@JOB@/in/${inputs[i].name}` })) },
      inputs,
      expected,
      downloadDir: io.downloadDir,
      timeoutMs: 120_000 + r.frames * 1500 + 30 * 60_000,
    },
    io,
  );
  try {
    for (const f of [files.get('anim.webm')!, files.get('anim.mov')!]) checkLength(await probeLength(f), { frames: r.frames });
    await moveInto(files.get('anim.webm')!, job.webm);
    await moveInto(files.get('anim.mov')!, job.master);
  } finally {
    await rm(io.downloadDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- remove background

export async function remoteCutout(runner: RemoteRunner, m: RenderMachine, r: CutoutRequest, dir: string, io: RemoteIo & { downloadDir: string }): Promise<CutoutFiles> {
  const name = inputName(0, r.path);
  const still = Boolean(r.still);
  const frames = r.to - r.from;
  // Only the frames' part of the file (segment.ts), next to the downloads (its folder is the job's own).
  const segDir = `${io.downloadDir}-seg`;
  await mkdir(segDir, { recursive: true, mode: 0o700 });
  const whole = (await stat(r.path)).size;
  const cut = still ? null : await cutSegment(r.path, Math.floor(r.from / r.fps) - 1, (r.to + 2) / r.fps, join(segDir, name), io.signal).catch(() => null);
  // (A segment that saves little is not worth it: the whole file then.)
  const seg = cut && cut.bytes < whole * 0.9 ? cut : null;
  if (seg) io.note?.(`Sending ${mbText(seg.bytes)}, the used part of a ${mbText(whole)} file`);
  const expected: ExpectedOutput[] = still
    ? [
        { name: 'preview.png', kind: 'png', maxBytes: 512 * 1024 * 1024 },
        { name: 'matte.png', kind: 'png', maxBytes: 128 * 1024 * 1024 },
      ]
    : [
        { name: 'preview.webm', kind: 'webm', maxBytes: 8 * GB },
        { name: 'matte.mkv', kind: 'mkv', maxBytes: 8 * GB },
      ];
  const { files } = await runner.run(
    m,
    { type: 'cutout', parts: ['cutout'], job: { type: 'cutout', request: { ...r, path: `@JOB@/in/${name}`, toneMap: null, ...(seg ? { shiftSec: seg.shiftSec } : {}) } }, inputs: [{ local: seg?.file ?? r.path, name }], expected, downloadDir: io.downloadDir, timeoutMs: 6 * 3600_000 },
    io,
  ).finally(() => rm(segDir, { recursive: true, force: true }).catch(() => undefined));
  try {
    const out = cutoutFiles(r, dir);
    const preview = files.get(still ? 'preview.png' : 'preview.webm')!;
    const matte = files.get(still ? 'matte.png' : 'matte.mkv')!;
    if (!still) for (const f of [preview, matte]) checkLength(await probeLength(f), { frames });
    await mkdir(dir, { recursive: true });
    await moveInto(matte, out.matte);
    await moveInto(preview, out.preview);
    return out;
  } finally {
    await rm(io.downloadDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- auto captions

export interface RemoteCaptionsRequest {
  file: string;
  from: number;
  to: number;
  language: string;
  keywords: string;
  model: string;
}

/** Cut the sound of [from, to) to a small 16 kHz mono WAV on this computer (the only thing sent). */
export async function cutAudio(file: string, from: number, to: number, out: string, signal: AbortSignal): Promise<void> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) throw new Error('ffmpeg was not found.');
  const sound = await soundMap(file);
  return new Promise((resolve, reject) => {
    const child = spawnTool(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-ss', from.toFixed(6), '-t', Math.max(0.05, to - from).toFixed(6), '-i', `file:${file}`, '-vn', '-sn', '-dn', ...sound, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', `file:${out}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 1000) err += d.toString();
    });
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      signal.removeEventListener('abort', kill);
      if (signal.aborted) reject(new Error('Stopped.'));
      else if (code === 0) resolve();
      else reject(new Error(`The sound could not be read (${err.trim().slice(0, 200)}).`));
    });
  });
}

/** A transcript from a machine, checked: words with text and times inside the range (shifted to the file's own times). */
export function checkTranscript(raw: unknown, from: number, to: number): { language: string; words: TranscriptWord[]; unheard?: [number, number][]; audioSec: number; tookSec: number } {
  if (!raw || typeof raw !== 'object') throw new ResultError('The render machine sent no transcript.');
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.words) || o.words.length > 200_000) throw new ResultError('The render machine sent a transcript Cutroom can\'t read.');
  const span = to - from;
  const words: TranscriptWord[] = [];
  for (const w of o.words) {
    const x = (w ?? {}) as Record<string, unknown>;
    if (typeof x.text !== 'string' || typeof x.start !== 'number' || typeof x.end !== 'number' || !Number.isFinite(x.start) || !Number.isFinite(x.end)) throw new ResultError('The render machine sent a transcript Cutroom can\'t read.');
    if (x.start < -0.5 || x.end > span + 1 || x.end < x.start) throw new ResultError('The render machine sent word times outside the clip.');
    // eslint-disable-next-line no-control-regex
    const text = x.text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 200);
    words.push({ text, start: Math.max(0, x.start) + from, end: Math.max(0, x.end) + from });
  }
  const language = typeof o.language === 'string' && /^[a-z]{2,3}(-[a-z]{2,4})?$|^auto$/.test(o.language) ? o.language : 'auto';
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  // Voice without words (a machine with an older Cutroom sends none): stretches inside the range, at most 500.
  const unheard: [number, number][] = [];
  if (Array.isArray(o.unheard)) {
    for (const u of o.unheard.slice(0, 500)) {
      if (!Array.isArray(u) || typeof u[0] !== 'number' || typeof u[1] !== 'number' || !Number.isFinite(u[0]) || !Number.isFinite(u[1])) continue;
      if (u[0] < -0.5 || u[1] > span + 1 || u[1] < u[0]) continue;
      unheard.push([Math.max(0, u[0]) + from, Math.max(0, u[1]) + from]);
    }
  }
  return { language, words, ...(unheard.length ? { unheard } : {}), audioSec: num(o.audioSec), tookSec: num(o.tookSec) };
}

export async function remoteCaptions(runner: RemoteRunner, m: RenderMachine, r: RemoteCaptionsRequest, io: RemoteIo & { downloadDir: string }): Promise<TranscribeResult> {
  const wav = join(io.downloadDir, 'audio.wav');
  await rm(io.downloadDir, { recursive: true, force: true });
  await mkdir(io.downloadDir, { recursive: true, mode: 0o700 });
  try {
    await cutAudio(r.file, r.from, r.to, wav, io.signal);
    const { result } = await runner.run(
      m,
      { type: 'captions', parts: ['captions'], job: { type: 'captions', file: '@JOB@/in/audio.wav', language: r.language, prompt: r.keywords, model: r.model }, inputs: [{ local: wav, name: 'audio.wav' }], expected: [], downloadDir: join(io.downloadDir, 'out'), timeoutMs: 6 * 3600_000 },
      io,
    );
    return checkTranscript(result, r.from, r.to);
  } finally {
    await rm(io.downloadDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- exports

const inside = (dir: string, p: string) => {
  const rel = relative(dir, p);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : null;
};

/** A concat list's line ("file '<path>'"), as plan.ts writes it. */
const LIST_LINE = /^file '((?:[^']|'\\'')*)'$/;
const unq = (s: string) => s.replace(/'\\''/g, "'");
const listQ = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The part of each source file that these steps read, in seconds of the file: from the first -ss to
 * the last end, which is its -t or the end the step gives for that input (`ends`). Null: all of it.
 */
export function usedParts(steps: readonly { args: readonly string[]; ends?: readonly (number | undefined)[] }[], isSource: (path: string) => boolean): Map<string, { from: number; to: number } | null> {
  const parts = new Map<string, { from: number; to: number } | null>();
  for (const { args, ends } of steps) {
    let ss = NaN;
    let t = NaN;
    let input = 0;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '-ss') ss = Number(args[i + 1]);
      else if (args[i] === '-t') t = Number(args[i + 1]);
      else if (args[i] === '-i') {
        const a = args[i + 1] ?? '';
        const p = a.startsWith('file:') ? a.slice(5) : '';
        const to = Number.isFinite(t) ? ss + t : ends?.[input] ?? NaN;
        if (p && isAbsolute(p) && isSource(p)) {
          const had = parts.get(p);
          const part = Number.isFinite(ss) && Number.isFinite(to) ? { from: ss, to } : null;
          parts.set(p, had === null || !part ? null : had ? { from: Math.min(had.from, part.from), to: Math.max(had.to, part.to) } : part);
        }
        ss = NaN;
        t = NaN;
        input += 1;
      }
    }
  }
  return parts;
}

/**
 * An export's steps on a render machine: the first call opens a job (kept for the export's later
 * calls: the loudness pass and its final step), each call sends the files its steps read that are not
 * there yet and runs the steps; the finished file comes back into the export's temporary file.
 */
export class RemoteExportTarget implements RenderTarget {
  readonly name: string;
  private session: RemoteSession | null = null;
  private readonly names = new Map<string, string>();
  private inputs = 0;
  /** Source files sent as their used part (segment.ts), by local path; null: sent whole. */
  private readonly segs = new Map<string, Segment | null>();

  constructor(
    private readonly runner: RemoteRunner,
    private readonly m: RenderMachine,
    private readonly o: { workDir: string; fps: number; downloadDir: string; note?(text: string | null): void },
  ) {
    this.name = m.name;
  }

  /** A local path in the job folder: Cutroom's work files keep a flat name under work/, every other file is an input. */
  private mapPath(p: string, input: boolean, uploads: JobFile[]): string {
    const known = this.names.get(p);
    if (known) return known;
    const rel = inside(this.o.workDir, p);
    let mapped: string;
    if (rel && !input) mapped = `@JOB@/work/${rel.split(sep).join('-').replace(/[^A-Za-z0-9._-]/g, '_')}`;
    else if (rel && /\.(txt|graph)$/.test(rel)) mapped = `@JOB@/work/${rel.split(sep).join('-').replace(/[^A-Za-z0-9._-]/g, '_')}`;
    else {
      const name = inputName(this.inputs++, p);
      uploads.push({ local: this.segs.get(p)?.file ?? p, name });
      mapped = `@JOB@/in/${name}`;
    }
    this.names.set(p, mapped);
    return mapped;
  }

  /** A list or graph, with every local path in it rewritten (lines of a concat list one by one). */
  private rewriteText(content: string, uploads: JobFile[]): string {
    return content
      .split('\n')
      .map((line) => {
        const m = LIST_LINE.exec(line);
        if (m) return `file ${listQ(this.mapPath(unq(m[1]), !inside(this.o.workDir, unq(m[1])), uploads))}`;
        let out = line;
        for (const [local, mapped] of this.names) out = out.split(local).join(mapped);
        return out;
      })
      .join('\n');
  }

  /** One step's arguments and files, for the machine. */
  private async mapStep(step: RenderStep, built: { args: readonly string[]; files: readonly { path: string; content: string }[] }, uploads: JobFile[], finals: string[]): Promise<{ args: string[]; frames: number; files: { name: string; content: string }[]; video?: StepVideo }> {
    const files: { name: string; content: string }[] = [];
    const textFile = async (path: string, content?: string) => {
      const mapped = this.mapPath(path, true, uploads);
      const text = this.rewriteText(content ?? (await readFile(path, 'utf8')), uploads);
      files.push({ name: mapped.slice('@JOB@/work/'.length), content: text });
      return mapped;
    };
    const written = new Map(built.files.map((f) => [f.path, f.content]));
    const args: string[] = [];
    let ssAt = -1;
    for (let i = 0; i < built.args.length; i += 1) {
      const a = built.args[i];
      const prev = built.args[i - 1];
      if (a === '-ss') ssAt = args.length;
      const isPath = a.startsWith('file:') ? a.slice(5) : isAbsolute(a) && (prev === '-/filter_complex' || prev === '-filter_complex_script') ? a : null;
      if (!isPath) {
        args.push(a);
        continue;
      }
      const p = isPath;
      const prefix = a.startsWith('file:') ? 'file:' : '';
      const input = prev === '-i' || !prefix;
      if (prev === '-i') {
        // (The next input's options start after this one.)
        const at = ssAt;
        ssAt = -1;
        if (/\.(txt|graph)$/.test(p) || written.has(p)) {
          args.push(prefix + (await textFile(p, written.get(p))));
          continue;
        }
        args.push(prefix + this.mapPath(p, true, uploads));
        // A segment: the machine seeks to the same moment in it (its times are the file's minus the shift).
        const seg = this.segs.get(p);
        if (seg && at >= 0) args[at + 1] = Math.max(0, Number(args[at + 1]) - seg.shiftSec).toFixed(6);
      } else if (input) args.push(prefix + (/\.(txt|graph)$/.test(p) || written.has(p) ? await textFile(p, written.get(p)) : this.mapPath(p, true, uploads)));
      else if (!inside(this.o.workDir, p)) {
        // The export's own file: written under out/, brought back after this call.
        this.names.set(p, '@JOB@/out/export.mp4');
        finals.push(p);
        args.push(`${prefix}@JOB@/out/export.mp4`);
      } else args.push(prefix + this.mapPath(p, false, uploads));
    }
    // `video`: the machine picks its own encoder for the segment and may run segments side by side (recipe version 2).
    return { args, frames: step.frames, files, ...(step.video ? { video: step.video } : {}) };
  }

  private async open(signal: AbortSignal): Promise<RemoteSession> {
    if (this.session) return this.session;
    await this.runner.installer.ensure(this.m, ['ffmpeg'], { signal, note: (t) => this.o.note?.(t) });
    this.session = this.runner.session(this.m, 'export');
    return this.session;
  }

  async render(steps: readonly RenderStep[], frames: number, events: RenderEvents, signal: AbortSignal): Promise<void> {
    const s = await this.open(signal);
    const uploads: JobFile[] = [];
    const finals: string[] = [];
    const built = steps.map((st) => (st.build ? st.build() : { args: st.args ?? [], files: [] }));
    await this.cutSegments(usedParts(built, (p) => !inside(this.o.workDir, p) && !this.segs.has(p)), signal);
    const mapped = [];
    for (const [i, step] of steps.entries()) mapped.push(await this.mapStep(step, built[i], uploads, finals));
    // Work files an earlier call made on the machine are there already; only real local files go.
    const send: JobFile[] = [];
    for (const u of uploads) if ((await stat(u.local).catch(() => null))?.isFile()) send.push(u);
    if (send.length) await s.put(send, { signal, note: (t) => this.o.note?.(t) });
    const recipe = `step-${Math.floor(Math.random() * 1e9)}.json`;
    // v 2: steps may carry `video`. A worker that does not know it renders the steps as sent (the reference encoder), in order.
    await s.putJson(recipe, { type: 'export', v: 2, steps: mapped, frames, ...(process.env.CUTROOM_RM_FORCE_CPU === '1' ? { cpu: true } : {}) }, signal);
    const r = await s.exec(recipe, { signal, progress: (p) => events.progress(Math.min(frames, Math.round(p * frames))) });
    if (finals.length) {
      const out = r.outputs.find((x) => x.name === 'export.mp4');
      if (!out) throw new ResultError(`${this.m.name} did not send the export back.`);
      // At most 8 MB a frame (far above any quality setting at 8K), and never over 256 GB.
      const got = await s.get([out], [{ name: 'export.mp4', kind: 'mp4', maxBytes: Math.min(256 * GB, Math.max(256 * 1024 ** 2, frames * 8 * 1024 ** 2)) }], this.o.downloadDir, { signal, note: (t) => this.o.note?.(t) });
      checkLength(await probeLength(got.get('export.mp4')!), { seconds: frames / this.o.fps, fps: this.o.fps });
      for (const f of finals) await moveInto(got.get('export.mp4')!, f);
      this.o.note?.(null);
    }
    events.progress(frames);
  }

  /**
   * Source files read only in part (`usedParts`): the union of those parts is
   * cut as one segment (segment.ts) and sent instead of the file. Decided at the first call (the later
   * calls of an export read only Cutroom's own work files).
   */
  private async cutSegments(windows: ReadonlyMap<string, { from: number; to: number } | null>, signal: AbortSignal): Promise<void> {
    if (!windows.size) return;
    const dir = `${this.o.downloadDir}-seg`;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let sent = 0;
    let whole = 0;
    for (const [p, w] of windows) {
      const size = (await stat(p).catch(() => null))?.size ?? 0;
      whole += size;
      this.o.note?.(`Cutting the used part of ${p.split(sep).pop()}`);
      const seg = w ? await cutSegment(p, w.from, w.to, join(dir, inputName(this.segs.size, p)), signal).catch(() => null) : null;
      // A segment that saves little is not worth it: the whole file then.
      this.segs.set(p, seg && seg.bytes < size * 0.9 ? seg : null);
      sent += this.segs.get(p)?.bytes ?? size;
    }
    this.o.note?.(sent < whole ? `Sending ${mbText(sent)}, the used parts of ${mbText(whole)} of footage` : null);
  }

  /** The loudness pass's measurement, on the machine (the segments are there). */
  async measureMix(listFile: string, target: LoudnessTarget, signal: AbortSignal): Promise<Loudness | null> {
    const s = await this.open(signal);
    const uploads: JobFile[] = [];
    const list = this.mapPath(listFile, true, uploads);
    const content = this.rewriteText(await readFile(listFile, 'utf8'), uploads);
    const recipe = `measure-${Math.floor(Math.random() * 1e9)}.json`;
    await s.putJson(recipe, { type: 'measure', list, target, files: [{ name: list.slice('@JOB@/work/'.length), content }] }, signal);
    const r = await s.exec(recipe, { signal });
    const v = r.result as Loudness | null;
    return v && typeof v === 'object' && ['i', 'tp', 'lra', 'thresh'].every((k) => typeof (v as unknown as Record<string, unknown>)[k] === 'number') ? v : null;
  }

  async close(): Promise<void> {
    await this.session?.close();
    this.session = null;
    await rm(this.o.downloadDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(`${this.o.downloadDir}-seg`, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- Claude's commands

export interface CommandJob {
  command: string;
  /** Local files to send (the project's), by the name the command sees in in/. */
  files: { local: string; name: string }[];
  /** Files the command writes into out/ that come back. */
  outputs: string[];
  timeoutMs?: number;
}

export async function remoteCommand(runner: RemoteRunner, m: RenderMachine, job: CommandJob, io: RemoteIo & { downloadDir: string }): Promise<{ exitCode: number; output: string; files: Map<string, string> }> {
  const { files, result } = await runner.run(
    m,
    {
      type: 'command',
      parts: ['ffmpeg'],
      job: { type: 'command', command: job.command, timeoutMs: job.timeoutMs },
      inputs: job.files,
      expected: job.outputs.map((name) => ({ name, kind: 'any' as const, maxBytes: 4 * GB, optional: true })),
      ignoreExtra: true,
      downloadDir: io.downloadDir,
      timeoutMs: (job.timeoutMs ?? 3600_000) + 60_000,
    },
    io,
  );
  const r = (result ?? {}) as Record<string, unknown>;
  return { exitCode: typeof r.exitCode === 'number' ? r.exitCode : -1, output: typeof r.output === 'string' ? r.output.split('\n').map((l) => cleanRemoteText(l, 400)).join('\n').slice(-6000) : '', files };
}
