import type { Clip, MediaItem, ProjectSettings } from './types';

/**
 * Where a video clip's picture goes in the project frame. The preview and the
 * export both use this, so they place, crop and rotate pictures identically.
 */

export interface ClipTransform {
  /** Offset of the picture's centre from the frame centre, in project pixels. */
  x: number;
  y: number;
  /** Size relative to fit or fill (1 = exactly fitting or filling). */
  scale: number;
  /** Clockwise, in degrees. */
  rotation: number;
}

/** Share of the picture cut away at each side (0 to 0.9; opposite sides leave at least 5%). */
export interface ClipCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** What shows behind a clip that does not cover the frame. */
export interface ClipBackground {
  kind: 'none' | 'blur' | 'color';
  /** For "color": #rrggbb. */
  color?: string;
}

export const DEFAULT_TRANSFORM: ClipTransform = { x: 0, y: 0, scale: 1, rotation: 0 };
export const NO_CROP: ClipCrop = { left: 0, top: 0, right: 0, bottom: 0 };
export const TRANSFORM_LIMITS = { scale: [0.05, 10], rotation: [-360, 360], offset: 32768, crop: 0.9, opacity: [0, 1] } as const;
/** Blurred background: blur radius as a share of the frame height, and how dark it is (0 black to 1 as is). */
export const BLUR_FILL = { radius: 0.06, brightness: 0.55 } as const;

export interface Placement {
  /** Source crop in media pixels. */
  crop: { x: number; y: number; w: number; h: number };
  /** Drawn size of the cropped picture and its centre, in project pixels. */
  w: number;
  h: number;
  cx: number;
  cy: number;
  rotation: number;
  opacity: number;
  /** True when the picture leaves part of the frame uncovered (the background fill shows there). */
  leavesGaps: boolean;
  background: ClipBackground;
  /** The background picture (blur fill): the cropped picture scaled to fill the frame, centred. */
  fill: { w: number; h: number };
}

/** The picture placement for a video clip (media display size from the probe). */
export function clipPlacement(clip: Pick<Clip, 'transform' | 'crop' | 'fit' | 'opacity' | 'background'>, media: Pick<MediaItem, 'probe'> & Partial<Pick<MediaItem, 'kind'>>, settings: Pick<ProjectSettings, 'width' | 'height'>): Placement {
  const mw = media.probe.width ?? settings.width;
  const mh = media.probe.height ?? settings.height;
  const c = clip.crop ?? NO_CROP;
  const t = clip.transform ?? DEFAULT_TRANSFORM;
  const crop = { x: mw * c.left, y: mh * c.top, w: mw * (1 - c.left - c.right), h: mh * (1 - c.top - c.bottom) };
  const W = settings.width;
  const H = settings.height;
  const fitScale = Math.min(W / crop.w, H / crop.h);
  const fillScale = Math.max(W / crop.w, H / crop.h);
  // Images (stickers, logos) default to their own pixel size, shrunk to fit when larger;
  // video fits the frame. Fill always fills.
  const fit = media.kind === 'image' && clip.fit === undefined ? Math.min(1, fitScale) : fitScale;
  const base = (clip.fit ?? 'fit') === 'fill' ? fillScale : fit;
  const w = crop.w * base * t.scale;
  const h = crop.h * base * t.scale;
  const cx = W / 2 + t.x;
  const cy = H / 2 + t.y;
  // Quarter turns swap width and height; any other angle leaves the corners uncovered.
  const quarter = ((Math.round(t.rotation / 90) % 4) + 4) % 4;
  const square = Math.abs(t.rotation - Math.round(t.rotation / 90) * 90) < 1e-9;
  const [bw, bh] = quarter % 2 === 1 ? [h, w] : [w, h];
  const covers = square && cx - bw / 2 <= 0.5 && cy - bh / 2 <= 0.5 && cx + bw / 2 >= W - 0.5 && cy + bh / 2 >= H - 0.5;
  const opacity = clip.opacity ?? 1;
  return {
    crop,
    w,
    h,
    cx,
    cy,
    rotation: t.rotation,
    opacity,
    leavesGaps: !covers || opacity < 1,
    background: clip.background ?? { kind: 'none' },
    fill: { w: crop.w * fillScale, h: crop.h * fillScale },
  };
}
