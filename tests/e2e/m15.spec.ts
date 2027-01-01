import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Locator, type Page } from '@playwright/test';
import { addTextClip, applyAsAgent, clickRulerAt, deselectAll, dismissToasts, doc, dragBy, expect, exportAsPreviewed, fixture, launch, meanDiff, openTool, previewRgb, root, setTheme, shot, stubDialogs, test, waitForVideo } from './helpers';

/** Editing basics, one test per feature. Screenshots m15-* in dark and light. */

const clipLoc = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const box = async (l: Locator) => (await l.boundingBox())!;
const settle = (page: Page) => page.waitForTimeout(350);

/** Import the test video (placed at 0 on Video) and cut it into three clips: 0-80, 80-160, 160-240. */
async function threeClips(page: Page) {
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await waitForVideo(page);
  for (const f of [80, 160]) {
    await page.keyboard.press('Escape');
    await clickRulerAt(page, f);
    await page.keyboard.press('s');
  }
  await expect(page.getByTestId('clip')).toHaveCount(3);
  await page.keyboard.press('Escape');
  await dismissToasts(page);
  const clips = [...(await doc(page)).clips].sort((x, y) => x.start - y.start);
  return clips.map((c) => c.id) as [string, string, string];
}

const selectedIds = (page: Page) =>
  page.locator('[data-testid=clip][aria-selected=true]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.clipId));

test('1. selection: Cmd and Shift click, marquee, group move, copy and paste, duplicate, select all', async () => {
  const { app, page, errors } = await launch('m15-select');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  const [a, b, c] = await threeClips(page);

  // Cmd click adds, Shift click takes away again.
  await clipLoc(page, a).click({ position: { x: 30, y: 20 } });
  await clipLoc(page, c).click({ position: { x: 30, y: 20 }, modifiers: ['ControlOrMeta'] });
  expect((await selectedIds(page)).sort()).toEqual([a, c].sort());
  await expect(page.getByTestId('clip-identity-name')).toHaveText('2 clips selected');
  await clipLoc(page, c).click({ position: { x: 30, y: 20 }, modifiers: ['Shift'] });
  expect(await selectedIds(page)).toEqual([a]);
  await clipLoc(page, c).click({ position: { x: 30, y: 20 }, modifiers: ['Shift'] });
  expect((await selectedIds(page)).sort()).toEqual([a, c].sort());

  // Drag the group onto a second video track: both move, as one undo step.
  await page.getByTestId('add-track').click();
  await page.getByTestId('add-track-video').click();
  const v2 = (await doc(page)).tracks.filter((t) => t.kind === 'video')[1].id;
  const ac = await box(clipLoc(page, a));
  const v2Lane = await box(page.locator(`[data-testid=track][data-track-id="${v2}"] .lane`));
  await page.mouse.move(ac.x + 30, ac.y + ac.height / 2);
  await page.mouse.down();
  await page.mouse.move(ac.x + 30, v2Lane.y + v2Lane.height / 2, { steps: 8 });
  await expect(page.getByTestId('clip-ghost')).toHaveCount(2);
  await shot(page, 'm15-1-group-drag');
  await page.mouse.up();
  let d = await doc(page);
  expect(d.clips.filter((x) => x.trackId === v2).map((x) => x.id).sort()).toEqual([a, c].sort());
  expect(d.clips.find((x) => x.id === a)!.start).toBe(0);
  expect(d.clips.find((x) => x.id === c)!.start).toBe(160);
  await page.keyboard.press('ControlOrMeta+z');
  d = await doc(page);
  expect(d.clips.filter((x) => x.trackId === v2)).toHaveLength(0);

  // Marquee: a box from empty Captions space down across the first two clips selects them.
  const capLane = await box(page.locator('[data-testid=track][data-track-kind=captions] .lane'));
  const ruler = await box(page.getByTestId('ruler'));
  const bBox = await box(clipLoc(page, b));
  await page.mouse.move(ruler.x + 10 * 4, capLane.y + 6);
  await page.mouse.down();
  await page.mouse.move(ruler.x + 120 * 4, bBox.y + bBox.height / 2, { steps: 8 });
  await expect(page.getByTestId('marquee')).toBeVisible();
  await shot(page, 'm15-1-marquee');
  await page.mouse.up();
  await expect(page.getByTestId('marquee')).toHaveCount(0);
  expect((await selectedIds(page)).sort()).toEqual([a, b].sort());

  // Copy and paste at the playhead (End puts it just after the last frame).
  await page.keyboard.press('ControlOrMeta+c');
  await page.keyboard.press('End');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByTestId('clip')).toHaveCount(5);
  d = await doc(page);
  const pasted = d.clips.filter((x) => ![a, b, c].includes(x.id)).sort((x, y) => x.start - y.start);
  expect(pasted.map((x) => x.start)).toEqual([240, 320]);
  expect((await selectedIds(page)).sort()).toEqual(pasted.map((x) => x.id).sort()); // the copies are selected
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(3);

  // Duplicate (Cmd+D) puts copies on a new track right above, at the same times (one undo step).
  await dismissToasts(page);
  await clipLoc(page, a).click({ position: { x: 30, y: 20 } });
  await clipLoc(page, b).click({ position: { x: 30, y: 20 }, modifiers: ['ControlOrMeta'] });
  const before = (await doc(page)).tracks.length;
  await page.keyboard.press('ControlOrMeta+d');
  await expect(page.getByTestId('clip')).toHaveCount(5);
  d = await doc(page);
  expect(d.tracks.length).toBe(before + 1);
  const copies = d.clips.filter((x) => ![a, b, c].includes(x.id));
  expect(copies.map((x) => x.start).sort((p, q) => p - q)).toEqual([0, 80]);
  expect(new Set(copies.map((x) => x.trackId)).size).toBe(1);
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).tracks.length).toBe(before);
  await expect(page.getByTestId('clip')).toHaveCount(3);

  // Select all, then delete everything as one undo step.
  await page.keyboard.press('ControlOrMeta+a');
  expect(await selectedIds(page)).toHaveLength(3);
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('clip')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(3);

  // Select all on a track, from the track menu.
  await page.keyboard.press('Escape');
  await page.locator('[data-testid=track][data-track-kind=video]').first().getByTestId('track-menu').click();
  await page.getByTestId('track-select-all').click();
  expect(await selectedIds(page)).toHaveLength(3);
  await setTheme(page, 'light');
  await shot(page, 'm15-1-selection-light');
  await setTheme(page, 'dark');
  await shot(page, 'm15-1-selection');

  expect(errors).toEqual([]);
});

