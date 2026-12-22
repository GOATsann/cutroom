import { useCallback, useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react';
import { DEFAULT_TRANSFORM, TRANSFORM_PROPS, clipEnd, clipPlacement, clipPlacementAt, hasKeys, holdsText, transformAt, type Clip, type ClipTransform, type CommandBody, type Doc } from '../../../core';
import { valueChange } from '../keyframeEdits';
import { dragCrop, drawCrop, isFull, screenToBox, type CropHandle, type CropRect } from '../cropMath';
import { MaskHandles, sampleClipColor, type MaskValues } from './EffectHandles';
import { maskAt } from '../../../core';

/** The Mask tool is open: the mask's handles on the clip's picture. */
export interface MaskMode {
  clipId: string;
  onChange(values: MaskValues, final: boolean): void;
}
/** The chroma key's eyedropper: the next click on the preview picks the clip's colour there (null: cancelled). */
export interface PickMode {
  clipId: string;
  onColor(hex: string | null): void;
}

/** Cropping in the preview (the Crop tool): the box on the clip's whole picture, in shares of it. */
export interface CropMode {
  clipId: string;
  rect: CropRect;
  /** The shape to keep, in box units (cropMath boxRatio), or null for free. */
  ratio: number | null;
  onChange(rect: CropRect): void;
}

const CROP_HANDLES: CropHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** An item on screen, in project pixels (centre and size). */
interface Box {
  id: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  rotation: number;
}

/** Snap reach in screen pixels, and the safe area (share of the frame kept clear at each edge). */
const SNAP_SCREEN_PX = 6;
export const SAFE_AREA = 0.05;

export interface StageEditorHandle {
  /** Nudge the selected item by project pixels; false if nothing on screen is selected. */
  nudge(dx: number, dy: number): boolean;
}

interface Props {
  doc: Doc;
  frame: number;
  selectedClipId: string | null;
  onSelectClip(id: string | null): void;
  /** A click on the black around the picture (outside the frame): like a click on empty track space. */
  onBackdrop?(): void;
  dispatch(body: CommandBody): boolean;
  /** The element holding the engine's stage (the preview area). */
  host: HTMLElement | null;
  /**
   * Part of the video is marked: size and place are whole-clip edits, so the handles are hidden and
   * a drag only says why (this message, through onLocked). A click still selects the item.
   */
  locked?: string | null;
  onLocked?(message: string): void;
  /** The Crop tool is open: a crop box on the clip's whole picture instead of the move and scale handles. */
  crop?: CropMode | null;
  /**
   * While a picture is dragged or scaled, or the Crop tool is open, its parts outside the frame
   * show faintly (the preview stops cutting them off; the veil outside the frame dims them).
   */
  onShowOutside?(show: boolean): void;
  /** The mask's handles, or the key colour's eyedropper. */
  mask?: MaskMode | null;
  pick?: PickMode | null;
}

/**
 * Edit on screen: click an item in the preview to select it (and its clip on
 * the timeline), drag it to move, drag a corner to scale. Edges and centres
 * snap to the frame centre lines, the safe-area edges and other items. Values
 * are saved as the clip's transform in project pixels, so the export matches.
 */
export const StageEditor = forwardRef<StageEditorHandle, Props>(function StageEditor({ doc, frame, selectedClipId, onSelectClip, onBackdrop, dispatch, host, locked, onLocked, crop, onShowOutside, mask, pick }, ref) {
  const W = doc.settings.width;
  const H = doc.settings.height;
  /** Where the frame is in this layer (left, top, screen px per project px) and the layer's size (the visible preview). */
  const [view, setView] = useState({ left: 0, top: 0, k: 1, w: 0, h: 0 });
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [live, setLive] = useState<{ id: string; dx: number; dy: number; factor: number } | null>(null);
  const [guides, setGuides] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] });
  const layer = useRef<HTMLDivElement>(null);

  const stageEl = useCallback(() => host?.querySelector<HTMLElement>('[data-testid=preview-stage]') ?? null, [host]);

  /** Where the project frame sits inside this layer, and the items on screen now (front first). */
  const measure = useCallback(() => {
    const stage = stageEl();
    const own = layer.current;
    if (!stage || !own) return;
    const s = stage.getBoundingClientRect();
    const o = own.getBoundingClientRect();
    const k = s.width / W || 1;
    setView({ left: s.left - o.left, top: s.top - o.top, k, w: o.width, h: o.height });
    const out: Box[] = [];
    for (const track of doc.tracks) {
      for (const clip of doc.clips) {
        if (clip.trackId !== track.id || frame < clip.start || frame >= clipEnd(clip)) continue;
        if (holdsText(track.kind)) {
          const el = stage.querySelector<HTMLElement>(`.preview-text[data-clip-id="${clip.id}"]`);
          if (!el || el.style.display === 'none') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0) continue;
          out.push({ id: clip.id, cx: (r.left + r.width / 2 - s.left) / k, cy: (r.top + r.height / 2 - s.top) / k, w: r.width / k, h: r.height / k, rotation: 0 });
        } else if (track.kind === 'video' && clip.mediaId) {
          const m = doc.media.find((x) => x.id === clip.mediaId);
          if (!m) continue;
          // Where it is at the playhead (keyframes move it).
          const p = clipPlacementAt(clip, m, doc.settings, frame);
          out.push({ id: clip.id, cx: p.cx, cy: p.cy, w: p.w, h: p.h, rotation: p.rotation });
        }
      }
    }
    setBoxes(out);
  }, [doc, frame, stageEl, W]);

  // Re-measure after the engine has drawn the new state, and when the preview resizes.
  useEffect(() => {
    const raf = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(raf);
  }, [measure]);
  useEffect(() => {
    if (!host) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(host);
    return () => ro.disconnect();
  }, [host, measure]);

  /** The elements that draw a clip (picture or text), for a live preview while dragging. */
  const elementsOf = (id: string) => Array.from(stageEl()?.querySelectorAll<HTMLElement>(`video[data-clip-id="${id}"], img[data-clip-id="${id}"], [data-role="effects"][data-clip-id="${id}"], .preview-text[data-clip-id="${id}"]`) ?? []);

  const transformOf = (id: string): ClipTransform => {
    const clip = doc.clips.find((c) => c.id === id);
    return (clip ? transformAt(clip, frame) : undefined) ?? DEFAULT_TRANSFORM;
  };
  const isText = (clip: Clip | undefined) => Boolean(clip && clip.mediaId === null);

  /** Show a move or scale on screen without saving it yet. */
  const preview = (id: string, dx: number, dy: number, factor: number) => {
    const clip = doc.clips.find((c) => c.id === id);
    const t = transformOf(id);
    for (const el of elementsOf(id)) {
      if (isText(clip)) {
        // Text boxes are placed with left/top (their offset included); move and scale on top of that.
        el.style.translate = dx || dy ? `${dx}px ${dy}px` : '';
        el.style.scale = String(t.scale * factor);
      } else {
        el.style.translate = dx || dy ? `${dx}px ${dy}px` : '';
        el.style.scale = factor !== 1 ? String(factor) : '';
      }
    }
    setLive({ id, dx, dy, factor });
  };

  const commit = (id: string, dx: number, dy: number, factor: number) => {
    const clip = doc.clips.find((c) => c.id === id);
    // Back to what the clip says; the engine redraws it from the saved transform.
    for (const el of elementsOf(id)) {
      el.style.translate = '';
      el.style.scale = isText(clip) && transformOf(id).scale !== 1 ? String(transformOf(id).scale) : '';
    }
    setLive(null);
    setGuides({ x: [], y: [] });
    if (dx === 0 && dy === 0 && factor === 1) return;
    const t = transformOf(id);
    const scale = Math.max(0.05, Math.min(10, t.scale * factor));
    // Tenths of a pixel; "+ 0" turns -0 into 0.
    const tenth = (v: number) => Math.round(v * 10) / 10 + 0;
    if (clip && hasKeys(clip, TRANSFORM_PROPS)) {
      // Animated: the drag sets the values at the playhead (a keyframe there on each animated value).
      const change: Partial<Record<'x' | 'y' | 'scale', number>> = {};
      if (dx || dy) {
        change.x = tenth(t.x + dx);
        change.y = tenth(t.y + dy);
      }
      if (factor !== 1) change.scale = Math.round(scale * 1000) / 1000;
      const body = valueChange(clip, frame, change, 'Changed the position');
      if (body) dispatch(body);
      return;
    }
    dispatch({ type: 'setClipFrame', clipId: id, transform: { x: tenth(t.x + dx), y: tenth(t.y + dy), scale: Math.round(scale * 1000) / 1000, rotation: t.rotation } });
  };

  /** Snap a moved box's edges and centre to the guides; returns the adjusted move and the guides hit. */
  const snapMove = (box: Box, dx: number, dy: number) => {
    const reach = SNAP_SCREEN_PX / view.k;
    const others = boxes.filter((b) => b.id !== box.id);
    const xs = [W / 2, W * SAFE_AREA, W * (1 - SAFE_AREA), ...others.flatMap((b) => [b.cx - b.w / 2, b.cx, b.cx + b.w / 2])];
    const ys = [H / 2, H * SAFE_AREA, H * (1 - SAFE_AREA), ...others.flatMap((b) => [b.cy - b.h / 2, b.cy, b.cy + b.h / 2])];
    const best = (points: number[], targets: number[]) => {
      let hit: { d: number; at: number } | null = null;
      for (const p of points) for (const t of targets) if (Math.abs(t - p) < reach && (!hit || Math.abs(t - p) < Math.abs(hit.d))) hit = { d: t - p, at: t };
      return hit;
    };
    const cx = box.cx + dx;
    const cy = box.cy + dy;
    const hx = best([cx - box.w / 2, cx, cx + box.w / 2], xs);
    const hy = best([cy - box.h / 2, cy, cy + box.h / 2], ys);
    setGuides({ x: hx ? [hx.at] : [], y: hy ? [hy.at] : [] });
    return { dx: dx + (hx?.d ?? 0), dy: dy + (hy?.d ?? 0) };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const own = layer.current!.getBoundingClientRect();
    const px = (e.clientX - own.left - view.left) / view.k;
    const py = (e.clientY - own.top - view.top) / view.k;
    // Front-most item under the pointer (boxes are listed front first).
    const hit = boxes.find((b) => Math.abs(px - b.cx) <= b.w / 2 && Math.abs(py - b.cy) <= b.h / 2);
    if (!hit) {
      // Outside the picture (the black around it): back to no selection and whole clips, as on empty track space.
      if (px < 0 || py < 0 || px > doc.settings.width || py > doc.settings.height) onBackdrop?.();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (hit.id !== selectedClipId) onSelectClip(hit.id);
    // preventDefault also stops the browser focusing the preview: focus it, so arrow keys nudge this item.
    // A focus from the pointer shows no focus ring (only the keyboard's does; see .stage in app.css).
    if (host) {
      host.dataset.pointerFocus = 'true';
      host.addEventListener('blur', () => delete host.dataset.pointerFocus, { once: true });
    }
    host?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (document.activeElement !== host) host?.focus({ preventScroll: true });
    });
    const startX = e.clientX;
    const startY = e.clientY;
    let last = { dx: 0, dy: 0 };
    if (locked) {
      // Nothing moves; a real drag (not a click) says why, once.
      let told = false;
      const tryMove = (ev: PointerEvent) => {
        if (told || Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        told = true;
        onLocked?.(locked);
      };
      const stop = () => {
        window.removeEventListener('pointermove', tryMove);
        window.removeEventListener('pointerup', stop);
      };
      window.addEventListener('pointermove', tryMove);
      window.addEventListener('pointerup', stop);
      return;
    }
    const move = (ev: PointerEvent) => {
      last = snapMove(hit, (ev.clientX - startX) / view.k, (ev.clientY - startY) / view.k);
      preview(hit.id, last.dx, last.dy, 1);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      commit(hit.id, last.dx, last.dy, 1);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const startScale = (e: React.PointerEvent, box: Box) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const own = layer.current!.getBoundingClientRect();
    const cx = own.left + view.left + box.cx * view.k;
    const cy = own.top + view.top + box.cy * view.k;
    const d0 = Math.hypot(e.clientX - cx, e.clientY - cy) || 1;
    let factor = 1;
    const move = (ev: PointerEvent) => {
      factor = Math.max(0.02, Math.hypot(ev.clientX - cx, ev.clientY - cy) / d0);
      preview(box.id, 0, 0, factor);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      commit(box.id, 0, 0, factor);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  useImperativeHandle(ref, () => ({
    nudge(dx, dy) {
      if (!selectedClipId || !boxes.some((b) => b.id === selectedClipId)) return false;
      if (locked) {
        onLocked?.(locked);
        return true;
      }
      commit(selectedClipId, dx, dy, 1);
      return true;
    },
  }));

  /** The clip's whole picture (no crop), where the crop box is drawn. */
  const cropClip = crop ? doc.clips.find((c) => c.id === crop.clipId) : undefined;
  const cropMedia = cropClip?.mediaId ? doc.media.find((m) => m.id === cropClip.mediaId) : undefined;
  const whole = cropClip && cropMedia ? clipPlacement({ ...cropClip, transform: transformAt(cropClip, frame), crop: undefined }, cropMedia, doc.settings) : null;
  /**
   * Drag on the crop frame: a handle resizes, inside a box smaller than the picture moves it, and
   * anywhere else draws a new box. While the box is the whole picture (nothing cropped yet), a drag
   * anywhere on it draws, so the first drag on an uncropped clip makes a box.
   */
  const startCrop = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!crop || !whole || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const frameEl = e.currentTarget;
    // The preview takes the focus, so Enter applies the box (not a sheet button that had it).
    frameEl.focus({ preventScroll: true });
    const handle = (e.target as HTMLElement).closest<HTMLElement>('[data-handle]')?.dataset.handle as CropHandle | undefined;
    const r0 = crop.rect;
    const w = whole.w * view.k;
    const h = whole.h * view.k;
    // Where the press was, in box units (the frame is turned with the picture, so use its own axes).
    const box = frameEl.getBoundingClientRect();
    const local = screenToBox(e.clientX - (box.left + box.width / 2), e.clientY - (box.top + box.height / 2), w, h, whole.rotation);
    const u0 = local.du + 0.5;
    const v0 = local.dv + 0.5;
    const inside = u0 > r0.x0 && u0 < r0.x1 && v0 > r0.y0 && v0 < r0.y1;
    const mode: CropHandle | 'draw' = handle ?? (inside && !isFull(r0) ? 'move' : 'draw');
    const startX = e.clientX;
    const startY = e.clientY;
    frameEl.setPointerCapture?.(e.pointerId);
    let started = false;
    const move = (ev: PointerEvent) => {
      // A few pixels before anything changes, so a click (or a shaky press) never nudges the box.
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
      started = true;
      const d = screenToBox(ev.clientX - startX, ev.clientY - startY, w, h, whole.rotation);
      if (mode === 'draw') crop.onChange(drawCrop(u0, v0, u0 + d.du, v0 + d.dv, crop.ratio));
      else crop.onChange(dragCrop(r0, mode, d.du, d.dv, crop.ratio));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // Show what lies outside the frame while it matters: a drag or scale in progress, or cropping.
  const showOutside = Boolean(live) || Boolean(crop);
  useEffect(() => {
    onShowOutside?.(showOutside);
  }, [showOutside, onShowOutside]);
  useEffect(() => () => onShowOutside?.(false), [onShowOutside]);

  /**
   * Crop handles stay inside the visible preview: with a picture larger than
   * the preview the box's corners can be off screen, so each handle is drawn at the nearest visible
   * point on its corner or edge (a drag still moves that corner or edge). Not for a turned picture.
   */
  const handleSpots = ((): Partial<Record<CropHandle, { left: number; top: number }>> | null => {
    if (!crop || !whole || whole.rotation || view.w <= 0) return null;
    const pw = whole.w * view.k;
    const ph = whole.h * view.k;
    const L = view.left + (whole.cx - whole.w / 2) * view.k + crop.rect.x0 * pw;
    const T = view.top + (whole.cy - whole.h / 2) * view.k + crop.rect.y0 * ph;
    const R = L + (crop.rect.x1 - crop.rect.x0) * pw;
    const B = T + (crop.rect.y1 - crop.rect.y0) * ph;
    const m = 10;
    const cx = (v: number) => Math.max(m, Math.min(view.w - m, v));
    const cy = (v: number) => Math.max(m, Math.min(view.h - m, v));
    const midX = (cx(L) + cx(R)) / 2;
    const midY = (cy(T) + cy(B)) / 2;
    const at: Partial<Record<CropHandle, [number, number]>> = { nw: [cx(L), cy(T)], n: [midX, cy(T)], ne: [cx(R), cy(T)], e: [cx(R), midY], se: [cx(R), cy(B)], s: [midX, cy(B)], sw: [cx(L), cy(B)], w: [cx(L), midY] };
    const out: Partial<Record<CropHandle, { left: number; top: number }>> = {};
    for (const hd of CROP_HANDLES) {
      const p = at[hd];
      if (p) out[hd] = { left: p[0] - L, top: p[1] - T };
    }
    return out;
  })();

  // The eyedropper takes the next click; Escape cancels it.
  useEffect(() => {
    if (!pick) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      pick.onColor(null);
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [pick]);
  const onPick = (e: React.PointerEvent) => {
    if (!pick || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const stage = stageEl();
    const clip = doc.clips.find((c) => c.id === pick.clipId);
    const m = clip?.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
    pick.onColor(stage && clip && m ? sampleClipColor(stage, clip, m, doc, frame, e.clientX, e.clientY) : null);
  };
  const maskClip = mask ? doc.clips.find((c) => c.id === mask.clipId) : undefined;
  const maskMedia = maskClip?.mediaId ? doc.media.find((m) => m.id === maskClip.mediaId) : undefined;
  const maskNow = maskClip ? maskAt(maskClip, frame) : undefined;

  const sel = boxes.find((b) => b.id === selectedClipId);
  const shown = sel && live?.id === sel.id ? { ...sel, cx: sel.cx + live.dx, cy: sel.cy + live.dy, w: sel.w * live.factor, h: sel.h * live.factor } : sel;
  const px = (v: number) => v * view.k;
  return (
    <div className={`stage-editor${crop ? ' cropping' : ''}${pick ? ' picking' : ''}`} ref={layer} onPointerDown={crop ? undefined : pick ? onPick : onPointerDown} data-testid="stage-editor">
      {/* The project's frame: a 1 px edge, and a veil over everything outside it. */}
      <div className="stage-frame" data-testid="stage-frame" aria-hidden style={{ left: view.left, top: view.top, width: px(W), height: px(H) }} />
      {crop && whole && (
        <div
          className="crop-frame"
          data-testid="crop-frame"
          tabIndex={-1}
          onPointerDown={startCrop}
          style={{
            left: view.left + px(whole.cx - whole.w / 2),
            top: view.top + px(whole.cy - whole.h / 2),
            width: px(whole.w),
            height: px(whole.h),
            transform: whole.rotation ? `rotate(${whole.rotation}deg)` : undefined,
          }}
        >
          {/* Outside the box is dimmed (the dim is cut to the picture; the box's handles may stick out). */}
          <div className="crop-dim" aria-hidden>
            <div className="crop-hole" style={{ left: `${crop.rect.x0 * 100}%`, top: `${crop.rect.y0 * 100}%`, width: `${(crop.rect.x1 - crop.rect.x0) * 100}%`, height: `${(crop.rect.y1 - crop.rect.y0) * 100}%` }} />
          </div>
          <div
            className="crop-box"
            data-testid="crop-box"
            data-rect={[crop.rect.x0, crop.rect.y0, crop.rect.x1, crop.rect.y1].map((v) => v.toFixed(4)).join(',')}
            style={{ left: `${crop.rect.x0 * 100}%`, top: `${crop.rect.y0 * 100}%`, width: `${(crop.rect.x1 - crop.rect.x0) * 100}%`, height: `${(crop.rect.y1 - crop.rect.y0) * 100}%` }}
          >
            <span className="crop-third v1" aria-hidden />
            <span className="crop-third v2" aria-hidden />
            <span className="crop-third h1" aria-hidden />
            <span className="crop-third h2" aria-hidden />
            {CROP_HANDLES.map((hd) => (
              <div key={hd} className={`crop-handle ${hd}`} data-handle={hd} data-testid={`crop-handle-${hd}`} style={handleSpots?.[hd]} />
            ))}
          </div>
        </div>
      )}
      {!crop && !pick && maskClip && maskMedia && maskNow && <MaskHandles clip={maskClip} media={maskMedia} doc={doc} frame={frame} mask={maskNow} view={view} onChange={mask!.onChange} />}
      {!crop && !(maskClip && maskNow) && shown && (
        <div
          className="stage-sel"
          data-testid="stage-selection"
          data-clip-id={shown.id}
          style={{
            left: view.left + px(shown.cx - shown.w / 2),
            top: view.top + px(shown.cy - shown.h / 2),
            width: px(shown.w),
            height: px(shown.h),
            transform: shown.rotation ? `rotate(${shown.rotation}deg)` : undefined,
          }}
        >
          {!locked && (['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
            <div key={corner} className={`stage-handle ${corner}`} data-testid={`stage-handle-${corner}`} onPointerDown={(e) => startScale(e, shown)} />
          ))}
        </div>
      )}
      {guides.x.map((x) => (
        <div key={`x${x}`} className="stage-guide v" data-testid="stage-guide" style={{ left: view.left + px(x), top: view.top, height: px(H) }} />
      ))}
      {guides.y.map((y) => (
        <div key={`y${y}`} className="stage-guide h" data-testid="stage-guide" style={{ top: view.top + px(y), left: view.left, width: px(W) }} />
      ))}
    </div>
  );
});
