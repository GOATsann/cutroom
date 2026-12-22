import { spawnTool } from '../guardedSpawn';
import type { EncoderChoice, Quality } from '../../shared/export';
import { findTool } from '../ffprobe';

/**
 * The encoder of an SDR export's picture: H.264, 8-bit 4:2:0, BT.709.
 *
 * Two software encoders and, where one is proven on this computer, a hardware encoder:
 *
 * - the reference: libx264 `medium` at CRF 18 / 23 / 28. It writes the smallest file and is the
 *   picture every other choice is measured against. "Best quality (slower)" always uses it.
 * - the fast software encoder: libx264 `faster` one CRF step lower (17 / 22 / 27). On the six test
 *   clips (two real timelines, grain, a dark gradient, moving text, fast motion) it scored at or
 *   above the reference on VMAF, SSIM and PSNR at all three qualities, with files 1 to 25% larger,
 *   and it is 1.2 to 1.3 times as fast.
 * - a hardware encoder, only for the qualities where its measured picture is at least the
 *   reference's on both real timelines without the file growing past the next quality up.
 *
 * High always stays with libx264: no hardware encoder matched it on the dark gradient and on fast
 * motion at any setting tried. Which hardware encoder works is asked of this computer with a short
 * trial encode (never read from the system or the device name), once per ffmpeg.
 */
export interface SdrEncoder {
  name: string;
  hardware: boolean;
  /** Options before the inputs (a device to open). */
  global: readonly string[];
  /** Filters after the picture is BT.709 yuv420p (an upload to the GPU). */
  filters: readonly string[];
  /** Codec options, with the pixel format and the colour tags. */
  codec: readonly string[];
  /** Most encodes of this encoder that may run side by side (hardware encoders limit their sessions). */
  sessions: number;
}

const CRF: Record<Quality, number> = { high: 18, medium: 23, small: 28 };
/** What the file says about its colours (the frames say the same: plan.ts SDR_OUT). */
const SDR_TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'];
const SOFTWARE_TAIL = ['-pix_fmt', 'yuv420p', ...SDR_TAGS];

function x264(preset: 'medium' | 'faster', crf: number): SdrEncoder {
  return { name: 'libx264', hardware: false, global: [], filters: [], codec: ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf), ...SOFTWARE_TAIL], sessions: Infinity };
}

/** libx264 as every export was encoded before there was a choice: the reference picture and the smallest file. */
export function referenceSdrEncoder(quality: Quality): SdrEncoder {
  return x264('medium', CRF[quality]);
}

/** libx264 `faster`, one CRF step lower: the reference's picture or better, a little larger, clearly faster. */
export function fastSdrEncoder(quality: Quality): SdrEncoder {
  return x264('faster', CRF[quality] - 1);
}

interface HardwareSdr {
  name: string;
  global: readonly string[];
  filters: readonly string[];
  /** Options that do not change with the quality. */
  base: readonly string[];
  /** The quality options, for the qualities this encoder is used at (High is never listed). */
  levels: Partial<Record<Quality, readonly string[]>>;
  /** The frames reach the encoder on the GPU: no `-pix_fmt` is named. */
  gpuFrames?: boolean;
  sessions: number;
}

/**
 * Hardware H.264 encoders. Constant quantiser everywhere: the modes that aim at a bit rate hit a
 * ceiling on busy pictures (film grain fell to VMAF 61 to 69 with NVENC's `-rc vbr -cq`).
 *
 * h264_nvenc was measured (500 scored encodes against lossless renders): at QP 22 and 26 it is
 * above the reference's Medium and Small on both real timelines, with files 0.8 to 1.45 times the
 * size, a little under it on a dark gradient (VMAF 91.3 against 94.0) and at Medium on fast
 * motion (97.5 against 98.4).
 *
 * h264_videotoolbox was measured too and is listed with no quality: at the reference's picture its
 * files are 2.2 to 2.8 times the size (a Medium file larger than a High one), and at an equal size
 * fast motion falls to VMAF 93 against 98. A Mac encodes with libx264.
 *
 * h264_amf, h264_qsv and h264_vaapi could not be measured (no such hardware at hand). Their
 * settings come from the encoders' documentation, two quantiser steps finer than NVENC's as a
 * margin, and each still has to pass the trial on the computer that uses it.
 */