/** Move a clip on its track (through the test hook, as an agent would). */
async function applyAsAgentMove(page: Page, clipId: string, start: number) {
  const d = await doc(page);
  const clip = d.clips.find((x) => x.id === clipId)!;
  return applyAsAgent(page, { type: 'moveClip', clipId, trackId: clip.trackId, start });
}

test('2. ripple delete, close gaps, slip and replace', async () => {
  const { app, page, errors } = await launch('m15-ripple');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  const [a, b, c] = await threeClips(page);
  const start = async (id: string) => (await doc(page)).clips.find((x) => x.id === id)?.start;

  // Shift+Delete ripples: the clip after moves left into the gap. One undo puts it back.
  await clipLoc(page, b).click({ position: { x: 30, y: 20 } });
  await page.keyboard.press('Shift+Delete');
  await expect(clipLoc(page, b)).toHaveCount(0);
  expect(await start(c)).toBe(80);
  await page.keyboard.press('ControlOrMeta+z');
  expect(await start(c)).toBe(160);

  // Delete: nothing else is on any track there, so the empty time closes too.
  await clipLoc(page, b).click({ position: { x: 30, y: 20 } });
  await page.keyboard.press('Delete');
  expect(await start(c)).toBe(80);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clipLoc(page, b)).toHaveCount(1);
  // A gap made by moving a clip: the track menu closes it.
  await clipLoc(page, c).click({ position: { x: 30, y: 20 } });
  expect(await applyAsAgentMove(page, c, 200)).toBeNull();
  await page.locator('[data-testid=track][data-track-kind=video]').first().getByTestId('track-menu').click();
  await shot(page, 'm15-2-close-gaps-menu');
  await page.getByTestId('track-close-gaps').click();
  expect(await start(c)).toBe(160);
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  expect(await start(c)).toBe(160);

  // Option-drag slips: the clip stays, the footage inside it moves; a readout shows by how much.
  const ab = await box(clipLoc(page, a));
  await page.keyboard.down('Alt');
  await page.mouse.move(ab.x + ab.width / 2, ab.y + ab.height / 2);
  await page.mouse.down();
  await page.mouse.move(ab.x + ab.width / 2 - 40, ab.y + ab.height / 2, { steps: 6 });
  await expect(page.getByTestId('slip-readout')).toContainText('Footage +10 f');
  await shot(page, 'm15-2-slip');
  await page.mouse.up();
  await page.keyboard.up('Alt');
  let d = await doc(page);
  expect(d.clips.find((x) => x.id === a)).toMatchObject({ start: 0, in: 10, out: 90 });
  // Option+arrow slips one frame on a focused clip.
  await clipLoc(page, a).focus();
  await page.keyboard.press('Alt+ArrowRight');
  d = await doc(page);
  expect(d.clips.find((x) => x.id === a)).toMatchObject({ in: 11, out: 91 });

  // Replace keeps the clip's place and length.
  await stubDialogs(app, { open: [join(root, 'tests', 'fixtures', 'bars-360p-3s.mp4')] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await clipLoc(page, b).click({ button: 'right', position: { x: 30, y: 20 } });
  await shot(page, 'm15-2-replace-menu');
  await page.getByTestId('clip-menu-replace').click();
  // Replace… opens its sheet: pick the file from Media; the clip keeps its length.
  await page.getByTestId('replace-from-media').click(); // (a page of the sheet)
  // The page opens in its search field: a word with no match says so, Escape empties it, Enter takes the first match.
  const find = page.getByTestId('replace-search');
  await expect(find).toBeFocused();
  await find.fill('zzz');
  await expect(page.getByTestId('replace-no-match')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(find).toHaveValue('');
  await page.keyboard.type('BARS 3s');
  await expect(page.getByTestId('replace-media')).toHaveCount(1);
  await shot(page, 'm15-2b-replace-search');
  await page.keyboard.press('Enter');
  d = await doc(page);
  const barsId = d.media.find((m) => m.name.startsWith('bars'))!.id;
  expect(d.clips.find((x) => x.id === b)).toMatchObject({ mediaId: barsId, start: 80 });
  const rb = d.clips.find((x) => x.id === b)!;
  expect(rb.out - rb.in).toBe(80);
  await setTheme(page, 'light');
  await clipLoc(page, a).click({ button: 'right', position: { x: 30, y: 20 } });
  await shot(page, 'm15-2-replace-menu-light');
  await page.keyboard.press('Escape');

  expect(errors).toEqual([]);
});

test('3. J/K/L shuttle, in and out marks, play the marked range', async () => {
  const { app, page, errors } = await launch('m15-jkl');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  const frameNow = () => page.evaluate(() => Number(document.querySelector('[data-testid=preview-stage]')?.getAttribute('data-frame')));
  const play = page.getByTestId('play');

  // L plays; each L doubles the speed; K stops.
  await clickRulerAt(page, 0);
  await page.keyboard.press('l');
  await expect(play).toHaveAttribute('data-playing', 'true');
  await expect(page.getByTestId('play-rate')).toHaveCount(0); // normal speed shows no badge
  await page.keyboard.press('l');
  await expect(page.getByTestId('play-rate')).toHaveText('2×');
  await page.keyboard.press('l');
  await expect(page.getByTestId('play-rate')).toHaveText('4×');
  await page.keyboard.press('k');
  await expect(play).toHaveAttribute('data-playing', 'false');
  // J plays backwards.
  await clickRulerAt(page, 200);
  await page.keyboard.press('j');
  await expect(page.getByTestId('play-rate')).toHaveText('back 1×');
  await expect.poll(frameNow).toBeLessThan(195);
  await page.keyboard.press('j');
  await expect(page.getByTestId('play-rate')).toHaveText('back 2×');
  await page.keyboard.press('k');
  await expect(play).toHaveAttribute('data-playing', 'false');

  // I and O mark a range; it shows on the ruler.
  await clickRulerAt(page, 30);
  await page.keyboard.press('i');
  await clickRulerAt(page, 90);
  await page.keyboard.press('o');
  await expect(page.getByTestId('mark-in')).toBeVisible();
  await expect(page.getByTestId('mark-out')).toBeVisible();
  const band = await box(page.getByTestId('ruler-marks'));
  expect(Math.round(band.width)).toBe(61 * 4); // out is exclusive: frame 90 is inside
  await shot(page, 'm15-3-marks');

  // / plays only the marked range and stops at its end.
  await page.keyboard.press('/');
  await expect(play).toHaveAttribute('data-playing', 'true');
  await expect(play).toHaveAttribute('data-playing', 'false', { timeout: 8000 });
  expect(await frameNow()).toBe(90);

  // The Comment button (or C) opens the composer as a range comment over the marked range straight away.
  await page.getByTestId('timeline-comment').click();
  await expect(page.getByTestId('composer-time')).toHaveText('00:00:01:00 → 00:00:03:01');
  await shot(page, 'm15-3-comment-marked-range');
  await page.keyboard.press('Escape');

  await setTheme(page, 'light');
  await shot(page, 'm15-3-marks-light');
  // Option+X clears the marks.
  await page.keyboard.press('Alt+x');
  await expect(page.getByTestId('mark-in')).toHaveCount(0);
  await expect(page.getByTestId('ruler-marks')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('4. audio: volume and fades, mute and solo, detach, waveforms', async () => {
  const { app, page, errors } = await launch('m15-audio');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture, join(root, 'tests', 'fixtures', 'tone-2s.wav')], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await waitForVideo(page);
  let d = await doc(page);
  const kind = (trackId: string) => d.tracks.find((t) => t.id === trackId)!.kind;
  const video = d.clips.find((c) => kind(c.trackId) === 'video')!;
  const gainOf = (id: string) => page.evaluate((cid) => document.querySelector(`[data-testid=preview-stage] :is(video, audio)[data-clip-id="${cid}"]`)?.getAttribute('data-gain'), id);
  await clickRulerAt(page, 100);

  // Volume: 0 to 200% in the inspector, shown with dB; the preview's gain follows.
  await clipLoc(page, video.id).click({ position: { x: 300, y: 30 } });
  await openTool(page, 'volume');
  const vol = page.getByTestId('clip-volume');
  await vol.focus();
  await page.keyboard.press('End');
  await expect(page.getByTestId('clip-volume-value')).toHaveText('200% · +6.0 dB');
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === video.id)?.volume).toBe(2);
  await expect.poll(() => gainOf(video.id)).toBe('2.000');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => gainOf(video.id)).toBe('1.000');

  // Fades: drag the round handle on the clip's top corner.
  await clipLoc(page, video.id).click({ position: { x: 300, y: 30 } });
  const fin = await box(clipLoc(page, video.id).getByTestId('fade-in-handle'));
  await page.mouse.move(fin.x + fin.width / 2, fin.y + fin.height / 2);
  await page.mouse.down();
  await page.mouse.move(fin.x + fin.width / 2 + 30 * 4, fin.y + fin.height / 2, { steps: 6 });
  await expect(page.getByTestId('fade-readout')).toHaveText('Fade in 1.00 s');
  await page.mouse.up();
  expect((await doc(page)).clips.find((c) => c.id === video.id)?.fadeIn).toBe(30);
  await expect(clipLoc(page, video.id).getByTestId('fade-in-ramp')).toBeVisible();
  await clickRulerAt(page, 15); // halfway through the fade
  await expect.poll(() => gainOf(video.id)).toBe('0.500');
  await clickRulerAt(page, 100);

  // Mute and solo.
  const videoTrack = page.locator('[data-testid=track][data-track-kind=video]').first();
  const audioTrack = page.locator('[data-testid=track][data-track-kind=audio]').first();
  await videoTrack.getByTestId('track-mute').click();
  await expect.poll(() => gainOf(video.id)).toBe('0.000');
  await videoTrack.getByTestId('track-mute').click();
  await expect.poll(() => gainOf(video.id)).toBe('1.000');
  await audioTrack.getByTestId('track-solo').click();
  await expect(audioTrack.getByTestId('track-solo')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => gainOf(video.id)).toBe('0.000'); // not the solo track
  await audioTrack.getByTestId('track-solo').click();
  await expect.poll(() => gainOf(video.id)).toBe('1.000');

  // Detach: the sound goes to an audio track with room (here a new one), the video clip goes quiet.
  await clipLoc(page, video.id).click({ button: 'right', position: { x: 300, y: 30 } });
  await page.getByTestId('clip-menu-detach-audio').click();
  d = await doc(page);
  const sound = d.clips.find((c) => c.mediaId === video.mediaId && kind(c.trackId) === 'audio')!;
  expect(sound).toMatchObject({ start: 0, in: 0, out: 240, fadeIn: 30 });
  expect(d.tracks.filter((t) => t.kind === 'audio')).toHaveLength(2);
  expect(d.clips.find((c) => c.id === video.id)).toMatchObject({ audioDetached: true });
  await expect.poll(() => gainOf(video.id)).toBe('0.000');
  await expect.poll(() => gainOf(sound.id)).toBe('1.000');
  // Waveforms on the audio clips.
  await expect(clipLoc(page, sound.id).getByTestId('waveform')).toBeVisible();
  await clipLoc(page, sound.id).click({ position: { x: 400, y: 20 } });
  await shot(page, 'm15-4-audio');
  await setTheme(page, 'light');
  await shot(page, 'm15-4-audio-light');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await doc(page)).clips.some((c) => c.id === sound.id)).toBe(false);

  expect(errors).toEqual([]);
});

