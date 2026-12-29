import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LOCAL_MACHINE, checkMachineForm, cleanCaps, cleanMachineSettings, gpuJobTypes, preRunFor, preRunWraps, sandboxFixText, type RenderMachine } from '../../src/shared/machines';
import { hasKey } from '../../src/worker/anim';
import { CHROME_PINNED_ON } from '../../src/main/machines/pins';
import { hardwareSdrEncoder, withSdrEncoder } from '../../src/main/export/sdrEncoder';
import { unzip } from '../../src/worker/unzip';
import { MachineBusyError, MachineOfflineError, MachineRouter, decide, waitNote, type ProbeResult } from '../../src/main/machines/router';
import { jobDir, preRunCheckCommand, shellLine, shq, sshArgs, workerCommand } from '../../src/main/machines/quote';
import { LineSplitter, parseWorkerLine } from '../../src/main/machines/protocol';
import { ResultError, checkDownloaded, checkLength, checkOutputs, downloadPath, magicMatches } from '../../src/main/machines/validate';
import { RemoteRunner } from '../../src/main/machines/remote';
import { MachineService } from '../../src/main/machines/service';
import { bootstrapScript, parseInfo } from '../../src/main/machines/install';
import { NODE_PINS } from '../../src/main/machines/pins';
import { RemoteExportTarget, checkTranscript } from '../../src/main/machines/jobs';
import { marker, type ExecResult, type Transport } from '../../src/main/machines/transport';
import { TaskRegistry } from '../../src/main/tasks';
import { cutSegment } from '../../src/main/machines/segment';
import { readFrames } from '../../src/main/export/frames';
import { findTool } from '../../src/main/ffprobe';

/**
 * Render machines: where a job goes (offline, busy, pinned, all
 * offline), the commands sent over SSH (quoting, no injection through names), what comes back
 * (protocol, result checks), consent before a machine is added, and a job's cleanup on success,
 * failure and cancel. Everything runs against a fake transport: no SSH, no machine.
 */

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'cutroom-r4-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const machine = (over: Partial<RenderMachine> = {}): RenderMachine => ({ id: 'mgpubox0001', name: 'Dev PC', host: 'gpu-box', user: '', port: 22, preRun: '', approvedAt: 1, addedBy: 'You', ...over });
const settingsWith = (machines: RenderMachine[], order: Partial<Record<'animation' | 'cutout' | 'export' | 'captions', string[]>>, skipBusy = false) =>
  cleanMachineSettings({ machines, order, skipBusy });

// ------------------------------------------------------------------ where a job runs

describe('where a job runs', () => {
  const probes = (m: Record<string, ProbeResult>) => async (id: string) => m[id] ?? 'offline';

  it('goes to the first machine that is online, skipping offline ones', async () => {
    expect(await decide(['a', 'b', LOCAL_MACHINE], probes({ a: 'offline', b: 'free', local: 'free' }), { skipBusy: false })).toEqual({ go: 'b' });
    expect(await decide(['a', 'b'], probes({ a: 'free', b: 'free' }), { skipBusy: false })).toEqual({ go: 'a' });
  });

  it('uses this computer only when it is in the list', async () => {
    expect(await decide(['a'], probes({ a: 'offline', local: 'free' }), { skipBusy: false })).toEqual({ wait: 'a', reason: 'offline' });
    expect(await decide(['a', LOCAL_MACHINE], probes({ a: 'offline', local: 'free' }), { skipBusy: false })).toEqual({ go: LOCAL_MACHINE });
    expect(await decide([], probes({ local: 'free' }), { skipBusy: false })).toEqual({ go: LOCAL_MACHINE });
  });

  it('waits on the first machine when every one is offline', async () => {
    expect(await decide(['a', 'b'], probes({}), { skipBusy: false })).toEqual({ wait: 'a', reason: 'offline' });
  });

  it('waits for a busy machine (never a failure), unless busy ones are skipped', async () => {
    expect(await decide(['a', 'b'], probes({ a: 'busy', b: 'free' }), { skipBusy: false })).toEqual({ wait: 'a', reason: 'busy' });
    expect(await decide(['a', 'b'], probes({ a: 'busy', b: 'free' }), { skipBusy: true })).toEqual({ go: 'b' });
    expect(await decide(['a', 'b'], probes({ a: 'busy', b: 'offline' }), { skipBusy: true })).toEqual({ wait: 'a', reason: 'busy' });
  });

  it('a pinned job uses only its machine and waits for it, busy or offline', async () => {
    expect(await decide(['a', 'b'], probes({ a: 'free', b: 'offline' }), { pinned: 'b', skipBusy: true })).toEqual({ wait: 'b', reason: 'offline' });
    expect(await decide(['a', 'b'], probes({ a: 'free', b: 'busy' }), { pinned: 'b', skipBusy: true })).toEqual({ wait: 'b', reason: 'busy' });
    expect(await decide(['a'], probes({ a: 'free', b: 'free' }), { pinned: 'b', skipBusy: false })).toEqual({ go: 'b' });
  });

  it('the router waits, tells (once) and starts by itself when the machine is back', async () => {
    const dev = machine();
    let state: ProbeResult = 'offline';
    const notes: string[] = [];
    const waits: (string | null)[] = [];
    const r = new MachineRouter({ settings: () => settingsWith([dev], { animation: [dev.id] }), probeRemote: async () => state, probeLocal: async () => 'free', notify: (t) => notes.push(t), retryMs: () => 5 });
    const p = r.acquire('animation', { signal: new AbortController().signal, onWait: (w) => waits.push(w?.note ?? null) });
    await new Promise((res) => setTimeout(res, 30));
    expect(r.waiting()).toEqual([{ type: 'animation', info: { machine: 'Dev PC', reason: 'offline', note: 'Dev PC is offline, waiting' } }]);
    state = 'free';
    const placed = await p;
    expect(placed).toEqual({ kind: 'remote', machine: expect.objectContaining({ id: dev.id }) });
    expect(notes).toEqual(['Dev PC is offline, waiting']);
    expect(waits[0]).toBe('Dev PC is offline, waiting');
    expect(waits.at(-1)).toBeNull();
    expect(r.waiting()).toEqual([]);
    r.release(placed);
  });

  it('a settings change wakes a waiting job at once (this computer added to the list)', async () => {
    const dev = machine();
    let s = settingsWith([dev], { export: [dev.id] });
    const r = new MachineRouter({ settings: () => s, probeRemote: async () => 'offline', probeLocal: async () => 'free', retryMs: () => 60_000 });
    const p = r.acquire('export', { signal: new AbortController().signal });
    await new Promise((res) => setTimeout(res, 10));
    s = settingsWith([dev], { export: [dev.id, LOCAL_MACHINE] });
    r.nudge();
    expect(await p).toEqual({ kind: 'local' });
  });

  it('one job at a time per machine: the second waits as busy until the first ends', async () => {
    const dev = machine();
    const r = new MachineRouter({ settings: () => settingsWith([dev], { cutout: [dev.id] }), probeRemote: async () => 'free', probeLocal: async () => 'free', retryMs: () => 5 });
    const first = await r.acquire('cutout', { signal: new AbortController().signal });
    let second: unknown = null;
    const p = r.acquire('cutout', { signal: new AbortController().signal }).then((x) => (second = x));
    await new Promise((res) => setTimeout(res, 30));
    expect(second).toBeNull();
    expect(r.waiting()[0]?.info.reason).toBe('busy');
    r.release(first);
    await p;
    expect(second).toEqual({ kind: 'remote', machine: expect.objectContaining({ id: dev.id }) });
  });

  it('a cancel stops a waiting job', async () => {
    const dev = machine();
    const r = new MachineRouter({ settings: () => settingsWith([dev], { captions: [dev.id] }), probeRemote: async () => 'offline', probeLocal: async () => 'free', retryMs: () => 60_000 });
    const abort = new AbortController();
    const p = r.acquire('captions', { signal: abort.signal });
    await new Promise((res) => setTimeout(res, 10));
    abort.abort();
    await expect(p).rejects.toThrow('Cancelled.');
    expect(r.waiting()).toEqual([]);
  });

  it('run: busy at the start (a wrapping check refused it) goes back to choosing; offline moves down the list', async () => {
    const a = machine({ id: 'maaaaaaaaaa', name: 'A' });
    const b = machine({ id: 'mbbbbbbbbbb', name: 'B' });
    const r = new MachineRouter({ settings: () => settingsWith([a, b], { animation: [a.id, b.id] }, true), probeRemote: async () => 'free', probeLocal: async () => 'free', retryMs: () => 5 });
    const tried: string[] = [];
    const out = await r.run(
      'animation',
      { signal: new AbortController().signal },
      async () => 'local',
      async (m) => {
        tried.push(m.name);
        if (m.name === 'A') throw new MachineBusyError('A is busy.');
        return `ran on ${m.name}`;
      },
    );
    expect(out).toBe('ran on B');
    expect(tried).toEqual(['A', 'B']);
    const r2 = new MachineRouter({ settings: () => settingsWith([a], { export: [a.id, LOCAL_MACHINE] }), probeRemote: async () => 'free', probeLocal: async () => 'free', retryMs: () => 5 });
    let n = 0;
    const out2 = await r2.run('export', { signal: new AbortController().signal }, async () => 'here', async () => {
      n += 1;
      if (n === 1) throw new MachineOfflineError('gone');
      return 'there';
    });
    expect(out2).toBe('there');
    await expect(r2.run('export', { signal: new AbortController().signal }, async () => 'here', async () => {
      throw new Error('The job failed.');
    })).rejects.toThrow('The job failed.');
  });

  it('waitNote words', () => {
    expect(waitNote('Dev PC', 'busy')).toBe('Dev PC is busy, waiting');
  });
});

