import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findTool } from '../../src/main/ffprobe';
import { cleanProxyLeftovers, isOwnCacheFile, pruneProxies } from '../../src/main/reverseProxy';
import {
  SDR_PREVIEW_NAME,
  SOFTWARE_PREVIEW_ENCODER,
  makeSdrPreview,
  pickAudio,
  pickPreviewEncoder,
  previewBitrate,
  previewHardwareCandidates,
  previewHardwareEncoder,
  previewLadder,
  previewTrialArgs,
  progressSeconds,
  sdrPreviewArgs,
  sdrPreviewName,
  sizedToneMap,
} from '../../src/main/sdrPreview';
import { SdrPreviewQueue, type SdrCheck, type SdrCopyFailure } from '../../src/main/sdrPreviewQueue';
import { pickToneMapPath, toneMapFilters, toneMapFor, toneMapGlobal, toneMapOn, type ToneMap } from '../../src/main/tonemap';
import { etaWords, sdrPreviewLine, sdrPreviewOrder, type SdrPreviewUpdate } from '../../src/shared/sdrPreview';
import type { Clip } from '../../src/core/types';
import { makeHdrClip } from './hdrClips';

/**
 * HDR footage plays at once with the quick look while a small exact
 * SDR copy is made in the background, one file at a time, near the playhead first.
 */

const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m61-sdr-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await tick(20);
  }
  return check();
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('the order copies are made in (shared/sdrPreview.ts)', () => {
  const media = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, path: `/m/${id}.mov`, kind: 'video' as const }));
  const clip = (mediaId: string, start: number, duration: number) => ({ id: `c-${mediaId}-${start}`, mediaId, start, duration, in: 0, out: duration }) as unknown as Clip;
  const doc = { media: [...media, { id: 's', path: '/m/song.mp3', kind: 'audio' as const }], clips: [clip('a', 0, 100), clip('b', 100, 100), clip('c', 200, 100), clip('s', 0, 300)] };

  it('the clip under the playhead first, then the other clips by distance, then files only in the bin', () => {
    expect(sdrPreviewOrder(doc, 0)).toEqual(['/m/a.mov', '/m/b.mov', '/m/c.mov', '/m/d.mov', '/m/e.mov']);
    expect(sdrPreviewOrder(doc, 250)).toEqual(['/m/c.mov', '/m/b.mov', '/m/a.mov', '/m/d.mov', '/m/e.mov']);
    expect(sdrPreviewOrder(doc, 150)[0]).toBe('/m/b.mov');
  });

  it('lists each file once (the nearest of its clips counts), only videos, and none that cannot be read', () => {
    const twice = { media, clips: [clip('a', 0, 100), clip('b', 100, 100), clip('a', 200, 100)] };
    expect(sdrPreviewOrder(twice, 290)).toEqual(['/m/a.mov', '/m/b.mov', '/m/c.mov', '/m/d.mov', '/m/e.mov']);
    expect(sdrPreviewOrder(doc, 0, (p) => p === '/m/a.mov')).toEqual(['/m/b.mov', '/m/c.mov', '/m/d.mov', '/m/e.mov']);
  });

  it('says the overall line in plain words, and nothing when there is nothing to make', () => {
    expect(sdrPreviewLine({ total: 12, ready: 2, failed: 0, etaSec: 236 })).toBe('Preparing 3 of 12 clips · about 4 min left');
    expect(sdrPreviewLine({ total: 12, ready: 0, failed: 0, etaSec: null })).toBe('Preparing 1 of 12 clips');
    expect(sdrPreviewLine({ total: 1, ready: 0, failed: 0, etaSec: 22 })).toBe('Preparing 1 of 1 clip · about 30 s left');
    expect(sdrPreviewLine({ total: 12, ready: 12, failed: 0, etaSec: null })).toBe('');
    expect(sdrPreviewLine({ total: 0, ready: 0, failed: 0, etaSec: null })).toBe('');
    expect(sdrPreviewLine({ total: 3, ready: 2, failed: 1, etaSec: null })).toMatch(/^Couldn't prepare 1 clip/);
    expect(etaWords(3)).toBe('about 10 s left');
    expect(etaWords(null)).toBe('');
  });
});