test('5. speed, reverse and freeze frame, matching the preview', async () => {
  const { app, page, errors } = await launch('m15-speed');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  const clipId = (await doc(page)).clips[0].id;
  /** The source time the preview's video shows for a clip (seconds). */
  const shownAt = (id: string) =>
    page.evaluate((cid) => (document.querySelector(`[data-testid=preview-stage] video[data-clip-id="${cid}"]`) as HTMLVideoElement | null)?.currentTime ?? -1, id);

  // 2x: the clip takes half the time, and frame 60 shows source frame 120 (4 s in).
  await clipLoc(page, clipId).click({ position: { x: 300, y: 30 } });
  await openTool(page, 'speed');
  await page.getByTestId('speed-preset-2').click();
  let d = await doc(page);
  expect(d.clips[0]).toMatchObject({ in: 0, out: 240, length: 120 });
  await expect(clipLoc(page, clipId).getByTestId('speed-tag')).toHaveText('2×');
  await clickRulerAt(page, 60);
  await expect.poll(() => shownAt(clipId)).toBeCloseTo((120 + 0.5) / 30, 2);
  // While playing, the element runs at twice the speed (pitch kept by the browser).
  await clickRulerAt(page, 0);
  await page.keyboard.press('Space');
  await expect
    .poll(() => page.evaluate((cid) => (document.querySelector(`[data-testid=preview-stage] video[data-clip-id="${cid}"]`) as HTMLVideoElement).playbackRate, clipId))
    .toBe(2);
  await page.keyboard.press('Space');
  await shot(page, 'm15-5-speed');
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).clips[0].length).toBeUndefined();

  // Reverse: the first frame shows the source's last frame.
  await clipLoc(page, clipId).click({ button: 'right', position: { x: 300, y: 30 } });
  await page.getByTestId('clip-menu-reverse').click();
  expect((await doc(page)).clips[0].reverse).toBe(true);
  await clickRulerAt(page, 0);
  // Until its reversed copy is ready it shows the right frames by stepping; then it plays the copy forwards.
  const proxyEl = page.locator(`[data-testid=preview-stage] video[data-clip-id="${clipId}"][data-proxy=reverse]`);
  await expect(proxyEl).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByTestId('preparing-reverse')).toHaveCount(0);
  await expect(clipLoc(page, clipId).getByTestId('reverse-preparing')).toHaveCount(0);
  await expect.poll(() => shownAt(clipId)).toBeCloseTo(0.5 / 30, 2); // copy frame 0 = source frame 239
  await page.keyboard.press('Space');
  await expect.poll(() => proxyEl.evaluate((v) => (v as HTMLVideoElement).paused)).toBe(false); // really playing, not stepping
  await page.keyboard.press('Space');
  await page.keyboard.press('ControlOrMeta+z');

  // Freeze frame at the playhead: a 2-second still of frame 60, the rest moves right.
  await clickRulerAt(page, 60);
  await clipLoc(page, clipId).click({ button: 'right', position: { x: 300, y: 30 } });
  await page.getByTestId('clip-menu-freeze').click();
  d = await doc(page);
  const hold = d.clips.find((c) => c.hold)!;
  expect(hold).toMatchObject({ start: 60, in: 60, out: 61, length: 60 });
  expect(d.clips.map((c) => [c.start, c.start + (c.length ?? c.out - c.in)]).sort((a, b) => a[0] - b[0])).toEqual([
    [0, 60],
    [60, 120],
    [120, 300],
  ]);
  await expect(clipLoc(page, hold.id).getByTestId('speed-tag')).toHaveText('Freeze');
  for (const f of [65, 110]) {
    await clickRulerAt(page, f);
    await expect.poll(() => shownAt(hold.id)).toBeCloseTo((60 + 0.5) / 30, 2); // the same frame all along
  }
  await clipLoc(page, hold.id).click({ position: { x: 40, y: 30 } });
  await page.getByTestId('clip-identity').click();
  await expect(page.getByTestId('clip-freeze')).toBeVisible();
  await shot(page, 'm15-5-freeze');
  await page.keyboard.press('Escape');
  await setTheme(page, 'light');
  await shot(page, 'm15-5-freeze-light');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(1);

  expect(errors).toEqual([]);
});

