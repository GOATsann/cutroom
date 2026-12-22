import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The progress bar between whisper's real ticks. whisper prints its
 * segments window by window, so a short clip reported nothing until it was nearly done ("Transcribing
 * 0%", then a jump). Between real ticks the bar now moves by the time that has passed against the
 * speed this model ran at before on this computer: never backwards, and never to 100% before the run
 * is done.
 *
 * The speed is two numbers per model, learned from each finished run and kept in `speed.json` in the
 * speech-to-text folder: `startSec` (loading the model and cutting the audio, the part that does not
 * grow with the clip) and `rate` (seconds of audio per second after that).
 */
export interface SttSpeed {
  startSec: number;
  rate: number;
}

/** Before anything was measured (about what an Apple M1 does). */
export const DEFAULT_SPEED: Readonly<Record<string, SttSpeed>> = {
  small: { startSec: 1.5, rate: 20 },
  best: { startSec: 2.5, rate: 8 },
  'tiny.en': { startSec: 0.4, rate: 60 },
};
const FALLBACK: SttSpeed = { startSec: 1.5, rate: 15 };

/** The most the bar shows before the run is done. */
export const EASE_MAX = 0.99;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function defaultSpeed(model: string): SttSpeed {
  return { ...(DEFAULT_SPEED[model] ?? FALLBACK) };
}

/** How long a run of `audioSec` of audio should take at this speed (seconds). */
export function expectedSec(speed: SttSpeed, audioSec: number): number {
  return speed.startSec + audioSec / speed.rate;
}

/**
 * The speed after one more finished run (half the old value, half the new one). A long run says most
 * about the rate, a short one about the start: each updates the number it can measure.
 */
export function learnSpeed(prev: SttSpeed, audioSec: number, tookSec: number): SttSpeed {
  if (!(audioSec > 0) || !(tookSec > 0)) return prev;
  const next = { ...prev };
  if (audioSec / prev.rate >= prev.startSec) {
    const rate = audioSec / Math.max(0.05, tookSec - prev.startSec);
    next.rate = clamp((prev.rate + clamp(rate, 0.2, 500)) / 2, 0.2, 500);
  } else {
    const start = tookSec - audioSec / prev.rate;
    next.startSec = clamp((prev.startSec + clamp(start, 0.05, 60)) / 2, 0.05, 60);
  }
  return next;
}

const speedFile = (dir: string) => join(dir, 'speed.json');

/** The remembered speed of a model (the default when none was measured or the file is unreadable). */
export async function readSpeed(dir: string, model: string): Promise<SttSpeed> {
  try {
    const all = JSON.parse(await readFile(speedFile(dir), 'utf8')) as Record<string, Partial<SttSpeed> | undefined>;
    const s = all[model];
    if (s && typeof s.startSec === 'number' && typeof s.rate === 'number' && s.startSec > 0 && s.rate > 0 && Number.isFinite(s.startSec) && Number.isFinite(s.rate)) return { startSec: clamp(s.startSec, 0.05, 60), rate: clamp(s.rate, 0.2, 500) };
  } catch {
    // Nothing measured yet.
  }
  return defaultSpeed(model);
}

/** Remember a model's speed (the other models' stay). Never throws: the bar works without it. */
export async function writeSpeed(dir: string, model: string, speed: SttSpeed): Promise<void> {
  try {
    let all: Record<string, SttSpeed> = {};
    try {
      const old = JSON.parse(await readFile(speedFile(dir), 'utf8')) as unknown;
      if (old && typeof old === 'object' && !Array.isArray(old)) all = old as Record<string, SttSpeed>;
    } catch {
      // A new file.
    }
    all[model] = { startSec: Math.round(speed.startSec * 1000) / 1000, rate: Math.round(speed.rate * 1000) / 1000 };
    await writeFile(speedFile(dir), JSON.stringify(all), { mode: 0o600 });
  } catch {
    // Not remembered this time.
  }
}

/**
 * One run's bar. `tick` takes whisper's real progress; `value` gives what to show now. From the last
 * real tick (or the start) it moves towards the end over the time the rest should take: 90% of the
 * way in that time, then ever slower, so a run slower than expected still moves and never arrives.
 */
export class EasedProgress {
  private shown = 0;
  private from = 0;
  private at: number;
  private leftSec: number;

  constructor(
    private readonly audioSec: number,
    private readonly speed: SttSpeed,
    now: number,
  ) {
    this.at = now;
    this.leftSec = Math.max(0.3, expectedSec(speed, Math.max(0, audioSec)));
  }

  /** whisper's own progress (0..1) at `now` (milliseconds). A tick behind the bar does not move it back. */
  tick(real: number, now: number): void {
    const r = clamp(real, 0, EASE_MAX);
    this.shown = Math.max(this.value(now), r);
    this.from = this.shown;
    this.at = now;
    this.leftSec = Math.max(0.3, ((1 - r) * Math.max(0, this.audioSec)) / this.speed.rate);
  }

  /** What the bar shows at `now` (milliseconds): 0 up to 0.99, never less than before. */
  value(now: number): number {
    const x = Math.max(0, (now - this.at) / 1000) / this.leftSec;
    const f = x <= 1 ? 0.9 * x : 0.9 + 0.1 * (1 - Math.exp(1 - x));
    this.shown = Math.max(this.shown, Math.min(EASE_MAX, this.from + (EASE_MAX - this.from) * f));
    return this.shown;
  }
}
