import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ElectronApplication, type Page } from '@playwright/test';
import { CAPTION_PRESETS } from '../../src/core';
import { addTextClip, dismissToasts, doc, expect, makeTalkProject, openInto, openSaved, prompts, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * Templates. A walkthrough: make a "Build log" template from a
 * project (an intro that stays the same, the CTA title, karaoke captions, notes for Claude),
 * start a new project from it on the Templates page, ask Claude (mocked) to edit and see the notes in
 * its system prompt, then share the template as one file and import it again. Also: the pin badge and
 * its menu, a template that is open can't be deleted, export presets, and Delete with its question.
 */

type KitDoc = {
  settings: { name: string };
  kit?: { notes?: string; template?: string; house?: { caption?: unknown }; exportSettings?: { size: string } };
  clips: { id: string; keep?: boolean; text?: string; trackId: string; style?: { upcoming?: number } }[];
  tracks: { id: string; kind: string }[];
};
const kdoc = async (page: Page) => (await doc(page)) as unknown as KitDoc;

async function projectMenu(page: Page, item: string) {
  await page.getByTestId('project-menu').click();
  await page.getByTestId(item).click();
}

async function staysTheSame(page: Page, clipId: string) {
  await page.locator(`[data-testid=clip][data-clip-id="${clipId}"]`).click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-keep')).toHaveText('Stays the same in templates');
  await page.getByTestId('clip-menu-keep').click();
}

/** The "Build log" project: the talk in two clips (c1, c2), karaoke captions. */
async function buildLogProject(name: string) {
  const { path, clips } = await makeTalkProject(name, (run, ed) => {
    const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    run({ type: 'addClip', clip: { id: 'cap1', trackId: captions, mediaId: null, text: 'today I build', start: 90, in: 0, out: 45 } });
    // Karaoke captions (the look auto captions give; set here so the step needs no speech-to-text).
    run({ type: 'setTextStyle', clipId: 'cap1', style: CAPTION_PRESETS.Karaoke });
  });
  return { path, clips };
}

async function templateRows(page: Page) {
  return page.getByTestId('template-row');
}

async function lastSystemPrompt(app: ElectronApplication): Promise<string> {
  const calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  return String(calls[calls.length - 1]?.options.systemPrompt ?? '');
}

test('walkthrough: make a "Build log" template, start a project from it, Claude follows its notes, share and import it', async () => {
  test.setTimeout(600_000);
  const { path, clips } = await buildLogProject('r3-build-log');
  const { app, page, errors } = await openSaved('r3-build-log', path, clips, { chat: 'open' });

  // The intro (c1) stays the same: a pin badge shows on it; the menu now offers the way back.
  await staysTheSame(page, 'c1');
  await expect(page.locator('[data-testid=clip][data-clip-id="c1"] [data-testid=keep-badge]')).toBeVisible();
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-keep')).toHaveText('Can be replaced in templates');
  await page.keyboard.press('Escape');
  // Only camera clips have the choice.
  await page.locator('[data-testid=clip][data-clip-id="cap1"]').click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-keep')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // The CTA title (text always stays the same).
  await addTextClip(page, 'title');
  await page.getByTestId('text-clip-input').fill('Follow for part 2');
  await page.getByTestId('text-clip-input').press('Enter');
  await expect.poll(async () => (await kdoc(page)).clips.some((c) => c.text === 'Follow for part 2')).toBe(true);
  const cta = (await kdoc(page)).clips.find((c) => c.text === 'Follow for part 2')!;
  await page.locator(`[data-testid=clip][data-clip-id="${cta.id}"]`).click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-keep')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Notes for Claude.
  await projectMenu(page, 'menu-notes');
  await page.getByTestId('notes-field').fill('Hook in 2 s, karaoke captions, end on the CTA.');
  await page.getByTestId('notes-save').click();
  await expect.poll(async () => (await kdoc(page)).kit?.notes).toBe('Hook in 2 s, karaoke captions, end on the CTA.');

  // Make template: a toast with Show templates.
  await projectMenu(page, 'menu-make-template');
  const made = page.getByTestId('toast').filter({ hasText: /Saved the template/ });
  await expect(made).toBeVisible({ timeout: 30_000 });
  await shot(page, 'r3-made');
  await made.getByRole('button', { name: 'Show templates' }).click();
  await expect(page.getByTestId('templates-dialog')).toBeVisible();
  await expect(await templateRows(page)).toHaveCount(1);
  await shot(page, 'r3-templates-page');

  // Rename it "Build log".
  await page.getByTestId('template-rename').click();
  await page.getByTestId('template-name-field').fill('Build log');
  await page.getByTestId('template-name-field').press('Enter');
  await expect((await templateRows(page)).first()).toHaveAttribute('data-name', 'Build log');

  // Editing the project afterwards never changes the template (it is a copy).
  await page.getByTestId('templates-close').click();
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click();
  await page.keyboard.press('Delete');

  // New project from the template: every clip but the captions in place, one slot (c2), the notes kept.
  await projectMenu(page, 'menu-templates');
  await page.getByTestId('template-new-project').first().click();
  await expect(page.getByTestId('templates-dialog')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('project-name')).toHaveText('Build log');
  const d = await kdoc(page);
  expect(d.clips.map((c) => c.id).sort()).toEqual(['a1', 'c1', 'c2', cta.id].sort());
  await expect(page.getByTestId('slots-count')).toHaveText('0 of 1 slots filled');
  expect(d.kit?.template).toBe('Build log');
  expect(d.kit?.notes).toBe('Hook in 2 s, karaoke captions, end on the CTA.');
  // The caption style comes along as the template's house style (karaoke).
  expect(d.kit?.house?.caption).toBeTruthy();
  await expect(page.getByTestId('keep-badge')).toHaveCount(1);
  // Media lists what you add: the template's own files are on the timeline, not in the list.
  await expect(page.getByTestId('media-item')).toHaveCount(0);
  await page.locator('[data-testid=clip][data-clip-id="c1"]').click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-replace')).toBeVisible();
  await expect(page.getByTestId('clip-menu-reveal')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await shot(page, 'r3-new-from-template');

  // A caption typed in this project starts in the template's karaoke style.
  await addTextClip(page, 'caption');
  await page.getByTestId('text-clip-input').fill('new words');
  await page.getByTestId('text-clip-input').press('Enter');
  await expect.poll(async () => (await kdoc(page)).clips.find((c) => c.text === 'new words')?.style?.upcoming).toBe(0.35);

  // Claude (mocked) gets the notes in its system prompt in this project.
  await page.getByTestId('chat-input').fill('Tighten the hook');
  await page.getByTestId('chat-input').press('Enter');
  // The template's name and the notes are inside the block (data that came with the project).
  await expect.poll(() => lastSystemPrompt(app), { timeout: 60_000 }).toContain('<template-notes>\nTemplate: Build log\nHook in 2 s, karaoke captions, end on the CTA.\n</template-notes>');

  // Share the template as one file, then import it: a second template, "Build log 2".
  const file = join(tmpDir, 'r3-build-log', 'Build log.cutroom-template');
  // The import shows the template's notes for Claude and asks before keeping them (answered: keep).
  await stubDialogs(app, { save: file, open: [file], trustAnswer: 0 });
  await projectMenu(page, 'menu-templates');
  await page.getByTestId('template-share').first().click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Saved Build log.cutroom-template.' })).toBeVisible();
  expect(existsSync(file)).toBe(true);
  await page.getByTestId('templates-import').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Added the template "Build log 2".' })).toBeVisible();
  await expect(await templateRows(page)).toHaveCount(2);
  expect((await prompts(app)).some((m) => /has notes for Claude\. Keep them\?/.test(m))).toBe(true);
  // Each row shows the template's first picture.
  await expect(page.getByTestId('template-thumb').first()).toBeVisible();
  await shot(page, 'r3-imported');

  // The New project window starts from a template too: a template or a size, never both.
  await page.getByTestId('templates-close').click();
  await projectMenu(page, 'menu-new');
  await expect(page.getByTestId('new-project-template')).toHaveCount(2);
  const pick = page.getByTestId('new-project-template').filter({ hasText: 'Build log 2' });
  await pick.click();
  await expect(pick).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-testid^=new-project-size-][aria-checked=true]')).toHaveCount(0);
  await shot(page, 'r3-new-window');
  await page.getByTestId('new-project-size-9:16').click();
  await expect(pick).toHaveAttribute('aria-checked', 'false');
  // The arrow keys move the one choice, from the sizes on to the templates.
  await page.getByTestId('new-project-size-4:5').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('new-project-template').first()).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('new-project-template').first()).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('new-project-size-4:5')).toHaveAttribute('aria-checked', 'true');
  // A double-click opens the template under the pointer: the window does not move after the first click.
  const at = await pick.boundingBox();
  await pick.click();
  expect(await pick.boundingBox()).toEqual(at);
  await shot(page, 'r3-new-window');
  await page.getByTestId('new-project-size-4:5').click();
  await pick.dblclick();
  await expect(page.getByTestId('new-project-dialog')).toHaveCount(0);
  await expect.poll(async () => (await kdoc(page)).kit?.template, { timeout: 30_000 }).toBe('Build log 2');
  expect(errors).toEqual([]);
});

