import { contextBridge, ipcRenderer } from 'electron';
import type { CutoutBridge, CutoutFromPage, CutoutToPage } from '../shared/cutout';

/**
 * The Remove background page's only bridge. The main process hands this preload one end of
 * a MessagePort whose other end is the job's utility process (src/main/cutout/runner.ts); the page
 * itself never holds the port. Through it: the next piece of work, replies, and the WebM in chunks
 * (each waits until the job has written it). No other channel, no Node, no file access.
 */
let port: MessagePort | null = null;
const inbox: CutoutToPage[] = [];
let waiting: ((m: CutoutToPage) => void) | null = null;
let wrote: (() => void) | null = null;
const outbox: CutoutFromPage[] = [];

ipcRenderer.on('cutout:port', (e) => {
  if (port || !e.ports[0]) return;
  port = e.ports[0];
  port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as CutoutToPage;
    if (m?.kind === 'wrote') {
      const w = wrote;
      wrote = null;
      w?.();
      return;
    }
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(m);
    } else inbox.push(m);
  };
  port.start();
  for (const m of outbox.splice(0)) port.postMessage(m);
});

const post = (m: CutoutFromPage) => (port ? port.postMessage(m) : void outbox.push(m));

const bridge: CutoutBridge = {
  next: () => (inbox.length ? Promise.resolve(inbox.shift()!) : new Promise<CutoutToPage>((resolve) => (waiting = resolve))),
  send: (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'fail') post({ kind: 'fail', message: String(m.message).slice(0, 2000) });
    else if (m.kind === 'ready') post({ kind: 'ready', backend: m.backend === 'webgpu' ? 'webgpu' : 'wasm', threads: Number(m.threads) || 1 });
    else if (m.kind === 'matte') post({ kind: 'matte', alpha: m.alpha });
    else if (m.kind === 'encoded') post({ kind: 'encoded' });
    else if (m.kind === 'done') post({ kind: 'done', size: Number(m.size) });
  },
  chunk: (position, data) =>
    new Promise<void>((resolve) => {
      wrote = resolve;
      post({ kind: 'chunk', position: Number(position), data });
    }),
};

contextBridge.exposeInMainWorld('cutroomCutout', bridge);
