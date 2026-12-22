import { realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { ProjectHost } from '../../agent/service';
import type { ScriptCommit } from '../../api/session';
import { importAllowed } from '../../agent/fileHost';
import type { TrustStore } from '../mediaAccess';
import type { TaskRegistry } from '../tasks';
import { ElectronAnimationTarget } from './electronTarget';
import { AnimationRenders } from './renders';
import { LOCAL_MACHINE } from '../../shared/machines';
import type { MachineService } from '../machines/service';
import { routedAnimationTarget } from '../machines/hooks';

/**
 * Animation renders and the Tasks panel's controls, wired into the app. The page asks for
 * a render (Render or Retry on a placeholder, an edit made in the clip bar) and controls tasks
 * (Cancel, Retry, Dismiss); agents' renders start from the agent service (renderAnimations).
 */
export interface AnimationSetupDeps {
  tasks: TaskRegistry;
  host: ProjectHost & { commit(c: ScriptCommit): ReturnType<ProjectHost['commit']> };
  trust(): TrustStore;
  grant(real: string): void;
  trusted(event: IpcMainInvokeEvent): boolean;
  /** The built renderer folder and the page's preload. */
  pageDir: string;
  preload: string;
  ffmpeg(): string | null;
  /** Render machines (renders go where the Animations list says; a clip can be pinned to one). */
  machines?: MachineService | null;
}

export interface AnimationSetup {
  renders: AnimationRenders;
  /** Render these placeholders (agents' new animations and edits). */
  render(ids: readonly string[]): void;
}

export async function setUpAnimations(deps: AnimationSetupDeps): Promise<AnimationSetup> {
  // Test runs (unpackaged only) can give the render page less time per frame.
  const msPerFrame = !app.isPackaged ? Number(process.env.CUTROOM_TEST_ANIM_MS_PER_FRAME) || undefined : undefined;
  const target = new ElectronAnimationTarget({ pageDir: deps.pageDir, preload: deps.preload, ffmpeg: deps.ffmpeg, msPerFrame });
  await target.init();
  // Renders are written in Cutroom's own folder first; what a crash or a forced quit left there goes now.
  const workDir = join(app.getPath('userData'), 'animation-work');
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  const machines = deps.machines ?? null;
  const renders = new AnimationRenders({
    snapshot: () => deps.host.snapshot(),
    commit: (c) => deps.host.commit(c),
    target: machines ? routedAnimationTarget(machines, target, join(app.getPath('userData'), 'render-machines', 'downloads')) : target,
    tasks: deps.tasks,
    assetRule: (projectPath) => async (real) => importAllowed(deps.trust(), await realpath(projectPath), real),
    grant: async (path) => deps.grant(await realpath(path)),
    workDir,
  });
  // (Each render reads its recipe, title and author when its turn comes.)
  const render = (ids: readonly string[]) => renders.render(ids);
  const refuse = (): never => {
    throw new Error('Request refused: not from the editor window.');
  };
  const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  ipcMain.handle('animation:render', (event, id: unknown) => {
    if (!deps.trusted(event)) refuse();
    if (isId(id)) render([id]);
  });
  // A clip's menu "Render on <machine>" (null: back to the Animations list). It renders again there.
  ipcMain.handle('animation:renderOn', (event, id: unknown, machine: unknown) => {
    if (!deps.trusted(event)) refuse();
    if (!isId(id) || !machines) return;
    if (machine === null) machines.pins.delete(id);
    else if (typeof machine === 'string' && (machine === LOCAL_MACHINE || machines.machine(machine)?.id === machine)) machines.pins.set(id, machine);
    else return;
    renders.cancel(id);
    render([id]);
  });
  ipcMain.handle('animation:cancel', (event, id: unknown) => {
    if (!deps.trusted(event)) refuse();
    if (isId(id)) renders.cancel(id);
  });
  ipcMain.handle('tasks:list', (event) => {
    if (!deps.trusted(event)) refuse();
    return deps.tasks.list();
  });
  ipcMain.handle('tasks:cancel', (event, id: unknown) => {
    if (!deps.trusted(event)) refuse();
    return typeof id === 'string' ? deps.tasks.cancel(id) : false;
  });
  ipcMain.handle('tasks:retry', (event, id: unknown) => {
    if (!deps.trusted(event)) refuse();
    return typeof id === 'string' ? deps.tasks.retry(id) : false;
  });
  ipcMain.handle('tasks:dismiss', (event, id: unknown) => {
    if (!deps.trusted(event)) refuse();
    return typeof id === 'string' ? deps.tasks.dismiss(id) : false;
  });
  return { renders, render };
}