test('Edit template opens the template itself; an open template cannot be deleted; Delete asks first', async () => {
  test.setTimeout(300_000);
  const { path, clips } = await buildLogProject('r3-edit');
  const l = await openSaved('r3-edit', path, clips);
  const { page, errors } = l;
  await staysTheSame(page, 'c1');
  await projectMenu(page, 'menu-make-template');
  await expect(page.getByTestId('toast').filter({ hasText: /Saved the template/ })).toBeVisible({ timeout: 30_000 });
  await dismissToasts(page);

  await projectMenu(page, 'menu-templates');
  await page.getByTestId('template-edit').first().click();
  await expect(page.getByTestId('toast').filter({ hasText: /Editing the template/ })).toBeVisible({ timeout: 30_000 });
  expect((await kdoc(page)).clips.map((c) => c.id)).toEqual(['c1', 'c2', 'a1']);
  // The template itself has no slot bar: it is where the examples are edited.
  await expect(page.getByTestId('slots-bar')).toHaveCount(0);

  // While it is open, Delete is refused with the fix.
  await projectMenu(page, 'menu-templates');
  await page.getByTestId('template-delete').first().click();
  await expect(page.getByTestId('template-delete-confirm')).toBeVisible();
  await page.getByTestId('template-delete-yes').click();
  await expect(page.getByTestId('templates-error')).toHaveText(/This template is open/);

  // Back in the project: Delete asks, then the template goes to the Trash.
  await page.getByTestId('templates-close').click();
  await openInto(l, path, clips);
  await projectMenu(page, 'menu-templates');
  await page.getByTestId('template-delete').first().click();
  await page.getByTestId('template-delete-cancel').click();
  await expect(await templateRows(page)).toHaveCount(1);
  await page.getByTestId('template-delete').first().click();
  await page.getByTestId('template-delete-yes').click();
  await expect(page.getByTestId('toast').filter({ hasText: /Deleted the template/ })).toBeVisible();
  await expect(page.getByTestId('templates-empty')).toBeVisible();
  expect(errors).toEqual([]);
});

