/**
 * Home opens every time Cutroom starts. New project with a size, Open…, files
 * dropped on Home, recent projects (thumbnails, length, folders as series, search), the right-click
 * menu (Rename, Duplicate, Show in Finder, Move to Trash with Undo, Make template), the Home button,
 * a double-clicked project skipping Home, the templates row (only when that feature is there), and
 * agents listing, opening and making projects.
 *
 * Every launch here passes `home: true` (other specs start straight in a project: CUTROOM_SKIP_HOME).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ElectronApplication } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Editor, PROJECT_SCHEMA, emptyDoc, type ProjectFile } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { doc, expect, fixture, launch, shot, stubDialogs, test, tmpDir } from './helpers';

const userDataOf = (name: string) => join(tmpDir, `user-data-${name}`);
const projectsOf = (name: string) => join(userDataOf(name), 'projects');

function openPath(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(() => (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath ?? null);
}

/** A project file at `path`; with `video`, the test video copied into its media folder, 8 s on the timeline. */
async function seed(path: string, name: string, o: { video?: boolean; width?: number; height?: number } = {}): Promise<void> {
  const d = emptyDoc(name);
  const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: { ...d, settings: { ...d.settings, ...(o.width ? { width: o.width, height: o.height! } : {}) } }, history: [] });
  if (o.video) {
    const media = join(path, '..', 'media');
    mkdirSync(media, { recursive: true });
    const file = join(media, 'clip.mp4');
    copyFileSync(fixture, file);
    const author = { kind: 'user' as const, name: 'You' };
    ed.apply(
      {
        type: 'addMedia',
        media: { id: 'm1', path: file, name: 'clip.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: false, width: 1280, height: 720, fps: 30 }, proxy: null },
      },
      { author, baseVersion: ed.version },
    );
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    ed.apply({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 240 } }, { author, baseVersion: ed.version });
  }
  const file: ProjectFile = ed.toFile();
  await writeProject(path, file, { backup: false });
}

/** Seed the save folder before the app starts (launch keeps it with keepData). */
async function seedProjects(name: string): Promise<{ trip: string; ep1: string; ep2: string }> {
  rmSync(userDataOf(name), { recursive: true, force: true });
  const root = projectsOf(name);
  const trip = join(root, 'Trip', 'Trip.cutroom');
  const ep1 = join(root, 'Cooking show', 'Pasta', 'Pasta.cutroom');
  const ep2 = join(root, 'Cooking show', 'Bread', 'Bread.cutroom');
  await seed(trip, 'Trip', { video: true });
  await seed(ep1, 'Pasta', { width: 1080, height: 1920 });
  await seed(ep2, 'Bread');
  // Trip is a project Cutroom saved (its trust store says so, as after any autosave); the series projects
  // are not, so Home never acts on their folders.
  writeFileSync(join(userDataOf(name), 'trusted-media.json'), JSON.stringify({ version: 2, files: [], folders: [], savedProjects: [realpathSync(trip)] }));
  return { trip, ep1, ep2 };
}

