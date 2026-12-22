import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Page } from '@playwright/test';
import { Editor, type Author, type MediaItem } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { clickRulerAt, dismissToasts, doc, expect, fixture, launch, openProjectViaMenu, openSettingsAt, promptDetails, prompts, shot, stubDialogs, test, tmpDir } from './helpers';

const base = join(tmpDir, 'trust');
const projectDir = join(base, 'project');
const projectPath = join(projectDir, 'project.cutroom.json');
const insideFile = join(projectDir, 'media', 'inside.mp4');
const looseFile = join(projectDir, 'loose.mp4');
const linkFile = join(projectDir, 'media', 'link.mp4');
const outsideFile = join(base, 'elsewhere', 'outside.mp4');

const USER: Author = { kind: 'user', name: 'You' };

function media(id: string, path: string): MediaItem {
  return {
    id,
    path,
    name: path.split('/').pop()!,
    kind: 'video',
    probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 },
    proxy: null,
  };
}

/**
 * A project written outside the app with: a file in its media/ folder, a file
 * loose in its folder, a symlink in media/ that points outside, a file
 * outside the folder, and a non-media path.
 */
async function makeProject() {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(projectDir, 'media'), { recursive: true });
  mkdirSync(join(base, 'elsewhere'), { recursive: true });
  copyFileSync(fixture, insideFile);
  copyFileSync(fixture, looseFile);
  copyFileSync(fixture, outsideFile);
  symlinkSync(outsideFile, linkFile);
  const ed = new Editor();
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: media('m_in', insideFile) });
  run({ type: 'addMedia', media: media('m_out', outsideFile) });
  run({ type: 'addMedia', media: media('m_loose', looseFile) });
  run({ type: 'addMedia', media: media('m_link', linkFile) });
  run({ type: 'addMedia', media: media('m_bad', '/etc/hosts') });
  run({ type: 'addClip', clip: { id: 'c_in', trackId: video.id, mediaId: 'm_in', start: 0, in: 0, out: 240 } });
  run({ type: 'addClip', clip: { id: 'c_out', trackId: video.id, mediaId: 'm_out', start: 240, in: 0, out: 240 } });
  run({ type: 'addClip', clip: { id: 'c_loose', trackId: video.id, mediaId: 'm_loose', start: 480, in: 0, out: 30 } });
  await writeProject(projectPath, ed.toFile());
}

/**
 * State of the preview video for one clip: 'none' (no element at all, so
 * nothing is requested), 'error', 'decoded' (a real frame with a size), or
 * 'waiting'.
 */
async function videoState(page: Page, clipId: string): Promise<'none' | 'decoded' | 'error' | 'waiting'> {
  return page.evaluate((id) => {
    const v = document.querySelector(`[data-testid=preview-stage] video[data-clip-id="${id}"]`) as HTMLVideoElement | null;
    if (!v) return 'none';
    if (v.error) return 'error';
    return v.readyState >= 2 && v.videoWidth > 0 ? 'decoded' : 'waiting';
  }, clipId);
}

/** Show a frame inside a clip and wait until its video has really decoded a frame. */
async function expectDecoded(page: Page, clipId: string, frame: number) {
  await expect
    .poll(async () => {
      await clickRulerAt(page, frame);
      return videoState(page, clipId);
    })
    .toBe('decoded');
}

/** No media element for this clip, even while playing over it: nothing loads or plays. */
async function expectNoSource(page: Page, clipId: string, frame: number) {
  await clickRulerAt(page, frame);
  await page.getByTestId('play').click();
  await page.waitForTimeout(400);
  expect(await videoState(page, clipId)).toBe('none');
  expect(
    await page.evaluate(
      (id) => [...document.querySelectorAll('[data-testid=preview-stage] video, [data-testid=preview-stage] audio')].filter((e) => (e as HTMLElement).dataset.clipId === id).length,
      clipId,
    ),
  ).toBe(0);
  await page.getByTestId('play').click();
}

