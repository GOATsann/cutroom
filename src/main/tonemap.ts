import { execFile } from 'node:child_process';
import { spawnTool } from './guardedSpawn';
import { logLine } from './logLine';
import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { HDR_LUT_VERSION, hdrFromStream, lightToHlgCube, pqToHlgCube, sdrDecodeCube, type HdrInfo, type HdrStream } from '../core/hdr';
import { FORMAT_WHITELIST, findTool, onToolsChanged, probeSlot, toolOverrideIsAllowed } from './ffprobe';

/**
 * HDR footage in the main process: which files are HDR and how (read by ffprobe here, never taken
 * from the project file), and THE tone map: the one ffmpeg filter that turns an HDR picture into
 * SDR. The preview's SDR copies (sdrPreview.ts),
 * filmstrips and poster frames, the reversed preview copies and an SDR export all use it, so every
 * SDR picture of an HDR clip has the same colours.
 *
 * The tone map is libplacebo's (the library mpv and VLC draw with), on the GPU: Vulkan, which on
 * macOS is MoltenVK on Metal. Cutroom's own ffmpeg has it (ffmpegBundle.ts). On a computer where
 * libplacebo cannot run (no Vulkan or Metal device, or an ffmpeg without it) the standard zimg
 * recipe is used instead (zscale + tonemap=hable), on the CPU. Which of the two is asked of the
 * ffmpeg once (a real one-frame run), and logged. There is no tone map of Cutroom's own.
 */

const cache = new Map<string, Promise<HdrInfo | null>>();

/**
 * HDR of a local file's first video stream (by ffprobe; cached by path and file identity). Null for
 * SDR or when it cannot be read. A run that failed (ffprobe missing, timed out, unreadable output) is
 * never cached, so the next call tries again instead of taking the file for SDR for good.
 */
export function hdrInfo(path: string, stamp = ''): Promise<HdrInfo | null> {
  const key = `${path}|${stamp}`;
  let job = cache.get(key);
  if (!job) {
    const run = probeSlot(
      () =>
        new Promise<{ ok: boolean; info: HdrInfo | null }>((resolve) => {
          const ffprobe = findTool('ffprobe');
          if (!ffprobe || !isAbsolute(path)) return resolve({ ok: false, info: null });
          const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'v:0', '-show_streams', '-print_format', 'json', `file:${path}`];
          execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
            if (err) return resolve({ ok: false, info: null });
            try {
              const json = JSON.parse(stdout) as { streams?: HdrStream[] };
              resolve({ ok: true, info: hdrFromStream(json.streams?.[0]) });
            } catch {
              resolve({ ok: false, info: null });
            }
          });
        }),
    );
    job = run.then((r) => {
      if (!r.ok && cache.get(key) === job) cache.delete(key);
      return r.info;
    });
    cache.set(key, job);
    if (cache.size > 512) cache.delete(cache.keys().next().value!);
  }
  return job;
}

/**
 * A value for a filter option inside a filter graph (a -vf argument or a graph file): escaped for
 * the option level (\ ' :) and then for the graph level (\ ' [ ] , ;), so any path works, with
 * spaces, quotes, colons or commas, on every system (ffmpeg-filters, "Notes on filtergraph escaping").
 */
