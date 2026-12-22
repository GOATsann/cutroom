/**
 * The project saves itself. No Save, no unsaved dot, no "Save changes?" questions;
 * a new project has a file at once, takes its first video's name, renames from the titlebar (file
 * and own folder), keeps a backup, and an empty project leaves nothing behind.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ElectronApplication, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CLOSE_QUITS, addTextClip, appEnv, clickRulerAt, clipVideo, dismissToasts, doc, expect, fixture, holdQuit, launch, openProjectViaMenu, quitAsked, releaseQuit, root, shot, stubDialogs, test, tmpDir } from './helpers';

/** The project file the main process has open. */
function openPath(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(() => (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath ?? null);
}

/** The test's projects folder (helpers.launch points CUTROOM_PROJECTS_DIR at it). */
function projectsDir(name: string): string {
  return join(tmpDir, `user-data-${name}`, 'projects');
}

/** What is in a folder (sorted), or null when it is gone. */
function list(dir: string): string[] | null {
  return existsSync(dir) ? readdirSync(dir).sort() : null;
}

/** The project file on disk, parsed. */
function onDisk(path: string): { version: number; doc: { settings: { name: string; autoName?: boolean }; clips: unknown[]; media: { path: string; name: string }[] } } {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** A copy of the test video under another name (phone and screen recordings have long ones). */
function videoNamed(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  copyFileSync(fixture, p);
  return p;
}

async function importFile(app: ElectronApplication, page: Page, path: string, clips = 1) {
  await stubDialogs(app, { open: [path] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(clips);
}

/** The project file once it is named after `stem` (a new project takes its first video's name). */
async function namedPath(app: ElectronApplication, stem: string): Promise<string> {
  await expect.poll(async () => (await openPath(app))?.endsWith(`${stem}.cutroom`) ?? false).toBe(true);
  return (await openPath(app))!;
}

/** Record every native question the main process shows (and answer with `answer`). */
async function recordQuestions(app: ElectronApplication, answer = 1) {
  await app.evaluate(({ dialog }, a) => {
    const g = globalThis as unknown as { __questions?: string[] };
    g.__questions = [];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const o = (args.length > 1 ? args[1] : args[0]) as { message: string };
      g.__questions!.push(o.message);
      return { response: a, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, answer);
}

/** Close the app and wait until its process is gone (a relaunch with the same data needs its lock). */
async function closeAndWait(app: ElectronApplication) {
  const proc = app.process();
  const exited = proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((r) => proc.once('exit', r));
  await app.close();
  await exited;
}

function textOf(r: unknown): string {
  return ((r as { content: { type: string; text: string }[] }).content.find((c) => c.type === 'text') ?? { text: '' }).text;
}

test('a new project has a file at once; the first video names it (file and folder), once', async () => {
  const name = 'm44-name';
  const { app, page, errors } = await launch(name);
  const projects = projectsDir(name);
  // The file is made right away, before any change: <projects>/Untitled/Untitled.cutroom.
  await expect.poll(() => openPath(app)).toBe(join(projects, 'Untitled', 'Untitled.cutroom'));
  await expect.poll(() => existsSync(join(projects, 'Untitled', 'Untitled.cutroom'))).toBe(true);
  expect(list(join(projects, 'Untitled'))).toEqual(expect.arrayContaining(['Untitled.cutroom', 'media']));
  await expect(page.getByTestId('project-name')).toHaveText('Untitled');
  // No Save anywhere, no unsaved dot.
  await page.getByTestId('project-menu').click();
  await expect(page.getByTestId('menu-save')).toHaveCount(0);
  await expect(page.getByTestId('menu-save-copy')).toBeVisible();
  await expect(page.getByTestId('menu-rename')).toBeVisible();
  await shot(page, 'm44-01-project-menu');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('unsaved-dot')).toHaveCount(0);

  // The first video names the project: tidied, and the folder and file follow.
  const rec = videoNamed(join(tmpDir, 'm44-media'), 'ScreenRecording_12-12-2026 12-49-18_1.MP4');
  await importFile(app, page, rec);
  const named = 'ScreenRecording 12-12-2026 12-49-18 1';
  await expect(page.getByTestId('project-name')).toHaveText(named);
  const path = join(projects, named, `${named}.cutroom`);
  await expect.poll(() => openPath(app)).toBe(path);
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  expect(existsSync(join(projects, 'Untitled'))).toBe(false);
  expect(onDisk(path).doc.settings).toMatchObject({ name: named });
  expect(onDisk(path).doc.settings.autoName).toBeUndefined();
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.getTitle())).toBe(`${named} - Cutroom`);
  await shot(page, 'm44-02-named-after-first-video');

  // Only once: a second video does not rename it.
  const second = videoNamed(join(tmpDir, 'm44-media'), 'IMG_0042.MOV');
  await stubDialogs(app, { open: [second] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('project-name')).toHaveText(named);
  expect(await openPath(app)).toBe(path);

  // The name is part of the import: one undo takes both back (and the file follows the name).
  await dismissToasts(page);
  expect(errors).toEqual([]);
});

test('edit, then the app is killed within 2 seconds: reopening has the edit', async () => {
  const name = 'm44-kill';
  const { app, page } = await launch(name);
  await importFile(app, page, fixture);
  const path = await namedPath(app, 'testsrc-720p-8s');
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  // The edit: split the clip at 2 s.
  await clickRulerAt(page, 60);
  await page.getByTestId('clip').first().click();
  await page.keyboard.press('s');
  await expect(page.getByTestId('clip')).toHaveCount(2);
  const edited = Date.now();
  await page.waitForTimeout(1600);
  const pid = app.process().pid!;
  process.kill(pid, 'SIGKILL');
  expect(Date.now() - edited).toBeLessThan(2500);
  await expect.poll(() => {
    try {
      process.kill(pid, 0);
      return 'alive';
    } catch {
      return 'gone';
    }
  }).toBe('gone');
  await app.close().catch(() => undefined);

  // Reopen the file (as a double-click would): the split is there.
  const again = await launch(name, 'e2e', { keepData: true, args: [path] });
  await expect(again.page.getByTestId('clip')).toHaveCount(2);
  expect((await doc(again.page)).clips).toHaveLength(2);
  await shot(again.page, 'm44-03-after-kill-reopened');
  await again.app.close();
});

test('a damaged project file offers its backup; the damaged file is kept', async () => {
  const name = 'm44-backup';
  const first = await launch(name);
  await importFile(first.app, first.page, fixture);
  const path = await namedPath(first.app, 'testsrc-720p-8s');
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  // One more change, so the backup holds the project with its clip.
  await first.page.getByTestId('clip').first().click();
  await first.page.keyboard.press('ControlOrMeta+d');
  await expect(first.page.getByTestId('clip')).toHaveCount(2);
  await first.page.keyboard.press('ControlOrMeta+s'); // writes at once (quietly)
  await expect.poll(() => onDisk(path).doc.clips.length).toBe(2);
  const bak = join(path, '..', `.${path.split(/[\\/]/).pop()}.bak`);
  expect(existsSync(bak)).toBe(true);
  expect(onDisk(bak).doc.clips).toHaveLength(1);
  await closeAndWait(first.app);

  // Something breaks the file.
  writeFileSync(path, '{ "schema": 1, "doc": { "this is not');
  const { app, page } = await launch(name, 'e2e', { keepData: true });
  await recordQuestions(app, 0);
  await stubDialogs(app, { open: [path] });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(1);
  const questions = await app.evaluate(() => (globalThis as unknown as { __questions: string[] }).__questions);
  expect(questions).toEqual([expect.stringContaining("can't be opened")]);
  await expect(page.getByTestId('toast').filter({ hasText: 'its backup' })).toBeVisible();
  expect(readFileSync(`${path}.damaged`, 'utf8')).toContain('this is not');
  expect(onDisk(path).doc.clips).toHaveLength(1);
  await shot(page, 'm44-04-backup-opened');
});

test('rename from the titlebar: the file and its own folder follow, media keeps working, a taken name gets a number', async () => {
  const name = 'm44-rename';
  const { app, page, errors } = await launch(name);
  const projects = projectsDir(name);
  await expect.poll(() => openPath(app)).toBe(join(projects, 'Untitled', 'Untitled.cutroom'));
  // A video inside the project's own media folder: stored relative to the folder.
  const inside = videoNamed(join(projects, 'Untitled', 'media'), 'talk.mp4');
  await importFile(app, page, inside);
  await expect(page.getByTestId('project-name')).toHaveText('talk');
  let path = join(projects, 'talk', 'talk.cutroom');
  await expect.poll(() => openPath(app)).toBe(path);
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.media[0]?.path : '')).toBe('media/talk.mp4');

  // Click the name, type a new one (with characters a file can't hold), Enter.
  await page.getByTestId('project-name').click();
  const field = page.getByTestId('project-name-input');
  await expect(field).toBeFocused();
  await field.fill('Trip: Day 1');
  await shot(page, 'm44-05-rename-field');
  await field.press('Enter');
  await expect(page.getByTestId('project-name')).toHaveText('Trip Day 1');
  path = join(projects, 'Trip Day 1', 'Trip Day 1.cutroom');
  await expect.poll(() => openPath(app)).toBe(path);
  expect(existsSync(join(projects, 'talk'))).toBe(false);
  expect(onDisk(path).doc.media[0].path).toBe('media/talk.mp4');
  expect((await doc(page)).media[0].path).toBe(join(projects, 'Trip Day 1', 'media', 'talk.mp4'));
  // The preview still plays the media from the moved folder.
  const clipId = (await doc(page)).clips[0].id;
  await expect.poll(async () => (await clipVideo(page, clipId))?.ready ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  expect((await clipVideo(page, clipId))?.error).toBeNull();
  // History says who renamed it.
  await page.getByTestId('rail-history').click();
  await expect(page.getByTestId('history-entry').first()).toContainText('Renamed the project to "Trip Day 1"');
  await shot(page, 'm44-06-renamed');
  await page.getByTestId('rail-history').click();

  // Undo takes the name back (and the folder).
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => openPath(app)).toBe(join(projects, 'talk', 'talk.cutroom'));
  await expect(page.getByTestId('project-name')).toHaveText('talk');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(() => openPath(app)).toBe(path);

  // Undo to a name something else took meanwhile: the project is called what its place is called.
  mkdirSync(join(projects, 'talk'), { recursive: true });
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => openPath(app)).toBe(join(projects, 'talk 2', 'talk 2.cutroom'));
  await expect(page.getByTestId('project-name')).toHaveText('talk 2');
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ name: 'talk 2' });
  await expect.poll(() => onDisk(join(projects, 'talk 2', 'talk 2.cutroom')).doc.settings.name).toBe('talk 2');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(() => openPath(app)).toBe(path);

  // A name another project has gets a number. Escape leaves the name as it was.
  mkdirSync(join(projects, 'Holiday'), { recursive: true });
  await page.getByTestId('project-name').click();
  await page.getByTestId('project-name-input').fill('Something else');
  await page.getByTestId('project-name-input').press('Escape');
  await expect(page.getByTestId('project-name')).toHaveText('Trip Day 1');
  await page.getByTestId('project-name').click();
  await page.getByTestId('project-name-input').fill('Holiday');
  await page.getByTestId('project-name-input').press('Enter');
  await expect(page.getByTestId('project-name')).toHaveText('Holiday 2');
  await expect.poll(() => openPath(app)).toBe(join(projects, 'Holiday 2', 'Holiday 2.cutroom'));
  // A plain folder is not called a project.
  await expect(page.getByTestId('toast').filter({ hasText: 'A folder called "Holiday" already exists, so this one is "Holiday 2".' })).toBeVisible();
  expect(list(join(projects, 'Holiday'))).toEqual([]);
  expect(errors).toEqual([]);
});

