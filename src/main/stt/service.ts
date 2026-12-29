import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { JobQueue } from '../jobQueue';
import { STT_MODELS, type SttModelId } from './assets';
import { SttSetupError, ensureBinary, ensureModel, installedBinary, modelReady } from './setup';
import { TranscribeError, transcribe, type TranscribeResult } from './run';
import { EasedProgress, learnSpeed, readSpeed, writeSpeed } from './progress';
import type { TranscriptWord } from '../../core/captions';
import { cleanStretches } from '../../core/cleanStretches';
import type { TaskWhere } from '../../shared/tasks';

/**
 * Speech-to-text in the app: getting whisper.cpp and the model ready, and running
 * transcriptions one at a time on their own background queue (under the watchdog, at a lower
 * priority). The first time Cutroom opens it gets ready in the background (the command, and the
 * Small model, about 470 MB); every file is checked against its published SHA-256 before it is
 * ever run. Results are kept on disk by file, part, language, keywords and model, so asking again
 * (an undo, then Generate) never runs the speech step twice.
 */

/**
 * The way of hearing, in the key of every kept result: 2 hears again what the first pass left out
 * (a line said twice is there twice). A result kept by an earlier way is not used.
 */
const HEARING = 2;

export type SttPrepState = 'ready' | 'preparing' | 'missing' | 'failed';

export interface SttStatus {
  /** The command and the model in use, together. */
  state: SttPrepState;
  model: SttModelId;
  /** While preparing: setting up the command, or downloading the model. */
  phase?: 'command' | 'model';
  /** 0..1 while preparing: the model's downloaded bytes (the command's setup has no percent). */
  progress: number;
  /** What went wrong, in plain words (failed only). */
  problem?: string;
}

export interface SttRequest {
  /** The real path of a file the app may read. */
  file: string;
  /** Seconds in the file. */
  from: number;
  to: number;
  language: string;
  keywords: string;
  model: SttModelId;
  /** An agent's job (it waits behind the person's own); absent for the person's. */
  agent?: boolean;
}

export interface SttResult {
  language: string;
  words: TranscriptWord[];
  /** Voice no word carries, as [from, to] seconds in the file. */
  unheard?: [number, number][];
  audioSec: number;
  tookSec: number;
  /** Came from the disk cache (no speech step ran). */
  cached: boolean;
}

export interface SttServiceOptions {
  /**
   * Render machines: run a transcription elsewhere when the captions' machine list says so.
   * Resolves with the result, or null to run it here (the list chose this computer).
   */
  route?(r: SttRequest, io: { signal: AbortSignal; progress(v: number): void; where(w: TaskWhere): void }): Promise<TranscribeResult | null>;
  dir: string;
  ffmpeg(): string | null;
  queue: JobQueue;
  onStatus?(s: SttStatus): void;
  /** Never download or build (tests use what is already in `dir`). */
  offline?: boolean;
  /** A release's prebuilt command (macOS: resources/whisper), installed instead of a build. */
  packaged?: string;
}

export class SttService {
  private preparing: Promise<{ bin: string; model: string }> | null = null;
  private preparingModel: SttModelId | null = null;
  private status: SttStatus;

  constructor(private readonly o: SttServiceOptions, model: SttModelId) {
    this.status = { state: 'missing', model, progress: 0 };
  }

  get current(): SttStatus {
    return { ...this.status };
  }

  private set(s: Partial<SttStatus>): void {
    this.status = { ...this.status, ...s };
    if (this.status.state !== 'failed') delete this.status.problem;
    this.o.onStatus?.(this.current);
  }

  /** Is the command and this model installed and checked? (No download.) */
  async check(model: SttModelId): Promise<boolean> {
    const ok = Boolean(await installedBinary(this.o.dir)) && (await modelReady(this.o.dir, model));
    if (this.preparingModel !== model || !this.preparing) this.set({ model, state: ok ? 'ready' : this.status.state === 'failed' && this.status.model === model ? 'failed' : 'missing', progress: ok ? 1 : 0 });
    return ok;
  }

