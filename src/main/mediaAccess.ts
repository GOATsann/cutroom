import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';
import { writeFileAtomic } from './atomicWrite';

/**
 * Which files the preview may read. A file is readable only after a user
 * action: picking it in the import dialog, dropping it on the window, saving
 * the project that uses it, or confirming the "trust these files" prompt.
 * Paths are real paths (symlinks resolved), only media file types are ever
 * allowed, and stored trust is tied to the file's identity (device, inode and
 * size), so a different file later put at the same path is not trusted.
 * The content of a project file never grants access by itself.
 */

// HEIC / HEIF photos (heic, heif, hif) are shown and exported from a display copy: src/main/heif.ts.
export const MEDIA_EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'flac', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'heif', 'hif'];
export const MEDIA_FOLDER_NAME = 'media';

export function hasMediaExtension(path: string): boolean {
  return MEDIA_EXTENSIONS.includes(extname(path).slice(1).toLowerCase());
}

/**
 * Real path of an absolute path to an existing regular media file, or null.
 * Both the given name and the real file must have a media extension.
 */
export async function resolveMediaFile(path: string): Promise<string | null> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return null;
  if (!hasMediaExtension(path)) return null;
  try {
    const real = await realpath(path);
    if (!hasMediaExtension(real)) return null;
    const info = await stat(real);
    return info.isFile() ? real : null;
  } catch {
    return null;
  }
}

export interface FileId {
  /** The disk's number. macOS (and some Linux setups) give a disk a new one at every restart. */
  dev: number;
  ino: number;
  size: number;
  /** When the file was made (whole ms). With it, the same file is known again after a restart. */
  born?: number;
}

/** The same file: same place on the same disk and same size. A disk with a new number is the same when the file was also made at the same moment. */
function sameFile(a: FileId, b: FileId): boolean {
  return a.ino === b.ino && a.size === b.size && (a.dev === b.dev || (a.born !== undefined && a.born === b.born));
}

export async function fileIdentity(real: string): Promise<FileId | null> {
  try {
    const s = await stat(real);
    const born = Math.floor(s.birthtimeMs);
    return { dev: s.dev, ino: s.ino, size: s.size, ...(born > 0 ? { born } : {}) };
  } catch {
    return null;
  }
}

