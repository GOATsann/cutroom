import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { doc, expect, makeTalkProject, openSaved, run, stubDialogs, test } from './helpers';

/**
 * The Export dialog's Encoder row: Automatic or Best quality (slower), for SDR exports only. The
 * choice is exported with, kept with the project's export settings, and there again when the
 * dialog opens next.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** What kind of video stream a file holds. */
async function videoStream(file: string): Promise<string> {
  const r = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,profile,pix_fmt,color_space', '-of', 'csv=p=0', file], { timeout: 60_000 });
  return String(r.stdout).trim();
}

test('Encoder: Automatic by default, Best quality (slower) is exported with and kept with the project; an HDR export has no such row', async () => {
  test.setTimeout(400_000);
  const { path, clips } = await makeTalkProject('export-encoder');
  const { app, page, errors } = await openSaved('export-encoder', path, clips);
  const auto = page.getByTestId('export-encoder-auto');
  const best = page.getByTestId('export-encoder-quality');
  const hint = page.getByTestId('export-encoder-hint');

  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await expect(page.getByTestId('export-dialog')).toContainText('Encoder');
  await expect(auto).toHaveText('Automatic');
  await expect(best).toHaveText('Best quality (slower)');
  await expect(auto).toHaveAttribute('aria-checked', 'true');
  await expect(hint).toHaveText('Exports faster, with a slightly larger file.');

  // HDR has one encoder: the row goes, and comes back with SDR.
  await page.getByTestId('export-range-hdr').click();
  await expect(auto).toHaveCount(0);
  await page.getByTestId('export-range-sdr').click();
  await expect(auto).toBeVisible();

  // Automatic first: the file plays as before (H.264 High, BT.709), and nothing is kept for a default choice.
  const dir = test.info().outputPath('encoder');
  mkdirSync(dir, { recursive: true });
  const first = join(dir, 'auto.mp4');
  await stubDialogs(app, { save: first });
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 240_000 });
  expect(await videoStream(first)).toBe('h264,High,yuv420p,bt709');
  expect(((await doc(page)) as unknown as { kit?: { exportSettings?: { encoder?: string } } }).kit?.exportSettings?.encoder).toBeUndefined();

  // Best quality: picked, said, exported with, and kept.
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+e`);
  await best.click();
  await expect(best).toHaveAttribute('aria-checked', 'true');
  await expect(hint).toHaveText('Takes longer and writes the smallest file.');
  const second = join(dir, 'best.mp4');
  await stubDialogs(app, { save: second });
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 240_000 });
  expect(await videoStream(second)).toBe('h264,High,yuv420p,bt709');
  await expect.poll(async () => ((await doc(page)) as unknown as { kit?: { exportSettings?: { encoder?: string } } }).kit?.exportSettings?.encoder).toBe('quality');

  // The dialog opens with the kept choice.
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+e`);
  await expect(best).toHaveAttribute('aria-checked', 'true');
  expect(errors).toEqual([]);
});
