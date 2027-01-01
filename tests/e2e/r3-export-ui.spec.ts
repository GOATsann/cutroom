import { mkdirSync } from 'node:fs';
import { dismissToasts, expect, makeTalkProject, openSaved, setSize, shot, stubDialogs, test } from './helpers';

/**
 * The Export dialog redesign: it fits the window (the body scrolls, the footer with Cancel and Export
 * is pinned), settings left and a Timelines panel right ("8 of 8 selected", All, None, each row's
 * length), the Export button says what it makes, and while several export the footer says how far
 * ("2 of 8 · A1 Fast hook · 40%") and each row says its file's state.
 */

const NAMES = ['Main', 'A1 Fast hook', 'A2 Beat edit and the song ending on the drop', 'A3 Slow open', 'B1 Question hook', 'B2 Cold open', 'B3 Caption first', 'C1 Loop'];
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test('8 timelines in a 1280×800 window: the footer Export button shows and works without scrolling; rows show each file', async () => {
  test.setTimeout(900_000);
  const { path, clips } = await makeTalkProject('r3-export-ui', (run) => {
    // 80 s timelines (c2 and a1 at 0.1x; every clip starts in view), so the batch is still running when it is cancelled.
    for (const id of ['c2', 'a1']) run({ type: 'setClipSpeed', clipId: id, speed: 0.1, ripple: true });
    NAMES.slice(1).forEach((name, i) => run({ type: 'addTimeline', timeline: { id: `tl_${i + 1}`, name }, from: 'main' }));
  });
  const { app, page, errors } = await openSaved('r3-export-ui', path, clips);
  const dialog = page.getByTestId('export-dialog');
  const rows = page.getByTestId('export-timeline');
  const start = page.getByTestId('export-start');

  // 1440×900: settings left, Timelines right; Select all.
  await page.keyboard.press(`${mod}+e`);
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('export-timeline-name')).toHaveText(NAMES);
  await expect(page.getByTestId('export-timeline-state')).toHaveText(Array(8).fill('1:20'));
  await expect(start).toHaveText('Export video…');
  await page.getByTestId('export-select-all').click();
  await expect(page.getByTestId('export-timelines-count')).toHaveText('8 of 8 selected');
  await expect(start).toHaveText('Export 8 videos…');
  const panel = (await page.getByTestId('export-timelines').boundingBox())!;
  const settings = (await page.getByTestId('export-options').boundingBox())!;
  expect(panel.x).toBeGreaterThan(settings.x + settings.width);
  await shot(page, 'r3-export-1440-idle');

  // 1280×800: the dialog fits the window, its body needs no scrolling, and the footer's Export
  // button is on screen and is what a click at its centre hits.
  await setSize(app, page, 1280, 800);
  const fits = async (button: 'export-start' | 'export-cancel') => {
    const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    const b = (await page.getByTestId(button).boundingBox())!;
    const d = (await dialog.boundingBox())!;
    expect(d.y).toBeGreaterThanOrEqual(0);
    expect(d.y + d.height).toBeLessThanOrEqual(vp.h);
    expect(b.y + b.height).toBeLessThanOrEqual(d.y + d.height);
    expect(await page.evaluate(([x, y, id]) => Boolean(document.elementFromPoint(x as number, y as number)?.closest(`[data-testid=${id}]`)), [b.x + b.width / 2, b.y + b.height / 2, button])).toBe(true);
    expect(await dialog.locator('.dialog-body').evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  };
  await fits('export-start');
  await shot(page, 'r3-export-1280-idle');

  // Export all 8 into a folder: the settings lock, the footer says how far, the rows say each file.
  const outDir = test.info().outputPath('export-8');
  mkdirSync(outDir, { recursive: true });
  await stubDialogs(app, { open: [outDir] });
  await dismissToasts(page);
  await start.click();
  await expect(page.getByTestId('export-batch')).toContainText(/^1 of 8 · Main · /, { timeout: 60_000 });
  await expect(page.getByTestId('export-ratio-9:16')).toBeDisabled();
  await expect(rows.first().locator('input')).toBeDisabled();
  await expect(page.getByTestId('export-cancel')).toBeVisible();
  await expect(page.locator('[data-testid=export-timeline][data-state=waiting]')).toHaveCount(7);
  // The second file: the first row is done, the second exporting, the rest waiting.
  await expect(page.getByTestId('export-batch')).toContainText(/^2 of 8 · A1 Fast hook · /, { timeout: 240_000 });
  await expect(rows.nth(0)).toHaveAttribute('data-state', 'done');
  await expect(rows.nth(0).getByTestId('export-timeline-state')).toHaveText('Done');
  await expect(rows.nth(1)).toHaveAttribute('data-state', 'exporting');
  await expect(page.getByTestId('export-batch')).toContainText(/ · \d+%$/, { timeout: 60_000 });
  await fits('export-cancel');
  await shot(page, 'r3-export-1280-exporting');
  await setSize(app, page, 1440, 900);
  await shot(page, 'r3-export-1440-exporting');

  // Cancel export: that file is canceled, the rest say they were not exported; done stays done.
  await page.getByTestId('export-cancel').click();
  await expect(page.getByTestId('export-batch')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.locator('[data-testid=export-timeline][data-state=canceled]')).toHaveCount(1);
  await expect(page.locator('[data-testid=export-timeline][data-state=waiting], [data-testid=export-timeline][data-state=exporting]')).toHaveCount(0);
  await expect(page.locator('[data-testid=export-timeline][data-state=stopped]').first().getByTestId('export-timeline-state')).toHaveText('Not exported');
  await expect(rows.nth(0)).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('toast').filter({ hasText: /The export stopped after \d of 8 timelines\./ })).toBeVisible();
  await expect(start).toBeEnabled();
  // Not a success, but the files that are done can be found.
  await expect(page.getByTestId('export-success')).toHaveCount(0);
  await expect(page.getByTestId('export-ended')).toHaveText(/^\d of 8 videos exported$/);
  await expect(page.getByTestId('export-reveal')).toBeVisible();
  await shot(page, 'r3-export-1440-stopped');
  // Opened again: the rows show lengths again.
  await page.getByTestId('export-close').click();
  await page.keyboard.press(`${mod}+e`);
  await expect(page.locator('[data-testid=export-timeline][data-state=idle]')).toHaveCount(8);
  await page.getByTestId('export-close').click();
  expect(errors).toEqual([]);
});

