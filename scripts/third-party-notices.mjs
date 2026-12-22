// Writes THIRD-PARTY-NOTICES.txt: every npm package a Cutroom release ships (the production
// dependencies in package-lock.json), with its name, version, license and full license text.
//
//   node scripts/third-party-notices.mjs                 writes out/THIRD-PARTY-NOTICES.txt
//   node scripts/third-party-notices.mjs --out <file>    writes somewhere else
//
// electron-builder.config.cjs runs it before every packaging (so `npm run dist` and
// `npm run dist:dir` always ship a fresh one) and copies the file into the app's LICENSES folder.
// The file is generated, never committed: out/ is ignored by git.
//
// A package that ships no license file gets the standard MIT text with its author, when its
// package.json says MIT. Any other package without a license text stops the script, so that a
// release cannot ship a package without its terms.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
const outFile = outArg > 0 && process.argv[outArg + 1] ? resolve(process.argv[outArg + 1]) : join(root, 'out', 'THIRD-PARTY-NOTICES.txt');

const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicen[cs]e|copyright)([.\-_].*)?$/i;
const RULE = '='.repeat(78);

const mitText = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/** "Jane Doe <jane@example.org> (https://example.org)" or { name } -> "Jane Doe". */
function authorName(author) {
  const text = typeof author === 'string' ? author : author && typeof author.name === 'string' ? author.name : '';
  return text.replace(/<[^>]*>/g, '').replace(/\([^)]*\)/g, '').trim();
}

function licenseName(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type).filter(Boolean).join(' OR ');
  return '';
}

function sourceOf(pkg) {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  const link = (repo ?? pkg.homepage ?? '').replace(/^git\+/, '').replace(/^github:/, 'https://github.com/').replace(/^git:\/\//, 'https://').replace(/^(ssh:\/\/)?(git@)?github\.com[:/]/, 'https://github.com/').replace(/\.git$/, '');
  // npm's short form "owner/repository" means GitHub.
  if (/^[\w.-]+\/[\w.-]+$/.test(link)) return `https://github.com/${link}`;
  return link || `https://www.npmjs.com/package/${pkg.name}`;
}

const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
const app = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const entries = [];
const problems = [];
const filledIn = [];

for (const [where, meta] of Object.entries(lock.packages)) {
  // '' is Cutroom itself; dev packages are build tools and are not in a release.
  if (where === '' || meta.dev) continue;
  const dir = join(root, where);
  if (!existsSync(join(dir, 'package.json'))) {
    // Packages for other systems (the Agent SDK's command for each one) are not installed here.
    if (!meta.optional) problems.push(`${where} is in package-lock.json but not installed (run npm ci)`);
    continue;
  }
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const license = licenseName(pkg);
  const files = readdirSync(dir).filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile()).sort();
  let texts = files.map((f) => ({ title: f, text: readFileSync(join(dir, f), 'utf8') }));
  if (texts.length === 0) {
    const holder = authorName(pkg.author);
    if (license === 'MIT' && holder) {
      texts = [{ title: 'The package has no license file. Its package.json says MIT, so this is the standard MIT text with its author', text: mitText(holder) }];
      filledIn.push(`${pkg.name}@${pkg.version}`);
    } else {
      problems.push(`${pkg.name}@${pkg.version} (${license || 'no license field'}) ships no license text; add one to scripts/third-party-notices.mjs`);
      continue;
    }
  }
  entries.push({ name: pkg.name, version: pkg.version, license: license || 'see the text below', source: sourceOf(pkg), texts });
}

if (problems.length) {
  console.error(`third-party notices: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const counts = new Map();
for (const e of entries) counts.set(e.license, (counts.get(e.license) ?? 0) + 1);

const lines = [
  `THIRD-PARTY NOTICES for ${app.productName ?? app.name} ${app.version}`,
  '',
  `${app.productName ?? app.name} is licensed under the Apache License, Version 2.0. It includes the npm packages`,
  'listed below. Each one stays under its own license, which is given here in full.',
  '',
  'Not every package below is open source. The Claude Agent SDK and its command are',
  "Anthropic's proprietary software (LICENSES/claude-agent-sdk.md). Remotion is",
  'source-available under the Remotion License (LICENSES/remotion.md).',
  '',
  'This list covers the npm packages only, as installed on the system that made this',
  'build. The programs, models, fonts and sounds that Cutroom ships or downloads are',
  'described in the other files of the LICENSES folder. The licenses of Electron and',
  'Chromium are in LICENSE.electron.txt and LICENSES.chromium.html next to the app.',
  '',
  `Packages: ${entries.length}`,
  ...[...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l, n]) => `  ${String(n).padStart(4)}  ${l}`),
  '',
];
for (const e of entries) {
  lines.push(RULE, `${e.name} ${e.version}`, `License: ${e.license}`, `Source: ${e.source}`, RULE, '');
  for (const t of e.texts) {
    if (e.texts.length > 1 || !LICENSE_FILE.test(t.title)) lines.push(`[${t.title}]`, '');
    lines.push(t.text.replace(/\r\n/g, '\n').trimEnd(), '');
  }
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, lines.join('\n'));
console.log(`third-party notices: ${entries.length} packages -> ${outFile}`);
if (filledIn.length) console.log(`  standard MIT text used for: ${filledIn.join(', ')}`);