const HARDWARE: Record<string, HardwareSdr> = {
  h264_nvenc: {
    name: 'h264_nvenc',
    global: [],
    filters: [],
    base: ['-preset', 'p5', '-tune', 'hq', '-profile:v', 'high', '-rc', 'constqp'],
    levels: { medium: ['-qp', '22'], small: ['-qp', '26'] },
    // Consumer cards allowed three sessions for years (later five, then eight).
    sessions: 3,
  },
  h264_amf: {
    name: 'h264_amf',
    global: [],
    filters: [],
    base: ['-usage', 'transcoding', '-quality', 'quality', '-profile:v', 'high', '-rc', 'cqp'],
    levels: { medium: ['-qp_i', '20', '-qp_p', '20', '-qp_b', '20'], small: ['-qp_i', '24', '-qp_p', '24', '-qp_b', '24'] },
    sessions: 2,
  },
  h264_qsv: {
    name: 'h264_qsv',
    global: [],
    filters: [],
    base: ['-preset', 'medium', '-profile:v', 'high', '-look_ahead', '0'],
    levels: { medium: ['-global_quality', '20'], small: ['-global_quality', '24'] },
    sessions: 2,
  },
  h264_vaapi: {
    name: 'h264_vaapi',
    global: ['-vaapi_device', '/dev/dri/renderD128'],
    filters: ['format=nv12', 'hwupload'],
    base: ['-profile:v', 'high', '-rc_mode', 'CQP'],
    levels: { medium: ['-qp', '20'], small: ['-qp', '24'] },
    gpuFrames: true,
    sessions: 2,
  },
  h264_videotoolbox: {
    name: 'h264_videotoolbox',
    global: [],
    filters: [],
    base: ['-profile:v', 'high'],
    levels: {},
    sessions: 2,
  },
};

/** Hardware encoders worth trying on a system, best first (each is still tried before it is used). */
export function sdrHardwareCandidates(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'darwin') return ['h264_videotoolbox'];
  if (platform === 'win32') return ['h264_nvenc', 'h264_amf', 'h264_qsv'];
  return ['h264_nvenc', 'h264_qsv', 'h264_vaapi'];
}

/** The qualities a hardware encoder is used at (none: it is never tried). */
export function sdrHardwareLevels(name: string): Quality[] {
  return Object.keys(HARDWARE[name]?.levels ?? {}) as Quality[];
}

/** A hardware encoder at a quality, or null when it is not used there. */
export function hardwareSdrEncoder(name: string, quality: Quality): SdrEncoder | null {
  const h = HARDWARE[name];
  const level = h?.levels[quality];
  if (!h || !level) return null;
  return { name: h.name, hardware: true, global: h.global, filters: h.filters, codec: ['-c:v', h.name, ...h.base, ...level, ...(h.gpuFrames ? [] : ['-pix_fmt', 'yuv420p']), ...SDR_TAGS], sessions: h.sessions };
}

/** What the trial found on this computer: the hardware encoder that works here, by name, or none. */
export interface SdrPick {
  hardware: string | null;
}

/** An export's encoders for one quality: the one to use, and the software one a failed hardware piece is redone with. */
export interface SdrEncoders {
  first: SdrEncoder;
  fallback: SdrEncoder | null;
}

/**
 * The rule. "Best quality (slower)": the reference. Automatic: the hardware encoder found here
 * when it is used at this quality, with the fast software encoder behind it; else the fast
 * software encoder alone.
 */
export function sdrEncodersFor(pick: SdrPick, quality: Quality, choice: EncoderChoice): SdrEncoders {
  if (choice === 'quality') return { first: referenceSdrEncoder(quality), fallback: null };
  const hw = pick.hardware ? hardwareSdrEncoder(pick.hardware, quality) : null;
  return hw ? { first: hw, fallback: fastSdrEncoder(quality) } : { first: fastSdrEncoder(quality), fallback: null };
}

