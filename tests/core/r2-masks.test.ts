/**
 * Masks, clip frames (border, round corners, drop shadow) and chroma key.
 * The math (shapes, feather, invert, border, key, spill), the commands (validated, undoable, saved),
 * keyframed masks following trims, speed and splits, the agent API, and the export against the
 * core's own numbers (the preview's shader computes the same) on synthetic pictures.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Editor,
  chromaDistance,
  defaultMask,
  despill,
  effectPixel,
  effectRasters,
  effectShapeAt,
  featherStep,
  hexRgb,
  keyAlpha,
  keyAlphaUV,
  keyChroma,
  keyChroma as chroma,
  lookAt,
  rasterSize,
  maskAt,
  maskDistance,
  validateCommand,
  validateProjectFile,
  type Author,
  type ChromaKey,
  type Clip,
  type ClipMask,
  type CommandBody,
  type Doc,
  type MediaItem,
} from '../../src/core';
import { ScriptSession } from '../../src/api/session';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, planRuns, type ExportOptions } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { grayPng, prepareEffectRasters } from '../../src/main/export/effectRasters';
import { keyExpression, spillMixer } from '../../src/main/export/effectsPlan';
import { SOFTWARE_HDR_ENCODER } from '../../src/main/export/hdrEncoder';
import { effectUniforms, shaderPixel } from '../../src/renderer/src/preview/effectShader';
import { readdirSync, statSync } from 'node:fs';
import { build } from 'esbuild';
import { ensureHdrExportLuts } from '../../src/main/tonemap';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

const circle = (over: Partial<ClipMask> = {}): ClipMask => ({ shape: 'ellipse', x: 0, y: 0, width: 0.5, height: 0.5, rotation: 0, feather: 0, ...over });

describe('mask math', () => {
  it('measures every shape: negative inside, zero on the edge, positive outside', () => {
    const c = circle();
    expect(maskDistance(c, 0, 0)).toBeCloseTo(-0.25, 6);
    expect(maskDistance(c, 0.25, 0)).toBeCloseTo(0, 6);
    expect(maskDistance(c, 0.5, 0)).toBeCloseTo(0.25, 6);
    // A rectangle with round corners: the corner is cut by the radius.
    const r: ClipMask = { shape: 'rectangle', x: 0, y: 0, width: 1, height: 0.5, rotation: 0, feather: 0, round: 1 };
    expect(maskDistance(r, 0.5, 0)).toBeCloseTo(0, 6);
    expect(maskDistance(r, 0, 0.25)).toBeCloseTo(0, 6);
    expect(maskDistance(r, 0.49, 0.24)).toBeGreaterThan(0);
    expect(maskDistance({ ...r, round: 0 }, 0.49, 0.24)).toBeLessThan(0);
    // A line keeps the part below it; turned a quarter, the part to its left (clockwise turn).
    const line: ClipMask = { shape: 'line', x: 0, y: 0.1, width: 1, height: 1, rotation: 0, feather: 0 };
    expect(maskDistance(line, 0, 0.3)).toBeLessThan(0);
    expect(maskDistance(line, 0, -0.3)).toBeGreaterThan(0);
    expect(maskDistance({ ...line, y: 0, rotation: 90 }, -0.2, 0)).toBeLessThan(0);
    // A mirror is a band `height` thick.
    const band: ClipMask = { shape: 'mirror', x: 0, y: 0, width: 1, height: 0.2, rotation: 0, feather: 0 };
    expect(maskDistance(band, 0.4, 0.05)).toBeCloseTo(-0.05, 6);
    expect(maskDistance(band, 0, 0.15)).toBeCloseTo(0.05, 6);
    // Heart and star: inside at the middle, outside at the box corners.
    for (const shape of ['heart', 'star'] as const) {
      const m: ClipMask = { shape, x: 0, y: 0, width: 0.6, height: 0.6, rotation: 0, feather: 0 };
      expect(maskDistance(m, 0, 0)).toBeLessThan(0);
      expect(maskDistance(m, 0.29, 0.29)).toBeGreaterThan(0);
    }
    // The heart's tip is at the bottom of its box, its lobes at the top.
    const heart: ClipMask = { shape: 'heart', x: 0, y: 0, width: 0.6, height: 0.6, rotation: 0, feather: 0 };
    expect(Math.abs(maskDistance(heart, 0, 0.3))).toBeLessThan(0.01);
    expect(maskDistance(heart, 0, 0.32)).toBeGreaterThan(0);
  });

  it('turns and moves the shape about its centre', () => {
    const r: ClipMask = { shape: 'rectangle', x: 0.2, y: -0.1, width: 0.4, height: 0.1, rotation: 90, feather: 0 };
    // Turned a quarter, the long side runs down.
    expect(maskDistance(r, 0.2, -0.1 + 0.15)).toBeLessThan(0);
    expect(maskDistance(r, 0.2 + 0.15, -0.1)).toBeGreaterThan(0);
  });

  it('feathers symmetrically around the edge, at least one pixel wide, and inverts', () => {
    expect(featherStep(0, 0.1)).toBeCloseTo(0.5, 9);
    expect(featherStep(-0.05, 0.1)).toBe(1);
    expect(featherStep(0.05, 0.1)).toBe(0);
    expect(featherStep(-0.025, 0.1) + featherStep(0.025, 0.1)).toBeCloseTo(1, 9);
    const sh = { W: 200, H: 100, S: 100, mask: circle({ feather: 0.2 }), rect: null, border: 0, aa: 0.01 };
    expect(effectPixel(sh, 0, 0).mask).toBe(1);
    expect(effectPixel(sh, 0.25, 0).mask).toBeCloseTo(0.5, 6);
    expect(effectPixel(sh, 0.4, 0).mask).toBe(0);
    const inv = { ...sh, mask: circle({ feather: 0.2, invert: true }) };
    expect(effectPixel(inv, 0, 0).mask).toBe(0);
    expect(effectPixel(inv, 0.4, 0).mask).toBe(1);
    // A hard edge still has one source pixel of smoothing.
    const hard = { ...sh, mask: circle() };
    expect(effectPixel(hard, 0.25, 0).mask).toBeCloseTo(0.5, 6);
    expect(effectPixel(hard, 0.25 - 0.005, 0).mask).toBe(1);
  });

  it('draws the border inside the mask edge, over the picture', () => {
    const sh = { W: 200, H: 100, S: 100, mask: circle(), rect: null, border: 0.05, aa: 0.01 };
    // Deep inside: footage. In the band: border. Outside: the mask hides everything.
    expect(effectPixel(sh, 0, 0)).toEqual({ mask: 1, border: 0 });
    expect(effectPixel(sh, 0.225, 0)).toEqual({ mask: 1, border: 1 });
    expect(effectPixel(sh, 0.3, 0).mask).toBe(0);
    // Without a mask the border follows the picture's (cropped) edge, with its round corners.
    const rect = { W: 200, H: 100, S: 100, mask: null, rect: { cx: 0, cy: 0, hw: 1, hh: 0.5, r: 0.2 }, border: 0.05, aa: 0.01 };
    expect(effectPixel(rect, 0.98, 0)).toEqual({ mask: 1, border: 1 });
    expect(effectPixel(rect, 0.5, 0)).toEqual({ mask: 1, border: 0 });
    expect(effectPixel(rect, 0.99, 0.49).mask).toBe(0);
  });

  it('turns border and corner sizes from project pixels into the footage at the clip own size', () => {
    const doc = oneClip(1920, 1080, 1080, 1920).doc;
    const clip: Clip = { ...doc.clips[0], frameStyle: { border: { width: 10, color: '#ffffff' }, radius: 40 } };
    const m = doc.media[0];
    // A 1920x1080 picture fits a 1080x1920 frame at 0.5625: 10 project pixels are 17.8 source pixels.
    const sh = effectShapeAt(clip, m, doc.settings, 0)!;
    expect(sh.border * sh.S).toBeCloseTo(10 / 0.5625, 6);
    expect(sh.rect!.r * sh.S).toBeCloseTo(40 / 0.5625, 6);
    // Scaled down to half, the same 10 pixels are twice as much of the footage.
    const half = effectShapeAt({ ...clip, transform: { x: 0, y: 0, scale: 0.5, rotation: 0 } }, m, doc.settings, 0)!;
    expect(half.border * half.S).toBeCloseTo(20 / 0.5625, 6);
  });
});

describe('chroma key math', () => {
  it('computes 8-bit BT.709 chroma and ffmpeg chromakey distances', () => {
    // (Each term is rounded on its own, as ffmpeg's colorchannelmixer tables do: white comes out 129.)
    expect(keyChroma(255, 255, 255)).toEqual([129, 128]);
    expect(keyChroma(0, 0, 0)).toEqual([128, 128]);
    const [u, v] = keyChroma(0, 255, 0);
    expect(u).toBe(30);
    expect(v).toBe(12);
    expect(chromaDistance(128, 128, 128, 128)).toBe(0);
    expect(chromaDistance(0, 0, 255, 255)).toBeCloseTo(1, 9);
  });

  it('keys the screen out, keeps skin and shadows of the screen go too', () => {
    const key: ChromaKey = { color: '#3cb446', strength: 0.12, softness: 0.08, spill: 0.5 };
    expect(keyAlpha(key, 0x3c, 0xb4, 0x46)).toBe(0);
    // A darker part of the same screen (a shadow): still keyed.
    expect(keyAlpha(key, 0x2a, 0x80, 0x31)).toBeLessThan(0.3);
    expect(keyAlpha(key, 200, 150, 120)).toBe(1);
    // Softness 0 is a hard step.
    expect(keyAlphaUV({ strength: 0.1, softness: 0 }, 128, 128, 100, 100)).toBe(1);
    expect(keyAlphaUV({ strength: 0.2, softness: 0 }, 128, 128, 100, 100)).toBe(0);
  });

  it('removes spill: the key channel goes no higher than the mix towards the other two', () => {
    const key: ChromaKey = { color: '#00ff00', strength: 0.1, softness: 0.1, spill: 1 };
    expect(despill(key, [100, 200, 120])).toEqual([100, 110, 120]);
    expect(despill(key, [200, 100, 120])).toEqual([200, 100, 120]);
    expect(despill({ ...key, spill: 0.5 }, [100, 200, 120])).toEqual([100, 155, 120]);
    expect(despill({ ...key, color: '#1020f0' }, [100, 100, 200])).toEqual([100, 100, 100]);
    expect(spillMixer('#00ff00', 1)).toBe('rr=1:rg=0:rb=0:gr=0.5:gg=0:gb=0.5:br=0:bg=0:bb=1');
    expect(keyExpression('#00ff00', 0.1, 0.05)).toContain('(x-30)');
  });
});

// ------------------------------------------------------------------ commands, keyframes, files

function oneClip(mw = 160, mh = 90, W = 160, H = 90, kind: 'video' | 'image' = 'video', path = '/p/media/face.mp4') {
  const ed = new Editor();
  const exec = (body: CommandBody, author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
  const m: MediaItem = { id: 'm', path, name: 'face.mp4', kind, probe: { durationSec: 20, hasVideo: true, hasAudio: false, width: mw, height: mh, fps: 30 }, proxy: null };
  exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 0, in: 0, out: 300 } });
  return { ed, exec, doc: ed.doc, video };
}

describe('effect commands', () => {
  it('set, validate, undo, reset and mark who set them', () => {
    const { ed, exec } = oneClip();
    exec({ type: 'setMask', clipId: 'c', mask: circle() }, AGENT);
    exec({ type: 'setFrameStyle', clipId: 'c', style: { border: { width: 6, color: '#d4a62a' }, shadow: { color: '#000000', opacity: 0.5, blur: 20, x: 0, y: 6 } } });
    exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#00ff00', strength: 0.1, softness: 0.1, spill: 0.5 } });
    const c = ed.doc.clips[0];
    expect(c.mask?.shape).toBe('ellipse');
    expect(c.edits?.map((e) => [e.edit, e.by.name])).toEqual([['mask', 'Claude'], ['border', 'You'], ['chromaKey', 'You']]);
    expect(ed.history.at(-3)?.summary).toBe('Added a circle mask to "face.mp4"');
    expect(ed.history.at(-2)?.summary).toBe('Added a border and a shadow to "face.mp4"');
    expect(ed.history.at(-1)?.summary).toBe('Keyed out #00ff00 on "face.mp4"');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips[0].chromaKey).toBeUndefined();
    exec({ type: 'resetClipEdit', clipId: 'c', edit: 'border' });
    expect(ed.doc.clips[0].frameStyle).toBeUndefined();
    // Checked from outside: shapes, ranges, colors.
    expect(() => validateCommand({ type: 'setMask', clipId: 'c', mask: { ...circle(), shape: 'blob' } })).toThrow(/shape must be one of/);
    expect(() => validateCommand({ type: 'setMask', clipId: 'c', mask: { ...circle(), feather: 3 } })).toThrow(/feather must be a number from 0 to 1/);
    expect(() => validateCommand({ type: 'setFrameStyle', clipId: 'c', style: { border: { width: 4, color: 'gold' } } })).toThrow(/color like/);
    expect(() => validateCommand({ type: 'setChromaKey', clipId: 'c', key: { color: '#00ff00', strength: 2, softness: 0, spill: 0 } })).toThrow(/strength/);
    expect(validateCommand({ type: 'setMask', clipId: 'c', mask: null })).toEqual({ type: 'setMask', clipId: 'c', mask: null });
  });

  it('refuses clips without a picture', () => {
    const { ed, exec } = oneClip();
    exec({ type: 'addTrack', track: { id: 'tt', name: 'Text', kind: 'text' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 't', trackId: 'tt', mediaId: null, text: 'Hi', start: 0, in: 0, out: 30 } });
    expect(() => exec({ type: 'setMask', clipId: 't', mask: circle() })).toThrow(/has no picture/);
    expect(ed.doc.clips.find((c) => c.id === 't')!.mask).toBeUndefined();
  });

  it('saves and loads with the project file, and refuses a broken one', () => {
    const { ed, exec } = oneClip();
    exec({ type: 'setMask', clipId: 'c', mask: { shape: 'star', x: 0.1, y: -0.1, width: 0.4, height: 0.4, rotation: 15, feather: 0.02, invert: true } });
    exec({ type: 'setFrameStyle', clipId: 'c', style: { radius: 24 } });
    exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#0000ff', strength: 0.2, softness: 0.05, spill: 0 } });
    exec({ type: 'setKeyframes', clipId: 'c', keyframes: { maskX: [{ at: 0, value: 0 }, { at: 60, value: 0.3 }] } });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    const back = validateProjectFile(file);
    const c = back.doc.clips[0];
    expect(c.mask).toEqual(ed.doc.clips[0].mask);
    expect(c.frameStyle).toEqual({ radius: 24 });
    expect(c.chromaKey?.color).toBe('#0000ff');
    expect(c.keyframes?.maskX).toHaveLength(2);
    file.doc.clips[0].mask.width = -1;
    expect(() => validateProjectFile(file)).toThrow(/mask.width/);
  });
});

describe('keyframed masks stick to the footage', () => {
  function keyed() {
    const t = oneClip();
    t.exec({ type: 'setMask', clipId: 'c', mask: circle() });
    // The mask slides from x 0 to 0.5 over source frames 30 to 90, and grows.
    t.exec({ type: 'setKeyframes', clipId: 'c', keyframes: { maskX: [{ at: 30, value: 0, ease: 'linear' }, { at: 90, value: 0.5 }], maskWidth: [{ at: 30, value: 0.5, ease: 'linear' }, { at: 90, value: 1 }] } });
    return t;
  }
  /** The mask on the picture of source frame `src`, whatever the clip's timing. */
  const atSource = (ed: Editor, src: number) => {
    const c = ed.doc.clips.find((x) => x.mediaId && x.in <= src && src < x.out)!;
    const f = ed.doc.clips.length && c.length ? c.start + ((src - c.in) * c.length) / (c.out - c.in) : c.start + src - c.in;
    return maskAt(c, f)!;
  };

  it('eases between keyframes, holds outside them', () => {
    const { ed } = keyed();
    const c = ed.doc.clips[0];
    expect(maskAt(c, 0)!.x).toBe(0);
    expect(maskAt(c, 60)!.x).toBeCloseTo(0.25, 9);
    expect(maskAt(c, 60)!.width).toBeCloseTo(0.75, 9);
    expect(maskAt(c, 200)!.x).toBe(0.5);
  });

  it('after a trim, a speed change, a split and a move, the same footage has the same mask', () => {
    const { ed, exec } = keyed();
    const before = [40, 60, 75].map((s) => atSource(ed, s));
    exec({ type: 'trimClip', clipId: 'c', edge: 'start', delta: 20 });
    expect([40, 60, 75].map((s) => atSource(ed, s))).toEqual(before);
    exec({ type: 'setClipSpeed', clipId: 'c', speed: 2, ripple: true });
    const sped = [40, 60, 76].map((s) => atSource(ed, s));
    expect(sped[0].x).toBeCloseTo(before[0].x, 6);
    expect(sped[1].x).toBeCloseTo(before[1].x, 6);
    exec({ type: 'splitClip', clipId: 'c', at: ed.doc.clips[0].start + 20, newClipId: 'c2' });
    expect(ed.doc.clips.find((x) => x.id === 'c2')!.mask?.shape).toBe('ellipse');
    expect(atSource(ed, 60).x).toBeCloseTo(before[1].x, 6);
    exec({ type: 'moveClip', clipId: 'c2', trackId: ed.doc.clips[0].trackId, start: 500 });
    expect(atSource(ed, 60).x).toBeCloseTo(before[1].x, 6);
  });

  it('taking the mask off takes its keyframes too (and Reset does the same)', () => {
    const { ed, exec } = keyed();
    exec({ type: 'setKeyframes', clipId: 'c', keyframes: { opacity: [{ at: 0, value: 1 }, { at: 30, value: 0.5 }] } });
    exec({ type: 'resetClipEdit', clipId: 'c', edit: 'mask' });
    const c = ed.doc.clips[0];
    expect(c.mask).toBeUndefined();
    expect(Object.keys(c.keyframes ?? {})).toEqual(['opacity']);
  });
});

