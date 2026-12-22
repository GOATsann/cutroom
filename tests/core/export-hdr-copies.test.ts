import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type Author, type Doc, type MediaItem } from '../../src/core';
import { COPY_SHORT_SIDES, HDR_COPY_CACHE_BYTES, HdrCopyCache, copiesToRemove, copyName, copyPieces, copySpans, coveringCopy, mergeSpans, pieceFor, shownShortSide, sizeAtShortSide, staleCopies, trimCopies, usedSourceRanges, type CopyRequest } from '../../src/main/export/hdrCopies';
import { buildExportPlan, planRuns } from '../../src/main/export/plan';
import { placeboFilter, zscaleFilters } from '../../src/main/tonemap';
import { colorReading } from '../../src/shared/colorMatrix';

/**
 * The converted copies of HDR clips an SDR export reads (src/main/export/hdrCopies.ts): which
 * parts of a file are converted, at what size, how they are named and found again, when they are
 * removed, and that exports running at the same time do not break each other.
 */

const USER: Author = { kind: 'user', name: 'You' };
const OPTIONS = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' } as const;

/** A 1080 x 1920 timeline at 30 fps with one 4K HDR file (60 s), and the clips given. */
function project(clips: { id: string; start: number; in: number; out: number; extra?: Record<string, unknown> }[], size = { width: 1080, height: 1920 }, media = { width: 2160, height: 3840 }): { doc: Doc; m: MediaItem } {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'setSettings', settings: { ...size, fps: 30 } });
  exec({ type: 'addMedia', media: { id: 'a', path: '/m/a.mov', name: 'a.mov', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: false, ...media, fps: 30, hdr: true }, proxy: null } });
  for (const c of clips) exec({ type: 'addClip', clip: { id: c.id, trackId: v, mediaId: 'a', start: c.start, in: c.in, out: c.out } });
  const doc: Doc = { ...ed.doc, clips: ed.doc.clips.map((c) => ({ ...c, ...(clips.find((x) => x.id === c.id)?.extra ?? {}) })) };
  return { doc, m: doc.media[0] };
}

