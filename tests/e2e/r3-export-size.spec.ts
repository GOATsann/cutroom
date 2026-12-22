import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { doc, expect, makeTalkProject, openSaved, shot, stubDialogs, test } from './helpers';

/**
 * The Export dialog's Aspect ratio and Resolution (as Instagram Edits names them), the final
 * pixel size under them, the check when Export is pressed with a resolution sharper than the footage
 * ("720p is the best fit for this video"), and the project frame rate's confirm.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

function frameOf(file: string): { width: number; height: number } {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file], { encoding: 'utf8', timeout: 30_000 });
  if (probe.status !== 0) throw new Error(String(probe.stderr));
  return (JSON.parse(probe.stdout) as { streams: { width: number; height: number }[] }).streams[0];
}

test('aspect ratio and resolution: 9:16 at 4K exports 2160×3840 after the upscale check; Enter exports the best fit', async () => {
  test.setTimeout(600_000);
  // A 1280×720 project of 1280×720 footage (720p): 4K would only scale it up.
  const { path, clips } = await makeTalkProject('r3-export-size');
  const { app, page, errors } = await openSaved('r3-export-size', path, clips);
  await page.keyboard.press(`${mod}+e`);
  const dialog = page.getByTestId('export-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[role=radiogroup][aria-label="Aspect ratio"] [role=radio]')).toHaveText(['Project', '9:16', '3:4', '4:5', '1:1', '16:9']);
  await expect(dialog.locator('[role=radiogroup][aria-label="Resolution"] [role=radio]')).toHaveText(['720p (project)', 'HD', '2K', '4K']);
  await expect(page.getByTestId('export-ratio-project')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('export-resolution-project')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('export-size-hint')).toHaveText('1280×720');
  await page.getByTestId('export-ratio-9:16').click();
  await expect(page.getByTestId('export-size-hint')).toHaveText('720×1280. The project is fitted inside, with black bars.');
  await page.getByTestId('export-resolution-2160p').click();
  await expect(page.getByTestId('export-size-hint')).toHaveText('2160×3840. The project is fitted inside, with black bars.');
  await page.getByTestId('export-ratio-3:4').click();
  await expect(page.getByTestId('export-size-hint')).toHaveText('2160×2880. The project is fitted inside, with black bars.');
  await page.getByTestId('export-ratio-9:16').click();
  await shot(page, 'r3-export-size-4k');

  // Export: asked first. Escape goes back to the dialog without exporting.
  const outDir = test.info().outputPath('size');
  mkdirSync(outDir, { recursive: true });
  const at4k = join(outDir, 'at-4k.mp4');
  await stubDialogs(app, { save: at4k });
  await page.getByTestId('export-start').click();
  const ask = page.getByTestId('export-upscale');
  await expect(ask).toBeVisible();
  await expect(ask.locator('.dialog-title')).toHaveText('720p is the best fit for this video');
  await expect(ask).toContainText("Since your footage is 720p, exporting at a higher resolution won't add extra detail.");
  await expect(page.getByTestId('export-upscale-fit')).toHaveText('Export in 720p');
  await expect(page.getByTestId('export-upscale-anyway')).toHaveText('Export in 4K anyway');
  await expect(page.getByTestId('export-upscale-fit')).toBeFocused();
  // Stacked: the best fit above the other.
  const fitBox = (await page.getByTestId('export-upscale-fit').boundingBox())!;
  const anywayBox = (await page.getByTestId('export-upscale-anyway').boundingBox())!;
  expect(anywayBox.y).toBeGreaterThan(fitBox.y + fitBox.height - 1);
  await shot(page, 'r3-export-size-upscale-check');
  await page.keyboard.press('Escape');
  await expect(ask).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('export-status')).toHaveCount(0);

  // "Export in 4K anyway": a 2160×3840 file.
  await page.getByTestId('export-start').click();
  await page.getByTestId('export-upscale-anyway').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 300_000 });
  expect(existsSync(at4k)).toBe(true);
  expect(frameOf(at4k)).toMatchObject({ width: 2160, height: 3840 });
  // The project keeps the choices it exported with.
  await expect.poll(async () => ((await doc(page)) as unknown as { kit?: { exportSettings?: object } }).kit?.exportSettings).toMatchObject({ ratio: '9:16', resolution: '2160p' });

  // Enter picks the best fit: 9:16 at the project's 720p.
  const fitted = join(outDir, 'fitted.mp4');
  await stubDialogs(app, { save: fitted });
  await page.getByTestId('export-ratio-9:16').click();
  await page.getByTestId('export-resolution-2160p').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-upscale-fit')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 300_000 });
  expect(frameOf(fitted)).toMatchObject({ width: 720, height: 1280 });
  await expect(page.getByTestId('export-resolution-project')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('export-close').click();
  expect(errors).toEqual([]);
});

test('project frame rate: with clips it asks first ("Change frame rate?"); Cancel keeps the rate', async () => {
  const { path, clips } = await makeTalkProject('r3-rate-confirm');
  const { page, errors } = await openSaved('r3-rate-confirm', path, clips);
  await page.getByTestId('format-chip').click();
  await page.getByTestId('project-fps-60').click();
  const ask = page.getByTestId('project-fps-confirm');
  await expect(ask.locator('.dialog-title')).toHaveText('Change frame rate?');
  await expect(ask).toContainText('Changing the frame rate may affect the timing of elements in your project.');
  await expect(page.getByTestId('project-fps-change')).toHaveClass(/\bdanger\b/);
  await shot(page, 'r3-rate-confirm');
  await page.getByTestId('project-fps-cancel').click();
  await expect(ask).toHaveCount(0);
  // The popover stays open, and the rate is unchanged.
  await expect(page.getByTestId('project-settings')).toBeVisible();
  expect((await doc(page)).settings.fps).toBe(30);
  // Escape closes only the confirm.
  await page.getByTestId('project-fps-60').click();
  await page.keyboard.press('Escape');
  await expect(ask).toHaveCount(0);
  await expect(page.getByTestId('project-settings')).toBeVisible();
  await page.getByTestId('project-fps-60').click();
  await page.getByTestId('project-fps-change').click();
  await expect.poll(async () => (await doc(page)).settings.fps).toBe(60);
  await expect(page.getByTestId('project-fps-60')).toHaveAttribute('aria-checked', 'true');
  expect(errors).toEqual([]);
});
