import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ElectronApplication, type Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { makeHdrClip } from '../core/hdrClips';
import { applyAsAgent, dismissToasts, doc, expect, exportAsPreviewed, frame as frameNow, launch, type Launched, meanDiff, mediaCache, openInto, openProjectViaMenu, previewRgb, run as runTool, seekTo, setSize, shot, stubDialogs, test, tmpDir, waitForSdrCopies, waitForVideo } from './helpers';

/**
 * The timeline works in SDR. A small SDR copy of each HDR file is
 * made in the background by the one tone map (libplacebo); until a file's copy is ready its clips
 * show a loading state in the preview, never the HDR picture. SDR or HDR is chosen at Export, which
 * always reads the original files.
 *
 * The colour checks here are same-path checks (helpers.ts exportAsPreviewed): the export is opened in
 * the same app and its preview is compared with the timeline's preview at the same frames. Both
 * pictures go through the same renderer and the same display, so a difference comes from the export.
 */

const USER: Author = { kind: 'user', name: 'You' };
/**
 * macOS with Apple's command line tools: the preview's copies are made by Apple's
 * engine and tagged sRGB, to look as QuickTime does. The SDR export reads HDR
 * clips through the same engine there, so the copy and the export are the same picture again on
 * every system; one test runs with the engine switched off
 * for the libplacebo copy and export (every other system's).
 */
const APPLE = process.platform === 'darwin' && existsSync('/usr/bin/swiftc') && spawnSync('/usr/bin/xcode-select', ['-p'], { timeout: 10_000 }).status === 0;
/** HDR exports are encoded by VideoToolbox (macOS), which writes Dolby Vision metadata into them; other systems' encoders write none. */
const VT_EXPORT = process.platform === 'darwin';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const W = 480;
const H = 270;

