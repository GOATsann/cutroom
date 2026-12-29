import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../ffprobe';
import { spawnTool } from '../guardedSpawn';
import { logLine } from '../logLine';
import type { Loudness, LoudnessTarget } from './loudness';
import type { EncoderChoice, Quality } from '../../shared/export';
import { machineLoad, segmentsAtOnce } from './atOnce';
import { sdrEncodersFor, type SdrEncoder, type SdrPick } from './sdrEncoder';

/**
 * Where an export renders: this computer's ffmpeg (LocalFfmpegTarget), or a render machine
 * (src/main/machines/jobs.ts RemoteExportTarget) through the same interface.
 */
export interface RenderTarget {
  readonly name: string;
  /**
   * Run a render's steps (segments, then the join). Resolves when the
   * file is written; rejects with a readable message on failure, timeout or
   * cancel (`signal`). Progress counts frames across all steps.
   */
  render(steps: readonly RenderStep[], frames: number, events: RenderEvents, signal: AbortSignal): Promise<void>;
  /** A target whose segments are elsewhere (a render machine) measures the loudness pass there. */
  measureMix?(listFile: string, target: LoudnessTarget, signal: AbortSignal): Promise<Loudness | null>;
  /**
   * How many of an SDR export's segments this target renders side by side. The job asks before it
   * plans, so that a short timeline is cut into that many pieces (export/atOnce.ts pieceSeconds).
   */
  atOnce?(video: StepVideo): Promise<number>;
  /** Called once when the export ends (a render machine's job folder is deleted). */
  close?(): Promise<void>;
}

/** What a target needs to know about an SDR segment to pick its encoder and how many run at once. */
export interface StepVideo {
  quality: Quality;
  encoder: EncoderChoice;
  /** What one segment's ffmpeg takes at most, in bytes (export/atOnce.ts). */
  segmentBytes: number;
}

export interface RenderStep {
  /** ffmpeg arguments, or `build` to make them (and the files they read) just before the step runs. */
  args?: readonly string[];
  /**
   * A segment. Without an encoder it is built in its canonical form (the reference encoder,
   * export/sdrEncoder.ts); a target that found another encoder for an SDR segment names it.
   */
  build?: (encoder?: SdrEncoder) => {
    args: readonly string[];
    files: readonly { path: string; content: string }[];
    /** Per input, in order: where its reading ends in the file (seconds), when no -t says so (export/frames.ts). */
    ends?: readonly (number | undefined)[];
  };
  /** Output frames this step writes (0 for a step that only joins). */
  frames: number;
  /**
   * An SDR picture segment: it reads only the sources and writes only its own files, so segments
   * next to each other in the list may run side by side, each with the encoder the target picks.
   */
  video?: StepVideo;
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
  /**
   * The SDR encoder found on this computer (export/sdrEncoder.ts pickSdrEncoder). Left out: every
   * segment is encoded in its canonical form, one after another.
   */
  sdr?: () => Promise<SdrPick>;
  /** This computer's processors and free memory (tests give numbers). */
  load?: () => Promise<{ cores: number; freeBytes: number }>;
  /** Never more than this many segments side by side (tests and measurements). */
  maxAtOnce?: number;
  /** Where a line about a failed hardware encode goes (the terminal by default). */
  log?: (line: string) => void;
  /** Called when an export went on with the software encoder after the hardware encoder failed (a render machine tells Tasks). */
  onSoftware?: () => void;
}

const CANCELED = 'Export canceled.';
const TOO_LONG = 'The export took too long and was stopped.';
const STALLED = 'ffmpeg stopped making progress; the export was stopped.';

/** Renders with the ffmpeg found on PATH (the same rules as ffprobe). */
export class LocalFfmpegTarget implements RenderTarget {
  readonly name = 'local';
  constructor(private readonly opts: LocalTargetOptions) {}

  async atOnce(video: StepVideo): Promise<number> {
    if (!this.opts.sdr) return 1;
    return this.limit(video, sdrEncodersFor(await this.opts.sdr(), video.quality, video.encoder).first);
  }

