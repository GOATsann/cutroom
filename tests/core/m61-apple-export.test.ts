import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type Author, type Doc } from '../../src/core';
import { appleExportBitrate, appleHelperRoot, buildAppleHelper, exportCopyRange, frameTimes, makeAppleExportCopy, makeAppleFramesCopy, shownPictures, type AppleHelper } from '../../src/main/appleCopy';
import { findTool } from '../../src/main/ffprobe';
import { readFrames } from '../../src/main/export/frames';
import { runExport } from '../../src/main/export/job';
import { copyName, coveringCopy, staleCopies, usedSourceRanges } from '../../src/main/export/hdrCopies';
import { COPY_TIMES, buildExportPlan, planRuns, sparseFrames } from '../../src/main/export/plan';
import { LocalFfmpegTarget } from '../../src/main/export/target';
import { colorReading } from '../../src/shared/colorMatrix';
import { makeHdrClip } from './hdrClips';

/**
 * On macOS an SDR export reads HDR clips through Apple's engine (the
 * helper that makes the preview's copies), so the export is the picture the preview showed. A copy
 * of the used part of each file, every frame at its own time, BT.709; libplacebo when the helper
 * is missing or fails, with a line that says so. Other systems, and the HDR export, are unchanged.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');
const SOURCE = resolve(__dirname, '../../native/mac/cutroom-sdrcopy.swift');
const mac = process.platform === 'darwin';
const hasSwift = mac && existsSync('/usr/bin/swiftc') && spawnSync('/usr/bin/xcode-select', ['-p']).status === 0;
const W = 320;
const H = 180;

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m61-apple-export-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const probe = (sec: number) => ({ durationSec: sec, hasVideo: true, hasAudio: false, width: W, height: H, fps: 30, hdr: true });
/** `a` (6 s) shown from 2.5 s to 3.5 s, then `b` (1 s) from 0.25 s to 0.75 s. */
function timeline(a: string, b: string): Doc {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
  exec({ type: 'addMedia', media: { id: 'a', path: a, name: 'a.mov', kind: 'video', probe: probe(6), proxy: null } });
  exec({ type: 'addMedia', media: { id: 'b', path: b, name: 'b.mov', kind: 'video', probe: probe(1), proxy: null } });
  exec({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'a', start: 0, in: 75, out: 105 } });
  exec({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'b', start: 30, in: 8, out: 23 } });
  return ed.doc;
}

