/**
 * Home: the projects Cutroom lists when it starts. Plain Node (no Electron), so the
 * headless `cutroom mcp` lists projects too and the unit tests run it directly.
 *
 * - Projects are found in the save folder (folders under it are series) and in the recent list
 *   (projects opened from anywhere else). A file that is gone drops out of both.
 * - Each project's name, length and size are read once per version of its file (cached by modified
 *   time and size), so Home lists quickly after the first time.
 * - The thumbnail is one frame of the timeline, made by ffmpeg in the background and kept on disk
 *   under a key of the frame's file and time: an autosave that does not change that frame makes no
 *   new picture.
 * - Move to Trash waits TRASH_UNDO_MS before it happens, so the toast's Undo can stop it.
 */
import { constants, type Dirent } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { safeProjectName } from '../core/projectName';
import { timelineDuration } from '../core/time';
import { timelineToSource } from '../core/audioKit';
import { CommandError } from '../core/commands';
import type { Clip, Doc, ProjectFile } from '../core/types';
import { projectNameFromPath } from '../shared/api';
import { filterProjects, seriesOf, sortProjects, type HomeProject } from '../shared/home';
import { MAX_PROJECT_BYTES, parseProject, writeProject } from './projectFiles';
import { freePlace, inOwnFolder, moveProject, projectFilesIn, type Moved } from './projectPlace';
import { writeFileAtomic } from './atomicWrite';

/** A project file name (".cutroom", or the older ".cutroom.json"), not hidden. */
export function isProjectFileName(name: string): boolean {
  return !name.startsWith('.') && /\.cutroom(\.json)?$/i.test(name);
}

/** Folders never looked into: hidden ones, a project's media, and big trees that are never projects. */
const SKIP_DIRS = new Set(['media', 'node_modules', 'derived']);

export interface ScanLimits {
  /** Folders below the save folder (the save folder is depth 0; <root>/Series/Project is 2). */
  maxDepth: number;
  maxDirs: number;
  maxProjects: number;
}
export const SCAN_LIMITS: ScanLimits = { maxDepth: 3, maxDirs: 3000, maxProjects: 2000 };

/**
 * Every project file under the save folder: a project's own folder (it holds a project named like
 * it) is not looked into further; other folders are, up to `maxDepth`. Links are not followed.
 */
export async function scanProjects(root: string, limits: ScanLimits = SCAN_LIMITS): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  let dirs = 0;
  let truncated = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (truncated) return;
    dirs += 1;
    if (dirs > limits.maxDirs) {
      truncated = true;
      return;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = entries.filter((e) => e.isFile() && isProjectFileName(e.name)).map((e) => join(dir, e.name));
    for (const f of files) {
      if (paths.length >= limits.maxProjects) {
        truncated = true;
        return;
      }
      paths.push(f);
    }
    // A project's own folder (it holds a project named like it): its media and other files are not
    // looked into. A series folder holding loose project files is. (The save folder itself always is.)
    const folderName = basename(dir);
    if (depth > 0 && files.some((f) => projectNameFromPath(f) === folderName)) return;
    if (depth >= limits.maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      // Templates live in the save folder too, but they are not projects.
      if (depth === 0 && e.name === TEMPLATES_FOLDER_NAME) continue;
      await walk(join(dir, e.name), depth + 1);
    }
  };
  await walk(root, 0);
  return { paths, truncated };
}

// ------------------------------------------------------------------ the recent list

export interface RecentEntry {
  path: string;
  /** When Cutroom last opened it (ms). */
  opened: number;
}

export const RECENT_FILE = 'recent-projects.json';
export const MAX_RECENT = 100;

/** Projects opened in Cutroom, most recent first, kept in the app's data folder. */
export class RecentStore {
  private entries: RecentEntry[] = [];
  /** The read of the file (every change waits for it, so a change made early is never overwritten by the read). */
  private loading: Promise<void> | null = null;

  constructor(private readonly file: string) {}

