/**
 * Project names. A project's name is also its file's name
 * (<Name>.cutroom, in a folder <Name> when it lives in the projects folder), so
 * every name is made safe as a file name on every system before it is used:
 * Windows, macOS and Linux, local disks and the usual cloud folders.
 *
 * - `safeProjectName` cleans a name someone typed (or an agent sent): it only
 *   removes what a file name can't hold and keeps the rest as typed.
 * - `nameFromFileName` makes a tidy name from a video's file name for a new
 *   project: no extension, underscores and repeated separators become spaces.
 *
 * Pure: no Node or browser imports (the main process, the page and the agent
 * API all use it).
 */
import type { Doc, MediaItem } from './types';

/** The name of a project nobody has named yet. */
export const UNTITLED = 'Untitled';
/** Names are cut to about this many characters (letters, digits, emoji: what you see as one). */
export const PROJECT_NAME_MAX = 60;
/** ...and to this many bytes, so "<name> 99", ".cutroom", the backup and lock names stay under 255 bytes. */
const PROJECT_NAME_MAX_BYTES = 180;

/** Characters no file name can hold on some system (Windows is the strictest). */
const UNSAFE = /[/\\:*?"<>|]/g;
/**
 * Control characters, and invisible or blank-looking ones that can disguise a name: zero-width
 * space, direction marks and overrides, the combining grapheme joiner, Hangul filler, braille
 * blank, variation selectors, tag characters, and lone surrogates (half a character). The
 * joiners U+200C and U+200D stay: emoji and some scripts need them.
 */
const INVISIBLE_RANGES: readonly [number, number][] = [
  [0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5],
  [0x180b, 0x180f], [0x200b, 0x200b], [0x200e, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x2800, 0x2800],
  [0x3164, 0x3164], [0xd800, 0xdfff], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff9, 0xfffb],
  [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];
/** The text without those characters (written as numbers: the source stays plain ASCII). */
function visible(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    // Tabs and line breaks keep words apart; the rest of them go.
    if (c >= 0x09 && c <= 0x0d) out += ' ';
    else if (!INVISIBLE_RANGES.some(([a, b]) => c >= a && c <= b)) out += ch;
  }
  return out;
}
/**
 * Names Windows keeps for devices: "CON", "nul.txt", "COM1", "COM\u00b9", "CONIN$" and so on can't
 * be files there (whatever comes after a dot). Superscript digits are written as numbers.
 */
const RESERVED = new Set([
  'con', 'prn', 'aux', 'nul', 'conin$', 'conout$',
  ...['com', 'lpt'].flatMap((d) => [...'0123456789', ...[0xb9, 0xb2, 0xb3].map((c) => String.fromCodePoint(c))].map((n) => d + n)),
]);
function reserved(name: string): boolean {
  return RESERVED.has(name.split('.')[0].trim().toLowerCase());
}

