import { readFile, realpath } from 'node:fs/promises';
import { constants as osConstants, setPriority } from 'node:os';
import { extname, join } from 'node:path';
import { BrowserWindow, MessageChannelMain, app, ipcMain, session, type IpcMainInvokeEvent, type MessagePortMain, type Session } from 'electron';
import type { FaceBox, FaceTile } from '../../core/faceModel';
import { MAX_SUBJECT_ASKS, checkFaceAsk, type SubjectFacesReply, type SubjectFromPage, type SubjectToPage } from '../../shared/subject';
import type { FaceAsk } from '../../core';
import { lockRenderSession, type LockableSession } from '../animation/protocol';
import { cutoutAssetsReady, ensureCutoutAssets } from '../cutout/assets';
import { spawnTool } from '../guardedSpawn';
import { isHeifPath, stillCopyFor } from '../heif';
import { fileStamp, isInside, type MediaAccess } from '../mediaAccess';
import { FACE_MODEL, SUBJECT_RUNTIME, subjectModelDir, subjectRuntimeDir } from './assets';
import { SUBJECT_PAGE_URL, SUBJECT_PARTITION, SUBJECT_SCHEME, SUBJECT_TYPES, subjectHeaders, subjectRequestAllowed, subjectRequestTarget } from './protocol';
import { SubjectService, type SubjectEngine } from './service';

/**
 * The "covers the subject" check, wired into the app: the locked face page (hidden, on its
 * own locked session: no Node, no network, the model and runtime by name only), the frame reader
 * (ffmpeg, one small frame at a time, below normal priority) and the editor's `subject:faces`.
 * The page opens when there is work and closes after a minute without; one frame is in it at a time.
 */

export interface SubjectSetupDeps {
  access: MediaAccess;
  trusted(event: IpcMainInvokeEvent): boolean;
  /** The built renderer folder (subject.html and assets/) and the page's built preload. */
  pageDir: string;
  preload: string;
  ffmpeg(): string | null;
}

/** A frame may take this long to read, and the model this long to answer. */
const READ_MS = 20_000;
const DETECT_MS = 30_000;

class SubjectError extends Error {}

/** Read one frame as RGB at width x height: the file's own picture (HEIC through its display copy). */
async function readFrame(ffmpeg: string, file: { real: string; still: boolean; seconds: number }, width: number, height: number, signal: AbortSignal): Promise<Uint8Array> {
  const src = file.still && isHeifPath(file.real) ? await stillCopyFor(file.real) : file.real;
  const args = ['-nostdin', '-v', 'error', ...(file.still ? [] : ['-ss', file.seconds.toFixed(3)]), '-i', src, '-frames:v', '1', '-an', '-sn', '-dn', '-vf', `scale=${width}:${height}:flags=area,format=rgb24`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'];
  const want = width * height * 3;
  return new Promise<Uint8Array>((resolve, reject) => {
    const child = spawnTool(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // A courtesy.
    }
    const parts: Buffer[] = [];
    let got = 0;
    const stop = () => child.kill();
    const timer = setTimeout(stop, READ_MS);
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (b: Buffer) => {
      if (got < want) parts.push(b);
      got += b.length;
    });
    child.on('close', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (got < want) return reject(new SubjectError('The frame could not be read.'));
      resolve(new Uint8Array(Buffer.concat(parts).subarray(0, want)));
    });
  });
}

/** The hidden face page: opened on demand, one frame in it at a time. */
class FacePage {
  private ses: Session | null = null;
  private win: BrowserWindow | null = null;
  private port: MessagePortMain | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private readonly calls = new Map<number, { resolve(f: FaceBox[]): void; reject(e: Error): void }>();
  files: ReadonlyMap<string, string> = new Map();

  constructor(
    private readonly pageDir: string,
    private readonly preload: string,
  ) {}

