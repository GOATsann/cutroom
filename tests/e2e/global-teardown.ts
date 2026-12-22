import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { removeAll } from './cleanup';

/**
 * After a full run: tests/e2e/tmp must be empty (every test deletes its user-data folders, proxies,
 * projects, media and exports when it ends; helpers.ts). Anything left is a leak: it is listed, deleted,
 * and the run fails, so a leak is fixed where it starts instead of filling the disk.
 */
export default async function globalTeardown(): Promise<void> {
  const tmp = join(resolve(__dirname, '..', '..'), 'tests', 'e2e', 'tmp');
  if (!existsSync(tmp)) return;
  // The run's media cache (tests share generated media) goes now.
  // (Asynchronous and bounded, as the per-test cleanup: cleanup.ts.)
  await removeAll([join(tmp, '.run-cache')]);
  const left = readdirSync(tmp).filter((n) => n !== 'REAL_CHAT');
  await removeAll(left.map((n) => join(tmp, n)));
  if (left.length) throw new Error(`tests/e2e/tmp was not empty after the run (now deleted): ${left.join(', ')}`);
}
