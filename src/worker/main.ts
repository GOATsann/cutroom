/**
 * The Cutroom worker: the job code that runs on a render machine, bundled into one file
 * (scripts/build-worker.mjs, out/worker/worker.cjs) and run by its own pinned Node in
 * ~/.cutroom-worker/<version>/. It speaks JSON lines on stdout
 * (src/main/machines/protocol.ts) and nothing else; logs go to stderr.
 *
 *   node worker.cjs setup ffmpeg,captions,cutout,animation   install the pinned tools (Test)
 *   node worker.cjs run jobs/<id> job.json                   run one recipe of a job
 *   node worker.cjs cancel jobs/<id>                         stop a job and delete its folder
 *   node worker.cjs clean-old                                delete older worker versions
 *
 * A job stops (and deletes what it made) when its stdin closes: Cutroom's SSH session ended, because
 * Cutroom cancelled it, quit, or lost the connection.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { cpus } from 'node:os';
import { LocalFfmpegTarget, type RenderStep, type StepVideo } from '../main/export/target';
import { pickSdrEncoder, sdrEncodersFor, withSdrEncoder, type SdrPick } from '../main/export/sdrEncoder';
import { SEGMENT_BYTES } from '../main/export/atOnce';
import { measureMix, type LoudnessTarget } from '../main/export/loudness';
import { transcribe } from '../main/stt/run';
import { STT_MODELS, type SttModelId } from '../main/stt/assets';
import { makeCutout, type CutoutRequest } from '../main/cutout/job';
import { TOOLS, chromeTools, cudaLibDir, cudaReady, cutoutTools, ffmpegNvencTools, ffmpegTools, setup, whisperCudaBin, whisperTools, type Say } from './tools';
import { readCaps } from './gpu';
import { probe } from './probe';
import { setOwnTools } from '../main/ffprobe';
import { nodeCutoutEngine } from './cutoutEngine';
import { renderAnimation, type AnimJob } from './anim';

const say: Say = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const JOB_RE = /^jobs\/j[a-z0-9]{12}$/;
/** The job folder's absolute path may only hold plain characters (it goes into ffmpeg lists and graphs). */
const PLAIN_PATH = /^[A-Za-z0-9._/@+-]+$/;

async function sha256(path: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((res, rej) => {
    createReadStream(path)
      .on('data', (c) => h.update(c))
      .on('end', () => res())
      .on('error', rej);
  });
  return h.digest('hex');
}

/** Files of out/ with their sizes and hashes (Cutroom's names only). */
async function outputs(out: string): Promise<{ name: string; size: number; sha256: string }[]> {
  const list = [];
  for (const name of (await readdir(out).catch(() => [] as string[])).sort()) {
    if (!NAME_RE.test(name)) continue;
    const p = join(out, name);
    const st = await stat(p);
    if (!st.isFile()) continue;
    list.push({ name, size: st.size, sha256: await sha256(p) });
  }
  return list;
}

/** "@JOB@" in a recipe is the job folder's absolute path (Cutroom on the other side does not know it). */
function fill<T>(v: T, dir: string): T {
  return JSON.parse(JSON.stringify(v).split('@JOB@').join(dir)) as T;
}

/** A step's `video` from the recipe, checked (a recipe without it is rendered as sent, one step after another). */
function stepVideo(v: unknown): StepVideo | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (o.quality !== 'high' && o.quality !== 'medium' && o.quality !== 'small') return undefined;
  const bytes = typeof o.segmentBytes === 'number' && Number.isFinite(o.segmentBytes) && o.segmentBytes > 0 ? o.segmentBytes : SEGMENT_BYTES;
  return { quality: o.quality, encoder: o.encoder === 'quality' ? 'quality' : 'auto', segmentBytes: bytes };
}

/** What this machine's GPU can do (Test's caps.json), unless the job asks for the CPU (measurements). */
const capsFor = async (job: Record<string, unknown>) => (job.cpu === true ? null : readCaps(TOOLS));

