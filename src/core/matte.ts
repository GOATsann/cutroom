/**
 * Remove background: the matte's math, in one place, shared by the main process's job
 * (src/main/cutout/), the locked page that runs the model (src/renderer/cutout/) and the tests.
 *
 * The model is MODNet (portrait matting, Apache-2.0; LICENSES/remove-background.md has the license
 * details). It takes an RGB picture whose sides are multiples of 32, normalized to -1..1, and gives
 * an alpha matte (0 to 1) of the same size. Cutroom runs it at MODEL_SHORT_SIDE on the shorter side.
 *
 * TEMPORAL SMOOTHING (a matte made frame by frame flickers, mostly at hair and edges), in this order:
 *   1. MODNet's own "one-frame delay" (OFD, section 4 of the MODNet paper): where the frames before
 *      and after agree with each other (within OFD_THRESHOLD) but this frame differs from both by more,
 *      it is a one-frame flicker, and the pixel becomes the mean of its two neighbours.
 *   2. An exponential moving average with a motion guard: s = s + k (x - s), where k grows with the
 *      change |x - s|: EMA_MIN_K for small changes (flicker is halved), 1 for changes of
 *      EMA_MOTION or more (real movement passes at once, so a moving arm never leaves a ghost).
 *   3. Edge feathering: a 3x3 binomial blur of the matte at the model's size (about 4 px at 1080p
 *      once it is scaled up), which softens the stair-steps of the edge.
 * The matte is then scaled to the picture's size by ffmpeg (bilinear), the same way for the preview
 * copy and the export, so both show the same edge.
 */

/** The model's version, part of every cache key: a new model makes new mattes. */
export const MATTE_MODEL_ID = 'modnet-photographic-1';
/** The steps' version (smoothing, sizes, file layout), part of every cache key too. */
export const MATTE_PIPELINE = 1;
/** The shorter side the model sees (a multiple of 32). MODNet's reference is 512; 288 runs about 3x faster on a CPU. */
export const MODEL_SHORT_SIDE = 288;
/** The preview copy's shorter side, at most. */
export const PREVIEW_SHORT_SIDE = 720;
/** Footage around the clip that is cut out too (seconds on each side), so a small trim needs no new matte. */
export const CUTOUT_HANDLE_SEC = 1;

/** OFD: neighbours closer than this (0..255) agree; a frame further than this from both flickers. */
export const OFD_THRESHOLD = 26;
/** EMA: the smallest weight of the new frame (small changes), and the change at which it is 1. */
export const EMA_MIN_K = 0.5;
export const EMA_MOTION = 64;

export interface Size {
  width: number;
  height: number;
}

/** The model's input size for a picture: the shorter side MODEL_SHORT_SIDE, each side a multiple of 32. */
export function modelSize(width: number, height: number): Size {
  const short = Math.max(1, Math.min(width, height));
  const k = MODEL_SHORT_SIDE / short;
  const r32 = (v: number) => Math.max(32, Math.round((v * k) / 32) * 32);
  return { width: r32(width), height: r32(height) };
}

/** The preview copy's size: the shorter side at most PREVIEW_SHORT_SIDE, even numbers (as VP9 and ffmpeg's 4:2:0 want). */
export function previewSize(width: number, height: number): Size {
  const short = Math.max(1, Math.min(width, height));
  const k = Math.min(1, PREVIEW_SHORT_SIDE / short);
  const even = (v: number) => Math.max(2, Math.floor((v * k) / 2 + 1e-6) * 2);
  return { width: even(width), height: even(height) };
}

/** The model's input tensor (1 x 3 x H x W, planar) from packed 8-bit RGB: (x / 255 - 0.5) / 0.5. */
export function modelInput(rgb: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  if (rgb.length !== n * 3) throw new Error(`A frame of the wrong size arrived (${rgb.length} bytes, ${n * 3} expected).`);
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) {
    out[i] = rgb[i * 3] / 127.5 - 1;
    out[n + i] = rgb[i * 3 + 1] / 127.5 - 1;
    out[2 * n + i] = rgb[i * 3 + 2] / 127.5 - 1;
  }
  return out;
}

/** The model's output (alpha 0 to 1) as an 8-bit matte. */
export function matteFromOutput(alpha: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(alpha.length);
  for (let i = 0; i < alpha.length; i += 1) {
    const v = alpha[i];
    out[i] = v >= 1 ? 255 : v > 0 ? Math.round(v * 255) : 0;
  }
  return out;
}

/** Step 1, MODNet's one-frame delay: frame `cur` with its neighbours `prev` and `next`, into `out`. */
export function oneFrameDelay(prev: Uint8Array, cur: Uint8Array, next: Uint8Array, out: Uint8Array): void {
  for (let i = 0; i < cur.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    const c = cur[i];
    out[i] = Math.abs(a - b) <= OFD_THRESHOLD && Math.abs(c - a) > OFD_THRESHOLD && Math.abs(c - b) > OFD_THRESHOLD ? (a + b + 1) >> 1 : c;
  }
}

