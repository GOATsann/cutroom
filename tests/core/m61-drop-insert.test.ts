import { describe, expect, it } from 'vitest';
import { CAPTION_PRESETS, Editor, clipEnd, nextTrackName, planAutoCaptions, type Author, type Clip, type CommandBody, type MediaItem, type TranscriptWord } from '../../src/core';
import { rippleInsert } from '../../src/renderer/src/placement';

/**
 * A clip from Media dropped where a clip already is goes right after
 * the clip it overlaps; later clips on that track move right to make room, with their separated
 * audio and their captions. One undo step, nothing refused.
 */

const USER: Author = { kind: 'user', name: 'You' };
const c = (id: string, start: number, len: number): Clip => ({ id, trackId: 't', mediaId: null, text: id, start, in: 0, out: len, editedBy: USER });

describe('where a drop on a taken spot goes (placement.ts)', () => {
  it('a free spot is not changed', () => {
    expect(rippleInsert([c('a', 0, 60)], 60, 30)).toBeNull();
    expect(rippleInsert([c('a', 0, 60), c('b', 100, 60)], 60, 40)).toBeNull();
    expect(rippleInsert([], 10, 30)).toBeNull();
  });

  it('goes right after the clip it was dropped on; every later clip moves right by the clip\'s length when they touch', () => {
    const clips = [c('a', 0, 60), c('b', 60, 60), c('d', 120, 30)];
    const r = rippleInsert(clips, 20, 90)!;
    expect(r.start).toBe(60);
    expect(r.after.id).toBe('a');
    expect(r.moves).toEqual([{ clipId: 'b', trackId: 't', start: 150 }, { clipId: 'd', trackId: 't', start: 210 }]);
    // Dropped on the last clip: after it, nothing moves.
    expect(rippleInsert(clips, 130, 90)).toMatchObject({ start: 150, moves: [] });
  });

  it('later clips move only as far as room is needed, together (their gaps stay); clips before never move', () => {
    // a 0-60, a gap of 40, b 100-160, a gap of 20, d 180-210.
    const clips = [c('a', 0, 60), c('b', 100, 60), c('d', 180, 30)];
    // 30 frames fit in the gap after a: nothing moves.
    expect(rippleInsert(clips, 10, 30)).toMatchObject({ start: 60, moves: [] });
    // 90 frames need 50 more: b and d both move by 50.
    expect(rippleInsert(clips, 10, 90)!.moves).toEqual([{ clipId: 'b', trackId: 't', start: 150 }, { clipId: 'd', trackId: 't', start: 230 }]);
    // Dropped in the gap but too long for it: it overlaps b, so it goes after b; a stays, d moves.
    const r = rippleInsert(clips, 70, 60)!;
    expect(r.start).toBe(160);
    expect(r.after.id).toBe('b');
    expect(r.moves).toEqual([{ clipId: 'd', trackId: 't', start: 220 }]);
    // Over two clips at once: after the first one it touches.
    expect(rippleInsert([c('a', 0, 60), c('b', 60, 60)], 50, 30)).toMatchObject({ start: 60, moves: [{ clipId: 'b', start: 90 }] });
  });

  it('never leaves an overlap, whatever the drop (a sweep)', () => {
    const clips = [c('a', 0, 45), c('b', 45, 30), c('d', 90, 60), c('e', 200, 10)];
    for (let start = 0; start < 230; start += 7) {
      for (const length of [1, 14, 15, 44, 46, 120, 400]) {
        const r = rippleInsert(clips, start, length);
        const at = r?.start ?? start;
        const after = clips.map((k) => ({ ...k, start: r?.moves.find((m) => m.clipId === k.id)?.start ?? k.start }));
        for (const k of after) expect(at < clipEnd(k) && k.start < at + length, `drop ${start}+${length} on ${k.id}`).toBe(false);
        for (let i = 1; i < after.length; i += 1) expect(after[i].start).toBeGreaterThanOrEqual(clipEnd(after[i - 1]));
        // Later clips keep their distances.
        if (r?.moves.length) {
          const shifts = new Set(r.moves.map((m) => m.start - clips.find((k) => k.id === m.clipId)!.start));
          expect(shifts.size).toBe(1);
        }
      }
    }
  });
});

function media(id: string, sec: number): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 }, proxy: null };
}
function talk(): TranscriptWord[] {
  return ['One', 'two', 'three', 'four.'].map((text, i) => ({ text, start: 0.2 + i * 0.4, end: 0.5 + i * 0.4 }));
}

