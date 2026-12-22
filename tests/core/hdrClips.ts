import { spawnSync } from 'node:child_process';
import { linearToPq, sceneToHlg, type HdrTransfer } from '../../src/core/hdr';

/**
 * Synthetic HDR footage for tests, made the way a phone records it: HEVC, BT.2020, HLG or PQ,
 * tagged correctly. The signal is computed here from light values (not by ffmpeg's colour
 * conversions), so the test footage does not depend on the ffmpeg build.
 *
 * Each frame: fully saturated hues across (wider than BT.709, so the gamut step is tested), bright at
 * the top (HLG peak, 1000 nits for PQ) and dark at the bottom, a neutral grey ramp in the bottom
 * quarter, and a skin-like patch. The hues drift a little each frame, so frames differ, and the
 * picture is smooth, so a sub-pixel offset between a screenshot and a frame never matters.
 */
export function hdrFrameRgb48(w: number, h: number, n: number, transfer: HdrTransfer): Buffer {
  const out = Buffer.alloc(w * h * 6);
  const hue = (t: number): [number, number, number] => {
    const k = (o: number) => Math.max(0, Math.min(1, Math.abs(((t * 6 + o) % 6) - 3) - 1));
    return [k(0), k(4), k(2)];
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let light: [number, number, number];
      if (y >= h * 0.75) {
        // Neutral ramp: 0 to the brightest.
        const v = x / (w - 1);
        light = [v, v, v];
      } else if (x > w * 0.42 && x < w * 0.58 && y > h * 0.3 && y < h * 0.55) {
        // A skin-like patch at about reference white's brightness.
        light = [0.26, 0.18, 0.13];
      } else {
        const level = 0.02 + 0.98 * (1 - y / (h * 0.75)) ** 2;
        const c = hue((x / w + n / 120) % 1);
        // Never fully black in a channel (a little white mixed in), as real scenes are.
        light = [level * (0.08 + 0.92 * c[0]), level * (0.08 + 0.92 * c[1]), level * (0.08 + 0.92 * c[2])];
      }
      // HLG: light is scene light (1 = the brightest). PQ: light is a share of 1000 nits.
      const enc = (v: number) => (transfer === 'hlg' ? sceneToHlg(v) : linearToPq(v * 10));
      const i = (y * w + x) * 6;
      out.writeUInt16LE(Math.round(Math.min(1, enc(light[0])) * 65535), i);
      out.writeUInt16LE(Math.round(Math.min(1, enc(light[1])) * 65535), i + 2);
      out.writeUInt16LE(Math.round(Math.min(1, enc(light[2])) * 65535), i + 4);
    }
  }
  return out;
}

export interface HdrClipOptions {
  transfer: HdrTransfer;
  /** 10-bit (HEVC Main 10, as most phones record) or 8-bit (HEVC Main, as some cameras and apps write). */
  bits?: 8 | 10;
  width?: number;
  height?: number;
  frames?: number;
  /** Frame rate (at 120, a fine time base, as some phone and camera files have: a 120 fps tag). */
  fps?: number;
  /** Add a 440 Hz tone (AAC). */
  sound?: boolean;
}

/** Write an HDR test clip (.mov). Throws with ffmpeg's message if it fails. */
export function makeHdrClip(file: string, o: HdrClipOptions): void {
  const w = o.width ?? 480;
  const h = o.height ?? 270;
  const frames = o.frames ?? 60;
  const fps = o.fps ?? 30;
  const bits = o.bits ?? 10;
  const raw = Buffer.concat(Array.from({ length: frames }, (_, n) => hdrFrameRgb48(w, h, n, o.transfer)));
  const trc = o.transfer === 'hlg' ? 'arib-std-b67' : 'smpte2084';
  const x265 = [`log-level=error`, `colorprim=bt2020`, `transfer=${trc}`, `colormatrix=bt2020nc`, ...(o.transfer === 'pq' ? ['max-cll=1000,400', 'master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)'] : [])];
  const args = [
    '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0',
    ...(o.sound ? ['-f', 'lavfi', '-i', `sine=f=440:r=48000:d=${frames / fps}`] : []),
    '-vf', `scale=out_color_matrix=bt2020:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int,format=${bits === 10 ? 'yuv420p10le' : 'yuv420p'}`,
    '-c:v', 'libx265', '-crf', '8', '-preset', 'fast', '-x265-params', x265.join(':'),
    '-color_primaries', 'bt2020', '-color_trc', trc, '-colorspace', 'bt2020nc', '-color_range', 'tv',
    '-tag:v', 'hvc1',
    ...(fps === 120 ? ['-video_track_timescale', '19200'] : []),
    ...(o.sound ? ['-c:a', 'aac', '-b:a', '96k', '-shortest'] : []),
    file,
  ];
  const r = spawnSync('ffmpeg', args, { input: raw, timeout: 180_000, maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`ffmpeg could not make ${file}: ${String(r.stderr)}`);
}
