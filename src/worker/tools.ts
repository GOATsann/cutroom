import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { cpus } from 'node:os';
import { ensureBundledFfmpeg, installedFfmpeg, type BundledTools } from '../main/ffmpegBundle';
import { setOwnTools } from '../main/ffprobe';
import { downloadVerified, ensureBinary, ensureModel, installedBinary } from '../main/stt/setup';
import { STT_MODELS, WHISPER_BUILD, WHISPER_SOURCE, type SttModelId } from '../main/stt/assets';
import { CUTOUT_ASSETS } from '../main/cutout/assets';
import { CHROME_PINS, CHROME_VERSION, CUDA_DIR, CUDA_RUNTIME_WHEELS, FFMPEG_NVENC_PIN, ORT_CUDA_PIN, ORT_NODE_VERSION, ORT_PINS, WHISPER_CUDA_BUILD_WHEELS, type Pin } from '../main/machines/pins';
import { cudaCapable, detectGpu } from './gpu';
import { unzip } from './unzip';

/**
 * The worker's tools on a render machine, in ~/.cutroom-worker/tools/, each pinned and
 * checked as it downloads (pins.ts, stt/assets.ts, ffmpegBundle.ts, cutout/assets.ts). A tool is
 * ready when its folder has its ".ok" mark; anything half made is deleted and fetched again. Zips
 * (Chrome, NVIDIA's wheels, onnxruntime's NuGet package) are read by the worker itself (unzip.ts): a
 * container often has neither unzip nor Python.
 */

export const TOOLS = join(process.cwd(), '..', 'tools');
const key = `${process.platform}-${process.arch}`;

export type Say = (msg: Record<string, unknown>) => void;

function run(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; log?: (line: string) => void } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ['ignore', o.log ? 'pipe' : 'ignore', o.log ? 'pipe' : 'ignore'], ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.env ? { env: o.env } : {}) });
    let tail = '';
    const keep = (d: Buffer) => {
      tail = (tail + d.toString()).slice(-8000);
    };
    c.stdout?.on('data', keep);
    c.stderr?.on('data', keep);
    c.on('error', () => resolve(false));
    c.on('close', (code) => {
      if (code !== 0) o.log?.(tail);
      resolve(code === 0);
    });
  });
}

/** Download a pinned file, saying how far it is in tenths ("Downloading Chrome for animations (40%)"). */
async function fetchPin(pin: Pin, dest: string, label: string, say?: Say): Promise<void> {
  let shown = -1;
  await downloadVerified(pin.url, dest, pin.sha256, {
    bytes: pin.bytes,
    progress: (v) => {
      const pct = Math.floor(v * 10) * 10;
      if (pct !== shown) say?.({ t: 'note', text: `${label} (${(shown = pct)}%)` });
    },
  });
}

export async function ffmpegTools(say?: Say): Promise<BundledTools> {
  // A Mac render machine: the ffmpeg Cutroom sent from the Mac it runs on (install.ts).
  if (process.platform === 'darwin') {
    const dir = join(TOOLS, 'ffmpeg-mac');
    if (!existsSync(join(dir, 'ffmpeg'))) throw new Error('This Mac has no ffmpeg from Cutroom yet. Press Test from a Cutroom on a Mac of the same kind.');
    const tools = { ffmpeg: join(dir, 'ffmpeg'), ffprobe: join(dir, 'ffprobe') };
    setOwnTools(tools);
    return tools;
  }
  if (!(await installedFfmpeg(join(TOOLS, 'ffmpeg')))) say?.({ t: 'note', text: 'Downloading ffmpeg' });
  const tools = await ensureBundledFfmpeg(join(TOOLS, 'ffmpeg')).catch(async (e: Error) => {
    // (Minimal container images often lack xz, which the ffmpeg archive needs.)
    if (!(await run('sh', ['-c', 'command -v xz']))) throw new Error('ffmpeg could not be unpacked: the machine needs xz (apt install xz-utils, or dnf install xz).');
    throw e;
  });
  setOwnTools(tools);
  return tools;
}

/** The ffmpeg 8.1 build whose NVENC runs on drivers 570 and newer (pins.ts FFMPEG_NVENC_PIN). */
export async function ffmpegNvencTools(say?: Say): Promise<BundledTools> {
  const file = `${FFMPEG_NVENC_PIN.folder}.tar.xz`;
  const build = `btbn-${FFMPEG_NVENC_PIN.folder}`;
  const dir = join(TOOLS, 'ffmpeg-nvenc');
  if (!(await installedFfmpeg(dir, build))) say?.({ t: 'note', text: "Downloading ffmpeg for the graphics card's video encoder" });
  return ensureBundledFfmpeg(dir, { build, key: 'linux-x64', releases: { 'linux-x64': { file, sha256: FFMPEG_NVENC_PIN.sha256, bytes: FFMPEG_NVENC_PIN.bytes } }, url: () => FFMPEG_NVENC_PIN.url });
}

