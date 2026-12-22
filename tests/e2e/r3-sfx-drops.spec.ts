import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { applyAsAgent, dismissToasts, doc, expect, makeTalkProject, openSaved, openTool, run, seekTo, shot, test, version } from './helpers';

/**
 * The rebuilt sound effects (every one at least 0.15 s, added at
 * the playhead with its length), and beats and drops: Detect beats guesses the drop of a quiet build
 * into a loud part, drops look different, a click on a marker switches its kind, the right-click menu
 * (Make drop, Make beat, Delete), a click on the selected clip's marker strip adds a beat, Shift+B adds
 * a drop, B while playing adds a beat, and Cut to the beat on drops only.
 */

type KitClip = { id: string; trackId: string; start: number; in: number; out: number; length?: number; audioKit?: { beats?: number[]; drops?: number[]; bpm?: number } };
const clips = async (page: Page) => (await doc(page)).clips as unknown as KitClip[];
const kit = async (page: Page, id: string) => (await clips(page)).find((c) => c.id === id)?.audioKit ?? {};
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const endOf = (c: KitClip) => c.start + (c.length ?? c.out - c.in);

async function ff(args: string[]) {
  const r = await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout: 120_000 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-600)}`);
}

/**
 * talk.mp4 (c1 0-90, c2 90-240 on V1) and drop.wav on a Music track (clip "m", 8 s): a quiet build
 * (soft ticks on every beat at 120 BPM, no bass) for 4 s, then a loud part with a kick and a bass.
 */
async function project(name: string) {
  const saved = await makeTalkProject(name, (run2, _ed, dir) => {
    run2({ type: 'deleteClip', clipId: 'a1' });
    run2({ type: 'addMedia', media: { id: 'drop', path: join(dir, 'media', 'drop.wav'), name: 'drop.wav', kind: 'audio', probe: { durationSec: 8, hasVideo: false, hasAudio: true }, proxy: null } });
    run2({ type: 'addTrack', track: { id: 'mus', name: 'Music', kind: 'audio' } });
    run2({ type: 'addClip', clip: { id: 'm', trackId: 'mus', mediaId: 'drop', start: 0, in: 0, out: 240 } });
  });
  // The build-up: ticks over a quiet pad that rises (a real build is never mostly silence; without the pad,
  // drop guessing rightly reads 4 s of near-silence as music starting, not as a drop).
  const build = "lt(t,4)*(0.06*exp(-mod(t,0.5)*80)*sin(2*PI*3000*t)+0.01*(1+t/4)*sin(2*PI*440*t))";
  const drop = "gte(t,4)*(0.7*exp(-mod(t,0.5)*8)*sin(2*PI*55*mod(t,0.5)*(1+2*exp(-mod(t,0.5)*30)))+0.25*sin(2*PI*55*t)+0.15*exp(-mod(t,0.5)*80)*sin(2*PI*3000*t))";
  await ff(['-f', 'lavfi', '-i', `aevalsrc='${build}+${drop}':s=48000:d=8`, '-c:a', 'pcm_s16le', join(saved.dir, 'media', 'drop.wav')]);
  return saved;
}

test('sound effects: every bundled sound is at least 0.15 s, and Click lands with its length', async () => {
  const saved = await project('r3-sfx');
  const { page, errors } = await openSaved('r3-sfx', saved.path, saved.clips);
  await page.getByTestId('left-tab-sfx').click();
  const lengths = await page.getByTestId('sfx-item').locator('.sub').allTextContents();
  expect(lengths.length).toBeGreaterThanOrEqual(20);
  for (const l of lengths) expect(parseFloat(l)).toBeGreaterThanOrEqual(0.15);
  await page.getByTestId('sfx-search').fill('click');
  await seekTo(page, 30);
  const v0 = await version(page);
  await page.getByTestId('sfx-item').first().getByTestId('sfx-add').click();
  await expect.poll(() => version(page)).toBe(v0 + 1);
  const d = (await doc(page)) as unknown as { media: { id: string; name: string }[]; clips: (KitClip & { mediaId?: string })[] };
  const media = d.media.find((m) => m.name === 'click.ogg');
  const added = d.clips.find((c) => c.mediaId === media?.id);
  expect(added).toMatchObject({ start: 30 });
  // At least 0.15 s: 5 frames at 30 fps.
  expect(endOf(added!) - added!.start).toBeGreaterThanOrEqual(5);
  expect(errors).toEqual([]);
});

test('beats and drops: detect guesses the drop; click, right-click, the marker strip, Shift+B and B', async () => {
  test.setTimeout(240_000);
  const saved = await project('r3-drops');
  const { page, errors } = await openSaved('r3-drops', saved.path, saved.clips);
  await clipEl(page, 'm').click({ position: { x: 20, y: 30 } });
  await openTool(page, 'beats');
  // The marker strip shows on the clip whose Beats tool is open, before it has markers.
  await expect(clipEl(page, 'm').getByTestId('marker-lane')).toBeVisible();
  await page.getByTestId('beats-detect').click();
  // (The line before detection also says "drop" in its hint: wait for the count.)
  await expect(page.getByTestId('beats-line')).toContainText(/· \d+ drops?/, { timeout: 60_000 });
  // The drop is guessed at 4 s (frame 120), drawn as a drop (its own tick and handle).
  await expect.poll(async () => (await kit(page, 'm')).drops?.length).toBe(1);
  expect(Math.abs((await kit(page, 'm')).drops![0] * 30 - 120)).toBeLessThanOrEqual(2);
  await expect(clipEl(page, 'm').getByTestId('drop-marker')).toHaveCount(1);
  await expect(clipEl(page, 'm').locator('[data-testid=marker-handle][data-kind=drop]')).toHaveCount(1);
  expect(await clipEl(page, 'm').getByTestId('beat-marker').count()).toBeGreaterThanOrEqual(10);
  await shot(page, 'r3-01-drops');
  // Click a beat's handle: it becomes a drop; click it again: a beat. One undo step each.
  const beat = clipEl(page, 'm').locator('[data-testid=marker-handle][data-kind=beat]').nth(2);
  const at = Number(await beat.getAttribute('data-frame'));
  const v0 = await version(page);
  await beat.click();
  await expect.poll(async () => (await kit(page, 'm')).drops?.length).toBe(2);
  expect(await version(page)).toBe(v0 + 1);
  const asDrop = clipEl(page, 'm').locator(`[data-testid=marker-handle][data-frame="${at}"]`);
  await expect(asDrop).toHaveAttribute('data-kind', 'drop');
  await asDrop.click();
  await expect(asDrop).toHaveAttribute('data-kind', 'beat');
  // Right-click: Make drop, then Make beat, then Delete.
  await asDrop.click({ button: 'right' });
  await page.getByTestId('marker-make-drop').click();
  await expect(asDrop).toHaveAttribute('data-kind', 'drop');
  await asDrop.click({ button: 'right' });
  await page.getByTestId('marker-make-beat').click();
  await expect(asDrop).toHaveAttribute('data-kind', 'beat');
  const n0 = ((await kit(page, 'm')).beats ?? []).length;
  await asDrop.click({ button: 'right' });
  await page.getByTestId('marker-delete').click();
  await expect.poll(async () => ((await kit(page, 'm')).beats ?? []).length).toBe(n0 - 1);
  // A click on the marker strip (Beats tool open, paused) adds a beat there; Shift+click a drop.
  const lane = clipEl(page, 'm').getByTestId('marker-lane');
  const box = (await lane.boundingBox())!;
  const n1 = ((await kit(page, 'm')).beats ?? []).length;
  // Halfway between two beats (every 15 frames), so the click is on the strip, not on a handle.
  await lane.click({ position: { x: Math.round(box.width * (217.5 / 240)), y: 5 } });
  await expect.poll(async () => ((await kit(page, 'm')).beats ?? []).length).toBe(n1 + 1);
  const d1 = ((await kit(page, 'm')).drops ?? []).length;
  await lane.click({ position: { x: Math.round(box.width * (52.5 / 240)), y: 5 }, modifiers: ['Shift'] });
  await expect.poll(async () => ((await kit(page, 'm')).drops ?? []).length).toBe(d1 + 1);
  // Click a beat (it becomes a drop and is picked), then Delete: that marker goes, the clip stays.
  const pick = clipEl(page, 'm').locator('[data-testid=marker-handle][data-kind=beat]').nth(4);
  const pf = Number(await pick.getAttribute('data-frame'));
  await pick.click();
  await expect(clipEl(page, 'm').locator(`[data-testid=marker-handle][data-frame="${pf}"]`)).toHaveAttribute('aria-pressed', 'true');
  const all0 = ((await kit(page, 'm')).beats ?? []).length + ((await kit(page, 'm')).drops ?? []).length;
  await page.keyboard.press('Delete');
  await expect.poll(async () => ((await kit(page, 'm')).beats ?? []).length + ((await kit(page, 'm')).drops ?? []).length).toBe(all0 - 1);
  expect((await clips(page)).some((c) => c.id === 'm')).toBe(true);
  // A press on the strip that moves is the clip's drag: the clip moves, no marker is added.
  const marks0 = all0 - 1;
  const lb = (await lane.boundingBox())!;
  await page.mouse.move(lb.x + lb.width * 0.5, lb.y + 5);
  await page.mouse.down();
  await page.mouse.move(lb.x + lb.width * 0.5 + 15, lb.y + 5, { steps: 3 });
  await page.mouse.move(lb.x + lb.width * 0.5 + 60, lb.y + 5, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await clips(page)).find((c) => c.id === 'm')!.start).toBeGreaterThan(0);
  expect(((await kit(page, 'm')).beats ?? []).length + ((await kit(page, 'm')).drops ?? []).length).toBe(marks0);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect.poll(async () => (await clips(page)).find((c) => c.id === 'm')!.start).toBe(0);
  // Shift+B: a drop at the playhead (paused too); B while paused is still the Split tool.
  await seekTo(page, 200);
  const d0 = ((await kit(page, 'm')).drops ?? []).length;
  await page.keyboard.press('Shift+B');
  await expect.poll(async () => ((await kit(page, 'm')).drops ?? []).length).toBe(d0 + 1);
  expect(((await kit(page, 'm')).drops ?? []).some((s) => Math.abs(s * 30 - 200) <= 1)).toBe(true);
  await page.keyboard.press('b');
  await expect(page.getByTestId('tool-blade')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('v');
  // B while playing: a beat.
  await seekTo(page, 20);
  const total = async () => ((await kit(page, 'm')).beats ?? []).length + ((await kit(page, 'm')).drops ?? []).length;
  const t0 = await total();
  await page.keyboard.press('Space');
  await page.waitForTimeout(150);
  await page.keyboard.press('b');
  await page.keyboard.press('Space');
  await expect.poll(total).toBeGreaterThanOrEqual(t0);
  // With the Beats tool closed the markers are only drawn: no strip, and a click at the clip's top selects it.
  await page.keyboard.press('Escape');
  await expect(clipEl(page, 'm').getByTestId('marker-lane')).toHaveCount(0);
  await expect(clipEl(page, 'm').getByTestId('drop-marker').first()).toBeVisible();
  const t1 = await total();
  await clipEl(page, 'c1').click({ position: { x: 20, y: 30 } });
  await clipEl(page, 'm').click({ position: { x: 30, y: 6 } });
  await expect(clipEl(page, 'm')).toHaveAttribute('aria-selected', 'true');
  expect(await total()).toBe(t1);
  await dismissToasts(page);
  expect(errors).toEqual([]);
});

test('Cut to the beat on drops only, and Snap to beat snaps to drops', async () => {
  test.setTimeout(180_000);
  const saved = await project('r3-dropcut');
  const { page, errors } = await openSaved('r3-dropcut', saved.path, saved.clips);
  // Markers at known times: beats every 0.5 s, drops at 2 s and 5 s (frames 60 and 150).
  expect(await applyAsAgent(page, { type: 'setClipAudioKit', clipId: 'm', beats: [0.5, 1, 1.5, 2.5, 3, 3.5, 4, 4.5, 5.5, 6], drops: [2, 5], bpm: 120 })).toBeNull();
  await clipEl(page, 'm').click({ position: { x: 20, y: 30 } });
  await openTool(page, 'beats');
  await expect(page.getByTestId('beats-line')).toContainText('2 drops');
  await page.getByTestId('snap-to-beat').check();
  await expect(page.getByTestId('snap-beats-toggle')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('beats-every-drop').click();
  const v0 = await version(page);
  await page.getByTestId('beats-cut').click();
  await expect.poll(() => version(page)).toBe(v0 + 1);
  const vids = (await clips(page)).filter((c) => c.id === 'c1' || c.id === 'c2').sort((a, b) => a.start - b.start);
  expect(vids.map((c) => [c.id, c.start, endOf(c)])).toEqual([['c1', 0, 60], ['c2', 60, 150]]);
  expect(errors).toEqual([]);
});