async function runJob(dirArg: string, recipe: string, signal: AbortSignal): Promise<{ result?: unknown }> {
  const dir = resolve(dirArg);
  const job = fill(JSON.parse(await readFile(join(dir, recipe), 'utf8')) as Record<string, unknown>, dir);
  const out = join(dir, 'out');
  const work = join(dir, 'work');
  await mkdir(out, { recursive: true });
  await mkdir(work, { recursive: true });
  const progress = (p: number) => say({ t: 'progress', p });
  const note = (text: string) => say({ t: 'note', text });
  switch (job.type) {
    case 'export': {
      const cpuTools = await ffmpegTools(say);
      const raw = job.steps as { args: string[]; frames: number; files: { name: string; content: string }[]; video?: unknown }[];
      const frames = Number(job.frames) || 1;
      // The ffmpeg whose hardware encoder works here: the pinned build, or for NVENC the 8.1 build when Test found that the driver needs it.
      const caps = await capsFor(job);
      const hwTools = caps?.export === 'nvenc-8.1' ? await ffmpegNvencTools(say).catch(() => null) : null;
      // Which encoder really encodes on this machine, by a short trial (export/sdrEncoder.ts). A job that asks for the processor gets none.
      const pick: SdrPick = job.cpu === true ? { hardware: null } : await pickSdrEncoder((hwTools ?? cpuTools).ffmpeg);
      const first = raw.map((s) => stepVideo(s.video)).find((v) => v !== undefined);
      const hardware = first ? sdrEncodersFor(pick, first.quality, first.encoder).first.hardware : false;
      // (The other build only when it is the one that encodes: everything else runs on the pinned ffmpeg.)
      setOwnTools(hardware && hwTools ? hwTools : cpuTools);
      let software = !hardware;
      const steps = raw.map((s): RenderStep => {
        const video = stepVideo(s.video);
        return {
          frames: s.frames,
          ...(video ? { video } : {}),
          // A segment comes in its canonical form and is rewritten for the encoder picked here.
          build: (encoder) => {
            const files = s.files.map((f) => ({ path: join(work, basename(f.name)), content: f.content }));
            const g = files.findIndex((f) => f.path.endsWith('.graph'));
            const changed = encoder ? withSdrEncoder(s.args, g < 0 ? '' : files[g].content, encoder) : null;
            if (!changed) return { args: s.args, files };
            if (g >= 0) files[g] = { ...files[g], content: changed.graph };
            return { args: changed.args, files };
          },
        };
      });
      const target = new LocalFfmpegTarget({
        timeoutMs: Number(job.timeoutMs) || 6 * 3600_000,
        stallMs: 2 * 60_000,
        sdr: async () => pick,
        log: (line) => process.stderr.write(`${line}\n`),
        onSoftware: () => {
          software = true;
          note("The graphics card's video encoder failed here, so this export was encoded on the processor");
        },
      });
      await target.render(steps, frames, { progress: (f) => progress(f / frames) }, signal);
      // ("nvenc" as before; other hardware encoders by their ffmpeg name.)
      return { result: { encoder: software ? 'x264' : pick.hardware === 'h264_nvenc' ? 'nvenc' : pick.hardware } };
    }
    case 'measure': {
      await ffmpegTools(say);
      for (const f of (job.files as { name: string; content: string }[] | undefined) ?? []) await writeFile(join(work, basename(f.name)), f.content);
      const r = await measureMix(String(job.list), Number(job.target) as LoudnessTarget, signal);
      return { result: r };
    }
    case 'captions': {
      const tools = await ffmpegTools(say);
      const model = (String(job.model) in STT_MODELS ? job.model : 'small') as SttModelId;
      const w = await whisperTools(model, say);
      const threads = Math.max(1, Math.min(16, cpus().length - 1));
      const go = (bin: string) => transcribe({ bin, model: w.model, modelId: model, ffmpeg: tools.ffmpeg, file: String(job.file), language: String(job.language || 'auto'), prompt: typeof job.prompt === 'string' ? job.prompt : undefined, workDir: work, signal, threads, progress });
      if ((await capsFor(job))?.captions === 'cuda' && existsSync(whisperCudaBin())) {
        try {
          return { result: { ...(await go(whisperCudaBin())), engine: 'cuda' } };
        } catch (e) {
          if (signal.aborted) throw e;
          note('Speech-to-text failed on the graphics card here, so it ran on the processor');
        }
      }
      return { result: { ...(await go(w.bin)), engine: 'cpu' } };
    }
    case 'cutout': {
      const tools = await ffmpegTools(say);
      const c = await cutoutTools(say);
      const threads = Math.max(1, Math.min(16, cpus().length - 1));
      const provider = (await capsFor(job))?.removeBg ?? 'cpu';
      const engine = nodeCutoutEngine({ ortDir: c.ortDir, model: c.model, ffmpeg: tools.ffmpeg, cwd: work, threads, provider, note });
      const request = job.request as CutoutRequest;
      const files = await makeCutout(request, join(work, 'cutout'), { ffmpeg: tools.ffmpeg, engine, signal, threads, cwd: work, progress, reuse: null });
      const still = Boolean(request.still);
      await rename(files.preview, join(out, still ? 'preview.png' : 'preview.webm'));
      await rename(files.matte, join(out, still ? 'matte.png' : 'matte.mkv'));
      return { result: { backend: engine.backend() } };
    }
    case 'animation': {
      const tools = await ffmpegTools(say);
      const chrome = await chromeTools(say);
      const caps = await capsFor(job);
      const gl = caps?.animation.gl === 'gpu' ? caps.animation.flags.split(' ').filter(Boolean) : undefined;
      await renderAnimation(job as unknown as AnimJob, { chrome, pageDir: join(process.cwd(), 'anim'), ffmpeg: tools.ffmpeg, outWebm: join(out, 'anim.webm'), outMov: join(out, 'anim.mov'), workDir: work, signal, progress, note, gl, sandbox: caps?.sandbox.ok, allowNoSandbox: job.allowNoSandbox === true });
      return { result: { gl: gl ? 'gpu' : 'swiftshader' } };
    }
    case 'command': {
      // Claude's command (with All files and tools only; Cutroom checks that before sending it).
      const r = await new Promise<{ code: number; text: string }>((res) => {
        const child = spawn('sh', ['-c', String(job.command)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? dir, LANG: 'C.UTF-8' }, detached: true });
        let text = '';
        const keep = (d: Buffer) => {
          text = (text + d.toString()).slice(-8000);
        };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        const kill = () => {
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        };
        const timer = setTimeout(kill, Math.min(Number(job.timeoutMs) || 3600_000, 6 * 3600_000));
        signal.addEventListener('abort', kill, { once: true });
        child.on('error', () => res({ code: -1, text }));
        child.on('close', (code) => {
          clearTimeout(timer);
          res({ code: code ?? -1, text });
        });
      });
      return { result: { exitCode: r.code, output: r.text } };
    }
    default:
      throw new Error('Unknown job type.');
  }
}

