import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findTool } from '../../src/main/ffprobe';
import { makeReverseProxy, reverseChunkArgs, reverseProxyName } from '../../src/main/reverseProxy';

const fixture = join(__dirname, '..', 'fixtures', 'testsrc-720p-8s.mp4');
const dir = mkdtempSync(join(tmpdir(), 'cutroom-rev-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Frame n of a file at 30 fps, as a tiny grey thumbnail (32 x 18 bytes). */
function thumb(file: string, n: number): Buffer {
  return execFileSync(findTool('ffmpeg')!, ['-v', 'error', '-i', file, '-vf', `fps=30,select=eq(n\\,${n}),scale=32:18,format=gray`, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1']);
}
const diff = (a: Buffer, b: Buffer) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

describe('reversed proxies', () => {
  it('only reads local files by absolute path, and names the cache by file, range and rate', () => {
    expect(() => reverseChunkArgs('rel.mp4', 0, 10, 30, '/tmp/o.mp4')).toThrow();
    const args = reverseChunkArgs('/a/b.mp4', 30, 60, 30, '/tmp/o.mp4');
    expect(args[args.indexOf('-i') + 1]).toBe('file:/a/b.mp4');
    expect(args).toContain('-an');
    // The preview's copy is made small before it is reversed (a chunk of 4K frames would fill the memory).
    const vf = args[args.indexOf('-vf') + 1];
    expect(vf.indexOf('scale=')).toBeGreaterThan(-1);
    expect(vf.indexOf('scale=')).toBeLessThan(vf.indexOf('reverse'));
    const base = { path: '/a/b.mp4', stamp: '1-2', in: 30, out: 60, fps: 30 };
    expect(reverseProxyName(base)).toBe(reverseProxyName({ ...base }));
    expect(reverseProxyName(base)).not.toBe(reverseProxyName({ ...base, out: 61 }));
    expect(reverseProxyName(base)).not.toBe(reverseProxyName({ ...base, stamp: '1-3' }));
  });

  it('renders source frames [in, out) backwards, frame for frame, across chunks', async () => {
    // 2 seconds from 1 s: frames 30..89. The proxy's frame j must be source frame 89 - j.
    // Half-second chunks, so the proxy is four reversed chunks joined last-first.
    const proxy = await makeReverseProxy({ path: fixture, stamp: 'test', in: 30, out: 90, fps: 30 }, dir, 0.5);
    expect(proxy).not.toBeNull();
    const frames = Number(execFileSync(findTool('ffprobe')!, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', proxy!]).toString().trim());
    expect(frames).toBe(60);
    for (const [j, src] of [
      [0, 89],
      [30, 59],
      [59, 30],
    ]) {
      const p = thumb(proxy!, j);
      expect(diff(p, thumb(fixture, src))).toBeLessThan(diff(p, thumb(fixture, 89 - src + 30)) + 1);
      expect(diff(p, thumb(fixture, src))).toBeLessThan(6);
    }
    // A second request reuses the file.
    expect(await makeReverseProxy({ path: fixture, stamp: 'test', in: 30, out: 90, fps: 30 }, dir)).toBe(proxy);
  }, 120_000);
});