  private async limit(video: StepVideo, encoder: SdrEncoder): Promise<number> {
    const load = await (this.opts.load ?? machineLoad)();
    return Math.min(this.opts.maxAtOnce ?? Infinity, segmentsAtOnce({ ...load, hardware: encoder.hardware, sessions: encoder.sessions, segmentBytes: video.segmentBytes }));
  }

  async render(steps: readonly RenderStep[], frames: number, events: RenderEvents, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.opts.timeoutMs;
    let done = 0;
    let i = 0;
    while (i < steps.length) {
      const progress = (f: number) => events.progress(Math.min(frames, done + f));
      // A run of SDR segments renders as a pool; every other step alone, in order.
      let j = i;
      while (this.opts.sdr && j < steps.length && steps[j].video && steps[j].build) j += 1;
      if (j > i) await this.pool(steps.slice(i, j), progress, signal, deadline);
      else {
        j = i + 1;
        await this.one(steps[i], undefined, progress, signal, deadline);
      }
      for (; i < j; i += 1) done += steps[i].frames;
    }
    events.progress(frames);
  }

  /** One step: its graph is built and written now, and deleted once it ran. */
  private async one(step: RenderStep, encoder: SdrEncoder | undefined, progress: (frame: number) => void, signal: AbortSignal, deadline: number): Promise<void> {
    await this.built(step.build ? step.build(encoder) : { args: step.args ?? [], files: [] }, step.frames, progress, signal, deadline);
  }

  private async built(built: { args: readonly string[]; files: readonly { path: string; content: string }[] }, frames: number, progress: (frame: number) => void, signal: AbortSignal, deadline: number): Promise<void> {
    for (const f of built.files) await writeFile(f.path, f.content);
    try {
      await this.run(built.args, frames, progress, signal, deadline);
    } finally {
      for (const f of built.files) await rm(f.path, { force: true }).catch(() => undefined);
    }
  }

