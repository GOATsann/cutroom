// Starts a packaged Cutroom the way a new user would and checks that it works (the release workflow,
// after packaging). A build can succeed and still make an app that cannot start: a missing file, a
// signature the system refuses, an entitlement that is too narrow.
//
//   node scripts/check-packaged-app.mjs <the app's program> <its resources folder>
//
// Use it on a computer without your own Cutroom data (a CI runner): a packaged app always uses the
// real data folder. It checks that:
// - the window opens, shows Home and has its bridge to the main process;
// - "New project" opens the editor, and the app is still running a few seconds later;
// - the programs in the app start: the Agent SDK's command and, on macOS, Cutroom's own tools.
// The update check is off, so these starts are never counted as people.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [exe, resources] = process.argv.slice(2);
if (!exe || !resources || !existsSync(exe) || !existsSync(resources)) {
  console.error('Usage: node scripts/check-packaged-app.mjs <the app\'s program> <its resources folder>');
  process.exit(2);
}
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Call `fn` until it gives something, or fail with `what` after `ms`. */
async function until(what, ms, fn) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`${what} (waited ${ms / 1000} s)`);
    await sleep(500);
  }
}

// 1. The programs in the app.
const sdk = join(resources, 'app.asar.unpacked', 'node_modules', '@anthropic-ai');
const claude = readdirSync(sdk)
  .filter((d) => d.startsWith('claude-agent-sdk-'))
  .flatMap((d) => [join(sdk, d, 'claude'), join(sdk, d, 'claude.exe')])
  .filter((f) => existsSync(f));
if (!claude.length) throw new Error('The Agent SDK command is not in the app.');
const programs = claude.map((f) => [f, ['--version']]);
if (process.platform === 'darwin') {
  programs.push([join(resources, 'ffmpeg', 'ffmpeg'), ['-version']], [join(resources, 'ffmpeg', 'ffprobe'), ['-version']], [join(resources, 'whisper', 'whisper-cli'), ['--help']]);
}
for (const [file, args] of programs) {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`${file} ${args.join(' ')} did not run: ${r.error?.message ?? r.signal ?? `exit ${r.status}`} ${String(r.stderr).slice(0, 400)}`);
  console.log(`runs: ${file.slice(resources.length + 1)} (${(r.stdout || r.stderr).trim().split('\n')[0].slice(0, 80)})`);
}

// 2. The app itself.
let output = '';
let ended = null;
const app = spawn(exe, [`--remote-debugging-port=${PORT}`], { env: { ...process.env, CUTROOM_UPDATE_URL: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [app.stdout, app.stderr]) s.on('data', (d) => (output = (output + d).slice(-8000)));
app.on('error', (e) => (ended = e.message));
app.on('exit', (code, signal) => (ended = signal ?? `exit ${code}`));
const alive = () => {
  if (ended !== null) throw new Error(`Cutroom ended by itself: ${ended}`);
};

let socket;
try {
  const page = await until('The window did not open', 90_000, async () => {
    if (ended !== null) return 'ended';
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    return list.find((t) => t.type === 'page' && t.url.startsWith('app://cutroom/'));
  });
  alive();
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    socket.addEventListener('open', ok, { once: true });
    socket.addEventListener('error', () => no(new Error('The window did not answer.')), { once: true });
  });
  let id = 0;
  const evaluate = (expression) =>
    new Promise((ok, no) => {
      const mine = ++id;
      const timer = setTimeout(() => no(new Error('The page did not answer.')), 10_000);
      const on = (e) => {
        const m = JSON.parse(e.data);
        if (m.id !== mine) return;
        clearTimeout(timer);
        socket.removeEventListener('message', on);
        if (m.error || m.result.exceptionDetails) no(new Error(JSON.stringify(m.error ?? m.result.exceptionDetails).slice(0, 400)));
        else ok(m.result.result.value);
      };
      socket.addEventListener('message', on);
      socket.send(JSON.stringify({ id: mine, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
  const shows = (testId) => evaluate(`Boolean(document.querySelector('[data-testid="${testId}"]'))`);
  const click = (testId) => evaluate(`document.querySelector('[data-testid="${testId}"]').click(), true`);

  await until('Home did not show', 60_000, () => shows('home-new'));
  if ((await evaluate('typeof window.cutroom')) !== 'object') throw new Error('The page has no bridge to the main process.');
  console.log('Home shows');
  await click('home-new');
  await until('The new project dialog did not show', 15_000, () => shows('new-project-create'));
  await click('new-project-create');
  await until('The editor did not show', 30_000, () => shows('timeline'));
  await sleep(5000);
  alive();
  if (!(await shows('timeline'))) throw new Error('The editor went away.');
  console.log('A new project opens in the editor');
  console.log('The packaged app works.');
} catch (e) {
  console.error(`FAILED: ${e instanceof Error ? e.message : String(e)}`);
  console.error(`--- the app's last output ---\n${output}`);
  process.exitCode = 1;
} finally {
  socket?.close();
  if (ended === null) {
    app.kill();
    await Promise.race([new Promise((r) => app.once('exit', r)), sleep(8000)]);
    if (ended === null) app.kill('SIGKILL');
  }
}
