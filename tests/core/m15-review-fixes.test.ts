import { describe, expect, it } from 'vitest';
import { Editor, PROJECT_SCHEMA, TEXT_PRESETS, emptyDoc, validateProjectFile, type CommandBody, type MediaItem } from '../../src/core';

/**
 * Commands can never produce a project that will not save or
 * reopen, and speed never drifts under repeated trims and splits.
 */

const USER = { kind: 'user' as const, name: 'You' };
const AGENT = { kind: 'agent' as const, name: 'Claude', session: 's' };

/** Small seeded random numbers, so failures repeat. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function media(id: string, kind: 'video' | 'audio' | 'image', hasAudio = kind !== 'image'): MediaItem {
  return {
    id,
    path: `/m/${id}`,
    name: id,
    kind,
    probe: { durationSec: 20, hasVideo: kind !== 'audio', hasAudio, ...(kind === 'audio' ? {} : { width: 1280, height: 720 }), fps: 30 },
    proxy: null,
  };
}

function editor() {
  const e = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('T', { defaultTracks: false }), history: [] });
  const add = (b: CommandBody) => e.apply(b, { author: USER, baseVersion: e.version });
  for (const m of [media('v', 'video'), media('a', 'audio'), media('img', 'image'), media('mute', 'video', false)]) add({ type: 'addMedia', media: m });
  for (const t of [
    { id: 'cap', name: 'Captions', kind: 'captions' },
    { id: 'txt', name: 'Text', kind: 'text' },
    { id: 'v1', name: 'Video', kind: 'video' },
    { id: 'a1', name: 'Audio', kind: 'audio' },
  ] as const)
    add({ type: 'addTrack', track: { ...t } });
  return e;
}

const tryApply = (e: Editor, b: unknown) => {
  try {
    e.apply(b as CommandBody, { author: AGENT, baseVersion: e.version });
    return true;
  } catch {
    return false;
  }
};
const reopens = (e: Editor) => validateProjectFile(JSON.parse(JSON.stringify(e.toFile())));

const FIELDS: Record<string, unknown> = {
  volume: 1.5,
  fadeIn: 5,
  fadeOut: 5,
  audioDetached: true,
  length: 60,
  speed: 0.5,
  reverse: true,
  hold: true,
  transform: { x: 10, y: 0, scale: 1, rotation: 0 },
  crop: { left: 0.1, top: 0, right: 0, bottom: 0 },
  fit: 'fill',
  opacity: 0.5,
  background: { kind: 'blur' },
  adjust: { exposure: 0.5, contrast: 1, saturation: 1, temperature: 0 },
  filter: 'warm',
  transitionIn: { kind: 'fadeBlack', length: 5 },
  transitionOut: { kind: 'fadeBlack', length: 5 },
  style: TEXT_PRESETS.Boxed,
  text: 'hi',
};
const KINDS = [
  { trackId: 'cap', mediaId: null },
  { trackId: 'txt', mediaId: null },
  { trackId: 'v1', mediaId: 'v' },
  { trackId: 'v1', mediaId: 'img' },
  { trackId: 'v1', mediaId: 'mute' },
  { trackId: 'a1', mediaId: 'a' },
  { trackId: 'a1', mediaId: 'v' },
];

describe('every command leaves a project that saves and reopens', () => {
  it('addClip with every single field, every pair and many random sets, on every kind of clip', () => {
    const names = Object.keys(FIELDS);
    const sets: string[][] = [[], ...names.map((n) => [n])];
    for (let i = 0; i < names.length; i += 1) for (let j = i + 1; j < names.length; j += 1) sets.push([names[i], names[j]]);
    const r = rng(7);
    for (let i = 0; i < 400; i += 1) sets.push(names.filter(() => r() < 0.3));
    let accepted = 0;
    for (const kind of KINDS) {
      for (const set of sets) {
        const e = editor();
        const clip: Record<string, unknown> = { id: 'x', ...kind, start: 0, in: 30, out: 60 };
        for (const f of set) clip[f] = FIELDS[f];
        if (set.includes('hold')) clip.out = 31;
        if (tryApply(e, { type: 'addClip', clip })) {
          accepted += 1;
          expect(() => reopens(e), `${kind.trackId}/${kind.mediaId}: ${set.join(', ')}`).not.toThrow();
        }
      }
    }
    expect(accepted).toBeGreaterThan(100); // plenty of valid combinations get through
  });

  it('every clip command, with random values, on every kind of clip', () => {
    const r = rng(11);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
    const commands = (id: string): unknown[] => [
      { type: 'setClipAudio', clipId: id, volume: pick([0, 0.5, 1.5, 2]), fadeIn: pick([0, 3, 50]), fadeOut: pick([0, 3, 50]) },
      { type: 'setClipAdjust', clipId: id, filter: pick(['warm', 'mono']) },
      { type: 'setClipAdjust', clipId: id, adjust: null },
      { type: 'setClipFrame', clipId: id, transform: { x: 5, y: 5, scale: pick([0.5, 2]), rotation: pick([0, 90]) }, opacity: pick([0.3, 1]), background: { kind: 'blur' } },
      { type: 'setClipTransition', clipId: id, edge: pick(['in', 'out']), kind: pick(['crossfade', 'fadeBlack', null]), length: pick([3, 10]) },
      { type: 'setTextStyle', clipId: id, style: pick([TEXT_PRESETS.Yellow, null]) },
      { type: 'setClipSpeed', clipId: id, speed: pick([0.25, 0.5, 1.5, 3, 4]), ripple: true },
      { type: 'reverseClip', clipId: id, reverse: pick([true, false]) },
      { type: 'freezeFrame', clipId: id, at: pick([0, 5, 12]), length: 10, holdClipId: `h${Math.floor(r() * 1e6)}`, restClipId: `r${Math.floor(r() * 1e6)}` },
      { type: 'detachAudio', clipId: id, newClipId: `d${Math.floor(r() * 1e6)}`, trackId: 'a1' },
      { type: 'replaceClipMedia', clipId: id, mediaId: pick(['v', 'img', 'mute', 'a']) },
      { type: 'splitClip', clipId: id, at: pick([3, 10, 17]), newClipId: `s${Math.floor(r() * 1e6)}` },
      { type: 'trimClip', clipId: id, edge: pick(['start', 'end']), delta: pick([-3, -1, 1, 2]) },
      { type: 'slipClip', clipId: id, delta: pick([-5, 5]) },
      { type: 'setClipText', clipId: id, text: 'new' },
    ];
    for (let round = 0; round < 150; round += 1) {
      const e = editor();
      const kind = pick(KINDS);
      tryApply(e, { type: 'addClip', clip: { id: 'x', ...kind, start: 0, in: 30, out: 60, ...(kind.mediaId === null ? { text: 'hi' } : {}) } });
      for (let step = 0; step < 12; step += 1) {
        const ids = e.doc.clips.map((c) => c.id);
        if (!ids.length) break;
        const cmd = pick(commands(pick(ids)));
        if (tryApply(e, cmd)) expect(() => reopens(e), JSON.stringify(cmd)).not.toThrow();
      }
    }
  });
});

describe('speed never drifts', () => {
  it('stays at the chosen speed through many random trims and splits, and the project always reopens', () => {
    const r = rng(3);
    for (const [speed, reverse] of [[0.25, false], [0.5, true], [1.5, false], [1.5, true], [3, false], [4, true]] as const) {
      const e = editor();
      tryApply(e, { type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'v', start: 100, in: 60, out: 300 } });
      expect(tryApply(e, { type: 'setClipSpeed', clipId: 'x', speed })).toBe(true);
      if (reverse) tryApply(e, { type: 'reverseClip', clipId: 'x', reverse: true });
      let n = 0;
      for (let step = 0; step < 400; step += 1) {
        const clips = e.doc.clips;
        const c = clips[Math.floor(r() * clips.length)];
        const len = c.length ?? c.out - c.in;
        if (r() < 0.15 && clips.length < 12) {
          tryApply(e, { type: 'splitClip', clipId: c.id, at: c.start + 1 + Math.floor(r() * Math.max(1, len - 1)), newClipId: `p${(n += 1)}` });
        } else {
          tryApply(e, { type: 'trimClip', clipId: c.id, edge: r() < 0.5 ? 'start' : 'end', delta: [-1, 1, -2, 2, 1, -1][Math.floor(r() * 6)] });
        }
        reopens(e);
        for (const k of e.doc.clips) {
          // Every piece keeps the speed you chose; its source range matches it to within one frame.
          expect(k.speed).toBe(speed);
          expect(Math.abs(k.out - k.in - k.length! * speed)).toBeLessThanOrEqual(1);
        }
      }
    }
  });
  it('refuses a trim that would leave the supported speed range instead of drifting', () => {
    const e = editor();
    tryApply(e, { type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'v', start: 0, in: 0, out: 30 } });
    tryApply(e, { type: 'setClipSpeed', clipId: 'x', speed: 0.25 });
    for (let i = 0; i < 200; i += 1) tryApply(e, { type: 'trimClip', clipId: 'x', edge: 'end', delta: -1 });
    const x = e.doc.clips[0];
    expect((x.out - x.in) / x.length!).toBeGreaterThanOrEqual(0.2);
    expect(x.speed).toBe(0.25);
    reopens(e);
  });
});

describe('smaller bug fixes', () => {
  it('replacing media drops the settings the new media cannot use', () => {
    const e = editor();
    tryApply(e, { type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'v', start: 0, in: 0, out: 30 } });
    tryApply(e, { type: 'setClipAudio', clipId: 'x', volume: 1.5, fadeIn: 5 });
    tryApply(e, { type: 'reverseClip', clipId: 'x', reverse: true });
    expect(tryApply(e, { type: 'replaceClipMedia', clipId: 'x', mediaId: 'img' })).toBe(true);
    const x = e.doc.clips[0];
    expect([x.volume, x.fadeIn, x.reverse]).toEqual([undefined, undefined, undefined]);
    reopens(e);
  });
  it('a clip turned a quarter turn is measured by its turned size (the fill shows beside it)', async () => {
    const { clipPlacement } = await import('../../src/core');
    const m = { kind: 'video' as const, probe: { durationSec: 1, hasVideo: true, hasAudio: false, width: 1280, height: 720 } };
    const fill = { transform: { x: 0, y: 0, scale: 1, rotation: 0 }, fit: 'fill' as const };
    expect(clipPlacement(fill, m, { width: 1280, height: 720 }).leavesGaps).toBe(false);
    expect(clipPlacement({ ...fill, transform: { ...fill.transform, rotation: 90 } }, m, { width: 1280, height: 720 }).leavesGaps).toBe(true);
    expect(clipPlacement({ ...fill, transform: { ...fill.transform, rotation: 180 } }, m, { width: 1280, height: 720 }).leavesGaps).toBe(false);
  });
  it('freezing the first frame of a clip that crossfades in is refused, and the crossfade stays put', () => {
    const e = editor();
    tryApply(e, { type: 'addClip', clip: { id: 'p', trackId: 'v1', mediaId: 'v', start: 0, in: 0, out: 60 } });
    tryApply(e, { type: 'addClip', clip: { id: 'q', trackId: 'v1', mediaId: 'v', start: 60, in: 60, out: 120 } });
    expect(tryApply(e, { type: 'setClipTransition', clipId: 'q', edge: 'in', kind: 'crossfade', length: 10 })).toBe(true);
    expect(() => e.apply({ type: 'freezeFrame', clipId: 'q', at: 60, length: 10, holdClipId: 'h', restClipId: 'r' }, { author: USER, baseVersion: e.version })).toThrow(/crossfade/);
    expect(e.doc.clips.find((c) => c.id === 'q')!.transitionIn).toEqual({ kind: 'crossfade', length: 10 });
  });
});

describe('track names follow the track codes', () => {
  it('a new video track below "Video" takes the lower number; own names are kept', () => {
    const e = new Editor();
    const run = (b: CommandBody) => e.apply(b, { author: USER, baseVersion: e.version });
    const names = () => e.doc.tracks.map((t) => t.name);
    expect(names()).toEqual(['Captions', 'Video', 'Audio']);
    // Added under the existing video track: it is now the lowest (V1), so it is "Video".
    run({ type: 'addTrack', track: { id: 'low', kind: 'video', name: 'Video 2', autoName: true }, index: 2 });
    expect(names()).toEqual(['Captions', 'Video 2', 'Video', 'Audio']);
    // History says the name it ended up with.
    expect(e.history.at(-1)!.summary).toBe('Added video track "Video"');
    run({ type: 'renameTrack', trackId: 'low', name: 'B-roll' });
    run({ type: 'addTrack', track: { id: 'top', kind: 'video', name: 'Video 3', autoName: true }, index: 1 });
    expect(names()).toEqual(['Captions', 'Video 3', 'Video 2', 'B-roll', 'Audio']);
    // Moved to the bottom: it becomes V1 "Video", and the old "Video 2" is now third from the bottom.
    run({ type: 'moveTrack', trackId: 'top', toIndex: 3 });
    expect(names()).toEqual(['Captions', 'Video 3', 'B-roll', 'Video', 'Audio']);
  });
  it('a name you type that looks like a default is never renamed', () => {
    const e = new Editor();
    const run = (b: CommandBody) => e.apply(b, { author: USER, baseVersion: e.version });
    const video = e.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'renameTrack', trackId: video, name: 'Video 2' });
    run({ type: 'addTrack', track: { id: 'low', kind: 'video', name: 'Video 3', autoName: true }, index: 2 });
    // The typed "Video 2" stays; the new Cutroom-named track below it is "Video".
    expect(e.doc.tracks.map((t) => t.name)).toEqual(['Captions', 'Video 2', 'Video', 'Audio']);
    // Tracks from other tools (no flag) keep their names too.
    run({ type: 'addTrack', track: { id: 'x', kind: 'video', name: 'Video 7' }, index: 1 });
    expect(e.doc.tracks[1].name).toBe('Video 7');
  });
});
