/**
 * Text animations, number counters, shapes, the seamless loop helper and chat names.
 *
 * The preview and the export draw an animated text clip with ONE function (textAnimRender.drawAnimatedFrame)
 * at the same whole frame: the "same path" test below draws every frame both ways on a recording
 * canvas (no window needed) and compares what was drawn, call by call.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Editor,
  REST_STATE,
  TEXT_ANIM_PRESETS,
  checkLoop,
  clipEnd,
  counterTextAt,
  counterValueAt,
  formatCounter,
  inState,
  loopState,
  planSeamlessLoop,
  textAnimAt,
  timelineDuration,
  validateCommand,
  validateProjectFile,
  type Author,
  type Clip,
  type CommandBody,
  type MediaItem,
} from '../../src/core';
import { ScriptSession, type MediaHost } from '../../src/api/session';
import { cleanChatName, suggestChatName } from '../../src/shared/chat';
import { ChatManager } from '../../src/agent/chat';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
const F = 30;

function project() {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: F, width: 1080, height: 1920 } });
  const talk: MediaItem = { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: F }, proxy: null };
  exec({ type: 'addMedia', media: talk });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'v1', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 150 } });
  exec({ type: 'addClip', clip: { id: 'v2', trackId: video, mediaId: 'talk', start: 150, in: 200, out: 350 } });
  exec({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
  exec({ type: 'addClip', clip: { id: 't1', trackId: 'tx', mediaId: null, text: 'STOP scrolling', start: 0, in: 0, out: 60 } });
  return { ed, exec, video };
}

const host: MediaHost = {
  probe: async () => ({ durationSec: 1, hasVideo: false, hasAudio: true }),
  derive: async () => {
    throw new Error('no');
  },
  importFile: async () => {
    throw new Error('no');
  },
};

function commit(ed: Editor, s: ScriptSession) {
  const c = s.finish('test')!;
  ed.apply(c.body, { author: AGENT, baseVersion: c.baseVersion, viaImport: c.viaImport });
  return c;
}

describe('text animation curves', () => {
  it('every preset starts from its own look and ends at rest', () => {
    for (const p of TEXT_ANIM_PRESETS) {
      const end = inState(p, 1);
      for (const k of Object.keys(REST_STATE) as (keyof typeof REST_STATE)[]) expect(end[k], `${p}.${k} at rest`).toBeCloseTo(REST_STATE[k], 9);
      // The first frame is never the picture at rest (something appears).
      expect(JSON.stringify(inState(p, 0)), p).not.toBe(JSON.stringify(REST_STATE));
    }
    expect(inState('fade', 0).opacity).toBe(0);
    expect(inState('fade', 0.5).opacity).toBe(0.5);
    expect(inState('slam', 0).scale).toBeCloseTo(2.4, 9);
    // Slam lands a little under its size, then settles.
    expect(inState('slam', 0.8).scale).toBeCloseTo(0.94, 9);
    expect(inState('pop', 0.7).scale).toBeCloseTo(1.12, 9);
    expect(inState('typewriter', 0.25).reveal).toBe(0.25);
    expect(inState('wipe', 0.4).wipe).toBe(0.4);
    expect(inState('slideUp', 0).dy).toBeCloseTo(0.6, 9);
    expect(inState('slideLeft', 0).dx).toBeCloseTo(0.3, 9);
    expect(inState('blurIn', 0).blur).toBeCloseTo(0.25, 9);
    expect(inState('zoom', 0).scale).toBeCloseTo(0.2, 9);
  });

  it('loops come back to where they started after one period', () => {
    for (const p of TEXT_ANIM_PRESETS) {
      const a = loopState(p, 0);
      const b = loopState(p, 1);
      for (const k of Object.keys(REST_STATE) as (keyof typeof REST_STATE)[]) expect(b[k], `${p}.${k}`).toBeCloseTo(a[k], 9);
    }
    expect(loopState('pop', 0.25).scale).toBeCloseTo(1.06, 9);
    expect(loopState('fade', 0.5).opacity).toBeCloseTo(0.1, 9);
  });

  it('In runs over the first frames, Out over the last, Loop in between (per whole frame)', () => {
    const clip = { start: 100, in: 0, out: 60, textAnim: { in: { preset: 'fade' as const, length: 10, ease: 'linear' as const }, out: { preset: 'fade' as const, length: 10, ease: 'linear' as const }, loop: { preset: 'pop' as const, length: 20, ease: 'linear' as const } } };
    expect(textAnimAt(clip, 100).opacity).toBe(0);
    expect(textAnimAt(clip, 105).opacity).toBe(0.5);
    expect(textAnimAt(clip, 105.9).opacity).toBe(0.5);
    // The loop starts at the end of the In part, at its phase 0.
    expect(textAnimAt(clip, 110)).toEqual(loopState('pop', 0));
    expect(textAnimAt(clip, 115).scale).toBeCloseTo(loopState('pop', 0.25).scale, 9);
    // The last frame is gone (progress 0), the frame Out starts at is at rest.
    expect(textAnimAt(clip, 159).opacity).toBe(0);
    expect(textAnimAt(clip, 150).opacity).toBe(0.9);
    expect(textAnimAt(clip, 149).opacity).toBe(1);
    // Outside the clip: at rest.
    expect(textAnimAt(clip, 99)).toEqual(REST_STATE);
    expect(textAnimAt(clip, 160)).toEqual(REST_STATE);
    // In and Out longer than the clip are shortened in proportion.
    const short = { ...clip, out: 10, textAnim: { in: { preset: 'fade' as const, length: 10, ease: 'linear' as const }, out: { preset: 'fade' as const, length: 10, ease: 'linear' as const } } };
    expect(textAnimAt(short, 104).opacity).toBeCloseTo(0.8, 9);
    expect(textAnimAt(short, 109).opacity).toBe(0);
  });
});

describe('counters', () => {
  it('formats numbers with separators and decimals', () => {
    expect(formatCounter(10000, {})).toBe('10,000');
    expect(formatCounter(1234567.891, { decimals: 2 })).toBe('1,234,567.89');
    expect(formatCounter(10000, { separator: false })).toBe('10000');
    expect(formatCounter(999.6, {})).toBe('1,000');
    expect(formatCounter(-0.2, {})).toBe('0');
    expect(formatCounter(-1500, {})).toBe('-1,500');
    expect(formatCounter(0.5, { decimals: 1 })).toBe('0.5');
  });

  it('counts from the first frame to the last counting frame, and puts the number in its label', () => {
    const c = { start: 30, in: 0, out: 31, text: '{n} views', counter: { from: 0, to: 10000, ease: 'linear' as const } };
    expect(counterValueAt(c, 30)).toBe(0);
    expect(counterValueAt(c, 45)).toBe(5000);
    expect(counterValueAt(c, 60)).toBe(10000);
    expect(counterTextAt(c, 30)).toBe('0 views');
    expect(counterTextAt(c, 60)).toBe('10,000 views');
    // Counting over 11 frames, then holding.
    const fast = { ...c, counter: { ...c.counter, length: 11 } };
    expect(counterValueAt(fast, 40)).toBe(10000);
    expect(counterTextAt(fast, 59)).toBe('10,000 views');
    // Without {n} the number comes first; the default ease ends slowly.
    expect(counterTextAt({ ...c, text: 'subscribers', counter: { from: 0, to: 100 } }, 60)).toBe('100 subscribers');
    expect(counterValueAt({ ...c, counter: { from: 0, to: 100 } }, 45)).toBeGreaterThan(50);
  });
});

describe('commands, checks and the project file', () => {
  it('sets animations, counters and shapes as one undo step each, with History lines', () => {
    const { ed, exec } = project();
    exec({ type: 'setTextAnimation', clipId: 't1', animation: { in: { preset: 'slam', length: 12 }, loop: { preset: 'shake', length: 30 } } });
    expect(ed.doc.clips.find((c) => c.id === 't1')!.textAnim).toEqual({ in: { preset: 'slam', length: 12 }, loop: { preset: 'shake', length: 30 } });
    expect(ed.history[ed.history.length - 1].summary).toMatch(/Animated .* \(Slam in, Shake loop\)/);
    exec({ type: 'setCounter', clipId: 't1', counter: { from: 0, to: 10000 } });
    exec({ type: 'addClip', clip: { id: 's1', trackId: 'tx', mediaId: null, text: 'Arrow', start: 100, in: 0, out: 30 } });
    exec({ type: 'setShape', clipId: 's1', shape: { kind: 'arrow', width: 400, height: 80, color: '#ffffff', stroke: 18 } });
    // A saved project with all of them opens again as it was.
    const file = validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));
    const t1 = file.doc.clips.find((c) => c.id === 't1')!;
    expect(t1.textAnim?.in?.preset).toBe('slam');
    expect(t1.counter).toEqual({ from: 0, to: 10000 });
    expect(file.doc.clips.find((c) => c.id === 's1')!.shape?.kind).toBe('arrow');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 's1')!.shape).toBeUndefined();
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 't1')!.counter).toBeUndefined();
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 't1')!.textAnim).toBeUndefined();
  });

  it('refuses what does not fit, in plain words', () => {
    const { ed, exec } = project();
    expect(() => exec({ type: 'setTextAnimation', clipId: 'v1', animation: { in: { preset: 'fade', length: 5 } } })).toThrow(/only text, captions and shapes/);
    expect(() => validateCommand({ type: 'setTextAnimation', clipId: 't1', animation: { in: { preset: 'spin', length: 5 } } })).toThrow(/preset must be one of/);
    expect(() => validateCommand({ type: 'setTextAnimation', clipId: 't1', animation: { in: { preset: 'fade', length: 0 } } })).toThrow(/whole number of frames/);
    expect(() => validateCommand({ type: 'setCounter', clipId: 't1', counter: { from: 0, to: 'lots' } })).toThrow(/to must be a number/);
    expect(() => validateCommand({ type: 'setShape', clipId: 't1', shape: { kind: 'star', width: 1, height: 1, color: '#fff', stroke: 1 } })).toThrow(/kind must be one of/);
    expect(() => validateCommand({ type: 'setClipTransition', clipId: 'v2', edge: 'in', kind: 'fadeBlack', effect: 'whip' })).toThrow(/not a crossfade/);
    expect(() => validateCommand({ type: 'setClipTransition', clipId: 'v2', edge: 'in', kind: 'crossfade', effect: 'spin' })).toThrow(/effect must be one of/);
    // A shape goes on a Text track only.
    exec({ type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: 'cap', mediaId: null, text: 'hi', start: 0, in: 0, out: 30 } });
    expect(() => exec({ type: 'setShape', clipId: 'c1', shape: { kind: 'circle', width: 10, height: 10, color: '#ffffff', stroke: 2 } })).toThrow(/Shapes go on Text tracks/);
    expect(ed.doc.clips.find((c) => c.id === 'c1')!.shape).toBeUndefined();
    // Shape sizes: a line at most half the shape (400 px at most), the shape at most twice the frame.
    expect(() => validateCommand({ type: 'setShape', clipId: 't1', shape: { kind: 'circle', width: 100, height: 100, color: '#ffffff', stroke: 60 } })).toThrow(/stroke must be at most 50/);
    expect(() => validateCommand({ type: 'setShape', clipId: 't1', shape: { kind: 'line', width: 4000, height: 10, color: '#ffffff', stroke: 500 } })).toThrow(/at most 400/);
    expect(() => exec({ type: 'setShape', clipId: 't1', shape: { kind: 'rectangle', width: 4000, height: 100, color: '#ffffff', stroke: 10 } })).toThrow(/at most 3840 pixels/);
  });

  it('a project file with a bad animation is refused', () => {
    const { ed } = project();
    const raw = JSON.parse(JSON.stringify(ed.toFile()));
    raw.doc.clips.find((c: Clip) => c.id === 't1').textAnim = { in: { preset: 'fade', length: 5, speed: 2 } };
    expect(() => validateProjectFile(raw)).toThrow(/unknown field "speed"/);
  });
});

describe('agents: setTextAnimation, addShape, addCounter, makeSeamlessLoop', () => {
  it('animates a title with preset names and times, one undo step', async () => {
    const { ed } = project();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, host);
    const info = (await s.call('setTextAnimation', ['t1', { in: 'slam', out: { preset: 'fade', length: '0.2s' }, loop: { preset: 'pop', length: '1s', ease: 'inOut' } }])) as { textAnim: unknown };
    expect(info.textAnim).toEqual({ in: { preset: 'slam', length: 15 }, out: { preset: 'fade', length: 6 }, loop: { preset: 'pop', length: 30, ease: 'inOut' } });
    await expect(s.call('setTextAnimation', ['t1', { in: 'spin' }])).rejects.toThrow(/must be one of/);
    commit(ed, s);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 't1')!.textAnim).toBeUndefined();
  });

  it('adds a shape and a counter as title clips', async () => {
    const { ed } = project();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, host);
    const shape = (await s.call('addShape', [{ shape: 'circle', start: '2s', length: '1s', color: '#00ff00', animation: { in: 'wipe' } }])) as { shape: { kind: string; color: string; width: number }; kind: string; textAnim: unknown; start: number };
    expect(shape).toMatchObject({ start: 60, shape: { kind: 'circle', color: '#00ff00' }, textAnim: { in: { preset: 'wipe', length: 15 } } });
    // Default sizes follow the frame height (1920 here).
    expect(shape.shape.width).toBe(Math.round(320 * (1920 / 1080)));
    const counter = (await s.call('addCounter', [{ from: 0, to: 10000, start: '3s', length: '2s', label: '{n} views', countFor: '1s' }])) as { text: string; counter: unknown };
    expect(counter).toMatchObject({ text: '{n} views', counter: { from: 0, to: 10000, length: 30 } });
    await expect(s.call('addShape', [{ shape: 'star', start: 0 }])).rejects.toThrow(/shape must be one of/);
    const c = commit(ed, s);
    expect(c.changes.join(' ')).toMatch(/Made .* count from 0 to 10000/);
  });

  it('setTransition takes the effects, with a direction or a colour', async () => {
    const { ed } = project();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, host);
    const v = (await s.call('setTransition', ['v2', 'in', 'whip', '0.3s', { direction: 'right' }])) as { transitionIn: unknown };
    expect(v.transitionIn).toEqual({ kind: 'crossfade', length: 9, effect: 'whip', direction: 'right' });
    const d = (await s.call('setTransition', ['v2', 'in', 'dip', '0.5s', { color: '#ff0000' }])) as { transitionIn: unknown };
    expect(d.transitionIn).toEqual({ kind: 'crossfade', length: 15, effect: 'dip', color: '#ff0000' });
    // A plain crossfade takes the look off.
    const x = (await s.call('setTransition', ['v2', 'in', 'crossfade'])) as { transitionIn: unknown };
    expect(x.transitionIn).toEqual({ kind: 'crossfade', length: 15 });
    await expect(s.call('setTransition', ['v2', 'out', 'whip'])).rejects.toThrow(/edge "in"/);
    await expect(s.call('setTransition', ['v2', 'in', 'crossfade', '0.3s', { direction: 'up' }])).rejects.toThrow(/go with an effect/);
    const c = commit(ed, s);
    expect(c.changes.join(' ')).toMatch(/Added a whip transition/);
  });

  it('makeSeamlessLoop blends the end into the start and says the frames run on', async () => {
    const { ed } = project();
    const before = timelineDuration(ed.doc);
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, host);
    const r = (await s.call('makeSeamlessLoop', [{ length: '0.5s' }])) as { blend: number; continuous: boolean; first: { sourceFrame: number }; last: { sourceFrame: number } };
    expect(r.blend).toBe(15);
    expect(r.continuous).toBe(true);
    expect(r.first.sourceFrame).toBe(15);
    expect(r.last.sourceFrame).toBe(14);
    commit(ed, s);
    expect(timelineDuration(ed.doc)).toBe(before - 15);
    // The title that started at 0 lost its first half second; the copy fades in over the last half second.
    expect(ed.doc.clips.find((c) => c.id === 't1')).toMatchObject({ start: 0 });
    const copy = ed.doc.clips.find((c) => c.trackId !== ed.doc.clips.find((x) => x.id === 'v1')!.trackId && c.mediaId === 'talk')!;
    expect(copy).toMatchObject({ in: 0, out: 15, fadeIn: 15, start: before - 30 });
    expect(clipEnd(copy)).toBe(timelineDuration(ed.doc));
    // One undo step.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timelineDuration(ed.doc)).toBe(before);
  });
});

describe('seamless loop (core)', () => {
  const ids = () => {
    let n = 0;
    return (k: 'track' | 'clip') => `${k === 'track' ? 'lt' : 'lc'}${(n += 1)}`;
  };

  it('cuts the start, copies it over the end, and checks the first and last frames', () => {
    const { ed, exec } = project();
    const plan = planSeamlessLoop(ed.doc, 10, ids());
    exec({ type: 'batch', label: 'Made a seamless loop', commands: plan.commands });
    const check = checkLoop(ed.doc);
    expect(check).toMatchObject({ continuous: true, first: { clipId: 'v1', sourceFrame: 10 }, last: { clipId: plan.copyId, sourceFrame: 9 } });
    // The copy's opacity rises from 0 on its first frame to 1 on its last; its sound fades in.
    const copy = ed.doc.clips.find((c) => c.id === plan.copyId)!;
    expect(copy.keyframes?.opacity?.map((k) => k.value)).toEqual([0, 1]);
    expect(copy).toMatchObject({ fadeIn: 10, start: 280 });
    expect(copy.muted).toBeUndefined();
    // The sound that ends with the picture fades out under it.
    expect(ed.doc.clips.find((c) => c.id === 'v2')!.fadeOut).toBe(10);
    expect(() => planSeamlessLoop(ed.doc, 1, ids())).toThrow(/at least 2 frames/);
    expect(() => planSeamlessLoop(ed.doc, 200, ids())).toThrow(/too short/);
  });

  it('takes separate audio and captions with their clips, and copies the opening sound over the end', () => {
    const { ed, exec, video } = project();
    // v1's sound on its own track (linked), a caption spoken in v1 at 2-6 (deleted with the cut) and one at 20-40.
    exec({ type: 'addTrack', track: { id: 'au', name: 'Audio', kind: 'audio' } });
    exec({ type: 'detachAudio', clipId: 'v1', newClipId: 'snd', trackId: 'au' });
    exec({ type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 'c0', trackId: 'cap', mediaId: null, text: 'hi', start: 2, in: 0, out: 4, words: [[0, 4]], caption: { clip: 'v1', from: 2, to: 6, words: [[2, 6]] } } });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: 'cap', mediaId: null, text: 'there', start: 20, in: 0, out: 20, words: [[0, 20]], caption: { clip: 'v1', from: 20, to: 40, words: [[20, 40]] } } });
    const plan = planSeamlessLoop(ed.doc, 10, ids());
    exec({ type: 'batch', label: 'Made a seamless loop', commands: plan.commands });
    const at = (id: string) => ed.doc.clips.find((c) => c.id === id);
    // The separate audio stays with its picture: trimmed and moved alike.
    expect(at('snd')).toMatchObject({ start: 0, in: 10 });
    expect(clipEnd(at('snd')!)).toBe(clipEnd(at('v1')!));
    // The caption in the cut-away part went; the later one moved with its footage.
    expect(at('c0')).toBeUndefined();
    expect(at('c1')).toMatchObject({ start: 10 });
    expect(ed.doc.clips.every((c) => c.start >= 0)).toBe(true);
    // The opening sound's first frames are copied over the end on a track of their own, fading in;
    // the picture's copy is silent (its sound was separated).
    const soundCopy = ed.doc.clips.find((c) => c.trackId !== 'au' && ed.doc.tracks.find((t) => t.id === c.trackId)?.kind === 'audio')!;
    expect(soundCopy).toMatchObject({ mediaId: 'talk', in: 0, out: 10, start: 280, fadeIn: 10 });
    expect(at(plan.copyId)!.muted).toBe(true);
    expect(video).toBeTruthy();
  });

  it('copies the opening clip\'s keyframes, edits on parts and opacity, the ramp multiplied in', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipFrame', clipId: 'v1', opacity: 0.5 });
    exec({ type: 'setKeyframes', clipId: 'v1', keyframes: { scale: [{ at: 0, value: 1 }, { at: 100, value: 1.2 }] } });
    exec({ type: 'setRangeEdit', id: 'r1', edit: 'look', value: { adjust: { exposure: 0.4, contrast: 1, saturation: 1, temperature: 0 } }, parts: [{ clipId: 'v1', start: 0, end: 30 }] });
    let plan = planSeamlessLoop(ed.doc, 10, ids());
    exec({ type: 'batch', label: 'Loop', commands: plan.commands });
    const copy = ed.doc.clips.find((c) => c.id === plan.copyId)!;
    expect(copy.keyframes?.scale).toEqual(ed.doc.clips.find((c) => c.id === 'v1')!.keyframes?.scale);
    expect(copy.keyframes?.opacity?.map((k) => k.value)).toEqual([0, 0.5]);
    expect(copy.rangeEdits?.map((r) => r.id)).toEqual(['r1']);
    ed.undo({ author: USER, baseVersion: ed.version });
    // Keyframed opacity: one keyframe a frame, the clip's own value times the ramp.
    exec({ type: 'setKeyframes', clipId: 'v1', keyframes: { opacity: [{ at: 0, value: 1, ease: 'linear' }, { at: 9, value: 0.1 }] } });
    plan = planSeamlessLoop(ed.doc, 10, ids());
    exec({ type: 'batch', label: 'Loop', commands: plan.commands });
    const keyed = ed.doc.clips.find((c) => c.id === plan.copyId)!.keyframes!.opacity!;
    expect(keyed).toHaveLength(10);
    expect(keyed[9].value).toBeCloseTo(0.1, 6);
    expect(keyed[5].value).toBeCloseTo((1 - 0.9 * (5 / 9)) * (5 / 9), 3);
  });

  it('refuses an opening clip at another speed', () => {
    const { ed, exec } = project();
    exec({ type: 'setClipSpeed', clipId: 'v1', speed: 2, ripple: true });
    expect(() => planSeamlessLoop(ed.doc, 10, ids())).toThrow(/another speed/);
  });
});

describe('chat names', () => {
  it('suggests a short name from the first message, with no model call', () => {
    expect(suggestChatName('Please do my open comments: make each change I asked for, then resolve each comment.')).toBe('Do my open comments');
    expect(suggestChatName('hey, can you add a title that says "Day 1" for the first 2 seconds')).toBe('Add a title that says "Day');
    expect(suggestChatName('> Fix the color here\n\nmake it warmer')).toBe('Make it warmer');
    expect(suggestChatName('   ')).toBe('Untitled chat');
    expect(suggestChatName('x'.repeat(200)).length).toBeLessThanOrEqual(60);
    expect(cleanChatName('  Launch\nvideo ‮ cut  ')).toBe('Launch video cut');
    expect(cleanChatName('   ')).toBeNull();
    expect(cleanChatName(42)).toBeNull();
  });

  describe('rename', () => {
    let dir = '';
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'cutroom-r2-chat-'));
    });
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('is saved with the chat sessions, in place', async () => {
      const { writeFileSync } = await import('node:fs');
      const sessions = [
        { id: 'abc', cwd: join(dir, 'chat', 'a'), title: 'First chat', updatedAt: '2026-12-01T10:00:00.000Z' },
        { id: 'def', cwd: join(dir, 'chat', 'b'), title: 'Second chat', updatedAt: '2026-12-02T10:00:00.000Z' },
      ];
      writeFileSync(join(dir, 'chat-sessions.json'), JSON.stringify(sessions));
      const chat = new ChatManager({ dataDir: dir, settings: () => ({ model: 'claude-opus-5-5' }), snapshot: async () => { throw new Error('no'); }, emit: () => undefined, loadSdk: async () => { throw new Error('no'); }, toolEnv: () => { throw new Error('no'); } });
      expect(await chat.rename('def', '  Hook ideas  ')).toBe(true);
      expect(await chat.rename('nope', 'X')).toBe(false);
      expect(await chat.rename('abc', '   ')).toBe(false);
      const saved = JSON.parse(readFileSync(join(dir, 'chat-sessions.json'), 'utf8'));
      // The list keeps its order; only the name changed.
      expect(saved.map((x: { id: string; title: string }) => `${x.id}:${x.title}`)).toEqual(['abc:First chat', 'def:Hook ideas']);
      expect((await chat.sessions()).find((x) => x.id === 'def')!.title).toBe('Hook ideas');
    });
  });
});

// ---------------------------------------------------------------- same path: preview and export draw the same

/** A canvas that records what is drawn on it (no window): each call and setting, numbers rounded. */
class FakeCanvas {
  ops: string[] = [];
  private w = 300;
  private h = 150;
  private ctx: Record<string, unknown> | null = null;
  get width() {
    return this.w;
  }
  set width(v: number) {
    this.w = v;
    this.ops = [];
  }
  get height() {
    return this.h;
  }
  set height(v: number) {
    this.h = v;
    this.ops = [];
  }
  getContext() {
    if (this.ctx) return this.ctx;
    const state: Record<string, unknown> = { font: '10px x' };
    const fmt = (v: unknown): string => (typeof v === 'number' ? String(Math.round(v * 1e4) / 1e4) : v instanceof FakeCanvas ? `img[${v.ops.join(';')}]` : JSON.stringify(v));
    this.ctx = new Proxy(state, {
      get: (t, prop) => {
        if (prop === 'measureText') return (text: string) => ({ width: text.length * Number(/(\d+)px/.exec(String(t.font))?.[1] ?? 10) * 0.55 });
        if (prop === 'canvas') return this;
        if (prop in t) return t[prop as string];
        return (...args: unknown[]) => {
          if (prop === 'clearRect') this.ops = [];
          this.ops.push(`${String(prop)}(${args.map(fmt).join(',')})`);
        };
      },
      set: (t, prop, v) => {
        t[prop as string] = v;
        this.ops.push(`${String(prop)}=${fmt(v)}`);
        return true;
      },
    });
    return this.ctx;
  }
}

