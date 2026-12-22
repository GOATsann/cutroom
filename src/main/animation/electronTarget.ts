import { readFile, realpath, writeFile } from 'node:fs/promises';
import { constants as osConstants, setPriority } from 'node:os';
import { extname } from 'node:path';
import { BrowserWindow, app, ipcMain, session, type IpcMainEvent, type IpcMainInvokeEvent, type Session } from 'electron';
import { ANIM_FRAME_FORMATS, type AnimJobMessage } from '../../shared/animation';
import { isInside } from '../mediaAccess';
import { MasterEncoder } from './master';
import { ANIM_CSP, ANIM_PAGE_URL, ANIM_PARTITION, ANIM_SCHEME, ANIM_TYPES, animRequestTarget, lockRenderSession, type LockableSession } from './protocol';
import { RenderError, codeFailureText, type AnimationRenderTarget, type RenderIo, type RenderJob } from './renders';

/**
 * Renders on this computer: Remotion's web renderer in a locked, hidden page of this app.
 * No browser download and no bundling at run time: the recipe player (src/renderer/anim/) is built
 * with the app, and the recipe's code is compiled inside the page. Electron's own Chromium draws
 * and encodes (WebCodecs, VP9 with alpha), and the same frames go to ffmpeg for the export's ProRes copy.
 *
 * The page (untrusted code from a model):
 * - sandboxed renderer, context isolation, no Node; its own in-memory session; every request but
 *   its own scheme cancelled (no http, https, ws, file, no media scheme), and everything else
 *   (WebRTC's TURN over TCP too, also from an iframe) sent to a proxy that is not there; no
 *   permissions, popups, navigation or devtools; the CSP comes with every answer;
 * - only this render's project files, read-only, by name; the bridge takes progress, one frame at a
 *   time, and the result (its size capped); the license key never reaches the page;
 * - limits: 2 minutes plus 1.5 s a frame in all, a minute without a new frame, 3 GB of memory, past
 *   which the page is killed; below normal priority, one render at a time.
 */

export interface ElectronTargetOptions {
  /** The built renderer folder (animation.html and assets/). */
  pageDir: string;
  /** The built preload of the page. */
  preload: string;
  ffmpeg(): string | null;
  memoryLimitBytes?: number;
  /** Extra time a render may take, per frame. */
  msPerFrame?: number;
  /** How long the page may go without a new frame before it is stopped (default 60 s). */
  stallMs?: number;
}

interface Current {
  win: BrowserWindow;
  job: RenderJob;
  io: RenderIo;
  assets: Map<string, string>;
  encoder: MasterEncoder | null;
  format: string | null;
  /** A frame is being written (the next one must wait for it). */
  writing: boolean;
  /** When the page last showed progress (a frame or a progress report). */
  lastActivity: number;
  resolve(): void;
  reject(e: Error): void;
  settled: boolean;
}

function plain(message: string): RenderError {
  return new RenderError(message);
}

/** What a person reads when the page sends something that is not a proper picture (only broken or hostile code does). */
const WRONG_PICTURE = "The animation's picture came out wrong. Ask Claude to check its code.";
const NO_TOOLS = 'Cutroom is still setting up its video tools. Try again in a minute.';
const NO_COPY = 'The copy of the animation for the export could not be made. Try again.';

export class ElectronAnimationTarget implements AnimationRenderTarget {
  readonly name = 'this computer';
  private current: Current | null = null;
  private ses: Session | null = null;
  private pageDir = '';

  constructor(private readonly options: ElectronTargetOptions) {}

