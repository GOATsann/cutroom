import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron, test as base, expect as baseExpect, type ElectronApplication, type Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { sttTestDir } from '../core/sttCache';
import { removeAll } from './cleanup';

/**
 * Playwright's expect, with expect.poll checking every 50 to 300 ms (its default backs off to 1 s, so a
 * poll that needed a second try often waited most of a second longer than the app did).
 */
export const expect = new Proxy(baseExpect, {
  get(target, prop, receiver) {
    if (prop === 'poll') return (fn: () => unknown, opts: { timeout?: number; message?: string; intervals?: number[] } = {}) => target.poll(fn, { intervals: [50, 100, 200, 300], ...opts });
    return Reflect.get(target, prop, receiver);
  },
}) as typeof baseExpect;

export const root = resolve(__dirname, '..', '..');
export const fixture = join(root, 'tests', 'fixtures', 'testsrc-720p-8s.mp4');
export const tmpDir = join(root, 'tests', 'e2e', 'tmp');
/** Review screenshots (`npm run e2e:shots`): overwritten by name on every run, never wiped by Playwright, git-ignored. */
export const shots = join(root, 'screenshots');
/** Generated media that several tests use: made once per run, deleted by the global teardown. */
export const mediaCache = join(tmpDir, '.run-cache');
/** What stays in tests/e2e/tmp between tests: the real-model opt-in marker and the run's cache. */
export const KEEP_IN_TMP = new Set(['REAL_CHAT', '.run-cache']);

/** Apps launched by the running test (stopped at its end if still running). */
const running = new Set<ElectronApplication>();
/** Have an app launched outside launch() stopped at the end of the test too. */
export function track(app: ElectronApplication): ElectronApplication {
  running.add(app);
  return app;
}

/**
 * Deletes everything a test made in tests/e2e/tmp: its user-data folders (with proxies and the trash),
 * projects, media and exports. Asynchronous and bounded (cleanup.ts): after the app is killed,
 * Chromium's helper processes notice it and exit on their own, writing their last files on the way, so
 * the delete is tried again for up to 10 s; what is still there then fails the test by name instead of
 * blocking the worker.
 */
export async function cleanTmp(): Promise<string[]> {
  if (!existsSync(tmpDir)) return [];
  const names = readdirSync(tmpDir).filter((n) => !KEEP_IN_TMP.has(n));
  const left = await removeAll(names.map((n) => join(tmpDir, n)));
  if (left.length) throw new Error(`Could not delete what the test left in tests/e2e/tmp within 10 s (is something still writing there?): ${left.join(', ')}`);
  return names;
}

/**
 * The environment of EVERY app a test starts (the test build through launch(), the local Cutroom.app,
 * a second copy, the headless `cutroom mcp` server): its own data folder, and nothing real behind it.
 * Speech-to-text is the command and tiny.en from the test cache, offline (global-setup gets them ready
 * once), so no app ever starts the first-launch download or the cmake build; the chat is the mock; the
 * window opens without taking focus. A test that wants something else passes it in `extra`.
 * (the Cutroom.app test built its own environment without these, so
 * that app began the real speech-to-text setup in its data folder.)
 */
export function appEnv(userData: string, extra: Record<string, string> = {}, o: { realModel?: boolean; home?: boolean } = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RENDERER_URL') env[k] = v;
  env.CUTROOM_USER_DATA = userData;
  env.CUTROOM_PROJECTS_DIR = join(userData, 'projects');
  // An unused new project goes to the Trash when it closes: in tests, a folder of the test's own.
  env.CUTROOM_TEST_TRASH = join(userData, 'trash');
  // The chat's setup checks read this machine unless a test says otherwise (unpackaged builds only).
  env.CUTROOM_SETUP_MOCK = 'installed,signed-in';
  // Speech-to-text: the command and tiny.en from the test cache, never a download or a
  // build inside the app.
  env.CUTROOM_STT_DIR = sttTestDir();
  env.CUTROOM_STT_MODEL = 'tiny.en';
  env.CUTROOM_STT_OFFLINE = '1';
  // Cutroom's own ffmpeg is never downloaded in a test run: set CUTROOM_FFMPEG_DIR to a folder that has it (macOS finds its local build).
  env.CUTROOM_FFMPEG_OFFLINE = '1';
  // No test ever asks the real update server (rel-updates.spec.ts passes its own local server).
  env.CUTROOM_UPDATE_URL = 'off';
  // The chat never calls the real model in tests (only realchat.spec.ts asks for it, behind its marker file).
  if (!o.realModel) env.CUTROOM_CHAT_MOCK = '1';
  // Open without stealing focus from whatever you are typing in; Playwright input goes to the page anyway.
  // `npm run e2e:show` sets CUTROOM_E2E_SHOW=1 to open the window normally (for watching or recording a run).
  if (process.env.CUTROOM_E2E_SHOW !== '1') env.CUTROOM_TEST_INACTIVE = '1';
  // Home opens every time Cutroom starts. Specs written before it start straight in a new
  // project, as Cutroom did then (unpackaged builds only); Home's own specs pass `home: true`.
  if (!o.home) env.CUTROOM_SKIP_HOME = '1';
  Object.assign(env, extra);
  return env;
}

