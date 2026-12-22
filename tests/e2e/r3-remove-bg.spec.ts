import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { type Clip } from '../../src/core';
import { CUTOUT_ASSETS, cutoutAssetsReady, ensureCutoutAssets } from '../../src/main/cutout/assets';
import { applyAsAgent, dismissToasts, doc, expect, exportAsPreviewed, frame, makeTalkProject, meanDiff, openSaved, previewRgb, seekTo, shot, stubDialogs, test, waitForVideo, root, worstBlock } from './helpers';

/**
 * Remove background. The main case: a talking head on V2 over
 * b-roll on V1, Remove background from the clip bar's Color group; the note while the cut-out is made,
 * the Tasks row with progress, the switch to the see-through copy (its sound from the file), Undo and
 * Redo (the made cut-out comes back at once), and the same-path check (the export shown by the same
 * preview against the timeline's preview). Also: an agent from the chat, Cancel in Tasks, the rules.
 *
 * The real model runs: its files come from the test cache (pinned and checked, downloaded once per
 * computer, outside the repository); the app reads them there and never downloads in a test.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const CACHE = process.env.CUTROOM_TEST_REMOVEBG_DIR ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'cutroom-tests', 'removebg', 'assets');
const ENV = { CUTROOM_REMOVEBG_DIR: CACHE, CUTROOM_REMOVEBG_OFFLINE: '1' };
// The mask and border draw with WebGL, which Chromium blocklists under xvfb: Linux test launches use
// SwiftShader (as r1-animation and r2-masks do). The model itself falls back to WebAssembly there.
const GL_ARGS = process.platform === 'linux' ? ['--enable-unsafe-swiftshader'] : [];
const clipOf = async (page: Page, id: string) => (await doc(page)).clips.find((c) => c.id === id) as unknown as Clip;
const videoOf = (page: Page, id: string) => page.locator(`[data-testid=preview-stage] video[data-clip-id="${id}"]`);

test.beforeAll(async () => {
  // The model and runtime, once per computer (55 MB), checked against their pinned SHA-256.
  if (!(await cutoutAssetsReady(CACHE, CUTOUT_ASSETS))) await ensureCutoutAssets(CACHE);
});

/** The talk on V1 as b-roll, and the same footage on V2 as the "talking head" (the fixture's moving pattern stands in for a person). */
async function headProject(name: string) {
  return makeTalkProject(name, (run) => {
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'head', trackId: 'v2', mediaId: 'm1', start: 0, in: 30, out: 120 } });
  });
}

/** Export the timeline to `out` through the Export dialog (source size, high quality) and wait until done. */
async function exportTo(page: Page, app: Parameters<typeof stubDialogs>[0], out: string) {
  await stubDialogs(app, { save: out });
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
}