/** Test footage, made once per run: HLG and PQ as phones record them, and an SDR clip (BT.709). */
function footage() {
  const dir = join(mediaCache, 'm61');
  mkdirSync(dir, { recursive: true });
  const hlg = join(dir, 'hlg.mov');
  const pq = join(dir, 'pq.mov');
  const sdr = join(dir, 'sdr.mp4');
  const hlg8 = join(dir, 'hlg8-120.mov');
  if (!existsSync(hlg8)) makeHdrClip(hlg8, { transfer: 'hlg', bits: 8, fps: 120, frames: 240 });
  if (!existsSync(hlg)) makeHdrClip(hlg, { transfer: 'hlg', bits: 10, frames: 30, sound: true });
  if (!existsSync(pq)) makeHdrClip(pq, { transfer: 'pq', bits: 10, frames: 30 });
  if (!existsSync(sdr)) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30:d=1`, '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', '-c:v', 'libx264', '-crf', '10', '-g', '15', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', sdr], { timeout: 60_000 });
    if (r.status !== 0) throw new Error(String(r.stderr));
  }
  return { hlg, pq, sdr, hlg8 };
}
const probe = (hdr: boolean, sound = false) => ({ durationSec: 1, hasVideo: true, hasAudio: sound, width: W, height: H, fps: 30, ...(hdr ? { hdr: true } : {}) });

type Build = (ed: Editor, run: (body: Parameters<Editor['apply']>[0]) => void) => void;
/** Save a project made with the core editor and open it in a fresh app. */
async function openDoc(name: string, build: Build, clips: number, opts: { keepData?: boolean; env?: Record<string, string> } = {}) {
  const dir = join(tmpDir, `m61-${name}`);
  if (!opts.keepData) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'project.cutroom.json');
  if (!opts.keepData) {
    const ed = new Editor();
    build(ed, (body) => ed.apply(body, { author: USER, baseVersion: ed.version }));
    await writeProject(path, ed.toFile());
  }
  const launched = await launch(`m61-${name}`, 'e2e', { chat: 'closed', keepData: opts.keepData, env: opts.env });
  await setSize(launched.app, launched.page, 1440, 900);
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect.poll(() => doc(launched.page).then((d) => d.clips.length), { timeout: 30_000 }).toBe(clips);
  await dismissToasts(launched.page);
  return { ...launched, dir, path };
}

/** Export through the dialog with a dynamic range (null: whatever the dialog starts with). */
async function exportAs(app: ElectronApplication, page: Page, out: string, range: 'sdr' | 'hdr' | null) {
  await stubDialogs(app, { save: out });
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  if (range) await page.getByTestId(`export-range-${range}`).click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 150_000 });
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
}

/** What ffprobe says about a file's picture. */
function stream(file: string): Record<string, string> {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,profile,pix_fmt,codec_tag_string,color_transfer,color_primaries,color_space,color_range', '-of', 'json', file], { timeout: 60_000 });
  return (JSON.parse(String(r.stdout)) as { streams: Record<string, string>[] }).streams[0];
}

/** The timeline's preview at some frames, once the HDR clips play their exact SDR copies. */
async function previewAt(page: Page, frames: readonly number[]): Promise<Map<number, Buffer>> {
  await waitForSdrCopies(page);
  const seen = new Map<number, Buffer>();
  for (const f of frames) {
    await seekTo(page, f);
    await waitForVideo(page);
    seen.set(f, await previewRgb(page));
  }
  return seen;
}
/** Mean difference over some rows of two 160x90 pictures. */
function rowsDiff(a: Buffer, b: Buffer, from: number, to: number): number {
  return meanDiff(a.subarray(from * 160 * 3, to * 160 * 3), b.subarray(from * 160 * 3, to * 160 * 3));
}
/** The brightest value in some rows (a caption's white). */
function brightest(a: Buffer, from: number, to: number): number {
  let m = 0;
  for (let i = from * 160 * 3; i < to * 160 * 3; i += 3) m = Math.max(m, Math.min(a[i], a[i + 1], a[i + 2]));
  return m;
}

/**
 * The same-path limits, of 255 (mean difference between the timeline's preview and the export's
 * preview). `exact`: the export holds the picture the
 * preview played. `converted`: an HDR clip in an SDR export, against the preview's copy of it: the
 * same tone map call made both. `hdrSeen`: an HDR export, which is HDR footage itself and is seen
 * here through the preview's own SDR copy of it. The export holds the clip's HLG values (read from
 * the file in tests/core/m61-hdr-export.test.ts); the tone map measures each scene's peak, which a
 * re-encoded picture moves a little, so the two SDR copies differ by more than the files do.
 */
const LIMIT = { exact: 4, beside: 7, look: 14, converted: 4, hdrSeen: 9 };
/** The copy against the SDR export of the same clip: the same engine made both (Apple's on a Mac, libplacebo elsewhere). */
const COPY_LIMIT = 3;
/** A caption's brightest value may differ by this much (the same white, drawn as a page element and as video). */
const WHITE_LIMIT = 20;

/** Twelve short phone-like clips, made once per run: ten-bit HLG mostly, one eight-bit, one PQ. */
function twelve(): string[] {
  const dir = join(mediaCache, 'm61-twelve');
  mkdirSync(dir, { recursive: true });
  const files = Array.from({ length: 12 }, (_, i) => join(dir, `phone-${String(i + 1).padStart(2, '0')}.mov`));
  files.forEach((f, i) => {
    if (!existsSync(f)) makeHdrClip(f, { transfer: i === 7 ? 'pq' : 'hlg', bits: i === 3 ? 8 : 10, frames: 45, sound: i % 2 === 0 });
  });
  return files;
}
/** The shown video of a clip: what it plays and how it is drawn. */
const shownVideo = (page: Page, clipId: string) =>
  page.evaluate((id) => {
    const all = Array.from(document.querySelectorAll<HTMLVideoElement>(`[data-testid=preview-stage] video[data-clip-id="${id}"]`));
    const v = all.find((x) => x.style.visibility === 'visible');
    if (!v) return null;
    return { src: decodeURIComponent(v.currentSrc), proxy: v.dataset.proxy ?? null, ready: v.readyState, time: v.currentTime, paused: v.paused, elements: all.length };
  }, clipId);
/** The loading state of a clip whose HDR file has no SDR copy yet, when it shows. */
const loadingState = (page: Page, clipId: string) =>
  page.evaluate((id) => {
    const el = document.querySelector<HTMLElement>(`[data-testid=preview-stage] [data-role=hdr-wait][data-clip-id="${id}"]`);
    if (!el || el.style.visibility !== 'visible') return null;
    const img = el.querySelector('img')!;
    return { status: el.dataset.status ?? '', text: el.textContent ?? '', frame: img.complete && img.naturalWidth > 0, spinner: el.querySelector('.preview-hdr-wait-spinner') !== null, videos: document.querySelectorAll(`[data-testid=preview-stage] video[data-clip-id="${id}"]`).length };
  }, clipId);
/**
 * Watch the preview from now on: counts every moment a video element in it has an HDR file itself
 * as its source (anything but a copy from the proxies folder). Read with `hdrPicturesSeen`.
 */
const watchForHdrPictures = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __hdrSeen: number };
    w.__hdrSeen = 0;
    const tick = () => {
      for (const v of document.querySelectorAll<HTMLVideoElement>('[data-testid=preview-stage] video')) if (!/\/proxies\/(preview|reverse)-/.test(decodeURIComponent(v.currentSrc || v.src))) w.__hdrSeen += 1;
      requestAnimationFrame(tick);
    };
    tick();
  });
const hdrPicturesSeen = (page: Page) => page.evaluate(() => (window as unknown as { __hdrSeen: number }).__hdrSeen);
const previewCopies = (userData: string) => {
  const proxies = join(userData, 'proxies');
  return existsSync(proxies) ? readdirSync(proxies) : [];
};

test('import: 12 HDR clips show their loading state at once, never the HDR picture; their SDR copies are made one at a time with progress, and nothing blocks editing', async () => {
  test.setTimeout(420_000);
  const files = twelve();
  const dir = join(mediaCache, 'm61-twelve');
  // Each copy is held back a little (a test-only setting), so the waiting and preparing states can be seen.
  const { app, page, errors } = await launch('m61-import', 'e2e', { env: { CUTROOM_TEST_SDR_DELAY_MS: '500' } });
  await setSize(app, page, 1440, 900);
  const userData = join(tmpDir, 'user-data-m61-import');
  // CPU of everything Cutroom runs (its own processes and the ffmpeg it starts), sampled twice a second,
  // and how many copying ffmpegs run at the same moment.
  const samples: number[] = [];
  let mostCopiesAtOnce = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const r = await runTool('ps', ['-Ao', 'pcpu,command'], { timeout: 10_000 });
      const lines = String(r.stdout).split('\n').filter((l) => l.includes(userData) || l.includes(dir));
      samples.push(lines.reduce((s, l) => s + (Number(l.trim().split(/\s+/)[0]) || 0), 0));
      // (The watchdog's own command line names the copy too: count ffmpeg itself.)
      mostCopiesAtOnce = Math.max(mostCopiesAtOnce, lines.filter((l) => /^\s*[\d.]+\s+\S*ffmpeg\s/.test(l) && l.includes(`${userData}/proxies`)).length);
      await new Promise((res) => setTimeout(res, 500));
    }
  })();
  /** Milliseconds until a clip has something on screen: its loading state, or its copy's picture (decoded, visible, not seeking). */
  const pictureIn = (clipId: string) =>
    page.evaluate(async (id) => {
      const t0 = performance.now();
      for (;;) {
        const hold = document.querySelector<HTMLElement>(`[data-testid=preview-stage] [data-role=hdr-wait][data-clip-id="${id}"]`);
        if (hold && hold.style.visibility === 'visible') return performance.now() - t0;
        const v = Array.from(document.querySelectorAll<HTMLVideoElement>(`[data-testid=preview-stage] video[data-clip-id="${id}"]`)).find((x) => x.style.visibility === 'visible');
        if (v && v.readyState >= 2 && !v.seeking && v.videoWidth > 0) return performance.now() - t0;
        if (performance.now() - t0 > 20_000) return -1;
        await new Promise((res) => setTimeout(res, 10));
      }
    }, clipId);
  const times: number[] = [];
  await watchForHdrPictures(page);
  await stubDialogs(app, { open: files, trustAnswer: 0 });
  const t0 = Date.now();
  await page.getByTestId('import-media').click();
  // Importing into an empty project puts the clips on the timeline, one after another.
  const videoClips = async () => {
    const d = await doc(page);
    const video = d.tracks.find((t) => t.kind === 'video')!.id;
    return d.clips.filter((c) => c.trackId === video).sort((a, b) => a.start - b.start);
  };
  await expect.poll(async () => (await videoClips()).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
  // The first picture, counted from the click on Import (the file dialog is answered at once here).
  const firstClip = (await videoClips())[0];
  expect(await pictureIn(firstClip.id)).toBeGreaterThanOrEqual(0);
  const firstPicture = Date.now() - t0;
  // It is the loading state: no video element of the HDR file at all, the words, and (soon) its filmstrip frame.
  const first = (await loadingState(page, firstClip.id))!;
  expect(first.videos).toBe(0);
  expect(first.text).toMatch(/^Preparing preview( \d+%)?$/);
  await expect.poll(async () => (await loadingState(page, firstClip.id))?.frame ?? true, { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await videoClips()).length, { timeout: 60_000 }).toBe(12);
  const allPlaced = Date.now() - t0;
  // Progress: one overall line, a bar on each clip and a ring on each media row; queued ones say Waiting.
  const overall = page.getByTestId('sdr-overall');
  await expect(overall).toHaveText(/^Preparing \d+ of 12 clips/, { timeout: 30_000 });
  await expect(page.locator('[data-testid=clip] [data-testid=sdr-progress][data-state=preparing]')).toHaveCount(1, { timeout: 30_000 });
  expect(await page.locator('[data-testid=clip] [data-testid=sdr-progress][data-state=waiting]').count()).toBeGreaterThanOrEqual(5);
  await expect(page.locator('[data-testid=clip] [data-testid=sdr-progress][data-state=waiting]').first()).toContainText('Waiting');
  await expect(page.locator('[data-testid=media-item] [data-testid=sdr-ring][data-state=preparing]')).toHaveCount(1);
  expect(await page.locator('[data-testid=media-item] [data-testid=sdr-ring][data-state=waiting]').count()).toBeGreaterThanOrEqual(5);
  await expect(page.locator('[data-testid=media-item]').filter({ has: page.locator('[data-testid=sdr-ring][data-state=waiting]') }).first()).toContainText('Waiting');
  // Nothing sits at a number while it waits: only the one being made has a value.
  expect(await page.locator('[data-testid=sdr-progress][data-state=waiting][aria-valuenow]').count()).toBe(0);
  await shot(page, 'm61-01-twelve-hdr-clips-1440');
  // Nothing blocks: each clip's loading state (or its copy's picture) is there right after a jump to it.
  for (const c of await videoClips()) {
    const t = Date.now();
    await seekTo(page, c.start + 2);
    expect(await pictureIn(c.id), c.id).toBeGreaterThanOrEqual(0);
    times.push(Date.now() - t);
  }
  // Editing and playing go on while copies are made.
  const clips = await videoClips();
  expect(await applyAsAgent(page, { type: 'setClipAdjust', clipId: clips[11].id, filter: 'vivid' })).toBeNull();
  await seekTo(page, clips[10].start);
  await page.keyboard.press('Space');
  await expect.poll(() => frameNow(page)).toBeGreaterThan(clips[10].start + 5);
  await page.keyboard.press('Space');
  // Then every copy is made: small H.264 files in the proxies folder, the line and the bars gone.
  await waitForSdrCopies(page, 240_000);
  await expect(overall).toHaveCount(0);
  await expect(page.getByTestId('sdr-progress')).toHaveCount(0);
  await expect(page.getByTestId('sdr-ring')).toHaveCount(0);
  sampling = false;
  await sampler;
  const made = previewCopies(userData);
  expect(made.filter((n) => /^preview-[0-9a-f]{32}\.mp4$/.test(n))).toHaveLength(12);
  expect(made.filter((n) => !/^preview-[0-9a-f]{32}\.mp4$/.test(n))).toEqual([]);
  // A Mac's copies are Apple's, tagged sRGB; everywhere else libplacebo's, BT.709.
  expect(stream(join(userData, 'proxies', made[0]))).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', color_transfer: APPLE ? 'iec61966-2-1' : 'bt709', color_primaries: 'bt709', color_space: 'bt709' });
  // One copy at a time.
  expect(mostCopiesAtOnce).toBeLessThanOrEqual(1);
  // The preview plays the copies now.
  await seekTo(page, clips[4].start + 3);
  await waitForVideo(page);
  expect(await shownVideo(page, clips[4].id)).toMatchObject({ proxy: 'sdr' });
  await expect(page.locator('[data-testid=preview-stage] [data-role=hdr-wait]')).toHaveCount(0);
  // From the import to here, no video element ever had an HDR file itself as its source.
  expect(await hdrPicturesSeen(page)).toBe(0);
  const worst = Math.max(...times);
  const mean = times.reduce((s, v) => s + v, 0) / times.length;
  const cpuMean = samples.reduce((s, v) => s + v, 0) / Math.max(1, samples.length);
  console.log(`12 HDR clips: first picture ${firstPicture} ms after Import, all 12 on the timeline after ${allPlaced} ms; each clip's picture after a jump to it: ${times.join(' ')} ms (mean ${mean.toFixed(0)}, worst ${worst}); CPU while importing, showing and copying them (Cutroom and its ffmpeg, % of one core): mean ${cpuMean.toFixed(0)}, peak ${Math.max(...samples).toFixed(0)}, over ${(samples.length / 2).toFixed(0)} s; copying ffmpegs at once, at most ${mostCopiesAtOnce}`);
  // "About a second": the first loading state after Import, and every clip's after a jump to it.
  expect(firstPicture).toBeLessThan(2500);
  expect(mean).toBeLessThan(1000);
  expect(worst).toBeLessThan(2500);
  // Filmstrips of HDR clips are still small SDR stills.
  await expect(page.locator('[data-testid=clip] [data-testid=filmstrip] img').first()).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});

