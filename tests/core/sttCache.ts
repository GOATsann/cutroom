import { mkdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureBinary } from '../../src/main/stt/setup';

/**
 * Where tests keep the speech-to-text command and the tiny.en model: a cache folder
 * outside the repository and outside the temp folder, made once and kept between runs (the model is
 * 78 MB, the command is built once on macOS). Never committed. CUTROOM_TEST_STT_DIR moves it.
 */
export function sttTestDir(): string {
  const dir =
    process.env.CUTROOM_TEST_STT_DIR ||
    (process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches', 'cutroom-tests', 'stt') : join(homedir(), '.cache', 'cutroom-tests', 'stt'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Longer than any build takes: a lock this old was left by a run that was killed. */
const STALE_LOCK_MS = 20 * 60_000;

/**
 * The speech-to-text command in that folder, set up when it is missing. Test files run side by
 * side in processes of their own, and a setup clears the work folders it finds (the app runs one
 * setup at a time). So on a clean machine they take turns: the first one builds, the others wait
 * and find the command there.
 */
export async function sttTestBinary(): Promise<string> {
  const dir = sttTestDir();
  const lock = join(dir, 'test-setup.lock');
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > STALE_LOCK_MS) rmSync(lock, { recursive: true, force: true });
      else await new Promise((r) => setTimeout(r, 250));
    }
  }
  try {
    return await ensureBinary(dir);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