describe('which parts of an HDR file are converted', () => {
  it('one part per clip that shows it forwards; a freeze frame is one frame; reversed clips are left out', () => {
    const { doc } = project([{ id: 'c1', start: 0, in: 300, out: 450 }, { id: 'c2', start: 150, in: 1200, out: 1260 }]);
    expect(usedSourceRanges(doc, 'a')).toEqual([{ from: 300, to: 450 }, { from: 1200, to: 1260 }]);
    const more = { clips: [...doc.clips, { ...doc.clips[0], id: 'h', start: 400, in: 900, out: 901, hold: true, length: 30 }, { ...doc.clips[0], id: 'r', start: 500, in: 0, out: 20, reverse: true }] };
    expect(usedSourceRanges(more, 'a')).toEqual([{ from: 300, to: 450 }, { from: 1200, to: 1260 }, { from: 900, to: 901 }]);
    expect(usedSourceRanges(doc, 'other')).toEqual([]);
  });

  it('each part gets 2 s on both sides, on whole seconds; parts less than 4 s apart are one piece', () => {
    // 10 s to 15 s and 40 s to 42 s of the file: two pieces, 8 to 17 and 38 to 44.
    expect(copyPieces([{ from: 300, to: 450 }, { from: 1200, to: 1260 }], 30)).toEqual([{ fromSec: 8, toSec: 17 }, { fromSec: 38, toSec: 44 }]);
    // Not on whole seconds: outwards. Near the start: from 0.
    expect(copyPieces([{ from: 310, to: 455 }], 30)).toEqual([{ fromSec: 8, toSec: 18 }]);
    expect(copyPieces([{ from: 10, to: 40 }], 30)).toEqual([{ fromSec: 0, toSec: 4 }]);
    // A small trim of the clip asks for the same piece again.
    expect(copyPieces([{ from: 301, to: 449 }], 30)).toEqual(copyPieces([{ from: 300, to: 450 }], 30));
    // 17 to 20 is 3 s between the pieces: one piece. 4 s between them: two.
    expect(copyPieces([{ from: 300, to: 450 }, { from: 660, to: 720 }], 30)).toEqual([{ fromSec: 8, toSec: 26 }]);
    expect(copyPieces([{ from: 300, to: 450 }, { from: 690, to: 720 }], 30)).toEqual([{ fromSec: 8, toSec: 17 }, { fromSec: 21, toSec: 26 }]);
    // Given in any order; one inside another; nothing at all.
    expect(copyPieces([{ from: 1200, to: 1260 }, { from: 300, to: 450 }, { from: 330, to: 360 }], 30)).toEqual([{ fromSec: 8, toSec: 17 }, { fromSec: 38, toSec: 44 }]);
    expect(copyPieces([], 30)).toEqual([]);
    expect(copyPieces([{ from: 5, to: 5 }], 30)).toEqual([]);
  });

  it('a timeline that shows a little more than the kept copies hold converts only that part', () => {
    // Before merging, each clip has its own span; the export asks the cache for each.
    const spans = copySpans([{ from: 300, to: 450 }, { from: 600, to: 660 }, { from: 1200, to: 1260 }], 30);
    expect(spans).toEqual([{ fromSec: 8, toSec: 17 }, { fromSec: 18, toSec: 24 }, { fromSec: 38, toSec: 44 }]);
    // A copy of 8 s to 20 s is kept: the first span is in it, the other two are converted, each alone.
    expect(mergeSpans(spans.slice(1))).toEqual([{ fromSec: 18, toSec: 24 }, { fromSec: 38, toSec: 44 }]);
    expect(mergeSpans([{ fromSec: 18, toSec: 24 }, { fromSec: 8, toSec: 17 }])).toEqual([{ fromSec: 8, toSec: 24 }]);
  });

  it('a clip reads the piece that holds all of it with the most room around it', () => {
    const pieces = [{ path: 'early', fromSec: 0, toSec: 23 }, { path: 'late', fromSec: 18, toSec: 25 }];
    // 21 s to 22.5 s is in both: the late piece has 2.5 s after it, the early one half a second.
    expect(pieceFor(pieces, 21, 22.5)?.path).toBe('late');
    expect(pieceFor(pieces, 2, 3.5)?.path).toBe('early');
    // The start of the file needs no room before it.
    expect(pieceFor(pieces, 0, 1)?.path).toBe('early');
    expect(pieceFor(pieces, 19, 20)?.path).toBe('early');
    expect(pieceFor(pieces, 22, 24)?.path).toBe('late');
    expect(pieceFor(pieces, 22, 26)).toBeUndefined();
    expect(pieceFor([], 0, 1)).toBeUndefined();
  });
});

