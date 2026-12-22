import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseInterval, downsampleIndices, makeThumbnails } from '../../src/main/thumbnails';
import { frameAt } from '../../src/renderer/src/timelineMath';

/**
 * Filmstrip TIMING: the picture a tile shows at time t is the
 * frame of the source at that time. Each test clip writes its own frame number
 * into the picture as 16 black or white blocks (bit k at x = 8k), so the frame
 * inside every thumbnail can be read back exactly and compared with its time.
 */

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-strip-timing-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A counter clip: `seconds` long at `fps`, a key frame every `gop` frames. */
function counterClip(fps: number, seconds: number, gop: number): string {
  const out = join(dir, `count-${fps}-${seconds}-${gop}.mp4`);
  const r = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi',
    '-i', `nullsrc=s=128x32:r=${fps}:d=${seconds},geq=lum='if(bitand(N\\,pow(2\\,floor(X/8)))\\,235\\,16)':cb=128:cr=128`,
    '-c:v', 'libx264', '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
    out,
  ]);
  if (r.status !== 0) throw new Error(String(r.stderr));
  return out;
}

/** The frame number written into a thumbnail. */
function frameNumber(jpeg: Uint8Array): number {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-vf', 'scale=16:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { input: Buffer.from(jpeg) });
  if (r.status !== 0) throw new Error(String(r.stderr));
  const px = r.stdout;
  let n = 0;
  for (let k = 0; k < 16; k += 1) if (px[k] > 128) n |= 1 << k;
  return n;
}

const cases = [
  { fps: 24, interval: 0.25 },
  { fps: 30, interval: 0.25 },
  { fps: 60, interval: 0.25 },
  { fps: 30, interval: 1 },
  { fps: 25, interval: 0.5 },
];

describe('filmstrip timing', () => {
  for (const { fps, interval } of cases) {
    it(`${fps} fps at ${interval} s: every thumbnail's time is its frame's time, and the frame shown at t is the frame at t`, async () => {
      const seconds = 6;
      const clip = counterClip(fps, seconds, fps);
      const strip = (await makeThumbnails({ realPath: clip, stamp: 'x', interval, still: false, cacheDir: join(dir, 'cache') }))!;
      expect(strip).not.toBeNull();
      // One frame per cell of the grid, no drift: 6 s at 0.25 s is 24 frames, not fewer.
      expect(strip.frames.length).toBe(Math.ceil(seconds / interval));
      const numbers = strip.frames.map(frameNumber);
      for (let i = 0; i < numbers.length; i += 1) {
        // The time Cutroom keeps for a thumbnail is the time of the frame in it.
        expect(Math.abs(strip.times[i] - numbers[i] / fps)).toBeLessThan(0.5 / fps);
        // It is the first frame of its cell of the grid.
        expect(numbers[i]).toBe(Math.max(0, Math.ceil(i * interval * fps - 1e-9)));
      }
      // At every time t, the tile shows the latest thumbnail at or before t: never a later
      // picture, never more than one interval old, and exactly the frame at t on the grid.
      for (let f = 0; f < seconds * fps; f += 1) {
        const t = f / fps;
        const shown = numbers[frameAt(strip.times, t)];
        expect(shown).toBeLessThanOrEqual(f);
        expect(f - shown).toBeLessThan(interval * fps + 1);
        if (Number.isInteger(t / interval + 1e-9) && Math.abs(Math.round(t / interval) * interval * fps - f) < 1e-6) expect(shown).toBe(f);
      }
      // A spot check: at 4.5 s the frame number shown is 4.5 x fps (it said 48 for 45 before).
      const at = 4.5;
      if (Number.isInteger(at * fps) && Number.isInteger(at / interval)) expect(numbers[frameAt(strip.times, at)]).toBe(at * fps);
    });
  }

  it('long spacings read key frames only, and keep the key frames\' real times', async () => {
    const fps = 30;
    const clip = counterClip(fps, 12, 2 * fps); // a key frame every 2 s
    const strip = (await makeThumbnails({ realPath: clip, stamp: 'x', interval: 4, still: false, cacheDir: join(dir, 'cache') }))!;
    const numbers = strip.frames.map(frameNumber);
    expect(numbers).toEqual([0, 120, 240]);
    expect(strip.times).toEqual([0, 4, 8]);
    for (const t of [0, 3.9, 4, 7, 8, 11.9]) expect(numbers[frameAt(strip.times, t)] / fps).toBeLessThanOrEqual(t);
  });

  it('a spacing longer than the file still gives its first frame', async () => {
    const strip = (await makeThumbnails({ realPath: counterClip(30, 2, 30), stamp: 'x', interval: 64, still: false, cacheDir: join(dir, 'cache') }))!;
    expect(strip.frames.map(frameNumber)).toEqual([0]);
    expect(strip.times).toEqual([0]);
  });

  it('wider spacings cut from one closer pass are exactly what a direct pass gives', async () => {
    const clip = counterClip(30, 8, 30);
    const shared = join(dir, 'cache-shared');
    const base = (await makeThumbnails({ realPath: clip, stamp: 'y', interval: 0.25, still: false, cacheDir: shared }))!;
    expect(base.frames.length).toBe(32);
    for (const interval of [0.5, 1, 2, 4]) {
      const cut = (await makeThumbnails({ realPath: clip, stamp: 'y', interval, still: false, cacheDir: shared }))!;
      const direct = (await makeThumbnails({ realPath: clip, stamp: 'y', interval, still: false, cacheDir: join(dir, `cache-direct-${interval}`) }))!;
      if (interval < 4) {
        // Below 4 s both read every frame: the same frames at the same times.
        expect(cut.times).toEqual(direct.times);
        expect(cut.frames.map(frameNumber)).toEqual(direct.frames.map(frameNumber));
      }
      // Either way every cut frame is the frame at its own time, on the grid, never later.
      for (const [i, t] of cut.times.entries()) {
        expect(frameNumber(cut.frames[i])).toBe(Math.round(t * 30));
        expect(t).toBeGreaterThanOrEqual(i * interval - 1e-6);
        expect(t).toBeLessThan((i + 1) * interval);
      }
    }
  }, 30_000); // several ffmpeg passes: a busy computer can take over 5 s (it checks equality, not speed)

  it('downsampling keeps the first frame of each cell; the base pass is one frame a second (wider for long files)', () => {
    expect(downsampleIndices([0, 0.25, 0.5, 0.75, 1, 1.25, 2.5], 1)).toEqual([0, 4, 6]);
    expect(downsampleIndices([0, 4.1, 7.9, 8.2], 4)).toEqual([0, 1, 3]);
    expect(baseInterval(300)).toBe(1);
    expect(baseInterval(1800)).toBe(8);
  });
});
