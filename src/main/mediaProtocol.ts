import { createReadStream, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import { MEDIA_SCHEME } from '../shared/api';
import type { MediaAccess } from './mediaAccess';

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * Must run before the app is ready. The scheme is not fetch-enabled, so pages
 * cannot read media bytes with fetch(); only media elements load from it.
 */
export function registerMediaScheme(others: Electron.CustomScheme[] = []): void {
  // One call registers every custom scheme (a second call would replace the first).
  protocol.registerSchemesAsPrivileged([
    ...others,
    // corsEnabled: media elements load it with crossOrigin so their sound can go through
    // Web Audio (volume above 100%, fades). Fetch stays off (supportFetchAPI is not set).
    { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true, corsEnabled: true } },
  ]);
}

/**
 * The Access-Control-Allow-Origin value for a request, or null for none. Only an
 * exact listed origin is answered; the opaque "null" origin (file:// pages,
 * sandboxed frames, data: URLs) never is, even if a caller lists it.
 */
export function allowedCorsOrigin(origin: string | null, allowedOrigins: readonly string[]): string | null {
  if (!origin || origin === 'null') return null;
  return allowedOrigins.includes(origin) ? origin : null;
}

/**
 * Serves granted media files (by real path) with HTTP range support so video can seek.
 * `allowedOrigins` are the page origins that may read it cross-origin: our own page
 * only (app://cutroom in the built app, the dev server's origin in development).
 */
export function handleMediaProtocol(access: MediaAccess, allowedOrigins: readonly string[], readable: (real: string) => Promise<string> = async (real) => real): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    const response = await serve(access, request, readable);
    // Never cache: whether a file may be read can change (the user may trust it later).
    response.headers.set('Cache-Control', 'no-store');
    // Media is served as its own type only; never sniffed into something else (a script or a page).
    response.headers.set('X-Content-Type-Options', 'nosniff');
    const allow = allowedCorsOrigin(request.headers.get('origin'), allowedOrigins);
    response.headers.set('Vary', 'Origin');
    if (allow) response.headers.set('Access-Control-Allow-Origin', allow);
    return response;
  });
}

async function serve(access: MediaAccess, request: Request, readable: (real: string) => Promise<string>): Promise<Response> {
  {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    let requested: string;
    try {
      requested = decodeURIComponent(new URL(request.url).pathname.slice(1));
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!isAbsolute(requested)) return new Response(null, { status: 400 });
    const granted = await access.check(requested);
    if (!granted) return new Response(null, { status: 403 });
    // A HEIC / HEIF photo is served as its display copy (heif.ts; made now if the cache lost it).
    let path: string;
    try {
      path = await readable(granted);
    } catch {
      return new Response(null, { status: 404 });
    }

    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return new Response(null, { status: 404 });
    }
    const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
    const range = request.headers.get('range');
    const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;

    if (!match || (!match[1] && !match[2])) {
      const body = Readable.toWeb(createReadStream(path)) as ReadableStream;
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' },
      });
    }

    let start: number;
    let end: number;
    if (!match[1]) {
      start = Math.max(0, size - Number(match[2]));
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream;
    return new Response(body, {
      status: 206,
      headers: {
        'Content-Type': type,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }
}
