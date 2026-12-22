/**
 * The export's frame size: an Aspect ratio (the frame's shape) at a Resolution (its short side, as
 * CapCut and Instagram Edits count it: HD is 1080 pixels on the short side, so 9:16 in HD is 1080x1920;
 * 2K is 1440, 4K is 2160). Both default to the project's own: Project at Project is the project's size.
 *
 * Before these two choices the Export dialog had one Size choice ("source", "9:16", "16:9", "1:1").
 * Saved settings with it still load: "source" is Ratio Project at Resolution Project, any other is
 * that ratio at 1080p (the frame it always exported: 1080x1920, 1920x1080, 1080x1080).
 */

/** In the order the Export dialog shows them (Instagram Edits' order, after Project). */
export const EXPORT_RATIOS = ['project', '9:16', '3:4', '4:5', '1:1', '16:9'] as const;
export type ExportRatio = (typeof EXPORT_RATIOS)[number];

/** Project, HD (1080p), 2K (1440p), 4K (2160p). */
export const EXPORT_RESOLUTIONS = ['project', '1080p', '1440p', '2160p'] as const;
export type ExportResolution = (typeof EXPORT_RESOLUTIONS)[number];

/** The single Size choice saved before Ratio and Resolution (still read, never written). */
export const OLD_EXPORT_SIZES = ['source', '9:16', '16:9', '1:1'] as const;
export type OldExportSize = (typeof OLD_EXPORT_SIZES)[number];

/** The longest side an export may have (the project's own limit, LIMITS.maxProjectSize). */
export const MAX_EXPORT_SIDE = 8192;

/** The short side of each fixed resolution, in pixels. */
export const RESOLUTION_SHORT_SIDE: Record<Exclude<ExportResolution, 'project'>, number> = { '1080p': 1080, '1440p': 1440, '2160p': 2160 };

/** The ratio and resolution an old Size choice stands for. */
export function fromOldSize(size: OldExportSize): { ratio: ExportRatio; resolution: ExportResolution } {
  return size === 'source' ? { ratio: 'project', resolution: 'project' } : { ratio: size, resolution: '1080p' };
}

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** The short side a resolution stands for in a project of W x H (Project: the project's own short side, even). */
export function resolutionShortSide(resolution: ExportResolution, W: number, H: number): number {
  return resolution === 'project' ? even(Math.min(W, H)) : RESOLUTION_SHORT_SIDE[resolution];
}

/**
 * The exported frame for a ratio at a resolution in a project of W x H: the ratio's shape (Project:
 * the project's) with the resolution's short side, in even numbers (as H.264 and HEVC need). Ratio
 * Project at Resolution Project is the project's own size. A frame longer than MAX_EXPORT_SIDE (a very
 * long project shape at a high resolution) is scaled down to it, keeping its shape.
 */
export function exportFrameSize(ratio: ExportRatio, resolution: ExportResolution, W: number, H: number): { w: number; h: number } {
  if (ratio === 'project' && resolution === 'project') return capped(even(W), even(H));
  const [rw, rh] = ratio === 'project' ? [W, H] : (ratio.split(':').map(Number) as [number, number]);
  const s = resolutionShortSide(resolution, W, H);
  if (rw === rh) return capped(s, s);
  return rw < rh ? capped(s, even((s * rh) / rw)) : capped(even((s * rw) / rh), s);
}

function capped(w: number, h: number): { w: number; h: number } {
  const long = Math.max(w, h);
  if (long <= MAX_EXPORT_SIDE) return { w, h };
  const k = MAX_EXPORT_SIDE / long;
  return { w: Math.min(MAX_EXPORT_SIDE, even(w * k)), h: Math.min(MAX_EXPORT_SIDE, even(h * k)) };
}

/** A short side's name, as Instagram Edits says it: "HD" (1080), "2K" (1440), "4K" (2160), else "720p". */
export function shortSideName(px: number): string {
  return px === 1080 ? 'HD' : px === 1440 ? '2K' : px === 2160 ? '4K' : `${px}p`;
}
