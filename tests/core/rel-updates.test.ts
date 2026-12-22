import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS, RELEASES_HOST, RELEASES_PATH, checkUrl, compareVersions, isNewer, parseVersion, readLatest, safeLink, shortVersion, updateArch, updateOs } from '../../src/shared/updates';
import { MANUAL_MIN_GAP_MS, UpdateChecker, backoffMs, cleanStored, updateSource, type FetchFn } from '../../src/main/updates';
import { DEFAULT_SETTINGS, applySettingsChange, cleanSettings } from '../../src/shared/settings';
import { UPDATES } from '../../src/renderer/src/strings';

/** The update check (src/main/updates.ts, src/shared/updates.ts) against a fake server. */

describe('versions', () => {
  it('compares as semver: numbers, missing patch, pre-releases older than the release', () => {
    expect(compareVersions('0.6.0', '0.5.9')).toBe(1);
    expect(compareVersions('0.6', '0.6.0')).toBe(0);
    expect(compareVersions('v1.0.0', '0.99.99')).toBe(1);
    expect(compareVersions('0.10.0', '0.9.0')).toBe(1);
    expect(compareVersions('0.6.0-beta.2', '0.6.0')).toBe(-1);
    expect(compareVersions('0.6.0-beta.10', '0.6.0-beta.2')).toBe(1);
    expect(compareVersions('0.6.0-alpha', '0.6.0-beta')).toBe(-1);
    expect(compareVersions('0.6.0-1', '0.6.0-alpha')).toBe(-1);
    expect(compareVersions('0.6.0-beta', '0.6.0-beta.1')).toBe(-1);
    expect(compareVersions('0.6.0+build.5', '0.6.0')).toBe(0);
  });
  it('refuses anything that is not a version', () => {
    for (const bad of ['', 'latest', '1', '1.x', '0.6.0-', '0.6.0-a..b', '<script>', null, 6, '1.2.3.4']) expect(parseVersion(bad)).toBeNull();
    expect(compareVersions('nope', '0.1.0')).toBeNull();
    expect(isNewer('nope', '0.1.0')).toBe(false);
  });
  it('reads short: 0.6.0 is "0.6"', () => {
    expect(shortVersion('0.6.0')).toBe('0.6');
    expect(shortVersion('1.2.3')).toBe('1.2.3');
    expect(shortVersion('0.6.0-beta.2')).toBe('0.6.0-beta.2');
  });
});

describe('what is sent', () => {
  it('the query is the version, the system and the processor type, and nothing else', () => {
    const u = new URL(checkUrl('https://theonlygoatsan.com/api/cutroom/latest?x=1#y', '0.5.0', 'mac', 'arm64'));
    expect(u.origin + u.pathname).toBe('https://theonlygoatsan.com/api/cutroom/latest');
    expect([...u.searchParams.keys()]).toEqual(['v', 'os', 'arch']);
    expect(Object.fromEntries(u.searchParams)).toEqual({ v: '0.5.0', os: 'mac', arch: 'arm64' });
    expect(u.hash).toBe('');
    expect(new URL(checkUrl('https://a.test/x', '1.0.0', null, null)).search).toBe('?v=1.0.0&os=other&arch=other');
  });
  it('maps Node names to the three systems and two processor types', () => {
    expect([updateOs('darwin'), updateOs('linux'), updateOs('win32'), updateOs('freebsd')]).toEqual(['mac', 'linux', 'windows', null]);
    expect([updateArch('arm64'), updateArch('x64'), updateArch('ia32')]).toEqual(['arm64', 'x64', null]);
  });
  it('Settings says exactly those three values, and that no id, cookie or IP is kept', () => {
    const line = UPDATES.sends('0.5.0', 'mac', 'arm64');
    expect(line).toContain('(0.5.0)');
    expect(line).toContain('(mac)');
    expect(line).toContain('(arm64)');
    expect(line).toMatch(/No name, account, device ID or cookie/);
    expect(line).toMatch(/doesn’t keep your IP address/);
    expect(line).not.toMatch(/—/);
  });
  it('the setting is on by default, and only a real true or false changes it', () => {
    expect(DEFAULT_SETTINGS.updates).toEqual({ check: true });
    expect(cleanSettings({ updates: { check: 'no' } }).updates.check).toBe(true);
    expect(applySettingsChange(DEFAULT_SETTINGS, { updates: { check: false } }).updates.check).toBe(false);
  });
});

