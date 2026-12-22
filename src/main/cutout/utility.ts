/**
 * Remove background's job process: an Electron utility process the main process starts for
 * each cut-out (src/main/cutout/runner.ts), so the frame reading, the smoothing and the file writing
 * never run on Cutroom's main process. It gets the request and one end of a MessagePort whose other
 * end the main process gave the locked page; it talks to the page directly (portPage.ts) and tells the
 * main process only its progress and the result.
 */
import type { MessagePortMain } from 'electron';
import type { CutoutToPage } from '../../shared/cutout';
import { makeCutout, type CutoutRequest } from './job';
import { openPortPage, type PortLike } from './portPage';

export interface UtilityStart {
  type: 'start';
  request: CutoutRequest;
  dir: string;
  ffmpeg: string;
  threads: number;
  reuse: { matte: string; from: number; to: number } | null;
}

export type UtilityReport = { type: 'progress'; p: number } | { type: 'done'; files: { preview: string; matte: string } } | { type: 'error'; message: string };

const parent = process.parentPort;
const abort = new AbortController();
let started = false;

parent.on('message', (e: { data: unknown; ports: MessagePortMain[] }) => {
  const d = e.data as UtilityStart | { type: 'stop' };
  if (d?.type === 'stop') return abort.abort();
  if (d?.type !== 'start' || started || !e.ports[0]) return;
  started = true;
  const port = e.ports[0];
  const listeners: ((m: unknown) => void)[] = [];
  port.on('message', (ev) => {
    for (const l of listeners) l(ev.data);
  });
  port.start();
  const like: PortLike = {
    send: (m: CutoutToPage) => port.postMessage(m),
    onMessage: (l) => void listeners.push(l),
    close: () => port.close(),
  };
  const report = (r: UtilityReport) => parent.postMessage(r);
  void makeCutout(d.request, d.dir, {
    ffmpeg: d.ffmpeg,
    signal: abort.signal,
    threads: d.threads,
    reuse: d.reuse,
    engine: { open: (job, signal, webm) => openPortPage(like, job, webm, signal) },
    progress: (p) => report({ type: 'progress', p }),
  })
    .then((files) => report({ type: 'done', files }))
    .catch((err: unknown) => report({ type: 'error', message: err instanceof Error ? err.message : String(err) }))
    .finally(() => setTimeout(() => process.exit(0), 200));
});
