// The notes of a Cutroom release draft (release.yml): how to install on each system
// (docs/INSTALL.md), what is in the release (that version's section of CHANGELOG.md), and where the
// licences and the source of the GPL parts are (build/tools.json names the tools release). A
// maintainer edits the draft before publishing it.
//
// The script fails when CHANGELOG.md has no section for the version, so a release cannot be
// drafted without notes.
//
//   node scripts/release-notes.mjs <version> [previous tag] > notes.md
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [version, previous] = process.argv.slice(2);
if (!version) {
  console.error('usage: release-notes.mjs <version> [previous tag]');
  process.exit(1);
}

const REPO_URL = 'https://github.com/GOATsann/cutroom';

/**
 * The body of the version's section in CHANGELOG.md (Keep a Changelog: `## [0.1.0] - 2027-01-10`),
 * up to the next `## ` heading, without the link definitions at the end of the file. Null when
 * the file or the section is missing.
 */
function changelogSection(v) {
  const p = join(root, 'CHANGELOG.md');
  if (!existsSync(p)) return null;
  const lines = readFileSync(p, 'utf8').split('\n');
  const isHeading = (line) => line.startsWith('## ');
  const start = lines.findIndex((line) => isHeading(line) && (line.slice(3).trim().startsWith(`[${v}]`) || line.slice(3).trim().split(/\s+/)[0] === v));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(isHeading);
  const body = (end < 0 ? rest : rest.slice(0, end))
    .filter((line) => !/^\[[^\]]+\]:\s+\S+/.test(line))
    .join('\n')
    .trim();
  return body || null;
}

/** A section of docs/INSTALL.md by its heading (the text up to the next heading of that level). */
function installSection(heading) {
  const p = join(root, 'docs', 'INSTALL.md');
  if (!existsSync(p)) return '';
  const text = readFileSync(p, 'utf8');
  const start = text.indexOf(`## ${heading}`);
  if (start < 0) return '';
  const rest = text.slice(start + 3 + heading.length);
  const end = rest.search(/\n## /);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

/** The tools release that holds the macOS tools and their sources (build/tools.json). */
function toolsRelease() {
  const p = join(root, 'build', 'tools.json');
  if (!existsSync(p)) return null;
  try {
    const { repo, tag } = JSON.parse(readFileSync(p, 'utf8'));
    if (typeof repo !== 'string' || typeof tag !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[\w.-]+$/.test(tag)) return null;
    return { repo, tag };
  } catch {
    return null;
  }
}

const changes = changelogSection(version);
if (!changes) {
  console.error(`release-notes.mjs: CHANGELOG.md has no section for ${version}. Add a "## [${version}] - <date>" section with the changes, then run this again.`);
  process.exit(1);
}

const tools = toolsRelease();
if (!tools) {
  console.error('release-notes.mjs: build/tools.json is missing or has no valid "repo" and "tag". The notes need them to say where the source of the macOS ffmpeg is.');
  process.exit(1);
}
const sourcesUrl = `https://github.com/${tools.repo}/releases/download/${tools.tag}/sources-mac-tools.tar.gz`;
const toolsUrl = `https://github.com/${tools.repo}/releases/tag/${tools.tag}`;

const out = [
  `Cutroom ${version}: an open-source desktop video editor you share with an AI agent.`,
  '',
  '> Draft made by the release workflow. Edit it before you publish.',
  '',
  '## Install',
  '',
  '### macOS (Apple silicon: `arm64`; Intel: `x64`)',
  '',
  installSection('macOS'),
  '',
  '### Linux (Ubuntu 22.04 and later; `.deb` or AppImage)',
  '',
  installSection('Linux'),
  '',
  '### Windows (not tested yet)',
  '',
  installSection('Windows'),
  '',
  '## What is in this release',
  '',
  changes,
  '',
  `Every version is listed in [CHANGELOG.md](${REPO_URL}/blob/v${version}/CHANGELOG.md).${previous ? ` All changes since the last release: [${previous}...v${version}](${REPO_URL}/compare/${previous}...v${version}).` : ''}`,
  '',
  '## Licences and source',
  '',
  `Cutroom's own code is under the Apache License 2.0. The source of this version is the \`v${version}\` tag of this repository.`,
  '',
  `- **ffmpeg in the macOS app.** The macOS app contains ffmpeg and ffprobe built with x264 and x265, under the GNU GPL, version 3 or later. The source they were built from is [sources-mac-tools.tar.gz](${sourcesUrl}), a file of the [\`${tools.tag}\` tools release](${toolsUrl}). The build script, which also makes one small change to ffmpeg's source, is \`scripts/build-ffmpeg-mac.sh\` in this repository. The licence texts are in \`Cutroom.app/Contents/Resources/ffmpeg/licenses\`.`,
  '- **ffmpeg on Linux and Windows.** These packages contain no ffmpeg. Cutroom downloads a pinned GPL build from the FFmpeg-Builds project at first start. `LICENSES/native-tools.md` names the build and where its sources are.',
  '- **Remotion.** Animation clips use Remotion, which is source-available under its own licence and is not covered by the Apache License. If you use Cutroom at work or in an organization, check Remotion\'s terms: https://www.remotion.dev/docs/license',
  `- **Everything else.** The third-party tools, models and assets are listed in [LICENSES/](${REPO_URL}/tree/v${version}/LICENSES) and [NOTICE](${REPO_URL}/blob/v${version}/NOTICE), which also ship inside the app.`,
  '',
  '## Known limits',
  '',
  `See the [Limits section of the README](${REPO_URL}/blob/v${version}/README.md#limits).`,
  '',
];
process.stdout.write(out.join('\n'));
