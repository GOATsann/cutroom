import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROBE_SLOTS, findTool, probeSlot } from '../../src/main/ffprobe';
import { killLeftover, spawnGuarded, spawnTool } from '../../src/main/guardedSpawn';
import { isOwnCacheFile } from '../../src/main/reverseProxy';
import { hdrInfo } from '../../src/main/tonemap';
import { colorReading } from '../../src/shared/colorMatrix';
import { makeHdrClip } from './hdrClips';

/**
 * Security fixes and fixes from use. The SDR preview copies and the draw correction these
 * tests also covered were removed later (the preview plays the file as it is).
 */

const ffmpeg = findTool('ffmpeg');
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m43-review-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
};

describe('cache files and limits', () => {
  it('grants only a regular file Cutroom made inside its own folder (never a link put there)', () => {
    const own = join(dir, 'proxies');
    mkdirSync(own, { recursive: true });
    const outside = join(dir, 'secret.txt');
    writeFileSync(outside, 'x');
    writeFileSync(join(own, 'reverse-a.mp4'), 'x');
    symlinkSync(outside, join(own, 'reverse-b.mp4'));
    expect(isOwnCacheFile(join(own, 'reverse-a.mp4'), own)).toBe(true);
    expect(isOwnCacheFile(join(own, 'reverse-b.mp4'), own)).toBe(false);
    expect(isOwnCacheFile(outside, own)).toBe(false);
    expect(isOwnCacheFile(join(own, 'missing.mp4'), own)).toBe(false);
  });

  it('never runs more than a few ffprobes at once', async () => {
    let now = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        probeSlot(async () => {
          now += 1;
          most = Math.max(most, now);
          await new Promise((r) => setTimeout(r, 10));
          now -= 1;
        }),
      ),
    );
    expect(most).toBe(PROBE_SLOTS);
  });
});

