import { open, type FileHandle } from 'node:fs/promises';
import type { CutoutFromPage, CutoutPageJob, CutoutToPage } from '../../shared/cutout';
import { CutoutError, maxPreviewBytes, type CutoutPage } from './job';

/**
 * The job's side of the locked page, over a MessagePort between the job's utility process and
 * the page (src/main/cutout/utility.ts; the main process only hands the two ends over). One piece of
 * work at a time; every reply is checked: a matte of the wrong size, a reply out of turn, a chunk
 * outside the file's limit or anything else unexpected ends the job (never a throw in a listener).
 * The WebM arrives in chunks at their byte offsets and is written straight to its file, one write at a
 * time, each acknowledged (`wrote`) so the page waits for the disk.
 */

/** The two ends a port gives (Electron's MessagePortMain, Node's MessagePort, or a test's stand-in). */
export interface PortLike {
  send(message: CutoutToPage, transfer?: ArrayBuffer[]): void;
  onMessage(listener: (message: unknown) => void): void;
  close(): void;
}

const WRONG = 'The background removal stopped: the page sent something unexpected.';

type Wait = 'ready' | 'matte' | 'encoded' | 'done';

/** A view's bytes as an ArrayBuffer of their own (so only these bytes are transferred). */
function own(v: Uint8Array): Uint8Array {
  return v.byteOffset === 0 && v.byteLength === v.buffer.byteLength && v.buffer instanceof ArrayBuffer ? v : v.slice();
}

export async function openPortPage(port: PortLike, job: CutoutPageJob, webm: string, signal: AbortSignal, o: { stallMs?: number } = {}): Promise<CutoutPage> {
  const limit = maxPreviewBytes(job);
  let file: FileHandle | null = null;
  let size = 0;
  let writes: Promise<void> = Promise.resolve();
  let dead: Error | null = null;
  let waiting: { kind: Wait; resolve(v: unknown): void; reject(e: Error): void } | null = null;
  let last = Date.now();
  const stallMs = o.stallMs ?? 60_000;
  const stop = (e: Error) => {
    if (dead) return;
    dead = e;
    const w = waiting;
    waiting = null;
    w?.reject(e);
    clearInterval(watch);
    try {
      port.close();
    } catch {
      // Already closed.
    }
  };
  const watch = setInterval(() => {
    if (waiting && Date.now() - last > stallMs) stop(new CutoutError('The background removal stopped moving forward, so it was stopped. Try again.'));
  }, 1000);
  watch.unref?.();
  signal.addEventListener('abort', () => stop(new CutoutError('Cancelled.')), { once: true });
  const answer = (kind: Wait, value: unknown) => {
    if (!waiting || waiting.kind !== kind) return stop(new CutoutError(WRONG));
    const w = waiting;
    waiting = null;
    last = Date.now();
    w.resolve(value);
  };
  port.onMessage((raw) => {
    if (dead) return;
    const m = raw as CutoutFromPage;
    if (!m || typeof m !== 'object') return stop(new CutoutError(WRONG));
    switch (m.kind) {
      case 'ready':
        return answer('ready', { threads: typeof m.threads === 'number' && m.threads >= 1 ? Math.floor(m.threads) : 1, backend: m.backend === 'webgpu' ? 'webgpu' : 'wasm' });
      case 'matte':
        if (!(m.alpha instanceof Uint8Array) || m.alpha.length !== job.modelWidth * job.modelHeight) return stop(new CutoutError(WRONG));
        return answer('matte', m.alpha);
      case 'encoded':
        return answer('encoded', undefined);
      case 'chunk': {
        const { position, data } = m;
        if (!(data instanceof Uint8Array) || !Number.isInteger(position) || position < 0 || position + data.length > limit) return stop(new CutoutError('The preview copy came out wrong.'));
        last = Date.now();
        writes = writes.then(async () => {
          if (dead) return;
          file ??= await open(webm, 'w', 0o600);
          await file.write(data, 0, data.length, position);
          size = Math.max(size, position + data.length);
          if (!dead) port.send({ kind: 'wrote' });
        });
        writes.catch((e: unknown) => stop(new CutoutError(`The preview copy could not be written (${e instanceof Error ? e.message : String(e)}).`)));
        return;
      }
      case 'done':
        return void writes.then(() => answer('done', typeof m.size === 'number' ? m.size : -1));
      case 'fail':
        return stop(new CutoutError(`The background removal failed: ${String(m.message).slice(0, 300)}`));
      default:
        return stop(new CutoutError(WRONG));
    }
  });
  const ask = <T>(kind: Wait, msg: CutoutToPage | null, transfer?: ArrayBuffer[]): Promise<T> => {
    if (dead) return Promise.reject(dead);
    if (waiting) return Promise.reject(new CutoutError('One piece of work at a time.'));
    const p = new Promise<T>((resolve, reject) => {
      waiting = { kind, resolve: resolve as (v: unknown) => void, reject };
    });
    last = Date.now();
    if (msg) port.send(msg, transfer);
    return p;
  };
  const ready = await ask<{ threads: number; backend: 'webgpu' | 'wasm' }>('ready', { kind: 'job', job });
  return {
    threads: ready.threads,
    backend: ready.backend,
    matte: (rgb) => {
      const b = own(rgb);
      return ask<Uint8Array>('matte', { kind: 'matte', rgb: b }, [b.buffer as ArrayBuffer]);
    },
    encode: (rgba) => {
      const b = own(rgba);
      return ask<void>('encoded', { kind: 'encode', rgba: b }, [b.buffer as ArrayBuffer]);
    },
    finish: async () => {
      const said = await ask<number>('done', { kind: 'finish' });
      await writes;
      if (dead) throw dead;
      await file?.close();
      file = null;
      if (said !== size) throw new CutoutError('The preview copy came out wrong.');
      return size;
    },
    close: async () => {
      if (!dead) {
        try {
          port.send({ kind: 'stop' });
        } catch {
          // Already gone.
        }
        stop(new CutoutError('Closed.'));
      }
      await writes.catch(() => undefined);
      await file?.close().catch(() => undefined);
      file = null;
    },
  };
}
