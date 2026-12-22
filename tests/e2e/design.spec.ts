import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ElectronApplication, type Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { addTextClip, applyAsAgent, clickRulerAt, commentHere, dismissToasts, doc, dragBy, expect, fixture, launch, openPanel, openProjectViaMenu, root, setTheme, shot, stubDialogs, test, tmpDir, waitForVideo } from './helpers';

const fontFile = join(root, 'node_modules', '@fontsource', 'geist-mono', 'files', 'geist-mono-latin-400-normal.woff2');
const designDir = join(tmpDir, 'design');
const missingProject = join(designDir, 'missing', 'project.cutroom.json');
const brokenProject = join(designDir, 'broken.cutroom.json');

async function surface1(page: Page): Promise<string> {
  return page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--surface-1').trim());
}


/** A project whose only video file is missing, to show the missing-media mark. */
async function makeMissingProject() {
  mkdirSync(join(designDir, 'missing', 'media'), { recursive: true });
  const ed = new Editor();
  const user: Author = { kind: 'user', name: 'You' };
  const run = (b: Parameters<Editor['apply']>[0]) => ed.apply(b, { author: user, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({
    type: 'addMedia',
    media: {
      id: 'm_gone',
      path: join(designDir, 'missing', 'media', 'interview.mp4'),
      name: 'interview.mp4',
      kind: 'video',
      probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 },
      proxy: null,
    },
  });
  run({ type: 'addClip', clip: { id: 'c_gone', trackId: video.id, mediaId: 'm_gone', start: 0, in: 0, out: 240 } });
  await writeProject(missingProject, ed.toFile());
}

/** Build a representative editing state: split video, comment, agent caption, own caption. */
async function buildState(app: ElectronApplication, page: Page) {
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click(); // an empty timeline gets the file at 0
  await waitForVideo(page);
  await clickRulerAt(page, 90);
  await page.keyboard.press('s');
  await expect(page.getByTestId('clip')).toHaveCount(2);
  const rightId = [...(await doc(page)).clips].sort((a, b) => b.start - a.start)[0].id;
  const right = page.locator(`[data-testid=clip][data-clip-id="${rightId}"]`);
  await right.click({ position: { x: 40, y: 40 } });
  await clickRulerAt(page, 150);
  await commentHere(page, 'Hold this shot longer. The clack is the hook.');
  const captions = (await doc(page)).tracks.find((t) => t.kind === 'captions')!;
  expect(
    await applyAsAgent(page, {
      type: 'addClip',
      clip: { id: 'clip_agent_cap', trackId: captions.id, mediaId: null, text: 'and a lamp I almost skipped', start: 0, in: 0, out: 60 },
    }),
  ).toBeNull();
  await addTextClip(page, 'caption');
  await page.getByTestId('text-clip-input').fill('links are in the description');
  await page.getByTestId('text-clip-input').press('Enter');
  await right.click({ position: { x: 40, y: 40 } });
  await clickRulerAt(page, 30);
  await waitForVideo(page);
  await dismissToasts(page);
}

/** Screenshots of every restyled surface in the current theme. */
async function captureSet(app: ElectronApplication, page: Page, theme: string) {
  await openPanel(page, 'comments');
  await clickRulerAt(page, 30);
  await waitForVideo(page);
  await shot(page, `design-${theme}-02-main`);

  await page.getByTestId('comment-marker').click();
  await shot(page, `design-${theme}-03-comment-card`);
  await page.keyboard.press('Escape');

  await page.getByTestId('track').nth(1).getByTestId('track-menu').click();
  await shot(page, `design-${theme}-04-track-menu`);
  await page.keyboard.press('Escape');

  await openPanel(page, 'history');
  await shot(page, `design-${theme}-05-history`);
  await openPanel(page, 'comments');

  // A reorder (it was a refused move): the agent caption (0-60) dragged onto
  // the left half of your caption goes right before it, with no message; Undo takes it back.
  const agentClip = page.locator('[data-testid=clip][data-clip-id="clip_agent_cap"]');
  const own = (await doc(page)).clips.find((c) => c.text === 'links are in the description')!;
  // (Grabbed beside the playhead, which stands on this clip: a drag ON the playhead's line scrubs.)
  const agentBox = (await agentClip.boundingBox())!;
  await dragBy(page, { ...agentBox, x: agentBox.x + 16 }, (own.start + 10) * 4);
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'clip_agent_cap')!.start).toBe(own.start - 60);
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await shot(page, `design-${theme}-06-reorder`);
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'clip_agent_cap')!.start).toBe(0);
  await dismissToasts(page);

  // Opening another project asks nothing (this one is saved first); the broken file shows its error.
  await stubDialogs(app, { open: [brokenProject] });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('error-dialog')).toBeVisible();
  // The project you had stays open.
  expect((await doc(page)).clips.length).toBeGreaterThan(0);
  await shot(page, `design-${theme}-07-error-dialog`);
  await page.getByTestId('error-dialog-close').click();

  await page.getByTestId('open-settings').click();
  await shot(page, `design-${theme}-08-settings`);
  await page.getByTestId('settings-close').click();
}

