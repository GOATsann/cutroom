import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { addTextClip, applyAsAgent, clickRulerAt, deselectAll, dismissToasts, doc, dragBy, expect, fixture, frame, launch, openPanel, openProjectViaMenu, prompts, shot, stubDialogs, test, trackAction, version, waitForVideo } from './helpers';

/** The element drawn on top at the centre of the caption must be the caption itself. */
async function captionIsOnTop(page: Page, text: string): Promise<boolean> {
  return page.evaluate((t) => {
    const el = Array.from(document.querySelectorAll('.preview-text')).find((e) => e.textContent === t) as HTMLElement | undefined;
    if (!el || el.style.display === 'none') return false;
    const r = el.getBoundingClientRect();
    // The topmost drawn thing there (the on-screen editing layer is not drawn content).
    const top = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).find((e) => !e.closest('.stage-editor'));
    return top === el || Boolean(top && el.contains(top));
  }, text);
}

test('edit, comment, delete, save and reopen', async () => {
  expect(existsSync(fixture)).toBe(true);
  const { app, page, errors } = await launch('smoke');

  // 0. A new project has Captions, Video and Audio tracks; tracks can be added
  //    with the type picker, renamed, reordered and deleted (defaults included).
  const trackNames = page.getByTestId('track-name');
  await expect(trackNames).toHaveText(['Captions', 'Video', 'Audio']);
  await page.getByTestId('add-track').click();
  await expect(page.getByTestId('add-track-video')).toBeVisible();
  await expect(page.getByTestId('add-track-captions')).toBeVisible();
  await page.getByTestId('add-track-audio').click();
  // Names follow the codes, counted from the bottom: the new lowest audio track is "Audio" (A1).
  await expect(trackNames).toHaveText(['Captions', 'Video', 'Audio 2', 'Audio']);
  await page.getByTestId('add-track').click();
  await shot(page, '00-default-tracks-and-picker');
  await page.getByTestId('add-track-captions').click();
  await expect(trackNames).toHaveText(['Captions 2', 'Captions', 'Video', 'Audio 2', 'Audio']);
  await trackNames.first().dblclick();
  await page.getByTestId('track-name-input').fill('Subtitles');
  await page.getByTestId('track-name-input').press('Enter');
  await expect(trackNames).toHaveText(['Subtitles', 'Captions', 'Video', 'Audio 2', 'Audio']);
  // Swapping the two audio tracks swaps their numbers too, so names still match the codes.
  const lowest = (await doc(page)).tracks[4].id;
  await trackAction(page, 4, 'track-up');
  await expect(trackNames).toHaveText(['Subtitles', 'Captions', 'Video', 'Audio 2', 'Audio']);
  expect((await doc(page)).tracks[3].id).toBe(lowest);
  await trackAction(page, 3, 'track-delete');
  await trackAction(page, 1, 'track-delete');
  await trackAction(page, 2, 'track-delete');
  await expect(trackNames).toHaveText(['Subtitles', 'Video']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(trackNames).toHaveText(['Subtitles', 'Video', 'Audio']);
  expect((await doc(page)).tracks.map((t) => t.kind)).toEqual(['captions', 'video', 'audio']);

  // 1. Import the test video through the (stubbed) file dialog.
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(1);
  await expect(page.getByTestId('media-item')).toContainText('testsrc-720p-8s.mp4');
  await expect(page.getByTestId('media-item')).toContainText('1280×720');
  await expect(page.getByTestId('format-chip')).toHaveText('16:9 · 1280×720 · 30 fps');

  // 2. Importing into an empty timeline puts it on the first video track at 0 (one undo step).
  await expect(page.getByTestId('clip')).toHaveCount(1);
  let d = await doc(page);
  expect(d.clips[0].trackId).toBe(d.tracks[1].id);
  expect(d.clips[0]).toMatchObject({ start: 0, in: 0, out: 240 });
  await waitForVideo(page);
  await shot(page, '01-imported');

  // 3. Frame-accurate scrubbing.
  await clickRulerAt(page, 90);
  await expect(page.getByTestId('timecode')).toContainText('00:00:03:00');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  expect(await frame(page)).toBe(92);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  expect(await frame(page)).toBe(90);
  // Wait for the decoded frame itself (not a fixed time): under load the seek can land a little later.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const v = document.querySelector('[data-testid=preview-stage] video') as HTMLVideoElement;
        return v.readyState >= 2 && !v.seeking ? Math.round(v.currentTime * 30 - 0.5) : -1;
      }),
    )
    .toBe(90);

  // 4. Split at the playhead with S.
  await page.getByTestId('clip').first().click({ position: { x: 20, y: 30 } });
  await clickRulerAt(page, 90);
  await page.keyboard.press('s');
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await page.waitForTimeout(200);
  await expect(page.getByTestId('toast').filter({ hasText: 'Put the playhead' })).toHaveCount(0);
  d = await doc(page);
  const [left, right] = [...d.clips].sort((a, b) => a.start - b.start);
  expect(left).toMatchObject({ start: 0, in: 0, out: 90 });
  expect(right).toMatchObject({ start: 90, in: 90, out: 240 });

  // 5. Trim the end of the right clip by 30 frames (120 px), then 6. undo.
  const rightClip = page.locator(`[data-testid=clip][data-clip-id="${right.id}"]`);
  await dragBy(page, (await rightClip.getByTestId('trim-end').boundingBox())!, -120);
  expect((await doc(page)).clips.find((c) => c.id === right.id)).toMatchObject({ start: 90, in: 90, out: 210 });
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).clips.find((c) => c.id === right.id)).toMatchObject({ out: 240 });
  await shot(page, '02-split-trim-undo');

  // 7. Comment on the right clip at frame 150.
  await rightClip.click({ position: { x: 30, y: 40 } });
  await clickRulerAt(page, 150);
  // C opens the inline composer on the timeline, on the selected clip.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('c');
  await expect(page.getByTestId('composer-target')).toContainText('testsrc-720p-8s.mp4');
  await page.getByTestId('composer-input').fill('Make this part brighter.');
  await page.getByTestId('composer-input').press('Enter');
  await openPanel(page, 'comments');
  await expect(page.getByTestId('comment-card')).toHaveCount(1);
  // The pin sits on the right clip's top edge, at frame 150 (60 frames into the clip).
  await expect(page.getByTestId('comment-marker')).toHaveCount(1);
  const pinBox = (await page.getByTestId('comment-marker').boundingBox())!;
  const rightBox = (await rightClip.boundingBox())!;
  expect(pinBox.x).toBeGreaterThan(rightBox.x);
  expect(pinBox.x).toBeLessThan(rightBox.x + rightBox.width);
  expect(Math.abs(pinBox.x + 2 - (rightBox.x + 60 * 4))).toBeLessThan(3);
  expect(pinBox.y).toBeLessThan(rightBox.y + 4);
  // Clicking the pin opens its card; Escape closes it.
  await page.getByTestId('comment-marker').click();
  await expect(page.getByTestId('comment-popover')).toContainText('Make this part brighter.');
  await shot(page, '02b-comment-card');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('comment-popover')).toHaveCount(0);
  expect((await doc(page)).comments[0]).toMatchObject({ clipId: right.id, at: 150, text: 'Make this part brighter.' });

  // 8. An agent change through the dev hook: a stale version is refused; a current one is tagged.
  const captionsTrack = (await doc(page)).tracks.find((tr) => tr.kind === 'captions')!;
  const agentCaption = {
    type: 'addClip',
    clip: { id: 'clip_agent_title', trackId: captionsTrack.id, mediaId: null, text: 'Hello from the agent', start: 0, in: 0, out: 60 },
  };
  const stale = await applyAsAgent(page, agentCaption, (await version(page)) - 1);
  expect(stale).toMatch(/based on version/);
  expect(await applyAsAgent(page, agentCaption)).toBeNull();
  const agentClip = page.locator('[data-testid=clip][data-clip-id="clip_agent_title"]');
  await expect(agentClip).toHaveAttribute('data-agent', 'true');
  // The agent mark is a sparkle plus the agent's own name.
  await expect(agentClip.locator('.agent-tag')).toHaveText('Claude');
  await expect(agentClip.locator('.agent-tag svg')).toHaveCount(1);
  await expect(agentClip.locator('.agent-tag')).toHaveAttribute('title', /Claude \(built-in chat\)/);
  await clickRulerAt(page, 30);
  await waitForVideo(page);
  // The caption is drawn above the video, not hidden behind it.
  await expect.poll(() => captionIsOnTop(page, 'Hello from the agent')).toBe(true);
  await shot(page, '03-comment-and-agent-change');

  // 8b. Add a caption of your own and edit it: Enter saves exactly one change.
  await clickRulerAt(page, 150);
  await addTextClip(page, 'caption');
  const entriesBefore = await page.evaluate(() => (window as unknown as { __cutroom: { version: number } }).__cutroom.version);
  await page.getByTestId('text-clip-input').fill('My own caption');
  await page.getByTestId('text-clip-input').press('Enter');
  await expect.poll(() => version(page)).toBe(entriesBefore + 1);
  await page.waitForTimeout(200);
  expect(await version(page)).toBe(entriesBefore + 1);
  const ownCaption = (await doc(page)).clips.find((c) => c.text === 'My own caption');
  expect(ownCaption).toMatchObject({ start: 150, editedBy: { kind: 'user' } });
  await waitForVideo(page);
  await expect.poll(() => captionIsOnTop(page, 'My own caption')).toBe(true);

  // 9. Interact while playing: play, split, undo, keep playing, scrub, then pause.
  await clickRulerAt(page, 10);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Pause');
  await page.waitForTimeout(700);
  const f1 = await frame(page);
  expect(f1).toBeGreaterThan(10);
  const playingVideoOk = await page.evaluate(() => {
    const v = Array.from(document.querySelectorAll('[data-testid=preview-stage] video')).find(
      (x) => (x as HTMLElement).style.visibility === 'visible',
    ) as HTMLVideoElement | undefined;
    return Boolean(v && !v.paused);
  });
  expect(playingVideoOk).toBe(true);
  await shot(page, '04-playing');
  const clipsBefore = (await doc(page)).clips.length;
  // Nothing selected: S splits whatever is under the playhead (Escape steps out of the sheet first).
  await deselectAll(page);
  await page.keyboard.press('s');
  await expect.poll(async () => (await doc(page)).clips.length).toBeGreaterThan(clipsBefore);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await doc(page)).clips.length).toBe(clipsBefore);
  await page.waitForTimeout(300);
  expect(await frame(page)).toBeGreaterThan(f1);
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Pause');
  await clickRulerAt(page, 100);
  await page.waitForTimeout(300);
  const f2 = await frame(page);
  expect(f2).toBeGreaterThanOrEqual(100);
  expect(f2).toBeLessThan(130);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('aria-label', 'Play');
  const paused = await frame(page);
  await page.waitForTimeout(400);
  expect(await frame(page)).toBe(paused);
  await waitForVideo(page);

  // 10. A clip dropped on another is a reorder (it was refused before).
  //     Drag the agent caption (0-60) right by 120 frames onto the start of your caption (150-240):
  //     it goes right before it, with no message; one Undo takes it back.
  await dragBy(page, (await agentClip.boundingBox())!, 480);
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'clip_agent_title')!.start).toBe(90);
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'clip_agent_title')!.start).toBe(0);
  await dismissToasts(page);
  //     Drop the media on the Video track where a clip already is: it goes right after that clip
  //    , with no message; one Undo takes it back.
  const clipCount = (await doc(page)).clips.length;
  const videoLane = page.getByTestId('track').nth(1).locator('.lane');
  await page.getByTestId('media-item').dragTo(videoLane, { targetPosition: { x: 40, y: 30 } });
  await expect.poll(async () => (await doc(page)).clips.length).toBe(clipCount + 1);
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await shot(page, '04b-drop-insert');
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await doc(page)).clips.length).toBe(clipCount);

  // 11. Delete the commented clip; the comment moves to history.
  await rightClip.click({ position: { x: 30, y: 40 } });
  await page.keyboard.press('Backspace');
  await expect(rightClip).toHaveCount(0);
  await expect(page.getByTestId('comment-card')).toHaveCount(0);
  await openPanel(page, 'history');
  const archived = page.getByTestId('archived-comment');
  await expect(archived).toHaveCount(1);
  await expect(archived).toContainText('Make this part brighter.');
  await expect(archived).toContainText('Clip deleted');
  // The filters are in the panel's Filter menu.
  await page.getByTestId('panel-filter').click();
  await page.getByTestId('history-filter-agent').click();
  await expect(page.getByTestId('history-entry')).toHaveCount(1);
  await expect(page.getByTestId('history-entry')).toContainText('Added caption "Hello from the agent"');
  // The filters are in the panel's Filter menu.
  await page.getByTestId('panel-filter').click();
  await page.getByTestId('history-filter-all').click();
  await shot(page, '05-history-after-delete');

  // 12. Drag the remaining video clip 30 frames right, then undo; a video dropped on the Audio track is refused,
  // on the Video track it lands where it was dropped; then undo.
  const leftClip = page.locator(`[data-testid=clip][data-clip-id="${left.id}"]`);
  await dragBy(page, (await leftClip.boundingBox())!, 120);
  expect((await doc(page)).clips.find((c) => c.id === left.id)).toMatchObject({ start: 30, in: 0, out: 90 });
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).clips.find((c) => c.id === left.id)).toMatchObject({ start: 0 });
  const audioLane = page.getByTestId('track').nth(2).locator('.lane');
  const clipsBeforeDrop = (await doc(page)).clips.length;
  await page.getByTestId('media-item').dragTo(audioLane, { targetPosition: { x: 400, y: 20 } });
  d = await doc(page);
  expect(d.clips).toHaveLength(clipsBeforeDrop); // video never goes on an audio track
  await page.getByTestId('media-item').dragTo(videoLane, { targetPosition: { x: 400, y: 20 } });
  d = await doc(page);
  const droppedClip = d.clips.find((c) => c.trackId === d.tracks[1].id && c.id !== left.id)!;
  expect(droppedClip).toMatchObject({ start: 100, in: 0, out: 240 });
  await clickRulerAt(page, 60); // back onto the video clip so there is a picture to wait for
  await waitForVideo(page);
  await shot(page, '05b-drop-on-video');
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).clips.some((c) => c.id === droppedClip.id)).toBe(false);

  // 13. The project saved itself (its file is in its own folder, named after the
  // first video); start a new project, and reopen. The imported file is trusted already, so no prompt.
  const before = await doc(page);
  await page.keyboard.press('ControlOrMeta+s');
  const projectPath = (await app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath))!;
  expect(projectPath).toMatch(/projects[\\/]testsrc-720p-8s[\\/]testsrc-720p-8s\.cutroom$/);
  await expect.poll(() => existsSync(projectPath) && JSON.parse(readFileSync(projectPath, 'utf8')).version).toBe(await version(page));
  expect(existsSync(join(projectPath, '..', 'media'))).toBe(true);
  const saved = JSON.parse(readFileSync(projectPath, 'utf8'));
  expect(saved.schema).toBe(1);
  expect(saved.doc.archivedComments).toHaveLength(1);
  await expect(page.getByTestId('project-name')).toHaveText('testsrc-720p-8s');

  await page.keyboard.press('ControlOrMeta+n');
  // Cmd+N opens the size picker (Home's New project); Create keeps "Match the first video".
  await page.getByTestId('new-project-create').click();
  await expect(page.getByTestId('clip')).toHaveCount(0);

  await stubDialogs(app, { open: [projectPath] });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(before.clips.length);
  const after = await doc(page);
  expect(after.clips).toEqual(before.clips);
  expect(after.archivedComments).toHaveLength(1);
  expect(after.settings).toEqual(before.settings);
  expect(await prompts(app)).toEqual([]);
  await openPanel(page, 'history');
  await expect(page.getByTestId('archived-comment')).toContainText('Make this part brighter.');
  await clickRulerAt(page, 20);
  await waitForVideo(page);
  await shot(page, '06-reopened');

  expect(errors).toEqual([]);
});
