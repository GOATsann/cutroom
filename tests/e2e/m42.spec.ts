import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type ElectronApplication, type Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { applyAsAgent, dismissToasts, doc, expect, fixture, launch, mediaCache, openProjectViaMenu, openTool, pickOption, setSize, setTheme, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * Four small fixes. One test per fix, with
 * screenshots in screenshots/ (dark and light, 1280 with the chat open, and 1440).
 */

const USER: Author = { kind: 'user', name: 'You' };
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

interface Footage {
  file: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
}
const talk: Footage = { file: fixture, width: 1280, height: 720, fps: 30, frames: 240 };

/** A short real clip of any size and rate (ffmpeg's test picture), made once per run. */
function makeFootage(name: string, width: number, height: number, rate: string, fps: number): Footage {
  const dir = join(mediaCache, 'm42-footage');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.mp4`);
  if (!existsSync(file)) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${rate}:duration=2`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file], { timeout: 120_000 });
    expect(r.status, String(r.stderr)).toBe(0);
  }
  return { file, width, height, fps, frames: Math.round(2 * fps) };
}

/** A project with the footage as two touching clips on V1 (and its sound, when it has any), saved in its own folder. */
async function openProject(name: string, opts: { size?: [number, number]; chat?: 'open' | 'closed'; footage?: Footage; settings?: { width: number; height: number; fps: number } } = {}) {
  const f = opts.footage ?? talk;
  const dir = join(tmpDir, `m42-${name}`);
  // (A run that stopped half way may have left the folder read-only.)
  if (existsSync(dir)) chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(f.file, video);
  const ed = new Editor();
  const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: opts.settings ?? { width: f.width, height: f.height, fps: f.fps } });
  const fps = ed.doc.settings.fps;
  const end = Math.floor((f.frames / f.fps) * fps);
  const half = Math.floor(end / 3);
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: f.frames / f.fps, hasVideo: true, hasAudio: f === talk, width: f.width, height: f.height, fps: f.fps }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: track('video'), mediaId: 'm1', start: 0, in: 0, out: half } });
  run({ type: 'addClip', clip: { id: 'c2', trackId: track('video'), mediaId: 'm1', start: half, in: half, out: end } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const launched = await launch(`m42-${name}`, 'e2e', { chat: opts.chat ?? 'closed', env: { CUTROOM_CHAT_MOCK: '1' } });
  await setSize(launched.app, launched.page, ...(opts.size ?? [1440, 900]));
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(2);
  await dismissToasts(launched.page);
  return { ...launched, path, dir };
}

/** The colour on screen at a point (the mean of a 3 × 3 px patch), as 0-255 RGB. */
async function colourAt(page: Page, x: number, y: number): Promise<number[]> {
  const png = await page.screenshot({ clip: { x: Math.round(x) - 1, y: Math.round(y) - 1, width: 3, height: 3 } });
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { input: png, timeout: 30_000 });
  const raw = r.stdout as Buffer;
  const n = raw.length / 3;
  const sum = [0, 0, 0];
  for (let i = 0; i < raw.length; i += 1) sum[i % 3] += raw[i];
  return sum.map((v) => v / n);
}
const diff = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

/** Hold the main process's "Show in folder" and "Open", recording the paths instead. */
async function recordShellOpens(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __shown?: string[] };
    g.__shown = [];
    shell.showItemInFolder = ((p: string) => {
      g.__shown!.push(p);
    }) as typeof shell.showItemInFolder;
  });
}
const shown = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shown?: string[] }).__shown ?? []);
const exportPrompts = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __cutroomExportPrompts?: string[] }).__cutroomExportPrompts ?? []);

/** The save dialog answers after a pause, so the export dialog can be closed while the export starts. */
async function slowSaveDialog(app: ElectronApplication, path: string, ms: number) {
  await app.evaluate(({ dialog }, a) => {
    dialog.showSaveDialog = (async () => {
      await new Promise((r) => setTimeout(r, a.ms));
      return { canceled: false, filePath: a.path };
    }) as typeof dialog.showSaveDialog;
  }, { path, ms });
}

