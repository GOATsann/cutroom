/**
 * The locked Remove background page (src/main/cutout/runner.ts opens it). It pulls one piece
 * of work at a time from the job (over a MessagePort its preload holds): a picture to cut out (MODNet
 * through onnxruntime-web, loaded from the files Cutroom downloaded and checked), a frame of the
 * preview copy to encode (VP9 with alpha, WebCodecs through mediabunny, in a WebM streamed back in
 * chunks), or the end. It has no network and no files: the job hands it every picture.
 *
 * The model runs on WebGPU when the computer has it (Metal on a Mac), else on WebAssembly with threads
 * (the page is cross-origin isolated), else on one thread.
 */
import type * as Ort from 'onnxruntime-web';
import { Output, QUALITY_HIGH, StreamTarget, VideoSample, VideoSampleSource, WebMOutputFormat, type StreamTargetChunk } from 'mediabunny';
import { matteFromOutput, modelInput } from '../../core/matte';
import type { CutoutBridge, CutoutPageJob } from '../../shared/cutout';

declare global {
  interface Window {
    cutroomCutout: CutoutBridge;
  }
}

const FILES = 'cutroom-cutout://page/files/';
const bridge = window.cutroomCutout;

interface Model {
  session: Ort.InferenceSession;
  ort: typeof Ort;
  backend: 'webgpu' | 'wasm';
  threads: number;
}

async function loadModel(job: CutoutPageJob): Promise<Model> {
  // onnxruntime-web's WebGPU build, from the downloaded files (served by the page's own scheme): its
  // glue and WebAssembly are found next to it. Threads need cross-origin isolation (the scheme's headers).
  const ort = (await import(/* @vite-ignore */ `${FILES}ort.webgpu.min.mjs`)) as typeof Ort;
  ort.env.wasm.wasmPaths = FILES;
  ort.env.wasm.proxy = false;
  const model = new Uint8Array(await (await fetch(`${FILES}modnet.onnx`)).arrayBuffer());
  const tries: { backend: 'webgpu' | 'wasm'; threads: number }[] = [];
  if ('gpu' in navigator) tries.push({ backend: 'webgpu', threads: 1 });
  if (self.crossOriginIsolated && job.threads > 1) tries.push({ backend: 'wasm', threads: job.threads });
  tries.push({ backend: 'wasm', threads: 1 });
  let last: unknown = null;
  for (const t of tries) {
    try {
      ort.env.wasm.numThreads = t.threads;
      const session = await ort.InferenceSession.create(model, { executionProviders: [t.backend], graphOptimizationLevel: 'all' });
      // One run to be sure the backend works here (a GPU can be listed and still fail).
      const n = job.modelWidth * job.modelHeight;
      await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', new Float32Array(3 * n), [1, 3, job.modelHeight, job.modelWidth]) });
      return { session, ort, ...t };
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error('The model could not run on this computer.');
}

async function main(): Promise<void> {
  const first = await bridge.next();
  if (first.kind !== 'job') throw new Error('The job did not start.');
  const job = first.job;
  const { session, ort, backend, threads } = await loadModel(job);
  const W = job.modelWidth;
  const H = job.modelHeight;
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  // The preview copy: VP9 with its alpha, in a WebM streamed to the job in chunks of at most 4 MB
  // (each written to the file before the next is sent).
  let end = 0;
  const writable = new WritableStream<StreamTargetChunk>({
    write: (c) => {
      end = Math.max(end, c.position + c.data.length);
      return bridge.chunk(c.position, c.data);
    },
  });
  const output = new Output({ format: new WebMOutputFormat(), target: new StreamTarget(writable, { chunked: true, chunkSize: 4 * 1024 * 1024 }) });
  const source = new VideoSampleSource({ codec: 'vp9', bitrate: QUALITY_HIGH, alpha: 'keep', keyFrameInterval: 1 });
  output.addVideoTrack(source, { frameRate: job.fps });
  let started = false;
  let encodedFrames = 0;
  bridge.send({ kind: 'ready', backend, threads });
  for (;;) {
    const work = await bridge.next();
    if (work.kind === 'stop') return;
    if (work.kind === 'matte') {
      const input = new ort.Tensor('float32', modelInput(work.rgb, W, H), [1, 3, H, W]);
      const result = await session.run({ [inputName]: input });
      const out = result[outputName];
      const alpha = (out.location === 'gpu-buffer' ? await out.getData() : out.data) as Float32Array;
      bridge.send({ kind: 'matte', alpha: matteFromOutput(alpha) });
      input.dispose();
      out.dispose();
    } else if (work.kind === 'encode') {
      if (!started) {
        await output.start();
        started = true;
      }
      const sample = new VideoSample(work.rgba, { format: 'RGBA', codedWidth: job.previewWidth, codedHeight: job.previewHeight, timestamp: encodedFrames / job.fps, duration: 1 / job.fps });
      await source.add(sample);
      sample.close();
      encodedFrames += 1;
      bridge.send({ kind: 'encoded' });
    } else if (work.kind === 'finish') {
      if (!started) await output.start();
      await output.finalize();
      bridge.send({ kind: 'done', size: end });
    }
  }
}

main().catch((e: unknown) => bridge.send({ kind: 'fail', message: e instanceof Error ? e.message : String(e) }));
