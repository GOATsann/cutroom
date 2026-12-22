import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOWNLOAD_TYPES } from '../../src/agent/download';
import { allowToolOverride, findTool } from '../../src/main/ffprobe';
import {
  HEIF_EXTENSIONS,
  engineOrder,
  exifOrientation,
  ffmpegEngineArgs,
  finishArgs,
  findLibheif,
  isHeifPath,
  orientationFilters,
  orientationOf,
  primaryInput,
  probeMediaFile,
  readHeifInfo,
  readablePath,
  rightSize,
  sdrColourFilters,
  setStillCacheDir,
  shownOrientation,
  sourceColour,
  stillCopyFor,
  stillCopyName,
  turnsSideways,
  type HeifInfo,
} from '../../src/main/heif';
import { MEDIA_EXTENSIONS, hasMediaExtension } from '../../src/main/mediaAccess';
import { buildExportPlan, planRuns, type ExportOptions } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { Editor } from '../../src/core';

/**
 * HEIC / HEIF photos: accepted everywhere media is imported, converted on import to a
 * full-size sRGB JPEG display copy with the orientation applied (src/main/heif.ts). The fixtures in
 * tests/fixtures/heic were made on a Mac by scripts/make-heic-fixture.swift (Apple's own HEIC
 * encoder, as an iPhone writes them: tiled grids, Display P3, irot / imir for the orientation).
 * Each stored picture is a grey ramp with an orange patch (0.8, 0.4, 0.2 in its colour space) in the
 * STORED top-left and a green block in the stored bottom-right.
 */

