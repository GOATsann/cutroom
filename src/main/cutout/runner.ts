import { readFile, realpath } from 'node:fs/promises';
import { constants as osConstants, cpus, setPriority } from 'node:os';
import { extname } from 'node:path';
import { BrowserWindow, MessageChannelMain, app, session, utilityProcess, type Session, type UtilityProcess } from 'electron';
import type { CutoutFiles } from '../../shared/cutout';
import { isInside } from '../mediaAccess';
import { lockRenderSession, type LockableSession } from '../animation/protocol';
import { CUTOUT_PAGE_URL, CUTOUT_PARTITION, CUTOUT_SCHEME, CUTOUT_TYPES, cutoutHeaders, cutoutRequestAllowed, cutoutRequestTarget } from './protocol';
import { CutoutError, type CutoutRequest } from './job';
import type { UtilityReport, UtilityStart } from './utility';

/**
 * Runs one cut-out: the locked, hidden page that runs the model (the animation renderer's
 * pattern, src/main/animation/electronTarget.ts), and a utility process that runs the job
 * (src/main/cutout/utility.ts: reading frames, smoothing, writing files). The main process only
 * starts both, hands each one end of a MessagePort (they then talk directly: no frame, matte or chunk
 * goes through this process), relays progress, and enforces the limits.
 *
 * The page: sandboxed renderer, context isolation, no Node; its own in-memory session where every
 * request but its own scheme is cancelled and everything else (WebRTC too) goes to a proxy that is not
 * there; no permissions, popups, navigation, downloads or devtools; the CSP and cross-origin isolation
 * with every answer. It reads only its own bundle and the downloaded model and runtime files, by name,
 * and never sees a file path. Limits: a minute without progress, 3 GB of memory for each of the two
 * processes; below normal priority; one cut-out at a time.
 */

export interface CutoutRunnerOptions {
  /** The built renderer folder (cutout.html and assets/). */
  pageDir: string;
  /** The built preload of the page, and the built utility process script. */
  preload: string;
  utility: string;
  memoryLimitBytes?: number;
  /** How long a cut-out may go without progress (default 90 s: the first frame waits for the model to load). */
  stallMs?: number;
}

export interface CutoutRunArgs {
  request: CutoutRequest;
  dir: string;
  ffmpeg: string;
  signal: AbortSignal;
  progress(p: number): void;
  reuse?: { matte: string; from: number; to: number } | null;
  threads?: number;
}

export class CutoutRunner {
  private busy = false;
  private ses: Session | null = null;
  private pageDir = '';
  /** The downloaded files the page may read, by name. */
  files: ReadonlyMap<string, string> = new Map();

  constructor(private readonly options: CutoutRunnerOptions) {}

