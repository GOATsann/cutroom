import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { ensureBinary, ensureModel } from '../../src/main/stt/setup';
import { sttTestDir } from '../core/sttCache';

/**
 * Makes the test video (once) with scripts/make-fixtures.mjs, and gets speech-to-text ready in the
 * test cache (the whisper.cpp command and the tiny.en model, made or downloaded once,
 * outside the repository; every app the tests start uses them and never downloads anything).
 */
export default async function globalSetup(): Promise<void> {
  const root = resolve(__dirname, '..', '..');
  execFileSync(process.execPath, [join(root, 'scripts', 'make-fixtures.mjs')], { stdio: 'inherit', timeout: 180_000 });
  const dir = sttTestDir();
  await ensureBinary(dir);
  await ensureModel(dir, 'tiny.en');
}
