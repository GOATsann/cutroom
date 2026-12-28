import { createHash } from 'node:crypto';
import { beatsOf, copySoundEffect, soundStarts } from '../main/audioKit';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { CommandError, Editor, StaleVersionError, type HistoryEntry, type ProjectFile } from '../core';
import type { MediaHost, NewMediaFile, ScriptCommit } from '../api/session';
import type { ViewInfo } from '../api/types';
import { readProject, writeProject } from '../main/projectFiles';
import { probeMediaFile, readablePath } from '../main/heif';
import { TrustStore, checkProjectMedia, fileIdentity, fileStamp, isInside, resolveMediaFile } from '../main/mediaAccess';
import { JobQueue } from '../main/jobQueue';
import { applyCommit } from './editorHost';
import { deriveFile, derivedFolder } from './mediaOps';
import type { PreviewEnv } from './preview';
import type { ProjectHost, ProjectSnapshot } from './service';
import { readAppState } from './access';
import { acquireProjectLock, lockHolder } from './projectLock';

function fail(message: string): never {
  throw new CommandError(message);
}

/** A project file's id for version tokens: stable for the same file. */
export function fileProjectId(realProjectPath: string): string {
  return `f_${createHash('sha256').update(realProjectPath).digest('hex').slice(0, 12)}`;
}

/**
 * The trust rule for media an agent may read without asking (the app's rule):
 * files in the project's media/ folder; files elsewhere in its folder when
 * Cutroom saved the project or you trusted the folder; files you trusted before.
 */
export async function trustedProjectMedia(trust: TrustStore, realProjectPath: string, file: ProjectFile): Promise<Set<string>> {
  const dir = dirname(realProjectPath);
  const realDir = await realpath(dir).catch(() => dir);
  const folderOk = trust.isSavedProject(realProjectPath) || trust.hasFolder(realDir);
  const out = new Set<string>();
  for (const c of await checkProjectMedia(dir, file.doc.media.map((m) => m.path))) {
    if (!c.real) continue;
    if (c.inMediaFolder || (c.inside && folderOk) || trust.hasFile(c.real, await fileIdentity(c.real), realProjectPath)) out.add(c.real);
  }
  return out;
}

/** May a file inside the project folder be imported by an agent without asking? (media/, or a saved or trusted folder.) */
export async function importAllowed(trust: TrustStore, realProjectPath: string, real: string): Promise<boolean> {
  const realDir = await realpath(dirname(realProjectPath));
  if (!isInside(realDir, real)) return false;
  if (isInside(join(realDir, 'media'), real)) return true;
  return trust.isSavedProject(realProjectPath) || trust.hasFolder(realDir);
}

/**
 * The headless host behind `cutroom mcp --project <file>`: the project file
 * itself, read fresh for every call and written atomically after each script,
 * under the project's lock. It never writes while the Cutroom app has the same
 * project open (the app holds the lock then and is the one writer).
 */
export class FileHost implements ProjectHost {
  view: ViewInfo = { playhead: 0, selection: [], marks: { in: null, out: null } };
  readonly queue = new JobQueue(1);
  readonly projectId: string;
  private trust: TrustStore;

  constructor(
    /** Real path of the project file. */
    readonly projectPath: string,
    private readonly userDataDir: string,
  ) {
    this.trust = new TrustStore(join(userDataDir, 'trusted-media.json'));
    this.projectId = fileProjectId(projectPath);
  }

  /** Is the Cutroom app running with this project open? */
  async appHasProject(): Promise<{ port: number } | null> {
    const state = await readAppState(this.userDataDir);
    return state && state.projects.includes(this.projectPath) ? { port: state.port } : null;
  }

  async load(): Promise<ProjectFile> {
    return (await readProject(this.projectPath)).file;
  }

  async snapshot(): Promise<ProjectSnapshot> {
    return { file: await this.load(), view: structuredClone(this.view), projectPath: this.projectPath, projectId: this.projectId };
  }