describe('text animations: the preview draws the export\'s picture on every frame', () => {
  beforeAll(() => {
    (globalThis as { document?: unknown }).document = { createElement: () => new FakeCanvas(), fonts: { check: () => true, load: async () => [] } };
  });
  afterAll(() => {
    delete (globalThis as { document?: unknown }).document;
  });

  // Pictures that change (typed letters, a count, a wipe, a blur): one sprite cell per distinct picture.
  const cases: [string, Partial<Clip>][] = [
    ['a typewriter', { text: 'Typed one letter at a time', textAnim: { in: { preset: 'typewriter', length: 25, ease: 'linear' } } }],
    ['a counter that slides up', { text: '{n} views', counter: { from: 0, to: 10000, length: 30 }, textAnim: { in: { preset: 'slideUp', length: 10 } } }],
    ['a shape drawn on with a wipe, blurring out', { text: 'Arrow', shape: { kind: 'arrow', width: 400, height: 80, color: '#ffffff', stroke: 18 }, textAnim: { in: { preset: 'wipe', length: 10 }, out: { preset: 'blurIn', length: 8 } } }],
  ];
  for (const [name, extra] of cases) {
    it(name, async () => {
      const { animPlan, drawAnimatedFrame, drawAnimatedStates } = await import('../../src/renderer/src/preview/textAnimRender');
      const clip = { id: 'x', trackId: 'tx', mediaId: null, start: 40, in: 0, out: 70, editedBy: USER, ...extra } as Clip;
      const W = 1080;
      const H = 1920;
      const out = drawAnimatedStates(clip, 'text', W, H, F);
      expect(out.sprite, 'a changing picture exports as a sprite').toBeDefined();
      const plan = animPlan(clip, 'text', W, H, F);
      expect(plan.stride).toBe(1);
      expect([out.width, out.height]).toEqual([plan.cellW, plan.cellH]);
      // The cell reaches round the box at rest by the same whole amount on each side.
      expect((plan.cellW - plan.restW) % 2).toBe(0);
      expect((plan.cellH - plan.restH) % 2).toBe(0);
      const draw = (f: number) => {
        const canvas = new FakeCanvas();
        drawAnimatedFrame(clip, 'text', W, H, F, f, plan, canvas as unknown as HTMLCanvasElement, new FakeCanvas() as unknown as HTMLCanvasElement);
        return canvas.ops.join('\n');
      };
      let differs = 0;
      for (let k = 0; k < 70; k += 1) {
        // The preview draws frame start + k; the export shows the cell its table names for clip frame k.
        const cell = out.sprite!.states[k];
        expect(draw(40 + k), `frame ${k}`).toBe(draw(out.cellFrames![cell]));
        if (k > 0 && out.sprite!.states[k] !== out.sprite!.states[k - 1]) differs += 1;
      }
      // It really changes, and frames that look the same share a cell.
      expect(differs).toBeGreaterThan(5);
      expect(out.sprite!.cells).toBeLessThan(70);
    });
  }

  it('a Slam, Pop, Bounce or Shake title is ONE picture: its motion is placed per frame, never baked', async () => {
    const { animPlan, drawAnimatedStates } = await import('../../src/renderer/src/preview/textAnimRender');
    for (const preset of ['slam', 'pop', 'bounce', 'shake', 'zoom', 'fade', 'slideLeft'] as const) {
      const clip = { id: `m${preset}`, trackId: 'tx', mediaId: null, start: 0, in: 0, out: 180, editedBy: USER, text: 'STOP scrolling now', textAnim: { in: { preset, length: 15 }, out: { preset: 'fade', length: 15 }, loop: { preset: 'shake', length: 21 } } } as Clip;
      const plan = animPlan(clip, 'text', 1080, 1920, 60);
      expect(plan.stride, preset).toBe(1);
      expect(plan.still, preset).toBeUndefined();
      const out = drawAnimatedStates(clip, 'text', 1080, 1920, 60);
      expect(out.sprite, preset).toBeUndefined();
      expect([out.restWidth, out.restHeight]).toEqual([plan.restW, plan.restH]);
    }
  });

  it('a 6 s Slam In, Fade Out, Shake Loop title at every frame rate and loop length never drops to a still', async () => {
    const { animPlan, drawAnimatedStates } = await import('../../src/renderer/src/preview/textAnimRender');
    for (const fps of [24, 25, 30, 50, 60]) {
      for (const loopSec of [0.5, 0.7, 1, 1.3]) {
        const d = (x: number) => Math.max(1, Math.round(fps * x));
        const clip = { id: `g${fps}-${loopSec}`, trackId: 'tx', mediaId: null, start: 0, in: 0, out: fps * 6, editedBy: USER, text: 'STOP scrolling now', textAnim: { in: { preset: 'slam', length: d(0.5) }, out: { preset: 'fade', length: d(0.5) }, loop: { preset: 'shake', length: d(loopSec) } } } as Clip;
        const plan = animPlan(clip, 'text', 1080, 1920, fps);
        expect(plan, `${fps} fps, ${loopSec} s`).toMatchObject({ stride: 1 });
        expect(plan.still).toBeUndefined();
        expect(drawAnimatedStates(clip, 'text', 1080, 1920, fps).canvas.width).toBeGreaterThan(0);
      }
    }
  });

  it('a long counter at 60 fps holds pictures (the same stride both ways), and its fallback is never a blank frame', async () => {
    const { animPlan, drawAnimatedFrame, drawAnimatedStates, shownFrame, spriteGrid } = await import('../../src/renderer/src/preview/textAnimRender');
    const clip = { id: 'cn', trackId: 'tx', mediaId: null, start: 0, in: 0, out: 600, editedBy: USER, text: '{n} views and counting', counter: { from: 0, to: 9_876_543, ease: 'linear' } } as Clip;
    const plan = animPlan(clip, 'text', 1080, 1920, 60);
    expect(plan.stride).toBeGreaterThan(1);
    expect(plan.still).toBeUndefined();
    const out = drawAnimatedStates(clip, 'text', 1080, 1920, 60);
    expect(spriteGrid(out.sprite!.cells, plan.cellW, plan.cellH)).not.toBeNull();
    const draw = (f: number) => {
      const canvas = new FakeCanvas();
      drawAnimatedFrame(clip, 'text', 1080, 1920, 60, f, plan, canvas as unknown as HTMLCanvasElement, new FakeCanvas() as unknown as HTMLCanvasElement);
      return canvas.ops.join('\n');
    };
    for (const k of [0, 1, 7, 300, 599]) expect(draw(k), `frame ${k}`).toBe(draw(out.cellFrames![out.sprite!.states[k]]));
    expect(shownFrame(clip, 7, plan)).toBe(7 - (7 % plan.stride));
    // A plan that cannot hold the pictures at all draws the clip at rest (its final count), with something drawn.
    expect(draw(0)).toMatch(/drawImage/);
    const fallback = new FakeCanvas();
    drawAnimatedFrame(clip, 'text', 1080, 1920, 60, 0, { ...plan, still: true }, fallback as unknown as HTMLCanvasElement, new FakeCanvas() as unknown as HTMLCanvasElement);
    expect(fallback.ops.join('\n')).toMatch(/fillText\("9,876,543"/);
  });
});