describe('the size an HDR clip is read at', () => {
  it('the size the timeline shows it, up to the next step, when that is smaller than the file', () => {
    // 4K portrait footage filling a 1080 x 1920 timeline: read at a short side of 1080.
    const { doc, m } = project([{ id: 'c1', start: 0, in: 0, out: 90 }]);
    expect(shownShortSide(doc, m, OPTIONS)).toBe(1080);
    // Exported at 720p: 720. At the file's own size or larger: its own size.
    expect(shownShortSide(doc, m, { ...OPTIONS, resolution: '1440p' })).toBe(1440);
    expect(shownShortSide(doc, m, { ...OPTIONS, resolution: '2160p' })).toBeNull();
    const small = project([{ id: 'c1', start: 0, in: 0, out: 90 }], { width: 720, height: 1280 });
    expect(shownShortSide(small.doc, small.m, OPTIONS)).toBe(720);
    // 1080p footage in a 1080 timeline: its own size.
    const same = project([{ id: 'c1', start: 0, in: 0, out: 90 }], { width: 1080, height: 1920 }, { width: 1080, height: 1920 });
    expect(shownShortSide(same.doc, same.m, OPTIONS)).toBeNull();
    expect(COPY_SHORT_SIDES).toContain(1080);
  });

  it('a zoomed or cropped clip needs more of the file\'s pixels; the largest any clip or keyframe shows counts', () => {
    const zoom = project([{ id: 'c1', start: 0, in: 0, out: 90, extra: { transform: { x: 0, y: 0, scale: 1.3, rotation: 0 } } }]);
    // 1080 x 1.3 = 1404: the 1440 step.
    expect(shownShortSide(zoom.doc, zoom.m, OPTIONS)).toBe(1440);
    const big = project([{ id: 'c1', start: 0, in: 0, out: 90 }, { id: 'c2', start: 90, in: 0, out: 90, extra: { transform: { x: 0, y: 0, scale: 2.5, rotation: 0 } } }]);
    expect(shownShortSide(big.doc, big.m, OPTIONS)).toBeNull();
    const keyed = project([{ id: 'c1', start: 0, in: 0, out: 90, extra: { keyframes: { scale: [{ at: 0, value: 1 }, { at: 60, value: 1.3 }] } } }]);
    expect(shownShortSide(keyed.doc, keyed.m, OPTIONS)).toBe(1440);
  });

  it('its own size when a clip of it has a mask, a border, round corners, a shadow, a chroma key or a removed background (drawn in the file\'s pixels)', () => {
    const cut = project([{ id: 'c1', start: 0, in: 0, out: 90, extra: { removeBg: true } }]);
    expect(shownShortSide(cut.doc, cut.m, OPTIONS)).toBeNull();
    const round = project([{ id: 'c1', start: 0, in: 0, out: 90, extra: { frameStyle: { radius: 40 } } }]);
    expect(shownShortSide(round.doc, round.m, OPTIONS)).toBeNull();
  });

  it('the smaller picture keeps its shape with even sides, and the plan places it exactly where the full picture went', () => {
    expect(sizeAtShortSide(2160, 3840, 1080)).toEqual({ width: 1080, height: 1920 });
    expect(sizeAtShortSide(3840, 2160, 720)).toEqual({ width: 1280, height: 720 });
    expect(sizeAtShortSide(1920, 1080, 2160)).toEqual({ width: 1920, height: 1080 });
    expect(sizeAtShortSide(1001, 563, 540)).toEqual({ width: 960, height: 540 });
    // The plan: the clip's scale and crop are those of a 1080 x 1920 picture, read from the piece that holds its frames.
    const { doc } = project([{ id: 'c1', start: 0, in: 300, out: 450 }, { id: 'c2', start: 150, in: 1200, out: 1260 }]);
    const colorIn = new Map([['a', colorReading({ matrix: 'bt2020nc', range: 'tv' })], ['sdr:a', colorReading({ matrix: 'bt709', range: 'tv' })]]);
    const sdrPieces = new Map([['a', [{ path: '/cache/p1.mp4', fromSec: 8, toSec: 17 }, { path: '/cache/p2.mp4', fromSec: 38, toSec: 44 }]]]);
    const small = planRuns(buildExportPlan(doc, OPTIONS, { texts: [], reversed: new Map(), sdrPieces, pictureSizes: new Map([['sdr:a', { width: 1080, height: 1920 }]]), colorIn, workDir: '/work' }, '/out/x.mp4'));
    const args = small.flatMap((r) => r.args);
    expect(args).toContain('file:/cache/p1.mp4');
    expect(args).toContain('file:/cache/p2.mp4');
    expect(args).not.toContain('file:/m/a.mov');
    // The whole picture is taken (the crop is in the copy's own pixels) and lands on the same place and size as the full-size copy's.
    const graph = small.flatMap((r) => r.files.map((f) => f.content)).join('\n');
    const full = planRuns(buildExportPlan(doc, OPTIONS, { texts: [], reversed: new Map(), sdrPieces, colorIn, workDir: '/work' }, '/out/x.mp4')).flatMap((r) => r.files.map((f) => f.content)).join('\n');
    expect(full).toContain('crop=2160:3840:0:0,scale=1080:1920');
    expect(graph).toContain('crop=1080:1920:0:0,scale=1080:1920');
    expect(graph).toBe(full.replaceAll('crop=2160:3840:0:0', 'crop=1080:1920:0:0'));
    // A clip whose frames no piece holds is an error with the clip's file in it, never a wrong picture.
    const short = new Map([['a', [{ path: '/cache/p1.mp4', fromSec: 8, toSec: 17 }]]]);
    expect(() => planRuns(buildExportPlan(doc, OPTIONS, { texts: [], reversed: new Map(), sdrPieces: short, colorIn, workDir: '/work' }, '/out/x.mp4'))).toThrow('The converted copy of "a.mov" does not hold the part a clip shows.');
  });

  it('the tone map on other systems writes the same smaller size, in the conversion itself', () => {
    const size = { width: 1080, height: 1920 };
    expect(placeboFilter({ format: 'yuv444p', size })).toMatch(/^libplacebo=w=1080:h=1920:tonemapping=/);
    expect(zscaleFilters({ format: 'yuv444p', size })[0]).toBe('scale=1080:1920:flags=bicubic');
    expect(placeboFilter({ format: 'yuv444p' })).not.toContain('w=');
  });
});