  async commit(commit: ScriptCommit): Promise<HistoryEntry | null> {
    const opened = 'The project was opened in Cutroom while your script ran, so nothing was written here. Try again: the call now goes to the app.';
    if (await this.appHasProject()) fail(opened);
    // The lock makes this write and the app's open take turns: the app cannot open the
    // project half way through it, and nothing else writes meanwhile.
    let lock;
    try {
      lock = await acquireProjectLock(this.projectPath, 3000);
    } catch (e) {
      if (e instanceof CommandError && (await lockHolder(this.projectPath)) !== null) fail(opened);
      throw e;
    }
    try {
      if (await this.appHasProject()) fail(opened);
      const before = await stat(this.projectPath);
      const file = await this.load();
      const editor = new Editor(file);
      if (editor.version !== commit.baseVersion) throw new StaleVersionError(commit.baseVersion, editor.version);
      const entry = applyCommit(editor, this.view, commit, this.projectId);
      if (entry) {
        const now = await stat(this.projectPath);
        if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) throw new StaleVersionError(commit.baseVersion, -1);
        await writeProject(this.projectPath, editor.toFile());
      }
      return entry;
    } finally {
      await lock.release();
    }
  }

  /** Real paths of the project's media this host may read. */
  async readable(file: ProjectFile): Promise<Set<string>> {
    await this.trust.load();
    return trustedProjectMedia(this.trust, this.projectPath, file);
  }

  private async resolveReadable(path: string): Promise<string | null> {
    const real = await resolveMediaFile(path);
    if (!real) return null;
    return (await this.readable(await this.load())).has(real) ? real : null;
  }

  previewEnv(dir: string, signal?: AbortSignal): PreviewEnv {
    return { dir, queue: this.queue, resolveMedia: (p) => this.resolveReadable(p), stamp: (p) => fileStamp(p), signal };
  }

  mediaHost(): MediaHost {
    const projectDir = dirname(this.projectPath);
    const probeNew = async (path: string): Promise<NewMediaFile> => {
      const r = await probeMediaFile(path);
      if (!r.ok || !r.probe || !r.kind) fail(`Could not read the new file: ${r.error ?? 'unknown error'}`);
      return { path, name: basename(path), kind: r.kind, probe: r.probe };
    };
    const notReadable = (name: string) => `"${name}" is outside the project's media folder and not trusted, so the headless server cannot read it. Open the project in Cutroom and trust it, or move it into the media folder.`;
    return {
      probe: async (path) => {
        const real = (await this.resolveReadable(path)) ?? fail(notReadable(basename(path)));
        const r = await probeMediaFile(real);
        if (!r.ok || !r.probe) fail(r.error ?? 'Could not read the file.');
        return r.probe;
      },
      prepareDerive: async () => {
        await derivedFolder(projectDir);
      },
      probeForDerive: async (media) => {
        const real = (await this.resolveReadable(media.path)) ?? fail(notReadable(media.name));
        const r = await probeMediaFile(real);
        if (!r.ok || !r.probe || !r.kind) fail(`Could not read "${media.name}": ${r.error ?? 'unknown error'}`);
        return { ...media, kind: r.kind, probe: r.probe };
      },
      listFolder: async () => {
        await this.trust.load();
        const file = await this.load();
        const inProject = new Set<string>();
        for (const m of file.doc.media) {
          const real = await resolveMediaFile(m.path);
          if (real) inProject.add(real);
        }
        return listImportable(this.trust, this.projectPath, inProject);
      },
      derive: async (media, operation, params, signal) => {
        const real = (await this.resolveReadable(media.path)) ?? fail(notReadable(media.name));
        const made = await deriveFile({ ...media, path: real }, operation, params, await readablePath(real), projectDir, signal);
        return probeNew(made.path);
      },
      importFile: async (path) => {
        const realDir = await realpath(projectDir);
        const abs = isAbsolute(path) ? path : join(realDir, path);
        const real = (await resolveMediaFile(abs)) ?? fail('That is not a media file Cutroom can use (or it does not exist).');
        await this.trust.load();
        if (!(await importAllowed(this.trust, this.projectPath, real))) {
          fail(isInside(realDir, real) ? 'That file is in the project folder but outside its media folder, and the folder is not trusted. Move it into media/, or open the project in Cutroom and import it there.' : 'Only files inside the project folder can be imported from a script.');
        }
        return probeNew(real);
      },
      // Audio kit: a bundled sound effect, copied into the project's media folder; beats of a file.
      soundEffect: async (name) => probeNew(await copySoundEffect(name, await realpath(projectDir))),
      beats: async (media) => {
        const real = (await this.resolveReadable(media.path)) ?? fail(notReadable(media.name));
        return (await beatsOf(real, await fileStamp(real).catch(() => ''))) ?? fail(`Could not read the audio of "${media.name}".`);
      },
      soundStarts: async (list) => {
        const reals: string[] = [];
        for (const m of list) reals.push((await this.resolveReadable(m.path)) ?? fail(notReadable(m.name)));
        return (await soundStarts(reals)) ?? fail('Could not read the audio of these clips.');
      },
    };
  }
}

/**
 * Media files an agent may import from the project folder: everything in
 * media/ (and its subfolders, two levels), plus the folder itself when
 * Cutroom saved the project or you trusted the folder. Probed; at most 100.
 */
export async function listImportable(trust: TrustStore, realProjectPath: string, inProject: ReadonlySet<string>): Promise<import('../api/session').FolderEntry[]> {
  const { readdir } = await import('node:fs/promises');
  const { relative } = await import('node:path');
  const realDir = await realpath(dirname(realProjectPath));
  const roots: { dir: string; depth: number }[] = [{ dir: join(realDir, 'media'), depth: 2 }];
  if (trust.isSavedProject(realProjectPath) || trust.hasFolder(realDir)) roots.push({ dir: realDir, depth: 0 });
  const found = new Set<string>();
  const walk = async (dir: string, depth: number) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (found.size >= 100 || e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory() && depth > 0) await walk(p, depth - 1);
      else if (e.isFile()) {
        const real = await resolveMediaFile(p);
        if (real && isInside(realDir, real)) found.add(real);
      }
    }
  };
  for (const r of roots) await walk(r.dir, r.depth);
  const out: import('../api/session').FolderEntry[] = [];
  for (const real of found) {
    const r = await probeMediaFile(real);
    if (!r.ok || !r.kind || !r.probe) continue;
    out.push({
      path: relative(realDir, real).split('\\').join('/'),
      name: basename(real),
      kind: r.kind,
      ...(r.kind === 'image' ? {} : { durationSec: r.probe.durationSec }),
      ...(r.probe.width ? { width: r.probe.width, height: r.probe.height } : {}),
      inProject: inProject.has(real),
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
