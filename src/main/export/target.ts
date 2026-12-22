import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../ffprobe';
import { spawnTool } from '../guardedSpawn';
import type { Loudness, LoudnessTarget } from './loudness';

/**
 * Where an export renders. Only the local ffmpeg target exists now; a remote
 * render farm or cloud target can implement the same interface later.
 */
export interface RenderTarget {
  readonly name: string;
  /**
   * Run a render's steps in order (segments, then the join). Resolves when the
   * file is written; rejects with a readable message on failure, timeout or
   * cancel (`signal`). Progress counts frames across all steps.
   */
  render(steps: readonly RenderStep[], frames: number, events: RenderEvents, signal: AbortSignal): Promise<void>;
  /** A target whose segments are elsewhere (a render machine) measures the loudness pass there. */
  measureMix?(listFile: string, target: LoudnessTarget, signal: AbortSignal): Promise<Loudness | null>;
  /** Called once when the export ends (a render machine's job folder is deleted). */
  close?(): Promise<void>;
}

export interface RenderStep {
  /** ffmpeg arguments, or `build` to make them (and the files they read) just before the step runs. */
  args?: readonly string[];
  build?: () => { args: readonly string[]; files: readonly { path: string; content: string }[] };
  /** Output frames this step writes (0 for a step that only joins). */
  frames: number;
}

/** Longest timer Node can hold (about 24.8 days); longer ones would fire at once. */
export const MAX_TIMER_MS = 2_147_483_647;
export const safeDelay = (ms: number) => Math.max(0, Math.min(MAX_TIMER_MS, Number.isFinite(ms) ? ms : MAX_TIMER_MS));

export interface RenderEvents {
  /** Frames written so far (0 to `frames`). */
  progress(frame: number): void;
}

export interface LocalTargetOptions {
  /** Longest a whole export may take. */
  timeoutMs: number;
  /** Longest ffmpeg may go without reporting progress. */
  stallMs: number;
}

/** Renders with the ffmpeg found on PATH (the same rules as ffprobe). */
export class LocalFfmpegTarget implements RenderTarget {
  readonly name = 'local';
  constructor(private readonly opts: LocalTargetOptions) {}

  async render(steps: readonly RenderStep[], frames: number, events: RenderEvents, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.opts.timeoutMs;
    let done = 0;
    for (const step of steps) {
      const before = done;
      // A segment's graph is built and written now, and deleted once it ran (one in memory at a time).
      const built = step.build ? step.build() : { args: step.args ?? [], files: [] };
      for (const f of built.files) await writeFile(f.path, f.content);
      try {
        await this.run(built.args, step.frames, (f) => events.progress(Math.min(frames, before + f)), signal, deadline);
      } finally {
        for (const f of built.files) await rm(f.path, { force: true }).catch(() => undefined);
      }
      done += step.frames;
    }
    events.progress(frames);
  }

  private run(args: readonly string[], frames: number, progress: (frame: number) => void, signal: AbortSignal, deadline: number): Promise<void> {
    const ffmpeg = findTool('ffmpeg');
    if (!ffmpeg) return Promise.reject(new Error('ffmpeg was not found. Install ffmpeg to export.'));
    if (signal.aborted) return Promise.reject(new Error('Export canceled.'));
    if (Date.now() >= deadline) return Promise.reject(new Error('The export took too long and was stopped.'));
    const events = { progress };
    return new Promise((resolve, reject) => {
      const child = spawnTool(ffmpeg, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let why: string | null = null;
      let errText = '';
      let lastFrame = -1;
      const stop = (reason: string) => {
        if (why) return;
        why = reason;
        child.kill('SIGKILL');
      };
      const total = setTimeout(() => stop('The export took too long and was stopped.'), safeDelay(deadline - Date.now()));
      let stall = setTimeout(() => stop('ffmpeg stopped making progress; the export was stopped.'), safeDelay(this.opts.stallMs));
      const onAbort = () => stop('Export canceled.');
      signal.addEventListener('abort', onAbort);
      let buffer = '';
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const m = /^frame=(\d+)/.exec(line.trim());
          if (m) {
            // A joining step reports frames copied; it has none of its own to add.
            const f = Math.min(frames, Number(m[1]));
            if (Number(m[1]) !== lastFrame) {
              lastFrame = Number(m[1]);
              clearTimeout(stall);
              stall = setTimeout(() => stop('ffmpeg stopped making progress; the export was stopped.'), safeDelay(this.opts.stallMs));
              events.progress(f);
            }
          }
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        errText = (errText + chunk.toString('utf8')).slice(-4000);
      });
      const done = (err: Error | null) => {
        clearTimeout(total);
        clearTimeout(stall);
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      child.on('error', (e) => done(new Error(`ffmpeg could not start: ${e.message}`)));
      child.on('close', (code) => {
        if (why) done(new Error(why));
        else if (code !== 0) done(new Error(`ffmpeg failed: ${lastLines(errText) || `exit code ${code}`}`));
        else {
          events.progress(frames);
          done(null);
        }
      });
    });
  }
}

