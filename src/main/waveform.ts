import { isAbsolute } from 'node:path';
import { FORMAT_WHITELIST, findTool } from './ffprobe';
import { spawnTool } from './guardedSpawn';
import { soundMap } from './soundStream';

/** Peaks per second of sound: enough for a clear waveform at any zoom we draw. */
export const PEAKS_PER_SECOND = 50;
const SAMPLE_RATE = 2000;
const SAMPLES_PER_PEAK = SAMPLE_RATE / PEAKS_PER_SECOND;
/** Longest sound we draw a waveform for (4 hours), and how long ffmpeg may take. */
const MAX_SECONDS = 4 * 3600;
const TIMEOUT_MS = 120_000;

export interface Waveform {
  peaksPerSecond: number;
  /** Peak level per slice, 0 (silence) to 255 (full scale). */
  peaks: Uint8Array;
}

/** ffmpeg arguments: decode a local file's sound to low-rate mono 16-bit samples on stdout. */
export function waveformArgs(absPath: string, sound: readonly string[] = []): string[] {
  if (!isAbsolute(absPath)) throw new Error('ffmpeg needs an absolute path.');
  return [
    '-v', 'error',
    '-nostdin',
    '-protocol_whitelist', 'file',
    '-format_whitelist', FORMAT_WHITELIST,
    '-i', `file:${absPath}`,
    '-t', String(MAX_SECONDS),
    '-vn', '-sn', '-dn',
    // Which sound stream, when it is not the file's first (soundStream.ts soundMap).
    ...sound,
    '-ac', '1',
    '-ar', String(SAMPLE_RATE),
    '-f', 's16le',
    'pipe:1',
  ];
}

/** Turn 16-bit little-endian samples into peaks (one per SAMPLES_PER_PEAK samples). */
export class PeakCollector {
  private out: number[] = [];
  private max = 0;
  private count = 0;
  private carry: Buffer | null = null;

  push(chunk: Buffer): void {
    let buf = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    const usable = buf.length - (buf.length % 2);
    this.carry = usable < buf.length ? buf.subarray(usable) : null;
    buf = buf.subarray(0, usable);
    for (let i = 0; i < buf.length; i += 2) {
      const v = Math.abs(buf.readInt16LE(i));
      if (v > this.max) this.max = v;
      this.count += 1;
      if (this.count === SAMPLES_PER_PEAK) this.flush();
    }
  }

  private flush(): void {
    this.out.push(Math.min(255, Math.round((this.max / 32768) * 255)));
    this.max = 0;
    this.count = 0;
  }

  finish(): Uint8Array {
    if (this.count > 0) this.flush();
    return Uint8Array.from(this.out);
  }
}

/** Decode a file's sound with ffmpeg (from PATH, like ffprobe) and return its peaks; null when it cannot. */
export async function readWaveform(path: string, signal?: AbortSignal): Promise<Waveform | null> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg || !isAbsolute(path) || signal?.aborted) return null;
  const sound = await soundMap(path);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const collector = new PeakCollector();
    const child = spawnTool(ffmpeg, waveformArgs(path, sound), { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    child.stdout.on('data', (chunk: Buffer) => collector.push(chunk));
    const done = (w: Waveform | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(signal?.aborted ? null : w);
    };
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 ? { peaksPerSecond: PEAKS_PER_SECOND, peaks: collector.finish() } : null));
  });
}