  load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as { version?: unknown; projects?: unknown };
      const list = raw?.version === 1 && Array.isArray(raw.projects) ? raw.projects : [];
      this.entries = [];
      for (const e of list.slice(0, MAX_RECENT)) {
        const p = (e as RecentEntry)?.path;
        const t = (e as RecentEntry)?.opened;
        if (typeof p === 'string' && isAbsolute(p) && p.length < 4096 && isProjectFileName(basename(p)) && typeof t === 'number' && Number.isFinite(t) && !this.entries.some((x) => x.path === p)) this.entries.push({ path: p, opened: t });
      }
    } catch {
      this.entries = [];
    }
  }

  /** The entries (call load first; list() before it has read the file is empty). */
  list(): RecentEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  /** A project was opened (or made): first in the list. */
  async touch(path: string, now = Date.now()): Promise<void> {
    await this.load();
    this.entries = [{ path, opened: now }, ...this.entries.filter((e) => e.path !== path)].slice(0, MAX_RECENT);
    await this.save();
  }

  /** A project moved (a rename): its entry follows. */
  async move(from: string, to: string): Promise<void> {
    await this.load();
    let changed = false;
    this.entries = this.entries.map((e) => {
      if (e.path !== from) return e;
      changed = true;
      return { ...e, path: to };
    });
    if (changed) await this.save();
  }

  /** Projects that are gone (or trashed) leave the list. */
  async forget(paths: readonly string[]): Promise<void> {
    await this.load();
    const gone = new Set(paths);
    const next = this.entries.filter((e) => !gone.has(e.path));
    if (next.length === this.entries.length) return;
    this.entries = next;
    await this.save();
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.file, JSON.stringify({ version: 1, projects: this.entries }, null, 1), 0o600).catch(() => undefined);
  }
}

// ------------------------------------------------------------------ what Home shows of a project

/** The frame a thumbnail shows: a file and a time in it. */
export interface ThumbPick {
  path: string;
  kind: 'video' | 'image';
  /** Seconds into the file. */
  seconds: number;
}

/**
 * The picture a project's thumbnail shows: about a second into the timeline (or its middle when it
 * is shorter), on the lowest video track that has a picture there (the main footage, not a logo
 * above it); when nothing is there, the first picture on the timeline. Null for a project without
 * pictures (sound only, or empty).
 */
export function thumbPick(doc: Pick<Doc, 'clips' | 'tracks' | 'media' | 'settings'>): ThumbPick | null {
  return thumbPicks(doc, 1)[0] ?? null;
}

/** How many pictures of a project Home tries for its thumbnail before it stays empty. */
export const MAX_THUMB_PICKS = 6;

/**
 * The pictures a project's thumbnail may show, best first: the one thumbPick describes, then the
 * first frame of each other file with a picture on the timeline, in timeline order (lowest track
 * first). One per file: when a file is gone, another clip of it is gone too. Home shows the first
 * one whose file is still there and can be read.
 */
export function thumbPicks(doc: Pick<Doc, 'clips' | 'tracks' | 'media' | 'settings'>, max = MAX_THUMB_PICKS): ThumbPick[] {
  const fps = doc.settings.fps;
  const media = new Map(doc.media.map((m) => [m.id, m]));
  const order = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
  const visual = doc.clips.filter((c) => {
    const m = c.mediaId ? media.get(c.mediaId) : undefined;
    return m && (m.kind === 'video' || m.kind === 'image') && kinds.get(c.trackId) === 'video' && !m.animation;
  });
  if (!visual.length) return [];
  const duration = timelineDuration({ clips: visual });
  const at = Math.min(Math.round(fps), Math.floor(duration / 2));
  const end = (c: Clip) => c.start + (c.length ?? c.out - c.in);
  // Lowest track first (tracks are listed top to bottom).
  const under = visual.filter((c) => c.start <= at && at < end(c)).sort((a, b) => (order.get(b.trackId) ?? 0) - (order.get(a.trackId) ?? 0));
  const inOrder = [...visual].sort((a, b) => a.start - b.start || (order.get(b.trackId) ?? 0) - (order.get(a.trackId) ?? 0));
  const first = under[0] ?? inOrder[0];
  const pickAt = (clip: Clip, frame: number): ThumbPick => {
    const m = media.get(clip.mediaId!)!;
    const src = m.kind === 'image' ? 0 : Math.max(0, timelineToSource(clip, frame) / fps);
    return { path: m.path, kind: m.kind as 'video' | 'image', seconds: Math.round(src * 1000) / 1000 };
  };
  const picks = [pickAt(first, under[0] ? at : first.start)];
  for (const clip of inOrder) {
    if (picks.length >= max) break;
    const next = pickAt(clip, clip.start);
    if (!picks.some((p) => p.path === next.path)) picks.push(next);
  }
  return picks.slice(0, Math.max(0, max));
}