test('footage to prepare has its own percentage, in the dialog and on the Export button', async () => {
  const { path, clips } = await makeTalkProject('r3-export-preparing', () => undefined);
  const { app, page, errors } = await openSaved('r3-export-preparing', path, clips);
  // What the main process says while an export runs (a real conversion needs a Mac and HDR footage).
  const say = (p: object) => app.evaluate(({ BrowserWindow }, m) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.webContents.send('export:progress', m), { id: 1, ...p });
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  const status = page.getByTestId('export-status');
  const bar = status.getByRole('progressbar');

  await say({ state: 'preparing', what: 'hdr', done: 60, total: 240 });
  await expect(status).toContainText('Converting HDR clips 25%');
  await expect(bar).toHaveAttribute('aria-valuenow', '25');
  await shot(page, 'r3-export-preparing');
  await say({ state: 'preparing', what: 'reversed', done: 120, total: 240 });
  await expect(status).toContainText('Preparing reversed clips 50%');
  await expect(page.getByTestId('open-export')).toHaveText('Preparing 50%');
  await expect(page.getByTestId('open-export')).toHaveAttribute('data-percent', '50');
  await say({ state: 'rendering', done: 90, total: 900, prepared: true });
  await expect(status).toContainText('Exporting 10%');
  await say({ state: 'canceled', message: 'Export canceled.' });
  expect(errors).toEqual([]);
  await app.close();
});