describe('the pieces of an SDR export through Apple\'s engine', () => {
  it('the copy holds the frames of the used part and a margin, from a frame\'s own time to a frame\'s own time', () => {
    const times = { timeBase: '1/600', pts: Array.from({ length: 180 }, (_, i) => i * 20) };
    // 2.5 s to 3.5 s with 2 s on each side: frames 15 (0.5 s) up to, not including, 165 (5.5 s).
    expect(exportCopyRange(times, 2.5, 3.5)).toMatchObject({ from: 300, to: 3300, scale: 600 });
    expect(exportCopyRange(times, 2.5, 3.5)!.pts).toEqual(times.pts.slice(15, 165));
    // Near the ends: the whole file, the end one frame's length past the last frame.
    expect(exportCopyRange(times, 0.2, 5.9)).toMatchObject({ from: 0, to: 180 * 20 });
    expect(exportCopyRange(times, 0.2, 5.9)!.pts).toHaveLength(180);
    // Between two frames: the frame before the start is kept (the picture that shows then).
    expect(exportCopyRange({ timeBase: '1/600', pts: [0, 400, 1000, 4000] }, 3, 3.1)!.from).toBe(400);
    // A time base that is not 1/n is left to libplacebo.
    expect(exportCopyRange({ timeBase: '1001/30000', pts: [0, 1, 2] }, 0, 1)).toBeNull();
    expect(exportCopyRange({ timeBase: '1/600', pts: [] }, 0, 1)).toBeNull();
    expect(appleExportBitrate(1920 * 1080)).toBe(82_944_000);
    expect(appleExportBitrate(160 * 90)).toBe(8_000_000);
    expect(appleExportBitrate(7680 * 4320)).toBe(200_000_000);
  });

  it('the used part of a file: every forward clip and freeze frame of it; reversed clips do not count', () => {
    const doc = timeline('/m/a.mov', '/m/b.mov');
    expect(usedSourceRanges(doc, 'a')).toEqual([{ from: 75, to: 105 }]);
    const more: Doc = { ...doc, clips: [...doc.clips, { ...doc.clips[0], id: 'h', start: 100, in: 140, out: 141, hold: true, length: 30 }, { ...doc.clips[0], id: 'r', start: 200, in: 0, out: 20, reverse: true }] };
    expect(usedSourceRanges(more, 'a')).toEqual([{ from: 75, to: 105 }, { from: 140, to: 141 }]);
    expect(usedSourceRanges({ ...doc, clips: [{ ...doc.clips[0], reverse: true }] }, 'a')).toEqual([]);
    expect(usedSourceRanges(doc, 'nothing')).toEqual([]);
  });

  it('the plan reads the copy in place of the original, by the times in the file, with no tone map; without a copy it is as before', () => {
    const doc = timeline('/m/a.mov', '/m/b.mov');
    const options = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' } as const;
    const toneMaps = new Map([['b', ['libplacebo=TONEMAP_B']]]);
    const colorIn = new Map([['a', colorReading({ matrix: 'bt2020nc', range: 'tv' })], ['b', colorReading({ matrix: 'bt2020nc', range: 'tv' })], ['sdr:a', colorReading({ matrix: 'bt709', range: 'tv' })]]);
    const plan = buildExportPlan(doc, options, { texts: [], reversed: new Map(), toneMaps, sdrCopies: new Map([['a', '/work/sdr/copy-0.mp4']]), colorIn, workDir: '/work' }, '/out/x.mp4');
    const runs = planRuns(plan);
    const args = runs.flatMap((r) => r.args);
    const graphs = runs.flatMap((r) => r.files.map((f) => f.content)).join('\n') + args.join('\n');
    // The copy is an input, opened by its own times; the original's picture is not read at all.
    const at = args.indexOf('file:/work/sdr/copy-0.mp4');
    expect(at).toBeGreaterThan(0);
    const before = args.slice(Math.max(0, at - 12), at);
    expect(before.join(' ')).toContain(COPY_TIMES.join(' '));
    expect(before.indexOf('-seek_timestamp')).toBeLessThan(before.indexOf('-ss'));
    expect(args).not.toContain('file:/m/a.mov');
    // b has no copy: its original, through its tone map, as before.
    expect(args).toContain('file:/m/b.mov');
    expect(graphs).toContain('libplacebo=TONEMAP_B');
    expect(graphs.match(/libplacebo=/g)).toHaveLength(1);
    // Without copies nothing of this is in the plan.
    const plain = planRuns(buildExportPlan(doc, options, { texts: [], reversed: new Map(), toneMaps: new Map([['a', ['libplacebo=TONEMAP_A']], ...toneMaps]), colorIn, workDir: '/work' }, '/out/x.mp4')).flatMap((r) => r.args);
    expect(plain).not.toContain('-seek_timestamp');
    expect(plain).toContain('file:/m/a.mov');
    // An HDR export never reads a copy.
    const hdrPlan = () => buildExportPlan(doc, { ...options, dynamicRange: 'hdr' }, { texts: [], reversed: new Map(), sdrCopies: new Map([['a', '/work/sdr/copy-0.mp4']]), colorIn, workDir: '/work' }, '/out/x.mp4');
    expect(hdrPlan).toThrow(/HDR export needs/);
  });
});

