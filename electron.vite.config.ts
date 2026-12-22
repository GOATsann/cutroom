import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

/**
 * Content Security Policy for the editor page. Production is strict; the dev
 * server also needs its hot-reload websocket.
 */
function cspPlugin(): Plugin {
  const base = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: cutroom-media:", // image clips (stickers, logos) load from the media scheme
    "media-src 'self' cutroom-media:",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
  ];
  return {
    name: 'cutroom-csp',
    transformIndexHtml(html, ctx) {
      const connect = ctx.server ? "connect-src 'self' ws://localhost:*" : "connect-src 'self'";
      return html.replace('__CUTROOM_CSP__', [...base, connect].join('; '));
    },
  };
}

// `--mode e2e` builds into out-e2e/ with the test hook compiled in; normal builds go to out/ without it.
export default defineConfig(({ mode }) => {
  const outRoot = mode === 'e2e' ? 'out-e2e' : 'out';
  return {
    main: {
      plugins: [externalizeDepsPlugin()],
      build: {
        outDir: resolve(__dirname, outRoot, 'main'),
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/main/index.ts'),
            // The agent script sandbox runs in its own worker thread.
            sandboxWorker: resolve(__dirname, 'src/sandbox/worker.ts'),
            // The export's mask pictures are drawn in a worker thread.
            effectsWorker: resolve(__dirname, 'src/main/export/effectsWorker.ts'),
            // Remove background's job runs in a utility process of its own.
            cutoutUtility: resolve(__dirname, 'src/main/cutout/utility.ts'),
            // `cutroom mcp`: the headless MCP server (plain Node, no Electron).
            cli: resolve(__dirname, 'src/cli/index.ts'),
          },
        },
      },
    },
    preload: {
      plugins: [externalizeDepsPlugin()],
      build: {
        outDir: resolve(__dirname, outRoot, 'preload'),
        // animation: the locked render page's bridge (src/main/animation/electronTarget.ts);
        // cutout: the locked Remove background page's bridge (src/main/cutout/electronPage.ts);
        // subject: the locked face page's bridge (the "covers the subject" check, src/main/subject/setup.ts).
        rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts'), animation: resolve(__dirname, 'src/preload/animation.ts'), cutout: resolve(__dirname, 'src/preload/cutout.ts'), subject: resolve(__dirname, 'src/preload/subject.ts') } },
      },
    },
    renderer: {
      root: resolve(__dirname, 'src/renderer'),
      plugins: [react(), cspPlugin()],
      build: {
        outDir: resolve(__dirname, outRoot, 'renderer'),
        // animation.html: the recipe player, built with the app so nothing is bundled at run time.
        // cutout.html: the Remove background page; its model and onnxruntime are downloaded on first use.
        // subject.html: the face page of the "covers the subject" check; its model is downloaded on first use.
        rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html'), animation: resolve(__dirname, 'src/renderer/animation.html'), cutout: resolve(__dirname, 'src/renderer/cutout.html'), subject: resolve(__dirname, 'src/renderer/subject.html') } },
      },
    },
  };
});