  /**
   * Get the command and a model ready (one preparation at a time; callers share it). The command
   * counts for a fifth of the progress (a download, or a one-time build on macOS), the model for
   * the rest.
   */
  prepare(model: SttModelId, signal?: AbortSignal): Promise<{ bin: string; model: string }> {
    if (this.preparing && this.preparingModel === model) return this.preparing;
    const run = (async () => {
      const prior = this.preparing;
      if (prior) await prior.catch(() => undefined);
      this.set({ model, state: 'preparing', progress: 0 });
      try {
        if (this.o.offline) {
          const bin = await installedBinary(this.o.dir);
          const ok = await modelReady(this.o.dir, model);
          if (!bin || !ok) throw new SttSetupError('Speech-to-text is not set up here.', 'offline');
          this.set({ state: 'ready', progress: 1 });
          return { bin, model: join(this.o.dir, 'models', STT_MODELS[model].file) };
        }
        this.set({ phase: 'command', progress: 0 });
        const bin = await ensureBinary(this.o.dir, { signal, ...(this.o.packaged ? { packaged: this.o.packaged } : {}) });
        this.set({ phase: 'model', progress: 0 });
        const path = await ensureModel(this.o.dir, model, { signal, progress: (v) => this.set({ progress: v }) });
        this.set({ state: 'ready', progress: 1, phase: undefined });
        return { bin, model: path };
      } catch (e) {
        const problem = e instanceof SttSetupError ? setupWords(e) : "Couldn't get speech-to-text ready.";
        this.set({ state: e instanceof SttSetupError && e.reason === 'stopped' ? 'missing' : 'failed', progress: 0, phase: undefined, problem });
        throw e;
      }
    })();
    this.preparing = run;
    this.preparingModel = model;
    void run.catch(() => undefined).finally(() => {
      if (this.preparing === run) {
        this.preparing = null;
        this.preparingModel = null;
      }
    });
    return run;
  }

  private async cacheKey(r: SttRequest): Promise<string> {
    const st = await stat(r.file);
    return createHash('sha256').update(JSON.stringify([HEARING, r.file, st.size, Math.round(st.mtimeMs), r.from.toFixed(3), r.to.toFixed(3), r.language, r.keywords, r.model])).digest('hex');
  }

