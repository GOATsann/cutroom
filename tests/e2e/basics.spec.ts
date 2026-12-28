/**
 * Editing basics, in the window:
 *  - Home shows a picture for EVERY project (they used to stop after the first answer), and a project
 *    whose first clip's file is gone shows its next usable picture.
 *  - Media: select several files (click, Cmd or Ctrl+click, Shift+click, Cmd or Ctrl+A, Escape),
 *    remove them from the project (menu and Delete; never while a clip on any timeline uses them; one
 *    Undo brings them back; the files stay on disk), add several to the timeline in the list's order,
 *    drag several together, and "Select unused media".
 *  - Timeline tabs: Cmd or Ctrl+click and Shift+click select several; Duplicate and Delete act on all
 *    of them as one undo step; one timeline always stays.
 *  - Sync by audio: two cameras line up by what they heard, in one undo step.
 *  - `cutroom mcp` started from another folder: its standard output holds only its messages, and a
 *    sound effect is found.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Editor, PROJECT_SCHEMA, emptyDoc } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { appEnv, dismissToasts, doc, expect, fixture, launch, makeTalkProject, openInto, openSaved, root, run as runTool, shot, test, tmpDir, type Launched } from './helpers';

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const USER = { kind: 'user' as const, name: 'You' };

type AnyDoc = {
  activeTimeline?: string;
  media: { id: string; name: string }[];
  clips: { id: string; mediaId: string | null; trackId: string; start: number; out: number; in: number }[];
  tracks: { id: string; kind: string }[];
  timelines?: { id: string; name: string; proposal?: unknown; clips?: { mediaId: string | null }[] }[];
};
const adoc = async (page: Page) => (await doc(page)) as unknown as AnyDoc;
const mediaIds = async (page: Page) => (await adoc(page)).media.map((m) => m.id);

/* ------------------------------------------------------------------ Home */

const userDataOf = (name: string) => join(tmpDir, `user-data-${name}`);

/** A saved project with the test video on its timeline; with `goneFirst`, a first clip whose file is not there. */
async function seedProject(path: string, name: string, goneFirst = false): Promise<void> {
  const d = emptyDoc(name);
  const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: d, history: [] });
  const media = join(path, '..', 'media');
  mkdirSync(media, { recursive: true });
  const file = join(media, 'clip.mp4');
  copyFileSync(fixture, file);
  const probe = { durationSec: 8, hasVideo: true, hasAudio: false, width: 1280, height: 720, fps: 30 };
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  let at = 0;
  if (goneFirst) {
    run({ type: 'addMedia', media: { id: 'm0', path: join(media, 'gone.mp4'), name: 'gone.mp4', kind: 'video', probe, proxy: null } });
    run({ type: 'addClip', clip: { id: 'c0', trackId: v.id, mediaId: 'm0', start: 0, in: 0, out: 60 } });
    at = 60;
  }
  run({ type: 'addMedia', media: { id: 'm1', path: file, name: 'clip.mp4', kind: 'video', probe, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: at, in: 0, out: 240 } });
  await writeProject(path, ed.toFile(), { backup: false });
}

test('Home: every project gets its picture, and a project whose first file is gone shows the next one', async () => {
  const name = 'basics-home';
  rmSync(userDataOf(name), { recursive: true, force: true });
  const projects = join(userDataOf(name), 'projects');
  const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'];
  const paths: string[] = [];
  for (const n of names) {
    const path = join(projects, n, `${n}.cutroom`);
    // Foxtrot's first clip points at a file that is not there.
    await seedProject(path, n, n === 'Foxtrot');
    paths.push(realpathSync(path));
  }
  // Projects Cutroom saved itself (its own record says so): Home may read their media for a picture.
  writeFileSync(join(userDataOf(name), 'trusted-media.json'), JSON.stringify({ version: 2, files: [], folders: [], savedProjects: paths }));

  const { page, errors } = await launch(name, 'e2e', { home: true, keepData: true });
  await expect(page.getByTestId('home-project')).toHaveCount(names.length);
  // Every card, not only the first one answered.
  for (const n of names) {
    await expect(page.locator(`[data-testid=home-project][data-name="${n}"]`).getByTestId('home-thumb'), `the picture of ${n}`).toHaveAttribute('data-has-picture', 'true', { timeout: 60_000 });
  }
  await shot(page, 'basics-home-pictures');
  expect(errors).toEqual([]);
});

