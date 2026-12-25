import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import releaseSyncVariant from '@jitl/quickjs-wasmfile-release-sync';

/**
 * Agent scripts run in QuickJS compiled to WebAssembly: a separate JavaScript
 * engine with its own heap. Inside it there is no Node (no require, process or
 * fs), no network, no DOM, no timers and no module loader; the only way out is
 * one bridge function that sends (method name, JSON arguments) to the host
 * and gets JSON back. The host checks every call against the Cutroom API.
 *
 * This module is used inside a worker thread (worker.ts), so a stuck engine can
 * also be killed from outside; tests call it directly.
 */

export interface SandboxLimits {
  /** Wall-clock limit for the whole script. */
  timeoutMs: number;
  /** QuickJS heap limit. */
  memoryBytes: number;
  /** QuickJS stack limit (deep recursion). */
  stackBytes: number;
  /** Host calls that may be in flight at once (await each call). */
  maxPendingCalls: number;
  /** console output kept, in characters. */
  maxLogChars: number;
  /** Size of the returned value as JSON, in characters. */
  maxResultChars: number;
  /** Size of one call's arguments as JSON, in characters. */
  maxArgChars: number;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  timeoutMs: 30_000,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 512 * 1024,
  maxPendingCalls: 8,
  maxLogChars: 20_000,
  maxResultChars: 200_000,
  maxArgChars: 1_000_000,
};

export type SandboxOutcome =
  | { ok: true; value: unknown; logs: string[] }
  | { ok: false; error: string; logs: string[] };

/** Host side of the bridge: resolves with the result as JSON, or rejects with an Error whose message the script sees. */
export type HostCall = (method: string, argsJson: string) => Promise<string>;

let modulePromise: Promise<QuickJSWASMModule> | null = null;
function quickjs(): Promise<QuickJSWASMModule> {
  modulePromise ??= newQuickJSWASMModuleFromVariant(releaseSyncVariant);
  return modulePromise;
}

/** Lines wrapScript puts before the agent's code (so error lines match the agent's script). */
const LINE_OFFSET = 2;

/**
 * Built once per run inside the engine, before the agent's code: makes
 * `cutroom.*` and `console`. A call that fails says which call it was and on
 * which line of the script; a misspelt method says the closest real one.
 */
function prelude(methods: string[], maxPending: number): string {
  const MAX_PENDING = maxPending;
  return `(function () {
  'use strict';
  const call = globalThis.__cutroomCall;
  const log = globalThis.__cutroomLog;
  delete globalThis.__cutroomCall;
  delete globalThis.__cutroomLog;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const freeze = Object.freeze;
  const methods = ${JSON.stringify(methods)};
  function lineOf(stack) {
    const m = /script\\.js:(\\d+)/.exec(String(stack || ''));
    return m ? Number(m[1]) - ${LINE_OFFSET} : null;
  }
  function distance(a, b) {
    const d = [];
    for (let i = 0; i <= a.length; i++) { d[i] = [i]; }
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1));
    return d[a.length][b.length];
  }
  // rangeEdits is the old name of adjustments in what the API returns (project(), clip(), ...).
  // Scripts written for the old name still read it: a non-enumerable alias, so returned JSON (and the
  // tokens an agent reads) has the new name only.
  const defineProperty = Object.defineProperty;
  function alias(v, depth) {
    if (!v || typeof v !== 'object' || depth > 4) return v;
    if (Array.isArray(v)) { for (const x of v) alias(x, depth + 1); return v; }
    if (Object.prototype.hasOwnProperty.call(v, 'adjustments') && !Object.prototype.hasOwnProperty.call(v, 'rangeEdits')) {
      defineProperty(v, 'rangeEdits', { value: v.adjustments, enumerable: false, writable: true, configurable: true });
    }
    if (Array.isArray(v.clips)) alias(v.clips, depth + 1);
    return v;
  }
  let pending = 0;
  const isFiniteNumber = Number.isFinite;
  /** NaN and Infinity would arrive as null (JSON has no such numbers), silently meaning "default". */
  function badNumber(v, depth) {
    if (typeof v === 'number') return !isFiniteNumber(v);
    if (v && typeof v === 'object' && (depth || 0) < 20) {
      for (const k of Object.keys(v)) if (badNumber(v[k], (depth || 0) + 1)) return true;
    }
    return false;
  }
  function method(m) {
    return function (...args) {
      if (badNumber(args)) {
        const line = lineOf(new Error().stack);
        const err = new Error('cutroom.' + m + '(...) failed' + (line ? ' (script line ' + line + ')' : '') + ': a number in this call is NaN or Infinity. Pass a real number of frames, or a time like "0.5s".');
        err.name = 'CutroomError';
        throw err;
      }
      // Calls must be awaited: a burst of un-awaited calls stops at once (nothing more is sent).
      if (pending >= ${MAX_PENDING}) {
        const err = new Error('Too many Cutroom calls at once (at most ${MAX_PENDING}). Await each call before the next.');
        err.name = 'CutroomError';
        throw err;
      }
      pending++;
      const site = new Error();
      return call(m, stringify(args)).then(
        function (s) { pending--; return s === undefined ? undefined : alias(parse(s), 0); },
        function (e) {
          pending--;
          const line = lineOf(site.stack);
          const err = new Error('cutroom.' + m + '(...) failed' + (line ? ' (script line ' + line + ')' : '') + ': ' + (e && e.message ? e.message : String(e)));
          err.name = 'CutroomError';
          throw err;
        },
      );
    };
  }
  function guard(obj, prefix) {
    const names = Object.keys(obj);
    return new Proxy(freeze(obj), {
      get(target, key, receiver) {
        if (typeof key !== 'string' || key in target || key === 'then' || key === 'toJSON') return Reflect.get(target, key, receiver);
        let best = names[0];
        for (const n of names) if (distance(key, n) < distance(key, best)) best = n;
        // Only a near miss is a misspelling: a far guess ('read' for 'clip') would send the script the wrong way.
        const near = distance(key, best) <= Math.max(1, Math.floor(key.length / 3)) || key.toLowerCase().includes(best.toLowerCase());
        throw new TypeError("Unknown method '" + prefix + key + "'. " + (near ? "Did you mean '" + prefix + best + "'? " : '') + (!prefix ? "cutroom.project() reads the project (its clips, tracks and media). " : '') + "Every method is listed in api_docs.");
      },
      set() { return false; },
      defineProperty() { return false; },
      deleteProperty() { return false; },
    });
  }
  const tree = {};
  for (const m of methods) {
    const parts = m.split('.');
    let o = tree;
    for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]] || (o[parts[i]] = {});
    o[parts[parts.length - 1]] = method(m);
  }
  function wrap(o, prefix) {
    for (const k of Object.keys(o)) if (typeof o[k] === 'object') o[k] = wrap(o[k], prefix + k + '.');
    return guard(o, prefix);
  }
  Object.defineProperty(globalThis, 'cutroom', { value: wrap(tree, ''), writable: false, enumerable: true, configurable: false });
  function fmt(v) {
    if (typeof v === 'string') return v;
    try { const s = stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
  }
  const out = function (...a) { log(a.map(fmt).join(' ')); };
  globalThis.console = freeze({ log: out, info: out, warn: out, error: out, debug: out });
})();`;
}

