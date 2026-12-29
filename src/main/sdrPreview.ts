import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { cpus } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { makeAppleCopy, type AppleHelper } from './appleCopy';
import { FORMAT_WHITELIST, audioDecoders, findTool, pickSoundStream, probeSlot } from './ffprobe';
import { spawnGuarded, spawnTool } from './guardedSpawn';
import { isOwnCacheFile } from './reverseProxy';
import { toneMapFilters, type ToneMap } from './tonemap';
import type { SdrCopyFailure } from './sdrPreviewQueue';

/**
 * The preview's SDR copy of an HDR file.
 *
 * The preview never shows an HDR file itself (it shows a loading state until this copy is ready).
 * The copy is the picture made small (at most 720 on its short side) by THE tone map (tonemap.ts:
 * libplacebo on the GPU, the same call an SDR export and the filmstrips use), then the SDR
 * export's last step and colour tags (BT.709), as H.264. Every frame keeps
 * its own time (the same frames at the same times as the original, variable frame rate included),
 * so the preview can switch to the copy at the same frame. Decoding and encoding use the
 * computer's video hardware when this ffmpeg has it and it works here (tried at run time, never
 * chosen by device); software otherwise. The export never reads the copy.
 *
 * macOS: the copy is made by Apple's own engine when the helper is there
 * (appleCopy.ts), tagged sRGB, so the preview shows what QuickTime shows. Same file name pattern,
 * queue, progress, cancelling, watchdog and budget. If the helper is missing, fails, or its copy
 * does not have the original's exact frame times, the libplacebo copy below is made instead.
 */

/** Short side of the copy, at most. */
export const SDR_PREVIEW_SHORT_SIDE = 720;
/** Total size the copies may take on disk (35 minutes of phone clips are about 1 GB). */
export const SDR_PREVIEW_CACHE_BYTES = 8 * 1024 ** 3;
export const SDR_PREVIEW_NAME = /^preview-[0-9a-f]{32}\.mp4$/;
/** Sound codecs Chromium plays from an MP4: copied as they are. Anything else is made AAC. */
const PLAYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac']);

/**
 * The end of the SDR picture, as the SDR export writes it (SDR_OUT in export/plan.ts): BT.709
 * Y'CbCr in limited range, tagged BT.709 on the frames. The copy and the export are then the same
 * kind of file, and any player or window draws both the same way.
 */
export const SDR_PREVIEW_OUT = ['scale=out_color_matrix=bt709:out_range=tv', 'format=yuv420p', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv'];
const SDR_PREVIEW_TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];

export interface SdrPreviewRequest {
  /** Real path of a granted HDR file. */
  path: string;
  /** File identity (size and modified time): a changed file gets a new copy. */
  stamp: string;
  toneMap: ToneMap;
  /** Length in seconds (for progress). */
  durationSec: number;
  /** The file's display size (for the bit rate of a hardware encoder). */
  width?: number;
  height?: number;
  /** macOS: Apple's engine makes the copy when it can (appleCopy.ts); libplacebo when it cannot. */
  apple?: AppleHelper | null;
}

/**
 * Cache file name: same file, identity, tone map and maker give the same copy. `preview-3`: copies
 * made by earlier versions (libplacebo's, on every system) are not reused.
 */
export function sdrPreviewName(r: Pick<SdrPreviewRequest, 'path' | 'stamp' | 'toneMap' | 'apple'>): string {
  const key = JSON.stringify([r.path, r.stamp, r.toneMap.key, SDR_PREVIEW_SHORT_SIDE, 'preview-3', r.apple?.key ?? '']);
  return `preview-${createHash('sha256').update(key).digest('hex').slice(0, 32)}.mp4`;
}

/**
 * The sound to keep: the first stream Chromium can play (copied), else the file's sound stream (the
 * first one ffmpeg can decode with `decoders`, ffprobe.ts pickSoundStream; the first one when they
 * are not given), made AAC.
 */
export function pickAudio(streams: readonly { index: number; codec_name?: string }[], decoders: ReadonlySet<string> | null = null): { map: string; copy: boolean } | null {
  const playable = streams.findIndex((s) => PLAYABLE_AUDIO.has(s.codec_name ?? ''));
  if (playable >= 0) return { map: `0:a:${playable}`, copy: true };
  return streams.length ? { map: `0:a:${pickSoundStream(streams, decoders)}`, copy: false } : null;
}