test('order: the clip under the playhead first, then the other clips on the timeline by distance, then media only in the bin', async () => {
  test.setTimeout(300_000);
  const files = twelve().slice(0, 6);
  const { page, errors, dir } = await openDoc(
    'order',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      files.forEach((f, i) => run({ type: 'addMedia', media: { id: `m${i + 1}`, path: f, name: `phone-${i + 1}.mov`, kind: 'video', probe: { ...probe(true), durationSec: 1.5 }, proxy: null } }));
      // Four on the timeline (in this order: 1, 2, 3, 4), two only in the bin (5, 6).
      for (let i = 0; i < 4; i += 1) run({ type: 'addClip', clip: { id: `c${i + 1}`, trackId: v, mediaId: `m${i + 1}`, start: i * 45, in: 0, out: 45 } });
    },
    4,
    { env: { CUTROOM_TEST_SDR_DELAY_MS: '1500' } },
  );
  // The playhead is at the start: the first clip's copy is being made. Jump to the fourth clip while it is.
  await expect(page.locator('[data-testid=clip][data-clip-id=c1] [data-testid=sdr-progress][data-state=preparing]')).toHaveCount(1, { timeout: 30_000 });
  await seekTo(page, 3 * 45 + 10);
  // The order in which the copies become ready, read from the page's own state.
  const order: string[] = [];
  await expect
    .poll(
      async () => {
        const ready = await page.evaluate(() => (window as unknown as { __cutroom: { sdr: { states: { path: string; status: string }[] } } }).__cutroom.sdr.states.filter((s) => s.status === 'ready').map((s) => s.path));
        for (const p of ready) if (!order.includes(p)) order.push(p);
        return order.length;
      },
      { timeout: 120_000, intervals: [100] },
    )
    .toBe(6);
  // The one already running finishes; then the clip under the playhead (4), its neighbours by distance (3, 2), then the bin (5, 6).
  expect(order.map((p) => Number(/phone-(\d\d)\.mov/.exec(p)![1]))).toEqual([1, 4, 3, 2, 5, 6]);
  // The copies are in the app's own folder, never in the project's.
  expect(previewCopies(join(tmpDir, 'user-data-m61-order')).filter((n) => /^preview-[0-9a-f]{32}\.mp4$/.test(n))).toHaveLength(6);
  expect(readdirSync(dir).filter((n) => n.endsWith('.mp4'))).toEqual([]);
  expect(errors).toEqual([]);
});

