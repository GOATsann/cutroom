import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { hdrFromStream, type HdrStream } from '../core/hdr';
import type { MediaKind, ProbeInfo } from '../core/types';
import type { ProbeResult } from '../shared/api';
import { localMacBuildDir, toolsIn, type BundledTools } from './ffmpegBundle';

/** Demuxers ffprobe may use: the media types Cutroom imports, nothing else (no playlists, images or URLs). */
export const FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,aac,wav,ogg,flac,image2,png_pipe,jpeg_pipe,webp_pipe,gif';

/** Codecs of still images (PNG, JPEG, WebP, GIF). */
const IMAGE_CODECS = ['png', 'mjpeg', 'webp', 'gif'];
/** A still has no length; it gets a day, and the timeline gives each image clip its own length. */
export const IMAGE_DURATION_SEC = 24 * 3600;

let toolOverrideAllowed = false;

/** CUTROOM_FFPROBE / CUTROOM_FFMPEG are honoured only when running unpackaged (development and tests). */
export function allowToolOverride(allowed: boolean): void {
  toolOverrideAllowed = allowed;
}

export function toolOverrideIsAllowed(): boolean {
  return toolOverrideAllowed;
}

let ownTools: BundledTools | null = null;
const toolListeners = new Set<() => void>();

/**
 * Cutroom's own ffmpeg and ffprobe (ffmpegBundle.ts), once they are installed: used from then on
 * instead of the system's. Null goes back to looking them up.
 */
export function setOwnTools(tools: BundledTools | null): void {
  ownTools = tools;
  for (const l of toolListeners) l();
}

/** Called when the tools change (what was asked of the old ffmpeg is asked again). */
export function onToolsChanged(listener: () => void): void {
  toolListeners.add(listener);
}

/**
 * Find ffmpeg or ffprobe: Cutroom's own first (the installed download, a release's bundled copy,
 * or on macOS the local build in ~/.cutroom/ffmpeg), then the system's on PATH. Apps started from
 * the macOS Dock get a short PATH, so the usual Homebrew and system folders are checked too.
 * Relative PATH entries are ignored, so a tool is never picked up from the current folder.
 */
export function findTool(name: 'ffprobe' | 'ffmpeg', env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env[`CUTROOM_${name.toUpperCase()}`];
  if (toolOverrideAllowed && override && isAbsolute(override) && existsSync(override)) return override;
  if (ownTools && existsSync(ownTools[name])) return ownTools[name];
  if (process.platform === 'darwin') {
    const local = toolsIn(localMacBuildDir());
    if (local) return local[name];
  }
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const dirs = (env.PATH ?? '').split(delimiter).filter((d) => d && isAbsolute(d));
  if (process.platform !== 'win32') dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  for (const dir of dirs) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** At most this many ffprobe runs at a time (imports of many files, HDR checks, sound streams). */
export const PROBE_SLOTS = 4;
let probing = 0;
const probeWaiting: (() => void)[] = [];
/** Run one ffprobe job in a slot (many files at once never start dozens of ffprobes). */
export async function probeSlot<T>(job: () => Promise<T>): Promise<T> {
  if (probing >= PROBE_SLOTS) await new Promise<void>((r) => probeWaiting.push(r));
  probing += 1;
  try {
    return await job();
  } finally {
    probing -= 1;
    probeWaiting.shift()?.();
  }
}

function parseRate(rate: string | undefined): number | undefined {
  if (!rate) return undefined;
  const [n, d] = rate.split('/').map(Number);
  if (!n || !d) return undefined;
  const v = n / d;
  return Number.isFinite(v) && v > 0 && v <= 1000 ? v : undefined;
}

const STANDARD_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 240];

function nearestStandard(v: number, tolerance: number): number | undefined {
  let best: number | undefined;
  for (const s of STANDARD_RATES) {
    if (Math.abs(v - s) / s <= tolerance && (best === undefined || Math.abs(v - s) < Math.abs(v - best))) best = s;
  }
  return best;
}

