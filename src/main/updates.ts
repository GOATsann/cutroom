/**
 * The update check. Once a day, in the background, Cutroom asks one address whether a
 * newer version is out: GET <endpoint>?v=<version>&os=<mac|linux|windows>&arch=<arm64|x64>. That query
 * is everything it sends: no id, no cookie (Node's fetch keeps none), no headers beyond the defaults
 * and `User-Agent: Cutroom`. The server counts the check per day, version and system (the "active
 * users" estimate: each app asks at most once a day) and answers with the newest release.
 *
 * - Never blocks startup: the first check waits a little after launch, then runs in the background.
 * - One request at a time, with a timeout. A failed check (offline, a server error, a bad answer) is
 *   silent and waits an hour, then 2, 4, 8, ... up to a day before it tries again: no retry storm.
 * - Respects Settings > General > Check for updates: off means no timer and no request.
 * - Its state (when it last asked, the newest release, a skipped version, the notice seen) is kept in
 *   `updates.json` in Cutroom's data folder, so a restart does not ask again within the day.
 */
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './atomicWrite';
import {
  DAY_MS,
  HOUR_MS,
  checkUrl,
  isNewer,
  parseVersion,
  readLatest,
  shortVersion,
  type LatestRelease,
  type UpdateArch,
  type UpdateOs,
  type UpdateView,
} from '../shared/updates';

/** How long one check may take before it is given up. */
export const CHECK_TIMEOUT_MS = 10_000;
/** The answer is small; anything bigger is not read. */
export const MAX_ANSWER_BYTES = 64 * 1024;
/** About's Check now asks again only when the last answer is older than this (a click never floods the server). */
export const MANUAL_MIN_GAP_MS = 10 * 60 * 1000;

export type FetchFn = (url: string, init: { signal: AbortSignal; headers: Record<string, string>; redirect: 'follow'; cache?: 'no-store' }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/**
 * Later, with a signed app, auto-update: download the release in the background and install it on the
 * next start ("Restart to update"). Not built yet: the checker takes one when it exists, and the page
 * already has `readyToInstall` in its view.
 */
export interface UpdateInstaller {
  /** Can this build update itself (a signed app on a system that allows it)? */
  supported(): boolean;
  /** Get the release ready (download, verify the signature); resolves true when it can install on restart. */
  prepare(release: LatestRelease): Promise<boolean>;
  /** Quit and install. */
  restartToUpdate(): void;
}

interface Stored {
  /** When the last check was made (answered or not), ms since 1970. */
  lastAttempt: number | null;
  /** When the server last answered. */
  lastChecked: number | null;
  /** Failed checks in a row (for the backoff). */
  failures: number;
  latest: LatestRelease | null;
  /** "Skip this version". */
  skipped: string | null;
  /** The version whose one-time line was seen (any of its buttons, or its close). */
  noticeSeen: string | null;
}

const EMPTY: Stored = { lastAttempt: null, lastChecked: null, failures: 0, latest: null, skipped: null, noticeSeen: null };

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}
function ver(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 64 && parseVersion(v) ? v : null;
}

/** The saved state, read with care (a damaged file starts over). */
export function cleanStored(raw: unknown, testHosts: readonly string[] = []): Stored {
  if (!raw || typeof raw !== 'object') return { ...EMPTY };
  const o = raw as Record<string, unknown>;
  let latest: LatestRelease | null = null;
  if (o.latest && typeof o.latest === 'object') {
    const l = o.latest as Record<string, unknown>;
    latest = readLatest({ version: l.version, notes: l.notesUrl, download: l.downloadUrl }, null, null, testHosts);
  }
  const failures = typeof o.failures === 'number' && Number.isInteger(o.failures) && o.failures >= 0 ? Math.min(o.failures, 20) : 0;
  return { lastAttempt: num(o.lastAttempt), lastChecked: num(o.lastChecked), failures, latest, skipped: ver(o.skipped), noticeSeen: ver(o.noticeSeen) };
}

