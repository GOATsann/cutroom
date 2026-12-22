import { parentPort } from 'node:worker_threads';
import { runInQuickJS, type SandboxLimits } from './quickjs';

/**
 * Worker thread that runs one agent script in QuickJS. It holds no project
 * data and no tools: it only forwards bridge calls to the host thread, which
 * checks them. The host kills this thread if it runs past its time.
 */

interface RunMessage {
  type: 'run';
  code: string;
  methods: string[];
  limits: SandboxLimits;
}

interface ReplyMessage {
  type: 'reply';
  id: number;
  ok: boolean;
  json?: string;
  error?: string;
}

const port = parentPort;
if (!port) throw new Error('The sandbox runs as a worker thread.');

const waiting = new Map<number, { resolve(json: string): void; reject(e: Error): void }>();
let nextId = 1;

port.on('message', (msg: RunMessage | ReplyMessage) => {
  if (msg?.type === 'reply') {
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.ok && typeof msg.json === 'string') w.resolve(msg.json);
    else w.reject(new Error(typeof msg.error === 'string' ? msg.error : 'The call failed.'));
    return;
  }
  if (msg?.type === 'run') {
    void runInQuickJS(
      String(msg.code),
      msg.methods,
      (method, argsJson) =>
        new Promise<string>((resolve, reject) => {
          const id = nextId++;
          waiting.set(id, { resolve, reject });
          port.postMessage({ type: 'call', id, method, args: argsJson });
        }),
      msg.limits,
    ).then((outcome) => port.postMessage({ type: 'done', outcome }));
  }
});