/**
 * A command run without blocking the worker (so the test timeout can always fire): resolves with its
 * exit status and output, killed after `timeout` milliseconds.
 */
export function run(cmd: string, args: readonly string[], o: { timeout: number; maxBuffer?: number } = { timeout: 60_000 }): Promise<{ status: number | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: o.timeout, maxBuffer: o.maxBuffer ?? 1 << 24, encoding: 'buffer', killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0;
      resolve({ status: code, stdout, stderr });
    });
  });
}

/** Processes still running with a path in tests/e2e/tmp on their command line (tools of a stopped app). */
function processesInTmp(): string[] {
  if (process.platform === 'win32') return [];
  const out = execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
  // Only Cutroom's own processes and its tools (a shell or an editor that merely names the folder is not ours).
  const ours = /^\d+\s+\S*(ffmpeg|ffprobe|whisper[\w-]*|Electron[^/]*|electron|node)(\s|$)/i;
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes(tmpDir) && ours.test(l) && !l.startsWith(`${process.pid} `))
    .map((l) => l.slice(0, 200));
}

/**
 * Wait until no process works in tests/e2e/tmp any more. Every tool Cutroom runs is under a watchdog
 * that stops it when the app is gone (src/main/guardedSpawn.ts), so this takes a moment at most;
 * one still running after 5 s is a leak, and the test fails with its command line.
 */
async function waitForTools() {
  const until = Date.now() + 5000;
  let left = processesInTmp();
  while (left.length && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    left = processesInTmp();
  }
  if (left.length) throw new Error(`Processes still running in tests/e2e/tmp 5 s after the app stopped:\n${left.join('\n')}`);
}

/**
 * Stop an app the test left running, at once: SIGKILL, as a crash would (Cutroom is built for that:
 * its long ffmpeg jobs die with it). A graceful close took 0.2 to 0.9 s and checks
 * nothing; tests that check closing or quitting do it themselves.
 */