test('project content never grants file access by itself', async () => {
  await makeProject();
  const realOutside = realpathSync(outsideFile);
  const { app, page, errors } = await launch('trust');
  const clip = (id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

  // 1. Not saved by Cutroom: only media/ opens silently. The prompt lists real paths and marks the link.
  await stubDialogs(app, { open: [projectPath], trustAnswer: 1 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(3);
  expect(await prompts(app)).toEqual(["This project wants to read 3 media files you haven't opened in Cutroom."]);
  const detail = (await promptDetails(app))[0];
  expect(detail).toContain(realOutside);
  expect(detail).toContain('a link');
  expect(detail).toContain('In the project folder (not its media folder)');
  expect(detail).toContain(realpathSync(looseFile));
  await expect(page.getByTestId('toast').filter({ hasText: 'chose not to trust' })).toBeVisible();
  await expect(page.getByTestId('toast').filter({ hasText: 'missing' })).toContainText('hosts');
  await expect(clip('c_out')).toHaveAttribute('data-media-state', 'untrusted');
  await expect(clip('c_out')).toContainText('Not trusted');
  await expect(clip('c_loose')).toHaveAttribute('data-media-state', 'untrusted');
  await expect(clip('c_in')).toHaveAttribute('data-media-state', 'ok');
  await expect(page.getByTestId('media-item').filter({ hasText: 'outside.mp4' })).toContainText('Not trusted');
  await expect(page.getByTestId('media-item').filter({ hasText: 'hosts' })).toContainText('Missing');
  await expectDecoded(page, 'c_in', 10);
  // Untrusted media gets no element and no source: nothing is requested, so no 403 either.
  await expectNoSource(page, 'c_out', 300);
  await clickRulerAt(page, 300);
  await shot(page, '07-untrusted-media');
  // Toasts never cover the Missing / Not trusted chip.
  const chip = (await clip('c_out').locator('.clip-problem').boundingBox())!;
  for (const t of await page.getByTestId('toast').all()) {
    const b = (await t.boundingBox())!;
    const overlap = b.x < chip.x + chip.width && chip.x < b.x + b.width && b.y < chip.y + chip.height && chip.y < b.y + b.height;
    expect(overlap).toBe(false);
  }
  await dismissToasts(page);

  // 2. The page cannot read media with fetch(), nor load files from disk with file: URLs.
  // These deliberate probes are the only requests in this test that may be refused and logged.
  const probeErrorsFrom = errors.length;
  const blocked = await page.evaluate(
    async ([p, f]) => {
      let fetched = 'read';
      try {
        await fetch(`cutroom-media://file/${encodeURIComponent(p)}`);
      } catch {
        fetched = 'blocked';
      }
      // XMLHttpRequest is refused the same way.
      const xhr = await new Promise<string>((res) => {
        const r = new XMLHttpRequest();
        r.onload = () => res(r.status === 200 ? 'read' : 'blocked');
        r.onerror = () => res('blocked');
        try {
          r.open('GET', `cutroom-media://file/${encodeURIComponent(p)}`);
          r.send();
        } catch {
          res('blocked');
        }
      });
      const v = document.createElement('video');
      v.src = f;
      const video = await new Promise((res) => {
        v.onloadeddata = () => res('loaded');
        v.onerror = () => res('blocked');
        setTimeout(() => res('timeout'), 4000);
      });
      return { fetched, xhr, video };
    },
    [insideFile, pathToFileURL(outsideFile).href] as const,
  );
  expect(blocked).toEqual({ fetched: 'blocked', xhr: 'blocked', video: 'blocked' });

  // 2b. The page has its own origin (app://cutroom), not file:// with the opaque "null".
  // The media scheme answers CORS for exactly that origin: never "null", never another page.
  const where = await page.evaluate(() => ({ origin: location.origin, href: location.href }));
  expect(where).toEqual({ origin: 'app://cutroom', href: 'app://cutroom/index.html' });
  const cors = await app.evaluate(async ({ net }, p) => {
    const url = `cutroom-media://file/${encodeURIComponent(p)}`;
    const ask = async (origin: string) => {
      const r = await net.fetch(url, { headers: { Origin: origin, Range: 'bytes=0-15' } });
      await r.arrayBuffer().catch(() => undefined);
      return { status: r.status, allow: r.headers.get('access-control-allow-origin') };
    };
    return { app: await ask('app://cutroom'), opaque: await ask('null'), other: await ask('https://example.com') };
  }, realpathSync(insideFile));
  expect(cors.app).toEqual({ status: 206, allow: 'app://cutroom' });
  expect(cors.opaque.allow).toBeNull();
  expect(cors.other.allow).toBeNull();
  // The bundle is only reachable on app://cutroom; file: is refused outright, even for the bundle itself.
  const fileProbe = await app.evaluate(async ({ net }, url) => {
    try {
      return (await net.fetch(url)).status;
    } catch {
      return 'refused';
    }
  }, pathToFileURL(join(__dirname, '..', '..', 'out-e2e', 'renderer', 'index.html')).href);
  expect(fileProbe === 403 || fileProbe === 'refused').toBe(true);
  await page.waitForTimeout(300); // let the probes' console messages arrive
  const probeErrors = errors.splice(probeErrorsFrom);
  expect(probeErrors.filter((e) => !/Failed to load resource|Fetch API cannot load|XMLHttpRequest|Content Security Policy|file:|CORS/.test(e))).toEqual([]);

  // 3. Importing the untrusted file makes it available without a second media row (12).
  const rows = await page.getByTestId('media-item').count();
  await stubDialogs(app, { open: [outsideFile] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'available again' })).toBeVisible();
  await expect(page.getByTestId('media-item')).toHaveCount(rows);
  await expect(clip('c_out')).toHaveAttribute('data-media-state', 'ok');
  await expectDecoded(page, 'c_out', 300);
  await dismissToasts(page);

  // 4. Reopen and trust (test step 23): only the loose file is left to ask about; trusting it
  // trusts the folder, and the file that was declined before really decodes now.
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect.poll(async () => (await prompts(app)).length).toBe(2);
  expect((await prompts(app))[1]).toBe("This project wants to read 1 media file you haven't opened in Cutroom.");
  await expect(clip('c_loose')).toHaveAttribute('data-media-state', 'ok');
  await expectDecoded(page, 'c_loose', 490);
  await expectDecoded(page, 'c_out', 300);
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(3);
  await page.waitForTimeout(300);
  expect(await prompts(app)).toHaveLength(2);

  // 5. Settings can forget all trust. The open project's media stops at once (what
  // the Settings text says), and the same project then asks about all three again.
  await openSettingsAt(page, 'privacy');
  await expect(page.getByTestId('trust-count')).toContainText('remembers');
  // Forget asks first (Cancel keeps everything), then forgets.
  await page.getByTestId('trust-forget').click();
  await expect(page.getByTestId('trust-forget-ask')).toContainText('can’t be undone');
  await expect(page.getByTestId('trust-forget-cancel')).toBeFocused();
  await page.getByTestId('trust-forget-cancel').click();
  await expect(page.getByTestId('trust-count')).toContainText('remembers');
  await page.getByTestId('trust-forget').click();
  await page.getByTestId('trust-forget-confirm').click();
  await expect(page.getByTestId('trust-count')).toContainText('Forgotten');
  await expect(page.getByTestId('trust-count')).toContainText('is now marked “Not trusted”');
  await shot(page, '09-forget-trust');
  await page.getByTestId('settings-close').click();
  await expect(clip('c_out')).toHaveAttribute('data-media-state', 'untrusted');
  await expectNoSource(page, 'c_out', 300);
  // Test step 34: declining after a forget leaves the clip marked and silent; it never plays old media.
  await stubDialogs(app, { trustAnswer: 1 });
  await openProjectViaMenu(page);
  await expect.poll(async () => (await prompts(app)).length).toBe(3);
  expect((await prompts(app))[2]).toContain('3 media files');
  await expect(clip('c_out')).toHaveAttribute('data-media-state', 'untrusted');
  await expectNoSource(page, 'c_out', 300);
  await expectNoSource(page, 'c_loose', 482);
  await expectDecoded(page, 'c_in', 10);
  await dismissToasts(page);

  // 6. Autosave writes a project made elsewhere in place, but never trusts its folder
  // by itself: the same files are asked about again. A copy saved into that same folder is not
  // Cutroom's own either (a copy never makes a folder full of someone else's
  // files trusted), so it asks again too.
  await page.keyboard.press('ControlOrMeta+s');
  await openProjectViaMenu(page);
  await expect.poll(async () => (await prompts(app)).length).toBe(4);
  expect((await prompts(app))[3]).toContain('3 media files');
  const copyPath = join(projectDir, 'Copy.cutroom');
  await stubDialogs(app, { save: copyPath });
  await page.keyboard.press('ControlOrMeta+Shift+s');
  await expect(page.getByTestId('toast').filter({ hasText: 'Saved a copy as Copy.cutroom.' })).toBeVisible();
  await stubDialogs(app, { open: [copyPath] });
  await openProjectViaMenu(page);
  await expect.poll(async () => (await prompts(app)).length).toBe(5);
  expect((await prompts(app))[4]).toContain('3 media files');
  expect((await promptDetails(app))[4]).toContain('loose.mp4');
  await expect(clip('c_loose')).toHaveAttribute('data-media-state', 'untrusted');
  await expect(page.getByTestId('project-name')).toHaveText('Copy');

  // 6b. Played, forgotten, declined twice, then trusted: it decodes again (a new URL, never a failed one).
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect.poll(async () => (await prompts(app)).length).toBe(6);
  await expect(clip('c_out')).toHaveAttribute('data-media-state', 'ok');
  await expectDecoded(page, 'c_out', 300);
  await shot(page, '09b-trusted-after-forget');
  await dismissToasts(page);

  // 7. The page cannot pick where to save, and cannot write a broken project (or into a project it
  // does not have open: a save carries the open project's token).
  const onDisk = readFileSync(projectPath, 'utf8');
  const refused = await page.evaluate(async () => {
    const r = await window.cutroom.saveProject('not-the-token', { schema: 1, bogus: true } as never);
    return r.ok ? 'saved' : r.message;
  });
  expect(refused).toMatch(/damaged|not open/);
  expect(readFileSync(projectPath, 'utf8')).toBe(onDisk);

  // 8. A damaged project file shows a message; the editor keeps working.
  const broken = join(base, 'broken.cutroom.json');
  const raw = JSON.parse(onDisk);
  raw.doc.settings.fps = -30;
  writeFileSync(broken, JSON.stringify(raw));
  await stubDialogs(app, { open: [broken] });
  await openProjectViaMenu(page);
  const errorDialog = page.getByTestId('error-dialog');
  await expect(errorDialog).toContainText("Couldn't open this project");
  await expect(errorDialog).toContainText('settings.fps');
  await shot(page, '08-broken-project-message');
  await page.getByTestId('error-dialog-close').click();
  await expect(errorDialog).toHaveCount(0);
  writeFileSync(broken, '{ not json');
  await openProjectViaMenu(page);
  await expect(errorDialog).toContainText('not valid JSON');
  await page.keyboard.press('Escape');
  await expect(errorDialog).toHaveCount(0);
  await expect(page.getByTestId('timeline')).toBeVisible();
  expect((await doc(page)).clips).toHaveLength(3);

  // Untrusted and missing media is never requested, so the media scheme never answers 403.
  // (The step 2 probes were taken out above; nothing else may log an error at all.)
  expect(errors).toEqual([]);
});

test('production build: no agent hook, strict CSP, no permissions, no popups', async () => {
  const { app, page, errors } = await launch('prod', 'prod');
  const checks = await page.evaluate(async () => ({
    hook: typeof (window as unknown as { __cutroom?: unknown }).__cutroom,
    origin: location.origin,
    csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '',
    notification: await Notification.requestPermission(),
    popup: window.open('https://example.com') === null,
  }));
  expect(checks.hook).toBe('undefined');
  expect(checks.origin).toBe('app://cutroom');
  expect(checks.csp).not.toContain('ws:');
  expect(checks.csp).not.toContain('file:');
  expect(checks.csp).toContain("object-src 'none'");
  expect(checks.csp).toContain("base-uri 'none'");
  expect(checks.csp).toContain("frame-src 'none'");
  expect(checks.notification).toBe('denied');
  expect(checks.popup).toBe(true);
  const devToolsInMenu = await app.evaluate(({ Menu }) =>
    JSON.stringify(Menu.getApplicationMenu()?.items.map((i) => i.submenu?.items.map((s) => s.role)) ?? []).includes('toggledevtools'),
  );
  expect(devToolsInMenu).toBe(false);
  expect(errors).toEqual([]);
});