describe('the server answer, read with care', () => {
  const releases = 'https://github.com/GOATsann/cutroom/releases';
  const good = { version: '0.6.0', notes: `${releases}/tag/v0.6.0`, downloads: { 'mac-arm64': `${releases}/download/v0.6.0/Cutroom-0.6.0-arm64.dmg` } };
  it('keeps the version, the notes and this computer’s download', () => {
    expect(readLatest(good, 'mac', 'arm64')).toEqual({ version: '0.6.0', notesUrl: good.notes, downloadUrl: good.downloads['mac-arm64'] });
    expect(readLatest(good, 'linux', 'x64')!.downloadUrl).toBeNull();
    const appImage = `${releases}/download/v0.6.0/Cutroom-0.6.0-x86_64.AppImage`;
    expect(readLatest({ ...good, version: 'v0.6.0', download: appImage }, 'linux', 'x64')).toMatchObject({ version: '0.6.0', downloadUrl: appImage });
  });
  it('drops a bad version, a missing or unsafe link, a foreign host', () => {
    expect(readLatest({ ...good, version: 'latest' }, 'mac', 'arm64')).toBeNull();
    expect(readLatest({ ...good, notes: undefined }, 'mac', 'arm64')).toBeNull();
    expect(readLatest({ ...good, notes: `http://github.com${RELEASES_PATH}/tag/v0.6.0` }, 'mac', 'arm64')).toBeNull();
    expect(readLatest({ ...good, notes: 'https://evil.example/x' }, 'mac', 'arm64')).toBeNull();
    expect(readLatest({ ...good, notes: 'javascript:alert(1)' }, 'mac', 'arm64')).toBeNull();
    expect(readLatest({ ...good, downloads: { 'mac-arm64': 'https://evil.example/a.dmg' } }, 'mac', 'arm64')!.downloadUrl).toBeNull();
    expect(readLatest([good], 'mac', 'arm64')).toBeNull();
  });

  it('opens links only on the releases of Cutroom’s own repository', () => {
    expect([RELEASES_HOST, RELEASES_PATH]).toEqual(['github.com', '/GOATsann/cutroom/releases']);
    for (const ok of [releases, `${releases}/`, `${releases}/latest`, `${releases}/tag/v0.6.0`, `${releases}/download/v0.6.0/Cutroom-0.6.0-arm64.dmg`, `${releases}/tag/v0.6.0?x=1#notes`]) {
      expect(safeLink(ok), ok).toBe(new URL(ok).href);
    }
    // Upper case in the scheme or host is the same address.
    expect(safeLink('HTTPS://GitHub.com/GOATsann/cutroom/releases/tag/v0.6.0')).toBe(`${releases}/tag/v0.6.0`);
  });

  it('refuses every other place, however the link is dressed up', () => {
    const hostile = [
      // Another repository, another account, another page of this repository, GitHub itself.
      'https://github.com/evil/cutroom/releases/download/v9.9.9/Cutroom.dmg',
      'https://github.com/GOATsann/other/releases/tag/v1.0.0',
      'https://github.com/GOATsann/cutroom-evil/releases/tag/v1.0.0',
      'https://github.com/GOATsann/cutroom',
      'https://github.com/GOATsann/cutroom/issues/1',
      'https://github.com/GOATsann/cutroom/raw/main/evil.dmg',
      'https://github.com/GOATsann/cutroom/releasesX/evil.dmg',
      'https://github.com/goatsann/cutroom/releases/tag/v0.6.0',
      'https://github.com/x.AppImage',
      'https://github.com/',
      // Climbing out of the releases path, plainly, encoded, doubly encoded or with backslashes.
      `${releases}/../../../evil/cutroom/releases/download/v9/x.dmg`,
      `${releases}/%2e%2e/%2e%2e/%2e%2e/evil/x`,
      `${releases}/..%2f..%2f..%2fevil/x`,
      `${releases}/..%5c..%5c..%5cevil/x`,
      `${releases}/.%2E/issues`,
      'https://github.com/GOATsann/cutroom/releases\\..\\..\\..\\evil/x',
      'https://github.com/evil/x/../../GOATsann/cutroom/issues',
      'https://github.com//GOATsann/cutroom/releases/tag/v0.6.0',
      // Hosts that only look right.
      'https://github.com.evil.example/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://evilgithub.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://www.github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://gist.github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://raw.githubusercontent.com/GOATsann/cutroom/releases/x',
      'https://github.com./GOATsann/cutroom/releases/tag/v0.6.0',
      'https://github.com:8443/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://github.com@evil.example/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://evil.example/https://github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://evil.example/?u=https://github.com/GOATsann/cutroom/releases/',
      'https://evil.example#https://github.com/GOATsann/cutroom/releases/',
      // The update server's own site is not a place for links either.
      'https://theonlygoatsan.com/cutroom/download',
      'https://www.theonlygoatsan.com/cutroom/download',
      // A name and password, other schemes, plain http, this computer, not a link at all.
      'https://user:pw@github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'https://user@github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'http://github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'ftp://github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      'file:///GOATsann/cutroom/releases/x',
      'javascript:alert(1)//github.com/GOATsann/cutroom/releases/',
      'data:text/html,https://github.com/GOATsann/cutroom/releases/',
      'http://127.0.0.1:5000/GOATsann/cutroom/releases/x',
      'http://localhost/GOATsann/cutroom/releases/x',
      '//github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      '/GOATsann/cutroom/releases/tag/v0.6.0',
      'github.com/GOATsann/cutroom/releases/tag/v0.6.0',
      '',
      ' ',
      `${releases}/${'a'.repeat(2100)}`,
    ];
    for (const bad of hostile) expect(safeLink(bad), bad).toBeNull();
    for (const bad of [null, undefined, 5, {}, [`${releases}/tag/v0.6.0`]]) expect(safeLink(bad)).toBeNull();
    // A whole answer with a hostile download keeps the notes and drops the download; hostile notes drop it all.
    expect(readLatest({ ...good, download: hostile[0] }, 'linux', 'x64')).toEqual({ version: '0.6.0', notesUrl: good.notes, downloadUrl: null });
    expect(readLatest({ ...good, notes: hostile[0] }, 'mac', 'arm64')).toBeNull();
  });

  it('a test server’s own host counts only when it is passed, and plain http only on this computer', () => {
    expect(safeLink('http://127.0.0.1:5000/x', ['127.0.0.1'])).toBe('http://127.0.0.1:5000/x');
    expect(safeLink('http://localhost:5000/x', ['localhost'])).toBe('http://localhost:5000/x');
    expect(safeLink('https://staging.example/x', ['staging.example'])).toBe('https://staging.example/x');
    expect(safeLink('http://staging.example/x', ['staging.example'])).toBeNull();
    expect(safeLink('http://10.0.0.1/x', ['10.0.0.1'])).toBeNull();
    expect(safeLink('https://other.example/x', ['staging.example'])).toBeNull();
    expect(safeLink('https://user:pw@staging.example/x', ['staging.example'])).toBeNull();
    expect(safeLink('javascript:alert(1)', ['staging.example', ''])).toBeNull();
    // Passing github.com as a test host does not open the rest of GitHub.
    expect(safeLink('https://github.com/evil/cutroom/releases/x', ['github.com'])).toBeNull();
  });

  it('a saved state from disk is read the same careful way', () => {
    const s = cleanStored({ lastAttempt: 5, lastChecked: -1, failures: 99, latest: { version: '0.6.0', notesUrl: 'https://evil.example' }, skipped: 'x', noticeSeen: '0.6.0' });
    expect(s).toEqual({ lastAttempt: 5, lastChecked: null, failures: 20, latest: null, skipped: null, noticeSeen: '0.6.0' });
    // A link an older copy saved under a looser rule is dropped as well.
    expect(cleanStored({ latest: { version: '0.6.0', notesUrl: 'https://www.theonlygoatsan.com/cutroom/notes' } }).latest).toBeNull();
    expect(cleanStored({ latest: { version: '0.6.0', notesUrl: good.notes, downloadUrl: 'https://github.com/evil/x/releases/download/v1/x.dmg' } }).latest).toEqual({ version: '0.6.0', notesUrl: good.notes, downloadUrl: null });
  });
});