describe('the names of the kept copies', () => {
  const source = { path: '/m/a.mov', stamp: '123456:1700000000000', engine: 'apple-7' };
  const req = (o: Partial<CopyRequest> = {}): CopyRequest => ({ source, shortSide: 1080, fromSec: 8, toSec: 17, ...o });

  it('a name holds hashes and numbers only: the path, the identity with the engine, the size and the seconds', () => {
    const name = copyName(req());
    expect(name).toMatch(/^[0-9a-f]{20}-[0-9a-f]{20}-1080-8-17\.mp4$/);
    expect(name).not.toContain('a.mov');
    expect(copyName(req({ shortSide: null }))).toMatch(/-full-8-17\.mp4$/);
    // Every part of the key changes the name.
    const others = [req({ source: { ...source, path: '/m/b.mov' } }), req({ source: { ...source, stamp: '123457:1700000000000' } }), req({ source: { ...source, engine: 'apple-8' } }), req({ shortSide: 720 }), req({ fromSec: 9 }), req({ toSec: 18 })];
    expect(new Set([name, ...others.map(copyName)]).size).toBe(7);
    expect(copyName(req())).toBe(name);
  });

  it('a kept copy is used when it holds all of the part at the same size; the smallest such', () => {
    const names = [copyName(req({ fromSec: 0, toSec: 60 })), copyName(req({ fromSec: 6, toSec: 20 })), copyName(req({ shortSide: 720 })), copyName(req({ fromSec: 9, toSec: 17 })), 'notes.txt', copyName(req({ source: { ...source, path: '/m/b.mov' } }))];
    expect(coveringCopy(names, req())).toBe(names[1]);
    expect(coveringCopy(names, req({ fromSec: 2, toSec: 17 }))).toBe(names[0]);
    expect(coveringCopy(names, req({ toSec: 61 }))).toBeNull();
    expect(coveringCopy(names, req({ shortSide: null }))).toBeNull();
    expect(coveringCopy(names, req({ source: { ...source, engine: 'apple-8' } }))).toBeNull();
  });

  it('copies of an older state of the file, or by an older engine, are stale; other files\' copies are not', () => {
    const old = copyName(req({ source: { ...source, stamp: 'old' } }));
    const engine = copyName(req({ source: { ...source, engine: 'apple-6' }, shortSide: null }));
    const other = copyName(req({ source: { ...source, path: '/m/b.mov', stamp: 'old' } }));
    expect(staleCopies([copyName(req()), old, engine, other, 'x.txt'], source).sort()).toEqual([old, engine].sort());
  });

  it('over the limit, the copies used longest ago go first, never one in use', () => {
    const files = [{ name: 'new', bytes: 4, usedMs: 300 }, { name: 'old', bytes: 4, usedMs: 100 }, { name: 'mid', bytes: 4, usedMs: 200 }];
    expect(copiesToRemove(files, 12, () => false)).toEqual([]);
    expect(copiesToRemove(files, 8, () => false)).toEqual(['old']);
    expect(copiesToRemove(files, 4, () => false)).toEqual(['old', 'mid']);
    expect(copiesToRemove(files, 8, (n) => n === 'old')).toEqual(['mid']);
    expect(copiesToRemove(files, 0, () => true)).toEqual([]);
    expect(HDR_COPY_CACHE_BYTES).toBe(8 * 1024 ** 3);
  });
});

