import { readFile, realpath } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { protocol } from 'electron';
import { isInside } from './mediaAccess';

/**
 * The editor page is served from its own privileged scheme, app://cutroom/,
 * instead of file://. That gives the page a real origin ("app://cutroom")
 * rather than the opaque "null" every file:// page shares, so the media
 * scheme can answer exactly this page and nothing else, and the page's
 * Content Security Policy ('self') no longer covers file: URLs at all.
 */
export const APP_SCHEME = 'app';
export const APP_HOST = 'cutroom';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_INDEX_URL = `${APP_ORIGIN}/index.html`;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

/** Must run before the app is ready (together with the media scheme). */
export function appSchemePrivileges(): Electron.CustomScheme {
  // standard + secure: a normal origin with relative URLs, treated like https (module scripts work).
  return { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } };
}

/**
 * Where a request for app://cutroom/<path> points inside the bundle, or null
 * when it is not a plain path under the bundle (another host, "..", a link
 * that leads out). Exported for unit tests.
 */
export function bundlePathFor(url: string, bundle: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${APP_SCHEME}:` || u.host !== APP_HOST) return null;
  let rel: string;
  try {
    rel = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0') || rel.split('/').some((part) => part === '..')) return null;
  const path = join(bundle, rel);
  return isInside(bundle, path) ? path : null;
}

/** Serve the renderer bundle (read-only, GET only) on app://cutroom/. */
export async function handleAppProtocol(bundleDir: string): Promise<void> {
  const bundle = await realpath(bundleDir).catch(() => bundleDir);
  protocol.handle(APP_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    const path = bundlePathFor(request.url, bundle);
    if (!path) return new Response(null, { status: 404 });
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      return new Response(null, { status: 404 });
    }
    // A link inside the bundle that points elsewhere is refused like any outside path.
    if (!isInside(bundle, real)) return new Response(null, { status: 403 });
    let body: Buffer;
    try {
      body = await readFile(real);
    } catch {
      return new Response(null, { status: 404 });
    }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), {
      status: 200,
      headers: {
        'Content-Type': TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      },
    });
  });
}
