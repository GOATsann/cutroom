import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

/**
 * Bundle the sandbox worker for unit tests (the app builds it with
 * electron-vite). It goes in the repo's git-ignored tmp folder so it finds the
 * QuickJS packages in node_modules.
 */
export async function buildSandboxWorker(): Promise<{ workerPath: string; cleanup(): void }> {
  const base = join(__dirname, '..', 'e2e', 'tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'sandbox-'));
  const workerPath = join(dir, 'sandboxWorker.cjs');
  await build({
    entryPoints: [join(__dirname, '..', '..', 'src', 'sandbox', 'worker.ts')],
    outfile: workerPath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync'],
    logLevel: 'silent',
  });
  return { workerPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
