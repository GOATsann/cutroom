import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ANIM_FRAME_FORMATS, type AnimJobMessage } from '../shared/animation';
import { ANIM_TYPES } from '../main/animation/protocol';
import { MasterEncoder } from '../main/animation/master';
import { isInside } from '../main/mediaAccess';
import type { AnimationPropValue } from '../core/animation';

/**
 * Animations on a render machine: the same recipe player page this computer renders with
 * (src/renderer/anim/player.tsx, Remotion's web renderer: VP9 with alpha for the preview, each frame's
 * pixels for the export's ProRes 4444 copy), in Chrome Headless Shell instead of an Electron window.
 *
 * The page is served from a loopback server with a random path (nothing else on the machine can guess
 * it), with the bridge the Electron preload gives it (window.cutroomAnim) as a small script over fetch.
 * The page's lock: the CSP comes with every answer (only its own origin, no other network), every
 * other address goes to a proxy that is not there, WebRTC off; one frame at a time; the same limits
 * as on this computer (2 minutes plus 1.5 s a frame, a minute without a new frame).
 */

export interface AnimJob {
  recipe: { code: string; width: number; height: number; fps: number; frames: number; transparent: boolean; props: Record<string, AnimationPropValue> };
  /** Project files by the name the recipe uses, and where they are in the job folder. */
  assets: { path: string; file: string }[];
}

const CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "child-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** The bridge, over fetch to the server that served the page. */
const BRIDGE = `(() => {
  const base = new URL('./', location.href).href;
  const post = (path, body, type) => fetch(base + path, { method: 'POST', body, headers: type ? { 'Content-Type': type } : {} }).then((r) => { if (!r.ok) throw new Error('The render machine refused a frame.'); });
  window.cutroomAnim = {
    job: () => fetch(base + 'job').then((r) => r.json()),
    progress: (p) => { void post('progress?p=' + Number(p), '').catch(() => undefined); },
    frame: (pixels, format) => post('frame?format=' + encodeURIComponent(String(format)), pixels, 'application/octet-stream'),
    done: (webm) => post('done', webm, 'application/octet-stream'),
    fail: (message) => { void post('fail', String(message).slice(0, 2000), 'text/plain').catch(() => undefined); },
  };
})();`;

const MAX_WEBM = 1024 ** 3;

async function body(req: IncomingMessage, max: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > max) throw new Error('too large');
    parts.push(c);
  }
  return Buffer.concat(parts, n);
}

