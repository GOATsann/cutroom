/**
 * Trusted files stay trusted after a restart: macOS gives a disk a new number each time the computer
 * starts, and a file was only known by that number, so Cutroom asked again and Home lost its pictures.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TrustStore, fileIdentity } from '../../src/main/mediaAccess';

const dir = mkdtempSync(join(tmpdir(), 'cutroom-trust-'));
// (Tried again for a moment: a file still being written when the tests end made the folder "not empty".)
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const PROJECT = '/p/Trip/Trip.cutroom';
const FILE = '/clips/a.mp4';
const id = { dev: 10, ino: 5, size: 900, born: 1_700_000_000_000 };
const reopened = async (file: string) => {
  const s = new TrustStore(file);
  await s.load();
  return s;
};
const stored = (file: string) => JSON.parse(readFileSync(file, 'utf8')).files[0];

describe('trust after a restart', () => {
  it('the same file on a disk with a new number is still trusted, for its own project only', async () => {
    const store = join(dir, 'a.json');
    await (await reopened(store)).addFiles([{ real: FILE, id }], PROJECT);
    const after = await reopened(store);
    expect(after.hasFile(FILE, { ...id, dev: 11 }, PROJECT)).toBe(true);
    expect(after.hasFile(FILE, { ...id, dev: 11 }, '/p/Other/Other.cutroom')).toBe(false);
    await expect.poll(() => stored(store).dev).toBe(11);
  });

  it('another file put at that path is not: a different time, place or size, or no time to compare', async () => {
    const store = join(dir, 'b.json');
    const s = await reopened(store);
    await s.addFiles([{ real: FILE, id }], PROJECT);
    expect(s.hasFile(FILE, { ...id, dev: 11, born: id.born + 1 }, PROJECT)).toBe(false);
    expect(s.hasFile(FILE, { ...id, dev: 11, ino: 6 }, PROJECT)).toBe(false);
    expect(s.hasFile(FILE, { ...id, size: 901 }, PROJECT)).toBe(false);
    expect(s.hasFile(FILE, { dev: 11, ino: 5, size: 900 }, PROJECT)).toBe(false);
    expect(s.hasFile('/clips/b.mp4', id, PROJECT)).toBe(false);
  });

  it('an entry from an older version (no time kept) works as before, and gets its time when it is next used', async () => {
    const store = join(dir, 'c.json');
    writeFileSync(store, JSON.stringify({ version: 2, files: [{ path: FILE, dev: 10, ino: 5, size: 900, project: PROJECT }], folders: [], savedProjects: [] }));
    const old = await reopened(store);
    expect(old.hasFile(FILE, { ...id, dev: 11 }, PROJECT)).toBe(false);
    expect(old.hasFile(FILE, id, PROJECT)).toBe(true);
    await expect.poll(() => stored(store).born).toBe(id.born);
    expect((await reopened(store)).hasFile(FILE, { ...id, dev: 11 }, PROJECT)).toBe(true);
  });

  it('reads the identity of a real file, the same each time', async () => {
    const f = join(await realpath(dir), 'real.mp4');
    writeFileSync(f, 'x');
    const a = await fileIdentity(f);
    expect(a).toEqual(await fileIdentity(f));
    expect(a).toMatchObject({ size: 1 });
  });
});
