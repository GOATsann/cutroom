/**
 * Cropping by dragging a box on the picture. Pure functions, unit
 * tested apart from the UI. The box is in shares of the picture (u across, v down, 0 to 1), the
 * same numbers the core keeps as the clip's crop (left, top, right, bottom), so agents still set
 * a crop numerically and the export cuts exactly what the box shows.
 */
import { NO_CROP, TRANSFORM_LIMITS, type ClipCrop } from '../../core';

/** A crop box: left, top, right and bottom edges as shares of the picture (x0 < x1, y0 < y1). */
export interface CropRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type CropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw' | 'move';

export type AspectId = 'free' | '16:9' | '9:16' | '1:1' | '4:5';
/** The shapes the box can keep (width over height of what is left of the picture). */
export const ASPECTS: readonly { id: AspectId; ratio: number | null }[] = [
  { id: 'free', ratio: null },
  { id: '16:9', ratio: 16 / 9 },
  { id: '9:16', ratio: 9 / 16 },
  { id: '1:1', ratio: 1 },
  { id: '4:5', ratio: 4 / 5 },
];

/** The smallest box (the core keeps at least 5% of the picture on each axis) and the furthest a side may move in (90%). */
export const MIN_SIZE = 0.05;
const MAX_SIDE = TRANSFORM_LIMITS.crop;

export function rectFromCrop(c: ClipCrop | undefined): CropRect {
  const k = c ?? NO_CROP;
  return { x0: k.left, y0: k.top, x1: 1 - k.right, y1: 1 - k.bottom };
}

/** The crop the core keeps (rounded to 1/10000 of the picture; nothing cut is "no crop"). */
export function cropFromRect(r: CropRect): ClipCrop {
  const q = (v: number) => Math.max(0, Math.round(v * 10000) / 10000);
  return { left: q(r.x0), top: q(r.y0), right: q(1 - r.x1), bottom: q(1 - r.y1) };
}

export function isFull(r: CropRect): boolean {
  const c = cropFromRect(r);
  return !c.left && !c.top && !c.right && !c.bottom;
}

/** The box's shape as the core wants it: inside the picture, at least MIN_SIZE, no side in further than 90%. */
export function clampRect(r: CropRect): CropRect {
  let { x0, y0, x1, y1 } = r;
  x0 = Math.max(0, Math.min(MAX_SIDE, x0));
  y0 = Math.max(0, Math.min(MAX_SIDE, y0));
  x1 = Math.min(1, Math.max(1 - MAX_SIDE, x1));
  y1 = Math.min(1, Math.max(1 - MAX_SIDE, y1));
  if (x1 - x0 < MIN_SIZE) x1 = Math.min(1, x0 + MIN_SIZE), (x0 = x1 - MIN_SIZE);
  if (y1 - y0 < MIN_SIZE) y1 = Math.min(1, y0 + MIN_SIZE), (y0 = y1 - MIN_SIZE);
  return { x0, y0, x1, y1 };
}

/**
 * `ratio` (width over height of the cropped picture) in box units: the box's width over its height
 * as shares, for a picture `mw` by `mh` pixels.
 */
export function boxRatio(ratio: number, mw: number, mh: number): number {
  return (ratio * mh) / mw;
}

/** The largest box of that shape, centred on `r`'s centre and inside the picture (choosing a shape). */
export function fitAspect(r: CropRect, k: number | null): CropRect {
  if (k === null) return r;
  const cx = (r.x0 + r.x1) / 2;
  const cy = (r.y0 + r.y1) / 2;
  // As large as the current box allows on its longer side, then inside the picture around its centre.
  let w = r.x1 - r.x0;
  let h = w / k;
  if (h > r.y1 - r.y0) {
    h = r.y1 - r.y0;
    w = h * k;
  }
  const s = Math.min(1, (2 * Math.min(cx, 1 - cx)) / w, (2 * Math.min(cy, 1 - cy)) / h);
  w *= s;
  h *= s;
  return clampRect({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 });
}

/**
 * Drag a handle by (du, dv) in box units from the box `r` as it was when the drag started. `k` keeps
 * the shape (box units, see boxRatio) or null for free. Corners keep the opposite corner; edges keep
 * the opposite edge (with a shape, the other axis grows around the middle); "move" moves the box
 * inside the picture.
 */