/** How the copy is decoded and encoded. */
export interface PreviewEncoder {
  name: string;
  hardware: boolean;
  /** Options before the inputs (a device to open). */
  global: readonly string[];
  /** Options before the file (hardware decoding; ffmpeg decodes in software when the file's codec has none). */
  decode: readonly string[];
  /** Filters after the picture is 8-bit 4:2:0 (an upload to the GPU). */
  filters: readonly string[];
  /** Codec options for a picture of this many pixels. */
  codec(pixels: number): string[];
}

/** Bit rate of a hardware copy: 720 x 1280 gets about 4 Mbit/s. */
export function previewBitrate(pixels: number): number {
  return Math.max(500_000, Math.round(pixels * 4.4));
}
const rate = (pixels: number) => {
  const b = previewBitrate(pixels);
  return ['-b:v', String(b), '-maxrate', String(b * 2), '-bufsize', String(b * 2)];
};

/** ffmpeg threads for a background copy in software: about half the cores, so the editor and an export keep the rest. */
export function backgroundThreads(cores = cpus().length): number {
  return Math.max(1, Math.floor(cores / 2));
}

export const SOFTWARE_PREVIEW_ENCODER: PreviewEncoder = {
  name: 'libx264',
  hardware: false,
  global: [],
  decode: [],
  filters: [],
  codec: () => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-threads', String(backgroundThreads())],
};

const HARDWARE: Record<string, PreviewEncoder> = {
  h264_videotoolbox: { name: 'h264_videotoolbox', hardware: true, global: [], decode: ['-hwaccel', 'videotoolbox'], filters: [], codec: (p) => ['-c:v', 'h264_videotoolbox', ...rate(p)] },
  h264_nvenc: { name: 'h264_nvenc', hardware: true, global: [], decode: ['-hwaccel', 'cuda'], filters: [], codec: (p) => ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', ...rate(p)] },
  h264_qsv: { name: 'h264_qsv', hardware: true, global: [], decode: ['-hwaccel', 'qsv'], filters: ['format=nv12'], codec: (p) => ['-c:v', 'h264_qsv', ...rate(p)] },
  h264_vaapi: { name: 'h264_vaapi', hardware: true, global: ['-vaapi_device', '/dev/dri/renderD128'], decode: ['-hwaccel', 'vaapi'], filters: ['format=nv12', 'hwupload'], codec: (p) => ['-c:v', 'h264_vaapi', ...rate(p)] },
};

/** Hardware encoders worth trying on a system, best first (each is still tried before it is used). */
export function previewHardwareCandidates(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'darwin') return ['h264_videotoolbox'];
  if (platform === 'win32') return ['h264_nvenc', 'h264_qsv'];
  return ['h264_nvenc', 'h264_qsv', 'h264_vaapi'];
}

/** A hardware encoder by name (tests and measurements). */
export function previewHardwareEncoder(name: string): PreviewEncoder | undefined {
  return HARDWARE[name];
}

