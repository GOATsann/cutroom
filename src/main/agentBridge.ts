import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { CommandError, StaleVersionError, type Doc, type HistoryEntry, type ProjectFile, type RenderStatus } from '../core';
import type { CaptionHost, MediaHost, NewMediaFile, ScriptCommit } from '../api/session';
import type { TemplateHost } from '../api/templateApi';
import type { ViewInfo } from '../api/types';
import type { ProjectHost, ProjectSnapshot } from '../agent/service';
import { importAllowed, listImportable } from '../agent/fileHost';
import { deriveFile, derivedFolder } from '../agent/mediaOps';
import type { PreviewEnv } from '../agent/preview';
import { cleanTextDrawings, type TextDrawingMessage } from '../shared/export';
import type { AgentRequest, AgentReply } from '../shared/api';
import type { NewProjectSize } from '../shared/home';
import { probeMediaFile, readablePath } from './heif';
import { fileStamp, isInside, resolveMediaFile, type MediaAccess, type TrustStore } from './mediaAccess';
import type { JobQueue } from './jobQueue';
import { beatsOf, copySoundEffect, soundStarts } from './audioKit';
import { listAssets, resolveAssets } from './animation/assets';

export interface BridgeDeps {
  window(): BrowserWindow | null;
  trusted(event: IpcMainInvokeEvent): boolean;
  access: MediaAccess;
  trust(): TrustStore;
  queue: JobQueue;
  projectPath(): string | null;
  previewDir: string;
  /** The first free name for the open project (a rename moves its file). */
  freeProjectName(name: string): Promise<{ name: string; clash: 'project' | 'folder' | null }>;
  /** Auto captions for agents: speech-to-text on this computer. */
  captions?: CaptionHost;
  /** Animation clips: render these placeholders. */
  renderAnimations?(ids: string[]): void;
  /** Where an animation's render is, by placeholder media id (render_preview's note). */
  animationStatus?(mediaId: string): RenderStatus | null;
  /** Templates and saved presets. */
  templates?: TemplateHost;
  /** Remove background: the made mattes of a document's clips. */
  cutouts?(doc: Doc): ReadonlyMap<string, { matte: string; from: number }>;
}

function fail(message: string): never {
  throw new CommandError(message);
}

/**
 * The app's project host: the editor lives in the window, so the main process
 * asks the page for a snapshot and hands it finished scripts to apply. The
 * page applies them with its own Editor (the same validated command path as
 * your edits), so they show up live, in History, under the agent's name.
 */
export class RendererHost implements ProjectHost {
  private nextId = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();

  constructor(private readonly deps: BridgeDeps) {
    ipcMain.handle('agent:reply', (event, id: unknown, reply: unknown) => {
      if (!deps.trusted(event)) throw new Error('Request refused: not from the editor window.');
      if (typeof id !== 'number') return;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      const r = reply as AgentReply;
      if (r && r.ok) p.resolve(r.value);
      else if (r?.error?.stale && typeof r.error.currentVersion === 'number') p.reject(new StaleVersionError(r.error.baseVersion ?? -1, r.error.currentVersion));
      else p.reject(new CommandError(typeof r?.error?.message === 'string' ? r.error.message.slice(0, 2000) : 'The editor refused the change.'));
    });
  }

