import { CAPTION_PRESETS, clipEnd, nextTrackName, planAutoCaptions, type CommandBody, type TranscriptWord } from '../../src/core';
import { GESTURES, SHORTCUTS, shortcutGuide } from '../../src/renderer/src/shortcuts';
import { dismissToasts, doc, expect, frame, makeTalkProject, openSaved, seekTo, shot, test } from './helpers';

/**
 * A drop on a taken spot inserts after that clip;
 * dragging the playhead scrubs; full-screen video; the keyboard shortcuts list.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const words = (): TranscriptWord[] => ['One', 'two', 'three', 'four.'].map((text, i) => ({ text, start: 3.2 + i * 0.4, end: 3.5 + i * 0.4 }));

/** talk.mp4 as c1 (0-90) and c2 (90-240) on V1; c2's audio separated (s2, linked) and c2 captioned. */
async function project(name: string) {
  return makeTalkProject(name, (run, ed) => {
    run({ type: 'deleteClip', clipId: 'a1' });
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    run({ type: 'detachAudio', clipId: 'c2', newClipId: 's2', trackId: audio });
    let ids = 0;
    const plan = planAutoCaptions(ed.doc, { leadId: 'c2', words: words(), language: 'en', rules: {}, maxChars: 24, newId: (k) => `${k}_cap${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), range: null, style: CAPTION_PRESETS.Karaoke });
    const commands: CommandBody[] = [...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))];
    run({ type: 'batch', label: 'Added auto captions', commands });
  });
}

test('a clip from Media dropped where a clip already is goes right after it: later clips move right with their audio and captions, with no message, as one undo step', async () => {
  const saved = await project('m61b-drop');
  const { app, page, errors } = await openSaved('m61b-drop', saved.path, saved.clips);
  const before = await doc(page);
  const caps0 = before.clips.filter((c) => (c as { caption?: unknown }).caption).map((c) => ({ id: c.id, start: c.start }));
  expect(caps0.length).toBeGreaterThan(0);
  expect(before.clips.find((c) => c.id === 's2')).toMatchObject({ linkedTo: 'c2', start: 90 });

  // Drop on the first clip (frames 0-90; the timeline is at 4 px per frame): x 80 is frame 20.
  const lane = page.locator('[data-testid=track][data-track-kind=video] .lane').first();
  await page.getByTestId('media-item').first().dragTo(lane, { targetPosition: { x: 80, y: 20 } });
  await expect.poll(async () => (await doc(page)).clips.length).toBe(saved.clips + 1);
  const after = await doc(page);
  const added = after.clips.find((c) => !before.clips.some((b) => b.id === c.id))!;
  // Right after the clip it was dropped on; 8 s of footage at 30 fps.
  expect(added).toMatchObject({ start: 90, in: 0, out: 240, mediaId: 'm1' });
  expect(after.clips.find((c) => c.id === 'c1')).toMatchObject({ start: 0 });
  expect(after.clips.find((c) => c.id === 'c2')).toMatchObject({ start: 330 });
  // The separated audio and the captions followed their clip.
  expect(after.clips.find((c) => c.id === 's2')).toMatchObject({ linkedTo: 'c2', start: 330 });
  for (const c of caps0) expect(after.clips.find((x) => x.id === c.id)!.start, c.id).toBe(c.start + 240);
  // Nothing overlaps on any track.
  for (const t of after.tracks) {
    const on = after.clips.filter((c) => c.trackId === t.id).sort((a, b) => a.start - b.start);
    for (let i = 1; i < on.length; i += 1) expect(on[i].start).toBeGreaterThanOrEqual(clipEnd(on[i - 1]));
  }
  // No refusal, no message at all; the new clip is selected.
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await expect(page.locator(`[data-testid=clip][data-clip-id="${added.id}"]`)).toHaveAttribute('aria-selected', 'true');
  // One undo step takes all of it back.
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page)).clips.length).toBe(saved.clips);
  const undone = await doc(page);
  expect(undone.clips.find((c) => c.id === 'c2')).toMatchObject({ start: 90 });
  expect(undone.clips.find((c) => c.id === 's2')).toMatchObject({ start: 90 });
  for (const c of caps0) expect(undone.clips.find((x) => x.id === c.id)!.start).toBe(c.start);
  // Redo, then a drop on the LAST clip: after it, nothing else moves. A drop on free space stays where it was dropped.
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await doc(page)).clips.length).toBe(saved.clips + 1);
  await page.getByTestId('media-item').first().dragTo(lane, { targetPosition: { x: 1500, y: 20 } });
  await expect.poll(async () => (await doc(page)).clips.length).toBe(saved.clips + 2);
  const last = await doc(page);
  const tail = last.clips.find((c) => ![...after.clips].some((b) => b.id === c.id))!;
  expect(tail.start).toBe(480); // c2 now runs 330-480
  expect(last.clips.find((c) => c.id === 'c2')).toMatchObject({ start: 330 });
  await expect(page.getByTestId('toast')).toHaveCount(0);
  expect(errors).toEqual([]);
  await app.close();
});

test('dragging the playhead (its handle or its line) scrubs: the preview follows, and no range, comment or clip move is made; the ruler keeps its own gestures', async () => {
  const saved = await project('m61b-scrub');
  const { app, page, errors } = await openSaved('m61b-scrub', saved.path, saved.clips);
  const before = await doc(page);
  await seekTo(page, 30);
  const nothingElse = async () => {
    await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
    await expect(page.getByTestId('ruler-range')).toHaveCount(0);
    await expect(page.getByTestId('range-band')).toHaveCount(0);
    await expect(page.getByTestId('range-comment-box')).toHaveCount(0);
    await expect(page.getByTestId('comment-composer')).toHaveCount(0);
    const d = await doc(page);
    expect(d.comments).toHaveLength(before.comments.length);
    expect(d.clips.map((c) => [c.id, c.start, c.in, c.out])).toEqual(before.clips.map((c) => [c.id, c.start, c.in, c.out]));
  };

  // The handle on the ruler: it says what a drag does, and a drag moves the playhead with the pointer.
  const handle = page.getByTestId('playhead-handle');
  await expect(handle).toHaveAttribute('title', 'Drag to scrub');
  const hb = (await handle.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  // A press alone moves nothing.
  expect(await frame(page)).toBe(30);
  await page.mouse.move(hb.x + hb.width / 2 + 60, hb.y + hb.height / 2, { steps: 4 });
  // While it is dragged the preview already shows the new frame (60 px at 4 px per frame: 15 frames).
  await expect.poll(() => frame(page)).toBe(45);
  await expect(page.getByTestId('playhead')).toHaveAttribute('data-scrubbing', 'true');
  await page.mouse.move(hb.x + hb.width / 2 + 200, hb.y + hb.height / 2, { steps: 6 });
  await expect.poll(() => frame(page)).toBe(80);
  await page.mouse.up();
  expect(await frame(page)).toBe(80);
  await expect(page.getByTestId('playhead')).not.toHaveAttribute('data-scrubbing', 'true');
  await nothingElse();

  // The line, grabbed over a clip: it scrubs back, and the clip under it is not picked up or moved.
  const line = page.getByTestId('playhead-line');
  const lb = (await line.boundingBox())!;
  const clip = (await page.locator('[data-testid=clip][data-clip-id="c1"]').boundingBox())!;
  const y = clip.y + clip.height / 2;
  await page.mouse.move(lb.x + lb.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(lb.x + lb.width / 2 - 120, y, { steps: 6 });
  await expect.poll(() => frame(page)).toBe(50);
  await page.mouse.up();
  await nothingElse();
  await expect(page.locator('[data-testid=clip][aria-selected=true]')).toHaveCount(0);
  // Past the start of the timeline it stops at 0.
  const lb2 = (await line.boundingBox())!;
  await page.mouse.move(lb2.x + lb2.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(lb2.x - 600, y, { steps: 6 });
  await expect.poll(() => frame(page)).toBe(0);
  await page.mouse.up();
  await nothingElse();

  // A plain click on the line is a click on what is under it: the clip is selected, nothing scrubs.
  await seekTo(page, 40);
  const lb3 = (await line.boundingBox())!;
  await page.mouse.click(lb3.x + lb3.width / 2, y);
  await expect(page.locator('[data-testid=clip][data-clip-id="c1"]')).toHaveAttribute('aria-selected', 'true');
  expect(await frame(page)).toBe(40);
  // The small controls under the playhead keep their presses: with the playhead on the seam of two
  // clips, the trim handle there still trims (the line is grabbed on a clip's body or a track only).
  await seekTo(page, 90);
  const trim = (await page.locator('[data-testid=clip][data-clip-id="c1"]').getByTestId('trim-end').boundingBox())!;
  await page.mouse.move(trim.x + trim.width - 1, trim.y + trim.height / 2);
  await page.mouse.down();
  await page.mouse.move(trim.x + trim.width - 1 - 40, trim.y + trim.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'c1')!.out).toBe(80);
  expect(await frame(page)).toBe(90);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'c1')!.out).toBe(90);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // The ruler's own gestures still work, and its tooltip names them.
  const ruler = page.getByTestId('ruler');
  await expect(ruler).toHaveAttribute('title', 'Click to move the playhead. Drag to mark a range. Shift+drag to comment on a range.');
  const rb = (await ruler.boundingBox())!;
  // A click moves the playhead; a click right beside the playhead (on its handle) does too.
  await page.mouse.click(rb.x + 100 * 4 + 1, rb.y + rb.height / 2);
  await expect.poll(() => frame(page)).toBe(100);
  await page.mouse.click(rb.x + 101 * 4 + 1, rb.y + rb.height / 2);
  await expect.poll(() => frame(page)).toBe(101);
  await nothingElse();
  // A drag on the ruler (away from the playhead) marks a range.
  await page.mouse.move(rb.x + 20 * 4 + 1, rb.y + rb.height / 2);
  await page.mouse.down();
  await page.mouse.move(rb.x + 60 * 4 + 1, rb.y + rb.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByTestId('ruler-marks')).toHaveCount(1);
  await expect(page.getByTestId('range-comment-box')).toHaveCount(0);
  expect((await doc(page)).comments).toHaveLength(before.comments.length);
  // Dragging the playhead with a range marked keeps the range.
  const hb2 = (await handle.boundingBox())!;
  await page.mouse.move(hb2.x + hb2.width / 2, hb2.y + hb2.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb2.x + hb2.width / 2 + 80, hb2.y + hb2.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId('ruler-marks')).toHaveCount(1);
  await page.keyboard.press('Alt+KeyX');
  await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
  // Shift+drag on the ruler starts a comment on a range (its box opens; nothing is posted by itself).
  await page.keyboard.down('Shift');
  await page.mouse.move(rb.x + 20 * 4 + 1, rb.y + rb.height / 2);
  await page.mouse.down();
  await page.mouse.move(rb.x + 60 * 4 + 1, rb.y + rb.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(page.getByTestId('range-comment-box')).toBeVisible();
  await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('range-comment-box')).toHaveCount(0);
  expect((await doc(page)).comments).toHaveLength(before.comments.length);
  expect(errors).toEqual([]);
  await app.close();
});

test('a narrow preview (side panels open): the bar under the picture stays on one line and the full-screen button stays in it', async () => {
  const saved = await project('m61b-narrow');
  const { app, page, errors } = await openSaved('m61b-narrow', saved.path, saved.clips);
  const pane = page.getByTestId('preview-pane');
  const oneLine = (await page.getByTestId('timecode').boundingBox())!.height;
  for (const width of [620, 500, 440, 400, 340, 290]) {
    await pane.evaluate((el, w) => (el.style.width = `${w}px`), width);
    await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(width);
    const box = (await pane.boundingBox())!;
    for (const id of ['timecode', 'play', 'preview-view', 'full-screen']) {
      const b = (await page.getByTestId(id).boundingBox())!;
      expect(b.x, `${id} at ${width}`).toBeGreaterThanOrEqual(box.x);
      expect(b.x + b.width, `${id} at ${width}`).toBeLessThanOrEqual(box.x + box.width);
    }
    expect((await page.getByTestId('timecode').boundingBox())!.height, `at ${width}`).toBe(oneLine);
    // The length is there on one line, or not at all (the timecode's tooltip says it too).
    const length = await page.getByTestId('duration').boundingBox();
    if (length) expect(length.height, `at ${width}`).toBeLessThan(oneLine * 1.5);
    await shot(page, `m61b-narrow-${width}`);
  }
  await expect(page.getByTestId('timecode')).toHaveAttribute('title', /^Frame \d+, timeline length [\d:]+$/);
  await page.getByTestId('full-screen').click();
  await expect(pane).toHaveAttribute('data-full', 'true');
  expect(errors).toEqual([]);
  await app.close();
});

test('full-screen video: the button and Cmd+Shift+F fill the window with the picture and the play controls, playback keys work, editing keys do not, Escape leaves; the keyboard shortcuts list opens with ? and from Settings and matches the bindings', async () => {
  const saved = await project('m61b-full');
  const { app, page, errors } = await openSaved('m61b-full', saved.path, saved.clips);
  const pane = page.getByTestId('preview-pane');
  const asked = () => app.evaluate(() => (globalThis as { __cutroomTestVideoFullScreen?: boolean[] }).__cutroomTestVideoFullScreen ?? []);
  await seekTo(page, 10);
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click();
  const selected = page.locator('[data-testid=clip][aria-selected=true]');
  await expect(selected).toHaveCount(1);
  await expect(pane).toHaveAttribute('data-full', 'false');
  const small = (await pane.boundingBox())!;

  // The button: its tooltip names the key from the table.
  const button = page.getByTestId('full-screen');
  await expect(button).toHaveAttribute('title', process.platform === 'darwin' ? 'Full screen (⇧⌘F)' : 'Full screen (Ctrl+Shift+F)');
  await button.click();
  await expect(pane).toHaveAttribute('data-full', 'true');
  const view = page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
  const big = (await pane.boundingBox())!;
  expect(big).toMatchObject({ x: 0, y: 0, width: view.width, height: view.height });
  expect(big.width * big.height).toBeGreaterThan(small.width * small.height * 2);
  // The window is asked to go full screen with it (a test window stays as it is: the request is noted).
  expect(await asked()).toEqual([true]);
  // The picture is bigger, and the controls are there: play, the bar to scrub with, the way out.
  // (The picture is sized by the page after the pane grew: waited for, not read at once.)
  await expect.poll(async () => (await page.getByTestId('preview-stage').boundingBox())!.height).toBeGreaterThan(small.height);
  await expect(page.getByTestId('play')).toBeVisible();
  await expect(page.getByTestId('full-scrub')).toBeVisible();
  await expect(button).toHaveAttribute('aria-label', 'Leave full screen');
  // Nothing of the editor is on top of it.
  const top = await page.evaluate(() => {
    const el = document.elementFromPoint(40, 300);
    return Boolean(el?.closest('[data-testid=preview-pane]'));
  });
  expect(top).toBe(true);

  // Playback keys work.
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'true');
  await expect.poll(() => frame(page)).toBeGreaterThan(12);
  await page.keyboard.press('k');
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'false');
  const paused = await frame(page);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => frame(page)).toBe(paused + 1);
  await page.keyboard.press('Shift+ArrowLeft');
  await expect.poll(() => frame(page)).toBe(Math.max(0, paused + 1 - 30));
  await page.keyboard.press('l');
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'true');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'false');
  await page.keyboard.press('Home');
  await expect.poll(() => frame(page)).toBe(0);
  // The bar scrubs, and a click on the picture plays and pauses.
  await page.getByTestId('full-scrub').fill('60');
  await expect.poll(() => frame(page)).toBe(60);
  await page.mouse.click(view.width / 2, view.height / 3);
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'true');
  await page.mouse.click(view.width / 2, view.height / 3);
  await expect(page.getByTestId('play')).toHaveAttribute('data-playing', 'false');
  // Editing keys are off there: nothing is split, deleted, marked or undone unseen.
  const v0 = (await doc(page)).clips.length;
  for (const key of ['s', 'Backspace', 'i', 'o', 'c', `${mod}+z`, '?']) await page.keyboard.press(key);
  expect((await doc(page)).clips.length).toBe(v0);
  await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
  await expect(page.getByTestId('shortcuts-dialog')).toHaveCount(0);
  await expect(page.getByTestId('comment-composer')).toHaveCount(0);

  // Escape leaves it, and only that: the clip is still selected.
  await page.keyboard.press('Escape');
  await expect(pane).toHaveAttribute('data-full', 'false');
  expect(await asked()).toEqual([true, false]);
  expect((await pane.boundingBox())!.width).toBe(small.width);
  await expect(selected).toHaveCount(1);
  // The key: in, and out again with the same key.
  await page.keyboard.press(`${mod}+Shift+f`);
  await expect(pane).toHaveAttribute('data-full', 'true');
  await page.keyboard.press(`${mod}+Shift+f`);
  await expect(pane).toHaveAttribute('data-full', 'false');
  // And the button leaves too.
  await button.click();
  await expect(pane).toHaveAttribute('data-full', 'true');
  await button.click();
  await expect(pane).toHaveAttribute('data-full', 'false');
  expect(await asked()).toEqual([true, false, true, false, true, false]);

  // ---- The keyboard shortcuts list: ? opens it.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+Slash');
  const dialog = page.getByTestId('shortcuts-dialog');
  await expect(dialog).toBeVisible();
  // Grouped by area, in order.
  expect(await dialog.getByTestId('shortcuts-group').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.area))).toEqual(['Playback', 'Timeline', 'Editing', 'Range', 'Comments', 'View']);
  // Its rows are the app's bindings: every shortcut of the table the key handler reads, and every gesture, once.
  const rows = await dialog.getByTestId('shortcut-row').evaluateAll((els) => els.map((e) => ({ id: (e as HTMLElement).dataset.id, how: e.querySelector('dd')?.getAttribute('data-how'), label: e.querySelector('dt')?.textContent, area: (e.closest('[data-testid=shortcuts-group]') as HTMLElement).dataset.area, shown: e.querySelector('dd')?.textContent })));
  const expected = shortcutGuide().flatMap((g) => g.rows.map((r) => ({ id: r.id, how: r.how, label: r.label, area: g.area })));
  expect(rows.map(({ shown: _shown, ...r }) => r)).toEqual(expected);
  expect(rows).toHaveLength(SHORTCUTS.length + GESTURES.length);
  // As this system writes its keys.
  const shown = (id: string) => rows.find((r) => r.id === id)?.shown;
  if (process.platform === 'darwin') {
    expect(shown('fullScreen')).toBe('⇧⌘F');
    expect(shown('keyframeAll')).toBe('⌥K');
    expect(shown('pan')).toBe('Option+scroll, or swipe sideways');
    expect(shown('zoomWheel')).toBe('Shift+scroll, Cmd+scroll or pinch');
  }
  expect([shown('shuttleBack'), shown('pause'), shown('shuttleForward'), shown('markIn'), shown('markOut'), shown('split')]).toEqual(['J', 'K', 'L', 'I', 'O', 'S']);
  // Read-only: nothing in the list can be typed in or pressed.
  await expect(dialog.getByTestId('shortcuts-list').locator('input, button, select, textarea, [contenteditable=true]')).toHaveCount(0);
  // While it is open the editor's keys are off; Escape closes it.
  const clips0 = (await doc(page)).clips.length;
  await page.keyboard.press('s');
  expect((await doc(page)).clips.length).toBe(clips0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // From Settings.
  await page.keyboard.press(`${mod}+,`);
  await expect(page.getByTestId('settings-dialog')).toBeVisible();
  await page.getByTestId('settings-nav-general').click();
  await page.getByTestId('settings-open-shortcuts').click();
  await expect(page.getByTestId('settings-dialog')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.getByTestId('shortcuts-close').click();
  await expect(dialog).toHaveCount(0);

  // Keys from the list do what it says: I and O mark a range, Option+X clears it.
  await seekTo(page, 20);
  await page.keyboard.press('i');
  await seekTo(page, 50);
  await page.keyboard.press('o');
  await expect(page.getByTestId('ruler-marks')).toHaveCount(1);
  await page.keyboard.press('Alt+KeyX');
  await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
  await dismissToasts(page);
  expect(errors).toEqual([]);
  await app.close();
});
