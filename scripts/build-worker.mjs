// Builds the Cutroom worker (render machines): src/worker/main.ts and the job code it uses,
// bundled into one plain-Node file (out/worker/worker.cjs), and the recipe player page this computer
// renders animations with (out/renderer/animation.html and the assets it loads) packed as
// out/worker/anim-page.tgz. Run after `electron-vite build` (npm run build does both).
// Nothing from Electron may be in the worker: the build fails if anything imports it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outRoot = process.argv.includes('--e2e') ? 'out-e2e' : 'out';
const outDir = join(root, outRoot, 'worker');
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(root, 'src/worker/main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: join(outDir, 'worker.cjs'),
  legalComments: 'none',
  logLevel: 'warning',
  plugins: [
    {
      name: 'no-electron',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, (a) => ({ errors: [{ text: `The worker must not import electron (from ${a.importer}).` }] }));
      },
    },
  ],
});

// The recipe player: animation.html and every asset it reaches.
const rendererDir = join(root, outRoot, 'renderer');
const html = join(rendererDir, 'animation.html');
const tgz = join(outDir, 'anim-page.tgz');
rmSync(tgz, { force: true });
if (existsSync(html)) {
  const files = new Set(['animation.html']);
  const queue = ['animation.html'];
  while (queue.length) {
    const f = queue.shift();
    const text = readFileSync(join(rendererDir, f), 'utf8');
    for (const m of text.matchAll(/(?:\.\.?\/)?(?:assets\/)?([A-Za-z0-9_.-]+\.(?:js|css|wasm|woff2?|mjs))/g)) {
      const rel = `assets/${m[1]}`;
      if (!files.has(rel) && existsSync(join(rendererDir, rel))) {
        files.add(rel);
        if (/\.(js|mjs|css)$/.test(rel)) queue.push(rel);
      }
    }
  }
  execFileSync('tar', ['-czf', tgz, '-C', rendererDir, ...[...files].sort()]);
  console.log(`worker: ${join(outRoot, 'worker', 'worker.cjs')} and the player page (${files.size} files)`);
} else console.log(`worker: ${join(outRoot, 'worker', 'worker.cjs')} (no ${outRoot}/renderer/animation.html yet: animations need a full build)`);
