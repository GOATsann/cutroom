import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type Author, type Doc } from '../../src/core';
import { findTool } from '../../src/main/ffprobe';
import { runExport } from '../../src/main/export/job';
import { LocalFfmpegTarget } from '../../src/main/export/target';
import type { ExportOptions } from '../../src/shared/export';

/**
 * A real export with its segments side by side is the export with its segments one after another:
 * the same frames in the same order, the same length, colours, tags and audio. Checked on a 22 s
 * timeline of two generated clips (moving pictures, two tones), one after the other, the second
 * with a keyframed zoom that a cut of the four-piece export falls into.
 *
 * The same pieces give the same file. Other pieces give a picture that looks the same and is not
 * the same numbers: the encoder starts at other frames, and a keyframed picture is scaled from the
 * part of the footage its segment shows (export/plan.ts placeAnimated), which is another part when
 * the segment ends inside the move, so edges land a fraction of a pixel apart.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');
const W = 320;
const H = 180;
const GB = 1024 ** 3;

/** A target that cuts the timeline as for four at once, whatever it then runs side by side. */
class FourPieces extends LocalFfmpegTarget {
  override atOnce(): Promise<number> {
    return Promise.resolve(4);
  }
}

describe.skipIf(!ffmpeg || !ffprobe)('a parallel export equals the serial one', () => {
  let dir = '';
  let a = '';
  let b = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-export-parallel-'));
    a = join(dir, 'a.mp4');
    b = join(dir, 'b.mp4');
    // No noise substitution in the AAC sound (an older ffmpeg's encoder uses it): the decoder fills such
    // bands with random noise that depends on where decoding starts, so no two cuts would give equal samples.
    const make = (out: string, picture: string, tone: number, sec: number) => {
      const r = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${picture}=s=${W}x${H}:r=30:d=${sec}`, '-f', 'lavfi', '-i', `sine=f=${tone}:r=48000:d=${sec}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-aac_pns', '0', '-shortest', out], { timeout: 120_000 });
      if (r.status !== 0) throw new Error(String(r.stderr));
    };
    make(a, 'testsrc2', 330, 14);
    make(b, 'testsrc', 550, 12);
  }, 300_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** a for 12 s, then b for 10 s. */
  const timeline = (): Doc => {
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const probe = (sec: number) => ({ durationSec: sec, hasVideo: true, hasAudio: true, width: W, height: H, fps: 30 });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'a', path: a, name: 'a.mp4', kind: 'video', probe: probe(14), proxy: null } });
    exec({ type: 'addMedia', media: { id: 'b', path: b, name: 'b.mp4', kind: 'video', probe: probe(12), proxy: null } });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'a', start: 0, in: 30, out: 390 } });
    exec({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'b', start: 360, in: 30, out: 330 } });
    // A zoom over timeline frames 465 to 555 (keyframes sit at source frames): four pieces cut at 495, inside it.
    exec({ type: 'setKeyframes', clipId: 'c2', keyframes: { scale: [{ at: 135, value: 1 }, { at: 225, value: 1.6 }] } });
    return ed.doc;
  };
  const OPTIONS: ExportOptions = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video', encoder: 'quality' };

  const exportWith = async (name: string, target: LocalFfmpegTarget, options: ExportOptions = OPTIONS) => {
    const out = join(dir, `${name}.mp4`);
    const workDir = join(dir, `work-${name}`);
    const seen: number[] = [];
    await runExport({ doc: timeline(), options, texts: [], outFile: out, workDir, stamps: new Map(), apple: null, log: () => undefined }, target, { progress: (phase, done) => (phase === 'rendering' ? seen.push(done) : undefined) }, new AbortController().signal);
    // The working folder, with every segment and list in it, is deleted.
    expect(existsSync(workDir)).toBe(false);
    return { out, seen };
  };
  const md5 = (file: string, map: string) => {
    const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-map', map, '-c', 'copy', '-f', 'md5', '-'], { timeout: 60_000 });
    if (r.status !== 0) throw new Error(String(r.stderr));
    return String(r.stdout).trim();
  };
  const info = (file: string) => {
    const r = spawnSync(ffprobe!, ['-v', 'error', '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,nb_frames,color_range,color_space,color_transfer,color_primaries,sample_rate,channels,duration:format=duration', '-of', 'json', file], { timeout: 60_000 });
    return JSON.parse(String(r.stdout)) as { streams: Record<string, string>[]; format: { duration: string } };
  };
  /** Every frame, decoded, as small gray pictures. */
  const frames = (file: string): Buffer[] => {
    const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-map', '0:v', '-vf', 'scale=160:90:flags=area,format=gray', '-f', 'rawvideo', '-'], { timeout: 120_000, maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(String(r.stderr));
    const all = r.stdout as Buffer;
    const size = 160 * 90;
    return Array.from({ length: Math.floor(all.length / size) }, (_, i) => all.subarray(i * size, (i + 1) * size));
  };
  /** The sound, decoded. */
  const sound = (file: string): Buffer => spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-map', '0:a', '-f', 's16le', '-'], { timeout: 60_000, maxBuffer: 1 << 28 }).stdout as Buffer;
  const diff = (x: Buffer, y: Buffer) => {
    let s = 0;
    for (let i = 0; i < x.length; i += 1) s += Math.abs(x[i] - y[i]);
    return s / x.length;
  };
  /**
   * The largest difference of a frame, in two parts: the frames before the zoom, and the frames from
   * the zoom on (the clip's own segment there is planned as a keyframed picture to its end).
   */
  const ZOOM_FROM = 465;
  const worstOf = (fx: Buffer[], fy: Buffer[]) => {
    let plain = 0;
    let zoomed = 0;
    for (let k = 0; k < 660; k += 1) {
      const d = diff(fx[k], fy[k]);
      if (k < ZOOM_FROM) plain = Math.max(plain, d);
      else zoomed = Math.max(zoomed, d);
    }
    return { plain, zoomed };
  };
  const big = async () => ({ cores: 32, freeBytes: 64 * GB });
  const software = async () => ({ hardware: null });

  it('the same pieces, three at once or one after another: the same file, byte for byte in picture and audio', async () => {
    const serial = await exportWith('pieces-serial', new FourPieces({ timeoutMs: 170_000, stallMs: 60_000, sdr: software, load: big, maxAtOnce: 1 }));
    const parallel = await exportWith('pieces-parallel', new FourPieces({ timeoutMs: 170_000, stallMs: 60_000, sdr: software, load: big }));
    expect(md5(parallel.out, '0:v')).toBe(md5(serial.out, '0:v'));
    expect(md5(parallel.out, '0:a')).toBe(md5(serial.out, '0:a'));
    expect(info(parallel.out)).toEqual(info(serial.out));
    // Progress ends on the last frame and never passes it.
    expect(Math.max(...parallel.seen)).toBe(660);
    expect(parallel.seen[parallel.seen.length - 1]).toBe(660);
  }, 400_000);

  it('against the export as it was (20 s segments, one after another): every frame, in order, the same length, tags and audio', async () => {
    const before = await exportWith('before', new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 60_000 }));
    const parallel = await exportWith('parallel', new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 60_000, sdr: software, load: big }));
    const x = info(before.out);
    const y = info(parallel.out);
    expect(y).toEqual(x);
    expect(x.streams[0]).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', width: W, height: H, nb_frames: '660', color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709', color_range: 'tv' });
    // The audio is cut at other places and encoded once at the end: the same samples.
    expect(sound(parallel.out).equals(sound(before.out))).toBe(true);
    const fx = frames(before.out);
    const fy = frames(parallel.out);
    expect(fy).toHaveLength(660);
    expect(fx).toHaveLength(660);
    const worst = worstOf(fx, fy);
    // The pieces start at other frames, so the encoder spends its bits a little differently: under 1 of 255.
    expect(worst.plain).toBeLessThan(1);
    // The zoomed picture is scaled from another part of the footage: edges a fraction of a pixel apart, under 2.5 of 255
    // on this small picture of hard edges (measured: 1.2).
    expect(worst.zoomed).toBeLessThan(2.5);
    // In order: a frame is its own frame of the other export, not a neighbour (the test picture moves every frame).
    for (const k of [1, 150, 299, 300, 301, 365, 450, 494, 495, 496, 599, 600, 601, 658]) {
      const same = diff(fy[k], fx[k]);
      expect(same, `frame ${k}`).toBeLessThan(Math.min(diff(fy[k], fx[k - 1]), diff(fy[k], fx[k + 1])));
    }
  }, 400_000);

  it('Automatic (the faster libx264 setting) writes the same frames, tags and audio too, and nothing is left in the folder', async () => {
    const before = join(dir, 'before.mp4');
    const auto = await exportWith('auto', new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 60_000, sdr: software, load: big }), { ...OPTIONS, encoder: 'auto' });
    expect(info(auto.out)).toEqual(info(before));
    expect(sound(auto.out).equals(sound(before))).toBe(true);
    const fx = frames(before);
    const fy = frames(auto.out);
    const worst = worstOf(fx, fy);
    expect(worst.plain).toBeLessThan(1);
    expect(worst.zoomed).toBeLessThan(2.5);
    // Only the clips and the exports: no segment, list or partial file.
    expect(readdirSync(dir).sort()).toEqual(['a.mp4', 'auto.mp4', 'b.mp4', 'before.mp4', 'parallel.mp4', 'pieces-parallel.mp4', 'pieces-serial.mp4']);
  }, 400_000);
});
