import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { dismissToasts, doc, expect, fixture, launch, openPanel, openProjectViaMenu, seekTo, setSize, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * A reported bug: a comment over a range that crosses clips keeps the whole range. Drag a
 * range across three clips, comment: the composer names both end clips and the full time, the band
 * spans all three; trim the last clip shorter and the comment's end follows it. The comment's text
 * box grows with its text up to four lines, then scrolls, and never moves off the ruler.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ZOOM = 4; // px per frame (the default)

async function makeProject(dir: string): Promise<string> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(fixture, video);
  const ed = new Editor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 80 } });
  run({ type: 'addClip', clip: { id: 'c2', trackId: v.id, mediaId: 'm1', start: 80, in: 80, out: 160 } });
  run({ type: 'addClip', clip: { id: 'c3', trackId: v.id, mediaId: 'm1', start: 160, in: 160, out: 240 } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

async function rulerAt(page: Page, f: number) {
  const box = (await page.getByTestId('ruler').boundingBox())!;
  return { x: box.x + f * ZOOM + 1, y: box.y + box.height / 2 };
}

/** The text box's height in lines, and whether it scrolls inside. */
async function boxLines(page: Page, testId: string) {
  return page.getByTestId(testId).evaluate((el) => {
    const t = el as HTMLTextAreaElement;
    const cs = getComputedStyle(t);
    const extra = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    return { lines: Math.round((t.getBoundingClientRect().height - extra) / parseFloat(cs.lineHeight)), scrolls: t.scrollHeight > t.clientHeight + 1 && cs.overflowY === 'auto' };
  });
}

test('a range comment across three clips spans all three; trimming the last clip carries its end; the text box grows to four lines', async () => {
  const projectPath = await makeProject(join(tmpDir, 'r3-range-comments-project'));
  const { app, page, errors } = await launch('r3-range-comments', 'e2e', { chat: 'closed' });
  await setSize(app, page, 1440, 900);
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(3);
  await dismissToasts(page);

  // Drag a range on the ruler from 0:20 (on c1) to 7:10 (frame 220, on c3), then Comment.
  const a = await rulerAt(page, 20);
  const b = await rulerAt(page, 220);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, a.y, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
  await seekTo(page, 100);
  await page.getByTestId('timeline-comment').click();
  const composer = page.getByTestId('comment-composer');
  await expect(composer).toHaveAttribute('data-mode', 'range');
  // The full time range and both end clips; no "stops at the end of this clip".
  await expect(page.getByTestId('composer-time')).toHaveText('00:00:00:20 → 00:00:07:10');
  await expect(page.getByTestId('composer-span')).toHaveText('talk.mp4 00:00:00:20 → talk.mp4 00:00:07:10');
  await expect(composer).not.toContainText('stops at the end');

  // The text box: one line empty; six lines typed: four lines tall and it scrolls; the composer's
  // edge on the ruler's side stays put; deleting the text shrinks it back to one line.
  const input = page.getByTestId('composer-input');
  await expect(input).toBeFocused();
  expect((await boxLines(page, 'composer-input')).lines).toBe(1);
  const edge = async () => {
    const r = (await composer.boundingBox())!;
    return (await composer.evaluate((el) => el.classList.contains('below'))) ? Math.round(r.y) : Math.round(r.y + r.height);
  };
  const before = await edge();
  for (let i = 1; i <= 6; i += 1) {
    await page.keyboard.type(`Line ${i} of the note`);
    if (i < 6) await page.keyboard.press('Shift+Enter');
  }
  expect(await boxLines(page, 'composer-input')).toEqual({ lines: 4, scrolls: true });
  expect(await edge()).toBe(before);
  await shot(page, 'r3-range-01-composer-four-lines');
  await input.fill('');
  expect(await boxLines(page, 'composer-input')).toEqual({ lines: 1, scrolls: false });
  expect(await edge()).toBe(before);
  await input.fill('This whole section drags.');
  await page.getByTestId('composer-submit').click();
  await expect(composer).toHaveCount(0);

  // Saved with both ends: c1's frame 20 and c3's frame 219 (exclusive 220).
  let d = await doc(page);
  expect(d.comments.at(-1)).toMatchObject({ clipId: 'c1', at: 20, endClipId: 'c3', end: 220, text: 'This whole section drags.' });

  // The band under the pin spans all three clips: from frame 20 to frame 220.
  const bar = page.getByTestId('comment-range-bar');
  await expect(bar).toHaveCount(1);
  const c1 = (await clipEl(page, 'c1').boundingBox())!;
  const c3 = (await clipEl(page, 'c3').boundingBox())!;
  const band = (await bar.boundingBox())!;
  expect(Math.abs(band.x - (c1.x + 20 * ZOOM))).toBeLessThanOrEqual(4);
  expect(Math.abs(band.x + band.width - (c3.x + 60 * ZOOM))).toBeLessThanOrEqual(4);
  await openPanel(page, 'comments');
  await expect(page.getByTestId('comment-card-time').last()).toHaveText('00:00:00:20 → 00:00:07:10');
  await shot(page, 'r3-range-02-band-across-three');

  // Trim c3's end 40 frames shorter (past the comment's end): the end follows the clip's new end.
  await clipEl(page, 'c3').click();
  const grip = (await clipEl(page, 'c3').getByTestId('trim-end').boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 - 20 * ZOOM, grip.y + grip.height / 2, { steps: 4 });
  await page.mouse.move(grip.x + grip.width / 2 - 40 * ZOOM, grip.y + grip.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'c3')!.out).toBeLessThan(220);
  d = await doc(page);
  const c3Clip = d.clips.find((c) => c.id === 'c3')!;
  expect(d.comments.at(-1)).toMatchObject({ clipId: 'c1', at: 20, endClipId: 'c3', end: c3Clip.out });
  const c3After = (await clipEl(page, 'c3').boundingBox())!;
  await expect
    .poll(async () => {
      const r = (await bar.boundingBox())!;
      return Math.abs(r.x + r.width - (c3After.x + c3After.width));
    })
    .toBeLessThanOrEqual(4);
  await shot(page, 'r3-range-03-end-follows-trim');

  // The pin's card shows the whole range and both clips.
  await page.getByTestId('comment-marker').last().click();
  await expect(page.getByTestId('comment-popover-span')).toHaveText('talk.mp4 → talk.mp4');
  await page.keyboard.press('Escape');
  expect(errors, 'range comments across clips: console errors').toEqual([]);
});
