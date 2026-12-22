import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { makeHdrClip } from '../core/hdrClips';
import { dismissToasts, doc, expect, exportAsPreviewed, fixture, frame, launch, mediaCache, openProjectViaMenu, previewRgb, setSize, shot, smallRgb, stubDialogs, test, tmpDir, waitForSdrCopies, waitForVideo } from './helpers';

/**
 * Long videos on the timeline while they play (following the
 * playhead, panning by hand, speed). Its HDR preview copies and draw correction were removed
 * later (tests/e2e/m61.spec.ts): the preview plays every file as it is.
 */

const USER: Author = { kind: 'user', name: 'You' };
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

const seek = (page: Page, f: number) => page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
const renders = (page: Page) => page.evaluate(() => ({ ...((window as unknown as { __cutroomRenders?: Record<string, number> }).__cutroomRenders ?? {}) }));

/** Save a project made with the core editor and open it in a fresh app. */
async function openDoc(name: string, build: (ed: Editor, run: (body: Parameters<Editor['apply']>[0]) => void) => void, opts: { env?: Record<string, string>; clips: number; chat?: 'open' | 'closed'; keepData?: boolean }) {
  const dir = join(tmpDir, `m43-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ed = new Editor();
  build(ed, (body) => ed.apply(body, { author: USER, baseVersion: ed.version }));
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const launched = await launch(`m43-${name}`, 'e2e', { chat: opts.chat ?? 'closed', keepData: opts.keepData, env: { CUTROOM_CHAT_MOCK: '1', ...(opts.env ?? {}) } });
  await setSize(launched.app, launched.page, 1440, 900);
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  // (Only clips in or near the view are drawn, so the document is counted, and at least one clip shows.)
  await expect.poll(() => doc(launched.page).then((d) => d.clips.length), { timeout: 30_000 }).toBe(opts.clips);
  await expect(launched.page.getByTestId('clip').first()).toBeVisible({ timeout: 30_000 });
  await dismissToasts(launched.page);
  return { ...launched, dir, path };
}

/**
 * 160x90 footage `seconds` long (a plain gray picture and a tone), made
 * once per test. The timeline tests only need its length: a plain picture and 8 kHz sound make 35
 * minutes in about 3 s and 3 MB (48 kHz sound alone took about 15 s, and the moving test picture made 58 MB).
 */
function longFootage(name: string, seconds: number): string {
  const dir = join(mediaCache, 'm43-footage');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.mp4`);
  if (!existsSync(file)) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=160x90:r=30:d=${seconds}`, '-f', 'lavfi', '-i', `sine=f=440:r=8000:d=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '40', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '8k', '-ar', '8000', '-shortest', file], { timeout: 120_000 });
    expect(r.status, String(r.stderr)).toBe(0);
  }
  return file;
}

/** Where the playhead is on screen: its frame, its x in the lanes, and the visible lanes. */
const playheadView = (page: Page) =>
  page.getByTestId('timeline-scroll').evaluate((el) => {
    const ph = el.querySelector<HTMLElement>('[data-testid=playhead]')!;
    const x = Number(/translateX\(([-\d.]+)px\)/.exec(ph.style.transform)?.[1] ?? NaN);
    return { frame: Number(ph.dataset.frame), x, left: el.scrollLeft, width: el.clientWidth - 156 };
  });

async function openLong(name: string, clips: number, seconds: number) {
  const file = longFootage(`long-${seconds}`, seconds);
  return openDoc(
    name,
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'm1', path: file, name: 'long.mp4', kind: 'video', probe: { durationSec: seconds, hasVideo: true, hasAudio: true, width: 160, height: 90, fps: 30 }, proxy: null } });
      for (let i = 0; i < clips; i += 1) run({ type: 'addClip', clip: { id: `c${i}`, trackId: v, mediaId: 'm1', start: i * seconds * 30, in: 0, out: seconds * 30 } });
    },
    { clips },
  );
}

