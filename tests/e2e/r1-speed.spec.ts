import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { Editor, clipEnd, clipLength, curveLength, presetCurve, toClipTime, type Author, type Clip } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { applyAsAgent, dismissToasts, doc, dragBy, expect, launch, makeTalkProject, openProjectViaMenu, openSaved, openTool, seekTo, setSize, shot, smallRgb, stubDialogs, test, tmpDir, waitForVideo } from './helpers';

/**
 * Speed from 0.1x to 100x and speed curves. The speed sheet's Normal
 * page (presets, a typed value, the slider on a log scale, the audio note above 4x) and Curve page
 * (CapCut's presets, Custom points dragged on the graph, ease, add and delete), the timeline's speed
 * tag, an agent's speed ramp, reverse and freeze frame with a curve, the sped-up preview copy, and the
 * export showing the frame the preview shows (a barcode footage: frame numbers read back).
 */

const USER: Author = { kind: 'user', name: 'You' };
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const clipOf = async (page: Page, id: string) => (await doc(page)).clips.find((c) => c.id === id) as unknown as Clip;

/**
 * 20 s of 30 fps footage whose top quarter shows the frame number in 10 bits (bars), with a tone:
 * "a build", sped up 20x it is one second.
 */
function barcodeVideo(dir: string): { path: string; sec: number } {
  const sec = 20;
  const out = join(dir, 'media', 'build.mp4');
  const lum = "if(lt(Y,H/4),if(eq(mod(floor(N/pow(2,floor(X*10/W))),2),1),235,16),110)";
  const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=gray:s=640x360:r=30:d=${sec}`, '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${sec}`, '-vf', `format=yuv420p,geq=lum='${lum}':cb=128:cr=128`, '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-c:a', 'aac', '-shortest', out], { timeout: 120_000, encoding: 'utf8' });
  if (g.status !== 0) throw new Error(String(g.stderr));
  return { path: out, sec };
}

/** The frame number the barcode shows in a 160x90 RGB picture (10 bits along the top quarter). */
function barcode(f: Buffer): number {
  let n = 0;
  for (let bit = 0; bit < 10; bit += 1) if (f[(10 * 160 + Math.round((bit + 0.5) * 16)) * 3] > 128) n += 1 << bit;
  return n;
}