/** Step 2: one EMA step with the motion guard; `state` is updated in place (and is the result). */
export function emaStep(state: Uint8Array, x: Uint8Array): void {
  for (let i = 0; i < x.length; i += 1) {
    const d = x[i] - state[i];
    const k = Math.min(1, Math.max(EMA_MIN_K, Math.abs(d) / EMA_MOTION));
    state[i] = Math.round(state[i] + k * d);
  }
}

/** Step 3: the 3x3 binomial blur ([1 2 1] each way, / 16), the edges repeated. */
export function feather(src: Uint8Array, width: number, height: number, out: Uint8Array): void {
  const tmp = new Uint16Array(src.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const l = src[row + Math.max(0, x - 1)];
      const r = src[row + Math.min(width - 1, x + 1)];
      tmp[row + x] = l + 2 * src[row + x] + r;
    }
  }
  for (let y = 0; y < height; y += 1) {
    const up = Math.max(0, y - 1) * width;
    const down = Math.min(height - 1, y + 1) * width;
    const row = y * width;
    for (let x = 0; x < width; x += 1) out[row + x] = (tmp[up + x] + 2 * tmp[row + x] + tmp[down + x] + 8) >> 4;
  }
}

/**
 * The three steps over a stream of mattes, one frame late (OFD needs the next frame): `push` takes a
 * raw matte and returns the finished matte of the frame before (null for the first), `flush` the last.
 * Every frame pushed comes out once, in order.
 */
export class MatteSmoother {
  private prev: Uint8Array | null = null;
  private cur: Uint8Array | null = null;
  private state: Uint8Array | null = null;
  private readonly ofd: Uint8Array;

  constructor(
    private readonly width: number,
    private readonly height: number,
  ) {
    this.ofd = new Uint8Array(width * height);
  }

  push(raw: Uint8Array): Uint8Array | null {
    if (raw.length !== this.width * this.height) throw new Error('A matte of the wrong size arrived.');
    const frame = Uint8Array.from(raw);
    if (!this.cur) {
      this.cur = frame;
      return null;
    }
    // The frame before `frame` is finished now: OFD with its neighbours (the first frame has none before it).
    if (this.prev) oneFrameDelay(this.prev, this.cur, frame, this.ofd);
    else this.ofd.set(this.cur);
    const out = this.finish(this.ofd);
    this.prev = this.cur;
    this.cur = frame;
    return out;
  }

  flush(): Uint8Array | null {
    if (!this.cur) return null;
    const out = this.finish(this.cur);
    this.prev = null;
    this.cur = null;
    return out;
  }

  private finish(x: Uint8Array): Uint8Array {
    if (!this.state) this.state = Uint8Array.from(x);
    else emaStep(this.state, x);
    const out = new Uint8Array(x.length);
    feather(this.state, this.width, this.height, out);
    return out;
  }
}

/** Every matte of a sequence through MatteSmoother (tests, and anything that has them all at once). */
export function smoothMattes(raw: readonly Uint8Array[], width: number, height: number): Uint8Array[] {
  const s = new MatteSmoother(width, height);
  const out: Uint8Array[] = [];
  for (const m of raw) {
    const r = s.push(m);
    if (r) out.push(r);
  }
  const last = s.flush();
  if (last) out.push(last);
  return out;
}

/** A file this short (seconds) is cut out whole, so any trim of its clips keeps the cut-out. */
export const CUTOUT_WHOLE_FILE_SEC = 20;

/**
 * The source frames a clip's cut-out covers, [from, to) at the project rate: the whole file when it is
 * short (CUTOUT_WHOLE_FILE_SEC), else the frames it shows (one for a freeze frame) with
 * CUTOUT_HANDLE_SEC more on each side when the file has them. (A longer clip trimmed past its handles
 * gets a new cut-out that reuses the mattes already made: only the new frames go through the model.)
 */
export function cutoutRange(clip: { in: number; out: number; hold?: boolean }, mediaFrames: number, fps: number): { from: number; to: number } {
  if (mediaFrames >= 1 && mediaFrames <= Math.round(CUTOUT_WHOLE_FILE_SEC * fps) && clip.out <= mediaFrames) return { from: 0, to: mediaFrames };
  if (clip.hold) return { from: clip.in, to: clip.in + 1 };
  const h = Math.round(CUTOUT_HANDLE_SEC * fps);
  return { from: Math.max(0, clip.in - h), to: Math.max(clip.out, Math.min(mediaFrames, clip.out + h)) };
}

/** Does a cut-out made of frames [from, to) hold the frames this clip shows? */
export function cutoutCovers(copy: { from: number; to: number }, clip: { in: number; out: number; hold?: boolean }): boolean {
  const end = clip.hold ? clip.in + 1 : clip.out;
  return copy.from <= clip.in && end <= copy.to;
}
