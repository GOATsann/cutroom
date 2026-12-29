import { describe, expect, it } from 'vitest';
import { Editor, ProjectFileError, type Author, type CommandBody } from '../../src/core';
import { sliceDoc } from '../../src/agent/preview';
import { runFfmpeg } from '../../src/agent/mediaOps';
import { FfmpegStderr, ffmpegErrorText } from '../../src/main/ffmpegError';
import { findTool } from '../../src/main/ffprobe';

/**
 * Render errors found in real edits, each with the smallest timeline that had it:
 * - a preview that starts at a crossfade was refused as a damaged project;
 * - "ffmpeg failed: ..." gave the graphics driver's last lines, not the cause.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');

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
    expect(sliced!.doc.clips.map((c) => [c.id, c.start, c.in, c.out, c.transitionIn])).toEqual([
      ['b', 0, 200, 260, undefined],
      // A crossfade inside the range stays as it is.
      ['c', 60, 400, 460, { kind: 'crossfade', length: 8 }],
    ]);
    // The slice is a project the editor opens, and the project itself is untouched.
    expect(() => new Editor({ ...ed.toFile(), doc: sliced!.doc })).not.toThrow();
    expect(ed.doc.clips.find((c) => c.id === 'b')!.transitionIn?.length).toBe(6);
  });

  it('every one-frame slice of the timeline opens (look_at_footage renders those)', () => {
    const file = timeline().toFile();
    for (let f = 0; f < 180; f += 1) expect(() => sliceDoc(file, f, f + 1), `frame ${f}`).not.toThrow();
    // A range cut inside a crossfade keeps what fits of it.
    const inside = sliceDoc(file, 117, 150).doc.clips;
    expect(inside.map((c) => [c.id, c.start, c.transitionIn?.length])).toEqual([['b', 0, undefined], ['c', 3, 3]]);
  });
});
