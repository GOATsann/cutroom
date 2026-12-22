import { Worker } from 'node:worker_threads';
import { DEFAULT_LIMITS, type SandboxLimits, type SandboxOutcome } from './quickjs';

/** What the sandbox calls on the host: one API method by name with parsed arguments. */
export interface ScriptTarget {
  readonly methods: string[];
  call(method: string, args: unknown): Promise<unknown>;
}

export interface RunOptions {
  /** Path of the built worker script (sandboxWorker.js next to the main bundle). */
  workerPath: string;
  limits?: Partial<SandboxLimits>;
  /** Stops the run (the worker is terminated at once). */
  signal?: AbortSignal;
}

/** Upper bound for the result of one API call, as JSON. */
const MAX_CALL_RESULT = 2_000_000;

/**
 * Run an agent's script in a fresh worker thread with QuickJS inside. The
 * worker gets no environment and a small heap; it is terminated after the time
 * limit (plus a grace period) even if the engine inside never returns.
 */
export function runScript(code: string, target: ScriptTarget, options: RunOptions): Promise<SandboxOutcome> {
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits };
  if (typeof code !== 'string' || code.length > 200_000) return Promise.resolve({ ok: false, error: 'A script must be text of at most 200,000 characters.', logs: [] });
  return new Promise((resolve) => {
    const worker = new Worker(options.workerPath, {
      env: {},
      argv: [],
      execArgv: [],
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    });
    // The worker prints nothing we use; drain its streams so they never fill up.
    worker.stdout.resume();
    worker.stderr.resume();
    let done = false;
    const finish = (outcome: SandboxOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(kill);
      options.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve(outcome);
    };
    const kill = setTimeout(() => finish({ ok: false, error: 'The script took too long and was stopped.', logs: [] }), limits.timeoutMs + 3000);
    const onAbort = () => finish({ ok: false, error: 'The script was stopped.', logs: [] });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort);
    worker.on('error', (e) => finish({ ok: false, error: /memory/i.test(e.message) ? 'The script used too much memory and was stopped.' : `The sandbox stopped: ${e.message}`, logs: [] }));
    worker.on('exit', () => finish({ ok: false, error: 'The sandbox stopped unexpectedly.', logs: [] }));
    worker.on('message', (msg: { type?: string; id?: number; method?: unknown; args?: unknown; outcome?: SandboxOutcome }) => {
      if (msg?.type === 'done' && msg.outcome) {
        finish(msg.outcome);
        return;
      }
      if (msg?.type !== 'call' || typeof msg.id !== 'number') return;
      const id = msg.id;
      const reply = (ok: boolean, json?: string, error?: string) => {
        if (!done) worker.postMessage({ type: 'reply', id, ok, json, error });
      };
      let args: unknown;
      try {
        args = JSON.parse(typeof msg.args === 'string' ? msg.args : 'null');
      } catch {
        reply(false, undefined, 'The arguments are not valid JSON.');
        return;
      }
      target
        .call(typeof msg.method === 'string' ? msg.method : '', args)
        .then((value) => {
          const json = JSON.stringify(value ?? null);
          if (json.length > MAX_CALL_RESULT) reply(false, undefined, 'The result is too large to return.');
          else reply(true, json);
        })
        .catch((e: unknown) => reply(false, undefined, e instanceof Error ? e.message : String(e)));
    });
    worker.postMessage({ type: 'run', code, methods: target.methods, limits });
  });
}
