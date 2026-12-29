/**
 * The audio kit's work on files: decoding sound for voice detection and beat detection,
 * Enhance voice copies, and the bundled sound effects. The rules themselves are in the core
 * (core/audioKit.ts); this only runs ffmpeg and caches what it made. Used by the editor (IPC), the
 * export job and agents (app and headless server).
 */
import { constants as fsc, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ACTIVITY_HOP, ENHANCE_FILTERS, detectBeats, speechSpans, type BeatResult } from '../core/audioKit';
import { SYNC_MAX_SEC, SYNC_RATE, SoundPrinter, lineUpSounds, type SoundPrint } from '../core/soundSync';
import { soundEffect, soundEffectFile } from '../shared/sfx';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { spawnTool } from './guardedSpawn';
import { pruneProxies } from './reverseProxy';
import { soundMap, soundStreamOf } from './soundStream';

/** Longest stretch decoded for voice detection (4 hours) and for beats (10 minutes). */
const SPEECH_MAX_SEC = 4 * 3600;
const BEATS_MAX_SEC = 600;
const SPEECH_RATE = 16000;
const BEATS_RATE = 22050;
/** A decode or a copy that sends nothing for this long is stopped (long files keep going while data flows). */
const STALL_MS = 60_000;
/** And none runs longer than this, whatever the file. */
const DECODE_MAX_MS = 60 * 60_000;
const ENHANCE_TIMEOUT_MS = 2 * 60 * 60_000;

// ------------------------------------------------------------------ shared jobs

interface SharedEntry<T> {
  promise: Promise<T | null>;
  controller: AbortController;
  users: number;
  settled: boolean;
}

/**
 * Jobs several callers wait for (the preview, an export, an agent): each runs on its own controller,
 * stopped only when every caller has left (each caller's own signal). A finished result is kept
 * (`keep`), a failed one (null) is forgotten so the next caller tries again.
 */
export class SharedJobs<T> {
  private readonly jobs = new Map<string, SharedEntry<T>>();
  constructor(private readonly keep: boolean) {}

