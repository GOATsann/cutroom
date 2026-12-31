import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron, type Locator, type Page } from '@playwright/test';
import { appEnv, applyAsAgent, clickRulerAt, dismissToasts, doc, dragBy, expect, fixture, launch, openPanel, root, run, setTheme, shot, stubDialogs, test, tmpDir, track, waitForVideo } from './helpers';

const tone = join(root, 'tests', 'fixtures', 'tone-2s.wav');
const HEAD_W = 156;
const clipLoc = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const lane = (page: Page, kind: string, n = 0) => page.locator(`[data-testid=track][data-track-kind=${kind}]`).nth(n).locator('.lane');

/** Let menus and popovers finish their 200ms entrance before a screenshot. */

const box = async (l: Locator) => (await l.boundingBox())!;
const center = (b: { x: number; y: number; width: number; height: number }) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

test('user feedback 1: scrolling, import, drop targets, snapping, drag, heights, toasts, menus, range comments, fit', async () => {
  const { app, page, errors } = await launch('feedback1');
  await setTheme(page, 'dark');
  const scroll = page.getByTestId('timeline-scroll');
  const metrics = () => scroll.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, left: el.scrollLeft }));

  // ---- 1. An empty timeline does not scroll sideways at all ----
  let m = await metrics();
  expect(m.sw).toBeLessThanOrEqual(m.cw + 1);
  await scroll.evaluate((el) => (el.scrollLeft = 100000));
  expect((await metrics()).left).toBe(0);

  // ---- 3. Importing into an empty timeline places the files from 0, one undo step ----
  await stubDialogs(app, { open: [fixture, tone], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(2);
  let d = await doc(page);
  const kindOf = (trackId: string) => d.tracks.find((t) => t.id === trackId)!.kind;
  const videoClip = d.clips.find((c) => kindOf(c.trackId) === 'video')!;
  const audioClip = d.clips.find((c) => kindOf(c.trackId) === 'audio')!;
  expect(videoClip).toMatchObject({ start: 0, in: 0, out: 240 });
  expect(audioClip).toMatchObject({ start: 0, in: 0, out: 60 });
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(0);
  expect((await doc(page)).media).toHaveLength(0);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await waitForVideo(page);
  await dismissToasts(page);

  // ---- 1b. With content, the scroll width is the content plus about 30% of the view ----
  // (Once the dismissed toasts have left: their tray's room under the lanes can show a vertical scroll
  // bar, which changes the view's width.)
  await expect.poll(() => page.locator('.tl-grid').evaluate((el) => getComputedStyle(el).marginBottom)).toBe('0px');
  m = await metrics();
  const vis = m.cw - HEAD_W;
  expect(m.sw).toBeLessThanOrEqual(HEAD_W + Math.max(vis, Math.ceil(240 * 4 + vis * 0.3)) + 1);
  await scroll.evaluate((el) => (el.scrollLeft = 100000));
  const after = await metrics();
  expect(after.sw).toBe(m.sw); // scrolling to the end never makes more room
  await scroll.evaluate((el) => (el.scrollLeft = 0));

  // ---- 7. Smaller tracks (tokens), and a track can be resized from its header's bottom edge ----
  const trackH = async (kind: string) => (await box(page.locator(`[data-testid=track][data-track-kind=${kind}]`).first())).height;
  expect(await trackH('video')).toBe(56);
  expect(await trackH('audio')).toBe(44);
  expect(await trackH('captions')).toBe(32);
  const handle = page.locator('[data-testid=track][data-track-kind=video]').first().getByTestId('track-resize');
  await dragBy(page, await box(handle), 0, 30);
  expect(await trackH('video')).toBe(86);
  await handle.dblclick();
  expect(await trackH('video')).toBe(56);

  // ---- 4. Dragging media lights up only the tracks that take it ----
  await page.getByTestId('add-track').click();
  await page.getByTestId('add-track-video').click();
  await expect(page.locator('[data-testid=track][data-track-kind=video]')).toHaveCount(2);
  const row = page.getByTestId('media-item').filter({ hasText: 'testsrc' });
  const rowC = center(await box(row));
  await page.mouse.move(rowC.x, rowC.y);
  await page.mouse.down();
  const audioC = center(await box(lane(page, 'audio')));
  await page.mouse.move(audioC.x, audioC.y, { steps: 8 });
  await expect(lane(page, 'video', 0)).toHaveAttribute('data-drop', 'ok');
  await expect(lane(page, 'video', 1)).toHaveAttribute('data-drop', 'ok');
  await expect(lane(page, 'audio')).not.toHaveAttribute('data-drop', /.*/);
  await expect(lane(page, 'captions')).not.toHaveAttribute('data-drop', /.*/);
  await shot(page, 'fb1-01-drag-video-only-video-tracks');
  // ---- 5. ...and the first clip on an empty track snaps to 0, with a snap line ----
  const v2 = await box(lane(page, 'video', 1));
  await page.mouse.move(v2.x + 300, v2.y + v2.height / 2, { steps: 8 });
  await expect(lane(page, 'video', 1)).toHaveAttribute('data-drop', 'here');
  // It snaps to 0, where the playhead is, so the playhead lights up instead of a separate line.
  await expect(page.getByTestId('playhead')).toHaveAttribute('data-snapped', 'true');
  await shot(page, 'fb1-02-drop-snaps-to-0');
  await page.mouse.up();
  await expect(page.getByTestId('clip')).toHaveCount(3);
  d = await doc(page);
  const v2Track = d.tracks.filter((t) => t.kind === 'video')[1].id;
  const dropped = d.clips.find((c) => c.trackId === v2Track)!;
  expect(dropped.start).toBe(0);
  // A sound file lights up audio tracks only.
  const toneRow = page.getByTestId('media-item').filter({ hasText: 'tone' });
  const toneC = center(await box(toneRow));
  await page.mouse.move(toneC.x, toneC.y);
  await page.mouse.down();
  const capC = center(await box(lane(page, 'captions')));
  await page.mouse.move(capC.x, capC.y, { steps: 8 });
  await expect(lane(page, 'audio')).toHaveAttribute('data-drop', 'ok');
  await expect(lane(page, 'video', 0)).not.toHaveAttribute('data-drop', /.*/);
  await expect(lane(page, 'captions')).not.toHaveAttribute('data-drop', /.*/);
  await page.mouse.up(); // dropped on Captions: refused, nothing added
  await expect(page.getByTestId('clip')).toHaveCount(3);

  // ---- 5. Moving a clip snaps to clip edges (here the end of the sound clip, frame 60); N turns snapping off ----
  const droppedLoc = clipLoc(page, dropped.id);
  // A snap to the playhead lights the playhead up (a line on top of it would hide it).
  await clickRulerAt(page, 120);
  // (Grabbed beside the playhead, which now stands on the middle of this clip: a drag ON the playhead's line scrubs.)
  const dc0 = center(await box(droppedLoc));
  const dc = { x: dc0.x - 16, y: dc0.y };
  await page.mouse.move(dc.x, dc.y);
  await page.mouse.down();
  await page.mouse.move(dc.x + 120 * 4 + 5, dc.y, { steps: 8 });
  await expect(page.getByTestId('playhead')).toHaveAttribute('data-snapped', 'true');
  await shot(page, 'fb1-02b-snap-to-playhead');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await clickRulerAt(page, 0);
  await dragBy(page, await box(droppedLoc), 60 * 4 + 5);
  expect((await doc(page)).clips.find((c) => c.id === dropped.id)!.start).toBe(60);
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('n');
  await expect(page.getByTestId('snap-toggle')).toHaveAttribute('aria-pressed', 'false');
  await dragBy(page, await box(droppedLoc), 60 * 4 + 5);
  expect((await doc(page)).clips.find((c) => c.id === dropped.id)!.start).toBe(61);
  await page.keyboard.press('ControlOrMeta+z');
  await page.getByTestId('snap-toggle').click();
  await expect(page.getByTestId('snap-toggle')).toHaveAttribute('aria-pressed', 'true');

  // ---- 6. A dragged clip leaves a ghost; dropping near it puts the clip back exactly; Escape flies it home ----
  const start0 = center(await box(droppedLoc));
  await page.mouse.move(start0.x, start0.y);
  await page.mouse.down();
  await page.mouse.move(start0.x + 200, start0.y, { steps: 6 });
  const ghost = page.getByTestId('clip-ghost');
  await expect(ghost).toBeVisible();
  expect(Math.round((await box(ghost)).x)).toBe(Math.round((await box(lane(page, 'video', 1))).x));
  await shot(page, 'fb1-03-drag-ghost');
  await page.mouse.move(start0.x + 9, start0.y, { steps: 6 }); // near the ghost
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
  expect((await doc(page)).clips.find((c) => c.id === dropped.id)!.start).toBe(0);

  const v0 = await page.evaluate(() => (window as unknown as { __cutroom: { version: number } }).__cutroom.version);
  await page.mouse.move(start0.x, start0.y);
  await page.mouse.down();
  await page.mouse.move(start0.x + 300, start0.y, { steps: 6 });
  await page.keyboard.press('Escape');
  const flyHome = () => droppedLoc.evaluate((el) => el.getAnimations().filter((a) => a.id === 'fly-home').map((a) => Number(a.effect?.getTiming().duration)));
  expect(await flyHome()).toEqual([280]); // flying back with the motion tokens (--dur-slow, --ease-spring)
  await page.mouse.up();
  expect((await doc(page)).clips.find((c) => c.id === dropped.id)!.start).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __cutroom: { version: number } }).__cutroom.version)).toBe(v0);
  await expect(droppedLoc).toHaveAttribute('aria-selected', 'true'); // Escape in a drag does not drop the selection
  await expect.poll(flyHome).toEqual([]); // landed
  // Reduced motion: it goes home at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(start0.x, start0.y);
  await page.mouse.down();
  await page.mouse.move(start0.x + 300, start0.y, { steps: 6 });
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--dur-slow').trim())).toBe('0ms');
  expect(await flyHome()).toEqual([]);
  await page.mouse.up();
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // ---- 8. Toasts stack in a tray at the bottom right of the timeline, over the empty part of the lanes ----
  const toastsClear = async () => {
    const tl = await box(page.getByTestId('timeline'));
    const lanes = await box(scroll);
    const transport = await box(page.getByTestId('timecode'));
    for (const t of await page.getByTestId('toast').all()) {
      const b = await box(t);
      expect(b.x + b.width).toBeGreaterThan(tl.x + tl.width - 40); // right-aligned in the timeline
      expect(b.width).toBeLessThanOrEqual(520);
      // The tray floats over the lanes' bottom right: the lanes keep their
      // height, and they get as much room below them, so every track can be scrolled clear of it.
      expect(b.y).toBeGreaterThanOrEqual(lanes.y);
      expect(b.y + b.height).toBeLessThanOrEqual(lanes.y + lanes.height + 12);
      expect(b.y + b.height).toBeLessThanOrEqual(tl.y + tl.height + 1);
      expect(b.y).toBeGreaterThan(transport.y + transport.height); // never over the preview transport
    }
  };
  // A clip dragged onto the second video track, where another clip already is: a reorder
  // (it was once refused, with a toast that stays). It lands on that track
  // with no message; Undo takes it back.
  // (A track that cannot take the clip, such as Captions, is refused up front without a toast.)
  const vClip = await box(clipLoc(page, videoClip.id));
  await page.mouse.move(vClip.x + 20, vClip.y + vClip.height / 2);
  await page.mouse.down();
  await page.mouse.move(vClip.x + 20, (await box(lane(page, 'video', 1))).y + 10, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === videoClip.id)!.trackId).not.toBe(videoClip.trackId);
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === videoClip.id)!.trackId).toBe(videoClip.trackId);
  // An info toast, in the tray.
  await page.getByTestId('preview').click({ button: 'right', position: { x: 60, y: 60 } });
  await page.getByTestId('preview-menu-copy-timecode').click(); // "Copied 00:00:00:00."
  await expect(page.getByTestId('toast')).toHaveCount(1);
  await toastsClear();
  await shot(page, 'fb1-04-toasts-tray');
  // The same at 1000 × 700.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1000, 700));
  await expect.poll(async () => page.evaluate(() => window.innerWidth)).toBeLessThan(1001);
  await toastsClear();
  await shot(page, 'fb1-04-toasts-tray-1000x700');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1440, 900));
  await expect.poll(async () => page.evaluate(() => window.innerWidth)).toBeGreaterThan(1300);
  await dismissToasts(page);
  // Only timecodes reach the clipboard: anything else the page sends is ignored.
  await page.evaluate(() => window.cutroom.copyText('rm -rf / && echo hi'));
  await page.waitForTimeout(100);
  expect(await app.evaluate(() => (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard)).toBe('00:00:00:00');

  // ---- 10. Right-click a clip: quick actions, keyboard, Escape ----
  const v1 = clipLoc(page, videoClip.id);
  const v1b = await box(v1);
  await page.mouse.click(v1b.x + 40 * 4, v1b.y + v1b.height / 2, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Clip actions' });
  await expect(menu).toBeVisible();
  // The first quick actions are all there (later features add more items).
  for (const name of [/Split at the playhead/, /Duplicate/, /Add comment here/, /Copy timecode/, /Show in Media/, /^Delete(?! and)/]) {
    await expect(menu.getByRole('menuitem', { name })).toHaveCount(1);
  }
  await shot(page, 'fb1-05-clip-menu');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('clip-menu-comment')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  // Copy timecode (tests keep the clipboard in memory, never touching yours).
  await page.mouse.click(v1b.x + 40 * 4, v1b.y + v1b.height / 2, { button: 'right' });
  await page.getByTestId('clip-menu-copy-timecode').click();
  expect(await app.evaluate(() => (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard)).toBe('00:00:01:10');
  // Show in media bin.
  await page.mouse.click(v1b.x + 40 * 4, v1b.y + v1b.height / 2, { button: 'right' });
  await page.getByTestId('clip-menu-reveal').click();
  await expect(page.locator(`[data-testid=media-item][data-media-id="${videoClip.mediaId}"]`)).toHaveAttribute('data-flash', 'true');
  // Duplicate goes right after the original when there is room.
  await page.mouse.click(v1b.x + 40 * 4, v1b.y + v1b.height / 2, { button: 'right' });
  await page.getByTestId('clip-menu-duplicate').click();
  await expect(page.getByTestId('clip')).toHaveCount(4);
  d = await doc(page);
  // Duplicate makes a new track right above with the copy at the same time.
  const vIdx = d.tracks.findIndex((t) => t.id === videoClip.trackId);
  expect(d.tracks[vIdx - 1].kind).toBe('video');
  expect(d.clips.find((c) => c.trackId === d.tracks[vIdx - 1].id)?.start).toBe(0);
  await page.keyboard.press('ControlOrMeta+z');
  // Add comment here: the playhead goes there and the comment box takes the keyboard.
  await page.mouse.click(v1b.x + 40 * 4, v1b.y + v1b.height / 2, { button: 'right' });
  await page.getByTestId('clip-menu-comment').click();
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await expect(page.getByTestId('timecode')).toHaveText('00:00:01:10');
  await page.keyboard.press('Escape');
  await dismissToasts(page);

  // ---- 10. Right-click the preview ----
  await clickRulerAt(page, 200);
  await page.getByTestId('preview').click({ button: 'right', position: { x: 60, y: 60 } });
  const pmenu = page.getByRole('menu', { name: 'Preview actions' });
  await expect(pmenu.getByRole('menuitem')).toHaveText([/^Play/, /Play range/, /Add comment at the playhead/, /Add caption at the playhead/, /Copy timecode/]);
  await shot(page, 'fb1-06-preview-menu');
  await page.keyboard.press('Escape');
  await expect(pmenu).toHaveCount(0);
  // The preview takes keyboard focus, and Shift+F10 opens the same menu.
  await page.getByTestId('preview').focus();
  await page.keyboard.press('Shift+F10');
  await expect(pmenu).toBeVisible();
  await page.getByTestId('preview-menu-caption').click();
  await expect(page.getByTestId('clip')).toHaveCount(4);
  d = await doc(page);
  const caption = d.clips.find((c) => !c.mediaId)!;
  expect(caption.start).toBe(200);
  // A caption's menu has Edit text instead of Show in media bin.
  await clipLoc(page, caption.id).click({ button: 'right', position: { x: 10, y: 8 } });
  for (const name of [/Split at the playhead/, /Duplicate/, /Add comment here/, /Copy timecode/, /Edit text/, /^Delete(?! and)/]) {
    await expect(page.getByRole('menu', { name: 'Clip actions' }).getByRole('menuitem', { name })).toHaveCount(1);
  }
  await expect(page.getByRole('menu', { name: 'Clip actions' }).getByRole('menuitem', { name: /Show in Media/ })).toHaveCount(0);
  await page.getByTestId('clip-menu-edit-text').click();
  await expect(page.getByTestId('text-clip-input')).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // ---- 11. Range comments: Shift+drag on the ruler ----
  const ruler = await box(page.getByTestId('ruler'));
  const rx = (f: number) => ruler.x + f * 4 + 2;
  const ry = ruler.y + ruler.height / 2;
  await page.keyboard.down('Shift');
  await page.mouse.move(rx(20), ry);
  await page.mouse.down();
  await page.mouse.move(rx(80), ry, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  const rangeBox = page.getByTestId('range-comment-box');
  await expect(rangeBox).toBeVisible();
  await expect(page.getByTestId('range-comment-label')).toHaveText('00:00:00:20 → 00:00:02:20');
  await expect(page.getByTestId('ruler-range')).toBeVisible();
  await expect(page.getByTestId('range-band')).toBeVisible();
  await expect(page.getByTestId('range-comment-input')).toBeFocused();
  await page.keyboard.type('Tighten this part for the ad.');
  // Comment or Marker: the switch and both buttons stay inside the box, with the longer button name too.
  await page.getByTestId('note-kind-marker').click();
  await expect(page.getByTestId('range-comment-submit')).toHaveText('Add marker');
  const outer = (await rangeBox.boundingBox())!;
  for (const id of ['note-kind-comment', 'range-comment-submit']) {
    const b = (await page.getByTestId(id).boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(outer.x + 4);
    expect(b.x + b.width).toBeLessThanOrEqual(outer.x + outer.width - 4);
  }
  await shot(page, 'fb1-07-range-marker-box');
  await page.getByTestId('note-kind-comment').click();
  await shot(page, 'fb1-07-range-comment-box');
  await page.keyboard.press('Enter');
  await expect(rangeBox).toHaveCount(0);
  d = await doc(page);
  expect(d.comments.at(-1)).toMatchObject({ clipId: videoClip.id, at: 20, end: 80, text: 'Tighten this part for the ad.' });
  await openPanel(page, 'comments');
  await expect(page.getByTestId('comment-card-time').last()).toHaveText('00:00:00:20 → 00:00:02:20');
  await expect(page.getByTestId('comment-range-bar')).toHaveCount(1);
  await expect(page.getByTestId('ruler-range')).toBeVisible(); // the selected range comment keeps its band
  await page.getByTestId('comment-marker').first().click();
  await expect(page.getByTestId('comment-popover-time')).toHaveText('00:00:00:20 → 00:00:02:20');
  await shot(page, 'fb1-08-range-comment');
  await page.keyboard.press('Escape');

  // Past the clip's end (Shift+drag; the range tool button is gone). The
  // range is kept whole: its start on the clip, its end on the clip under its last frame (the
  // caption added above, 0:06:20 on), in that caption's own frames.
  await page.keyboard.press('Escape');
  await page.keyboard.down('Shift');
  await page.mouse.move(rx(150), ry);
  await page.mouse.down();
  await page.mouse.move(rx(270), ry, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(rangeBox).not.toContainText('stops at the end of this clip');
  await expect(page.getByTestId('range-comment-label')).toHaveText('00:00:05:00 → 00:00:09:00');
  await expect(page.getByTestId('range-comment-span')).toContainText('testsrc-720p-8s.mp4 00:00:05:00 → Caption 00:00:09:00');
  await page.getByTestId('range-comment-input').fill('Swap this shot.');
  await page.getByTestId('range-comment-submit').click();
  d = await doc(page);
  const cap = d.clips.find((c) => c.id === caption.id)!;
  expect(cap.start).toBe(200);
  expect(d.comments.at(-1)).toMatchObject({ clipId: videoClip.id, at: 150, endClipId: caption.id, end: cap.in + 70, text: 'Swap this shot.' });

  // ---- Light theme ----
  await setTheme(page, 'light');
  await page.mouse.click(v1b.x + 40 * 4, v1b.y + v1b.height / 2, { button: 'right' });
  await expect(page.getByRole('menu', { name: 'Clip actions' })).toBeVisible();
  await shot(page, 'fb1-05-clip-menu-light');
  await page.keyboard.press('Escape');
  await page.keyboard.down('Shift');
  await page.mouse.move(rx(100), ry);
  await page.mouse.down();
  await page.mouse.move(rx(160), ry, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(rangeBox).toBeVisible();
  await shot(page, 'fb1-07-range-comment-box-light');
  await page.keyboard.press('Escape');
  await expect(rangeBox).toHaveCount(0);
  const s1 = center(await box(droppedLoc));
  await page.mouse.move(s1.x, s1.y);
  await page.mouse.down();
  await page.mouse.move(s1.x + 200, s1.y + 4, { steps: 6 });
  await shot(page, 'fb1-03-drag-ghost-light');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.getByTestId('preview').click({ button: 'right', position: { x: 60, y: 60 } });
  await page.getByTestId('preview-menu-copy-timecode').click();
  await expect(page.getByTestId('toast')).toHaveCount(1);
  await shot(page, 'fb1-04-toasts-tray-light');
  await dismissToasts(page);
  await setTheme(page, 'dark');

  // ---- 9. Fit: the whole timeline in view, short and long, and after the window is resized ----
  const fitsInView = async () => {
    const dd = await doc(page);
    const end = Math.max(...dd.clips.map((c) => c.start + c.out - c.in));
    const zoom = await page.getByTestId('zoom').evaluate((el) => Math.exp(Number((el as HTMLInputElement).value)));
    const mm = await metrics();
    return { left: mm.left, endPx: end * zoom, vis: mm.cw - HEAD_W };
  };
  for (let i = 0; i < 12; i++) await page.keyboard.press('='); // zoomed far in
  await page.getByTestId('fit').click();
  let f = await fitsInView();
  expect(f.left).toBe(0);
  expect(f.endPx).toBeLessThanOrEqual(f.vis);
  expect(f.endPx).toBeGreaterThan(f.vis * 0.85);
  const afterFit = await metrics();
  expect(afterFit.sw).toBeLessThanOrEqual(afterFit.cw + 1); // no horizontal scrollbar after Fit
  // A long timeline (an agent puts a clip 20 minutes in).
  expect(
    await applyAsAgent(page, { type: 'addClip', clip: { id: 'far', trackId: v2Track, mediaId: videoClip.mediaId, start: 36000, in: 0, out: 240 } }),
  ).toBeNull();
  await scroll.evaluate((el) => (el.scrollLeft = 500));
  await page.getByTestId('fit').click();
  f = await fitsInView();
  expect(f.left).toBe(0);
  expect(f.endPx).toBeLessThanOrEqual(f.vis);
  expect(f.endPx).toBeGreaterThan(f.vis * 0.85);
  await shot(page, 'fb1-09-fit-long');
  // After the window gets narrower, Fit fits the new width.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1100, 760));
  await expect.poll(async () => (await metrics()).cw).toBeLessThan(1100);
  await page.getByTestId('fit').click();
  f = await fitsInView();
  expect(f.endPx).toBeLessThanOrEqual(f.vis);
  expect(f.endPx).toBeGreaterThan(f.vis * 0.85);
  await shot(page, 'fb1-10-fit-after-resize');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1440, 900));

  expect(errors).toEqual([]);
});

test('the app is called Cutroom: name, menu, window title', async () => {
  const { app } = await launch('feedback1-name');
  const info = await app.evaluate(({ app: a, Menu, BrowserWindow }) => ({
    name: a.getName(),
    menu: Menu.getApplicationMenu()?.items[0]?.label,
    roles: Menu.getApplicationMenu()?.items[0]?.submenu?.items.map((i) => i.label) ?? [],
    title: BrowserWindow.getAllWindows().find((w) => w.isVisible())!.getTitle(),
  }));
  expect(info.name).toBe('Cutroom');
  expect(info.title).toContain('Cutroom');
  if (process.platform === 'darwin') {
    expect(info.menu).toBe('Cutroom');
    expect(info.roles).toContain('About Cutroom');
    expect(info.roles).toContain('Quit Cutroom');
  }
});

test('the local Cutroom.app (used by the `cutroom` command) carries the name macOS shows', async () => {
  test.skip(process.platform !== 'darwin', 'macOS only');
  // (Making the bundle the first time copies and signs Electron.app: a few seconds, off the worker's thread.)
  const exe = String((await run(process.execPath, [join(root, 'scripts', 'app-bundle.mjs')], { timeout: 120_000 })).stdout).trim();
  expect(exe).toContain('Cutroom.app');
  const plist = join(exe, '..', '..', 'Info.plist');
  expect(execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleName', plist], { encoding: 'utf8', timeout: 30_000 }).trim()).toBe('Cutroom');
  expect(execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist], { encoding: 'utf8', timeout: 30_000 }).trim()).toBe('dev.cutroom.app');
  // The same environment as every app a test starts (helpers.ts appEnv): this test used to build its
  // own without the speech-to-text test settings, so the app began the real first-launch setup (the
  // source download, then tar and cmake) in its data folder, and a file that setup wrote after the
  // test killed the app blocked the cleanup for minutes.
  const userData = join(tmpDir, 'user-data-bundle');
  const app = track(await electron.launch({ executablePath: exe, args: [join(root, 'out-e2e', 'main', 'index.js')], cwd: root, env: appEnv(userData) }));
  const info = await app.evaluate(({ app: a }) => ({ name: a.getName(), exec: process.execPath, userData: a.getPath('userData') }));
  expect(info.name).toBe('Cutroom');
  expect(info.exec).toContain('Cutroom.app');
  expect(info.userData).toBe(userData);
  // No speech-to-text setup of its own: the test cache is used, offline, and nothing is fetched or built here.
  const page = await app.firstWindow();
  await expect(page.getByTestId('timeline')).toBeVisible();
  const stt = await page.evaluate(() => (window as unknown as { cutroom: { sttStatus(): Promise<{ state: string; model: string }> } }).cutroom.sttStatus());
  expect(stt).toMatchObject({ state: 'ready', model: 'tiny.en' });
  expect(existsSync(join(userData, 'stt'))).toBe(false);
});