function lastLines(text: string): string {
  return text.trim().split('\n').slice(-3).join(' ').slice(0, 600);
}

export type GraphFlag = '-/filter_complex' | '-filter_complex_script';
/** Newest first: "-/filter_complex" came with ffmpeg 7.0, and ffmpeg 8 dropped the older script option. */
const GRAPH_FLAGS: readonly GraphFlag[] = ['-/filter_complex', '-filter_complex_script'];
const graphFlags = new Map<string, GraphFlag>();
/** A one-frame run that reads its graph from a file with `flag`: it works, or this ffmpeg does not have the option. */
const graphProbeArgs = (flag: GraphFlag, file: string) => ['-hide_banner', '-v', 'error', '-nostdin', flag, file, '-map', '[o]', '-frames:v', '1', '-f', 'null', '-'];
const GRAPH_PROBE = 'color=c=black:s=16x16:r=1:d=1[o]';
const graphProbeFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-graphflag-'));
  writeFileSync(join(dir, 'graph.txt'), GRAPH_PROBE);
  return { dir, file: join(dir, 'graph.txt') };
};

/**
 * How this ffmpeg reads a filter graph from a file. Asked of the binary itself with a one-frame
 * run, once per ffmpeg, and not read from its version line: a system ffmpeg (the fallback where
 * Cutroom's own is not there yet) can be 6.x, whose only way is "-filter_complex_script", and
 * distribution and nightly builds name their versions in many ways ("6.1.1-3ubuntu5", "N-12345-g…").
 * Where neither way works the newest is returned, and the export fails with ffmpeg's own message.
 */
export function filterGraphFlag(ffmpeg: string | null = findTool('ffmpeg')): Promise<GraphFlag> {
  if (!ffmpeg) return Promise.resolve(GRAPH_FLAGS[0]);
  const known = graphFlags.get(ffmpeg);
  if (known) return Promise.resolve(known);
  const probe = graphProbeFile();
  // Under the watchdog like every tool the app runs.
  const works = (flag: GraphFlag) => new Promise<boolean>((resolve) => {
    const child = spawnTool(ffmpeg, graphProbeArgs(flag, probe.file), { stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.on('error', () => resolve(false));
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
  return (async () => {
    try {
      for (const flag of GRAPH_FLAGS) {
        if (await works(flag)) {
          graphFlags.set(ffmpeg, flag);
          return flag;
        }
      }
      return GRAPH_FLAGS[0];
    } finally {
      rmSync(probe.dir, { recursive: true, force: true });
    }
  })();
}

/** The same question, answered before returning (tests and tools that build a plan in one go). */
export function filterGraphFlagSync(ffmpeg: string | null = findTool('ffmpeg')): GraphFlag {
  if (!ffmpeg) return GRAPH_FLAGS[0];
  const known = graphFlags.get(ffmpeg);
  if (known) return known;
  const probe = graphProbeFile();
  try {
    for (const flag of GRAPH_FLAGS) {
      if (spawnSync(ffmpeg, graphProbeArgs(flag, probe.file), { timeout: 15_000, windowsHide: true, stdio: 'ignore' }).status === 0) {
        graphFlags.set(ffmpeg, flag);
        return flag;
      }
    }
    return GRAPH_FLAGS[0];
  } finally {
    rmSync(probe.dir, { recursive: true, force: true });
  }
}

let limiterLatency: boolean | null = null;
/**
 * Whether this ffmpeg's alimiter can take back its look-ahead (the `latency` option, FFmpeg 5.1 and
 * later). Asked once; older builds get the same 5 ms back another way (plan.ts masterLimiter).
 */
export function limiterHasLatency(): Promise<boolean> {
  if (limiterLatency !== null) return Promise.resolve(limiterLatency);
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return Promise.resolve(true);
  return new Promise((resolve) => {
    const child = spawnTool(ffmpeg, ['-hide_banner', '-h', 'filter=alimiter'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.on('error', () => resolve(true));
    child.on('close', () => {
      clearTimeout(timer);
      limiterLatency = /\blatency\b/.test(out);
      resolve(limiterLatency);
    });
  });
}