test('design: themes, fonts and every surface in dark and light', async () => {
  rmSync(designDir, { recursive: true, force: true });
  mkdirSync(designDir, { recursive: true });
  writeFileSync(brokenProject, '{ "schema": 1, "version": 0, "doc": { "settings": { "fps": -30 } } }');
  await makeMissingProject();

  let { app, page, errors } = await launch('design');

  // ---- Theme: pin dark, pin light, follow the system ----
  await setTheme(page, 'dark');
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  await expect.poll(() => surface1(page)).toBe('#151516');
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("dark");
  await shot(page, 'design-dark-01-empty');
  await setTheme(page, 'light');
  await expect.poll(() => surface1(page)).toBe('#f7f7f8');
  await shot(page, 'design-light-01-empty');
  await setTheme(page, 'system');
  await expect.poll(() => page.evaluate(() => 'theme' in document.documentElement.dataset)).toBe(false);
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("system");

  // ---- UI font: Inter by default (bundled), an installed font, a loaded font file ----
  const bodyFont = () => page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(await bodyFont()).toMatch(/^"?Inter/);
  // The bundled Inter loads. (Asked for by name: where Inter is also installed on the computer, as
  // on Ubuntu with fonts-inter, the page draws with that one and never needs to load its own, so
  // "is it loaded already" would say no there.)
  expect(await page.evaluate(async () => ((await document.fonts.load('12px "Inter Variable"')).length > 0 && document.fonts.check('12px "Inter Variable"')))).toBe(true);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page.getByTestId('settings-dialog')).toBeVisible();
  await page.getByTestId('font-installed-input').fill('Nonexistent Font Zq');
  await expect(page.getByTestId('font-installed-status')).toContainText('is not installed');
  await expect(page.getByTestId('font-installed-apply')).toBeDisabled();
  // A font the system comes with: Georgia on macOS and Windows; Linux has no Georgia, DejaVu Sans is on every desktop there.
  const installed = process.platform === 'linux' ? 'DejaVu Sans' : 'Georgia';
  await page.getByTestId('font-installed-input').fill(installed);
  await expect(page.getByTestId('font-installed-status')).toContainText(`${installed} is installed`);
  await page.getByTestId('font-installed-apply').click();
  await expect.poll(bodyFont).toMatch(new RegExp(`^"?${installed}`));
  // A file that is not a font is refused with a reason.
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('font-load-file').click();
  await expect(page.getByTestId('settings-error')).toContainText('Choose a font file');
  // A real font file is copied into the app data folder and used.
  await stubDialogs(app, { open: [fontFile] });
  await page.getByTestId('font-load-file').click();
  await expect(page.getByTestId('font-file-choice')).toHaveAttribute('aria-checked', 'true');
  await expect.poll(bodyFont).toMatch(/^"?CutroomFont-[a-f0-9]{16}/);
  expect(
    await page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/"/g, '').startsWith('CutroomFont-') && f.status === 'loaded')),
  ).toBe(true);
  expect(readdirSync(join(tmpDir, 'user-data-design', 'fonts'))).toHaveLength(1);
  await page.getByTestId('theme-light').click();
  await page.getByTestId('settings-close').click();
  expect(errors).toEqual([]);
  await app.close();

  // ---- Settings survive a restart ----
  ({ app, page, errors } = await launch('design', 'e2e', { keepData: true }));
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  await expect.poll(bodyFont).toMatch(/^"?CutroomFont-/);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('font-inter').click();
  await expect.poll(bodyFont).toMatch(/^"?Inter/);
  await page.getByTestId('settings-close').click();

  // ---- Every surface, dark then light ----
  await buildState(app, page);
  await setTheme(page, 'dark');
  await captureSet(app, page, 'dark');
  await setTheme(page, 'light');
  await captureSet(app, page, 'light');

  // ---- The missing-media mark, light then dark ----
  await stubDialogs(app, { open: [missingProject] });
  await openProjectViaMenu(page);
  const gone = page.locator('[data-testid=clip][data-clip-id="c_gone"]');
  await expect(gone).toHaveAttribute('data-media-state', 'missing');
  await expect(gone).toContainText('Missing');
  await gone.click({ position: { x: 60, y: 40 } });
  await page.getByTestId('clip-identity').click();
  await expect(page.getByTestId('clip-info')).toContainText('Missing');
  await shot(page, 'design-light-09-missing-media');
  await setTheme(page, 'dark');
  await shot(page, 'design-dark-09-missing-media');

  expect(errors.filter((e) => !/cutroom-media|Failed to load resource/.test(e))).toEqual([]);
});
