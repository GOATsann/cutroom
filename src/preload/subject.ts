import { contextBridge, ipcRenderer } from 'electron';
import type { SubjectBridge, SubjectFromPage, SubjectToPage } from '../shared/subject';

/**
 * The face page's only bridge (the "covers the subject" check). The main process hands this
 * preload one end of a MessagePort (src/main/subject/setup.ts); the page itself never holds it.
 * Through it: the next frame to look at, and the faces found. No other channel, no Node, no files.
 */
let port: MessagePort | null = null;
const inbox: SubjectToPage[] = [];
let waiting: ((m: SubjectToPage) => void) | null = null;
const outbox: SubjectFromPage[] = [];

ipcRenderer.on('subject:port', (e) => {
  if (port || !e.ports[0]) return;
  port = e.ports[0];
  port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as SubjectToPage;
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(m);
    } else inbox.push(m);
  };
  port.start();
  for (const m of outbox.splice(0)) port.postMessage(m);
});

const post = (m: SubjectFromPage) => (port ? port.postMessage(m) : void outbox.push(m));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const bridge: SubjectBridge = {
  next: () => (inbox.length ? Promise.resolve(inbox.shift()!) : new Promise<SubjectToPage>((resolve) => (waiting = resolve))),
  send: (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'ready') post({ kind: 'ready' });
    else if (m.kind === 'fail') post({ kind: 'fail', ...(typeof m.id === 'number' ? { id: m.id } : {}), message: String(m.message).slice(0, 2000) });
    else if (m.kind === 'faces' && Array.isArray(m.faces))
      post({ kind: 'faces', id: num(m.id), faces: m.faces.slice(0, 32).map((f) => ({ x0: num(f.x0), y0: num(f.y0), x1: num(f.x1), y1: num(f.y1), score: num(f.score) })) });
  },
};

contextBridge.exposeInMainWorld('cutroomSubject', bridge);
