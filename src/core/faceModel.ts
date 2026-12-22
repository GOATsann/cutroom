/**
 * The face detector's input and output (the "covers the subject" check, core/subjectCheck.ts). The
 * model is UltraFace (Ultra-Light-Fast-Generic-Face-Detector-1MB, version-RFB-320, MIT): a 1.3 MB ONNX
 * model that takes one 320 x 240 RGB picture and gives 4420 candidate boxes with a face score each,
 * already decoded to corners (shares of the 320 x 240 input). Pure functions here, so the page that
 * runs the model (src/renderer/subject/page.ts) and the tests share them.
 *
 * TILES. The model's input is a fixed 320 x 240 (4:3). A wide frame is scaled to fit it (letterboxed).
 * A tall frame (9:16 footage) would shrink faces to a few pixels that way, so it is scaled to 320 wide
 * and read in overlapping 320 x 240 windows from top to bottom, plus once whole (letterboxed) so a face
 * larger than a window is still found. Boxes from all windows are merged (a box mostly inside a larger
 * one of the same face is dropped).
 */

export const FACE_INPUT_W = 320;
export const FACE_INPUT_H = 240;
/** A candidate with at least this face score is a face. */
export const FACE_SCORE = 0.7;
/** Boxes that overlap more than this (intersection over union) are the same face. */
const NMS_IOU = 0.3;
/** A box this much inside another (of the smaller one's area) is the same face cut by a window's edge. */
const CONTAINED = 0.6;
/** At most this many faces per frame. */
const MAX_FACES = 12;

/** A face: its box as shares of the whole frame (x0, y0 the top-left corner), and the model's score. */
export interface FaceBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  score: number;
}

/** One model run: the part of the scaled frame it reads (pixels), and the scale into the 320 x 240 input. */
export interface FaceTile {
  /** The window in the scaled frame. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Input pixels per scaled-frame pixel (1 for a window; below 1 for the whole tall frame letterboxed). */
  k: number;
}

/**
 * The size the frame is read at (ffmpeg scales it), and the model runs over it. `w` x `h` is the
 * source picture's shape (any size).
 */
export function facePlan(w: number, h: number): { width: number; height: number; tiles: FaceTile[] } {
  const W = FACE_INPUT_W;
  const H = FACE_INPUT_H;
  if (!(w > 0) || !(h > 0)) return { width: W, height: H, tiles: [] };
  if (w / h >= W / H) {
    // Wide (or 4:3): one run, the picture fitted to 320 wide (bars below).
    const height = Math.max(2, Math.round((W * h) / w / 2) * 2);
    return { width: W, height, tiles: [{ x: 0, y: 0, w: W, h: height, k: 1 }] };
  }
  // Tall: 320 wide, windows of 240 rows that overlap by a third, the last one flush with the bottom.
  const height = Math.max(H, Math.round((W * h) / w / 2) * 2);
  const tiles: FaceTile[] = [];
  const step = Math.round((H * 2) / 3);
  for (let y = 0; ; y += step) {
    const top = Math.min(y, height - H);
    tiles.push({ x: 0, y: top, w: W, h: H, k: 1 });
    if (top >= height - H) break;
  }
  // And the whole frame letterboxed, for a face larger than a window.
  if (tiles.length > 1) tiles.push({ x: 0, y: 0, w: W, h: height, k: H / height });
  return { width: W, height, tiles };
}

/**
 * The model's input for one tile: planar RGB, (value - 127) / 128, the tile drawn at the top-left of
 * the 320 x 240 input (the rest left at the mean, which reads as plain grey). `rgb` is the scaled
 * frame (`width` x `height`, 3 bytes a pixel).
 */
