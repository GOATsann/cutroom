/**
 * Update check: shared by the main process (the checker) and the page (the notice,
 * the About dialog, Settings). The app asks one address once a day and sends only its version, its
 * operating system and its processor type (the query below); nothing else identifies it.
 */

/**
 * Where the app asks (www: the bare domain forwards there, an extra hop that would see the
 * request). In a build from source, `CUTROOM_UPDATE_URL` can point the check at a test server.
 * The server's code is not part of this repository.
 */
export const UPDATE_ENDPOINT = 'https://www.theonlygoatsan.com/api/cutroom/latest';

/** A day: the app checks at most this often on its own. */
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;

export type UpdateOs = 'mac' | 'linux' | 'windows';
export type UpdateArch = 'arm64' | 'x64';

/** Node's platform name as the query says it; another system is not asked about (null). */
export function updateOs(platform: string): UpdateOs | null {
  if (platform === 'darwin') return 'mac';
  if (platform === 'linux') return 'linux';
  if (platform === 'win32') return 'windows';
  return null;
}

/** Node's processor name as the query says it; another one is not asked about (null). */
export function updateArch(arch: string): UpdateArch | null {
  if (arch === 'arm64') return 'arm64';
  if (arch === 'x64') return 'x64';
  return null;
}

interface Parsed {
  nums: [number, number, number];
  pre: string[];
}

const VERSION_RE = /^v?(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?(?:-([0-9A-Za-z.-]{1,40}))?(?:\+[0-9A-Za-z.-]{1,40})?$/;

/** "1.2.3", "v0.6", "0.6.0-beta.2" (build metadata after "+" is ignored); null for anything else. */
export function parseVersion(v: unknown): Parsed | null {
  if (typeof v !== 'string') return null;
  const m = VERSION_RE.exec(v.trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split('.') : [];
  if (pre.some((p) => p === '')) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)], pre };
}

/**
 * Semantic-version order: -1 when a is older than b, 1 when newer, 0 when the same. A release is
 * newer than its pre-releases (0.6.0 > 0.6.0-beta.2); pre-release parts compare as numbers when
 * both are numbers, else as text, and a number part is older than a text part (as semver says).
 * Null when either is not a version.
 */
export function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1;
  if (!y.pre.length) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn) return -1;
    if (qn) return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Is `latest` a newer version than `current`? (False when either is not a version.) */
export function isNewer(latest: unknown, current: unknown): boolean {
  return compareVersions(latest, current) === 1;
}

/** The version as people read it: "0.6.0" is "0.6", "1.2.3" stays, "0.6.0-beta.2" stays. */
export function shortVersion(v: string): string {
  const p = parseVersion(v);
  if (!p) return v;
  const [a, b, c] = p.nums;
  const base = c === 0 && !p.pre.length ? `${a}.${b}` : `${a}.${b}.${c}`;
  return p.pre.length ? `${base}-${p.pre.join('.')}` : base;
}

/** The whole request: the address with ?v=<version>&os=<os>&arch=<arch>, nothing else. */
export function checkUrl(endpoint: string, version: string, os: UpdateOs | null, arch: UpdateArch | null): string {
  const u = new URL(endpoint);
  u.search = '';
  u.hash = '';
  u.searchParams.set('v', version);
  u.searchParams.set('os', os ?? 'other');
  u.searchParams.set('arch', arch ?? 'other');
  return u.href;
}

/** The newest release, as the app keeps it. */
export interface LatestRelease {
  version: string;
  /** The release notes page (What's new). */
  notesUrl: string;
  /** The file for this computer, or null: Download then opens the release page. */
  downloadUrl: string | null;
}

/**
 * The one place the app opens update links on: the releases of Cutroom's own repository on GitHub
 * (the notes page of a release, a file of a release). The update server only says which version is
 * the newest. Even a server that lies cannot send anyone to another site, to another GitHub
 * repository or to another page of this one.
 *
 * This rule is fixed in every copy of the app. If the repository ever moves, older copies stop
 * showing update notices, because the new links no longer pass.
 */
export const RELEASES_HOST = 'github.com';
export const RELEASES_PATH = '/GOATsann/cutroom/releases';

/**
 * A link the app may open, or null: https://github.com/GOATsann/cutroom/releases or anything
 * below it, with no user name, password or port. The path is checked after the URL parser has
 * resolved it, so `..` and its percent-encoded forms cannot climb out; an encoded slash or
 * backslash is refused outright.
 *
 * `testHosts` is empty in a released app. A build from source that was pointed at a test server
 * (`CUTROOM_UPDATE_URL`) passes that server's host, and links on it are accepted too: https, or
 * plain http when the host is this computer.
 */
export function safeLink(raw: unknown, testHosts: readonly string[] = []): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'https:' && host === RELEASES_HOST && u.port === '') {
    if (/%2f|%5c/i.test(u.pathname)) return null;
    return u.pathname === RELEASES_PATH || u.pathname.startsWith(`${RELEASES_PATH}/`) ? u.href : null;
  }
  if (!testHosts.includes(host)) return null;
  const local = u.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost');
  return u.protocol === 'https:' || local ? u.href : null;
}

/**
 * The server's answer, read with care (it is data from the network):
 * `{ version, notes, download?, downloads?: { "mac-arm64": url, ... } }`. Only a real version and
 * links that pass `safeLink` are kept; anything else gives null (the check counts as failed).
 */
export function readLatest(json: unknown, os: UpdateOs | null, arch: UpdateArch | null, testHosts: readonly string[] = []): LatestRelease | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  if (!parseVersion(o.version)) return null;
  const version = String(o.version).trim().replace(/^v/, '');
  const notesUrl = safeLink(o.notes, testHosts);
  if (!notesUrl) return null;
  let downloadUrl = safeLink(o.download, testHosts);
  if (!downloadUrl && os && arch && o.downloads && typeof o.downloads === 'object' && !Array.isArray(o.downloads)) {
    downloadUrl = safeLink((o.downloads as Record<string, unknown>)[`${os}-${arch}`], testHosts);
  }
  return { version, notesUrl, downloadUrl };
}

/** What the page shows (the main process sends it whenever it changes). */
export interface UpdateView {
  /** This app's version (About). */
  current: string;
  /** Settings > General > Check for updates. */
  check: boolean;
  /** False when this build never checks (a build from source, or turned off for tests). */
  available: boolean;
  /** A newer version than this one that was not skipped (the dot on the Cutroom menu). */
  newer: { version: string; short: string; hasDownload: boolean } | null;
  /** A newer version you chose to skip (About still offers it; no dot, no line). */
  skipped: { version: string; short: string } | null;
  /** The one-time line: shown once per new version, until any of its buttons or its close is pressed. */
  notice: boolean;
  /** When the last check answered (ms since 1970), or null. */
  lastChecked: number | null;
  /** A check is running now (About's Check now). */
  checking: boolean;
  /** The last check could not reach the server (shown only in About, never as a message). */
  offline: boolean;
  /**
   * Later, with a signed app: the update is downloaded and installs on restart ("Restart to update").
   * Always false for now; the hook is `UpdateInstaller` in src/main/updates.ts.
   */
  readyToInstall: boolean;
  /** What the query says for this computer (Settings shows it word for word). */
  sends: { v: string; os: string; arch: string };
}