test('an export keeps running with its dialog closed; the Export button shows it; a toast says when it is done; closing asks first', async () => {
  test.setTimeout(900_000);
  const { app, page, errors } = await openProject('export');
  await setTheme(page, 'dark');
  await page.evaluate(() => ((window as unknown as { __cutroomHoldToasts?: boolean }).__cutroomHoldToasts = true));
  // A longer export (about 2 minutes of video: the footage four times at a quarter speed), so there
  // is time to close and reopen its dialog while it runs (it takes about 16 s; the steps below about 4).
  const v1 = (await doc(page)).tracks.find((t) => t.kind === 'video')!.id;
  for (let i = 0; i < 2; i += 1) expect(await applyAsAgent(page, { type: 'addClip', clip: { id: `x${i}`, trackId: v1, mediaId: 'm1', start: 240 + i * 240, in: 0, out: 240 } })).toBeNull();
  for (const id of ['c1', 'c2', 'x0', 'x1']) expect(await applyAsAgent(page, { type: 'setClipSpeed', clipId: id, speed: 0.25, ripple: true })).toBeNull();
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'trip.mp4');
  await stubDialogs(app, { save: out });
  await recordShellOpens(app);

  // Start, then close the dialog with Escape: the export goes on.
  await page.getByTestId('open-export').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', /planning|rendering/, { timeout: 30_000 });
  // While it runs the dialog has Close as well as Cancel export, and its choices are locked.
  await expect(page.getByTestId('export-close')).toBeVisible();
  await expect(page.getByTestId('export-cancel')).toBeVisible();
  await expect(page.getByTestId('export-ratio-project')).toBeDisabled();
  await expect(page.getByTestId('export-quality-high')).toBeDisabled();
  // Locked, the choices in use still show as on.
  for (const id of ['export-ratio-project', 'export-quality-high']) {
    await expect(page.getByTestId(id)).toHaveClass(/\bon\b/);
    await expect(page.getByTestId(id)).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('export-dialog')).toHaveCount(0);

  // The project changes while it exports (a new size and rate, a caption): reopened, the dialog
  // still says what the export runs with, not the project as it is now.
  const captions = (await doc(page)).tracks.find((t) => t.kind === 'captions')!.id;
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'cap', trackId: captions, mediaId: null, start: 0, in: 0, out: 30, text: 'Hello' } })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setSettings', settings: { width: 720, height: 1280, fps: 60 } })).toBeNull();
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-size-hint')).toHaveText('1280×720');
  await expect(page.getByTestId('export-fps')).toContainText('30 fps (project)');
  await expect(page.getByTestId('export-captions-hint')).toHaveText('This project has no captions yet.');
  await page.getByTestId('export-close').click();
  // The main process tells a reloaded page about the running export (what it was started with too).
  const run = await page.evaluate(() => (window as unknown as { cutroom: { currentExport(): Promise<{ progress: { state: string }; path: string; started: { width: number; height: number; fps: number; hasCaptions: boolean } } | null> } }).cutroom.currentExport());
  expect(run).toMatchObject({ progress: { state: expect.stringMatching(/planning|rendering/) }, path: out, started: { width: 1280, height: 720, fps: 30, hasCaptions: false } });

  // The titlebar's Export button shows how far it is.
  const button = page.getByTestId('open-export');
  await expect(button).toHaveAttribute('data-state', 'rendering', { timeout: 30_000 });
  await expect(button).toHaveText(/^Exporting \d{1,3}%$/);
  // (Far enough along that the bar shows in the screenshot.)
  await expect.poll(async () => Number(await button.getAttribute('data-percent')), { timeout: 120_000 }).toBeGreaterThan(12);
  await expect(button.locator('.export-running-bar > span')).toHaveAttribute('style', /width: \d+%/);
  await shot(page, 'm42-01-export-button-dark-1440');

  // A click (or Cmd+E) opens the running export again: live progress and Cancel, never a second export.
  await button.click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'rendering');
  await expect(page.getByTestId('export-start')).toHaveCount(0);
  await expect(page.getByTestId('export-cancel')).toBeVisible();
  await shot(page, 'm42-02-export-reopened-dark-1440');
  // Close closes; a click outside closes too. Neither cancels.
  await page.getByTestId('export-close').click();
  await expect(page.getByTestId('export-dialog')).toHaveCount(0);
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.mouse.click(5, 450);
  await expect(page.getByTestId('export-dialog')).toHaveCount(0);
  await expect(button).toHaveAttribute('data-state', 'rendering');

  // Quitting or closing the window asks first; "Keep exporting" keeps the app, the window and the export.
  await app.evaluate(() => ((globalThis as unknown as { __cutroomExportAnswer?: number }).__cutroomExportAnswer = 1));
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect.poll(() => exportPrompts(app)).toEqual(['An export is still running. Quit and cancel it?']);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.close());
  await expect.poll(async () => (await exportPrompts(app)).length).toBe(2);
  expect((await exportPrompts(app))[1]).toBe(process.platform === 'darwin' ? 'An export is still running. Close and cancel it?' : 'An export is still running. Quit and cancel it?');
  await page.waitForTimeout(300);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  await expect(button).toHaveAttribute('data-state', 'rendering');

  // Done: a toast with Show in folder, and the button is Export again.
  const done = page.getByTestId('toast').filter({ hasText: 'Exported trip.mp4' });
  await expect(done).toBeVisible({ timeout: 600_000 });
  await expect(done).toHaveText(/^Exported trip\.mp4Show in folder$/);
  expect(existsSync(out)).toBe(true);
  await expect(button).toHaveText('Export');
  await expect(button).not.toHaveAttribute('data-state');
  await shot(page, 'm42-03-export-done-toast-dark-1440');
  await done.getByTestId('toast-show-in-folder').click();
  await expect.poll(() => shown(app)).toEqual([out]);
  await expect(done).toHaveCount(0);
  // Reopened, the dialog shows what happened (and can start a new export).
  await button.click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('export-done-line')).toHaveText('Exported trip.mp4');
  await expect(page.getByTestId('export-start')).toBeEnabled();
  await page.getByTestId('export-close').click();

  // A failure with the dialog closed: an error toast with the plain message; Show details opens the
  // dialog with the details. (The save dialog answers late, so the export dialog is closed first.)
  const locked = join(outDir, 'locked');
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o555);
  try {
    await slowSaveDialog(app, join(locked, 'nope.mp4'), 1500);
    await button.click();
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-starting')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('export-dialog')).toHaveCount(0);
    const failed = page.getByTestId('toast').filter({ hasText: "Cutroom can't write to that folder. Pick another." });
    await expect(failed).toBeVisible({ timeout: 60_000 });
    await expect(failed).toHaveAttribute('data-tone', 'error');
    await expect(button).toHaveText('Export');
    await shot(page, 'm42-04-export-failed-toast-dark-1440');
    await failed.getByTestId('toast-export-details').click();
    await expect(page.getByTestId('export-dialog')).toBeVisible();
    await expect(page.getByTestId('export-error')).toHaveText("Cutroom can't write to that folder. Pick another.");
    await expect(page.getByTestId('export-details')).toContainText(/ermission/);
    await page.getByTestId('export-close').click();
  } finally {
    chmodSync(locked, 0o755);
  }

  // Light theme, 1280 with the chat open: the running button and the dialog; then Cancel export cancels.
  await setTheme(page, 'light');
  await page.getByTestId('rail-chat').click();
  await setSize(app, page, 1280, 800);
  const out2 = join(outDir, 'second.mp4');
  await stubDialogs(app, { save: out2 });
  await button.click();
  // Not the usual choices this time: 24 fps, Medium.
  await pickOption(page, 'export-fps', 24);
  await page.getByTestId('export-dialog').getByRole('radio', { name: 'Medium' }).click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'rendering', { timeout: 30_000 });
  await shot(page, 'm42-05-export-running-dialog-light-1280-chat');
  await page.getByTestId('export-close').click();
  await expect.poll(async () => Number(await button.getAttribute('data-percent')), { timeout: 120_000 }).toBeGreaterThan(12);
  await shot(page, 'm42-06-export-button-light-1280-chat');
  await button.click();
  await expect(page.getByTestId('export-fps')).toHaveAttribute('data-value', '24');
  // The project moves to 25 fps while it exports; the export ends with its dialog open: the choices
  // go back to the usual ones for the project now (its 25 fps, High), not the old export's.
  expect(await applyAsAgent(page, { type: 'setSettings', settings: { fps: 25 } })).toBeNull();
  await page.getByTestId('export-cancel').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'canceled', { timeout: 30_000 });
  await expect(button).toHaveText('Export');
  await expect(page.getByTestId('export-fps')).toHaveAttribute('data-value', '25');
  await expect(page.getByTestId('export-fps')).toContainText('25 fps (project)');
  await expect(page.getByTestId('export-quality-high')).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('export-ratio-project')).toHaveClass(/\bon\b/);
  await page.getByTestId('export-close').click();

  // (Quitting during an export with "Quit" leaves no unfinished file: the next test, and m15.spec.ts.)
  expect(errors).toEqual([]);
});