test('6. picture: blur fill, fit and fill, images, text, on-screen move and scale, duplicate to a new track', async () => {
  const { app, page, errors } = await launch('m15-frame');
  await setTheme(page, 'dark');
  const fx = (name: string) => join(root, 'tests', 'fixtures', name);
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  await stubDialogs(app, { open: [fx('rotated-phone-3s.mp4'), fx('logo-400x200.png')] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(3);
  await expect(page.getByTestId('media-item').filter({ hasText: 'logo' })).toContainText('Image');

  // A 9:16 phone clip in this 16:9 project leaves gaps: the blurred background fills them.
  await page.getByTestId('media-item').filter({ hasText: 'rotated' }).getByTestId('add-to-timeline').click();
  let d = await doc(page);
  const phone = d.clips.find((c) => c.start === 240)!;
  await clickRulerAt(page, 260);
  await clipLoc(page, phone.id).click({ position: { x: 40, y: 30 } });
  await openTool(page, 'background');
  await page.getByTestId('clip-background-blur').click();
  expect((await doc(page)).clips.find((c) => c.id === phone.id)?.background).toEqual({ kind: 'blur' });
  const bgVisible = () => page.evaluate((id) => (document.querySelector(`[data-testid=preview-stage] canvas[data-clip-id="${id}"]`) as HTMLElement | null)?.style.visibility, phone.id);
  await expect.poll(bgVisible).toBe('visible');
  await shot(page, 'm15-6-blur-fill');
  // Fill covers the frame, so there is nothing to fill behind it.
  await openTool(page, 'position');
  await page.getByTestId('clip-fill').click();
  await expect.poll(bgVisible).toBe('hidden');
  await page.keyboard.press('ControlOrMeta+z');

  // An image on a second video track, dropped at 0. The higher track draws in front.
  await page.getByTestId('add-track').click();
  await page.getByTestId('add-track-video').click();
  d = await doc(page);
  const v2 = d.tracks.filter((t) => t.kind === 'video')[1];
  await page.locator('[data-testid=track]').filter({ has: page.locator(`[data-track-id="${v2.id}"]`) }).count();
  await page.getByTestId('track').nth(2).getByTestId('track-menu').click(); // Video 2 sits under Video: move it up
  await page.getByTestId('track-up').click();
  // (With a tool sheet open the media list is short: on Linux, where the menu bar takes part of the
  // window, the third file is scrolled out of sight. Scrolled to, as a person would.)
  await page.getByTestId('media-item').filter({ hasText: 'logo' }).scrollIntoViewIfNeeded();
  const row = await box(page.getByTestId('media-item').filter({ hasText: 'logo' }));
  const lane2 = await box(page.locator(`[data-testid=track][data-track-id="${v2.id}"] .lane`));
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
  await page.mouse.down();
  // The drag starts (the lanes that take an image light up), then goes to the lane; let go once the
  // lane shows the drop. (On Linux a drag starts and is answered a moment after the mouse moved:
  // moves made before it had started were lost, and the drop with them.)
  const lane2El = page.locator(`[data-testid=track][data-track-id="${v2.id}"] .lane`);
  await page.mouse.move(lane2.x + 100, lane2.y - 80, { steps: 6 });
  await expect(lane2El).toHaveAttribute('data-drop', /ok|here/);
  await page.mouse.move(lane2.x + 200, lane2.y + lane2.height / 2, { steps: 8 });
  await expect(lane2El).toHaveAttribute('data-drop', 'here');
  await page.mouse.up();
  await expect.poll(async () => (await doc(page)).clips.some((c) => c.trackId === v2.id)).toBe(true);
  d = await doc(page);
  const logo = d.clips.find((c) => c.trackId === v2.id)!;
  expect(logo).toMatchObject({ start: 0, in: 0, out: 150 }); // a still gets 5 seconds
  await clickRulerAt(page, 30);
  const z = (sel: string) => page.evaluate((q) => Number((document.querySelector(q) as HTMLElement).style.zIndex), sel);
  expect(await z(`[data-testid=preview-stage] img[data-clip-id="${logo.id}"]`)).toBeGreaterThan(await z(`[data-testid=preview-stage] video[data-clip-id="${d.clips.find((c) => c.start === 0 && c.mediaId !== logo.mediaId)!.id}"]`));

  // On screen: click the image in the preview to select it (and its clip), drag to move, a corner to scale.
  const stage = await box(page.getByTestId('preview-stage'));
  const k = stage.width / 1280;
  // (The still must be drawn before it can be clicked.)
  await expect.poll(() => page.evaluate((id) => (document.querySelector(`[data-testid=preview-stage] img[data-clip-id="${id}"]`) as HTMLImageElement | null)?.complete ?? false, logo.id)).toBe(true);
  await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
  await expect(clipLoc(page, logo.id)).toHaveAttribute('aria-selected', 'true');
  const sel = page.getByTestId('stage-selection');
  await expect(sel).toBeVisible();
  const sb = await box(sel);
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await page.mouse.down();
  await page.mouse.move(sb.x + sb.width / 2 + 200 * k, sb.y + sb.height / 2 - 100 * k, { steps: 8 });
  await shot(page, 'm15-6-on-screen-move');
  await page.mouse.up();
  let t = (await doc(page)).clips.find((c) => c.id === logo.id)!.transform!;
  expect(Math.abs(t.x - 200)).toBeLessThan(3);
  expect(Math.abs(t.y + 100)).toBeLessThan(3);
  // Snapping: dragged back near the centre, it lands on the centre lines exactly.
  const sb2 = await box(sel);
  await page.mouse.move(sb2.x + sb2.width / 2, sb2.y + sb2.height / 2);
  await page.mouse.down();
  await page.mouse.move(sb2.x + sb2.width / 2 - 198 * k, sb2.y + sb2.height / 2 + 102 * k, { steps: 8 });
  await expect(page.getByTestId('stage-guide')).toHaveCount(2);
  await page.mouse.up();
  // (a placement back at its defaults is no edit, so the transform may be gone.)
  const centred = (await doc(page)).clips.find((c) => c.id === logo.id)!.transform;
  expect([centred?.x ?? 0, centred?.y ?? 0]).toEqual([0, 0]);
  // Scale from a corner.
  const se = await box(page.getByTestId('stage-handle-se'));
  await page.mouse.move(se.x + se.width / 2, se.y + se.height / 2);
  await page.mouse.down();
  await page.mouse.move(se.x + se.width / 2 + 100 * k, se.y + se.height / 2 + 50 * k, { steps: 6 });
  await page.mouse.up();
  t = (await doc(page)).clips.find((c) => c.id === logo.id)!.transform!;
  expect(t.scale).toBeGreaterThan(1.2);
  // Arrow keys nudge 1 px, Shift+arrow 10 px, with the preview focused.
  await page.getByTestId('preview').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  t = (await doc(page)).clips.find((c) => c.id === logo.id)!.transform!;
  expect([t.x, t.y]).toEqual([1, 10]);

  // Text: a title on a new text track, moved on screen.
  await deselectAll(page);
  await page.getByTestId('add-title').click();
  d = await doc(page);
  const textTrack = d.tracks.find((tr) => tr.kind === 'text')!;
  const title = d.clips.find((c) => c.trackId === textTrack.id)!;
  expect(title.text).toBe('Text');
  await expect(page.locator(`[data-testid=preview-stage] .preview-text.title[data-clip-id="${title.id}"]`)).toBeVisible();
  await expect(sel).toHaveAttribute('data-clip-id', title.id); // the new text is selected on screen too
  const tb = await box(sel);
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  await page.mouse.down();
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2 + 300 * k, { steps: 8 });
  await page.mouse.up();
  expect(Math.abs((await doc(page)).clips.find((c) => c.id === title.id)!.transform!.y - 300)).toBeLessThan(10); // may snap to the safe area
  await shot(page, 'm15-6-text-and-image');
  await setTheme(page, 'light');
  await shot(page, 'm15-6-text-and-image-light');
  await setTheme(page, 'dark');

  // Duplicate (Cmd+D): a new track of the same kind right above, copy at the same time, one undo step.
  await clipLoc(page, logo.id).click({ position: { x: 20, y: 20 } });
  const tracksBefore = (await doc(page)).tracks.length;
  await page.keyboard.press('ControlOrMeta+d');
  d = await doc(page);
  expect(d.tracks.length).toBe(tracksBefore + 1);
  const v2Index = d.tracks.findIndex((tr) => tr.id === v2.id);
  const above = d.tracks[v2Index - 1];
  expect(above.kind).toBe('video');
  expect(d.clips.find((c) => c.trackId === above.id)).toMatchObject({ start: logo.start, mediaId: logo.mediaId });
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).tracks.length).toBe(tracksBefore);

  expect(errors).toEqual([]);
});

