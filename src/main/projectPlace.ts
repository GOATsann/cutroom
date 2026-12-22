/**
 * Where a project's file lives, and moving it when the project is renamed.
 *
 * A project made by Cutroom lives in a folder of its own in the projects folder:
 * <projects>/<Name>/<Name>.cutroom (with media/ next to it). That is the project's "own
 * folder": renaming the project renames the folder and the file. A project opened from
 * anywhere else stays where it is: renaming it renames only the file, in its folder.
 *
 * Media inside the folder is stored relative to it (projectFiles.ts), so it keeps working
 * after the folder moves; the editor moves the absolute paths it holds in memory too
 * (Editor.relocate).
 */
import { link, lstat, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { nameCandidates, safeProjectName, UNTITLED } from '../core/projectName';
import { CommandError } from '../core/commands';
import { PROJECT_EXT, MEDIA_FOLDER_NAME, backupPathFor, draftPathFor, parseProject } from './projectFiles';
import { isEmptyProject } from '../core/projectName';

/** "Trip" for Trip.cutroom (and for the older Trip.cutroom.json). */
export function fileStem(path: string): string {
  return basename(path).replace(/\.cutroom(\.json)?$/i, '');
}

/** Something is at this path (a file, a folder, or a link, even one that points nowhere). */
async function present(p: string): Promise<boolean> {
  return (await lstat(p).catch(() => null)) !== null;
}

/** Two paths name the same file or folder (on a disk that ignores case, "Trip" and "trip" do). */
async function sameEntry(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([lstat(a).catch(() => null), lstat(b).catch(() => null)]);
  if (!sa || !sb) return false;
  if (sa.ino && sb.ino) return sa.ino === sb.ino && sa.dev === sb.dev;
  const [ra, rb] = await Promise.all([realpath(a).catch(() => a), realpath(b).catch(() => b)]);
  return ra === rb;
}

/**
 * The project's own folder: its folder is in the projects folder (or in a folder in it: a
 * series) and has the project's name ("<projects>/Trip/Trip.cutroom",
 * "<projects>/Travel/Trip/Trip.cutroom"). Only then does a rename rename the folder too.
 */
export async function inOwnFolder(projectPath: string, projectsRoot: string): Promise<boolean> {
  const dir = dirname(projectPath);
  if (basename(dir) !== fileStem(projectPath)) return false;
  const [parent, root] = await Promise.all([realpath(dirname(dir)).catch(() => null), realpath(projectsRoot).catch(() => null)]);
  if (parent === null || root === null) return false;
  if (parent === root) return true;
  // In a folder inside the projects folder (a series), only a folder holding no other project
  // is one project's own (a series folder named like one of its projects is not).
  return parent.startsWith(root.endsWith(sep) ? root : root + sep) && (await projectFilesIn(dir)) === 1;
}

/** How many project files a folder holds (not hidden). */
export async function projectFilesIn(dir: string): Promise<number> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => !n.startsWith('.') && /\.cutroom(\.json)?$/i.test(n)).length;
}

export interface Place {
  /** The project file. */
  path: string;
  /** The name it has there ("Trip 2" when "Trip" was taken). */
  name: string;
  /** What had the name asked for, when it was taken: another project, or something else (a folder, a file). */
  clash: 'project' | 'folder' | null;
}

/** Is there a Cutroom project at this path, or in this folder under its own name? */
async function holdsProject(p: string): Promise<boolean> {
  const st = await lstat(p).catch(() => null);
  if (!st) return false;
  if (st.isFile()) return /\.cutroom(\.json)?$/i.test(p);
  if (!st.isDirectory()) return false;
  const names = await readdir(p).catch(() => [] as string[]);
  return names.some((n) => /\.cutroom(\.json)?$/i.test(n) && !n.startsWith('.'));
}

/**
 * Where a project named `asked` goes: a new project (current null) or one in its own folder
 * gets <projects>/<Name>/<Name>.cutroom; any other project <its folder>/<Name>.cutroom. A
 * name is taken when anything is there (a file, a folder, a link, even a broken one), and for a
 * project in its own folder also when its folder holds a file with that name (a copy saved next
 * to it: if the folder can't be renamed, the file is renamed in it). Taken names get a number
 * ("Name 2"). The project itself never counts as taken (so "trip" to "Trip" is a rename).
 */