const FIX = resolve(__dirname, '../fixtures/heic');
const ffmpeg = findTool('ffmpeg');
const mac = process.platform === 'darwin';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-heic-'));
  setStillCacheDir(join(dir, 'stills'), () => undefined);
  allowToolOverride(true);
});
afterAll(() => {
  delete process.env.CUTROOM_HEIF_ENGINES;
  allowToolOverride(false);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('HEIC files are media', () => {
  it('heic, heif and hif import everywhere media does (dialog, drops, Home, the agent)', () => {
    for (const ext of HEIF_EXTENSIONS) {
      expect(MEDIA_EXTENSIONS).toContain(ext);
      expect(DOWNLOAD_TYPES[ext]).toBe('image');
    }
    expect(hasMediaExtension('/a/IMG_0001.HEIC')).toBe(true);
    expect(hasMediaExtension('/a/photo.heif')).toBe(true);
    expect(hasMediaExtension('/a/canon.HIF')).toBe(true);
    expect(isHeifPath('/a/IMG_0001.HEIC')).toBe(true);
    expect(isHeifPath('/a/IMG_0001.MOV')).toBe(false);
    expect(isHeifPath('/a/heic.jpg')).toBe(false);
  });
});

describe('orientation', () => {
  it('irot / imir make the EXIF orientation, applied in the order the file lists them', () => {
    expect(orientationOf([])).toBe(1);
    expect(orientationOf([{ rotate: 1 }])).toBe(8); // 90 degrees anticlockwise
    expect(orientationOf([{ rotate: 2 }])).toBe(3);
    expect(orientationOf([{ rotate: 3 }])).toBe(6); // an upright iPhone photo
    expect(orientationOf([{ mirror: 1 }])).toBe(2); // left to right
    expect(orientationOf([{ mirror: 0 }])).toBe(4); // top to bottom
    expect(orientationOf([{ rotate: 1 }, { mirror: 1 }])).toBe(7);
    expect(orientationOf([{ mirror: 1 }, { rotate: 1 }])).toBe(5);
    expect(orientationOf([{ rotate: 3 }, { rotate: 1 }])).toBe(1);
  });

  it('the EXIF orientation counts only when the file has no transform of its own', () => {
    expect(shownOrientation({ transforms: [], exifOrientation: 6 })).toBe(6);
    expect(shownOrientation({ transforms: [{ rotate: 3 }], exifOrientation: 1 })).toBe(6);
    expect(shownOrientation({ transforms: [] })).toBe(1);
  });

  it('reads the EXIF orientation from an Exif item (both byte orders)', () => {
    const tiff = (le: boolean, value: number) => {
      const b = Buffer.alloc(4 + 8 + 2 + 12 + 4);
      b.writeUInt32BE(0, 0); // no gap before the TIFF header
      const t = 4;
      b.write(le ? 'II' : 'MM', t, 'latin1');
      const w16 = (v: number, o: number) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
      const w32 = (v: number, o: number) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
      w16(42, t + 2);
      w32(8, t + 4);
      w16(1, t + 8);
      w16(0x0112, t + 10);
      w16(3, t + 12);
      w32(1, t + 14);
      w16(value, t + 18);
      return b;
    };
    expect(exifOrientation(tiff(true, 6))).toBe(6);
    expect(exifOrientation(tiff(false, 8))).toBe(8);
    expect(exifOrientation(tiff(true, 9))).toBeUndefined();
    expect(exifOrientation(Buffer.from('nonsense'))).toBeUndefined();
  });

  it('filters for each orientation; 5 to 8 turn the picture sideways', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(orientationFilters)).toEqual([
      [], ['hflip'], ['hflip', 'vflip'], ['vflip'], ['transpose=cclock_flip'], ['transpose=clock'], ['transpose=clock_flip'], ['transpose=cclock'],
    ]);
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(turnsSideways)).toEqual([false, false, false, false, true, true, true, true]);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('an iPhone-style grid photo written with orientation %i reads back as it', async (o) => {
    const info = (await readHeifInfo(join(FIX, `grid-p3-o${o}.heic`)))!;
    expect(info.primaryType).toBe('grid');
    expect([info.width, info.height]).toEqual([2000, 1500]);
    expect(shownOrientation(info)).toBe(o);
    expect(info.icc).toBe('p3');
    expect(info.gainMap).toBe(false);
  });

  it('a single-picture photo and a 48 MP grid', async () => {
    const one = (await readHeifInfo(join(FIX, 'single-p3-o6.heic')))!;
    expect(one.primaryType).toBe('hvc1');
    expect([one.width, one.height, shownOrientation(one)]).toEqual([400, 300, 6]);
    const big = (await readHeifInfo(join(FIX, 'grid-p3-48mp-o6.heic')))!;
    expect([big.primaryType, big.width, big.height, shownOrientation(big)]).toEqual(['grid', 8064, 6048, 6]);
    const srgb = (await readHeifInfo(join(FIX, 'single-srgb-o1.heic')))!;
    expect(sourceColour(srgb)).toEqual({ primaries: '709', transfer: 'iec61966-2-1' });
    expect(shownOrientation(srgb)).toBe(1);
  });
});

describe('the conversion plan', () => {
  const info = (o: Partial<HeifInfo> = {}): HeifInfo => ({ primary: 49, primaryType: 'grid', width: 4032, height: 3024, transforms: [{ rotate: 3 }], gainMap: false, clap: false, icc: 'p3', ...o });

  it('Display P3 goes to sRGB through zimg; sRGB is only converted to RGB', () => {
    expect(sourceColour({ icc: 'p3' })).toEqual({ primaries: 'smpte432', transfer: 'iec61966-2-1' });
    expect(sourceColour({ nclx: { primaries: 12, transfer: 13, matrix: 6, fullRange: true } })).toEqual({ primaries: 'smpte432', transfer: 'iec61966-2-1' });
    expect(sourceColour({})).toEqual({ primaries: '709', transfer: 'iec61966-2-1' });
    expect(sdrColourFilters({ primaries: '709', transfer: 'iec61966-2-1' })).toEqual(['format=gbrp']);
    expect(sdrColourFilters(sourceColour({ icc: 'p3' })).join(',')).toBe('format=gbrp16le,zscale=primariesin=smpte432:transferin=iec61966-2-1:primaries=709:transfer=iec61966-2-1,format=gbrp');
  });

  it('ffmpeg reads the primary item (a grid as a stream group) and applies irot / imir itself', () => {
    expect(primaryInput({ primary: 49, primaryType: 'grid' }, 2)).toBe('0:g:2');
    expect(primaryInput({ primary: 1, primaryType: 'hvc1' }, null)).toBe('0:i:1');
    const args = ffmpegEngineArgs('/p/IMG.HEIC', '/c/out.part', info(), null, 0);
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph.startsWith('[0:g:0]format=gbrp16le,zscale=primariesin=smpte432')).toBe(true);
    expect(graph).not.toContain('transpose');
    expect(args).toContain('file:/p/IMG.HEIC');
    expect(args.slice(-1)[0]).toBe('file:/c/out.part');
    expect(args).toEqual(expect.arrayContaining(['-pix_fmt', 'yuvj444p', '-map_metadata', '-1']));
    // EXIF-only orientation: added by Cutroom.
    const exifOnly = ffmpegEngineArgs('/p/a.heic', '/c/o', info({ transforms: [], exifOrientation: 6 }), null);
    expect(exifOnly[exifOnly.indexOf('-filter_complex') + 1]).toContain('transpose=clock');
  });

  it('an HDR (PQ / HLG) photo goes through THE tone map', () => {
    const tm = { global: ['-init_hw_device', 'vulkan=x'], filters: ['libplacebo=tonemapping=hable'] };
    const args = ffmpegEngineArgs('/p/a.hif', '/c/o', info({ icc: undefined, nclx: { primaries: 9, transfer: 18, matrix: 9, fullRange: false } }), tm);
    expect(args.slice(0, 8)).toContain('-init_hw_device');
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('setparams=color_primaries=bt2020:color_trc=arib-std-b67');
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('libplacebo=tonemapping=hable');
    expect(engineOrder('linux', { nclx: { primaries: 9, transfer: 16, matrix: 9, fullRange: false } })).toEqual(['ffmpeg']);
  });

  it('engines per platform, and a picture decoded elsewhere is finished without its own orientation tag', () => {
    expect(engineOrder('darwin', {})).toEqual(['sips', 'ffmpeg', 'libheif']);
    expect(engineOrder('linux', {})).toEqual(['ffmpeg', 'libheif']);
    expect(engineOrder('win32', {})).toEqual(['ffmpeg', 'libheif']);
    expect(engineOrder('linux', {}, 'libheif, nope,ffmpeg')).toEqual(['libheif', 'ffmpeg']);
    const f = finishArgs('/w/decoded.png', '/c/o', ['transpose=clock'], ['format=gbrp']);
    expect(f.indexOf('-noautorotate')).toBeLessThan(f.indexOf('-i'));
    expect(f[f.indexOf('-vf') + 1]).toBe('format=gbrp,transpose=clock');
  });

  it('a copy must keep the full size (turned for orientations 5 to 8)', () => {
    expect(rightSize(info(), { width: 3024, height: 4032 })).toBe(true);
    expect(rightSize(info(), { width: 4032, height: 3024 })).toBe(false);
    expect(rightSize(info(), { width: 512, height: 512 })).toBe(false); // one tile: an ffmpeg without grids
    expect(rightSize(info({ transforms: [] }), { width: 4032, height: 3024 })).toBe(true);
    expect(rightSize(info({ clap: true }), { width: 3000, height: 4000 })).toBe(true);
  });

  it('copies are named by path and stamp', () => {
    expect(stillCopyName('/a/IMG.HEIC', '10-1')).toMatch(/^still-[0-9a-f]{32}\.jpg$/);
    expect(stillCopyName('/a/IMG.HEIC', '10-1')).not.toBe(stillCopyName('/a/IMG.HEIC', '10-2'));
  });

  it('the export reads a HEIC still from its display copy', () => {
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: 64, height: 36, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'h', path: '/photos/IMG.HEIC', name: 'IMG.HEIC', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 30, height: 40, videoCodec: 'mjpeg' }, proxy: null } });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    exec({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'h', start: 0, in: 0, out: 30 } });
    const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
    const plan = buildExportPlan(ed.doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir: join(dir, 'plan'), stillCopies: new Map([['h', '/cache/still-x.jpg']]) }, join(dir, 'out.mp4'));
    const args = planRuns(plan).flatMap((s) => s.args).join(' ');
    expect(args).toContain('file:/cache/still-x.jpg');
    expect(args).not.toContain('IMG.HEIC');
  });
});