test('a new project never used goes to the Trash when it closes; one that was used, named or copied stays', async () => {
  const name = 'm44-empty';
  const projects = projectsDir(name);
  const trash = join(tmpDir, `user-data-${name}`, 'trash');
  const first = await launch(name);
  await expect.poll(() => existsSync(join(projects, 'Untitled', 'Untitled.cutroom'))).toBe(true);
  await closeAndWait(first.app);
  expect(list(projects)).toEqual([]);
  // In the Trash (the test's own), so it can always be recovered.
  expect((list(trash) ?? []).some((n) => n.endsWith('-Untitled'))).toBe(true);

  // Something added, then taken away again: it has History, so it stays. A new project (Cmd+N)
  // that was never used goes the same way as above.
  const { app, page } = await launch(name, 'e2e', { keepData: true });
  await expect.poll(() => existsSync(join(projects, 'Untitled', 'Untitled.cutroom'))).toBe(true);
  await importFile(app, page, fixture);
  await expect.poll(() => openPath(app)).toBe(join(projects, 'testsrc-720p-8s', 'testsrc-720p-8s.cutroom'));
  await dismissToasts(page);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(0);
  // (Undo takes the name back with the import: the file is "Untitled" again.)
  await expect.poll(() => openPath(app)).toBe(join(projects, 'Untitled', 'Untitled.cutroom'));
  await page.keyboard.press('ControlOrMeta+n');
  await page.getByTestId('new-project-create').click();
  await expect(page.getByTestId('project-name')).toHaveText('Untitled 2');
  await expect.poll(() => list(projects)).toEqual(['Untitled', 'Untitled 2']);
  // Named by you, nothing in it: it stays too.
  await page.getByTestId('project-name').click();
  await page.getByTestId('project-name-input').fill('Launch video');
  await page.getByTestId('project-name-input').press('Enter');
  await expect.poll(() => openPath(app)).toBe(join(projects, 'Launch video', 'Launch video.cutroom'));
  await page.keyboard.press('ControlOrMeta+n');
  await page.getByTestId('new-project-create').click();
  await expect.poll(() => list(projects)).toEqual(['Launch video', 'Untitled', 'Untitled 2']);
  // The new "Untitled 2", never used: gone (to the Trash) when the app closes.
  await closeAndWait(app);
  expect(list(projects)).toEqual(['Launch video', 'Untitled']);
});