describe('a clip that plays much faster than its footage', () => {
  const fast = (length: number, more: object = {}) => ({ ...timeline('/m/a.mov', '/m/b.mov').clips[0], in: 10, out: 170, length, ...more });

  it('has a copy of only the frames it shows, one per clip frame; slower clips, freeze frames, crossfades and cut-outs do not', () => {
    expect(sparseFrames(fast(8))).toEqual([10, 30, 50, 70, 90, 110, 130, 150]);
    expect(sparseFrames(fast(26))).toHaveLength(26);
    expect(sparseFrames(fast(27))).toBeNull();
    for (const more of [{ hold: true }, { reverse: true }, { removeBg: {} }, { transitionIn: { kind: 'crossfade', length: 3 } }]) expect(sparseFrames(fast(8, more) as never)).toBeNull();
  });

  it('each frame is the picture that shows at its middle, as in the preview', () => {
    // 60 a second, read at 30: every other picture, the one that starts on the middle.
    expect(shownPictures({ timeBase: '1/600', pts: Array.from({ length: 120 }, (_, i) => i * 10) }, [0, 1, 30], 30)).toEqual([1, 3, 61]);
    // Nothing new for a long time: the last picture before it. Before the first picture: the first. Past the end: the last.
    expect(shownPictures({ timeBase: '1/600', pts: [0, 20, 900] }, [1, 40, 60], 30)).toEqual([1, 1, 2]);
    expect(shownPictures({ timeBase: '1/30000', pts: Array.from({ length: 60 }, (_, i) => i * 1001) }, [0, 17, 59], 29.97)).toEqual([0, 17, 59]);
    expect(shownPictures({ timeBase: '1001/30000', pts: [0, 1] }, [0], 30)).toBeNull();
  });

  it('its cached copy serves the same frames of the same file only, never a part of the footage, and goes stale with the file', () => {
    const source = { path: '/m/a.mov', stamp: 's1', engine: 'e' };
    const r = { source, shortSide: null, fromSec: 0, toSec: 6, only: { frames: [10, 30, 50], fps: 30 } };
    const name = copyName(r);
    expect(name).not.toContain('a.mov');
    const names = [name, copyName({ source, shortSide: null, fromSec: 0, toSec: 6 })];
    expect(coveringCopy(names, r)).toBe(name);
    expect(coveringCopy(names, { ...r, only: { frames: [10, 30, 51], fps: 30 } })).toBeNull();
    expect(coveringCopy(names, { ...r, only: { frames: [10, 30, 50], fps: 60 } })).toBeNull();
    expect(coveringCopy([name], { source, shortSide: null, fromSec: 1, toSec: 2 })).toBeNull();
    expect(staleCopies(names, source)).toEqual([]);
    expect(staleCopies(names, { ...source, stamp: 's2' })).toEqual(names);
  });
});

