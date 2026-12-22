/**
 * The Home screen: what Cutroom shows every time it starts, like CapCut. Pure
 * helpers shared by the main process (which reads the projects) and the page (which shows them):
 * the new-project sizes, the rows, their sort, search and folders (folders are series),
 * and how a length reads.
 */

/** The sizes a new project can start at. "auto" is today's behaviour: the first video sets it. */
export type NewProjectSize = 'auto' | '9:16' | '16:9' | '1:1' | '4:5';

export interface SizePreset {
  id: NewProjectSize;
  /** What the picker says. */
  label: string;
  /** Where people use it, under the label. */
  hint: string;
  /** Pixels (null for "auto": 1920x1080 until the first video sets it). */
  width: number | null;
  height: number | null;
}

/** The picker's choices, in its order. Vertical first: most Cutroom projects are reels. */
export const NEW_PROJECT_SIZES: readonly SizePreset[] = [
  { id: 'auto', label: 'Match the first video', hint: 'The first video you add sets the size', width: null, height: null },
  { id: '9:16', label: '9:16', hint: 'Reels, TikTok, Shorts', width: 1080, height: 1920 },
  { id: '16:9', label: '16:9', hint: 'YouTube, widescreen', width: 1920, height: 1080 },
  { id: '1:1', label: '1:1', hint: 'Square posts', width: 1080, height: 1080 },
  { id: '4:5', label: '4:5', hint: 'Instagram feed', width: 1080, height: 1350 },
];

/** The preset for an id; unknown ids are "auto". */
export function sizePreset(id: unknown): SizePreset {
  return NEW_PROJECT_SIZES.find((s) => s.id === id) ?? NEW_PROJECT_SIZES[0];
}

/**
 * A size an agent or the page sent, checked: one of the ids, also written "9x16", "9/16",
 * "vertical", "portrait", "landscape", "square". Anything else (or nothing) is "auto"; a value
 * that is plainly a size but not one of these is refused (null), so a typo never makes 16:9.
 */
export function parseNewProjectSize(raw: unknown): NewProjectSize | null {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/\s+/g, '').replace(/[x/]/g, ':');
  const words: Record<string, NewProjectSize> = { auto: 'auto', vertical: '9:16', portrait: '9:16', reel: '9:16', reels: '9:16', landscape: '16:9', widescreen: '16:9', horizontal: '16:9', square: '1:1' };
  if (words[s]) return words[s];
  return NEW_PROJECT_SIZES.some((p) => p.id === s) ? (s as NewProjectSize) : null;
}

/** One project on Home. */
export interface HomeProject {
  /** A ticket for this row (the page never sends a path back: it sends this). */
  id: string;
  /** The project file (shown in tooltips; Templates take it). */
  path: string;
  name: string;
  /** The folder it is in under the save folder ("Trip" or "Trip / Day 1": a series), null at the top or outside. */
  folder: string | null;
  /** The last edit: the file's modified time (ms). */
  modified: number;
  /** When Cutroom last opened it (ms), if it remembers. */
  opened: number | null;
  /** Its length in seconds (the timeline shown when it was saved), null when unknown. */
  seconds: number | null;
  width: number | null;
  height: number | null;
  /** The thumbnail as a data: URL when it is made already; null until then (or when there is no picture). */
  thumb: string | null;
  /** A thumbnail can still be made (home.thumbs fills it in). */
  thumbPending: boolean;
  /** Not in the save folder (it is here because you opened it before). */
  outside: boolean;
  /** The file could not be read as a project. */
  damaged?: boolean;
  /** A recent project on a drive that is not connected: listed until the drive is back (or the file is gone for good). */
  missing?: boolean;
}

export interface HomeList {
  /** The save folder. */
  root: string;
  projects: HomeProject[];
  /** More projects than Home lists (the oldest were left out). */
  truncated?: boolean;
}

