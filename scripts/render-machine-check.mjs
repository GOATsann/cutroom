// Bundles scripts/render-machine-check.ts for plain Node and runs it with the same arguments
// (a real check of render machines; see that file). Needs `npm run build` first (the worker).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'cutroom-rmcheck-build-'));
try {
  const out = join(dir, 'check.cjs');
  await build({ entryPoints: [join(root, 'scripts/render-machine-check.ts')], bundle: true, platform: 'node', target: 'node22', format: 'cjs', outfile: out, logLevel: 'warning', external: ['electron'], define: { __dirname: JSON.stringify(join(root, 'scripts')) } });
  const r = spawnSync(process.execPath, [out, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
