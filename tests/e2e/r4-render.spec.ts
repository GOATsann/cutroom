import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { animationMedia, type AnimationRecipe, type Author } from '../../src/core';
import { doc, expect, makeTalkProject, openSaved, prompts, stubDialogs, test, tmpDir } from './helpers';

/**
 * Render machines, end to end against the machine "localhost" over
 * SSH: the person's own ssh must log in to localhost with a key (BatchMode) for these to run; they are
 * skipped otherwise. Written for a Linux machine with `ssh localhost` set up; the first run
 * downloads the worker's tools into ~/.cutroom-worker (about 1.3 GB, shared with later runs).
 *
 *   - Add machine: Cutroom's own question first (said no: nothing added; yes: added), then Test by
 *     itself (installs the worker, finds the GPU paths), and the GPU offer;
 *   - Animations: Loopback first, then This computer; an animation renders there ("on Loopback" in
 *     Tasks) and lands in place;
 *   - offline: a machine that can't be reached makes the job wait ("... is offline, waiting"); adding
 *     This computer to the list starts it by itself;
 *   - Cancel in Tasks stops the remote job and leaves no job folder behind.
 */

// Only the key login is checked here: the host key is left untrusted (and known_hosts untouched), as
// trusting it after the person's yes is the app's own job (the consent question shows its fingerprint).
const sshOk = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', 'localhost', 'true'], { timeout: 20_000 }).status === 0;
test.skip(!sshOk, 'ssh localhost (with a key, no password) is not set up on this computer');
test.describe.configure({ timeout: 30 * 60_000 });

const GL_ARGS = process.platform === 'linux' ? ['--enable-unsafe-swiftshader'] : [];
const CODE = `import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
export default function Title({ title }: { title: string }) {
  const f = useCurrentFrame();
  return <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}><div style={{ opacity: interpolate(f, [0, 10], [0, 1], { extrapolateRight: 'clamp' }), fontSize: 64, color: 'white', background: '#e2582e', padding: 16 }}>{title}</div></AbsoluteFill>;
}`;

/** Settings, its Render machines section in the left list. */
async function openMachines(page: Page) {
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page.getByTestId('settings-dialog')).toBeVisible();
  await page.getByTestId('settings-nav-machines').click();
  await expect(page.getByTestId('settings-section-title')).toHaveText('Render machines');
  const section = page.getByTestId('machines-section');
  await expect(section).toBeVisible();
  return section;
}

async function closeSettings(page: Page) {
  await page.getByTestId('settings-close').click();
  await expect(page.getByTestId('settings-dialog')).toHaveCount(0);
}

/**
 * The "run before each job" for the machines these tests add, from CUTROOM_E2E_PRERUN (empty when
 * unset): the run's own setting, never a default in the app. On a machine whose GPU is shared, set it
 * to your own lock command that wraps the job, for example `/usr/local/bin/my-gpu-lock --`.
 */
const PRE_RUN = process.env.CUTROOM_E2E_PRERUN ?? '';

async function addMachine(page: Page, name: string, host: string, port = 22) {
  const section = await openMachines(page);
  await section.getByTestId('machine-add').click();
  await section.getByTestId('machine-name').fill(name);
  await section.getByTestId('machine-host').fill(host);
  await section.getByTestId('machine-port').fill(String(port));
  if (PRE_RUN) await section.getByTestId('machine-preRun').fill(PRE_RUN);
  await section.getByTestId('machine-add-confirm').click();
  return section;
}

const CLAUDE: Author = { kind: 'agent', name: 'Claude', session: 'chat' };

/** A project with an animation placeholder (as make_animation leaves it) on V2. */
function projectWithPlaceholder(name: string) {
  const recipe: AnimationRecipe = { id: 'anim_r4', title: 'Remote title', code: CODE, width: 640, height: 360, fps: 30, frames: 30, transparent: true, props: { title: 'Render machines' }, assets: [], by: CLAUDE };
  return makeTalkProject(name, (run, ed, dir) => {
    ed.apply({ type: 'addMedia', media: animationMedia(recipe, 'ph1', join(dir, 'media', 'animations', 'p.webm'), true) }, { author: CLAUDE, baseVersion: ed.version, viaImport: true });
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'an', trackId: 'v2', mediaId: 'ph1', start: 0, in: 0, out: 30 } });
  });
}

/** Render the placeholder from the clip bar (Render, or Render on a machine). */
async function render(page: Page, on?: string) {
  await page.locator('[data-testid=clip][data-clip-id=an]').click();
  if (on) await page.getByTestId('tool-renderOn').selectOption({ label: on });
  else await page.getByTestId('tool-renderAnimation').click();
}

const animTask = (page: Page) => page.locator('[data-testid=task-row][data-kind=animation]').first();
const placeholderGone = async (page: Page) => !(await doc(page)).media.some((m) => (m as { animation?: { placeholder?: boolean } }).animation?.placeholder);
const remoteJobs = () => spawnSync('ssh', ['-o', 'BatchMode=yes', 'localhost', 'find .cutroom-worker -mindepth 3 -maxdepth 3 -path "*/jobs/*" 2>/dev/null | wc -l'], { encoding: 'utf8', timeout: 30_000 }).stdout.trim();

