import type { AnimationPropValue } from '../core/animation';

/**
 * What the main process hands the locked render page, and the frame formats it takes
 * back. The page gets the recipe and the names of its project files, nothing else.
 */
export interface AnimJobMessage {
  code: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
  transparent: boolean;
  props: Record<string, AnimationPropValue>;
  /** Project files by the path the recipe names them; the page loads them from cutroom-anim://player/asset/<path>. */
  assets: string[];
  /** How long one frame may wait for its pictures and models (ms). */
  delayRenderMs: number;
}

/** VideoFrame formats the page may send, and ffmpeg's name for each. */
export const ANIM_FRAME_FORMATS: Readonly<Record<string, string>> = { RGBA: 'rgba', BGRA: 'bgra', RGBX: 'rgb0', BGRX: 'bgr0' };

/** The bridge the render page's preload exposes as window.cutroomAnim. */
export interface AnimBridge {
  job(): Promise<AnimJobMessage>;
  progress(p: number): void;
  /** One frame's pixels (width × height × 4 bytes) in a format of ANIM_FRAME_FORMATS. */
  frame(pixels: Uint8Array, format: string): Promise<void>;
  /** The finished WebM (VP9 with alpha). */
  done(webm: ArrayBuffer): Promise<void>;
  fail(message: string): void;
}