test('Remove background on a talking head over b-roll, the note, Tasks, the switch, undo, same in the export', async () => {
  test.setTimeout(15 * 60_000);
  const { path, clips } = await headProject('r3-head');
  const l = await openSaved('r3-head', path, clips, { env: ENV });
  const { page } = l;
  await page.locator('[data-testid=clip][data-clip-id="head"]').click();
  await waitForVideo(page);

  // The switch in the Color group: one undo step, a badge, the note over the preview while it is made.
  const tool = page.getByTestId('tool-removeBg');
  await expect(tool).toBeVisible();
  await tool.click();
  await expect.poll(async () => (await clipOf(page, 'head')).removeBg).toBe(true);
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
  await expect(tool).toHaveAttribute('data-changed', 'true');
  await seekTo(page, 10);
  await expect(page.getByTestId('preparing-cutout')).toBeVisible();
  await expect(page.getByTestId('preparing-cutout')).toContainText(/Removing the background|Waiting to remove/);
  // Meanwhile the clip shows its whole picture: its own file plays.
  await expect(videoOf(page, 'head')).not.toHaveAttribute('data-proxy', 'cutout');
  await shot(page, 'r3-note');

  // Tasks: a row with progress and Cancel.
  await page.getByTestId('rail-tasks').click();
  const row = page.locator('[data-testid=task-row][data-kind=cutout]').first();
  await expect(row).toContainText('Removing the background of talk.mp4');
  await expect(row.getByTestId('task-cancel')).toBeVisible();
  await shot(page, 'r3-tasks');

  // Made: the clip switches to its see-through copy, its sound from the file in an element of its own.
  await expect(videoOf(page, 'head')).toHaveAttribute('data-proxy', 'cutout', { timeout: 12 * 60_000 });
  await expect(page.getByTestId('preparing-cutout')).toHaveCount(0);
  await expect(page.locator('[data-testid=preview-stage] audio[data-companion=cutout][data-clip-id="head"]')).toHaveCount(1);
  await waitForVideo(page);
  await shot(page, 'r3-cutout');

  // Playing keeps the copy on the clip's frames (its first frame is a second before the clip's in point).
  await page.keyboard.press('Space');
  await page.waitForTimeout(800);
  await page.keyboard.press('Space');
  const t = await videoOf(page, 'head').evaluate((v: HTMLVideoElement) => v.currentTime);
  const f = await frame(page);
  // Source frame 30 + f is copy frame (30 - 0) + f: the copy starts at source frame 0 (30 frames of handles, clamped at 0).
  expect(Math.abs(t - (30 + f + 0.5) / 30)).toBeLessThan(0.1);

  // Undo takes it off (the file plays again); Redo brings it back at once (the cut-out is made).
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await clipOf(page, 'head')).removeBg).toBeUndefined();
  await expect(videoOf(page, 'head')).not.toHaveAttribute('data-proxy', 'cutout');
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(videoOf(page, 'head')).toHaveAttribute('data-proxy', 'cutout', { timeout: 10_000 });

  // A trim inside the handles keeps the cut-out (no new task).
  expect(await applyAsAgent(page, { type: 'trimClip', clipId: 'head', edge: 'end', delta: -10 })).toBeNull();
  await expect(videoOf(page, 'head')).toHaveAttribute('data-proxy', 'cutout');
  await expect(page.locator('[data-testid=task-row][data-kind=cutout][data-state=running]')).toHaveCount(0);

  // Same path: the export, shown by the same preview, looks like the timeline did.
  const seen = new Map<number, Buffer>();
  for (const fr of [5, 50]) {
    await seekTo(page, fr);
    await waitForVideo(page);
    seen.set(fr, await previewRgb(page));
  }
  const out = join(test.info().outputPath('export'), 'head.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await exportTo(page, l.app, out);
  const exported = await exportAsPreviewed(l, out, [...seen.keys()]);
  for (const [fr, px] of seen) {
    const diff = meanDiff(px, exported.get(fr)!);
    console.log(`remove background, preview vs export at frame ${fr}: mean ${diff.toFixed(2)}, worst block ${worstBlock(px, exported.get(fr)!).toFixed(2)}`);
    expect(diff, `frame ${fr}`).toBeLessThan(6);
    expect(worstBlock(px, exported.get(fr)!), `frame ${fr}`).toBeLessThan(24);
  }
  expect(l.errors).toEqual([]);
});

