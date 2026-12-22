import { clickRulerAt, dismissToasts, expect, fixture, launch, stubDialogs, test, waitForVideo } from './helpers';

/**
 * Regression for the preview seek that never finished: a click and a few arrow
 * presses started seeks on top of each other, and Chromium's media element
 * could stay "seeking" for ever with nothing loading (smoke.spec's decoded-frame
 * check timed out). Seeks are now serialized per element: every burst must
 * land on its frame quickly (well before the 1.5 s safety kick could help).
 */
test('rapid seeks always land on the frame (no stuck seek)', async () => {
  const { app, page } = await launch('seek');
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await waitForVideo(page);
  await dismissToasts(page);
  const slow: string[] = [];
  for (let i = 0; i < 30; i++) {
    const f = 30 + ((i * 37) % 180);
    await clickRulerAt(page, f);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    const t0 = Date.now();
    let state = '';
    let landed = false;
    while (Date.now() - t0 < 5000) {
      state = await page.evaluate(() => {
        const v = document.querySelector('[data-testid=preview-stage] video') as HTMLVideoElement;
        return JSON.stringify({ ready: v.readyState, seeking: v.seeking, frame: Math.round(v.currentTime * 30 - 0.5) });
      });
      const o = JSON.parse(state);
      if (o.ready >= 2 && !o.seeking && o.frame === f) {
        landed = true;
        break;
      }
      await page.waitForTimeout(25);
    }
    const ms = Date.now() - t0;
    if (!landed || ms > 1200) slow.push(`frame ${f}: ${landed ? `${ms} ms` : `stuck ${state}`}`);
  }
  expect(slow).toEqual([]);
});