// ------------------------------------------------------------------ commands

describe('commands sent over SSH', () => {
  it('quotes every argument for the remote shell', () => {
    expect(shq('plain')).toBe("'plain'");
    expect(shq("it's")).toBe(`'it'\\''s'`);
    expect(shq('$(rm -rf ~)')).toBe("'$(rm -rf ~)'");
    expect(shq('`id`;echo')).toBe("'`id`;echo'");
    expect(shellLine(['a b', 'c'])).toBe("'a b' 'c'");
    expect(() => shq('two\nlines')).toThrow();
    expect(() => shq('nul\0')).toThrow();
    // (fish reads a backslash inside single quotes as an escape: refused, so every shell agrees.)
    expect(() => shq('a\\b')).toThrow();
  });

  it('quoted arguments come back unchanged from a real shell', async () => {
    const { execFileSync } = await import('node:child_process');
    for (const s of [`it's "x" $(id) \`id\` ; | & > < * ? ~ !`, '-rf', 'äöü 🎬']) {
      expect(execFileSync('/bin/sh', ['-c', `printf %s ${shq(s)}`], { encoding: 'utf8' })).toBe(s);
    }
  });

  it('builds the worker command from Cutroom\'s own names only', () => {
    const head = "cd '.cutroom-worker/0.1.0-abcdef12' 2>/dev/null && [ -x '../tools/node-v22.24.0/bin/node' ] && [ -f worker.cjs ] || exit 97; ";
    expect(workerCommand('0.1.0-abcdef12', 'tools/node-v22.24.0', ['run', 'jobs/jabcdefabcdef', 'job.json'])).toBe(`${head}'../tools/node-v22.24.0/bin/node' 'worker.cjs' 'run' 'jobs/jabcdefabcdef' 'job.json'`);
    expect(workerCommand('0.1.0-abcdef12', 'tools/node-v22.24.0', ['setup', 'ffmpeg'], 'flock -n /tmp/gpu.lock --')).toBe(`${head}flock -n /tmp/gpu.lock -- '../tools/node-v22.24.0/bin/node' 'worker.cjs' 'setup' 'ffmpeg'`);
    expect(() => workerCommand('0.1.0; rm -rf ~', 'tools/node-v22.24.0', [])).toThrow();
    expect(() => workerCommand('0.1.0', 'tools/node-v22.24.0', ['run', 'jobs/x;id'])).toThrow();
    expect(() => workerCommand('0.1.0', '../../bin', [])).toThrow();
    expect(() => jobDir('../etc')).toThrow();
    expect(preRunCheckCommand("check 'x'")).toBe(`sh -c 'check '\\''x'\\'''`);
  });

  it('ssh gets the host as an argument after --, with host keys checked and nothing forwarded', () => {
    const a = sshArgs(machine({ host: 'gpu-box', user: 'ana', port: 2222 }), 'true');
    expect(a.slice(-3)).toEqual(['--', 'gpu-box', 'true']);
    expect(a).toEqual(expect.arrayContaining(['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no']));
    expect(a).toEqual(expect.arrayContaining(['-p', '2222', '-l', 'ana']));
    const b = sshArgs(machine(), 'true');
    expect(b).not.toContain('-p');
    expect(b).not.toContain('-l');
    expect(sshArgs(machine(), 'true', { controlDir: '/tmp/cutroom-ssh-501' })).toEqual(expect.arrayContaining(['ControlPath=/tmp/cutroom-ssh-501/%C', 'ControlMaster=auto']));
  });

  it('refuses hosts, users and names that could become options or commands', () => {
    expect(checkMachineForm({ name: 'Dev PC', host: 'gpu-box' }).ok).toBe(true);
    expect(checkMachineForm({ name: 'Box', host: '192.168.1.20', user: 'ana', port: 2222 }).ok).toBe(true);
    expect(checkMachineForm({ name: 'Box', host: 'fe80::1' }).ok).toBe(true);
    for (const host of ['-oProxyCommand=id', 'host;id', 'a b', '$(id)', 'x`id`', '', 'host\nother']) expect(checkMachineForm({ name: 'X', host }).ok).toBe(false);
    for (const user of ['-l', 'root;id', 'a b', '$USER']) expect(checkMachineForm({ name: 'X', host: 'h', user }).ok).toBe(false);
    expect(checkMachineForm({ name: '', host: 'h' }).ok).toBe(false);
    expect(checkMachineForm({ name: 'x'.repeat(41), host: 'h' }).ok).toBe(false);
    expect(checkMachineForm({ name: 'X', host: 'h', port: 70000 }).ok).toBe(false);
    expect(checkMachineForm({ name: 'X', host: 'h', preRun: 'a\nb' }).ok).toBe(false);
    const named = checkMachineForm({ name: 'Dev‮ PC\u0007', host: 'h' });
    expect(named.ok && named.value.name).toBe('Dev PC');
  });

  it('a "run before each job" ending with -- wraps the job; anything else is a check', () => {
    expect(preRunWraps('gpu-lock exclusive cutroom --wait 0 --')).toBe(true);
    expect(preRunWraps('~/bin/is_free')).toBe(false);
    expect(preRunWraps('echo --x')).toBe(false);
  });

  it('the bootstrap script pins Node by hash and downloads over https only', () => {
    const s = bootstrapScript();
    for (const p of Object.values(NODE_PINS)) {
      expect(s).toContain(p.sha256);
      expect(p.url.startsWith('https://nodejs.org/dist/')).toBe(true);
    }
    expect(s).toContain("--proto '=https'");
    expect(s).toContain('umask 077');
    // (A login shell's greeting around Cutroom's own lines is ignored.)
    expect(parseInfo('Welcome to Ubuntu!\nS=fake\nCUTROOM:S=Linux x86_64\nCUTROOM:G=NVIDIA RTX A5000\nCUTROOM:F=1000\n')).toEqual({ system: 'Linux x86_64', key: 'linux-x64', gpu: 'NVIDIA RTX A5000', freeBytes: 1024000 });
    expect(parseInfo('CUTROOM:S=Plan9 mips\nCUTROOM:F=\n').key).toBeNull();
    expect(marker('motd line\nCUTROOM:abc\nbye')).toBe('abc');
    expect(marker('CUTROOM:a\nCUTROOM:b\n')).toBe('b');
    expect(marker('nothing')).toBeNull();
  });
});