test('add localhost: the consent question first (no adds nothing), Test installs the worker, Animations go there first', async () => {
  const { path, clips } = await projectWithPlaceholder('r4-add');
  const l = await openSaved('r4-add', path, clips, { args: GL_ARGS });
  const { app, page } = l;

  // No: nothing is added, and it says so.
  await stubDialogs(app, { trustAnswer: 1 });
  let section = await addMachine(page, 'Loopback', 'localhost');
  await expect(section.getByTestId('machine-form-error')).toContainText('not added');
  expect((await prompts(app)).at(-1)).toBe('Send footage to Loopback (localhost) for renders?');
  await expect(section.getByTestId('machine-row')).toHaveCount(0);
  await section.getByTestId('machine-add-cancel').click();
  await closeSettings(page);

  // Yes: added, online; Test installs the worker (the first time on a machine it downloads the tools).
  await stubDialogs(app, { trustAnswer: 0 });
  section = await addMachine(page, 'Loopback', 'localhost');
  const row = section.getByTestId('machine-row');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-state', 'online');
  // Test runs by itself after the add (it installs the worker and finds the GPU).
  await expect(row.getByTestId('machine-test-status')).toHaveText('Ready', { timeout: 25 * 60_000 });
  await expect(row.getByTestId('machine-caps')).toBeVisible();
  // A machine with a GPU: the one-click offer to put it first (declined here: the lists are set by hand below).
  if (await section.getByTestId('machine-offer').count()) await section.getByTestId('machine-offer-no').click();
  await expect(row.getByTestId('machine-state')).toContainText('online');

  // Animations: Loopback first, then This computer (take This computer out, add Loopback, add it back).
  const order = section.getByTestId('machine-order-animation');
  await order.getByTestId('machine-add-to-animation').selectOption({ label: 'Loopback' });
  await expect(order.getByTestId('machine-chip')).toHaveCount(2);
  await order.locator('[data-testid=machine-chip][data-machine=local] .chip-x').click();
  await expect(order.getByTestId('machine-chip')).toHaveCount(1);
  await order.getByTestId('machine-add-to-animation').selectOption({ label: 'This computer' });
  await expect(order.getByTestId('machine-chip').first()).toContainText('Loopback');
  await expect(order.getByTestId('machine-chip').nth(1)).toContainText('This computer');
  await closeSettings(page);

  // A render goes to Loopback: Tasks says where, and the animation lands in place.
  await render(page);
  await page.getByTestId('rail-tasks').click();
  await expect(animTask(page).getByTestId('task-machine')).toHaveText('on Loopback', { timeout: 120_000 });
  await expect.poll(() => placeholderGone(page), { timeout: 10 * 60_000 }).toBe(true);
  expect(remoteJobs()).toBe('0');
});

test('an offline machine: the job waits and says so; adding This computer starts it by itself', async () => {
  const { path, clips } = await projectWithPlaceholder('r4-offline');
  // A machine the person approved before, now unreachable (nothing listens on port 1).
  const userData = join(tmpDir, 'user-data-r4-offline');
  mkdirSync(join(userData, 'render-machines'), { recursive: true });
  const gone = { id: 'mgone000001', name: 'Gone', host: 'localhost', user: '', port: 1, preRun: '', approvedAt: Date.now(), addedBy: 'You' };
  const settings = { machines: [gone], order: { animation: [gone.id], cutout: ['local'], export: ['local'], captions: ['local'] }, skipBusy: false, localPreRun: '' };
  const write = () => writeFileSync(join(userData, 'render-machines', 'render-machines.json'), JSON.stringify(settings));
  write();
  const l = await openSaved('r4-offline', path, clips, { args: GL_ARGS, keepData: true });
  const { page } = l;
  await render(page);
  await page.getByTestId('rail-tasks').click();
  await expect(animTask(page)).toHaveAttribute('data-state', 'waiting', { timeout: 60_000 });
  await expect(animTask(page)).toContainText('Gone is offline, waiting', { timeout: 60_000 });
  // The waiting row links to Settings > Render machines: it opens there, with the machines row in view
  // and its first control (Gone's Test) focused, and says what waits.
  await animTask(page).getByTestId('task-open-machines').click();
  await expect(page.getByTestId('settings-dialog')).toBeVisible();
  await expect(page.getByTestId('settings-nav-machines')).toHaveAttribute('aria-selected', 'true');
  const section = page.getByTestId('machines-section');
  await expect(page.locator('#set-row-machines')).toBeInViewport();
  await expect(section.locator('[data-testid=machine-row][data-machine=mgone000001] [data-testid=machine-test]')).toBeFocused();
  await expect(section.getByTestId('machines-waiting')).toContainText('Gone is offline, waiting');
  await section.getByTestId('machine-add-to-animation').selectOption({ label: 'This computer' });
  await closeSettings(page);
  // It starts by itself on this computer and lands.
  await expect.poll(() => placeholderGone(page), { timeout: 5 * 60_000 }).toBe(true);
});

test('Render on Loopback pins the render there; Cancel in Tasks stops it and leaves no job folder on the machine', async () => {
  const { path, clips } = await projectWithPlaceholder('r4-cancel');
  const l = await openSaved('r4-cancel', path, clips, { args: GL_ARGS });
  const { app, page } = l;
  await stubDialogs(app, { trustAnswer: 0 });
  const section = await addMachine(page, 'Loopback', 'localhost');
  await expect(section.getByTestId('machine-row')).toHaveCount(1);
  // (Test runs by itself; it may ask about Chrome's sandbox: the stub says yes.)
  await expect(section.getByTestId('machine-test-status')).toHaveText('Ready', { timeout: 25 * 60_000 });
  await closeSettings(page);
  // The clip's Render on pins it to Loopback (the Animations list still says This computer only).
  await render(page, 'Loopback');
  await page.getByTestId('rail-tasks').click();
  await expect(animTask(page).getByTestId('task-machine')).toHaveText('on Loopback', { timeout: 10 * 60_000 });
  await animTask(page).getByTestId('task-cancel').click();
  await expect(page.locator('[data-testid=task-row][data-kind=animation]')).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => remoteJobs(), { timeout: 30_000 }).toBe('0');
});
