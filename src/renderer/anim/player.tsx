import * as React from 'react';
import * as Remotion from 'remotion';
import * as RemotionThree from '@remotion/three';
import * as Fiber from '@react-three/fiber';
import * as THREE from 'three';
import { renderMediaOnWeb } from '@remotion/web-renderer';
import { transform } from 'sucrase';
import { ANIM_FRAME_FORMATS, type AnimBridge } from '../../shared/animation';
import { compileRecipe, esModule } from './compile';
import { makeKit, preloadAssets } from './kit';

/**
 * The recipe player: built with the app, loaded only in the locked render window
 * (src/main/animation/electronTarget.ts). It reads the job, compiles the recipe, loads its project
 * files, and renders it with Remotion's web renderer: VP9 with alpha in WebM for the preview, and
 * each frame's pixels to the main process for the export's ProRes copy.
 */

declare global {
  interface Window {
    cutroomAnim?: AnimBridge;
  }
}

/** The page has no business with these (the session blocks the network too). */
function lockDown(): void {
  const w = window as unknown as Record<string, unknown>;
  for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'WebSocket', 'EventSource', 'WebTransport']) {
    try {
      Object.defineProperty(w, k, { value: undefined, configurable: false, writable: false });
    } catch {
      // Not there.
    }
  }
  window.open = () => null;
}

/** One frame's pixels, as straight RGBA when the browser can convert, else in its own format. */
async function framePixels(frame: VideoFrame): Promise<{ pixels: Uint8Array; format: string }> {
  const width = frame.displayWidth;
  const height = frame.displayHeight;
  try {
    const pixels = new Uint8Array(width * height * 4);
    await frame.copyTo(pixels, { format: 'RGBA', colorSpace: 'srgb' } as unknown as VideoFrameCopyToOptions);
    return { pixels, format: 'RGBA' };
  } catch {
    const format = frame.format ?? '';
    if (!ANIM_FRAME_FORMATS[format]) throw new Error("The animation's picture came out in a way Cutroom can't read. Try again.");
    const pixels = new Uint8Array(frame.allocationSize());
    await frame.copyTo(pixels);
    if (pixels.byteLength !== width * height * 4) throw new Error("The animation's picture came out in a way Cutroom can't read. Try again.");
    return { pixels, format };
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 1500);

async function main(): Promise<void> {
  const bridge = window.cutroomAnim;
  if (!bridge) return;
  lockDown();
  // An error the recipe throws later (in an effect, a timer) still ends the render with its message.
  window.addEventListener('error', (e) => bridge.fail(message(e.error ?? e.message)));
  window.addEventListener('unhandledrejection', (e) => bridge.fail(message(e.reason)));
  try {
    const job = await bridge.job();
    const loaded = await preloadAssets(job.assets);
    const kit = makeKit(loaded);
    const modules = {
      react: esModule(React as unknown as Record<string, unknown>, React),
      remotion: esModule(Remotion as unknown as Record<string, unknown>),
      '@remotion/three': esModule(RemotionThree as unknown as Record<string, unknown>),
      '@react-three/fiber': esModule(Fiber as unknown as Record<string, unknown>),
      three: esModule(THREE as unknown as Record<string, unknown>),
      cutroom: esModule(kit as unknown as Record<string, unknown>),
    };
    const component = compileRecipe(job.code, modules, (code) => transform(code, { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'classic', production: true, filePath: 'animation.tsx' }).code) as React.ComponentType<Record<string, unknown>>;
    let format: string | null = null;
    const result = await renderMediaOnWeb({
      composition: { id: 'cutroom-animation', component, width: job.width, height: job.height, fps: job.fps, durationInFrames: job.frames, defaultProps: job.props },
      inputProps: job.props,
      container: 'webm',
      videoCodec: 'vp9',
      transparent: job.transparent,
      muted: true,
      videoBitrate: 'very-high',
      // (No key in the page: it never reaches the network, so the usage report has nowhere to go.)
      licenseKey: null,
      isProduction: true,
      logLevel: 'error',
      delayRenderTimeoutInMilliseconds: job.delayRenderMs,
      onProgress: (p) => bridge.progress(p.progress),
      onFrame: async (frame) => {
        const px = await framePixels(frame);
        if (format !== null && px.format !== format) throw new Error("The animation's picture came out in a way Cutroom can't read. Try again.");
        format = px.format;
        await bridge.frame(px.pixels, px.format);
        return frame;
      },
    });
    const blob = await result.getBlob();
    await bridge.done(await blob.arrayBuffer());
  } catch (e) {
    bridge.fail(message(e));
  }
}

void main();
