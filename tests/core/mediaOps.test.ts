import { describe, expect, it } from 'vitest';
import { CommandError } from '../../src/core';
import { MEDIA_OPERATIONS, deriveArgs, derivedName } from '../../src/agent/mediaOps';

const video = { kind: 'video' as const, probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720 } };
const silent = { kind: 'video' as const, probe: { durationSec: 8, hasVideo: true, hasAudio: false } };
const sound = { kind: 'audio' as const, probe: { durationSec: 8, hasVideo: false, hasAudio: true } };
const image = { kind: 'image' as const, probe: { durationSec: 86400, hasVideo: true, hasAudio: false } };
const IN = '/p/media/talk.mp4';
const OUT = '/p/media/derived/out.mp4';

describe('media operations: a fixed list, arguments built by Cutroom', () => {
  it('builds each operation from checked numbers only', () => {
    const color = deriveArgs(video, 'color', { saturation: 1.2, brightness: 0.05 }, IN, OUT);
    expect(color.args).toContain('eq=brightness=0.05:contrast=1:saturation=1.2:gamma=1');
    expect(color.kind).toBe('video');
    expect(deriveArgs(video, 'denoise', { strength: 'light' }, IN, OUT).args).toContain('hqdn3d=2:1.5:3:2.25');
    expect(deriveArgs(sound, 'denoise', {}, IN, OUT)).toMatchObject({ ext: 'm4a', kind: 'audio' });
    expect(deriveArgs(video, 'stabilize', {}, IN, OUT).args).toContain('deshake=rx=32:ry=32');
    expect(deriveArgs(video, 'loudness', { target: -16 }, IN, OUT).args).toContain('loudnorm=I=-16:TP=-1.5:LRA=11');
    expect(deriveArgs(video, 'extractAudio', {}, IN, OUT)).toMatchObject({ ext: 'm4a', kind: 'audio' });
    expect(deriveArgs(image, 'resize', { width: 200, height: 100 }, IN, OUT)).toMatchObject({ ext: 'png', kind: 'image' });
    expect(MEDIA_OPERATIONS).toHaveLength(6);
  });

  it('reads only local files through a format whitelist and never overwrites', () => {
    const { args } = deriveArgs(video, 'color', {}, IN, OUT);
    expect(args).toEqual(expect.arrayContaining(['-protocol_whitelist', 'file', '-n', '-nostdin', `file:${IN}`, `file:${OUT}`]));
    expect(args).not.toContain('-y');
  });

  it('refuses anything that is not on the list, and stray or bad parameters', () => {
    const bad: [unknown, unknown, RegExp][] = [
      ['ffmpeg', {}, /Unknown media operation/],
      ['-vf', {}, /Unknown media operation/],
      ['__proto__', {}, /Unknown media operation/],
      ['color', { saturation: '1.2;rm -rf /' }, /saturation must be a number/],
      ['color', { saturation: 99 }, /saturation must be a number/],
      ['color', { filter: 'drawtext=evil' }, /color takes/],
      ['denoise', { strength: 'max' }, /strength/],
      ['resize', { width: 101, height: 100 }, /even/],
      ['resize', { width: 1e9, height: 100 }, /width/],
      ['resize', { width: 4098, height: 100 }, /width must be a whole number from 16 to 4096/],
      ['resize', { width: 4096, height: 4096 }, /at most 4K/],
      ['extractAudio', { args: ['-f', 'lavfi'] }, /no parameters/],
      ['color', ['-i', 'x'], /params must be an object/],
    ];
    for (const [op, params, re] of bad) expect(() => deriveArgs(video, op, params, IN, OUT), String(op)).toThrow(re);
    expect(() => deriveArgs(silent, 'loudness', {}, IN, OUT)).toThrow(/audio/);
    expect(() => deriveArgs(image, 'color', {}, IN, OUT)).toThrow(CommandError);
    expect(() => deriveArgs({ ...video, probe: { ...video.probe, durationSec: 3600 } }, 'color', {}, IN, OUT)).toThrow(/minutes/);
    expect(() => deriveArgs(video, 'color', {}, 'relative.mp4', OUT)).toThrow(/absolute/);
  });

  it('the documented resize limits are the real ones', async () => {
    const { API_DOCS } = await import('../../src/api/apiDocs.generated');
    expect(API_DOCS).toContain('resize: { width: 16..4096, height: 16..4096 }, at most 3840x2160 pixels');
    expect(deriveArgs(video, 'resize', { width: 3840, height: 2160 }, IN, OUT).args.join(' ')).toContain('scale=3840:2160');
  });

  it('names derived files safely', () => {
    const n = derivedName('../../etc/My Clip (1).mov', 'color', 'mp4');
    expect(n).toMatch(/^My-Clip-1-color-[0-9a-f]{8}\.mp4$/);
    expect(derivedName('...', 'denoise', 'm4a')).toMatch(/^media-denoise-/);
  });
});