// ------------------------------------------------------------------ protocol and results

describe('what comes back from a machine', () => {
  const sha = 'a'.repeat(64);
  it('reads only well-formed JSON lines', () => {
    expect(parseWorkerLine('{"t":"progress","p":0.5}')).toEqual({ t: 'progress', p: 0.5 });
    expect(parseWorkerLine('{"t":"progress","p":7}')).toEqual({ t: 'progress', p: 1 });
    expect(parseWorkerLine('{"t":"progress","p":"x"}')).toBeNull();
    expect(parseWorkerLine('progress 50%')).toBeNull();
    expect(parseWorkerLine('{"t":"rm -rf"}')).toBeNull();
    expect(parseWorkerLine('{"t":"note","text":"Down\\u202eloading\\u0007 Chrome"}')).toEqual({ t: 'note', text: 'Down loading Chrome' });
    expect(parseWorkerLine('{"t":"error","message":"busy","busy":true}')).toEqual({ t: 'error', message: 'busy', busy: true });
    expect(parseWorkerLine(`{"t":"done","outputs":[{"name":"anim.webm","size":10,"sha256":"${sha}"}]}`)).toEqual({ t: 'done', outputs: [{ name: 'anim.webm', size: 10, sha256: sha }] });
    for (const name of ['../x', '/etc/passwd', 'a/b', '.hidden', 'A.webm']) expect(parseWorkerLine(`{"t":"done","outputs":[{"name":"${name}","size":10,"sha256":"${sha}"}]}`)).toBeNull();
    expect(parseWorkerLine(`{"t":"done","outputs":[{"name":"a.webm","size":-1,"sha256":"${sha}"}]}`)).toBeNull();
  });

  it('splits a stream into lines and drops one that is too long', () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l));
    s.push('{"t":"hel');
    s.push('lo","v":"1"}\n{"t":"progress","p":0.1}\npartial');
    s.end();
    expect(lines).toEqual(['{"t":"hello","v":"1"}', '{"t":"progress","p":0.1}', 'partial']);
    const big: string[] = [];
    const s2 = new LineSplitter((l) => big.push(l));
    s2.push('x'.repeat(5 * 1024 * 1024));
    s2.push('tail\nok\n');
    expect(big).toEqual(['ok']);
  });

  it('accepts exactly the expected files within their limits', () => {
    const exp = [
      { name: 'anim.webm', kind: 'webm' as const, maxBytes: 100 },
      { name: 'anim.mov', kind: 'mov' as const, maxBytes: 100 },
    ];
    expect(checkOutputs([{ name: 'anim.webm', size: 10, sha256: sha }, { name: 'anim.mov', size: 10, sha256: sha }], exp)).toHaveLength(2);
    expect(() => checkOutputs([{ name: 'anim.webm', size: 10, sha256: sha }], exp)).toThrow(ResultError);
    expect(() => checkOutputs([{ name: 'anim.webm', size: 101, sha256: sha }, { name: 'anim.mov', size: 1, sha256: sha }], exp)).toThrow(/larger/);
    expect(() => checkOutputs([{ name: 'anim.webm', size: 1, sha256: sha }, { name: 'anim.mov', size: 1, sha256: sha }, { name: 'extra.sh', size: 1, sha256: sha }], exp)).toThrow(/did not ask/);
  });

  it('never writes outside the job\'s own download folder', () => {
    const d = tmp();
    expect(downloadPath(d, 'anim.webm')).toBe(join(d, 'anim.webm'));
    for (const n of ['../x', '..', 'a/b', '/etc/passwd', '', '.x']) expect(() => downloadPath(d, n)).toThrow(ResultError);
    expect(() => downloadPath('relative', 'a.webm')).toThrow(ResultError);
  });

  it('checks type, size and hash of a downloaded file', async () => {
    const d = tmp();
    const f = join(d, 'a.webm');
    const bytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    writeFileSync(f, bytes);
    const good = { name: 'a.webm', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    await expect(checkDownloaded(f, good, 'webm')).resolves.toBeUndefined();
    await expect(checkDownloaded(f, { ...good, sha256: sha }, 'webm')).rejects.toThrow(/changed/);
    await expect(checkDownloaded(f, { ...good, size: 3 }, 'webm')).rejects.toThrow(/incomplete/);
    await expect(checkDownloaded(f, good, 'png')).rejects.toThrow(/kind/);
    expect(magicMatches(Buffer.from('\0\0\0\x20ftypisom'), 'mp4')).toBe(true);
    expect(magicMatches(Buffer.from('#!/bin/sh\nrm -rf'), 'mov')).toBe(false);
  });

  it('checks the length of a picture and of an export', () => {
    expect(() => checkLength({ frames: 60, seconds: 2 }, { frames: 60 })).not.toThrow();
    expect(() => checkLength({ frames: 59, seconds: 2 }, { frames: 60 })).toThrow(/59 frames/);
    expect(() => checkLength({ frames: null, seconds: 3.01 }, { seconds: 3, fps: 30 })).not.toThrow();
    expect(() => checkLength({ frames: null, seconds: 2.5 }, { seconds: 3, fps: 30 })).toThrow(/seconds/);
  });

  it('checks a transcript and moves it to the file\'s own times', () => {
    const r = checkTranscript({ language: 'en', words: [{ text: 'Hello', start: 0.1, end: 0.5 }], audioSec: 6, tookSec: 2 }, 10, 16);
    expect(r.words).toEqual([{ text: 'Hello', start: 10.1, end: 10.5 }]);
    expect(() => checkTranscript({ words: [{ text: 'x', start: 0, end: 99 }] }, 10, 16)).toThrow(/outside/);
    expect(() => checkTranscript({ words: 'nope' }, 0, 1)).toThrow();
    expect(checkTranscript({ language: '<script>', words: [] }, 0, 1).language).toBe('auto');
    // Voice without words comes along, moved the same way; stretches that make no sense are dropped.
    expect(r.unheard).toBeUndefined();
    expect(checkTranscript({ words: [], unheard: [[1, 2.5], [5, 99], 'x', [3, 2]] }, 10, 16).unheard).toEqual([[11, 12.5]]);
  });
});