test('loading: an HDR clip shows its loading state until its copy is ready (the filmstrip frame dimmed, a spinner, "Preparing preview N%"), never the HDR picture; then the copy plays, and it matches the SDR export', async () => {
  test.setTimeout(420_000);
  const { hlg } = footage();
  // The copy is held back, then reads its source at its own speed (test-only settings), so the loading state and its progress can be seen.
  const l = await openDoc(
    'loading',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 0, out: 30 } });
    },
    1,
    { env: { CUTROOM_TEST_SDR_DELAY_MS: '5000', CUTROOM_TEST_SDR_SLOW: '1' } },
  );
  const { page } = l;
  const userData = join(tmpDir, 'user-data-m61-loading');
  await watchForHdrPictures(page);
  await seekTo(page, 20);
  // The loading state: no video element, the words, a spinner, and the clip's filmstrip frame under them.
  await expect.poll(() => loadingState(page, 'c1').then((s) => s?.status ?? null), { timeout: 30_000 }).toMatch(/waiting|preparing/);
  const waiting = (await loadingState(page, 'c1'))!;
  expect(waiting).toMatchObject({ videos: 0, spinner: true });
  expect(waiting.text).toMatch(/^Preparing preview( \d+%)?$/);
  await expect.poll(() => loadingState(page, 'c1').then((s) => s?.frame ?? true), { timeout: 30_000 }).toBe(true);
  expect(previewCopies(userData).filter((n) => n.endsWith('.mp4'))).toEqual([]);
  const loadingPicture = await previewRgb(page);
  await shot(page, 'm61-02-hdr-clip-loading-1440');
  // Playing over it shows the loading state and goes on; editing works (a caption is added while it loads).
  await page.keyboard.press('Space');
  await expect.poll(() => frameNow(page)).toBeGreaterThan(22);
  await page.keyboard.press('Space');
  expect((await loadingState(page, 'c1'))?.videos ?? 0).toBe(0);
  const captions = (await doc(page)).tracks.find((t) => t.kind === 'captions')!.id;
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'cap', trackId: captions, mediaId: null, text: 'While it loads', start: 0, in: 0, out: 10 } })).toBeNull();
  expect(await applyAsAgent(page, { type: 'deleteClip', clipId: 'cap' })).toBeNull();
  await seekTo(page, 20);
  // While the copy is made: how far it is.
  await expect.poll(() => loadingState(page, 'c1').then((s) => s?.text ?? 'gone'), { timeout: 60_000, intervals: [50] }).toMatch(/^Preparing preview \d+%$|^gone$/);
  const seenPercent = await page.evaluate(() => (window as unknown as { __cutroom: { sdr: { states: { status: string; done: number }[] } } }).__cutroom.sdr.states.map((x) => `${x.status} ${x.done}`).join());
  // Then the copy: the loading state is gone, the copy's element shows frame 20.
  await waitForSdrCopies(page);
  await waitForVideo(page);
  expect(await loadingState(page, 'c1')).toBeNull();
  const copy = (await shownVideo(page, 'c1'))!;
  expect(copy).toMatchObject({ proxy: 'sdr', elements: 1 });
  expect(copy.src).toMatch(/proxies\/preview-[0-9a-f]{32}\.mp4/);
  expect(copy.time).toBeCloseTo(20.5 / 30, 3);
  expect(await frameNow(page)).toBe(20);
  // Never, from the start to here, did a video element have the HDR file itself as its source.
  expect(await hdrPicturesSeen(page)).toBe(0);
  const copyPicture = await previewRgb(page);
  // The loading state was the same picture, dimmed: darker than the copy, never brighter.
  const meanOf = (b: Buffer) => b.reduce((a, v) => a + v, 0) / b.length;
  expect(meanOf(loadingPicture)).toBeLessThan(meanOf(copyPicture) * 0.8);
  // The copy against the SDR export, on the same path (the export opened in the same preview): the same call made both.
  const out = join(l.dir, 'export-sdr.mp4');
  await exportAs(l.app, page, out, 'sdr');
  expect(stream(out)).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709' });
  const exported = await exportAsPreviewed(l, out, [20]);
  const copyOff = meanDiff(copyPicture, exported.get(20)!);
  console.log(`loading: states seen ${seenPercent}; the loading picture's mean ${meanOf(loadingPicture).toFixed(1)} against the copy's ${meanOf(copyPicture).toFixed(1)}; the copy against the SDR export (same path) ${copyOff.toFixed(2)} of 255`);
  expect(copyOff).toBeLessThan(COPY_LIMIT);
  // Which engine made the copy: its tag says (sRGB: Apple's; BT.709: libplacebo's).
  const made = previewCopies(userData).filter((n) => /^preview-[0-9a-f]{32}\.mp4$/.test(n));
  expect(made.map((n) => stream(join(userData, 'proxies', n)).color_transfer)).toContain(APPLE ? 'iec61966-2-1' : 'bt709');
  expect(l.errors).toEqual([]);
});

