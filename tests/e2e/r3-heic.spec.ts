import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyAsAgent, doc, expect, launch, root, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * HEIC photos (src/main/heif.ts). An iPhone-style photo (a tiled grid, Display P3, stored
 * sideways with an irot that turns it upright) imports as an image, the preview draws its display
 * copy upright and in sRGB, and the export shows the same picture. A file that can't be converted
 * says so, naming it. The fixture's stored picture has an orange patch in its top-left and a green
 * block in its bottom-right, so upright (turned clockwise) the patch is top-right and the green
 * bottom-left.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const PHOTO = join(root, 'tests', 'fixtures', 'heic', 'grid-p3-o6.heic');
/** Display P3 (0.8, 0.4, 0.2) in sRGB, as ColorSync converts it. */
const PATCH = [219, 96, 31];
const near = (got: number[], want: number[], tol: number) => got.every((v, i) => Math.abs(v - want[i]) <= tol);

function exportedPixel(file: string, x: number, y: number): number[] {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,10),crop=1:1:${x}:${y},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { timeout: 60_000 });
  return [...r.stdout];
}

test('a HEIC photo imports, shows upright in sRGB in Media and the preview, and exports', async () => {
  test.setTimeout(300_000);
  const { app, page, errors } = await launch('r3-heic');
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'heic.mp4');
  await stubDialogs(app, { open: [PHOTO], save: out, trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  const item = page.getByTestId('media-item').filter({ hasText: 'grid-p3-o6.heic' });
  await expect(item).toContainText('Image', { timeout: 60_000 });

  // The project keeps the photo itself; its size is the photo's as shown (upright: 1500 x 2000).
  let d = await doc(page);
  const m = (d as unknown as { media: { id: string; path: string; kind: string; probe: { width: number; height: number } }[] }).media[0];
  expect(m.path).toBe(PHOTO);
  expect(m.kind).toBe('image');
  expect([m.probe.width, m.probe.height]).toEqual([1500, 2000]);
  // An empty timeline gets the new file straight away.
  expect(d.clips).toHaveLength(1);

  // A portrait project half the photo's size, so the photo fills it exactly.
  expect(await applyAsAgent(page, { type: 'setSettings', settings: { width: 750, height: 1000 } })).toBeNull();
  d = await doc(page);
  expect([d.settings.width, d.settings.height]).toEqual([750, 1000]);

  // The preview draws the display copy: full size, upright, the patch in sRGB at the top right.
  const img = page.locator('[data-testid=preview-stage] img[data-clip-id]');
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => (el.complete ? [el.naturalWidth, el.naturalHeight] : null)), { timeout: 30_000 }).toEqual([1500, 2000]);
  const seen = await img.evaluate((el: HTMLImageElement) => {
    const c = document.createElement('canvas');
    c.width = el.naturalWidth;
    c.height = el.naturalHeight;
    const g = c.getContext('2d')!;
    g.drawImage(el, 0, 0);
    const at = (x: number, y: number) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)];
    return { patch: at(1400, 60), green: at(20, 1980), topLeft: at(20, 20) };
  });
  expect(near(seen.patch, PATCH, 5), `preview patch ${seen.patch}`).toBe(true);
  expect(near(seen.green, [0, 255, 0], 8), `preview green ${seen.green}`).toBe(true);
  expect(seen.topLeft[0]).toBeLessThan(140);
  await shot(page, 'r3-heic-preview');

  // Export: the photo, upright, in the same colours.
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  expect(existsSync(out)).toBe(true);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out], { encoding: 'utf8', timeout: 30_000 });
  expect(probe.stdout.trim()).toBe('750,1000');
  const patch = exportedPixel(out, 700, 50);
  const green = exportedPixel(out, 12, 988);
  expect(near(patch, PATCH, 12), `exported patch ${patch}`).toBe(true);
  expect(near(green, [0, 255, 0], 30), `exported green ${green}`).toBe(true);
  await page.getByTestId('export-close').click();

  // A HEIC file that can't be converted: a plain message naming it, and nothing added.
  const broken = join(tmpDir, 'broken-photo.heic');
  writeFileSync(broken, 'this is not a photo');
  await stubDialogs(app, { open: [broken] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Could not import broken-photo.heic' })).toContainText("isn't a HEIC or HEIF photo Cutroom can read");
  expect((await doc(page)).clips).toHaveLength(1);

  expect(errors).toEqual([]);
});