export function dragCrop(r: CropRect, handle: CropHandle, du: number, dv: number, k: number | null): CropRect {
  if (handle === 'move') {
    const w = r.x1 - r.x0;
    const h = r.y1 - r.y0;
    const x0 = Math.max(0, Math.min(1 - w, r.x0 + du));
    const y0 = Math.max(0, Math.min(1 - h, r.y0 + dv));
    return { x0, y0, x1: x0 + w, y1: y0 + h };
  }
  const west = handle.includes('w');
  const east = handle.includes('e');
  const north = handle.includes('n');
  const south = handle.includes('s');
  if (k === null) {
    return clampFree({ x0: west ? r.x0 + du : r.x0, x1: east ? r.x1 + du : r.x1, y0: north ? r.y0 + dv : r.y0, y1: south ? r.y1 + dv : r.y1 }, handle);
  }
  if ((west || east) && (north || south)) {
    // A corner: the opposite corner stays; the box follows the pointer and keeps its shape.
    const ax = west ? r.x1 : r.x0;
    const ay = north ? r.y1 : r.y0;
    const px = (west ? r.x0 : r.x1) + du;
    const py = (north ? r.y0 : r.y1) + dv;
    let w = Math.max(MIN_SIZE, west ? ax - px : px - ax);
    let h = Math.max(MIN_SIZE, north ? ay - py : py - ay);
    if (w / h > k) h = w / k;
    else w = h * k;
    const roomX = west ? ax : 1 - ax;
    const roomY = north ? ay : 1 - ay;
    const s = Math.min(1, roomX / w, roomY / h);
    w *= s;
    h *= s;
    return { x0: west ? ax - w : ax, x1: west ? ax : ax + w, y0: north ? ay - h : ay, y1: north ? ay : ay + h };
  }
  // An edge with a shape: the opposite edge stays and the other axis grows around its middle.
  if (west || east) {
    const ax = west ? r.x1 : r.x0;
    const cy = (r.y0 + r.y1) / 2;
    let w = Math.max(MIN_SIZE, west ? ax - (r.x0 + du) : r.x1 + du - ax);
    w = Math.min(w, west ? ax : 1 - ax, 2 * Math.min(cy, 1 - cy) * k);
    const h = w / k;
    return { x0: west ? ax - w : ax, x1: west ? ax : ax + w, y0: cy - h / 2, y1: cy + h / 2 };
  }
  const ay = north ? r.y1 : r.y0;
  const cx = (r.x0 + r.x1) / 2;
  let h = Math.max(MIN_SIZE, north ? ay - (r.y0 + dv) : r.y1 + dv - ay);
  h = Math.min(h, north ? ay : 1 - ay, (2 * Math.min(cx, 1 - cx)) / k);
  const w = h * k;
  return { x0: cx - w / 2, x1: cx + w / 2, y0: north ? ay - h : ay, y1: north ? ay : ay + h };
}

/** A free drag: inside the picture, never past the opposite edge (at least MIN_SIZE), never more than 90% in. */
function clampFree(r: CropRect, handle: CropHandle): CropRect {
  let { x0, y0, x1, y1 } = r;
  if (handle.includes('w')) x0 = Math.max(0, Math.min(MAX_SIDE, x1 - MIN_SIZE, x0));
  if (handle.includes('e')) x1 = Math.min(1, Math.max(1 - MAX_SIDE, x0 + MIN_SIZE, x1));
  if (handle.includes('n')) y0 = Math.max(0, Math.min(MAX_SIDE, y1 - MIN_SIZE, y0));
  if (handle.includes('s')) y1 = Math.min(1, Math.max(1 - MAX_SIDE, y0 + MIN_SIZE, y1));
  return { x0, y0, x1, y1 };
}

/** Draw a new box from (u0, v0) to (u1, v1) (a drag on the picture outside the box). */
export function drawCrop(u0: number, v0: number, u1: number, v1: number, k: number | null): CropRect {
  const a = { x0: Math.max(0, Math.min(1, u0)), y0: Math.max(0, Math.min(1, v0)) };
  // The start point is a corner that stays: grow from it towards the pointer.
  const handle: CropHandle = `${v1 < a.y0 ? 'n' : 's'}${u1 < a.x0 ? 'w' : 'e'}` as CropHandle;
  const seed: CropRect = { x0: a.x0, y0: a.y0, x1: a.x0, y1: a.y0 };
  return dragCrop(seed, handle, u1 - a.x0, v1 - a.y0, k);
}

/** Pointer movement on screen to box units, for a picture drawn `w` by `h` screen pixels and turned `rotation` degrees. */
export function screenToBox(dx: number, dy: number, w: number, h: number, rotation: number): { du: number; dv: number } {
  const t = (-rotation * Math.PI) / 180;
  const lx = dx * Math.cos(t) - dy * Math.sin(t);
  const ly = dx * Math.sin(t) + dy * Math.cos(t);
  return { du: lx / w, dv: ly / h };
}
