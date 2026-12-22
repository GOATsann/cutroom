import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  appleBitrate,
  appleHelperKey,
  appleHelperRoot,
  appleProgressSeconds,
  appleRetagArgs,
  buildAppleHelper,
  findAppleHelper,
  frameTimes,
  sameFrameTimes,
  setAppleHelperPlaces,
  type AppleHelper,
} from '../../src/main/appleCopy';
import { allowToolOverride, findTool } from '../../src/main/ffprobe';
import { SDR_PREVIEW_NAME, SOFTWARE_PREVIEW_ENCODER, makeSdrPreview, sdrPreviewName } from '../../src/main/sdrPreview';
import { toneMapFor, toneMapOn } from '../../src/main/tonemap';
import { makeHdrClip } from './hdrClips';

/**
 * On macOS the preview's SDR copy of an HDR file is made by Apple's
 * own engine (a small Swift helper), tagged sRGB, with exactly the original's frame times; and by
 * libplacebo whenever the helper is missing, fails, or its timing is not exact.
 */

const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');
const SOURCE = resolve(__dirname, '../../native/mac/cutroom-sdrcopy.swift');
const mac = process.platform === 'darwin';
const hasSwift = mac && existsSync('/usr/bin/swiftc') && spawnSync('/usr/bin/xcode-select', ['-p']).status === 0;

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m61-apple-'));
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
const probeJson = (file: string, entries: string, select = 'v:0') => {
  const r = spawnSync(ffprobe!, ['-v', 'error', '-select_streams', select, '-show_entries', entries, '-of', 'json', file], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(String(r.stdout)) as { streams?: Record<string, unknown>[]; packets?: { pts?: number }[] };
};

describe('the pieces of the Apple copy (appleCopy.ts)', () => {
  it('reads the helper\'s progress lines and nothing else', () => {
    expect(appleProgressSeconds('progress 12.345')).toBe(12.345);
    expect(appleProgressSeconds('progress 0.000\r')).toBe(0);
    expect(appleProgressSeconds('done frames 1056 size 720x964')).toBeNull();
    expect(appleProgressSeconds('progress -1')).toBeNull();
    expect(appleProgressSeconds('progress 1e9x')).toBeNull();
  });

  it('copies the picture as it is with the sRGB tag in the stream and the container, and takes the sound from the original', () => {
    const args = appleRetagArgs('/c/v.part', '/o/clip.mov', '/c/out.part', { map: '0:a:1', copy: true });
    const s = args.join(' ');
    expect(s).toContain('-c:v copy');
    expect(s).toContain('-bsf:v h264_metadata=transfer_characteristics=13');
    expect(s).toContain('-color_trc iec61966-2-1');
    expect(s).toContain('-color_primaries bt709');
    // The sound is the second input's (the original), the same stream that was picked.
    expect(s).toContain('-i file:/c/v.part');
    expect(s).toContain('-i file:/o/clip.mov');
    expect(s).toContain('-map 0:v:0 -map 1:a:1');
    expect(s).toContain('-c:a copy');
    expect(args.at(-1)).toBe('file:/c/out.part');
    // Never an encoder for the picture: nothing here can change a frame or its time.
    expect(s).not.toMatch(/libx264|videotoolbox|-vf|-r /);
    const silent = appleRetagArgs('/c/v.part', '/o/clip.mov', '/c/out.part', null).join(' ');
    expect(silent).not.toContain('/o/clip.mov');
    expect(silent).not.toContain('-c:a');
    expect(appleRetagArgs('/c/v.part', '/o/clip.mov', '/c/out.part', { map: '0:a:0', copy: false }).join(' ')).toContain('-c:a aac');
    expect(() => appleRetagArgs('v.part', '/o/clip.mov', '/c/out.part', null)).toThrow();
  });

  it('frame timing is exact or it is not the same: a missing frame, a moved frame, another time base', () => {
    const original = { timeBase: '1/19200', pts: [0, 640, 1280, 2080, 2688] };
    expect(sameFrameTimes(original, { timeBase: '1/19200', pts: [0, 640, 1280, 2080, 2688] })).toBe(true);
    expect(sameFrameTimes(original, { timeBase: '1/19200', pts: [0, 640, 1280, 2080] })).toBe(false);
    // A copy at a steady rate (the variable gaps evened out) is not the same.
    expect(sameFrameTimes(original, { timeBase: '1/19200', pts: [0, 640, 1280, 1920, 2560] })).toBe(false);
    expect(sameFrameTimes(original, { timeBase: '1/19200', pts: [0, 640, 1280, 2080, 2689] })).toBe(false);
    // Another time base: the same moments, as close as that time base can say them.
    expect(sameFrameTimes(original, { timeBase: '1/600', pts: [0, 20, 40, 65, 84] })).toBe(true);
    expect(sameFrameTimes(original, { timeBase: '1/600', pts: [0, 20, 40, 66, 84] })).toBe(false);
    expect(sameFrameTimes(null, original)).toBe(false);
    expect(sameFrameTimes(original, null)).toBe(false);
    expect(sameFrameTimes({ timeBase: '1/600', pts: [] }, { timeBase: '1/600', pts: [] })).toBe(false);
  });

  it('a copy\'s cache name says who made it: old copies and the other engine\'s are never reused', () => {
    const toneMap = toneMapOn('libplacebo');
    const base = { path: '/a/clip.mov', stamp: '1', toneMap };
    const apple: AppleHelper = { path: '/h/cutroom-sdrcopy', key: appleHelperKey('source one') };
    const names = [sdrPreviewName(base), sdrPreviewName({ ...base, apple }), sdrPreviewName({ ...base, apple: { ...apple, key: appleHelperKey('source two') } }), sdrPreviewName({ ...base, apple: null })];
    for (const n of names) expect(n).toMatch(SDR_PREVIEW_NAME);
    expect(names[0]).toBe(names[3]);
    expect(new Set(names.slice(0, 3)).size).toBe(3);
    expect(appleHelperKey('source one')).toMatch(/^apple\d+-[0-9a-f]{16}$/);
    // About 8 Mbit/s for a 720 x 1280 picture, never tiny.
    expect(appleBitrate(720 * 1280)).toBeGreaterThan(7_500_000);
    expect(appleBitrate(720 * 1280)).toBeLessThan(8_500_000);
    expect(appleBitrate(100)).toBe(1_000_000);
  });
});

describe('finding the helper', () => {
  afterAll(() => {
    allowToolOverride(false);
    setAppleHelperPlaces(null);
    delete process.env.CUTROOM_APPLE_COPY;
    delete process.env.CUTROOM_SWIFTC;
  });

  it('without a compiler, or with a source that does not compile, there is no helper and the reason is said', async () => {
    const root = join(dir, 'root');
    expect(await buildAppleHelper(SOURCE, root, { swiftc: join(dir, 'no-swiftc') })).toMatch(/swiftc\) are not installed/);
    expect(await buildAppleHelper(SOURCE, root, { hasTools: async () => false })).toMatch(/not installed/);
    expect(await buildAppleHelper(join(dir, 'missing.swift'), root)).toMatch(/source is not at/);
    // Nothing was built or left.
    expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
  });

  it.skipIf(!hasSwift)('a source that does not compile gives a reason, and leaves no half-built helper', async () => {
    const bad = join(dir, 'bad.swift');
    writeFileSync(bad, 'let x: Int = "not a number"\n');
    const root = join(dir, 'root-bad');
    expect(await buildAppleHelper(bad, root)).toMatch(/^swiftc failed/);
    expect(readdirSync(root).flatMap((d) => readdirSync(join(root, d)))).toEqual([]);
  }, 120_000);

  it.skipIf(!mac)('the app falls back to libplacebo with a log line when the helper cannot be built, and when it is switched off', async () => {
    const lines: string[] = [];
    allowToolOverride(true);
    process.env.CUTROOM_SWIFTC = join(dir, 'no-swiftc');
    setAppleHelperPlaces({ sources: [SOURCE], root: join(dir, 'root-none') }, (l) => lines.push(l));
    expect(await findAppleHelper()).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[cutroom\] HDR preview copies: libplacebo \(Apple's engine is not available: .*swiftc/);
    // Asked once per run.
    expect(await findAppleHelper()).toBeNull();
    expect(lines).toHaveLength(1);
    delete process.env.CUTROOM_SWIFTC;
    process.env.CUTROOM_APPLE_COPY = 'off';
    setAppleHelperPlaces({ sources: [SOURCE] }, (l) => lines.push(l));
    expect(await findAppleHelper()).toBeNull();
    delete process.env.CUTROOM_APPLE_COPY;
    // Not told where the helper is (Linux, Windows, a headless run): none.
    setAppleHelperPlaces(null);
    expect(await findAppleHelper()).toBeNull();
  });
});

describe.skipIf(!hasSwift || !ffmpeg || !ffprobe)('the copy through Apple\'s engine (macOS)', () => {
  let helper: AppleHelper;
  let hlg10 = '';
  let hlg8 = '';
  let pq = '';
  beforeAll(async () => {
    // Built once per source, in the place the app uses (~/.cutroom/sdrcopy/<source hash>).
    const built = await buildAppleHelper(SOURCE, appleHelperRoot());
    if (typeof built === 'string') throw new Error(built);
    helper = built;
    hlg10 = join(dir, 'hlg10.mov');
    hlg8 = join(dir, 'hlg8-120.mov');
    pq = join(dir, 'pq10.mov');
    makeHdrClip(hlg10, { transfer: 'hlg', bits: 10, frames: 30 });
    makeHdrClip(hlg8, { transfer: 'hlg', bits: 8, fps: 120, frames: 120, sound: true });
    makeHdrClip(pq, { transfer: 'pq', bits: 10, frames: 30 });
  }, 300_000);

  it('the helper is pinned by its source: the same source is never compiled twice', async () => {
    expect(helper.key).toBe(appleHelperKey(readFileSync(SOURCE)));
    expect(helper.path).toContain(helper.key);
    // A compiler that is not there is not needed any more.
    expect(await buildAppleHelper(SOURCE, appleHelperRoot(), { swiftc: join(dir, 'no-swiftc') })).toEqual(helper);
  });

  it('keeps every frame at its exact time, is H.264 tagged sRGB, and carries the sound', async () => {
    for (const file of [hlg10, hlg8, pq]) {
      const toneMap = (await toneMapFor(file, 's'))!;
      const seen: number[] = [];
      const made = await makeSdrPreview({ path: file, stamp: 's', toneMap, durationSec: 1, width: 480, height: 270, apple: helper }, join(dir, 'apple'), (d) => seen.push(d));
      expect(made, file).toMatchObject({ encoder: 'apple' });
      const copy = (made as { path: string }).path;
      expect(seen).toEqual([...seen].sort((a, b) => a - b));
      expect(seen.at(-1)).toBe(1);
      // The same number of frames at the very same times, in the same time base.
      const a = (await frameTimes(file))!;
      const b = (await frameTimes(copy))!;
      expect(b.pts.length, file).toBe(a.pts.length);
      expect(b.timeBase).toBe(a.timeBase);
      expect(b.pts).toEqual(a.pts);
      const v = probeJson(copy, 'stream=codec_name,color_transfer,color_primaries,color_space,color_range,pix_fmt,has_b_frames,width,height').streams![0];
      // sRGB in the tags: Chromium on macOS then draws the values as they are (no BT.709 mid-tone lift).
      expect(v).toMatchObject({ codec_name: 'h264', color_transfer: 'iec61966-2-1', color_primaries: 'bt709', color_space: 'bt709', color_range: 'tv', pix_fmt: 'yuv420p', has_b_frames: 0, width: 480, height: 270 });
    }
    const withSound = join(dir, 'apple', sdrPreviewName({ path: hlg8, stamp: 's', toneMap: (await toneMapFor(hlg8, 's'))!, apple: helper }));
    expect(probeJson(withSound, 'stream=codec_name', 'a').streams?.[0].codec_name).toBe('aac');
    // Nothing but finished copies is left; a copy made before is reused.
    expect(readdirSync(join(dir, 'apple')).filter((n) => !SDR_PREVIEW_NAME.test(n))).toEqual([]);
    const again = await makeSdrPreview({ path: hlg8, stamp: 's', toneMap: (await toneMapFor(hlg8, 's'))!, durationSec: 1, apple: helper }, join(dir, 'apple'), () => undefined);
    expect(again).toMatchObject({ encoder: 'kept' });
  }, 300_000);

  it('the picture is an SDR picture: a grey ramp runs from dark to bright, rising', async () => {
    const toneMap = (await toneMapFor(hlg10, 'p'))!;
    const made = await makeSdrPreview({ path: hlg10, stamp: 'p', toneMap, durationSec: 1, apple: helper }, join(dir, 'apple-pic'), () => undefined);
    const copy = (made as { path: string }).path;
    const grey = (file: string) => {
      const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-vf', 'select=eq(n\\,5),scale=96:54:flags=area,format=gray', '-frames:v', '1', '-f', 'rawvideo', '-'], { timeout: 60_000 });
      return r.stdout as Buffer;
    };
    const g = grey(copy);
    // The grey ramp along the bottom: black at the left, white at the right, rising.
    const row = Array.from({ length: 96 }, (_, x) => g[50 * 96 + x]);
    expect(row[1]).toBeLessThan(70); // 1% of the light is already a visible grey in SDR
    expect(row[94]).toBeGreaterThan(200);
    for (let x = 8; x < 96; x += 8) expect(row[x]).toBeGreaterThanOrEqual(row[x - 8]);
  }, 120_000);

  it('a helper that fails, or whose copy has other frame times, is not used: libplacebo makes the copy, and a line says why', async () => {
    const toneMap = (await toneMapFor(hlg10, 'f'))!;
    // A helper that stops with an error.
    const failing = join(dir, 'failing-helper');
    writeFileSync(failing, '#!/bin/sh\necho "reader: no" >&2\nexit 1\n');
    chmodSync(failing, 0o700);
    const lines: string[] = [];
    const made = await makeSdrPreview({ path: hlg10, stamp: 'f', toneMap, durationSec: 1, apple: { path: failing, key: 'apple1-0000000000000000' } }, join(dir, 'fall'), () => undefined, undefined, { encoder: SOFTWARE_PREVIEW_ENCODER, log: (l) => lines.push(l) });
    expect(made).toMatchObject({ encoder: 'libx264' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Apple's engine could not make the preview copy of .*hlg10\.mov \(the helper stopped before the end of the file\); libplacebo makes it\./);
    const fellBack = probeJson((made as { path: string }).path, 'stream=color_transfer').streams![0];
    expect(fellBack.color_transfer).toBe('bt709');
    // A helper that "works" but drops frames: every second frame of the clip, as a real H.264 file.
    const dropped = join(dir, 'dropped.mp4');
    expect(spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=480x270:r=15:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bf', '0', dropped], { timeout: 60_000 }).status).toBe(0);
    const dropping = join(dir, 'dropping-helper');
    writeFileSync(dropping, `#!/bin/sh\ncp "${dropped}" "$2"\necho "done frames 15 size 480x270"\n`);
    chmodSync(dropping, 0o700);
    const made2 = await makeSdrPreview({ path: hlg10, stamp: 'g', toneMap, durationSec: 1, apple: { path: dropping, key: 'apple1-1111111111111111' } }, join(dir, 'fall'), () => undefined, undefined, { encoder: SOFTWARE_PREVIEW_ENCODER, log: (l) => lines.push(l) });
    expect(made2).toMatchObject({ encoder: 'libx264' });
    expect(lines[1]).toMatch(/its frame times differ from the original's \(15 frames, the original has 30\)/);
    // The copy that was kept has the original's frames.
    expect((await frameTimes((made2 as { path: string }).path))!.pts).toEqual((await frameTimes(hlg10))!.pts);
    expect(readdirSync(join(dir, 'fall')).filter((n) => !SDR_PREVIEW_NAME.test(n))).toEqual([]);
  }, 180_000);

  it('a copy cancelled while the helper runs stops at once and leaves nothing; its pid file names the running helper', async () => {
    const toneMap = (await toneMapFor(hlg8, 'c'))!;
    const out = join(dir, 'cancel');
    mkdirSync(out, { recursive: true });
    const ac = new AbortController();
    // realtime: as long as the clip, so it is surely still running.
    const job = makeSdrPreview({ path: hlg8, stamp: 'c', toneMap, durationSec: 1, apple: helper }, out, () => undefined, ac.signal, { slow: true });
    expect(await waitFor(() => readdirSync(out).some((n) => n.endsWith('.video.part.pid')))).toBe(true);
    const pid = Number(readFileSync(join(out, readdirSync(out).find((n) => n.endsWith('.pid'))!), 'utf8'));
    expect(alive(pid)).toBe(true);
    expect(String(spawnSync('ps', ['-o', 'command=', '-p', String(pid)]).stdout)).toContain('cutroom-sdrcopy');
    const t0 = Date.now();
    ac.abort();
    expect(await job).toEqual({ failed: 'stopped' });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(await waitFor(() => !alive(pid))).toBe(true);
    expect(readdirSync(out)).toEqual([]);
    // Cancelled before it starts: nothing runs.
    const before = new AbortController();
    before.abort();
    expect(await makeSdrPreview({ path: hlg8, stamp: 'c2', toneMap, durationSec: 1, apple: helper }, out, () => undefined, before.signal)).toEqual({ failed: 'stopped' });
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);

  it('a copy past its size budget is refused ("space") and removed, without trying the other engine', async () => {
    const toneMap = (await toneMapFor(hlg10, 'd'))!;
    const out = join(dir, 'space');
    const lines: string[] = [];
    expect(await makeSdrPreview({ path: hlg10, stamp: 'd', toneMap, durationSec: 1, apple: helper }, out, () => undefined, undefined, { maxBytes: 8000, log: (l) => lines.push(l) })).toEqual({ failed: 'space' });
    expect(readdirSync(out)).toEqual([]);
    expect(lines).toEqual([]);
  }, 120_000);
});
