import { describe, expect, it } from 'vitest';
import { CommandError, Editor, FILTER_PRESETS, NEUTRAL_ADJUST, adjustMatrix, validateCommand, validateProjectFile, type Author, type MediaItem } from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const apply = (a: typeof NEUTRAL_ADJUST, rgb: number[]) => {
  const { m, offset } = adjustMatrix(a);
  return [0, 1, 2].map((r) => m[r * 3] * rgb[0] + m[r * 3 + 1] * rgb[1] + m[r * 3 + 2] * rgb[2] + offset[r]);
};

describe('colour matrix (shared by preview and export)', () => {
  it('is the identity when neutral', () => {
    expect(apply(NEUTRAL_ADJUST, [0.2, 0.5, 0.9]).map((v) => +v.toFixed(6))).toEqual([0.2, 0.5, 0.9]);
  });
  it('doubles light per stop, pivots contrast on mid grey, and greys out with saturation 0', () => {
    expect(apply({ ...NEUTRAL_ADJUST, exposure: 1 }, [0.2, 0.2, 0.2]).map((v) => +v.toFixed(6))).toEqual([0.4, 0.4, 0.4]);
    expect(apply({ ...NEUTRAL_ADJUST, contrast: 2 }, [0.5, 0.75, 0.25]).map((v) => +v.toFixed(6))).toEqual([0.5, 1, 0]);
    const grey = apply({ ...NEUTRAL_ADJUST, saturation: 0 }, [1, 0, 0]);
    expect(grey[0]).toBeCloseTo(0.2126);
    expect(grey[1]).toBeCloseTo(0.2126);
    expect(grey[2]).toBeCloseTo(0.2126);
  });
  it('warms by lifting red and lowering blue', () => {
    const [r, g, b] = apply({ ...NEUTRAL_ADJUST, temperature: 1 }, [0.5, 0.5, 0.5]);
    expect(r).toBeGreaterThan(0.5);
    expect(g).toBeCloseTo(0.5);
    expect(b).toBeLessThan(0.5);
  });
});

describe('setClipAdjust', () => {
  const media: MediaItem = { id: 'm', path: '/m', name: 'm', kind: 'video', probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 640, height: 360 }, proxy: null };
  function setup() {
    const ed = new Editor();
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'addMedia', media });
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 30 } });
    return { ed, run };
  }
  it('applies a filter preset as adjust values, then hand changes drop the name, and None resets', () => {
    const { ed, run } = setup();
    run({ type: 'setClipAdjust', clipId: 'a', filter: 'mono' });
    expect(ed.doc.clips[0]).toMatchObject({ filter: 'mono', adjust: FILTER_PRESETS.mono });
    run({ type: 'setClipAdjust', clipId: 'a', adjust: { ...FILTER_PRESETS.mono, exposure: 0.5 } });
    expect(ed.doc.clips[0].filter).toBeUndefined();
    expect(ed.doc.clips[0].adjust?.exposure).toBe(0.5);
    run({ type: 'setClipAdjust', clipId: 'a', adjust: null, filter: null });
    expect(ed.doc.clips[0].adjust).toBeUndefined();
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(validateProjectFile(file).doc.clips[0].adjust).toBeUndefined();
  });
  it('refuses unknown filters and values out of range', () => {
    const { run } = setup();
    expect(() => run({ type: 'setClipAdjust', clipId: 'a', filter: 'sparkle' })).toThrow(/Unknown filter/);
    expect(() => validateCommand({ type: 'setClipAdjust', clipId: 'a', adjust: { ...NEUTRAL_ADJUST, exposure: 5 } })).toThrow(CommandError);
  });
});
