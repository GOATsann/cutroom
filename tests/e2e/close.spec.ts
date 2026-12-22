import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { CLOSE_QUITS, applyAsAgent, expect, fixture, holdQuit, launch, quitAsked, releaseQuit, stubDialogs, test } from './helpers';

/** The project file the main process has open. */
const openPath = (app: Parameters<typeof stubDialogs>[0]) => app.evaluate(() => (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath ?? '');

test("closing asks only when the latest changes could not be saved: Cancel keeps the window, Don't save closes", async () => {
  const { app, page } = await launch('close-prompt');
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await expect.poll(() => openPath(app)).toMatch(/testsrc-720p-8s\.cutroom$/);
  const path = await openPath(app);
  await expect.poll(() => existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).doc.clips.length).toBe(1);
  const dir = dirname(path);
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  const asked = () => app.evaluate(() => (globalThis as { __cutroomUnsavedPrompts?: string[] }).__cutroomUnsavedPrompts ?? []);
  // Closing the last window quits on Linux and Windows: the quit is held here, so the questions can still be read.
  await holdQuit(app);
  chmodSync(dir, 0o555);
  try {
    // An agent's edit is saved like yours; here it can't be (the folder is read-only).
    const v = await page.evaluate(() => (window as unknown as { __cutroom: { version: number } }).__cutroom.version);
    expect(await applyAsAgent(page, { type: 'setClipAudio', clipId: (await page.getByTestId('clip').first().getAttribute('data-clip-id'))!, volume: 0.5 }, v)).toBeNull();
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-problem', 'readonly', { timeout: 15_000 });

    // Cancel: the window stays, with its changes.
    await app.evaluate(({ BrowserWindow }) => {
      (globalThis as { __cutroomUnsavedAnswer?: number }).__cutroomUnsavedAnswer = 2;
      BrowserWindow.getAllWindows().find((w) => w.isVisible())!.close();
    });
    await expect.poll(async () => (await asked()).length).toBe(1);
    expect((await asked())[0]).toBe("Can't save to this folder.");
    await page.waitForTimeout(300);
    expect(await windows()).toBe(1);
    expect(await quitAsked(app)).toBe(false);
    await expect(page.getByTestId('save-status')).toBeVisible();

    // Don't save: it closes (you chose to), and the file is as it was.
    await app.evaluate(({ BrowserWindow }) => {
      (globalThis as { __cutroomUnsavedAnswer?: number }).__cutroomUnsavedAnswer = 1;
      BrowserWindow.getAllWindows().find((w) => w.isVisible())!.close();
    });
    await expect.poll(windows, { timeout: 15_000 }).toBe(0);
    // With its last window closed the app quits, except on macOS, where it stays in the Dock.
    await expect.poll(() => quitAsked(app)).toBe(CLOSE_QUITS);
    expect(JSON.parse(readFileSync(path, 'utf8')).doc.clips[0].volume).toBeUndefined();
  } finally {
    chmodSync(dir, 0o755);
  }
  await releaseQuit(app);
  await app.close().catch(() => undefined);
});

test('the app never saves over a project file another program changed since it was opened', async () => {
  const { app, page } = await launch('save-recheck');
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await expect.poll(() => openPath(app)).toMatch(/testsrc-720p-8s\.cutroom$/);
  const target = await openPath(app);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => existsSync(target) && JSON.parse(readFileSync(target, 'utf8')).doc.clips.length).toBe(1);
  // Another program rewrites the file (a newer version) while it is open here.
  const onDisk = JSON.parse(readFileSync(target, 'utf8'));
  onDisk.version += 5;
  writeFileSync(target, JSON.stringify(onDisk));
  const theirs = readFileSync(target, 'utf8');
  await page.getByTestId('clip').first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await page.keyboard.press('ControlOrMeta+s');
  // Autosave stops and says so, with the fix: keep your version as a new file.
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-problem', 'changed');
  await expect(page.getByTestId('save-status')).toContainText('Another program changed this project file.');
  await expect(page.getByTestId('save-fix')).toHaveText('Save as a new file…');
  expect(readFileSync(target, 'utf8')).toBe(theirs);
  await app.close().catch(() => undefined);
});
