/**
 * How the export reads a video file's YUV values as RGB: the way the preview shows the file
 * (the export must look like the preview).
 *
 * - A file tagged with its colour matrix is read with that matrix, and with its tagged range.
 * - An untagged file is read the way Chromium, and so the preview, reads it on this system
 *   (`untaggedMatrix`): BT.709 whatever its size on macOS; on Linux BT.601 under 720 lines and
 *   BT.709 from there (measured). Limited ("tv") range, unless
 *   its pixel format is a full-range JPEG one (yuvj...). (Earlier versions read untagged SD
 *   as BT.601 everywhere, the convention of older players, and the preview was corrected to match;
 *   that correction is gone.)
 *
 * The export passes the result to ffmpeg explicitly (scale's in_color_matrix and in_range: never
 * swscale's own default, which is BT.601 for everything).
 */

/** A matrix name ffmpeg's scale filter takes for `in_color_matrix`. */
export type ScaleMatrix = 'bt709' | 'bt601' | 'bt2020' | 'fcc' | 'smpte240m';

export interface ColorReading {
  matrix: ScaleMatrix;
  range: 'tv' | 'pc';
  /** True when the file says nothing and the convention decided. */
  untagged: boolean;
}

/** ffprobe's color_space tag to a scale matrix (null: untagged, or a matrix scale does not name). */
export function taggedMatrix(tag: string | undefined | null): ScaleMatrix | null {
  switch ((tag ?? '').toLowerCase()) {
    case 'bt709':
      return 'bt709';
    case 'smpte170m':
    case 'bt470bg':
    case 'bt601':
      return 'bt601';
    case 'bt2020nc':
    case 'bt2020c':
    case 'bt2020':
      return 'bt2020';
    case 'fcc':
      return 'fcc';
    case 'smpte240m':
      return 'smpte240m';
    default:
      return null;
  }
}

/**
 * The matrix the preview shows an untagged file with: Chromium's choice, which differs by system.
 * - macOS: BT.709, whatever the size (measured: 480p and 1080p bars; its hardware decoder's frames).
 * - Linux: Chromium's own rule for a file that says nothing, "SD is usually Rec.601, HD is usually
 *   Rec.709": BT.601 under 720 lines, BT.709 from there. Measured on Ubuntu 24.04:
 *   untagged 480p bars made with BT.601 show exactly as made (191,191,0 for
 *   yellow), 1080p bars made with BT.709 too. With BT.709 for both, as on a Mac, the export's SD
 *   colours were up to 30 of 255 from the preview's.
 * - Windows: not measured; BT.709 as before, until it is.
 * `height` is the file's own (coded) height; without it, BT.709.
 */
export function untaggedMatrix(height: number | null | undefined, platform: string): ScaleMatrix {
  return platform === 'linux' && typeof height === 'number' && height > 0 && height < 720 ? 'bt601' : 'bt709';
}

/** How a file with these probe values is read (its tags; without them, as the preview shows it on `platform`). */
export function colorReading(p: { matrix?: string | null; range?: string | null; pixFmt?: string | null; height?: number | null }, platform: string = process.platform): ColorReading {
  const tagged = taggedMatrix(p.matrix);
  const rangeTag = (p.range ?? '').toLowerCase();
  const range: 'tv' | 'pc' = rangeTag === 'pc' || rangeTag === 'jpeg' || rangeTag === 'full' ? 'pc' : rangeTag === 'tv' || rangeTag === 'mpeg' || rangeTag === 'limited' ? 'tv' : /^yuvj/.test(p.pixFmt ?? '') ? 'pc' : 'tv';
  return { matrix: tagged ?? untaggedMatrix(p.height, platform), range, untagged: !tagged };
}