export async function renderAnimation(job: AnimJob, o: { chrome: string; pageDir: string; ffmpeg: string; outWebm: string; outMov: string; workDir: string; signal: AbortSignal; progress(p: number): void; note(t: string): void; gl?: string[]; sandbox?: boolean; allowNoSandbox?: boolean }): Promise<void> {
  const r = job.recipe;
  const token = randomBytes(18).toString('hex');
  // The page's key: set as a cookie through Chrome's pipe, required on every request.
  const key = randomBytes(24).toString('hex');
  const pageDir = await realpath(o.pageDir);
  const assets = new Map(job.assets.map((a) => [a.path, a.file]));
  const frameBytes = r.width * r.height * 4;
  let encoder: MasterEncoder | null = null;
  let format: string | null = null;
  let writing = false;
  let last = Date.now();
  let settle: (err: Error | null) => void = () => undefined;
  const finished = new Promise<void>((resolve, reject) => {
    let done = false;
    settle = (err) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve();
    };
  });
  const fail = (msg: string) => settle(new Error(msg));
  const reply = (res: ServerResponse, status: number, data?: Buffer | string, type = 'text/plain; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    res.end(data);
  };
  const server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const prefix = `/${token}/`;
      if (!hasKey(req.headers.cookie, key) || !u.pathname.startsWith(prefix)) return reply(res, 404);
      const rel = decodeURIComponent(u.pathname.slice(prefix.length));
      if (rel.includes('\0') || rel.split('/').some((p) => p === '..' || p === '.')) return reply(res, 404);
      if (req.method === 'GET') {
        if (rel === 'bridge.js') return reply(res, 200, BRIDGE, 'text/javascript; charset=utf-8');
        if (rel === 'job') {
          const msg: AnimJobMessage = { code: r.code, width: r.width, height: r.height, fps: r.fps, frames: r.frames, transparent: r.transparent, props: r.props, assets: job.assets.map((a) => a.path), delayRenderMs: 30_000 };
          return reply(res, 200, JSON.stringify(msg), 'application/json');
        }
        if (rel === 'animation.html') {
          const html = (await readFile(join(pageDir, 'animation.html'), 'utf8')).replace(/<script/, `<script src="./bridge.js"></script><script`);
          return reply(res, 200, html, 'text/html; charset=utf-8');
        }
        let file: string | null = null;
        if (rel.startsWith('asset/')) file = assets.get(rel.slice('asset/'.length)) ?? null;
        else if (rel.startsWith('assets/')) {
          const p = join(pageDir, ...rel.split('/'));
          file = isInside(pageDir, p) ? p : null;
        }
        const type = file ? ANIM_TYPES[extname(file).toLowerCase()] : undefined;
        if (!file || !type) return reply(res, 404);
        return reply(res, 200, await readFile(file), type);
      }
      if (req.method !== 'POST') return reply(res, 405);
      last = Date.now();
      if (rel === 'progress') {
        const p = Number(u.searchParams.get('p'));
        if (Number.isFinite(p)) o.progress(Math.max(0, Math.min(1, p)) * 0.97);
        return reply(res, 204);
      }
      if (rel === 'fail') {
        const text = (await body(req, 4000).catch(() => Buffer.from(''))).toString('utf8');
        reply(res, 204);
        return fail(/WebGL context/i.test(text) ? "This render machine's graphics can't draw 3D animations (WebGL is not available)." : `The animation's code failed: ${text.slice(0, 600)}`);
      }
      if (rel === 'frame') {
        const f = String(u.searchParams.get('format'));
        if (writing || !ANIM_FRAME_FORMATS[f] || (format !== null && format !== f) || (r.transparent && !/A$/.test(f))) {
          reply(res, 400);
          return fail("The animation's picture came out wrong. Ask Claude to check its code.");
        }
        writing = true;
        try {
          const px = await body(req, frameBytes);
          if (px.length !== frameBytes) throw new Error('size');
          if (!encoder) {
            format = f;
            encoder = new MasterEncoder(o.ffmpeg, { width: r.width, height: r.height, fps: r.fps, pixFmt: ANIM_FRAME_FORMATS[f], out: o.outMov, cwd: o.workDir });
          }
          if (encoder.frames >= r.frames) throw new Error('too many');
          await encoder.write(new Uint8Array(px.buffer, px.byteOffset, px.length));
          reply(res, 204);
        } catch {
          reply(res, 400);
          fail("The animation's picture came out wrong. Ask Claude to check its code.");
        } finally {
          writing = false;
        }
        return;
      }
      if (rel === 'done') {
        try {
          const webm = await body(req, Math.min(MAX_WEBM, (r.frames * frameBytes) / 8));
          if (webm.length < 32 || webm[0] !== 0x1a || webm[1] !== 0x45 || webm[2] !== 0xdf || webm[3] !== 0xa3) throw new Error("The animation's picture came out wrong.");
          if (!encoder || encoder.frames !== r.frames) throw new Error('The animation stopped before it was finished.');
          await encoder.finish();
          await writeFile(o.outWebm, webm, { flag: 'wx' });
          reply(res, 204);
          o.progress(1);
          settle(null);
        } catch (e) {
          reply(res, 400);
          fail(e instanceof Error ? e.message : 'The animation could not be saved.');
        }
        return;
      }
      return reply(res, 404);
    })().catch(() => {
      try {
        reply(res, 500);
      } catch {
        // Gone.
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/${token}/animation.html`;
  const base = chromeFlags({ port, workDir: o.workDir, width: r.width, height: r.height });
  let gl = o.gl && o.gl.length ? o.gl : SWIFTSHADER;
  let chrome = await launchChrome(o.chrome, [...base, ...gl], url, key, o.workDir, o.sandbox, o.allowNoSandbox);
  // GPU flags that don't start on this machine (a driver change since Test): the CPU's WebGL, and said so.
  if (!chrome.ok && !chrome.refused && gl !== SWIFTSHADER) {
    o.note('Animations draw on the processor here (Chrome could not start on the graphics chip)');
    gl = SWIFTSHADER;
    chrome = await launchChrome(o.chrome, [...base, ...gl], url, key, o.workDir, o.sandbox, o.allowNoSandbox);
  }
  if (chrome.refused) {
    server.close();
    throw new Error(chrome.err());
  }
  if (!chrome.ok) {
    server.close();
    throw new Error(`Chrome could not start on the render machine: ${chrome.err().trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
  }
  if (chrome.noSandbox) o.note("Chrome runs without its sandbox on this machine (Settings > Render machines says how to turn it on)");
  const limitMs = 120_000 + r.frames * 1500;
  const timer = setTimeout(() => fail(`The animation took longer than ${Math.round(limitMs / 60_000)} minutes to render, so it was stopped.`), limitMs);
  const watch = setInterval(() => {
    if (!writing && Date.now() - last > 60_000) fail('The animation stopped moving forward for a minute, so it was stopped. Ask Claude to check its code.');
  }, 2000);
  const onAbort = () => fail('Cancelled.');
  o.signal.addEventListener('abort', onAbort, { once: true });
  chrome.child.once('exit', () => fail(`Chrome stopped on the render machine: ${chrome.err().trim().split('\n').slice(-1)[0]?.slice(0, 200) ?? ''}`));
  try {
    await finished;
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    o.signal.removeEventListener('abort', onAbort);
    chrome.child.kill('SIGKILL');
    server.close();
    server.closeAllConnections?.();
    if (encoder) await (encoder as MasterEncoder).stop().catch(() => undefined);
  }
}

/** Software WebGL (every machine). */
export const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
/** GPU WebGL candidates by platform, best first (Test keeps the first whose renderer is a real GPU). */
export const GPU_GL: Record<string, string[][]> = {
  linux: [
    ['--use-angle=vulkan', '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--enable-gpu-rasterization'],
    ['--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu-rasterization'],
  ],
  darwin: [['--use-angle=metal', '--ignore-gpu-blocklist']],
};

/** Chrome's switches for a locked page served from 127.0.0.1:port (everything else to a dead proxy). */
export function chromeFlags(o: { port: number; workDir: string; width: number; height: number }): string[] {
  return [
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--mute-audio',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--window-size=${Math.min(o.width, 1920)},${Math.min(o.height, 1920)}`,
    `--user-data-dir=${join(o.workDir, 'chrome-profile')}`,
    // Everything but this page's own server goes to a proxy nobody serves (loopback too).
    '--proxy-server=socks5://127.0.0.1:9',
    `--proxy-bypass-list=<-loopback>;127.0.0.1:${o.port}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--remote-debugging-pipe',
  ];
}

/**
 * Chrome's DevTools protocol over its --remote-debugging-pipe (fd 3 in, fd 4 out, NUL-separated JSON):
 * only this process holds the pipe. Used to set the page's key cookie and open the page, so neither the
 * address nor the key is ever on Chrome's command line (other users of the machine can read that in ps).
 */
export class CdpPipe {
  private next = 0;
  private buf = '';
  private readonly pending = new Map<number, { res(v: unknown): void; rej(e: Error): void }>();
  constructor(private readonly w: NodeJS.WritableStream, r: NodeJS.ReadableStream) {
    r.on('data', (d: Buffer) => {
      this.buf += d.toString('utf8');
      let i = this.buf.indexOf('\0');
      while (i >= 0) {
        try {
          const msg = JSON.parse(this.buf.slice(0, i)) as { id?: number; result?: unknown; error?: { message?: string } };
          const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
          if (p) {
            this.pending.delete(msg.id!);
            if (msg.error) p.rej(new Error(String(msg.error.message ?? 'CDP error')));
            else p.res(msg.result);
          }
        } catch {
          // Not a message of ours.
        }
        this.buf = this.buf.slice(i + 1);
        i = this.buf.indexOf('\0');
      }
    });
    r.on('error', () => undefined);
    (w as NodeJS.WritableStream & { on(e: string, f: () => void): void }).on('error', () => undefined);
  }
  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    const id = ++this.next;
    this.w.write(`${JSON.stringify({ id, method, params })}\0`);
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`Chrome did not answer ${method}.`));
      }, timeoutMs);
      this.pending.set(id, {
        res: (v) => {
          clearTimeout(t);
          res(v);
        },
        rej: (e) => {
          clearTimeout(t);
          rej(e);
        },
      });
    });
  }
}

/** The cookie that carries a page's key (checked by its server on every request). */
export const KEY_COOKIE = 'cutroom_key';

/** Does a request carry this page's key (its cookie)? */
export function hasKey(cookieHeader: string | undefined, key: string): boolean {
  return (cookieHeader ?? '').split(';').some((c) => c.trim() === `${KEY_COOKIE}=${key}`);
}

/**
 * Start Chrome (on no page) and open `url` through the pipe with the key cookie set first. Its sandbox
 * first (unless Test found it can't work here: `sandbox` false). Without a usable sandbox (Ubuntu
 * 23.10+'s AppArmor rule, a root login) it starts again without one only when `allowNoSandbox` (the
 * person said yes for this machine), and says so (noSandbox).
 */
export async function launchChrome(chrome: string, flags: string[], url: string, key: string, cwd: string, sandbox?: boolean, allowNoSandbox = true): Promise<{ ok: boolean; child: ChildProcess; err(): string; noSandbox: boolean; refused?: boolean }> {
  const start = (noSandbox: boolean) => {
    const child = spawn(chrome, [...flags, ...(noSandbox ? ['--no-sandbox'] : [])], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], cwd });
    let err = '';
    child.stderr?.on('data', (d: Buffer) => {
      if (err.length < 4000) err += d.toString();
    });
    const cdp = new CdpPipe(child.stdio[3] as NodeJS.WritableStream, child.stdio[4] as NodeJS.ReadableStream);
    return { child, err: () => err, cdp };
  };
  /** Up and answering, the cookie set and the page opened: true; it exited first: false. */
  const open = async (c: ReturnType<typeof start>): Promise<boolean> => {
    const exited = new Promise<false>((r) => c.child.once('exit', () => r(false)));
    const ready = (async () => {
      await c.cdp.send('Browser.getVersion', {}, 10_000);
      const u = new URL(url);
      await c.cdp.send('Storage.setCookies', { cookies: [{ name: KEY_COOKIE, value: key, url: `${u.protocol}//${u.host}/`, path: '/', httpOnly: true }] });
      await c.cdp.send('Target.createTarget', { url });
      return true;
    })().catch(() => false);
    const r = await Promise.race([ready, exited]);
    if (!r) c.child.kill('SIGKILL');
    return r;
  };
  if (sandbox !== false) {
    const c = start(false);
    if (await open(c)) return { ok: true, child: c.child, err: c.err, noSandbox: false };
    if (!/sandbox|namespace/i.test(c.err())) return { ok: false, child: c.child, err: c.err, noSandbox: false };
  }
  if (!allowNoSandbox) {
    const c = start(false);
    c.child.kill('SIGKILL');
    return { ok: false, child: c.child, err: () => "Chrome's sandbox can't start on this machine, and animations without it are not allowed here.", noSandbox: true, refused: true };
  }
  const c = start(true);
  return { ok: await open(c), child: c.child, err: c.err, noSandbox: true };
}