/**
 * Pick a usable frame rate. Phone clips are often variable frame rate, so
 * their average can be odd (29.43). Snap to the nearest standard rate when the
 * average is close to one; otherwise trust the stream's base rate.
 */
export function pickFps(avg: string | undefined, base: string | undefined): number | undefined {
  const a = parseRate(avg);
  const r = parseRate(base);
  if (a !== undefined) {
    const snapped = nearestStandard(a, 0.025);
    if (snapped !== undefined) return snapped;
  }
  if (r !== undefined && r <= 240) return nearestStandard(r, 0.001) ?? Math.round(r * 1000) / 1000;
  if (a !== undefined && a <= 240) return Math.round(a * 1000) / 1000;
  return undefined;
}

/** The audio codecs in `ffmpeg -codecs` that have a decoder (a line reads " DEA.L. aac   AAC (...)"). */
export function parseAudioDecoders(codecs: string): Set<string> {
  const out = new Set<string>();
  for (const line of codecs.split('\n')) {
    const m = /^\s*D[E.]A[I.][L.][S.]\s+(\S+)/.exec(line);
    if (m) out.add(m[1]);
  }
  return out;
}

const decodersAsked = new Map<string, Promise<ReadonlySet<string> | null>>();
onToolsChanged(() => decodersAsked.clear());

/**
 * The audio codecs this ffmpeg can decode, asked once per ffmpeg; null when it does not say. Only an
 * answer is kept: a run that failed or timed out (a busy computer) is asked again next time.
 */
export function audioDecoders(ffmpeg: string | null = findTool('ffmpeg')): Promise<ReadonlySet<string> | null> {
  if (!ffmpeg) return Promise.resolve(null);
  let known = decodersAsked.get(ffmpeg);
  if (!known) {
    known = new Promise((resolve) => {
      execFile(ffmpeg, ['-hide_banner', '-v', 'error', '-codecs'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        const found = err ? null : parseAudioDecoders(stdout);
        resolve(found?.size ? found : null);
      });
    });
    decodersAsked.set(ffmpeg, known);
    const mine = known;
    void mine.then((found) => {
      if (!found && decodersAsked.get(ffmpeg) === mine) decodersAsked.delete(ffmpeg);
    });
  }
  return known;
}

/**
 * The sound stream to read, counted among a file's audio streams: the first one with a decoder
 * (soundStream.ts says why). 0 (the first) when every stream can be decoded, when none can (ffmpeg
 * then names the codec in its error), and when the decoders are not known.
 */
export function pickSoundStream(streams: readonly { codec_name?: string }[], decoders: ReadonlySet<string> | null): number {
  if (!decoders) return 0;
  const first = streams.findIndex((s) => s.codec_name !== undefined && decoders.has(s.codec_name));
  return Math.max(0, first);
}

interface FfprobeStream extends HdrStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  disposition?: { attached_pic?: number };
  tags?: { rotate?: string };
  side_data_list?: { side_data_type?: string; rotation?: number; dv_profile?: number; dv_bl_signal_compatibility_id?: number; max_luminance?: string; max_content?: number }[];
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; size?: string; format_name?: string };
}