// ------------------------------------------------------------------ the agent API

describe('agent API: setMask, setClipFrame, setChromaKey', () => {
  function session(ed: Editor) {
    return new ScriptSession(ed.toFile(), VIEW, AGENT, null);
  }
  function commit(ed: Editor, s: ScriptSession) {
    const c = s.finish('test')!;
    ed.apply(c.body, { author: AGENT, baseVersion: c.baseVersion, viaImport: c.viaImport });
    return c;
  }

  it('a circle face overlay with a gold border and a shadow is one undo step', async () => {
    const { ed } = oneClip();
    const s = session(ed);
    const a = (await s.call('setMask', ['c', { shape: 'circle', size: 0.8, feather: 0.01 }])) as { mask: ClipMask };
    expect(a.mask).toMatchObject({ shape: 'ellipse', width: 0.8, height: 0.8, feather: 0.01 });
    const b = (await s.call('setClipFrame', ['c', { border: { width: 10 }, shadow: {} }])) as { clipFrame: unknown };
    expect(b.clipFrame).toEqual({ border: { width: 10, color: '#d4a62a' }, shadow: { color: '#000000', opacity: 0.5, blur: 24, x: 0, y: 8 } });
    await s.call('animate', ['c', 'maskX', [[0, 0], ['1s', 0.2]]]);
    const c = commit(ed, s);
    expect(c.changes.join(' ')).toMatch(/circle mask/);
    const clip = ed.doc.clips[0];
    expect(clip.keyframes?.maskX).toHaveLength(2);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips[0].mask).toBeUndefined();
    expect(ed.doc.clips[0].frameStyle).toBeUndefined();
  });

  it('merges changes, removes with null, and refuses bad input in plain words', async () => {
    const { ed } = oneClip();
    let s = session(ed);
    await s.call('setChromaKey', ['c', { color: '#3cb446' }]);
    const k = (await s.call('setChromaKey', ['c', { strength: 0.2 }])) as { chromaKey: ChromaKey };
    expect(k.chromaKey).toEqual({ color: '#3cb446', strength: 0.2, softness: 0.08, spill: 0.5 });
    await expect(s.call('setChromaKey', ['c', { colour: '#00ff00' }])).rejects.toThrow(/unknown field "colour"/);
    await expect(s.call('setMask', ['c', { shape: 'blob' }])).rejects.toThrow(/shape must be one of/);
    await expect(s.call('animate', ['c', 'maskX', [[0, 0.2]]])).rejects.toThrow(/no mask to animate/);
    await expect(s.call('setClipFrame', ['c', { border: { width: 999 } }])).rejects.toThrow(/border.width/);
    commit(ed, s);
    s = session(ed);
    await s.call('setMask', ['c', { shape: 'rectangle', round: 0.5 }]);
    const m = (await s.call('setMask', ['c', { x: 0.1 }])) as { mask: ClipMask };
    expect(m.mask).toMatchObject({ shape: 'rectangle', x: 0.1, round: 0.5 });
    expect(m.mask.width).toBeCloseTo(defaultMask('rectangle', 160, 90).width, 9);
    // A value with keyframes is changed through its keyframes.
    await s.call('animate', ['c', 'maskX', [[0, 0], ['1s', 0.2]]]);
    await expect(s.call('setMask', ['c', { x: 0.3 }])).rejects.toThrow(/mask position has keyframes/);
    await expect(s.call('setMask', ['c', { feather: 0.1 }])).resolves.toBeTruthy();
    const off = (await s.call('setChromaKey', ['c', null])) as { chromaKey?: unknown };
    expect(off.chromaKey).toBeUndefined();
    const r = (await s.call('resetEdit', ['c', 'mask'])) as { mask?: unknown };
    expect(r.mask).toBeUndefined();
  });
});