test('export presets: save the choices as a preset, pick it again; the project keeps its export settings', async () => {
  test.setTimeout(300_000);
  const { path, clips } = await makeTalkProject('r3-presets');
  const { page, errors } = await openSaved('r3-presets', path, clips);
  await page.getByTestId('open-export').click();
  await page.getByTestId('export-ratio-9:16').click();
  await page.getByTestId('export-save-preset').click();
  await page.getByTestId('export-preset-name').fill('Reels');
  await page.getByTestId('export-preset-save').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Saved the preset "Reels".' })).toBeVisible();
  // Another size, then the preset brings 9:16 back.
  await page.getByTestId('export-ratio-16:9').click();
  await page.getByTestId('export-preset').click();
  await page.getByRole('option', { name: 'Reels' }).click();
  await expect(page.getByTestId('export-ratio-9:16')).toHaveAttribute('aria-checked', 'true');
  // Rename and delete the picked preset in place.
  await page.getByTestId('export-preset-rename').click();
  await page.getByTestId('export-preset-rename-field').fill('Shorts');
  await page.getByTestId('export-preset-rename-field').press('Enter');
  await expect(page.getByTestId('toast').filter({ hasText: 'Renamed the preset to "Shorts".' })).toBeVisible();
  await page.getByTestId('export-preset-delete').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Deleted the preset "Shorts".' })).toBeVisible();
  await expect(page.getByTestId('export-preset')).toHaveCount(0);
  await page.getByTestId('export-close').click();
  expect(errors).toEqual([]);
});