// ------------------------------------------------------------------ a fake machine

/** A machine in memory: its files, and a worker that answers from a script. */
class FakeMachine implements Transport {
  readonly files = new Map<string, Buffer>();
  readonly calls: string[] = [];
  offline = false;
  /** What the worker prints for a run, by the call. */
  worker: (command: string, signal: AbortSignal) => Promise<{ lines: string[]; code: number }> = async () => ({ lines: [], code: 0 });

  async exec(_m: unknown, command: string, o: { input?: string | Buffer } = {}): Promise<ExecResult> {
    this.calls.push(command);
    if (this.offline) return { code: 255, stdout: '', stderr: 'ssh: connect to host gpu-box port 22: Connection refused' };
    const cat = /cat > '([^']+)'/.exec(command);
    if (cat) this.files.set(cat[1], Buffer.from(o.input ?? ''));
    const rm = /rm -rf -- '([^']+)'/.exec(command);
    if (rm) for (const k of [...this.files.keys()]) if (k.startsWith(`${rm[1]}/`)) this.files.delete(k);
    return { code: 0, stdout: '', stderr: '' };
  }

  async stream(_m: unknown, command: string, o: { onStdout(c: string): void; signal: AbortSignal }): Promise<ExecResult> {
    this.calls.push(command);
    if (this.offline) return { code: 255, stdout: '', stderr: 'Connection refused' };
    const r = await this.worker(command, o.signal);
    for (const l of r.lines) o.onStdout(`${l}\n`);
    return { code: r.code, stdout: '', stderr: '' };
  }

  async upload(_m: unknown, local: string, remote: string): Promise<void> {
    this.calls.push(`upload ${remote}`);
    this.files.set(remote, readFileSync(local));
  }

  async download(_m: unknown, remote: string, local: string, o: { maxBytes: number }): Promise<void> {
    this.calls.push(`download ${remote}`);
    const b = this.files.get(remote);
    if (!b) throw new Error('missing');
    if (b.length > o.maxBytes) throw new Error('too large');
    writeFileSync(local, b);
  }
}

const VERSION = '0.1.0-abcdef12';
const noInstall = { ensure: async () => undefined } as never;
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60, 7)]);
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('a job on a machine', () => {
  const setup = () => {
    const t = new FakeMachine();
    const runner = new RemoteRunner(t, noInstall, () => VERSION);
    const d = tmp();
    const input = join(d, 'clip.mov');
    writeFileSync(input, 'footage');
    return { t, runner, d, input };
  };
  const spec = (d: string, input: string) => ({ type: 'animation' as const, parts: [] as never[], job: { type: 'animation' }, inputs: [{ local: input, name: 'in-0.mov' }], expected: [{ name: 'anim.webm', kind: 'webm' as const, maxBytes: 1000 }], downloadDir: join(d, 'dl') });
  const jobRoot = (t: FakeMachine) => [...t.files.keys()].find((k) => k.includes('/jobs/'))?.replace(/\/(in|out)\/.*$|\/job\.json$/, '');

  it('uploads only its inputs, runs, downloads the checked result, and deletes its folder', async () => {
    const { t, runner, d, input } = setup();
    let root = '';
    t.worker = async (cmd) => {
      root = jobRoot(t)!;
      t.files.set(`${root}/out/anim.webm`, webm);
      expect(cmd).toContain("'worker.cjs' 'run'");
      return { lines: ['{"t":"hello","v":"x"}', '{"t":"progress","p":0.5}', `{"t":"done","outputs":[{"name":"anim.webm","size":${webm.length},"sha256":"${hash(webm)}"}]}`], code: 0 };
    };
    const progress: number[] = [];
    const r = await runner.run(machine(), spec(d, input), { signal: new AbortController().signal, progress: (p) => progress.push(p) });
    expect(readFileSync(r.files.get('anim.webm')!)).toEqual(webm);
    expect(t.calls.filter((c) => c.startsWith('upload'))).toEqual([`upload ${root}/in/in-0.mov`]);
    expect(t.calls.at(-1)).toContain(`'cancel' '${root.slice(root.indexOf('jobs/'))}'`);
    expect(t.calls.at(-1)).toContain(`rm -rf -- '${root}'`);
    expect([...t.files.keys()].filter((k) => k.startsWith(root))).toEqual([]);
    expect(progress.at(-1)).toBeGreaterThan(0.9);
  });

  it('a result that fails its checks is refused, and the folder is still deleted', async () => {
    const { t, runner, d, input } = setup();
    t.worker = async () => {
      const root = jobRoot(t)!;
      t.files.set(`${root}/out/anim.webm`, webm);
      return { lines: ['{"t":"hello","v":"x"}', `{"t":"done","outputs":[{"name":"anim.webm","size":${webm.length},"sha256":"${'0'.repeat(64)}"}]}`], code: 0 };
    };
    await expect(runner.run(machine(), spec(d, input), { signal: new AbortController().signal })).rejects.toThrow(/changed on its way/);
    expect(t.calls.at(-1)).toMatch(/rm -rf -- '\.cutroom-worker\/0\.1\.0-abcdef12\/jobs\/j[a-z0-9]{12}'/);
    expect(existsSync(join(d, 'dl'))).toBe(false);
  });

  it('a job error is shown in plain words and cleaned up', async () => {
    const { t, runner, d, input } = setup();
    t.worker = async () => ({ lines: ['{"t":"hello","v":"x"}', '{"t":"error","message":"The animation\'s code failed: x is not defined"}'], code: 1 });
    await expect(runner.run(machine(), spec(d, input), { signal: new AbortController().signal })).rejects.toThrow("The animation's code failed: x is not defined");
    expect(t.calls.at(-1)).toContain('rm -rf --');
  });

  it('a wrapping "run before each job" that refuses before the worker started means busy (the job waits, never fails)', async () => {
    const { t, runner, d, input } = setup();
    t.worker = async (cmd) => {
      expect(cmd).toContain('gpu-lock exclusive cutroom --wait 0 -- ');
      return { lines: [], code: 75 };
    };
    await expect(runner.run(machine({ preRun: 'gpu-lock exclusive cutroom --wait 0 --' }), spec(d, input), { signal: new AbortController().signal })).rejects.toBeInstanceOf(MachineBusyError);
    expect(t.calls.at(-1)).toContain('rm -rf --');
  });

  it('a machine that cannot be reached at the start is offline (the router moves on)', async () => {
    const { t, runner, d, input } = setup();
    t.offline = true;
    await expect(runner.run(machine(), spec(d, input), { signal: new AbortController().signal })).rejects.toBeInstanceOf(MachineOfflineError);
  });

  it('cancel stops the remote job and deletes its folder', async () => {
    const { t, runner, d, input } = setup();
    const abort = new AbortController();
    t.worker = (_cmd, signal) =>
      new Promise((resolve) => {
        // The session ends when Cutroom kills ssh (here: the signal).
        signal.addEventListener('abort', () => resolve({ lines: ['{"t":"hello","v":"x"}'], code: 255 }));
        setTimeout(() => abort.abort(), 5);
      });
    await expect(runner.run(machine(), spec(d, input), { signal: abort.signal })).rejects.toThrow('Cancelled.');
    const last = t.calls.at(-1)!;
    expect(last).toContain("'worker.cjs' 'cancel'");
    expect(last).toContain('rm -rf --');
    expect([...t.files.keys()].filter((k) => k.includes('/jobs/'))).toEqual([]);
  });
});