  run(key: string, work: (signal: AbortSignal) => Promise<T | null>, signal?: AbortSignal): Promise<T | null> {
    if (signal?.aborted) return Promise.resolve(null);
    let e = this.jobs.get(key);
    if (!e) {
      const controller = new AbortController();
      const entry: SharedEntry<T> = { promise: Promise.resolve(null), controller, users: 0, settled: false };
      entry.promise = work(controller.signal)
        .catch(() => null)
        .then((v) => {
          entry.settled = true;
          if ((v === null || !this.keep) && this.jobs.get(key) === entry) this.jobs.delete(key);
          return v;
        });
      this.jobs.set(key, entry);
      e = entry;
    }
    const entry = e;
    entry.users += 1;
    return new Promise<T | null>((done) => {
      let left = false;
      const leave = () => {
        if (left) return;
        left = true;
        entry.users -= 1;
        // The last caller left a job still running: it stops, and the next caller starts it again.
        if (entry.users <= 0 && !entry.settled) {
          entry.controller.abort();
          if (this.jobs.get(key) === entry) this.jobs.delete(key);
        }
      };
      const onAbort = () => {
        leave();
        done(null);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      void entry.promise.then((v) => {
        signal?.removeEventListener('abort', onAbort);
        if (left) return;
        leave();
        done(v);
      });
    });
  }

  /** How many jobs are kept or running (tests). */
  get size(): number {
    return this.jobs.size;
  }
}

// ------------------------------------------------------------------ decoding

/**
 * Run ffmpeg decoding a file's sound to mono 32-bit float samples, handing each chunk to `onData`
 * as it comes (nothing is kept here). Stopped when it sends nothing for STALL_MS, after
 * DECODE_MAX_MS, or on the signal. Resolves true when it finished. `keepTime` fills in a late start
 * and gaps with silence, so sample n is always the sound at n / sampleRate in the file.
 */
/** ffmpeg arguments of decodeStream. `sound`: which sound stream, when it is not the file's first (soundStream.ts soundMap). */
export function decodeArgs(path: string, sampleRate: number, maxSec: number, keepTime: boolean, sound: readonly string[] = []): string[] {
  return ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-i', `file:${path}`, '-t', String(maxSec), '-vn', '-sn', '-dn', ...sound, ...(keepTime ? ['-af', 'aresample=async=1:first_pts=0'] : []), '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'];
}

async function decodeStream(path: string, sampleRate: number, maxSec: number, onData: (samples: Float32Array) => void, signal?: AbortSignal, keepTime = false): Promise<boolean> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg || !isAbsolute(path) || signal?.aborted) return false;
  const args = decodeArgs(path, sampleRate, maxSec, keepTime, await soundMap(path));
  return new Promise((done) => {
    if (signal?.aborted) {
      done(false);
      return;
    }
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let carry: Buffer | null = null;
    let stall = setTimeout(() => child.kill('SIGKILL'), STALL_MS);
    const total = setTimeout(() => child.kill('SIGKILL'), DECODE_MAX_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      clearTimeout(stall);
      stall = setTimeout(() => child.kill('SIGKILL'), STALL_MS);
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 4);
      carry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null;
      if (!usable) return;
      // Read as floats through one copy of the chunk (a pipe's buffers need not be 4-byte aligned).
      const f = new Float32Array(usable / 4);
      new Uint8Array(f.buffer).set(buf.subarray(0, usable));
      onData(f);
    });
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    const finish = (ok: boolean) => {
      clearTimeout(stall);
      clearTimeout(total);
      signal?.removeEventListener('abort', onAbort);
      done(ok && !signal?.aborted);
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

/**
 * 10 ms RMS levels (dBFS) computed while the samples stream in: the same numbers as the core's
 * rmsLevels on the whole file, without keeping the file.
 */
export class RmsStream {
  private readonly levels: number[] = [];
  private sum = 0;
  private count = 0;
  private readonly n: number;
  constructor(sampleRate: number, hop = ACTIVITY_HOP) {
    this.n = Math.max(1, Math.round(sampleRate * hop));
  }
  push(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i += 1) {
      this.sum += samples[i] * samples[i];
      this.count += 1;
      if (this.count === this.n) this.flush();
    }
  }
  private flush(): void {
    const rms = Math.sqrt(this.sum / Math.max(1, this.count));
    this.levels.push(rms > 1e-6 ? 20 * Math.log10(rms) : -120);
    this.sum = 0;
    this.count = 0;
  }
  finish(): Float32Array {
    if (this.count > 0) this.flush();
    return Float32Array.from(this.levels);
  }
}

/** Decode a file's sound to mono samples into one Float32Array (beats: at most BEATS_MAX_SEC); null when it cannot. */
export async function decodeMono(path: string, sampleRate: number, maxSec: number, signal?: AbortSignal): Promise<Float32Array | null> {
  let out = new Float32Array(Math.min(sampleRate * maxSec, sampleRate * 60));
  let n = 0;
  const ok = await decodeStream(
    path,
    sampleRate,
    maxSec,
    (s) => {
      if (n + s.length > out.length) {
        const bigger = new Float32Array(Math.min(sampleRate * maxSec + 1, Math.max(out.length * 2, n + s.length)));
        bigger.set(out.subarray(0, n));
        out = bigger;
      }
      out.set(s.subarray(0, Math.max(0, Math.min(s.length, out.length - n))), n);
      n = Math.min(out.length, n + s.length);
    },
    signal,
  );
  return ok ? out.subarray(0, n) : null;
}

const speechJobs = new SharedJobs<[number, number][]>(true);
const beatJobs = new SharedJobs<BeatResult>(true);

/** Where the voice is in a file, in seconds (core speechSpans on 10 ms RMS of 16 kHz mono), shared and kept per file identity. */
export function speechOf(path: string, stamp: string, signal?: AbortSignal): Promise<[number, number][] | null> {
  return speechJobs.run(
    `${path}|${stamp}`,
    async (s) => {
      const rms = new RmsStream(SPEECH_RATE);
      const ok = await decodeStream(path, SPEECH_RATE, SPEECH_MAX_SEC, (x) => rms.push(x), s);
      return ok ? speechSpans(rms.finish(), ACTIVITY_HOP) : null;
    },
    signal,
  );
}

