import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type Author } from '../../src/core';
import { hdrFromStream } from '../../src/core/hdr';
import { allowToolOverride, findTool, parseProbe } from '../../src/main/ffprobe';
import { buildExportPlan, type ExportOptions, planRuns } from '../../src/main/export/plan';
import { PLACEBO_GLOBAL, ToneMapUnavailable, filterValue, hdrInfo, pickToneMapPath, placeboFilter, toneMapFilters, toneMapFor, toneMapGlobal, toneMapOn, toneMapTrialArgs, zscaleFilters, type ToneMap } from '../../src/main/tonemap';
import { SOFTWARE_HDR_ENCODER } from '../../src/main/export/hdrEncoder';
import { makeThumbnails } from '../../src/main/thumbnails';
import { reverseChunkArgs, reverseProxyName } from '../../src/main/reverseProxy';
import { makeHdrClip } from './hdrClips';
import { filterGraphFlagSync } from '../../src/main/export/target';

/**
 * HDR to SDR (src/main/tonemap.ts): one tone map for every SDR picture of an HDR file, libplacebo's,
 * with the standard zscale recipe where libplacebo cannot run. The
 * earlier custom recipe (1D LUTs, a colour matrix, ffmpeg's tonemap) is gone.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m43-hdr-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function run(tool: string, args: string[]): Buffer {
  const r = spawnSync(tool, args, { timeout: 180_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${tool} failed: ${String(r.stderr).slice(-800)}`);
  return r.stdout as Buffer;
}
/** Frame n of a file as small RGB bytes; with a tone map, the file is read through it from its first frame (as a copy is). */
function frameRgb(file: string, n: number, toneMap: ToneMap | null = null, size = '96:54'): Buffer {
  const vf = [...(toneMap?.filters ?? []), `select=eq(n\\,${n})`, `scale=${size}:flags=area:in_color_matrix=bt709:in_range=tv`, 'format=rgb24'];
  return run(ffmpeg!, ['-v', 'error', ...(toneMap?.global ?? []), '-i', file, '-vf', vf.join(','), '-frames:v', '1', '-f', 'rawvideo', '-']);
}
const meanDiff = (a: Buffer, b: Buffer) => {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
  return s / a.length;
};
const mean = (a: Buffer) => a.reduce((s, v) => s + v, 0) / a.length;

