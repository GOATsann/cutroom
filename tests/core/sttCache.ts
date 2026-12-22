import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