/** The steps of making a thumbnail from one picked file (the main process fills them in). */
export interface ThumbSteps<K> {
  /** The picked file as it is on disk now, or null when it is gone. */
  find(pick: ThumbPick): Promise<K | null>;
  /** The picture made of it before, or null. */
  cached(file: K): Promise<string | null>;
  /** May the project read this file without asking? */
  allowed(pick: ThumbPick, file: K): Promise<boolean>;
  /** Read the file and make the picture; null when it can't be read. */
  make(pick: ThumbPick, file: K): Promise<string | null>;
}

/**
 * A project's thumbnail from its picks, best first: the first file that is still there, that the
 * project may read without asking, and that gives a picture. A file that is gone, not allowed or
 * unreadable is passed over for the next one; a file that is not allowed is never read,
 * and a picture made of it for another project is not shown.
 */
export async function thumbFromPicks<K>(picks: readonly ThumbPick[], steps: ThumbSteps<K>): Promise<string | null> {
  for (const pick of picks.slice(0, MAX_THUMB_PICKS)) {
    const file = await steps.find(pick);
    if (!file) continue;
    if (!(await steps.allowed(pick, file))) continue;
    const cached = await steps.cached(file);
    if (cached) return cached;
    const made = await steps.make(pick, file);
    if (made) return made;
  }
  return null;
}

/** Bump when the thumbnail's look changes (size, quality), so old pictures are made again. */
export const HOME_THUMB_VERSION = 1;
/** The thumbnail fits in this box (a 9:16 project's is 270x480; 16:9 is 480x270). */
export const HOME_THUMB_BOX = 480;

/**
 * The cache key of a thumbnail: the file (its real path and its size-and-time stamp), the time in
 * it, the tone map's version (HDR footage is tone mapped) and this picture's version. The project
 * itself is not in it: saving the project without changing that frame keeps the picture.
 */
export function homeThumbKey(o: { real: string; stamp: string; seconds: number; toneVersion: number }): string {
  const ms = Math.round(o.seconds * 1000);
  return createHash('sha256').update(`home|v${HOME_THUMB_VERSION}|${o.real}|${o.stamp}|${ms}|tone${o.toneVersion}|${HOME_THUMB_BOX}`).digest('hex').slice(0, 32);
}

/** What Home knows of one project file (cached by its modified time and size). */
export interface ProjectMeta {
  path: string;
  mtimeMs: number;
  size: number;
  name: string;
  seconds: number | null;
  width: number | null;
  height: number | null;
  pick: ThumbPick | null;
  /** The pictures tried after `pick` when its file is gone or can't be read (thumbPicks), best first. */
  morePicks?: ThumbPick[];
  damaged: boolean;
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * What Home shows of a project file's text, read lightly (no full validation, so a
 * launch never spends long on big projects): the size, the length of the timeline shown when it was
 * saved and the thumbnail's frame. A file that is not a project is `damaged` (listed, so it can be
 * opened and offered its backup). Opening it still checks everything.
 */