describe('the copy queue (sdrPreviewQueue.ts)', () => {
  /** A queue whose checks and copies are finished by the test. */
  function rig(o: { sdr?: string[]; cached?: string[]; max?: number } = {}) {
    const updates: SdrPreviewUpdate[] = [];
    const copies: { path: string; signal: AbortSignal; progress(d: number): void; finish(r: { path: string } | { failed: SdrCopyFailure }): void }[] = [];
    const checks: string[] = [];
    let clock = 0;
    let holdChecks: { path: string; go(): void }[] | null = null;
    const q = new SdrPreviewQueue<{ n: number }>(
      {
        check: async (path): Promise<SdrCheck<{ n: number }>> => {
          checks.push(path);
          if (holdChecks) await new Promise<void>((go) => holdChecks!.push({ path, go }));
          if (o.sdr?.includes(path)) return { hdr: false };
          return { hdr: true, durationSec: 60, ctx: { n: 1 }, ...(o.cached?.includes(path) ? { ready: `/proxies/${path.slice(1)}.mp4` } : {}) };
        },
        copy: (path, _ctx, signal, progress) => new Promise((finish) => copies.push({ path, signal, progress, finish })),
      },
      (u) => updates.push(u),
      { max: o.max, now: () => clock },
    );
    return {
      q,
      updates,
      copies,
      checks,
      advance: (ms: number) => (clock += ms),
      hold: () => (holdChecks = []),
      release: (only?: string) => {
        const waiting = holdChecks ?? [];
        if (only) {
          waiting.find((w) => w.path === only)?.go();
          holdChecks = waiting.filter((w) => w.path !== only);
          return;
        }
        holdChecks = null;
        for (const w of waiting) w.go();
      },
      state: (path: string) => q.snapshot().states.find((s) => s.path === path),
    };
  }

  it('makes one copy at a time, in the order asked; waiting files say "waiting", never a stuck 0%', async () => {
    const r = rig();
    r.q.want(['/a', '/b', '/c']);
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/a']);
    expect(r.q.snapshot().states.map((s) => [s.path, s.status])).toEqual([['/a', 'preparing'], ['/b', 'waiting'], ['/c', 'waiting']]);
    r.copies[0].finish({ path: '/proxies/a.mp4' });
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/a', '/b']);
    expect(r.state('/a')).toMatchObject({ status: 'ready', proxy: '/proxies/a.mp4', done: 1 });
  });

  it('a new order (the playhead moved) decides which copy is next; the running one is not interrupted', async () => {
    const r = rig();
    r.q.want(['/a', '/b', '/c', '/d']);
    await tick();
    r.q.want(['/d', '/c', '/a', '/b']);
    await tick();
    expect(r.copies[0].signal.aborted).toBe(false);
    r.copies[0].finish({ path: '/proxies/a.mp4' });
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/a', '/d']);
    expect(r.q.snapshot().states.map((s) => s.path)).toEqual(['/d', '/c', '/a', '/b']);
  });

  it('a file whose check is quicker never goes ahead of an earlier file that is still being checked', async () => {
    const r = rig({ sdr: ['/plain'] });
    r.hold();
    r.q.want(['/plain', '/a', '/b']);
    r.release('/b');
    await tick();
    expect(r.copies).toEqual([]);
    expect(r.q.snapshot().summary.checking).toBe(2);
    r.release('/plain');
    await tick();
    expect(r.copies).toEqual([]);
    r.release('/a');
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/a']);
    expect(r.q.snapshot().summary.checking).toBe(0);
  });

  it('files that are not HDR are never listed or copied; a copy made before is ready at once, also while another is made', async () => {
    const r = rig({ sdr: ['/plain'], cached: ['/kept'] });
    r.q.want(['/a', '/plain', '/kept']);
    await tick();
    expect(r.q.snapshot().states.map((s) => [s.path, s.status])).toEqual([['/a', 'preparing'], ['/kept', 'ready']]);
    expect(r.state('/kept')?.proxy).toBe('/proxies/kept.mp4');
    expect(r.q.snapshot().summary).toMatchObject({ total: 2, ready: 1, failed: 0 });
  });

  it('every file gets its entry as the request arrives: a file dropped while it is still checked is never copied', async () => {
    const r = rig();
    r.hold();
    r.q.want(['/a', '/b']);
    expect(r.q.active).toBe(2); // before anything was awaited
    r.q.want(['/b']);
    r.release();
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/b']);
    expect(r.state('/a')).toBeUndefined();
  });

  it('a file left out of the next request is cancelled, also while its copy runs; the next one starts', async () => {
    const r = rig();
    r.q.want(['/a', '/b']);
    await tick();
    r.q.want(['/b']);
    expect(r.copies[0].signal.aborted).toBe(true);
    r.copies[0].finish({ failed: 'stopped' });
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/a', '/b']);
    expect(r.q.snapshot().states.map((s) => s.path)).toEqual(['/b']);
    r.q.cancelAll();
    expect(r.copies[1].signal.aborted).toBe(true);
    expect(r.q.active).toBe(0);
  });

  it('a file that cannot be read yet is forgotten, and checked again with the next request', async () => {
    let granted = false;
    const copies: string[] = [];
    const q = new SdrPreviewQueue<null>(
      {
        check: async () => (granted ? { hdr: true, durationSec: 1, ctx: null } : { hdr: false, again: true }),
        copy: async (path) => {
          copies.push(path);
          return { path: '/proxies/x.mp4' };
        },
      },
      () => undefined,
    );
    q.want(['/a']);
    await tick();
    expect(q.snapshot().summary.checking).toBe(0);
    granted = true;
    q.want(['/a']);
    await tick();
    expect(copies).toEqual(['/a']);
  });

  it('takes at most its cap of files; asking twice for a file makes one entry', async () => {
    const r = rig({ max: 3 });
    r.q.want(['/a', '/a', '/b', '/c', '/d', '/e']);
    await tick();
    expect(r.checks).toEqual(['/a', '/b', '/c']);
    expect(r.q.snapshot().states).toHaveLength(3);
    r.q.want(['/a', '/b', '/c']);
    await tick();
    expect(r.checks).toHaveLength(3);
  });

  it('progress only goes forwards, and the time left comes from the measured speed', async () => {
    const r = rig();
    r.q.want(['/a', '/b', '/c']);
    await tick();
    expect(r.q.snapshot().summary.etaSec).toBeNull(); // nothing measured yet
    r.advance(3000);
    r.copies[0].progress(0.5);
    r.copies[0].progress(0.3);
    expect(r.state('/a')?.done).toBe(0.5);
    // 30 s of footage in 3 s: 10x. Left: 30 s + 60 s + 60 s of footage = 15 s.
    expect(r.q.snapshot().summary.etaSec).toBeCloseTo(15, 5);
    r.advance(3000);
    r.copies[0].finish({ path: '/proxies/a.mp4' });
    await tick();
    expect(r.q.snapshot().summary).toMatchObject({ total: 3, ready: 1 });
    expect(r.q.snapshot().summary.etaSec).toBeCloseTo(12, 5);
    expect(r.updates.length).toBeGreaterThan(2);
  });

  it('a failed copy is tried once more by itself, after the others; then it says failed, and Try again runs it again', async () => {
    const r = rig();
    r.q.want(['/a', '/b']);
    await tick();
    r.copies[0].finish({ failed: 'failed' });
    await tick();
    expect(r.state('/a')?.status).toBe('waiting');
    expect(r.copies.map((c) => c.path)).toEqual(['/a', '/b']);
    r.copies[1].finish({ path: '/proxies/b.mp4' });
    await tick();
    expect(r.copies.map((c) => c.path)).toEqual(['/a', '/b', '/a']);
    r.copies[2].finish({ failed: 'failed' });
    await tick();
    expect(r.state('/a')).toMatchObject({ status: 'failed', problem: 'failed' });
    expect(r.q.snapshot().summary).toMatchObject({ total: 2, ready: 1, failed: 1 });
    r.q.retry();
    await tick();
    expect(r.copies).toHaveLength(4);
    r.copies[3].finish({ path: '/proxies/a.mp4' });
    await tick();
    expect(r.state('/a')?.status).toBe('ready');
  });

  it('a copy with no room on disk fails at once ("space"), and the queue goes on', async () => {
    const r = rig();
    r.q.want(['/a', '/b']);
    await tick();
    r.copies[0].finish({ failed: 'space' });
    await tick();
    expect(r.state('/a')).toMatchObject({ status: 'failed', problem: 'space' });
    expect(r.copies.map((c) => c.path)).toEqual(['/a', '/b']);
  });
});