/**
 * Test's WebGL probe: a page that reports WebGL's renderer string ("NVIDIA RTX A5000/PCIe/SSE2",
 * "SwiftShader"...), with these switches. Null when Chrome or WebGL did not start.
 */
export async function probeChrome(chrome: string, gl: string[], workDir: string, sandbox?: boolean): Promise<{ renderer: string | null; noSandbox: boolean; err: string }> {
  const token = randomBytes(18).toString('hex');
  const key = randomBytes(24).toString('hex');
  let resolveR: (v: string | null) => void = () => undefined;
  const got = new Promise<string | null>((r) => (resolveR = r));
  const page = `<!doctype html><script>const c=document.createElement('canvas');const g=c.getContext('webgl2')||c.getContext('webgl');let r='';if(g){const e=g.getExtension('WEBGL_debug_renderer_info');r=String(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):g.getParameter(g.RENDERER));}fetch('r',{method:'POST',body:r});</script>`;
  const server = createServer((req, res) => {
    if (!hasKey(req.headers.cookie, key)) {
      res.writeHead(404);
      return res.end();
    }
    if (req.url === `/${token}/p.html`) {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'" });
      return res.end(page);
    }
    if (req.url === `/${token}/r` && req.method === 'POST') {
      void body(req, 4000).then((b) => resolveR(b.toString('utf8').slice(0, 200) || null), () => resolveR(null));
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const c = await launchChrome(chrome, [...chromeFlags({ port, workDir, width: 320, height: 240 }), ...gl], `http://127.0.0.1:${port}/${token}/p.html`, key, workDir, sandbox);
  const renderer = c.ok ? await Promise.race([got, new Promise<null>((r) => setTimeout(() => r(null), 20_000))]) : null;
  c.child.kill('SIGKILL');
  server.close();
  server.closeAllConnections?.();
  return { renderer, noSandbox: c.noSandbox, err: c.err() };
}