/** The arguments of the trial: a third of a second of grey through the encoder exactly as the copy uses it. */
export function previewTrialArgs(e: PreviewEncoder): string[] {
  return ['-v', 'error', '-nostdin', ...e.global, '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:r=30:d=0.34', '-vf', [...SDR_PREVIEW_OUT, ...e.filters].join(','), ...e.codec(320 * 240), '-bf', '0', ...SDR_PREVIEW_TAGS, '-f', 'null', '-'];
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

let picked: Promise<PreviewEncoder> | null = null;
/**
 * The encoder for this computer: the first hardware H.264 encoder that this ffmpeg lists and that
 * really encodes here, else libx264. Asked once per run of the app.
 */
export function pickPreviewEncoder(): Promise<PreviewEncoder> {
  picked ??= (async () => {
    const listed = (await runFfmpeg(['-hide_banner', '-encoders'], 10_000)).out;
    for (const name of previewHardwareCandidates()) {
      if (!new RegExp(`\\s${name}\\s`).test(listed)) continue;
      if ((await runFfmpeg(previewTrialArgs(HARDWARE[name]), 20_000)).ok) return HARDWARE[name];
    }
    return SOFTWARE_PREVIEW_ENCODER;
  })();
  return picked;
}

/**
 * The ways to make a copy, best first: hardware decoding and encoding, the hardware encoder with
 * software decoding (a file the video chip cannot decode), then all in software. The next one is
 * tried only when the one before it failed.
 */
export function previewLadder(e: PreviewEncoder): PreviewEncoder[] {
  if (!e.hardware) return [SOFTWARE_PREVIEW_ENCODER];
  return [e, ...(e.decode.length ? [{ ...e, decode: [] }] : []), SOFTWARE_PREVIEW_ENCODER];
}

/**
 * The tone map with the picture made small in the same step (libplacebo scales and maps in one
 * pass on the GPU). At most `shortSide` on the short side, even sizes, never larger than the file.
 */
export function sizedToneMap(toneMap: Pick<ToneMap, 'path'>, shortSide = SDR_PREVIEW_SHORT_SIDE): string[] {
  return toneMapFilters(toneMap.path, { shortSide });
}

/**
 * ffmpeg arguments for the copy. Timing: every frame keeps its own time (`-fps_mode passthrough`
 * with the file's own time base) and there are no B-frames, so no player has to reorder or shift
 * anything; a key frame every half second keeps seeking quick.
 */
export function sdrPreviewArgs(path: string, outFile: string, toneMap: ToneMap, audio: { map: string; copy: boolean } | null, encoder: PreviewEncoder = SOFTWARE_PREVIEW_ENCODER, pixels = 720 * 1280): string[] {
  if (!isAbsolute(path) || !isAbsolute(outFile)) throw new Error('ffmpeg needs absolute paths.');
  return [
    '-v', 'error', '-nostdin', '-y',
    '-progress', 'pipe:1', '-stats_period', '0.5',
    ...encoder.global,
    ...toneMap.global,
    '-protocol_whitelist', 'file',
    '-format_whitelist', FORMAT_WHITELIST,
    ...encoder.decode,
    '-i', `file:${path}`,
    '-map', '0:v:0',
    ...(audio ? ['-map', audio.map] : []),
    '-sn', '-dn',
    '-vf', [...sizedToneMap(toneMap), ...SDR_PREVIEW_OUT, ...encoder.filters].join(','),
    '-fps_mode', 'passthrough',
    '-enc_time_base', 'demux',
    ...encoder.codec(pixels), '-bf', '0',
    '-force_key_frames', 'expr:gte(t,n_forced*0.5)',
    ...SDR_PREVIEW_TAGS,
    ...(audio ? (audio.copy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2']) : []),
    '-map_metadata', '-1',
    '-movflags', '+faststart',
    '-f', 'mp4',
    `file:${outFile}`,
  ];
}

/** The file's sound streams (index and codec), for pickAudio. */
function audioStreams(path: string): Promise<{ index: number; codec_name?: string }[]> {
  return probeSlot(() => new Promise((resolve) => {
    const ffprobe = findTool('ffprobe');
    if (!ffprobe) return resolve([]);
    const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'a', '-show_entries', 'stream=index,codec_name', '-print_format', 'json', `file:${path}`];
    execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        resolve((JSON.parse(stdout) as { streams?: { index: number; codec_name?: string }[] }).streams ?? []);
      } catch {
        resolve([]);
      }
    });
  }));
}

/** Seconds done, from one of ffmpeg's -progress blocks (out_time_us, or out_time_ms which is also µs). */
export function progressSeconds(block: string): number | null {
  const m = /out_time_(?:us|ms)=(\d+)/.exec(block);
  return m ? Number(m[1]) / 1e6 : null;
}

export type SdrPreviewResult = { path: string; encoder: string; toneMap: string } | { failed: SdrCopyFailure };

export interface SdrPreviewOptions {
  /** Largest file this copy may write (ffmpeg -fs); a copy that reaches it is discarded ("space"). */
  maxBytes?: number;
  /** Test runs only: read the source at its own speed (-re), so a copy takes as long as the clip. */
  slow?: boolean;
  /** The encoder to start with (default: the one picked for this computer). */
  encoder?: PreviewEncoder;
  /** Where the line about a fall from Apple's engine to libplacebo goes (default: the console). */
  log?: (line: string) => void;
}

/** The size of the copy's picture in pixels (for the bit rate). */
function copyPixels(width?: number, height?: number): number {
  if (!width || !height) return 720 * 1280;
  const k = Math.min(1, SDR_PREVIEW_SHORT_SIDE / Math.min(width, height));
  return Math.round(width * height * k * k);
}

/**
 * Make (or reuse) the copy in `dir`. "failed" if ffmpeg is missing, fails in every way of the
 * ladder or stalls (no progress for two minutes); "stopped" when cancelled; "space" when it would
 * pass `maxBytes`. `progress` gets 0..1 and never goes back. ffmpeg runs under a watchdog
 * (guardedSpawn.ts) at a lower priority, so it never outlives Cutroom or crowds the editor.
 */