export function filterValue(v: string): string {
  const option = v.replace(/[\\':]/g, (c) => `\\${c}`);
  return option.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

// ------------------------------------------------------------------ the tone map

/** How the tone map runs on this computer. */
export type ToneMapPath = 'libplacebo' | 'zscale';

/**
 * libplacebo's curve. Measured against Apple's own SDR picture of real iPhone HDR clips
 * (AVFoundation): hable is the closest of hable, bt.2446a and spline (9.1, 9.8
 * and 13.4 of 255, the mean of six frames of three clips).
 */
export const TONE_CURVE = 'hable';
/** Part of every cache name (filmstrips, preview copies): a change of the call makes new files. */
export const TONEMAP_VERSION = 3;

/** The Vulkan device libplacebo draws on, named so every filter in a graph uses the same one. */
export const PLACEBO_GLOBAL: readonly string[] = ['-init_hw_device', 'vulkan=cutroomvk', '-filter_hw_device', 'cutroomvk'];

/** What the frames are after the tone map, said on the frames (an encoder must not tag the file HLG or PQ). */
const SDR_TAGS = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv';

export interface ToneMapSize {
  /** The short side of the picture, at most (never larger than the file; even sizes). */
  shortSide?: number;
  /** The pixel format of the result (BT.709 Y'CbCr, limited range): yuv420p unless said. */
  format?: 'yuv420p' | 'yuv444p';
  /**
   * The exact size of the result, in place of `shortSide`: an export that shows a clip smaller
   * than its file has the tone map write that size (export/hdrCopies.ts), so nothing after it
   * handles a full-size frame. The export places the clip by this size, so it is named, not left
   * to a filter's rounding.
   */
  size?: { width: number; height: number };
}

function sizeOptions(S: number): string {
  return `w='if(gte(iw,ih),-2,trunc(min(${S},iw)/2)*2)':h='if(gte(iw,ih),trunc(min(${S},ih)/2)*2,-2)'`;
}

/**
 * THE libplacebo call: BT.2020 HLG or PQ in (as the frames are tagged), BT.709 out in limited
 * range, tone-mapped with `TONE_CURVE`. Everything else is libplacebo's default, as in mpv: it
 * measures how bright each scene really is (peak detection, smoothed over time) and applies an
 * iPhone's Dolby Vision metadata. Measured on real iPhone HDR clips, the defaults are closer to
 * Apple's picture than fixed settings (9.1 against 12.0 of 255). Because the peak is smoothed
 * over the frames before, one frame can differ a little with where reading started (a poster
 * frame, the copy, a trimmed clip in an export): under 3 of 255 in the tests.
 */
export function placeboFilter(o: ToneMapSize = {}): string {
  const size = o.size ? `w=${o.size.width}:h=${o.size.height}:` : o.shortSide ? `${sizeOptions(o.shortSide)}:` : '';
  return `libplacebo=${size}tonemapping=${TONE_CURVE}:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=${o.format ?? 'yuv420p'}`;
}

/**
 * The fallback where libplacebo cannot run: the standard zimg recipe (zscale to linear light,
 * BT.709 primaries, ffmpeg's tonemap=hable, back to BT.709), on the CPU.
 */
export function zscaleFilters(o: ToneMapSize = {}): string[] {
  return [
    ...(o.size ? [`scale=${o.size.width}:${o.size.height}:flags=bicubic`] : o.shortSide ? [`scale=${sizeOptions(o.shortSide)}:flags=bicubic`] : []),
    'zscale=t=linear:npl=100',
    'format=gbrpf32le',
    'zscale=p=bt709',
    'tonemap=tonemap=hable:desat=0',
    'zscale=t=bt709:m=bt709:r=tv',
    `format=${o.format ?? 'yuv420p'}`,
  ];
}

/** The filters of the tone map on a path, ending in BT.709 Y'CbCr (limited range), tagged so. */
export function toneMapFilters(path: ToneMapPath, o: ToneMapSize = {}): string[] {
  return [...(path === 'libplacebo' ? [placeboFilter(o)] : zscaleFilters(o)), ...(o.shortSide || o.size ? ['setsar=1'] : []), SDR_TAGS];
}

/** Options before the inputs that the path needs (the Vulkan device). */
export function toneMapGlobal(path: ToneMapPath): readonly string[] {
  return path === 'libplacebo' ? PLACEBO_GLOBAL : [];
}

/** A one-frame run of a path through ffmpeg: the arguments. */
export function toneMapTrialArgs(path: ToneMapPath): string[] {
  return ['-v', 'error', '-nostdin', ...toneMapGlobal(path), '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:r=30:d=0.1,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv', '-vf', toneMapFilters(path).join(','), '-frames:v', '1', '-f', 'null', '-'];
}

function trial(ffmpeg: string, path: ToneMapPath): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawnTool(ffmpeg, toneMapTrialArgs(path), { stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

let picked: { ffmpeg: string; path: Promise<ToneMapPath | null> } | null = null;
onToolsChanged(() => {
  picked = null;
});

/** Called once per ffmpeg with the path that will be used. It is logged to standard error (never standard output: see logLine). */
let report: (line: string) => void = logLine;
export function onToneMapPath(listener: (line: string) => void): void {
  report = listener;
}

/**
 * The tone map path on this computer, with the ffmpeg in use: libplacebo when a real frame goes
 * through it, else zscale when that works, else null (HDR footage cannot be converted here).
 * Asked once per ffmpeg. Development and tests can force a path with CUTROOM_TONEMAP (libplacebo,
 * zscale or none).
 */
export function pickToneMapPath(): Promise<ToneMapPath | null> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return Promise.resolve(null);
  const forced = toolOverrideIsAllowed() ? process.env.CUTROOM_TONEMAP : undefined;
  const key = `${ffmpeg}|${forced ?? ''}`;
  if (picked?.ffmpeg === key) return picked.path;
  const path = (async (): Promise<ToneMapPath | null> => {
    const order: ToneMapPath[] = forced === 'none' ? [] : forced === 'zscale' ? ['zscale'] : forced === 'libplacebo' ? ['libplacebo'] : ['libplacebo', 'zscale'];
    for (const p of order) {
      if (await trial(ffmpeg, p)) {
        report(`[cutroom] HDR to SDR tone map: ${p === 'libplacebo' ? 'libplacebo (GPU)' : 'zscale + tonemap (CPU; libplacebo cannot run here)'}, with ${ffmpeg}`);
        return p;
      }
    }
    report(`[cutroom] HDR to SDR tone map: none (neither libplacebo nor zscale works with ${ffmpeg})`);
    return null;
  })();
  picked = { ffmpeg: key, path };
  return path;
}

/** A tone map ready to use. */
export interface ToneMap {
  /** For cache names: the path and the version of the call. */
  key: string;
  path: ToneMapPath;
  /** Options before the inputs. */
  global: readonly string[];
  /** The filters at the file's own size. */
  filters: readonly string[];
}

/** HDR footage on a computer whose ffmpeg has neither libplacebo nor zscale. */
export class ToneMapUnavailable extends Error {
  constructor() {
    super("HDR footage can't be converted to SDR on this computer: Cutroom's video tools are not set up.");
    this.name = 'ToneMapUnavailable';
  }
}

export function toneMapOn(path: ToneMapPath, o: ToneMapSize = {}): ToneMap {
  return { key: `${path}-${TONE_CURVE}-v${TONEMAP_VERSION}`, path, global: toneMapGlobal(path), filters: toneMapFilters(path, o) };
}

/**
 * The tone map for a file, or null when it is SDR (probes it). Throws ToneMapUnavailable for an
 * HDR file when no path works here.
 */
export async function toneMapFor(path: string, stamp: string, o: ToneMapSize = {}): Promise<ToneMap | null> {
  const hdr = await hdrInfo(path, stamp);
  if (!hdr) return null;
  const p = await pickToneMapPath();
  if (!p) throw new ToneMapUnavailable();
  return toneMapOn(p, o);
}

// ------------------------------------------------------------------ the HDR export's LUT files

/** Write a file in `dir` unless it is there; returns its path. Calls at the same time share one write. */
const writing = new Map<string, Promise<string>>();
function ensureFile(dir: string, name: string, content: () => string): Promise<string> {
  const path = join(dir, name);
  const running = writing.get(path);
  if (running) return running;
  const job = (async () => {
    const done = await stat(path).then((s) => s.size > 0).catch(() => false);
    if (done) return path;
    await mkdir(dir, { recursive: true });
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, content());
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    return path;
  })().finally(() => writing.delete(path));
  writing.set(path, job);
  return job;
}

/**
 * The LUT files of an HDR export (core/hdr.ts: SDR and PQ into HLG), written into `dir` once. They
 * place SDR parts in an HDR picture; they are not a tone map.
 */
export async function ensureHdrExportLuts(dir: string): Promise<{ sdrDecode: string; lightToHlg: string; pqToHlg: string }> {
  return {
    sdrDecode: await ensureFile(dir, `sdr-to-light-v${HDR_LUT_VERSION}.cube`, () => sdrDecodeCube()),
    lightToHlg: await ensureFile(dir, `sdr-light-to-hlg-v${HDR_LUT_VERSION}.cube`, () => lightToHlgCube()),
    pqToHlg: await ensureFile(dir, `pq-to-hlg-v${HDR_LUT_VERSION}.cube`, () => pqToHlgCube()),
  };
}