async function stopApp(app: ElectronApplication) {
  let proc: ReturnType<ElectronApplication['process']>;
  try {
    proc = app.process();
  } catch {
    return; // (Closed already: Playwright let go of it.)
  }
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGKILL');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}

/**
 * The test runner every spec uses: after each test, apps it left running are stopped and everything
 * it made in tests/e2e/tmp is deleted (so a full run never fills the disk). Exports go to the test's
 * output folder, which Playwright keeps only for failed tests (playwright.config.ts).
 */
export const test = base.extend<{ tmpCleanup: void }>({
  tmpCleanup: [
    async ({}, use) => {
      await use();
      try {
        for (const app of running) await stopApp(app);
        await waitForTools();
      } finally {
        running.clear();
        await cleanTmp();
      }
      // Nothing may be left, nor come back: a file that survives the delete means something still writes there.
      await new Promise((r) => setTimeout(r, 100));
      const back = existsSync(tmpDir) ? readdirSync(tmpDir).filter((n) => !KEEP_IN_TMP.has(n)) : [];
      if (back.length) {
        await cleanTmp().catch(() => []);
        throw new Error(`This test left files in tests/e2e/tmp that could not be deleted or came back: ${back.join(', ')}`);
      }
    },
    { auto: true },
  ],
});

export interface DocLike {
  settings: { width: number; height: number; fps: number; madeFor?: string[] };
  clips: {
    id: string;
    trackId: string;
    mediaId: string | null;
    start: number;
    in: number;
    out: number;
    text?: string;
    editedBy: { kind: string };
    volume?: number;
    muted?: boolean;
    fadeIn?: number;
    fadeOut?: number;
    audioDetached?: boolean;
    linkedTo?: string;
    length?: number;
    reverse?: boolean;
    hold?: boolean;
    transform?: { x: number; y: number; scale: number; rotation: number };
    crop?: { left: number; top: number; right: number; bottom: number };
    fit?: 'fit' | 'fill';
    opacity?: number;
    background?: { kind: string; color?: string };
    adjust?: { exposure: number; contrast: number; saturation: number; temperature: number };
    filter?: string;
    transitionIn?: { kind: string; length: number };
    transitionOut?: { kind: string; length: number };
    style?: { boxOpacity: number; lines: string; size: number };
  }[];
  comments: { id: string; clipId: string; at: number; end?: number; text: string; kind?: string; color?: string; editedAt?: string }[];
  media: { id: string; path: string; name: string; kind: string }[];
  archivedComments: { reason: string; comment: { text: string } }[];
  tracks: { id: string; name: string; kind: string }[];
}

export interface Launched {
  app: ElectronApplication;
  page: Page;
  errors: string[];
}

/**
 * Linux under xvfb-run: the X server has a pointer of its own, in the middle of its screen, which
 * is on top of the app's window. Chromium takes that pointer's place for a real mouse move whenever
 * the window is redrawn, so a drag the tests make with their own mouse got a move from somewhere
 * else in the middle of it (m42: a picture dragged right landed far left). A person has one
 * pointer; so do the tests once the X one is parked in the screen's far corner, off the window.
 * Done at every launch: Xvfb starts over (pointer back in the middle) each time its last program
 * leaves, which is after every app a test closes. Only inside xvfb-run (its XAUTHORITY says so): a
 * real desktop's pointer is left alone.
 */
export function parkXvfbPointer(): void {
  if (process.platform !== 'linux' || !process.env.DISPLAY || !/xvfb-run/.test(process.env.XAUTHORITY ?? '')) return;
  const py = [
    'import ctypes',
    'x = ctypes.CDLL("libX11.so.6")',
    'x.XOpenDisplay.restype = ctypes.c_void_p',
    'x.XOpenDisplay.argtypes = [ctypes.c_char_p]',
    'd = x.XOpenDisplay(None)',
    'assert d',
    'x.XDefaultScreen.argtypes = [ctypes.c_void_p]',
    's = x.XDefaultScreen(d)',
    'x.XRootWindow.restype = ctypes.c_ulong',
    'x.XRootWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]',
    'x.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]',
    'x.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]',
    'x.XWarpPointer.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_int, ctypes.c_int]',
    'x.XWarpPointer(d, 0, x.XRootWindow(d, s), 0, 0, 0, 0, x.XDisplayWidth(d, s) - 1, x.XDisplayHeight(d, s) - 1)',
    'x.XFlush.argtypes = [ctypes.c_void_p]',
    'x.XFlush(d)',
    'x.XCloseDisplay.argtypes = [ctypes.c_void_p]',
    'x.XCloseDisplay(d)',
  ].join('\n');
  const r = spawnSync('python3', ['-c', py], { timeout: 10_000, encoding: 'utf8' });
  if (r.status !== 0) console.warn(`[e2e] the X pointer could not be parked (${(r.stderr || r.error?.message || '').trim().split('\n').pop()}); a drag test may get a stray mouse move.`);
}

/**
 * Launch a built app. `build: 'e2e'` is the test build (with the agent hook);
 * `build: 'prod'` is the normal build. Each launch gets its own data folder.
 */
export async function launch(name: string, build: 'e2e' | 'prod' = 'e2e', opts: { keepData?: boolean; env?: Record<string, string>; chat?: 'open' | 'closed'; args?: string[]; realModel?: boolean; home?: boolean } = {}): Promise<Launched> {
  const userData = join(tmpDir, `user-data-${name}`);
  if (!opts.keepData) rmSync(userData, { recursive: true, force: true });
  mkdirSync(userData, { recursive: true });
  mkdirSync(shots, { recursive: true });
  const main = join(root, build === 'e2e' ? 'out-e2e' : 'out', 'main', 'index.js');
  const env = appEnv(userData, opts.env ?? {}, { realModel: opts.realModel, home: opts.home });
  // As the launchers start it (bin/cutroom.mjs, npm run dev): no colour switches, the window draws as the display does.
  const app = await electron.launch({ args: [main, ...(opts.args ?? [])], cwd: root, env });
  running.add(app);
  const page = await app.firstWindow();
  parkXvfbPointer();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  // Home: its specs start there and open a project themselves.
  if (opts.home) {
    await expect(page.getByTestId('home')).toBeVisible();
    return { app, page, errors };
  }
  await expect(page.getByTestId('timeline')).toBeVisible();
  // The chat column is open by default. Specs written for the wide timeline
  // close it first (as a person would); chat specs pass chat: 'open' to keep what the app shows.
  if (opts.chat !== 'open' && (await page.getByTestId('chat-panel').count()) > 0) {
    await page.getByTestId('chat-close').click();
    await expect(page.getByTestId('chat-panel')).toHaveCount(0);
  }
  return { app, page, errors };
}

/** Closing the last window quits the app everywhere but macOS (src/main/index.ts, 'window-all-closed'). */
export const CLOSE_QUITS = process.platform !== 'darwin';

/**
 * Hold the app's quits until releaseQuit, so a test can still ask the main process what happened
 * after its last window closed: on Linux and Windows that quits the app, and a quit app answers
 * nothing. The quit is noted (quitAsked), which is how those systems' behaviour is checked.
 */
export async function holdQuit(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ app: a }) => {
    const g = globalThis as { __testHoldQuit?: boolean; __testQuitAsked?: boolean };
    g.__testHoldQuit = true;
    a.on('before-quit', (event) => {
      if (!g.__testHoldQuit) return;
      event.preventDefault();
      g.__testQuitAsked = true;
    });
  });
}
/** Whether the app asked to quit while its quits were held. */
export const quitAsked = (app: ElectronApplication): Promise<boolean> => app.evaluate(() => (globalThis as { __testQuitAsked?: boolean }).__testQuitAsked === true);
/** Let the app quit again (before closing it). */
export async function releaseQuit(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => {
    (globalThis as { __testHoldQuit?: boolean }).__testHoldQuit = false;
  });
}

