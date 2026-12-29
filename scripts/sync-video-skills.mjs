#!/usr/bin/env node
// Copies the generic video skills into resources/video-skills, from a checkout of their own
// repository (REPO below, its folder skills/). The copy is fixed: SOURCE.json names the commit.
//   node scripts/sync-video-skills.mjs <path to the checkout> [ref] [--to <folder>]
// `ref` is a commit, tag or branch of that checkout (default HEAD). The files come from git's
// objects at that commit, never from the work tree, so an edit that is not committed is not copied.
// `--to` writes somewhere else than resources/video-skills (the unit test does).
//
// What it does:
// - copies every skill's SKILL.md and references/*.md (the files open_skill can serve; anything
//   else in a skill is named and left out), and the repository's LICENSE and CREDITS;
// - replaces the folder, so a skill that is gone from the repository is gone here;
// - writes SOURCE.json: the repository, the commit and its date;
// - refuses, and changes nothing, when a skill is not valid (the app's own loader checks it), when
//   one has the name of a skill in resources/skills, when a file is a link, or when there is no LICENSE;
// - refuses to replace a folder that is not an earlier copy (it has files, but no SOURCE.json).
// Use a checkout you cloned yourself: git reads the settings in a checkout's own .git folder.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'sucrase';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO = 'https://github.com/GOATsann/video-skills';

const SKILL_FILE = /^skills\/([^/]+)\/(SKILL\.md|references\/[A-Za-z0-9][A-Za-z0-9._-]*\.md)$/;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NOTICE_FILE = /^(LICENSE|CREDITS)(\.md|\.txt)?$/;

class Refused extends Error {}

/** File names come from the other repository: no control characters reach the terminal (line breaks of our own stay). */
const printable = (s) => s.replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '?');

/** The app's loader (src/agent/skills.ts), so a skill is checked here exactly as the app reads it. */
async function appLoader() {
  const source = readFileSync(join(root, 'src', 'agent', 'skills.ts'), 'utf8');
  const { code } = transform(source, { transforms: ['typescript'] });
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

/** Copy the skills of `checkout` at `ref` into `to`. Returns what was copied; throws Refused (nothing changed) otherwise. */
export async function syncVideoSkills({ checkout, ref = 'HEAD', to = join(root, 'resources', 'video-skills'), own = join(root, 'resources', 'skills') }) {
  if (existsSync(to) && readdirSync(to).length && !existsSync(join(to, 'SOURCE.json'))) throw new Refused(`${to} has files that this script did not write (no SOURCE.json), so it is not replaced.`);
  // log.showSignature would run the program that the checkout's own settings name for signatures.
  const git = (args, encoding = 'utf8') => execFileSync('git', ['-C', checkout, '-c', 'log.showSignature=false', ...args], { encoding, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  let commit;
  try {
    commit = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch {
    throw new Refused(`${checkout} is not a git checkout that has the commit "${ref}".`);
  }
  // "<mode> <type> <id>\t<path>", one entry per file, at that commit.
  const entries = (args) =>
    git(['ls-tree', '-z', ...args])
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
        const [mode, type, id] = meta.split(' ');
        return { mode, type, id, path };
      });
  const files = [];
  const skipped = [];
  for (const e of entries(['-r', commit, '--', 'skills/'])) {
    const folder = e.path.split('/')[1];
    if (e.path.split('/').length > 2 && !SKILL_NAME.test(folder)) throw new Refused(`skills/${folder}: a skill's folder is named in lowercase letters, digits and single hyphens.`);
    if (!SKILL_FILE.test(e.path)) skipped.push(e.path);
    else if (e.type !== 'blob' || e.mode === '120000') throw new Refused(`${e.path} is a link or not a file. Skills hold plain files only.`);
    else files.push({ ...e, as: e.path.slice('skills/'.length) });
  }
  if (!files.length) throw new Refused(`The commit ${commit.slice(0, 12)} has no skills (skills/<name>/SKILL.md).`);
  const notices = entries([commit]).filter((e) => e.type === 'blob' && e.mode !== '120000' && NOTICE_FILE.test(e.path));
  if (!notices.some((e) => e.path.startsWith('LICENSE'))) throw new Refused('The repository has no LICENSE file at that commit. Its skills ship with Cutroom, so their license must come along.');

  const staging = `${resolve(to)}.sync-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  try {
    for (const f of [...files, ...notices.map((e) => ({ ...e, as: e.path }))]) {
      mkdirSync(dirname(join(staging, f.as)), { recursive: true });
      writeFileSync(join(staging, f.as), git(['cat-file', 'blob', f.id], 'buffer'));
    }
    const date = git(['show', '-s', '--format=%cI', commit]).trim();
    writeFileSync(join(staging, 'SOURCE.json'), `${JSON.stringify({ repo: REPO, commit, date }, null, 2)}\n`);
    const { loadSkills } = await appLoader();
    const loaded = loadSkills([
      { id: 'cutroom', dir: own },
      { id: 'video-skills', dir: staging },
    ]);
    const problems = loaded.problems.filter((p) => p.startsWith('video-skills/'));
    if (problems.length) throw new Refused(`Not copied. Fix these in the skills repository first:\n${problems.map((p) => `- ${p.slice('video-skills/'.length)}`).join('\n')}`);
    rmSync(to, { recursive: true, force: true });
    mkdirSync(dirname(resolve(to)), { recursive: true });
    renameSync(staging, to);
    return { commit, date, skills: loaded.skills.filter((s) => s.source === 'video-skills').map((s) => s.name), files: files.length, notices: notices.map((e) => e.path), skipped };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--to');
  const to = i >= 0 ? args.splice(i, 2)[1] : undefined;
  const [checkout, ref] = args;
  if (!checkout || (i >= 0 && !to)) {
    console.error('Usage: node scripts/sync-video-skills.mjs <path to a checkout of video-skills> [ref] [--to <folder>]');
    process.exit(2);
  }
  try {
    const r = await syncVideoSkills({ checkout: resolve(checkout), ...(ref ? { ref } : {}), ...(to ? { to: resolve(to) } : {}) });
    console.log(`Copied ${r.skills.length} skill${r.skills.length === 1 ? '' : 's'} (${r.files} files) at ${r.commit.slice(0, 12)}: ${r.skills.join(', ')}.`);
    console.log(`With them: ${r.notices.join(', ')} and SOURCE.json.`);
    if (r.skipped.length) console.log(`Left out (open_skill serves SKILL.md and references/*.md only): ${printable(r.skipped.join(', '))}.`);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    console.error(printable(e.message));
    process.exit(1);
  }
}