/** Mean colourfulness (max minus min channel, 0 to 255) of what the preview shows right now. */
async function previewColourfulness(page: Page): Promise<number> {
  const png = (await page.getByTestId('preview-stage').screenshot()).toString('base64');
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
    return sum / (d.length / 4);
  }, png);
}

test('7. adjust and filters, as the preview shows them', async () => {
  const { app, page, errors } = await launch('m15-adjust');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  const clipId = (await doc(page)).clips[0].id;
  await clickRulerAt(page, 30);
  await waitForVideo(page);
  const colourful = await previewColourfulness(page);
  expect(colourful).toBeGreaterThan(60); // the test pattern is very colourful

  await clipLoc(page, clipId).click({ position: { x: 300, y: 30 } });
  await openTool(page, 'filters');
  await page.getByTestId('filter-mono').click();
  expect((await doc(page)).clips[0]).toMatchObject({ filter: 'mono', adjust: { saturation: 0 } });
  await expect.poll(() => page.evaluate((id) => (document.querySelector(`[data-testid=preview-stage] video[data-clip-id="${id}"]`) as HTMLElement).style.filter, clipId)).toContain('url(');
  await expect.poll(() => previewColourfulness(page)).toBeLessThan(6); // black and white on screen
  await shot(page, 'm15-7-mono');

  // A hand change (warmer) turns the filter into Custom values; None resets.
  await openTool(page, 'adjust');
  const temp = page.getByTestId('clip-temperature');
  await temp.focus();
  await page.keyboard.press('End');
  // (Arrow and End presses are saved once they pause: one change for a burst.)
  await expect.poll(async () => (await doc(page)).clips[0].filter).toBeUndefined();
  await expect(page.getByTestId('tool-adjust')).toHaveAttribute('data-changed', 'true');
  await openTool(page, 'filters');
  await page.getByTestId('filter-vivid').click();
  await expect.poll(() => previewColourfulness(page)).toBeGreaterThan(colourful);
  await setTheme(page, 'light');
  await shot(page, 'm15-7-vivid-light');
  await page.getByTestId('filter-none').click();
  expect((await doc(page)).clips[0].adjust).toBeUndefined();

  expect(errors).toEqual([]);
});