  async init(): Promise<void> {
    const pageDir = await realpath(this.pageDir).catch(() => this.pageDir);
    const ses = session.fromPartition(SUBJECT_PARTITION, { cache: false });
    this.ses = ses;
    await lockRenderSession(ses as unknown as LockableSession, subjectRequestAllowed);
    ses.protocol.handle(SUBJECT_SCHEME, async (request) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      const t = subjectRequestTarget(request.url, pageDir, this.files);
      if (!t) return new Response(null, { status: 404 });
      try {
        const real = await realpath(t.kind === 'page' ? t.path : t.file);
        if (t.kind === 'page' && !isInside(pageDir, real)) return new Response(null, { status: 403 });
        const body = await readFile(real);
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), { status: 200, headers: subjectHeaders(SUBJECT_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream') });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
  }

  private open(): Promise<void> {
    if (this.ready) return this.ready;
    if (!this.ses) return Promise.reject(new SubjectError('The face check is not set up.'));
    this.ready = new Promise<void>((resolve, reject) => {
      const win = new BrowserWindow({
        show: false,
        width: 160,
        height: 120,
        paintWhenInitiallyHidden: false,
        webPreferences: {
          partition: SUBJECT_PARTITION,
          preload: this.preload,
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
      this.win = win;
      const wc = win.webContents;
      const fail = (message: string) => {
        reject(new SubjectError(message));
        this.close(message);
      };
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (e) => e.preventDefault());
      wc.on('will-redirect', (e) => e.preventDefault());
      wc.on('will-attach-webview', (e) => e.preventDefault());
      wc.on('render-process-gone', () => fail('The face check stopped unexpectedly.'));
      wc.on('did-fail-load', () => fail('The face check could not start.'));
      const { port1, port2 } = new MessageChannelMain();
      this.port = port1;
      port1.on('message', (e) => {
        const m = e.data as SubjectFromPage;
        if (!m || typeof m !== 'object') return;
        if (m.kind === 'ready') resolve();
        else if (m.kind === 'faces') {
          const c = this.calls.get(m.id);
          this.calls.delete(m.id);
          c?.resolve(Array.isArray(m.faces) ? m.faces.slice(0, 32) : []);
        } else if (m.kind === 'fail') {
          if (typeof m.id === 'number') {
            const c = this.calls.get(m.id);
            this.calls.delete(m.id);
            c?.reject(new SubjectError(String(m.message).slice(0, 300)));
          } else fail(String(m.message).slice(0, 300));
        }
      });
      port1.start();
      wc.once('dom-ready', () => {
        try {
          setPriority(wc.getOSProcessId(), osConstants.priority.PRIORITY_LOW);
        } catch {
          // A courtesy.
        }
        wc.postMessage('subject:port', null, [port2]);
      });
      void win.loadURL(SUBJECT_PAGE_URL).catch(() => fail('The face check could not start.'));
    });
    return this.ready;
  }

  async detect(rgb: Uint8Array, width: number, height: number, tiles: FaceTile[], signal: AbortSignal): Promise<FaceBox[]> {
    await this.open();
    const port = this.port;
    if (!port) throw new SubjectError('The face check is not running.');
    const id = this.nextId++;
    return new Promise<FaceBox[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new SubjectError('The face check took too long.'));
        this.close('The face check took too long.');
      }, DETECT_MS);
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        done();
        this.calls.delete(id);
        reject(new SubjectError('Stopped.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.calls.set(id, {
        resolve: (f) => (done(), resolve(f)),
        reject: (e) => (done(), reject(e)),
      });
      const msg: SubjectToPage = { kind: 'detect', id, rgb, width, height, tiles };
      port.postMessage(msg);
    });
  }

  close(reason = 'The face check closed.'): void {
    for (const c of this.calls.values()) c.reject(new SubjectError(reason));
    this.calls.clear();
    try {
      this.port?.postMessage({ kind: 'stop' } satisfies SubjectToPage);
      this.port?.close();
    } catch {
      // Already closed.
    }
    this.port = null;
    this.ready = null;
    const win = this.win;
    this.win = null;
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {
      // Already gone.
    }
  }
}

/**
 * Set the check up: returns the service (agents use it through AgentService) and answers the editor's
 * `subject:faces` (the faces in some footage frames, waiting at most a few seconds).
 */
export async function setUpSubjectCheck(deps: SubjectSetupDeps): Promise<SubjectService> {
  const userData = app.getPath('userData');
  // Test runs (unpackaged only) read the model and runtime from a folder of their own and never download.
  const testDir = !app.isPackaged ? process.env.CUTROOM_SUBJECT_DIR : undefined;
  const offline = !app.isPackaged && process.env.CUTROOM_SUBJECT_OFFLINE === '1';
  const modelDir = testDir || subjectModelDir(userData);
  const runtimeDir = testDir || subjectRuntimeDir(userData);
  const page = new FacePage(deps.pageDir, deps.preload);
  await page.init();
  page.files = new Map([[FACE_MODEL.name, join(modelDir, FACE_MODEL.name)], ...SUBJECT_RUNTIME.map((a) => [a.name, join(runtimeDir, a.name)] as [string, string])]);
  const engine: SubjectEngine = {
    ensureReady: async (signal) => {
      if (offline) {
        if (!(await cutoutAssetsReady(modelDir, [FACE_MODEL])) || !(await cutoutAssetsReady(runtimeDir, SUBJECT_RUNTIME))) throw new SubjectError('The face model is not in the test folder (downloads are off in tests).');
        return;
      }
      await ensureCutoutAssets(modelDir, { assets: [FACE_MODEL], signal });
      await ensureCutoutAssets(runtimeDir, { assets: SUBJECT_RUNTIME, signal });
    },
    readFrame: (file, width, height, signal) => {
      const ffmpeg = deps.ffmpeg();
      if (!ffmpeg) return Promise.reject(new SubjectError('Cutroom is still setting up its video tools.'));
      return readFrame(ffmpeg, file, width, height, signal);
    },
    detect: (rgb, width, height, tiles, signal) => page.detect(rgb, width, height, tiles, signal),
    idle: () => page.close(),
  };
  const service = new SubjectService({
    engine,
    resolve: async (path) => {
      const real = await deps.access.check(path);
      if (!real) return null;
      return { real, stamp: await fileStamp(real).catch(() => '') };
    },
  });
  ipcMain.handle('subject:faces', async (event, asks: unknown, wait: unknown): Promise<SubjectFacesReply[]> => {
    if (!deps.trusted(event)) throw new Error('Request refused: not from the editor window.');
    if (!Array.isArray(asks)) return [];
    const list = asks.slice(0, MAX_SUBJECT_ASKS).map(checkFaceAsk).filter((a): a is FaceAsk => Boolean(a));
    const ms = typeof wait === 'number' && Number.isFinite(wait) ? Math.max(0, Math.min(10_000, wait)) : 0;
    const found = await service.faces(list, ms);
    return [...found].map(([key, faces]) => ({ key, faces }));
  });
  return service;
}