export function faceInput(rgb: Uint8Array, width: number, height: number, tile: FaceTile): Float32Array {
  const W = FACE_INPUT_W;
  const H = FACE_INPUT_H;
  const n = W * H;
  const out = new Float32Array(3 * n);
  const tw = Math.min(W, Math.round(tile.w * tile.k));
  const th = Math.min(H, Math.round(tile.h * tile.k));
  for (let y = 0; y < th; y += 1) {
    const sy = Math.min(height - 1, tile.y + Math.floor(y / tile.k));
    for (let x = 0; x < tw; x += 1) {
      const sx = Math.min(width - 1, tile.x + Math.floor(x / tile.k));
      const s = (sy * width + sx) * 3;
      const d = y * W + x;
      out[d] = (rgb[s] - 127) / 128;
      out[n + d] = (rgb[s + 1] - 127) / 128;
      out[2 * n + d] = (rgb[s + 2] - 127) / 128;
    }
  }
  return out;
}

function iou(a: FaceBox, b: FaceBox): { iou: number; inSmaller: number } {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return { iou: 0, inSmaller: 0 };
  const i = w * h;
  const aa = (a.x1 - a.x0) * (a.y1 - a.y0);
  const ba = (b.x1 - b.x0) * (b.y1 - b.y0);
  return { iou: i / (aa + ba - i), inSmaller: i / Math.min(aa, ba) };
}

/**
 * One run's candidates as faces in the whole frame (shares of it): `scores` is [n, 2] (background,
 * face), `boxes` [n, 4] corners as shares of the 320 x 240 input.
 */
export function tileFaces(scores: ArrayLike<number>, boxes: ArrayLike<number>, tile: FaceTile, width: number, height: number, minScore = FACE_SCORE): FaceBox[] {
  const out: FaceBox[] = [];
  const n = Math.floor(scores.length / 2);
  // The tile's own area in input pixels: boxes outside it are in the grey padding.
  const tw = Math.min(FACE_INPUT_W, tile.w * tile.k);
  const th = Math.min(FACE_INPUT_H, tile.h * tile.k);
  for (let i = 0; i < n; i += 1) {
    const score = scores[i * 2 + 1];
    if (!(score >= minScore)) continue;
    const bx0 = Math.max(0, boxes[i * 4] * FACE_INPUT_W);
    const by0 = Math.max(0, boxes[i * 4 + 1] * FACE_INPUT_H);
    const bx1 = Math.min(tw, boxes[i * 4 + 2] * FACE_INPUT_W);
    const by1 = Math.min(th, boxes[i * 4 + 3] * FACE_INPUT_H);
    if (bx1 - bx0 < 2 || by1 - by0 < 2) continue;
    out.push({
      x0: (tile.x + bx0 / tile.k) / width,
      y0: (tile.y + by0 / tile.k) / height,
      x1: (tile.x + bx1 / tile.k) / width,
      y1: (tile.y + by1 / tile.k) / height,
      score,
    });
  }
  return out;
}

/** The faces of all runs, merged: the best of overlapping boxes, and none cut off inside a larger one. */
export function mergeFaces(all: readonly FaceBox[]): FaceBox[] {
  const sorted = [...all].sort((a, b) => b.score - a.score);
  const kept: FaceBox[] = [];
  for (const f of sorted) {
    let drop = false;
    for (let i = 0; i < kept.length; i += 1) {
      const k = kept[i];
      const o = iou(f, k);
      if (o.inSmaller > CONTAINED) {
        // The same face, one box cut by a window's edge: keep the larger box (with the better score).
        const fa = (f.x1 - f.x0) * (f.y1 - f.y0);
        const ka = (k.x1 - k.x0) * (k.y1 - k.y0);
        if (fa > ka) kept[i] = { ...f, score: Math.max(f.score, k.score) };
        drop = true;
        break;
      }
      if (o.iou > NMS_IOU) {
        drop = true;
        break;
      }
    }
    if (!drop) kept.push(f);
    if (kept.length >= MAX_FACES) break;
  }
  const r = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 10000) / 10000;
  return kept.map((f) => ({ x0: r(f.x0), y0: r(f.y0), x1: r(f.x1), y1: r(f.y1), score: Math.round(f.score * 1000) / 1000 }));
}