  /** Once, after the app is ready: the session, its scheme and the page's bridge. */
  async init(): Promise<void> {
    this.pageDir = await realpath(this.options.pageDir).catch(() => this.options.pageDir);
    const ses = session.fromPartition(ANIM_PARTITION, { cache: false });
    this.ses = ses;
    // Nothing leaves: only the page's own scheme and in-page blobs; everything else (WebRTC too) goes to a dead proxy.
    await lockRenderSession(ses as unknown as LockableSession);
    ses.protocol.handle(ANIM_SCHEME, async (request) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      const t = animRequestTarget(request.url, this.pageDir, this.current?.assets ?? new Map());
      if (!t) return new Response(null, { status: 404 });
      const file = t.kind === 'page' ? t.path : t.file;
      try {
        const real = await realpath(file);
        if (t.kind === 'page' && !isInside(this.pageDir, real)) return new Response(null, { status: 403 });
        const body = await readFile(real);
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), {
          status: 200,
          // The page's policy comes with every answer (one source: ANIM_CSP).
          headers: { 'Content-Type': ANIM_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Security-Policy': ANIM_CSP },
        });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
    const mine = (e: IpcMainEvent | IpcMainInvokeEvent) => {
      const c = this.current;
      return c && !c.settled && e.sender === c.win.webContents && e.senderFrame === c.win.webContents.mainFrame ? c : null;
    };
    ipcMain.handle('anim:job', (e): AnimJobMessage => {
      const c = mine(e);
      if (!c) throw new Error('No render is running.');
      const r = c.job.recipe;
      return { code: r.code, width: r.width, height: r.height, fps: r.fps, frames: r.frames, transparent: r.transparent, props: r.props, assets: c.job.assets.map((a) => a.path), delayRenderMs: 30_000 };
    });
    ipcMain.on('anim:progress', (e, p: unknown) => {
      const c = mine(e);
      if (c && typeof p === 'number' && Number.isFinite(p)) c.io.progress(Math.max(0, Math.min(1, p)) * 0.97);
      if (c) c.lastActivity = Date.now();
    });
    ipcMain.on('anim:fail', (e, message: unknown) => {
      const c = mine(e);
      if (c) void this.settle(c, plain(codeFailureText(String(message))));
    });
    // One frame at a time: a frame arriving while the last one is still being written is refused (and
    // ends the render), so the page can never pile frames up in this process's memory.
    ipcMain.handle('anim:frame', async (e, pixels: unknown, format: unknown) => {
      const c = mine(e);
      if (!c) throw new Error('No render is running.');
      const r = c.job.recipe;
      const bad = (): never => {
        void this.settle(c, plain(WRONG_PICTURE));
        throw new Error(WRONG_PICTURE);
      };
      if (c.writing) bad();
      if (!(pixels instanceof Uint8Array) || typeof format !== 'string' || !ANIM_FRAME_FORMATS[format]) bad();
      if ((c.format !== null && c.format !== format) || (r.transparent && !/A$/.test(format as string))) bad();
      if (!c.encoder) {
        const ffmpeg = this.options.ffmpeg();
        if (!ffmpeg) {
          void this.settle(c, plain(NO_TOOLS));
          throw new Error(NO_TOOLS);
        }
        c.format = format as string;
        c.encoder = new MasterEncoder(ffmpeg, { width: r.width, height: r.height, fps: r.fps, pixFmt: ANIM_FRAME_FORMATS[format as string], out: c.job.master, cwd: app.getPath('userData') });
      }
      if (c.encoder.frames >= r.frames) bad();
      c.writing = true;
      c.lastActivity = Date.now();
      try {
        await c.encoder.write(pixels as Uint8Array);
      } catch (err) {
        console.warn(`[cutroom] The export copy of an animation failed: ${err instanceof Error ? err.message : String(err)}`);
        void this.settle(c, plain(NO_COPY));
        throw new Error(NO_COPY);
      } finally {
        c.writing = false;
      }
    });
    ipcMain.handle('anim:done', async (e, webm: unknown) => {
      const c = mine(e);
      if (!c) throw new Error('No render is running.');
      try {
        const r = c.job.recipe;
        if (!(webm instanceof ArrayBuffer) && !(webm instanceof Uint8Array)) throw plain(WRONG_PICTURE);
        const bytes = webm instanceof Uint8Array ? webm : new Uint8Array(webm);
        // At most an eighth of the raw pixels (VP9 makes far less), and never over 1 GB.
        if (bytes.byteLength < 32 || bytes.byteLength > Math.min(1024 ** 3, (r.frames * r.width * r.height * 4) / 8)) throw plain(WRONG_PICTURE);
        // A WebM starts with the EBML header.
        if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) throw plain(WRONG_PICTURE);
        if (c.writing || !c.encoder || c.encoder.frames !== r.frames) throw plain('The animation stopped before it was finished.');
        try {
          await c.encoder.finish();
        } catch (err) {
          console.warn(`[cutroom] The export copy of an animation failed: ${err instanceof Error ? err.message : String(err)}`);
          throw plain(NO_COPY);
        }
        await writeFile(c.job.webm, bytes, { flag: 'wx' });
        c.io.progress(1);
        await this.settle(c, null);
      } catch (err) {
        await this.settle(c, err instanceof RenderError ? err : plain('The animation could not be saved. Try again.'));
      }
    });
  }