/** The build footage on V1: b1 at 20x (a time-lapse), then b2 with a Hero speed ramp. */
async function openBuild(name: string) {
  const dir = join(tmpDir, `r1-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const { path: media, sec } = barcodeVideo(dir);
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 640, height: 360, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: media, name: 'build.mp4', kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, width: 640, height: 360, fps: 30 }, proxy: null } });
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addClip', clip: { id: 'b1', trackId: v, mediaId: 'm1', start: 0, in: 0, out: 420 } });
  run({ type: 'addClip', clip: { id: 'b2', trackId: v, mediaId: 'm1', start: 420, in: 450, out: 600 } });
  run({ type: 'setClipSpeed', clipId: 'b1', speed: 20, ripple: true });
  run({ type: 'setSpeedCurve', clipId: 'b2', curve: presetCurve('hero'), ripple: true });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const launched = await launch(`r1-${name}`, 'e2e', { chat: 'closed' });
  await setSize(launched.app, launched.page, 1440, 900);
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(2);
  await dismissToasts(launched.page);
  return { ...launched, dir };
}

test('Normal speed: presets from 0.1x to 100x, a typed speed, the slider, audio muted above 4x, the speed tag, Undo', async () => {
  const { path, clips } = await makeTalkProject('r1-normal');
  const { app, page, errors } = await openSaved('r1-normal', path, clips);
  // Zoomed in, so the clip at 20x (5 frames) is wide enough to show its label and speed tag.
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('=');
  await clipEl(page, 'c1').click();
  await openTool(page, 'speed');
  // The sheet opens on Normal, its first control focused.
  await expect(page.getByTestId('speed-mode-normal')).toBeFocused();
  for (const s of [0.1, 0.5, 2, 5, 10, 20, 50, 100]) await expect(page.getByTestId(`speed-preset-${s}`)).toBeVisible();
  // A 20x time-lapse: the clip is 20 times shorter, later clips follow, its audio is muted (with a note).
  await page.getByTestId('speed-preset-20').click();
  let c1 = await clipOf(page, 'c1');
  expect(c1).toMatchObject({ speed: 20, length: 5, muted: true, speedMuted: true });
  expect((await clipOf(page, 'c2')).start).toBe(5);
  await expect(page.getByTestId('speed-audio-note')).toHaveText('Audio is muted above 4×. Turn it back on in Volume.');
  await expect(clipEl(page, 'c1').getByTestId('speed-tag')).toContainText('20×');
  // A typed speed: click the value, type, Enter.
  await page.getByTestId('speed-value').click();
  await page.getByTestId('speed-input').fill('12.5x');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await clipOf(page, 'c1')).speed).toBe(12.5);
  // A typed value out of range is refused (the field says so and nothing changes).
  await page.getByTestId('speed-value').click();
  await page.getByTestId('speed-input').fill('300');
  await expect(page.getByTestId('speed-input')).toHaveClass(/bad/);
  await page.keyboard.press('Escape');
  expect((await clipOf(page, 'c1')).speed).toBe(12.5);
  // The slider runs from 0.1x to 100x (End: 100x).
  await page.getByTestId('speed-slider').focus();
  await page.keyboard.press('End');
  await expect.poll(async () => (await clipOf(page, 'c1')).speed).toBe(100);
  await expect(page.getByTestId('speed-value')).toHaveText('100×');
  // Slow: 0.1x makes the clip ten times longer; the speed's mute comes off.
  await page.getByTestId('speed-preset-0.1').click();
  c1 = await clipOf(page, 'c1');
  expect(c1.length).toBe(900);
  expect(c1.muted).toBeUndefined();
  await shot(page, 'r1-01-speed-normal');
  // Undo goes back one step at a time.
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await clipOf(page, 'c1')).speed).toBe(100);
  expect(errors).toEqual([]);
  await app.close();
});

test('Curve: the presets, Custom points dragged on the graph, add, ease and delete a point, the tag, Reset', async () => {
  const { path, clips } = await makeTalkProject('r1-curve');
  const { app, page, errors } = await openSaved('r1-curve', path, clips);
  await clipEl(page, 'c2').click();
  await openTool(page, 'speed');
  await page.getByTestId('speed-mode-curve').click();
  for (const k of ['none', 'montage', 'hero', 'bullet', 'jumpCut', 'flashIn', 'flashOut', 'custom']) await expect(page.getByTestId(`curve-${k}`)).toBeVisible();
  await expect(page.getByTestId('curve-none')).toHaveAttribute('aria-checked', 'true');
  // Hero: the clip's length follows the curve; later clips follow; the tag names it.
  await page.getByTestId('curve-hero').click();
  let c2 = await clipOf(page, 'c2');
  expect(c2.curve?.preset).toBe('hero');
  expect(c2.length).toBe(curveLength(150, presetCurve('hero')));
  await expect(page.getByTestId('curve-graph')).toBeVisible();
  await expect(clipEl(page, 'c2').getByTestId('speed-tag')).toContainText('Hero');
  // Each preset in turn.
  for (const k of ['montage', 'bullet', 'jumpCut', 'flashIn', 'flashOut'] as const) {
    await page.getByTestId(`curve-${k}`).click();
    await expect.poll(async () => (await clipOf(page, 'c2')).curve?.preset).toBe(k);
  }
  await expect(page.getByTestId('curve-audio-note')).toHaveText('Parts faster than 4× are silent.');
  // Drag the middle point of Flash out down: it becomes a custom curve, one undo step.
  const point = page.getByTestId('curve-point-1');
  // (The sheet scrolls in a short column: bring the graph into view first, as a person would.)
  await point.scrollIntoViewIfNeeded();
  const box = (await point.boundingBox())!;
  await dragBy(page, box, 0, 30);
  await expect.poll(async () => (await clipOf(page, 'c2')).curve?.preset).toBe('custom');
  c2 = await clipOf(page, 'c2');
  expect(c2.curve!.points[1].speed).toBeLessThan(1);
  // Add a point at the playhead, ease it, delete it.
  await page.getByTestId('curve-add').click();
  await expect.poll(async () => (await clipOf(page, 'c2')).curve!.points.length).toBe(4);
  await page.getByTestId('curve-ease-linear').click();
  await expect.poll(async () => (await clipOf(page, 'c2')).curve!.points.some((p) => p.ease === 'linear')).toBe(true);
  await page.getByTestId('curve-delete').click();
  await expect.poll(async () => (await clipOf(page, 'c2')).curve!.points.length).toBe(3);
  await shot(page, 'r1-02-speed-curve');
  // Reset takes the curve off: normal speed, later clips back.
  await page.getByTestId('sheet-reset').click();
  c2 = await clipOf(page, 'c2');
  expect(c2.curve).toBeUndefined();
  expect(c2.length).toBeUndefined();
  expect(errors).toEqual([]);
  await app.close();
});

test('an agent sets a Hero speed ramp (one undo step under its name); reverse and freeze frame work on it', async () => {
  const { path, clips } = await makeTalkProject('r1-agent');
  const { app, page, errors } = await openSaved('r1-agent', path, clips);
  expect(await applyAsAgent(page, { type: 'setSpeedCurve', clipId: 'c2', curve: presetCurve('hero'), ripple: true })).toBeNull();
  let c2 = await clipOf(page, 'c2');
  expect(c2.curve?.preset).toBe('hero');
  expect(c2.editedBy).toMatchObject({ kind: 'agent', name: 'Claude' });
  await expect(clipEl(page, 'c2').getByTestId('speed-tag')).toHaveClass(/agent/);
  // Audio on its own track with a Bullet ramp plays a sound-only copy made by the export's steps
  // (the element itself would mute the parts below 0.5x).
  expect(await applyAsAgent(page, { type: 'setSpeedCurve', clipId: 'a1', curve: presetCurve('bullet'), ripple: true })).toBeNull();
  await seekTo(page, 2);
  await expect
    .poll(() => page.evaluate(() => (document.querySelector('[data-testid=preview-stage] audio[data-clip-id="a1"]') as HTMLAudioElement | null)?.src ?? ''), { timeout: 120_000 })
    .toContain('retime-');
  await page.keyboard.press(`${mod}+z`);
  // Reverse: the ramp plays backwards from the clip's end.
  await clipEl(page, 'c2').click();
  // (Reverse is a switch in the clip bar, or under More in a narrow bar.)
  if (await page.getByTestId('tool-reverse').isVisible().catch(() => false)) await page.getByTestId('tool-reverse').click();
  else {
    await page.getByTestId('tool-more').click();
    await page.getByTestId('more-tool-reverse').click();
  }
  await expect.poll(async () => (await clipOf(page, 'c2')).reverse).toBe(true);
  c2 = await clipOf(page, 'c2');
  expect(c2.curve?.preset).toBe('hero');
  await seekTo(page, c2.start);
  await waitForVideo(page);
  // Freeze frame at the playhead holds the frame the ramp shows there.
  const at = c2.start + Math.round(clipLength(c2) / 3);
  await seekTo(page, at);
  const shown = toClipTime(c2, at);
  await openTool(page, 'freeze');
  await page.getByTestId('freeze-insert').click();
  const hold = (await doc(page)).clips.find((c) => (c as unknown as Clip).hold) as unknown as Clip;
  expect(hold.in).toBe(shown);
  // Undo the freeze, the reverse and the agent's ramp.
  for (let i = 0; i < 3; i += 1) await page.keyboard.press(`${mod}+z`);
  c2 = await clipOf(page, 'c2');
  expect(c2.curve).toBeUndefined();
  expect(c2.reverse).toBeUndefined();
  expect(errors).toEqual([]);
  await app.close();
});

test('same path: a 20x time-lapse of a build and a Hero ramp play their sped-up copies, and the export shows the frame the preview shows', async () => {
  test.setTimeout(300_000);
  const { app, page, errors } = await openBuild('export');
  const b1 = await clipOf(page, 'b1');
  const b2 = await clipOf(page, 'b2');
  // The sped-up copies are made in the background ("Preparing the speed change…" meanwhile).
  await seekTo(page, 3);
  await expect(page.getByTestId('preparing-speed')).toHaveCount(0, { timeout: 120_000 });
  await seekTo(page, b2.start + 5);
  await expect(page.getByTestId('preparing-speed')).toHaveCount(0, { timeout: 120_000 });
  // Play through both clips: no error, the playhead moves through the ramp.
  await seekTo(page, 0);
  await page.keyboard.press('Space');
  await expect.poll(async () => Number(await page.getByTestId('preview-stage').getAttribute('data-frame')), { timeout: 20_000 }).toBeGreaterThan(b2.start + 10);
  await page.keyboard.press('Space');
  // Export.
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'export.mp4');
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  // Every checked frame: the preview and the export show the same footage frame, the one the core's
  // time map gives (the barcode is the frame number).
  const frames = [0, 1, 7, 13, 20, b2.start, b2.start + 3, b2.start + Math.round(clipLength(b2) / 2), clipEnd(b2) - 1];
  for (const f of frames) {
    const c = f < clipEnd(b1) ? b1 : b2;
    const want = toClipTime(c, f);
    await seekTo(page, f);
    await waitForVideo(page);
    await page.waitForTimeout(400);
    const p = barcode(smallRgb(await page.getByTestId('preview-stage').screenshot()));
    const e = barcode(smallRgb(out, f));
    console.log(`frame ${f}: core ${want}, preview ${p}, export ${e}`);
    expect(e, `export at ${f}`).toBe(want);
    expect(p, `preview at ${f}`).toBe(want);
  }
  // The sound: as long as the picture (the ramp's steps are exact).
  const streamSec = (s: string) => Number(String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', `${s}:0`, '-show_entries', 'stream=duration', '-of', 'csv=p=0', out], { timeout: 30_000 }).stdout).trim());
  expect(Math.abs(streamSec('a') - streamSec('v'))).toBeLessThan(0.05);
  expect(errors).toEqual([]);
  await app.close();
});
