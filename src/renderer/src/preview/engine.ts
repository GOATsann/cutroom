import type { Doc } from '../../../core/types';

/**
 * A preview engine draws the timeline at a frame and plays it back. The editor
 * talks only to this interface, so the engine can be swapped without touching
 * the UI. All timing is in whole timeline frames at the project frame rate.
 *
 * Picture is built in two levels:
 * - the engine's own media layers (video, audio), drawn per track;
 * - overlay layers above all video (text today; a Remotion layer for titles
 *   and animation later). Overlays get the document and the current frame on
 *   every change and draw whatever belongs to that frame.
 */
export interface PreviewEngine {
  /** Put the engine's output inside this element. */
  mount(container: HTMLElement): void;
  /** Take the output out of its container again (the engine keeps its state). */
  unmount(): void;
  /** Load or update the timeline. Safe to call while playing. */
  load(doc: Doc): void;
  /**
   * What each media path may load, set before load():
   * - a version string: the file's identity (size and modified time) plus a
   *   grant generation. It goes into the media URL, so any change in trust or
   *   in the file gives a new URL, and nothing stale or failed is reused;
   * - null: the file is missing or not trusted. Its clips get no source at all.
   * Paths not in the map load with a plain URL.
   */
  setSources(sources: ReadonlyMap<string, string | null>): void;
  /**
   * Reversed preview copies, by `reverseKey(path, in, out)`: a reversed clip
   * whose copy is ready plays it forwards; others step frame by frame. Call before load().
   */
  setReverseProxies(proxies: ReadonlyMap<string, string>): void;
  /** A sped-up copy a clip reuses after a trim holds its frames from this frame on (by the clip's retime key). */
  setProxyOffsets?(offsets: ReadonlyMap<string, number>): void;
  /**
   * Remove background: each clip's made cut-out (by clip id): the preview copy (VP9 with alpha,
   * or a PNG for a still) and the source frame its first frame is. The clip shows it instead of its
   * file, a video's sound from the file.
   */
  setCutouts?(copies: ReadonlyMap<string, { preview: string; from: number }>): void;
  /**
   * The colours of the screen the window is on (Electron's description of its colour space): a
   * clip's look is applied in sRGB whatever the screen (src/shared/displayColor.ts).
   */
  setDisplayColorSpace(colorSpace: string): void;
  /**
   * HDR files: `hdr`, the files found to be HDR; `ready`, the SDR copies made so
   * far by media path. An HDR file is never drawn itself: its clips show a loading state until
   * its copy is ready, then play the copy. Call before load().
   */
  setSdrPreviews(ready: ReadonlyMap<string, string>, hdr: ReadonlySet<string>): void;
  /**
   * For the loading states: how far each HDR file's copy is (by media path), and a small SDR
   * frame of a file at a source time (a filmstrip frame), or null.
   */
  setHdrWaits(waits: ReadonlyMap<string, { status: 'waiting' | 'preparing' | 'failed'; done: number }>, frameAt: (path: string, seconds: number) => string | null): void;
  /** Drop every media element and start clean (a different project is opening). */
  reset(): void;
  /**
   * Start playing. `rate` is a speed multiple: 1 is normal; 2, 4 and 8 are
   * faster; negative plays backwards (J/K/L shuttle). `range` plays only from
   * `from` up to `to` (exclusive) and stops there.
   */
  play(options?: { rate?: number; range?: { from: number; to: number } }): void;
  pause(): void;
  /** Jump to a timeline frame (whole frames). */
  seek(frame: number): void;
  readonly currentFrame: number;
  readonly playing: boolean;
  /** Current speed multiple while playing (1 when paused). */
  readonly rate: number;
  /** Timeline length in frames. */
  readonly durationInFrames: number;
  /** Called when the current frame or the playing state changes. */
  subscribe(listener: (state: PreviewState) => void): () => void;
  /** Add a layer drawn above the video. Returns a function that removes it. */
  addOverlay(overlay: OverlayLayer): () => void;
  destroy(): void;
}

export interface PreviewState {
  frame: number;
  playing: boolean;
  /** Speed multiple: 1 is normal, negative is backwards. */
  rate: number;
}

/**
 * Something drawn above the video, in project pixels (the host element is
 * settings.width x settings.height and is scaled to fit the preview).
 */
export interface OverlayLayer {
  mount(host: HTMLElement): void;
  /** Draw the given timeline frame. Called on load, seek and every played frame. */
  render(doc: Doc, frame: number, playing: boolean): void;
  unmount(): void;
}

/** Key for a reversed source range of a media file. */
export function reverseKey(path: string, inFrame: number, outFrame: number): string {
  return `${path}|${inFrame}|${outFrame}`;
}