/** The end of an SDR export's graph, as the trial runs it (plan.ts SDR_OUT says the same on real frames). */
const TRIAL_OUT = ['format=yuv420p', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv'];

/** The arguments of the trial: a third of a second of grey through the encoder exactly as the export uses it. */
export function sdrTrialArgs(e: SdrEncoder): string[] {
  return ['-v', 'error', '-nostdin', ...e.global, '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:r=30:d=0.34', '-vf', [...TRIAL_OUT, ...e.filters].join(','), ...e.codec, '-f', 'null', '-'];
}

function runFfmpeg(ffmpeg: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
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

export interface PickOptions {
  platform?: NodeJS.Platform;
  /** Runs one ffmpeg call (tests give their own). */
  run?: (args: string[], timeoutMs: number) => Promise<{ ok: boolean; out: string }>;
}

/**
 * The first hardware encoder of this system's candidates that this ffmpeg lists, that is used at
 * some quality, and that really encodes here. Every quality it is used at is tried: an encoder
 * that takes one setting and refuses another is not used at all.
 */
export async function trySdrHardware(o: PickOptions & { run: NonNullable<PickOptions['run']> }): Promise<SdrPick> {
  const candidates = sdrHardwareCandidates(o.platform).filter((name) => sdrHardwareLevels(name).length > 0);
  if (!candidates.length) return { hardware: null };
  const listed = (await o.run(['-hide_banner', '-encoders'], 10_000)).out;
  for (const name of candidates) {
    if (!new RegExp(`\\s${name}\\s`).test(listed)) continue;
    let ok = true;
    for (const q of sdrHardwareLevels(name)) {
      if (!(await o.run(sdrTrialArgs(hardwareSdrEncoder(name, q)!), 20_000)).ok) {
        ok = false;
        break;
      }
    }
    if (ok) return { hardware: name };
  }
  return { hardware: null };
}

const picked = new Map<string, Promise<SdrPick>>();
/** Asked once per ffmpeg and run of the app (a worker asks once per job). No ffmpeg: no hardware encoder. */
export function pickSdrEncoder(ffmpeg: string | null = findTool('ffmpeg')): Promise<SdrPick> {
  if (!ffmpeg) return Promise.resolve({ hardware: null });
  let job = picked.get(ffmpeg);
  if (!job) {
    job = trySdrHardware({ run: (args, timeoutMs) => runFfmpeg(ffmpeg, args, timeoutMs) });
    picked.set(ffmpeg, job);
  }
  return job;
}

/** The canonical codec options of a segment (the reference encoder's), as plan.ts writes them without an encoder. */
const CANON = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '', ...SOFTWARE_TAIL];

/**
 * A segment's canonical arguments and graph, rewritten for another encoder. A render machine gets
 * every segment in the canonical form (it has its own hardware, not this computer's) and uses
 * this to encode with what works there. Null when the arguments are not a canonical SDR segment.
 */
export function withSdrEncoder(args: readonly string[], graph: string, e: SdrEncoder): { args: string[]; graph: string } | null {
  const at = args.indexOf('libx264') - 1;
  if (at < 0 || CANON.some((v, i) => v !== '' && args[at + i] !== v)) return null;
  const out = [...args.slice(0, at), ...e.codec, ...args.slice(at + CANON.length)];
  if (e.global.length) {
    // After the options that open the run (plan.ts starts every segment with them), before the inputs.
    const stats = out.indexOf('-stats_period');
    out.splice(stats < 0 ? 0 : stats + 2, 0, ...e.global);
  }
  if (!e.filters.length) return { args: out, graph };
  const end = graph.lastIndexOf('[vout]');
  if (end < 0) return null;
  return { args: out, graph: `${graph.slice(0, end)},${e.filters.join(',')}${graph.slice(end)}` };
}