test('a folder that becomes read-only shows the problem and its fix; choosing another folder keeps saving', async () => {
  const name = 'm44-readonly';
  const { app, page } = await launch(name);
  await importFile(app, page, fixture);
  const path = await namedPath(app, 'testsrc-720p-8s');
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  const dir = join(path, '..');
  chmodSync(dir, 0o555);
  try {
    await page.getByTestId('clip').first().click();
    await page.keyboard.press('ControlOrMeta+d');
    await expect(page.getByTestId('clip')).toHaveCount(2);
    const status = page.getByTestId('save-status');
    await expect(status).toHaveAttribute('data-problem', 'readonly', { timeout: 10_000 });
    await expect(status).toContainText("Can't save to this folder.");
    await expect(page.getByTestId('save-fix')).toHaveText('Choose another folder…');
    await shot(page, 'm44-07-readonly-error');
    expect(onDisk(path).doc.clips).toHaveLength(1);
    // The fix: pick a writable place; the project moves there and keeps saving.
    const elsewhere = join(tmpDir, 'm44-elsewhere', 'Moved.cutroom');
    rmSync(join(tmpDir, 'm44-elsewhere'), { recursive: true, force: true });
    mkdirSync(join(tmpDir, 'm44-elsewhere'), { recursive: true });
    await stubDialogs(app, { save: elsewhere });
    await page.getByTestId('save-fix').click();
    await expect(page.getByTestId('save-status')).toHaveCount(0);
    await expect.poll(() => openPath(app)).toBe(elsewhere);
    expect(onDisk(elsewhere).doc.clips).toHaveLength(2);
    await expect(page.getByTestId('project-name')).toHaveText('Moved');
    await page.keyboard.press('ControlOrMeta+d');
    await expect(page.getByTestId('clip')).toHaveCount(3);
    await expect.poll(() => onDisk(elsewhere).doc.clips.length).toBe(3);
  } finally {
    chmodSync(dir, 0o755);
  }
});

