import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { link, lstat, mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { writeFileAtomic } from '../main/atomicWrite';

/**
 * download_to_media, the chat's one way to bring a file from the web into a project.
 *
 * - https only (every redirect too), no names or passwords in the link, no local or private addresses.
 * - EVERY download asks the person first, in the chat ("Download arduino-uno.glb (CC BY 4.0, 4.2 MB)
 *   into media?"), before a byte of the file is read.
 * - Saved ONLY into the project's own media/ folder (a real folder, never a link), under a tidied name
 *   (no folders, no "..", an allowed type); never over an existing file (a taken name gets a number).
 * - At most 500 MB (checked before asking when the server says the size, and while reading).
 * - The link, license and credit are kept with the file (media/credits.json), shown in Media and
 *   written as a credits list next to an export that uses the file.
 */

export const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
export const CREDITS_FILE = 'credits.json';

/** The file types a download may be, by extension. */
export const DOWNLOAD_TYPES: Record<string, 'video' | 'audio' | 'image' | 'model' | 'font'> = {
  mp4: 'video',
  mov: 'video',
  m4v: 'video',
  webm: 'video',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  aac: 'audio',
  flac: 'audio',
  ogg: 'audio',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  heic: 'image',
  heif: 'image',
  hif: 'image',
  glb: 'model',
  gltf: 'model',
  stl: 'model',
  ttf: 'font',
  otf: 'font',
  woff: 'font',
  woff2: 'font',
};

export class DownloadError extends Error {}
const refuse = (m: string): never => {
  throw new DownloadError(m);
};

/**
 * Addresses a download may never reach: this computer, private networks, link-local,
 * carrier-grade NAT, benchmarking, multicast and reserved ranges, and every IPv6 form of them (mapped,
 * compatible, NAT64). Checked for an address in the link AND for every address a name resolves to, on
 * every hop, in the lookup the connection itself uses (so a name that later resolves elsewhere can't slip by).
 */
// Two lists: node's BlockList also matches an IPv4 address against IPv6 rules for the mapped range
// (::ffff:0:0/96 would then block every IPv4 address), so each family is checked against its own.
const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10], ['::ffff:0:0', 96], ['::', 96], ['64:ff9b::', 96]] as const) BLOCKED_V6.addSubnet(net, prefix, 'ipv6');

/** An address a download must not reach (anything that is not an address counts as blocked). */
export function blockedAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return true;
  return family === 4 ? BLOCKED_V4.check(address, 'ipv4') : BLOCKED_V6.check(address, 'ipv6');
}

/** A host name or address, without brackets or a trailing dot ("localhost." is localhost). */
function bareHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/** A local, private or link-local host by its name or address (names are checked again when they resolve). */
function privateHost(host: string): boolean {
  const h = bareHost(host);
  if (isIP(h)) return blockedAddress(h);
  return h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa');
}

type LookupAll = (host: string, options: { all: true }, cb: (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void) => void;

/** The lookup the connection uses: every address the name resolves to must be public, or nothing connects. */
export function makeSafeLookup(resolve: LookupAll = dnsLookup as unknown as LookupAll) {
  return (host: string, options: { all?: boolean }, cb: (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void) => {
    resolve(host, { all: true }, (err, addresses) => {
      if (err) return cb(err, '');
      if (!addresses.length || addresses.some((a) => blockedAddress(a.address))) return cb(new DownloadError('That link leads to this computer or a private network, so it is refused.'), '');
      if (options?.all) cb(null, addresses);
      else cb(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** The real fetch for downloads: node's https with the safe lookup (one request per hop; downloadToMedia follows redirects). */
export const safeHttpsFetch: FetchLike = (url, init) =>
  new Promise((resolveFetch, reject) => {
    const req = httpsRequest(url, { method: 'GET', headers: init.headers, lookup: makeSafeLookup() as never, signal: init.signal }, (res) => {
      const it = res[Symbol.asyncIterator]();
      resolveFetch({
        status: res.statusCode ?? 0,
        headers: {
          get: (n) => {
            const v = res.headers[n.toLowerCase()];
            return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v);
          },
        },
        body: {
          getReader: () => ({
            read: async () => {
              const r = await it.next();
              return r.done ? { done: true } : { done: false, value: new Uint8Array(r.value as Buffer) };
            },
            cancel: async () => void res.destroy(),
          }),
        },
      });
    });
    req.on('error', reject);
    req.end();
  });

/** A download link, checked: https, no credentials, a public host. */
export function checkDownloadUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw.trim()) refuse('Pass the file\'s https link as "url".');
  let url: URL;
  try {
    url = new URL((raw as string).trim());
  } catch {
    return refuse('That is not a valid link. Pass the full https link to the file.');
  }
  if (url.protocol !== 'https:') refuse('Only https links can be downloaded. Find the https link to the file.');
  if (url.username || url.password) refuse('Links with a name or password in them are refused.');
  if (privateHost(url.hostname)) refuse('Links to this computer or a private network are refused.');
  return url;
}

/** One line of text for a license or credit (no control characters), at most 200 characters. */
export function cleanLine(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') refuse('license and credit must be text.');
  const t = (v as string).replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁩﻿]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return t || undefined;
}

/** A safe file name in media/: no folders, no "..", no hidden file, letters, digits and a few marks, an allowed type. */
export function safeFileName(raw: unknown): { name: string; ext: string; kind: (typeof DOWNLOAD_TYPES)[string] } {
  if (typeof raw !== 'string' || !raw.trim()) refuse('Pass a file name as "filename", for example "arduino-uno.glb".');
  const last = (raw as string).split(/[\\/]/).pop() ?? '';
  let name = last
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁩﻿]/g, '')
    .replace(/[^\p{L}\p{N} ._()-]+/gu, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.-]+|[\s.]+$/g, '');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  const kind = DOWNLOAD_TYPES[ext];
  if (!kind) refuse(`That file type can't be downloaded. Allowed: ${Object.keys(DOWNLOAD_TYPES).join(', ')}.`);
  let stem = name.slice(0, dot).replace(/\.+/g, '.').replace(/[\s.]+$/g, '');
  if (!stem || stem === '.' || stem === '..') stem = 'download';
  if (stem.length > 100) stem = stem.slice(0, 100).trimEnd();
  name = `${stem}.${ext}`;
  if (name === CREDITS_FILE) refuse(`"${CREDITS_FILE}" is Cutroom's own file. Pick another name.`);
  return { name, ext, kind: kind as (typeof DOWNLOAD_TYPES)[string] };
}

