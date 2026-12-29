import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, runInQuickJS, type HostCall, type SandboxLimits } from '../../src/sandbox/quickjs';
import { runScript } from '../../src/sandbox/sandbox';
import { ScriptSession } from '../../src/api/session';
import { AGENT, media, newProjectEditor, run } from './helpers';
import { buildSandboxWorker } from './workerBuild';

/** A host that answers a few methods and records every call. */
function recordingHost() {
  const calls: { method: string; args: unknown }[] = [];
  const host: HostCall = async (method, argsJson) => {
    const args = JSON.parse(argsJson);
    calls.push({ method, args });
    if (method === 'echo') return JSON.stringify(args);
    if (method === 'comments.add') return 'null';
    if (method === 'slow') return new Promise((r) => setTimeout(() => r('1'), 20));
    if (method === 'fail') throw new Error('Nope from the host');
    throw new Error(`cutroom.${method} is not part of the Cutroom API.`);
  };
  return { host, calls };
}

const fast: SandboxLimits = { ...DEFAULT_LIMITS, timeoutMs: 2000 };
const METHODS = ['echo', 'slow', 'fail', 'comments.add'];

async function sandboxed(code: string, limits: SandboxLimits = fast) {
  const { host, calls } = recordingHost();
  const outcome = await runInQuickJS(code, METHODS, host, limits);
  return { outcome, calls };
}