test('no save questions when closing the window or quitting; the latest edit is on disk', async () => {
  const name = 'm44-noprompt';
  const { app, page } = await launch(name);
  await importFile(app, page, fixture);
  const path = await namedPath(app, 'testsrc-720p-8s');
  await recordQuestions(app);
  await holdQuit(app);
  // Edit and close at once: the close writes it first, and asks nothing.
  await page.getByTestId('clip').first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.close());
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), { timeout: 15_000 }).toBe(0);
  // With its last window closed the app quits, except on macOS (held here, so the questions can be read).
  await expect.poll(() => quitAsked(app)).toBe(CLOSE_QUITS);
  expect(await app.evaluate(() => (globalThis as unknown as { __questions: string[] }).__questions)).toEqual([]);
  expect(await app.evaluate(() => (globalThis as { __cutroomUnsavedPrompts?: string[] }).__cutroomUnsavedPrompts ?? [])).toEqual([]);
  expect(onDisk(path).doc.clips).toHaveLength(2);
  await releaseQuit(app);
  await closeAndWait(app);

  // Quit right after an edit: no question, the edit is saved.
  const again = await launch(name, 'e2e', { keepData: true, args: [path] });
  await expect(again.page.getByTestId('clip')).toHaveCount(2);
  await recordQuestions(again.app);
  await again.page.getByTestId('clip').first().click();
  await again.page.keyboard.press('ControlOrMeta+d');
  await expect(again.page.getByTestId('clip')).toHaveCount(3);
  const exited = new Promise((r) => again.app.process().once('exit', r));
  // Quit after the call returns: quitting inside it can close the app before Playwright hears back (a flaky "Target closed").
  await again.app.evaluate(({ app: a }) => {
    setTimeout(() => a.quit(), 0);
  });
  await exited;
  expect(onDisk(path).doc.clips).toHaveLength(3);
});