describe('the drop as the app sends it: one batch through the core', () => {
  /** Video: a 0-60, v 60-120 (with captions and separated audio), d 120-150 (separated audio). */
  function setup() {
    const ed = new Editor();
    const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    run({ type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
    for (const m of [media('m', 10), media('n', 10), media('x', 3)]) run({ type: 'addMedia', media: m });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'v', trackId: video, mediaId: 'n', start: 60, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'd', trackId: video, mediaId: 'm', start: 120, in: 100, out: 130 } });
    let ids = 0;
    const plan = planAutoCaptions(ed.doc, { leadId: 'v', words: talk(), language: 'en', rules: {}, maxChars: 24, newId: (k) => `${k}_${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), range: null, style: CAPTION_PRESETS.Karaoke });
    run({ type: 'batch', label: 'Added auto captions', commands: [...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))] });
    for (const id of ['v', 'd']) run({ type: 'detachAudio', clipId: id, newClipId: `s${id}`, trackId: audio });
    return { ed, run, video };
  }
  /** What the app does on a drop (App.tsx, addMediaToTimeline). */
  function drop(ed: Editor, run: (b: CommandBody) => unknown, video: string, at: number, length: number) {
    const insert = rippleInsert(ed.doc.clips.filter((k) => k.trackId === video), at, length);
    const commands: CommandBody[] = [];
    if (insert?.moves.length) commands.push({ type: 'moveClips', moves: insert.moves });
    commands.push({ type: 'addClip', clip: { id: 'new', trackId: video, mediaId: 'x', start: insert?.start ?? at, in: 0, out: length } });
    run(commands.length === 1 ? commands[0] : { type: 'batch', label: 'Added "x.mp4" after "m.mp4"', commands });
  }
  const get = (ed: Editor, id: string) => ed.doc.clips.find((k) => k.id === id)!;
  const caps = (ed: Editor) => ed.doc.clips.filter((k) => k.caption).sort((x, y) => x.start - y.start);

  it('dropped on the first clip: it goes after it, the later clips move right, and their audio and captions stay in sync', () => {
    const { ed, run, video } = setup();
    const before = { caps: caps(ed).map((k) => k.start), version: ed.version };
    expect(before.caps.length).toBeGreaterThan(0);
    drop(ed, run, video, 20, 90);
    // One undo step.
    expect(ed.version).toBe(before.version + 1);
    expect(get(ed, 'new')).toMatchObject({ start: 60, in: 0, out: 90 });
    expect(get(ed, 'a').start).toBe(0);
    expect(get(ed, 'v').start).toBe(150);
    expect(get(ed, 'd').start).toBe(210);
    // Separated audio follows its picture.
    expect(get(ed, 'sv')).toMatchObject({ linkedTo: 'v', start: 150 });
    expect(get(ed, 'sd')).toMatchObject({ linkedTo: 'd', start: 210 });
    // Captions follow the clip they were spoken in, every one by the same 90 frames.
    expect(caps(ed).map((k) => k.start)).toEqual(before.caps.map((s) => s + 90));
    expect(caps(ed).every((k) => k.caption!.clip === 'v' && k.start >= 150 && clipEnd(k) <= 210)).toBe(true);
    // Nothing overlaps on any track.
    for (const t of ed.doc.tracks) {
      const on = ed.doc.clips.filter((k) => k.trackId === t.id).sort((x, y) => x.start - y.start);
      for (let i = 1; i < on.length; i += 1) expect(on[i].start).toBeGreaterThanOrEqual(clipEnd(on[i - 1]));
    }
    // Undo puts everything back in one step.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((k) => k.id === 'new')).toBeUndefined();
    expect([get(ed, 'v').start, get(ed, 'd').start, get(ed, 'sv').start, get(ed, 'sd').start]).toEqual([60, 120, 60, 120]);
    expect(caps(ed).map((k) => k.start)).toEqual(before.caps);
  });

  it('dropped on the last clip, or on a free spot: nothing else moves', () => {
    const { ed, run, video } = setup();
    drop(ed, run, video, 140, 30);
    expect(get(ed, 'new').start).toBe(150);
    expect([get(ed, 'a').start, get(ed, 'v').start, get(ed, 'd').start, get(ed, 'sv').start]).toEqual([0, 60, 120, 60]);
    ed.undo({ author: USER, baseVersion: ed.version });
    drop(ed, run, video, 400, 30);
    expect(get(ed, 'new').start).toBe(400);
  });
});