/** How long after a failed check the next one waits: 1 h, 2 h, 4 h, … at most a day. */
export function backoffMs(failures: number): number {
  if (failures <= 0) return DAY_MS;
  return Math.min(DAY_MS, HOUR_MS * 2 ** Math.min(failures - 1, 5));
}

export interface UpdateCheckerOptions {
  /** The state file (updates.json in the data folder). */
  file: string;
  /** This app's version. */
  current: string;
  os: UpdateOs | null;
  arch: UpdateArch | null;
  /** The server's address; null: this build never checks. */
  endpoint: string | null;
  /**
   * True only for a test server in a build from source (`updateSource`): links on the server's own
   * host are then accepted as well. A released app never sets it, so its links are always on
   * Cutroom's releases page.
   */
  testServer?: boolean;
  /** Settings > General > Check for updates. */
  enabled(): boolean;
  fetch: FetchFn;
  /** Told whenever the view changes. */
  onChange(view: UpdateView): void;
  now?(): number;
  /** Timers (tests pass their own). */
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  timeoutMs?: number;
  installer?: UpdateInstaller | null;
}

export class UpdateChecker {
  private stored: Stored = { ...EMPTY };
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private offline = false;
  private stopped = false;
  /** Extra link hosts: the test server's own, or none (see `safeLink`). */
  private readonly hosts: string[];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly o: UpdateCheckerOptions) {
    this.now = o.now ?? Date.now;
    this.setTimer = o.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.hosts = o.testServer && o.endpoint ? [new URL(o.endpoint).hostname.toLowerCase()] : [];
  }

  /** Read the saved state and plan the first check (at least `firstDelayMs` after now). */
  async start(firstDelayMs: number): Promise<void> {
    try {
      this.stored = cleanStored(JSON.parse(await readFile(this.o.file, 'utf8')), this.hosts);
    } catch {
      this.stored = { ...EMPTY };
    }
    // A clock that went back (or a file from the future) must not stop the checks for long.
    const now = this.now();
    if (this.stored.lastAttempt && this.stored.lastAttempt > now + HOUR_MS) this.stored.lastAttempt = null;
    this.emit();
    this.plan(firstDelayMs);
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer();
  }

  /** The setting changed: plan (or drop) the next check, and show (or hide) the dot. */
  settingChanged(): void {
    this.plan(0);
    this.emit();
  }

  /** When the next check is due (ms since 1970), or null when none is planned. */
  nextDue(): number | null {
    if (!this.active()) return null;
    const { lastAttempt, failures } = this.stored;
    if (lastAttempt === null) return this.now();
    return lastAttempt + backoffMs(failures);
  }

  view(): UpdateView {
    const s = this.stored;
    const check = this.o.enabled();
    const out = check && s.latest && isNewer(s.latest.version, this.o.current) ? s.latest : null;
    const newer = out && out.version !== s.skipped ? out : null;
    const skipped = out && out.version === s.skipped ? out : null;
    return {
      current: this.o.current,
      check,
      available: this.o.endpoint !== null,
      newer: newer ? { version: newer.version, short: shortVersion(newer.version), hasDownload: newer.downloadUrl !== null } : null,
      skipped: skipped ? { version: skipped.version, short: shortVersion(skipped.version) } : null,
      notice: Boolean(newer && s.noticeSeen !== newer.version),
      lastChecked: s.lastChecked,
      checking: this.running !== null,
      offline: this.offline,
      readyToInstall: false,
      sends: { v: this.o.current, os: this.o.os ?? 'other', arch: this.o.arch ?? 'other' },
    };
  }

  /** About's Check now: asks now unless the last answer is only minutes old. */
  async checkNow(): Promise<UpdateView> {
    if (this.active()) {
      const last = this.stored.lastChecked;
      if (this.running) await this.running;
      else if (last === null || this.now() - last >= MANUAL_MIN_GAP_MS || this.offline) {
        await this.check();
        this.plan(0);
      }
    }
    return this.view();
  }

  /** "Skip this version": no dot and no line until a newer one is out. */
  async skip(): Promise<UpdateView> {
    if (this.stored.latest) {
      this.stored = { ...this.stored, skipped: this.stored.latest.version, noticeSeen: this.stored.latest.version };
      await this.save();
    }
    this.emit();
    return this.view();
  }

  /** The one-time line was answered or closed: it does not show again for this version. */
  async noticeSeen(): Promise<UpdateView> {
    if (this.stored.latest && this.stored.noticeSeen !== this.stored.latest.version) {
      this.stored = { ...this.stored, noticeSeen: this.stored.latest.version };
      await this.save();
    }
    this.emit();
    return this.view();
  }

  /** The link Download or What's new opens (null when there is no newer version). Download falls back to the release page. */
  link(kind: 'download' | 'notes'): string | null {
    const l = this.stored.latest;
    if (!l || !isNewer(l.version, this.o.current)) return null;
    return kind === 'download' ? (l.downloadUrl ?? l.notesUrl) : l.notesUrl;
  }

  private active(): boolean {
    return !this.stopped && this.o.endpoint !== null && this.o.enabled();
  }

  private cancelTimer(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private plan(minDelayMs: number): void {
    this.cancelTimer();
    const due = this.nextDue();
    if (due === null) return;
    const wait = Math.max(minDelayMs, due - this.now(), 0);
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.check().finally(() => this.plan(0));
    }, Math.min(wait, DAY_MS));
  }

  /** One check (never two at once). */
  private check(): Promise<void> {
    if (this.running) return this.running;
    if (!this.active()) return Promise.resolve();
    this.running = this.request().finally(() => {
      this.running = null;
      this.emit();
    });
    this.emit();
    return this.running;
  }

  private async request(): Promise<void> {
    const url = checkUrl(this.o.endpoint!, this.o.current, this.o.os, this.o.arch);
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), this.o.timeoutMs ?? CHECK_TIMEOUT_MS);
    this.stored = { ...this.stored, lastAttempt: this.now() };
    let latest: LatestRelease | null = null;
    try {
      const res = await this.o.fetch(url, { signal: abort.signal, headers: { Accept: 'application/json', 'User-Agent': 'Cutroom' }, redirect: 'follow', cache: 'no-store' });
      if (res.ok) {
        const text = await res.text();
        if (text.length <= MAX_ANSWER_BYTES) latest = readLatest(JSON.parse(text), this.o.os, this.o.arch, this.hosts);
      }
    } catch {
      // Offline, a timeout, a bad answer: silent (About says "Couldn't check").
    } finally {
      clearTimeout(timeout);
    }
    if (latest) {
      this.offline = false;
      this.stored = { ...this.stored, latest, lastChecked: this.now(), failures: 0 };
    } else {
      this.offline = true;
      this.stored = { ...this.stored, failures: this.stored.failures + 1 };
    }
    await this.save();
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.o.file, JSON.stringify(this.stored, null, 2)).catch(() => undefined);
  }

  private emit(): void {
    this.o.onChange(this.view());
  }
}

/** Where a build asks, and whether that is a test server (see `UpdateCheckerOptions.testServer`). */
export interface UpdateSource {
  endpoint: string | null;
  testServer: boolean;
}

/**
 * Where this build asks, from the environment.
 *
 * - `CUTROOM_UPDATE_URL=off` (or `0`) never asks, in any build.
 * - A released app honours nothing else from that variable: it asks the real server, and no
 *   environment can point it somewhere else or widen the links it opens.
 * - A build from source never asks (so development runs are not counted), unless the variable is
 *   an http(s) address: then it asks that test server (plain http only on this computer).
 */
export function updateSource(env: Record<string, string | undefined>, packaged: boolean, real: string): UpdateSource {
  const none: UpdateSource = { endpoint: null, testServer: false };
  const v = env.CUTROOM_UPDATE_URL?.trim();
  if (v === 'off' || v === '0') return none;
  if (packaged) return { endpoint: real, testServer: false };
  if (!v) return none;
  try {
    const u = new URL(v);
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return { endpoint: u.href, testServer: true };
  } catch {
    // Not an address: ignored.
  }
  return none;
}