export async function doc(page: Page): Promise<DocLike> {
  return page.evaluate(() => (window as unknown as { __cutroom: { doc: DocLike } }).__cutroom.doc);
}

export async function version(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __cutroom: { version: number } }).__cutroom.version);
}

/** Run a command as an agent through the dev/e2e hook. Returns an error message, or null on success. */
export async function applyAsAgent(page: Page, body: unknown, baseVersion?: number): Promise<string | null> {
  return page.evaluate(
    ([b, v]) => {
      const api = (window as unknown as {
        __cutroom: { version: number; applyAsAgent: (b: unknown, a: unknown, v: number) => unknown };
      }).__cutroom;
      try {
        api.applyAsAgent(b, { name: 'Claude', session: 'e2e' }, (v as number | null) ?? api.version);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
    [body, baseVersion ?? null] as const,
  );
}

export async function frame(page: Page): Promise<number> {
  return Number(await page.getByTestId('preview-stage').getAttribute('data-frame'));
}

/**
 * A review screenshot in screenshots/. Only `npm run e2e:shots` (CUTROOM_SHOTS=1) takes them; the
 * normal run checks the same things without them (about a minute faster).
 */
export async function shot(page: Page, name: string) {
  if (process.env.CUTROOM_SHOTS !== '1') return;
  // Let menus, dialogs and toasts finish appearing, so the picture shows them as they settle.
  await page
    .evaluate(() =>
      Promise.race([
        Promise.all(
          document
            .getAnimations()
            .filter((a) => a.effect?.getTiming().iterations !== Infinity)
            .map((a) => a.finished.catch(() => undefined)),
        ),
        new Promise((r) => setTimeout(r, 1000)),
      ]),
    )
    .catch(() => undefined);
  // In CSS pixels (1440 × 900, not the Retina 2880 × 1800): a quarter of the disk. Electron ignores
  // Playwright's scale: 'css', so the capture is scaled down here (ffmpeg, area averaging).
  const png = await page.screenshot();
  const { width, height } = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'png_pipe', '-i', 'pipe:0', '-vf', `scale=${width}:${height}:flags=area`, join(shots, `${name}.png`)], { input: png, timeout: 30_000 });
  if (r.status !== 0) throw new Error(`Could not save the screenshot ${name}: ${String(r.stderr).slice(0, 300)}`);
}

/** Seek by clicking the ruler at a frame (default zoom is 4 px per frame). */
export async function clickRulerAt(page: Page, f: number) {
  // The timeline may have scrolled sideways to follow the playhead: bring the frame into view
  // first, so the click never lands under the sticky track headers.
  await page.getByTestId('timeline-scroll').evaluate((el, x) => {
    const head = 156;
    if (x < el.scrollLeft + 20 || x > el.scrollLeft + el.clientWidth - head - 20) el.scrollLeft = Math.max(0, x - 100);
  }, f * 4);
  const box = (await page.getByTestId('ruler').boundingBox())!;
  await page.mouse.click(box.x + f * 4 + 2, box.y + box.height / 2);
}

