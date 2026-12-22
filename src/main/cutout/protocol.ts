import { extname, join } from 'node:path';
import { isInside } from '../mediaAccess';

/**
 * The Remove background page's own scheme, on its own in-memory session, locked like the
 * animation renderer's (src/main/animation/protocol.ts, lockRenderSession): cutroom-cutout://page/
 * serves the prebuilt page (cutout.html and its scripts, nothing else) and, under files/, only the
 * model and the runtime files Cutroom downloaded and checked (by name). Every other request of that
 * session (http, https, ws, file, the editor's media scheme) is cancelled before it leaves. The
 * footage never goes through the scheme: the job hands the page each frame's pixels over a port.
 *
 * The answers carry COOP/COEP/CORP so the page is cross-origin isolated: onnxruntime's threads need
 * SharedArrayBuffer. Without it the model runs on one thread (slower, the same mattes).
 */
export const CUTOUT_SCHEME = 'cutroom-cutout';
export const CUTOUT_PARTITION = 'cutroom-cutout';
export const CUTOUT_PAGE_URL = `${CUTOUT_SCHEME}://page/cutout.html`;
/** Where the page reads a downloaded file ("files/modnet.onnx"). */
export const CUTOUT_FILES_BASE = `${CUTOUT_SCHEME}://page/files/`;

/** Before the app is ready, with the other schemes (registerMediaScheme). */
export function cutoutSchemePrivileges(): Electron.CustomScheme {
  return { scheme: CUTOUT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } };
}

export const CUTOUT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
};

export type CutoutTarget = { kind: 'page'; path: string } | { kind: 'file'; file: string } | null;

/**
 * What a request of the page may read: a file of the page's bundle (cutout.html and assets/), or one
 * of the downloaded files by its name (`files` maps name to path), else null (refused).
 */
export function cutoutRequestTarget(url: string, pageDir: string, files: ReadonlyMap<string, string>): CutoutTarget {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${CUTOUT_SCHEME}:` || u.search || u.username || u.password || u.port || u.host !== 'page') return null;
  let rel: string;
  try {
    rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (!rel || rel.includes('\0') || rel.includes('\\') || rel.split('/').some((p) => p === '..' || p === '.' || p === '')) return null;
  if (rel.startsWith('files/')) {
    const file = files.get(rel.slice('files/'.length));
    return file ? { kind: 'file', file } : null;
  }
  if (rel !== 'cutout.html' && !rel.startsWith('assets/')) return null;
  if (!CUTOUT_TYPES[extname(rel).toLowerCase()]) return null;
  const path = join(pageDir, ...rel.split('/'));
  return isInside(pageDir, path) ? { kind: 'page', path } : null;
}

/** Requests the session lets through: its own scheme only. */
export function cutoutRequestAllowed(url: string): boolean {
  return url.startsWith(`${CUTOUT_SCHEME}://`);
}

/** The page's Content Security Policy (also in cutout.html): only its own scheme; WebAssembly but no eval. */
export const CUTOUT_CSP = [
  "default-src 'none'",
  // Its bundle, onnxruntime's glue (and the workers it starts from it); WebAssembly but no eval.
  `script-src ${CUTOUT_SCHEME}: 'wasm-unsafe-eval'`,
  // blob: for workers only: mediabunny splits each frame's colour and alpha (the VP9-with-alpha preview copy)
  // in a worker it starts from a blob of its own code; without it every cut-out failed at its first frame
  // ("Color/alpha splitter worker error", found by an end-to-end run). Scripts stay on the page's scheme.
  `worker-src ${CUTOUT_SCHEME}: blob:`,
  // The model and the WebAssembly, fetched from its own scheme.
  `connect-src ${CUTOUT_SCHEME}:`,
  "style-src 'none'",
  "img-src 'none'",
  "media-src 'none'",
  "font-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** Headers on every answer of the scheme: the policy, no sniffing, no caching, cross-origin isolation. */
export function cutoutHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CUTOUT_CSP,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}