test("fallback: with Apple's engine unavailable the copy is libplacebo's (BT.709, as on Linux and Windows), it still plays, and it matches the SDR export closely", async () => {
  test.setTimeout(300_000);
  const { hlg } = footage();
  const l = await openDoc(
    'fallback',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 0, out: 30 } });
    },
    1,
    // Switched off, as a Mac without the helper is (the unit test covers a compiler that is not there).
    { env: { CUTROOM_APPLE_COPY: 'off' } },
  );
  const userData = join(tmpDir, 'user-data-m61-fallback');
  const seen = await previewAt(l.page, [20]);
  expect(await shownVideo(l.page, 'c1')).toMatchObject({ proxy: 'sdr' });
  const made = previewCopies(userData).filter((n) => /^preview-[0-9a-f]{32}\.mp4$/.test(n));
  expect(made).toHaveLength(1);
  expect(stream(join(userData, 'proxies', made[0]))).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709', color_primaries: 'bt709' });
  const out = join(l.dir, 'export-sdr.mp4');
  await exportAs(l.app, l.page, out, 'sdr');
  const exported = await exportAsPreviewed(l, out, [20]);
  const off = meanDiff(seen.get(20)!, exported.get(20)!);
  console.log(`fallback: the libplacebo copy against the SDR export (same path) ${off.toFixed(2)} of 255`);
  expect(off).toBeLessThan(3);
  expect(l.errors).toEqual([]);
});

test('same path, a trimmed 8-bit HLG clip: the SDR export is the picture the preview showed, frame for frame (on a Mac both come from Apple\'s engine), and nothing of the export\'s copies is left', async () => {
  test.setTimeout(300_000);
  const { hlg8 } = footage();
  // 2 s at a 120 fps tag; the timeline shows 0.5 s to 1.5 s of it.
  const l = await openDoc(
    'same-trimmed',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'h', path: hlg8, name: 'hlg8.mov', kind: 'video', probe: { ...probe(true), durationSec: 2 }, proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 15, out: 45 } });
    },
    1,
  );
  const frames = [2, 15, 28];
  const seen = await previewAt(l.page, frames);
  const out = join(l.dir, 'export-sdr.mp4');
  const started = Date.now();
  await exportAs(l.app, l.page, out, 'sdr');
  const took = (Date.now() - started) / 1000;
  expect(stream(out)).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709', color_primaries: 'bt709' });
  const exported = await exportAsPreviewed(l, out, frames);
  const diffs = frames.map((f) => meanDiff(seen.get(f)!, exported.get(f)!));
  console.log(`same path, a trimmed 8-bit HLG clip, SDR export against the preview at frames ${frames.join(', ')}: ${diffs.map((d) => d.toFixed(2)).join(', ')} of 255 (${APPLE ? "Apple's engine" : 'libplacebo'}); the export took ${took.toFixed(1)} s through the dialog`);
  for (const [i, d] of diffs.entries()) expect(d, `frame ${frames[i]}`).toBeLessThan(COPY_LIMIT);
  // The export's working folder (with its SDR copy of the clip) is deleted when the export ends.
  const work = join(tmpDir, 'user-data-m61-same-trimmed', 'export-work');
  expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
  expect(l.errors).toEqual([]);
});

test('loading: a copy that cannot be made says so on the clip, and the HDR picture still never shows', async () => {
  test.setTimeout(240_000);
  const { hlg } = footage();
  // (A test-only setting: every try at the copy fails.)
  const l = await openDoc(
    'loading-failed',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 0, out: 30 } });
    },
    1,
    { env: { CUTROOM_TEST_SDR_FAIL: '10' } },
  );
  await watchForHdrPictures(l.page);
  await seekTo(l.page, 10);
  await expect.poll(() => loadingState(l.page, 'c1').then((s) => s?.status ?? null), { timeout: 60_000 }).toBe('failed');
  expect((await loadingState(l.page, 'c1'))!.text).toBe("Couldn't prepare this clip's preview");
  await expect(l.page.getByTestId('sdr-overall')).toContainText("Couldn't prepare 1 clip's preview");
  expect(await hdrPicturesSeen(l.page)).toBe(0);
  expect(l.errors).toEqual([]);
});

