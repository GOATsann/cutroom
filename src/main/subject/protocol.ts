import { extname, join } from 'node:path';
import { isInside } from '../mediaAccess';

/**
 * The face page's own scheme (the "covers the subject" check), on its own in-memory session,
 * locked like Remove background's page (src/main/cutout/protocol.ts): cutroom-subject://page/ serves the
 * prebuilt page (subject.html and its scripts, nothing else) and, under files/, only the face model and
 * the runtime files Cutroom downloaded and checked (by name). Every other request of that session is
 * cancelled. The footage never goes through the scheme: the main process hands the page each frame's
 * pixels over a port.
 */
export const SUBJECT_SCHEME = 'cutroom-subject';
export const SUBJECT_PARTITION = 'cutroom-subject';
export const SUBJECT_PAGE_URL = `${SUBJECT_SCHEME}://page/subject.html`;

/** Before the app is ready, with the other schemes (registerMediaScheme). */
export function subjectSchemePrivileges(): Electron.CustomScheme {
  return { scheme: SUBJECT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } };
}

export const SUBJECT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
};

export type SubjectTarget = { kind: 'page'; path: string } | { kind: 'file'; file: string } | null;

/** What a request of the page may read: subject.html or its assets/, or a downloaded file by name; else null. */
export function subjectRequestTarget(url: string, pageDir: string, files: ReadonlyMap<string, string>): SubjectTarget {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${SUBJECT_SCHEME}:` || u.search || u.username || u.password || u.port || u.host !== 'page') return null;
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
  if (rel !== 'subject.html' && !rel.startsWith('assets/')) return null;
  if (!SUBJECT_TYPES[extname(rel).toLowerCase()]) return null;
  const path = join(pageDir, ...rel.split('/'));
  return isInside(pageDir, path) ? { kind: 'page', path } : null;
}

/** Requests the session lets through: its own scheme only. */
export function subjectRequestAllowed(url: string): boolean {
  return url.startsWith(`${SUBJECT_SCHEME}://`);
}

/** The page's Content Security Policy: only its own scheme; WebAssembly but no eval; no workers, styles or pictures. */
export const SUBJECT_CSP = [
  "default-src 'none'",
  `script-src ${SUBJECT_SCHEME}: 'wasm-unsafe-eval'`,
  `connect-src ${SUBJECT_SCHEME}:`,
  "worker-src 'none'",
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

export function subjectHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': SUBJECT_CSP,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}