describe.skipIf(!ffmpeg || process.platform === 'win32')('ffmpeg never outlives Cutroom', () => {
  it('the watchdog kills ffmpeg when the pipe to Cutroom closes (as when Cutroom dies)', async () => {
    const part = join(dir, 'watch.mp4.part');
    const run = spawnGuarded(ffmpeg!, ['-v', 'error', '-nostdin', '-y', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=60', '-f', 'mp4', `file:${part}`], `${part}.pid`);
    expect(await waitFor(() => existsSync(`${part}.pid`))).toBe(true);
    const pid = Number(readFileSync(`${part}.pid`, 'utf8'));
    expect(alive(pid)).toBe(true);
    // What a crash does to the pipe: it just closes.
    run.child.stdin?.destroy();
    expect(await waitFor(() => !alive(pid))).toBe(true);
    expect(await waitFor(() => run.child.exitCode !== null || run.child.signalCode !== null)).toBe(true);
  }, 120_000);

  it('the filmstrip runs under the watchdog too: its stderr (frame times) comes through, and it dies with the pipe', async () => {
    const out = join(dir, 'strip-%03d.jpg');
    const run = spawnGuarded(ffmpeg!, ['-v', 'info', '-nostdin', '-y', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=60', '-vf', 'showinfo', `file:${out}`], '', { stderr: 'pipe' });
    let err = '';
    run.child.stderr!.setEncoding('utf8');
    run.child.stderr!.on('data', (c: string) => (err += c));
    expect(await waitFor(() => err.includes('Parsed_showinfo'))).toBe(true);
    run.child.stdin?.destroy();
    expect(await waitFor(() => run.child.exitCode !== null || run.child.signalCode !== null)).toBe(true);
    // (Nothing keeps writing frames once it is gone.)
    const n = readdirSync(dir).filter((f) => f.startsWith('strip-')).length;
    await new Promise((r) => setTimeout(r, 500));
    expect(readdirSync(dir).filter((f) => f.startsWith('strip-')).length).toBe(n);
  }, 120_000);

  // Every other tool (filmstrips, waveforms, exports, jobs...) runs the same way.
  const toolOf = (watchdog: number) => {
    try {
      return Number(execFileSync('pgrep', ['-P', String(watchdog)], { encoding: 'utf8' }).trim().split('\n')[0]);
    } catch {
      return 0;
    }
  };
  it('spawnTool passes the tool\'s output and exit code through', async () => {
    const child = spawnTool(ffmpeg!, ['-hide_banner', '-version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    const code = await new Promise((r) => child.on('close', r));
    expect(code).toBe(0);
    expect(out).toMatch(/^ffmpeg version/);
  });
  it('spawnTool: the tool dies when the pipe to Cutroom closes (a crash), and kill() stops it too', async () => {
    const long = ['-v', 'error', '-nostdin', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=60', '-f', 'null', '-'];
    for (const how of ['crash', 'kill'] as const) {
      const child = spawnTool(ffmpeg!, long, { stdio: ['ignore', 'ignore', 'ignore'] });
      let tool = 0;
      expect(await waitFor(() => (tool = toolOf(child.pid!)) > 0)).toBe(true);
      expect(alive(tool)).toBe(true);
      if (how === 'crash') child.stdin.destroy();
      else child.kill('SIGKILL');
      expect(await waitFor(() => !alive(tool)), how).toBe(true);
      expect(await waitFor(() => child.exitCode !== null || child.signalCode !== null), how).toBe(true);
    }
  }, 60_000);

  it('at the next start, an ffmpeg an earlier session left running is stopped (only the matching one)', async () => {
    const part = join(dir, 'left.mp4.part');
    const child = spawn(ffmpeg!, ['-v', 'error', '-nostdin', '-y', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=60', '-f', 'mp4', `file:${part}`], { stdio: 'ignore', detached: true });
    child.unref();
    writeFileSync(`${part}.pid`, String(child.pid));
    // A pid file pointing at some other live process is not followed.
    const other = join(dir, 'other.mp4.part');
    writeFileSync(`${other}.pid`, String(process.pid));
    expect(killLeftover(`${other}.pid`, other)).toBe(false);
    expect(alive(process.pid)).toBe(true);
    await waitFor(() => alive(child.pid!));
    expect(killLeftover(`${part}.pid`, part)).toBe(true);
    expect(await waitFor(() => !alive(child.pid!))).toBe(true);
    expect(existsSync(`${part}.pid`)).toBe(false);
  }, 120_000);
});

describe.skipIf(!ffmpeg)('HDR probe failures are not remembered', () => {
  it('a file that could not be read is probed again next time (not taken for SDR for good)', async () => {
    const later = join(dir, 'later.mov');
    expect(await hdrInfo(later, 'x')).toBeNull();
    makeHdrClip(later, { transfer: 'pq', frames: 5 });
    expect(await hdrInfo(later, 'x')).toEqual({ transfer: 'pq', peak: 10 });
  }, 120_000);
});

describe('how the export reads a video\'s colours (shared/colorMatrix.ts)', () => {
  it('reads a tagged file by its tags, and an untagged one as BT.709 whatever its size (as the preview shows it)', () => {
    expect(colorReading({})).toEqual({ matrix: 'bt709', range: 'tv', untagged: true });
    expect(colorReading({ matrix: '' })).toEqual({ matrix: 'bt709', range: 'tv', untagged: true });
    expect(colorReading({ matrix: 'smpte170m' })).toEqual({ matrix: 'bt601', range: 'tv', untagged: false });
    expect(colorReading({ matrix: 'bt470bg' }).matrix).toBe('bt601');
    expect(colorReading({ matrix: 'bt709', range: 'pc' })).toEqual({ matrix: 'bt709', range: 'pc', untagged: false });
    expect(colorReading({ matrix: 'bt2020nc' }).matrix).toBe('bt2020');
    expect(colorReading({ pixFmt: 'yuvj420p' }).range).toBe('pc');
    // Untagged: as the preview (Chromium) reads it on each system. Linux: BT.601 under 720 lines.
    expect(colorReading({ height: 480 }, 'darwin').matrix).toBe('bt709');
    expect(colorReading({ height: 480 }, 'linux')).toEqual({ matrix: 'bt601', range: 'tv', untagged: true });
    expect(colorReading({ height: 719 }, 'linux').matrix).toBe('bt601');
    expect(colorReading({ height: 720 }, 'linux').matrix).toBe('bt709');
    expect(colorReading({ height: 1080 }, 'linux').matrix).toBe('bt709');
    expect(colorReading({}, 'linux').matrix).toBe('bt709');
    expect(colorReading({ matrix: 'bt709', height: 480 }, 'linux')).toEqual({ matrix: 'bt709', range: 'tv', untagged: false });
  });
});