describe.skipIf(!hasSwift || !ffmpeg || !ffprobe)('an SDR export through Apple\'s engine (macOS)', () => {
  let helper: AppleHelper;
  let a = '';
  let b = '';
  let wholeA = '';
  let wholeB = '';

  /** One frame of a file as RGB, read the way the export reads it (`n`: a source frame at 30 fps; null: the file's own frame `k`). */
  const rgb = (file: string, n: number | null, k = 0, copy = false): Buffer => {
    const read = n === null ? { input: [], filters: [`select=eq(n\\,${k})`] } : readFrames(n, n + 1, 30);
    const r = spawnSync(ffmpeg!, ['-v', 'error', ...(copy ? COPY_TIMES : []), ...read.input, '-i', file, '-vf', [...read.filters, 'scale=in_color_matrix=bt709:in_range=tv', 'format=rgb24'].join(','), '-frames:v', '1', '-f', 'rawvideo', '-'], { timeout: 60_000, maxBuffer: 1 << 26 });
    if (r.status !== 0 || (r.stdout as Buffer).length !== W * H * 3) throw new Error(`no frame from ${file}: ${String(r.stderr)}`);
    return r.stdout as Buffer;
  };
  const diff = (x: Buffer, y: Buffer) => {
    let s = 0;
    for (let i = 0; i < x.length; i += 1) s += Math.abs(x[i] - y[i]);
    return s / x.length;
  };
  const stream = (file: string, select = 'v:0') => {
    const r = spawnSync(ffprobe!, ['-v', 'error', '-select_streams', select, '-show_entries', 'stream=codec_name,color_transfer,color_primaries,color_space,color_range,pix_fmt,width,height,nb_frames', '-of', 'json', file], { timeout: 60_000 });
    return (JSON.parse(String(r.stdout)) as { streams: Record<string, unknown>[] }).streams[0];
  };

  beforeAll(async () => {
    const built = await buildAppleHelper(SOURCE, appleHelperRoot());
    if (typeof built === 'string') throw new Error(built);
    helper = built;
    a = join(dir, 'a-hlg10.mov');
    b = join(dir, 'b-hlg8-120.mov');
    makeHdrClip(a, { transfer: 'hlg', bits: 10, frames: 180, width: W, height: H });
    makeHdrClip(b, { transfer: 'hlg', bits: 8, fps: 120, frames: 120, width: W, height: H });
    // What the preview shows: the helper's picture of the whole file (the preview's copy is this picture, smaller for big files).
    wholeA = join(dir, 'whole-a.mp4');
    wholeB = join(dir, 'whole-b.mp4');
    for (const [src, out] of [[a, wholeA], [b, wholeB]]) expect(spawnSync(helper.path, [src, out, '1000000', String(appleExportBitrate(W * H))], { timeout: 120_000 }).status).toBe(0);
  }, 400_000);

  it('the copy of a part keeps that part\'s frames at their exact times, is BT.709 H.264 at the file\'s size without sound, and the export\'s reader finds each frame in it', async () => {
    const out = join(dir, 'part', 'copy.mp4');
    mkdirSync(join(dir, 'part'), { recursive: true });
    expect(await makeAppleExportCopy({ helper, path: a, out, fromSec: 2.5, toSec: 3.5, width: W, height: H })).toBe('ok');
    const original = (await frameTimes(a))!;
    const copy = (await frameTimes(out))!;
    // 0.5 s to 5.5 s: frames 15 to 164 of 180, at the original's own times.
    expect(copy.timeBase).toBe(original.timeBase);
    expect(copy.pts).toEqual(original.pts.slice(15, 165));
    expect(stream(out)).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709', color_range: 'tv', pix_fmt: 'yuv420p', width: W, height: H });
    expect(spawnSync(ffprobe!, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', out]).stdout.toString().trim()).toBe('');
    // Read as the export reads it (by the file's own times): frame n of the copy is frame n of the
    // whole file's picture, not its neighbour (the hues move a little every frame).
    for (const n of [75, 90, 104]) {
      const got = rgb(out, n, 0, true);
      const same = diff(got, rgb(wholeA, n));
      expect(same, `frame ${n}`).toBeLessThan(1.5);
      expect(same, `frame ${n} against its neighbours`).toBeLessThan(Math.min(diff(got, rgb(wholeA, n - 1)), diff(got, rgb(wholeA, n + 1))) * 0.6);
    }
    // Nothing else is left beside it.
    expect(existsSync(`${out}.pid`)).toBe(false);
    // The 120 fps file (a fine time base), whole: every frame.
    const outB = join(dir, 'part', 'copy-b.mp4');
    expect(await makeAppleExportCopy({ helper, path: b, out: outB, fromSec: 0.25, toSec: 0.75, width: W, height: H })).toBe('ok');
    expect((await frameTimes(outB))!.pts).toEqual((await frameTimes(b))!.pts);
  }, 300_000);

  const exportWith = async (name: string, apple: AppleHelper | null, lines: string[] = [], steps: [string, number, number, string?][] = []) => {
    const out = join(dir, `${name}.mp4`);
    const workDir = join(dir, `work-${name}`);
    const started = Date.now();
    const notes = await runExport(
      { doc: timeline(a, b), options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, texts: [], outFile: out, workDir, stamps: new Map(), apple, log: (l) => lines.push(l) },
      new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 120_000 }),
      { progress: (...step) => steps.push(step) },
      new AbortController().signal,
    );
    return { out, notes, workDir, seconds: (Date.now() - started) / 1000 };
  };
  /** Mean difference (of 255) between the export and the helper's picture of the same source frames. */
  const againstPreview = (out: string) => {
    const pairs: [number, string, number][] = [[5, wholeA, 80], [25, wholeA, 100], [35, wholeB, 13], [42, wholeB, 20]];
    return pairs.map(([k, whole, n]) => diff(rgb(out, null, k), rgb(whole, n)));
  };

  it('the export holds the picture the preview\'s engine makes (under 3 of 255), where libplacebo\'s differs; its copies are gone afterwards', async () => {
    const lines: string[] = [];
    const steps: [string, number, number, string?][] = [];
    const apple = await exportWith('apple', helper, lines, steps);
    // Converting the HDR clips is one meter over the seconds of both files: it only goes up.
    const converting = steps.filter((s) => s[3] === 'hdr');
    expect(new Set(converting.map((s) => s[2])).size).toBe(1);
    expect(converting[0][1]).toBe(0);
    expect(converting.map((s) => s[1])).toEqual([...converting.map((s) => s[1])].sort((x, y) => x - y));
    expect(converting[converting.length - 1][1]).toBeGreaterThan(converting[0][1]);
    expect(apple.notes).toEqual([]);
    expect(lines).toEqual([]);
    expect(stream(apple.out)).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709', width: W, height: H, nb_frames: '45' });
    // The working folder, with the copies in it, is deleted.
    expect(existsSync(apple.workDir)).toBe(false);
    const placebo = await exportWith('placebo', null);
    const near = againstPreview(apple.out);
    const far = againstPreview(placebo.out);
    console.log(`SDR export of 2 HLG clips against Apple's picture of the same frames, of 255: through Apple's engine ${near.map((v) => v.toFixed(2)).join(', ')}; through libplacebo ${far.map((v) => v.toFixed(2)).join(', ')}. Export time: ${apple.seconds.toFixed(1)} s with Apple's engine, ${placebo.seconds.toFixed(1)} s with libplacebo`);
    for (const v of near) expect(v).toBeLessThan(3);
    for (const [i, v] of far.entries()) expect(v).toBeGreaterThan(near[i]);
  }, 400_000);

  it('export time at 1080p: 4 s of a 10 s HLG clip, through Apple\'s engine and through libplacebo (measured, with a loose limit)', async () => {
    // The test clip made large (the same tags), 10 s; the timeline shows 3 s to 7 s of it.
    const big = join(dir, 'big-hlg10.mov');
    const made = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-stream_loop', '1', '-i', a, '-t', '10', '-vf', 'scale=1920:1080:flags=bicubic', '-c:v', 'libx265', '-crf', '16', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le', '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv', '-tag:v', 'hvc1', big], { timeout: 240_000 });
    expect(made.status, String(made.stderr)).toBe(0);
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: 1920, height: 1080, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'big', path: big, name: 'big.mov', kind: 'video', probe: { durationSec: 10, hasVideo: true, hasAudio: false, width: 1920, height: 1080, fps: 30, hdr: true }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'big', start: 0, in: 90, out: 210 } });
    const time = async (name: string, apple: AppleHelper | null) => {
      const started = Date.now();
      await runExport({ doc: ed.doc, options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, texts: [], outFile: join(dir, `${name}.mp4`), workDir: join(dir, `work-${name}`), stamps: new Map(), apple, log: () => undefined }, new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 120_000 }), { progress: () => undefined }, new AbortController().signal);
      return (Date.now() - started) / 1000;
    };
    const placebo = await time('big-placebo', null);
    const apple = await time('big-apple', helper);
    console.log(`SDR export of 4 s of a 10 s 1080p HLG clip: ${apple.toFixed(1)} s through Apple's engine (its copy of 8 s of the file, then the export), ${placebo.toFixed(1)} s through libplacebo`);
    expect(stream(join(dir, 'big-apple.mp4'))).toMatchObject({ codec_name: 'h264', width: 1920, height: 1080, nb_frames: '120' });
    expect(apple).toBeLessThan(placebo * 4 + 20);
  }, 600_000);

  it('a clip that plays much faster than its footage: every frame of the export is the picture of its own source frame, from a copy of only those; the next export reads the kept copy', async () => {
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'a', path: a, name: 'a.mov', kind: 'video', probe: probe(6), proxy: null } });
    exec({ type: 'addMedia', media: { id: 'b', path: b, name: 'b.mov', kind: 'video', probe: probe(1), proxy: null } });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'a', start: 0, in: 4, out: 172, length: 12 } });
    exec({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'b', start: 12, in: 2, out: 30, length: 4 } });
    exec({ type: 'addClip', clip: { id: 'c3', trackId: v, mediaId: 'a', start: 16, in: 100, out: 110 } });
    const shown = ed.doc.clips.map((c) => sparseFrames(c));
    expect(shown.map((f) => f?.length ?? null)).toEqual([12, 4, null]);
    const hdrCopyDir = join(dir, 'kept');
    const lines: string[] = [];
    const go = async (name: string) => {
      const steps: [string, number, number, string?][] = [];
      const out = join(dir, `${name}.mp4`);
      const notes = await runExport({ doc: ed.doc, options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, texts: [], outFile: out, workDir: join(dir, `work-${name}`), stamps: new Map(), apple: helper, hdrCopyDir, log: (l) => lines.push(l) }, new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 120_000 }), { progress: (...s) => steps.push(s) }, new AbortController().signal);
      expect(notes).toEqual([]);
      return { out, converting: steps.filter((s) => s[3] === 'hdr') };
    };
    const first = await go('fast');
    expect(lines).toEqual([]);
    // (12 + 4 frames, and the normal clip's part of the file.)
    const meter = first.converting.map((s) => s[1]);
    expect(meter).toEqual([...meter].sort((x, y) => x - y));
    expect(first.converting[0][2]).toBeLessThan(7);
    const sources: [number, string, number][] = [...shown[0]!.map((n, k): [number, string, number] => [k, wholeA, n]), ...shown[1]!.map((n, k): [number, string, number] => [12 + k, wholeB, n]), [16, wholeA, 100], [25, wholeA, 109]];
    for (const [k, whole, n] of sources) {
      const got = rgb(first.out, null, k);
      const same = diff(got, rgb(whole, n));
      expect(same, `export frame ${k}`).toBeLessThan(3);
      if (n > 0 && whole === wholeA) expect(same, `export frame ${k} against its neighbours`).toBeLessThan(Math.min(diff(got, rgb(whole, n - 1)), diff(got, rgb(whole, n + 1))));
    }
    const kept = readdirSync(hdrCopyDir).sort();
    expect(kept.filter((n) => n.includes('-frames-'))).toHaveLength(2);
    expect(kept).toHaveLength(3);
    const second = await go('fast-again');
    expect(second.converting).toEqual([]);
    expect(readdirSync(hdrCopyDir).sort()).toEqual(kept);
    expect(diff(rgb(second.out, null, 7), rgb(first.out, null, 7))).toBeLessThan(0.01);
  }, 300_000);

  it('a copy of chosen frames that is canceled, or that the helper cannot make, leaves nothing', async () => {
    const job = { path: a, out: join(dir, 'none.mp4'), frames: [4, 60, 120, 170], fps: 30, width: W, height: H };
    const ac = new AbortController();
    expect(await makeAppleFramesCopy({ ...job, helper, workDir: join(dir, 'n1'), signal: ac.signal, progress: () => ac.abort() })).toBe('stopped');
    const broken = join(dir, 'broken-frames.sh');
    writeFileSync(broken, '#!/bin/sh\nexit 3\n');
    chmodSync(broken, 0o700);
    expect(await makeAppleFramesCopy({ ...job, helper: { path: broken, key: 'x' }, workDir: join(dir, 'n2') })).toMatchObject({ failed: expect.stringContaining('could not convert') });
    expect(existsSync(job.out)).toBe(false);
  }, 120_000);

  it('a helper that fails is not used: libplacebo converts that clip, a line says why, and the export is made', async () => {
    const failing = join(dir, 'failing-helper');
    writeFileSync(failing, '#!/bin/sh\necho "reader: no" >&2\nexit 1\n');
    chmodSync(failing, 0o700);
    const lines: string[] = [];
    const made = await exportWith('failing', { path: failing, key: 'apple1-0000000000000000' }, lines);
    expect(lines).toEqual([
      '[cutroom] SDR export: libplacebo converts "a.mov" (Apple\'s engine could not: the helper stopped before the end)',
      '[cutroom] SDR export: libplacebo converts "b.mov" (Apple\'s engine could not: the helper stopped before the end)',
    ]);
    expect(stream(made.out)).toMatchObject({ codec_name: 'h264', nb_frames: '45' });
    // It is libplacebo's picture: the same as an export with no helper at all.
    const placebo = join(dir, 'placebo.mp4');
    expect(diff(rgb(made.out, null, 10), rgb(placebo, null, 10))).toBeLessThan(1);
    expect(existsSync(made.workDir)).toBe(false);
  }, 300_000);
});