function utf8Bytes(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/** The text as what people see as characters (an emoji with skin tone is one), when the runtime can tell. */
function graphemes(s: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (locale?: string, o?: { granularity: 'grapheme' }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  if (Seg) return Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(s), (g) => g.segment);
  return Array.from(s);
}

/** Cut a name to the limits, at a space when one is near the end, never inside a character. */
function cut(name: string, maxChars: number, maxBytes: number): string {
  const parts = graphemes(name);
  if (parts.length <= maxChars && utf8Bytes(name) <= maxBytes) return name;
  let out = '';
  let n = 0;
  let bytes = 0;
  for (const g of parts) {
    const b = utf8Bytes(g);
    if (n + 1 > maxChars || bytes + b > maxBytes) break;
    out += g;
    n += 1;
    bytes += b;
  }
  // Prefer to end on a whole word when that keeps most of the name.
  const space = out.lastIndexOf(' ');
  if (space >= Math.floor(out.length * 0.6)) out = out.slice(0, space);
  return out;
}

/** Ends a file name may not have on Windows (and dots that would hide a file elsewhere). */
function trimEnds(s: string): string {
  return s.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
}

/**
 * A name made safe as a file name on every system: characters a file name can't
 * hold become spaces, invisible and control characters go, runs of spaces become
 * one, no dot or space at either end, at most about 60 characters, and a Windows
 * device name ("CON", "NUL", "COM1") gets " project" after it. Empty when nothing is left.
 */
export function safeProjectName(raw: string, maxChars = PROJECT_NAME_MAX): string {
  if (typeof raw !== 'string') return '';
  let s = visible(raw.normalize('NFC')).replace(UNSAFE, ' ').replace(/\s+/g, ' ');
  s = trimEnds(s);
  s = trimEnds(cut(s, maxChars, PROJECT_NAME_MAX_BYTES));
  if (reserved(s)) s = `${s} project`;
  return s;
}

/**
 * A tidy project name from a video's file name: "ScreenRecording_12-12-2026 12-49-18_1.MP4"
 * becomes "ScreenRecording 12-12-2026 12-49-18 1". No extension; underscores and repeated
 * separators ("--", "..", "  ") become one space; then made safe like any name.
 */
export function nameFromFileName(fileName: string): string {
  if (typeof fileName !== 'string') return '';
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const tidy = stem
    .replace(/_+/g, ' ')
    .replace(/(?:\s*[-.~]\s*){2,}/g, ' ')
    .replace(/\s+/g, ' ');
  return safeProjectName(tidy);
}

/** "Trip" with a number: "Trip 2". */
export function numberedName(name: string, n: number): string {
  const suffix = ` ${n}`;
  const room = PROJECT_NAME_MAX - suffix.length;
  return `${trimEnds(cut(name, room, PROJECT_NAME_MAX_BYTES - suffix.length))}${suffix}`;
}

/**
 * The names to try, in order: `name` itself, then "name 2", "name 3"... A number is always added
 * after the name ("IMG 1234" gives "IMG 1234 2", "Trip 2024" gives "Trip 2024 2"), except for a
 * name Cutroom numbered itself ("Untitled 2" gives "Untitled 3", not "Untitled 2 2").
 */
export function* nameCandidates(name: string, limit = 10_000): Generator<string> {
  yield name;
  const ours = new RegExp(`^(${UNTITLED}) (\\d{1,4})$`).exec(name);
  const base = ours ? ours[1] : name;
  let n = ours ? Number(ours[2]) + 1 : 2;
  for (let i = 0; i < limit; i += 1, n += 1) yield numberedName(base, n);
  // Every number is taken (never in practice): a unique stamp.
  yield numberedName(base, Date.now() % 1_000_000);
}

/** The first free name (see nameCandidates); `taken` says whether a name is used already. */
export function firstFreeName(name: string, taken: (candidate: string) => boolean): string {
  let last = name;
  for (const c of nameCandidates(name)) {
    last = c;
    if (!taken(c)) return c;
  }
  return last;
}

/**
 * The name a project takes from a video imported into it, or null. Only a project whose name
 * Cutroom chose (`settings.autoName`, a new "Untitled" project) and that has no video yet takes
 * it, once: naming the project (by anyone) clears autoName, so it never happens again.
 */
export function autoProjectName(doc: Doc, imported: readonly Pick<MediaItem, 'kind' | 'name'>[]): string | null {
  if (!doc.settings.autoName) return null;
  if (doc.media.some((m) => m.kind === 'video')) return null;
  const video = imported.find((m) => m.kind === 'video');
  if (!video) return null;
  const name = nameFromFileName(video.name);
  return name && name !== doc.settings.name ? name : null;
}

/** Nothing in it: no media, no clips and no open comments (closing it removes its file). */
export function isEmptyProject(doc: Pick<Doc, 'media' | 'clips' | 'comments'>): boolean {
  return doc.media.length === 0 && doc.clips.length === 0 && doc.comments.length === 0;
}
