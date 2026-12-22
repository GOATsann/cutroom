import { createRequire } from 'node:module';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fpsArg } from '../core/time';
import { matteFromOutput, modelInput } from '../core/matte';
import type { CutoutPageJob } from '../shared/cutout';
import { MasterEncoder } from '../main/animation/master';
import type { CutoutEngine, CutoutPage } from '../main/cutout/job';

/**
 * Remove background's model on a render machine: the same job (src/main/cutout/job.ts: the
 * frames read by ffmpeg, the mattes smoothed and written, the preview copy) with the two parts the
 * locked page does on this computer done here instead: MODNet through onnxruntime-node (the same
 * model file, the same input and output conversion: core/matte.ts), and the preview copy encoded by
 * the worker's ffmpeg (libvpx VP9 with alpha in WebM, every frame a key frame, as the page makes it).
 */

interface OrtLike {
  InferenceSession: { create(path: string, o: Record<string, unknown>): Promise<{ inputNames: string[]; outputNames: string[]; run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array }>>; release?(): Promise<void> }> };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown;
}

/** The preview copy's encoder arguments (raw RGBA in, VP9 with alpha out). */
export function previewEncodeArgs(job: Pick<CutoutPageJob, 'previewWidth' | 'previewHeight' | 'fps'>, out: string): string[] {
  return [
    '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${job.previewWidth}x${job.previewHeight}`, '-framerate', fpsArg(job.fps), '-i', 'pipe:0',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '28', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1',
    '-g', '1', '-keyint_min', '1', '-auto-alt-ref', '0',
    '-an', '-f', 'webm', `file:${out}`,
  ];
}

export function nodeCutoutEngine(o: { ortDir: string; model: string; ffmpeg: string; cwd: string; threads: number; provider?: 'cuda' | 'coreml' | 'cpu'; note?(text: string): void }): CutoutEngine & { backend(): string } {
  let backend = 'cpu';
  return {
    backend: () => backend,
    async open(job: CutoutPageJob, signal: AbortSignal, webm: string): Promise<CutoutPage> {
      const req = createRequire(join(o.ortDir, 'x.js'));
      const ort = req('onnxruntime-node') as OrtLike;
      // The GPU when Test found it works here (CUDA, or CoreML on a Mac); the CPU otherwise, or when it fails now.
      let session: Awaited<ReturnType<OrtLike['InferenceSession']['create']>> | null = null;
      if (o.provider && o.provider !== 'cpu') {
        try {
          session = await ort.InferenceSession.create(o.model, { executionProviders: [o.provider], graphOptimizationLevel: 'all' });
          backend = o.provider;
        } catch {
          o.note?.(`Remove background could not start on the GPU here, so it ran on the CPU`);
        }
      }
      if (!session) {
        session = await ort.InferenceSession.create(o.model, { executionProviders: ['cpu'], intraOpNumThreads: o.threads, graphOptimizationLevel: 'all' });
        backend = 'cpu';
      }
      const s = session;
      const input = s.inputNames[0];
      const output = s.outputNames[0];
      const enc = new MasterEncoder(o.ffmpeg, { width: job.previewWidth, height: job.previewHeight, fps: job.fps, pixFmt: 'rgba', out: webm, cwd: o.cwd, args: previewEncodeArgs(job, webm), bytesPerPixel: 4 });
      const stop = () => void enc.stop();
      signal.addEventListener('abort', stop, { once: true });
      return {
        threads: o.threads,
        backend: 'wasm',
        async matte(rgb: Uint8Array): Promise<Uint8Array> {
          const t = new ort.Tensor('float32', modelInput(rgb, job.modelWidth, job.modelHeight), [1, 3, job.modelHeight, job.modelWidth]);
          const r = await s.run({ [input]: t });
          return matteFromOutput(r[output].data);
        },
        encode: (rgba: Uint8Array) => enc.write(rgba),
        async finish(): Promise<number> {
          await enc.finish();
          return (await stat(webm)).size;
        },
        async close(): Promise<void> {
          signal.removeEventListener('abort', stop);
          await enc.stop().catch(() => undefined);
          await s.release?.().catch(() => undefined);
        },
      };
    },
  };
}