/** Beats in a file (core detectBeats on 22.05 kHz mono, first 10 minutes), shared and kept per file identity. */
export function beatsOf(path: string, stamp: string, signal?: AbortSignal): Promise<BeatResult | null> {
  return beatJobs.run(
    `${path}|${stamp}`,
    async (s) => {
      const pcm = await decodeMono(path, BEATS_RATE, BEATS_MAX_SEC, s);
      return pcm ? detectBeats(pcm, BEATS_RATE) : null;
    },
    signal,
  );
}

/**
 * Sync by audio: where each file's recording starts on the first one's clock, in seconds (null: no
 * clear match, or its sound can't be read). See core/soundSync.ts.
 */
export function soundStarts(paths: readonly string[], signal?: AbortSignal): Promise<(number | null)[] | null> {
  // One at a time, whoever asks: a sync reads whole files and keeps what it heard in memory.
  const job = lastSync.then(() => (signal?.aborted ? null : listenAndMatch(paths, signal)));
  lastSync = job.catch(() => undefined);
  return job;
}

let lastSync: Promise<unknown> = Promise.resolve();

async function listenAndMatch(paths: readonly string[], signal?: AbortSignal): Promise<(number | null)[] | null> {
  const prints: (SoundPrint | null)[] = [];
  for (const path of paths) {
    const printer = new SoundPrinter();
    const ok = await decodeStream(path, SYNC_RATE, SYNC_MAX_SEC, (x) => printer.push(x), signal, true);
    if (signal?.aborted) return null;
    prints.push(ok ? printer.finish() : null);
  }
  return lineUpSounds(prints, () => new Promise((next) => setImmediate(next)));
}

// ------------------------------------------------------------------ Enhance voice copies

/** The copy's format: lossless, 48 kHz stereo. In the file name's key, with the filters and a version. */
const ENHANCE_OUTPUT = ['-ar', '48000', '-ac', '2', '-c:a', 'flac', '-f', 'flac'];
/** Version 2: the filters' delay is taken out (version 1 copies played 25 ms late). */
const ENHANCE_VERSION = 2;
const ENHANCE_RATE = 48000;
/** The Enhance copies folder is kept under this size (oldest first; copies in use stay). */
export const ENHANCE_CACHE_BYTES = 4 * 1024 ** 3;
export const ENHANCED_PATTERN = /^enhanced-[0-9a-f]{24}\.flac$/;

let delayJob: Promise<number> | null = null;

/**
 * How many samples (at 48 kHz) ENHANCE_FILTERS delay the sound (afftdn's window: 1200 with
 * FFmpeg 7 and 8), measured once on a click so another ffmpeg's filters are measured too.
 */
export function enhanceDelay(): Promise<number> {
  delayJob ??= (async () => {
    const ffmpeg = findTool('ffmpeg');
    if (!ffmpeg) return 0;
    const at = ENHANCE_RATE;
    const samples: number[] = [];
    const ok = await new Promise<boolean>((done) => {
      const args = ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `aevalsrc='0.5*between(n\\,${at}\\,${at + 9})':s=${ENHANCE_RATE}:d=2`, '-af', ENHANCE_FILTERS.join(','), '-f', 'f32le', '-ac', '1', 'pipe:1'];
      const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('error', () => done(false));
      child.on('close', (code) => {
        clearTimeout(timer);
        const all = Buffer.concat(chunks);
        for (let i = 0; i + 4 <= all.length; i += 4) samples.push(all.readFloatLE(i));
        done(code === 0);
      });
    });
    if (!ok) return 0;
    const first = samples.findIndex((x, i) => i >= at - ENHANCE_RATE / 10 && Math.abs(x) > 0.02);
    return first >= at ? first - at : 0;
  })();
  return delayJob;
}

/**
 * The ffmpeg arguments of an Enhance voice copy: the file's sound at 48 kHz through ENHANCE_FILTERS,
 * then `delay` samples taken off its start (and added at its end), so every sound stays at its time.
 */