test('Home shows at start (fast), a new project picks its size, and the Home button comes back', async () => {
  const name = 'r3-home-new';
  const started = Date.now();
  const { app, page, errors } = await launch(name, 'e2e', { home: true });
  // Within about 300 ms of the window (launch waits for the window first; the bound is loose for CI).
  expect(Date.now() - started).toBeLessThan(15_000);
  await expect(page.getByTestId('home-empty')).toBeVisible();
  expect(await page.title()).toBe('Cutroom');
  // No project is open: nothing was made on disk.
  expect(await openPath(app)).toBeNull();
  await shot(page, 'r3-home-empty');

  // New project: the size picker. 9:16 makes a 1080x1920 project.
  await page.getByTestId('home-new').click();
  await expect(page.getByTestId('new-project-dialog')).toBeVisible();
  for (const id of ['auto', '9:16', '16:9', '1:1', '4:5']) await expect(page.getByTestId(`new-project-size-${id}`)).toBeVisible();
  await page.getByTestId('new-project-size-9:16').click();
  await page.getByTestId('new-project-create').click();
  await expect(page.getByTestId('home')).toHaveCount(0);
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 1080, height: 1920, fps: 30 });
  await expect(page.getByTestId('format-chip')).toContainText('9:16');
  await expect.poll(() => openPath(app)).not.toBeNull();
  const made = (await openPath(app))!;

  // The size stays when the first video comes in (it sets only the frame rate).
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 1080, height: 1920 });
  // "Untitled" takes the first video's name: its file (and own folder) move with it.
  await expect.poll(() => openPath(app)).not.toBe(made);
  const used = (await openPath(app))!;

  // The Home button by the project name: back to Home; the project is listed first, with its length.
  await page.getByTestId('go-home').click();
  await expect(page.getByTestId('home')).toBeVisible();
  expect(await openPath(app)).toBeNull();
  const card = page.getByTestId('home-project').first();
  await expect(card).toHaveAttribute('data-name', /testsrc-720p-8s/);
  await expect(card).toContainText('0:08');
  await expect(card).toContainText('9:16');
  // Its thumbnail fills in after the list.
  await expect(card.getByTestId('home-thumb')).toHaveAttribute('data-has-picture', 'true', { timeout: 20_000 });

  // An empty new project left for Home goes to the Trash, as before (only the used one stays).
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+N' : 'Control+N');
  await page.getByTestId('new-project-size-auto').click();
  await page.getByTestId('new-project-create').click();
  await expect(page.getByTestId('home')).toHaveCount(0);
  await expect.poll(() => openPath(app)).not.toBeNull();
  const empty = (await openPath(app))!;
  await page.getByTestId('go-home').click();
  await expect(page.getByTestId('home')).toBeVisible();
  await expect.poll(() => existsSync(empty)).toBe(false);
  expect(existsSync(used)).toBe(true);
  await expect(page.getByTestId('home-project')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('recent projects: folders are series, search, open with one click, length and size', async () => {
  const name = 'r3-home-list';
  const { trip, ep1 } = await seedProjects(name);
  const { app, page, errors } = await launch(name, 'e2e', { home: true, keepData: true });
  await expect(page.getByTestId('home-project')).toHaveCount(1);
  await expect(page.getByTestId('home-project').first()).toHaveAttribute('data-name', 'Trip');
  await expect(page.getByTestId('home-project').first()).toContainText('0:08');
  // The series folder: one card, two projects in it.
  const folder = page.getByTestId('home-folder');
  await expect(folder).toHaveCount(1);
  await expect(folder).toHaveAttribute('data-name', 'Cooking show');
  await expect(folder).toContainText('2 projects');
  await shot(page, 'r3-home-list');
  await folder.click();
  await expect(page.getByTestId('home-folder-title')).toHaveText('Cooking show');
  await expect(page.getByTestId('home-project')).toHaveCount(2);
  await page.getByTestId('home-folder-back').click();

  // Search looks inside folders too.
  await page.getByTestId('home-search').fill('pasta');
  await expect(page.getByTestId('home-project')).toHaveCount(1);
  await expect(page.getByTestId('home-project').first()).toContainText('Cooking show');
  await page.getByTestId('home-search').fill('nothing like this');
  await expect(page.getByTestId('home-no-match')).toBeVisible();
  await page.getByTestId('home-search').fill('');

  // One click opens it.
  await page.getByTestId('home-project-open').first().click();
  await expect(page.getByTestId('home')).toHaveCount(0);
  await expect.poll(() => openPath(app)).toBe(trip);
  await expect(page.getByTestId('project-name')).toHaveText('Trip');
  await expect(page.getByTestId('clip')).toHaveCount(1);

  // Back Home, then into the series project.
  await page.getByTestId('go-home').click();
  await page.getByTestId('home-folder').click();
  await page.locator('[data-testid=home-project][data-name=Pasta] [data-testid=home-project-open]').click();
  await expect.poll(() => openPath(app)).toBe(ep1);
  await expect(page.getByTestId('format-chip')).toContainText('9:16');
  expect(errors).toEqual([]);
});

test('right-click: Rename, Duplicate, Move to Trash with Undo, and the Trash for real', async () => {
  const name = 'r3-home-menu';
  const { trip } = await seedProjects(name);
  const { app, page, errors } = await launch(name, 'e2e', { home: true, keepData: true, env: { CUTROOM_TRASH_UNDO_MS: '1500' } });
  const card = () => page.locator('[data-testid=home-project][data-name=Trip]');
  await expect(card()).toHaveCount(1);
  // The menu lists what the design asks for.
  await card().click({ button: 'right' });
  await expect(page.getByTestId('home-menu-rename')).toBeVisible();
  await expect(page.getByTestId('home-menu-duplicate')).toBeVisible();
  await expect(page.getByTestId('home-menu-reveal')).toHaveText(process.platform === 'darwin' ? 'Show in Finder' : 'Show in folder');
  await expect(page.getByTestId('home-menu-trash')).toBeVisible();
  await expect(page.getByTestId('home-menu-template')).toHaveCount(1);

  // Rename: the folder and the file follow.
  await page.getByTestId('home-menu-rename').click();
  await page.getByTestId('home-rename-input').fill('Japan');
  await page.getByTestId('home-rename-input').press('Enter');
  await expect(page.locator('[data-testid=home-project][data-name=Japan]')).toHaveCount(1);
  const japan = join(projectsOf(name), 'Japan', 'Japan.cutroom');
  expect(existsSync(japan)).toBe(true);
  expect(existsSync(trip)).toBe(false);
  expect(JSON.parse(readFileSync(japan, 'utf8')).doc.settings.name).toBe('Japan');

  // Duplicate: "Japan copy", with its own media.
  await page.locator('[data-testid=home-project][data-name=Japan]').click({ button: 'right' });
  await page.getByTestId('home-menu-duplicate').click();
  await expect(page.locator('[data-testid=home-project][data-name="Japan copy"]')).toHaveCount(1);
  expect(existsSync(join(projectsOf(name), 'Japan copy', 'media', 'clip.mp4'))).toBe(true);

  // Move to Trash, then Undo: it stays.
  await page.locator('[data-testid=home-project][data-name="Japan copy"]').click({ button: 'right' });
  await page.getByTestId('home-menu-trash').click();
  await expect(page.locator('[data-testid=home-project][data-name="Japan copy"]')).toHaveCount(0);
  await page.getByTestId('home-trash-undo').click();
  await expect(page.locator('[data-testid=home-project][data-name="Japan copy"]')).toHaveCount(1);
  await page.waitForTimeout(2500);
  expect(existsSync(join(projectsOf(name), 'Japan copy'))).toBe(true);

  // Move to Trash without Undo: after the wait it is in the (test) Trash, whole folder.
  await page.locator('[data-testid=home-project][data-name="Japan copy"]').click({ button: 'right' });
  await page.getByTestId('home-menu-trash').click();
  await expect.poll(() => existsSync(join(projectsOf(name), 'Japan copy')), { timeout: 10_000 }).toBe(false);
  expect(readdirSync(join(userDataOf(name), 'trash')).some((n) => n.endsWith('Japan copy'))).toBe(true);

  // A project Cutroom did not make (Bread, in the series): Rename renames only its file, never its folder.
  await page.getByTestId('home-folder').click();
  await page.locator('[data-testid=home-project][data-name=Bread]').click({ button: 'right' });
  await page.getByTestId('home-menu-rename').click();
  await page.getByTestId('home-rename-input').fill('Rye');
  await page.getByTestId('home-rename-input').press('Enter');
  await expect(page.locator('[data-testid=home-project][data-name=Rye]')).toHaveCount(1);
  expect(existsSync(join(projectsOf(name), 'Cooking show', 'Bread', 'Rye.cutroom'))).toBe(true);
  expect(errors).toEqual([]);
  expect(await openPath(app)).toBeNull();
});

test('a project opened while its Move to Trash waits stays', async () => {
  const name = 'r3-home-trash-open';
  const { trip } = await seedProjects(name);
  const { app, page, errors } = await launch(name, 'e2e', { home: true, keepData: true, env: { CUTROOM_TRASH_UNDO_MS: '3000' } });
  await page.locator('[data-testid=home-project][data-name=Trip]').click({ button: 'right' });
  await page.getByTestId('home-menu-trash').click();
  // Open it through Open… before the wait is over: the Trash is called off.
  await stubDialogs(app, { open: [trip] });
  await page.getByTestId('home-open').click();
  await expect.poll(() => openPath(app)).toBe(trip);
  await page.waitForTimeout(4000);
  expect(existsSync(trip)).toBe(true);
  expect(errors).toEqual([]);
});

test('files dropped on Home start a new project', async () => {
  const { app, page, errors } = await launch('r3-home-drop', 'e2e', { home: true });
  await expect(page.getByTestId('home-empty')).toBeVisible();
  // A drop from the page itself has no file path (only desktop files do), so nothing is imported, but
  // the drop still starts the new project (a real desktop drop is checked by hand).
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'clip.mp4', { type: 'video/mp4' }));
    document.body.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.getByTestId('home')).toHaveCount(0);
  await expect.poll(() => openPath(app)).not.toBeNull();
  expect(errors).toEqual([]);
});

