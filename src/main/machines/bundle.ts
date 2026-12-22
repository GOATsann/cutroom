import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkerBundle } from './install';
import { localMacBuildDir } from '../ffmpegBundle';
import { MachineError } from './service';

/** The worker this build ships: its file, its version (Cutroom's and the file's hash) and the player page. */
export function workerBundle(dir: string, appVersion: string): () => WorkerBundle {
  let cached: WorkerBundle | null = null;
  return () => {
    if (cached) return cached;
    const file = join(dir, 'worker.cjs');
    if (!existsSync(file)) throw new MachineError('The Cutroom worker is not built in this copy of Cutroom (npm run build makes it).');
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    const page = join(dir, 'anim-page.tgz');
    // This Mac's own ffmpeg folder (a release's resources/ffmpeg, or the development build), for Mac render machines.
    const mac = process.platform === 'darwin' ? [join(process.resourcesPath ?? '', 'ffmpeg'), localMacBuildDir()].find((d) => d && existsSync(join(d, 'ffmpeg')) && existsSync(join(d, 'ffprobe'))) ?? null : null;
    cached = { version: `${appVersion.replace(/[^0-9A-Za-z._-]/g, '')}-${sha.slice(0, 8)}`, workerFile: file, animPage: existsSync(page) ? page : null, macFfmpegDir: mac };
    return cached;
  };
}