// ------------------------------------------------------------------ the preview's shader against the core

describe("the preview's shader (its JavaScript mirror) computes the core's numbers", () => {
  /** A deterministic spread of colours: greens near the key, skin, greys. */
  const colour = (i: number): [number, number, number] => [(i * 37) % 256, (i * 91 + 40) % 256, (i * 53 + 7) % 256];

  function check(mask: ClipMask | undefined, frame: ClipFrameLike, key: ChromaKey | undefined) {
    const t = oneClip(160, 90, 160, 90);
    if (mask) t.exec({ type: 'setMask', clipId: 'c', mask });
    if (frame) t.exec({ type: 'setFrameStyle', clipId: 'c', style: frame });
    if (key) t.exec({ type: 'setChromaKey', clipId: 'c', key });
    const clip = t.ed.doc.clips[0];
    const m = t.ed.doc.media[0];
    const U = effectUniforms(clip, m, t.ed.doc.settings, 0, 160, 90, 160, 90);
    const sh = effectShapeAt(clip, m, t.ed.doc.settings, 0);
    const [ku, kv] = key ? chroma(...hexRgb(key.color)) : [0, 0];
    let worst = 0;
    for (let i = 0; i < 160 * 90; i += 7) {
      const x = i % 160;
      const y = Math.floor(i / 160);
      const rgb = colour(i);
      const got = shaderPixel(U, x, y, [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1]);
      // The core, in the composite's order: key alpha and spill on the colours as they are, times the mask; the border layer.
      const e = sh ? effectPixel(sh, (x + 0.5 - 80) / 90, (y + 0.5 - 45) / 90) : { mask: 1, border: 0 };
      let a = 1;
      let c = rgb;
      if (key) {
        const [u, v] = keyChroma(...rgb);
        a = Math.round(keyAlphaUV(key, u, v, ku, kv) * 255) / 255;
        c = despill(key, rgb);
      }
      a *= e.mask;
      const want = [(c[0] / 255) * a, (c[1] / 255) * a, (c[2] / 255) * a, a];
      const bc = frame?.border ? hexRgb(frame.border.color).map((v) => v / 255) : [0, 0, 0];
      const wantB = [bc[0] * e.border * e.mask, bc[1] * e.border * e.mask, bc[2] * e.border * e.mask, e.border * e.mask];
      for (let k = 0; k < 4; k += 1) worst = Math.max(worst, Math.abs(got.picture[k] - want[k]), Math.abs(got.border[k] - wantB[k]));
    }
    return worst;
  }
  type ClipFrameLike = { border?: { width: number; color: string }; radius?: number } | undefined;

  it('every mask shape, turned, feathered and inverted, with a border and a key', () => {
    const key: ChromaKey = { color: '#3cb446', strength: 0.15, softness: 0.1, spill: 0.6 };
    for (const shape of ['rectangle', 'ellipse', 'line', 'mirror', 'heart', 'star'] as const) {
      const mask: ClipMask = { shape, x: 0.1, y: -0.05, width: 0.9, height: 0.6, rotation: 25, feather: 0.04, round: 0.3, invert: shape === 'star' };
      expect(check(mask, { border: { width: 4, color: '#d4a62a' } }, key), shape).toBeLessThan(1e-9);
    }
  });

  it('no mask: the frame rectangle with round corners and a border; a key alone; a hard key', () => {
    expect(check(undefined, { border: { width: 6, color: '#ffffff' }, radius: 20 }, undefined)).toBeLessThan(1e-9);
    expect(check(undefined, undefined, { color: '#00ff00', strength: 0.2, softness: 0, spill: 0 })).toBeLessThan(1e-9);
  });

  it('a crop cuts whole footage pixels, as the export does', () => {
    const t = oneClip(160, 90, 160, 90);
    t.exec({ type: 'setClipFrame', clipId: 'c', crop: { left: 0.1, top: 0, right: 0, bottom: 0.2 } });
    t.exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#00ff00', strength: 0.1, softness: 0.1, spill: 0 } });
    const U = effectUniforms(t.ed.doc.clips[0], t.ed.doc.media[0], t.ed.doc.settings, 0, 160, 90, 160, 90);
    expect(shaderPixel(U, 15, 10, [1, 0, 0, 1]).picture[3]).toBe(0);
    expect(shaderPixel(U, 16, 10, [1, 0, 0, 1]).picture[3]).toBe(1);
    expect(shaderPixel(U, 50, 72, [1, 0, 0, 1]).picture[3]).toBe(0);
  });

  it('the picture layer holds no border (the look goes on it); the border layer is drawn after the look', () => {
    const t = oneClip(160, 90, 160, 90);
    t.exec({ type: 'setMask', clipId: 'c', mask: circle({ width: 0.8, height: 0.8 }) });
    t.exec({ type: 'setFrameStyle', clipId: 'c', style: { border: { width: 6, color: '#ff0000' } } });
    const U = effectUniforms(t.ed.doc.clips[0], t.ed.doc.media[0], t.ed.doc.settings, 0, 160, 90, 160, 90);
    // On the ring: the picture layer is the footage (blue), the border layer red over it.
    const ring = shaderPixel(U, Math.round(80 + 0.38 * 90), 45, [0, 0, 1, 1]);
    expect(ring.picture[0]).toBe(0);
    expect(ring.border[0]).toBeGreaterThan(0.9);
  });
});