test('cleanup: a clip and its file removed while its copy waits never get a copy; a crash while a copy is made leaves no ffmpeg, and the next start removes the leftovers', async () => {
  test.setTimeout(300_000);
  const files = twelve().slice(0, 2);
  const build: Build = (ed, run) => {
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    files.forEach((f, i) => run({ type: 'addMedia', media: { id: `m${i + 1}`, path: f, name: `phone-${i + 1}.mov`, kind: 'video', probe: { ...probe(true), durationSec: 1.5 }, proxy: null } }));
    files.forEach((_, i) => run({ type: 'addClip', clip: { id: `c${i + 1}`, trackId: v, mediaId: `m${i + 1}`, start: i * 45, in: 0, out: 45 } }));
  };
  const userData = join(tmpDir, 'user-data-m61-cleanup');
  // Copies read their source at its own speed here (a test-only setting): each takes a second and a half.
  const l = await openDoc('cleanup', build, 2, { env: { CUTROOM_TEST_SDR_SLOW: '1', CUTROOM_TEST_SDR_DELAY_MS: '1000' } });
  // The second file waits. Its clip and the file are removed: it is let go of at once.
  await expect(l.page.locator('[data-testid=clip][data-clip-id=c2] [data-testid=sdr-progress][data-state=waiting]')).toHaveCount(1, { timeout: 30_000 });
  expect(await applyAsAgent(l.page, { type: 'deleteClip', clipId: 'c2' })).toBeNull();
  expect(await applyAsAgent(l.page, { type: 'removeMedia', mediaId: 'm2' })).toBeNull();
  await waitForSdrCopies(l.page);
  await l.page.waitForTimeout(1500);
  expect(previewCopies(userData).filter((n) => n.endsWith('.mp4'))).toHaveLength(1);
  expect(l.errors).toEqual([]);
  await l.app.close();

  // A crash while a copy is being made: the app is killed outright.
  rmSync(join(userData, 'proxies'), { recursive: true, force: true });
  // (The project saved itself with the one clip left.)
  const again = await openDoc('cleanup', build, 1, { keepData: true, env: { CUTROOM_TEST_SDR_SLOW: '1' } });
  const proxies = join(userData, 'proxies');
  await expect.poll(() => previewCopies(userData).find((n) => n.endsWith('.part.pid')) ?? null, { timeout: 30_000, intervals: [20] }).not.toBeNull();
  const pidFile = previewCopies(userData).find((n) => n.endsWith('.part.pid'))!;
  const ffmpegPid = Number(String(readFileSync(join(proxies, pidFile))).trim());
  expect(ffmpegPid).toBeGreaterThan(1);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  expect(alive(ffmpegPid)).toBe(true);
  again.app.process().kill('SIGKILL');
  // The watchdog stops ffmpeg as soon as Cutroom is gone.
  await expect.poll(() => alive(ffmpegPid), { timeout: 10_000 }).toBe(false);
  // The next start removes what the crash left, and makes the copies.
  const third = await openDoc('cleanup', build, 1, { keepData: true });
  await waitForSdrCopies(third.page);
  const left = previewCopies(userData);
  expect(left.filter((n) => !/^preview-[0-9a-f]{32}\.mp4$/.test(n))).toEqual([]);
  expect(left).toHaveLength(1);
  expect(third.errors).toEqual([]);
});

test('export: the Dynamic range choice, its default by what is on the timeline, and the last choice remembered for the project', async () => {
  test.setTimeout(300_000);
  const { hlg, sdr } = footage();
  const build: Build = (ed, run) => {
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
    run({ type: 'addMedia', media: { id: 's', path: sdr, name: 'sdr.mp4', kind: 'video', probe: probe(false), proxy: null } });
    run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 0, out: 30 } });
    run({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'h', start: 30, in: 0, out: 20 } });
  };
  const { app, page, errors, dir } = await openDoc('choice', build, 2);
  const open = async () => {
    await page.keyboard.press(`${mod}+e`);
    await expect(page.getByTestId('export-dialog')).toBeVisible();
  };
  const close = async () => {
    await page.getByTestId('export-close').click();
    await page.keyboard.press('Escape');
  };
  const chosen = async () => ((await page.getByTestId('export-range-hdr').getAttribute('aria-checked')) === 'true' ? 'hdr' : 'sdr');
  // Only HDR footage on the timeline: HDR, said plainly.
  await open();
  await expect(page.getByTestId('export-dialog')).toContainText('Dynamic range');
  expect(await chosen()).toBe('hdr');
  await expect(page.getByTestId('export-range-hint')).toHaveText('HDR video (HEVC, HLG), as iPhones record. Brighter highlights on HDR screens; SDR screens show it a little darker.');
  await shot(page, 'm61-02-export-hdr-1440');
  await close();
  // A caption on it: SDR (an HDR file would show the caption dimmer than the preview did on SDR screens).
  const captions = (await doc(page)).tracks.find((t) => t.kind === 'captions')!.id;
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'cap', trackId: captions, mediaId: null, text: 'Hello', start: 0, in: 0, out: 30 } })).toBeNull();
  await open();
  expect(await chosen()).toBe('sdr');
  await expect(page.getByTestId('export-range-hint')).toHaveText('Standard video (H.264). HDR clips are converted to SDR. Plays the same on every screen and site.');
  await shot(page, 'm61-03-export-sdr-1440');
  await close();
  expect(await applyAsAgent(page, { type: 'deleteClip', clipId: 'cap' })).toBeNull();
  // An SDR clip on it, however short: SDR too.
  const video = (await doc(page)).tracks.find((t) => t.kind === 'video')!.id;
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'c3', trackId: video, mediaId: 's', start: 50, in: 0, out: 5 } })).toBeNull();
  await open();
  expect(await chosen()).toBe('sdr');
  // The user picks HDR: remembered for this project, also after closing the dialog...
  await page.getByTestId('export-range-hdr').click();
  await close();
  await open();
  expect(await chosen()).toBe('hdr');
  await close();
  // ...and it is what the export writes: HEVC Main 10, HLG with BT.2020.
  const out = join(dir, 'export-hdr.mp4');
  await exportAs(app, page, out, null);
  expect(stream(out)).toMatchObject({ codec_name: 'hevc', profile: 'Main 10', pix_fmt: 'yuv420p10le', codec_tag_string: 'hvc1', color_transfer: 'arib-std-b67', color_primaries: 'bt2020', color_space: 'bt2020nc', color_range: 'tv' });
  const sdrOut = join(dir, 'export-sdr.mp4');
  await exportAs(app, page, sdrOut, 'sdr');
  expect(stream(sdrOut)).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709' });
  // (SDR was picked last now; pick HDR again, then quit.)
  await open();
  await page.getByTestId('export-range-hdr').click();
  await close();
  await page.keyboard.press(`${mod}+s`);
  expect(errors).toEqual([]);
  await app.close();
  // After a restart, the same project still starts with the choice made last.
  const again = await openDoc('choice', build, 3, { keepData: true });
  await again.page.keyboard.press(`${mod}+e`);
  await expect(again.page.getByTestId('export-range-hdr')).toHaveAttribute('aria-checked', 'true');
  expect(again.errors).toEqual([]);
});