export function metaFromText(path: string, text: string, st: { mtimeMs: number; size: number }): ProjectMeta {
  const base = { path, mtimeMs: st.mtimeMs, size: st.size, name: projectNameFromPath(path) };
  const damaged = { ...base, seconds: null, width: null, height: null, pick: null, damaged: true };
  let raw: { doc?: { settings?: Record<string, unknown>; clips?: unknown; tracks?: unknown; media?: unknown } };
  try {
    raw = JSON.parse(text);
  } catch {
    return damaged;
  }
  const d = raw?.doc;
  const s = d?.settings;
  if (!d || !s || !num(s.fps) || s.fps <= 0 || !num(s.width) || !num(s.height) || !Array.isArray(d.clips) || !Array.isArray(d.tracks) || !Array.isArray(d.media)) return damaged;
  let end = 0;
  for (const c of d.clips as Record<string, unknown>[]) {
    if (!c || !num(c.start)) continue;
    const len = num(c.length) ? c.length : num(c.out) && num(c.in) ? c.out - c.in : 0;
    end = Math.max(end, c.start + len);
  }
  const dir = dirname(path);
  const media = (d.media as Record<string, unknown>[]).filter((m) => m && typeof m.path === 'string').map((m) => ({ ...m, path: isAbsolute(m.path as string) ? (m.path as string) : join(dir, m.path as string) }));
  let pick: ThumbPick | null = null;
  let morePicks: ThumbPick[] = [];
  try {
    const picks = thumbPicks({ settings: s as unknown as Doc['settings'], clips: d.clips as Clip[], tracks: d.tracks as Doc['tracks'], media: media as unknown as Doc['media'] });
    pick = picks[0] ?? null;
    morePicks = picks.slice(1);
  } catch {
    pick = null;
    morePicks = [];
  }
  return { ...base, seconds: end / s.fps, width: s.width, height: s.height, pick, ...(morePicks.length ? { morePicks } : {}), damaged: false };
}

/** Read what Home shows of a project (see metaFromText). */
export async function readMeta(path: string): Promise<ProjectMeta | null> {
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) return null;
  if (st.size > MAX_PROJECT_BYTES) return { path, mtimeMs: st.mtimeMs, size: st.size, name: projectNameFromPath(path), seconds: null, width: null, height: null, pick: null, damaged: true };
  return metaFromText(path, await readFile(path, 'utf8'), st);
}

/** Bump when ProjectMeta's shape or meaning changes (older index files are read again from the projects). */
export const INDEX_VERSION = 2;

/**
 * The meta of every project, read again only when its file changed (modified time and size). With a
 * file, it is kept on disk too, so the next launch reads no unchanged project at all.
 */
export class ProjectIndex {
  private cache = new Map<string, ProjectMeta>();
  private loading: Promise<void> | null = null;
  private dirty = false;

  constructor(private readonly file: string | null = null) {}

  private load(): Promise<void> {
    this.loading ??= (async () => {
      if (!this.file) return;
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8')) as { version?: unknown; projects?: unknown };
        if (raw?.version !== INDEX_VERSION || !Array.isArray(raw.projects)) return;
        for (const m of raw.projects.slice(0, 4000) as ProjectMeta[]) {
          if (m && typeof m.path === 'string' && isAbsolute(m.path) && num(m.mtimeMs) && num(m.size) && typeof m.name === 'string') this.cache.set(m.path, m);
        }
      } catch {
        // No index yet, or unreadable: every project is read once.
      }
    })();
    return this.loading;
  }

  async meta(path: string): Promise<ProjectMeta | null> {
    await this.load();
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) {
      if (this.cache.delete(path)) this.dirty = true;
      return null;
    }
    const hit = this.cache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
    const m = await readMeta(path);
    if (m) this.cache.set(path, m);
    this.dirty = true;
    if (this.cache.size > 4000) this.cache.delete(this.cache.keys().next().value!);
    return m;
  }

  forget(path: string): void {
    if (this.cache.delete(path)) this.dirty = true;
  }

  /** Write what changed to the index file. */
  async save(): Promise<void> {
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    await writeFileAtomic(this.file, JSON.stringify({ version: INDEX_VERSION, projects: [...this.cache.values()] }), 0o600).catch(() => undefined);
  }
}

/**
 * The removable volume a path is on (/Volumes/X on macOS, /media/<user>/X, /run/media/<user>/X or
 * /mnt/X on Linux, the drive on Windows), or null for the main disk.
 */
export function volumeOf(path: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') {
    const m = /^([A-Za-z]:[\\/])/.exec(path) ?? /^(\\\\[^\\]+\\[^\\]+\\)/.exec(path);
    return m ? m[1] : null;
  }
  const p = path.split('/').filter(Boolean);
  if (platform === 'darwin') return p[0] === 'Volumes' && p.length > 2 ? `/${p.slice(0, 2).join('/')}` : null;
  if (p[0] === 'media' && p.length > 3) return `/${p.slice(0, 3).join('/')}`;
  if (p[0] === 'run' && p[1] === 'media' && p.length > 4) return `/${p.slice(0, 4).join('/')}`;
  if (p[0] === 'mnt' && p.length > 2) return `/${p.slice(0, 2).join('/')}`;
  return null;
}

