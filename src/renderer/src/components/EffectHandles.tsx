/**
 * On the preview: the mask's handles (move, size, turn, feather), drawn on the clip's
 * whole picture like the transform and crop handles, and the chroma key's eyedropper.
 */
import { useRef, useState } from 'react';
import { clipPlacementAt, maskDistance, type Clip, type ClipMask, type Doc, type MediaItem } from '../../../core';

/** Where a clip's whole (uncropped) picture is at a frame, in project pixels, and one shape unit in project pixels. */
export function pictureBox(clip: Clip, media: MediaItem, doc: Doc, frame: number): { cx: number; cy: number; w: number; h: number; rotation: number; unit: number; k: number; mw: number; mh: number } {
  const p = clipPlacementAt(clip, media, doc.settings, frame);
  const mw = media.probe.width ?? doc.settings.width;
  const mh = media.probe.height ?? doc.settings.height;
  const k = p.w / p.crop.w;
  // The picture's middle against the crop's middle (in source pixels), turned and scaled.
  const dx = mw / 2 - (p.crop.x + p.crop.w / 2);
  const dy = mh / 2 - (p.crop.y + p.crop.h / 2);
  const th = (p.rotation * Math.PI) / 180;
  return { cx: p.cx + k * (dx * Math.cos(th) - dy * Math.sin(th)), cy: p.cy + k * (dx * Math.sin(th) + dy * Math.cos(th)), w: mw * k, h: mh * k, rotation: p.rotation, unit: Math.min(mw, mh) * k, k, mw, mh };
}

export type MaskValues = Partial<Record<'maskX' | 'maskY' | 'maskWidth' | 'maskHeight' | 'maskRotation' | 'maskFeather', number>>;

type Handle = 'move' | 'w' | 'h' | 'wh' | 'rotate' | 'feather';

const rot = (x: number, y: number, deg: number): [number, number] => {
  const t = (deg * Math.PI) / 180;
  return [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t)];
};

/** The shape's outline as an SVG path in shape units, from the core's own distance (rays from its middle). */
function outline(m: ClipMask): string {
  if (m.shape === 'line') {
    const [ax, ay] = rot(-4, 0, m.rotation);
    return `M${m.x + ax} ${m.y + ay}L${m.x - ax} ${m.y - ay}`;
  }
  if (m.shape === 'mirror') {
    const [ax, ay] = rot(-4, 0, m.rotation);
    const [ox, oy] = rot(0, m.height / 2, m.rotation);
    return `M${m.x + ax + ox} ${m.y + ay + oy}L${m.x - ax + ox} ${m.y - ay + oy}M${m.x + ax - ox} ${m.y + ay - oy}L${m.x - ax - ox} ${m.y - ay - oy}`;
  }
  const plain = { ...m, invert: false };
  const reach = m.width + m.height;
  const pts: string[] = [];
  for (let i = 0; i < 120; i += 1) {
    const a = (i / 120) * Math.PI * 2;
    let lo = 0;
    let hi = reach;
    for (let s = 0; s < 22; s += 1) {
      const mid = (lo + hi) / 2;
      if (maskDistance(plain, m.x + mid * Math.cos(a), m.y + mid * Math.sin(a)) < 0) lo = mid;
      else hi = mid;
    }
    pts.push(`${m.x + lo * Math.cos(a)} ${m.y + lo * Math.sin(a)}`);
  }
  return `M${pts.join('L')}Z`;
}

