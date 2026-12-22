import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { MachineCaps } from '../main/machines/pins';
import { GPU_GL, SWIFTSHADER, probeChrome } from './anim';
import { appArmorRestrictsUserns, cudaCapable, detectGpu, writeCaps } from './gpu';
import { TOOLS, chromeTools, cudaReady, cutoutTools, ffmpegNvencTools, ffmpegTools, whisperCudaBin, type Say } from './tools';
import { installedBinary } from '../main/stt/setup';
import { modelInput } from '../core/matte';

/**
 * Test's look at what this machine can do: the GPU, then for each job the fastest path that
 * really works here, tried on a tiny input: MODNet on CUDA (or CoreML), whisper's CUDA build, NVENC
 * (the pinned ffmpeg 9.1, then 8.1), Chrome's WebGL on the GPU (its renderer string must name a real
 * GPU, not SwiftShader or llvmpipe), and Chrome's sandbox. Kept in tools/caps.json; jobs read it and
 * still fall back to the CPU (with a note in Tasks) if the fast path fails then.
 */

function run(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` }));
  });
}

/** One MODNet frame on an onnxruntime provider ("cuda", "coreml"): does it run here? */
export async function ortWorks(ortDir: string, model: string, provider: string): Promise<boolean> {
  try {
    const ort = createRequire(join(ortDir, 'x.js'))('onnxruntime-node') as {
      InferenceSession: { create(p: string, o: object): Promise<{ inputNames: string[]; run(f: object): Promise<unknown>; release?(): Promise<void> }> };
      Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown;
    };
    const s = await ort.InferenceSession.create(model, { executionProviders: [provider] });
    await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', modelInput(new Uint8Array(512 * 288 * 3), 512, 288), [1, 3, 288, 512]) });
    await s.release?.();
    return true;
  } catch {
    return false;
  }
}

export async function probe(say: Say): Promise<MachineCaps> {
  const gpu = await detectGpu();
  const notes: string[] = [];
  const cuda = cudaCapable(gpu) && cudaReady();
  if (gpu.vendor === 'nvidia' && !cudaCapable(gpu)) notes.push(`The NVIDIA driver here (${gpu.driver ?? '?'}) is older than version 580, so jobs use the processor. Updating the driver lets them use the graphics card.`);
  if (gpu.vendor === 'amd' || gpu.vendor === 'intel') notes.push(`Cutroom can't use ${gpu.name} for these jobs yet, so they use the processor (animations may still use it).`);

  say({ t: 'note', text: 'Checking Remove background on the graphics card' });
  const c = await cutoutTools(say);
  let removeBg: MachineCaps['removeBg'] = 'cpu';
  if (cuda && (await ortWorks(c.ortDir, c.model, 'cuda'))) removeBg = 'cuda';
  else if (gpu.vendor === 'apple' && (await ortWorks(c.ortDir, c.model, 'coreml'))) removeBg = 'coreml';
  else if (cuda) notes.push('Remove background could not start on the graphics card here, so it uses the processor.');

  say({ t: 'note', text: 'Checking speech-to-text on the graphics card' });
  let captions: MachineCaps['captions'] = 'cpu';
  if (cuda && existsSync(`${whisperCudaBin()}.ok`) && (await run(whisperCudaBin(), ['--help'])).ok) captions = 'cuda';
  else if (gpu.vendor === 'apple' && (await installedBinary(join(TOOLS, 'stt')))) captions = 'metal';
  else if (cuda) notes.push('Speech-to-text could not be set up for the graphics card here, so captions use the processor.');

  say({ t: 'note', text: 'Checking the video encoder' });
  let exp: MachineCaps['export'] = 'cpu';
  const tryEnc = async (ffmpeg: string, codec: string) => (await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=256x256:d=0.2', '-c:v', codec, '-f', 'null', '-'])).ok;
  if (gpu.vendor === 'nvidia') {
    if (await tryEnc((await ffmpegTools(say)).ffmpeg, 'h264_nvenc')) exp = 'nvenc';
    else {
      const f8 = await ffmpegNvencTools(say).catch(() => null);
      if (f8 && (await tryEnc(f8.ffmpeg, 'h264_nvenc'))) exp = 'nvenc-8.1';
      else notes.push("The graphics card's video encoder did not start here (its driver is too old), so exports are encoded on the processor.");
    }
  }

  say({ t: 'note', text: 'Checking animations on the graphics card' });
  let animation: MachineCaps['animation'] = { gl: 'swiftshader', flags: SWIFTSHADER.join(' '), renderer: 'SwiftShader' };
  let sandbox: MachineCaps['sandbox'] = { ok: true };
  const chrome = await chromeTools(say).catch((e: Error) => {
    notes.push(e.message);
    return null;
  });
  if (chrome) {
    const work = join(TOOLS, 'probe-work');
    await mkdir(work, { recursive: true });
    try {
      // The sandbox first (with software WebGL: it does not depend on the GPU).
      const sw = await probeChrome(chrome, SWIFTSHADER, work);
      // Only the facts go back; Cutroom words the fix itself (shared/machines.ts sandboxFixText).
      sandbox = sw.noSandbox ? { ok: false, apparmor: appArmorRestrictsUserns() } : { ok: true };
      if (!sw.renderer) {
        const missing = (await run('ldd', [chrome])).out.split('\n').filter((l) => /not found/.test(l)).map((l) => l.trim().split(' ')[0]);
        notes.push(missing.length ? `Chrome needs these libraries here: ${missing.join(', ')} (apt install libnss3 libgbm1 libasound2t64, or your system's names).` : `Chrome could not start here: ${sw.err.trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? ''}`);
      }
      for (const flags of gpu.vendor ? (GPU_GL[process.platform] ?? []) : []) {
        const r = await probeChrome(chrome, flags, work, sandbox.ok);
        if (r.renderer && !/swiftshader|llvmpipe|software|softpipe/i.test(r.renderer)) {
          animation = { gl: 'gpu', flags: flags.join(' '), renderer: r.renderer.slice(0, 120) };
          break;
        }
      }
      if (gpu.vendor && animation.gl !== 'gpu') notes.push('Chrome could not draw on the graphics card here, so animations are drawn on the processor.');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  const caps: MachineCaps = { gpu, removeBg, captions, export: exp, animation, sandbox, notes };
  await writeCaps(TOOLS, caps);
  return caps;
}