/** The agent's code runs as the body of an async function; its return value comes back as JSON. */
export function wrapScript(code: string): string {
  return `(async () => {\nconst __value = await (async () => {\n${code}\n})();\nreturn JSON.stringify(__value === undefined ? null : __value);\n})()`;
}

function errorText(vm: QuickJSContext, handle: QuickJSHandle): string {
  try {
    const e = vm.dump(handle) as unknown;
    if (e && typeof e === 'object') {
      const o = e as { name?: unknown; message?: unknown; stack?: unknown };
      const name = typeof o.name === 'string' ? o.name : 'Error';
      const message = typeof o.message === 'string' ? o.message : JSON.stringify(e);
      if (name === 'InternalError' && /interrupted/.test(message)) return 'The script took too long and was stopped.';
      if (name === 'InternalError' && /out of memory/.test(message)) return 'The script used too much memory and was stopped.';
      if (name === 'RangeError' && /stack/.test(message)) return 'The script recursed too deeply (stack overflow).';
      if (name === 'CutroomError') return message;
      // Where in the agent's script it happened, when the engine knows.
      const m = /script\.js:(\d+)/.exec(typeof o.stack === 'string' ? o.stack : '');
      const line = m ? Number(m[1]) - LINE_OFFSET : 0;
      return `${name}: ${message}${line > 0 ? ` (script line ${line})` : ''}`;
    }
    return String(e);
  } catch {
    return 'The script failed.';
  }
}

/**
 * Run one script. Never throws: the outcome says what happened. Every host call
 * goes through `host`, which must validate it; nothing else leaves the engine.
 */
