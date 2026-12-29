import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { killLeftover, spawnGuarded } from '../guardedSpawn';
import { FORMAT_WHITELIST } from '../ffprobe';
import { soundMap } from '../soundStream';
import { STT_MODELS, type SttModelId } from './assets';
import type { TranscriptWord } from '../../core/captions';

/**
 * One run of speech-to-text: the audio of `file` from `from` to `to` seconds, turned
 * into words with their times (seconds in the file), by whisper.cpp on this computer. Nothing is
 * sent anywhere.
 *
 * - Every run has a fresh folder of its own (0700, under Cutroom's stt/work), and ffmpeg and whisper
 *   run INSIDE it (their current folder): a tool that loads libraries from its current folder can
 *   only find what Cutroom put there (nothing).
 * - ffmpeg (file protocol and the media formats only, as every Cutroom ffmpeg) cuts the audio to
 *   16 kHz mono; whisper-cli makes word-level segments with token times from DTW (the attention
 *   alignment), which needs flash attention off (-nfa). Both run under the watchdog: a lower
 *   priority, never outliving Cutroom, with a pid file so a run left by a crash is stopped next time.
 * - A word starts at its first token's DTW time and ends at the next word's start or 80 ms after
 *   its last token's (estimated) end, whichever is first: never stretched over a pause.
 */
export interface TranscribeRequest {
  bin: string;
  model: string;
  modelId: SttModelId;
  ffmpeg: string;
  file: string;
  /** Seconds in the file (the whole file when absent). */
  from?: number;
  to?: number;
  /** "auto", or a language code ("en", "es"). */
  language: string;
  /** Spelling hints (the keywords), given to whisper as its initial prompt. */
  prompt?: string;
  /** A folder of Cutroom's own for the run folders. */
  workDir: string;
  signal?: AbortSignal;
  /** 0..1 */
  progress?(done: number): void;
  threads?: number;
}

export interface TranscribeResult {
  language: string;
  words: TranscriptWord[];
  /** Seconds of audio transcribed, and how long it took (to report speed). */
  audioSec: number;
  tookSec: number;
}

/** The language codes whisper knows ("auto" detects it). */
export const WHISPER_LANGUAGES: ReadonlySet<string> = new Set(
  'en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue'.split(' '),
);
export const isLanguage = (v: unknown): v is string => typeof v === 'string' && (v === 'auto' || WHISPER_LANGUAGES.has(v));
/** Kept for callers that only check the shape. */
export const LANGUAGE_CODE = /^(auto|[a-z]{2,3}(-[a-z]{2,4})?)$/;

export class TranscribeError extends Error {
  constructor(
    message: string,
    readonly reason: 'stopped' | 'audio' | 'failed' | 'stalled',
  ) {
    super(message);
    this.name = 'TranscribeError';
  }
}

/**
 * Where a word ends when no word follows at once (before this, ends ran up to 300 ms into the
 * silence on 7 of 23 sentences). DTW times a token where it starts and gives no end, and whisper's own
 * token ends are up to a second late, so the last token's length is estimated from its letters (a
 * digit is said as a word: three letters), and the word ends a short tail after that. Measured on a
 * one-minute test talk (Small, 23 sentence ends): at most 108 ms into the silence, none over 150 ms (before:
 * 248 ms, 7 over 150 ms); at most 134 ms early (a caption stays 0.3 s after its last word anyway).
 */
const TOKEN_BASE = 0.02;
const TOKEN_PER_LETTER = 0.03;
const TOKEN_MAX = 0.22;
/** Seconds a word lasts after the end of its last token. */
const WORD_TAIL = 0.08;
/** How long a spoken token lasts, from its letters and digits (seconds). */
export function tokenSeconds(text: string): number {
  let units = 0;
  for (const ch of text) units += /\p{N}/u.test(ch) ? 3 : /\p{L}/u.test(ch) ? 1 : 0;
  return Math.min(TOKEN_MAX, TOKEN_BASE + TOKEN_PER_LETTER * units);
}
/**
 * DTW token times come a little after the sound (measured 100 to 230 ms late, 160 ms on average, on
 * a one-minute test talk with Small): every time is moved this much earlier, which never puts a word before
 * its sound there.
 */
const DTW_LEAD = 0.1;

interface WhisperToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  t_dtw?: number;
}
interface WhisperJson {
  result?: { language?: string };
  transcription?: { offsets?: { from?: number; to?: number }; text?: string; tokens?: WhisperToken[] }[];
}