/** Changes when the file's content may have changed: used to give the preview a fresh URL. */
export async function fileStamp(real: string): Promise<string> {
  try {
    const s = await stat(real);
    return `${s.size}-${Math.floor(s.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

/** True when `real` lies inside the real folder `realDir`. */
export function isInside(realDir: string, real: string): boolean {
  const base = realDir.endsWith(sep) ? realDir : realDir + sep;
  return real.startsWith(base);
}

/** Names shown in prompts: control and bidirectional-override characters become "?". */
export function displayPath(p: string): string {
  // eslint-disable-next-line no-control-regex
  return p.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '?');
}

export interface ProjectMediaCheck {
  /** Absolute path as the project names it (relative paths resolved against the project folder). */
  path: string;
  /** Real path if the file exists and is media; null otherwise. */
  real: string | null;
  /** Inside the project folder after resolving symlinks. */
  inside: boolean;
  /** Inside the project's own media/ folder after resolving symlinks. */
  inMediaFolder: boolean;
  /** The named path is (or goes through) a symlink. */
  viaLink: boolean;
}

/** Sort a project's media into files in its media/ folder, elsewhere in its folder, outside it, and missing. */
export async function checkProjectMedia(projectDir: string, paths: string[]): Promise<ProjectMediaCheck[]> {
  let realDir: string;
  try {
    realDir = await realpath(projectDir);
  } catch {
    realDir = projectDir;
  }
  const mediaDir = join(realDir, MEDIA_FOLDER_NAME);
  const out: ProjectMediaCheck[] = [];
  for (const path of paths) {
    const real = await resolveMediaFile(path);
    let viaLink = false;
    if (real) {
      viaLink = real !== resolve(path);
      try {
        viaLink ||= (await lstat(path)).isSymbolicLink();
      } catch {
        // missing: not a link
      }
    }
    out.push({
      path,
      real,
      inside: real !== null && isInside(realDir, real),
      inMediaFolder: real !== null && isInside(mediaDir, real),
      viaLink,
    });
  }
  return out;
}

export class MediaAccess {
  private allowed = new Set<string>();

  /** Allow a real path (as returned by resolveMediaFile). */
  grant(real: string): void {
    if (hasMediaExtension(real)) this.allowed.add(real);
  }

  /** Forget every grant (Settings > Forget trusted files). */
  clear(): void {
    this.allowed.clear();
  }

  /** May this requested path be served? Resolves symlinks and re-checks the type. */
  async check(requested: string): Promise<string | null> {
    const real = await resolveMediaFile(requested);
    return real && this.allowed.has(real) ? real : null;
  }

  has(real: string): boolean {
    return this.allowed.has(real);
  }

  /**
   * A project folder was renamed: files granted inside it are the same files,
   * so they stay readable under the new folder's path. (Real paths, as grants are kept.)
   */
  move(fromDir: string, toDir: string): void {
    if (!fromDir || !toDir || fromDir === toDir) return;
    for (const p of [...this.allowed]) {
      if (p.startsWith(fromDir + sep)) {
        this.allowed.delete(p);
        this.allowed.add(toDir + p.slice(fromDir.length));
      }
    }
  }
}

interface TrustedFile extends FileId {
  path: string;
  /** Real path of the project this trust belongs to; null for files you imported yourself. */
  project: string | null;
}

const MAX_ENTRIES = 20_000;

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * What you have allowed, kept in the app's own data folder:
 * - files you imported (any project) or trusted for one project,
 * - project folders you trusted (for media elsewhere in those folders),
 * - project files Cutroom saved (their folder's media is yours).
 */
export class TrustStore {
  private files: TrustedFile[] = [];
  private folders = new Set<string>();
  private savedProjects = new Set<string>();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'));
      if (raw?.version !== 2) return; // older or unknown format: start fresh (asks again)
      for (const f of Array.isArray(raw.files) ? raw.files.slice(0, MAX_ENTRIES) : []) {
        if (typeof f?.path === 'string' && isAbsolute(f.path) && hasMediaExtension(f.path) && isNum(f.dev) && isNum(f.ino) && isNum(f.size)) {
          const project = typeof f.project === 'string' && isAbsolute(f.project) ? f.project : null;
          this.files.push({ path: f.path, dev: f.dev, ino: f.ino, size: f.size, ...(isNum(f.born) && f.born > 0 ? { born: f.born } : {}), project });
        }
      }
      for (const d of Array.isArray(raw.folders) ? raw.folders.slice(0, MAX_ENTRIES) : []) if (typeof d === 'string' && isAbsolute(d)) this.folders.add(d);
      for (const p of Array.isArray(raw.savedProjects) ? raw.savedProjects.slice(0, MAX_ENTRIES) : []) if (typeof p === 'string' && isAbsolute(p)) this.savedProjects.add(p);
    } catch {
      // No store yet, or unreadable: start empty.
    }
  }

  get count(): number {
    return this.files.length + this.folders.size + this.savedProjects.size;
  }

  hasFile(real: string, id: FileId | null, project: string | null): boolean {
    if (!id) return false;
    const f = this.files.find((x) => x.path === real && sameFile(x, id) && (x.project === null || x.project === project));
    if (!f) return false;
    // Kept up to date: the disk's number now, and the time an older version did not keep.
    if (f.dev !== id.dev || (f.born === undefined && id.born !== undefined)) {
      f.dev = id.dev;
      if (id.born !== undefined) f.born = id.born;
      this.saveSoon();
    }
    return true;
  }

  private saving: Promise<void> | null = null;

  /** One save for all the entries brought up to date together. */
  private saveSoon(): void {
    this.saving ??= Promise.resolve()
      .then(() => {
        this.saving = null;
        return this.save();
      })
      .catch(() => undefined);
  }

  hasFolder(realDir: string): boolean {
    return this.folders.has(realDir);
  }

  isSavedProject(realProjectFile: string): boolean {
    return this.savedProjects.has(realProjectFile);
  }

  async addFiles(entries: { real: string; id: FileId | null }[], project: string | null): Promise<void> {
    let changed = false;
    for (const { real, id } of entries) {
      if (!id || !hasMediaExtension(real) || this.hasFile(real, id, project)) continue;
      this.files = this.files.filter((f) => !(f.path === real && f.project === project));
      this.files.push({ path: real, ...id, project });
      changed = true;
    }
    if (this.files.length > MAX_ENTRIES) this.files = this.files.slice(-MAX_ENTRIES);
    if (changed) await this.save();
  }

  async addFolder(realDir: string): Promise<void> {
    if (this.folders.has(realDir)) return;
    this.folders.add(realDir);
    await this.save();
  }

  async addSavedProject(realProjectFile: string): Promise<void> {
    if (this.savedProjects.has(realProjectFile)) return;
    this.savedProjects.add(realProjectFile);
    await this.save();
  }

  /**
   * A project was renamed: what was trusted for it moves with it, so a rename
   * neither loses trust nor adds entries. Its saved-project entry, folders at or under its old
   * folder (when the folder moved), and files trusted for it (and their paths, when they were in
   * the moved folder) are rewritten in place. Real paths.
   */
  async moveProject(fromFile: string, toFile: string, folder: { from: string; to: string } | null): Promise<void> {
    if (fromFile === toFile && !folder) return;
    const moved = (p: string) => (folder && (p === folder.from || p.startsWith(folder.from + sep)) ? folder.to + p.slice(folder.from.length) : p);
    let changed = false;
    if (this.savedProjects.delete(fromFile)) {
      this.savedProjects.add(toFile);
      changed = true;
    }
    if (folder) {
      const next = new Set([...this.folders].map(moved));
      if ([...next].some((d) => !this.folders.has(d))) changed = true;
      this.folders = next;
    }
    for (const f of this.files) {
      if (f.project === fromFile) {
        f.project = toFile;
        changed = true;
      }
      const p = moved(f.path);
      if (p !== f.path) {
        f.path = p;
        changed = true;
      }
    }
    if (changed) await this.save();
  }

  /** A project was removed (an empty one, closed): forget what was trusted for it alone. */
  async forgetProject(realProjectFile: string, realDir: string | null): Promise<void> {
    const before = this.count;
    this.savedProjects.delete(realProjectFile);
    if (realDir) this.folders.delete(realDir);
    this.files = this.files.filter((f) => f.project !== realProjectFile);
    if (this.count !== before) await this.save();
  }

  async clear(): Promise<void> {
    this.files = [];
    this.folders.clear();
    this.savedProjects.clear();
    await this.save();
  }

  private async save(): Promise<void> {
    const data = {
      version: 2,
      files: this.files,
      folders: [...this.folders].slice(-MAX_ENTRIES),
      savedProjects: [...this.savedProjects].slice(-MAX_ENTRIES),
    };
    await writeFileAtomic(this.file, JSON.stringify(data, null, 1));
  }
}
