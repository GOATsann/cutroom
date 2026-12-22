/**
 * The worker's side of a job, as JSON lines on the SSH session's stdout. One message per
 * line; anything else on stdout is ignored, never trusted. Every field is checked here before the rest
 * of Cutroom sees it: texts are cut short and stripped of control characters, numbers must be finite,
 * file names must be Cutroom's own form.
 */
import { REMOTE_NAME_RE } from './quote';

export interface WorkerOutput {
  name: string;
  size: number;
  sha256: string;
}

export type WorkerMessage =
  | { t: 'hello'; v: string }
  | { t: 'progress'; p: number }
  | { t: 'note'; text: string }
  | { t: 'done'; outputs: WorkerOutput[]; result?: unknown }
  | { t: 'error'; message: string; busy?: boolean };

/** The longest line read (a done message with a transcript's words fits; anything longer is dropped). */
export const MAX_LINE = 4 * 1024 * 1024;

/** A text from the machine, safe to show: one line, no control or direction characters, at most `max` long. */
export function cleanRemoteText(v: unknown, max = 400): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** One line from the worker, or null when it is not a well-formed message. */
export function parseWorkerLine(line: string): WorkerMessage | null {
  if (line.length > MAX_LINE) return null;
  const s = line.trim();
  if (!s.startsWith('{')) return null;
  let o: Record<string, unknown>;
  try {
    const v = JSON.parse(s) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    o = v as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (o.t) {
    case 'hello':
      return typeof o.v === 'string' && o.v.length <= 64 ? { t: 'hello', v: cleanRemoteText(o.v, 64) } : null;
    case 'progress':
      return typeof o.p === 'number' && Number.isFinite(o.p) ? { t: 'progress', p: Math.max(0, Math.min(1, o.p)) } : null;
    case 'note': {
      const text = cleanRemoteText(o.text, 200);
      return text ? { t: 'note', text } : null;
    }
    case 'error':
      return { t: 'error', message: cleanRemoteText(o.message) || 'The job failed on the render machine.', ...(o.busy === true ? { busy: true } : {}) };
    case 'done': {
      if (!Array.isArray(o.outputs) || o.outputs.length > 16) return null;
      const outputs: WorkerOutput[] = [];
      for (const x of o.outputs) {
        if (!x || typeof x !== 'object') return null;
        const f = x as Record<string, unknown>;
        if (typeof f.name !== 'string' || !REMOTE_NAME_RE.test(f.name) || outputs.some((y) => y.name === f.name)) return null;
        if (typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size < 0) return null;
        if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) return null;
        outputs.push({ name: f.name, size: f.size, sha256: f.sha256 });
      }
      return { t: 'done', outputs, ...(o.result !== undefined ? { result: o.result } : {}) };
    }
    default:
      return null;
  }
}

/** Splits a stream of chunks into lines (the last, unfinished one is kept until more comes). */
export class LineSplitter {
  private rest = '';
  private dropping = false;
  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: string): void {
    let text = this.rest + chunk;
    let i = text.indexOf('\n');
    while (i >= 0) {
      const line = text.slice(0, i);
      if (!this.dropping) this.onLine(line);
      this.dropping = false;
      text = text.slice(i + 1);
      i = text.indexOf('\n');
    }
    // A line longer than the limit is dropped whole (never parsed in pieces).
    if (text.length > MAX_LINE) {
      this.dropping = true;
      text = '';
    }
    this.rest = text;
  }

  end(): void {
    if (this.rest && !this.dropping) this.onLine(this.rest);
    this.rest = '';
  }
}