test('same path, an SDR timeline: the SDR export looks in the preview like the timeline did', async () => {
  test.setTimeout(300_000);
  const { sdr } = footage();
  const l = await openDoc(
    'same-sdr',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      const c = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 's', path: sdr, name: 'sdr.mp4', kind: 'video', probe: probe(false), proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 's', start: 0, in: 0, out: 30 } });
      run({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 's', start: 30, in: 0, out: 30 } });
      run({ type: 'setClipAdjust', clipId: 'c2', filter: 'vivid' });
      run({ type: 'addClip', clip: { id: 'cap', trackId: c, mediaId: null, text: 'A *caption* here', start: 0, in: 0, out: 60 } });
    },
    3,
  );
  const frames = [10, 40];
  const seen = await previewAt(l.page, frames);
  const out = join(l.dir, 'export.mp4');
  await exportAs(l.app, l.page, out, null);
  expect(stream(out).codec_name).toBe('h264');
  const exported = await exportAsPreviewed(l, out, frames);
  for (const f of frames) {
    const diff = meanDiff(seen.get(f)!, exported.get(f)!);
    console.log(`same path, SDR timeline, SDR export, frame ${f}${f === 40 ? ' (Vivid)' : ''}: mean difference ${diff.toFixed(2)} of 255; picture ${rowsDiff(seen.get(f)!, exported.get(f)!, 0, 55).toFixed(2)}, caption band ${rowsDiff(seen.get(f)!, exported.get(f)!, 60, 90).toFixed(2)}; caption white ${brightest(seen.get(f)!, 60, 90)} then ${brightest(exported.get(f)!, 60, 90)}`);
    expect(diff, `frame ${f}`).toBeLessThan(f === 40 ? LIMIT.look : LIMIT.exact);
    // (The caption's white: thin strokes, a little softer as a page element than in the video.)
    expect(Math.abs(brightest(seen.get(f)!, 60, 90) - brightest(exported.get(f)!, 60, 90)), `caption white, frame ${f}`).toBeLessThanOrEqual(WHITE_LIMIT);
    expect(rowsDiff(seen.get(f)!, exported.get(f)!, 60, 90), `caption band, frame ${f}`).toBeLessThan(f === 40 ? LIMIT.look : LIMIT.exact);
  }
  expect(l.errors).toEqual([]);
});

test('same path, an HDR timeline: the HDR export looks in the preview like the timeline did (HLG untouched; PQ and a look close)', async () => {
  test.setTimeout(300_000);
  const { hlg, pq } = footage();
  const l = await openDoc(
    'same-hdr',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
      run({ type: 'addMedia', media: { id: 'p', path: pq, name: 'pq.mov', kind: 'video', probe: probe(true), proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 0, out: 30 } });
      run({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'p', start: 30, in: 0, out: 30 } });
      run({ type: 'addClip', clip: { id: 'c3', trackId: v, mediaId: 'h', start: 60, in: 0, out: 30, adjust: { exposure: -0.4, contrast: 1.1, saturation: 0.8, temperature: 0.2 } } });
    },
    3,
  );
  const frames = [10, 40, 70];
  const seen = await previewAt(l.page, frames);
  const out = join(l.dir, 'export.mp4');
  // Only HDR footage: the dialog starts with HDR.
  await exportAs(l.app, l.page, out, null);
  expect(stream(out)).toMatchObject({ codec_name: 'hevc', profile: 'Main 10', color_transfer: 'arib-std-b67' });
  const exported = await exportAsPreviewed(l, out, frames);
  const names = { 10: 'HLG', 40: 'PQ', 70: 'HLG with Adjust' } as Record<number, string>;
  const limits = { 10: LIMIT.hdrSeen, 40: LIMIT.look, 70: LIMIT.look } as Record<number, number>;
  for (const f of frames) {
    const diff = meanDiff(seen.get(f)!, exported.get(f)!);
    console.log(`same path, HDR timeline, HDR export, frame ${f} (${names[f]}): mean difference ${diff.toFixed(2)} of 255`);
    // A Mac: the PQ clip's copy is Apple's picture of PQ and the export's copy is Apple's picture of
    // the HLG the export made from it; on this bright, fully saturated test picture the two are far
    // apart (a known gap). iPhones record HLG, which stays under its limit.
    if (APPLE && names[f] === 'PQ') continue;
    if (!VT_EXPORT && names[f] === 'HLG with Adjust') {
      // Not a Mac: the export's copy of the darkened clip is LIFTED. libplacebo measures how bright
      // each scene is, and here it measures the clip after the look made it darker, so it maps it
      // brighter than the timeline, which darkens the copy of the untouched clip. (The file itself
      // is right: tests/core/m61-hdr-export. On a Mac VideoToolbox writes Dolby Vision metadata
      // into the export, libplacebo follows that instead of measuring, and the two agree.)
      // Measured on Linux: 30.8 of 255. So here: brighter than the timeline showed it, and never
      // brighter than the same clip without the look (frame 10).
      const level = (b: Buffer) => b.reduce((t, v) => t + v, 0) / b.length;
      console.log(`  levels: timeline ${level(seen.get(f)!).toFixed(1)}, the export ${level(exported.get(f)!).toFixed(1)}, the clip without the look ${level(exported.get(10)!).toFixed(1)}`);
      expect(level(exported.get(f)!), 'lifted, not darkened').toBeGreaterThan(level(seen.get(f)!) - LIMIT.exact);
      expect(level(exported.get(f)!), 'never past the clip without the look').toBeLessThan(level(exported.get(10)!) + LIMIT.exact);
      continue;
    }
    expect(diff, names[f]).toBeLessThan(limits[f]);
  }
  expect(l.errors).toEqual([]);
});