/* ----------------------------------------------------------------- Media */

/**
 * The talk project (talk.mp4 = m1, used by c1, c2 and a1) plus three files on no timeline
 * (b-roll.mp4 = m2, cutaway.mp4 = m3, extra.mp4 = m4) and a second timeline "Hook 2" that still
 * uses talk.mp4.
 */
async function makeMediaProject(name: string) {
  return makeTalkProject(name, (run, _ed, dir) => {
    const probe = { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 };
    for (const [id, file] of [
      ['m2', 'b-roll.mp4'],
      ['m3', 'cutaway.mp4'],
      ['m4', 'extra.mp4'],
    ]) {
      const path = join(dir, 'media', file);
      copyFileSync(fixture, path);
      run({ type: 'addMedia', media: { id, path, name: file, kind: 'video', probe, proxy: null } });
    }
    run({ type: 'addTimeline', timeline: { id: 'tl_hook', name: 'Hook 2' }, from: 'main' });
  });
}

const row = (page: Page, file: string) => page.locator('[data-testid=media-item]').filter({ hasText: file });
const selectedRows = (page: Page) => page.locator('[data-testid=media-item][aria-selected=true]');
const selectedNames = (page: Page) => selectedRows(page).locator('.name').allTextContents();

async function mediaRemove(l: Launched) {
  const { path, dir, clips } = await makeMediaProject('basics-media');
  await openInto(l, path, clips);
  const { page } = l;
  const list = page.getByTestId('media-list');
  await expect(list).toHaveAttribute('role', 'listbox');
  await expect(list).toHaveAttribute('aria-multiselectable', 'true');
  await expect(page.getByTestId('media-item')).toHaveCount(4);

  // A click selects one file (and adds nothing to the timeline).
  await row(page, 'b-roll.mp4').click();
  expect(await selectedNames(page)).toEqual(['b-roll.mp4']);
  expect((await adoc(page)).clips).toHaveLength(clips);
  // Cmd or Ctrl+click adds one; Shift+click selects the run from the row clicked last.
  await row(page, 'extra.mp4').click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedNames(page)).toEqual(['b-roll.mp4', 'extra.mp4']);
  await expect(page.getByTestId('media-selected')).toHaveText('2 selected');
  await row(page, 'b-roll.mp4').click();
  await row(page, 'extra.mp4').click({ modifiers: ['Shift'] });
  expect(await selectedNames(page)).toEqual(['b-roll.mp4', 'cutaway.mp4', 'extra.mp4']);
  // Cmd or Ctrl+A: every file; Escape: none. Neither touches the timeline's own selection or clips.
  await page.keyboard.press(`${mod}+a`);
  await expect(selectedRows(page)).toHaveCount(4);
  await expect(page.locator('[data-testid=clip][aria-selected=true]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(selectedRows(page)).toHaveCount(0);
  // Arrows move, Shift+arrow grows.
  await row(page, 'b-roll.mp4').click();
  await page.keyboard.press('Shift+ArrowDown');
  expect(await selectedNames(page)).toEqual(['b-roll.mp4', 'cutaway.mp4']);

  // The menu: Remove from project says the files stay, and the names are all in view.
  await row(page, 'cutaway.mp4').click({ button: 'right' });
  const remove = page.getByTestId('media-menu-remove');
  await expect(remove).toContainText('Remove from project');
  await expect(remove).toContainText('The files stay on your computer.');
  for (const id of ['media-menu-add', 'media-menu-select-all', 'media-menu-select-unused', 'media-menu-remove']) await expect(page.getByTestId(id)).toBeVisible();
  const menuBox = (await page.getByRole('menu').boundingBox())!;
  expect(await page.getByRole('menu').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(menuBox.width).toBeLessThan(360);
  await shot(page, 'basics-media-menu');
  await remove.click();
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm4']);
  const toast = page.getByTestId('toast').filter({ hasText: 'Removed 2 files from the project.' });
  await expect(toast).toContainText('The files are still on your computer.');
  // Nothing was deleted on disk.
  for (const f of ['b-roll.mp4', 'cutaway.mp4', 'extra.mp4', 'talk.mp4']) expect(existsSync(join(dir, 'media', f)), f).toBe(true);
  // One Undo (the toast's) brings both back, in their places.
  await page.getByTestId('toast-undo-media').click();
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3', 'm4']);
  await dismissToasts(page);

  // Delete with Media focused removes the selected file, never a clip on the timeline; Cmd or Ctrl+Z undoes it.
  await row(page, 'extra.mp4').click();
  await page.keyboard.press('Delete');
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3']);
  expect((await adoc(page)).clips).toHaveLength(clips);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3', 'm4']);
  await dismissToasts(page);
  // Backspace does the same.
  await row(page, 'extra.mp4').click();
  await page.keyboard.press('Backspace');
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3']);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3', 'm4']);
  await dismissToasts(page);

  // A file in use stays, and the message says where: both timelines, with their clip counts.
  await row(page, 'talk.mp4').click();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('toast').filter({ hasText: '"talk.mp4" is still used on the timeline "Main" (3 clips) and on the timeline "Hook 2" (3 clips). Delete those clips first.' })).toBeVisible();
  expect(await mediaIds(page)).toEqual(['m1', 'm2', 'm3', 'm4']);
  await dismissToasts(page);
  // Used only on a timeline that is NOT shown: still refused. (Main's clips of it deleted first.)
  for (const id of ['c1', 'c2', 'a1']) {
    await page.locator(`[data-testid=clip][data-clip-id="${id}"]`).click();
    await page.keyboard.press('Delete');
  }
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(0);
  await dismissToasts(page);
  // Select all from the menu of the empty part of the list: the next Delete is about the files.
  const box = (await list.boundingBox())!;
  await list.click({ button: 'right', position: { x: box.width / 2, y: box.height - 8 } });
  await page.getByTestId('media-menu-select-all').click();
  await expect(selectedRows(page)).toHaveCount(4);
  await page.keyboard.press('Delete');
  await expect.poll(() => mediaIds(page)).toEqual(['m1']);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3', 'm4']);
  await dismissToasts(page);
  // Everything selected: the unused ones go in one step, the used one stays and the message names Hook 2.
  await row(page, 'talk.mp4').click();
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.press('Delete');
  await expect.poll(() => mediaIds(page)).toEqual(['m1']);
  await expect(page.getByTestId('toast').filter({ hasText: '"talk.mp4" is still used on the timeline "Hook 2" (3 clips). Delete those clips first.' })).toBeVisible();
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => mediaIds(page)).toEqual(['m1', 'm2', 'm3', 'm4']);
  for (const f of ['b-roll.mp4', 'cutaway.mp4', 'extra.mp4', 'talk.mp4']) expect(existsSync(join(dir, 'media', f)), f).toBe(true);
}

