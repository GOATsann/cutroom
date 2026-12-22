import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Runs once around the whole unit run.
 *
 * Before: makes the small test videos, sounds and pictures some tests read (tests/fixtures, not in
 * git) with scripts/make-fixtures.mjs, so `npm test` works in a fresh checkout. Files that exist
 * are kept, so this costs about a second once and nothing after that. It needs ffmpeg; without it
 * the run goes on and says which tests will fail.
 *
 * After: unit tests make their scratch folders with mkdtemp under the system temp folder
 * ("cutroom-*") and delete them. Any such folder made during the run and still there is a leak:
 * it is listed, deleted, and the run fails (docs/TESTS.md, "Disk").
 */
const ours = () => new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('cutroom-')));

function makeFixtures(): void {
  const root = resolve(__dirname, '..', '..');
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 30_000 }).status !== 0) {
    console.warn('\nCutroom tests: ffmpeg was not found on the PATH, so the test media in tests/fixtures could not be made. The tests that read it will fail. Install ffmpeg and run `npm test` again.\n');
    return;
  }
  execFileSync(process.execPath, [join(root, 'scripts', 'make-fixtures.mjs')], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 180_000 });
}

export default function setup(): () => void {
  makeFixtures();
  const before = ours();
  const started = Date.now();
  return () => {
    const left = [...ours()].filter((n) => {
      if (before.has(n)) return false;
      try {
        return statSync(join(tmpdir(), n)).birthtimeMs >= started - 1000;
      } catch {
        return false;
      }
    });
    for (const n of left) rmSync(join(tmpdir(), n), { recursive: true, force: true });
    if (left.length) throw new Error(`Unit tests left temp folders (now deleted): ${left.join(', ')}`);
  };
}
