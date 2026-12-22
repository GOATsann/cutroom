import { createServer, type Server } from 'node:http';
import { expect, launch, test } from './helpers';

/**
 * The update check (src/main/updates.ts) against a fake server on this computer. The
 * app asks once, a second after start, sending only v, os and arch; the logo gets a dot and the quiet
 * one-time line shows. Skip this version takes both away, for good (a restart keeps it skipped and
 * does not ask again within the day); About still says the skipped version is out. Settings shows
 * exactly what is sent, and turning the check off says so in About.
 */

let server: Server;
let base = '';
const hits: string[] = [];

test.beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '9.9.0', notes: `${base}/notes/9.9.0`, download: `${base}/download/9.9.0` }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

test('update notice: the dot and the one-time line, Skip this version, About and Settings', async () => {
  const env = { CUTROOM_UPDATE_URL: `${base}/api/cutroom/latest` };
  const { app, page, errors } = await launch('rel-updates', 'e2e', { env });
  const version = await app.evaluate(({ app: a }) => a.getVersion());

  // One check, with only the version, the system and the processor type.
  const notice = page.getByTestId('update-notice');
  await expect(notice).toBeVisible({ timeout: 15_000 });
  expect(hits).toHaveLength(1);
  const q = new URL(hits[0], base);
  expect(q.pathname).toBe('/api/cutroom/latest');
  expect([...q.searchParams.keys()]).toEqual(['v', 'os', 'arch']);
  expect(q.searchParams.get('v')).toBe(version);
  await expect(notice).toContainText('Cutroom 9.9 is ready');
  await expect(page.getByTestId('update-download')).toHaveText('Download');
  await expect(page.getByTestId('update-notes')).toHaveText('What’s new');
  await expect(page.getByTestId('update-skip')).toHaveText('Skip this version');
  await expect(page.getByTestId('app-menu-dot')).toBeVisible();

  // It is quiet: the editor keeps working with it open (no backdrop, focus stays where it was).
  await expect(page.locator('.dialog-backdrop')).toHaveCount(0);

  // The Cutroom menu offers the new version first.
  await page.getByTestId('app-menu').click();
  await expect(page.getByTestId('menu-update')).toContainText('Cutroom 9.9 is ready');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('menu-update')).toHaveCount(0);

  // What's new opens the notes link in the browser (recorded in test runs) and answers the line.
  await page.getByTestId('update-notes').click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomOpenedLinks?: string[] }).__cutroomOpenedLinks ?? [])).toEqual([`${base}/notes/9.9.0`]);
  await expect(notice).toHaveCount(0);
  // The dot stays until it is skipped (or updated).
  await expect(page.getByTestId('app-menu-dot')).toBeVisible();
  await app.close();

  // A restart within the day: no new request, no line (it was answered), the dot is still there.
  const second = await launch('rel-updates', 'e2e', { env, keepData: true });
  await expect(second.page.getByTestId('app-menu-dot')).toBeVisible({ timeout: 10_000 });
  await expect(second.page.getByTestId('update-notice')).toHaveCount(0);
  expect(hits).toHaveLength(1);

  // Skip this version, from the menu's About: About still offers it; the dot goes.
  await second.page.getByTestId('app-menu').click();
  await second.page.getByTestId('menu-about').click();
  const about = second.page.getByTestId('about-dialog');
  await expect(about.getByTestId('about-version')).toHaveText(`Version ${version}`);
  await expect(about.getByTestId('about-status')).toHaveText('Cutroom 9.9 is ready.');
  await about.getByTestId('about-close').click();
  await second.app.close();

  // A fresh data folder: the line shows again; Skip this version takes the line and the dot away.
  const third = await launch('rel-updates-skip', 'e2e', { env });
  await expect(third.page.getByTestId('update-notice')).toBeVisible({ timeout: 15_000 });
  await third.page.getByTestId('update-skip').click();
  await expect(third.page.getByTestId('update-notice')).toHaveCount(0);
  await expect(third.page.getByTestId('app-menu-dot')).toHaveCount(0);
  await third.page.getByTestId('app-menu').click();
  await expect(third.page.getByTestId('menu-update')).toHaveCount(0);
  await third.page.getByTestId('menu-about').click();
  await expect(third.page.getByTestId('about-status')).toHaveText('Cutroom 9.9 is out. You chose to skip it.');
  await third.page.getByTestId('about-close').click();

  // Settings > General: the switch, and exactly what is sent.
  await third.page.keyboard.press('ControlOrMeta+,');
  const sends = third.page.getByTestId('updates-sends');
  await expect(sends).toContainText(`only its version (${version})`);
  await expect(sends).toContainText('No name, account, device ID or cookie.');
  const check = third.page.getByTestId('updates-check');
  await expect(check).toBeChecked();
  await check.click();
  await expect(check).not.toBeChecked();
  await third.page.getByTestId('settings-close').click();
  await third.page.getByTestId('app-menu').click();
  await third.page.getByTestId('menu-about').click();
  await expect(third.page.getByTestId('about-status')).toHaveText('Checking for updates is off in Settings.');
  await third.page.getByTestId('about-close').click();
  await third.app.close();

  // Skipped stays skipped after a restart (the setting is back on: still no dot, no line).
  const fourth = await launch('rel-updates-skip', 'e2e', { env, keepData: true });
  await fourth.page.keyboard.press('ControlOrMeta+,');
  await fourth.page.getByTestId('updates-check').click();
  await fourth.page.getByTestId('settings-close').click();
  await fourth.page.waitForTimeout(2500);
  await expect(fourth.page.getByTestId('app-menu-dot')).toHaveCount(0);
  await expect(fourth.page.getByTestId('update-notice')).toHaveCount(0);
  await fourth.app.close();

  expect(errors).toEqual([]);
  expect(second.errors).toEqual([]);
  expect(third.errors).toEqual([]);
  expect(fourth.errors).toEqual([]);
});