test('8. transitions: crossfade and fades to and from black, with length handles', async () => {
  const { app, page, errors } = await launch('m15-transitions');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  await clickRulerAt(page, 120);
  await page.keyboard.press('s');
  await page.keyboard.press('Escape');
  const [a, b] = [...(await doc(page)).clips].sort((x, y) => x.start - y.start);
  const style = (id: string) =>
    page.evaluate((cid) => {
      const v = document.querySelector(`[data-testid=preview-stage] video[data-clip-id="${cid}"]`) as HTMLVideoElement;
      return { visible: v.style.visibility, opacity: Number(v.style.opacity), filter: v.style.filter, z: Number(v.style.zIndex), t: v.currentTime };
    }, id);

  // Crossfade: the later clip shows half a second early, fading in over the earlier one, from its own earlier footage.
  await clipLoc(page, b.id).click({ button: 'right', position: { x: 60, y: 30 } });
  await page.getByTestId('clip-menu-crossfade').click();
  expect((await doc(page)).clips.find((c) => c.id === b.id)?.transitionIn).toEqual({ kind: 'crossfade', length: 15 });
  await expect(page.getByTestId('transition-in')).toBeVisible();
  await clickRulerAt(page, 112);
  await expect.poll(async () => (await style(b.id)).visible).toBe('visible');
  const sb = await style(b.id);
  expect(sb.opacity).toBeCloseTo(0.5, 2);
  expect(sb.z).toBeGreaterThan((await style(a.id)).z); // drawn over the outgoing clip
  await expect.poll(async () => (await style(b.id)).t).toBeCloseTo((112 + 0.5) / 30, 2); // footage from before its in point
  expect((await style(a.id)).visible).toBe('visible');
  await shot(page, 'm15-8-crossfade');

  // Drag the bar's outer end to make it longer.
  const handle = await box(page.getByTestId('transition-in-handle'));
  await dragBy(page, handle, -10 * 4);
  expect((await doc(page)).clips.find((c) => c.id === b.id)?.transitionIn?.length).toBe(25);

  // Fade to black at the end.
  await clipLoc(page, b.id).click({ button: 'right', position: { x: 60, y: 30 } });
  await page.getByTestId('clip-menu-fade-out').click();
  await clickRulerAt(page, 239);
  await expect.poll(async () => (await style(b.id)).filter).toContain('brightness(0.0625)');
  await setTheme(page, 'light');
  await shot(page, 'm15-8-transitions-light');

  // Moving the clip away drops the crossfade (nothing touches it any more); one undo brings it back.
  await clipLoc(page, b.id).click({ button: 'right', position: { x: 60, y: 30 } });
  await page.getByTestId('clip-menu-remove-transitions').click();
  expect((await doc(page)).clips.find((c) => c.id === b.id)?.transitionIn).toBeUndefined();
  await page.keyboard.press('ControlOrMeta+z');
  expect((await doc(page)).clips.find((c) => c.id === b.id)?.transitionIn?.kind).toBe('crossfade');

  expect(errors).toEqual([]);
});

