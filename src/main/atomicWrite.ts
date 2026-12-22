import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * Write a file so readers only ever see the old or the new content: a
 * randomly named temp file created exclusively, flushed to disk, then renamed
 * over the target. The temp file is removed if anything fails.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o644, options: { makeFolder?: boolean } = {}): Promise<void> {
  const dir = dirname(path);
  // (Not for a project that already has its folder: a folder that is gone is a problem to report, never to make again.)
  if (options.makeFolder !== false) await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, 'wx', mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, path);
  } catch (err) {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}
