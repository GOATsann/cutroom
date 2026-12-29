import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, ProjectFileError, clipPlacementAt, pictureAt, type Author, type CommandBody, type Doc, type MediaItem } from '../../src/core';
import { grab } from '../../src/agent/footage';
import { sliceDoc } from '../../src/agent/preview';
import { runFfmpeg } from '../../src/agent/mediaOps';
import { FfmpegStderr, ffmpegErrorText } from '../../src/main/ffmpegError';
import { findTool, setOwnTools } from '../../src/main/ffprobe';
import { parseAudioDecoders, pickSoundStream, soundStreamOf } from '../../src/main/soundStream';
import { runExport } from '../../src/main/export/job';
import { LocalFfmpegTarget } from '../../src/main/export/target';

/**
 * Render errors found in real edits, each with the smallest timeline that had it:
 * - a file whose first sound stream ffmpeg cannot decode (a phone's spatial audio) stopped the export;
 * - a zoom on a clip that also fades to black stopped the render ("Error while filtering: Invalid argument");
 * - a preview that starts at a crossfade was refused as a damaged project;
 * - "ffmpeg failed: ..." gave the graphics driver's last lines, not the cause.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');

describe('what ffmpeg said went wrong', () => {
  // What a failed run with libplacebo prints on a Mac (shortened): the cause sits between the driver's lines.
  const DRIVER = [
    '[mvk-info] MoltenVK version 1.4.2, supporting Vulkan version 1.4.357.',
    '\tThe following 153 Vulkan extensions are supported:',
    '\tVK_KHR_16bit_storage v1',
    '\tVK_KHR_8bit_storage v1',
    '[mvk-info] GPU device:',
    '\tmodel: A GPU',
    '\tsupports the following GPU Features:',
    '\t\tRead-Write Texture Tier 2',
    '[mvk-info] Created VkDevice to run on GPU A GPU with the following 10 Vulkan extensions enabled:',
    '[aist#1:1/apple_apac @ 0x14590df80] Decoding requested, but no decoder found for: apple_apac',
    '[fc#0 @ 0x14700c800] Error binding an input stream to complex filtergraph input atrim:default.',
    'Error binding filtergraph inputs/outputs: Invalid argument',
    '[mvk-info] Destroyed VkDevice on GPU A GPU with 10 Vulkan extensions enabled.',
    '[mvk-info] Destroyed VkPhysicalDevice for GPU A GPU with 0 MB of GPU memory still allocated.',
    '[mvk-info] Destroying VkInstance for Vulkan version 1.3.357 with 0 Vulkan extensions enabled.',
  ].join('\n');

  it('the first real error line leads, the driver is left out, and addresses are taken off', () => {
    const text = ffmpegErrorText(DRIVER);
    expect(text).toBe('[aist#1:1/apple_apac] Decoding requested, but no decoder found for: apple_apac [fc#0] Error binding an input stream to complex filtergraph input atrim:default. Error binding filtergraph inputs/outputs: Invalid argument');
    expect(text).not.toMatch(/mvk|VK_|Vulkan|0x/);
  });

  it('what follows from an error never comes before its cause', () => {
    const said = [
      '[fc#0 @ 0x13c00c000] Terminating thread with error: Invalid argument',
      '[out#0/mp4 @ 0x600001bf8180] Nothing was written into output file, because at least one of its streams received no packets.',
      '[Parsed_overlay_9 @ 0x600002c0c000] Failed to configure input pad on Parsed_overlay_9',
      '[fc#0 @ 0x13c00c000] Error while filtering: Invalid argument',
      '[fc#0 @ 0x13c00c000] Task finished with error: Invalid argument',
      '[out#1/wav @ 0x600001be8240] Nothing was written into output file, because at least one of its streams received no packets.',
    ].join('\n');
    expect(ffmpegErrorText(said)).toMatch(/^\[Parsed_overlay_9\] Failed to configure input pad on Parsed_overlay_9 /);
    // Only what followed was said: that is given, each line once, never an empty text.
    const after = '[fc#0 @ 0x1] Error while filtering: Invalid argument\n[fc#0 @ 0x2] Error while filtering: Invalid argument\n[fc#0 @ 0x1] Task finished with error: Invalid argument\n';
    expect(ffmpegErrorText(after)).toBe('[fc#0] Error while filtering: Invalid argument [fc#0] Task finished with error: Invalid argument');
    expect(ffmpegErrorText('')).toBe('');
    expect(ffmpegErrorText('[mvk-info] Destroyed VkDevice.\n')).toBe('');
    expect(ffmpegErrorText(`${'x'.repeat(900)}\n`, 300)).toHaveLength(300);
    // A driver's error is kept: it can be the cause.
    expect(ffmpegErrorText('[mvk-info] GPU device:\n\tmodel: A GPU\n[mvk-error] VK_ERROR_OUT_OF_DEVICE_MEMORY: out of memory\n')).toBe('[mvk-error] VK_ERROR_OUT_OF_DEVICE_MEMORY: out of memory');
  });

  it('the cause is kept however much the driver prints before and after it, in any chunks', () => {
    const noise = Array.from({ length: 400 }, (_, i) => `\tVK_KHR_extension_${i} v1`).join('\n');
    const all = `[mvk-info] MoltenVK\n${noise}\n[vost#0:0 @ 0x1] The cause\n[mvk-warn] Something\n${noise}\n[mvk-info] Destroyed VkDevice.\n`;
    expect(all.length).toBeGreaterThan(16_000);
    for (const size of [1, 7, 4096, all.length]) {
      const kept = new FfmpegStderr();
      for (let i = 0; i < all.length; i += size) kept.add(Buffer.from(all.slice(i, i + size)));
      expect(kept.text(), `chunks of ${size}`).toBe('[vost#0:0 @ 0x1] The cause\n');
      expect(ffmpegErrorText(kept.text())).toBe('[vost#0:0] The cause');
    }
    // A long run of real lines: the start (the cause) and the end stay, in little memory.
    const long = new FfmpegStderr(200);
    long.add('first error\n');
    for (let i = 0; i < 500; i += 1) long.add(`line ${i}\n`);
    long.add('not ended');
    expect(long.text().length).toBeLessThan(700);
    expect(long.text()).toMatch(/^first error\n/);
    expect(long.text()).toMatch(/line 499\nnot ended$/);
  });

  it('errors a long run got over do not hide the one that stopped it', () => {
    // A damaged file: hundreds of decoder lines, then the disk is full. (The text was the first three decoder lines.)
    const kept = new FfmpegStderr();
    for (let i = 0; i < 300; i += 1) kept.add(`[h264 @ 0x1234] error while decoding MB ${i} 3, bytestream -5\n[h264 @ 0x1234] concealing ${i} DC, ${i} AC, ${i} MV errors in P frame\n`);
    kept.add('[vost#0:0/libx264 @ 0x55] Error submitting a packet to the muxer: No space left on device\n[out#0/mp4 @ 0x66] Error muxing a packet\nConversion failed!\n');
    expect(kept.text().length).toBeLessThan(9000);
    expect(ffmpegErrorText(kept.text())).toBe('[h264] error while decoding MB 0 3, bytestream -5 ... [vost#0:0/libx264] Error submitting a packet to the muxer: No space left on device [out#0/mp4] Error muxing a packet');
    // In a short text too: the end is what must fit.
    const short = ffmpegErrorText(kept.text(), 200);
    expect(short.length).toBeLessThanOrEqual(200);
    expect(short).toContain('No space left on device');
    // A driver's error that was not what stopped the run does not stand alone.
    const lines = ['[mvk-error] VK_ERROR_FORMAT_NOT_SUPPORTED: x', ...Array.from({ length: 5 }, (_, i) => `[warn @ 0x1] step ${i}`), '[fc#0 @ 0x1] Error reinitializing filters!', '[fc#0 @ 0x1] Task finished with error code: -22 (Invalid argument)'];
    expect(ffmpegErrorText(lines.join('\n'))).toBe('[mvk-error] VK_ERROR_FORMAT_NOT_SUPPORTED: x ... [warn] step 4 [fc#0] Error reinitializing filters!');
    // One line never takes all the room, however long it is, with or without a line end.
    const big = new FfmpegStderr();
    for (let i = 0; i < 50; i += 1) big.add(`${'['.repeat(65536)}\n`);
    for (let i = 0; i < 50; i += 1) big.add('['.repeat(65536));
    expect(big.text().length).toBeLessThan(13_000);
  });

  it('control characters never reach the text (a file name is whatever its maker chose)', () => {
    const said = '[in#0 @ 0x1] Error opening input: No such file or directory\nError opening input file file:/m/\u001b[31mRED\u001b[0m\u202egpj.\u0007\u0085\u2066mov.\n';
    const text = ffmpegErrorText(said);
    expect(text).toBe('[in#0] Error opening input: No such file or directory Error opening input file file:/m/REDgpj.mov.');
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  });

  it.skipIf(!ffmpeg || process.platform === 'win32')('a frame of look_at_footage that fails says the cause, not the driver (its lines can be the last 2000 characters)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cutroom-grab-'));
    try {
      const said = join(dir, 'said.txt');
      writeFileSync(said, `[mvk-info] MoltenVK version 1.4.2\n[Parsed_libplacebo_0 @ 0x1] Failed creating shader\n[mvk-info] Created VkDevice to run on GPU A GPU with the following extensions enabled:\n${Array.from({ length: 90 }, (_, i) => `\tVK_KHR_extension_number_${i} v${i}`).join('\n')}\n[mvk-info] Destroyed VkDevice on GPU A GPU with 5 Vulkan extensions enabled.\n`);
      const fake = join(dir, 'ffmpeg');
      writeFileSync(fake, `#!/bin/sh\ncat '${said}' >&2\nexit 1\n`);
      chmodSync(fake, 0o755);
      setOwnTools({ ffmpeg: fake, ffprobe: ffprobe ?? fake });
      expect(await grab(['-version'], 16)).toBe('ffmpeg failed: [Parsed_libplacebo_0] Failed creating shader');
    } finally {
      setOwnTools(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!ffmpeg)('a media operation that fails says why (the same text as an export)', async () => {
    const err = await runFfmpeg(['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=1:d=1', '-vf', 'crop=64:64', '-f', 'null', '-'], 30_000);
    expect(err).toMatch(/^ffmpeg failed: \[Parsed_crop_0\] /);
    expect(err).not.toMatch(/0x[0-9a-f]{6}/);
  });
});

describe('a preview that starts where a crossfade ends', () => {
  const media = { id: 'm', path: '/m/m.mp4', name: 'm.mp4', kind: 'video' as const, probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 320, height: 180, fps: 30 }, proxy: null };
  const timeline = () => {
    const ed = new Editor();
    const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'setSettings', settings: { width: 320, height: 180, fps: 30 } });
    run({ type: 'addMedia', media });
    run({ type: 'addClip', clip: { id: 'a', trackId: v, mediaId: 'm', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: v, mediaId: 'm', start: 60, in: 200, out: 260 } });
    run({ type: 'addClip', clip: { id: 'c', trackId: v, mediaId: 'm', start: 120, in: 400, out: 460 } });
    run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 6, effect: 'flash' });
    run({ type: 'setClipTransition', clipId: 'c', edge: 'in', kind: 'crossfade', length: 8 });
    return ed;
  };

  it('the slice opens: the crossfade from a clip that is left out goes with that clip', () => {
    const ed = timeline();
    expect(ed.doc.clips.find((c) => c.id === 'b')!.transitionIn).toEqual({ kind: 'crossfade', length: 6, effect: 'flash' });
    // From b's first frame: "a" ends there and is left out. (It was "This project file is damaged ... does not fit".)
    let sliced: ReturnType<typeof sliceDoc> | undefined;
    expect(() => (sliced = sliceDoc(ed.toFile(), 60, 180))).not.toThrow(ProjectFileError);
    expect(sliced!.notes).toEqual([]);
    // The crossfade lay before the range (it is drawn in the frames before its clip starts): said, for a range render.
    expect(sliced!.crossfades).toEqual(['A crossfade ends exactly where this range starts, so it is not in these pictures: the first frame shows the clip after it, as the project does at that frame. Start the range earlier to see the crossfade']);
    expect(sliced!.doc.clips.map((c) => [c.id, c.start, c.in, c.out, c.transitionIn])).toEqual([
      ['b', 0, 200, 260, undefined],
      // A crossfade inside the range stays as it is.
      ['c', 60, 400, 460, { kind: 'crossfade', length: 8 }],
    ]);
    // The slice is a project the editor opens, and the project itself is untouched.
    expect(() => new Editor({ ...ed.toFile(), doc: sliced!.doc })).not.toThrow();
    expect(ed.doc.clips.find((c) => c.id === 'b')!.transitionIn?.length).toBe(6);
  });

  it('a range that starts inside a crossfade says its first frames are not as in the project; a range with the whole crossfade says nothing', () => {
    const file = timeline().toFile();
    // b's crossfade is drawn on frames 54..59 over "a": from 57 only three frames of "a" are left for it.
    const inside = sliceDoc(file, 57, 180);
    expect(inside.doc.clips.find((c) => c.id === 'b')!.transitionIn?.length ?? 0).toBeLessThan(6);
    expect(inside.crossfades).toEqual(['This range starts inside a crossfade, which is drawn shorter or not at all here: its first 3 frames do not look as they do in the project. Start the range at frame 54 or earlier to see the crossfade as it is']);
    for (const from of [0, 30, 54]) expect(sliceDoc(file, from, 180).crossfades, `from ${from}`).toEqual([]);
    // After the crossfade's clip has started, its crossfade is behind the range: nothing to say.
    expect(sliceDoc(file, 61, 180).crossfades).toEqual([]);
  });

  it('every one-frame slice of the timeline opens (look_at_footage renders those)', () => {
    const file = timeline().toFile();
    for (let f = 0; f < 180; f += 1) expect(() => sliceDoc(file, f, f + 1), `frame ${f}`).not.toThrow();
    // A range cut inside a crossfade keeps what fits of it.
    const inside = sliceDoc(file, 117, 150).doc.clips;
    expect(inside.map((c) => [c.id, c.start, c.transitionIn?.length])).toEqual([['b', 0, undefined], ['c', 3, 3]]);
  });
});

describe('the sound of a file with more than one sound stream', () => {
  it('reads which audio codecs ffmpeg can decode', () => {
    const listed = [
      'Codecs:',
      ' D..... = Decoding supported',
      ' ..A... = Audio codec',
      ' -------',
      ' D.VI.S 012v                 Uncompressed 4:2:2 10-bit',
      ' DEA.L. aac                  AAC (Advanced Audio Coding) (decoders: aac aac_fixed) (encoders: aac)',
      ' D.AI.S apac                 Marian\'s A-pac audio',
      ' ..A.L. apple_apac           Apple Positional Audio Codec',
      ' .EA.L. codec2               codec2 (very low bitrate speech codec)',
      ' DEAI.S pcm_s16le            PCM signed 16-bit little-endian',
    ].join('\n');
    expect([...parseAudioDecoders(listed)]).toEqual(['aac', 'apac', 'pcm_s16le']);
  });

  it('is the first stream that can be decoded', () => {
    const can = new Set(['aac', 'pcm_s16le']);
    expect(pickSoundStream([{ codec_name: 'apple_apac' }, { codec_name: 'aac' }], can)).toBe(1);
    expect(pickSoundStream([{ codec_name: 'aac' }, { codec_name: 'apple_apac' }], can)).toBe(0);
    expect(pickSoundStream([{}, { codec_name: 'apple_apac' }, { codec_name: 'pcm_s16le' }, { codec_name: 'aac' }], can)).toBe(2);
    // Nothing to choose: the first (ffmpeg then names the codec it cannot decode).
    expect(pickSoundStream([{ codec_name: 'apple_apac' }], can)).toBe(0);
    expect(pickSoundStream([], can)).toBe(0);
    expect(pickSoundStream([{ codec_name: 'apple_apac' }, { codec_name: 'aac' }], null)).toBe(0);
  });

  describe.skipIf(!ffmpeg || !ffprobe)('in an export', () => {
    let dir = '';
    let spatial = '';
    let plain = '';
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'cutroom-render-fixes-'));
      spatial = join(dir, 'spatial.mp4');
      plain = join(dir, 'plain.mp4');
      const make = (out: string) => {
        const r = spawnSync(
          ffmpeg!,
          ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=2', '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=2', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-f', 'mp4', out],
          { timeout: 60_000 },
        );
        if (r.status !== 0) throw new Error(String(r.stderr));
      };
      make(spatial);
      make(plain);
      // As a phone's spatial-audio clip: the first sound stream is one ffmpeg has no decoder for, the
      // second is plain stereo AAC. ffmpeg cannot write such a stream, so the first sound track's
      // header (after the sound data) is changed: its codec name "mp4a" to the positional codec's
      // ("apac"), and its AAC settings ("esds", which would still say AAC) to a box readers skip.
      const bytes = readFileSync(spatial);
      const name = bytes.indexOf('mp4a', bytes.lastIndexOf('moov'), 'latin1');
      const settings = bytes.indexOf('esds', name, 'latin1');
      if (name < 0 || settings < 0) throw new Error('The test file has no AAC track header.');
      bytes.write('apac', name, 'latin1');
      bytes.write('skip', settings, 'latin1');
      writeFileSync(spatial, bytes);
    }, 120_000);
    afterAll(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    /** The loudest tone in a file's sound, in Hz (by counting zero crossings of its first channel). */
    const tone = (file: string): number => {
      const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { timeout: 60_000, maxBuffer: 1 << 26 });
      if (r.status !== 0) throw new Error(String(r.stderr));
      const pcm = r.stdout as Buffer;
      const n = Math.floor(pcm.length / 2);
      let crossings = 0;
      let loud = 0;
      for (let i = 1; i < n; i += 1) {
        const a = pcm.readInt16LE((i - 1) * 2);
        const b = pcm.readInt16LE(i * 2);
        if (a < 0 !== b < 0) crossings += 1;
        loud = Math.max(loud, Math.abs(b));
      }
      expect(loud, 'the export has sound').toBeGreaterThan(1000);
      return (crossings / 2 / n) * 48000;
    };

    const exportOf = async (path: string, name: string) => {
      const ed = new Editor();
      const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: 320, height: 180, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'm', path, name: `${name}.mp4`, kind: 'video', probe: { durationSec: 2, hasVideo: true, hasAudio: true, width: 320, height: 180, fps: 30 }, proxy: null } });
      run({ type: 'addClip', clip: { id: 'c', trackId: v, mediaId: 'm', start: 0, in: 0, out: 45 } });
      const out = join(dir, `${name}-out.mp4`);
      await runExport(
        { doc: ed.doc, options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'small', dynamicRange: 'sdr', captions: 'video' }, texts: [], outFile: out, workDir: join(dir, `work-${name}`), stamps: new Map(), apple: null, log: () => undefined },
        new LocalFfmpegTarget({ timeoutMs: 90_000, stallMs: 60_000 }),
        { progress: () => undefined },
        new AbortController().signal,
      );
      expect(existsSync(out)).toBe(true);
      return out;
    };

    it('the test file is what it should be: ffmpeg cannot decode its first sound stream', () => {
      const r = spawnSync(ffmpeg!, ['-v', 'error', '-nostdin', '-i', spatial, '-filter_complex', '[0:a]anull[a]', '-map', '[a]', '-f', 'null', '-'], { timeout: 60_000 });
      expect(r.status).not.toBe(0);
      expect(ffmpegErrorText(String(r.stderr))).toMatch(/no decoder|Error binding an input stream|Invalid data|not supported|could not find codec parameters|matches no streams/i);
    });

    it('the stereo stream after it is the sound, and the export works (it failed: "ffmpeg failed")', async () => {
      expect(await soundStreamOf(spatial)).toBe(1);
      expect(await soundStreamOf(plain)).toBe(0);
      // The second stream's 880 Hz, not nothing and not an error.
      const hz = tone(await exportOf(spatial, 'spatial'));
      expect(hz).toBeGreaterThan(840);
      expect(hz).toBeLessThan(920);
    }, 120_000);

    it('a file whose streams can all be decoded keeps its first one', async () => {
      const hz = tone(await exportOf(plain, 'plain'));
      expect(hz).toBeGreaterThan(310);
      expect(hz).toBeLessThan(350);
    }, 120_000);
  });
});

