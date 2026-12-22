import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Rules the end-to-end tests keep (docs/TESTS.md): checked here, from their source, so a new spec
 * cannot bring back a hang of the full run.
 */
const root = resolve(__dirname, '..', '..');
const e2e = join(root, 'tests', 'e2e');
const files = readdirSync(e2e).filter((n) => n.endsWith('.ts'));
const lines = files.flatMap((name) => readFileSync(join(e2e, name), 'utf8').split('\n').map((text, i) => ({ where: `${name}:${i + 1}`, name, text })));

describe('end-to-end tests never block their worker for long', () => {
  it('no synchronous delete that retries (Node sleeps on the thread between tries: 100 retries are 8 minutes)', () => {
    const bad = lines.filter((l) => /\brmSync\(/.test(l.text) && /maxRetries|retryDelay/.test(l.text));
    expect(bad.map((l) => l.where)).toEqual([]);
  });

  it('every synchronous command has a timeout of at most 2 minutes (under the 180 s test timeout); longer ones use run()', () => {
    // (The global setup and teardown run in the runner, before and after the tests: no test waits on them.)
    const calls = lines.filter((l) => !l.name.startsWith('global-') && /\b(spawnSync|execFileSync|execSync)\(/.test(l.text) && !/^\s*(\/\/|\*)/.test(l.text) && !/import\b/.test(l.text));
    expect(calls.length).toBeGreaterThan(20);
    const bad = calls.filter((l) => {
      const m = /timeout:\s*([\d_]+)/.exec(l.text);
      return !m || Number(m[1].replace(/_/g, '')) > 120_000;
    });
    expect(bad.map((l) => `${l.where}: ${l.text.trim().slice(0, 80)}`)).toEqual([]);
  });

  it('the test timeout is longer than any synchronous command may run', () => {
    expect(readFileSync(join(root, 'playwright.config.ts'), 'utf8')).toMatch(/timeout: 180_000/);
  });
});

describe('every app a test starts uses the test settings', () => {
  it('only helpers.ts builds an app environment (appEnv: the speech-to-text test cache, offline; the chat mock)', () => {
    const own = lines.filter((l) => l.name !== 'helpers.ts' && /CUTROOM_USER_DATA\s*=|CUTROOM_USER_DATA:/.test(l.text));
    expect(own.map((l) => l.where)).toEqual([]);
    const helpers = readFileSync(join(e2e, 'helpers.ts'), 'utf8');
    const env = helpers.slice(helpers.indexOf('export function appEnv('), helpers.indexOf('export function run('));
    for (const key of ['CUTROOM_STT_DIR', "CUTROOM_STT_MODEL = 'tiny.en'", "CUTROOM_STT_OFFLINE = '1'", "CUTROOM_CHAT_MOCK = '1'", 'CUTROOM_SETUP_MOCK', 'CUTROOM_TEST_INACTIVE']) expect(env, key).toContain(key);
  });

  it('every launch of an app or of the cutroom command passes an environment from appEnv', () => {
    const starts = lines.filter((l) => /electron\.launch\(|StdioClientTransport\(\{|spawnSync\(electronPath/.test(l.text));
    expect(starts.length).toBeGreaterThanOrEqual(5);
    for (const l of starts) {
      // The environment is `env` (made by appEnv a few lines above) or appEnv(...) itself.
      expect(/\benv\b|appEnv\(/.test(l.text), l.where).toBe(true);
      const src = readFileSync(join(e2e, l.name), 'utf8').split('\n');
      const i = Number(l.where.split(':')[1]) - 1;
      expect(src.slice(Math.max(0, i - 25), i + 1).join('\n'), l.where).toMatch(/appEnv\(/);
    }
  });
});

/**
 * Names this project publishes on purpose (its GitHub account and its site). A login name that is
 * part of one of them is not private, so it is not searched for on its own; the home folder of
 * that login still is.
 */
const PUBLIC_NAMES = ['GOATsann', 'theonlygoatsan.com'];
/** Login names build machines use: ordinary words in the docs, never a person. */
const SHARED_LOGINS = ['runner', 'ubuntu', 'root', 'admin', 'build', 'docker', 'jenkins', 'circleci', 'vsts', 'user'];
/** The start of a macOS home folder path (built here so this file is not a hit itself). */
const MAC_HOME = '/' + 'Users' + '/';

/** What to look for on this computer: [text, what a hit is called]. */
function personalNeedles(home: string, login: string): [string, string][] {
  const isPublic = PUBLIC_NAMES.some((n) => n.toLowerCase().includes(login.toLowerCase()));
  const needles: [string, string][] = [[MAC_HOME, 'a home folder path']];
  if (home.length >= 5 && home !== '/root') needles.push([home, 'this computer’s home folder']);
  if (login.length >= 5 && !SHARED_LOGINS.includes(login) && !isPublic) needles.push([login, 'this computer’s login name']);
  return needles;
}

/** The hits in one file's text. */
function personalHits(text: string, needles: [string, string][]): string[] {
  return needles.filter(([n]) => text.includes(n)).map(([, what]) => what);
}

describe('no personal paths in the repository', () => {
  it('the search finds a home folder and a private login name, and leaves the project’s public names alone', () => {
    // (Every path and login here is put together from parts, so this file is never a hit on a
    // computer where one of them is real.)
    const linuxHome = (name: string) => ['', 'home', name].join('/');
    const login = ['alex', 'ander'].join('');
    const mac = personalNeedles(MAC_HOME + login, login);
    expect(personalHits(`open ${MAC_HOME}someone/Movies/a.mp4`, mac)).toEqual(['a home folder path']);
    expect(personalHits(`made by ${login}`, mac)).toEqual(['this computer’s login name']);
    expect(personalHits('see https://github.com/GOATsann/cutroom and theonlygoatsan.com', mac)).toEqual([]);
    // A login that is part of a public name: the name alone is fine, its home folder is not.
    const handle = PUBLIC_NAMES[0].toLowerCase().slice(0, -1);
    const linux = personalNeedles(linuxHome(handle), handle);
    expect(personalHits('see https://www.theonlygoatsan.com', linux)).toEqual([]);
    expect(personalHits(`run ${linuxHome(handle)}/bin/tool`, linux)).toEqual(['this computer’s home folder']);
    // A build machine's login is an ordinary word; its home folder is still looked for.
    const ci = personalNeedles(linuxHome(SHARED_LOGINS[0]), SHARED_LOGINS[0]);
    expect(personalHits(`the test ${SHARED_LOGINS[0]}`, ci)).toEqual([]);
    expect(personalHits(`${linuxHome(SHARED_LOGINS[0])}/work`, ci)).toEqual(['this computer’s home folder']);
  });

  // The tracked files are git's list, so this runs in a checkout only and is skipped in a plain
  // copy of the sources without .git. (.git is a folder in a clone and a file in a worktree.)
  it.skipIf(!existsSync(join(root, '.git')))('no tracked file names a home folder or this user', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', timeout: 30_000 }).split('\0').filter(Boolean);
    expect(tracked.length).toBeGreaterThan(100);
    const needles = personalNeedles(homedir(), userInfo().username);
    const hits: string[] = [];
    for (const f of tracked) {
      let text: string;
      try {
        text = readFileSync(join(root, f), 'utf8');
      } catch {
        continue; // (deleted in the working tree)
      }
      if (text.includes('\u0000')) continue; // binary
      for (const what of personalHits(text, needles)) hits.push(`${f}: ${what}`);
    }
    expect(hits).toEqual([]);
  });
});