test('a quit called off at the unsaved question, then a quit that goes ahead, leaves no half-written export and no ffmpeg', async () => {
  test.setTimeout(600_000);
  const { app, page, errors } = await openProject('quit-twice');
  await page.evaluate(() => ((window as unknown as { __cutroomHoldToasts?: boolean }).__cutroomHoldToasts = true));
  // A long export, and changes that can't be saved (the project saves itself, so
  // quitting asks only when the folder is read-only: Save somewhere else, Close without saving, Cancel).
  const projectDir = dirname((await app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath))!);
  chmodSync(projectDir, 0o555);
  const v1 = (await doc(page)).tracks.find((t) => t.kind === 'video')!.id;
  for (let i = 0; i < 6; i += 1) expect(await applyAsAgent(page, { type: 'addClip', clip: { id: `x${i}`, trackId: v1, mediaId: 'm1', start: 240 + i * 240, in: 0, out: 240 } })).toBeNull();
  for (const id of ['c1', 'c2', 'x0', 'x1', 'x2', 'x3', 'x4', 'x5']) expect(await applyAsAgent(page, { type: 'setClipSpeed', clipId: id, speed: 0.25, ripple: true })).toBeNull();
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-problem', 'readonly', { timeout: 15_000 });
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const parts = () => readdirSync(outDir).filter((f) => f.endsWith('.part.mp4'));
  const ffmpegFor = () => spawnSync('pgrep', ['-f', outDir], { timeout: 10_000 }).status === 0;
  const start = async (name: string) => {
    await stubDialogs(app, { save: join(outDir, name) });
    await page.getByTestId('open-export').click();
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', /planning|rendering/, { timeout: 30_000 });
    await page.keyboard.press('Escape');
    await expect.poll(() => parts().length, { timeout: 30_000 }).toBe(1);
  };

  // Quit → Quit (cancel the export) → Cancel at the save question: the app stays, the export is
  // cancelled and cleaned up, and a toast says so.
  await start('one.mp4');
  await app.evaluate(() => {
    const g = globalThis as unknown as { __cutroomExportAnswer?: number; __cutroomUnsavedAnswer?: number };
    g.__cutroomExportAnswer = 0;
    g.__cutroomUnsavedAnswer = 2;
  });
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect(page.getByTestId('toast').filter({ hasText: /^Export canceled$/ })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => parts().length, { timeout: 15_000 }).toBe(0);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  await expect(page.getByTestId('open-export')).toHaveText('Export');
  await expect.poll(ffmpegFor, { timeout: 15_000 }).toBe(false);
  await shot(page, 'm42-07-export-canceled-toast-dark-1440');

  // Export again, then Quit → Quit → Close without saving: the app waits for the export to stop and clean up.
  await start('two.mp4');
  expect(errors).toEqual([]);
  await app.evaluate(() => ((globalThis as unknown as { __cutroomUnsavedAnswer?: number }).__cutroomUnsavedAnswer = 1));
  const exited = new Promise((resolve) => app.process().once('exit', resolve));
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await exited;
  chmodSync(projectDir, 0o755);
  expect(parts()).toEqual([]);
  expect(existsSync(join(outDir, 'two.mp4'))).toBe(false);
  expect(ffmpegFor()).toBe(false);
});

