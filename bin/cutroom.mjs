#!/usr/bin/env node
// `cutroom` starts the app from this checkout.
//   cutroom          build if the source changed since the last build, then open the app
//   cutroom --dev    open in development mode with live reload
//   cutroom mcp --project <file>
//                    Cutroom's MCP tools over stdio for an agent, with no window (see docs/AGENTS.md)
//   cutroom --help   print the usage (USAGE below) and stop; --version prints the version
// On macOS both run inside a local Cutroom.app (scripts/app-bundle.mjs), so the
// menu bar and Dock say "Cutroom" rather than "Electron".
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cutroomExecutable } from '../scripts/app-bundle.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const npm = isWindows ? 'npm.cmd' : 'npm';
// npm on Windows is a .cmd script, which Node only starts through a shell.
const npmOptions = { cwd: root, shell: isWindows };

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs);
  }
  return newest;
}

/** Newest change to anything the build reads: the source, package.json and the build config. */
function newestInput() {
  let newest = newestMtime(join(root, 'src'));
  for (const name of ['package.json', 'package-lock.json', 'electron.vite.config.ts', 'electron.vite.config.mjs', 'electron.vite.config.js']) {
    const p = join(root, name);
    if (existsSync(p)) newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}

/**
 * Install packages when package-lock.json changed since the last install (a pulled branch that adds
 * a dependency), so the build never fails on a missing package. npm writes
 * node_modules/.package-lock.json on every install.
 */
function installIfStale(quiet) {
  const lock = join(root, 'package-lock.json');
  const installed = join(root, 'node_modules', '.package-lock.json');
  if (!existsSync(lock)) return;
  if (existsSync(installed) && statSync(installed).mtimeMs >= statSync(lock).mtimeMs) return;
  (quiet ? console.error : console.log)('Cutroom: installing packages (package-lock.json changed)...');
  const install = spawnSync(npm, ['install', '--no-audit', '--no-fund'], { ...npmOptions, stdio: quiet ? ['ignore', 2, 2] : 'inherit' });
  if (install.status !== 0) process.exit(install.status ?? 1);
}

/**
 * Build when the source is newer than the last SUCCESSFUL build. The stamp file is written only
 * after a build passes, so a build that fails halfway (main written, page not) is retried next
 * time instead of opening an old page with a new main process.
 */
function buildIfStale(quiet) {
  installIfStale(quiet);
  const stamp = join(root, 'out', '.build-ok');
  const stale = !existsSync(stamp) || !existsSync(join(root, 'out', 'main', 'cli.js')) || newestInput() > statSync(stamp).mtimeMs;
  if (!stale) return;
  (quiet ? console.error : console.log)('Cutroom: building (source changed)...');
  const build = spawnSync(npm, ['run', 'build'], { ...npmOptions, stdio: quiet ? ['ignore', 2, 2] : 'inherit' });
  if (build.status !== 0) process.exit(build.status ?? 1);
  writeFileSync(stamp, new Date().toISOString() + '\n');
}

const USAGE = `Cutroom, a desktop video editor you share with an AI agent. This command runs it from this checkout.

Usage:
  cutroom                        Build if the source changed since the last build, then open the app.
  cutroom --dev                  Open in development mode with live reload.
  cutroom mcp --project <file>   Serve Cutroom's tools to an agent over stdio, with no window.
                                 <file> is a .cutroom project. See docs/AGENTS.md.
  cutroom --help, -h             Print this text.
  cutroom --version, -v          Print the version.

More: README.md in ${root}
`;

// Help and the version are answered before anything is installed, built or opened.
if (process.argv[2] !== 'mcp') {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    console.log(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
    process.exit(0);
  }
  const known = ['--dev'];
  const unknown = args.find((a) => a.startsWith('-') && !known.includes(a));
  if (unknown) {
    process.stderr.write(`cutroom: unknown option ${unknown}\n\n${USAGE}`);
    process.exit(2);
  }
}

if (process.argv[2] === 'mcp') {
  // Headless: plain Node runs the built CLI in this process. Nothing but MCP goes to stdout.
  buildIfStale(true);
  const cli = await import(pathToFileURL(join(root, 'out', 'main', 'cli.js')).href);
  const code = await (cli.runCli ?? cli.default.runCli)(process.argv.slice(2));
  process.exit(code);
}

const exe = cutroomExecutable();
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

if (process.argv.includes('--dev')) {
  // electron-vite starts whatever ELECTRON_EXEC_PATH names.
  const child = spawn(npm, ['run', 'dev'], { ...npmOptions, stdio: 'inherit', env: { ...env, ELECTRON_EXEC_PATH: exe } });
  child.on('exit', (code) => process.exit(code ?? 0));
} else {
  // The built app runs as a normal user would: no dev server, no test data
  // folder, no test window mode and no tool override from the shell.
  for (const name of ['ELECTRON_RENDERER_URL', 'CUTROOM_USER_DATA', 'CUTROOM_TEST_INACTIVE', 'CUTROOM_FFPROBE']) delete env[name];
  buildIfStale(false);
  const child = spawn(exe, [root], { cwd: root, stdio: 'inherit', env });
  child.on('exit', (code) => process.exit(code ?? 0));
}