/**
 * A recent project that can't be found: gone for good (forget it) when its folder is there, or its
 * volume is (or it was on the main disk); kept, shown as missing, when its drive is not connected.
 */
export async function recentIsGone(path: string): Promise<boolean> {
  if (await stat(dirname(path)).catch(() => null)) return true;
  const vol = volumeOf(path);
  return vol === null || (await stat(vol).catch(() => null)) !== null;
}

/** The folder of templates under the save folder (TEMPLATES_FOLDER in templates.ts): templates are not projects on Home. */
export const TEMPLATES_FOLDER_NAME = 'Templates';

type ListedRow = Omit<HomeProject, 'id' | 'thumb' | 'thumbPending'> & { pick: ThumbPick | null };

/**
 * The rows Home lists: projects in the save folder and in the recent list (realpaths, each once),
 * minus `hidden` (moved to the Trash, waiting for Undo). Rows have no id or thumbnail yet (the caller
 * adds them). A recent project that is gone for good is returned in `gone` (the caller drops it from
 * the list); one on a drive that is not connected is listed as `missing`.
 */
export async function listProjects(
  root: string,
  recent: readonly RecentEntry[],
  index: ProjectIndex,
  options: { hidden?: ReadonlySet<string>; limits?: ScanLimits } = {},
): Promise<{ rows: ListedRow[]; gone: string[]; truncated: boolean }> {
  const realRoot = await realpath(root).catch(() => root);
  // Recent entries name the real file; so does the scan, which follows no links (a project file that
  // is a link is listed through the recent list only, by its real path).
  const scan = await scanProjects(realRoot, options.limits);
  const opened = new Map<string, number>();
  const gone: string[] = [];
  const recentReal: string[] = [];
  const missing: ListedRow[] = [];
  for (const r of recent) {
    const real = await realpath(r.path).catch(() => null);
    if (!real) {
      if (await recentIsGone(r.path)) gone.push(r.path);
      else if (!options.hidden?.has(r.path)) {
        missing.push({ path: r.path, name: projectNameFromPath(r.path), folder: null, modified: 0, opened: r.opened, seconds: null, width: null, height: null, outside: true, missing: true, pick: null });
      }
      continue;
    }
    if (!opened.has(real)) opened.set(real, r.opened);
    recentReal.push(real);
  }
  const seen = new Set<string>();
  const rows: ListedRow[] = [...missing];
  // How many projects each folder holds: a project alone in a folder inside a series folder is in its
  // own folder even when its name differs (a project renamed from Home keeps the folder it did not make).
  const perDir = new Map<string, number>();
  for (const real of new Set([...scan.paths, ...recentReal])) perDir.set(dirname(real), (perDir.get(dirname(real)) ?? 0) + 1);
  // (Scanned paths are real already: the scan starts at the real save folder and follows no links.)
  for (const real of [...scan.paths, ...recentReal]) {
    if (seen.has(real) || options.hidden?.has(real)) continue;
    seen.add(real);
    const m = await index.meta(real);
    // Let other work run between projects (a launch with many new projects never holds the process).
    await new Promise((r) => setImmediate(r));
    if (!m) continue;
    const folder = seriesOf(realRoot, real, perDir.get(dirname(real)) === 1);
    const inside = real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
    rows.push({
      path: real,
      name: m.name,
      folder,
      modified: m.mtimeMs,
      opened: opened.get(real) ?? null,
      seconds: m.seconds,
      width: m.width,
      height: m.height,
      outside: !inside,
      ...(m.damaged ? { damaged: true } : {}),
      pick: m.pick,
    });
  }
  await index.save();
  return { rows: sortProjects(rows), gone, truncated: scan.truncated };
}