test('the preview dims what is outside the frame, draws its edge, and shows a dragged or cropped picture past it faintly', async () => {
  const { app, page, errors } = await openProject('frame');
  await setTheme(page, 'dark');
  // 16:9 footage in a 9:16 project: black bars above and below the picture, inside the frame.
  await page.getByTestId('format-chip').click();
  await page.getByTestId('project-size-9:16').click();
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 720, height: 1280 });
  await page.keyboard.press('Escape');
  const stage = page.getByTestId('preview-stage');
  const frameBox = async () => (await page.getByTestId('stage-frame').boundingBox())!;
  await expect.poll(async () => {
    const a = (await stage.boundingBox())!;
    const b = await frameBox();
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height));
  }).toBeLessThan(1);
  const f = await frameBox();
  expect(f.width / f.height).toBeCloseTo(9 / 16, 2);
  await expect(page.getByTestId('stage-frame')).toHaveCSS('outline-width', '1px');
  await page.waitForTimeout(400);
  // Outside the frame is a grey, plainly lighter than the frame's black bars.
  const outside = await colourAt(page, f.x - 24, f.y + f.height / 2);
  const bar = await colourAt(page, f.x + f.width / 2, f.y + 12);
  expect(Math.min(...outside) - Math.max(...bar)).toBeGreaterThan(12);
  await shot(page, 'm42-20-frame-9x16-dark-1440');

  // Drag the picture right: while the button is down, its part past the frame shows faintly.
  const picY = f.y + f.height / 2;
  const probe = { x: f.x + f.width + 30, y: picY };
  const before = await colourAt(page, probe.x, probe.y);
  expect(diff(before, outside)).toBeLessThan(4);
  await page.mouse.move(f.x + f.width / 2, picY);
  await page.mouse.down();
  await page.mouse.move(f.x + f.width / 2 + 60, picY, { steps: 4 });
  await page.mouse.move(f.x + f.width / 2 + 120, picY, { steps: 4 });
  await expect(page.getByTestId('preview')).toHaveAttribute('data-show-outside', 'true');
  await expect(stage).toHaveCSS('overflow', 'visible');
  // The preview has the focus (arrows nudge), but a press with the pointer draws no focus ring.
  const ring = () => page.getByTestId('preview').evaluate((el) => ({ focused: document.activeElement === el, ring: getComputedStyle(el, '::after').borderTopStyle }));
  expect(await ring()).toEqual({ focused: true, ring: 'none' });
  await page.waitForTimeout(200);
  const during = await colourAt(page, probe.x, probe.y);
  const inside = await colourAt(page, f.x + f.width - 30, picY);
  // Past the frame: the picture shows, but faint (between the grey and the picture's own colour).
  expect(diff(during, before)).toBeGreaterThan(8);
  await shot(page, 'm42-21-drag-outside-dark-1440');
  await page.mouse.up();
  await expect(page.getByTestId('preview')).toHaveAttribute('data-show-outside', 'false');
  await expect(stage).toHaveCSS('overflow', 'hidden');
  await page.waitForTimeout(300);
  // Let go: the part past the frame is cut off again, and the picture moved.
  expect(diff(await colourAt(page, probe.x, probe.y), before)).toBeLessThan(4);
  expect((await doc(page)).clips.find((c) => c.id === 'c1')!.transform?.x ?? 0).toBeGreaterThan(50);
  console.log(`outside ${outside.map(Math.round)}, bar ${bar.map(Math.round)}, past the frame while dragging ${during.map(Math.round)}, inside ${inside.map(Math.round)}`);

  // Crop with a picture bigger than the frame: its whole picture shows, the part past the frame faintly.
  await page.keyboard.press(`${mod}+z`);
  expect(await applyAsAgent(page, { type: 'setClipFrame', clipId: 'c1', transform: { x: 0, y: 0, scale: 6, rotation: 0 } })).toBeNull();
  await page.getByTestId('clip').first().click();
  await openTool(page, 'crop');
  await expect(page.getByTestId('crop-frame')).toBeVisible();
  await expect(page.getByTestId('preview')).toHaveAttribute('data-show-outside', 'true');
  await page.waitForTimeout(300);
  expect(diff(await colourAt(page, f.x - 24, picY), outside)).toBeGreaterThan(8);
  // The picture is wider than the preview, but every crop handle stays where it can be grabbed.
  const area = (await page.getByTestId('preview').boundingBox())!;
  expect((await page.getByTestId('crop-frame').boundingBox())!.width).toBeGreaterThan(area.width);
  for (const hd of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
    const b = (await page.getByTestId(`crop-handle-${hd}`).boundingBox())!;
    expect(b.x, hd).toBeGreaterThanOrEqual(area.x);
    expect(b.y, hd).toBeGreaterThanOrEqual(area.y);
    expect(b.x + b.width, hd).toBeLessThanOrEqual(area.x + area.width);
    expect(b.y + b.height, hd).toBeLessThanOrEqual(area.y + area.height);
  }
  // A handle drawn at the preview's edge still moves its own corner.
  const ne = (await page.getByTestId('crop-handle-ne').boundingBox())!;
  const rect0 = (await page.getByTestId('crop-box').getAttribute('data-rect'))!.split(',').map(Number);
  await page.mouse.move(ne.x + ne.width / 2, ne.y + ne.height / 2);
  await page.mouse.down();
  await page.mouse.move(ne.x + ne.width / 2 - 20, ne.y + ne.height / 2 + 20, { steps: 4 });
  await page.mouse.move(ne.x + ne.width / 2 - 40, ne.y + ne.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  const rect1 = (await page.getByTestId('crop-box').getAttribute('data-rect'))!.split(',').map(Number);
  expect(rect1[2]).toBeLessThan(rect0[2]);
  expect(rect1[1]).toBeGreaterThan(rect0[1]);
  expect(rect1[0]).toBeCloseTo(rect0[0], 3);
  await shot(page, 'm42-22-crop-outside-dark-1440');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('preview')).toHaveAttribute('data-show-outside', 'false');

  // Light theme, 1280 with the chat open: the same frame and edge.
  await setTheme(page, 'light');
  await page.getByTestId('rail-chat').click();
  await setSize(app, page, 1280, 800);
  expect(await applyAsAgent(page, { type: 'setClipFrame', clipId: 'c1', transform: { x: 0, y: 0, scale: 1, rotation: 0 } })).toBeNull();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  const g = await frameBox();
  const outsideLight = await colourAt(page, g.x - 16, g.y + g.height / 2);
  const barLight = await colourAt(page, g.x + g.width / 2, g.y + 10);
  expect(Math.min(...outsideLight) - Math.max(...barLight)).toBeGreaterThan(12);
  await shot(page, 'm42-23-frame-9x16-light-1280-chat');
  // Back to 16:9 (a frame that fills the width): the edge still shows.
  await page.getByTestId('format-chip').click();
  await page.getByTestId('project-size-16:9').click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await shot(page, 'm42-24-frame-16x9-light-1280-chat');
  expect(errors).toEqual([]);
});

