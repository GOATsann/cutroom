import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MediaAccess, TrustStore, checkProjectMedia, displayPath, fileIdentity, fileStamp, hasMediaExtension, resolveMediaFile } from '../../src/main/mediaAccess';

const dirs: string[] = [];
function tempDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-access-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** project/ with media/clip.mp4, a symlink media/escape.mp4 -> outside/secret.mp4, and outside/notes.txt. */
function layout() {
  const root = tempDir();
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(join(project, 'media'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(project, 'media', 'clip.mp4'), 'x');
  writeFileSync(join(outside, 'secret.mp4'), 'x');
  writeFileSync(join(outside, 'notes.txt'), 'x');
  symlinkSync(join(outside, 'secret.mp4'), join(project, 'media', 'escape.mp4'));
  symlinkSync(join(outside, 'notes.txt'), join(project, 'media', 'notes.mp4'));
  return { root, project, outside };
}

describe('media access', () => {
  it('accepts only absolute paths to existing media files', async () => {
    const { project, outside } = layout();
    expect(hasMediaExtension('a.MOV')).toBe(true);
    expect(hasMediaExtension('a.txt')).toBe(false);
    expect(await resolveMediaFile(join(project, 'media', 'clip.mp4'))).toBe(join(project, 'media', 'clip.mp4'));
    expect(await resolveMediaFile('media/clip.mp4')).toBeNull();
    expect(await resolveMediaFile(join(outside, 'notes.txt'))).toBeNull();
    expect(await resolveMediaFile(join(project, 'media'))).toBeNull();
    expect(await resolveMediaFile(join(project, 'media', 'missing.mp4'))).toBeNull();
    // A .mp4 name that links to a non-media file is refused.
    expect(await resolveMediaFile(join(project, 'media', 'notes.mp4'))).toBeNull();
  });

  it('treats symlinks and ".." that leave the project folder as outside', async () => {
    const { project, outside } = layout();
    const checks = await checkProjectMedia(project, [
      join(project, 'media', 'clip.mp4'),
      join(project, 'media', 'escape.mp4'),
      join(project, 'media', '..', '..', 'outside', 'secret.mp4'),
      join(project, 'media', 'gone.mp4'),
    ]);
    expect(checks.map((c) => [c.inside, c.real])).toEqual([
      [true, join(project, 'media', 'clip.mp4')],
      [false, join(outside, 'secret.mp4')],
      [false, join(outside, 'secret.mp4')],
      [false, null],
    ]);
  });

  it('serves only granted real paths, even through a symlink name', async () => {
    const { project, outside } = layout();
    const access = new MediaAccess();
    expect(await access.check(join(project, 'media', 'clip.mp4'))).toBeNull();
    access.grant(join(project, 'media', 'clip.mp4'));
    expect(await access.check(join(project, 'media', 'clip.mp4'))).toBe(join(project, 'media', 'clip.mp4'));
    // The symlink name inside the project does not grant its outside target.
    expect(await access.check(join(project, 'media', 'escape.mp4'))).toBeNull();
    access.grant(join(outside, 'notes.txt'));
    expect(await access.check(join(outside, 'notes.txt'))).toBeNull();
  });

  it('remembers trusted files by identity in its own store, never from project content', async () => {
    const { root, outside } = layout();
    const file = join(root, 'data', 'trusted-media.json');
    const secret = join(outside, 'secret.mp4');
    const a = new TrustStore(file);
    await a.load();
    const id = await fileIdentity(secret);
    expect(a.hasFile(secret, id, null)).toBe(false);
    await a.addFiles([{ real: secret, id }, { real: join(outside, 'notes.txt'), id: await fileIdentity(join(outside, 'notes.txt')) }], null);
    const b = new TrustStore(file);
    await b.load();
    expect(b.hasFile(secret, id, null)).toBe(true);
    expect(b.hasFile(secret, id, '/any/project.cutroom.json')).toBe(true); // imported by you: every project
    expect(b.hasFile(join(outside, 'notes.txt'), id, null)).toBe(false);
    // A different file later put at the same path is not trusted.
    rmSync(secret);
    writeFileSync(secret, 'a different, longer file');
    expect(b.hasFile(secret, await fileIdentity(secret), null)).toBe(false);
    expect(readdirSync(join(root, 'data'))).toEqual(['trusted-media.json']); // atomic write left no temp files
  });

  it('scopes prompt trust to one project, and remembers saved projects and trusted folders', async () => {
    const { root, outside, project } = layout();
    const store = new TrustStore(join(root, 'data', 'trust.json'));
    await store.load();
    const secret = join(outside, 'secret.mp4');
    const id = await fileIdentity(secret);
    const p1 = join(project, 'project.cutroom.json');
    await store.addFiles([{ real: secret, id }], p1);
    expect(store.hasFile(secret, id, p1)).toBe(true);
    expect(store.hasFile(secret, id, join(root, 'other.cutroom.json'))).toBe(false);
    await store.addSavedProject(p1);
    await store.addFolder(outside);
    const again = new TrustStore(join(root, 'data', 'trust.json'));
    await again.load();
    expect(again.isSavedProject(p1)).toBe(true);
    expect(again.hasFolder(outside)).toBe(true);
    expect(again.count).toBe(3);
    await again.clear();
    expect(again.count).toBe(0);
    expect(again.hasFile(secret, id, p1)).toBe(false);
  });

  it('marks files in the media folder and names that are links', async () => {
    const { project } = layout();
    writeFileSync(join(project, 'loose.mp4'), 'x');
    const [inMedia, loose, link] = await checkProjectMedia(project, [
      join(project, 'media', 'clip.mp4'),
      join(project, 'loose.mp4'),
      join(project, 'media', 'escape.mp4'),
    ]);
    expect([inMedia.inMediaFolder, inMedia.inside, inMedia.viaLink]).toEqual([true, true, false]);
    expect([loose.inMediaFolder, loose.inside]).toEqual([false, true]);
    expect([link.inMediaFolder, link.inside, link.viaLink]).toEqual([false, false, true]);
  });

  it('strips control and direction characters from names shown in prompts', () => {
    expect(displayPath('/a/b‮gnp.mp4')).toBe('/a/b?gnp.mp4');
    expect(displayPath('/a/line\nbreak.mp4')).toBe('/a/line?break.mp4');
  });

  it('gives a changed file a different stamp', async () => {
    const { project } = layout();
    const f = join(project, 'media', 'clip.mp4');
    const s1 = await fileStamp(f);
    writeFileSync(f, 'a longer replacement file');
    expect(await fileStamp(f)).not.toBe(s1);
  });
});
