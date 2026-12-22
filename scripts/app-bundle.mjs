// A local Cutroom.app for running this checkout on macOS, so the menu bar, Dock
// and About panel say "Cutroom" instead of "Electron". macOS reads the app name
// from the bundle (CFBundleName), which no code inside the app can change.
//
// It is a copy-on-write clone of Electron's own Electron.app (no extra disk space
// on APFS) with the name changed in Info.plist, Cutroom's icon (resources/icons/cutroom.icns,
// made by scripts/make-icons.mjs) for the Dock and Finder, and an ad-hoc signature (needed on
// Apple silicon after the edit). It is rebuilt when the Electron version or the icon changes.
// Other systems: the plain Electron binary is used (they take the name from the app).
//
//   node scripts/app-bundle.mjs     build it if needed and print the executable path
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'Cutroom';
/** Its own bundle id, so macOS keeps Cutroom's name, permissions and preferences apart from other Electron apps. */
const BUNDLE_ID = 'dev.cutroom.app';
const BUNDLE_FORMAT = 3;
/** Cutroom's macOS icon (the master mark on Apple's icon grid). */
const ICON = join(root, 'resources', 'icons', 'cutroom.icns');

/** True when the path is a symbolic link (we never write through one). */
function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr?.toString().trim()}`);
}

/** Path of the executable to start Cutroom with, building the renamed bundle first when needed. */
export function cutroomExecutable() {
  const electron = createRequire(join(root, 'package.json'))('electron');
  if (process.platform !== 'darwin') return electron;
  const source = join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
  const dir = join(root, '.app-bundle');
  const app = join(dir, `${NAME}.app`);
  const exe = join(app, 'Contents', 'MacOS', 'Electron');
  const stampFile = join(dir, 'stamp.txt');
  // A linked folder or app could point anywhere; refuse it rather than copy, sign or delete through it.
  if (isLink(dir) || isLink(app) || isLink(stampFile)) {
    console.warn(`Cutroom: ${dir} (or something in it) is a symbolic link, so it is not used; the menu bar will say Electron.`);
    return electron;
  }
  const icon = existsSync(ICON) ? createHash('sha256').update(readFileSync(ICON)).digest('hex').slice(0, 16) : 'none';
  const want = `${readFileSync(join(root, 'node_modules', 'electron', 'dist', 'version'), 'utf8').trim()}/${BUNDLE_FORMAT}/${icon}`;
  if (existsSync(exe) && existsSync(stampFile) && readFileSync(stampFile, 'utf8') === want) return exe;
  try {
    rmSync(app, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      run('cp', ['-cR', source, app]); // clone on APFS
    } catch {
      run('cp', ['-R', source, app]);
    }
    const plist = join(app, 'Contents', 'Info.plist');
    run('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleName ${NAME}`, plist]);
    run('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleDisplayName ${NAME}`, plist]);
    run('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleIdentifier ${BUNDLE_ID}`, plist]);
    if (existsSync(ICON)) {
      copyFileSync(ICON, join(app, 'Contents', 'Resources', 'cutroom.icns'));
      run('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleIconFile cutroom.icns', plist]);
    }
    run('codesign', ['--force', '--deep', '--sign', '-', app]);
    // A new date on the bundle makes Finder and the Dock read its icon again.
    const now = new Date();
    utimesSync(app, now, now);
    writeFileSync(stampFile, want);
    return exe;
  } catch (err) {
    console.warn(`Cutroom: could not make ${NAME}.app (${err.message}); the menu bar will say Electron.`);
    return electron;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(cutroomExecutable());