test('the titlebar chip says the shape for any size (9:19.5 for a phone), and the Project popover uses the same words', async () => {
  const phone = makeFootage('phone-1320x2868-5994', 1320, 2868, '60000/1001', 59.94);
  const { page, errors } = await openProject('ratio', { footage: phone, chat: 'open', size: [1280, 800] });
  await setTheme(page, 'dark');
  const chip = page.getByTestId('format-chip');
  await expect(chip).toHaveText('9:19.5 · 1320×2868 · 59.94 fps');
  await chip.click();
  await expect(page.getByTestId('project-ratio')).toHaveText('9:19.5');
  // The only picture is the project's size: no Match a clip.
  await expect(page.getByTestId('project-size-match')).toHaveCount(0);
  await shot(page, 'm42-30-project-phone-dark-1280-chat');
  // 9:16 at the same short side; now the clip's size differs, so Match a clip shows, in the same words.
  await page.getByTestId('project-size-9:16').click();
  await expect(chip).toHaveText('9:16 · 1320×2346 · 59.94 fps');
  // A named shape that is on is not named twice: the size row shows the shape only for other sizes.
  await expect(page.getByTestId('project-size-9:16')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('project-ratio')).toHaveCount(0);
  await page.getByTestId('project-size-match').click();
  await expect(page.getByTestId('project-size-source-size')).toHaveText(['9:19.5 · 1320×2868']);
  await shot(page, 'm42-31-project-match-dark-1280-chat');
  await page.getByTestId('project-size-source').click();
  await expect(chip).toHaveText('9:19.5 · 1320×2868 · 59.94 fps');
  // Your own size: any shape gets a name.
  await page.getByTestId('project-width').fill('1080');
  await page.getByTestId('project-height').fill('2400');
  await page.getByTestId('project-height').press('Enter');
  await expect(chip).toHaveText('9:20 · 1080×2400 · 59.94 fps');
  await page.getByTestId('project-width').fill('2048');
  await page.getByTestId('project-height').fill('1080');
  await page.getByTestId('project-height').press('Enter');
  await expect(chip).toHaveText('17:9 · 2048×1080 · 59.94 fps');
  await page.keyboard.press('Escape');
  await setTheme(page, 'light');
  await page.keyboard.press(`${mod}+z`);
  await page.keyboard.press(`${mod}+z`);
  await expect(chip).toHaveText('9:19.5 · 1320×2868 · 59.94 fps');
  await shot(page, 'm42-32-chip-phone-light-1280-chat');
  expect(errors).toEqual([]);
});

