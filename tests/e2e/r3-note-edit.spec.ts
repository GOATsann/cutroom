import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { dismissToasts, doc, expect, fixture, launch, openProjectViaMenu, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * Edit a comment or a marker you wrote, in place in the Comments panel (Enter saves,
 * Escape cancels, one undo step, a History line, a quiet "edited" label). Claude's notes have no
 * Edit. And the ? list shows B's beat (while playing) on its own row beside the Split tool.
 */

const USER: Author = { kind: 'user', name: 'You' };
const CLAUDE: Author = { kind: 'agent', name: 'Claude' };

async function makeProject(dir: string): Promise<string> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(fixture, video);
  const ed = new Editor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 240 } });
  run({ type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 60, end: 90, text: 'Say what happens here' } });
  run({ type: 'addComment', comment: { id: 'q1', clipId: 'c1', at: 90, text: 'Keep the long take?' } }, CLAUDE);
  run({ type: 'addComment', comment: { id: 'mk', clipId: 'c1', at: 120, text: 'Beat drop', kind: 'marker' } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

test('edit a comment and a marker in place; undo; the "edited" label; Claude’s note has no Edit; B’s two rows in the ? list', async () => {
  const projectPath = await makeProject(join(tmpDir, 'r3-note-edit-project'));
  const { app, page, errors } = await launch('r3-note-edit', 'e2e');
  await stubDialogs(app, { open: [projectPath] });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(page);
  await page.keyboard.press('ControlOrMeta+Shift+c');

  const mine = page.getByTestId('comment-card').filter({ hasText: 'Say what happens here' });
  const claudes = page.getByTestId('comment-card').filter({ hasText: 'Keep the long take?' });
  await expect(mine).toHaveCount(1);
  // Only your own note has the pencil and Edit; Claude's question keeps Claude's words.
  await expect(claudes.getByTestId('note-edit')).toHaveCount(0);
  await claudes.getByTestId('comment-more').click();
  await expect(page.getByTestId('comment-edit')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('comment-make-marker')).toHaveCount(0);

  // Double-click the text: the editor opens with it; Escape cancels and changes nothing.
  await mine.getByTestId('comment-text').dblclick();
  const input = page.getByTestId('note-editor-input');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Say what happens here');
  await input.press('End');
  await page.keyboard.type(' XX');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('note-editor')).toHaveCount(0);
  await expect(mine.getByTestId('comment-text')).toHaveText('Say what happens here');
  // The panel stays open after Escape in the editor.
  await expect(mine).toBeVisible();

  // The pencil (hover): Shift+Enter adds a line, Enter saves. One step, a History line, "edited".
  await mine.hover();
  await mine.getByTestId('note-edit').click();
  await input.fill('Say where we are');
  await input.press('Shift+Enter');
  await page.keyboard.type('and why');
  await expect(page.getByTestId('note-editor')).toHaveCount(1);
  await input.press('Enter');
  await expect(page.getByTestId('note-editor')).toHaveCount(0);
  const edited = page.getByTestId('comment-card').filter({ hasText: 'Say where we are' });
  await expect(edited.getByTestId('comment-text')).toContainText('Say where we are\nand why');
  await expect(edited.getByTestId('note-edited')).toHaveText('edited just now');
  let d = await doc(page);
  const k1 = d.comments.find((c) => c.id === 'k1')!;
  expect(k1).toMatchObject({ text: 'Say where we are\nand why', at: 60, end: 90, clipId: 'c1' });
  expect(typeof k1.editedAt).toBe('string');
  expect(k1.kind).toBeUndefined();

  // A marker: Edit from its menu; a new name and a color, saved as one step.
  await page.getByTestId('panel-filter').click();
  await page.getByTestId('comments-filter-markers').click();
  const marker = page.getByTestId('marker-card');
  await expect(marker).toHaveCount(1);
  await marker.getByTestId('marker-more').click();
  await page.getByTestId('marker-rename').click();
  await expect(input).toHaveValue('Beat drop');
  await page.getByTestId('note-editor-color-blue').click();
  await input.fill('The drop');
  await input.press('Enter');
  await expect(marker.getByTestId('marker-name')).toContainText('The drop');
  await expect(marker.getByTestId('note-edited')).toBeVisible();
  await expect(marker).toHaveAttribute('data-marker-color', 'blue');
  await expect(page.getByTestId('marker-flag')).toHaveAttribute('data-marker-color', 'blue');
  await shot(page, 'r3-note-edit-marker');

  // History says what changed and where.
  await page.keyboard.press('ControlOrMeta+y');
  const history = page.getByTestId('history-entry');
  await expect(history.filter({ hasText: 'Edited a comment at 0:02' })).toHaveCount(1);
  await expect(history.filter({ hasText: 'Edited a marker at 0:04' })).toHaveCount(1);

  // Undo: the marker's edit (name and color together), then the comment's.
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await doc(page)).comments.find((c) => c.id === 'mk')!.text).toBe('Beat drop');
  d = await doc(page);
  expect(d.comments.find((c) => c.id === 'mk')!.color).toBeUndefined();
  expect(d.comments.find((c) => c.id === 'mk')!.editedAt).toBeUndefined();
  expect(d.comments.find((c) => c.id === 'k1')!.text).toBe('Say where we are\nand why');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await doc(page)).comments.find((c) => c.id === 'k1')!.text).toBe('Say what happens here');
  expect((await doc(page)).comments.find((c) => c.id === 'k1')!.editedAt).toBeUndefined();

  // The ? list: B's beat on its own row next to Shift+B's drop, and the Split tool row.
  await page.keyboard.press('?');
  const rows = page.getByTestId('shortcut-row');
  await expect(rows.and(page.locator('[data-id="tapBeat"]'))).toContainText('Mark a beat on the music at the playhead (while playing)');
  await expect(rows.and(page.locator('[data-id="bladeTool"]'))).toContainText('Split tool: click a clip to split it there (again: back to Select)');
  const timeline = await page.locator('[data-testid="shortcuts-group"][data-area="Timeline"] [data-testid="shortcut-row"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
  expect(timeline.indexOf('tapBeat')).toBe(timeline.indexOf('tapDrop') + 1);
  expect(errors).toEqual([]);
});
