/**
 * Normalize loudness (audio kit): the export option that brings the file to -14 LUFS
 * (social) or -16 LUFS. Pass 1 measures the mix the export plan already wrote (float WAVs, before
 * any encoding); pass 2 is one plain gain in the final step, before the master limiter, so the
 * AAC is encoded once. The finished file is measured again, and the dialog shows it.
 */
import { isAbsolute } from 'node:path';
import { findTool } from '../ffprobe';
import { spawnTool } from '../guardedSpawn';

export type LoudnessTarget = -14 | -16;
export const LOUDNESS_TARGETS: readonly LoudnessTarget[] = [-14, -16];
export const TRUE_PEAK = -1.5;
export const LRA = 11;
const TIMEOUT_MS = 30 * 60_000;

export interface Loudness {
  /** Integrated loudness, LUFS. */
  i: number;
  /** True peak, dBTP. */
  tp: number;
  lra: number;
  thresh: number;
  /** What loudnorm's second pass adds after its gain (from the first pass). */
  offset: number;
}

/** The JSON block loudnorm prints (print_format=json) at the end of its log, read as numbers. */
export function parseLoudnorm(log: string): Loudness | null {
  const start = log.lastIndexOf('{');
  const end = log.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const j = JSON.parse(log.slice(start, end + 1)) as Record<string, string>;
    const n = (k: string) => Number(j[k]);
    const out = { i: n('input_i'), tp: n('input_tp'), lra: n('input_lra'), thresh: n('input_thresh'), offset: n('target_offset') };
    // Silence measures as -inf: nothing to normalize.
    return Object.values(out).every(Number.isFinite) ? out : null;
  } catch {
    return null;
  }
}

/** The loudnorm filter of the first (measure) and second (apply) pass. */
export function loudnormFilter(target: LoudnessTarget, measured?: Loudness): string {
  const base = `loudnorm=I=${target}:TP=${TRUE_PEAK}:LRA=${LRA}`;
  if (!measured) return `${base}:print_format=json`;
  return `${base}:measured_I=${measured.i}:measured_TP=${measured.tp}:measured_LRA=${measured.lra}:measured_thresh=${measured.thresh}:offset=${measured.offset}:linear=true:print_format=json`;
}

function runFfmpeg(args: string[], signal?: AbortSignal): Promise<{ ok: boolean; log: string }> {
  return new Promise((done) => {
    const ffmpeg = findTool('ffmpeg');
    if (!ffmpeg) {
      done({ ok: false, log: 'ffmpeg was not found.' });
      return;
    }
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    child.stderr.on('data', (c: Buffer) => {
      log = (log + c.toString('utf8')).slice(-64_000);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      done({ ok: ok && !signal?.aborted, log });
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

/** Measure a file's loudness (its first audio stream); null when it has none or it is silent. */
export async function measureLoudness(file: string, target: LoudnessTarget = -14, signal?: AbortSignal): Promise<Loudness | null> {
  if (!isAbsolute(file)) throw new Error('ffmpeg needs an absolute path.');
  const r = await runFfmpeg(['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-i', `file:${file}`, '-map', '0:a:0', '-af', loudnormFilter(target), '-f', 'null', '-'], signal);
  return r.ok ? parseLoudnorm(r.log) : null;
}

/** Measure the export's mix before it is encoded: the segments' float WAVs, joined by their list file. */
export async function measureMix(listFile: string, target: LoudnessTarget, signal?: AbortSignal): Promise<Loudness | null> {
  if (!isAbsolute(listFile)) throw new Error('ffmpeg needs an absolute path.');
  const r = await runFfmpeg(['-hide_banner', '-nostdin', '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', `file:${listFile}`, '-af', loudnormFilter(target), '-f', 'null', '-'], signal);
  return r.ok ? parseLoudnorm(r.log) : null;
}

/**
 * The gain that brings the mix to the target: one plain (linear) gain for the whole file, never
 * loudnorm's dynamic mode. `limited`: the loudest true peak would pass -1.5 dBTP after it, so the
 * master limiter (already in the final step) holds those peaks.
 */
export function loudnessGain(before: Loudness, target: LoudnessTarget): { gainDb: number; limited: boolean } {
  const gainDb = Math.round((target - before.i) * 100) / 100;
  return { gainDb, limited: before.tp + gainDb > TRUE_PEAK };
}

/** The final step's arguments with the gain put in front of its audio filters (so before the limiter). */
export function withGain(args: readonly string[], gainDb: number): string[] {
  const i = args.indexOf('-af');
  if (i < 0) throw new Error('The final export step has no audio filters.');
  const out = [...args];
  out[i + 1] = `volume=${gainDb}dB,${args[i + 1]}`;
  return out;
}

/** The dialog's line: "Loudness -14.0 LUFS (it was -19.3 LUFS)." and, when the limiter held peaks, a second sentence. */
export function loudnessNote(before: Loudness, after: Loudness | null, limited: boolean): string {
  const f = (x: number) => x.toFixed(1);
  const line = after ? `Loudness ${f(after.i)} LUFS (it was ${f(before.i)} LUFS).` : `Loudness was ${f(before.i)} LUFS before normalizing.`;
  return limited ? `${line} The loudest peaks were limited to stay under ${TRUE_PEAK} dBTP.` : line;
}