test("frame rates: no Match first video button; the first video's own rate is one more button; the rate in use is always on", async () => {
  // A 59.94 fps phone video in a 30 fps project.
  const phone = makeFootage('phone-1320x2868-5994', 1320, 2868, '60000/1001', 59.94);
  const { app, page, errors } = await openProject('rates', { footage: phone, settings: { width: 1320, height: 2868, fps: 30 } });
  await setTheme(page, 'dark');
  await page.getByTestId('format-chip').click();
  const rates = page.locator('[data-testid=project-settings] [role=radiogroup][aria-label="Frame rate"] [role=radio]');
  await expect(rates).toHaveText(['24', '25', '30', '50', '59.94', '60']);
  await expect(page.getByTestId('project-fps-match')).toHaveCount(0);
  await expect(page.getByText('Match first video')).toHaveCount(0);
  const first = page.getByTestId('project-fps-59.94');
  await expect(first).toHaveAttribute('title', "Your first video's rate");
  await expect(page.getByTestId('project-fps-30')).toHaveAttribute('aria-checked', 'true');
  await expect(first).toHaveAttribute('aria-checked', 'false');
  await shot(page, 'm42-40-rates-first-video-dark-1440');
  // It works like any rate: on, and one undo step.
  await first.click();
  // The project has a clip: the change is asked first (as Instagram Edits asks).
  await page.getByTestId('project-fps-change').click();
  await expect.poll(async () => (await doc(page)).settings.fps).toBe(59.94);
  await expect(first).toHaveAttribute('aria-checked', 'true');
  await expect(first).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('format-chip')).toHaveText('9:19.5 · 1320×2868 · 59.94 fps');
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page)).settings.fps).toBe(30);
  await app.close();

  // A 30 fps video in a 29.97 project: no extra button for the video (30 is a usual rate), and
  // 29.97 shows as its own button, on.
  const b = await openProject('rates-2997', { settings: { width: 1280, height: 720, fps: 29.97 } });
  await setTheme(b.page, 'light');
  await b.page.getByTestId('format-chip').click();
  const rates2 = b.page.locator('[data-testid=project-settings] [role=radiogroup][aria-label="Frame rate"] [role=radio]');
  await expect(rates2).toHaveText(['24', '25', '29.97', '30', '50', '60']);
  await expect(b.page.getByTestId('project-fps-29.97')).toHaveAttribute('aria-checked', 'true');
  await expect(b.page.getByTestId('project-fps-29.97')).not.toHaveAttribute('title');
  await expect(b.page.locator('[data-first-video]')).toHaveCount(0);
  // Same size as its only clip: no Match a clip.
  await expect(b.page.getByTestId('project-size-match')).toHaveCount(0);
  await shot(b.page, 'm42-41-rates-2997-light-1440');
  // Pick 30: 29.97 is no longer in use or the video's, so its button goes.
  await b.page.getByTestId('project-fps-30').click();
  await b.page.getByTestId('project-fps-change').click();
  await expect.poll(async () => (await doc(b.page)).settings.fps).toBe(30);
  await expect(rates2).toHaveText(['24', '25', '30', '50', '60']);
  expect(errors).toEqual([]);
  expect(b.errors).toEqual([]);
  await b.app.close();
});