test('a double-clicked project skips Home', async () => {
  const name = 'r3-home-pending';
  const { trip } = await seedProjects(name);
  // Home is on (CUTROOM_SKIP_HOME=0), but a project named on the command line (how Windows and Linux
  // pass a double-clicked file; macOS sends open-file) opens straight away.
  const { app, page, errors } = await launch(name, 'e2e', { keepData: true, args: [trip], env: { CUTROOM_SKIP_HOME: '0' } });
  await expect(page.getByTestId('timeline')).toBeVisible();
  await expect.poll(() => openPath(app)).toBe(trip);
  await expect(page.getByTestId('home')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('templates row: Make template from Home, the template is never a project card, a card starts a new project', async () => {
  const name = 'r3-home-templates';
  await seedProjects(name);
  const { app, page, errors } = await launch(name, 'e2e', { home: true, keepData: true });
  // No templates yet: no row.
  await expect(page.locator('[data-testid=home-project][data-name=Trip]')).toHaveCount(1);
  await expect(page.getByTestId('home-templates')).toHaveCount(0);
  // Make template from the card's menu (the templates feature's words).
  await page.locator('[data-testid=home-project][data-name=Trip]').click({ button: 'right' });
  await expect(page.getByTestId('home-menu-template')).toHaveText('Make template…');
  await page.getByTestId('home-menu-template').click();
  await expect(page.getByTestId('home-templates')).toHaveCount(1);
  await expect(page.getByTestId('home-template')).toHaveCount(1);
  // The template lives in the save folder's Templates folder, but Home lists projects only.
  expect(existsSync(join(projectsOf(name), 'Templates', 'Trip', 'Trip.cutroom'))).toBe(true);
  await expect(page.locator('[data-testid=home-project][data-name=Trip]')).toHaveCount(1);
  await expect(page.locator('[data-testid=home-folder][data-name=Templates]')).toHaveCount(0);
  // A template card starts a new project from it (not the template itself).
  await page.getByTestId('home-template').first().click();
  await expect(page.getByTestId('home')).toHaveCount(0);
  await expect.poll(() => openPath(app)).not.toBeNull();
  const made = (await openPath(app))!;
  expect(made.includes(`${join('Templates', 'Trip')}`)).toBe(false);
  // Back on Home: still one Trip card in the projects, and the new project is listed.
  await page.getByTestId('go-home').click();
  await expect(page.getByTestId('home')).toBeVisible();
  await expect(page.getByTestId('home-template')).toHaveCount(1);
  await expect(page.locator('[data-testid=home-folder][data-name=Templates]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('agents list, open and make projects; read_project on Home says what to do', async () => {
  const name = 'r3-home-agents';
  const { ep1 } = await seedProjects(name);
  const { page, errors } = await launch(name, 'e2e', { home: true, keepData: true });
  // A key for an outside agent, made the way the Agents page makes one.
  const keyRow = await page.evaluate(() => window.cutroom.agentsCreate('Home test', 'other'));
  const access = { key: (await page.evaluate((id) => window.cutroom.agentsReveal(id), keyRow.id))!, url: (await page.evaluate(() => window.cutroom.agentConnection())).url! };
  const client = new Client({ name: 'home-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(access.url), { requestInit: { headers: { Authorization: `Bearer ${access.key}` } } }));
  const text = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content[0]).text);

  // On Home no project is open: read_project says so.
  const read = text(await client.callTool({ name: 'read_project', arguments: {} }));
  expect(read.error).toMatch(/list_projects/);

  const listed = text(await client.callTool({ name: 'list_projects', arguments: {} }));
  expect(listed.open).toBeNull();
  expect(listed.projects.map((p: { name: string }) => p.name).sort()).toEqual(['Bread', 'Pasta', 'Trip']);
  expect(listed.projects.find((p: { name: string }) => p.name === 'Pasta')).toMatchObject({ folder: 'Cooking show', width: 1080, height: 1920 });

  // open_project: the window opens it, as a click on Home does.
  const opened = text(await client.callTool({ name: 'open_project', arguments: { path: ep1 } }));
  expect(opened).toMatchObject({ ok: true, name: 'Pasta', path: ep1 });
  await expect(page.getByTestId('home')).toHaveCount(0);
  await expect(page.getByTestId('project-name')).toHaveText('Pasta');
  // A path that is not a listed project is refused.
  expect(text(await client.callTool({ name: 'open_project', arguments: { path: '/etc/hosts' } })).ok).toBe(false);

  // create_project: a named 1:1 project, open in the window with its file made.
  const made = text(await client.callTool({ name: 'create_project', arguments: { name: 'Launch teaser', size: '1:1' } }));
  expect(made).toMatchObject({ ok: true, name: 'Launch teaser', width: 1080, height: 1080 });
  expect(existsSync(made.path)).toBe(true);
  await expect(page.getByTestId('project-name')).toHaveText('Launch teaser');
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 1080, height: 1080 });
  expect(text(await client.callTool({ name: 'create_project', arguments: { size: '4:3' } })).ok).toBe(false);
  await client.close();
  expect(errors).toEqual([]);
});