describe('where a build asks', () => {
  const real = 'https://www.theonlygoatsan.com/api/cutroom/latest';
  const asksReal = { endpoint: real, testServer: false };
  const never = { endpoint: null, testServer: false };
  it('a released app asks the real server; a build from source never asks', () => {
    expect(updateSource({}, true, real)).toEqual(asksReal);
    expect(updateSource({}, false, real)).toEqual(never);
  });
  it('CUTROOM_UPDATE_URL=off (or 0) turns the check off in every build', () => {
    for (const off of ['off', '0', ' off ']) {
      expect(updateSource({ CUTROOM_UPDATE_URL: off }, true, real)).toEqual(never);
      expect(updateSource({ CUTROOM_UPDATE_URL: off }, false, real)).toEqual(never);
    }
  });
  it('a released app honours nothing else from CUTROOM_UPDATE_URL: it cannot be pointed at another server', () => {
    for (const v of ['https://evil.example/latest', 'http://127.0.0.1:4100/latest', 'http://10.1.1.1/latest', 'nonsense', 'OFF', 'false', '1', '']) {
      expect(updateSource({ CUTROOM_UPDATE_URL: v }, true, real), v).toEqual(asksReal);
    }
  });
  it('a build from source can ask a test server (plain http only on this computer)', () => {
    expect(updateSource({ CUTROOM_UPDATE_URL: 'http://127.0.0.1:4100/latest' }, false, real)).toEqual({ endpoint: 'http://127.0.0.1:4100/latest', testServer: true });
    expect(updateSource({ CUTROOM_UPDATE_URL: 'https://staging.example/latest' }, false, real)).toEqual({ endpoint: 'https://staging.example/latest', testServer: true });
    expect(updateSource({ CUTROOM_UPDATE_URL: 'http://10.1.1.1/latest' }, false, real)).toEqual(never);
    expect(updateSource({ CUTROOM_UPDATE_URL: 'ftp://staging.example/latest' }, false, real)).toEqual(never);
    expect(updateSource({ CUTROOM_UPDATE_URL: 'nonsense' }, false, real)).toEqual(never);
  });
  it('backs off 1 h, 2 h, 4 h … to at most a day', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 30].map((f) => backoffMs(f) / HOUR_MS)).toEqual([1, 2, 4, 8, 16, 24, 24, 24]);
    expect(backoffMs(0)).toBe(DAY_MS);
  });
});

