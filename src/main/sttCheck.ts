import { lstat } from 'node:fs/promises';
import { dirname, relative, sep } from 'node:path';

/** On macOS and Linux: a real folder or file (not a link), yours, and not writable by anyone else. */
async function ownedAndClosed(path: string, kind: 'dir' | 'file'): Promise<boolean> {
  const st = await lstat(path).catch(() => null);
  if (!st || st.isSymbolicLink()) return false;
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) return false;
  return st.uid === process.getuid?.() && (st.mode & 0o022) === 0;
}

/**
 * Whether the speech-to-text command in `dir` may be run: on macOS and Linux both the folder and
 * the command must be yours, not symbolic links, and not writable by anyone else. A folder others
 * can write to would let them swap the command after this check (rename over it), so it is
 * refused like a command others can write. The command's SHA-256 is checked as well before each
 * run (stt/setup.ts, installedBinary).
 */
export async function sttToolIsSafe(dir: string, bin: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  return (await ownedAndClosed(dir, 'dir')) && (await ownedAndClosed(bin, 'file'));
}

/**
 * The same check for every folder from `root` down to the file's own folder, and the file: nobody
 * else can rename any folder on the way to swap what is run.
 */
export async function sttPathIsSafe(root: string, file: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  const rel = relative(root, dirname(file));
  if (rel.startsWith('..')) return false;
  let at = root;
  if (!(await ownedAndClosed(at, 'dir'))) return false;
  for (const part of rel ? rel.split(sep) : []) {
    at = `${at}${sep}${part}`;
    if (!(await ownedAndClosed(at, 'dir'))) return false;
  }
  return ownedAndClosed(file, 'file');
}
