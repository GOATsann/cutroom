import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { addTextClip, applyAsAgent, clickRulerAt, clipVideo, commentHere, deselectAll, doc, dragBy, expect, fixture, frame, launch, openProjectViaMenu, openTool, root, shot, stubDialogs, test, tmpDir, waitForVideo } from './helpers';

const fixtures = join(root, 'tests', 'fixtures');
const clipLoc = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const captionText = async (page: Page, id: string) => (await doc(page)).clips.find((c) => c.id === id)?.text;

test('caption text is never lost, keyboard, narrow clips, zoom, captions and pins', async () => {
  const dir = join(tmpDir, 'r2-edit');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const { app, page, errors } = await launch('r2-edit');

  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click(); // an empty timeline gets the file at 0
  await waitForVideo(page);
  const videoId = (await doc(page)).clips[0].id;

  // ---- 1. Typed caption text survives clicking another clip, Cmd+S and Cmd+N (all saved by itself) ----
  await clickRulerAt(page, 30);
  await addTextClip(page, 'caption');
  const capId = (await doc(page)).clips.find((c) => !c.mediaId)!.id;
  const input = page.getByTestId('text-clip-input');
  await input.fill('first words');
  await clipLoc(page, videoId).click({ position: { x: 600, y: 40 } }); // no Enter, no Tab
  expect(await captionText(page, capId)).toBe('first words');

  await clipLoc(page, capId).click({ position: { x: 20, y: 15 } });
  await openTool(page, 'editText');
  await input.fill('first words more');
  // (The first video names the project, file and folder: its path is read once that has happened.)
  const openPath = () => app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath ?? '');
  await expect.poll(openPath).toMatch(/testsrc-720p-8s\.cutroom$/);
  const projectPath = await openPath();
  await input.press('ControlOrMeta+s');
  await expect.poll(() => existsSync(projectPath) && readFileSync(projectPath, 'utf8').includes('first words more')).toBe(true);

  // Text still being typed is written before a new project starts, and nothing is asked.
  await input.fill('typed text');
  await input.press('ControlOrMeta+n');
  // Cmd+N opens the size picker (Home's New project); Create keeps "Match the first video".
  await page.getByTestId('new-project-create').click();
  await expect(page.getByTestId('project-name')).toHaveText('Untitled');
  await expect.poll(() => readFileSync(projectPath, 'utf8').includes('typed text')).toBe(true);
  // Back to that project for the rest.
  await stubDialogs(app, { open: [projectPath] });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(2);
  expect(await captionText(page, capId)).toBe('typed text');

  // ---- 6. Keyboard: Space presses a focused button; arrows move a focused slider; clips are focusable ----
  await clickRulerAt(page, 60);
  const before = (await doc(page)).clips.length;
  // Split all lives in the clip bar when nothing is selected.
  await deselectAll(page);
  await page.getByTestId('add-splitAll').focus();
  await page.keyboard.press('Space');
  // Split all cuts every clip under the playhead: the video and the caption (30 to 120).
  await expect.poll(async () => (await doc(page)).clips.length).toBe(before + 2);
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Play');

  const zoom = page.getByTestId('zoom');
  await zoom.focus();
  const z0 = Number(await zoom.inputValue());
  const f0 = await frame(page);
  await page.keyboard.press('ArrowRight');
  expect(Number(await zoom.inputValue())).toBeGreaterThan(z0);
  expect(await frame(page)).toBe(f0);
  await page.keyboard.press('ArrowLeft');
  expect(Number(await zoom.inputValue())).toBeCloseTo(z0, 5);

  const caps = (await doc(page)).clips.filter((c) => !c.mediaId).sort((a, b) => a.start - b.start);
  const activeClip = () => page.evaluate(() => document.activeElement?.getAttribute('data-clip-id'));
  await clipLoc(page, caps[0].id).focus();
  await expect(clipLoc(page, caps[0].id)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect.poll(activeClip).toBe(caps[1].id);
  await expect(clipLoc(page, caps[1].id)).toHaveAttribute('aria-selected', 'true');
  // Down: the nearest clip on the video track (Split all cut the video at 60 too).
  const near = (await doc(page)).clips.filter((c) => c.mediaId).sort((a, b) => Math.abs(a.start - caps[1].start) - Math.abs(b.start - caps[1].start))[0].id;
  await page.keyboard.press('ArrowDown');
  await expect.poll(activeClip).toBe(near);
  await page.keyboard.press('Delete');
  await expect(clipLoc(page, near)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clipLoc(page, near)).toHaveCount(1);
  await clipLoc(page, caps[1].id).focus();
  await page.keyboard.press('Enter');
  // Enter on a clip moves to the clip bar's first tool.
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid=clip-bar]')))).toBe(true);
  // The video that was deleted and brought back by undo shows its picture again.
  await waitForVideo(page);
  await shot(page, 'r2-01-keyboard-focus');

  // ---- 5. A clip narrower than its handles can still be moved ----
  const captionsTrack = (await doc(page)).tracks.find((t) => t.kind === 'captions')!.id;
  expect(
    await applyAsAgent(page, { type: 'addClip', clip: { id: 'tiny', trackId: captionsTrack, mediaId: null, text: 'x', start: 200, in: 0, out: 3 } }),
  ).toBeNull();
  const tiny = clipLoc(page, 'tiny');
  await expect(tiny.getByTestId('trim-start')).toHaveCount(0);
  await dragBy(page, (await tiny.boundingBox())!, 80);
  expect((await doc(page)).clips.find((c) => c.id === 'tiny')!.start).toBe(220);

  // ---- 9. A long caption wraps inside the frame, at most three lines ----
  const long = 'This is a very long caption that someone pasted from a script, and it keeps going well past what fits on one line of a phone screen, and then some more words. '.repeat(3);
  expect(
    await applyAsAgent(page, { type: 'addClip', clip: { id: 'long', trackId: captionsTrack, mediaId: null, text: long, start: 130, in: 0, out: 60 } }),
  ).toBeNull();
  await clickRulerAt(page, 150);
  // The comment composer can target the long caption; its name is cut with an ellipsis, not wrapped (12).
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('c');
  await page.getByTestId('composer-target').click();
  const longOption = page.getByTestId('composer-target-option').filter({ hasText: 'This is a very long caption' });
  await expect(longOption).toHaveCount(1);
  expect(await longOption.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  const fit = await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('.preview-text')).find((e) => (e as HTMLElement).style.display !== 'none') as HTMLElement;
    const stage = document.querySelector('[data-testid=preview-stage]') as HTMLElement;
    const r = el.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    // The text renderer reports how it drew the caption.
    const size = Number(el.dataset.fontPx);
    return { insideTop: r.top >= s.top, lines: Number(el.dataset.lines), size, base: Math.round(720 * 0.07) };
  });
  expect(fit.insideTop).toBe(true);
  expect(fit.lines).toBeLessThanOrEqual(3.05);
  expect(fit.size).toBeLessThan(fit.base);
  await shot(page, 'r2-02-long-caption');

  // ---- 10. Pins: fully visible on the top track, and never on top of a clip name ----
  await clickRulerAt(page, 45);
  await clipLoc(page, caps[0].id).click({ position: { x: 10, y: 15 } });
  await clickRulerAt(page, 45);
  await commentHere(page, 'Top track note');
  // (The video was split at 60 above, so it is 2 s wide now.)
  await clipLoc(page, videoId).click({ position: { x: 150, y: 40 } });
  await clickRulerAt(page, 2);
  await commentHere(page, 'Start of the video');
  const pins = page.getByTestId('comment-marker');
  await expect(pins).toHaveCount(2);
  const ruler = (await page.getByTestId('ruler').boundingBox())!;
  const boxes = await Promise.all([0, 1].map(async (i) => (await pins.nth(i).boundingBox())!));
  for (const b of boxes) expect(b.y).toBeGreaterThanOrEqual(ruler.y + ruler.height - 0.5);
  const label = (await clipLoc(page, videoId).locator('.lbl').boundingBox())!;
  const videoPin = boxes.reduce((a, b) => (b.y > a.y ? b : a));
  expect(label.x).toBeGreaterThanOrEqual(videoPin.x + videoPin.width - 0.5);
  await shot(page, 'r2-03-pins');

  // ---- 12. A caption whose spot is taken goes to the nearest gap, and says where ----
  await clickRulerAt(page, 40);
  await addTextClip(page, 'caption');
  await expect(page.getByTestId('toast').filter({ hasText: 'was taken, so the caption went to' })).toBeVisible();

  // ---- 7. Cmd/Ctrl + scroll zooms, without console errors ----
  const z1 = Number(await zoom.inputValue());
  const area = (await page.locator('.tl-scroll').boundingBox())!;
  await page.mouse.move(area.x + 500, area.y + 80);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Control');
  await expect.poll(async () => Number(await zoom.inputValue())).toBeGreaterThan(z1);

  // ---- 12. New clears the old project's toasts ----
  await page.keyboard.press('ControlOrMeta+n');
  await page.getByTestId('new-project-create').click();
  await expect(page.getByTestId('toast')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('phone footage, audio first, replaced files and dialogs while playing', async () => {
  const dir = join(tmpDir, 'r2-media');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'project'), { recursive: true });
  const tone = join(dir, 'voice.wav');
  const phone = join(dir, 'phone.mp4');
  const clip = join(dir, 'clip.mp4');
  copyFileSync(join(fixtures, 'tone-2s.wav'), tone);
  copyFileSync(join(fixtures, 'rotated-phone-3s.mp4'), phone);
  copyFileSync(fixture, clip);
  const { app, page, errors } = await launch('r2-media');

  // ---- 2. Audio first does not lock the size; upright phone footage makes a 9:16 project ----
  await stubDialogs(app, { open: [tone], trustAnswer: 0 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(1);
  await expect(page.getByTestId('format-chip')).toHaveText('16:9 · 1920×1080 · 30 fps');
  await stubDialogs(app, { open: [phone] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('format-chip')).toHaveText('9:16 · 720×1280 · 30 fps');
  const phoneRow = page.getByTestId('media-item').filter({ hasText: 'phone.mp4' });
  await expect(phoneRow).toContainText('720×1280');
  await phoneRow.getByTestId('add-to-timeline').click();
  await waitForVideo(page);
  const stage = (await page.getByTestId('preview-stage').boundingBox())!;
  expect(stage.width / stage.height).toBeCloseTo(720 / 1280, 2);
  await shot(page, 'r2-04-phone-footage');

  // ---- 4. A file replaced on disk shows its new frames after reopening ----
  await stubDialogs(app, { open: [clip] });
  await page.getByTestId('import-media').click();
  await page.getByTestId('media-item').filter({ hasText: 'clip.mp4' }).getByTestId('add-to-timeline').click();
  const clipId = (await doc(page)).clips.find((c) => c.start === 90)!.id;
  await clickRulerAt(page, 100);
  await expect.poll(async () => (await clipVideo(page, clipId))?.width).toBe(1280);
  // (the project has its file already, named after its first video; Cmd+S writes it at once.)
  await expect(page.getByTestId('project-name')).toHaveText('phone');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath ?? '')).toMatch(/phone\.cutroom$/);
  const projectPath = (await app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath))!;
  await expect.poll(() => existsSync(projectPath)).toBe(true);

  copyFileSync(join(fixtures, 'bars-360p-3s.mp4'), clip); // a different video at the same path
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(3); // the tone (placed on import), the phone clip and clip.mp4
  await expect
    .poll(async () => {
      await clickRulerAt(page, 100);
      return (await clipVideo(page, clipId))?.width;
    })
    .toBe(640);
  await shot(page, 'r2-05-replaced-file');

  // ---- 3. Dialogs keep focus while the video plays ----
  await clickRulerAt(page, 0);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Pause');
  await page.keyboard.press('ControlOrMeta+,');
  await page.getByTestId('font-installed-input').click();
  await page.keyboard.type('Georgia', { delay: 80 });
  await expect(page.getByTestId('font-installed-input')).toHaveValue('Georgia');
  expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('font-installed-input');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Space');

  expect(errors.filter((e) => !/cutroom-media|Failed to load resource/.test(e))).toEqual([]);
});