describe('the cache folder', () => {
  let dir = '';
  let k = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-export-copies-'));
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const folder = () => join(dir, `cache-${(k += 1)}`);
  const source = { path: '/m/a.mov', stamp: 's1', engine: 'apple-7' };
  const req = (o: Partial<CopyRequest> = {}): CopyRequest => ({ source, shortSide: 1080, fromSec: 8, toSec: 17, ...o });
  const write = (bytes = 1000) => async (out: string) => {
    writeFileSync(out, Buffer.alloc(bytes));
    return 'ok' as const;
  };

  it('a piece is made once, and the next export (and the next timeline) finds it; nothing half-written keeps a cache name', async () => {
    const d = folder();
    let made = 0;
    const make = async (out: string) => {
      made += 1;
      // Written under a temporary name in the folder, never under the name exports look for.
      expect(out).toMatch(/\.part\.mp4$/);
      expect(existsSync(out.replace(/\.[0-9a-f]+\.part\.mp4$/, ''))).toBe(false);
      return write()(out);
    };
    const first = new HdrCopyCache(d);
    const a = await first.get(req(), make);
    expect(a).toMatchObject({ fromSec: 8, toSec: 17, made: true });
    await first.release();
    const second = new HdrCopyCache(d);
    // A part inside it (a trimmed clip, another timeline of the project): the same file, not made again.
    const b = await second.get(req({ fromSec: 10, toSec: 15 }), make);
    expect(b).toMatchObject({ path: (a as { path: string }).path, fromSec: 8, toSec: 17, made: false });
    // Another size or a part outside it is made.
    expect(await second.get(req({ shortSide: 720 }), make)).toMatchObject({ made: true });
    expect(await second.get(req({ toSec: 30 }), make)).toMatchObject({ made: true, fromSec: 8, toSec: 30 });
    await second.release();
    expect(made).toBe(3);
    expect(readdirSync(d).sort()).toEqual([copyName(req()), copyName(req({ shortSide: 720 })), copyName(req({ toSec: 30 }))].sort());
  });

  it('a failed or stopped conversion leaves nothing behind, and is said', async () => {
    const d = folder();
    const cache = new HdrCopyCache(d);
    expect(await cache.get(req(), async (out) => (writeFileSync(out, 'half'), { failed: 'no decoder' }))).toEqual({ failed: 'no decoder' });
    expect(await cache.get(req(), async (out) => (writeFileSync(out, 'half'), 'stopped' as const))).toBe('stopped');
    expect(await cache.get(req(), async () => Promise.reject(new Error('boom')))).toEqual({ failed: 'boom' });
    const stop = new AbortController();
    stop.abort();
    expect(await cache.get(req(), write(), stop.signal)).toBe('stopped');
    await cache.release();
    expect(readdirSync(d)).toEqual([]);
  });

  it('a folder where a copy should be (a damaged cache) ends the search, and the conversion fails with a reason', { timeout: 10_000 }, async () => {
    const d = folder();
    mkdirSync(join(d, copyName(req()), 'x'), { recursive: true });
    const cache = new HdrCopyCache(d);
    expect(await cache.find(req())).toBeNull();
    expect(await cache.get(req(), write())).toMatchObject({ failed: expect.any(String) });
    await cache.release();
  });

  it('a changed file gets new copies and its old ones are removed', async () => {
    const d = folder();
    const one = new HdrCopyCache(d);
    await one.get(req(), write());
    await one.release();
    const two = new HdrCopyCache(d);
    const changed = req({ source: { ...source, stamp: 's2' } });
    expect(await two.get(changed, write())).toMatchObject({ made: true });
    await two.release();
    expect(readdirSync(d)).toEqual([copyName(changed)]);
  });

  it('two exports at once: one conversion for the same piece, and no export\'s clean-up removes a copy another one reads', async () => {
    const d = folder();
    let made = 0;
    let open: (() => void) | null = null;
    const slow = async (out: string) => {
      made += 1;
      await new Promise<void>((r) => (open = r));
      return write(1000)(out);
    };
    // A limit of 1500 bytes: one copy fits, two do not.
    const x = new HdrCopyCache(d, 1500);
    const y = new HdrCopyCache(d, 1500);
    const gx = x.get(req(), slow);
    const gy = y.get(req(), slow);
    await new Promise((r) => setTimeout(r, 50));
    open!();
    const [rx, ry] = await Promise.all([gx, gy]);
    expect(made).toBe(1);
    expect((rx as { path: string }).path).toBe((ry as { path: string }).path);
    expect([(rx as { made: boolean }).made, (ry as { made: boolean }).made].sort()).toEqual([false, true]);
    // x makes a second, newer copy and ends: over the limit, the older one would go, but y still reads it.
    const other = await x.get(req({ source: { path: '/m/b.mov', stamp: 's1', engine: 'apple-7' } }), write(1000));
    utimesSync((rx as { path: string }).path, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await x.release();
    expect(existsSync((ry as { path: string }).path)).toBe(true);
    // (The one nobody holds went instead.)
    expect(existsSync((other as { path: string }).path)).toBe(false);
    await y.release();
    expect(readdirSync(d)).toEqual([copyName(req())]);
  });

  it('an export whose conversion was stopped with another export makes the piece itself', async () => {
    const d = folder();
    const stop = new AbortController();
    let release: (() => void) | null = null;
    const x = new HdrCopyCache(d);
    const y = new HdrCopyCache(d);
    const gx = x.get(req(), async () => (await new Promise<void>((r) => (release = r)), 'stopped' as const), stop.signal);
    await new Promise((r) => setTimeout(r, 20));
    const gy = y.get(req(), write());
    await new Promise((r) => setTimeout(r, 20));
    stop.abort();
    release!();
    expect(await gx).toBe('stopped');
    expect(await gy).toMatchObject({ made: true });
    await x.release();
    await y.release();
  });

  it('the folder is brought back under its limit, oldest first, and old half-written files go', async () => {
    const d = folder();
    const cache = new HdrCopyCache(d, 2500);
    const names: string[] = [];
    for (const [i, from] of [100, 200, 300].entries()) {
      const got = (await cache.get(req({ fromSec: from, toSec: from + 5 }), write(1000))) as { path: string };
      utimesSync(got.path, new Date(Date.now() - (3 - i) * 60_000), new Date(Date.now() - (3 - i) * 60_000));
      names.push(got.path);
    }
    writeFileSync(join(d, 'x.abc.part.mp4'), 'half');
    utimesSync(join(d, 'x.abc.part.mp4'), new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));
    writeFileSync(join(d, 'y.abc.part.mp4'), 'being written');
    // In use: nothing is removed, whatever the size.
    await trimCopies(d, 2500);
    expect(names.map((p) => existsSync(p))).toEqual([true, true, true]);
    await cache.release();
    expect(names.map((p) => existsSync(p))).toEqual([false, true, true]);
    expect(existsSync(join(d, 'x.abc.part.mp4'))).toBe(false);
    expect(existsSync(join(d, 'y.abc.part.mp4'))).toBe(true);
    // Using a copy makes it the newest.
    const again = new HdrCopyCache(d, 1500);
    await again.get(req({ fromSec: 200, toSec: 205 }), write());
    await again.release();
    expect(names.map((p) => existsSync(p))).toEqual([false, true, false]);
    expect(statSync(names[1]).mtimeMs).toBeGreaterThan(Date.now() - 10_000);
    // A folder that is not there is no error.
    await trimCopies(join(d, 'nothing'));
  });
});