test('follow: while it plays, the view pages along with the playhead; the timeline is not re-rendered on every frame', async () => {
  const { page, errors } = await openLong('follow', 2, 60);
  // Zoomed in, so the playhead reaches the right edge within a second or two.
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('=');
  const r0 = await renders(page);
  const f0 = await frame(page);
  await page.keyboard.press('Space');
  const seen: { x: number; left: number; width: number }[] = [];
  for (let i = 0; i < 24; i += 1) {
    await page.waitForTimeout(150);
    seen.push(await playheadView(page));
  }
  const r1 = await renders(page);
  const played = (await frame(page)) - f0;
  await page.keyboard.press('Space');
  // The playhead was always in view, and the view moved (paged) to keep it there.
  for (const s of seen) {
    expect(s.x).toBeGreaterThanOrEqual(s.left);
    expect(s.x).toBeLessThanOrEqual(s.left + s.width);
  }
  expect(seen.at(-1)!.left).toBeGreaterThan(seen[0].left);
  // About 3.6 s of playing (100 frames or so): a handful of renders (play, pages), not one per frame.
  // Counted against the frames that played, so a busy computer (fewer frames, a page or two more) does
  // not fail it, while a render on every frame (100%) still would.
  const timelineRenders = (r1.timeline ?? 0) - (r0.timeline ?? 0);
  const appRenders = (r1.app ?? 0) - (r0.app ?? 0);
  console.log(`follow: ${seen.length} samples in view; while ${played} frames played, the timeline rendered ${timelineRenders} times and the editor ${appRenders} times`);
  expect(played).toBeGreaterThan(30);
  expect(timelineRenders / played).toBeLessThan(0.25);
  expect(appRenders / played).toBeLessThan(0.1);
  expect(errors).toEqual([]);
});

test('follow: panning by hand while it plays stops following (playback goes on); F, the button, or playing again follow again', async () => {
  const { page, errors } = await openLong('pan', 2, 60);
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('=');
  const scroll = page.getByTestId('timeline-scroll');
  const box = (await scroll.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.press('Space');
  await page.waitForTimeout(500);
  await expect(page.getByTestId('follow-playhead')).toHaveCount(0);
  // Swipe sideways to look further on: the view stays where it was put.
  const before = await scroll.evaluate((el) => el.scrollLeft);
  for (let i = 0; i < 20; i += 1) await page.mouse.wheel(150, 0);
  await expect.poll(() => scroll.evaluate((el) => el.scrollLeft)).toBeGreaterThan(before + 2500);
  // Every swipe has arrived (they are handled one after another; on Linux the last came after the check above).
  let put = -1;
  await expect.poll(async () => {
    const was = put;
    put = await scroll.evaluate((el) => el.scrollLeft);
    return put === was;
  }, { intervals: [150] }).toBe(true);
  const f0 = await playheadView(page);
  await page.waitForTimeout(1500);
  const f1 = await playheadView(page);
  // Playback went on (the playhead moved, off screen now); the view did not.
  expect(f1.frame).toBeGreaterThan(f0.frame + 20);
  expect(await scroll.evaluate((el) => el.scrollLeft)).toBe(put);
  expect(f1.x).toBeLessThan(f1.left);
  await expect(page.getByTestId('follow-playhead')).toBeVisible();
  await expect(page.getByTestId('follow-playhead')).toHaveAttribute('title', 'Follow the playhead (F)');
  await shot(page, 'm43-03-follow-button-1440');
  // Option+scroll (moving along) also stops following; F brings the playhead back and follows again.
  await page.keyboard.press('f');
  await expect(page.getByTestId('follow-playhead')).toHaveCount(0);
  const back = await playheadView(page);
  expect(back.x).toBeGreaterThanOrEqual(back.left);
  expect(back.x).toBeLessThanOrEqual(back.left + back.width);
  await page.waitForTimeout(1500);
  const later = await playheadView(page);
  expect(later.x).toBeGreaterThanOrEqual(later.left);
  expect(later.x).toBeLessThanOrEqual(later.left + later.width);
  await page.keyboard.down('Alt');
  await page.mouse.wheel(0, -1200);
  await page.keyboard.up('Alt');
  await expect(page.getByTestId('follow-playhead')).toBeVisible();
  // The button does the same as F.
  await page.getByTestId('follow-playhead').click();
  await expect(page.getByTestId('follow-playhead')).toHaveCount(0);
  // Zooming with the mouse stops following too; pausing and playing again follows again.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Shift');
  await expect(page.getByTestId('follow-playhead')).toBeVisible();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('follow-playhead')).toHaveCount(0);
  await page.keyboard.press('Space');
  await page.waitForTimeout(1500);
  const again = await playheadView(page);
  expect(again.x).toBeGreaterThanOrEqual(again.left);
  expect(again.x).toBeLessThanOrEqual(again.left + again.width);
  await page.keyboard.press('Space');
  // Paused, F still brings the playhead into view.
  await scroll.evaluate((el) => (el.scrollLeft = 0));
  await page.keyboard.press('f');
  const shown = await playheadView(page);
  expect(shown.x).toBeGreaterThanOrEqual(shown.left);
  expect(shown.x).toBeLessThanOrEqual(shown.left + shown.width);
  expect(errors).toEqual([]);
});