export async function makeSdrPreview(r: SdrPreviewRequest, dir: string, progress: (done: number) => void, signal?: AbortSignal, o: SdrPreviewOptions = {}): Promise<SdrPreviewResult> {
  const ffmpeg = findTool('ffmpeg');
  if (signal?.aborted) return { failed: 'stopped' };
  if (!ffmpeg || !isAbsolute(r.path)) return { failed: 'failed' };
  mkdirSync(dir, { recursive: true });
  const target = join(dir, sdrPreviewName(r));
  if (existsSync(target)) {
    // A link someone put where the copy would be is removed, never followed.
    if (!isOwnCacheFile(target, dir)) rmSync(target, { force: true });
    else {
      const now = new Date();
      try {
        utimesSync(target, now, now); // used now: the size cap removes older copies first
      } catch {
        // Not important.
      }
      progress(1);
      return { path: target, encoder: 'kept', toneMap: r.toneMap.path };
    }
  }
  const part = `${target}.part`;
  const sounds = await audioStreams(r.path);
  const audio = pickAudio(sounds, sounds.length > 1 ? await audioDecoders() : null);
  const first = o.encoder ?? (await pickPreviewEncoder());
  // Cancelled while ffprobe or the encoder trial ran: nothing starts.
  if (signal?.aborted) return { failed: 'stopped' };
  let best = 0;
  const report = (v: number) => {
    if (v <= best) return;
    best = v;
    progress(v);
  };
  const pixels = copyPixels(r.width, r.height);
  if (r.apple) {
    const made = await makeAppleCopy({ helper: r.apple, path: r.path, part, shortSide: SDR_PREVIEW_SHORT_SIDE, pixels, durationSec: r.durationSec, audio, maxBytes: o.maxBytes, slow: o.slow, progress: report, signal });
    if (made === 'ok') {
      renameSync(part, target);
      report(1);
      return { path: target, encoder: 'apple', toneMap: r.toneMap.path };
    }
    if (made === 'stopped' || made === 'space') return { failed: made };
    // Said once per file, so a silent fall to the other engine is never a mystery.
    (o.log ?? console.info)(`[cutroom] Apple's engine could not make the preview copy of ${r.path} (${made.failed}); libplacebo makes it.`);
  }
  for (const encoder of previewLadder(first)) {
    rmSync(part, { force: true });
    const args = sdrPreviewArgs(r.path, part, r.toneMap, audio, encoder, pixels);
    if (o.slow) args.splice(args.indexOf('-i'), 0, '-re');
    if (o.maxBytes) args.splice(args.lastIndexOf('-f'), 0, '-fs', String(Math.floor(o.maxBytes)));
    const ok = await new Promise<boolean>((resolve) => {
      const run = spawnGuarded(ffmpeg, args, `${part}.pid`);
      const child = run.child;
      let buf = '';
      let stall: ReturnType<typeof setTimeout>;
      const kick = () => {
        clearTimeout(stall);
        stall = setTimeout(run.stop, 120_000);
      };
      kick();
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        const blocks = buf.split(/progress=(?:continue|end)\r?\n/);
        buf = blocks.pop() ?? '';
        for (const b of blocks) {
          const s = progressSeconds(b);
          if (s !== null && r.durationSec > 0) report(Math.min(0.99, s / r.durationSec));
          kick();
        }
        if (buf.length > 65536) buf = '';
      });
      const onAbort = () => run.stop();
      signal?.addEventListener('abort', onAbort);
      // Cancelled between the check above and here (a listener added after abort never fires).
      if (signal?.aborted) run.stop();
      const finish = (v: boolean) => {
        clearTimeout(stall);
        signal?.removeEventListener('abort', onAbort);
        resolve(v && !signal?.aborted);
      };
      child.on('error', () => finish(false));
      child.on('close', (code) => finish(code === 0));
    });
    if (signal?.aborted) {
      rmSync(part, { force: true });
      return { failed: 'stopped' };
    }
    if (!ok) continue;
    // -fs stops writing at the limit and still ends well: a copy that reached it is cut short.
    if (o.maxBytes && statSync(part).size >= o.maxBytes * 0.98) {
      rmSync(part, { force: true });
      return { failed: 'space' };
    }
    renameSync(part, target);
    report(1);
    return { path: target, encoder: encoder.decode.length ? `${encoder.name}+${encoder.decode[1]}` : encoder.name, toneMap: r.toneMap.path };
  }
  rmSync(part, { force: true });
  return { failed: 'failed' };
}