test('an agent renames the project through the API; with Cutroom closed it is told to open it there', async () => {
  const name = 'm44-agent';
  const { app, page } = await launch(name);
  const projects = projectsDir(name);
  await importFile(app, page, fixture);
  await expect(page.getByTestId('project-name')).toHaveText('testsrc-720p-8s');
  const keyRow = await page.evaluate(() => window.cutroom.agentsCreate('rename agent', 'other'));
  const token = (await page.evaluate((id) => window.cutroom.agentsReveal(id), keyRow.id))!;
  const conn = await page.evaluate(() => window.cutroom.agentConnection());
  const client = new Client({ name: 'namer', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(conn.url!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  mkdirSync(join(projects, 'Launch video'), { recursive: true });
  const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  const r = JSON.parse(textOf(await client.callTool({ name: 'run_script', arguments: { version: p.version, description: 'Named the project', code: `return await cutroom.renameProject('Launch video');` } })));
  expect(r).toMatchObject({ ok: true, result: { name: 'Launch video 2' } });
  expect(r.result.note).toContain('A folder called "Launch video" already exists');
  await expect(page.getByTestId('project-name')).toHaveText('Launch video 2');
  const path = join(projects, 'Launch video 2', 'Launch video 2.cutroom');
  await expect.poll(() => openPath(app)).toBe(path);
  await expect(page.getByTestId('toast').filter({ hasText: 'namer (external): Named the project' })).toBeVisible();
  // A name with nothing usable is refused, and nothing changes.
  const p2 = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  const bad = await client.callTool({ name: 'run_script', arguments: { version: p2.version, code: `return await cutroom.renameProject(' :/? ');` } });
  expect(bad.isError).toBe(true);
  expect(textOf(bad)).toContain('needs at least one letter or number');
  await shot(page, 'm44-08-agent-renamed');
  await client.close();
  await closeAndWait(app);

  // With the app closed, the headless server refuses (it can't move the file it was started on).
  const env = appEnv(join(tmpDir, `user-data-${name}`));
  const stdio = new Client({ name: 'headless', version: '1.0.0' });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'bin', 'cutroom.mjs'), 'mcp', '--project', path], env, stderr: 'pipe' }));
  const h = JSON.parse(textOf(await stdio.callTool({ name: 'read_project', arguments: {} })));
  const refused = await stdio.callTool({ name: 'run_script', arguments: { version: h.version, code: `return await cutroom.renameProject('Elsewhere');` } });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain('only while it is open in Cutroom');
  await stdio.close();
  expect(existsSync(path)).toBe(true);
});