/** Most recent first: the later of the last edit and the last open; then by name. */
export function sortProjects<T extends Pick<HomeProject, 'modified' | 'opened' | 'name' | 'path'>>(rows: readonly T[]): T[] {
  const when = (r: T) => Math.max(r.modified || 0, r.opened ?? 0);
  return [...rows].sort((a, b) => when(b) - when(a) || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

/** Search by name (and folder): every word typed must be in it, case and accents ignored. */
export function filterProjects<T extends Pick<HomeProject, 'name' | 'folder'>>(rows: readonly T[], query: string): T[] {
  const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [...rows];
  return rows.filter((r) => {
    const hay = fold(`${r.name} ${r.folder ?? ''}`);
    return words.every((w) => hay.includes(w));
  });
}

export interface HomeFolder<T> {
  name: string;
  projects: T[];
  /** The most recent project's time (folders sort by it). */
  latest: number;
}

/**
 * Folders are series: projects in the same folder under the save folder show together. Returns
 * the folders (most recent first, each sorted) and the projects at the top level (sorted).
 */
export function groupProjects<T extends Pick<HomeProject, 'modified' | 'opened' | 'name' | 'path' | 'folder'>>(rows: readonly T[]): { folders: HomeFolder<T>[]; loose: T[] } {
  const byFolder = new Map<string, T[]>();
  const loose: T[] = [];
  for (const r of rows) {
    if (!r.folder) loose.push(r);
    else byFolder.set(r.folder, [...(byFolder.get(r.folder) ?? []), r]);
  }
  const folders = [...byFolder].map(([name, list]) => {
    const projects = sortProjects(list);
    return { name, projects, latest: Math.max(...projects.map((p) => Math.max(p.modified || 0, p.opened ?? 0))) };
  });
  folders.sort((a, b) => b.latest - a.latest || a.name.localeCompare(b.name));
  return { folders, loose: sortProjects(loose) };
}

/** Path parts, whatever the separator. */
function parts(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean);
}

/** "Trip" for Trip.cutroom (and the older Trip.cutroom.json); the folder's name for project.cutroom.json. */
function stemOf(path: string): string {
  const ps = parts(path);
  const stem = (ps.at(-1) ?? '').replace(/\.cutroom(\.json)?$/i, '');
  return stem.toLowerCase() === 'project' ? (ps.at(-2) ?? stem) : stem;
}

/**
 * The series a project file is in: the folders between the save folder and the project. A
 * project in its own folder (<root>/Trip/Trip.cutroom) is not in a series; one in a folder of
 * its own inside another folder (<root>/Travel/Trip/Trip.cutroom), or loose in a folder
 * (<root>/Travel/Trip.cutroom), is in "Travel". Nested folders read "Travel / 2026". Null when
 * the file is not under the save folder.
 */
export function seriesOf(root: string, projectPath: string, alone = false): string | null {
  const r = parts(root);
  const p = parts(projectPath);
  const same = (a: string, b: string) => a === b;
  if (p.length <= r.length || !r.every((x, i) => same(x, p[i]))) return null;
  const between = p.slice(r.length, -1);
  // The project's own folder (named like the file) is not a series.
  if (between.length && between.at(-1) === stemOf(projectPath)) between.pop();
  // `alone`: the only project in its folder. Inside a series folder that folder is the project's own
  // (<root>/Cooking show/Bread/Rye.cutroom after a rename from Home is in "Cooking show"); a folder right
  // under the save folder stays a series even with one project in it.
  else if (alone && between.length >= 2) between.pop();
  return between.length ? between.join(' / ') : null;
}

/** A length as Home shows it: "0:42", "12:05", "1:02:09". */
export function formatLength(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** When it was last edited, in words: "Just now", "5 min ago", "Yesterday", "Dec 3", "Dec 3, 2025". */
export function editedAgo(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  const d = new Date(ms);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) return 'Yesterday';
  return d.toLocaleDateString('en-US', d.getFullYear() === today.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * How long a project moved to the Trash from Home waits before it really goes (in ms), so the
 * toast's Undo works for as long as the toast can show (6 s on screen, longer while hovered).
 */
export const TRASH_UNDO_MS = 30_000;
