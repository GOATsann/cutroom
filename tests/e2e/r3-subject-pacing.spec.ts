import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { doc, expect, makeTalkProject, openSaved, root, seekTo, shot, test, tmpDir } from './helpers';

/**
 * The "covers the subject" check and the pacing checks, as the person sees them in the clip bar.
 * 1. A title over the face in a public-domain portrait (tests/fixtures/face-portrait-500.jpg) shows
 *    "Covers a face at 0:00"; "Move to a clear spot" moves it clear (one undo step) and the note goes.
 *    The face model and runtime come from a test folder (no downloads): the model from the test cache,
 *    the runtime from node_modules (the same bytes as the pinned files).
 * 2. A 6-frame sliver between two clips shows "Flash frame: 6 frames long"; "Extend the clip before"
 *    makes it play on from the clip before it and the note goes.
 */

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

function subjectDir(): string {
  const dir = join(tmpDir, '.run-cache', 'subject-assets');
  mkdirSync(dir, { recursive: true });
  const model = process.env.CUTROOM_TEST_FACE_MODEL ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'cutroom-tests', 'subject', 'ultraface-rfb-320.onnx');
  copyFileSync(model, join(dir, 'ultraface-rfb-320.onnx'));
  for (const f of ['ort.webgpu.min.mjs', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) copyFileSync(join(root, 'node_modules', 'onnxruntime-web', 'dist', f), join(dir, f));
  return dir;
}

const modelThere = existsSync(process.env.CUTROOM_TEST_FACE_MODEL ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'cutroom-tests', 'subject', 'ultraface-rfb-320.onnx'));

test('a title over a face shows the note; Move to a clear spot moves it clear', async () => {
  test.skip(!modelThere, 'The face model is not in the test cache.');
  const { path, clips } = await makeTalkProject('r3-subject', (run, _ed, dir) => {
    const portrait = join(dir, 'media', 'portrait.jpg');
    copyFileSync(join(root, 'tests', 'fixtures', 'face-portrait-500.jpg'), portrait);
    run({ type: 'addMedia', media: { id: 'face', path: portrait, name: 'portrait.jpg', kind: 'image', probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 500, height: 625 }, proxy: null } });
    run({ type: 'addTrack', track: { id: 'img', name: 'Portrait', kind: 'video' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'pic', trackId: 'img', mediaId: 'face', start: 0, in: 0, out: 120 } });
    run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
    // The portrait is drawn at its own size in the middle: its face is at about x 630-735, y 142-247.
    run({ type: 'addClip', clip: { id: 'day', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60, transform: { x: 40, y: -165, scale: 1, rotation: 0 } } });
  });
  const { page, errors } = await openSaved('r3-subject', path, clips, { env: { CUTROOM_SUBJECT_DIR: subjectDir(), CUTROOM_SUBJECT_OFFLINE: '1' } });
  await seekTo(page, 10);
  await clipEl(page, 'day').click();
  const note = page.getByTestId('subject-note');
  await expect(note).toBeVisible({ timeout: 60_000 });
  await expect(note).toContainText('Covers a face at 0:00');
  await shot(page, 'r3-subject-note');
  const before = (await doc(page)).clips.find((c) => c.id === 'day')!.transform!;
  await page.getByTestId('subject-move').click();
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'day')!.transform).not.toEqual(before);
  await expect(note).toHaveCount(0, { timeout: 20_000 });
  await shot(page, 'r3-subject-moved');
  expect(errors).toEqual([]);
});

test('a flash frame shows the note; Extend the clip before fixes it', async () => {
  const { path, clips } = await makeTalkProject('r3-flash', (run, ed) => {
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    // c2 starts 6 frames later; a 6-frame sliver of another moment of the file goes in the gap.
    run({ type: 'trimClip', clipId: 'c2', edge: 'start', delta: 6 });
    run({ type: 'addClip', clip: { id: 's', trackId: v, mediaId: 'm1', start: 90, in: 200, out: 206 } });
  });
  const { page, errors } = await openSaved('r3-flash', path, clips);
  await seekTo(page, 10);
  await clipEl(page, 's').click();
  const note = page.getByTestId('pacing-note');
  await expect(note).toBeVisible();
  await expect(note).toHaveAttribute('data-kind', 'flashFrame');
  await expect(note).toContainText('Flash frame: 6 frames long');
  await shot(page, 'r3-flash-note');
  await expect(page.getByTestId('pacing-fix')).toHaveText('Extend the clip before');
  await page.getByTestId('pacing-fix').click();
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 's')?.in).toBe(90);
  await expect(note).toHaveCount(0);
  // One undo step takes it back.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 's')?.in).toBe(200);
  expect(errors).toEqual([]);
});