test('9. caption styles: looks, highlight, one line, saved looks, drag on screen', async () => {
  const { app, page, errors } = await launch('m15-style');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  await clickRulerAt(page, 30);
  await addTextClip(page, 'caption');
  const cap = (await doc(page)).clips.find((c) => !c.mediaId)!;
  const input = page.getByTestId('text-clip-input');
  await input.fill('Watch *this* part');
  await input.press('Enter');
  const el = page.locator(`[data-testid=preview-stage] .preview-text[data-clip-id="${cap.id}"]`);
  await expect(el).toBeVisible();
  /** How many pixels of a colour the drawn caption has. */
  const count = (hex: string) =>
    el.evaluate((node, h) => {
      const c = node.querySelector('canvas') as HTMLCanvasElement;
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 150 && Math.abs(d[i] - r) < 20 && Math.abs(d[i + 1] - g) < 20 && Math.abs(d[i + 2] - b) < 20) n += 1;
      return n;
    }, hex);
  // The emphasized word is drawn in the highlight colour.
  await expect.poll(() => count('#ffd34d')).toBeGreaterThan(50);

  // A ready-made look: Boxed draws a dark box behind the text.
  await openTool(page, 'style');
  await page.getByTestId('text-look-Boxed').click();
  expect((await doc(page)).clips.find((c) => c.id === cap.id)?.style?.boxOpacity).toBe(0.75);
  await expect.poll(() => count('#000000')).toBeGreaterThan(500);
  await shot(page, 'm15-9-boxed');

  // One line: long text stays on one line and shrinks to fit.
  await openTool(page, 'editText');
  await input.fill('This is a long caption that would normally wrap onto several lines in the frame');
  await input.press('Enter');
  await openTool(page, 'style');
  await page.getByTestId('text-lines-mono').click();
  await expect(el).toHaveAttribute('data-lines', '1');

  // Save the look and use it again (Save look is a page of the sheet; saving goes back).
  await page.getByTestId('text-save-look').click();
  await page.getByTestId('text-preset-name').fill('My boxed');
  await page.getByTestId('text-preset-save').click();
  await expect(page.getByTestId('text-look')).toHaveAttribute('data-value', 'My boxed');
  await page.getByTestId('text-look-default').click();
  expect((await doc(page)).clips.find((c) => c.id === cap.id)?.style).toBeUndefined();
  await page.getByTestId('text-look-My boxed').click();
  expect((await doc(page)).clips.find((c) => c.id === cap.id)?.style?.lines).toBe('mono');

  // Drag the caption up in the preview: its position is saved in project pixels.
  const stage = await box(page.getByTestId('preview-stage'));
  const k = stage.width / 1280;
  const cb = await box(el);
  await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2);
  await page.mouse.down();
  await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2 - 200 * k, { steps: 8 });
  await page.mouse.up();
  expect(Math.abs(((await doc(page)).clips.find((c) => c.id === cap.id) as { transform?: { y: number } }).transform!.y + 200)).toBeLessThan(10);
  await shot(page, 'm15-9-style');
  await setTheme(page, 'light');
  await shot(page, 'm15-9-style-light');

  expect(errors).toEqual([]);
});

