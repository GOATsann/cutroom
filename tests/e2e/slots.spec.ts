import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { dismissToasts, doc, expect, frame, makeTalkProject, openSaved, shot, stubDialogs, test, tmpDir, waitForVideo } from './helpers';

/**
 * Template slots in the app. Make a template from a finished video (its camera clips become slots),
 * start a project from it, fill the slots by hand (a drop on one, one file on a run of fast cuts, the
 * Replace sheet), see what is still missing in the bar and in Export, and press Make the video.
 */

type SlotDoc = {
  clips: { id: string; mediaId: string | null; trackId: string; start: number; in: number; out: number; length?: number; speed?: number; slot?: { fit: string; group?: string } }[];
  media: { id: string; name: string; fromTemplate?: boolean }[];
  kit?: { template?: string };
};
const sdoc = async (page: Page) => (await doc(page)) as unknown as SlotDoc;
const clip = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

async function projectMenu(page: Page, item: string) {
  await page.getByTestId('project-menu').click();
  await page.getByTestId(item).click();
}

test('make a template from a finished video, fill its slots by hand, and Make the video', async () => {
  test.setTimeout(300_000);
  // c1 (3 s), four fast cuts of 0.5 s, c2 after them (3 s), and a title over the cuts.
  const made = await makeTalkProject('slots', (run, ed) => {
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'deleteClip', clipId: 'a1' });
    run({ type: 'moveClip', clipId: 'c2', trackId: video, start: 150 });
    run({ type: 'trimClip', clipId: 'c2', edge: 'end', delta: -60 });
    for (let i = 0; i < 4; i += 1) run({ type: 'addClip', clip: { id: `b${i}`, trackId: video, mediaId: 'm1', start: 90 + i * 15, in: i * 30, out: i * 30 + 15 } });
    run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'card', trackId: 'tx', mediaId: null, text: 'It took a day', start: 90, in: 0, out: 60 } });
  });
  const mine = join(tmpDir, 'slots-mine');
  mkdirSync(mine, { recursive: true });
  copyFileSync(join('tests', 'fixtures', 'testsrc-720p-8s.mp4'), join(mine, 'my talk.mp4'));
  copyFileSync(join('tests', 'fixtures', 'bars-360p-3s.mp4'), join(mine, 'my build.mp4'));

  const { app, page, errors } = await openSaved('slots', made.path, made.clips, { chat: 'open' });
  await projectMenu(page, 'menu-make-template');
  await expect(page.getByTestId('toast').filter({ hasText: /with 3 slots for new clips/ })).toBeVisible({ timeout: 30_000 });
  await dismissToasts(page);
  await projectMenu(page, 'menu-templates');
  await page.getByTestId('template-new-project').first().click();
  await expect(page.getByTestId('templates-dialog')).toHaveCount(0, { timeout: 30_000 });
  await dismissToasts(page);

  // The example is there, marked empty; Media is empty, so there is nothing to make the video from yet.
  await expect(page.getByTestId('slots-count')).toHaveText('0 of 3 slots filled');
  await expect(page.getByTestId('slots-make')).toBeDisabled();
  await expect(page.locator('.clip.slot-empty')).toHaveCount(6);
  await expect(page.getByTestId('media-item')).toHaveCount(0);
  await expect(clip(page, 'c1')).toContainText('Slot 1');
  await shot(page, 'slots-1-empty');

  // Your files arrive in Media; the timeline does not change.
  await stubDialogs(app, { open: [join(mine, 'my talk.mp4'), join(mine, 'my build.mp4')], trustAnswer: 0 });
  await page.getByTestId('import-media').first().click();
  await expect(page.getByTestId('media-item')).toHaveCount(2, { timeout: 30_000 });
  expect((await sdoc(page)).clips).toHaveLength(7);
  await expect(page.getByTestId('slots-make')).toBeEnabled();
  await dismissToasts(page);
  const item = (name: string) => page.getByTestId('media-item').filter({ hasText: name });

  // One file dropped on the fast cuts: every cut gets its own part of it.
  await item('my build.mp4').dragTo(clip(page, 'b1'));
  await expect(page.getByTestId('slots-count')).toHaveText('1 of 3 slots filled');
  let d = await sdoc(page);
  const build = d.media.find((m) => m.name === 'my build.mp4')!.id;
  const cuts = ['b0', 'b1', 'b2', 'b3'].map((id) => d.clips.find((c) => c.id === id)!);
  expect(cuts.map((c) => [c.mediaId, c.start, c.out - c.in])).toEqual([[build, 90, 15], [build, 105, 15], [build, 120, 15], [build, 135, 15]]);
  expect(new Set(cuts.map((c) => c.in)).size).toBe(4);
  // One undo step for the whole run, and back.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('slots-count')).toHaveText('0 of 3 slots filled');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.getByTestId('slots-count')).toHaveText('1 of 3 slots filled');
  await shot(page, 'slots-2-cuts');

  // A slot whose length follows the speech: the rest of the video moves with the new clip (8 s in place of 3 s).
  await clip(page, 'c1').click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-slot-fit')).toHaveText('Make its length follow the speech');
  await shot(page, 'slots-3-menu');
  await page.getByTestId('clip-menu-slot-fit').click();
  await clip(page, 'c1').click({ button: 'right' });
  await page.getByTestId('clip-menu-replace').click();
  await expect(page.getByTestId('replace-slot')).toBeVisible();
  await shot(page, 'slots-4-replace');
  await page.getByTestId('replace-from-media').click();
  await page.getByTestId('replace-media').filter({ hasText: 'my talk.mp4' }).click();
  await expect(page.getByTestId('slots-count')).toHaveText('2 of 3 slots filled');
  d = await sdoc(page);
  expect(d.clips.find((c) => c.id === 'c1')).toMatchObject({ start: 0, in: 0, out: 240 });
  expect(['b0', 'c2', 'card'].map((id) => d.clips.find((c) => c.id === id)!.start)).toEqual([240, 300, 240]);
  await page.keyboard.press('Escape');

  // The bar goes to the slot that is left.
  await page.getByTestId('slots-next').click();
  await expect.poll(() => frame(page)).toBe(300);
  await expect(clip(page, 'c2')).toHaveClass(/sel/);
  await expect(page.getByTestId('clip-identity-name')).toHaveText('Slot 3');

  // Export says which slot still shows the example, and goes there.
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-empty-slots')).toContainText('Slot 3 still shows the example');
  await expect(page.getByTestId('export-start')).toHaveText('Export anyway');
  await shot(page, 'slots-5-export');
  await page.getByTestId('export-show-slot').click();
  await expect(page.getByTestId('export-empty-slots')).toHaveCount(0);

  // Make the video: the words go to Claude, and its guide has the steps.
  await page.getByTestId('slots-make').click();
  await expect
    .poll(() => app.evaluate(() => ((globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []).map((c) => String(c.options.systemPrompt)).at(-1) ?? ''), { timeout: 60_000 })
    .toContain('This project was made from a template and still has empty slots');
  await expect(page.getByTestId('chat-panel').getByText('Make the video', { exact: true }).first()).toBeVisible();

  // The last slot, filled by a drop: the bar goes away, and the clip plays the new file.
  await item('my build.mp4').dragTo(clip(page, 'c2'));
  await expect(page.getByTestId('slots-bar')).toHaveCount(0);
  await expect(page.locator('.clip.slot-empty')).toHaveCount(0);
  await waitForVideo(page);
  await shot(page, 'slots-6-full');
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-start')).toBeEnabled();
  await expect(page.getByTestId('export-empty-slots')).toHaveCount(0);
  expect(errors).toEqual([]);
});
