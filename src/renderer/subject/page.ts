/**
 * The locked face page (the "covers the subject" check; src/main/subject/setup.ts opens it).
 * It loads the face model (UltraFace RFB-320) through onnxruntime-web on WebAssembly, ONE thread (a
 * 1.3 MB model: light on the computer), from the files Cutroom downloaded and checked, then takes one
 * frame at a time from the main process and answers with the faces in it. No network, no files: the
 * main process hands it every frame's pixels.
 */
import type * as Ort from 'onnxruntime-web';
import { FACE_INPUT_H, FACE_INPUT_W, faceInput, mergeFaces, tileFaces, type FaceBox } from '../../core/faceModel';
import type { SubjectBridge } from '../../shared/subject';

declare global {
  interface Window {
    cutroomSubject: SubjectBridge;
  }
}

const FILES = 'cutroom-subject://page/files/';
const bridge = window.cutroomSubject;

async function main(): Promise<void> {
  const ort = (await import(/* @vite-ignore */ `${FILES}ort.webgpu.min.mjs`)) as typeof Ort;
  ort.env.wasm.wasmPaths = FILES;
  ort.env.wasm.proxy = false;
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  const model = new Uint8Array(await (await fetch(`${FILES}ultraface-rfb-320.onnx`)).arrayBuffer());
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
  const input = session.inputNames[0];
  bridge.send({ kind: 'ready' });
  for (;;) {
    const work = await bridge.next();
    if (work.kind === 'stop') return;
    if (work.kind !== 'detect') continue;
    try {
      const found: FaceBox[] = [];
      for (const tile of work.tiles) {
        const x = new ort.Tensor('float32', faceInput(work.rgb, work.width, work.height, tile), [1, 3, FACE_INPUT_H, FACE_INPUT_W]);
        const out = await session.run({ [input]: x });
        found.push(...tileFaces(out.scores.data as Float32Array, out.boxes.data as Float32Array, tile, work.width, work.height));
        x.dispose();
        out.scores.dispose();
        out.boxes.dispose();
      }
      bridge.send({ kind: 'faces', id: work.id, faces: mergeFaces(found) });
    } catch (e) {
      bridge.send({ kind: 'fail', id: work.id, message: e instanceof Error ? e.message : String(e) });
    }
  }
}

main().catch((e: unknown) => bridge.send({ kind: 'fail', message: e instanceof Error ? e.message : String(e) }));