export async function whisperTools(model: SttModelId, say?: Say): Promise<{ bin: string; model: string }> {
  const dir = join(TOOLS, 'stt');
  if (!(await installedBinary(dir))) say?.({ t: 'note', text: 'Downloading speech-to-text' });
  const bin = await ensureBinary(dir);
  let shown = -1;
  const path = await ensureModel(dir, model, {
    progress: (v) => {
      const pct = Math.floor(v * 10) * 10;
      if (pct !== shown) say?.({ t: 'note', text: `Downloading the ${model} speech model (${(shown = pct)}%)` });
    },
  });
  return { bin, model: path };
}

/** The CUDA 13 runtime libraries (NVIDIA's wheels; only the .so files are kept), once. */
export function cudaLibDir(): string {
  return join(TOOLS, CUDA_DIR, 'lib');
}
export const cudaReady = () => existsSync(join(TOOLS, CUDA_DIR, '.ok'));

export async function cudaTools(say?: Say): Promise<string> {
  const dir = join(TOOLS, CUDA_DIR);
  if (cudaReady()) return cudaLibDir();
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, 'lib'), { recursive: true, mode: 0o700 });
  for (const [i, w] of CUDA_RUNTIME_WHEELS.entries()) {
    const whl = join(dir, 'part.whl');
    await fetchPin(w, whl, `Downloading NVIDIA's libraries for the graphics card (${i + 1} of ${CUDA_RUNTIME_WHEELS.length}, ${Math.round(w.bytes / 1e6)} MB)`, say);
    // The libraries, and CUDA's headers (whisper.cpp's GPU build compiles against them).
    await unzip(whl, dir, (n) => /^nvidia\/[^/]+\/lib\/[^/]+\.so[.\d]*$/.test(n) || /^nvidia\/cu13\/include\//.test(n), (n) => (n.includes('/include/') ? `include/${n.slice(n.indexOf('/include/') + 9)}` : `lib/${basename(n)}`));
    await rm(whl, { force: true });
  }
  await writeFile(join(dir, '.ok'), CUDA_DIR);
  return cudaLibDir();
}

/** onnxruntime-node (CPU build; its install script is never run) and the MODNet model. */
export async function cutoutTools(say?: Say): Promise<{ ortDir: string; model: string }> {
  const dir = join(TOOLS, `ort-${ORT_NODE_VERSION}`);
  const modules = join(dir, 'node_modules');
  if (!existsSync(join(dir, '.ok'))) {
    await rm(dir, { recursive: true, force: true });
    const part = join(dir, 'part');
    await mkdir(part, { recursive: true, mode: 0o700 });
    await mkdir(modules, { recursive: true });
    const [arch, os] = [process.arch, process.platform];
    for (const p of ORT_PINS) {
      const tgz = join(part, `${p.name}.tgz`);
      await fetchPin(p, tgz, `Downloading ${p.name} for Remove background`, say);
      const out = join(part, p.name);
      await mkdir(out);
      // Only what runs: the JavaScript, package.json and this system's binary.
      const members = p.name === 'onnxruntime-node' ? ['package/dist', 'package/package.json', `package/bin/napi-v6/${os}/${arch}`] : ['package'];
      if (!(await run('tar', ['-xzf', tgz, '-C', out, ...members]))) throw new Error(`${p.name} could not be unpacked.`);
      await rename(join(out, 'package'), join(modules, p.name));
    }
    await rm(part, { recursive: true, force: true });
    await writeFile(join(dir, '.ok'), ORT_NODE_VERSION);
  }
  const m = CUTOUT_ASSETS.find((a) => a.name === 'modnet.onnx')!;
  const model = join(TOOLS, 'removebg', m.name);
  if (!existsSync(`${model}.ok`)) {
    await fetchPin(m, model, 'Downloading the Remove background model', say);
    await writeFile(`${model}.ok`, m.sha256);
  }
  return { ortDir: modules, model };
}

/** onnxruntime's CUDA provider next to its binding (what its own install script would put there). */
export async function ortCudaTools(say?: Say): Promise<void> {
  const { ortDir } = await cutoutTools(say);
  const bin = join(ortDir, 'onnxruntime-node', 'bin', 'napi-v6', 'linux', 'x64');
  if (existsSync(join(bin, '.cuda-ok'))) return;
  const pkg = join(TOOLS, 'ort-cuda.nupkg');
  await fetchPin(ORT_CUDA_PIN, pkg, 'Downloading Remove background for the graphics card', say);
  await unzip(pkg, bin, (n) => /^runtimes\/linux-x64\/native\/libonnxruntime_providers_(cuda|shared)\.so$/.test(n), (n) => basename(n));
  await rm(pkg, { force: true });
  await writeFile(join(bin, '.cuda-ok'), ORT_NODE_VERSION);
}