describe.skipIf(!ffmpeg)('a zoom on a clip that also fades, casts a shadow or is masked', () => {
  const W = 160;
  const H = 90;
  let dir = '';
  let white = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-render-zoom-'));
    white = join(dir, 'white.mp4');
    const r = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=white:s=${W}x${H}:r=30:d=3`, '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', white], { timeout: 60_000 });
    if (r.status !== 0) throw new Error(String(r.stderr));
  }, 120_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const media: MediaItem = { id: 'm', path: '', name: 'white.mp4', kind: 'video', probe: { durationSec: 3, hasVideo: true, hasAudio: false, width: W, height: H, fps: 30 }, proxy: null };
  /** A white picture on black for two seconds, growing from half the frame to all of it (a push-in). */
  const timeline = (more: (run: (body: CommandBody) => void) => void): Doc => {
    const ed = new Editor();
    const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    run({ type: 'addMedia', media: { ...media, path: white } });
    run({ type: 'addClip', clip: { id: 'c', trackId: v, mediaId: 'm', start: 0, in: 0, out: 60 } });
    run({ type: 'setKeyframes', clipId: 'c', keyframes: { scale: [{ at: 0, value: 0.5, ease: 'linear' }, { at: 59, value: 1 }] } });
    more(run);
    return ed.doc;
  };
  /** The export's frames as grey bytes. */
  const exported = async (doc: Doc, name: string): Promise<Buffer[]> => {
    const out = join(dir, `${name}.mp4`);
    await runExport(
      { doc, options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, texts: [], outFile: out, workDir: join(dir, `work-${name}`), stamps: new Map(), apple: null, log: () => undefined },
      new LocalFfmpegTarget({ timeoutMs: 90_000, stallMs: 60_000 }),
      { progress: () => undefined },
      new AbortController().signal,
    );
    const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { timeout: 60_000, maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(String(r.stderr));
    const raw = r.stdout as Buffer;
    return Array.from({ length: Math.floor(raw.length / (W * H)) }, (_, i) => raw.subarray(i * W * H, (i + 1) * W * H));
  };
  /** The bright box of a frame: its middle's level, and how wide and high the part at least half as bright is. */
  const box = (frame: Buffer) => {
    const level = frame[(H / 2) * W + W / 2];
    let w = 0;
    let h = 0;
    for (let x = 0; x < W; x += 1) if (frame[(H / 2) * W + x] * 2 > level) w += 1;
    for (let y = 0; y < H; y += 1) if (frame[y * W + W / 2] * 2 > level) h += 1;
    return { level, w, h };
  };

  it('a push-in that ends in a fade to black exports, each frame at its size and its brightness (it was "Error while filtering: Invalid argument")', async () => {
    const doc = timeline((run) => run({ type: 'setClipTransition', clipId: 'c', edge: 'out', kind: 'fadeBlack', length: 12 }));
    const clip = doc.clips[0];
    const frames = await exported(doc, 'fade');
    expect(frames).toHaveLength(60);
    let faded = 0;
    for (let f = 0; f < 60; f += 1) {
      const p = clipPlacementAt(clip, doc.media[0], doc.settings, f);
      const got = box(frames[f]);
      // The size of the zoom on this frame (as the preview places it), the fade's step on this frame.
      expect(Math.abs(got.w - p.w), `frame ${f} width ${got.w} for ${p.w}`).toBeLessThanOrEqual(2);
      expect(Math.abs(got.h - p.h), `frame ${f} height ${got.h} for ${p.h}`).toBeLessThanOrEqual(2);
      const bright = pictureAt(clip, f)!.brightness;
      expect(Math.abs(got.level - 255 * bright), `frame ${f} level ${got.level} for ${Math.round(255 * bright)}`).toBeLessThanOrEqual(8);
      if (bright < 1) faded += 1;
    }
    expect(faded).toBe(12);
  }, 120_000);

  it('the same push-in under a drop shadow, and under a round mask, exports too', async () => {
    const shadow = await exported(timeline((run) => run({ type: 'setFrameStyle', clipId: 'c', style: { shadow: { color: '#000000', opacity: 0.5, blur: 6, x: 0, y: 4 } } })), 'shadow');
    expect(shadow).toHaveLength(60);
    expect(box(shadow[30]).level).toBeGreaterThan(240);
    const masked = await exported(timeline((run) => run({ type: 'setFrameStyle', clipId: 'c', style: { radius: 20 } })), 'masked');
    expect(masked).toHaveLength(60);
    const p = clipPlacementAt(timeline(() => undefined).clips[0], media, { width: W, height: H }, 30);
    expect(Math.abs(box(masked[30]).w - p.w)).toBeLessThanOrEqual(2);
  }, 120_000);
});