// ------------------------------------------------------------------ exports' paths

describe('an export on a machine', () => {
  it('rewrites every local path to the job folder and sends the files its steps read', async () => {
    const d = tmp();
    const work = join(d, 'Application Support', 'export-work', '1');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(work, { recursive: true });
    const media = join(d, "my clip's.mov");
    writeFileSync(media, 'video');
    writeFileSync(join(work, 'text-0.png'), 'png');
    const listFile = join(work, 'video.txt');
    writeFileSync(listFile, `file '${join(work, 'segment-0.mp4').replace(/'/g, "'\\''")}'`);
    const sent: { name: string; value: unknown }[] = [];
    const uploads: string[] = [];
    const session = {
      put: async (files: { local: string; name: string }[]) => void uploads.push(...files.map((f) => `${f.name}<-${f.local}`)),
      putJson: async (name: string, value: unknown) => void sent.push({ name, value }),
      exec: async () => ({ outputs: [], result: null }),
      get: async () => new Map(),
      close: async () => undefined,
    };
    const runner = { installer: { ensure: async () => undefined }, session: () => session } as never;
    const target = new RemoteExportTarget(runner, machine(), { workDir: work, fps: 30, downloadDir: join(d, 'dl') });
    await target.render(
      [
        { args: ['-i', `file:${media}`, '-i', `file:${join(work, 'text-0.png')}`, '-/filter_complex', join(work, 'segment-0.graph'), '-f', 'mp4', `file:${join(work, 'segment-0.mp4')}`], frames: 30, build: () => ({ args: ['-i', `file:${media}`, '-i', `file:${join(work, 'text-0.png')}`, '-/filter_complex', join(work, 'segment-0.graph'), '-f', 'mp4', `file:${join(work, 'segment-0.mp4')}`], files: [{ path: join(work, 'segment-0.graph'), content: '[0:v][1:v]overlay[v]' }] }) },
      ],
      30,
      { progress: () => undefined },
      new AbortController().signal,
    );
    const step = (sent[0].value as { steps: { args: string[]; files: { name: string; content: string }[] }[] }).steps[0];
    expect(step.args).toEqual(['-i', 'file:@JOB@/in/in-0.mov', '-i', 'file:@JOB@/in/in-1.png', '-/filter_complex', '@JOB@/work/segment-0.graph', '-f', 'mp4', 'file:@JOB@/work/segment-0.mp4']);
    expect(step.files).toEqual([{ name: 'segment-0.graph', content: '[0:v][1:v]overlay[v]' }]);
    expect(uploads).toEqual([`in-0.mov<-${media}`, `in-1.png<-${join(work, 'text-0.png')}`]);
    // The join step: the list is rewritten line by line, the final file goes to out/.
    const final = join(d, '.Trip.mp4.abc.part.mp4');
    await target.render([{ args: ['-f', 'concat', '-i', `file:${listFile}`, '-f', 'mp4', `file:${final}`], frames: 0 }], 30, { progress: () => undefined }, new AbortController().signal).catch(() => undefined);
    const join2 = (sent[1].value as { steps: { args: string[]; files: { name: string; content: string }[] }[] }).steps[0];
    expect(join2.args).toEqual(['-f', 'concat', '-i', 'file:@JOB@/work/video.txt', '-f', 'mp4', 'file:@JOB@/out/export.mp4']);
    expect(join2.files).toEqual([{ name: 'video.txt', content: "file '@JOB@/work/segment-0.mp4'" }]);
    expect(JSON.stringify(sent)).not.toContain(d);
  });
});

// ------------------------------------------------------------------ consent