/** Replace the main process's file dialogs with fixed answers; returns nothing. */
export async function stubDialogs(
  app: ElectronApplication,
  opts: { open?: string[]; save?: string; trustAnswer?: 0 | 1 },
) {
  await app.evaluate(({ dialog }, o) => {
    const g = globalThis as unknown as { __prompts?: string[]; __promptDetails?: string[] };
    g.__prompts = g.__prompts ?? [];
    g.__promptDetails = g.__promptDetails ?? [];
    if (o.open) {
      const paths = o.open;
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog;
    }
    if (o.save) {
      const path = o.save;
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog;
    }
    if (o.trustAnswer !== undefined) {
      const answer = o.trustAnswer;
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const opts = (args.length > 1 ? args[1] : args[0]) as { message: string; detail?: string };
        g.__prompts!.push(opts.message);
        g.__promptDetails!.push(opts.detail ?? '');
        return { response: answer, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }
  }, opts);
}

/** Messages of the trust prompts the main process showed since launch. */
export async function prompts(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { __prompts?: string[] }).__prompts ?? []);
}

/** Details (the file lists) of the trust prompts shown since launch. */
export async function promptDetails(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { __promptDetails?: string[] }).__promptDetails ?? []);
}

/** The visible preview video for a clip: its state and decoded size. */
export async function clipVideo(page: Page, clipId: string) {
  return page.evaluate((id) => {
    const v = document.querySelector(`[data-testid=preview-stage] video[data-clip-id="${id}"]`) as HTMLVideoElement | null;
    if (!v) return null;
    return { error: v.error?.code ?? null, ready: v.readyState, width: v.videoWidth, height: v.videoHeight, src: v.currentSrc };
  }, clipId);
}

/** Wait until every visible preview video has decoded the current frame. */
export async function waitForVideo(page: Page) {
  // (waitForFunction is blocked by the app's Content Security Policy, so poll instead.)
  try {
    await expect
      .poll(() =>
        page.evaluate(() => {
          const vids = Array.from(document.querySelectorAll('[data-testid=preview-stage] video')) as HTMLVideoElement[];
          const shown = vids.filter((v) => v.style.visibility === 'visible');
          return shown.length > 0 && shown.every((v) => v.readyState >= 2 && !v.seeking);
        }),
      )
      .toBe(true);
  } catch (err) {
    const state = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid=preview-stage] video')).map((x) => {
        const v = x as HTMLVideoElement;
        return { clip: v.dataset.clipId, shown: v.style.visibility, ready: v.readyState, net: v.networkState, error: v.error?.code, seeking: v.seeking, t: v.currentTime };
      }),
    );
    const clips = await page.evaluate(() =>
      (window as unknown as { __cutroom?: { doc: DocLike } }).__cutroom?.doc.clips.map((c) => `${c.id}:${c.trackId}:${c.start}+${c.out - c.in}`),
    );
    const at = await frame(page);
    await openPanel(page, 'history');
    const history = await page.getByTestId('history-entry').allTextContents();
    console.log('HISTORY (newest first):\n' + history.slice(0, 15).join('\n'));
    throw new Error(`Preview video did not load at frame ${at}: ${JSON.stringify(state)} clips=${JSON.stringify(clips)}\n${(err as Error).message}`);
  }
}

/** Open a project through the titlebar's project menu (New, Open and Save live there and in the native menu). */
export async function openProjectViaMenu(page: Page) {
  await page.getByTestId('project-menu').click();
  await page.getByTestId('menu-open').click();
}

/** Run a track action (track-up, track-down, track-delete, track-rename) from a track's menu. */
export async function trackAction(page: Page, index: number, action: 'track-up' | 'track-down' | 'track-delete' | 'track-rename') {
  await page.getByTestId('track').nth(index).getByTestId('track-menu').click();
  await page.getByTestId(action).click();
}

/** Pick a value in one of our selects (not native): open it by its test id, then click the option. */
export async function pickOption(page: Page, testId: string, value: string | number) {
  await page.getByTestId(testId).click();
  await page.locator(`[role=listbox] [role=option][data-value="${String(value)}"]`).click();
  await expect(page.getByTestId(testId)).toHaveAttribute('data-value', String(value));
}

/** Close every toast (errors stay until dismissed), so they never sit under a later drag. */
export async function dismissToasts(page: Page) {
  const close = page.getByTestId('toast-close');
  while ((await close.count()) > 0) await close.first().click();
}