/** Display rotation in degrees (0, 90, 180 or 270) from the display matrix or the older rotate tag. */
export function streamRotation(s: FfprobeStream | undefined): number {
  if (!s) return 0;
  const fromMatrix = s.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation;
  const raw = fromMatrix ?? (s.tags?.rotate !== undefined ? Number(s.tags.rotate) : 0);
  if (!Number.isFinite(raw)) return 0;
  return (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
}

/**
 * `decoders`: the audio codecs ffmpeg can decode (audioDecoders), so the audio codec reported is the
 * one of the stream Cutroom reads (pickSoundStream), not always the file's first.
 */
export function parseProbe(json: FfprobeOutput, decoders: ReadonlySet<string> | null = null): { kind: MediaKind; probe: ProbeInfo } | null {
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const sounds = streams.filter((s) => s.codec_type === 'audio');
  const audio = sounds[pickSoundStream(sounds, decoders)];
  if (!video && !audio) return null;
  const durationSec = Number(json.format?.duration ?? video?.duration ?? audio?.duration ?? 0);
  const rotation = streamRotation(video);
  // Width and height are what you see: a phone clip stored 1920x1080 with a
  // 90-degree rotation is 1080x1920.
  const sideways = rotation === 90 || rotation === 270;
  const probe: ProbeInfo = {
    durationSec,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    width: sideways ? video?.height : video?.width,
    height: sideways ? video?.width : video?.height,
    fps: video ? pickFps(video.avg_frame_rate, video.r_frame_rate) : undefined,
    videoCodec: video?.codec_name,
    audioCodec: audio?.codec_name,
    sizeBytes: json.format?.size ? Number(json.format.size) : undefined,
  };
  if (rotation) probe.rotation = rotation;
  // HDR: PQ (HDR10, Dolby Vision 8.1) or HLG (phones; Dolby Vision 8.4 is an HLG picture), also an untagged Dolby Vision file.
  if (hdrFromStream(video)) probe.hdr = true;
  // A still image: an image codec and an image format (not a video that happens to use mjpeg).
  const format = json.format?.format_name ?? '';
  if (video && !audio && IMAGE_CODECS.includes(video.codec_name ?? '') && /image2|_pipe|gif/.test(format)) {
    return { kind: 'image', probe: { ...probe, durationSec: IMAGE_DURATION_SEC, fps: undefined } };
  }
  return { kind: video ? 'video' : 'audio', probe };
}

/** Arguments for ffprobe: local media files only, and the path can never be read as an option or a URL. */
export function ffprobeArgs(absPath: string): string[] {
  if (!isAbsolute(absPath)) throw new Error('ffprobe needs an absolute path.');
  return [
    '-v', 'error',
    '-protocol_whitelist', 'file',
    '-format_whitelist', FORMAT_WHITELIST,
    // A still image is read as the named file only, never as a pattern ("%d" in a name must not read sibling files).
    '-pattern_type', 'none',
    '-print_format', 'json',
    '-show_format', '-show_streams',
    `file:${absPath}`,
  ];
}

export function probeFile(path: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const name = basename(path);
    if (!isAbsolute(path)) {
      resolve({ path, ok: false, name, error: 'Only absolute file paths can be imported.' });
      return;
    }
    if (!existsSync(path) || !statSync(path).isFile()) {
      resolve({ path, ok: false, name, error: 'File not found.' });
      return;
    }
    const ffprobe = findTool('ffprobe');
    if (!ffprobe) {
      resolve({ path, ok: false, name, error: 'ffprobe was not found. Install ffmpeg and make sure it is on your PATH.' });
      return;
    }
    void probeSlot(() => new Promise<void>((done) => execFile(ffprobe, ffprobeArgs(path), { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      done();
      if (err) {
        resolve({ path, ok: false, name, error: 'ffprobe could not read this file.' });
        return;
      }
      try {
        const json = JSON.parse(stdout) as FfprobeOutput;
        const answer = (decoders: ReadonlySet<string> | null) => {
          const parsed = parseProbe(json, decoders);
          if (!parsed) resolve({ path, ok: false, name, error: 'No video or audio in this file.' });
          else if (!(parsed.probe.durationSec > 0)) resolve({ path, ok: false, name, error: 'This file has no duration.' });
          else resolve({ path, ok: true, name, ...parsed });
        };
        // More than one sound stream: which of them is read depends on what ffmpeg can decode.
        if ((json.streams ?? []).filter((s) => s.codec_type === 'audio').length > 1) void audioDecoders().then(answer, () => answer(null));
        else answer(null);
      } catch {
        resolve({ path, ok: false, name, error: 'ffprobe returned output that could not be read.' });
      }
    })));
  });
}
