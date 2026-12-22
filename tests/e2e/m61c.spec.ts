import type { Page } from '@playwright/test';
import { CAPTION_PRESETS, clipEnd, nextTrackName, planAutoCaptions, type CommandBody, type TranscriptWord } from '../../src/core';
import { doc, expect, makeTalkProject, openPanel, openSaved, test, version } from './helpers';

/**
 * Reorder by dragging. A timeline clip dropped on
 * another clip goes BEFORE it (left half) or AFTER it (right half), with an insert line where it
 * lands; later clips make room, the gap it left closes, separate audio and captions follow. One
 * undo step. A drop into a gap is still a plain move.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const words = (): TranscriptWord[] => ['One', 'two', 'three', 'four.'].map((text, i) => ({ text, start: 3.2 + i * 0.4, end: 3.5 + i * 0.4 }));

/** talk.mp4 on V1 as c1 (0-90), c2 (90-240, captioned, its audio separated as s2) and c3 (240-270). */
async function project(name: string) {
  return makeTalkProject(name, (run, ed) => {
    run({ type: 'deleteClip', clipId: 'a1' });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    run({ type: 'addClip', clip: { id: 'c3', trackId: video, mediaId: 'm1', start: 240, in: 0, out: 30 } });
    run({ type: 'detachAudio', clipId: 'c2', newClipId: 's2', trackId: audio });
    let ids = 0;
    const plan = planAutoCaptions(ed.doc, { leadId: 'c2', words: words(), language: 'en', rules: {}, maxChars: 24, newId: (k) => `${k}_cap${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), range: null, style: CAPTION_PRESETS.Karaoke });
    const commands: CommandBody[] = [...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))];
    run({ type: 'batch', label: 'Added auto captions', commands });
  });
}

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const box = async (page: Page, id: string) => (await clipEl(page, id).boundingBox())!;
const starts = async (page: Page, ...ids: string[]) => {
  const d = await doc(page);
  return ids.map((id) => d.clips.find((c) => c.id === id)!.start);
};

/** Press on the middle of a clip and drag to `at` of the way along another clip (0.25: its left half); the pointer is still down. */
async function dragOnto(page: Page, id: string, onto: string, at: number) {
  const from = await box(page, id);
  const to = await box(page, onto);
  const y = to.y + to.height / 2;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move((from.x + from.width / 2 + to.x + to.width * at) / 2, y, { steps: 5 });
  await page.mouse.move(to.x + to.width * at, y, { steps: 5 });
  return to;
}

test('a clip dragged onto another goes before it (left half) or after it (right half): an insert line shows where, audio and captions follow, one undo step; a drop into a gap is a plain move; Cmd+Shift+Left/Right do the same from the keyboard', async () => {
  const saved = await project('m61c-reorder');
  const { app, page, errors } = await openSaved('m61c-reorder', saved.path, saved.clips);
  const before = await doc(page);
  const caps0 = before.clips.filter((c) => (c as { caption?: unknown }).caption).map((c) => ({ id: c.id, start: c.start }));
  expect(caps0.length).toBeGreaterThan(0);
  const capsMoved = async (by: number) => {
    const d = await doc(page);
    for (const c of caps0) expect(d.clips.find((x) => x.id === c.id)!.start, c.id).toBe(c.start + by);
  };
  const noOverlaps = async () => {
    const d = await doc(page);
    for (const t of d.tracks) {
      const on = d.clips.filter((c) => c.trackId === t.id).sort((a, b) => a.start - b.start);
      for (let i = 1; i < on.length; i += 1) expect(on[i].start).toBeGreaterThanOrEqual(clipEnd(on[i - 1]));
    }
  };
  const line = page.getByTestId('insert-line');
  const lane = page.locator('[data-testid=track][data-track-kind=video] .lane').first();
  expect(await starts(page, 'c1', 'c2', 'c3', 's2')).toEqual([0, 90, 240, 90]);

  // 1. The last clip onto the LEFT half of the first: the line stands at that clip's start, its lane lights up.
  await expect(line).toHaveCount(0);
  let target = await dragOnto(page, 'c3', 'c1', 0.25);
  await expect(line).toHaveAttribute('data-side', 'before');
  await expect(line).toHaveAttribute('data-target', 'c1');
  await expect(line).toHaveAttribute('data-at', '0');
  await expect(lane).toHaveAttribute('data-drop', 'here');
  let lb = (await line.boundingBox())!;
  expect(Math.abs(lb.x + lb.width / 2 - target.x)).toBeLessThanOrEqual(2);
  expect(lb.width).toBeLessThanOrEqual(4);
  const v0 = await version(page);
  await page.mouse.up();
  await expect.poll(() => starts(page, 'c3', 'c1', 'c2')).toEqual([0, 30, 120]);
  await expect(line).toHaveCount(0);
  // One step; the separate audio and the captions of the clip that made room went with it.
  expect(await version(page)).toBe(v0 + 1);
  expect(await starts(page, 's2')).toEqual([120]);
  await capsMoved(30);
  await noOverlaps();
  await expect(page.getByTestId('toast')).toHaveCount(0);
  // Undo takes all of it back in one step.
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => starts(page, 'c1', 'c2', 'c3', 's2')).toEqual([0, 90, 240, 90]);
  await capsMoved(0);

  // 2. The first clip onto the RIGHT half of the second: the line stands at that clip's end.
  target = await dragOnto(page, 'c1', 'c2', 0.75);
  await expect(line).toHaveAttribute('data-side', 'after');
  await expect(line).toHaveAttribute('data-target', 'c2');
  lb = (await line.boundingBox())!;
  expect(Math.abs(lb.x + lb.width / 2 - (target.x + target.width))).toBeLessThanOrEqual(2);
  await page.mouse.up();
  // c2 closed the gap c1 left (with its audio and captions); c1 sits right after it; c3 is where it was.
  await expect.poll(() => starts(page, 'c2', 'c1', 'c3', 's2')).toEqual([0, 150, 240, 0]);
  await capsMoved(-90);
  await noOverlaps();
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => starts(page, 'c1', 'c2', 'c3', 's2')).toEqual([0, 90, 240, 90]);

  // 3. Onto the near half of its own neighbour: it is there already. No line, no message, no change.
  const v1 = await version(page);
  await dragOnto(page, 'c1', 'c2', 0.2);
  await expect(clipEl(page, 'c1')).toHaveClass(/lifted/);
  await expect(line).toHaveCount(0);
  await page.mouse.up();
  await expect(page.getByTestId('toast')).toHaveCount(0);
  expect(await version(page)).toBe(v1);
  expect(await starts(page, 'c1', 'c2', 'c3')).toEqual([0, 90, 240]);

  // 4. Into a gap (free space after the last clip): a plain move as before; nothing else moves, no line.
  const c3 = await box(page, 'c3');
  const px = c3.width / 30;
  await page.mouse.move(c3.x + c3.width / 2, c3.y + c3.height / 2);
  await page.mouse.down();
  await page.mouse.move(c3.x + c3.width / 2 + 30 * px, c3.y + c3.height / 2, { steps: 5 });
  await page.mouse.move(c3.x + c3.width / 2 + 60 * px, c3.y + c3.height / 2, { steps: 5 });
  await expect(clipEl(page, 'c3')).toHaveClass(/lifted/);
  await expect(line).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(async () => (await starts(page, 'c3'))[0]).toBe(300);
  expect(await starts(page, 'c1', 'c2', 's2')).toEqual([0, 90, 90]);
  await expect(page.getByTestId('toast')).toHaveCount(0);

  // 5. The keyboard: Cmd+Shift+Left puts the selected clip before the clip on its left; Cmd+Shift+Right after the one on its right.
  await clipEl(page, 'c3').click();
  await page.keyboard.press(`${mod}+Shift+ArrowLeft`);
  await expect.poll(() => starts(page, 'c1', 'c3', 'c2', 's2')).toEqual([0, 90, 120, 120]);
  await expect(clipEl(page, 'c3')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press(`${mod}+Shift+ArrowRight`);
  await expect.poll(() => starts(page, 'c1', 'c2', 'c3', 's2')).toEqual([0, 90, 240, 90]);
  await capsMoved(0);
  await noOverlaps();
  await expect(page.getByTestId('toast')).toHaveCount(0);

  // History says each in plain words.
  await openPanel(page, 'history');
  await expect(page.getByText('Moved "talk.mp4" before "talk.mp4"').first()).toBeVisible();
  await expect(page.getByText('Moved "talk.mp4" after "talk.mp4"').first()).toBeVisible();
  expect(errors).toEqual([]);
  await app.close();
});