describe('the tone map call (main/tonemap.ts)', () => {
  it('is one libplacebo filter: hable, BT.709 out in limited range, everything else libplacebo\'s default', () => {
    expect(placeboFilter()).toBe('libplacebo=tonemapping=hable:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p');
    expect(toneMapFilters('libplacebo')).toEqual([placeboFilter(), 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv']);
    expect(toneMapGlobal('libplacebo')).toEqual(PLACEBO_GLOBAL);
    expect(PLACEBO_GLOBAL).toEqual(['-init_hw_device', 'vulkan=cutroomvk', '-filter_hw_device', 'cutroomvk']);
    // The export's: the same call with full colour resolution.
    expect(placeboFilter({ format: 'yuv444p' })).toBe(placeboFilter().replace('yuv420p', 'yuv444p'));
    // The preview copy's: the size in the same filter (short side 720, never larger than the file, even).
    const sized = toneMapFilters('libplacebo', { shortSide: 720 });
    expect(sized[0]).toBe("libplacebo=w='if(gte(iw,ih),-2,trunc(min(720,iw)/2)*2)':h='if(gte(iw,ih),trunc(min(720,ih)/2)*2,-2)':tonemapping=hable:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p");
    expect(sized[1]).toBe('setsar=1');
  });

  it('falls back to the standard zimg recipe (zscale + tonemap=hable), never to maths of its own', () => {
    expect(zscaleFilters()).toEqual(['zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv', 'format=yuv420p']);
    expect(toneMapGlobal('zscale')).toEqual([]);
    for (const path of ['libplacebo', 'zscale'] as const) {
      const all = [...toneMapFilters(path, { shortSide: 720 }), ...toneMapTrialArgs(path)].join(' ');
      expect(all).not.toMatch(/lut1d|colorchannelmixer|\.cube/);
    }
    expect(toneMapOn('zscale').key).not.toBe(toneMapOn('libplacebo').key);
  });
});

describe('which files are HDR', () => {
  it('reads HLG, PQ (with its peak), Dolby Vision 8.4 and 8.1, and an untagged Dolby Vision file; SDR is null', () => {
    expect(hdrFromStream({ color_transfer: 'bt709' })).toBeNull();
    expect(hdrFromStream(undefined)).toBeNull();
    expect(hdrFromStream({ color_transfer: 'arib-std-b67', color_primaries: 'bt2020' })).toEqual({ transfer: 'hlg', peak: 10 });
    expect(hdrFromStream({ color_transfer: 'smpte2084', side_data_list: [{ side_data_type: 'Content light level metadata', max_content: 4000 }] })).toEqual({ transfer: 'pq', peak: 40 });
    expect(hdrFromStream({ color_transfer: 'smpte2084', side_data_list: [{ side_data_type: 'Mastering display metadata', max_luminance: '10000000/10000' }] })).toEqual({ transfer: 'pq', peak: 10 });
    // iPhone: Dolby Vision 8.4 is an HLG picture with metadata.
    const dv84 = { color_transfer: 'arib-std-b67', side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_bl_signal_compatibility_id: 4 }] };
    expect(hdrFromStream(dv84)).toEqual({ transfer: 'hlg', peak: 10, dolbyVision: { profile: 8, compatibility: 4 } });
    expect(hdrFromStream({ side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_bl_signal_compatibility_id: 4 }] })?.transfer).toBe('hlg');
    expect(hdrFromStream({ side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_bl_signal_compatibility_id: 1 }] })?.transfer).toBe('pq');
    // Dolby Vision on an SDR base layer is SDR.
    expect(hdrFromStream({ color_transfer: 'bt709', side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_bl_signal_compatibility_id: 2 }] })).toBeNull();
    // The import probe marks them HDR too.
    const probed = parseProbe({ streams: [{ codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080, ...dv84 }], format: { duration: '3' } });
    expect(probed?.probe.hdr).toBe(true);
  });
});