export function enhanceArgs(input: string, output: string, delay: number, stream = 0): string[] {
  if (!isAbsolute(input) || !isAbsolute(output)) throw new Error('ffmpeg needs absolute paths.');
  const d = Math.max(0, Math.round(delay));
  const realign = d > 0 ? [`apad=pad_len=${d}`, `atrim=start_sample=${d}`, 'asetpts=PTS-STARTPTS'] : [];
  return ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-i', `file:${input}`, '-map', `0:a:${stream}`, '-vn', '-af', [`aresample=${ENHANCE_RATE}`, ...ENHANCE_FILTERS, ...realign].join(','), ...ENHANCE_OUTPUT, `file:${output}`];
}

/** The copy's file name: the file's identity, the filters, the output settings and the version (any change makes a new copy). */
export function enhancedName(path: string, stamp: string): string {
  const key = [path, stamp, ENHANCE_FILTERS.join(','), ENHANCE_OUTPUT.join(' '), `v${ENHANCE_VERSION}`].join('|');
  return `enhanced-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.flac`;
}

const enhanceJobs = new SharedJobs<string>(false);
/** Copies this session made or used (kept when the folder is pruned). */
const enhancedInUse = new Set<string>();

/**
 * The Enhance voice copy of a file in `dir` (made once per file identity, kept): the preview plays
 * it and the export reads it, so both have exactly the same processed sound. Null when it could not be made.
 */
export function enhancedCopy(path: string, stamp: string, dir: string, signal?: AbortSignal): Promise<string | null> {
  const out = join(dir, enhancedName(path, stamp));
  return enhanceJobs.run(
    out,
    async (s) => {
      enhancedInUse.add(out);
      if (await stat(out).then((st) => st.isFile() && st.size > 0).catch(() => false)) return out;
      const ffmpeg = findTool('ffmpeg');
      if (!ffmpeg || s.aborted) return null;
      const delay = await enhanceDelay();
      // The file's sound: its first stream that can be decoded (soundStream.ts).
      const stream = await soundStreamOf(path, stamp);
      await mkdir(dir, { recursive: true });
      const part = `${out}.${randomBytes(4).toString('hex')}.part.flac`;
      const ok = await new Promise<boolean>((done) => {
        const child = spawnTool(ffmpeg, enhanceArgs(path, part, delay, stream), { stdio: ['ignore', 'ignore', 'ignore'] });
        const timer = setTimeout(() => child.kill('SIGKILL'), ENHANCE_TIMEOUT_MS);
        const onAbort = () => child.kill('SIGKILL');
        s.addEventListener('abort', onAbort);
        const finish = (v: boolean) => {
          clearTimeout(timer);
          s.removeEventListener('abort', onAbort);
          done(v && !s.aborted);
        };
        child.on('error', () => finish(false));
        child.on('close', (code) => finish(code === 0));
      });
      if (!ok) {
        await rm(part, { force: true }).catch(() => undefined);
        return null;
      }
      await rename(part, out);
      pruneProxies(dir, enhancedInUse, ENHANCE_CACHE_BYTES, ENHANCED_PATTERN);
      return out;
    },
    signal,
  );
}

/** At start: unfinished copies from a crash or a forced quit are removed. */
export async function cleanEnhancedLeftovers(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.endsWith('.part.flac')) await rm(join(dir, name), { force: true }).catch(() => undefined);
  }
}

// ------------------------------------------------------------------ sound effects

let sfxRoot: string | null | undefined;

/** Folders the bundled sound effects may be in (a release's resources, the checkout). */
export function setSoundEffectsDir(candidates: readonly string[]): void {
  sfxRoot = candidates.find((d) => existsSync(join(d, 'whoosh.ogg'))) ?? null;
}

/**
 * Where the library may be, seen from the folder of the running code: `resources/sfx` beside each
 * of the four folders above it, nearest first, then under the working folder. The code's own place
 * differs by how it runs (src/main in tests, out/main in the built app, out/main/chunks when the
 * bundler puts this file in a chunk the app and `cutroom mcp` share), and `cutroom mcp` is started
 * from any folder, so the working folder is only the last try.
 */
