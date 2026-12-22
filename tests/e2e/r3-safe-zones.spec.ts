import { type Page } from '@playwright/test';
import { doc, expect, makeTalkProject, openSaved, seekTo, shot, test } from './helpers';

/**
 * Safe zones: a 9:16 project (Made for never set: all three, one video goes everywhere). The
 * preview's View menu turns the Safe zones overlay on and off (shaded, labelled boxes over the frame); a
 * title in the bottom zone shows "Covered by every app's caption area" in the clip bar, and one in the
 * middle shows nothing. Made for in Project settings changes the words (TikTok off) and None turns it all off.
 */

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

async function viewItem(page: Page) {
  await page.getByTestId('preview-view').click();
  const item = page.getByTestId('view-safe-zones');
  await expect(item).toBeVisible();
  return item;
}

test('the View menu toggles the safe-zone overlay; a title in the caption area says so in the clip bar', async () => {
  const { path, clips } = await makeTalkProject('r3-safe-zones', (run) => {
    run({ type: 'setSettings', settings: { width: 1080, height: 1920 } });
    run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'low', trackId: 'tx', mediaId: null, text: 'Follow for part 2', start: 0, in: 0, out: 90, transform: { x: 0, y: 700, scale: 1, rotation: 0 } } });
    run({ type: 'addClip', clip: { id: 'mid', trackId: 'tx', mediaId: null, text: 'Hi', start: 90, in: 0, out: 60 } });
  });
  const { page, errors } = await openSaved('r3-safe-zones', path, clips);
  await seekTo(page, 10);

  // Off by default. The View menu turns it on: shaded boxes with their names, over the frame.
  await expect(page.getByTestId('safe-zones')).toHaveCount(0);
  let item = await viewItem(page);
  await expect(item).toHaveAttribute('aria-checked', 'false');
  await expect(item).toContainText('Safe zones (Instagram Reels, TikTok and YouTube Shorts)');
  await item.click();
  const overlay = page.getByTestId('safe-zones');
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText('Caption and username');
  await expect(overlay).toContainText('Buttons');
  await expect(overlay).toContainText('Top bar');
  await expect(page.getByTestId('preview-view')).toHaveAttribute('aria-pressed', 'true');
  // The overlay is the frame's size: the bottom zone is its lowest 35%.
  const frame = (await page.getByTestId('preview-stage').boundingBox())!;
  const bottom = (await overlay.locator('[data-area=bottom]').boundingBox())!;
  expect(Math.abs(bottom.y + bottom.height - (frame.y + frame.height))).toBeLessThan(2);
  expect(Math.abs(bottom.height - frame.height * 0.35)).toBeLessThan(2);
  await shot(page, 'r3-safe-zones-overlay');

  // The title in the bottom zone: the clip bar says what covers it. The one in the middle: nothing.
  await clipEl(page, 'low').click();
  await expect(page.getByTestId('safe-zone-note')).toHaveText("Covered by every app's caption area");
  await shot(page, 'r3-safe-zones-note');
  await clipEl(page, 'mid').click();
  await expect(page.getByTestId('clip-identity-name')).toContainText('Hi');
  await expect(page.getByTestId('safe-zone-note')).toHaveCount(0);

  // Made for: all three are on by default; TikTok off changes the words; None turns the check and the overlay off.
  await page.getByTestId('format-chip').click();
  for (const p of ['instagram', 'tiktok', 'youtube']) await expect(page.getByTestId(`made-for-${p}`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('made-for-hint')).toContainText('All three are on by default');
  await page.getByTestId('made-for-tiktok').click();
  await expect.poll(async () => (await doc(page)).settings.madeFor).toEqual(['instagram', 'youtube']);
  await page.keyboard.press('Escape');
  await clipEl(page, 'low').click();
  await expect(page.getByTestId('safe-zone-note')).toHaveText("Covered by Instagram's and YouTube's caption area");
  await page.getByTestId('format-chip').click();
  await page.getByTestId('made-for-none').click();
  await expect.poll(async () => (await doc(page)).settings.madeFor).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('safe-zone-note')).toHaveCount(0);
  await expect(page.getByTestId('safe-zones')).toHaveCount(0);
  item = await viewItem(page);
  await expect(item).toBeDisabled();
  await page.keyboard.press('Escape');

  // Back to Instagram: the overlay comes back as it was left (on), and the menu turns it off.
  await page.getByTestId('format-chip').click();
  await page.getByTestId('made-for-instagram').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('safe-zones')).toBeVisible();
  item = await viewItem(page);
  await expect(item).toHaveAttribute('aria-checked', 'true');
  await expect(item).toContainText('Safe zones (Instagram Reels)');
  await item.click();
  await expect(page.getByTestId('safe-zones')).toHaveCount(0);
  expect(errors).toEqual([]);
});
