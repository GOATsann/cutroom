import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';

export type FolderName = 'videos' | 'documents' | 'home';

/** A folder exists and you can write in it. */
export function usableFolder(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where new projects go when Settings names no folder: "Cutroom" in the videos
 * folder (macOS Movies, Windows Videos, the XDG videos folder on Linux); when that
 * is missing or not writable, in Documents; else in the home folder.
 * `getPath` is Electron's app.getPath (it may throw for a folder the system lacks).
 */
export function defaultProjectsRoot(getPath: (name: FolderName) => string, usable: (dir: string) => boolean = usableFolder): string {
  const order: FolderName[] = ['videos', 'documents', 'home'];
  let last = '';
  for (const name of order) {
    let dir = '';
    try {
      dir = getPath(name);
    } catch {
      continue;
    }
    if (!dir) continue;
    last = dir;
    if (usable(dir)) return join(dir, 'Cutroom');
  }
  return join(last || '.', 'Cutroom');
}

/** A path from a double-click or the command line that names a shared Cutroom template (.cutroom-template). */
export function isTemplatePath(p: unknown): p is string {
  return typeof p === 'string' && p.length < 4096 && !p.includes('\0') && /\.cutroom-template$/i.test(p) && !p.startsWith('-');
}

/** A path from a double-click or the command line that names a Cutroom project. */
export function isProjectPath(p: unknown): p is string {
  return typeof p === 'string' && p.length < 4096 && !p.includes('\0') && /\.cutroom(\.json)?$/i.test(p) && !p.startsWith('-');
}