/** RGB of one pixel of a picture (after its own orientation, as ffmpeg shows it). */
function pixel(file: string, x: number, y: number): number[] {
  const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-vf', `crop=1:1:${x}:${y},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { maxBuffer: 1024 });
  return [...r.stdout];
}
function size(file: string): [number, number] {
  const ffprobe = findTool('ffprobe')!;
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  const [w, h] = r.stdout.trim().split(',').map(Number);
  return [w, h];
}
const near = (got: number[], want: number[], tol: number) => got.every((v, i) => Math.abs(v - want[i]) <= tol);
/** Display P3 (0.8, 0.4, 0.2) in sRGB, as ColorSync converts it. */
const PATCH_SRGB = [219, 96, 31];
const GREEN = [0, 255, 0];

/** libheif counts only where it decodes HEVC (its libde265 plugin installed), as on most desktops. */
function libheifDecodes(): boolean {
  const heif = findLibheif();
  if (!heif) return false;
  const tmp = mkdtempSync(join(tmpdir(), 'cutroom-heic-probe-'));
  try {
    return spawnSync(heif, [join(FIX, 'single-srgb-o1.heic'), join(tmp, 'x.png')], { timeout: 30_000 }).status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
/**
 * The found ffmpeg's version as [major, minor], or null when it is not a numbered release (a build
 * from ffmpeg's git says "N-12345-g..." and is newer than any release this test cares about).
 */
function ffmpegVersion(): [number, number] | null {
  if (!ffmpeg) return null;
  const out = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8', timeout: 30_000 }).stdout ?? '';
  const m = /^ffmpeg version n?(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
/**
 * ffmpeg reads iPhone HEIC photos (tiled grids) from 7.1 on (src/main/heif.ts). Many Linux
 * distributions still ship an older one (Ubuntu 24.04 has 6.1), where Cutroom itself reports that
 * it needs 7.1 or later. The cases for the ffmpeg engine are skipped there, with this reason.
 */
const ffmpegV = ffmpegVersion();
const ffmpegTooOld = ffmpegV !== null && (ffmpegV[0] < 7 || (ffmpegV[0] === 7 && ffmpegV[1] < 1));
const OLD_FFMPEG = `skipped: ffmpeg ${ffmpegV?.join('.')} is older than 7.1, which HEIC photos need`;
const libheif = libheifDecodes();
const engines = [
  ...(mac ? ['sips'] : []),
  ...(ffmpegTooOld ? [] : ['ffmpeg']),
  ...(libheif ? ['libheif'] : []),
];
/** Something on this computer can decode a HEIC photo (the default engine order finds it). */
const canDecode = engines.length > 0;

describe.skipIf(!ffmpeg)('real conversions (every engine on this computer)', () => {
  // A line in the test report, so the engine is never left out silently.
  if (ffmpegTooOld) it.skip(`ffmpeg: every case of this engine is ${OLD_FFMPEG}`, () => undefined);

  it.each(engines)('%s: an upright iPhone grid photo comes out upright, full size, in sRGB', async (engine) => {
    process.env.CUTROOM_HEIF_ENGINES = engine;
    const src = join(dir, `${engine}-o6.heic`);
    copyFileSync(join(FIX, 'grid-p3-o6.heic'), src);
    const copy = await stillCopyFor(src);
    expect(size(copy)).toEqual([1500, 2000]);
    // The stored top-left is now the top-right; the stored bottom-right the bottom-left.
    expect(near(pixel(copy, 1400, 60), PATCH_SRGB, 4)).toBe(true);
    expect(near(pixel(copy, 20, 1980), GREEN, 6)).toBe(true);
    expect(pixel(copy, 20, 20)[0]).toBeLessThan(140);
  });

  it.each(engines)('%s: mirrored and transposed orientations (2, 5, 7)', async (engine) => {
    process.env.CUTROOM_HEIF_ENGINES = engine;
    const where: Record<number, { size: [number, number]; patch: [number, number]; green: [number, number] }> = {
      2: { size: [2000, 1500], patch: [1990, 10], green: [10, 1490] },
      5: { size: [1500, 2000], patch: [10, 10], green: [1490, 1990] },
      7: { size: [1500, 2000], patch: [1490, 1990], green: [10, 10] },
    };
    for (const o of [2, 5, 7]) {
      const src = join(dir, `${engine}-o${o}.heic`);
      copyFileSync(join(FIX, `grid-p3-o${o}.heic`), src);
      const copy = await stillCopyFor(src);
      const w = where[o];
      expect(size(copy)).toEqual(w.size);
      expect(near(pixel(copy, ...w.patch), PATCH_SRGB, 4)).toBe(true);
      expect(near(pixel(copy, ...w.green), GREEN, 6)).toBe(true);
    }
  });

  it.each(engines)('%s: a 48 MP grid keeps every pixel', async (engine) => {
    process.env.CUTROOM_HEIF_ENGINES = engine;
    const src = join(dir, `${engine}-48mp.heic`);
    copyFileSync(join(FIX, 'grid-p3-48mp-o6.heic'), src);
    const copy = await stillCopyFor(src);
    expect(size(copy)).toEqual([6048, 8064]);
    expect(near(pixel(copy, 6000, 100), PATCH_SRGB, 4)).toBe(true);
  }, 60_000);

  it.skipIf(!canDecode)(`the default order makes the copy; import probes it as an image under the photo\'s own path${canDecode ? '' : ` (${OLD_FFMPEG}, and no other HEIC decoder is installed)`}`, async () => {
    delete process.env.CUTROOM_HEIF_ENGINES;
    const src = join(dir, 'IMG_0001.HEIC');
    copyFileSync(join(FIX, 'single-p3-o6.heic'), src);
    const r = await probeMediaFile(src);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe('image');
    expect(r.path).toBe(src);
    expect(r.name).toBe('IMG_0001.HEIC');
    expect([r.probe?.width, r.probe?.height]).toEqual([300, 400]);
    // Read again: the same cached copy.
    expect(await readablePath(src)).toBe(await stillCopyFor(src));
    expect(await readablePath('/x/clip.mp4')).toBe('/x/clip.mp4');
    expect(readdirSync(join(dir, 'stills')).filter((n) => n.startsWith('work-') || n.endsWith('.part'))).toEqual([]);
  });

  it('a file that is not a photo says so plainly', async () => {
    const bad = join(dir, 'broken.heic');
    writeFileSync(bad, 'not a photo at all');
    // The cache folder is there whether or not an earlier case converted a photo (on a computer
    // with no HEIC decoder every conversion case above is skipped).
    const stills = join(dir, 'stills');
    mkdirSync(stills, { recursive: true });
    const before = readdirSync(stills).sort();
    const r = await probeMediaFile(bad);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/isn't a HEIC or HEIF photo Cutroom can read/);
    // The failure leaves the cache as it was: still there, nothing added, nothing removed.
    expect(existsSync(stills)).toBe(true);
    expect(readdirSync(stills).sort()).toEqual(before);
  });
});