  render(job: RenderJob, io: RenderIo): Promise<void> {
    if (!this.ses) return Promise.reject(plain('The animation renderer is not ready yet. Try again in a moment.'));
    if (this.current) return Promise.reject(plain('Another animation is rendering.'));
    if (io.signal.aborted) return Promise.reject(plain('Cancelled.'));
    return new Promise<void>((resolve, reject) => {
      const r = job.recipe;
      const win = new BrowserWindow({
        show: false,
        width: Math.min(r.width, 1920),
        height: Math.min(r.height, 1920),
        paintWhenInitiallyHidden: true,
        webPreferences: {
          partition: ANIM_PARTITION,
          preload: this.options.preload,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          webSecurity: true,
          offscreen: true,
          backgroundThrottling: false,
          devTools: false,
          spellcheck: false,
          webviewTag: false,
          navigateOnDragDrop: false,
          disableDialogs: true,
          safeDialogs: true,
        },
      });
      const c: Current = { win, job, io, assets: new Map(job.assets.map((a) => [a.path, a.file])), encoder: null, format: null, writing: false, lastActivity: Date.now(), resolve, reject, settled: false };
      this.current = c;
      const wc = win.webContents;
      // WebRTC only through the session's proxy, which is not there (protocol.ts, lockRenderSession).
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (e) => e.preventDefault());
      wc.on('will-redirect', (e) => e.preventDefault());
      wc.on('will-attach-webview', (e) => e.preventDefault());
      wc.on('render-process-gone', (_e, d) => void this.settle(c, plain(d.reason === 'oom' ? 'The animation used too much memory, so it was stopped.' : 'The animation stopped unexpectedly. Try again.')));
      wc.on('did-fail-load', () => void this.settle(c, plain('The animation renderer could not start. Try again.')));
      wc.once('dom-ready', () => {
        try {
          setPriority(wc.getOSProcessId(), osConstants.priority.PRIORITY_LOW);
        } catch {
          // A courtesy, not a guarantee.
        }
      });
      const limitMs = 120_000 + r.frames * (this.options.msPerFrame ?? 1500);
      const timer = setTimeout(() => void this.settle(c, plain(`The animation took longer than ${Math.round(limitMs / 60_000)} minutes to render, so it was stopped.`)), limitMs);
      const memLimit = this.options.memoryLimitBytes ?? 3 * 1024 ** 3;
      const stallMs = this.options.stallMs ?? 60_000;
      const watch = setInterval(() => {
        const pid = wc.isDestroyed() ? 0 : wc.getOSProcessId();
        const m = app.getAppMetrics().find((x) => x.pid === pid);
        if (m && m.memory.workingSetSize * 1024 > memLimit) void this.settle(c, plain('The animation used too much memory, so it was stopped.'));
        // No new picture for a minute (a recipe stuck in a loop, or waiting on something that never comes).
        else if (!c.writing && Date.now() - c.lastActivity > stallMs) void this.settle(c, plain('The animation stopped moving forward for a minute, so it was stopped. Ask Claude to check its code.'));
      }, 2000);
      const onAbort = () => void this.settle(c, plain('Cancelled.'));
      io.signal.addEventListener('abort', onAbort, { once: true });
      c.resolve = () => {
        clearTimeout(timer);
        clearInterval(watch);
        io.signal.removeEventListener('abort', onAbort);
        resolve();
      };
      c.reject = (e) => {
        clearTimeout(timer);
        clearInterval(watch);
        io.signal.removeEventListener('abort', onAbort);
        reject(e);
      };
      void win.loadURL(ANIM_PAGE_URL).catch(() => void this.settle(c, plain('The animation renderer could not start. Try again.')));
    });
  }

  /**
   * End a render once: the page is killed, the encoder stopped and its process waited for (so no
   * file is still being written when the caller removes the unfinished ones), then the promise settles.
   */
  private async settle(c: Current, error: Error | null): Promise<void> {
    if (c.settled) return;
    c.settled = true;
    if (this.current === c) this.current = null;
    try {
      if (!c.win.isDestroyed()) {
        if (error) c.win.webContents.forcefullyCrashRenderer();
        c.win.destroy();
      }
    } catch {
      // Already gone.
    }
    if (error) await c.encoder?.stop();
    if (error) c.reject(error);
    else c.resolve();
  }
}