const special = (t: WhisperToken) => /^\[_[A-Z]+_?\d*\]$/.test((t.text ?? '').trim()) || /^\[_/.test(t.text ?? '');

/**
 * whisper's full JSON (-ojf) with word segments: each segment is a word; its tokens carry t_dtw (in
 * hundredths of a second; -1 when not known). A word starts at its first real token's t_dtw (else the
 * segment's start) and ends at the next word's start or `WORD_TAIL` (80 ms) after its last token's
 * estimated end, whichever is first. Sound markers ("[MUSIC]") are left out; a piece with no
 * letters or digits (a lone comma) joins the word before it.
 */
export function parseWhisperJson(raw: string, offsetSec: number): { language: string; words: TranscriptWord[] } {
  const j = JSON.parse(raw) as WhisperJson;
  const pieces: { text: string; start: number; last: number; lastSec: number; segEnd: number }[] = [];
  for (const s of j.transcription ?? []) {
    const text = (s.text ?? '').trim();
    const a = s.offsets?.from;
    const b = s.offsets?.to;
    if (!text || typeof a !== 'number' || typeof b !== 'number') continue;
    if (/^[[(][^\])]*[\])]$/.test(text)) continue;
    // Punctuation tokens are timed at the pause after the word: only tokens with letters or digits count.
    const toks = (s.tokens ?? []).filter((t) => !special(t) && /[\p{L}\p{N}]/u.test(t.text ?? ''));
    const dtw = toks.map((t) => (typeof t.t_dtw === 'number' && t.t_dtw >= 0 ? Math.max(0, t.t_dtw / 100 - DTW_LEAD) : null));
    const firstDtw = dtw.find((v) => v !== null) ?? null;
    const lastDtw = [...dtw].reverse().find((v) => v !== null) ?? null;
    const start = firstDtw ?? a / 1000;
    const last = Math.max(start, lastDtw ?? start);
    // The last timed token's own text (the whole word when no token has a time).
    const lastTok = lastDtw === null ? text : (toks[dtw.lastIndexOf(lastDtw)]?.text ?? text);
    if (!/[\p{L}\p{N}]/u.test(text) && pieces.length) {
      const p = pieces[pieces.length - 1];
      p.text += text;
      p.segEnd = Math.max(p.segEnd, b / 1000);
      continue;
    }
    pieces.push({ text, start, last, lastSec: tokenSeconds(lastTok), segEnd: Math.max(start + 0.02, b / 1000) });
  }
  const words: TranscriptWord[] = pieces.map((p, i) => {
    const next = pieces[i + 1]?.start ?? Infinity;
    const end = Math.max(p.start + 0.02, Math.min(next, p.last + p.lastSec + WORD_TAIL));
    const r = (v: number) => Math.round((offsetSec + v) * 1000) / 1000;
    return { text: p.text, start: r(p.start), end: r(end) };
  });
  // DTW times are close to monotonic; keep them in order.
  for (let i = 1; i < words.length; i += 1) if (words[i].start < words[i - 1].start) words[i] = { ...words[i], start: words[i - 1].start, end: Math.max(words[i].end, words[i - 1].start + 0.02) };
  return { language: (j.result?.language ?? 'en').toLowerCase(), words };
}

/** A tool under the watchdog, in the run folder; resolves with its exit code (null when it could not start). */
function runGuarded(tool: string, args: string[], cwd: string, pidName: string, o: { signal?: AbortSignal; stallMs: number; onOut?(s: string): void; onErr?(s: string): void }): Promise<{ code: number | null; stalled: boolean }> {
  return new Promise((resolve) => {
    const run = spawnGuarded(tool, args, join(cwd, pidName), { stderr: 'pipe', cwd });
    let stalled = false;
    let stall: ReturnType<typeof setTimeout>;
    const kick = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        stalled = true;
        run.stop();
      }, o.stallMs);
    };
    kick();
    run.child.stdout?.on('data', (c: Buffer) => {
      kick();
      o.onOut?.(c.toString('utf8'));
    });
    run.child.stderr?.on('data', (c: Buffer) => {
      kick();
      o.onErr?.(c.toString('utf8'));
    });
    const onAbort = () => run.stop();
    o.signal?.addEventListener('abort', onAbort);
    if (o.signal?.aborted) run.stop();
    run.child.on('error', () => resolve({ code: null, stalled }));
    run.child.on('close', (code) => {
      clearTimeout(stall);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stalled });
    });
  });
}

/**
 * ffmpeg arguments: the sound of a file (or of [from, to) seconds of it) as the 16 kHz mono WAV whisper
 * reads. `sound`: which sound stream, when it is not the file's first (soundStream.ts soundMap).
 */