/** Rows as agents get them (list_projects): no ids or pictures, the last edit as a date. */
export function agentRows(
  rows: readonly Pick<HomeProject, 'name' | 'path' | 'folder' | 'seconds' | 'width' | 'height' | 'modified'>[],
  query?: string,
): { name: string; path: string; folder: string | null; seconds: number | null; width: number | null; height: number | null; edited: string }[] {
  return filterProjects(rows, query ?? '').map((r) => ({
    name: r.name,
    path: r.path,
    folder: r.folder,
    seconds: r.seconds === null ? null : Math.round(r.seconds * 100) / 100,
    width: r.width,
    height: r.height,
    edited: new Date(r.modified).toISOString(),
  }));
}

// ------------------------------------------------------------------ thumbnails

/** ffmpeg arguments for one small JPEG of `path` at `seconds` (a still: its picture). */
export function homeThumbArgs(path: string, seconds: number, still: boolean, out: string, formatWhitelist: string, toneMap: { filters: readonly string[]; global: readonly string[] } | null = null): string[] {
  if (!isAbsolute(path)) throw new Error('ffmpeg needs an absolute path.');
  const box = HOME_THUMB_BOX;
  const scale = `scale=w=${box}:h=${box}:force_original_aspect_ratio=decrease${toneMap?.filters.length ? ':force_divisible_by=2' : ''}:flags=bilinear`;
  const tm = toneMap?.filters.length ? `,${toneMap.filters.join(',')}` : '';
  return [
    '-hide_banner',
    '-nostats',
    '-v', 'error',
    '-nostdin',
    ...(toneMap?.global ?? []),
    '-protocol_whitelist', 'file',
    '-format_whitelist', formatWhitelist,
    // Seek before the input: fast (to the key frame before, then decoded to the exact time).
    ...(still ? [] : ['-ss', String(Math.max(0, seconds))]),
    '-i', `file:${path}`,
    '-an', '-sn', '-dn',
    '-vf', `${scale}${tm}`,
    '-frames:v', '1',
    '-q:v', '5',
    '-f', 'image2',
    out,
  ];
}

/** The thumbnail cached under `key`, as a data: URL, or null. */
export async function cachedHomeThumb(cacheDir: string, key: string): Promise<string | null> {
  try {
    const bytes = await readFile(join(cacheDir, `${key}.jpg`));
    return bytes.length ? `data:image/jpeg;base64,${bytes.toString('base64')}` : null;
  } catch {
    return null;
  }
}

/** Keep at most this many thumbnails (the oldest go first). */
export const MAX_HOME_THUMBS = 1000;

/** Store a thumbnail made in a temp file under its key (and keep the folder small). */
export async function storeHomeThumb(cacheDir: string, key: string, tmp: string): Promise<string | null> {
  const dst = join(cacheDir, `${key}.jpg`);
  await rename(tmp, dst).catch(() => undefined);
  const names = (await readdir(cacheDir).catch(() => [] as string[])).filter((n) => /^[0-9a-f]{32}\.jpg$/.test(n));
  if (names.length > MAX_HOME_THUMBS) {
    const dated = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(cacheDir, n)).catch(() => null))?.mtimeMs ?? 0 })));
    dated.sort((a, b) => a.t - b.t);
    for (const d of dated.slice(0, names.length - MAX_HOME_THUMBS)) if (d.n !== `${key}.jpg`) await rm(join(cacheDir, d.n), { force: true }).catch(() => undefined);
  }
  return cachedHomeThumb(cacheDir, key);
}

/** A temp file name for a thumbnail being made. */
export async function homeThumbTemp(cacheDir: string, key: string): Promise<string> {
  await mkdir(cacheDir, { recursive: true });
  return join(cacheDir, `.${key}.${randomBytes(4).toString('hex')}.tmp.jpg`);
}

// ------------------------------------------------------------------ Move to Trash, with Undo

/**
 * Projects moved to the Trash from Home wait `delayMs` before they really go, so Undo (the toast)
 * can stop it; until then Home leaves them out. `flush` does every waiting one now (Cutroom quits).
 * Undo after it went is refused (it is in the system Trash by then, where Put Back restores it).
 */
