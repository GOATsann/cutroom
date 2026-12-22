import { type Page } from '@playwright/test';
import { applyAsAgent, clickRulerAt, deselectAll, doc, expect, fixture, launch, openTool, shot, stubDialogs, test, version, waitForVideo } from './helpers';

const clipLoc = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const activeClip = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('data-clip-id') ?? null);
const activeTestId = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);

test('inactive test window, one timeline tab stop, focus after delete, pointer blur, Escape, ellipsis', async () => {
  const { app, page, errors } = await launch('r3');

  // ---- Test windows open without taking keyboard focus from other apps ----
  // The window is shown on ready-to-show, which can come a moment after the page is usable: wait for it.
  const win = () =>
    app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((w) => w.isVisible())!;
      return { visible: w.isVisible(), focused: w.isFocused() };
    });
  await expect.poll(async () => (await win()).visible).toBe(true);
  expect(await win()).toEqual({ visible: true, focused: false });

  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  const captions = (await doc(page)).tracks.find((t) => t.kind === 'captions')!.id;
  for (const [id, start] of [
    ['cap1', 0],
    ['cap2', 40],
    ['cap3', 80],
  ] as const) {
    expect(
      await applyAsAgent(page, { type: 'addClip', clip: { id, trackId: captions, mediaId: null, text: `Caption ${id}`, start, in: 0, out: 30 } }),
    ).toBeNull();
  }

  // ---- The timeline is one Tab stop; arrows move inside it ----
  await page.keyboard.press('Escape'); // nothing selected: the tab stop is the first clip of the top track
  await expect(page.locator('[data-testid=clip][tabindex="0"]')).toHaveCount(1);
  await page.getByTestId('import-media').focus();
  let reached: string | null = null;
  for (let i = 0; i < 40 && !reached; i++) {
    await page.keyboard.press('Tab');
    reached = await activeClip(page);
  }
  expect(reached).toBe('cap1');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => activeClip(page)).toBe('cap2');
  await expect(page.locator('[data-testid=clip][tabindex="0"]')).toHaveCount(1);
  await expect(clipLoc(page, 'cap2')).toHaveAttribute('tabindex', '0');
  await page.keyboard.press('Tab');
  expect(await activeClip(page)).toBeNull(); // one Tab leaves the timeline

  // ---- After a keyboard delete, focus goes to the next clip, or the previous one ----
  await clipLoc(page, 'cap2').focus();
  await page.keyboard.press('Delete');
  await expect(clipLoc(page, 'cap2')).toHaveCount(0);
  await expect.poll(() => activeClip(page)).toBe('cap3');
  await expect(clipLoc(page, 'cap3')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Delete');
  await expect(clipLoc(page, 'cap3')).toHaveCount(0);
  await expect.poll(() => activeClip(page)).toBe('cap1');
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clipLoc(page, 'cap2')).toHaveCount(1);
  await expect(clipLoc(page, 'cap3')).toHaveCount(1);

  // ---- A button clicked with the mouse lets go of focus: Space then plays, it does not split again ----
  await clickRulerAt(page, 120);
  // Nothing selected, so Split cuts every clip under the playhead (with a selection, only the selection).
  await deselectAll(page);
  const before = (await doc(page)).clips.length;
  // Split all is in the clip bar when nothing is selected.
  await page.getByTestId('add-splitAll').click();
  await expect.poll(async () => (await doc(page)).clips.length).toBe(before + 1);
  expect(await activeTestId(page)).not.toBe('add-splitAll');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Pause');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Play');
  expect((await doc(page)).clips.length).toBe(before + 1);

  // ---- Escape in the caption box throws away what was typed ----
  await clipLoc(page, 'cap1').click({ position: { x: 10, y: 10 } });
  await openTool(page, 'editText');
  const input = page.getByTestId('text-clip-input');
  const v0 = await version(page);
  await input.fill('typed by mistake');
  await input.press('Escape');
  await expect(input).toHaveValue('Caption cap1');
  await clipLoc(page, 'cap3').click({ position: { x: 10, y: 10 } }); // selecting another clip saves nothing either
  await clipLoc(page, 'cap1').click({ position: { x: 10, y: 10 } });
  expect((await doc(page)).clips.find((c) => c.id === 'cap1')?.text).toBe('Caption cap1');
  expect(await version(page)).toBe(v0);
  await expect(clipLoc(page, 'cap1')).toHaveAttribute('aria-selected', 'true'); // Escape here does not drop the selection

  // ---- A caption cut at three lines ends with an ellipsis ----
  const long = 'This caption keeps going far longer than any caption should, so the preview has to cut it off somewhere. '.repeat(4).trim();
  expect(await applyAsAgent(page, { type: 'setClipText', clipId: 'cap1', text: long })).toBeNull();
  await clickRulerAt(page, 10);
  const cap = page.locator('[data-testid=preview-stage] .preview-text[data-clip-id="cap1"]');
  await expect(cap).toBeVisible();
  // Drawn by the text renderer: three lines, the last one cut with an ellipsis.
  await expect(cap).toHaveAttribute('data-lines', '3');
  await expect(cap).toHaveAttribute('data-truncated', 'true');
  await shot(page, 'r3-01-caption-ellipsis');

  expect(errors).toEqual([]);
});
