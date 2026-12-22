import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FFMPEG_BUILD, FFMPEG_MAC_BUILD, FFMPEG_RELEASES, ensureBundledFfmpeg, ffmpegReleaseUrl, installedFfmpeg, localMacBuildDir, toolsIn, type FfmpegRelease } from '../../src/main/ffmpegBundle';
import { findTool, onToolsChanged, setOwnTools } from '../../src/main/ffprobe';
import { SttSetupError } from '../../src/main/stt/setup';

/**
 * Cutroom's own ffmpeg (src/main/ffmpegBundle.ts): the pinned download
 * for Linux and Windows is checked before anything of it is kept or run, and findTool uses
 * Cutroom's own commands before the system's. The download here is a small stand-in archive from a
 * local server (the real one is 62 MB); the real pins are checked as written.
 */

let dir = '';
let server: Server;
let base = '';
let requests = 0;
const FOLDER = 'ffmpeg-test-linux64-gpl';
const FILE = `${FOLDER}.tar.xz`;
let archive: Buffer;
let release: FfmpegRelease;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-ffmpeg-bundle-'));
  // A stand-in for BtbN's archive: <folder>/bin/{ffmpeg,ffprobe,ffplay} and other files.
  const src = join(dir, 'src', FOLDER);
  mkdirSync(join(src, 'bin'), { recursive: true });
  mkdirSync(join(src, 'doc'), { recursive: true });
  for (const n of ['ffmpeg', 'ffprobe', 'ffplay']) {
    writeFileSync(join(src, 'bin', n), `#!/bin/sh\necho "${n} version test"\n`);
    chmodSync(join(src, 'bin', n), 0o755);
  }
  writeFileSync(join(src, 'doc', 'readme.txt'), 'x');
  execFileSync('tar', ['-cJf', join(dir, FILE), '-C', join(dir, 'src'), FOLDER]);
  archive = readFileSync(join(dir, FILE));
  release = { file: FILE, sha256: createHash('sha256').update(archive).digest('hex'), bytes: archive.length };
  server = createServer((req, res) => {
    requests += 1;
    if (req.url === `/${FILE}`) res.end(archive);
    else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  setOwnTools(null);
  await new Promise<void>((r) => server.close(() => r()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const opts = (rel: FfmpegRelease = release) => ({ releases: { test: rel }, key: 'test', url: (f: string) => `${base}/${f}`, allowHttp: true, build: 'test-build' });

describe('the pins', () => {
  it('name one BtbN build per system, by its file, size and SHA-256, over https; macOS has no download', () => {
    expect(Object.keys(FFMPEG_RELEASES).sort()).toEqual(['linux-arm64', 'linux-x64', 'win32-x64']);
    for (const [key, rel] of Object.entries(FFMPEG_RELEASES)) {
      expect(rel.sha256, key).toMatch(/^[0-9a-f]{64}$/);
      expect(rel.bytes, key).toBeGreaterThan(40_000_000);
      expect(rel.file, key).toMatch(/^ffmpeg-n9\.1-.*-gpl-9\.1\.(tar\.xz|zip)$/);
      expect(ffmpegReleaseUrl(rel.file)).toMatch(/^https:\/\/github\.com\/BtbN\/FFmpeg-Builds\/releases\/download\/autobuild-2026-11-30-12-45\/ffmpeg-/);
    }
    expect(FFMPEG_BUILD).toContain('n9.1');
    expect(localMacBuildDir('/somewhere/home')).toBe(join('/somewhere/home', '.cutroom', 'ffmpeg', FFMPEG_MAC_BUILD));
    // The build script makes the build findTool looks for.
    expect(readFileSync(join(__dirname, '..', '..', 'scripts', 'build-ffmpeg-mac.sh'), 'utf8')).toContain(`BUILD=${FFMPEG_MAC_BUILD}\n`);
  });
});

describe.skipIf(process.platform === 'win32')('download and verify', () => {
  it('downloads the archive once, checks it, keeps only ffmpeg and ffprobe (yours alone), and they run', async () => {
    const to = join(dir, 'install');
    const seen: number[] = [];
    const tools = await ensureBundledFfmpeg(to, { ...opts(), progress: (v) => seen.push(v) });
    expect(tools).toEqual({ ffmpeg: join(to, 'test-build', 'ffmpeg'), ffprobe: join(to, 'test-build', 'ffprobe') });
    expect(readdirSync(join(to, 'test-build')).sort()).toEqual(['ffmpeg', 'ffmpeg.json', 'ffprobe']);
    expect(readdirSync(to)).toEqual(['test-build']); // no archive, no work folder left
    expect(statSync(tools.ffmpeg).mode & 0o777).toBe(0o700);
    expect(statSync(to).mode & 0o022).toBe(0);
    expect(String(spawnSync(tools.ffmpeg, []).stdout)).toContain('ffmpeg version test');
    expect(seen.at(-1)).toBe(1);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    // Installed: found again without asking the server.
    const before = requests;
    expect(await ensureBundledFfmpeg(to, opts())).toEqual(tools);
    expect(await installedFfmpeg(to, 'test-build')).toEqual(tools);
    expect(requests).toBe(before);
    expect(toolsIn(join(to, 'test-build'))).toEqual(tools);
  }, 60_000);

  it('an archive that is not the pinned one is deleted and nothing of it is kept or run', async () => {
    const to = join(dir, 'bad');
    const wrong = { ...release, sha256: '0'.repeat(64) };
    await expect(ensureBundledFfmpeg(to, opts(wrong))).rejects.toMatchObject({ reason: 'hash' });
    expect(await installedFfmpeg(to, 'test-build')).toBeNull();
    expect(readdirSync(to)).toEqual([]);
    // Larger than its pinned size: refused before it is written out.
    await expect(ensureBundledFfmpeg(to, opts({ ...release, bytes: release.bytes - 1 }))).rejects.toBeInstanceOf(SttSetupError);
    expect(readdirSync(to)).toEqual([]);
    // Not https (and not the test server): never asked.
    await expect(ensureBundledFfmpeg(to, { ...opts(), allowHttp: false })).rejects.toThrow('not a secure address');
    // A system with no download (macOS ships its build).
    await expect(ensureBundledFfmpeg(to, { ...opts(), key: 'darwin-arm64' })).rejects.toMatchObject({ reason: 'unsupported' });
    // The server is gone: "offline", nothing left.
    await expect(ensureBundledFfmpeg(to, { ...opts(), url: () => 'http://127.0.0.1:9/none.tar.xz' })).rejects.toMatchObject({ reason: 'offline' });
    expect(readdirSync(to)).toEqual([]);
  }, 60_000);

  it('a command changed after it was installed, or a link put in its place, is not used: it is installed again', async () => {
    const to = join(dir, 'tamper');
    const tools = await ensureBundledFfmpeg(to, opts());
    writeFileSync(tools.ffmpeg, '#!/bin/sh\necho changed\n');
    expect(await installedFfmpeg(to, 'test-build')).toBeNull();
    const again = await ensureBundledFfmpeg(to, opts());
    expect(String(spawnSync(again.ffmpeg, []).stdout)).toContain('ffmpeg version test');
    rmSync(again.ffprobe);
    symlinkSync('/bin/echo', again.ffprobe);
    expect(await installedFfmpeg(to, 'test-build')).toBeNull();
    // A folder others can write to is refused too.
    await ensureBundledFfmpeg(to, opts());
    chmodSync(join(to, 'test-build'), 0o777);
    expect(await installedFfmpeg(to, 'test-build')).toBeNull();
    chmodSync(join(to, 'test-build'), 0o700);
  }, 60_000);

  it("findTool uses Cutroom's own commands before the system's, and says when they change", async () => {
    const tools = await ensureBundledFfmpeg(join(dir, 'install'), opts());
    let changed = 0;
    onToolsChanged(() => (changed += 1));
    const system = findTool('ffmpeg');
    setOwnTools(tools);
    expect(findTool('ffmpeg')).toBe(tools.ffmpeg);
    expect(findTool('ffprobe')).toBe(tools.ffprobe);
    expect(changed).toBe(1);
    setOwnTools(null);
    expect(findTool('ffmpeg')).toBe(system);
    // Own tools that are gone are not returned.
    setOwnTools({ ffmpeg: join(dir, 'nothing', 'ffmpeg'), ffprobe: join(dir, 'nothing', 'ffprobe') });
    expect(findTool('ffmpeg')).toBe(system);
    setOwnTools(null);
    expect(existsSync(tools.ffmpeg)).toBe(true);
  }, 60_000);
});