/** Kill the main process with SIGKILL and wait until it is gone. */
async function kill(app: ElectronApplication) {
  const pid = app.process().pid!;
  process.kill(pid, 'SIGKILL');
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return 'alive';
      } catch {
        return 'gone';
      }
    })
    .toBe('gone');
  await app.close().catch(() => undefined);
}

test('during constant edits, a SIGKILL loses at most about a second; typed caption text survives too', async () => {
  const name = 'm44-constant';
  const { app, page } = await launch(name);
  await importFile(app, page, fixture);
  const path = await namedPath(app, 'testsrc-720p-8s');
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  const clipId = (await doc(page)).clips[0].id;
  // An agent changes the volume every 50 ms for 3 s; then the app is killed at once.
  const seen: { t: number; v: number }[] = [];
  const start = Date.now();
  for (let i = 0; i < 60; i += 1) {
    const v = await page.evaluate(() => (window as unknown as { __cutroom: { version: number } }).__cutroom.version);
    const err = await page.evaluate(
      ([id, vol, base]) => {
        try {
          (window as unknown as { __cutroom: { applyAsAgent: (b: unknown, a: unknown, v: number) => unknown } }).__cutroom.applyAsAgent({ type: 'setClipAudio', clipId: id, volume: vol }, { name: 'Claude' }, base);
          return null;
        } catch (e) {
          return String(e);
        }
      },
      [clipId, 0.2 + (i % 10) / 10, v] as const,
    );
    expect(err).toBeNull();
    seen.push({ t: Date.now() - start, v: v + 1 });
    await page.waitForTimeout(50);
  }
  const killedAt = Date.now() - start;
  await kill(app);
  const onDiskVersion = onDisk(path).version;
  // Every edit made more than ~1.3 s before the kill is on disk.
  const mustHave = seen.filter((s) => s.t < killedAt - 1300).at(-1)!;
  expect(onDiskVersion).toBeGreaterThanOrEqual(mustHave.v);

  // Caption text being typed (not committed yet) is kept as a draft and put back.
  const again = await launch(name, 'e2e', { keepData: true, args: [path] });
  await expect(again.page.getByTestId('clip')).toHaveCount(1);
  await clickRulerAt(again.page, 30);
  await addTextClip(again.page, 'caption');
  await expect.poll(async () => (await doc(again.page)).clips.length).toBe(2);
  await again.page.getByTestId('text-clip-input').fill('words still being typed');
  await again.page.waitForTimeout(1600);
  await kill(again.app);
  const third = await launch(name, 'e2e', { keepData: true, args: [path] });
  await expect(third.page.getByTestId('clip')).toHaveCount(2);
  await expect.poll(async () => (await doc(third.page)).clips.find((c) => c.mediaId === null)?.text).toBe('words still being typed');
  await expect(third.page.getByTestId('toast').filter({ hasText: 'Put back the caption text you were typing.' })).toBeVisible();
  await shot(third.page, 'm44-09-draft-restored');
  await closeAndWait(third.app);
});