test('perf: four clips of 35 minutes; playing and panning at once stays smooth, and the pan lands where it was put', async () => {
  test.setTimeout(600_000);
  const { page, errors } = await openLong('perf', 4, 35 * 60);
  await page.waitForTimeout(3000); // filmstrips and waveforms
  const scroll = page.getByTestId('timeline-scroll');
  const box = (await scroll.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries(((await cdp.send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.map((m) => [m.name, m.value]));
  const meter = () =>
    page.evaluate(() => {
      const w = window as unknown as { __m: { d: number[]; on: boolean } };
      w.__m = { d: [], on: true };
      let last = performance.now();
      const loop = () => {
        if (!w.__m.on) return;
        const now = performance.now();
        w.__m.d.push(now - last);
        last = now;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
  const stop = () =>
    page.evaluate(() => {
      const w = window as unknown as { __m: { d: number[]; on: boolean } };
      w.__m.on = false;
      const d = w.__m.d.slice(2).sort((a, b) => a - b);
      return { n: d.length, median: d[Math.floor(d.length / 2)], p95: d[Math.floor(d.length * 0.95)], over33: d.filter((x) => x > 33.4).length / d.length };
    });
  await page.keyboard.press('Space');
  await page.waitForTimeout(500);
  const m0 = await metrics();
  await page.waitForTimeout(3000);
  const m1 = await metrics();
  const perSec = (k: string) => (((m1[k] ?? 0) - (m0[k] ?? 0)) / (m1.Timestamp - m0.Timestamp)) * 1000;
  console.log(`perf: playing, main thread per second: script ${perSec('ScriptDuration').toFixed(0)} ms, layout ${perSec('LayoutDuration').toFixed(0)} ms, style ${perSec('RecalcStyleDuration').toFixed(0)} ms, all tasks ${perSec('TaskDuration').toFixed(0)} ms`);
  // Pan while it plays: 120 swipe steps of 40 px.
  const before = await scroll.evaluate((el) => el.scrollLeft);
  await meter();
  const p0 = await metrics();
  for (let i = 0; i < 120; i += 1) {
    await page.mouse.wheel(40, 0);
    await page.waitForTimeout(16);
  }
  const p1 = await metrics();
  const frames = await stop();
  const pan = (k: string) => (((p1[k] ?? 0) - (p0[k] ?? 0)) / (p1.Timestamp - p0.Timestamp)) * 1000;
  await expect.poll(() => scroll.evaluate((el) => el.scrollLeft)).toBe(before + 4800);
  console.log(`perf: panning while playing: ${frames.n} frames, median ${frames.median.toFixed(1)} ms, p95 ${frames.p95.toFixed(1)} ms, ${(frames.over33 * 100).toFixed(1)}% over 33 ms; script ${pan('ScriptDuration').toFixed(0)} ms/s, all tasks ${pan('TaskDuration').toFixed(0)} ms/s`);
  // 60 fps means a frame every 16.7 ms; allow a busy test machine some slack.
  expect(frames.p95).toBeLessThan(34);
  expect(await frame(page)).toBeGreaterThan(0);
  await page.keyboard.press('Space');
  expect(errors).toEqual([]);
});

test('the preview keeps media elements only for clips near the playhead (3,000 clips play, seek and show)', async () => {
  test.setTimeout(300_000);
  const { page, errors } = await openDoc(
    'many',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'm1', path: fixture, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
      const commands = Array.from({ length: 3000 }, (_, i) => ({ type: 'addClip' as const, clip: { id: `k${i}`, trackId: v, mediaId: 'm1', start: i * 6, in: (i * 6) % 200, out: ((i * 6) % 200) + 6 } }));
      run({ type: 'batch', label: 'Many clips', commands });
    },
    { clips: 3000 },
  );
  const elements = () => page.evaluate(() => document.querySelectorAll('[data-testid=preview-stage] video, [data-testid=preview-stage] audio').length);
  expect((await doc(page)).clips.length).toBe(3000);
  expect(await elements()).toBeLessThanOrEqual(48);
  for (const f of [9000, 17_990, 30]) {
    await seek(page, f);
    await waitForVideo(page);
    expect(await elements()).toBeLessThanOrEqual(48);
  }
  await page.keyboard.press('Space');
  await page.waitForTimeout(2000);
  await page.keyboard.press('Space');
  expect(await frame(page)).toBeGreaterThan(40);
  await waitForVideo(page);
  expect(await elements()).toBeLessThanOrEqual(48);
  // Only the clips in or near the view are in the page, and panning across them stays smooth.
  const drawnClips = () => page.getByTestId('clip').count();
  expect(await drawnClips()).toBeLessThan(400);
  const scroll = page.getByTestId('timeline-scroll');
  const box = (await scroll.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    const w = window as unknown as { __m: { d: number[]; on: boolean } };
    w.__m = { d: [], on: true };
    let last = performance.now();
    const loop = () => {
      if (!w.__m.on) return;
      const now = performance.now();
      w.__m.d.push(now - last);
      last = now;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
  for (let i = 0; i < 120; i += 1) {
    await page.mouse.wheel(60, 0);
    await page.waitForTimeout(16);
  }
  const pan = await page.evaluate(() => {
    const w = window as unknown as { __m: { d: number[]; on: boolean } };
    w.__m.on = false;
    const d = w.__m.d.slice(2).sort((a, b) => a - b);
    return { n: d.length, median: d[Math.floor(d.length / 2)], p95: d[Math.floor(d.length * 0.95)] };
  });
  console.log(`3,000 clips: ${await drawnClips()} clips in the page; panning: ${pan.n} frames, median ${pan.median.toFixed(1)} ms, p95 ${pan.p95.toFixed(1)} ms`);
  expect(await drawnClips()).toBeLessThan(400);
  expect(pan.p95).toBeLessThan(34);
  expect(errors).toEqual([]);
});

// ---- Bug fixes ----

const BAR_LEVELS = [16, 32, 56, 80, 104, 128, 152, 176, 200, 224, 240];
/** SDR grey bars (BT.709, as cameras tag them) at a size, made once per run. */
function greyBars(w: number, h: number): string {
  const dir = join(mediaCache, 'm43-bars');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `bars-${h}.mp4`);
  if (!existsSync(file)) {
    const ppm = join(dir, `bars-${h}.ppm`);
    const row = Buffer.alloc(w * 3);
    for (let x = 0; x < w; x += 1) row.fill(BAR_LEVELS[Math.min(BAR_LEVELS.length - 1, Math.floor((x * BAR_LEVELS.length) / w))], x * 3, x * 3 + 3);
    writeFileSync(ppm, Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), ...Array.from({ length: h }, () => row)]));
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '30', '-i', ppm, '-t', '2', '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', '-c:v', 'libx264', '-crf', '8', '-g', '30', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', file], { timeout: 120_000 });
    expect(r.status, String(r.stderr)).toBe(0);
  }
  return file;
}
/** How far a grey of the export may be from the preview's, of 255. */
const GREY_LIMIT = 4;
const SMALL_GREY_LIMIT = 14;
/** The value at the centre of each bar of a 16:9 picture (an RGB24 frame of `w` x `h`). */
function barValues(rgb: Buffer, w: number, h: number): number[] {
  return BAR_LEVELS.map((_, i) => {
    const x = Math.floor(((i + 0.5) / BAR_LEVELS.length) * w);
    const y = Math.floor(h / 2);
    const o = (y * w + x) * 3;
    return (rgb[o] + rgb[o + 1] + rgb[o + 2]) / 3;
  });
}

test('SDR grey bars at 1080p, 480p and 180p: the export, shown by the same preview, has the greys the timeline showed', async () => {
  test.setTimeout(300_000);
  const sizes = [[1920, 1080], [854, 480], [320, 180]] as const;
  const files = sizes.map(([w, h]) => greyBars(w, h));
  const { app, page, errors, dir } = await openDoc(
    'gamma',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: 1920, height: 1080, fps: 30 } });
      sizes.forEach(([w, h], i) => {
        run({ type: 'addMedia', media: { id: `m${i}`, path: files[i], name: `bars-${h}.mp4`, kind: 'video', probe: { durationSec: 2, hasVideo: true, hasAudio: false, width: w, height: h, fps: 30 }, proxy: null } });
        run({ type: 'addClip', clip: { id: `c${i}`, trackId: v, mediaId: `m${i}`, start: i * 60, in: 0, out: 60 } });
      });
    },
    { clips: 3 },
  );
  const out = join(dir, 'export.mp4');
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  const shots = [[0, 30], [1, 90], [2, 150]] as const;
  const seen = new Map<number, number[]>();
  for (const [, f] of shots) {
    await seek(page, f);
    await expect.poll(() => frame(page)).toBe(f);
    await waitForVideo(page);
    seen.set(f, barValues(await previewRgb(page, '480:270', 600), 480, 270));
  }
  await shot(page, 'm43-04-grey-bars-1440');
  // The file holds the bars as they were made (ffmpeg reads it).
  for (const [i, f] of shots) {
    const held = barValues(smallRgb(out, f, '480:270'), 480, 270);
    held.forEach((v, k) => expect(Math.abs(v - BAR_LEVELS[k]), `${sizes[i][1]}p bar ${BAR_LEVELS[k]} in the file`).toBeLessThanOrEqual(3));
  }
  // The same-path check (helpers.ts exportAsPreviewed): the preview of the export against the preview of the timeline.
  const exported = await exportAsPreviewed({ app, page, errors }, out, shots.map((x) => x[1]), '480:270');
  for (const [i, f] of shots) {
    const was = seen.get(f)!;
    const now = barValues(exported.get(f)!, 480, 270);
    const worst = Math.max(...was.map((v, k) => Math.abs(v - now[k])));
    console.log(`grey bars ${sizes[i][1]}p: preview ${was.map((v) => v.toFixed(0)).join(' ')} | the export in the preview ${now.map((v) => v.toFixed(0)).join(' ')} | worst ${worst.toFixed(1)} of 255`);
    // (180p: Chromium draws small video it decodes in software with the file's own greys, and larger
    // video, the 1080p export included, with Apple's gamma on a Mac: up to 11 of 255 apart in the mid-tones.)
    was.forEach((v, k) => expect(Math.abs(v - now[k]), `${sizes[i][1]}p bar ${BAR_LEVELS[k]}`).toBeLessThanOrEqual(sizes[i][1] === 180 ? SMALL_GREY_LIMIT : GREY_LIMIT));
  }
  expect(errors).toEqual([]);
});