// ------------------------------------------------------------------ export against the core's numbers

const ffmpeg = findTool('ffmpeg');
const quick = process.env.CUTROOM_QUICK_TESTS === '1';
let dir = '';
let jobs = 0;

function ff(args: string[], timeout = 120_000): Buffer {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-1500)}`);
  return r.stdout as Buffer;
}

/** A still from R'G'B' bytes (PNG, lossless). */
function still(name: string, w: number, h: number, rgb: Uint8Array): string {
  const raw = join(dir, `${name}.rgb`);
  const png = join(dir, `${name}.png`);
  writeFileSync(raw, rgb);
  ff(['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-i', raw, '-frames:v', '1', png]);
  return png;
}

async function render(doc: Doc): Promise<string> {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `out-${jobs}.mp4`);
  const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: doc.settings.fps, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
  const effects = await prepareEffectRasters(doc, workDir);
  const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, effects }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  for (const step of planRuns(plan)) {
    // 4:4:4 so colour edges are not halved (the export's own 4:2:0 is the only thing changed).
    for (const f of step.files) writeFileSync(f.path, f.content.replace('format=yuv420p,setparams', 'format=yuv444p,setparams'));
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (crf >= 0) args.splice(crf, 2, '-qp', '0');
    const pix = args.lastIndexOf('yuv420p');
    if (pix >= 0) args.splice(pix, 1, 'yuv444p');
    ff(args, 300_000);
  }
  return out;
}

/** The exported frames as R'G'B' bytes. */
function frames(file: string, w: number, h: number): Uint8Array[] {
  const raw = ff(['-v', 'error', '-i', file, '-vf', 'scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=rgb24', '-f', 'rawvideo', '-']);
  const out: Uint8Array[] = [];
  for (let o = 0; o + w * h * 3 <= raw.length; o += w * h * 3) out.push(raw.subarray(o, o + w * h * 3));
  return out;
}

/** How far two pictures are apart: mean and the 99th percentile of every channel's difference. */
function diff(a: Uint8Array, b: Uint8Array): { mean: number; p99: number; max: number } {
  const d: number[] = [];
  for (let i = 0; i < a.length; i += 1) d.push(Math.abs(a[i] - b[i]));
  if (process.env.R2_DEBUG) {
    const idx = d.map((v, i) => [v, i]).sort((p, q) => q[0] - p[0]).slice(0, 12);
    console.log(idx.map(([, i]) => `px ${Math.floor(i / 3) % 160},${Math.floor(i / 480)} ch${i % 3}: got ${a[i]} want ${b[i]}`).join('\n'));
  }
  d.sort((x, y) => x - y);
  return { mean: d.reduce((s, x) => s + x, 0) / d.length, p99: d[Math.floor(d.length * 0.99)], max: d[d.length - 1] };
}

/**
 * The preview's picture of a footage-sized clip over black, from the core's numbers in the composite's
 * order (core effectPixel): the key's alpha from the original colours and spill removal, then the look,
 * then times the mask, then the border layer (alpha border x mask) over it.
 */
function expected(src: Uint8Array, w: number, h: number, clip: Clip, m: MediaItem, settings: Doc['settings'], frame: number): Uint8Array {
  const out = new Uint8Array(w * h * 3);
  const sh = effectShapeAt(clip, m, settings, frame);
  const r = sh ? effectRasters(sh) : null;
  const key = clip.chromaKey;
  const look = lookAt(clip, frame);
  const [ku, kv] = key ? keyChroma(...hexRgb(key.color)) : [0, 0];
  const bc = clip.frameStyle?.border ? hexRgb(clip.frameStyle.border.color) : [0, 0, 0];
  for (let i = 0; i < w * h; i += 1) {
    let rgb: [number, number, number] = [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]];
    let a = 255;
    if (key) {
      const [u, v] = keyChroma(...rgb);
      a = Math.floor((a * Math.round(keyAlphaUV(key, u, v, ku, kv) * 255)) / 255);
      rgb = despill(key, rgb);
    }
    if (look) {
      const x = rgb.map((c) => c / 255);
      rgb = [0, 1, 2].map((row) => Math.max(0, Math.min(255, Math.round((look.m[row * 3] * x[0] + look.m[row * 3 + 1] * x[1] + look.m[row * 3 + 2] * x[2] + look.offset[row]) * 255)))) as [number, number, number];
    }
    if (r) a = Math.floor((a * r.mask[i]) / 255);
    const b = r?.border ? r.border[i] / 255 : 0;
    for (let ch = 0; ch < 3; ch += 1) out[i * 3 + ch] = Math.round(bc[ch] * b + rgb[ch] * (a / 255) * (1 - b));
  }
  return out;
}

/** A green screen with a warm "person": a disc with a soft gradient, and a darker screen at the bottom. */
function greenScreen(w: number, h: number): Uint8Array {
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 3;
      const inside = Math.hypot(x - w * 0.45, y - h * 0.5) < h * 0.3;
      const shade = y > h * 0.8 ? 0.7 : 1;
      const c = inside ? [190 + (x % 20), 140, 110 + (y % 30)] : [Math.round(60 * shade), Math.round(180 * shade), Math.round(70 * shade)];
      px.set(c, i);
    }
  }
  return px;
}

describe.skipIf(!ffmpeg || quick)('the export matches the preview (ffmpeg)', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-r2-masks-'));
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const W = 160;
  const H = 90;
  function stillProject(png: string, change: (exec: (b: CommandBody) => void) => void) {
    const t = oneClip(W, H, W, H, 'image', png);
    t.ed.apply({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 6 - 300 }, { author: USER, baseVersion: t.ed.version });
    change((b) => void t.ed.apply(b, { author: USER, baseVersion: t.ed.version }));
    return t.ed.doc;
  }

  it('a chroma key on synthetic green-screen footage: same pixels (within 2 levels on average)', async () => {
    const src = greenScreen(W, H);
    const png = still('green', W, H, src);
    const doc = stillProject(png, (exec) => exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#3cb446', strength: 0.12, softness: 0.08, spill: 0.6 } }));
    const got = frames(await render(doc), W, H);
    expect(got.length).toBe(6);
    const want = expected(src, W, H, doc.clips[0], doc.media[0], doc.settings, 0);
    const d = diff(got[3], want);
    // The only steps between: R'G'B' to Y'CbCr 4:4:4 and back (a level or two).
    expect(d.mean).toBeLessThan(1.5);
    expect(d.p99).toBeLessThanOrEqual(4);
    // The screen is gone (black), the person stays.
    expect(got[3][(10 * W + 5) * 3 + 1]).toBeLessThan(6);
    expect(got[3][(45 * W + 72) * 3]).toBeGreaterThan(150);
  }, 120_000);

  it('a feathered circle mask with a gold border on footage: same pixels', async () => {
    const src = new Uint8Array(W * H * 3);
    for (let i = 0; i < W * H; i += 1) src.set([40 + ((i * 7) % 160), 90, 200 - ((i * 3) % 120)], i * 3);
    const png = still('face', W, H, src);
    const doc = stillProject(png, (exec) => {
      exec({ type: 'setMask', clipId: 'c', mask: { shape: 'ellipse', x: 0.1, y: 0, width: 0.8, height: 0.8, rotation: 0, feather: 0.05 } });
      exec({ type: 'setFrameStyle', clipId: 'c', style: { border: { width: 4, color: '#d4a62a' } } });
    });
    const got = frames(await render(doc), W, H);
    const want = expected(src, W, H, doc.clips[0], doc.media[0], doc.settings, 0);
    const d = diff(got[2], want);
    expect(d.mean).toBeLessThan(1.5);
    expect(d.p99).toBeLessThanOrEqual(4);
    // The ring is gold on the right edge of the circle (x 0.1 + 0.4 shape units).
    const ring = ((45 * W) + Math.round(W / 2 + (0.1 + 0.4 - 0.02) * H)) * 3;
    expect(got[2][ring]).toBeGreaterThan(180);
    expect(got[2][ring + 2]).toBeLessThan(90);
  }, 120_000);

  it('a keyframed mask: every frame shows the mask of its own moment', async () => {
    const src = new Uint8Array(W * H * 3).fill(220);
    const png = still('white', W, H, src);
    const doc = stillProject(png, (exec) => {
      exec({ type: 'setMask', clipId: 'c', mask: { shape: 'rectangle', x: 0, y: 0, width: 0.4, height: 0.6, rotation: 0, feather: 0, round: 0.3 } });
      exec({ type: 'setKeyframes', clipId: 'c', keyframes: { maskX: [{ at: 0, value: -0.5, ease: 'linear' }, { at: 5, value: 0.5 }], maskRotation: [{ at: 0, value: 0, ease: 'linear' }, { at: 5, value: 45 }] } });
    });
    const got = frames(await render(doc), W, H);
    expect(got.length).toBe(6);
    for (const f of [0, 2, 5]) {
      const d = diff(got[f], expected(src, W, H, doc.clips[0], doc.media[0], doc.settings, f));
      expect(d.mean, `frame ${f}`).toBeLessThan(1.5);
      expect(d.p99, `frame ${f}`).toBeLessThanOrEqual(4);
    }
  }, 120_000);

  it('a drop shadow under a smaller picture: a blurred, offset copy of its alpha', async () => {
    const white = still('bg', W, H, new Uint8Array(W * H * 3).fill(255));
    const card = still('card', 40, 20, new Uint8Array(40 * 20 * 3).fill(255));
    const t = oneClip(W, H, W, H, 'image', white);
    const exec = (b: CommandBody) => t.ed.apply(b, { author: USER, baseVersion: t.ed.version });
    exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 4 - 300 });
    exec({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    exec({ type: 'addMedia', media: { id: 'k', path: card, name: 'card.png', kind: 'image', probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 40, height: 20 }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'k1', trackId: 'v2', mediaId: 'k', start: 0, in: 0, out: 4 } });
    exec({ type: 'setFrameStyle', clipId: 'k1', style: { shadow: { color: '#000000', opacity: 1, blur: 8, x: 0, y: 14 } } });
    const got = frames(await render(t.ed.doc), W, H)[1];
    // A Gaussian (standard deviation 4) of a 40x20 box, centred 14 px lower: the darkness below the card.
    const erf = (x: number) => {
      const s = Math.sign(x);
      const a = Math.abs(x);
      const k = 1 / (1 + 0.3275911 * a);
      return s * (1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-a * a));
    };
    const cover = (x: number, y: number) => {
      const sx = (lo: number, hi: number, p: number) => 0.5 * (erf((hi - p) / (4 * Math.SQRT2)) - erf((lo - p) / (4 * Math.SQRT2)));
      return sx(60, 100, x + 0.5) * sx(35 + 14, 55 + 14, y + 0.5);
    };
    let worst = 0;
    for (const [x, y] of [[80, 60], [80, 66], [80, 70], [62, 64], [100, 64], [50, 60]]) {
      const want = 255 * (1 - cover(x, y));
      worst = Math.max(worst, Math.abs(got[(y * W + x) * 3] - want));
      if (process.env.R2_DEBUG) console.log(`shadow ${x},${y}: got ${got[(y * W + x) * 3]} want ${want.toFixed(1)}`);
    }
    // gblur (4 steps) is a close, not exact, Gaussian (the CSS one is a triple box): within 4% of full scale.
    expect(worst).toBeLessThan(10);
    // The card itself stays white, the far corner untouched.
    expect(got[(45 * W + 80) * 3]).toBeGreaterThan(250);
    expect(got[(2 * W + 2) * 3]).toBeGreaterThan(250);
  }, 120_000);

  it('an HDR export takes the mask, border and shadow too (and says the key is SDR only)', async () => {
    const png = still('hdr-src', W, H, new Uint8Array(W * H * 3).fill(230));
    const doc = stillProject(png, (exec) => {
      exec({ type: 'setMask', clipId: 'c', mask: circle({ width: 0.6, height: 0.6 }) });
      exec({ type: 'setFrameStyle', clipId: 'c', style: { border: { width: 3, color: '#d4a62a' }, shadow: { color: '#000000', opacity: 0.5, blur: 6, x: 0, y: 4 } } });
      exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#00ff00', strength: 0.1, softness: 0.1, spill: 0 } });
    });
    const workDir = join(dir, 'hdr-work');
    mkdirSync(workDir, { recursive: true });
    const out = join(dir, 'hdr.mp4');
    const effects = await prepareEffectRasters(doc, workDir);
    const hdr = { encoder: SOFTWARE_HDR_ENCODER, sources: new Map(), luts: await ensureHdrExportLuts(join(workDir, 'hdr')) };
    const plan = buildExportPlan(doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'hdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, hdr, effects }, out);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    for (const step of planRuns(plan)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      ff(step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')), 300_000);
    }
    expect(plan.notes.join(' ')).toMatch(/Chroma key works in SDR exports/);
    const raw = ff(['-v', 'error', '-i', out, '-frames:v', '1', '-vf', 'format=gray', '-f', 'rawvideo', '-']);
    // Inside the circle: the bright picture. Its corner (outside): black.
    expect(raw[45 * W + 80]).toBeGreaterThan(120);
    expect(raw[2 * W + 2]).toBeLessThan(30);
  }, 120_000);

  it('video footage (trimmed, at 2x): the mask and the key land on the right frames', async () => {
    const file = join(dir, 'green.mp4');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x3cb446:s=${W}x${H}:r=30:d=3`, '-vf', "drawbox=x=60:y=25:w=40:h=40:color=0xc88c73:t=fill,format=yuv420p", '-c:v', 'libx264', '-qp', '0', file]);
    const t = oneClip(W, H, W, H, 'video', file);
    const exec = (b: CommandBody) => t.ed.apply(b, { author: USER, baseVersion: t.ed.version });
    exec({ type: 'trimClip', clipId: 'c', edge: 'start', delta: 10 });
    exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 40 - 290 });
    exec({ type: 'setClipSpeed', clipId: 'c', speed: 2, ripple: true });
    exec({ type: 'moveClip', clipId: 'c', trackId: t.video, start: 0 });
    exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#3cb446', strength: 0.1, softness: 0.05, spill: 0.5 } });
    exec({ type: 'setMask', clipId: 'c', mask: { shape: 'rectangle', x: 0, y: 0, width: 1.2, height: 0.8, rotation: 0, feather: 0.02, round: 0.4 } });
    exec({ type: 'setKeyframes', clipId: 'c', keyframes: { maskWidth: [{ at: 12, value: 1.2, ease: 'linear' }, { at: 40, value: 0.4 }] } });
    const doc = t.ed.doc;
    const got = frames(await render(doc), W, H);
    // Source frames 10 to 50 at 2x: 20 frames; the mask narrows between source frames 12 and 40.
    expect(got.length).toBe(20);
    for (const f of [0, 9, 19]) {
      const src = new Uint8Array(W * H * 3);
      // The source picture as decoded (lossless H.264, BT.709 limited): read it back the same way.
      const one = frames(file, W, H)[0];
      src.set(one);
      const d = diff(got[f], expected(src, W, H, doc.clips[0], doc.media[0], doc.settings, f));
      expect(d.mean, `frame ${f}`).toBeLessThan(2);
      expect(d.p99, `frame ${f}`).toBeLessThanOrEqual(8);
    }
  }, 120_000);

  it('the order is the key (on the colours as shot), then the look, then the mask and the border over it', async () => {
    const src = greenScreen(W, H);
    const png = still('order', W, H, src);
    const doc = stillProject(png, (exec) => {
      exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#3cb446', strength: 0.12, softness: 0.08, spill: 0.5 } });
      exec({ type: 'setClipAdjust', clipId: 'c', filter: 'warm' });
      exec({ type: 'setMask', clipId: 'c', mask: circle({ width: 0.9, height: 0.9, feather: 0.02 }) });
      exec({ type: 'setFrameStyle', clipId: 'c', style: { border: { width: 4, color: '#2050ff' } } });
    });
    // In the graph: the key's table before the look's mixer, the border after it.
    const workDir = join(dir, 'order-plan');
    mkdirSync(workDir, { recursive: true });
    const effects = await prepareEffectRasters(doc, workDir);
    const plan = buildExportPlan(doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, effects }, join(workDir, 'x.mp4'));
    const graph = planRuns(plan)[0].files[0].content;
    const key = graph.indexOf('lut2=');
    const look = graph.indexOf('format=gbrapf32le');
    const border = graph.indexOf('color=c=0x2050ff');
    expect(key).toBeGreaterThan(0);
    expect(look).toBeGreaterThan(key);
    expect(border).toBeGreaterThan(look);
    // And the pixels: the core's numbers in that order (the border's blue untouched by the warm look).
    const got = frames(await render(doc), W, H);
    const d = diff(got[2], expected(src, W, H, doc.clips[0], doc.media[0], doc.settings, 2));
    expect(d.mean).toBeLessThan(1.5);
    expect(d.p99).toBeLessThanOrEqual(4);
  }, 120_000);

  it('a keyed picture scaled down over a white background has no green halo (sized premultiplied)', async () => {
    const white = still('halo-bg', W, H, new Uint8Array(W * H * 3).fill(255));
    const src = greenScreen(W, H);
    const gs = still('halo-fg', W, H, src);
    const t = oneClip(W, H, W, H, 'image', white);
    const exec = (b: CommandBody) => t.ed.apply(b, { author: USER, baseVersion: t.ed.version });
    exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 3 - 300 });
    exec({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    exec({ type: 'addMedia', media: { id: 'g', path: gs, name: 'gs.png', kind: 'image', probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: W, height: H }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'k', trackId: 'v2', mediaId: 'g', start: 0, in: 0, out: 3 } });
    exec({ type: 'setClipFrame', clipId: 'k', transform: { x: 13, y: 7, scale: 0.55, rotation: 10 } });
    exec({ type: 'setChromaKey', clipId: 'k', key: { color: '#3cb446', strength: 0.12, softness: 0.08, spill: 0 } });
    const got = frames(await render(t.ed.doc), W, H)[1];
    // Green above the other two channels, anywhere: the screen's green would show at the person's edge.
    let worst = 0;
    for (let i = 0; i < W * H; i += 1) worst = Math.max(worst, got[i * 3 + 1] - Math.max(got[i * 3], got[i * 3 + 2]));
    expect(worst).toBeLessThan(12);
  }, 120_000);

  it('mask pictures: at most 1080 on the shorter side (scaled up in the export), a keyframed mask drawn once per change, in a worker', async () => {
    expect(rasterSize(3840, 2160)).toEqual({ w: 1920, h: 1080 });
    expect(rasterSize(160, 90)).toEqual({ w: 160, h: 90 });
    // A 4K still: the picture is 1920x1080 and the graph scales it up.
    const big = oneClip(3840, 2160, 1920, 1080, 'image', join(dir, 'none.png'));
    big.exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 3 - 300 });
    big.exec({ type: 'setMask', clipId: 'c', mask: circle() });
    const w4 = join(dir, 'big');
    mkdirSync(w4, { recursive: true });
    const sets = await prepareEffectRasters(big.ed.doc, w4);
    expect(sets.get('c')).toMatchObject({ raster: { w: 1920, h: 1080 }, footage: { w: 3840, h: 2160 } });
    const plan = buildExportPlan(big.ed.doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir: w4, effects: sets }, join(w4, 'x.mp4'));
    expect(planRuns(plan)[0].files[0].content).toContain('scale=3840:2160:flags=bilinear');
    // A mask that moves from frame 2 to 5 and holds before and after: 3 new pictures, the rest links.
    const t = oneClip(W, H, W, H, 'image', join(dir, 'none.png'));
    t.exec({ type: 'trimClip', clipId: 'c', edge: 'end', delta: 10 - 300 });
    t.exec({ type: 'setMask', clipId: 'c', mask: circle() });
    t.exec({ type: 'setKeyframes', clipId: 'c', keyframes: { maskX: [{ at: 2, value: 0, ease: 'linear' }, { at: 5, value: 0.3 }] } });
    const wk = join(dir, 'keyed');
    mkdirSync(wk, { recursive: true });
    const progress: number[] = [];
    const set = (await prepareEffectRasters(t.ed.doc, wk, { progress: (d) => progress.push(d) })).get('c')!;
    expect(set).toMatchObject({ animated: true, first: 0, count: 10 });
    expect(progress.at(-1)).toBe(10);
    const folder = join(wk, 'effects-c');
    const files = readdirSync(folder).filter((f) => f.startsWith('p')).sort();
    expect(files).toHaveLength(10);
    const inodes = new Set(files.map((f) => statSync(join(folder, f)).ino));
    expect(inodes.size).toBe(4); // frames 0-2 one picture, 3, 4, then 5-9 one picture
    // The same in a worker thread (the app's path): the same pictures.
    const out = join(dir, 'worker');
    mkdirSync(out, { recursive: true });
    const workerPath = join(out, 'effectsWorker.cjs');
    await build({ entryPoints: [join(__dirname, '..', '..', 'src', 'main', 'export', 'effectsWorker.ts')], outfile: workerPath, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    const ww = join(dir, 'keyed-worker');
    mkdirSync(ww, { recursive: true });
    const viaWorker = (await prepareEffectRasters(t.ed.doc, ww, { workerPath })).get('c')!;
    expect(viaWorker.count).toBe(10);
    for (const f of files) expect(readFileSync(join(ww, 'effects-c', f)).equals(readFileSync(join(folder, f))), f).toBe(true);
  }, 120_000);

  it('mask pictures are written once for a still mask, per frame for a keyframed one', async () => {
    const png = still('w2', W, H, new Uint8Array(W * H * 3).fill(200));
    const doc = stillProject(png, (exec) => exec({ type: 'setMask', clipId: 'c', mask: circle() }));
    const work = join(dir, 'rasters');
    mkdirSync(work, { recursive: true });
    const sets = await prepareEffectRasters(doc, work);
    expect(sets.get('c')).toMatchObject({ animated: false, first: 0, count: 6 });
    const png2 = grayPng(2, 1, new Uint8Array([0, 255]));
    expect(png2.subarray(1, 4).toString('latin1')).toBe('PNG');
  });
});