export async function freePlace(current: string | null, asked: string, projectsRoot: string, options: { ownFolder?: boolean } = {}): Promise<Place> {
  const name = safeProjectName(asked);
  if (!name) throw new CommandError('A project name needs at least one letter or number.');
  // `ownFolder: false`: treat it as a loose file (Home, for a folder Cutroom did not make).
  const own = current === null || (options.ownFolder ?? (await inOwnFolder(current, projectsRoot)));
  // A project in its own folder moves within the folder that holds it (the projects folder, or a series in it).
  const home = current === null ? projectsRoot : dirname(dirname(current));
  const where = (n: string) => (own ? join(home, n, `${n}.${PROJECT_EXT}`) : join(dirname(current!), `${n}.${PROJECT_EXT}`));
  const taken = async (n: string): Promise<string | null> => {
    const spots = own ? [join(home, n), ...(current ? [join(dirname(current), `${n}.${PROJECT_EXT}`)] : [])] : [where(n)];
    for (const spot of spots) {
      if (!(await present(spot))) continue;
      if (current && (await sameEntry(spot, own && spot === join(home, n) ? dirname(current) : current))) continue;
      return spot;
    }
    return null;
  };
  let clash: Place['clash'] = null;
  for (const n of nameCandidates(name)) {
    const spot = await taken(n);
    if (!spot) return { path: where(n), name: n, clash };
    if (n === name) clash = (await holdsProject(spot)) ? 'project' : 'folder';
  }
  throw new CommandError('Every name like this one is taken. Pick another name.');
}

/** The place for a new project: "Untitled", or the first free "Untitled N". */
export function newProjectPlace(projectsRoot: string, name = UNTITLED): Promise<Place> {
  return freePlace(null, name, projectsRoot);
}

export interface Moved {
  /** Where the project file is now. */
  path: string;
  /** The folder moved (an own-folder rename): media paths under `from` are now under `to`. */
  folder: { from: string; to: string } | null;
}

/** Codes a folder rename gets while something holds a file in it open (Windows), or across disks. */
const FOLDER_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES', 'EXDEV']);

/** Something is already where a move would go: the caller picks the next free name. */
export class PlaceTakenError extends Error {
  code = 'EEXIST';
}

/**
 * Move a file to `to`, never replacing anything there: a hard link (which fails when `to`
 * exists) and then the old name goes. A rename that only changes case (one file on a disk that
 * ignores case) is a plain rename; where links are not possible (some network and FAT disks) it
 * checks right before renaming.
 */
async function moveFileNoReplace(from: string, to: string): Promise<void> {
  if (from === to) return;
  if (await sameEntry(from, to)) {
    await rename(from, to);
    return;
  }
  try {
    await link(from, to);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new PlaceTakenError(`${basename(to)} is there already.`);
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EXDEV' && code !== 'EMLINK') throw e;
    if (await present(to)) throw new PlaceTakenError(`${basename(to)} is there already.`);
    await rename(from, to);
    return;
  }
  await unlink(from);
}

/**
 * Move a project file (and its backup and draft) to `to`, never replacing anything. When the
 * folder changes too (an own-folder rename), the whole folder is renamed: media, derived files and
 * the backup go with it; it is checked right before (a folder can't be moved without that risk on
 * every system) and a folder that is there already stops it. If the folder can't be renamed (a file
 * in it is open elsewhere, as Windows can refuse), only the file is renamed, in its folder, and only
 * when that name is free there. Throws PlaceTakenError when something is in the way.
 */