describe('consent before a machine is added', () => {
  const service = (answer: boolean, host: 'ok' | 'unknown' | 'changed' = 'ok') => {
    const d = tmp();
    const asked: { message: string; detail: string }[] = [];
    const trusted: string[] = [];
    const svc = new MachineService({
      dir: d,
      transport: new FakeMachine(),
      bundle: () => ({ version: VERSION, workerFile: '/nope', animPage: null }),
      ask: async (q) => {
        asked.push(q);
        return answer;
      },
      notify: () => undefined,
      autoTest: false,
      hosts: {
        check: async () => ({ state: host }),
        scan: async () => ({ lines: ['gpu-box ssh-ed25519 AAAA'], fingerprints: ['SHA256:abc123 (ED25519)'] }),
        trust: async () => {
          trusted.push('yes');
          return true;
        },
      },
    });
    return { svc, asked, trusted, d };
  };

  it('always asks first, and saves only after a yes', async () => {
    const no = service(false);
    await expect(no.svc.add({ name: 'Dev PC', host: 'gpu-box', user: 'ana' }, 'You')).rejects.toThrow(/not added/);
    expect(no.asked[0].message).toBe('Send footage to Dev PC (ana@gpu-box) for renders?');
    expect(no.svc.get().machines).toEqual([]);
    expect(existsSync(join(no.d, 'render-machines.json'))).toBe(false);
    const yes = service(true);
    const m = await yes.svc.add({ name: 'Dev PC', host: 'gpu-box', preRun: 'gpu-lock exclusive cutroom --wait 0 --' }, 'You');
    expect(yes.svc.get().machines).toEqual([expect.objectContaining({ id: m.id, name: 'Dev PC', approvedAt: expect.any(Number) })]);
    expect(yes.asked[0].detail).toContain('gpu-lock exclusive cutroom --wait 0 --');
    expect(JSON.parse(readFileSync(join(yes.d, 'render-machines.json'), 'utf8')).machines).toHaveLength(1);
  });

  it('asks when Claude adds one, and says so', async () => {
    const s = service(true);
    await s.svc.add({ name: 'Dev PC', host: 'gpu-box' }, 'Claude');
    expect(s.asked[0].detail).toContain('Claude asked to add it.');
  });

  it('shows a new host key\'s fingerprint and trusts it only after a yes; a changed key is refused without asking', async () => {
    const s = service(true, 'unknown');
    await s.svc.add({ name: 'Cloud GPU', host: 'gpu.example.com' }, 'You');
    expect(s.asked[0].detail).toContain('SHA256:abc123 (ED25519)');
    expect(s.trusted).toEqual(['yes']);
    const n = service(false, 'unknown');
    await expect(n.svc.add({ name: 'Cloud GPU', host: 'gpu.example.com' }, 'You')).rejects.toThrow();
    expect(n.trusted).toEqual([]);
    const c = service(true, 'changed');
    await expect(c.svc.add({ name: 'Box', host: 'box' }, 'You')).rejects.toThrow(/changed/);
    expect(c.asked).toEqual([]);
  });

  it('a machine on disk that nobody approved is never kept', () => {
    const s = cleanMachineSettings({ machines: [{ ...machine(), approvedAt: 0 }], order: { animation: ['mgpubox0001', 'mmissing0000'] } });
    expect(s.machines).toEqual([]);
    expect(s.order.animation).toEqual([LOCAL_MACHINE]);
    expect(cleanMachineSettings({ localPreRun: 'gpu-lock x --' }).localPreRun).toBe('');
  });

  it('a new "run before each job" asks again; this computer\'s takes only a check', async () => {
    const s = service(true);
    const m = await s.svc.add({ name: 'Dev PC', host: 'gpu-box' }, 'You');
    await s.svc.setPreRun(m.id, '~/bin/is_free');
    expect(s.asked.at(-1)!.message).toBe('Run this on Dev PC before each job?');
    expect(s.svc.machine(m.id)!.preRun).toBe('~/bin/is_free');
    await expect(s.svc.setLocalPreRun('gpu-lock exclusive x --')).rejects.toThrow(/check/);
    await s.svc.setLocalPreRun('~/bin/mac_free');
    expect(s.asked.at(-1)!.message).toBe('Run this on this computer before each job?');
    const n = service(false);
    await n.svc.setLocalPreRun('~/bin/mac_free');
    expect(n.svc.get().localPreRun).toBe('');
  });
});

// ------------------------------------------------------------------ Tasks

describe('Tasks shows where a job runs', () => {
  it('"on Dev PC", a waiting note, and back to running when it starts', () => {
    const t = new TaskRegistry();
    const id = t.add({ kind: 'animation', title: 'Animation "Exploded view"', by: 'Claude', state: 'running' });
    t.where(id, { waiting: true, note: 'Dev PC is offline, waiting' });
    expect(t.get(id)).toEqual(expect.objectContaining({ state: 'waiting', note: 'Dev PC is offline, waiting' }));
    t.where(id, { machine: 'Dev PC', waiting: false, note: null });
    t.update(id, { progress: 0.4 });
    expect(t.get(id)).toEqual(expect.objectContaining({ state: 'running', machine: 'Dev PC', progress: 0.4, by: 'Claude' }));
    expect(t.get(id)!.note).toBeUndefined();
  });
});

// ------------------------------------------------------------------ used-range uploads

