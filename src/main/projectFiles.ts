import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ProjectFileError, validateProjectFile } from '../core/validate';
import type { ProjectFile } from '../core/types';
import { MAX_PROJECT_FILE_BYTES } from '../core/timelineChecks';
import { writeFileAtomic } from './atomicWrite';

export const PROJECT_FILE_NAME = 'project.cutroom.json';
/** The project file's extension (JSON inside). Older ".cutroom.json" files open as before. */
export const PROJECT_EXT = 'cutroom';
export const MEDIA_FOLDER_NAME = 'media';
/** Refuse to parse project files larger than this (a big real project is a few MB). */
/** The same limit the editor keeps every change within (core: MAX_PROJECT_FILE_BYTES), so a saved project always opens. */
export const MAX_PROJECT_BYTES = MAX_PROJECT_FILE_BYTES;

/** A name that is safe as a file name on every system (no path characters, no control characters). */
function safeFileStem(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 100)
    .trim();
}

/**
 * The file name Save As suggests: the project's name (the name it was given,
 * or the name of the file or folder it was saved as), else the first video's
 * name, else "Untitled", always ending in ".cutroom" (".cutroom.json" files still open).
 */
export function suggestedProjectFileName(
  doc: { settings: { name: string }; media: { kind: string; name: string }[] },
  currentPath: string | null,
): string {
  const candidates: string[] = [];
  const given = doc.settings.name?.trim();
  if (given && given !== 'Untitled') candidates.push(given);
  if (currentPath) {
    const file = currentPath.split(/[\\/]/).pop() ?? '';
    const stem = file.replace(/\.cutroom(\.json)?$/i, '');
    if (stem && stem.toLowerCase() !== 'project') candidates.push(stem);
    const folder = currentPath.split(/[\\/]/).slice(-2, -1)[0];
    if (folder) candidates.push(folder);
  }
  const video = doc.media.find((m) => m.kind === 'video');
  if (video) candidates.push(video.name.replace(/\.[^.]+$/, ''));
  const stem = candidates.map(safeFileStem).find(Boolean) ?? 'Untitled';
  return `${stem}.${PROJECT_EXT}`;
}

/** Paths inside the project folder are stored relative (with forward slashes) so the folder can move. */
function toStoredPath(projectDir: string, absPath: string): string {
  const rel = relative(projectDir, absPath);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  return absPath;
}

function fromStoredPath(projectDir: string, stored: string): string {
  return isAbsolute(stored) ? resolve(stored) : resolve(projectDir, stored);
}

/**
 * The one backup kept next to a project file: ".<file>.bak", hidden like the
 * lock file. It holds the project as it was before the latest write.
 */
export function backupPathFor(projectPath: string): string {
  return join(dirname(projectPath), `.${basename(projectPath)}.bak`);
}

/**
 * Caption text being typed and not yet committed: ".<file>.draft", next to the
 * project, so a crash while typing loses at most about a second of it.
 */
export function draftPathFor(projectPath: string): string {
  return join(dirname(projectPath), `.${basename(projectPath)}.draft`);
}

/**
 * Keep the project file as it is now as the backup, before it is replaced. Callers only write
 * over a file they read (and checked) or wrote themselves, so the backup is always a good
 * project: if the new write goes wrong, the one before it is still there. The copy is made
 * next to the backup and renamed over it, so the backup itself is never half written.
 */
export async function backupProject(path: string): Promise<void> {
  const bak = backupPathFor(path);
  const tmp = `${bak}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // A clone where the disk can (instant on APFS, Btrfs, ReFS), else a plain copy.
    await copyFile(path, tmp, constants.COPYFILE_FICLONE);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; // no file yet: nothing to keep
    throw e;
  }
  try {
    await rename(tmp, bak);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/**
 * Validate, then write atomically: a fresh temp file (exclusive create), fsync,
 * rename over the target. The temp file is removed if anything fails. The file
 * as it was is kept as the backup first (see backupProject); `backup: false` skips that.
 */
export async function writeProject(path: string, file: ProjectFile, options: { backup?: boolean; create?: boolean } = {}): Promise<void> {
  const clean = validateProjectFile(file);
  const dir = dirname(path);
  // A new file gets its folder and media/; an existing project's folder is never made again
  // (`create: false`: a folder moved or deleted meanwhile is a problem to report).
  if (options.create !== false) await mkdir(join(dir, MEDIA_FOLDER_NAME), { recursive: true });
  const stored: ProjectFile = {
    ...clean,
    doc: {
      ...clean.doc,
      media: clean.doc.media.map((m) => ({
        ...m,
        path: toStoredPath(dir, m.path),
        proxy: m.proxy ? { ...m.proxy, path: toStoredPath(dir, m.proxy.path) } : null,
      })),
    },
  };
  const text = JSON.stringify(stored, null, 2) + '\n';
  if (options.backup !== false) await backupProject(path);
  await writeFileAtomic(path, text, 0o644, { makeFolder: options.create !== false });
}

export interface ReadProject {
  path: string;
  /** Validated project with media paths made absolute (not yet trusted). */
  file: ProjectFile;
}

export async function readProject(path: string): Promise<ReadProject> {
  const info = await stat(path);
  if (!info.isFile()) throw new ProjectFileError('This is not a file.');
  if (info.size > MAX_PROJECT_BYTES) throw new ProjectFileError('This project file is too large to open.');
  return parseProject(path, await readFile(path, 'utf8'));
}

/** A project from the text of its file (read once by the caller), as if it were at `path`. */
export function parseProject(path: string, text: string): ReadProject {
  if (text.length > MAX_PROJECT_BYTES) throw new ProjectFileError('This project file is too large to open.');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProjectFileError('This is not a Cutroom project file (it is not valid JSON).');
  }
  const clean = validateProjectFile(raw);
  const dir = dirname(path);
  const media = clean.doc.media.map((m) => ({
    ...m,
    path: fromStoredPath(dir, m.path),
    proxy: m.proxy ? { ...m.proxy, path: fromStoredPath(dir, m.proxy.path) } : null,
  }));
  return { path, file: { ...clean, doc: { ...clean.doc, media } } };
}

/**
 * Temp files a write left behind when Cutroom was killed half way (".Trip.cutroom.1a2b3c4d5e6f.tmp",
 * ".Trip.cutroom.bak.1a2b3c4d5e6f.tmp"), older than `olderThanMs` (so a write running now in
 * another process is never touched). Removes them; returns how many.
 */
export async function cleanLeftoverTemps(dir: string, olderThanMs = 60_000, now = Date.now()): Promise<number> {
  let n = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!/^\..+\.cutroom(\.json)?(\.bak)?\.[0-9a-f]{12}\.tmp$/i.test(name)) continue;
    const p = join(dir, name);
    const st = await lstat(p).catch(() => null);
    if (!st?.isFile() || now - st.mtimeMs < olderThanMs) continue;
    await unlink(p).then(() => (n += 1)).catch(() => undefined);
  }
  return n;
}
