import { extname, join } from 'node:path';
import { isInside } from '../mediaAccess';

/**
 * The render page's own scheme, on its own in-memory session: cutroom-anim://player/ serves
 * the prebuilt recipe player (animation.html and its scripts, nothing else), and
 * cutroom-anim://player/asset/<path> only the project files of the animation being rendered, read-only. Every other request of
 * that session (http, https, ws, file, the editor's media scheme) is cancelled before it leaves.
 */
export const ANIM_SCHEME = 'cutroom-anim';
export const ANIM_PARTITION = 'cutroom-anim';
export const ANIM_PAGE_URL = `${ANIM_SCHEME}://player/animation.html`;
/** Where the page reads a project file the recipe names ("media/uno.glb"). */
export const ANIM_ASSET_BASE = `${ANIM_SCHEME}://player/asset/`;

/** Before the app is ready, with the other schemes (registerMediaScheme). */
export function animSchemePrivileges(): Electron.CustomScheme {
  return { scheme: ANIM_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } };
}

export const ANIM_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.stl': 'model/stl',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

export type AnimTarget = { kind: 'page'; path: string } | { kind: 'asset'; file: string } | null;

/**
 * What a request of the render page may read: a file of the player bundle (the page and assets/),
 * or one of this render's project files (by the path the recipe names it), else null (refused).
 */
export function animRequestTarget(url: string, pageDir: string, assets: ReadonlyMap<string, string>): AnimTarget {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${ANIM_SCHEME}:` || u.search || u.username || u.password || u.port) return null;
  let rel: string;
  try {
    rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (!rel || rel.includes('\0') || rel.includes('\\') || rel.split('/').some((p) => p === '..' || p === '.' || p === '')) return null;
  if (u.host !== 'player') return null;
  // Project files on the page's own origin (so pictures never taint the canvas the renderer reads).
  if (rel.startsWith('asset/')) {
    const file = assets.get(rel.slice('asset/'.length));
    return file ? { kind: 'asset', file } : null;
  }
  // The page itself and the bundle's assets folder: never the editor's own page.
  if (rel !== 'animation.html' && !rel.startsWith('assets/')) return null;
  if (!ANIM_TYPES[extname(rel).toLowerCase()]) return null;
  const path = join(pageDir, ...rel.split('/'));
  return isInside(pageDir, path) ? { kind: 'page', path } : null;
}

/** Requests the render session lets through: its own scheme, and in-page blob and data URLs. */
export function animRequestAllowed(url: string): boolean {
  return url.startsWith(`${ANIM_SCHEME}://`) || url.startsWith('blob:') || url.startsWith('data:');
}

/** The render page's Content Security Policy (also in animation.html): only its own scheme, no network. */
export const ANIM_CSP = [
  "default-src 'none'",
  // 'unsafe-eval': the recipe is compiled and run inside this locked page (never in Cutroom's own processes).
  `script-src ${ANIM_SCHEME}: 'unsafe-eval'`,
  `style-src ${ANIM_SCHEME}: 'unsafe-inline'`,
  `img-src ${ANIM_SCHEME}: blob: data:`,
  `media-src ${ANIM_SCHEME}: blob: data:`,
  `font-src ${ANIM_SCHEME}: data:`,
  `connect-src ${ANIM_SCHEME}: blob: data:`,
  `worker-src blob: ${ANIM_SCHEME}:`,
  "frame-src 'none'",
  "child-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** The parts of an Electron session the lock uses (a plain object in unit tests). */
export interface LockableSession {
  setProxy(config: { proxyRules: string; proxyBypassRules: string }): Promise<void>;
  setPermissionRequestHandler(handler: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void): void;
  setPermissionCheckHandler(handler: () => boolean): void;
  webRequest: { onBeforeRequest(listener: (details: { url: string }, callback: (r: { cancel: boolean }) => void) => void): void };
  on(event: 'will-download', listener: (e: { preventDefault(): void }) => void): void;
}

/**
 * Lock the render session: no permissions, no downloads, every request but the page's own scheme
 * cancelled, and every connection the request filter does not see (WebRTC's TURN over TCP, from the
 * page or from an iframe's realm) sent to a proxy that is not there, loopback included
 * ("<-loopback>": Chromium otherwise connects to 127.0.0.1 directly). The page's WebRTC policy
 * ("disable_non_proxied_udp", set on the window) keeps WebRTC on that dead proxy.
 */
export async function lockRenderSession(ses: LockableSession, allowed: (url: string) => boolean = animRequestAllowed): Promise<void> {
  await ses.setProxy({ proxyRules: DEAD_PROXY, proxyBypassRules: '<-loopback>' });
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (e) => e.preventDefault());
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowed(details.url) }));
}

/** A proxy nobody serves (the discard port): connections through it fail. */
export const DEAD_PROXY = 'socks5://127.0.0.1:9';