export class PendingTrash {
  private waiting = new Map<string, { path: string; timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>();

  constructor(
    private readonly trash: (path: string) => Promise<void>,
    private readonly delayMs: number,
    private readonly onDone: (path: string, error: unknown) => void = () => undefined,
  ) {}

  /** Paths waiting to go. */
  get paths(): Set<string> {
    return new Set([...this.waiting.values()].map((w) => w.path));
  }

  /** Move `path` to the Trash after the delay; returns the token Undo takes. */
  schedule(path: string): string {
    for (const [token, w] of this.waiting) if (w.path === path) return token;
    const token = randomBytes(9).toString('base64url');
    const run = async () => {
      if (!this.waiting.has(token)) return;
      this.waiting.delete(token);
      try {
        await this.trash(path);
        this.onDone(path, null);
      } catch (e) {
        this.onDone(path, e);
      }
    };
    const timer = setTimeout(() => void run(), this.delayMs);
    this.waiting.set(token, { path, timer, run });
    return token;
  }

  /** Undo: the project stays. False when it already went (or the token is unknown). */
  undo(token: string): boolean {
    const w = this.waiting.get(token);
    if (!w) return false;
    clearTimeout(w.timer);
    this.waiting.delete(token);
    return true;
  }

  /** The project was opened (Open…, a double-click, an agent): it stays. True when one was waiting. */
  cancelPath(path: string): boolean {
    for (const [token, w] of this.waiting) if (w.path === path) return this.undo(token);
    return false;
  }

  /** Everything waiting goes now. */
  async flush(): Promise<void> {
    const all = [...this.waiting.values()];
    for (const w of all) clearTimeout(w.timer);
    await Promise.all(all.map((w) => w.run()));
  }
}

/**
 * Home may act on a project's whole folder (Move to Trash, Rename, Duplicate) only when it is the
 * project's own folder (named like it, in the save folder or a series in it), holds no other project,
 * and Cutroom made it (`ours`: a project it saved). Never a series folder, a footage folder, or a
 * folder in a save folder set to the home folder that merely shares the project's name.
 */
export async function homeOwnsFolder(projectPath: string, projectsRoot: string, ours: boolean): Promise<boolean> {
  return ours && (await inOwnFolder(projectPath, projectsRoot)) && (await projectFilesIn(dirname(projectPath))) === 1;
}

/**
 * What goes to the Trash for a project. Its own folder (with its media) only when it is one (named
 * like it, in the save folder or a series in it, holding no other project) AND Cutroom made it
 * (`ours`: a saved project): never a series folder, a footage folder or a save folder set to the home
 * folder. Otherwise the file, the hidden files Cutroom keeps next to it, and its media/ folder when no
 * other project is in that folder and it is not the save folder itself.
 */
export async function trashTargets(projectPath: string, projectsRoot: string, ours: boolean): Promise<string[]> {
  const dir = dirname(projectPath);
  if (await homeOwnsFolder(projectPath, projectsRoot, ours)) {
    const info = await lstat(dir).catch(() => null);
    if (info?.isDirectory()) return [dir];
  }
  const base = basename(projectPath);
  const out = [projectPath];
  for (const side of [`.${base}.bak`, `.${base}.draft`]) if (await lstat(join(dir, side)).catch(() => null)) out.push(join(dir, side));
  // Its media/ folder only when no other project is in that folder, and never the save folder's own.
  const media = join(dir, 'media');
  const [realDir, realRoot] = await Promise.all([realpath(dir).catch(() => dir), realpath(projectsRoot).catch(() => projectsRoot)]);
  if (realDir !== realRoot && (await projectFilesIn(dir)) === 1 && (await lstat(media).catch(() => null))?.isDirectory()) out.push(media);
  return out;
}

// ------------------------------------------------------------------ Rename and Duplicate from Home

/** Files Cutroom keeps next to a project that a copy never takes (the lock, the backup, a draft, half-written temp files). */
function sideFile(name: string): boolean {
  return /^\..+\.cutroom(\.json)?\.(lock|bak|draft)$/i.test(name) || /\.tmp$/i.test(name) || name === '.DS_Store';
}

/**
 * Rename a project from Home (it is not open): its file takes the first free place with that name,
 * and its own folder too when Cutroom made it (`ours`; see trashTargets); the name inside follows.
 */
export async function renameProjectAt(path: string, asked: string, projectsRoot: string, ours = true): Promise<{ path: string; name: string; moved: Moved }> {
  const name = safeProjectName(asked);
  if (!name) throw new CommandError('A project name needs at least one letter or number.');
  const place = await freePlace(path, name, projectsRoot, { ownFolder: await homeOwnsFolder(path, projectsRoot, ours) });
  const moved = await moveProject(path, place.path);
  // The name inside follows the file (opening does the same); Cutroom no longer names it after a video.
  const { file } = parseProject(moved.path, await readFile(moved.path, 'utf8'));
  const settings = { ...file.doc.settings, name: place.name };
  delete settings.autoName;
  await writeProject(moved.path, { ...file, doc: { ...file.doc, settings } }, { create: false });
  return { path: moved.path, name: place.name, moved };
}

/** Bytes of the files under a folder (links not followed), and how many; stops counting at `cap` files. */
async function treeBytes(dir: string, cap = 100_000): Promise<number> {
  let total = 0;
  let files = 0;
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [] as Dirent[])) {
      if (files > cap) return;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        files += 1;
        total += (await lstat(p).catch(() => null))?.size ?? 0;
      }
    }
  };
  await walk(dir);
  return total;
}