describe('only the used part of a file goes to a machine', () => {
  const ffmpeg = findTool('ffmpeg');
  const fixture = join(__dirname, '..', 'fixtures', 'testsrc-720p-8s.mp4');
  const ready = Boolean(ffmpeg) && existsSync(fixture);

  /** A source like phone footage: a key frame every second, B-frames, AAC sound; optionally a non-zero start time. */
  const source = (d: string, name: string, extra: string[] = []) => {
    const out = join(d, name);
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-i', fixture, '-c:v', 'libx264', '-g', '30', '-bf', '2', '-preset', 'ultrafast', '-c:a', 'aac', ...extra, out], { timeout: 120_000 });
    return out;
  };
  /** Each frame [from, to) as the frame picker reads it (small and grey), hashed. */
  const frames = (file: string, from: number, to: number, fps: number, shift = 0) => {
    const r = readFrames(from, to, fps, shift);
    const raw = execFileSync(ffmpeg!, ['-v', 'error', ...r.input, '-i', file, '-vf', [...r.filters, 'scale=64:36', 'format=gray'].join(','), '-frames:v', String(to - from), '-f', 'rawvideo', '-'], { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    const n = 64 * 36;
    return Array.from({ length: raw.length / n }, (_, i) => createHash('sha256').update(raw.subarray(i * n, (i + 1) * n)).digest('hex').slice(0, 12));
  };
  const sound = (file: string, at: number, dur: number) => createHash('sha256').update(execFileSync(ffmpeg!, ['-v', 'error', '-ss', at.toFixed(6), '-t', dur.toFixed(6), '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { timeout: 60_000 })).digest('hex');

  it.skipIf(!ready)('frame for frame the same pictures (and sound) as the whole file, at other rates and with a start offset', async () => {
    const d = tmp();
    for (const [name, extra] of [['plain.mp4', []], ['offset.mov', ['-output_ts_offset', '1.25']], ['plain.mkv', []]] as [string, string[]][]) {
      const src = source(d, name, extra);
      for (const [from, to, fps] of [[150, 180, 30], [151, 172, 29.97], [125, 150, 25]] as [number, number, number][]) {
        const seg = await cutSegment(src, Math.floor(from / fps) - 1, (to + 2) / fps, join(d, `seg-${from}-${name}`), new AbortController().signal);
        expect(seg, `${name} ${from}`).not.toBeNull();
        expect(seg!.bytes).toBeLessThan(statSync(src).size);
        const whole = frames(src, from, to, fps);
        expect(whole).toHaveLength(to - from);
        expect(frames(seg!.file, from, to, fps, seg!.shiftSec), `${name} ${from}-${to} at ${fps}`).toEqual(whole);
        // The export's sound reads the same way (its -ss moved by the shift).
        const at = from / fps;
        expect(sound(seg!.file, at - seg!.shiftSec, 0.5), `${name} sound`).toBe(sound(src, at, 0.5));
      }
    }
  });
});

// ------------------------------------------------------------------ GPU paths, per-type checks, the offer

describe('GPU paths and general defaults', () => {
  it('rewrites a segment sent in its canonical form for the machine\'s own encoder, and leaves other steps alone', () => {
    const tail = ['-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'];
    const x264 = ['-v', 'error', '-stats_period', '0.25', '-i', 'file:in.mp4', '-map', '[vout]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', ...tail, '-f', 'mp4', 'file:o.mp4'];
    const nvenc = withSdrEncoder(x264, 'a[vout]', hardwareSdrEncoder('h264_nvenc', 'medium')!)!;
    // Constant quantiser with the High profile (a bit rate target hit a ceiling on busy pictures).
    expect(nvenc.args).toEqual(['-v', 'error', '-stats_period', '0.25', '-i', 'file:in.mp4', '-map', '[vout]', '-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-profile:v', 'high', '-rc', 'constqp', '-qp', '22', ...tail, '-f', 'mp4', 'file:o.mp4']);
    expect(nvenc.graph).toBe('a[vout]');
    const join = ['-f', 'concat', '-i', 'file:v.txt', '-c:v', 'copy', 'file:o.mp4'];
    expect(withSdrEncoder(join, '', hardwareSdrEncoder('h264_nvenc', 'medium')!)).toBeNull();
  });

  it('a job type\'s own "run before each job" wins; none are filled in by default', () => {
    const m = machine({ preRun: 'lock --', preRunByType: { export: 'shared-lock --' } });
    expect(preRunFor(m, 'export')).toBe('shared-lock --');
    expect(preRunFor(m, 'cutout')).toBe('lock --');
    expect(preRunFor(m, 'command')).toBe('lock --');
    expect(cleanMachineSettings(null).machines).toEqual([]);
    expect(cleanMachineSettings(null).order).toEqual({ animation: [LOCAL_MACHINE], cutout: [LOCAL_MACHINE], export: [LOCAL_MACHINE], captions: [LOCAL_MACHINE] });
    expect(cleanMachineSettings({ machines: [{ ...machine(), preRunByType: { export: 'a\nb', cutout: 'ok --', bogus: 'x' } }] }).machines[0].preRunByType).toEqual({ cutout: 'ok --' });
  });

  it('keeps only known capabilities from a machine, and offers the GPU job types', () => {
    const caps = cleanCaps({ gpu: { vendor: 'nvidia', name: 'RTX‮ A5000', driver: '580.1', computeCap: '8.6', memoryMb: 24564 }, removeBg: 'cuda', captions: 'rocket', export: 'nvenc-8.1', animation: { gl: 'gpu', flags: '--use-angle=vulkan; rm -rf ~', renderer: 'NVIDIA' }, sandbox: { ok: true, fix: 'sudo rm -rf /' }, notes: ['a', 7] });
    expect(caps).toMatchObject({ gpu: { vendor: 'nvidia', name: 'RTX  A5000', computeCap: '8.6' }, removeBg: 'cuda', captions: 'cpu', export: 'nvenc-8.1', animation: { gl: 'gpu', flags: '' }, sandbox: { ok: true }, notes: ['a'] });
    // (A machine never sends commands for the person to run: only that its sandbox is off, and why.)
    expect(JSON.stringify(caps)).not.toContain('sudo');
    expect(gpuJobTypes(caps)).toEqual(['cutout', 'animation', 'export']);
    // Animations are offered only where Chrome's sandbox works.
    expect(gpuJobTypes(cleanCaps({ ...caps, sandbox: { ok: false, apparmor: true } }))).toEqual(['cutout', 'export']);
    expect(gpuJobTypes(undefined)).toEqual([]);
  });

  it('the offer puts the machine first in those lists, in one step', async () => {
    const d = tmp();
    const svc = new MachineService({ dir: d, transport: new FakeMachine(), bundle: () => ({ version: VERSION, workerFile: '/nope', animPage: null }), ask: async () => true, notify: () => undefined, autoTest: false, hosts: { check: async () => ({ state: 'ok' }), scan: async () => null, trust: async () => true } });
    const m = await svc.add({ name: 'GPU box', host: 'gpu' }, 'You');
    (svc as unknown as { offer: unknown }).offer = { id: m.id, name: m.name, types: ['cutout', 'animation'] };
    await svc.acceptOffer(m.id);
    expect(svc.get().order.cutout).toEqual([m.id, LOCAL_MACHINE]);
    expect(svc.get().order.animation).toEqual([m.id, LOCAL_MACHINE]);
    expect(svc.get().order.export).toEqual([LOCAL_MACHINE]);
    expect(svc.view().offer).toBeNull();
  });

  it('unzips only inside its folder, never through a link or a ../ name', async () => {
    const d = tmp();
    const zip = join(d, 'evil.zip');
    execFileSync('python3', ['-c', `import zipfile\nz=zipfile.ZipFile(${JSON.stringify(zip)},'w',zipfile.ZIP_DEFLATED)\nz.writestr('ok/lib.so','x'*1000)\nz.writestr('../escape.txt','no')\nz.close()`], { timeout: 30_000 });
    await expect(unzip(zip, join(d, 'out'))).rejects.toThrow(/outside/);
    const good = await unzip(zip, join(d, 'out2'), (n) => n.startsWith('ok/'));
    expect(good).toEqual([join(d, 'out2', 'ok', 'lib.so')]);
    expect(readFileSync(good[0], 'utf8')).toBe('x'.repeat(1000));
    expect(existsSync(join(d, 'escape.txt'))).toBe(false);
  });
});

// ------------------------------------------------------------------ bug fixes

describe('bug fixes', () => {
  it('the page server answers only requests with its key cookie', () => {
    expect(hasKey('cutroom_key=abc; other=1', 'abc')).toBe(true);
    expect(hasKey('other=1; cutroom_key=abc', 'abc')).toBe(true);
    expect(hasKey('cutroom_key=abcd', 'abc')).toBe(false);
    expect(hasKey(undefined, 'abc')).toBe(false);
  });

  it('the sandbox commands are Cutroom\'s own, for a root-owned copy of Chrome', () => {
    const t = sandboxFixText('1.2.3');
    expect(t).toContain('profile cutroom-chrome /opt/cutroom/chrome-1.2.3/chrome-headless-shell');
    expect(t).toContain('sudo chown -R root:root /opt/cutroom/chrome-1.2.3');
    // The profile never points into the SSH user's own (writable) folder.
    expect(t.split('\n').find((l) => l.startsWith('profile'))).not.toContain('.cutroom-worker');
  });

  it('the Chrome pin is less than about 120 days old (bump it when this fails)', () => {
    expect(Date.now() - Date.parse(CHROME_PINNED_ON)).toBeLessThan(120 * 86_400_000);
  });

  it('no animations on a machine without Chrome\'s sandbox unless the person said yes there', async () => {
    const d = tmp();
    const t = new FakeMachine();
    const svc = new MachineService({ dir: d, transport: t, bundle: () => ({ version: VERSION, workerFile: '/nope', animPage: null }), ask: async () => true, notify: () => undefined, autoTest: false, hosts: { check: async () => ({ state: 'ok' }), scan: async () => null, trust: async () => true } });
    const m = await svc.add({ name: 'Box', host: 'box' }, 'You');
    const probe = (mm: RenderMachine, type: 'animation' | 'export') => (svc as unknown as { probeRemote(m: RenderMachine, s: AbortSignal, t: string): Promise<string> }).probeRemote(mm, new AbortController().signal, type);
    const caps = cleanCaps({ removeBg: 'cpu', captions: 'cpu', export: 'cpu', animation: { gl: 'swiftshader' }, sandbox: { ok: false, apparmor: true }, notes: [] })!;
    expect(await probe({ ...m, caps }, 'animation')).toBe('offline');
    expect(await probe({ ...m, caps }, 'export')).toBe('free');
    expect(await probe({ ...m, caps, animationsWithoutSandbox: false }, 'animation')).toBe('offline');
    expect(await probe({ ...m, caps, animationsWithoutSandbox: true }, 'animation')).toBe('free');
  });

  it('a "run before each job" that can\'t run is a plain error, never busy for ever; a missing worker is set up again', async () => {
    const t = new FakeMachine();
    const ensured: number[] = [];
    const installer = { ensure: async () => void ensured.push(1), forget: () => undefined } as never;
    const runner = new RemoteRunner(t, installer, () => VERSION);
    const d = tmp();
    writeFileSync(join(d, 'in.mov'), 'x');
    const spec = { type: 'export' as const, parts: [] as never[], job: {}, inputs: [], expected: [], downloadDir: join(d, 'dl') };
    t.worker = async () => ({ lines: [], code: 127 });
    await expect(runner.run(machine({ preRun: 'gpu_lock --' }), spec, { signal: new AbortController().signal })).rejects.toThrow(/could not run/);
    let n = 0;
    t.worker = async () => (n++ === 0 ? { lines: [], code: 97 } : { lines: ['{"t":"hello","v":"x"}', '{"t":"done","outputs":[]}'], code: 0 });
    await expect(runner.run(machine({ preRun: 'gpu_lock --' }), spec, { signal: new AbortController().signal })).resolves.toBeTruthy();
    expect(ensured.length).toBe(3);
  });

  it('a plain "disk full" before anything is sent', async () => {
    const t = new FakeMachine();
    const realExec = t.exec.bind(t);
    t.exec = async (m, command, o) => (command.includes('df -Pk') ? { code: 0, stdout: 'CUTROOM:100\n', stderr: '' } : realExec(m, command, o));
    const runner = new RemoteRunner(t, noInstall, () => VERSION);
    const d = tmp();
    writeFileSync(join(d, 'clip.mov'), 'x'.repeat(1000));
    await expect(runner.run(machine(), { type: 'cutout', parts: [], job: {}, inputs: [{ local: join(d, 'clip.mov'), name: 'in-0.mov' }], expected: [], downloadDir: join(d, 'dl') }, { signal: new AbortController().signal })).rejects.toThrow(/disk is too full/);
    expect(t.calls.some((c) => c.startsWith('upload'))).toBe(false);
  });

  it('files a command did not ask for stay on the machine; an empty one fails in plain words', () => {
    const sha = 'a'.repeat(64);
    expect(() => checkOutputs([{ name: 'out.mp4', size: 0, sha256: sha }], [{ name: 'out.mp4', kind: 'any', maxBytes: 10, optional: true }])).toThrow(/came out empty/);
  });

  it('one notification per machine and reason, however many jobs wait', async () => {
    const dev = machine();
    const notes: string[] = [];
    const r = new MachineRouter({ settings: () => settingsWith([dev], { export: [dev.id], captions: [dev.id] }), probeRemote: async () => 'offline', probeLocal: async () => 'free', notify: (t) => notes.push(t), retryMs: () => 5 });
    const a = new AbortController();
    const p1 = r.acquire('export', { signal: a.signal }).catch(() => null);
    const p2 = r.acquire('captions', { signal: a.signal }).catch(() => null);
    await new Promise((res) => setTimeout(res, 40));
    a.abort();
    await Promise.all([p1, p2]);
    expect(notes).toEqual(['Dev PC is offline, waiting']);
  });

  it('removing a machine stops its running jobs; Test waits for jobs and holds the machine', async () => {
    const dev = machine();
    const r = new MachineRouter({ settings: () => settingsWith([dev], { animation: [dev.id] }), probeRemote: async () => 'free', probeLocal: async () => 'free', retryMs: () => 5 });
    let stopped = false;
    const job = r.run('animation', { signal: new AbortController().signal }, async () => 'local', (_m, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => {
      stopped = true;
      rej(new Error('Cancelled.'));
    })));
    await new Promise((res) => setTimeout(res, 10));
    let held = false;
    const hold = r.hold(dev.id, new AbortController().signal).then((release) => {
      held = true;
      return release;
    });
    await new Promise((res) => setTimeout(res, 20));
    expect(held).toBe(false);
    r.abortMachine(dev.id);
    await expect(job).rejects.toThrow('Cancelled.');
    expect(stopped).toBe(true);
    (await hold)();
    expect(held).toBe(true);
  });

  it('a machine measured far slower than this computer gives way when this computer is listed, never for a pinned job', async () => {
    const dev = machine();
    const r = new MachineRouter({ settings: () => settingsWith([dev], { export: [dev.id, LOCAL_MACHINE] }), probeRemote: async () => 'free', probeLocal: async () => 'free', retryMs: () => 5 });
    r.learn(dev.id, 'export', 100, 300);
    r.learn(LOCAL_MACHINE, 'export', 100, 20);
    const where = (o: object) => r.run('export', { signal: new AbortController().signal, inputBytes: 100 * 1024 ** 2, ...o }, async () => 'here', async () => 'there');
    expect(await where({})).toBe('here');
    expect(await where({ pinned: dev.id })).toBe('there');
    const r2 = new MachineRouter({ settings: () => settingsWith([dev], { export: [dev.id] }), probeRemote: async () => 'free', probeLocal: async () => 'free' });
    r2.learn(dev.id, 'export', 100, 300);
    r2.learn(LOCAL_MACHINE, 'export', 100, 20);
    // (Not in the list: never this computer.)
    expect(await r2.run('export', { signal: new AbortController().signal, inputBytes: 100 * 1024 ** 2 }, async () => 'here', async () => 'there')).toBe('there');
  });
});