describe('how the copy is encoded (sdrPreview.ts)', () => {
  it('lists hardware encoders by system, never by device, and falls back to software', () => {
    expect(previewHardwareCandidates('darwin')).toEqual(['h264_videotoolbox']);
    expect(previewHardwareCandidates('win32')).toEqual(['h264_nvenc', 'h264_qsv']);
    expect(previewHardwareCandidates('linux')).toEqual(['h264_nvenc', 'h264_qsv', 'h264_vaapi']);
    const vt = previewHardwareEncoder('h264_videotoolbox')!;
    // Hardware decode and encode, then the same encoder with software decoding, then all in software.
    expect(previewLadder(vt).map((e) => [e.name, e.decode.join(' ')])).toEqual([['h264_videotoolbox', '-hwaccel videotoolbox'], ['h264_videotoolbox', ''], ['libx264', '']]);
    expect(previewLadder(SOFTWARE_PREVIEW_ENCODER)).toEqual([SOFTWARE_PREVIEW_ENCODER]);
    expect(previewHardwareEncoder('h264_nvenc')!.decode).toEqual(['-hwaccel', 'cuda']);
    expect(previewHardwareEncoder('h264_qsv')!.decode).toEqual(['-hwaccel', 'qsv']);
    const vaapi = previewHardwareEncoder('h264_vaapi')!;
    expect(vaapi.decode).toEqual(['-hwaccel', 'vaapi']);
    expect(vaapi.filters).toEqual(['format=nv12', 'hwupload']);
    expect(previewTrialArgs(vaapi).join(' ')).toContain('-vaapi_device /dev/dri/renderD128');
    expect(previewBitrate(720 * 1280)).toBeGreaterThan(3_500_000);
    expect(previewBitrate(720 * 1280)).toBeLessThan(4_500_000);
    expect(SOFTWARE_PREVIEW_ENCODER.codec(1).join(' ')).toMatch(/libx264 -preset veryfast/);
  });

  it("is made by THE tone map call with the size in it, on the hardware decoder and encoder, and keeps every frame's time", () => {
    const toneMap = toneMapOn('libplacebo');
    const sized = sizedToneMap(toneMap);
    expect(sized).toEqual(toneMapFilters('libplacebo', { shortSide: 720 }));
    expect(sized[0]).toMatch(/^libplacebo=w='if\(gte\(iw,ih\),-2,trunc\(min\(720,iw\)\/2\)\*2\)':h=.*:tonemapping=hable:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p$/);
    const args = sdrPreviewArgs('/in.mov', '/out.mp4', toneMap, null, previewHardwareEncoder('h264_videotoolbox'));
    expect(args).toEqual(expect.arrayContaining(['-fps_mode', 'passthrough', '-enc_time_base', 'demux', '-bf', '0', '-hwaccel', 'videotoolbox', '-c:v', 'h264_videotoolbox', '-init_hw_device', 'vulkan=cutroomvk', '-filter_hw_device', 'cutroomvk']));
    expect(args.indexOf('-hwaccel')).toBeLessThan(args.indexOf('-i'));
    expect(args.indexOf('-init_hw_device')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-vf') + 1]).toContain('setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv');
    expect(args.join(' ')).not.toMatch(/lut1d|colorchannelmixer|\.cube/);
    // The fallback: the same arguments with the zscale filters and no Vulkan device.
    const fallback = sdrPreviewArgs('/in.mov', '/out.mp4', toneMapOn('zscale'), null);
    expect(fallback).not.toContain('-init_hw_device');
    expect(fallback[fallback.indexOf('-vf') + 1]).toMatch(/^scale=w='if\(gte\(iw,ih\),-2,.*,zscale=t=linear:npl=100,/);
    expect(() => sdrPreviewArgs('in.mov', '/out.mp4', toneMap, null)).toThrow();
    expect(SDR_PREVIEW_NAME.test(sdrPreviewName({ path: '/in.mov', stamp: 's', toneMap }))).toBe(true);
    expect(sdrPreviewName({ path: '/in.mov', stamp: 's', toneMap })).not.toBe(sdrPreviewName({ path: '/in.mov', stamp: 't', toneMap }));
    // A copy made by the fallback is another file than one made by libplacebo.
    expect(sdrPreviewName({ path: '/in.mov', stamp: 's', toneMap })).not.toBe(sdrPreviewName({ path: '/in.mov', stamp: 's', toneMap: toneMapOn('zscale') }));
  });

  it('keeps a sound Chromium plays (copied), else makes the first one AAC', () => {
    expect(pickAudio([{ index: 1, codec_name: 'eac3' }, { index: 2, codec_name: 'aac' }])).toEqual({ map: '0:a:1', copy: true });
    expect(pickAudio([{ index: 1, codec_name: 'eac3' }])).toEqual({ map: '0:a:0', copy: false });
    expect(pickAudio([])).toBeNull();
    expect(progressSeconds('frame=10\nout_time_us=1500000\n')).toBe(1.5);
    expect(progressSeconds('frame=10\n')).toBeNull();
  });

  it.skipIf(!ffmpeg)('the copy is at most 720 on its short side, whatever the shape (a 4K portrait phone clip becomes 720 x 1280)', async () => {
    const path = await pickToneMapPath();
    expect(path).not.toBeNull();
    const size = sizedToneMap({ path: path! }).slice(0, path === 'libplacebo' ? 2 : 1).join(',');
    const dims = (s: string) => {
      const r = spawnSync(ffmpeg!, ['-hide_banner', ...toneMapGlobal(path!), '-f', 'lavfi', '-i', `color=black:s=${s}:d=0.04`, '-vf', size, '-frames:v', '1', '-f', 'null', '-'], { timeout: 60_000 });
      return /Stream #0:0.*?, (\d+x\d+)/.exec(String(r.stderr).split('Output #0')[1] ?? '')?.[1];
    };
    expect(dims('2160x3840')).toBe('720x1280');
    expect(dims('3840x2160')).toBe('1280x720');
    expect(dims('1440x1920')).toBe('720x960');
    expect(dims('640x360')).toBe('640x360');
  }, 120_000);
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
const probeJson = (file: string, entries: string, select = 'v:0') =>
  JSON.parse(run(ffprobe!, ['-v', 'error', '-select_streams', select, '-show_entries', entries, '-of', 'json', file]).toString()) as { streams?: Record<string, unknown>[]; packets?: { pts?: number }[] };

describe.skipIf(!ffmpeg || !ffprobe)('the copy through ffmpeg', () => {
  let hlg10 = '';
  let hlg8 = '';
  let pq = '';
  /** The reference: THE tone map straight on the original, read from its first frame (no copy, no export). */
  const reference = async (file: string, n: number) => frameRgb(file, n, (await toneMapFor(file, ''))!);
  beforeAll(() => {
    hlg10 = join(dir, 'hlg10.mov');
    hlg8 = join(dir, 'hlg8-120.mov');
    pq = join(dir, 'pq10.mov');
    makeHdrClip(hlg10, { transfer: 'hlg', bits: 10, frames: 30 });
    // A phone HLG clip as some cameras write it: 8-bit HEVC, a 120 fps tag, with sound.
    makeHdrClip(hlg8, { transfer: 'hlg', bits: 8, fps: 120, frames: 120, sound: true });
    makeHdrClip(pq, { transfer: 'pq', bits: 10, frames: 30 });
  }, 120_000);

  it('keeps every frame at its exact time, is tagged BT.709 like an SDR export, and has the export\'s colours: in software and with the encoder picked here', async () => {
    const picked = await pickPreviewEncoder();
    const encoders = picked.hardware ? [SOFTWARE_PREVIEW_ENCODER, picked] : [SOFTWARE_PREVIEW_ENCODER];
    for (const encoder of encoders) {
      for (const file of [hlg10, hlg8, pq]) {
        const toneMap = (await toneMapFor(file, 's'))!;
        const seen: number[] = [];
        const made = await makeSdrPreview({ path: file, stamp: 's', toneMap, durationSec: 1, width: 480, height: 270 }, join(dir, `proxies-${encoder.name}`), (d) => seen.push(d), undefined, { encoder });
        expect(made, `${encoder.name} ${file}`).toHaveProperty('path');
        const copy = (made as { path: string; encoder: string }).path;
        // Made the way asked for (no silent fall to the next way).
        expect((made as { encoder: string }).encoder.startsWith(encoder.name)).toBe(true);
        // Progress only goes forwards and ends at 1.
        expect(seen).toEqual([...seen].sort((a, b) => a - b));
        expect(seen.at(-1)).toBe(1);
        const pts = (f: string) => (probeJson(f, 'packet=pts').packets ?? []).map((p) => Number(p.pts)).sort((a, b) => a - b);
        const tb = (f: string) => String(probeJson(f, 'stream=time_base').streams?.[0].time_base);
        // Same frames, same times (in the same time base): the preview can switch to the copy at the same frame.
        expect(tb(copy)).toBe(tb(file));
        expect(pts(copy)).toEqual(pts(file));
        const v = probeJson(copy, 'stream=codec_name,color_transfer,color_primaries,color_space,color_range,pix_fmt,has_b_frames').streams![0];
        expect(v).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709', color_range: 'tv', pix_fmt: 'yuv420p', has_b_frames: 0 });
        for (const n of [3, 20]) expect(meanDiff(frameRgb(copy, n), await reference(file, n)), `${encoder.name} ${file} frame ${n}`).toBeLessThan(4);
        // The file as it is, is far off (what a tone map is for).
        expect(meanDiff(frameRgb(file, 3), await reference(file, 3))).toBeGreaterThan(10);
      }
    }
    // The sound comes along (AAC is copied as it is); a copy made before is reused.
    const toneMap = (await toneMapFor(hlg8, 's'))!;
    const again = await makeSdrPreview({ path: hlg8, stamp: 's', toneMap, durationSec: 1 }, join(dir, 'proxies-libx264'), () => undefined);
    expect(again).toMatchObject({ encoder: 'kept' });
    expect(probeJson((again as { path: string }).path, 'stream=codec_name', 'a').streams?.[0].codec_name).toBe('aac');
  }, 300_000);

  it('falls to the next way when one fails (an encoder this ffmpeg does not have), and fails only when all do', async () => {
    const toneMap = (await toneMapFor(hlg10, 'f'))!;
    const broken = { name: 'h264_nothere', hardware: true, global: [], decode: ['-hwaccel', 'nothere'], filters: [], codec: () => ['-c:v', 'h264_nothere'] };
    const made = await makeSdrPreview({ path: hlg10, stamp: 'f', toneMap, durationSec: 1 }, join(dir, 'p-fall'), () => undefined, undefined, { encoder: broken });
    expect(made).toMatchObject({ encoder: 'libx264' });
    const none = await makeSdrPreview({ path: join(dir, 'missing.mov'), stamp: 'f', toneMap, durationSec: 1 }, join(dir, 'p-fall'), () => undefined, undefined, { encoder: SOFTWARE_PREVIEW_ENCODER });
    expect(none).toEqual({ failed: 'failed' });
    expect(readdirSync(join(dir, 'p-fall')).filter((n) => !SDR_PREVIEW_NAME.test(n))).toEqual([]);
  }, 120_000);

  it('a copy cancelled before it starts, or while its sound is probed, never starts ffmpeg', async () => {
    const toneMap = (await toneMapFor(hlg10, 'a'))!;
    const out = join(dir, 'p1');
    const before = new AbortController();
    before.abort();
    expect(await makeSdrPreview({ path: hlg10, stamp: 'a', toneMap, durationSec: 1 }, out, () => undefined, before.signal)).toEqual({ failed: 'stopped' });
    const during = new AbortController();
    const job = makeSdrPreview({ path: hlg10, stamp: 'b', toneMap, durationSec: 1 }, out, () => undefined, during.signal);
    during.abort();
    expect(await job).toEqual({ failed: 'stopped' });
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('a copy cancelled while ffmpeg runs stops at once and leaves nothing; its pid file names the running ffmpeg', async () => {
    const toneMap = (await toneMapFor(hlg8, 'c'))!;
    const out = join(dir, 'p2');
    const ac = new AbortController();
    // -re: as long as the clip, so it is surely still running.
    const job = makeSdrPreview({ path: hlg8, stamp: 'c', toneMap, durationSec: 1 }, out, () => undefined, ac.signal, { slow: true, encoder: SOFTWARE_PREVIEW_ENCODER });
    expect(await waitFor(() => existsSync(out) && readdirSync(out).some((n) => n.endsWith('.part.pid')))).toBe(true);
    const pid = Number(readFileSync(join(out, readdirSync(out).find((n) => n.endsWith('.pid'))!), 'utf8'));
    expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    ac.abort();
    expect(await job).toEqual({ failed: 'stopped' });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(await waitFor(() => !alive(pid))).toBe(true);
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);

  it('a copy past its size budget is refused ("space") and removed', async () => {
    const toneMap = (await toneMapFor(hlg10, 'd'))!;
    const out = join(dir, 'p3');
    expect(await makeSdrPreview({ path: hlg10, stamp: 'd', toneMap, durationSec: 1 }, out, () => undefined, undefined, { maxBytes: 8000, encoder: SOFTWARE_PREVIEW_ENCODER })).toEqual({ failed: 'space' });
    expect(readdirSync(out)).toEqual([]);
    expect(await makeSdrPreview({ path: hlg10, stamp: 'd', toneMap, durationSec: 1 }, out, () => undefined, undefined, { maxBytes: 50 * 1024 * 1024, encoder: SOFTWARE_PREVIEW_ENCODER })).toHaveProperty('path');
  }, 120_000);

  it('a link someone put where a copy would be is never reused or followed', async () => {
    const toneMap = (await toneMapFor(hlg10, 'e'))!;
    const out = join(dir, 'p4');
    const made = await makeSdrPreview({ path: hlg10, stamp: 'e', toneMap, durationSec: 1 }, out, () => undefined, undefined, { encoder: SOFTWARE_PREVIEW_ENCODER });
    const path = (made as { path: string }).path;
    rmSync(path);
    writeFileSync(join(dir, 'planted.txt'), 'x');
    symlinkSync(join(dir, 'planted.txt'), path);
    expect(isOwnCacheFile(path, out)).toBe(false);
    const again = await makeSdrPreview({ path: hlg10, stamp: 'e', toneMap, durationSec: 1 }, out, () => undefined, undefined, { encoder: SOFTWARE_PREVIEW_ENCODER });
    expect(again).toMatchObject({ encoder: 'libx264' });
    expect(isOwnCacheFile((again as { path: string }).path, out)).toBe(true);
    expect(readFileSync(join(dir, 'planted.txt'), 'utf8')).toBe('x');
  }, 120_000);
});

describe('the proxies folder', () => {
  it('keeps the copies under their cap (least recently used first, never one in use), apart from the reversed copies', () => {
    const proxies = join(dir, 'cap');
    mkdirSync(proxies, { recursive: true });
    const names = ['1', '2', '3'].map((c) => `preview-${c.repeat(32)}.mp4`);
    names.forEach((name, i) => {
      writeFileSync(join(proxies, name), Buffer.alloc(1000));
      utimesSync(join(proxies, name), new Date(2026, 0, 1 + i), new Date(2026, 0, 1 + i));
    });
    const reversed = `reverse-${'9'.repeat(32)}.mp4`;
    writeFileSync(join(proxies, reversed), Buffer.alloc(5000));
    // Room for two: the oldest goes, unless this session uses it.
    pruneProxies(proxies, new Set([join(proxies, names[0])]), 2000, SDR_PREVIEW_NAME);
    expect(readdirSync(proxies).sort()).toEqual([names[0], names[2], reversed].sort());
  });

  it.skipIf(!ffmpeg || process.platform === 'win32')('at the next start, a copy an earlier session left unfinished is removed and its ffmpeg stopped; finished copies stay', async () => {
    const proxies = join(dir, 'left');
    mkdirSync(proxies, { recursive: true });
    const keep = `preview-${'a'.repeat(32)}.mp4`;
    const part = join(proxies, `preview-${'b'.repeat(32)}.mp4.part`);
    writeFileSync(join(proxies, keep), 'x');
    // An ffmpeg still writing the unfinished copy (as after a crash).
    const child = spawn(ffmpeg!, ['-v', 'error', '-y', '-re', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=10', '-t', '60', '-f', 'mp4', part], { stdio: 'ignore' });
    writeFileSync(`${part}.pid`, String(child.pid));
    await waitFor(() => existsSync(part));
    writeFileSync(join(proxies, `sdr-${'c'.repeat(32)}.mp4`), 'old');
    cleanProxyLeftovers(proxies);
    expect(await waitFor(() => !alive(child.pid!) || child.exitCode !== null || child.signalCode !== null)).toBe(true);
    expect(readdirSync(proxies)).toEqual([keep]);
  }, 60_000);
});