/** Room a copy always leaves free on the disk. */
const COPY_FREE_MARGIN = 512 * 1024 ** 2;

/**
 * Duplicate a project from Home: "<Name> copy" next to it. A project in its own folder that Cutroom
 * made (`ours`) is copied with its folder (media too), so the copy keeps working when the original is
 * deleted: as a clone where the disk can (APFS, Btrfs, ReFS: no room taken), else a plain copy when
 * the disk has room for it. Any other project file gets a copy next to it (its media stays where it
 * is). A copy that fails half way is removed. The copy keeps the edits and History; the name is its own.
 */
export async function duplicateProjectAt(path: string, projectsRoot: string, ours = true): Promise<{ path: string; name: string }> {
  const { file } = parseProject(path, await readFile(path, 'utf8'));
  const base = `${projectNameFromPath(path)} copy`;
  const own = await homeOwnsFolder(path, projectsRoot, ours);
  let target: string;
  let name: string;
  // What to remove if the copy fails half way.
  let made: string;
  if (own) {
    // A sibling folder in the same place (the save folder, or the series folder).
    const place = await freePlace(null, base, dirname(dirname(path)));
    target = place.path;
    name = place.name;
    made = dirname(target);
  } else {
    const place = await freePlace(path, base, projectsRoot, { ownFolder: false });
    target = place.path;
    name = place.name;
    made = target;
  }
  try {
    if (own) {
      const src = dirname(path);
      const options = {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
        filter: (p: string) => p === src || !(sideFile(basename(p)) || (dirname(p) === src && isProjectFileName(basename(p)))),
      };
      try {
        await cp(src, made, { ...options, mode: constants.COPYFILE_FICLONE_FORCE });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw e;
        // No clones on this disk: a plain copy, when there is room for it.
        await rm(made, { recursive: true, force: true });
        const need = await treeBytes(src);
        const fs = await statfs(dirname(made));
        if (need + COPY_FREE_MARGIN > fs.bavail * fs.bsize) throw new CommandError(`There is not enough free space to copy this project (it needs ${(need / 1024 ** 3).toFixed(1)} GB).`);
        await cp(src, made, options);
      }
    }
    const settings = { ...file.doc.settings, name };
    delete settings.autoName;
    const copy: ProjectFile = { ...file, doc: { ...file.doc, settings } };
    // (Media paths are absolute in memory; inside the new folder they are written relative to it.)
    const moved = own ? { from: dirname(path), to: dirname(target) } : null;
    const relocated: ProjectFile = moved
      ? { ...copy, doc: { ...copy.doc, media: copy.doc.media.map((m) => ({ ...m, path: inFolder(m.path, moved), proxy: m.proxy ? { ...m.proxy, path: inFolder(m.proxy.path, moved) } : null })) } }
      : copy;
    await writeProject(target, relocated, { backup: false, create: own });
  } catch (e) {
    await rm(made, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
  return { path: target, name };
}

/** A path under `from` moved under `to`. */
function inFolder(p: string, m: { from: string; to: string }): string {
  for (const sep of ['/', '\\']) if (p.startsWith(m.from + sep)) return m.to + p.slice(m.from.length);
  return p;
}