/**
 * The CUDA libraries are found through LD_LIBRARY_PATH, which a process reads when it starts: a run
 * or a probe on a machine that has them starts the worker again with it set (same stdin, signals passed
 * on, the same exit code).
 */
function cudaChild(): boolean {
  const cmd = process.argv[2];
  if ((cmd !== 'run' && cmd !== 'probe') || process.env.CUTROOM_WORKER_ENV === '1' || process.platform !== 'linux' || !cudaReady()) return false;
  const env = { ...process.env, CUTROOM_WORKER_ENV: '1', LD_LIBRARY_PATH: [cudaLibDir(), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
  const child = spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(sig, () => child.kill(sig));
  child.on('exit', (code) => process.exit(code ?? 1));
  return true;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const pidOf = (dir: string) => {
  try {
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8').trim());
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
};

/** Does any job in this jobs/ folder still have a live worker? */
async function liveJobs(jobs: string): Promise<boolean> {
  for (const n of await readdir(jobs).catch(() => [] as string[])) {
    const pid = pidOf(join(jobs, n));
    if (pid && alive(pid)) return true;
  }
  return false;
}

/**
 * Delete job folders whose worker is gone (a crash, a lost connection): no pid file or a dead pid,
 * and untouched for two minutes (a job being set up has no pid yet).
 */
async function sweep(jobs: string): Promise<void> {
  for (const n of await readdir(jobs).catch(() => [] as string[])) {
    if (!/^j[a-z0-9]{12}$/.test(n)) continue;
    const dir = join(jobs, n);
    const pid = pidOf(dir);
    if (pid && alive(pid)) continue;
    if (Date.now() - (await newest(dir)) < 120_000) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The latest change in a job folder (its files and its in/ and out/ files: an upload in progress counts). */
async function newest(dir: string): Promise<number> {
  let t = (await stat(dir).catch(() => null))?.mtimeMs ?? 0;
  for (const sub of ['', 'in', 'out', 'work']) {
    for (const n of await readdir(join(dir, sub)).catch(() => [] as string[])) t = Math.max(t, (await stat(join(dir, sub, n)).catch(() => null))?.mtimeMs ?? 0);
  }
  return t;
}

async function main(): Promise<void> {
  if (cudaChild()) return;
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'probe') {
    try {
      say({ t: 'done', outputs: [], result: await probe(say) });
    } catch (e) {
      say({ t: 'error', message: e instanceof Error ? e.message : String(e) });
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === 'setup') {
    try {
      await setup((a ?? '').split(',').filter(Boolean), say);
      say({ t: 'done', outputs: [] });
    } catch (e) {
      say({ t: 'error', message: e instanceof Error ? e.message : String(e) });
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === 'clean-old') {
    // Other versions' folders: only those older than a week whose jobs are all over (a Cutroom of
    // another version may be using one right now).
    const here = basename(process.cwd());
    const root = dirname(process.cwd());
    for (const n of await readdir(root).catch(() => [] as string[])) {
      if (n === here || n === 'tools' || !/^[0-9][0-9A-Za-z._-]*$/.test(n)) continue;
      const dir = join(root, n);
      const st = await stat(dir).catch(() => null);
      if (!st || Date.now() - st.mtimeMs < 7 * 86_400_000) continue;
      if (await liveJobs(join(dir, 'jobs'))) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    return;
  }
  if (cmd === 'sweep') {
    await sweep(join(process.cwd(), 'jobs'));
    return;
  }
  if (cmd === 'cancel') {
    if (!a || !JOB_RE.test(a)) return;
    const dir = resolve(a);
    try {
      const pid = Number(readFileSync(join(dir, 'pid'), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 1) {
        process.kill(pid, 'SIGTERM');
        for (let i = 0; i < 50; i += 1) {
          try {
            process.kill(pid, 0);
          } catch {
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone.
        }
      }
    } catch {
      // Not running.
    }
    await rm(dir, { recursive: true, force: true });
    return;
  }
  if (cmd === 'run') {
    if (!a || !JOB_RE.test(a) || !b || !/^[a-z0-9-]{1,32}\.json$/.test(b)) {
      say({ t: 'error', message: 'Bad job.' });
      process.exitCode = 2;
      return;
    }
    const dir = resolve(a);
    say({ t: 'hello', v: basename(process.cwd()) });
    if (!PLAIN_PATH.test(dir)) {
      say({ t: 'error', message: "The render machine's home folder path has characters Cutroom can't use in job paths." });
      process.exitCode = 1;
      return;
    }
    const abort = new AbortController();
    writeFileSync(join(dir, 'pid'), String(process.pid));
    const stop = () => abort.abort();
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    // Cutroom's session ended (cancel, quit, lost connection): stop and clean up. Cutroom sends a line
    // every 15 s; none for 90 s means the connection died without closing.
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    let heard = Date.now();
    process.stdin.on('data', () => (heard = Date.now()));
    const watch = setInterval(() => {
      if (Date.now() - heard > 90_000) stop();
    }, 5000);
    watch.unref();
    process.stdin.resume();
    // Job folders a crash or a lost connection left behind (no live worker), deleted.
    await sweep(dirname(dir));
    try {
      const r = await runJob(a, b, abort.signal);
      if (abort.signal.aborted) throw new Error('Cancelled.');
      say({ t: 'done', outputs: await outputs(join(dir, 'out')), ...(r.result !== undefined ? { result: r.result } : {}) });
    } catch (e) {
      say({ t: 'error', message: abort.signal.aborted ? 'Cancelled.' : e instanceof Error ? e.message : String(e) });
      process.exitCode = 1;
    } finally {
      await rm(join(dir, 'pid'), { force: true }).catch(() => undefined);
      if (abort.signal.aborted && existsSync(dir)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      process.stdin.pause();
      setTimeout(() => process.exit(), 200);
    }
    return;
  }
  say({ t: 'error', message: `Unknown command "${cmd ?? ''}".` });
  process.exitCode = 2;
}

void main().catch((e) => {
  say({ t: 'error', message: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});

