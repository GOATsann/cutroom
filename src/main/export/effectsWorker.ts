/**
 * The export's mask pictures, drawn in a worker thread: the drawing is plain JavaScript over
 * every pixel, too slow for the main process on 4K or long keyframed masks (export/effectRasters.ts).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { writeEffectRasters } from './effectRasters';

const { doc, workDir } = workerData as { doc: Parameters<typeof writeEffectRasters>[0]; workDir: string };
writeEffectRasters(doc, workDir, (done, total) => parentPort?.postMessage({ progress: [done, total] }), () => false)
  .then((result) => parentPort?.postMessage({ result }))
  .catch((e: unknown) => parentPort?.postMessage({ error: e instanceof Error ? e.message : String(e) }));
