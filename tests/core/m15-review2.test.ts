import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Editor, tidyTransitions, validateProjectFile, type Author, type Clip, type CommandBody, type MediaItem } from '../../src/core';
import { JobQueue } from '../../src/main/jobQueue';
import { cleanProxyLeftovers, pruneProxies } from '../../src/main/reverseProxy';

/** More bug fixes: core rules and main-process pieces. */

const USER: Author = { kind: 'user', name: 'You' };
const video: MediaItem = { id: 'm', path: '/m.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null };
const image: MediaItem = { id: 'img', path: '/logo.png', name: 'logo.png', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 400, height: 200 }, proxy: null };

function setup() {
  const ed = new Editor();
  const run = (b: CommandBody) => ed.apply(b, { author: USER, baseVersion: ed.version });
  run({ type: 'addMedia', media: video });
  run({ type: 'addMedia', media: image });
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addClip', clip: { id: 'a', trackId: v, mediaId: 'm', start: 0, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'b', trackId: v, mediaId: 'm', start: 60, in: 60, out: 120 } });
  return { ed, run, v };
}
const file = (ed: Editor) => JSON.parse(JSON.stringify(ed.toFile()));

describe('transition limits are checked when a project opens (and so before export)', () => {
  it('refuses a crossfade with no touching clip before it, too long for its footage, or on a clip end', () => {
    const { ed, run } = setup();
    run({ type: 'setClipTransition', clipId: 'b', edge: 'in', kind: 'crossfade', length: 10 });
    expect(() => validateProjectFile(file(ed))).not.toThrow();
    const apart = file(ed);
    apart.doc.clips.find((c: Clip) => c.id === 'b').start = 70; // no longer touching
    expect(() => validateProjectFile(apart)).toThrow(/transition at its start that does not fit/);
    const long = file(ed);
    long.doc.clips.find((c: Clip) => c.id === 'b').transitionIn.length = 61; // longer than footage and clips
    expect(() => validateProjectFile(long)).toThrow(/at most 60 frames/);
    const onEnd = file(ed);
    onEnd.doc.clips.find((c: Clip) => c.id === 'a').transitionOut = { kind: 'crossfade', length: 5 };
    expect(() => validateProjectFile(onEnd)).toThrow(/crossfade on its end/);
  });
  it('tidies transitions in linear time (20,000 clips in well under a second)', () => {
    const clips: Clip[] = Array.from({ length: 20000 }, (_, i) => ({
      id: `c${i}`, trackId: 't', mediaId: 'm', start: i * 30, in: 30, out: 60, editedBy: USER,
      ...(i ? { transitionIn: { kind: 'crossfade' as const, length: 40 } } : {}),
    }));
    const t0 = performance.now();
    const out = tidyTransitions({ clips, media: [{ id: 'm', kind: 'video' }] });
    expect(performance.now() - t0).toBeLessThan(500);
    expect(out.clips[5].transitionIn).toEqual({ kind: 'crossfade', length: 30 }); // shortened to fit
  });
});