  /**
   * Transcribe part of a file. Waits its turn on the queue (one at a time), getting the command and
   * model ready first when they are not. `progress` reports the phase: "waiting", "preparing"
   * (with the setup's 0..1) and "transcribing" (0..1).
   */
  async transcribe(r: SttRequest, progress: (phase: 'waiting' | 'preparing' | 'transcribing', v: number) => void, signal: AbortSignal, where: (w: TaskWhere) => void = () => undefined): Promise<SttResult> {
    const cacheDir = join(this.o.dir, 'transcripts');
    const key = await this.cacheKey(r).catch(() => null);
    if (key) {
      try {
        const hit = JSON.parse(await readFile(join(cacheDir, `${key}.json`), 'utf8')) as { language: string; words: TranscriptWord[]; unheard?: unknown };
        // The kept stretches are checked like a machine's answer (finite seconds, an end not before its start): a damaged file never puts "NaN" in a note.
        const unheard = cleanStretches(hit.unheard);
        if (typeof hit.language === 'string' && Array.isArray(hit.words)) return { language: hit.language, words: hit.words, ...(unheard.length ? { unheard } : {}), audioSec: 0, tookSec: 0, cached: true };
      } catch {
        // Not cached.
      }
    }
    progress('waiting', 0);
    // The captions' machine list may send it to a render machine (null: it runs here).
    if (this.o.route) {
      const remote = await this.o.route(r, { signal, progress: (v) => progress('transcribing', v), where });
      if (signal.aborted) throw new TranscribeError('Stopped.', 'stopped');
      if (remote) {
        if (key) {
          await mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
          await writeFile(join(cacheDir, `${key}.json`), JSON.stringify({ language: remote.language, words: remote.words, ...(remote.unheard?.length ? { unheard: remote.unheard } : {}) }), { mode: 0o600 }).catch(() => undefined);
        }
        return { ...remote, cached: false };
      }
    }
    const job = this.o.queue.add(async (sig) => {
      // While this job prepares, its progress follows the setup's.
      const prep = await (async () => {
        if (await this.check(r.model)) return this.prepare(r.model, sig);
        progress('preparing', 0);
        const timer = setInterval(() => progress('preparing', this.status.phase === 'model' ? this.status.progress : 0), 250);
        try {
          return await this.prepare(r.model, sig);
        } finally {
          clearInterval(timer);
        }
      })();
      const ffmpeg = this.o.ffmpeg();
      if (!ffmpeg) throw new TranscribeError('ffmpeg was not found. Install ffmpeg to make captions.', 'failed');
      progress('transcribing', 0);
      await mkdir(join(this.o.dir, 'work'), { recursive: true, mode: 0o700 });
      // Between whisper's real ticks the bar moves by elapsed time against this model's remembered
      // speed (progress.ts): never backwards, never to 100% before the run is done.
      const speed = await readSpeed(this.o.dir, r.model);
      const eased = new EasedProgress(Math.max(0, r.to - r.from), speed, Date.now());
      const timer = setInterval(() => progress('transcribing', eased.value(Date.now())), 100);
      try {
        const res = await transcribe({ bin: prep.bin, model: prep.model, modelId: r.model, ffmpeg, file: r.file, from: r.from, to: r.to, language: r.language, prompt: r.keywords, workDir: join(this.o.dir, 'work'), signal: sig, progress: (v) => {
          if (v >= 1) return;
          eased.tick(v, Date.now());
          progress('transcribing', eased.value(Date.now()));
        } });
        await writeSpeed(this.o.dir, r.model, learnSpeed(speed, res.audioSec, res.tookSec));
        progress('transcribing', 1);
        return res;
      } finally {
        clearInterval(timer);
      }
    }, null as TranscribeResult | null, { first: !r.agent });
    const onAbort = () => job.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) job.cancel();
    try {
      const res = await job.promise;
      if (!res || signal.aborted) throw new TranscribeError('Stopped.', 'stopped');
      if (key) {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
        await writeFile(join(cacheDir, `${key}.json`), JSON.stringify({ language: res.language, words: res.words, ...(res.unheard?.length ? { unheard: res.unheard } : {}) }), { mode: 0o600 }).catch(() => undefined);
      }
      return { ...res, cached: false };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** A setup problem in plain words, with the fix. */
export function setupWords(e: SttSetupError): string {
  switch (e.reason) {
    case 'offline':
      return "Couldn't download speech-to-text. Check the internet connection, then try again.";
    case 'disk':
      return 'Not enough free disk space for speech-to-text (it keeps 2 GB free). Free some space, then try again.';
    case 'hash':
      return 'The speech-to-text download was damaged, so it was deleted. Try again.';
    case 'build-tools': {
      // Exactly what is missing, and its own fix (it used to say more: with only cmake missing it also
      // told you to install the Command Line Tools).
      const tools = e.missing.includes('tools');
      const cmake = e.missing.includes('cmake');
      const fix = tools && !cmake ? 'Install them (xcode-select --install)' : cmake && !tools ? 'Install cmake (brew install cmake)' : 'Install them (xcode-select --install, then brew install cmake)';
      return `${e.message} ${fix}, then try again.`;
    }
    case 'unsupported':
      return "Speech-to-text isn't available for this computer yet.";
    case 'stopped':
      return 'Stopped.';
    default:
      return "Couldn't get speech-to-text ready. Try again.";
  }
}