test('a project file moved or deleted while open is a problem to fix, never made again where it was', async () => {
  const name = 'm44-moved';
  const { app, page } = await launch(name);
  const projects = projectsDir(name);
  await importFile(app, page, fixture);
  const path = await namedPath(app, 'testsrc-720p-8s');
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  // Moved in the Finder (its folder renamed) while open.
  renameSync(join(projects, 'testsrc-720p-8s'), join(projects, 'Moved by hand'));
  await page.getByTestId('clip').first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await expect(page.getByTestId('clip')).toHaveCount(2);
  const status = page.getByTestId('save-status');
  await expect(status).toHaveAttribute('data-problem', 'moved', { timeout: 10_000 });
  await expect(status).toContainText('The project file was moved or deleted.');
  await expect(page.getByTestId('save-fix')).toHaveText('Save as a new file…');
  await shot(page, 'm44-10-moved');
  // Nothing was made again where it was.
  expect(existsSync(join(projects, 'testsrc-720p-8s'))).toBe(false);
  // The fix keeps the work in a new file.
  const target = join(projects, 'Kept', 'Kept.cutroom');
  mkdirSync(join(projects, 'Kept'), { recursive: true });
  await stubDialogs(app, { save: target });
  await page.getByTestId('save-fix').click();
  await expect(page.getByTestId('save-status')).toHaveCount(0);
  await expect.poll(() => (existsSync(target) ? onDisk(target).doc.clips.length : -1)).toBe(2);
  expect(onDisk(join(projects, 'Moved by hand', 'testsrc-720p-8s.cutroom')).doc.clips).toHaveLength(1);
  await closeAndWait(app);
});

test('a save problem never covers Undo and Redo; with no room it is "Not saved" and opens to the message', async () => {
  const name = 'm44-fit';
  const { app, page } = await launch(name);
  await importFile(app, page, fixture);
  const path = await namedPath(app, 'testsrc-720p-8s');
  await expect.poll(() => (existsSync(path) ? onDisk(path).doc.clips.length : -1)).toBe(1);
  // The longest fixed message: another program changed the file.
  const theirs = JSON.parse(readFileSync(path, 'utf8'));
  theirs.version += 5;
  writeFileSync(path, JSON.stringify(theirs));
  await page.getByTestId('clip').first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-problem', 'changed');
  const sizes: [number, number][] = [
    [1440, 900],
    [1100, 760],
    [1000, 700],
  ];
  const seen: Record<number, string> = {};
  for (const [w, h] of sizes) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(size[0], size[1]), [w, h]);
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(w);
    await page.waitForTimeout(150);
    const status = (await page.getByTestId('save-status').boundingBox())!;
    const redo = (await page.getByTestId('redo').boundingBox())!;
    const exportBox = (await page.getByTestId('open-export').boundingBox())!;
    // Between Redo (with a gap) and Export, never touching either.
    expect(status.x).toBeGreaterThanOrEqual(redo.x + redo.width + 8);
    expect(status.x + status.width).toBeLessThanOrEqual(exportBox.x);
    const fix = page.getByTestId('save-fix');
    if (await fix.isVisible()) {
      const f = (await fix.boundingBox())!;
      expect(f.x + f.width).toBeLessThanOrEqual(exportBox.x);
    }
    seen[w] = (await page.getByTestId('save-status').getAttribute('data-compact'))!;
    await shot(page, `m44-11-save-problem-${w}`);
  }
  expect(seen[1440]).toBe('false');
  expect(seen[1000]).toBe('true');
  // Compact: the tooltip has the whole message, and a click shows it with the fix.
  await expect(page.getByTestId('save-status')).toHaveText('Not saved');
  await expect(page.getByTestId('save-status')).toHaveAttribute('title', 'Another program changed this project file.');
  await page.getByTestId('save-status').click();
  await expect(page.getByTestId('save-popover')).toContainText('Another program changed this project file.');
  await expect(page.getByTestId('save-fix')).toHaveText('Save as a new file…');
  await shot(page, 'm44-12-save-problem-1000-open');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('save-popover')).toHaveCount(0);
  await closeAndWait(app);
});