test('10. export to MP4: options, progress, open, and frames that match the preview', async () => {
  const { app, page, errors } = await launch('m15-export');
  // Playwright's own output folder for this test (cleared on every run).
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'export.mp4');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture, join(root, 'tests/fixtures/logo-400x200.png')], save: out, trustAnswer: 1 });
  // Opening the finished file is recorded instead of launching a player.
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __opened?: string[] };
    g.__opened = [];
    shell.openPath = (async (p: string) => {
      g.__opened!.push(p);
      return '';
    }) as typeof shell.openPath;
  });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await waitForVideo(page);

  // Build the scene as an agent: the video smaller on a blurred fill with a warm look,
  // a rotated, see-through logo above it, and a boxed caption on top.
  let d = await doc(page);
  const video = d.media.find((m) => m.kind === 'video')!.id;
  const logo = d.media.find((m) => m.kind === 'image')!.id;
  const v1 = d.tracks.find((t) => t.kind === 'video')!.id;
  const captions = d.tracks.find((t) => t.kind === 'captions')!.id;
  for (const c of d.clips) expect(await applyAsAgent(page, { type: 'deleteClip', clipId: c.id })).toBeNull();
  const steps: unknown[] = [
    { type: 'addTrack', track: { id: 'v2', kind: 'video', name: 'Logo' }, index: d.tracks.findIndex((t) => t.id === v1) },
    { type: 'addClip', clip: { id: 'v', trackId: v1, mediaId: video, start: 0, in: 30, out: 90 } },
    { type: 'setClipFrame', clipId: 'v', transform: { x: -80, y: 0, scale: 0.7, rotation: 0 }, background: { kind: 'blur' } },
    { type: 'setClipAdjust', clipId: 'v', filter: 'warm' },
    { type: 'addClip', clip: { id: 'logo', trackId: 'v2', mediaId: logo, start: 0, in: 0, out: 60 } },
    { type: 'setClipFrame', clipId: 'logo', transform: { x: 330, y: -180, scale: 0.8, rotation: 12 }, opacity: 0.85 },
    { type: 'addClip', clip: { id: 'cap', trackId: captions, mediaId: null, text: 'Frame *check*', start: 0, in: 0, out: 60 } },
    // A fade to black over the blurred fill, and sound at another speed starting later (frame 20).
    { type: 'setClipTransition', clipId: 'v', edge: 'out', kind: 'fadeBlack', length: 20 },
    { type: 'addClip', clip: { id: 'snd', trackId: d.tracks.find((t) => t.kind === 'audio')!.id, mediaId: video, start: 20, in: 0, out: 30 } },
    { type: 'setClipSpeed', clipId: 'snd', speed: 1.5 },
  ];
  for (const s of steps) expect(await applyAsAgent(page, s)).toBeNull();
  expect(await applyAsAgent(page, { type: 'setTextStyle', clipId: 'cap', style: { font: 'Inter', weight: 600, size: 0.055, color: '#ffffff', outlineColor: '#000000', outlineWidth: 0, shadow: false, boxColor: '#000000', boxOpacity: 0.75, lines: 'multi', align: 'center', highlightColor: '#ffd34d' } })).toBeNull();
  d = await doc(page);
  expect(d.clips).toHaveLength(4);

  // Export: options, progress, done.
  await page.keyboard.press('Escape');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  const dialog = page.getByTestId('export-dialog');
  await expect(dialog).toBeVisible();
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await shot(page, 'm15-10-export-dialog');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  expect(existsSync(out)).toBe(true);
  expect(readdirSync(outDir).filter((f) => f.endsWith('.part.mp4'))).toEqual([]); // the temporary file was renamed into place
  await shot(page, 'm15-10-export-done');
  await page.getByTestId('export-open').click();
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened)).toEqual([out]);

  // The file: H.264 and AAC, the project's size, 2 seconds.
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', out], { timeout: 30_000 });
  const info = JSON.parse(String(probe.stdout)) as { streams: { codec_name: string; width?: number; height?: number }[]; format: { duration: string } };
  expect(info.streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264']);
  expect(info.streams.find((s) => s.codec_name === 'h264')).toMatchObject({ width: d.settings.width, height: d.settings.height });
  expect(Math.abs(Number(info.format.duration) - 2)).toBeLessThan(0.1);
  // The whole sound track decodes without errors and lasts as long as the picture.
  const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-'], { timeout: 60_000 });
  expect(String(decode.stderr).trim()).toBe('');
  const streamSec = (s: string) => Number(String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', `${s}:0`, '-show_entries', 'stream=duration', '-of', 'csv=p=0', out], { timeout: 30_000 }).stdout).trim());
  expect(Math.abs(streamSec('a') - streamSec('v'))).toBeLessThan(0.05);
  await page.getByTestId('export-close').click();

  // The preview at three frames (52 is inside the fade to black, over the blurred fill).
  const seen = new Map<number, Buffer>();
  for (const f of [15, 45, 52]) {
    await clickRulerAt(page, f);
    await page.keyboard.press('Escape');
    await settle(page);
    seen.set(f, await previewRgb(page));
  }
  await shot(page, 'm15-10-preview');
  await setTheme(page, 'light');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await shot(page, 'm15-10-export-dialog-light');
  await page.keyboard.press('Escape');
  await setTheme(page, 'dark');
  // The exported file, shown by the same preview, looks like the timeline did at the same frames
  // (the same-path check, helpers.ts exportAsPreviewed).
  const exported = await exportAsPreviewed({ app, page, errors }, out, [...seen.keys()]);
  for (const [f, px] of seen) {
    const diff = meanDiff(px, exported.get(f)!);
    console.log(`preview vs export (same path) at frame ${f}: mean difference ${diff.toFixed(2)} of 255`);
    expect(diff, `frame ${f}`).toBeLessThan(8);
  }

  expect(errors).toEqual([]);
});

test('one click picks one clip, clear export errors, quitting mid-export leaves no file', async () => {
  const { app, page, errors } = await launch('m15-review');
  await setTheme(page, 'dark');
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  const [a, b, c] = await threeClips(page);

  // A plain click (no drag) inside a multi-selection selects just that clip.
  await clipLoc(page, a).click({ modifiers: ['Meta'] });
  await clipLoc(page, b).click({ modifiers: ['Meta'] });
  await clipLoc(page, c).click({ modifiers: ['Meta'] });
  expect(await selectedIds(page)).toHaveLength(3);
  await clipLoc(page, b).click({ position: { x: 30, y: 20 } });
  expect(await selectedIds(page)).toEqual([b]);

  // A folder Cutroom cannot write to: a plain message with an icon, the raw log behind "Show details".
  const locked = join(outDir, 'locked');
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o555);
  try {
    await stubDialogs(app, { save: join(locked, 'out.mp4') });
    await page.getByTestId('open-export').click();
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'failed', { timeout: 60_000 });
    await expect(page.getByTestId('export-error')).toHaveText("Cutroom can't write to that folder. Pick another.");
    await page.getByTestId('export-details-toggle').click();
    await expect(page.getByTestId('export-details')).toContainText(/ermission/);
    await shot(page, 'm15-review-export-error');
    await page.getByTestId('export-close').click();
    await setTheme(page, 'light');
    await page.getByTestId('open-export').click();
    await page.getByTestId('export-details-toggle').click();
    await shot(page, 'm15-review-export-error-light');
    await page.getByTestId('export-close').click();
    await setTheme(page, 'dark');
  } finally {
    chmodSync(locked, 0o755);
  }

  // Quit while a longer export renders: it stops and leaves no unfinished file.
  for (const id of [a, b, c]) expect(await applyAsAgent(page, { type: 'setClipSpeed', clipId: id, speed: 0.25, ripple: true })).toBeNull();
  const long = join(outDir, 'long.mp4');
  await stubDialogs(app, { save: long });
  await page.getByTestId('open-export').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'rendering');
  // The export writes a randomly named temporary file next to the target.
  const partFiles = () => readdirSync(outDir).filter((f) => f.startsWith('.long.mp4.') && f.endsWith('.part.mp4'));
  await expect.poll(() => partFiles().length, { timeout: 30_000 }).toBe(1);
  expect(errors).toEqual([]);
  const exited = new Promise((resolve) => app.process().once('exit', resolve));
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await exited;
  expect(partFiles()).toEqual([]);
  expect(existsSync(long)).toBe(false);
});