/** The mask's handles on the picture (view: where the frame is on screen and its scale). */
export function MaskHandles({ clip, media, doc, frame, mask, view, onChange }: { clip: Clip; media: MediaItem; doc: Doc; frame: number; mask: ClipMask; view: { left: number; top: number; k: number }; onChange(values: MaskValues, final: boolean): void }) {
  const box = pictureBox(clip, media, doc, frame);
  const [drag, setDrag] = useState<ClipMask | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const m = drag ?? mask;
  const W = box.w * view.k;
  const H = box.h * view.k;
  const U = box.unit * view.k;
  // Shape units to the frame's own pixels (the frame turns with the picture).
  const at = (u: number, v: number) => ({ left: W / 2 + u * U, top: H / 2 + v * U });
  const local = (lx: number, ly: number) => {
    const [x, y] = rot(lx, ly, m.rotation);
    return at(m.x + x, m.y + y);
  };
  const hw = m.width / 2;
  const hh = m.height / 2;
  const lineLike = m.shape === 'line';
  const above = (lineLike ? 0 : hh) + 26 / U;
  const below = (lineLike ? 0 : hh) + 18 / U + m.feather;

  const start = (e: React.PointerEvent, handle: Handle) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = frameRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const mid = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    // A screen point in shape units of the picture (from its middle).
    const toUnits = (cx: number, cy: number): [number, number] => {
      const [x, y] = rot(cx - mid.x, cy - mid.y, -box.rotation);
      return [x / U, y / U];
    };
    const m0 = { ...mask };
    const [u0, v0] = toUnits(e.clientX, e.clientY);
    let last: ClipMask = m0;
    const values = (n: ClipMask): MaskValues => {
      const out: MaskValues = {};
      if (n.x !== m0.x) out.maskX = n.x;
      if (n.y !== m0.y) out.maskY = n.y;
      if (n.width !== m0.width) out.maskWidth = n.width;
      if (n.height !== m0.height) out.maskHeight = n.height;
      if (n.rotation !== m0.rotation) out.maskRotation = n.rotation;
      if (n.feather !== m0.feather) out.maskFeather = n.feather;
      return out;
    };
    const r4 = (v: number) => Math.round(v * 10000) / 10000;
    const move = (ev: PointerEvent) => {
      const [u, v] = toUnits(ev.clientX, ev.clientY);
      // The pointer in the mask's own (turned) frame, from its middle.
      const [lx, ly] = rot(u - m0.x, v - m0.y, -m0.rotation);
      const n = { ...m0 };
      if (handle === 'move') {
        n.x = r4(Math.max(-10, Math.min(10, m0.x + u - u0)));
        n.y = r4(Math.max(-10, Math.min(10, m0.y + v - v0)));
      } else if (handle === 'w' || handle === 'wh') {
        n.width = r4(Math.max(0.02, Math.min(20, 2 * Math.abs(lx))));
        if (handle === 'wh') n.height = r4(Math.max(0.02, Math.min(20, 2 * Math.abs(ly))));
      } else if (handle === 'h') {
        n.height = r4(Math.max(0.02, Math.min(20, 2 * Math.abs(ly))));
      } else if (handle === 'rotate') {
        let deg = (Math.atan2(v - m0.y, u - m0.x) * 180) / Math.PI + 90;
        if (deg > 180) deg -= 360;
        if (ev.shiftKey) deg = Math.round(deg / 15) * 15;
        n.rotation = Math.round(deg * 10) / 10;
      } else {
        const base = (lineLike ? 0 : m0.height / 2) + 18 / U;
        n.feather = r4(Math.max(0, Math.min(1, ly - base)));
      }
      last = n;
      setDrag(n);
      onChange(values(n), false);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDrag(null);
      const v = values(last);
      if (Object.keys(v).length) onChange(v, true);
      else onChange({}, false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const path = outline(m);
  return (
    <div
      ref={frameRef}
      className="mask-frame"
      data-testid="mask-frame"
      style={{ left: view.left + (box.cx - box.w / 2) * view.k, top: view.top + (box.cy - box.h / 2) * view.k, width: W, height: H, transform: box.rotation ? `rotate(${box.rotation}deg)` : undefined }}
    >
      <svg width={W} height={H} aria-hidden>
        <g transform={`translate(${W / 2} ${H / 2}) scale(${U})`}>
          <path className="mask-outline" d={path} data-testid="mask-outline" />
          {m.feather > 0 && !lineLike && m.shape !== 'mirror' && <path className="mask-feather-line" d={outline({ ...m, width: m.width + m.feather, height: m.height + m.feather })} />}
        </g>
      </svg>
      <div className="mask-handle move" data-testid="mask-handle-move" title="Move" style={local(0, 0)} onPointerDown={(e) => start(e, 'move')} />
      {!lineLike && m.shape !== 'mirror' && <div className="mask-handle w" data-testid="mask-handle-w" title="Width" style={local(hw, 0)} onPointerDown={(e) => start(e, 'w')} />}
      {!lineLike && <div className="mask-handle h" data-testid="mask-handle-h" title="Height" style={local(0, hh)} onPointerDown={(e) => start(e, 'h')} />}
      {!lineLike && m.shape !== 'mirror' && <div className="mask-handle wh" data-testid="mask-handle-wh" title="Size" style={local(hw, hh)} onPointerDown={(e) => start(e, 'wh')} />}
      <div className="mask-handle rotate" data-testid="mask-handle-rotate" title="Rotate (Shift: 15° steps)" style={local(0, -above)} onPointerDown={(e) => start(e, 'rotate')} />
      <div className="mask-handle feather" data-testid="mask-handle-feather" title="Feather" style={local(0, below)} onPointerDown={(e) => start(e, 'feather')} />
    </div>
  );
}

/**
 * The colour of a clip's picture under a screen point (the eyedropper): its footage there, before any
 * key or look, as the key compares it. A 5 x 5 average; null outside the picture.
 */
export function sampleClipColor(stage: HTMLElement, clip: Clip, media: MediaItem, doc: Doc, frame: number, clientX: number, clientY: number): string | null {
  const el = stage.querySelector<HTMLVideoElement | HTMLImageElement>(`video[data-clip-id="${clip.id}"], img[data-clip-id="${clip.id}"]`);
  if (!el) return null;
  const s = stage.getBoundingClientRect();
  const k = s.width / doc.settings.width || 1;
  const px = (clientX - s.left) / k;
  const py = (clientY - s.top) / k;
  const box = pictureBox(clip, media, doc, frame);
  const [lx, ly] = rot(px - box.cx, py - box.cy, -box.rotation);
  const nw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
  const nh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
  if (!nw || !nh) return null;
  const sx = Math.round((lx / box.k + box.mw / 2) * (nw / box.mw));
  const sy = Math.round((ly / box.k + box.mh / 2) * (nh / box.mh));
  if (sx < 0 || sy < 0 || sx >= nw || sy >= nh) return null;
  const c = document.createElement('canvas');
  c.width = 5;
  c.height = 5;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(el, Math.max(0, sx - 2), Math.max(0, sy - 2), 5, 5, 0, 0, 5, 5);
    const d = ctx.getImageData(0, 0, 5, 5).data;
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      r += d[i];
      g += d[i + 1];
      b += d[i + 2];
      n += 1;
    }
    if (!n) return null;
    const hex = (v: number) => Math.round(v / n).toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  } catch {
    return null;
  }
}