  /**
   * SDR segments, as many side by side as this computer takes (export/atOnce.ts), each with the
   * encoder picked for it. Progress is the frames of all of them together.
   *
   * A hardware encode that fails is first tried once more with nothing beside it (a card out of
   * encoder sessions refuses the next one), and the rest then run one at a time. If it fails
   * again, that piece is encoded with the software encoder, alone. If that works, the hardware
   * encoder was the cause and the export goes on with the software encoder: the pieces the
   * hardware encoder already wrote are encoded again, because one file holds one kind of stream
   * (pieces of two encoders joined without re-encoding do not play everywhere). If the piece fails
   * in software too, the cause is something else (a full disk, a source that is gone), and the
   * export ends with that error and nothing is encoded twice. Any other failure, a segment that
   * cannot be built, a timeout or a cancel stops every ffmpeg of the pool, and the export ends
   * with that one error once all of them are gone.
   */
  private async pool(steps: readonly RenderStep[], progress: (frame: number) => void, signal: AbortSignal, deadline: number): Promise<void> {
    if (signal.aborted) throw new Error(CANCELED);
    const video = steps[0].video!;
    const encoders = sdrEncodersFor(await this.opts.sdr!(), video.quality, video.encoder);
    let limit = Math.min(steps.length, await this.limit(video, encoders.first));
    let encoder = encoders.first;
    const log = this.opts.log ?? logLine;
    const frames = steps.map(() => 0);
    const byHardware = steps.map(() => false);
    /** Whether a piece has run with no other beside it from its start to its end. */
    const alone = steps.map(() => false);
    const queue = steps.map((_, k) => k);
    const running = new Map<number, AbortController>();
    let failure: Error | null = null;
    /** The piece the hardware encoder failed on twice, while the software encoder is tried on it alone. */
    let trial: { piece: number; hardware: string; why: string; started: boolean } | null = null;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => fail(new Error(CANCELED));
      const fail = (e: Error) => {
        failure ??= e;
        for (const c of running.values()) c.abort();
        next();
      };
      const next = () => {
        if (failure) {
          // Only once every ffmpeg is gone: nothing writes into the working folder after the export ended.
          if (running.size) return;
          signal.removeEventListener('abort', onAbort);
          return reject(failure);
        }
        if (trial) {
          // Nothing else starts until the trial piece has shown whether the software encoder goes on.
          if (!running.size && !trial.started) {
            trial.started = true;
            start(trial.piece);
          }
          return;
        }
        while (!failure && queue.length && running.size < limit) start(queue.shift()!);
        if (!failure && !queue.length && !running.size) {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }
      };
      const again = (k: number) => {
        frames[k] = 0;
        byHardware[k] = false;
        if (!queue.includes(k)) queue.push(k);
        queue.sort((x, y) => x - y);
      };
      const start = (k: number) => {
        const used = encoder;
        let built: ReturnType<NonNullable<RenderStep['build']>>;
        try {
          built = steps[k].build!(used);
        } catch (e) {
          // A segment that cannot be built is not the encoder's doing: the export ends with that error.
          return fail(e instanceof Error ? e : new Error(String(e)));
        }
        const stop = new AbortController();
        for (const j of running.keys()) alone[j] = false;
        alone[k] = running.size === 0;
        running.set(k, stop);
        frames[k] = 0;
        const report = (f: number) => {
          if (stop.signal.aborted) return;
          frames[k] = f;
          progress(frames.reduce((x, y) => x + y, 0));
        };
        this.built(built, steps[k].frames, report, stop.signal, deadline).then(
          () => {
            running.delete(k);
            // (Stopped for the software encoder just as it ended: its file is the hardware encoder's.)
            if (stop.signal.aborted && !failure) again(k);
            else {
              frames[k] = steps[k].frames;
              byHardware[k] = used.hardware;
              if (trial?.piece === k && !used.hardware && !failure) {
                // The software encoder wrote the piece the hardware encoder could not: it goes on.
                this.opts.onSoftware?.();
                log(`[cutroom] Export: ${trial.hardware} failed in the middle of the export, so its pieces are encoded again with ${used.name} (${trial.why})`);
                trial = null;
                for (const [j, was] of byHardware.entries()) if (was) again(j);
                progress(frames.reduce((x, y) => x + y, 0));
              }
            }
            next();
          },
          (e: Error) => {
            running.delete(k);
            if (failure) return next();
            if (stop.signal.aborted) again(k);
            // (The software encoder failed too, on the trial piece or any other: that is the export's error.)
            else if (!used.hardware || used !== encoder || !encoders.fallback || e.message === TOO_LONG || e.message === STALLED) return fail(e);
            else if (!alone[k]) {
              if (limit > 1) log(`[cutroom] Export: ${used.name} refused a segment while others ran beside it, so the segments now run one at a time (${reason(e)})`);
              limit = 1;
              again(k);
            } else {
              encoder = encoders.fallback;
              trial = { piece: k, hardware: used.name, why: reason(e), started: false };
              frames[k] = 0;
              for (const c of running.values()) c.abort();
            }
            progress(frames.reduce((x, y) => x + y, 0));
            next();
          },
        );
      };
      signal.addEventListener('abort', onAbort);
      // A cancel while the encoder and this computer's numbers were asked for fired before the listener was there.
      if (signal.aborted) return onAbort();
      next();
    });
  }

  private run(args: readonly string[], frames: number, progress: (frame: number) => void, signal: AbortSignal, deadline: number): Promise<void> {
    const ffmpeg = findTool('ffmpeg');
    if (!ffmpeg) return Promise.reject(new Error('ffmpeg was not found. Install ffmpeg to export.'));
    if (signal.aborted) return Promise.reject(new Error(CANCELED));
    if (Date.now() >= deadline) return Promise.reject(new Error(TOO_LONG));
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
      const total = setTimeout(() => stop(TOO_LONG), safeDelay(deadline - Date.now()));
      let stall = setTimeout(() => stop(STALLED), safeDelay(this.opts.stallMs));
      const onAbort = () => stop(CANCELED);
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
              stall = setTimeout(() => stop(STALLED), safeDelay(this.opts.stallMs));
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

/** The end of an error, short enough for one log line. */
function reason(e: Error): string {
  return e.message.replace(/\s+/g, ' ').slice(-200);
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