export async function runInQuickJS(code: string, methods: string[], host: HostCall, limits: SandboxLimits = DEFAULT_LIMITS): Promise<SandboxOutcome> {
  const logs: string[] = [];
  let logChars = 0;
  const QuickJS = await quickjs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  const deadline = Date.now() + limits.timeoutMs;
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const vm = runtime.newContext();
  let pending = 0;
  let finished = false;
  const deferreds = new Set<{ dispose(): void; alive: boolean }>();

  const pump = (): string | null => {
    // Run queued promise jobs in bounded slices (an endless chain of promises is still stopped by the deadline).
    for (let i = 0; i < 1000; i += 1) {
      if (Date.now() > deadline) return 'The script took too long and was stopped.';
      const r = runtime.executePendingJobs(1000);
      if (r.error) {
        const msg = errorText(vm, r.error);
        r.error.dispose();
        // An error inside a job rejects that job's promise; only engine-level stops end the run here.
        if (/took too long|too much memory/.test(msg)) return msg;
        continue;
      }
      const n = r.value;
      if (n === 0) return null;
    }
    return 'The script took too long and was stopped.';
  };

  try {
    const callFn = vm.newFunction('__cutroomCall', (methodH, argsH) => {
      if (finished) return vm.newError({ name: 'CutroomError', message: 'The script has finished.' });
      const method = vm.typeof(methodH) === 'string' ? vm.getString(methodH) : '';
      const args = vm.typeof(argsH) === 'string' ? vm.getString(argsH) : '';
      const deferred = vm.newPromise();
      deferreds.add(deferred);
      const reject = (message: string) => {
        if (!deferred.alive) return;
        const err = vm.newError({ name: 'CutroomError', message });
        deferred.reject(err);
        err.dispose();
      };
      if (pending >= limits.maxPendingCalls) {
        reject(`Too many Cutroom calls at once (at most ${limits.maxPendingCalls}). Await each call before the next.`);
        return deferred.handle;
      }
      if (args.length > limits.maxArgChars) {
        reject('The arguments are too large.');
        return deferred.handle;
      }
      pending += 1;
      host(method, args).then(
        (json) => {
          pending -= 1;
          if (finished || !deferred.alive) return;
          const h = vm.newString(json);
          deferred.resolve(h);
          h.dispose();
          pump();
        },
        (e: unknown) => {
          pending -= 1;
          if (finished || !deferred.alive) return;
          reject(e instanceof Error ? e.message : String(e));
          pump();
        },
      );
      return deferred.handle;
    });
    vm.setProp(vm.global, '__cutroomCall', callFn);
    callFn.dispose();
    const logFn = vm.newFunction('__cutroomLog', (lineH) => {
      const line = vm.typeof(lineH) === 'string' ? vm.getString(lineH) : '';
      if (logChars < limits.maxLogChars) {
        const kept = line.slice(0, limits.maxLogChars - logChars);
        logs.push(kept);
        logChars += kept.length;
        if (logChars >= limits.maxLogChars) logs.push('[console output cut here]');
      }
    });
    vm.setProp(vm.global, '__cutroomLog', logFn);
    logFn.dispose();

    const pre = vm.evalCode(prelude(methods, limits.maxPendingCalls), 'cutroom-prelude.js', { type: 'global' });
    if (pre.error) {
      const msg = errorText(vm, pre.error);
      pre.error.dispose();
      return { ok: false, error: `Sandbox setup failed: ${msg}`, logs };
    }
    pre.value.dispose();

    const evaluated = vm.evalCode(wrapScript(code), 'script.js', { type: 'global' });
    if (evaluated.error) {
      const msg = errorText(vm, evaluated.error);
      evaluated.error.dispose();
      return { ok: false, error: msg, logs };
    }
    const promise = evaluated.value;
    const settled = vm.resolvePromise(promise);
    const stop = pump();
    if (stop) {
      promise.dispose();
      return { ok: false, error: stop, logs };
    }
    const outcome = await new Promise<SandboxOutcome>((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, error: 'The script took too long and was stopped.', logs }), Math.max(1, deadline - Date.now()));
      // A script that waits on nothing (no host call in flight, nothing queued) would wait forever.
      const watch = setInterval(() => {
        if (pending > 0) return;
        const state = vm.getPromiseState(promise);
        if (state.type === 'pending') {
          clearTimeout(timer);
          clearInterval(watch);
          resolve({ ok: false, error: 'The script is waiting for something that never happens (an await on a promise nothing resolves).', logs });
        } else if (state.type === 'fulfilled' && state.value) {
          state.value.dispose();
        } else if (state.type === 'rejected' && state.error) {
          state.error.dispose();
        }
      }, 50);
      settled.then((r) => {
        clearTimeout(timer);
        clearInterval(watch);
        if (r.error) {
          const msg = errorText(vm, r.error);
          r.error.dispose();
          resolve({ ok: false, error: msg, logs });
          return;
        }
        const json = vm.typeof(r.value) === 'string' ? vm.getString(r.value) : 'null';
        r.value.dispose();
        if (json.length > limits.maxResultChars) {
          resolve({ ok: false, error: `The returned value is too large (over ${limits.maxResultChars} characters as JSON). Return less.`, logs });
          return;
        }
        let value: unknown = null;
        try {
          value = JSON.parse(json);
        } catch {
          value = null;
        }
        resolve({ ok: true, value, logs });
      });
    });
    finished = true;
    if (promise.alive) promise.dispose();
    return outcome;
  } catch (e) {
    return { ok: false, error: `The sandbox failed: ${e instanceof Error ? e.message : String(e)}`, logs };
  } finally {
    finished = true;
    for (const d of deferreds) if (d.alive) d.dispose();
    try {
      vm.dispose();
      runtime.dispose();
    } catch {
      // A run stopped half way can leave handles behind; the worker that ran it is thrown away anyway.
    }
  }
}
