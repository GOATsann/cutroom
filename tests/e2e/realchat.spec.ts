import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dismissToasts, doc, expect, fixture, launch, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * A REAL chat run (calls the model with the setup this computer has). Skipped unless
 * the marker file tests/e2e/tmp/REAL_CHAT exists, so normal test runs never
 * call the API. Keep it tiny: one caption.
 */
const marker = join(tmpDir, 'REAL_CHAT');

test('real chat: Claude adds a caption through the Cutroom tools', async () => {
  test.skip(!existsSync(marker), 'Real model run: create tests/e2e/tmp/REAL_CHAT to run it.');
  test.setTimeout(300_000);
  const { app, page } = await launch('realchat', 'e2e', { chat: 'open', realModel: true });
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(page);
  // The chat column is open from the start.
  await expect(page.getByTestId('chat-panel')).toBeVisible();
  await page.getByTestId('chat-input').fill('Add a caption that says "Real test" at the start, 2 seconds long. Keep it short.');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-status')).toHaveText('Working');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle', { timeout: 240_000 });
  await shot(page, 'm2-10-real-chat');
  const errorsShown = await page.getByTestId('chat-error').allTextContents();
  const d = await doc(page);
  const cap = d.clips.find((c) => /real test/i.test(c.text ?? ''));
  const sessions = await page.evaluate(() => window.cutroom.chatSessions());
  console.log(JSON.stringify({ errorsShown, caption: cap ?? null, sessions: sessions.sessions.slice(0, 1), cards: await page.getByTestId('tool-label').allTextContents() }));
  expect(errorsShown).toEqual([]);
  expect(cap?.editedBy).toMatchObject({ kind: 'agent', name: 'Claude' });
});