test('an agent turns it on from the chat; a mask and a border on top; the rules', async () => {
  test.setTimeout(15 * 60_000);
  const { path, clips } = await headProject('r3-agent');
  const l = await openSaved('r3-agent', path, clips, { env: ENV, chat: 'open', args: GL_ARGS });
  const { page } = l;
  await page.getByTestId('chat-input').fill('Remove the background of my talking head');
  await page.getByTestId('chat-input').press('Enter');
  await expect.poll(async () => (await clipOf(page, 'head')).removeBg, { timeout: 30_000 }).toBe(true);
  await page.locator('[data-testid=clip][data-clip-id="head"]').click();
  await expect(page.getByTestId('tool-removeBg')).toHaveAttribute('data-by', 'Claude');
  // The rules: Reverse is refused while it is on (a toast says why); Remove background stays on.
  await page.getByTestId('tool-reverse').click();
  await expect(page.getByTestId('toast').filter({ hasText: /Turn Remove background off first/ })).toBeVisible();
  await dismissToasts(page);
  expect((await clipOf(page, 'head')).reverse).toBeFalsy();
  // A circle mask and a gold border on top of the cut-out (the order: remove background, key, look, mask, border).
  expect(await applyAsAgent(page, { type: 'setMask', clipId: 'head', mask: { shape: 'ellipse', x: 0, y: 0, width: 0.8, height: 0.8, rotation: 0, feather: 0.02 } })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setFrameStyle', clipId: 'head', style: { border: { width: 8, color: '#d4a62a' } } })).toBeNull();
  await expect(videoOf(page, 'head')).toHaveAttribute('data-proxy', 'cutout', { timeout: 12 * 60_000 });
  await seekTo(page, 20);
  await waitForVideo(page);
  await expect(page.locator(`[data-testid=preview-stage] [data-role=effects][data-clip-id="head"]`)).toHaveCount(1);
  await shot(page, 'r3-agent-mask');
  // Reset in History's words: the edit comes off alone, the mask stays.
  expect(await applyAsAgent(page, { type: 'resetClipEdit', clipId: 'head', edit: 'removeBg' })).toBeNull();
  const c = await clipOf(page, 'head');
  expect(c.removeBg).toBeUndefined();
  expect(c.mask?.shape).toBe('ellipse');
  expect(l.errors).toEqual([]);
});

test('Cancel in Tasks stops the cut-out; the clip keeps its whole picture and says so; off and on starts again', async () => {
  test.setTimeout(10 * 60_000);
  const { path, clips } = await headProject('r3-cancel');
  const l = await openSaved('r3-cancel', path, clips, { env: ENV });
  const { page } = l;
  // A long stretch of footage, so the job is still running when Cancel is pressed.
  expect(await applyAsAgent(page, { type: 'trimClip', clipId: 'head', edge: 'end', delta: 100 })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setRemoveBackground', clipId: 'head', on: true })).toBeNull();
  await page.getByTestId('rail-tasks').click();
  const row = page.locator('[data-testid=task-row][data-kind=cutout]').first();
  await expect(row.getByTestId('task-cancel')).toBeVisible({ timeout: 30_000 });
  await row.getByTestId('task-cancel').click();
  await expect(page.locator('[data-testid=task-row][data-kind=cutout][data-state=running]')).toHaveCount(0);
  // The row stays as "Stopped." with Retry.
  const stopped = page.locator('[data-testid=task-row][data-kind=cutout][data-state=failed]').first();
  await expect(stopped.getByTestId('task-error')).toHaveText('Stopped.');
  await expect(stopped.getByTestId('task-retry')).toBeVisible();
  await seekTo(page, 10);
  await expect(page.getByTestId('preparing-cutout')).toContainText('stopped');
  await expect(videoOf(page, 'head')).not.toHaveAttribute('data-proxy', 'cutout');
  // Retry starts it again.
  await stopped.getByTestId('task-retry').click();
  await expect(page.locator('[data-testid=task-row][data-kind=cutout][data-state=running], [data-testid=task-row][data-kind=cutout][data-state=waiting]').first()).toBeVisible();
  // Off and on again: a new job.
  expect(await applyAsAgent(page, { type: 'setRemoveBackground', clipId: 'head', on: false })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setRemoveBackground', clipId: 'head', on: true })).toBeNull();
  await expect(page.locator('[data-testid=task-row][data-kind=cutout]').first()).toContainText('Removing the background');
  await dismissToasts(page);
  expect(l.errors).toEqual([]);
});

test('a still image: Remove background on a picture; a second timeline keeps the running job', async () => {
  test.setTimeout(10 * 60_000);
  const { path, clips } = await makeTalkProject('r3-still', (run, _ed, dir) => {
    const png = join(dir, 'media', 'logo.png');
    copyFileSync(join(root, 'tests', 'fixtures', 'logo-400x200.png'), png);
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addMedia', media: { id: 'p', path: png, name: 'logo.png', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 400, height: 200, videoCodec: 'png' }, proxy: null } });
    run({ type: 'addClip', clip: { id: 'pic', trackId: 'v2', mediaId: 'p', start: 0, in: 0, out: 90 } });
  });
  const l = await openSaved('r3-still', path, clips, { env: ENV });
  const { page } = l;
  await page.locator('[data-testid=clip][data-clip-id="pic"]').click();
  await page.getByTestId('tool-removeBg').click();
  await expect.poll(async () => (await clipOf(page, 'pic')).removeBg).toBe(true);
  // A new timeline shown while the job runs: the job goes on (it is wanted by the timeline that has the clip).
  await page.getByTestId('timeline-add').click().catch(() => undefined);
  await page.getByTestId('rail-tasks').click();
  await expect(page.locator('[data-testid=task-row][data-kind=cutout][data-state=done]').first()).toBeVisible({ timeout: 5 * 60_000 });
  await expect(page.locator('[data-testid=task-row][data-kind=cutout][data-state=failed]')).toHaveCount(0);
  expect(l.errors).toEqual([]);
});