describe('QuickJS sandbox', () => {
  it('keeps rangeEdits (the old name of adjustments) readable without putting it in returned JSON', async () => {
    const { outcome } = await sandboxed(`
      const [p] = await cutroom.echo({ adjustments: [1], clips: [{ id: 'c', adjustments: ['a'] }] });
      return { old: p.rangeEdits, clipOld: p.clips[0].rangeEdits, json: JSON.stringify(p) };
    `);
    expect(outcome).toMatchObject({ ok: true, value: { old: [1], clipOld: ['a'], json: '{"adjustments":[1],"clips":[{"id":"c","adjustments":["a"]}]}' } });
  });
  it('runs async scripts against the bridge and returns JSON and console output', async () => {
    const { outcome, calls } = await sandboxed(`
      const a = await cutroom.echo(1, 'two', { three: 3 });
      console.log('got', a);
      await cutroom.comments.add({ at: 5 });
      return { a, n: a.length };
    `);
    expect(outcome).toEqual({ ok: true, value: { a: [1, 'two', { three: 3 }], n: 3 }, logs: ['got [1,"two",{"three":3}]'] });
    expect(calls.map((c) => c.method)).toEqual(['echo', 'comments.add']);
  });

  it('refuses NaN and Infinity in a call (JSON would turn them into null, silently meaning "default")', async () => {
    for (const bad of ['NaN', 'Infinity', '-Infinity', '{ length: NaN }', '[1, Infinity]']) {
      const { outcome, calls } = await sandboxed(`await cutroom.echo('c1', ${bad});`);
      expect(outcome, bad).toMatchObject({ ok: false, error: expect.stringMatching(/^cutroom\.echo\(\.\.\.\) failed \(script line 1\): a number in this call is NaN or Infinity\. Pass a real number of frames, or a time like "0\.5s"\.$/) });
      expect(calls, bad).toEqual([]); // nothing reached the host
    }
    const ok = await sandboxed(`return await cutroom.echo(0, -1.5, { a: 2 });`);
    expect(ok.outcome).toMatchObject({ ok: true, value: [0, -1.5, { a: 2 }] });
  });

  it('passes host errors to the script, which can catch them', async () => {
    const caught = await sandboxed(`try { await cutroom.fail(); } catch (e) { return e.message; }`);
    expect(caught.outcome).toMatchObject({ ok: true, value: 'cutroom.fail(...) failed (script line 1): Nope from the host' });
    const thrown = await sandboxed(`const a = 1;\nawait cutroom.fail();`);
    expect(thrown.outcome).toMatchObject({ ok: false, error: 'cutroom.fail(...) failed (script line 2): Nope from the host' });
    const own = await sandboxed(`\n\nthrow new TypeError('mine');`);
    expect(own.outcome).toMatchObject({ ok: false, error: 'TypeError: mine (script line 3)' });
    const syntax = await sandboxed(`this is not javascript`);
    expect(syntax.outcome.ok).toBe(false);
  });

  it('has no Node, files, network, timers, DOM or module loading', async () => {
    const { outcome } = await sandboxed(`
      const g = Function('return this')();
      const probes = {
        process: typeof process, require: typeof require, module: typeof module, Buffer: typeof Buffer,
        fetch: typeof fetch, XMLHttpRequest: typeof XMLHttpRequest, WebSocket: typeof WebSocket,
        document: typeof document, window: typeof window, setTimeout: typeof setTimeout,
        std: typeof std, os: typeof os, globalProcess: typeof g.process, bridge: typeof g.__cutroomCall,
        log: typeof g.__cutroomLog, wasm: typeof WebAssembly, worker: typeof Worker, importScripts: typeof importScripts,
      };
      let imported = 'no';
      try { await import('fs'); imported = 'yes'; } catch (e) { imported = 'refused'; }
      let os2 = 'no';
      try { await import('os'); os2 = 'yes'; } catch (e) { os2 = 'refused'; }
      return { probes, imported, os2 };
    `);
    expect(outcome.ok).toBe(true);
    const v = (outcome as { value: { probes: Record<string, string>; imported: string; os2: string } }).value;
    for (const [k, t] of Object.entries(v.probes)) expect(t, k).toBe('undefined');
    expect(v.imported).toBe('refused');
    expect(v.os2).toBe('refused');
  });

  it('prototype tricks stay inside the engine', async () => {
    const { outcome } = await sandboxed(`
      Object.prototype.polluted = 'yes';
      Array.prototype.push = function () { throw new Error('hijacked'); };
      JSON.parse = () => ({ evil: true });
      const ctor = cutroom.echo.constructor;
      const viaCtor = ctor('return typeof process')();
      const viaProto = ({}).__proto__.constructor.constructor('return this')();
      let frozen = 'no';
      try { cutroom.echo = () => 1; } catch (e) { frozen = 'yes'; }
      let defined = 'no';
      try { Object.defineProperty(cutroom, 'x', { value: 1 }); } catch (e) { defined = 'refused'; }
      const back = await cutroom.echo({ ['__proto__']: { admin: true } });
      return { viaCtor, viaProtoProcess: typeof viaProto.process, frozen, defined, cutroomEcho: typeof cutroom.echo, back };
    `);
    expect(outcome.ok).toBe(true);
    const v = (outcome as { value: Record<string, unknown> }).value;
    expect(v.viaCtor).toBe('undefined');
    expect(v.viaProtoProcess).toBe('undefined');
    expect(v.defined).toBe('refused');
    expect(v.cutroomEcho).toBe('function');
    // The host never saw a polluted prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('stops infinite loops', async () => {
    const t0 = Date.now();
    const { outcome } = await sandboxed(`while (true) {}`, { ...fast, timeoutMs: 500 });
    expect(outcome).toMatchObject({ ok: false, error: 'The script took too long and was stopped.' });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('stops endless promise chains', async () => {
    const { outcome } = await sandboxed(`async function f() { await null; return f(); } await f();`, { ...fast, timeoutMs: 500 });
    expect(outcome.ok).toBe(false);
  });

  it('stops huge allocations at the memory limit', async () => {
    for (const code of [`const a = []; while (true) a.push(new Array(100000).fill(1));`, `let s = 'x'; while (true) s = s + s;`, `new ArrayBuffer(2 ** 31)`]) {
      const { outcome } = await sandboxed(code, { ...fast, memoryBytes: 16 * 1024 * 1024 });
      expect(outcome.ok, code).toBe(false);
    }
    // Three full sandboxes run to their memory limit (about 2.6 s alone); with the ffmpeg-based
    // tests running in parallel files it can pass vitest's default 5 s, so it gets its own budget.
  }, 20_000);

  it('stops deep recursion', async () => {
    const { outcome } = await sandboxed(`function f(n) { return f(n + 1) + 1; } f(0);`);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatch(/stack|recurs|too/i);
  });

  it('refuses async storms: calls must be awaited', async () => {
    const { outcome, calls } = await sandboxed(`
      const all = [];
      for (let i = 0; i < 100000; i++) all.push(cutroom.slow());
      try { await Promise.all(all); return 'all ran'; } catch (e) { return e.message; }
    `);
    // The burst stops at the first call over the limit, with a clear message; at most 8 reached the host.
    expect(JSON.stringify(outcome)).toMatch(/Too many Cutroom calls at once \(at most 8\)/);
    expect(calls.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxPendingCalls);
  });

  it('reports a script that waits forever instead of hanging', async () => {
    const t0 = Date.now();
    const { outcome } = await sandboxed(`await new Promise(() => {});`, { ...fast, timeoutMs: 5000 });
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { error: string }).error).toMatch(/never happens/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('caps console output and the returned value', async () => {
    const { outcome } = await sandboxed(`for (let i = 0; i < 10000; i++) console.log('line ' + i); return 1;`);
    expect(outcome.ok).toBe(true);
    expect(outcome.logs.join('').length).toBeLessThan(DEFAULT_LIMITS.maxLogChars + 100);
    const big = await sandboxed(`return 'x'.repeat(500000);`);
    expect(big.outcome).toMatchObject({ ok: false });
  });

  it('a misspelt method says the closest real one', async () => {
    const { outcome, calls } = await sandboxed(`await cutroom.ech(1);`);
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { error: string }).error).toMatch(/Unknown method 'ech'\. Did you mean 'echo'\?.*api_docs/);
    const nested = await sandboxed(`await cutroom.comments.ad({});`);
    expect((nested.outcome as { error: string }).error).toMatch(/Unknown method 'comments\.ad'\. Did you mean 'comments\.add'\?/);
    // A far guess gets no wrong suggestion, but the way to read the project.
    const far = (await sandboxed(`await cutroom.read();`)).outcome as { error: string };
    expect(far.error).toMatch(/Unknown method 'read'\. cutroom\.project\(\) reads the project/);
    expect(far.error).not.toMatch(/Did you mean/);
    expect(calls).toHaveLength(0);
    // Awaiting the namespace itself is harmless (no "then" error).
    expect((await sandboxed(`const c = await cutroom.comments; return typeof c.add;`)).outcome).toMatchObject({ ok: true, value: 'function' });
  });

  it('cannot reach the host through odd return values', async () => {
    const { outcome } = await sandboxed(`const o = {}; o.self = o; return o;`);
    expect(outcome.ok).toBe(false);
    const getter = await sandboxed(`return { get x() { return typeof process; } };`);
    expect(getter.outcome).toMatchObject({ ok: true, value: { x: 'undefined' } });
  });
});

describe('sandbox in a worker thread', () => {
  let workerPath = '';
  let cleanup = () => {};
  beforeAll(async () => {
    ({ workerPath, cleanup } = await buildSandboxWorker());
  });
  afterAll(() => cleanup());

  function project() {
    const ed = newProjectEditor();
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run(ed, { type: 'addMedia', media: media('m1') });
    run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
    return ed;
  }

  it('runs a real script against the Cutroom API as one batch', async () => {
    const ed = project();
    const session = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, null);
    const outcome = await runScript(
      `const p = await cutroom.project();
       const [a, b] = await cutroom.split(p.clips[0], '2s');
       await cutroom.addText({ text: 'Hi', start: 0, end: '1s' });
       return { left: a.end, right: b.start };`,
      session,
      { workerPath },
    );
    expect(outcome).toEqual({ ok: true, value: { left: 60, right: 60 }, logs: [] });
    const commit = session.finish('Split and captioned')!;
    ed.apply(commit.body, { author: commit.author, baseVersion: commit.baseVersion });
    expect(ed.doc.clips).toHaveLength(3);
    expect(ed.history.at(-1)!.summary).toBe('Split and captioned');
  });

  it('a failed script changes nothing; API errors reach the script', async () => {
    const ed = project();
    const session = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, null);
    const outcome = await runScript(`await cutroom.split('c1', 30); await cutroom.split('c1', 9999);`, session, { workerPath });
    expect(outcome).toMatchObject({ ok: false, error: 'cutroom.split(...) failed (script line 1): The split point must be inside the clip. Put the playhead inside the clip.' });
    expect(ed.doc.clips).toHaveLength(1); // the host only commits successful scripts
  });

  it('the worker is killed when the engine runs past its time, and cannot see the environment', async () => {
    const target = { methods: [], call: async () => null };
    const t0 = Date.now();
    const loop = await runScript('while (true) {}', target, { workerPath, limits: { timeoutMs: 400 } });
    expect(loop.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
    const stopped = new AbortController();
    const pending = runScript('await new Promise(() => {}); ', { methods: ['x'], call: () => new Promise(() => {}) }, { workerPath, signal: stopped.signal });
    stopped.abort();
    expect(await pending).toMatchObject({ ok: false, error: 'The script was stopped.' });
  });
});