describe('filters', () => {
  it('escapes a path for a filter graph: spaces, quotes, colons, commas and brackets', () => {
    expect(filterValue("/a b/it's:x,y[1];z\\w")).toBe("/a b/it\\\\\\'s\\\\:x\\,y\\[1\\]\\;z\\\\\\\\w");
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('HDR footage through ffmpeg', () => {
  let hlg10 = '';
  let hlg8 = '';
  let pq = '';
  let toneMap: ToneMap;
  /** The reference: the tone map straight on the original, read from its first frame (no copy, no export). */
  const reference = (file: string, n: number) => frameRgb(file, n, toneMap);
  beforeAll(async () => {
    hlg10 = join(dir, 'hlg10.mov');
    hlg8 = join(dir, 'hlg8-120.mov');
    pq = join(dir, 'pq10.mov');
    makeHdrClip(hlg10, { transfer: 'hlg', bits: 10, frames: 30 });
    // A phone HLG clip as some cameras write it: 8-bit HEVC, a 120 fps tag, with sound.
    makeHdrClip(hlg8, { transfer: 'hlg', bits: 8, fps: 120, frames: 120, sound: true });
    makeHdrClip(pq, { transfer: 'pq', bits: 10, frames: 30 });
    toneMap = (await toneMapFor(hlg10, ''))!;
  }, 120_000);

  it('ffprobe finds them HDR (hdrInfo), with a peak', async () => {
    expect(await hdrInfo(hlg10)).toEqual({ transfer: 'hlg', peak: 10 });
    expect(await hdrInfo(hlg8)).toEqual({ transfer: 'hlg', peak: 10 });
    expect(await hdrInfo(pq)).toEqual({ transfer: 'pq', peak: 10 });
  }, 120_000);

  it("this computer's ffmpeg runs a tone map path, and Cutroom's own ffmpeg runs libplacebo", async () => {
    const path = await pickToneMapPath();
    expect(['libplacebo', 'zscale']).toContain(path);
    // Cutroom's own build (macOS: ~/.cutroom/ffmpeg, scripts/build-ffmpeg-mac.sh) must draw with libplacebo.
    if (ffmpeg!.includes('.cutroom')) expect(path).toBe('libplacebo');
    expect(toneMap.path).toBe(path);
  }, 120_000);

  it('the picture is SDR with deep blacks and bright whites, for HLG (10 and 8 bits) and PQ', () => {
    for (const file of [hlg10, hlg8, pq]) {
      const px = frameRgb(file, 3, toneMap);
      // The neutral ramp along the bottom: black at the left, white at the right, never falling.
      const at = (x: number) => (px[(50 * 96 + x) * 3] + px[(50 * 96 + x) * 3 + 1] + px[(50 * 96 + x) * 3 + 2]) / 3;
      expect(at(0), file).toBeLessThan(45);
      expect(at(94), file).toBeGreaterThan(215);
      for (let x = 1; x < 95; x += 1) expect(at(x), `${file} at ${x}`).toBeGreaterThanOrEqual(at(x - 1) - 3);
      // Neutral stays neutral.
      expect(Math.abs(px[(50 * 96 + 48) * 3] - px[(50 * 96 + 48) * 3 + 2]), file).toBeLessThan(6);
    }
  }, 120_000);

  it('filmstrips and poster frames are tone-mapped by the same call (and cached apart from untone-mapped ones)', async () => {
    const mapped = await makeThumbnails({ realPath: hlg10, stamp: 's', interval: 0, still: true, cacheDir: join(dir, 'thumbs'), toneMap });
    const plain = await makeThumbnails({ realPath: hlg10, stamp: 's', interval: 0, still: true, cacheDir: join(dir, 'thumbs') });
    expect(mapped && plain).toBeTruthy();
    const jpg = (bytes: Uint8Array) => {
      const f = join(dir, `t-${Math.random().toString(36).slice(2)}.jpg`);
      writeFileSync(f, bytes);
      return run(ffmpeg!, ['-v', 'error', '-i', f, '-vf', 'scale=96:54:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-']);
    };
    const ref = reference(hlg10, 0);
    expect(meanDiff(jpg(mapped!.frames[0]), ref)).toBeLessThan(10);
    expect(meanDiff(jpg(plain!.frames[0]), ref)).toBeGreaterThan(15);
  }, 120_000);

  it("a reversed HDR clip's preview copy is SDR by the same call (H.264); the export's master copy stays ten-bit HDR", () => {
    const hdr = { encoder: SOFTWARE_HDR_ENCODER };
    const preview = reverseChunkArgs('/in.mov', 0, 30, 30, '/out.mp4', false, null, toneMap);
    const vf = preview[preview.indexOf('-vf') + 1];
    // (Small first: `reverse` holds the whole chunk in memory.)
    expect(vf).toContain(`${toneMapFilters(toneMap.path, { shortSide: 540 }).join(',')},format=yuv420p,reverse`);
    expect(preview).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...toneMap.global]));
    const master = reverseChunkArgs('/in.mov', 0, 30, 30, '/out.mp4', true, hdr, toneMap);
    expect(master.join(' ')).not.toMatch(/tonemap|libplacebo|zscale/);
    expect(master).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-pix_fmt', 'yuv420p10le']));
    // Their cache names differ, and from an SDR file's.
    const r = { path: '/in.mov', stamp: 's', in: 0, out: 30, fps: 30 };
    expect(new Set([reverseProxyName(r), reverseProxyName({ ...r, toneMap }), reverseProxyName({ ...r, quality: 'master', hdr, toneMap })]).size).toBe(3);
    // SDR footage: H.264, 8-bit, as before.
    expect(reverseChunkArgs('/in.mov', 0, 30, 30, '/out.mp4')).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-pix_fmt', 'yuv420p']));
  });

  /** An SDR export of one clip of `file` through the real plan, with the given tone map. */
  const exportSdr = (file: string, frames: number, tm: ToneMap): string => {
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: 480, height: 270, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'm1', path: file, name: 'hdr.mov', kind: 'video', probe: { durationSec: 1, hasVideo: true, hasAudio: false, width: 480, height: 270, fps: 30, hdr: true }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm1', start: 0, in: 0, out: frames } });
    const workDir = join(dir, `work-${Math.random().toString(36).slice(2)}`);
    mkdirSync(workDir, { recursive: true });
    const out = join(workDir, 'out.mp4');
    const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
    const plan = buildExportPlan(ed.doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, toneMaps: new Map([['m1', toneMapOn(tm.path, { format: 'yuv444p' }).filters]]), toneMapGlobal: tm.global }, out);
    const runs = planRuns(plan);
    expect(runs.some((r) => r.files.some((f) => f.content.includes(tm.path === 'libplacebo' ? 'libplacebo=tonemapping=hable' : 'tonemap=tonemap=hable')))).toBe(true);
    expect(runs.some((r) => r.files.some((f) => /lut1d|colorchannelmixer=rr/.test(f.content)))).toBe(false);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    for (const step of runs) for (const f of step.files) writeFileSync(f.path, f.content);
    for (const step of runs) run(ffmpeg!, step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')));
    return out;
  };

  it('the SDR export runs the same call and matches the reference (under 3 of 255)', () => {
    for (const [file, frames] of [[hlg10, 30], [pq, 30]] as const) {
      const out = exportSdr(file, frames, toneMap);
      for (const n of [5, 25]) expect(meanDiff(frameRgb(out, n), reference(file, n)), `${file} frame ${n}`).toBeLessThan(3);
      expect(mean(frameRgb(out, 5))).toBeGreaterThan(0);
    }
  }, 120_000);

  describe('where libplacebo cannot run', () => {
    afterAll(() => {
      delete process.env.CUTROOM_TONEMAP;
      allowToolOverride(false);
    });

    it('the zscale path is picked, logged, and gives an SDR picture close to libplacebo\'s; with neither, HDR is refused, never mapped with maths of our own', async () => {
      allowToolOverride(true);
      process.env.CUTROOM_TONEMAP = 'zscale';
      const path = await pickToneMapPath();
      // (An ffmpeg without zimg has no fallback: then there is none, which is the second half of this test.)
      if (path === 'zscale') {
        const fallback = (await toneMapFor(hlg10, ''))!;
        expect(fallback.path).toBe('zscale');
        expect(fallback.global).toEqual([]);
        expect(fallback.filters.join(',')).toContain('zscale=t=linear:npl=100');
        const px = frameRgb(hlg10, 3, fallback);
        const at = (x: number) => (px[(50 * 96 + x) * 3] + px[(50 * 96 + x) * 3 + 1] + px[(50 * 96 + x) * 3 + 2]) / 3;
        expect(at(0)).toBeLessThan(70);
        expect(at(94)).toBeGreaterThan(200);
        // The same family of picture (both hable), not the same numbers.
        expect(meanDiff(px, frameRgb(hlg10, 3, toneMap))).toBeLessThan(40);
        // The export takes the fallback's filters too, with no Vulkan device asked for.
        const out = exportSdr(hlg10, 30, fallback);
        expect(meanDiff(frameRgb(out, 5), frameRgb(hlg10, 5, fallback))).toBeLessThan(3);
      } else expect(path).toBeNull();
      process.env.CUTROOM_TONEMAP = 'none';
      expect(await pickToneMapPath()).toBeNull();
      await expect(toneMapFor(hlg10, '')).rejects.toBeInstanceOf(ToneMapUnavailable);
      // An SDR file needs no tone map, whatever the computer.
      expect(await toneMapFor(join(dir, 'missing.mov'), '')).toBeNull();
    }, 120_000);
  });
});
