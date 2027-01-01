import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Page } from '@playwright/test';
import { applyAsAgent, dismissToasts, doc, expect, makeTalkProject, openPanel, openProjectViaMenu, openSaved, shot, stubDialogs, test } from './helpers';

/**
 * Several timelines in one project, and Claude's proposals.
 * The tabs above the timeline ("Main", "+", right-click Duplicate, Rename, Delete with Undo), every
 * timeline independent with its own undo, the History naming another timeline, "make 3 versions with
 * different hooks" from the chat (mocked), exporting the timelines checked (one file per timeline, named after it), and a
 * proposal: Yours and Claude's over the preview, the list of changes, Accept on top of the person's
 * latest edits (one undo step), a clash listed, Reject.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const tabs = (page: Page) => page.getByTestId('timeline-tab');
const tab = (page: Page, name: string) => tabs(page).filter({ hasText: new RegExp(`^${name}$`) });

type TimelineDoc = { activeTimeline?: string; timelines?: { id: string; name: string; proposal?: unknown; clips?: { id: string; out: number }[] }[]; clips: { id: string; out: number; in: number; filter?: string; text?: string }[] };
const tdoc = async (page: Page) => (await doc(page)) as unknown as TimelineDoc;

async function rightClick(page: Page, name: string, item: 'duplicate' | 'rename' | 'delete') {
  await tab(page, name).click({ button: 'right' });
  await page.getByTestId(`timeline-menu-${item}`).click();
}

test('tabs: Main, "+", Duplicate, Rename, Delete with Undo; each timeline independent with its own undo', async () => {
  const { path, clips } = await makeTalkProject('r2-tabs');
  const { page, errors } = await openSaved('r2-tabs', path, clips);
  // An old project opens as one timeline, Main.
  await expect(tabs(page)).toHaveCount(1);
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'true');

  // "+": an empty timeline, shown at once, with the media still in Media.
  await page.getByTestId('timeline-add').click();
  await expect(tabs(page)).toHaveCount(2);
  await expect(tab(page, 'Timeline 2')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('clip')).toHaveCount(0);

  // Duplicate Main: an exact copy, named "Main copy", shown.
  await tab(page, 'Main').click();
  await expect(page.getByTestId('clip')).toHaveCount(clips);
  await rightClick(page, 'Main', 'duplicate');
  await expect(tab(page, 'Main copy')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('clip')).toHaveCount(clips);

  // Rename from the menu: type, Enter.
  await rightClick(page, 'Main copy', 'rename');
  await page.getByTestId('timeline-rename-input').fill('Hook 2');
  await page.getByTestId('timeline-rename-input').press('Enter');
  await expect(tab(page, 'Hook 2')).toBeVisible();
  await shot(page, 'r2-tabs');

  // Independence: delete c1 on Hook 2; Main keeps it.
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'c1')).toBe(false);
  await tab(page, 'Main').click();
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'c1')).toBe(true);

  // Undo per timeline: Cmd+Z on Main undoes Main's own last step, never Hook 2's.
  await page.locator('[data-testid=clip][data-clip-id="c2"]').click();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'c2')).toBe(false);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'c2')).toBe(true);
  // Hook 2 still has c1 deleted (Main's undo never touched it).
  await tab(page, 'Hook 2').click();
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'c1')).toBe(false);
  // And Hook 2's own undo brings c1 back there.
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'c1')).toBe(true);

  // Delete a timeline: its neighbor shows, a toast offers Undo, which brings it back, even after
  // another tab was shown (the toast's Undo is that delete's, not the newest step of the tab shown).
  await rightClick(page, 'Hook 2', 'delete');
  await expect(tab(page, 'Hook 2')).toHaveCount(0);
  await expect(tab(page, 'Timeline 2')).toHaveAttribute('aria-selected', 'true');
  await tab(page, 'Main').click();
  await page.getByTestId('toast-undo-timeline').click();
  await expect(tab(page, 'Hook 2')).toHaveAttribute('aria-selected', 'true');
  // The last timeline can't be deleted.
  for (const name of ['Hook 2', 'Timeline 2']) await rightClick(page, name, 'delete');
  await tab(page, 'Main').click({ button: 'right' });
  await expect(page.getByTestId('timeline-menu-delete')).toBeDisabled();
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('an agent edit on another timeline: History says which, the person stays where they are', async () => {
  const { path, clips } = await makeTalkProject('r2-history', (run) => run({ type: 'addTimeline', timeline: { id: 'tl_b', name: 'Short cut' }, from: 'main' }));
  const { page, errors } = await openSaved('r2-history', path, clips);
  await expect(tabs(page)).toHaveCount(2);
  const v = (await tdoc(page)).timelines!;
  expect(v.map((t) => t.name)).toEqual(['Main', 'Short cut']);
  expect(await applyAsAgent(page, { type: 'onTimeline', timelineId: 'tl_b', commands: [{ type: 'trimClip', clipId: 'c2', edge: 'end', delta: -60 }] })).toBeNull();
  // Main unchanged and still shown.
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'true');
  expect((await tdoc(page)).clips.find((c) => c.id === 'c2')!.out).toBe(240);
  await openPanel(page, 'history');
  // History shows the shown timeline by default; All timelines tags each line with its timeline.
  await expect(page.locator('[data-testid=history-entry][data-timeline="tl_b"]')).toHaveCount(0);
  await page.getByTestId('panel-filter').click();
  await page.getByTestId('history-scope-all').click();
  await expect(page.getByTestId('history-entry').first().getByTestId('row-timeline')).toHaveText('Short cut');
  expect(errors).toEqual([]);
});

test('walkthrough: "make 3 versions with different hooks" from the chat, then exporting all of them names a file after each timeline', async () => {
  test.setTimeout(600_000);
  const { path, clips } = await makeTalkProject('r2-variants');
  const { app, page, errors } = await openSaved('r2-variants', path, clips, { chat: 'open' });
  await page.getByTestId('chat-input').fill('Make 3 versions with different hooks');
  await page.getByTestId('chat-input').press('Enter');
  await expect(tabs(page)).toHaveCount(4, { timeout: 60_000 });
  await expect(tabs(page)).toHaveText(['Main', 'Hook 1', 'Hook 2', 'Hook 3']);
  // The person still sees Main; each hook timeline has its own opening title.
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'true');
  for (const [i, hook] of ['Wait for the end', 'Nobody tells you this', 'I tried it for a week'].entries()) {
    await tab(page, `Hook ${i + 1}`).click();
    await expect.poll(async () => (await tdoc(page)).clips.filter((c) => c.text).map((c) => c.text)).toEqual([hook]);
  }
  await shot(page, 'r2-variants');
  // One undo step for the whole script (its chat card's Undo all is live).
  await tab(page, 'Main').click();
  await expect(page.getByTestId('tool-undo').last()).toBeEnabled();

  // Every timeline (the Timelines section's Select all): one folder, one file per timeline, named after it.
  const outDir = test.info().outputPath('export-all');
  mkdirSync(outDir, { recursive: true });
  await stubDialogs(app, { open: [outDir] });
  await dismissToasts(page);
  await page.getByTestId('open-export').click();
  // The shown timeline is checked by default.
  await expect(page.getByTestId('export-timeline-name')).toHaveText(['Main', 'Hook 1', 'Hook 2', 'Hook 3']);
  await expect(page.getByTestId('export-start')).toHaveText('Export video…');
  await page.getByTestId('export-select-all').click();
  await expect(page.getByTestId('export-timelines-count')).toHaveText('4 of 4 selected');
  await expect(page.getByTestId('export-start')).toHaveText('Export 4 videos…');
  await page.getByTestId('export-start').click();
  // While the batch runs the footer says which timeline ("2 of 4 · Hook 1 · 40%"), and the Export button can't start another.
  await expect(page.getByTestId('export-batch')).toContainText(/\d of 4 · /, { timeout: 60_000 });
  await expect(page.getByTestId('toast').filter({ hasText: 'Exported 4 timelines.' })).toBeVisible({ timeout: 480_000 });
  await expect(page.getByTestId('export-batch')).toHaveCount(0);
  // Each row says its file is done (until the dialog opens again).
  await expect(page.locator('[data-testid=export-timeline][data-state=done]')).toHaveCount(4);
  expect(readdirSync(outDir).filter((f) => f.endsWith('.mp4')).sort()).toEqual(['Hook 1.mp4', 'Hook 2.mp4', 'Hook 3.mp4', 'Main.mp4']);
  for (const f of ['Main.mp4', 'Hook 1.mp4']) {
    const p = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(outDir, f)], { timeout: 60_000, encoding: 'utf8' });
    expect(Number(p.stdout.trim())).toBeGreaterThan(7);
  }
  // A second export of them never replaces: the names get a number.
  // (Toasts close on their own after a while, so the second batch is waited for by its batch line, then its files.)
  await expect(page.getByTestId('export-start')).toHaveText('Export again');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-batch')).toContainText(/\d of 4 · /, { timeout: 60_000 });
  await expect(page.getByTestId('export-batch')).toHaveCount(0, { timeout: 480_000 });
  expect(readdirSync(outDir).filter((f) => f.endsWith('.mp4')).sort()).toEqual(['Hook 1 2.mp4', 'Hook 1.mp4', 'Hook 2 2.mp4', 'Hook 2.mp4', 'Hook 3 2.mp4', 'Hook 3.mp4', 'Main 2.mp4', 'Main.mp4']);
  expect(errors).toEqual([]);
});

test('the Export dialog checks which timelines to export; two of three make exactly those two files', async () => {
  test.setTimeout(480_000);
  const { path, clips } = await makeTalkProject('r3-export-pick', (run) => {
    run({ type: 'addTimeline', timeline: { id: 'tl_b', name: 'Hook B' }, from: 'main' });
    run({ type: 'addTimeline', timeline: { id: 'tl_c', name: 'Hook C' }, from: 'main' });
  });
  const { app, page, errors } = await openSaved('r3-export-pick', path, clips);
  await expect(tabs(page)).toHaveText(['Main', 'Hook B', 'Hook C']);
  await page.getByTestId('rail-tasks').click();
  const box = (name: string) => page.locator(`[data-testid=export-timeline][data-timeline-name="${name}"] input`);
  // Cmd+E: every timeline listed with its length, the shown one (Main) checked.
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-timeline-name')).toHaveText(['Main', 'Hook B', 'Hook C']);
  await expect(page.getByTestId('export-timeline-state')).toHaveText(['0:08', '0:08', '0:08']);
  await expect(page.getByTestId('export-timelines-count')).toHaveText('1 of 3 selected');
  await expect(box('Main')).toBeChecked();
  await expect(box('Hook B')).not.toBeChecked();
  await expect(box('Hook C')).not.toBeChecked();
  // Select none: nothing to export.
  await page.getByTestId('export-select-none').click();
  await expect(page.getByTestId('export-start')).toBeDisabled();
  await expect(page.getByTestId('export-timelines-hint')).toHaveText('Check at least one timeline to export.');
  // Two of three; the set is remembered when the dialog opens again.
  await box('Main').check();
  await box('Hook C').check();
  await expect(page.getByTestId('export-start')).toHaveText('Export 2 videos…');
  await page.getByTestId('export-close').click();
  await page.keyboard.press(`${mod}+e`);
  await expect(box('Main')).toBeChecked();
  await expect(box('Hook B')).not.toBeChecked();
  await expect(box('Hook C')).toBeChecked();
  await shot(page, 'r3-export-pick');

  const outDir = test.info().outputPath('export-pick');
  mkdirSync(outDir, { recursive: true });
  await stubDialogs(app, { open: [outDir] });
  await page.getByTestId('export-start').click();
  // The dialog's overall line, and one Tasks row per file.
  await expect(page.getByTestId('export-batch')).toContainText(/\d of 2 · /, { timeout: 60_000 });
  await expect(page.locator('[data-testid=task-row][data-kind=export]').filter({ hasText: 'Export Main.mp4' })).toHaveCount(1, { timeout: 240_000 });
  await expect(page.locator('[data-testid=task-row][data-kind=export]').filter({ hasText: 'Export Hook C.mp4' })).toHaveCount(1, { timeout: 240_000 });
  await expect(page.getByTestId('toast').filter({ hasText: 'Exported 2 timelines.' })).toBeVisible({ timeout: 240_000 });
  expect(readdirSync(outDir).filter((f) => f.endsWith('.mp4')).sort()).toEqual(['Hook C.mp4', 'Main.mp4']);
  // The footer says that it worked: the main button shows the files, Export again is beside it.
  await expect(page.getByTestId('export-success')).toHaveText('2 videos exported');
  await expect(page.getByTestId('export-reveal')).toHaveText('Show in folder');
  await expect(page.getByTestId('export-start')).toHaveText('Export again');
  await shot(page, 'r3-export-success');
  // Export again, but no folder picked: nothing was exported, and nothing claims it was.
  await stubDialogs(app, { open: [] });
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-success')).toHaveCount(0);
  await expect(page.getByTestId('export-start')).toHaveText('Export 2 videos…');
  await expect(page.getByTestId('export-done-line')).toHaveCount(0);
  await expect(page.locator('[data-testid=export-timeline][data-state=done]')).toHaveCount(2);
  // A new choice is a new export.
  await box('Hook B').check();
  await expect(page.getByTestId('export-success')).toHaveCount(0);
  await expect(page.getByTestId('export-start')).toHaveText('Export 3 videos…');
  expect(errors).toEqual([]);
});

test('a proposal: Yours and Claude\'s, the list of changes, Accept on top of your edits as one undo step', async () => {
  const { path, clips } = await makeTalkProject('r2-proposal');
  const { page, errors } = await openSaved('r2-proposal', path, clips, { chat: 'open' });
  await page.getByTestId('chat-input').fill('Try a version that feels warmer');
  await page.getByTestId('chat-input').press('Enter');
  const bar = page.getByTestId('proposal-bar');
  await expect(bar).toBeVisible({ timeout: 60_000 });
  // Yours is shown and unchanged; the tab of Main has the proposal dot; no new tab.
  await expect(tabs(page)).toHaveCount(1);
  await expect(page.getByTestId('proposal-yours')).toHaveAttribute('aria-checked', 'true');
  expect((await tdoc(page)).clips.find((c) => c.id === 'c1')!.filter).toBeUndefined();
  // Claude's: the warmer clips and the title.
  await page.getByTestId('proposal-theirs').click();
  await expect.poll(async () => (await tdoc(page)).clips.find((c) => c.id === 'c1')!.filter).toBe('warm');
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('proposal-changes').click();
  await expect(page.getByTestId('proposal-list')).toContainText('Proposed a warmer version');
  await shot(page, 'r2-proposal');
  // Back to Yours and keep editing: trim c2.
  await page.getByTestId('proposal-yours').click();
  await page.locator('[data-testid=clip][data-clip-id="a1"]').click();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await tdoc(page)).clips.some((c) => c.id === 'a1')).toBe(false);
  // Accept: Claude's changes on top of yours, the copy is gone.
  await page.getByTestId('proposal-accept').click();
  await expect(bar).toHaveCount(0);
  const after = await tdoc(page);
  expect(after.clips.find((c) => c.id === 'c1')!.filter).toBe('warm');
  expect(after.clips.some((c) => c.id === 'a1')).toBe(false);
  expect(after.timelines ?? []).toEqual([]);
  // One undo step takes Claude's changes back (and the proposal returns).
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await tdoc(page)).clips.find((c) => c.id === 'c1')!.filter).toBeUndefined();
  await expect(bar).toBeVisible();
  expect(errors).toEqual([]);
});

test('a proposal with a clash: what can\'t apply is listed before and after Accept; Reject drops it', async () => {
  const { path, clips } = await makeTalkProject('r2-clash');
  const { page, errors } = await openSaved('r2-clash', path, clips, { chat: 'open' });
  await page.getByTestId('chat-input').fill('Try a version that feels warmer');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('proposal-bar')).toBeVisible({ timeout: 60_000 });
  // The person deletes c1, which Claude made warmer.
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('proposal-clash-count')).toBeVisible();
  await page.getByTestId('proposal-changes').click();
  await expect(page.getByTestId('proposal-clashes')).toBeVisible();
  await page.getByTestId('proposal-accept').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Some changes could not apply.' })).toBeVisible();
  // The rest applied: c2 is warmer.
  expect((await tdoc(page)).clips.find((c) => c.id === 'c2')!.filter).toBe('warm');
  // Undo, then Reject instead: the copy goes, the timeline is as the person left it.
  await page.keyboard.press(`${mod}+z`);
  await expect(page.getByTestId('proposal-bar')).toBeVisible();
  await page.getByTestId('proposal-reject').click();
  await expect(page.getByTestId('proposal-bar')).toHaveCount(0);
  expect((await tdoc(page)).clips.find((c) => c.id === 'c2')!.filter).toBeUndefined();
  expect(errors).toEqual([]);
});

test('each timeline keeps its own view: zoom and scroll on Main, Fit on another tab, back to Main as it was', async () => {
  const { path, clips } = await makeTalkProject('r2-views', (run) => run({ type: 'addTimeline', timeline: { id: 'tl_b', name: 'Hook B' }, from: 'main' }));
  const { page, errors } = await openSaved('r2-views', path, clips);
  const scroller = page.getByTestId('timeline-scroll');
  const zoomNow = async () => Math.exp(Number(await page.getByTestId('zoom').inputValue()));
  const leftNow = () => scroller.evaluate((el) => el.scrollLeft);
  // Main: zoomed in and scrolled along.
  for (let i = 0; i < 6; i += 1) await page.getByRole('button', { name: /Zoom in/ }).click();
  await expect.poll(zoomNow).toBeGreaterThan(14);
  const mainZoom = await zoomNow();
  await scroller.evaluate((el) => {
    el.scrollLeft = 900;
  });
  await expect.poll(leftNow).toBeCloseTo(900, 0);
  const mainLeft = await leftNow();
  // Hook B (seen the first time: the view you came from), then Fit there.
  await tab(page, 'Hook B').click();
  await expect(tab(page, 'Hook B')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('fit').click();
  await expect.poll(zoomNow).toBeLessThan(10);
  await expect.poll(leftNow).toBe(0);
  const fitZoom = await zoomNow();
  // Back to Main: exactly the zoom and scroll it had.
  await tab(page, 'Main').click();
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(zoomNow).toBeCloseTo(mainZoom, 6);
  await expect.poll(leftNow).toBeCloseTo(mainLeft, 0);
  // And Hook B kept its Fit.
  await tab(page, 'Hook B').click();
  await expect.poll(zoomNow).toBeCloseTo(fitZoom, 3);
  await expect.poll(leftNow).toBe(0);
  // An empty new timeline starts at Fit (at the start); Main is still as it was afterwards.
  await page.getByTestId('timeline-add').click();
  await expect(tab(page, 'Timeline 3')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(leftNow).toBe(0);
  await tab(page, 'Main').click();
  await expect.poll(zoomNow).toBeCloseTo(mainZoom, 6);
  await expect.poll(leftNow).toBeCloseTo(mainLeft, 0);
  expect(errors).toEqual([]);
});

test('a reversed clip keeps getting ready while you look at another timeline, and a canceled copy is not a failed one', async () => {
  const { path, clips } = await makeTalkProject('r2-reverse');
  const { app, page, errors } = await openSaved('r2-reverse', path, clips);
  // A copy that takes long: it only ends when it is let go, with no file, as a canceled one does.
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { asked: number; released: number };
    g.asked = 0;
    g.released = 0;
    let end: ((v: null) => void)[] = [];
    ipcMain.removeHandler('media:reverseProxy');
    ipcMain.removeHandler('media:releaseReverseProxy');
    ipcMain.handle('media:reverseProxy', () => {
      g.asked += 1;
      return new Promise<null>((r) => end.push(r));
    });
    ipcMain.handle('media:releaseReverseProxy', () => {
      g.released += 1;
      // (Late, as a stopped ffmpeg is: a newer request may be waiting by then.)
      const now = end;
      end = [];
      setTimeout(() => now.forEach((r) => r(null)), 300);
    });
  });
  const counts = () => app.evaluate(() => { const g = globalThis as unknown as { asked: number; released: number }; return [g.asked, g.released]; });
  const note = page.getByTestId('preparing-reverse');
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click({ button: 'right' });
  await page.getByTestId('clip-menu-reverse').click();
  // (Not at the very start: the playhead's handle lies over the ruler there.)
  await page.getByTestId('ruler').click({ position: { x: 60, y: 8 } });
  await expect(note).toContainText('Preparing');

  // Another timeline and back: the same copy, still on its way.
  await page.getByTestId('timeline-add').click();
  await expect(tab(page, 'Timeline 2')).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(600);
  await tab(page, 'Main').click();
  await expect(note).toContainText('Preparing');
  expect(await counts()).toEqual([1, 0]);

  // Undo lets it go; Redo asks again. The first one's late end does not count for the second.
  await page.keyboard.press(`${mod}+z`);
  await expect(note).toHaveCount(0);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(note).toContainText('Preparing');
  await page.waitForTimeout(800);
  await expect(note).toContainText('Preparing');
  expect(await counts()).toEqual([2, 1]);

  // A copy of the project, opened from it, has the same reversed clip: asked for again there.
  const copy = join(dirname(path), 'r2-reverse-copy.cutroom');
  await stubDialogs(app, { save: copy, open: [copy], trustAnswer: 1 });
  await page.keyboard.press(`${mod}+Shift+s`);
  await expect(page.getByTestId('toast').filter({ hasText: 'Saved a copy as' })).toBeVisible();
  await openProjectViaMenu(page);
  await expect(page.getByTestId('project-name')).toHaveText('r2-reverse-copy');
  await expect.poll(counts).toEqual([3, 2]);
  expect(errors).toEqual([]);
});
