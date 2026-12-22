import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserWindow, Notification, app, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { MACHINE_JOB_TYPES, isMachineId, type MachineJobType, type MachinesView } from '../../shared/machines';
import { workerBundle } from './bundle';
import { MachineError, MachineService } from './service';
import { SshTransport } from './transport';

/**
 * Render machines wired into the app: the service, Cutroom's own native consent question,
 * notifications, and the page's controls in Settings (every call checked to come from the editor
 * window; adding a machine and every command that runs somewhere is asked natively, never by the page).
 */

export interface MachinesSetupDeps {
  trusted(event: IpcMainInvokeEvent): boolean;
  window(): BrowserWindow | null;
  /** The built worker folder (out/worker). */
  workerDir: string;
}

export async function setUpMachines(deps: MachinesSetupDeps): Promise<MachineService> {
  const dir = join(app.getPath('userData'), 'render-machines');
  // Downloads a crash or forced quit left half made.
  await rm(join(dir, 'downloads'), { recursive: true, force: true }).catch(() => undefined);
  const send = (view: MachinesView) => deps.window()?.webContents.send('machines:changed', view);
  const svc = new MachineService({
    dir,
    transport: new SshTransport(),
    bundle: workerBundle(deps.workerDir, app.getVersion()),
    ask: async (q) => {
      const win = deps.window();
      const options: Electron.MessageBoxOptions = { type: 'question', message: q.message, detail: q.detail, buttons: [q.yes, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true };
      const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
      return r.response === 0;
    },
    notify: (text) => {
      try {
        if (Notification.isSupported()) new Notification({ title: 'Cutroom', body: text, silent: true }).show();
      } catch {
        // A notification is a courtesy; Tasks says it too.
      }
    },
    onChange: send,
  });
  await svc.load();
  const refuse = (): never => {
    throw new Error('Request refused: not from the editor window.');
  };
  const plain = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      // Only Cutroom's own plain messages reach the page.
      throw new Error(e instanceof MachineError ? e.message : `That did not work: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  };
  const id = (v: unknown) => (isMachineId(v) ? v : refuse());
  ipcMain.handle('machines:get', (event) => (deps.trusted(event) ? svc.view() : refuse()));
  ipcMain.handle('machines:refresh', (event) => (deps.trusted(event) ? svc.refresh() : refuse()));
  ipcMain.handle('machines:add', (event, form: unknown) => (deps.trusted(event) ? plain(async () => (await svc.add(form, 'You')).id) : refuse()));
  ipcMain.handle('machines:remove', (event, m: unknown) => (deps.trusted(event) ? plain(() => svc.remove(id(m))) : refuse()));
  ipcMain.handle('machines:test', (event, m: unknown) => (deps.trusted(event) ? plain(() => svc.runTest(id(m))) : refuse()));
  ipcMain.handle('machines:order', (event, type: unknown, ids: unknown) => {
    if (!deps.trusted(event) || !MACHINE_JOB_TYPES.includes(type as MachineJobType)) refuse();
    return plain(() => svc.setOrder(type as MachineJobType, ids));
  });
  ipcMain.handle('machines:skipBusy', (event, on: unknown) => (deps.trusted(event) ? plain(() => svc.setSkipBusy(on === true)) : refuse()));
  ipcMain.handle('machines:preRun', (event, m: unknown, cmd: unknown) => (deps.trusted(event) ? plain(() => svc.setPreRun(id(m), cmd)) : refuse()));
  ipcMain.handle('machines:preRunFor', (event, m: unknown, type: unknown, cmd: unknown) => {
    if (!deps.trusted(event) || !MACHINE_JOB_TYPES.includes(type as MachineJobType)) refuse();
    return plain(() => svc.setPreRunFor(id(m), type as MachineJobType, cmd));
  });
  ipcMain.handle('machines:acceptOffer', (event, m: unknown) => (deps.trusted(event) ? plain(() => svc.acceptOffer(id(m))) : refuse()));
  ipcMain.handle('machines:dismissOffer', (event) => (deps.trusted(event) ? svc.dismissOffer() : refuse()));
  ipcMain.handle('machines:localPreRun', (event, cmd: unknown) => (deps.trusted(event) ? plain(() => svc.setLocalPreRun(cmd)) : refuse()));
  return svc;
}
