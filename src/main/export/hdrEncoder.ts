import { spawnTool } from '../guardedSpawn';
import type { Quality } from '../../shared/export';
import { findTool } from '../ffprobe';

/**
 * The encoder of an HDR export: HEVC Main 10. A hardware encoder when this ffmpeg has
 * one that works on this computer (asked at run time with a tiny encode, never assumed from the system
 * or the device), else libx265 in 10 bits. The colour tags are the same for all of them (HDR_TAGS).
 */
export interface HdrEncoder {
  name: string;
  hardware: boolean;
  /** Options before the inputs (a device to open). */
  global: readonly string[];
  /** Filters after the picture is 4:2:0 10-bit (the pixel format the encoder takes, an upload to the GPU). */
  filters: readonly string[];
  /** Codec options for a picture of this size and rate. */
  codec(quality: Quality, width: number, height: number, fps: number): string[];
}

/** HLG with BT.2020, as iPhones record it: what the file says about its colours (and its `hvc1` tag, which Apple players need). */
export const HDR_TAGS = ['-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv', '-tag:v', 'hvc1'];
/** The same, on the frames (so no filter converts them and every encoder writes them into the stream). */
export const HDR_FRAME_TAGS = 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv';

/** Bits per pixel and frame for the hardware encoders (they take a bit rate; 1080x1920 at 30 fps, High: about 10 Mbit/s, as phones record). */
const BITS_PER_PIXEL: Record<Quality, number> = { high: 0.16, medium: 0.09, small: 0.05 };
/** libx265's quality scale (about the same picture as libx264's 18, 23 and 28 in an SDR export). */
const X265_CRF: Record<Quality, number> = { high: 20, medium: 24, small: 28 };

export function hdrBitrate(quality: Quality, width: number, height: number, fps: number): number {
  return Math.max(300_000, Math.round(width * height * fps * BITS_PER_PIXEL[quality]));
}

const rate = (q: Quality, w: number, h: number, fps: number) => {
  const b = hdrBitrate(q, w, h, fps);
  return ['-b:v', String(b), '-maxrate', String(Math.round(b * 1.5)), '-bufsize', String(b * 2)];
};

export const SOFTWARE_HDR_ENCODER: HdrEncoder = {
  name: 'libx265',
  hardware: false,
  global: [],
  filters: ['format=yuv420p10le'],
  codec: (q) => ['-c:v', 'libx265', '-preset', 'medium', '-crf', String(X265_CRF[q]), '-profile:v', 'main10', '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:range=limited'],
};

const HARDWARE: Record<string, HdrEncoder> = {
  hevc_videotoolbox: {
    name: 'hevc_videotoolbox',
    hardware: true,
    global: [],
    filters: ['format=p010le'],
    codec: (q, w, h, fps) => ['-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', ...rate(q, w, h, fps)],
  },
  hevc_nvenc: {
    name: 'hevc_nvenc',
    hardware: true,
    global: [],
    filters: ['format=p010le'],
    codec: (q, w, h, fps) => ['-c:v', 'hevc_nvenc', '-profile:v', 'main10', '-preset', 'p5', '-rc', 'vbr', ...rate(q, w, h, fps)],
  },
  // AMD on Windows (from the encoder's documentation: no such card was at hand; the trial decides on each computer).
  hevc_amf: {
    name: 'hevc_amf',
    hardware: true,
    global: [],
    filters: ['format=p010le'],
    codec: (q, w, h, fps) => ['-c:v', 'hevc_amf', '-profile:v', 'main10', '-usage', 'transcoding', '-quality', 'quality', '-rc', 'vbr_peak', ...rate(q, w, h, fps)],
  },
  hevc_qsv: {
    name: 'hevc_qsv',
    hardware: true,
    global: [],
    filters: ['format=p010le'],
    codec: (q, w, h, fps) => ['-c:v', 'hevc_qsv', '-profile:v', 'main10', ...rate(q, w, h, fps)],
  },
  hevc_vaapi: {
    name: 'hevc_vaapi',
    hardware: true,
    global: ['-vaapi_device', '/dev/dri/renderD128'],
    filters: ['format=p010le', 'hwupload'],
    codec: (q, w, h, fps) => ['-c:v', 'hevc_vaapi', '-profile:v', 'main10', ...rate(q, w, h, fps)],
  },
};

/** Hardware encoders worth trying on a system, best first (each is still tried before it is used). */
export function hardwareCandidates(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'darwin') return ['hevc_videotoolbox'];
  if (platform === 'win32') return ['hevc_nvenc', 'hevc_amf', 'hevc_qsv'];
  return ['hevc_nvenc', 'hevc_qsv', 'hevc_vaapi'];
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return Promise.resolve({ ok: false, out: '' });
  return new Promise((resolve) => {
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.on('error', () => resolve({ ok: false, out }));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out });
    });
  });
}

/** The arguments of the trial: a third of a second of grey, 10-bit, through the encoder exactly as the export uses it. */
export function trialArgs(e: HdrEncoder): string[] {
  return ['-v', 'error', '-nostdin', ...e.global, '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:r=30:d=0.34', '-vf', ['format=yuv420p10le', HDR_FRAME_TAGS, ...e.filters].join(','), ...e.codec('small', 320, 240, 30), ...HDR_TAGS, '-f', 'null', '-'];
}

let picked: Promise<HdrEncoder> | null = null;
/**
 * The HDR encoder for this computer: the first hardware encoder that this ffmpeg lists and that
 * really encodes ten-bit HEVC here, else libx265. Asked once per run of the app.
 */
export function pickHdrEncoder(): Promise<HdrEncoder> {
  picked ??= (async () => {
    const listed = (await runFfmpeg(['-hide_banner', '-encoders'], 10_000)).out;
    for (const name of hardwareCandidates()) {
      if (!new RegExp(`\\s${name}\\s`).test(listed)) continue;
      if ((await runFfmpeg(trialArgs(HARDWARE[name]), 20_000)).ok) return HARDWARE[name];
    }
    return SOFTWARE_HDR_ENCODER;
  })();
  return picked;
}

/** A hardware encoder by name (tests and measurements). */
export function hardwareEncoder(name: string): HdrEncoder | undefined {
  return HARDWARE[name];
}