export function speechWavArgs(file: string, wav: string, from: number | undefined, to: number | undefined, sound: readonly string[] = []): string[] {
  const span: string[] = [];
  if (from !== undefined && from > 0) span.push('-ss', from.toFixed(3));
  if (to !== undefined) span.push('-t', Math.max(0.05, to - (from ?? 0)).toFixed(3));
  return ['-v', 'error', '-nostdin', ...span, '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-i', `file:${file}`, '-vn', ...sound, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', wav];
}

/** Seconds from whisper's printed segment times ("[00:00:03.060 --> 00:00:03.340]"). */
function lastPrintedTime(text: string): number | null {
  let best: number | null = null;
  for (const m of text.matchAll(/--> (\d+):(\d\d):(\d\d)[.,](\d{3})\]/g)) best = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  return best;
}

export async function transcribe(r: TranscribeRequest): Promise<TranscribeResult> {
  const started = Date.now();
  if (!isLanguage(r.language)) throw new TranscribeError(`Unknown language "${String(r.language).slice(0, 12)}". Use auto, or a language code such as en or es.`, 'failed');
  let work: string;
  try {
    work = await mkdtemp(join(r.workDir, 'run-'));
  } catch {
    throw new TranscribeError("Couldn't make a work folder for speech-to-text.", 'failed');
  }
  try {
    const wav = join(work, 'in.wav');
    const ff = await runGuarded(r.ffmpeg, speechWavArgs(r.file, wav, r.from, r.to, await soundMap(r.file)), work, 'ffmpeg.pid', { signal: r.signal, stallMs: 120_000 });
    if (r.signal?.aborted) throw new TranscribeError('Stopped.', 'stopped');
    if (ff.code !== 0) throw new TranscribeError("Couldn't read the audio of this clip.", 'audio');
    const size = await stat(wav).then((s) => s.size).catch(() => 0);
    const audioSec = Math.max(0, (size - 44) / 32000);
    const outBase = join(work, 'out');
    const model = STT_MODELS[r.modelId];
    // English-only models take English; the others detect the language when asked to.
    const language = model.englishOnly ? 'en' : r.language;
    const threads = String(r.threads ?? Math.max(1, Math.min(8, Math.floor(cpus().length / 2))));
    // Absolute paths inside the run folder (whisper also runs in it; the folder in its command line lets
    // a later start find a run a crash left behind).
    const args = ['-m', r.model, '-f', wav, '-l', language, '-t', threads, '-ml', '1', '-sow', '-ojf', '-of', outBase, '-dtw', model.dtw, '-nfa'];
    // eslint-disable-next-line no-control-regex
    const prompt = (r.prompt ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 400);
    if (prompt) args.push('--prompt', prompt);
    // Progress follows the segment times whisper prints as it goes (smooth, unlike -pp's coarse steps).
    let tail = '';
    let best = 0;
    const run = await runGuarded(r.bin, args, work, 'whisper.pid', {
      signal: r.signal,
      stallMs: 180_000,
      onOut: (s) => {
        tail = (tail + s).slice(-2000);
        const t = lastPrintedTime(tail);
        if (t !== null && audioSec > 0) {
          const v = Math.min(0.99, t / audioSec);
          if (v > best) {
            best = v;
            r.progress?.(v);
          }
        }
      },
    });
    if (r.signal?.aborted) throw new TranscribeError('Stopped.', 'stopped');
    if (run.stalled) throw new TranscribeError('Speech-to-text stopped making progress.', 'stalled');
    if (run.code !== 0) throw new TranscribeError('Speech-to-text failed on this clip.', 'failed');
    let raw: string;
    try {
      raw = await readFile(`${outBase}.json`, 'utf8');
    } catch {
      throw new TranscribeError('Speech-to-text failed on this clip.', 'failed');
    }
    const parsed = parseWhisperJson(raw, r.from ?? 0);
    r.progress?.(1);
    return { ...parsed, audioSec, tookSec: (Date.now() - started) / 1000 };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** At startup: stop a whisper or ffmpeg an earlier session left running, and remove the old run folders. */
export async function cleanRunLeftovers(workDir: string): Promise<void> {
  const names = await readdir(workDir).catch(() => [] as string[]);
  for (const n of names) {
    if (!/^run-[A-Za-z0-9]+$/.test(n)) continue;
    const dir = join(workDir, n);
    for (const pid of ['whisper.pid', 'ffmpeg.pid']) killLeftover(join(dir, pid), dir);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