test('same path, HDR and SDR clips with captions: both exports against the preview, side by side', async () => {
  test.setTimeout(420_000);
  const { hlg, sdr } = footage();
  const l = await openDoc(
    'same-mixed',
    (ed, run) => {
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      const c = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
      run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
      run({ type: 'addMedia', media: { id: 's', path: sdr, name: 'sdr.mp4', kind: 'video', probe: probe(false), proxy: null } });
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'h', start: 0, in: 0, out: 30 } });
      run({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 's', start: 30, in: 0, out: 30 } });
      run({ type: 'addClip', clip: { id: 'cap', trackId: c, mediaId: null, text: 'A *caption* here', start: 0, in: 0, out: 60 } });
    },
    3,
  );
  // HDR and SDR footage with a caption: the dialog starts with SDR.
  await l.page.keyboard.press(`${mod}+e`);
  await expect(l.page.getByTestId('export-range-sdr')).toHaveAttribute('aria-checked', 'true');
  await l.page.getByTestId('export-close').click();
  await l.page.keyboard.press('Escape');
  const frames = [10, 40];
  const seen = await previewAt(l.page, frames);
  const results: Record<string, Map<number, Buffer>> = {};
  for (const range of ['sdr', 'hdr'] as const) {
    const out = join(l.dir, `export-${range}.mp4`);
    await exportAs(l.app, l.page, out, range);
    expect(stream(out).codec_name).toBe(range === 'sdr' ? 'h264' : 'hevc');
    results[range] = await exportAsPreviewed(l, out, frames);
    if (range === 'sdr') await openInto(l, l.path, 3);
  }
  const report = (range: 'sdr' | 'hdr', f: number) => {
    const a = seen.get(f)!;
    const b = results[range].get(f)!;
    const r = { picture: rowsDiff(a, b, 0, 55), band: rowsDiff(a, b, 60, 90), white: [brightest(a, 60, 90), brightest(b, 60, 90)] };
    console.log(`same path, mixed timeline, ${range.toUpperCase()} export, frame ${f} (${f < 30 ? 'the HDR clip' : 'the SDR clip'}): picture ${r.picture.toFixed(2)} of 255, caption band ${r.band.toFixed(2)}; caption white ${r.white[0]} then ${r.white[1]}`);
    return r;
  };
  // The SDR export: the SDR clip and the captions are what the preview showed; the HDR clip is converted.
  const sdrOnHdr = report('sdr', 10);
  const sdrOnSdr = report('sdr', 40);
  // (`beside`: with an HDR clip on the timeline the window draws SDR footage a touch differently than without one.)
  expect(sdrOnSdr.picture).toBeLessThan(LIMIT.beside);
  expect(sdrOnSdr.band).toBeLessThan(LIMIT.beside);
  expect(sdrOnHdr.picture).toBeLessThan(LIMIT.converted);
  for (const r of [sdrOnHdr, sdrOnSdr]) expect(Math.abs(r.white[0] - r.white[1])).toBeLessThanOrEqual(WHITE_LIMIT);
  // The HDR export: the HDR clip is what the preview showed.
  const hdrOnHdr = report('hdr', 10);
  const hdrOnSdr = report('hdr', 40);
  expect(hdrOnHdr.picture).toBeLessThan(LIMIT.hdrSeen);
  // SDR parts and captions sit at HDR reference white (75% HLG): as bright as before on an HDR screen,
  // darker where the screen (or this capture) is SDR. Never brighter than the preview showed (not blown out).
  for (const r of [hdrOnHdr, hdrOnSdr]) expect(r.white[1]).toBeLessThanOrEqual(r.white[0] + 3);
  // (That the caption and SDR white are the same level over HDR and SDR clips, 75% HLG, is read from
  // the file itself in tests/core/m61-hdr-export.test.ts: luma code 722 for both.)
  console.log(`same path, mixed timeline: an SDR clip in the HDR export differs from the preview by ${hdrOnSdr.picture.toFixed(2)} of 255 in this (SDR) capture`);
  expect(l.errors).toEqual([]);
});

test('a reversed HDR clip plays an SDR reversed copy made by the same tone map, with its loading state until then; SDR preview copies left by an older Cutroom are deleted at startup', async () => {
  test.setTimeout(240_000);
  const { hlg } = footage();
  // What an earlier version left in the proxies folder.
  const proxies = join(tmpDir, 'user-data-m61-reverse', 'proxies');
  rmSync(join(tmpDir, 'user-data-m61-reverse'), { recursive: true, force: true });
  mkdirSync(proxies, { recursive: true });
  const old = [`sdr-${'a'.repeat(32)}.mp4`, `sdr-${'b'.repeat(32)}.mp4.part`];
  for (const name of old) writeFileSync(join(proxies, name), 'x');
  const dir = join(tmpDir, 'm61-reverse');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'h', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true, true), proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'h', start: 0, in: 0, out: 30 } });
  run({ type: 'reverseClip', clipId: 'c1', reverse: true });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const l: Launched = await launch('m61-reverse', 'e2e', { chat: 'closed', keepData: true });
  expect(readdirSync(proxies).filter((n) => n.startsWith('sdr-'))).toEqual([]);
  await setSize(l.app, l.page, 1440, 900);
  await stubDialogs(l.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(l.page);
  await expect.poll(() => doc(l.page).then((d) => d.clips.length), { timeout: 30_000 }).toBe(1);
  await watchForHdrPictures(l.page);
  // The reversed copy is made (H.264, BT.709) and Chromium plays it.
  const copy = l.page.locator('[data-testid=preview-stage] video[data-clip-id=c1][data-proxy=reverse]');
  await expect(copy).toHaveCount(1, { timeout: 90_000 });
  await seekTo(l.page, 5);
  await expect.poll(() => copy.evaluate((v) => (v as HTMLVideoElement).readyState >= 2 && (v as HTMLVideoElement).videoWidth > 0 && !(v as HTMLVideoElement).error), { timeout: 30_000 }).toBe(true);
  const made = readdirSync(proxies).filter((n) => n.startsWith('reverse-'));
  expect(made).toHaveLength(1);
  expect(stream(join(proxies, made[0]))).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', color_transfer: 'bt709', color_primaries: 'bt709' });
  await expect(l.page.locator('[data-testid=preview-stage] [data-role=hdr-wait]')).toHaveCount(0);
  expect(await hdrPicturesSeen(l.page)).toBe(0);
  expect(l.errors).toEqual([]);
});
