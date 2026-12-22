#!/usr/bin/env node
// Remove background: how fast MODNet runs in Chromium with onnxruntime-web's WebGPU build,
// on WebGPU, on WebAssembly with threads, and on one thread, at the size Cutroom uses (shorter side 288).
// It runs in Electron's own Chromium (a hidden window, like the app's locked page; not the app):
//   npx electron scripts/bench-remove-bg.cjs [model.onnx] [frames]
// The model defaults to the test cache (~/Library/Caches/cutroom-tests/removebg/modnet.onnx on macOS).
// It serves the runtime from node_modules and the page with COOP/COEP (cross-origin isolated, as the
// app's locked page is), and prints frames per second for each backend.
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow } = require('electron');

const root = join(__dirname, '..');
const args = process.argv.slice(2).filter((a) => !a.endsWith('.cjs') && !a.startsWith('-'));
const model = args[0] ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'cutroom-tests', 'removebg', 'modnet.onnx');
const frames = Number(args[1] ?? 20);
const dist = join(root, 'node_modules', 'onnxruntime-web', 'dist');
const W = 512;
const H = 288;

const page = `<!doctype html><meta charset="utf-8"><script type="module">
const ort = await import('/ort/ort.webgpu.min.mjs');
ort.env.wasm.wasmPaths = '/ort/';
const model = new Uint8Array(await (await fetch('/model.onnx')).arrayBuffer());
const input = new Float32Array(3 * ${H} * ${W});
for (let i = 0; i < input.length; i += 1) input[i] = Math.sin(i) * 0.5;
const out = { isolated: self.crossOriginIsolated, gpu: Boolean(navigator.gpu), cores: navigator.hardwareConcurrency };
// (onnxruntime sets up its WebAssembly once per page: each backend gets a page of its own.)
const only = new URLSearchParams(location.search).get('only');
for (const [name, ep, threads] of [['webgpu', 'webgpu', 4], ['wasm-4-threads', 'wasm', 4], ['wasm-1-thread', 'wasm', 1]].filter((c) => c[0] === only)) {
  try {
    ort.env.wasm.numThreads = threads;
    const s = await ort.InferenceSession.create(model, { executionProviders: [ep] });
    const run = async () => { const r = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, ${H}, ${W}]) }); const d = r[s.outputNames[0]]; if (d.location === 'gpu-buffer') await d.getData(); };
    await run(); await run();
    const t0 = performance.now();
    for (let i = 0; i < ${frames}; i += 1) await run();
    out[name] = Math.round((${frames} * 1000 / (performance.now() - t0)) * 10) / 10;
    await s.release();
  } catch (e) { out[name] = 'failed: ' + String(e && e.message || e).slice(0, 160); }
}
window.__result = out;
</script>`;

const types = { '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream' };
const server = createServer((req, res) => {
  const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
  try {
    if (req.url === '/' || req.url.startsWith('/?')) return void res.writeHead(200, { ...headers, 'Content-Type': 'text/html' }).end(page);
    if (req.url === '/model.onnx') return void res.writeHead(200, { ...headers, 'Content-Type': types['.onnx'] }).end(readFileSync(model));
    if (req.url?.startsWith('/ort/') && !req.url.includes('..')) {
      const name = req.url.slice(5);
      return void res.writeHead(200, { ...headers, 'Content-Type': types[name.slice(name.lastIndexOf('.'))] ?? 'application/octet-stream' }).end(readFileSync(join(dist, name)));
    }
  } catch {
    // fall through
  }
  res.writeHead(404).end();
});
(async () => {
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
await app.whenReady();
const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
const results = {};
try {
  for (const only of ['webgpu', 'wasm-4-threads', 'wasm-1-thread']) {
    await win.loadURL(`http://127.0.0.1:${port}/?only=${only}`);
    for (let i = 0; i < 1200; i += 1) {
      const r = await win.webContents.executeJavaScript('window.__result ? JSON.stringify(window.__result) : ""');
      if (r) {
        Object.assign(results, JSON.parse(r));
        break;
      }
      await new Promise((res) => setTimeout(res, 500));
    }
  }
  console.log(JSON.stringify({ size: `${W}x${H}`, frames, electron: process.versions.electron, ...results }));
} catch (e) {
  console.error(e);
} finally {
  win.destroy();
  server.close();
  app.exit(0);
}
})();