async function mediaAdd(l: Launched) {
  const { path, clips } = await makeMediaProject('basics-media-add');
  await openInto(l, path, clips);
  const { page } = l;
  const videoTrack = (await adoc(page)).clips.find((c) => c.id === 'c1')!.trackId;
  const onVideo = async () => (await adoc(page)).clips.filter((c) => c.trackId === videoTrack).sort((a, b) => a.start - b.start);

  // Select unused media: the files no timeline uses (talk.mp4 is used on both).
  await row(page, 'talk.mp4').click({ button: 'right' });
  await page.getByTestId('media-menu-select-unused').click();
  expect(await selectedNames(page)).toEqual(['b-roll.mp4', 'cutaway.mp4', 'extra.mp4']);
  await shot(page, 'basics-media-selected');

  // Preview is for one file: it plays in its own window, and nothing goes on the timeline.
  await row(page, 'cutaway.mp4').click({ button: 'right' });
  await expect(page.getByTestId('media-menu-add')).toBeVisible();
  await expect(page.getByTestId('media-menu-preview')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await row(page, 'talk.mp4').click({ button: 'right' });
  await page.getByTestId('media-menu-preview').click();
  const player = page.getByTestId('media-preview-player');
  await expect.poll(() => player.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(0.2);
  await shot(page, 'basics-media-preview');
  // Space belongs to the player; Escape closes it.
  await page.keyboard.press('Space');
  await expect.poll(() => player.evaluate((v) => (v as HTMLVideoElement).paused)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('media-preview')).toHaveCount(0);
  expect((await adoc(page)).clips.length).toBe(clips);
  await page.getByTestId('media-list').press('Escape');
  await row(page, 'talk.mp4').click({ button: 'right' });
  await page.getByTestId('media-menu-select-unused').click();

  // Add to timeline from the menu: all three, in the list's order, one after the other; one undo step.
  await row(page, 'cutaway.mp4').click({ button: 'right' });
  await page.getByTestId('media-menu-add').click();
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(clips + 3);
  expect((await onVideo()).slice(2).map((c) => [c.mediaId, c.start])).toEqual([
    ['m2', 240],
    ['m3', 480],
    ['m4', 720],
  ]);
  // The three new clips are selected.
  await expect(page.locator('[data-testid=clip][aria-selected=true]')).toHaveCount(3);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(clips);

  // Enter with Media focused adds the selection too.
  await row(page, 'b-roll.mp4').click();
  await row(page, 'cutaway.mp4').click({ modifiers: ['Shift'] });
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(clips + 2);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(clips);

  // Drag two selected files together onto the video track, past the last clip: both land, in order.
  await row(page, 'cutaway.mp4').click();
  await row(page, 'extra.mp4').click({ modifiers: ['ControlOrMeta'] });
  const lane = page.locator(`[data-testid=track][data-track-id="${videoTrack}"] .lane`);
  const before = (await adoc(page)).clips.length;
  await row(page, 'extra.mp4').dragTo(lane, { targetPosition: { x: 900, y: 20 } });
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(before + 2);
  // (Wherever the drop landed: the two are on the video track, in the list's order, touching.)
  const dropped = (await onVideo()).filter((c) => c.mediaId !== 'm1');
  expect(dropped.map((c) => c.mediaId)).toEqual(['m3', 'm4']);
  expect(dropped[1].start).toBe(dropped[0].start + 240);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(before);
  // A row that is not selected drags alone.
  await row(page, 'b-roll.mp4').dragTo(lane, { targetPosition: { x: 900, y: 20 } });
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(before + 1);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(before);

  // As before: a double-click adds that one file, and so does its + button; a single click adds nothing.
  await row(page, 'b-roll.mp4').click();
  expect((await adoc(page)).clips).toHaveLength(before);
  await row(page, 'b-roll.mp4').dblclick();
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(before + 1);
  await row(page, 'extra.mp4').getByRole('button').first().click();
  await expect.poll(async () => (await adoc(page)).clips.length).toBe(before + 2);
  expect((await onVideo()).slice(2).map((c) => c.mediaId)).toEqual(['m2', 'm4']);
}

/* ------------------------------------------------------------------ Tabs */

const tabs = (page: Page) => page.getByTestId('timeline-tab');
const tab = (page: Page, name: string) => tabs(page).filter({ hasText: new RegExp(`^${name}$`) });
const tabNames = async (page: Page) => ((await adoc(page)).timelines ?? []).filter((t) => !t.proposal).map((t) => t.name);

async function timelineTabs(l: Launched) {
  const { path, clips } = await makeTalkProject('basics-tabs', (run) => {
    for (const n of [2, 3, 4]) run({ type: 'addTimeline', timeline: { id: `tl_${n}`, name: `Hook ${n}` }, from: 'main' });
  });
  await openInto(l, path, clips);
  const { page } = l;
  await expect(tabs(page)).toHaveCount(4);
  await expect(page.getByTestId('timeline-tabs')).toHaveAttribute('aria-multiselectable', 'true');

  // A plain click still shows the timeline.
  await tab(page, 'Hook 2').click();
  await expect(tab(page, 'Hook 2')).toHaveAttribute('aria-selected', 'true');
  expect((await adoc(page)).activeTimeline).toBe('tl_2');
  await expect(page.locator('[data-testid=timeline-tab][data-picked=true]')).toHaveCount(0);

  // Cmd or Ctrl+click selects with the shown tab, and does not switch.
  await tab(page, 'Hook 4').click({ modifiers: ['ControlOrMeta'] });
  expect((await adoc(page)).activeTimeline).toBe('tl_2');
  await expect(page.locator('[data-testid=timeline-tab][data-picked=true]')).toHaveCount(2);
  await expect(tab(page, 'Hook 4')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'Hook 3')).toHaveAttribute('aria-selected', 'false');
  // Shift+click: the run from the tab clicked last (Hook 4) to this one.
  await tab(page, 'Hook 2').click({ modifiers: ['Shift'] });
  await expect(page.locator('[data-testid=timeline-tab][data-picked=true]')).toHaveCount(3);
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'false');
  await shot(page, 'basics-tabs-selected');

  // The menu of a selected tab is about all three: Duplicate makes three copies in one step.
  await tab(page, 'Hook 3').click({ button: 'right' });
  await expect(page.getByTestId('timeline-menu-duplicate')).toHaveText(/Duplicate 3 timelines/);
  await expect(page.getByTestId('timeline-menu-delete')).toHaveText(/Delete 3 timelines/);
  await expect(page.getByTestId('timeline-menu-rename')).toBeDisabled();
  await page.getByTestId('timeline-menu-duplicate').click();
  await expect.poll(() => tabNames(page)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4', 'Hook 2 copy', 'Hook 3 copy', 'Hook 4 copy']);
  // The tab on screen stayed; one Undo takes all three copies away.
  expect((await adoc(page)).activeTimeline).toBe('tl_2');
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(() => tabNames(page)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4']);

  // Every tab selected: Delete is off (one timeline must stay).
  await tab(page, 'Main').click();
  await tab(page, 'Hook 4').click({ modifiers: ['Shift'] });
  await expect(page.locator('[data-testid=timeline-tab][data-picked=true]')).toHaveCount(4);
  await tab(page, 'Hook 2').click({ button: 'right' });
  await expect(page.getByTestId('timeline-menu-delete')).toBeDisabled();
  await page.keyboard.press('Escape');
  // Escape on a tab ends the selection.
  await tab(page, 'Main').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid=timeline-tab][data-picked=true]')).toHaveCount(0);

  // Delete three (the shown one among them) in one step; the toast's Undo brings all three back.
  await tab(page, 'Hook 2').click({ modifiers: ['ControlOrMeta'] });
  await tab(page, 'Hook 3').click({ modifiers: ['ControlOrMeta'] });
  await tab(page, 'Hook 2').click({ button: 'right' });
  await page.getByTestId('timeline-menu-delete').click();
  await expect.poll(() => tabNames(page)).toEqual(['Hook 4']);
  await expect(page.getByTestId('toast').filter({ hasText: 'Deleted 3 timelines.' })).toBeVisible();
  // The last tab's own Delete is off.
  await tab(page, 'Hook 4').click({ button: 'right' });
  await expect(page.getByTestId('timeline-menu-delete')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByTestId('toast-undo-timeline').click();
  await expect.poll(() => tabNames(page)).toEqual(['Main', 'Hook 2', 'Hook 3', 'Hook 4']);
  await expect(page.getByTestId('clip')).toHaveCount(clips);

  // A tab outside the selection: its menu is about that tab alone.
  await tab(page, 'Hook 2').click({ modifiers: ['ControlOrMeta'] });
  await tab(page, 'Hook 4').click({ button: 'right' });
  await expect(page.getByTestId('timeline-menu-duplicate')).toHaveText(/^Duplicate/);
  await expect(page.getByTestId('timeline-menu-duplicate')).not.toHaveText(/timelines/);
  await page.keyboard.press('Escape');
}

/* ----------------------------------------------------------------- Sync */

const speech = (name: string) => join(root, 'tests', 'fixtures', `speech-${name}.flac`);
const camClip = async (page: Page, id: string) => (await adoc(page)).clips.find((c) => c.id === id)!;
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

/** Two cameras that recorded the same talk, one after the other, end up on top of each other at the same moment. */
async function syncByAudio(l: Launched) {
  const cam = (id: string, sec: number, sound = true) => ({ id, name: `${id}.mp4`, kind: 'video' as const, probe: { durationSec: sec, hasVideo: true, hasAudio: sound, width: 320, height: 180, fps: 30 }, proxy: null });
  const saved = await makeTalkProject('sync-sound', (run2, ed, dir) => {
    for (const c of [...ed.doc.clips]) if (ed.doc.clips.some((x) => x.id === c.id)) run2({ type: 'deleteClip', clipId: c.id });
    const v1 = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    for (const [id, sec, sound] of [['wide', 8, true], ['close', 5, true], ['screen', 8, false]] as const) run2({ type: 'addMedia', media: { ...cam(id, sec, sound), path: join(dir, 'media', `${id}.mp4`) } });
    run2({ type: 'addTrack', track: { id: 'cams', name: 'Cameras', kind: 'video' }, index: 0 });
    run2({ type: 'addClip', clip: { id: 'k-screen', trackId: v1, mediaId: 'screen', start: 0, in: 0, out: 240 } });
    run2({ type: 'addClip', clip: { id: 'k-wide', trackId: 'cams', mediaId: 'wide', start: 0, in: 0, out: 240 } });
    run2({ type: 'addClip', clip: { id: 'k-close', trackId: 'cams', mediaId: 'close', start: 240, in: 0, out: 150 } });
  });
  const media = join(saved.dir, 'media');
  const ff = async (args: string[]) => {
    const r = await runTool('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout: 60_000 });
    expect(r.status, String(r.stderr)).toBe(0);
  };
  const talk = join(media, 'talk-all.wav');
  await ff(['-i', speech('first'), '-i', speech('kitchen'), '-i', speech('second'), '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1,aresample=48000,apad', '-t', '8', talk]);
  const picture = (hz: number, sec: number) => ['-f', 'lavfi', '-i', `testsrc2=s=320x180:r=30:d=${sec},hue=h=${hz}`];
  await ff([...picture(0, 8), '-i', talk, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(media, 'wide.mp4')]);
  // The second camera starts 2 s later, further away: quieter, duller, with hiss.
  await ff([...picture(120, 5), '-ss', '2', '-i', talk, '-f', 'lavfi', '-i', 'anoisesrc=a=0.004:d=5:r=48000', '-filter_complex', '[1:a]volume=0.3,lowpass=f=3000[q];[q][2:a]amix=inputs=2:normalize=0[o]', '-map', '0:v', '-map', '[o]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '5', join(media, 'close.mp4')]);
  await ff([...picture(200, 8), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(media, 'screen.mp4')]);

  await openInto(l, saved.path, saved.clips);
  const { page } = l;
  // One clip alone: the item is there, greyed out, and its tip says what to do.
  await clipEl(page, 'k-wide').click();
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-sync-sound')).toBeDisabled();
  await page.keyboard.press('Escape');
  // All three, from the menu of the wide one: it stays, the close one moves onto it.
  await clipEl(page, 'k-close').click({ modifiers: ['Shift'] });
  await clipEl(page, 'k-screen').click({ modifiers: ['Shift'] });
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await shot(page, 'sync-sound-menu');
  await page.getByTestId('clip-menu-sync-sound').click();
  await expect.poll(async () => Math.abs((await camClip(page, 'k-close')).start - 60)).toBeLessThanOrEqual(1);
  expect(await camClip(page, 'k-wide')).toMatchObject({ start: 0, in: 0, trackId: 'cams' });
  expect((await camClip(page, 'k-screen')).start).toBe(0);
  expect((await camClip(page, 'k-close')).trackId).not.toBe('cams');
  await expect(page.getByText('Synced 1 clip to "wide.mp4"').first()).toBeVisible();
  await shot(page, 'sync-sound-done');
  // Again: nothing to do, and it says so.
  await dismissToasts(page);
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await page.getByTestId('clip-menu-sync-sound').click();
  await expect(page.getByText('These clips are already in sync.')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => await camClip(page, 'k-close')).toMatchObject({ start: 240, trackId: 'cams' });
  expect(((await doc(page)).tracks as unknown as { kind: string }[]).filter((t) => t.kind === 'video')).toHaveLength(2);
  // The menu opened on the wide one's separate audio does the same: its picture stays.
  await dismissToasts(page);
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await page.getByTestId('clip-menu-detach-audio').click();
  const audio = () => adoc(page).then((d) => (d.clips as unknown as { id: string; linkedTo?: string }[]).find((c) => c.linkedTo === 'k-wide')?.id);
  await expect.poll(audio).toBeTruthy();
  const heard = (await audio())!;
  await clipEl(page, heard).click();
  await clipEl(page, 'k-close').click({ modifiers: ['Shift'] });
  await clipEl(page, heard).click({ button: 'right' });
  await page.getByTestId('clip-menu-sync-sound').click();
  await expect.poll(async () => Math.abs((await camClip(page, 'k-close')).start - 60)).toBeLessThanOrEqual(1);
  expect(await camClip(page, 'k-wide')).toMatchObject({ start: 0, in: 0, trackId: 'cams' });
}

test('Media, timeline tabs and Sync by audio, in one window', async () => {
  test.setTimeout(180_000);
  const start = await makeTalkProject('basics-window');
  const l = await openSaved('basics-window', start.path, start.clips);
  await test.step('Media: select several, remove them (the files stay), Undo', () => mediaRemove(l));
  await test.step('Media: select unused, add and drag several', () => mediaAdd(l));
  await test.step('Timeline tabs: select, duplicate and delete several', () => timelineTabs(l));
  await test.step('Sync by audio: from the picture and from its separate audio, one undo', () => syncByAudio(l));
  expect(l.errors).toEqual([]);
});

/* ----------------------------------------------------------------- stdio */

function textOf(r: unknown): string {
  return ((r as { content: { type: string; text: string }[] }).content.find((c) => c.type === 'text') ?? { text: '' }).text;
}

test('cutroom mcp started from another folder: only its messages on standard output, and a sound effect is found', async () => {
  const { path } = await makeTalkProject('basics-stdio');
  const userData = userDataOf('basics-stdio');
  rmSync(userData, { recursive: true, force: true });
  // Any folder but Cutroom's own.
  const elsewhere = join(tmpDir, 'basics-stdio-elsewhere');
  mkdirSync(elsewhere, { recursive: true });

  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'bin', 'cutroom.mjs'), 'mcp', '--project', path], env: appEnv(userData), stderr: 'pipe', cwd: elsewhere });
  // A line on standard output that is not a message is an error here.
  const broken: string[] = [];
  transport.onerror = (e) => broken.push(String(e));
  let stderr = '';
  transport.stderr?.on('data', (b: Buffer) => (stderr += b.toString()));
  const client = new Client({ name: 'basics-stdio', version: '1.0.0' });
  client.onerror = (e) => broken.push(String(e));
  await client.connect(transport);

  const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  // A sound effect by name: found from any folder, copied into the project and placed.
  const r = await client.callTool({ name: 'run_script', arguments: { version: p.version, description: 'Added a whoosh', code: `const c = await cutroom.addSoundEffect({ name: 'whoosh', at: '1s' }); return c.start;` } });
  expect(textOf(r)).not.toMatch(/no sound effect|can't find/i);
  expect(JSON.parse(textOf(r))).toMatchObject({ ok: true, result: 30 });
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { doc: { media: { name: string }[] } };
  expect(onDisk.doc.media.some((m) => /whoosh/i.test(m.name))).toBe(true);
  // A name that is not in the library is still told apart from a missing file.
  const again = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  const bad = await client.callTool({ name: 'run_script', arguments: { version: again.version, code: `await cutroom.addSoundEffect({ name: 'kazoo', at: 0 });` } });
  expect(textOf(bad)).toMatch(/no sound effect called \\*"kazoo/i);

  // A preview render picks the HDR tone map (its log line used to go to standard output).
  const prev = await client.callTool({ name: 'render_preview', arguments: { from: 0, to: 30, frames: 1 } });
  expect(JSON.parse(textOf(prev)).ok).toBe(true);
  await client.close();
  expect(broken).toEqual([]);
  // The log line, when there was one, went to standard error.
  if (/HDR to SDR tone map/.test(stderr)) expect(stderr).toMatch(/\[cutroom\] HDR to SDR tone map: /);
});