describe('files and commands', () => {
  it('only known filter names, looked up safely', () => {
    const { ed, run } = setup();
    expect(() => run({ type: 'setClipAdjust', clipId: 'a', filter: 'constructor' })).toThrow(/Unknown filter/);
    expect(() => run({ type: 'setClipAdjust', clipId: 'a', filter: '__proto__' })).toThrow(/Unknown filter/);
    run({ type: 'setClipAdjust', clipId: 'a', filter: 'warm' });
    const bad = file(ed);
    bad.doc.clips[0].filter = 'toString';
    expect(() => validateProjectFile(bad)).toThrow(/filter must be one of/);
  });
  it('projects run at 1 fps or more and are at most 8K', () => {
    const ed = new Editor();
    const run = (b: CommandBody) => ed.apply(b, { author: USER, baseVersion: ed.version });
    expect(() => run({ type: 'setSettings', settings: { fps: 0.001 } })).toThrow();
    expect(() => run({ type: 'setSettings', settings: { width: 20000 } })).toThrow();
    run({ type: 'setSettings', settings: { width: 7680, height: 4320, fps: 1 } });
  });
  it('error messages name clips the way people see them, never by internal id', () => {
    const { run, v } = setup();
    let message = '';
    try {
      run({ type: 'addClip', clip: { id: 'clip_8f2a', trackId: v, mediaId: 'img', start: 200, in: 0, out: 30, reverse: true } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^Clip "logo.png" /);
    expect(message).not.toContain('clip_8f2a');
    expect(() => run({ type: 'deleteClip', clipId: 'ghost_123' })).toThrow(/^That clip no longer exists/);
  });
  it('History says "text" for text-track clips', () => {
    const ed = new Editor();
    const run = (b: CommandBody) => ed.apply(b, { author: USER, baseVersion: ed.version });
    run({ type: 'addTrack', track: { id: 'tt', kind: 'text', name: 'Text' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'x', trackId: 'tt', mediaId: null, text: 'Title', start: 0, in: 0, out: 30 } });
    run({ type: 'setClipText', clipId: 'x', text: 'New title' });
    expect(ed.history.at(-1)!.summary).toBe('Changed text to "New title"');
  });
});

describe('background ffmpeg work', () => {
  const later = <T,>(v: T, ms: number, signal?: AbortSignal) =>
    new Promise<T>((resolve) => {
      const t = setTimeout(() => resolve(v), ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        resolve(v);
      });
    });
  it('runs at most two jobs at a time, in order', async () => {
    const q = new JobQueue(2);
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const jobs = [1, 2, 3, 4, 5].map((n) =>
      q.add(async () => {
        running += 1;
        most = Math.max(most, running);
        await later(0, 20);
        running -= 1;
        order.push(n);
        return n;
      }, -1),
    );
    expect(await Promise.all(jobs.map((j) => j.promise))).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });
  it('a cancelled job that has not started never starts; a running one is told to stop', async () => {
    const q = new JobQueue(1);
    const started: string[] = [];
    const a = q.add(async (signal) => {
      started.push('a');
      await later(0, 5000, signal);
      return signal.aborted ? 'stopped' : 'done';
    }, 'never');
    const b = q.add(async () => {
      started.push('b');
      return 'done';
    }, 'never');
    b.cancel();
    expect(await b.promise).toBe('never');
    a.cancel();
    expect(await a.promise).toBe('stopped');
    expect(started).toEqual(['a']);
  });
  it('cancelAll stops everything and waits for running jobs (within the limit)', async () => {
    const q = new JobQueue(2);
    let cleaned = 0;
    for (let i = 0; i < 4; i += 1) {
      q.add(async (signal) => {
        await later(0, 10_000, signal);
        cleaned += 1;
        return 0;
      }, 0);
    }
    const t0 = Date.now();
    await q.cancelAll(2000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(cleaned).toBe(2); // the two running jobs cleaned up; the waiting two never started
  });
  it('keeps the reversed-copy folder under its size cap (oldest first, never ones in use) and clears leftovers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cutroom-proxies-'));
    try {
      const name = (i: number) => `reverse-${String(i).padStart(32, '0')}.mp4`;
      for (let i = 0; i < 5; i += 1) {
        writeFileSync(join(dir, name(i)), Buffer.alloc(1000));
        const t = new Date(Date.now() - (10 - i) * 60_000);
        utimesSync(join(dir, name(i)), t, t);
      }
      mkdirSync(join(dir, `${name(9)}.parts`));
      pruneProxies(dir, new Set([join(dir, name(0))]), 2500);
      // Oldest (0) is in use and stays; 1, 2 and 3 go; 4 stays.
      expect(readdirSync(dir).sort()).toEqual([name(0), name(4), `${name(9)}.parts`].sort());
      cleanProxyLeftovers(dir);
      expect(readdirSync(dir).sort()).toEqual([name(0), name(4)].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('refusals fit the case and name the clip', () => {
  it('reverse, freeze, speed, detach, colour, style and text on the wrong kind of clip say why, in plain words', () => {
    const ed = new Editor();
    const run = (b: CommandBody) => ed.apply(b, { author: USER, baseVersion: ed.version });
    const tone: MediaItem = { id: 'tone', path: '/tone.wav', name: 'tone.wav', kind: 'audio', probe: { durationSec: 10, hasVideo: false, hasAudio: true }, proxy: null };
    for (const m of [video, image, tone]) run({ type: 'addMedia', media: m });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const a = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    const cap = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    run({ type: 'addClip', clip: { id: 'img_9a1', trackId: v, mediaId: 'img', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'snd_4b2', trackId: a, mediaId: 'tone', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'cap_7c3', trackId: cap, mediaId: null, text: 'Hello there', start: 0, in: 0, out: 60 } });
    const said = (b: CommandBody) => {
      try {
        run(b);
        return 'accepted';
      } catch (e) {
        return (e as Error).message;
      }
    };
    const cases: [CommandBody, RegExp][] = [
      [{ type: 'reverseClip', clipId: 'img_9a1', reverse: true }, /^Clip "logo.png" is an image; only video can play backwards\.$/],
      [{ type: 'reverseClip', clipId: 'snd_4b2', reverse: true }, /^Clip "tone.wav" is an audio clip; audio is never played backwards/],
      [{ type: 'reverseClip', clipId: 'cap_7c3', reverse: true }, /^Caption "Hello there" is a caption; only video can play backwards\.$/],
      [{ type: 'freezeFrame', clipId: 'img_9a1', at: 10, length: 10, holdClipId: 'h1', restClipId: 'r1' }, /is an image; it already shows a single frame/],
      [{ type: 'freezeFrame', clipId: 'snd_4b2', at: 10, length: 10, holdClipId: 'h2', restClipId: 'r2' }, /is an audio clip; only video has frames to freeze/],
      [{ type: 'setClipSpeed', clipId: 'img_9a1', speed: 2 }, /is an image; a still has no speed/],
      [{ type: 'setClipSpeed', clipId: 'cap_7c3', speed: 2 }, /captions and titles have no speed/],
      [{ type: 'detachAudio', clipId: 'img_9a1', newClipId: 'd1', trackId: a }, /^Clip "logo.png" is an image; it has no audio to separate\.$/],
      [{ type: 'detachAudio', clipId: 'snd_4b2', newClipId: 'd2', trackId: a }, /is an audio clip, so its audio is already separate/],
      [{ type: 'setClipAdjust', clipId: 'snd_4b2', filter: 'warm' }, /only video and images have color to adjust/],
      [{ type: 'setTextStyle', clipId: 'img_9a1', style: null }, /only captions and titles have a text style/],
      [{ type: 'setClipText', clipId: 'snd_4b2', text: 'x' }, /only captions and titles have text/],
      [{ type: 'setClipTransition', clipId: 'snd_4b2', edge: 'out', kind: 'fadeBlack', length: 5 }, /transitions are for pictures/],
    ];
    for (const [body, want] of cases) {
      const message = said(body);
      expect(message, JSON.stringify(body)).toMatch(want);
      expect(message).not.toMatch(/img_9a1|snd_4b2|cap_7c3/);
    }
  });
  it('a damaged file names its clips the way people see them (kind, name or text, and where)', () => {
    const { ed } = setup();
    const f = file(ed);
    f.doc.clips[1].start = 30; // overlaps the first clip
    expect(() => validateProjectFile(f)).toThrow(/clip "talk.mp4" at 00:00:00:00 and clip "talk.mp4" at 00:00:01:00 overlap on track "Video"/);
    const g = file(ed);
    g.doc.clips[0].reverse = true;
    g.doc.clips[0].mediaId = 'img';
    expect(() => validateProjectFile(g)).toThrow(/clip "logo.png" at 00:00:00:00 is reversed, but only video can play backwards/);
  });
});