/** "x.glb", then "x 2.glb", "x 3.glb"… */
export function numberedFileName(name: string, n: number): string {
  if (n <= 1) return name;
  const dot = name.lastIndexOf('.');
  return `${name.slice(0, dot)} ${n}${name.slice(dot)}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** The question the person answers: "Download arduino-uno.glb (CC BY 4.0, 4.2 MB) into media?" */
export function downloadQuestion(name: string, license: string | undefined, bytes: number | null): string {
  const parts = [license, bytes !== null ? formatBytes(bytes) : null].filter(Boolean);
  return `Download ${name}${parts.length ? ` (${parts.join(', ')})` : ''} into media?`;
}

/** Where a downloaded file came from (kept in media/credits.json). */
export interface CreditEntry {
  /** The file, relative to the project folder ("media/arduino-uno.glb"). */
  file: string;
  source: string;
  license?: string;
  credit?: string;
  downloadedAt: string;
}

/** The credits list read back (a damaged or foreign file reads as empty; bad rows are dropped). */
export function parseCredits(raw: unknown): CreditEntry[] {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { files?: unknown }).files) ? ((raw as { files: unknown[] }).files as Record<string, unknown>[]) : [];
  const out: CreditEntry[] = [];
  for (const e of list.slice(0, 5000)) {
    if (!e || typeof e.file !== 'string' || !/^media\/[^/\\]+$/.test(e.file) || typeof e.source !== 'string') continue;
    out.push({ file: e.file, source: e.source.slice(0, 2000), ...(typeof e.license === 'string' ? { license: e.license.slice(0, 200) } : {}), ...(typeof e.credit === 'string' ? { credit: e.credit.slice(0, 200) } : {}), downloadedAt: typeof e.downloadedAt === 'string' ? e.downloadedAt.slice(0, 40) : '' });
  }
  return out;
}

/** The list with this file's entry added (an earlier entry for the same file is replaced). */
export function addCredit(list: readonly CreditEntry[], entry: CreditEntry): CreditEntry[] {
  return [...list.filter((e) => e.file !== entry.file), entry];
}

/** A plain CREDITS list for the files used (all of them when `used` is left out). Empty when nothing is credited. */
export function creditsText(list: readonly CreditEntry[], used?: ReadonlySet<string>): string {
  const rows = list.filter((e) => !used || used.has(e.file));
  if (!rows.length) return '';
  return `CREDITS\n\n${rows.map((e) => [e.file.replace(/^media\//, ''), e.credit ? `By ${e.credit}` : null, e.license ? `License: ${e.license}` : null, `Source: ${e.source}`].filter(Boolean).join('\n')).join('\n\n')}\n`;
}

export async function readCredits(projectDir: string): Promise<CreditEntry[]> {
  try {
    return parseCredits(JSON.parse(await readFile(join(projectDir, 'media', CREDITS_FILE), 'utf8')));
  } catch {
    return [];
  }
}

/** The project's real media/ folder, made if needed; refused when it (or the project folder's media) is a link. */
async function ownMediaFolder(projectDir: string): Promise<string> {
  const real = await realpath(projectDir);
  const media = join(real, 'media');
  await mkdir(media).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e;
  });
  const info = await lstat(media);
  if (info.isSymbolicLink() || !info.isDirectory()) refuse("The project's media folder is a link or not a folder, so nothing is downloaded into it.");
  const realMedia = await realpath(media);
  if (realMedia !== media || !realMedia.startsWith(real + sep)) refuse("The project's media folder is outside the project folder.");
  return realMedia;
}

/** What fetch gives back (the parts used here), so tests can pass a stand-in. */
export interface FetchLike {
  (url: string, init: { redirect: 'manual'; signal?: AbortSignal; headers?: Record<string, string> }): Promise<{
    status: number;
    headers: { get(name: string): string | null };
    body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
  }>;
}

export interface DownloadDeps {
  projectDir: string | null;
  /** Ask the person (true: go ahead). Called once per download, before the file is read. */
  ask(question: string): Promise<boolean>;
  fetch?: FetchLike;
  signal?: AbortSignal;
  now?: () => Date;
  /** The size cap (tests make it small; MAX_DOWNLOAD_BYTES otherwise). */
  maxBytes?: number;
}

export interface DownloadResult {
  ok: boolean;
  /** "media/arduino-uno.glb" (relative to the project folder) when saved. */
  file?: string;
  bytes?: number;
  kind?: string;
  message: string;
}

/** Download one file into the project's media folder (see the top of this file for every rule). */
export async function downloadToMedia(args: Record<string, unknown>, deps: DownloadDeps): Promise<DownloadResult> {
  let url = checkDownloadUrl(args.url);
  const max = deps.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const { name, kind } = safeFileName(args.filename);
  const license = cleanLine(args.license);
  const credit = cleanLine(args.credit);
  if (!deps.projectDir) refuse('This new project has no folder yet (it gets one with its first change). Make a change, then try again.');
  const media = await ownMediaFolder(deps.projectDir!);
  const fetchFn = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  // Follow at most 5 redirects, each one checked like the first link.
  let res = await fetchFn(url.href, { redirect: 'manual', signal: deps.signal, headers: { 'user-agent': 'Cutroom' } });
  for (let hops = 0; res.status >= 300 && res.status < 400; hops += 1) {
    const to = res.headers.get('location');
    await res.body?.getReader().cancel().catch(() => undefined);
    if (!to || hops >= 5) refuse('That link redirects too many times. Find the direct link to the file.');
    url = checkDownloadUrl(new URL(to!, url).href);
    res = await fetchFn(url.href, { redirect: 'manual', signal: deps.signal, headers: { 'user-agent': 'Cutroom' } });
  }
  const reader = res.body?.getReader();
  const stop = async () => void (await reader?.cancel().catch(() => undefined));
  if (res.status < 200 || res.status >= 300 || !reader) {
    await stop();
    refuse(`The server answered ${res.status} for that link, so nothing was downloaded.`);
  }
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  if (/^text\/html|^application\/xhtml/.test(type)) {
    await stop();
    refuse('That link is a web page, not the file. Find the direct download link.');
  }
  const length = Number(res.headers.get('content-length'));
  const size = Number.isFinite(length) && length >= 0 && res.headers.get('content-length') !== null ? length : null;
  if (size !== null && size > max) {
    await stop();
    refuse(`That file is ${formatBytes(size)}; downloads are at most ${formatBytes(max)}.`);
  }
  // The person decides, every time, before the file is read.
  if (!(await deps.ask(downloadQuestion(name, license, size)))) {
    await stop();
    return { ok: false, message: 'The person said no to this download, so nothing was saved. Do not ask again unless they bring it up.' };
  }
  const tmp = join(media, `.${randomBytes(8).toString('hex')}.part`);
  let bytes = 0;
  const handle = await open(tmp, 'wx', 0o644);
  try {
    for (;;) {
      const { done, value } = await reader!.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > max) {
        await stop();
        refuse(`That file is over ${formatBytes(max)}, the most a download can be, so it was not kept.`);
      }
      await handle.write(value);
    }
    await handle.close();
    // Into place under a free name: a hard link never replaces a file (it fails when the name is taken).
    let saved: string | null = null;
    for (let n = 1; n < 1000 && !saved; n += 1) {
      const candidate = numberedFileName(name, n);
      try {
        await link(tmp, join(media, candidate));
        saved = candidate;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    if (!saved) refuse(`There are too many files called ${name} in media already. Pick another name.`);
    const file = `media/${saved}`;
    const credits = addCredit(await readCredits(deps.projectDir!), { file, source: url.href, ...(license ? { license } : {}), ...(credit ? { credit } : {}), downloadedAt: (deps.now?.() ?? new Date()).toISOString() });
    await writeFileAtomic(join(media, CREDITS_FILE), JSON.stringify({ files: credits }, null, 1), 0o644);
    const use =
      kind === 'model'
        ? `Pass "${file}" in make_animation's assets to use it.`
        : kind === 'font'
          ? 'It is in the media folder; the person can load it as a font in the Style sheet.'
          : `Import it with cutroom.media.import("${file}") in run_script to use it.`;
    return { ok: true, file, bytes, kind, message: `Saved ${file} (${formatBytes(bytes)}) with its source${license ? `, license (${license})` : ''}${credit ? ` and credit (${credit})` : ''}. ${use}` };
  } finally {
    await handle.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}