/** Drag with the mouse from the centre of a box by dx pixels. */
export async function dragBy(page: Page, box: { x: number; y: number; width: number; height: number }, dx: number, dy = 0) {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 5 });
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
}

/** Open Comments or History next to the chat (from the rail; the panel header switches). */
export async function openPanel(page: Page, tab: 'comments' | 'history') {
  if ((await page.getByTestId(`rail-${tab}`).getAttribute('aria-pressed')) !== 'true') await page.getByTestId(`rail-${tab}`).click();
  await expect(page.getByTestId(`tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
}

/** Open a tool's sheet in the clip bar (the click scrolls the bar's strip to it); a no-op when it is open. */
export async function openTool(page: Page, id: string) {
  if ((await page.locator(`[data-testid=tool-sheet][data-tool="${id}"]`).count()) > 0) return;
  await page.getByTestId(`tool-${id}`).click();
  await expect(page.locator(`[data-testid=tool-sheet][data-tool="${id}"]`)).toBeVisible();
}

/**
 * Escape until nothing is selected, as a person would press it, and assert the exact count:
 * one for a focused text field in a sheet (throws the typing away), one for an open sheet (it
 * closes and focus goes to the clip) or for focus in the clip bar (back to the clip), and one to
 * deselect. Every press must do something: nothing is deselected before the last one.
 */
export async function deselectAll(page: Page) {
  const state = await page.evaluate(() => {
    const a = document.activeElement;
    const inSheet = Boolean(a?.closest('[data-testid=tool-sheet]'));
    return {
      text: inSheet && (a instanceof HTMLTextAreaElement || (a instanceof HTMLInputElement && a.type === 'text')),
      sheet: Boolean(document.querySelector('[data-testid=tool-sheet]')),
      bar: Boolean(a?.closest('[data-testid=clip-bar]')),
    };
  });
  const nothing = async () => ((await page.getByTestId('clip-identity').textContent()) ?? '').includes('Nothing selected');
  const presses = (state.text ? 1 : 0) + (state.sheet || state.bar ? 1 : 0) + ((await nothing()) ? 0 : 1);
  for (let i = 0; i < presses; i += 1) {
    expect(await nothing(), `deselected early, before Escape ${i + 1} of ${presses}`).toBe(false);
    await page.keyboard.press('Escape');
    if (i < presses - 1) await page.waitForTimeout(50); // (focus moves on the next frame)
  }
  await expect(page.getByTestId('clip-identity')).toContainText('Nothing selected');
  await expect(page.getByTestId('tool-sheet')).toHaveCount(0);
}

/**
 * Deselect (so the clip bar shows Add), then a caption typed by hand (the preview's menu: Add caption
 * at the playhead, the clip bar's button is Auto captions) or Add > Text; the new
 * clip's Edit text sheet opens.
 */
export async function addTextClip(page: Page, kind: 'caption' | 'title') {
  await deselectAll(page);
  if (kind === 'caption') {
    await page.getByTestId('preview').focus();
    await page.keyboard.press('Shift+F10');
    await page.getByTestId('preview-menu-caption').click();
  } else await page.getByTestId('add-title').click();
  await openTool(page, 'editText');
}

/** C at the playhead, type, Enter: an inline point comment. */
export async function commentHere(page: Page, text: string) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('c');
  await page.getByTestId('composer-input').fill(text);
  await page.getByTestId('composer-input').press('Enter');
  await expect(page.getByTestId('comment-composer')).toHaveCount(0);
}

/** Open Settings (its titlebar button) at a section of its left list. */
export async function openSettingsAt(page: Page, section: 'general' | 'projects' | 'captions' | 'machines' | 'agents' | 'presets' | 'privacy' | 'licenses') {
  await page.getByTestId('open-settings').click();
  await page.getByTestId(`settings-nav-${section}`).click();
  await expect(page.getByTestId(`settings-nav-${section}`)).toHaveAttribute('aria-selected', 'true');
}

/** Settings > General > Theme, then close Settings. */
export async function setTheme(page: Page, theme: 'dark' | 'light' | 'system') {
  await openSettingsAt(page, 'general');
  await page.getByTestId(`theme-${theme}`).click();
  await page.getByTestId('settings-close').click();
  await expect(page.getByTestId('settings-dialog')).toHaveCount(0);
}

/** Resize the editor window and wait for the page to follow. */
export async function setSize(app: ElectronApplication, page: Page, w: number, h: number) {
  // (On a busy computer the window can become visible a moment after its page is there.)
  await expect
    .poll(() =>
      app.evaluate(
        ({ BrowserWindow }, size) => {
          const win = BrowserWindow.getAllWindows().find((x) => x.isVisible());
          win?.setSize(size[0], size[1]);
          return Boolean(win);
        },
        [w, h],
      ),
    )
    .toBe(true);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(w);
}

export const USER: Author = { kind: 'user', name: 'You' };
export type Run = (body: Parameters<Editor['apply']>[0]) => void;

/**
 * The project most specs start from, saved in tests/e2e/tmp/<name>: talk.mp4 (the 8 s test video,
 * with sound) as two touching clips on V1 (c1 0-90, c2 90-240) and its sound on A1 (a1 0-240), at
 * 1280×720, 30 fps. `build` adds to it; returns the project file and its folder.
 */
export async function makeTalkProject(name: string, build?: (run: Run, ed: Editor, dir: string) => void): Promise<{ path: string; dir: string; clips: number }> {
  const dir = join(tmpDir, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(fixture, video);
  const ed = new Editor();
  const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
  const run: Run = (body) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: track('video'), mediaId: 'm1', start: 0, in: 0, out: 90 } });
  run({ type: 'addClip', clip: { id: 'c2', trackId: track('video'), mediaId: 'm1', start: 90, in: 90, out: 240 } });
  run({ type: 'addClip', clip: { id: 'a1', trackId: track('audio'), mediaId: 'm1', start: 0, in: 0, out: 240 } });
  build?.(run, ed, dir);
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return { path, dir, clips: ed.doc.clips.length };
}

/** Launch, size the window, open a saved project through the menu (trusting its folder) and wait for its clips. */
export async function openSaved(name: string, path: string, clips: number, opts: { size?: [number, number]; chat?: 'open' | 'closed'; env?: Record<string, string>; keepData?: boolean; args?: string[] } = {}) {
  const launched = await launch(name, 'e2e', { chat: opts.chat ?? 'closed', env: opts.env, keepData: opts.keepData, args: opts.args });
  await setSize(launched.app, launched.page, ...(opts.size ?? [1440, 900]));
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(clips);
  await dismissToasts(launched.page);
  return launched;
}

/**
 * Open another saved project in an app that is already running (merged tests: one launch, several
 * checks, each on a fresh project). Closes sheets and clears a marked range first, as Escape does.
 */
export async function openInto(l: Launched, path: string, clips: number) {
  for (let i = 0; i < 3; i += 1) await l.page.keyboard.press('Escape');
  await dismissToasts(l.page);
  await stubDialogs(l.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(l.page);
  // Wait for the switch itself (its toast): the project open before may have as many clips, and the
  // switch (which resets the selection) can land after the clip count already matches.
  await expect(l.page.getByTestId('toast').filter({ hasText: /^Opened / })).toBeVisible({ timeout: 30_000 });
  // (Counted in the project: a zoomed-in timeline draws only the clips in view.)
  await expect.poll(async () => (await doc(l.page)).clips.length).toBe(clips);
  await dismissToasts(l.page);
  return l;
}

/** Seek the preview to a frame (through the test hook) and wait until it is there. */
export async function seekTo(page: Page, f: number) {
  await page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
  await expect.poll(() => frame(page)).toBe(f);
}

/** A picture as small RGB bytes: a PNG screenshot (a file or its bytes), or frame `n` of a video file. */
export function smallRgb(src: string | Buffer, n?: number, size = '160:90'): Buffer {
  const vf = [...(n === undefined ? [] : [`select=eq(n\\,${n})`]), `scale=${size}:flags=area`, 'format=rgb24'].join(',');
  // (PNG bytes go through a file: ffmpeg reading a picture from its standard input sometimes never finished.)
  let file = src as string;
  if (typeof src !== 'string') {
    mkdirSync(tmpDir, { recursive: true });
    file = join(tmpDir, `shot-${process.pid}-${(shotNo += 1)}.png`);
    writeFileSync(file, src);
  }
  const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', '-'], { timeout: 60_000, maxBuffer: 1 << 24 });
  if (typeof src !== 'string') rmSync(file, { force: true });
  if (r.status !== 0) throw new Error(`ffmpeg could not read ${typeof src === 'string' ? src : 'the screenshot'}: ${String(r.stderr) || r.error?.message || r.signal}`);
  return r.stdout as Buffer;
}
let shotNo = 0;

/** The mean difference between two pictures of the same size, of 255. */
export function meanDiff(a: Buffer, b: Buffer): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

/** The largest difference between two 160x90 pictures over 10x10-pixel blocks (a whole-picture mean hides a wrong colour patch). */
export function worstBlock(x: Buffer, y: Buffer): number {
  let worst = 0;
  for (let by = 0; by < 9; by += 1) {
    for (let bx = 0; bx < 16; bx += 1) {
      let sum = 0;
      for (let yy = by * 10; yy < by * 10 + 10; yy += 1) for (let xx = bx * 10; xx < bx * 10 + 10; xx += 1) for (let k = 0; k < 3; k += 1) sum += Math.abs(x[(yy * 160 + xx) * 3 + k] - y[(yy * 160 + xx) * 3 + k]);
      worst = Math.max(worst, sum / 300);
    }
  }
  return worst;
}

/** What the preview shows right now, as small RGB bytes (a screenshot of the stage, after a moment for the frame to be drawn). */
export async function previewRgb(page: Page, size = '160:90', settleMs = 500): Promise<Buffer> {
  await page.waitForTimeout(settleMs);
  return smallRgb(await page.getByTestId('preview-stage').screenshot(), undefined, size);
}

/**
 * Wait until every HDR file's exact SDR preview copy is made and the preview plays the copies:
 * colour checks compare the copy, not the quick look shown until then. With no HDR
 * footage it returns at once.
 */
export async function waitForSdrCopies(page: Page, timeout = 120_000) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const s = (window as unknown as { __cutroom: { sdr: { asked: boolean; states: { status: string }[]; summary: { checking: number } } } }).__cutroom.sdr;
          if (!s.asked) return 'not answered yet';
          if (s.summary.checking > 0) return `checking ${s.summary.checking}`;
          if (s.states.some((x) => x.status === 'waiting' || x.status === 'preparing')) return `making: ${s.states.map((x) => x.status).join(' ')}`;
          // The clips near the playhead play their copies: no loading state is left (unless a copy failed).
          const loading = document.querySelectorAll('[data-testid=preview-stage] [data-role=hdr-wait]').length;
          return loading > 0 && !s.states.some((x) => x.status === 'failed') ? 'loading' : 'done';
        }),
      { timeout },
    )
    .toBe('done');
}

let sameNo = 0;
/**
 * The same-path check: how an exported file looks in Cutroom's own
 * preview. The export is opened as a project of its own (one clip, the export's size and frame rate)
 * in the running app, and the preview is captured at `frames`. Compared with captures of the timeline
 * that was exported, both pictures went through the same renderer, the same window and the same
 * display, so a difference comes from the export alone, whatever the screen's colours or brightness.
 * The app is left on the export's project.
 */
export async function exportAsPreviewed(l: Launched, file: string, frames: readonly number[], size = '160:90'): Promise<Map<number, Buffer>> {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,r_frame_rate,nb_read_frames,color_transfer', '-of', 'json', file], { timeout: 60_000 });
  if (probe.status !== 0) throw new Error(String(probe.stderr));
  const s = (JSON.parse(String(probe.stdout)) as { streams: { width: number; height: number; r_frame_rate: string; nb_read_frames: string; color_transfer?: string }[] }).streams[0];
  const [num, den] = s.r_frame_rate.split('/').map(Number);
  const fps = Number((num / (den || 1)).toFixed(3));
  const count = Number(s.nb_read_frames);
  const dir = join(tmpDir, `same-path-${(sameNo += 1)}`);
  mkdirSync(join(dir, 'media'), { recursive: true });
  const media = join(dir, 'media', 'export.mp4');
  copyFileSync(file, media);
  const ed = new Editor();
  const run: Run = (body) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: s.width, height: s.height, fps } });
  const hdr = s.color_transfer === 'arib-std-b67' || s.color_transfer === 'smpte2084';
  run({ type: 'addMedia', media: { id: 'x', path: media, name: 'export.mp4', kind: 'video', probe: { durationSec: count / fps, hasVideo: true, hasAudio: false, width: s.width, height: s.height, fps, ...(hdr ? { hdr: true } : {}) }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'x1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'x', start: 0, in: 0, out: count } });
  const path = join(dir, 'export.cutroom.json');
  await writeProject(path, ed.toFile());
  await openInto(l, path, 1);
  // An HDR export is HDR footage too: its picture is compared once its exact SDR copy plays.
  await waitForSdrCopies(l.page);
  const out = new Map<number, Buffer>();
  for (const f of frames) {
    await seekTo(l.page, f);
    await waitForVideo(l.page);
    out.set(f, await previewRgb(l.page, size));
  }
  return out;
}
