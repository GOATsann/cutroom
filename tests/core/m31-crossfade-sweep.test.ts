import { describe, expect, it } from 'vitest';
import { CommandError, Editor, applyCommand, clipLength, clipSpeed, planCrossfade, type Author, type Clip, type Doc, type MediaItem } from '../../src/core';

/**
 * Crossfades at every speed: the plan must use the same trim the edit makes, so
 * a crossfade is never refused when at least one frame fits, never takes more than half of either
 * clip, and never shows footage the clip does not have.
 */

const USER: Author = { kind: 'user', name: 'You' };
const media: MediaItem = { id: 'm', path: '/m.mp4', name: 'm.mp4', kind: 'video', probe: { durationSec: 600, hasVideo: true, hasAudio: false, width: 640, height: 360, fps: 30 }, proxy: null };
const ctx = { commandId: 'x', author: USER, timestamp: '' };

/** A tiny repeatable random source (so a failure can be replayed). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function project(aLen: number, bIn: number, bOut: number, speed: number) {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addMedia', media });
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: aLen } });
  run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: aLen, in: bIn, out: bOut } });
  if (speed !== 1) run({ type: 'setClipSpeed', clipId: 'b', speed, ripple: true });
  return { ed, run };
}

const get = (d: Doc, id: string) => d.clips.find((c) => c.id === id)!;
const hasFootage = (c: Clip, length: number) => c.in - Math.ceil(length * clipSpeed(c)) >= 0;

/** Brute force, with the real commands: the longest fade of 1..top frames that fits, trimming the clip's start by any amount (0: none). */
function longestFit(doc: Doc, top: number): number {
  const b = get(doc, 'b');
  for (let length = top; length >= 1; length -= 1) {
    for (let o = 0; o < clipLength(b); o += 1) {
      let d = doc;
      try {
        if (o > 0) d = applyCommand(doc, { type: 'trimClip', clipId: 'b', edge: 'start', delta: o }, ctx);
      } catch {
        break; // nothing left to trim
      }
      const t = get(d, 'b');
      if (hasFootage(t, length) && length <= Math.floor(clipLength(t) / 2)) return length;
    }
  }
  return 0;
}

describe('crossfades at any speed (property sweep)', () => {
  it('is never refused when a frame fits, never more than half a clip, never short of footage', () => {
    const next = rng(20261214);
    const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
    let made = 0;
    let refused = 0;
    for (let i = 0; i < 1500; i += 1) {
      const speed = speeds[Math.floor(next() * speeds.length)];
      const aLen = 2 + Math.floor(next() * 60);
      const bIn = Math.floor(next() * 40) * (next() < 0.3 ? 0 : 1);
      const bOut = bIn + 2 + Math.floor(next() * 80);
      const requested = 1 + Math.floor(next() * 40);
      let made_: ReturnType<typeof project>;
      try {
        made_ = project(aLen, bIn, bOut, speed);
      } catch {
        continue; // (a clip too short for that speed: not a crossfade case)
      }
      const { ed, run } = made_;
      const before = ed.doc;
      const a = get(before, 'a');
      const top = Math.min(requested, Math.floor(clipLength(a) / 2));
      const longest = longestFit(before, top);
      const fits = longest > 0;
      const label = JSON.stringify({ i, speed, aLen, bIn, bOut, requested, b: get(before, 'b') });
      try {
        run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: requested });
      } catch (e) {
        expect(e, label).toBeInstanceOf(CommandError);
        expect(fits, `refused although a fade fits: ${label}: ${(e as Error).message}`).toBe(false);
        refused += 1;
        continue;
      }
      made += 1;
      expect(fits, `made although nothing fits: ${label}`).toBe(true);
      const b = get(ed.doc, 'b');
      const L = b.transitionIn!.length;
      expect(L, `not the longest fade that fits: ${label}`).toBe(longest);
      expect(L, label).toBeLessThanOrEqual(requested);
      expect(L, label).toBeLessThanOrEqual(Math.floor(clipLength(get(ed.doc, 'a')) / 2));
      expect(L, label).toBeLessThanOrEqual(Math.floor(clipLength(b) / 2));
      expect(hasFootage(b, L), `missing footage: ${label} -> ${JSON.stringify(b)}`).toBe(true);
      expect(b.start, label).toBe(clipLength(get(ed.doc, 'a'))); // still touching the clip before
      // The plan the sheet would show agrees with what was made.
      expect(planCrossfade(before, get(before, 'b'), a, requested)?.length, label).toBe(L);
    }
    expect(made).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(0);
  });

  it('plans a crossfade on a seven-day clip at once (no frame-by-frame search)', () => {
    const long: MediaItem = { ...media, id: 'long', probe: { ...media.probe, durationSec: 7 * 24 * 3600 } };
    const ed = new Editor();
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    run({ type: 'addMedia', media: long });
    const week = 7 * 24 * 3600 * 30;
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'long', start: 0, in: 0, out: week / 2 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'long', start: week / 2, in: 0, out: week / 2 } });
    const t0 = performance.now();
    const plan = planCrossfade(ed.doc, get(ed.doc, 'b'), get(ed.doc, 'a'), week);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(plan!.length).toBe(Math.floor(week / 2 / 3)); // half of what is left after the overlap it needs
  });
});