// ---------------------------------------------------------------- the checker against a fake server

interface Hit {
  url: string;
  headers: IncomingMessage['headers'];
}
let server: Server;
let base = '';
const hits: Hit[] = [];
/** What the fake server does with the next request. */
let reply: (req: IncomingMessage, res: ServerResponse) => void = () => undefined;
const answer = (body: unknown, status = 200) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const release = (version: string) => ({
  version,
  notes: `${base}/notes/${version}`,
  downloads: { 'mac-arm64': `${base}/download/${version}.dmg` },
});

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ url: req.url ?? '', headers: req.headers });
    reply(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const dirs: string[] = [];
afterEach(() => {
  hits.length = 0;
  reply = () => undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A checker with a hand-run clock and timer, asking the fake server. It is a test server (as in a
 * build from source with CUTROOM_UPDATE_URL) unless `released` says it stands in for the real one.
 */
function make(o: { dir?: string; current?: string; enabled?: () => boolean; timeoutMs?: number; fetch?: FetchFn; released?: boolean } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'cutroom-upd-'));
  if (!o.dir) dirs.push(dir);
  const clock = { now: Date.UTC(2027, 0, 10, 12) };
  const timers: { fn: () => void; ms: number }[] = [];
  const views: ReturnType<UpdateChecker['view']>[] = [];
  const checker = new UpdateChecker({
    file: join(dir, 'updates.json'),
    current: o.current ?? '0.5.0',
    os: 'mac',
    arch: 'arm64',
    endpoint: `${base}/api/cutroom/latest`,
    testServer: !o.released,
    enabled: o.enabled ?? (() => true),
    fetch: o.fetch ?? (globalThis.fetch as unknown as FetchFn),
    onChange: (v) => views.push(v),
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      const i = timers.indexOf(h as (typeof timers)[number]);
      if (i >= 0) timers.splice(i, 1);
    },
    timeoutMs: o.timeoutMs ?? 2000,
  });
  /** Run the planned timer (one check) and wait for it. */
  const fire = async () => {
    const t = timers.shift();
    if (!t) throw new Error('no check planned');
    t.fn();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 200 && checker.view().checking; i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { checker, clock, timers, views, dir, fire };
}

describe('the update checker', () => {
  it('never asks at start: the first check waits, then sends only v, os and arch, with no cookie', async () => {
    reply = answer(release('0.6.0'));
    const { checker, timers, fire } = make();
    await checker.start(20_000);
    expect(hits).toHaveLength(0);
    expect(timers.map((t) => t.ms)).toEqual([20_000]);
    await fire();
    expect(hits).toHaveLength(1);
    const u = new URL(hits[0].url, base);
    expect(u.pathname).toBe('/api/cutroom/latest');
    expect(Object.fromEntries(u.searchParams)).toEqual({ v: '0.5.0', os: 'mac', arch: 'arm64' });
    expect(hits[0].headers.cookie).toBeUndefined();
    expect(hits[0].headers.authorization).toBeUndefined();
    expect(hits[0].headers['user-agent']).toBe('Cutroom');
    const v = checker.view();
    expect(v.newer).toEqual({ version: '0.6.0', short: '0.6', hasDownload: true });
    expect(v.notice).toBe(true);
    expect(checker.link('download')).toBe(`${base}/download/0.6.0.dmg`);
    expect(checker.link('notes')).toBe(`${base}/notes/0.6.0`);
    // The next check is a day later.
    expect(timers.map((t) => t.ms)).toEqual([DAY_MS]);
    checker.stop();
  });

  it('a released app opens only links on Cutroom’s releases, even when its own server says otherwise', async () => {
    const releases = 'https://github.com/GOATsann/cutroom/releases';
    // The server points at itself (as a taken-over server would point at a page of its own).
    reply = answer(release('0.6.0'));
    const { checker, fire, clock, dir } = make({ released: true });
    await checker.start(0);
    await fire();
    expect(checker.view()).toMatchObject({ offline: true, newer: null, notice: false });
    expect(checker.link('download')).toBeNull();
    expect(checker.link('notes')).toBeNull();
    // Real notes with a download in someone else's repository: the notice shows, Download opens the notes page.
    reply = answer({ version: '0.6.0', notes: `${releases}/tag/v0.6.0`, download: 'https://github.com/evil/cutroom/releases/download/v0.6.0/Cutroom.dmg' });
    clock.now += HOUR_MS;
    await fire();
    expect(checker.view()).toMatchObject({ offline: false, newer: { version: '0.6.0', hasDownload: false } });
    expect(checker.link('download')).toBe(`${releases}/tag/v0.6.0`);
    // An honest answer.
    reply = answer({ version: '0.7.0', notes: `${releases}/tag/v0.7.0`, downloads: { 'mac-arm64': `${releases}/download/v0.7.0/Cutroom-0.7.0-arm64.dmg` } });
    clock.now += DAY_MS;
    await fire();
    expect(checker.link('download')).toBe(`${releases}/download/v0.7.0/Cutroom-0.7.0-arm64.dmg`);
    expect(checker.link('notes')).toBe(`${releases}/tag/v0.7.0`);
    checker.stop();
    // A state file someone edited by hand to point elsewhere is not trusted after a restart.
    const saved = JSON.parse(readFileSync(join(dir, 'updates.json'), 'utf8'));
    saved.latest.downloadUrl = 'https://evil.example/Cutroom.dmg';
    saved.latest.notesUrl = `${releases}/tag/v0.7.0`;
    writeFileSync(join(dir, 'updates.json'), JSON.stringify(saved));
    const again = make({ dir, released: true });
    await again.checker.start(0);
    expect(again.checker.link('download')).toBe(`${releases}/tag/v0.7.0`);
    again.checker.stop();
  });

  it('asks at most once a day, across restarts', async () => {
    reply = answer(release('0.6.0'));
    const a = make();
    await a.checker.start(1000);
    await a.fire();
    a.checker.stop();
    expect(hits).toHaveLength(1);
    // Restarted two hours later: the next check is the rest of the day away.
    const b = make({ dir: a.dir });
    b.clock.now = a.clock.now + 2 * HOUR_MS;
    await b.checker.start(1000);
    expect(b.timers.map((t) => t.ms)).toEqual([DAY_MS - 2 * HOUR_MS]);
    expect(b.checker.view().newer?.version).toBe('0.6.0');
    expect(hits).toHaveLength(1);
    b.checker.stop();
  });

  it('the one-time line shows once per version; Skip hides the dot until a newer one', async () => {
    reply = answer(release('0.6.0'));
    const { checker, fire, clock, dir } = make();
    await checker.start(0);
    await fire();
    expect(checker.view().notice).toBe(true);
    await checker.noticeSeen();
    expect(checker.view()).toMatchObject({ notice: false, newer: { version: '0.6.0' } });
    // Seen stays seen after a restart.
    const again = make({ dir });
    await again.checker.start(0);
    expect(again.checker.view()).toMatchObject({ notice: false, newer: { version: '0.6.0' } });
    again.checker.stop();
    await checker.skip();
    expect(checker.view()).toMatchObject({ notice: false, newer: null, skipped: { version: '0.6.0', short: '0.6' } });
    // About still offers it.
    expect(checker.link('download')).toBe(`${base}/download/0.6.0.dmg`);
    expect(JSON.parse(readFileSync(join(dir, 'updates.json'), 'utf8')).skipped).toBe('0.6.0');
    // A newer one brings the dot and the line back.
    reply = answer(release('0.7.0'));
    clock.now += DAY_MS;
    await fire();
    expect(checker.view()).toMatchObject({ notice: true, newer: { version: '0.7.0', short: '0.7' } });
    checker.stop();
  });

  it('nothing to show when this is the newest version (or newer than the server’s)', async () => {
    reply = answer(release('0.5.0'));
    const { checker, fire } = make();
    await checker.start(0);
    await fire();
    expect(checker.view()).toMatchObject({ newer: null, notice: false, offline: false });
    expect(checker.view().lastChecked).not.toBeNull();
    expect(checker.link('download')).toBeNull();
    checker.stop();
    const dev = make({ current: '0.8.0-dev' });
    reply = answer(release('0.7.0'));
    await dev.checker.start(0);
    await dev.fire();
    expect(dev.checker.view().newer).toBeNull();
    dev.checker.stop();
  });

  it('offline, a server error or a bad answer is silent, and backs off (no retry storm)', async () => {
    reply = answer('oops', 500);
    const { checker, fire, timers, clock } = make();
    await checker.start(0);
    await fire();
    expect(checker.view()).toMatchObject({ offline: true, newer: null, notice: false });
    expect(hits).toHaveLength(1);
    expect(timers.map((t) => t.ms)).toEqual([HOUR_MS]);
    reply = answer('{not json');
    clock.now += HOUR_MS;
    await fire();
    expect(timers.map((t) => t.ms)).toEqual([2 * HOUR_MS]);
    reply = answer({ version: 'v-bad', notes: 'https://evil.example' });
    clock.now += 2 * HOUR_MS;
    await fire();
    expect(timers.map((t) => t.ms)).toEqual([4 * HOUR_MS]);
    expect(hits).toHaveLength(3);
    // Back online: one answer resets the backoff to a day.
    reply = answer(release('0.6.0'));
    clock.now += 4 * HOUR_MS;
    await fire();
    expect(checker.view()).toMatchObject({ offline: false, newer: { version: '0.6.0' } });
    expect(timers.map((t) => t.ms)).toEqual([DAY_MS]);
    checker.stop();
  });

  it('no server at all (connection refused) is silent too', async () => {
    const refused: FetchFn = (url, init) => globalThis.fetch(url.replace(base, 'http://127.0.0.1:9'), init) as unknown as ReturnType<FetchFn>;
    const { checker, fire } = make({ fetch: refused });
    await checker.start(0);
    await fire();
    expect(checker.view()).toMatchObject({ offline: true, newer: null });
    checker.stop();
  });

  it('a server that never answers is given up after the timeout', async () => {
    reply = () => undefined; // never answers
    const { checker, fire } = make({ timeoutMs: 150 });
    await checker.start(0);
    const t0 = Date.now();
    await fire();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(checker.view()).toMatchObject({ offline: true, checking: false });
    checker.stop();
  });

  it('an answer that is too big is not read', async () => {
    reply = answer({ ...release('0.6.0'), pad: 'x'.repeat(70_000) });
    const { checker, fire } = make();
    await checker.start(0);
    await fire();
    expect(checker.view()).toMatchObject({ offline: true, newer: null });
    checker.stop();
  });

  it('respects the setting: off plans nothing and asks nothing; on plans the check', async () => {
    reply = answer(release('0.6.0'));
    let on = false;
    const { checker, timers, fire } = make({ enabled: () => on });
    await checker.start(0);
    expect(timers).toHaveLength(0);
    expect(await checker.checkNow()).toMatchObject({ check: false, newer: null });
    expect(hits).toHaveLength(0);
    on = true;
    checker.settingChanged();
    expect(timers).toHaveLength(1);
    await fire();
    expect(checker.view().newer?.version).toBe('0.6.0');
    // Turned off again: no timer, and the dot goes.
    on = false;
    checker.settingChanged();
    expect(timers).toHaveLength(0);
    expect(checker.view()).toMatchObject({ newer: null, notice: false });
    checker.stop();
  });

  it('Check now asks again only when the last answer is minutes old, and never twice at once', async () => {
    reply = answer(release('0.6.0'));
    const { checker, clock } = make();
    await checker.start(60_000);
    await Promise.all([checker.checkNow(), checker.checkNow()]);
    expect(hits).toHaveLength(1);
    await checker.checkNow();
    expect(hits).toHaveLength(1);
    clock.now += MANUAL_MIN_GAP_MS;
    await checker.checkNow();
    expect(hits).toHaveLength(2);
    checker.stop();
  });

  it('a clock that went back does not stop the checks', async () => {
    const { dir } = make();
    writeFileSync(join(dir, 'updates.json'), JSON.stringify({ lastAttempt: Date.UTC(2030, 0, 1), failures: 0 }));
    const b = make({ dir });
    await b.checker.start(5000);
    expect(b.timers.map((t) => t.ms)).toEqual([5000]);
    b.checker.stop();
  });
});