export async function moveProject(from: string, to: string): Promise<Moved> {
  if (from === to) return { path: from, folder: null };
  const fromDir = dirname(from);
  let dir = fromDir;
  let folder: Moved['folder'] = null;
  if (dirname(to) !== fromDir) {
    const toDir = dirname(to);
    if ((await present(toDir)) && !(await sameEntry(toDir, fromDir))) throw new PlaceTakenError(`${basename(toDir)} is there already.`);
    try {
      await rename(fromDir, toDir);
      dir = toDir;
      folder = { from: fromDir, to: toDir };
    } catch (e) {
      const code = String((e as NodeJS.ErrnoException).code);
      if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new PlaceTakenError(`${basename(toDir)} is there already.`);
      if (!FOLDER_BUSY.has(code)) throw e;
      // Keep the folder; rename the file in it (below, never over another file).
    }
  }
  const src = join(dir, basename(from));
  const dst = join(dir, basename(to));
  if (src !== dst) {
    try {
      await moveFileNoReplace(src, dst);
    } catch (e) {
      // Put the folder back, so nothing is left half moved.
      if (folder) await rename(folder.to, folder.from).catch(() => undefined);
      throw e;
    }
    // The backup and the draft go with it, never over files already there. A backup already at the
    // new name belongs to some other file that had that name once: it is moved aside first (kept,
    // with ".old" after it), so this project's backup is its own and the orphan is never overwritten.
    if (await present(backupPathFor(dst))) await moveAside(backupPathFor(dst)).catch(() => undefined);
    await moveFileNoReplace(backupPathFor(src), backupPathFor(dst)).catch(() => undefined);
    await moveFileNoReplace(draftPathFor(src), draftPathFor(dst)).catch(() => undefined);
  }
  return { path: dst, folder };
}

/** Rename a file to the first free "<path>.old", "<path>.old-2"... (never over anything). */
async function moveAside(path: string): Promise<string> {
  for (let n = 1; n < 1000; n += 1) {
    const to = n === 1 ? `${path}.old` : `${path}.old-${n}`;
    try {
      await moveFileNoReplace(path, to);
      return to;
    } catch (e) {
      if (!(e instanceof PlaceTakenError)) throw e;
    }
  }
  throw new PlaceTakenError(`No free name to keep ${basename(path)}.`);
}

/** What Cutroom itself puts in a new project's folder (anything else keeps the folder). */
function oursInFolder(projectFile: string, name: string): boolean {
  const base = basename(projectFile);
  return (
    name === base ||
    name === `.${base}.bak` ||
    name === `.${base}.lock` ||
    name === `.${base}.draft` ||
    name === MEDIA_FOLDER_NAME ||
    name === '.DS_Store' ||
    /^\..+\.cutroom(\.bak)?\.[0-9a-f]{12}\.tmp$/i.test(name)
  );
}

/**
 * Remove a new project that never had anything in it (closing one leaves nothing
 * behind). The caller decides it is such a project (created in this session, still named by
 * Cutroom, nothing ever done to it, no copy saved); this checks the disk agrees, then moves it to
 * the Trash (`trash`: Electron's shell.trashItem), so it can always be recovered:
 * - the project is in its own folder in the projects folder, and that folder is a real folder
 *   (not a link);
 * - the file is a regular file with the size and modified time this window last wrote, and read
 *   again it is still empty: no media, clips or comments, no History, named by Cutroom;
 * - the whole folder goes when it holds only what Cutroom put there (and an empty media folder);
 *   otherwise only the project file and its backup go, and everything else stays.
 * The caller holds the project's lock until this is done. Returns what went to the Trash.
 */
export async function removeEmptyProject(
  path: string,
  projectsRoot: string,
  expect: { mtimeMs: number; size: number } | null,
  trash: (p: string) => Promise<void>,
): Promise<string[]> {
  if (!expect || !(await inOwnFolder(path, projectsRoot))) return [];
  const dir = dirname(path);
  const dirInfo = await lstat(dir).catch(() => null);
  if (!dirInfo?.isDirectory()) return [];
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.mtimeMs !== expect.mtimeMs || info.size !== expect.size) return [];
  let doc;
  try {
    doc = parseProject(path, await readFile(path, 'utf8')).file;
  } catch {
    return [];
  }
  if (!isEmptyProject(doc.doc) || doc.history.length > 0 || !doc.doc.settings.autoName) return [];
  const names = await readdir(dir).catch(() => null);
  if (!names) return [];
  const media = join(dir, MEDIA_FOLDER_NAME);
  const mediaEmpty = async () => {
    const inside = await readdir(media).catch(() => null);
    if (inside === null) return !(await present(media));
    if (inside.length === 0) return true;
    return inside.length === 1 && inside[0] === 'derived' && (await readdir(join(media, 'derived')).catch(() => ['x'])).length === 0;
  };
  if (names.every((n) => oursInFolder(path, n)) && (await mediaEmpty())) {
    await trash(dir);
    return [dir];
  }
  await trash(path);
  const gone = [path];
  if (await present(backupPathFor(path))) {
    await trash(backupPathFor(path)).catch(() => undefined);
    gone.push(backupPathFor(path));
  }
  return gone;
}
