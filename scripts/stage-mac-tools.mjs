// Put the macOS native tools a release ships where electron-builder takes them from
// (build/tools/mac-<arch>/{ffmpeg,whisper,sdrcopy}; electron-builder.config.cjs copies them into
// Cutroom.app/Contents/Resources). docs/RELEASE.md explains the whole flow.
//
//   node scripts/stage-mac-tools.mjs --arch arm64 --from <folder>
//       Release: <folder> holds the build-tools workflow's assets (gh release download). Each one
//       must be named in build/tools.json with its SHA-256, or nothing is staged. Then each tool is
//       checked: it links only system libraries and it starts.
//   node scripts/stage-mac-tools.mjs --arch arm64 --local [--sdrcopy <folder>]
//       Development only (a local packaging test): this Mac's own builds (~/.cutroom/ffmpeg, the
//       whisper-cli Cutroom built in its data folder, and the helper from --sdrcopy, made by
//       scripts/build-sdrcopy-mac.sh). The ffmpeg there links Homebrew: never ship it.
//   --sign <identity>
//       Sign every tool (hardened runtime and a secure timestamp; "-" signs ad hoc) before the hash
//       of whisper-cli is written. electron-builder does not sign them again (signIgnore), so the
//       hash Cutroom checks is the hash of the file as shipped.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const arch = opt('--arch');
const from = opt('--from');
const local = args.includes('--local');
const sign = opt('--sign');
const fail = (msg) => {
  console.error(`stage-mac-tools: ${msg}`);
  process.exit(1);
};
if (arch !== 'arm64' && arch !== 'x64') fail('--arch arm64 or --arch x64');
if (!from === !local) fail('give --from <folder> or --local');

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const out = join(root, 'build', 'tools', `mac-${arch}`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

/** Unpack a .tar.gz whose entries all stay inside `dest` (no absolute paths, no "..", no links). */
function untar(file, dest) {
  const list = execFileSync('/usr/bin/tar', ['-tvzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const line of list) {
    if (/^[lh]/.test(line)) fail(`${file} holds a link: ${line}`);
    const name = line.split(/\s+/).slice(8).join(' ');
    if (name.startsWith('/') || name.split('/').includes('..')) fail(`${file} holds an unsafe path: ${name}`);
  }
  mkdirSync(dest, { recursive: true });
  execFileSync('/usr/bin/tar', ['-xzf', file, '-C', dest]);
}

if (from) {
  const pins = JSON.parse(readFileSync(join(root, 'build', 'tools.json'), 'utf8'));
  if (!pins.tag) fail('build/tools.json has no tools release pinned yet: run the build-tools workflow and commit its tools.json (docs/RELEASE.md).');
  const wanted = [`ffmpeg-mac-${arch}.tar.gz`, `whisper-mac-${arch}.tar.gz`, 'sdrcopy-mac-universal.tar.gz'];
  for (const name of wanted) {
    const want = pins.files?.[name];
    if (!/^[0-9a-f]{64}$/.test(want ?? '')) fail(`build/tools.json pins no SHA-256 for ${name}`);
    const file = join(from, name);
    if (!existsSync(file) || !lstatSync(file).isFile()) fail(`${name} is not in ${from}`);
    const have = sha256(file);
    if (have !== want) fail(`${name} does not match its pinned SHA-256 (${have}, pinned ${want})`);
    untar(file, out);
    console.log(`${name}: SHA-256 matches the pin`);
  }
} else {
  if (process.platform !== 'darwin') fail('--local works on a Mac only');
  const ffmpeg = join(homedir(), '.cutroom', 'ffmpeg', 'mac-9.1-placebo7.387-1');
  const whisper = join(homedir(), 'Library', 'Application Support', 'cutroom', 'stt', 'bin', 'b5907', 'whisper-cli');
  const sdr = opt('--sdrcopy');
  if (!existsSync(join(ffmpeg, 'ffmpeg'))) fail(`no local ffmpeg build in ${ffmpeg} (scripts/build-ffmpeg-mac.sh)`);
  if (!existsSync(whisper)) fail(`no local whisper-cli at ${whisper} (open Cutroom once to build it)`);
  if (!sdr || !existsSync(join(sdr, 'cutroom-sdrcopy'))) fail('--sdrcopy <folder made by scripts/build-sdrcopy-mac.sh>');
  mkdirSync(join(out, 'ffmpeg'));
  for (const f of ['ffmpeg', 'ffprobe', 'libMoltenVK.dylib', 'build.json']) cpSync(join(ffmpeg, f), join(out, 'ffmpeg', f));
  mkdirSync(join(out, 'whisper'));
  cpSync(whisper, join(out, 'whisper', 'whisper-cli'));
  writeFileSync(join(out, 'whisper', 'whisper.json'), JSON.stringify({ build: 'b5907', sha256: sha256(join(out, 'whisper', 'whisper-cli')), local: true }) + '\n');
  cpSync(sdr, join(out, 'sdrcopy'), { recursive: true });
  console.warn('stage-mac-tools: LOCAL tools staged (this Mac only; the ffmpeg links Homebrew). Never publish this build.');
}

// What must be there, executable.
const exes = ['ffmpeg/ffmpeg', 'ffmpeg/ffprobe', 'whisper/whisper-cli', 'sdrcopy/cutroom-sdrcopy'];
for (const rel of [...exes, 'ffmpeg/libMoltenVK.dylib', 'whisper/whisper.json', 'sdrcopy/cutroom-sdrcopy.key']) {
  const p = join(out, rel);
  if (!existsSync(p) || !lstatSync(p).isFile()) fail(`missing ${rel}`);
}
for (const rel of exes) execFileSync('/bin/chmod', ['755', join(out, rel)]);

if (sign) {
  for (const rel of ['ffmpeg/libMoltenVK.dylib', ...exes]) {
    const cs = sign === '-' ? ['--force', '--sign', '-'] : ['--force', '--options', 'runtime', '--timestamp', '--sign', sign];
    execFileSync('/usr/bin/codesign', [...cs, join(out, rel)], { stdio: 'inherit' });
  }
  const w = join(out, 'whisper', 'whisper.json');
  const rec = JSON.parse(readFileSync(w, 'utf8'));
  writeFileSync(w, JSON.stringify({ ...rec, sha256: sha256(join(out, 'whisper', 'whisper-cli')), signed: sign === '-' ? 'adhoc' : 'identity' }) + '\n');
  console.log(`signed the tools (${sign === '-' ? 'ad hoc' : 'with the identity given'}); whisper.json has the signed file's hash`);
}

// The checks the app makes before it uses them, made here first (on the build's own architecture).
const native = (process.arch === 'arm64' ? 'arm64' : 'x64') === arch;
for (const rel of exes) {
  const libs = spawnSync('/usr/bin/otool', ['-L', join(out, rel)], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /^\s/.test(l)).map((l) => l.trim().split(' ')[0]).filter(Boolean);
  const bad = libs.filter((l) => !l.startsWith('/usr/lib/') && !l.startsWith('/System/'));
  if (bad.length && !local) fail(`${rel} links ${bad.join(', ')}`);
  if (bad.length) console.warn(`stage-mac-tools: ${rel} links ${bad.join(', ')} (local build: fine on this Mac only)`);
}
if (native) {
  const run = (rel, a) => spawnSync(join(out, rel), a, { encoding: 'utf8', timeout: 30_000 });
  if (run('ffmpeg/ffprobe', ['-version']).status !== 0) fail('ffprobe does not start');
  if (!/--enable-libplacebo/.test(run('ffmpeg/ffmpeg', ['-hide_banner', '-buildconf']).stdout)) fail('ffmpeg has no libplacebo');
  const says = readFileSync(join(root, 'src', 'main', 'appleCopy.ts'), 'utf8').match(/const HELPER_SAYS = '([^']+)'/)?.[1];
  if (run('sdrcopy/cutroom-sdrcopy', ['--version']).stdout.trim() !== says) fail(`cutroom-sdrcopy does not answer "${says}"`);
  const w = run('whisper/whisper-cli', ['--help']);
  if (w.error || (w.status !== 0 && !/usage/i.test(`${w.stdout}${w.stderr}`))) fail('whisper-cli does not start');
  console.log('the tools start on this Mac');
} else console.log(`not run: built for ${arch}, this machine is ${process.arch}`);
console.log(`staged: ${out}`);
for (const d of readdirSync(out)) console.log(`  ${d}/: ${readdirSync(join(out, d)).join(', ')}`);