  /** Ask the editor window for something; it answers through agent:reply. */
  private ask<T>(request: AgentRequest extends infer R ? (R extends unknown ? Omit<R, 'id'> : never) : never, timeoutMs = 15_000): Promise<T> {
    const win = this.deps.window();
    if (!win || win.isDestroyed()) return Promise.reject(new CommandError('Cutroom has no open editor window.'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CommandError('The editor window did not answer in time.'));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      win.webContents.send('agent:request', { ...request, id } as AgentRequest);
    });
  }

  async snapshot(): Promise<ProjectSnapshot> {
    const v = await this.ask<{ file: ProjectFile; view: ViewInfo; projectId: string; ownCommentIds: string[] }>({ kind: 'snapshot' });
    return { file: v.file, view: v.view, projectPath: this.deps.projectPath(), projectId: String(v.projectId), ownCommentIds: Array.isArray(v.ownCommentIds) ? v.ownCommentIds.map(String) : [] };
  }

  async commit(commit: ScriptCommit): Promise<HistoryEntry | null> {
    // New files from media functions become readable for the preview before the page uses them.
    for (const f of commit.newFiles) this.deps.access.grant(await realpath(f));
    return this.ask<HistoryEntry | null>({ kind: 'commit', commit });
  }

  /** Caption and title pictures for a document, drawn by the page's text renderer (as the export does). */
  async drawTexts(doc: Doc): Promise<TextDrawingMessage[]> {
    const raw = await this.ask<unknown>({ kind: 'drawTexts', doc }, 60_000);
    return cleanTextDrawings(raw);
  }

  /**
   * Open a project in the window (a ticket from project:pick's map) or make a new one. The
   * window writes the open project first, as when the person does it; a trust prompt may wait for
   * them, so these wait longer than a snapshot.
   */
  async openProject(ticket: string): Promise<void> {
    await this.ask<unknown>({ kind: 'openProject', ticket }, 180_000);
  }

  async createProject(o: { name?: string; size: NewProjectSize }): Promise<{ name: string; width: number; height: number }> {
    const v = await this.ask<{ name?: unknown; width?: unknown; height?: unknown }>({ kind: 'createProject', ...(o.name ? { name: o.name } : {}), size: o.size }, 60_000);
    return { name: String(v?.name ?? ''), width: Number(v?.width) || 0, height: Number(v?.height) || 0 };
  }

  renderAnimations(ids: string[]): void {
    this.deps.renderAnimations?.(ids);
  }

  previewEnv(signal?: AbortSignal): PreviewEnv {
    return {
      dir: this.deps.previewDir,
      queue: this.deps.queue,
      resolveMedia: (p) => this.deps.access.check(p),
      stamp: (p) => fileStamp(p),
      drawTexts: (doc) => this.drawTexts(doc),
      ...(this.deps.cutouts ? { cutouts: this.deps.cutouts } : {}),
      ...(this.deps.animationStatus ? { animationStatus: this.deps.animationStatus } : {}),
      signal,
    };
  }

  mediaHost(projectPath: string | null): MediaHost {
    const { access, trust } = this.deps;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const probeNew = async (path: string): Promise<NewMediaFile> => {
      const r = await probeMediaFile(path);
      if (!r.ok || !r.probe || !r.kind) fail(`Could not read the new file: ${r.error ?? 'unknown error'}`);
      access.grant(await realpath(path));
      return { path, name: basename(path), kind: r.kind, probe: r.probe };
    };
    return {
      ...(this.deps.captions ? { captions: this.deps.captions } : {}),
      ...(this.deps.templates ? { templates: this.deps.templates } : {}),
      freeProjectName: (name) => this.deps.freeProjectName(name),
      async probe(path) {
        const real = (await access.check(path)) ?? fail('That file is missing or not trusted in this project.');
        const r = await probeMediaFile(real);
        if (!r.ok || !r.probe) fail(r.error ?? 'Could not read the file.');
        return r.probe;
      },
      async prepareDerive() {
        if (!projectPath) fail('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
        await derivedFolder(dirname(projectPath));
      },
      async probeForDerive(media) {
        const real = (await access.check(media.path)) ?? fail(`"${media.name}" is missing or not trusted, so Cutroom cannot read it.`);
        const r = await probeMediaFile(real);
        if (!r.ok || !r.probe || !r.kind) fail(`Could not read "${media.name}": ${r.error ?? 'unknown error'}`);
        return { ...media, kind: r.kind, probe: r.probe };
      },
      async listFolder() {
        if (!projectPath) fail('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
        const snap = await self.snapshot();
        const inProject = new Set<string>();
        for (const m of snap.file.doc.media) {
          const real = await resolveMediaFile(m.path);
          if (real) inProject.add(real);
        }
        return listImportable(trust(), await realpath(projectPath), inProject);
      },
      async derive(media, operation, params, signal) {
        if (!projectPath) fail('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
        const real = (await access.check(media.path)) ?? fail(`"${media.name}" is missing or not trusted, so Cutroom cannot read it.`);
        const made = await deriveFile({ ...media, path: real }, operation, params, await readablePath(real), dirname(projectPath), signal);
        return probeNew(made.path);
      },
      // Animation clips: project files an animation loads follow the trust rule.
      async checkAnimationAssets(paths) {
        if (!projectPath) fail('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
        const realProject = await realpath(projectPath);
        await resolveAssets(dirname(projectPath), paths, (real) => importAllowed(trust(), realProject, real));
      },
      async animationAssets() {
        if (!projectPath) return [];
        const realProject = await realpath(projectPath);
        const realDir = await realpath(dirname(projectPath));
        return listAssets(dirname(projectPath), trust().isSavedProject(realProject) || trust().hasFolder(realDir));
      },
      async importFile(path) {
        if (!projectPath) fail('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
        const dir = await realpath(dirname(projectPath));
        const abs = isAbsolute(path) ? path : join(dir, path);
        const real = (await resolveMediaFile(abs)) ?? fail('That is not a media file Cutroom can use (or it does not exist).');
        if (!isInside(dir, real)) fail('Only files inside the project folder can be imported from a script.');
        // The app's trust rule: media/, or a folder Cutroom saved this project in or you trusted.
        const realProject = await realpath(projectPath);
        if (!(await importAllowed(trust(), realProject, real))) {
          fail('That file is in the project folder but outside its media folder, and you have not trusted this folder. Move it into media/, or import it yourself (Import media).');
        }
        return probeNew(real);
      },
      // Audio kit: a bundled sound effect, copied into the project's media folder (so it moves with the project).
      async soundEffect(name) {
        if (!projectPath) fail('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
        return probeNew(await copySoundEffect(name, await realpath(dirname(projectPath))));
      },
      async beats(media) {
        const real = (await access.check(media.path)) ?? fail(`"${media.name}" is missing or not trusted, so Cutroom cannot read it.`);
        return (await beatsOf(real, await fileStamp(real).catch(() => ''))) ?? fail(`Could not read the audio of "${media.name}".`);
      },
      async soundStarts(list) {
        const reals: string[] = [];
        for (const m of list) reals.push((await access.check(m.path)) ?? fail(`"${m.name}" is missing or not trusted, so Cutroom cannot read it.`));
        return (await soundStarts(reals)) ?? fail('Could not read the audio of these clips.');
      },
    };
  }

  dispose(): void {
    ipcMain.removeHandler('agent:reply');
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new CommandError('Cutroom is closing.'));
    }
    this.pending.clear();
  }
}