test('pausing after a pan leaves the view where it was put', async () => {
  const { page, errors } = await openLong('pause', 2, 60);
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('=');
  const scroll = page.getByTestId('timeline-scroll');
  const box = (await scroll.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.press('Space');
  await page.waitForTimeout(400);
  for (let i = 0; i < 20; i += 1) await page.mouse.wheel(150, 0);
  await expect(page.getByTestId('follow-playhead')).toBeVisible();
  await page.waitForTimeout(300);
  const put = await scroll.evaluate((el) => el.scrollLeft);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'false');
  await page.waitForTimeout(500);
  expect(await scroll.evaluate((el) => el.scrollLeft)).toBe(put);
  // A deliberate frame step still brings the playhead into view.
  await page.keyboard.press('ArrowRight');
  const v = await playheadView(page);
  expect(v.x).toBeGreaterThanOrEqual(v.left);
  expect(v.x).toBeLessThanOrEqual(v.left + v.width);
  expect(errors).toEqual([]);
});

test('Space plays after Open; an HDR clip plays at once and gets its SDR copy, also in a project whose probe says nothing about HDR', async () => {
  const media = join(mediaCache, 'm43-hdr-media');
  mkdirSync(media, { recursive: true });
  const hlg = join(media, 'hlg-plain.mov');
  if (!existsSync(hlg)) makeHdrClip(hlg, { transfer: 'hlg', bits: 10, frames: 30 });
  const { page, errors } = await openDoc(
    'plain',
    (ed, run) => {
      run({ type: 'setSettings', settings: { width: 480, height: 270, fps: 30 } });
      // An older (or agent-written) project: its probe does not say the file is HDR.
      run({ type: 'addMedia', media: { id: 'm1', path: hlg, name: 'hlg.mov', kind: 'video', probe: { durationSec: 1, hasVideo: true, hasAudio: false, width: 480, height: 270, fps: 30 }, proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm1', start: 0, in: 0, out: 30 } });
    },
    { clips: 1 },
  );
  // Space plays (the titlebar's project button let go of the focus after Open).
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'true');
  await page.keyboard.press('Space');
  // The picture is there at once, with no note over it; the main process finds the file HDR by itself
  // (ffprobe), so it is drawn in the standard range and then plays its exact SDR copy.
  await waitForVideo(page);
  await expect(page.getByTestId('preparing-sdr')).toHaveCount(0);
  await waitForSdrCopies(page);
  const shown = page.locator('[data-testid=preview-stage] video[data-clip-id=c1]');
  await expect(shown).toHaveCount(1);
  expect(await shown.getAttribute('data-proxy')).toBe('sdr');
  expect(decodeURIComponent(await shown.evaluate((v) => (v as HTMLVideoElement).currentSrc))).toMatch(/proxies\/preview-[0-9a-f]{32}\.mp4/);
  expect(errors).toEqual([]);
});

test('the chat\'s playhead chip follows the playhead while it plays', async () => {
  const { page, errors } = await openLong('chip', 1, 60);
  await page.getByTestId('rail-chat').click();
  const chip = page.getByTestId('playhead-chip');
  await expect(chip).toBeVisible();
  const before = await chip.textContent();
  await page.keyboard.press('Space');
  await page.waitForTimeout(800);
  const during = await chip.textContent();
  await page.keyboard.press('Space');
  expect(during).not.toBe(before);
  expect(errors).toEqual([]);
});