export function soundEffectsCandidates(codeDir: string, cwd: string = process.cwd()): string[] {
  const out: string[] = [];
  let dir = resolve(codeDir);
  for (let i = 0; i < 4; i += 1) {
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
    out.push(join(dir, 'resources', 'sfx'));
  }
  out.push(resolve(cwd, 'resources', 'sfx'));
  return out;
}

/** The library folder: set by the app, else found from this code's place (the checkout, tests, the headless server). */
export function soundEffectsDir(): string | null {
  if (sfxRoot === undefined) setSoundEffectsDir(soundEffectsCandidates(__dirname));
  return sfxRoot ?? null;
}

/** The bundled file of an effect, or null for an unknown name (or when the library was not found). */
export function soundEffectPath(name: unknown): string | null {
  const s = soundEffect(name);
  const dir = soundEffectsDir();
  return s && dir ? join(dir, soundEffectFile(s)) : null;
}

/** Cutroom's own sound effect files are not where they should be (a broken install or checkout): not an unknown name. */
export class SoundEffectsMissingError extends Error {
  constructor(name: string, dir: string | null) {
    super(
      dir
        ? `The file of the sound effect "${name}" is missing from Cutroom's own files (${dir}). Install Cutroom again.`
        : `Cutroom can't find its sound effect files. Install Cutroom again, or in a source checkout make sure the resources/sfx folder is there.`,
    );
    this.name = 'SoundEffectsMissingError';
  }
}

/** A project that has no folder yet (a new project before its first write). */
export class NoProjectFolderError extends Error {
  constructor() {
    super('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
    this.name = 'NoProjectFolderError';
  }
}

const sha256 = async (p: string) => createHash('sha256').update(await readFile(p)).digest('hex');

/** A folder of the project: made when missing; refused when it is a link (a shared project could point it anywhere). */
async function ownFolder(path: string): Promise<void> {
  const st = await lstat(path).catch(() => null);
  if (!st) {
    await mkdir(path);
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`"${path}" is a link or not a folder, so Cutroom will not write sound effects there.`);
}

/**
 * Copy an effect into the project's media folder (`media/sfx/<name>.ogg`) so the project keeps
 * working when it moves. `media` and `media/sfx` must be real folders (never links). An existing
 * copy is used only when it is a regular file with the same bytes; another file of that name is
 * left alone and the copy gets a name of its own. The copy is written under a random name, never
 * through an existing path, then moved into place. Returns the copy's path.
 */
export async function copySoundEffect(name: unknown, projectDir: string | null): Promise<string> {
  const s = soundEffect(name);
  if (!s) throw new Error(`There is no sound effect called "${String(name).slice(0, 40)}".`);
  // A known name whose file is not there is Cutroom's own problem, and says so.
  const library = soundEffectsDir();
  const from = library ? join(library, soundEffectFile(s)) : null;
  if (!from || !existsSync(from)) throw new SoundEffectsMissingError(s.name, library);
  if (!projectDir) throw new NoProjectFolderError();
  const media = join(projectDir, 'media');
  const dir = join(media, 'sfx');
  await ownFolder(media);
  await ownFolder(dir);
  const want = await sha256(from);
  const size = (await stat(from)).size;
  for (const file of [soundEffectFile(s), `${s.name}-${want.slice(0, 8)}.ogg`]) {
    const to = join(dir, file);
    const st = await lstat(to).catch(() => null);
    if (st) {
      if (st.isFile() && !st.isSymbolicLink() && st.size === size && (await sha256(to)) === want) return to;
      continue; // Someone else's file (or a link): left alone.
    }
    const tmp = join(dir, `.${file}.${randomBytes(6).toString('hex')}.part`);
    await copyFile(from, tmp, fsc.COPYFILE_EXCL);
    await rename(tmp, to);
    return to;
  }
  throw new Error(`"${s.name}" is in media/sfx already as another file. Rename that file, then try again.`);
}

/** The folder a project's media lives in (for copies). */
export function projectFolder(projectPath: string): string {
  return dirname(projectPath);
}