/**
 * whisper.cpp with CUDA, built once on the machine from the same pinned source (its release has no
 * Linux CUDA build), with CMake and nvcc from NVIDIA's wheels, for this GPU's compute capability only.
 * Needs a C++ compiler and make (build-essential); without them captions stay on the CPU build.
 */
export const whisperCudaBin = () => join(TOOLS, 'whisper-cuda', WHISPER_BUILD, 'whisper-cli');

export async function whisperCudaTools(computeCap: string, say?: Say): Promise<string> {
  const bin = whisperCudaBin();
  if (existsSync(`${bin}.ok`)) return bin;
  for (const tool of ['g++', 'make']) if (!(await run('sh', ['-c', `command -v ${tool}`]))) throw new Error(`Building speech-to-text for the GPU needs ${tool} (build-essential), so captions use the CPU.`);
  const arch = computeCap.replace('.', '');
  if (!/^\d{2,3}$/.test(arch)) throw new Error('The GPU did not say its compute capability.');
  const root = join(TOOLS, 'whisper-cuda');
  const work = join(root, 'build-work');
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, 'py'), { recursive: true, mode: 0o700 });
  try {
    // (The CUDA runtime wheel again, 2.5 MB: its static libraries, which nvcc links its test program with.)
    for (const w of [...WHISPER_CUDA_BUILD_WHEELS, CUDA_RUNTIME_WHEELS[0]]) {
      const whl = join(work, 'part.whl');
      await fetchPin(w, whl, `Downloading what it takes to set up speech-to-text for the graphics card (${w.name})`, say);
      await unzip(whl, join(work, 'py'), (n) => !n.includes('.dist-info/') && !/\.so[.\d]*$/.test(n));
      await rm(whl, { force: true });
    }
    const cudaLib = await cudaTools(say);
    const cu = join(work, 'py', 'nvidia', 'cu13');
    await mkdir(join(cu, 'lib'), { recursive: true });
    await mkdir(join(cu, 'include'), { recursive: true });
    // The build links against the runtime it will load (the unversioned names) and the driver's libcuda.
    await mkdir(join(cu, 'lib', 'stubs'), { recursive: true });
    for (const n of ['libcudart', 'libcublas', 'libcublasLt']) await symlink(join(cudaLib, `${n}.so.13`), join(cu, 'lib', `${n}.so`)).catch(() => undefined);
    // CUDA's runtime and cuBLAS headers next to nvcc's own.
    await run('cp', ['-R', `${join(cudaLib, '..', 'include')}/.`, join(cu, 'include')]);
    for (const p of ['/lib/x86_64-linux-gnu/libcuda.so.1', '/usr/lib/x86_64-linux-gnu/libcuda.so.1', '/usr/lib64/libcuda.so.1']) if (existsSync(p)) await symlink(p, join(cu, 'lib', 'stubs', 'libcuda.so')).catch(() => undefined);
    for (const f of await readdir(join(cu, 'bin'))) await chmod(join(cu, 'bin', f), 0o700).catch(() => undefined);
    const cmake = join(work, 'py', 'cmake', 'data', 'bin', 'cmake');
    await chmod(cmake, 0o700);
    const src = join(work, 'src.tgz');
    await fetchPin(WHISPER_SOURCE, src, 'Downloading the speech-to-text source', say);
    if (!(await run('tar', ['-xzf', src, '-C', work]))) throw new Error('The speech-to-text source could not be unpacked.');
    say?.({ t: 'note', text: 'Setting up speech-to-text for the graphics card (a few minutes, once)' });
    let why = '';
    const log = (t: string) => {
      why = t.trim().split('\n').filter((l) => /error|not found|could not/i.test(l)).slice(-2).join(' ').slice(0, 300) || t.trim().split('\n').slice(-2).join(' ').slice(0, 300);
      // The whole tail stays next to the build for a look (tools/whisper-cuda/build-error.log).
      void writeFile(join(root, 'build-error.log'), t).catch(() => undefined);
    };
    const s = join(work, WHISPER_SOURCE.folder);
    const b = join(work, 'build');
    const env = { ...process.env, PATH: `${join(cu, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}` };
    const ok =
      (await run(cmake, ['-S', s, '-B', b, '-DGGML_CUDA=ON', `-DCMAKE_CUDA_COMPILER=${join(cu, 'bin', 'nvcc')}`, `-DCUDAToolkit_ROOT=${cu}`, `-DCMAKE_CUDA_ARCHITECTURES=${arch}`, '-DGGML_NATIVE=OFF', '-DBUILD_SHARED_LIBS=OFF', '-DWHISPER_BUILD_TESTS=OFF', '-DCMAKE_BUILD_TYPE=Release'], { env, log })) &&
      (await run(cmake, ['--build', b, '-j', String(Math.max(1, Math.min(16, cpus().length))), '--target', 'whisper-cli'], { env, log }));
    if (!ok || !existsSync(join(b, 'bin', 'whisper-cli'))) throw new Error(`Speech-to-text could not be built for the GPU${why ? ` (${why})` : ''}, so captions use the CPU.`);
    await mkdir(join(root, WHISPER_BUILD), { recursive: true });
    await copyFile(join(b, 'bin', 'whisper-cli'), bin);
    await chmod(bin, 0o700);
    await writeFile(`${bin}.ok`, arch);
    await rm(join(root, 'build-error.log'), { force: true });
    return bin;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Chrome Headless Shell for animations. */
/**
 * The system's copy of Cutroom's Chrome, when the person installed it with the commands Settings shows
 * (shared/machines.ts sandboxFixText): owned by root and writable by nobody else, so AppArmor may let
 * it use its sandbox. Null when it is not there or not safe.
 */
export function systemChrome(): string | null {
  const dir = `/opt/cutroom/chrome-${CHROME_VERSION}`;
  const exe = join(dir, 'chrome-headless-shell');
  try {
    for (const p of [dir, exe]) {
      const st = lstatSync(p);
      if (st.isSymbolicLink() || st.uid !== 0 || (st.mode & 0o022) !== 0) return null;
    }
    return exe;
  } catch {
    return null;
  }
}

export async function chromeTools(say?: Say): Promise<string> {
  const pin = CHROME_PINS[key];
  if (!pin) throw new Error('Animations need a Linux x64 or macOS render machine (Chrome for Testing has no build for this one).');
  const sys = process.platform === 'linux' ? systemChrome() : null;
  if (sys) return sys;
  const dir = join(TOOLS, `chrome-${CHROME_VERSION}`);
  const exe = join(dir, pin.folder!, pin.exe);
  if (existsSync(join(dir, '.ok')) && existsSync(exe)) return exe;
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const zip = join(dir, 'chrome.zip');
  await fetchPin(pin, zip, 'Downloading Chrome for animations', say);
  await unzip(zip, dir);
  await rm(zip, { force: true });
  if (!existsSync(exe)) throw new Error('Chrome could not be unpacked.');
  await writeFile(join(dir, '.ok'), CHROME_VERSION);
  return exe;
}

/**
 * `setup ffmpeg,captions,cutout,animation,gpu` (Test, and each job's first run). "gpu" adds what this
 * machine's GPU can use (NVIDIA with a CUDA 13 driver: the CUDA runtime, onnxruntime's CUDA provider,
 * whisper.cpp built for it, and ffmpeg with NVENC); a part that can't be had is a note, never a failure.
 */
export async function setup(parts: string[], say: Say): Promise<void> {
  const total = parts.length || 1;
  for (const [i, part] of parts.entries()) {
    const [name, arg] = part.split(':');
    if (name === 'ffmpeg') await ffmpegTools(say);
    else if (name === 'captions') {
      await ffmpegTools(say);
      const model = (arg && arg in STT_MODELS ? arg : 'small') as SttModelId;
      await whisperTools(model, say);
    } else if (name === 'cutout') {
      await ffmpegTools(say);
      await cutoutTools(say);
    } else if (name === 'animation') {
      await ffmpegTools(say);
      await chromeTools(say);
      if (!existsSync(join(process.cwd(), 'anim', 'animation.html'))) throw new Error('The animation player is missing from the worker. Press Test in Settings > Render machines.');
    } else if (name === 'gpu') {
      const g = await detectGpu();
      if (cudaCapable(g)) {
        const tryPart = async (what: string, fn: () => Promise<unknown>) => {
          try {
            await fn();
          } catch (e) {
            say({ t: 'note', text: `${what}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 190) });
          }
        };
        await tryPart('CUDA', () => cudaTools(say));
        await tryPart('Remove background on the GPU', () => ortCudaTools(say));
        await tryPart('Captions on the GPU', () => whisperCudaTools(g.computeCap ?? '', say));
        await tryPart('NVENC', () => ffmpegNvencTools(say));
      }
    } else throw new Error(`Unknown setup part "${name}".`);
    say({ t: 'progress', p: (i + 1) / total });
  }
}