  async init(): Promise<void> {
    this.pageDir = await realpath(this.options.pageDir).catch(() => this.options.pageDir);
    const ses = session.fromPartition(CUTOUT_PARTITION, { cache: false });
    this.ses = ses;
    await lockRenderSession(ses as unknown as LockableSession, cutoutRequestAllowed);
    ses.protocol.handle(CUTOUT_SCHEME, async (request) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      const t = cutoutRequestTarget(request.url, this.pageDir, this.files);
      if (!t) return new Response(null, { status: 404 });
      const file = t.kind === 'page' ? t.path : t.file;
      try {
        const real = await realpath(file);
        if (t.kind === 'page' && !isInside(this.pageDir, real)) return new Response(null, { status: 403 });
        const body = await readFile(real);
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), { status: 200, headers: cutoutHeaders(CUTOUT_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream') });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
  }

  run(a: CutoutRunArgs): Promise<CutoutFiles> {
    if (!this.ses) return Promise.reject(new CutoutError('Remove background is not ready yet. Try again in a moment.'));
    if (this.busy) return Promise.reject(new CutoutError('Another background removal is running.'));
    if (a.signal.aborted) return Promise.reject(new CutoutError('Cancelled.'));
    this.busy = true;
    const threads = Math.max(1, Math.min(a.threads ?? 4, Math.floor(cpus().length / 2) || 1));
    return new Promise<CutoutFiles>((resolve, reject) => {
      const win = new BrowserWindow({
        show: false,
        width: 320,
        height: 240,
        paintWhenInitiallyHidden: false,
        webPreferences: {
          partition: CUTOUT_PARTITION,
          preload: this.options.preload,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          webSecurity: true,
          backgroundThrottling: false,
          devTools: false,
          spellcheck: false,
          webviewTag: false,
          navigateOnDragDrop: false,
          disableDialogs: true,
          safeDialogs: true,
        },
      });
      const wc = win.webContents;
      let child: UtilityProcess | null = null;
      let settled = false;
      let last = Date.now();
      const settle = (err: Error | null, files?: CutoutFiles) => {
        if (settled) return;
        settled = true;
        this.busy = false;
        clearInterval(watch);
        a.signal.removeEventListener('abort', onAbort);
        try {
          if (!win.isDestroyed()) {
            if (err) wc.forcefullyCrashRenderer();
            win.destroy();
          }
        } catch {
          // Already gone.
        }
        if (child) {
          const c = child;
          // On a stop the job removes its unfinished files first; it is killed if it takes too long.
          if (err) c.postMessage({ type: 'stop' });
          setTimeout(() => c.kill(), err ? 3000 : 500).unref?.();
        }
        if (err) reject(err);
        else resolve(files!);
      };
      const onAbort = () => settle(new CutoutError('Cancelled.'));
      a.signal.addEventListener('abort', onAbort, { once: true });
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (e) => e.preventDefault());
      wc.on('will-redirect', (e) => e.preventDefault());
      wc.on('will-attach-webview', (e) => e.preventDefault());
      wc.on('render-process-gone', (_e, d) => settle(new CutoutError(d.reason === 'oom' ? 'The background removal used too much memory, so it was stopped.' : 'The background removal stopped unexpectedly. Try again.')));
      wc.on('did-fail-load', () => settle(new CutoutError('The background removal could not start. Try again.')));
      const memLimit = this.options.memoryLimitBytes ?? 3 * 1024 ** 3;
      const stallMs = this.options.stallMs ?? 90_000;
      const watch = setInterval(() => {
        const pids = [wc.isDestroyed() ? 0 : wc.getOSProcessId(), child?.pid ?? 0];
        const heavy = app.getAppMetrics().some((m) => pids.includes(m.pid) && m.memory.workingSetSize * 1024 > memLimit);
        if (heavy) settle(new CutoutError('The background removal used too much memory, so it was stopped.'));
        else if (Date.now() - last > stallMs) settle(new CutoutError('The background removal stopped moving forward, so it was stopped. Try again.'));
      }, 2000);
      // The job's process, and the page; each gets one end of the port once the page has its preload.
      const { port1, port2 } = new MessageChannelMain();
      child = utilityProcess.fork(this.options.utility, [], { serviceName: 'Cutroom remove background', stdio: 'ignore' });
      child.on('spawn', () => {
        try {
          if (child?.pid) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // A courtesy.
        }
      });
      child.on('message', (m: UtilityReport) => {
        if (settled || !m || typeof m !== 'object') return;
        last = Date.now();
        if (m.type === 'progress' && typeof m.p === 'number' && Number.isFinite(m.p)) a.progress(Math.max(0, Math.min(1, m.p)));
        else if (m.type === 'done' && m.files && typeof m.files.preview === 'string' && typeof m.files.matte === 'string') settle(null, { preview: m.files.preview, matte: m.files.matte });
        else if (m.type === 'error') settle(new CutoutError(String(m.message).slice(0, 400)));
      });
      child.on('exit', () => settle(new CutoutError('The background removal stopped unexpectedly. Try again.')));
      const start: UtilityStart = { type: 'start', request: a.request, dir: a.dir, ffmpeg: a.ffmpeg, threads, reuse: a.reuse ?? null };
      child.postMessage(start, [port2]);
      wc.once('dom-ready', () => {
        try {
          setPriority(wc.getOSProcessId(), osConstants.priority.PRIORITY_LOW);
        } catch {
          // A courtesy.
        }
        wc.postMessage('cutout:port', null, [port1]);
      });
      void win.loadURL(CUTOUT_PAGE_URL).catch(() => settle(new CutoutError('The background removal could not start. Try again.')));
    });
  }
}
