import { isAbsolute } from 'node:path';
import { CUT_SOUND_RATE, type CutSoundAsk } from '../core/pacingCheck';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { spawnTool } from './guardedSpawn';
import { soundMap } from './soundStream';

/**
 * The audioPop check's sound reader: the few ms of sound either side of a hard cut
 * (core/pacingCheck.ts cutSoundAsks), decoded by ffmpeg to mono float samples. Each window is read once
 * (per file and its stamp) and kept; reads run a couple at a time, and an ask waits only as long as it
 * asked: what is not read in time is left out and read for the next ask.
 */

/** Longest window read (seconds): asks are a few ms. */
const MAX_SECONDS = 0.05;
const TIMEOUT_MS = 15_000;

/** ffmpeg arguments: `seconds` of a local file's sound from `from`, as mono 32-bit float samples on stdout. */
export function cutSoundArgs(absPath: string, from: number, seconds: number, sound: readonly string[] = []): string[] {
  if (!isAbsolute(absPath)) throw new Error('ffmpeg needs an absolute path.');
  return [
    '-v', 'error',
    '-nostdin',
    '-protocol_whitelist', 'file',
    '-format_whitelist', FORMAT_WHITELIST,
    '-ss', from.toFixed(5),
    '-i', `file:${absPath}`,
    '-t', Math.min(MAX_SECONDS, seconds).toFixed(5),
    '-vn', '-sn', '-dn',
    // Which sound stream, when it is not the file's first (soundStream.ts soundMap).
    ...sound,
    '-ac', '1',
    '-ar', String(CUT_SOUND_RATE),
    '-f', 'f32le',
    'pipe:1',
  ];
}

/** Read one window with ffmpeg; null when it cannot (no ffmpeg, no sound there, an error). */
export async function readCutSound(ffmpeg: string, absPath: string, from: number, seconds: number, signal?: AbortSignal): Promise<Float32Array | null> {
  if (signal?.aborted || !isAbsolute(absPath) || !(seconds > 0) || !(from >= 0)) return null;
  // (Asked once per file: every window of the same file gets the kept answer.)
  const sound = await soundMap(absPath);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    const child = spawnTool(ffmpeg, cutSoundArgs(absPath, from, seconds, sound), { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = (ok: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!ok || signal?.aborted) return resolve(null);
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 4);
      if (!n) return resolve(null);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i += 1) out[i] = buf.readFloatLE(i * 4);
      resolve(out);
    };
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

export interface CutSoundReaderOptions {
  /** The file behind a path (trusted, real path and stamp), or null when it is missing or not trusted. */
  resolve(path: string): Promise<{ real: string; stamp: string } | null>;
  /** ffmpeg (default: from PATH, like the rest of the app). */
  ffmpeg?: () => string | null;
  /** Reads at once (default 2). */
  parallel?: number;
  /** Windows kept (default 4000). */
  cacheSize?: number;
  /** At most this many windows wait (default 400; the oldest go first). */
  maxQueue?: number;
  /** Stand-in for ffmpeg (tests). */
  read?: (real: string, from: number, seconds: number, signal: AbortSignal) => Promise<Float32Array | null>;
}

interface Waiting {
  cacheKey: string;
  real: string;
  ask: CutSoundAsk;
  done: Promise<void>;
  finish(): void;
}

export class CutSoundReader {
  private readonly cache = new Map<string, Float32Array | null>();
  private readonly queue: Waiting[] = [];
  private readonly waiting = new Map<string, Waiting>();
  private running = 0;
  private abort = new AbortController();

  constructor(private readonly o: CutSoundReaderOptions) {}

  /** The samples by ask key: read ones at once, the rest after they are read, waiting at most `waitMs`. */
  async samples(asks: readonly CutSoundAsk[], waitMs = 0): Promise<Map<string, Float32Array | null>> {
    const out = new Map<string, Float32Array | null>();
    const keyed: { ask: CutSoundAsk; cacheKey: string }[] = [];
    const waits: Promise<void>[] = [];
    for (const ask of asks) {
      const file = await this.o.resolve(ask.path).catch(() => null);
      if (!file) {
        out.set(ask.key, null);
        continue;
      }
      const cacheKey = `${file.real}|${file.stamp}|${ask.from}|${ask.seconds}`;
      keyed.push({ ask, cacheKey });
      if (this.cache.has(cacheKey)) continue;
      let w = this.waiting.get(cacheKey);
      if (!w) {
        let finish = () => {};
        const done = new Promise<void>((r) => (finish = r));
        w = { cacheKey, real: file.real, ask, done, finish };
        this.waiting.set(cacheKey, w);
        this.queue.push(w);
        const max = this.o.maxQueue ?? 400;
        while (this.queue.length > max) {
          const old = this.queue.shift()!;
          this.waiting.delete(old.cacheKey);
          old.finish();
        }
      }
      waits.push(w.done);
    }
    this.pump();
    if (waits.length && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(waits), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
      clearTimeout(timer);
    }
    for (const { ask, cacheKey } of keyed) if (this.cache.has(cacheKey)) out.set(ask.key, this.cache.get(cacheKey) ?? null);
    return out;
  }

  /** Stop reading (quitting). */
  stop(): void {
    this.abort.abort();
    this.abort = new AbortController();
    for (const w of this.queue.splice(0)) {
      this.waiting.delete(w.cacheKey);
      w.finish();
    }
  }

  private remember(key: string, v: Float32Array | null): void {
    this.cache.delete(key);
    this.cache.set(key, v);
    const max = this.o.cacheSize ?? 4000;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value as string);
  }

  private pump(): void {
    while (this.running < (this.o.parallel ?? 2) && this.queue.length) {
      const w = this.queue.shift()!;
      this.running += 1;
      const signal = this.abort.signal;
      const read = this.o.read ?? ((real, from, seconds, sig) => {
        const ffmpeg = (this.o.ffmpeg ?? (() => findTool('ffmpeg')))();
        return ffmpeg ? readCutSound(ffmpeg, real, from, seconds, sig) : Promise.resolve(null);
      });
      void read(w.real, w.ask.from, w.ask.seconds, signal)
        .catch(() => null)
        .then((v) => {
          // (An aborted read is not kept: a later ask reads it again.)
          if (!signal.aborted) this.remember(w.cacheKey, v);
        })
        .finally(() => {
          this.waiting.delete(w.cacheKey);
          w.finish();
          this.running -= 1;
          this.pump();
        });
    }
  }
}
