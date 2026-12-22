import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { checkCutoutAsk, type CutoutAsk } from '../../shared/cutout';
import { colorReading } from '../../shared/colorMatrix';
import { colorTags } from '../colorTags';
import { isHeifPath, probeMediaFile, stillCopyFor } from '../heif';
import { fileStamp, type MediaAccess } from '../mediaAccess';
import { cleanProxyLeftovers, pruneProxies } from '../reverseProxy';
import type { TaskRegistry } from '../tasks';
import { hdrInfo, toneMapFor } from '../tonemap';
import { CUTOUT_ASSETS, cutoutAssetsDir, cutoutAssetsReady, ensureCutoutAssets, removeOldAssets } from './assets';
import { CutoutRunner } from './runner';
import { CUTOUT_FILE, type CutoutRequest } from './job';
import { CutoutManager, type CutoutState, type RunCutout } from './manager';
import type { MachineService } from '../machines/service';
import { routedCutout } from '../machines/hooks';

/** The cut-outs folder's size cap (mattes are small; preview copies about 1 MB a second). */
export const CUTOUT_CACHE_BYTES = 4 * 1024 ** 3;

export interface CutoutSetupDeps {
  tasks: TaskRegistry;
  access: MediaAccess;
  trusted(event: IpcMainInvokeEvent): boolean;
  /** The built renderer folder, the page's preload and the job's utility process script. */
  pageDir: string;
  preload: string;
  utility: string;
  ffmpeg(): string | null;
  /** The states go to the editor window. */
  send(states: CutoutState[]): void;
  /** Render machines (cut-outs go where the Remove background list says). */
  machines?: MachineService | null;
}

/**
 * Remove background, wired into the app: the locked page, the job queue, the editor's
 * `cutout:want` (the cut-outs its clips need) and the states it gets back (`cutout:states`).
 */
export async function setUpCutouts(deps: CutoutSetupDeps): Promise<CutoutManager> {
  const userData = app.getPath('userData');
  const dir = join(userData, 'cutouts');
  // What a crash or a forced quit left half made goes now.
  cleanProxyLeftovers(dir);
  // Test runs (unpackaged only) read the model and runtime from the test cache, and never download
  // (CUTROOM_REMOVEBG_DIR, CUTROOM_REMOVEBG_OFFLINE=1: the e2e tests' appEnv-style settings).
  const testDir = !app.isPackaged ? process.env.CUTROOM_REMOVEBG_DIR : undefined;
  const offline = !app.isPackaged && process.env.CUTROOM_REMOVEBG_OFFLINE === '1';
  const assetsDir = testDir || cutoutAssetsDir(userData);
  // Earlier sets of the model and runtime (another version) are deleted.
  if (!testDir) await removeOldAssets(userData);
  const runner = new CutoutRunner({ pageDir: deps.pageDir, preload: deps.preload, utility: deps.utility });
  await runner.init();
  runner.files = new Map(CUTOUT_ASSETS.map((a) => [a.name, join(assetsDir, a.name)]));
  const describe = async (ask: CutoutAsk): Promise<CutoutRequest | string> => {
    const real = await deps.access.check(ask.path);
    if (!real) return 'The file is missing or not trusted, so its background could not be removed.';
    const stamp = await fileStamp(real).catch(() => '');
    const probe = await probeMediaFile(real);
    if (!probe.ok || (probe.kind !== 'video' && probe.kind !== 'image') || !probe.probe?.width || !probe.probe.height) return 'This file has no picture to cut out.';
    if (probe.kind === 'image' || ask.still) {
      if (probe.kind !== 'image' || !ask.still) return 'This file has no picture to cut out.';
      // A HEIC / HEIF photo is read from its display copy (heif.ts), as the preview and the export read it.
      const still = isHeifPath(real) ? await stillCopyFor(real).catch(() => null) : real;
      if (!still) return "This photo couldn't be converted, so its background could not be removed.";
      return { path: still, stamp, from: 0, to: 1, fps: ask.fps, width: probe.probe.width, height: probe.probe.height, color: { matrix: 'bt709', range: 'pc' }, still: { ...(probe.probe.videoCodec ? { codec: probe.probe.videoCodec } : {}) } };
    }
    const tags = await colorTags(real);
    const color = colorReading(tags ? { matrix: tags.matrix, range: tags.range, pixFmt: tags.pixFmt, height: tags.height } : {});
    const base: CutoutRequest = { path: real, stamp, from: ask.from, to: ask.to, fps: ask.fps, width: probe.probe.width, height: probe.probe.height, color: { matrix: color.matrix, range: color.range } };
    if (!(await hdrInfo(real, stamp).catch(() => null))) return base;
    // An HDR file: read through THE tone map (its preview copies are made the same way).
    const toneMap = await toneMapFor(real, stamp).catch(() => null);
    if (!toneMap) return 'This HDR clip cannot be converted on this computer yet, so its background could not be removed.';
    return { ...base, toneMap: { path: toneMap.path, key: toneMap.key } };
  };
  const local: RunCutout = (request, o) => {
    const ffmpeg = deps.ffmpeg();
    if (!ffmpeg) return Promise.reject(new Error('Cutroom is still setting up its video tools. Try again in a minute.'));
    return runner.run({ request, dir, ffmpeg, signal: o.signal, progress: o.progress, reuse: o.reuse });
  };
  const manager = new CutoutManager({
    tasks: deps.tasks,
    dir,
    describe,
    run: deps.machines ? routedCutout(deps.machines, local, dir, join(userData, 'render-machines', 'downloads')) : local,
    assets: async (progress, signal) => {
      if (offline) throw new Error('The model is not in the test cache (downloads are off in tests).');
      await ensureCutoutAssets(assetsDir, { progress, signal });
    },
    assetsReady: () => cutoutAssetsReady(assetsDir),
    grant: (p) => deps.access.grant(p),
    prune: (keep) => pruneProxies(dir, keep, CUTOUT_CACHE_BYTES, CUTOUT_FILE),
    onChange: (states) => deps.send(states),
  });
  ipcMain.handle('cutout:want', async (event, asks: unknown) => {
    if (!deps.trusted(event)) throw new Error('Request refused: not from the editor window.');
    if (!Array.isArray(asks) || asks.length > 500) return manager.states();
    const list: CutoutAsk[] = [];
    for (const a of asks) {
      const o = (a ?? {}) as Record<string, unknown>;
      const ask = checkCutoutAsk(o.path, o.from, o.to, o.fps, o.still);
      if (ask) list.push(ask);
    }
    manager.want(list);
    // Made files are granted again for every ask (a grant can be forgotten in Settings).
    for (const s of manager.states()) if (s.files) for (const f of [s.files.preview, s.files.matte]) deps.access.grant(await realpath(f).catch(() => f));
    return manager.states();
  });
  return manager;
}
