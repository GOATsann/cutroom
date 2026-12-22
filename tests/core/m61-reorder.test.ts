import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { AGENT } from './helpers';
import { buildSandboxWorker } from './workerBuild';
import { CAPTION_PRESETS, Editor, VIDEO_ON_AUDIO_TRACK, clipEnd, clipLength, linkOffset, nextTrackName, planAutoCaptions, planInsertClips, type Author, type CommandBody, type MediaItem, type TranscriptWord } from '../../src/core';

/**
 * Reorder by dragging. A clip dropped on another clip goes right BEFORE
 * it (left half) or AFTER it (right half): the core command `insertClips`. Clips after the insert
 * point move right by the moved clips' length, the gap on the track they left closes, separate
 * audio and captions follow, a selection moves as a group in order. One undo step.
 */

const USER: Author = { kind: 'user', name: 'You' };

function media(id: string, sec: number, kind: 'video' | 'audio' = 'video'): MediaItem {
  return { id, path: `/m/${id}.${kind === 'video' ? 'mp4' : 'mp3'}`, name: `${id}.${kind === 'video' ? 'mp4' : 'mp3'}`, kind, probe: kind === 'video' ? { durationSec: sec, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 } : { durationSec: sec, hasVideo: false, hasAudio: true }, proxy: null } as MediaItem;
}
function talk(): TranscriptWord[] {
  return ['One', 'two', 'three', 'four.'].map((text, i) => ({ text, start: 0.2 + i * 0.4, end: 0.5 + i * 0.4 }));
}

/** Video: a 0-60, v 60-120, d 120-150. `rich`: v has captions and separated audio, d separated audio. */
function setup(rich = false) {
  const ed = new Editor();
  const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
  for (const m of [media('a', 10), media('v', 10), media('d', 10), media('x', 10), media('song', 20, 'audio')]) run({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  run({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'a', start: 0, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'v', trackId: video, mediaId: 'v', start: 60, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'd', trackId: video, mediaId: 'd', start: 120, in: 100, out: 130 } });
  if (rich) {
    let ids = 0;
    const plan = planAutoCaptions(ed.doc, { leadId: 'v', words: talk(), language: 'en', rules: {}, maxChars: 24, newId: (k) => `${k}_${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), range: null, style: CAPTION_PRESETS.Karaoke });
    run({ type: 'batch', label: 'Added auto captions', commands: [...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))] });
    for (const id of ['v', 'd']) run({ type: 'detachAudio', clipId: id, newClipId: `s${id}`, trackId: audio });
  }
  const get = (id: string) => ed.doc.clips.find((k) => k.id === id)!;
  const starts = (...ids: string[]) => ids.map((id) => get(id).start);
  const insert = (clipIds: string[], targetId: string, side: 'before' | 'after') => run({ type: 'insertClips', clipIds, targetId, side });
  const caps = () => ed.doc.clips.filter((k) => k.caption).sort((x, y) => x.start - y.start);
  const noOverlaps = () => {
    for (const t of ed.doc.tracks) {
      const on = ed.doc.clips.filter((k) => k.trackId === t.id).sort((x, y) => x.start - y.start);
      for (let i = 1; i < on.length; i += 1) expect(on[i].start, `${on[i].id} on ${t.name}`).toBeGreaterThanOrEqual(clipEnd(on[i - 1]));
    }
  };
  const addVideoTrack = () => {
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    return 'v2';
  };
  const addAudioTrack = () => {
    run({ type: 'addTrack', track: { id: 'a2', name: 'Audio 2', kind: 'audio' } });
    return 'a2';
  };
  return { ed, run, video, audio, get, starts, insert, caps, noOverlaps, addVideoTrack, addAudioTrack };
}

describe('insertClips on one track: a plain reorder', () => {
  it('before: the clip goes to the target\'s start, and the clips from there move right by its length', () => {
    const { ed, starts, insert, noOverlaps } = setup();
    const version = ed.version;
    insert(['d'], 'a', 'before');
    expect(starts('d', 'a', 'v')).toEqual([0, 30, 90]);
    noOverlaps();
    // One undo step, and a History line that says it.
    expect(ed.version).toBe(version + 1);
    expect(ed.history[ed.history.length - 1].summary).toBe('Moved "d.mp4" before "a.mp4"');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(starts('a', 'v', 'd')).toEqual([0, 60, 120]);
  });

  it('after: the gap it left closes and it lands at the target\'s end', () => {
    const { ed, starts, insert, noOverlaps } = setup();
    insert(['a'], 'v', 'after');
    expect(starts('v', 'a', 'd')).toEqual([0, 60, 120]);
    expect(ed.history[ed.history.length - 1].summary).toBe('Moved "a.mp4" after "v.mp4"');
    insert(['v'], 'd', 'after');
    expect(starts('a', 'd', 'v')).toEqual([0, 60, 90]);
    insert(['v'], 'd', 'before');
    expect(starts('a', 'v', 'd')).toEqual([0, 60, 120]);
    noOverlaps();
  });

  it('only the clips between the old and the new spot move; other gaps on the track stay as they were', () => {
    const { run, video, starts, insert, noOverlaps } = setup();
    // a 0-60, a gap of 40, v 100-160, a gap of 20, d 180-210.
    run({ type: 'moveClips', moves: [{ clipId: 'v', trackId: video, start: 100 }, { clipId: 'd', trackId: video, start: 180 }] });
    insert(['d'], 'a', 'before');
    expect(starts('d', 'a', 'v')).toEqual([0, 30, 130]);
    noOverlaps();
    // Back to the end: after v, touching it.
    insert(['d'], 'v', 'after');
    expect(starts('a', 'v', 'd')).toEqual([0, 100, 160]);
  });

  it('already there: refused in plain words, nothing changes', () => {
    const { ed, insert } = setup();
    const version = ed.version;
    expect(() => insert(['a'], 'v', 'before')).toThrow('Clip "a.mp4" is already right before "v.mp4".');
    expect(() => insert(['d'], 'v', 'after')).toThrow(/already right after/);
    expect(() => insert(['a'], 'a', 'after')).toThrow(/before or after itself/);
    expect(ed.version).toBe(version);
    expect(planInsertClips(ed.doc, ['a'], 'v', 'before').unchanged).toBe(true);
  });

  it('never leaves an overlap and keeps every clip\'s length, whatever is moved where (a sweep)', () => {
    const ids = ['a', 'v', 'd'];
    for (const moved of ids) {
      for (const target of ids) {
        for (const side of ['before', 'after'] as const) {
          if (moved === target) continue;
          const { ed, run, video, get, noOverlaps } = setup();
          run({ type: 'moveClips', moves: [{ clipId: 'v', trackId: video, start: 75 }, { clipId: 'd', trackId: video, start: 200 }] });
          const plan = planInsertClips(ed.doc, [moved], target, side);
          if (plan.unchanged) continue;
          run({ type: 'insertClips', clipIds: [moved], targetId: target, side });
          noOverlaps();
          // It touches the target on the side asked for, and starts where the plan's line said.
          expect(get(moved).start).toBe(plan.at);
          if (side === 'before') expect(clipEnd(get(moved))).toBe(get(target).start);
          else expect(get(moved).start).toBe(clipEnd(get(target)));
          expect(ids.map((id) => clipLength(get(id)))).toEqual([60, 60, 30]);
        }
      }
    }
  });
});

describe('insertClips across tracks', () => {
  it('goes onto the target\'s track, later clips there move right, and the gap on its own track closes', () => {
    const { ed, run, video, starts, get, insert, noOverlaps, addVideoTrack } = setup();
    const v2 = addVideoTrack();
    run({ type: 'addClip', clip: { id: 'x', trackId: v2, mediaId: 'x', start: 30, in: 0, out: 60 } });
    run({ type: 'addClip', clip: { id: 'y', trackId: v2, mediaId: 'x', start: 200, in: 0, out: 30 } });
    insert(['v'], 'x', 'before');
    expect(get('v')).toMatchObject({ trackId: v2, start: 30 });
    expect(starts('x', 'y')).toEqual([90, 260]);
    // On its own track d moved left into the gap it left.
    expect(starts('a', 'd')).toEqual([0, 60]);
    noOverlaps();
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(get('v')).toMatchObject({ trackId: video, start: 60 });
    expect(starts('a', 'd', 'x', 'y')).toEqual([0, 120, 30, 200]);
    // After: at the target's end.
    insert(['v'], 'x', 'after');
    expect(get('v')).toMatchObject({ trackId: v2, start: 90 });
    expect(starts('x', 'y', 'a', 'd')).toEqual([30, 260, 0, 60]);
  });

  it('a picture never goes onto an audio track, and text never onto a video track (plain refusals)', () => {
    const { run, audio, insert } = setup();
    run({ type: 'addClip', clip: { id: 'song', trackId: audio, mediaId: 'song', start: 0, in: 0, out: 90 } });
    expect(() => insert(['a'], 'song', 'after')).toThrow(VIDEO_ON_AUDIO_TRACK);
    expect(() => insert(['song'], 'a', 'after')).toThrow(/has no picture/);
  });
});

describe('insertClips: the gap closes only when that pulls nothing out of sync', () => {
  it('a gap in front of separate audio stays open (the audio keeps its picture); with nothing linked after it, it closes', () => {
    const { ed, run, audio, get, starts, insert, noOverlaps, addAudioTrack } = setup(true);
    // Audio: sv 60-120 and sd 120-150 (linked). Put two songs in front of them and one on Audio 2.
    run({ type: 'addClip', clip: { id: 's1', trackId: audio, mediaId: 'song', start: 0, in: 0, out: 30 } });
    run({ type: 'addClip', clip: { id: 's2', trackId: audio, mediaId: 'song', start: 30, in: 30, out: 60 } });
    const a2 = addAudioTrack();
    run({ type: 'addClip', clip: { id: 's3', trackId: a2, mediaId: 'song', start: 0, in: 100, out: 160 } });
    run({ type: 'addClip', clip: { id: 's4', trackId: a2, mediaId: 'song', start: 60, in: 200, out: 260 } });
    // s1 to Audio 2, after s3. Closing its gap would pull sv and sd off their pictures: the gap stays.
    expect(planInsertClips(ed.doc, ['s1'], 's3', 'after').closed).toBe(false);
    insert(['s1'], 's3', 'after');
    expect(get('s1')).toMatchObject({ trackId: a2, start: 60 });
    expect(starts('s3', 's4')).toEqual([0, 90]);
    expect(starts('s2', 'sv', 'sd')).toEqual([30, 60, 120]);
    expect(linkOffset(get('sv'), get('v'))).toBe(0);
    expect(linkOffset(get('sd'), get('d'))).toBe(0);
    // Making room in front of separate audio would pull it off its picture too: refused, in plain words.
    expect(() => insert(['s4'], 's2', 'before')).toThrow('Putting a clip there would pull the separate audio of "v.mp4" away from its picture. Move the picture instead (its audio follows), or drop the clip in a gap.');
    expect(starts('s2', 'sv', 'sd', 's4')).toEqual([30, 60, 120, 90]);
    // Nothing linked after the gap: it closes (s3 0-60, s1 60-90, s4 90-150 on Audio 2; s3 to the end).
    expect(planInsertClips(ed.doc, ['s3'], 's4', 'after').closed).toBe(true);
    insert(['s3'], 's4', 'after');
    expect(starts('s1', 's4', 's3')).toEqual([0, 30, 90]);
    noOverlaps();
  });

  it('a caption is not dragged off its words by a reorder on the captions track', () => {
    const { run, get, caps, insert } = setup(true);
    const before = caps().map((k) => k.start);
    run({ type: 'addClip', clip: { id: 'note', trackId: caps()[0].trackId, mediaId: null, text: 'By hand', start: 300, in: 0, out: 30 } });
    // In front of a caption, which would have to move right: refused.
    expect(() => insert(['note'], caps()[0].id, 'before')).toThrow(/would pull a caption of "v.mp4" away from its words/);
    expect(caps().map((k) => k.start)).toEqual(before);
    // After the last caption nothing has to move: it goes there.
    const last = caps()[caps().length - 1];
    insert(['note'], last.id, 'after');
    expect(get('note').start).toBe(clipEnd(last));
    expect(caps().map((k) => k.start)).toEqual(before);
  });
});

describe('insertClips: separate audio and captions follow and stay in sync', () => {
  it('on one track: every picture\'s audio and captions move with it, by the same frames; undo puts all of it back', () => {
    const { ed, get, starts, insert, caps, noOverlaps } = setup(true);
    const before = { caps: caps().map((k) => k.start), version: ed.version };
    expect(before.caps.length).toBeGreaterThan(0);
    insert(['d'], 'a', 'before');
    expect(ed.version).toBe(before.version + 1);
    expect(starts('d', 'a', 'v')).toEqual([0, 30, 90]);
    // d's audio came with it; v's audio followed v's shift.
    expect(get('sd')).toMatchObject({ linkedTo: 'd', start: 0 });
    expect(get('sv')).toMatchObject({ linkedTo: 'v', start: 90 });
    expect(linkOffset(get('sd'), get('d'))).toBe(0);
    expect(linkOffset(get('sv'), get('v'))).toBe(0);
    expect(caps().map((k) => k.start)).toEqual(before.caps.map((s) => s + 30));
    expect(caps().every((k) => k.caption!.clip === 'v' && k.start >= 90 && clipEnd(k) <= 150)).toBe(true);
    noOverlaps();
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(starts('a', 'v', 'd', 'sv', 'sd')).toEqual([0, 60, 120, 60, 120]);
    expect(caps().map((k) => k.start)).toEqual(before.caps);
    // The clip with captions itself: its captions and audio come along.
    insert(['v'], 'a', 'before');
    expect(starts('v', 'a', 'd', 'sv', 'sd')).toEqual([0, 60, 120, 0, 120]);
    expect(caps().map((k) => k.start)).toEqual(before.caps.map((s) => s - 60));
    noOverlaps();
  });

  it('across tracks: the moved picture\'s audio and captions follow it, and so do those of the clips that close its gap', () => {
    const { ed, run, get, starts, insert, caps, noOverlaps, addVideoTrack } = setup(true);
    const v2 = addVideoTrack();
    run({ type: 'addClip', clip: { id: 'x', trackId: v2, mediaId: 'x', start: 200, in: 0, out: 60 } });
    const before = caps().map((k) => k.start);
    expect(planInsertClips(ed.doc, ['v'], 'x', 'before').closed).toBe(true);
    insert(['v'], 'x', 'before');
    expect(get('v')).toMatchObject({ trackId: v2, start: 200 });
    expect(starts('x', 'a', 'd')).toEqual([260, 0, 60]);
    expect(starts('sv', 'sd')).toEqual([200, 60]);
    expect(linkOffset(get('sv'), get('v'))).toBe(0);
    expect(linkOffset(get('sd'), get('d'))).toBe(0);
    expect(caps().map((k) => k.start)).toEqual(before.map((s) => s + 140));
    noOverlaps();
  });

  it('across tracks: where closing the gap would run one clip\'s audio into another\'s, the gap stays open and all stays in sync', () => {
    const { ed, run, get, starts, insert, noOverlaps, addVideoTrack } = setup(true);
    const v2 = addVideoTrack();
    run({ type: 'addClip', clip: { id: 'x', trackId: v2, mediaId: 'x', start: 30, in: 0, out: 60 } });
    // v would play at 30-90 on Video 2; d closing in to 60-90 would put its audio over v's on "Audio".
    expect(planInsertClips(ed.doc, ['v'], 'x', 'before').closed).toBe(false);
    insert(['v'], 'x', 'before');
    expect(get('v')).toMatchObject({ trackId: v2, start: 30 });
    expect(starts('x', 'a', 'd', 'sv', 'sd')).toEqual([90, 0, 120, 30, 120]);
    expect(linkOffset(get('sv'), get('v'))).toBe(0);
    expect(linkOffset(get('sd'), get('d'))).toBe(0);
    noOverlaps();
  });
});

describe('insertClips: a selection moves as a group, in order', () => {
  it('several clips of one track land end to end in time order, wherever they were', () => {
    const { ed, starts, insert, noOverlaps } = setup();
    insert(['v', 'a'], 'd', 'after');
    expect(starts('d', 'a', 'v')).toEqual([0, 30, 90]);
    expect(ed.history[ed.history.length - 1].summary).toBe('Moved 2 clips after "d.mp4"');
    ed.undo({ author: USER, baseVersion: ed.version });
    // Not next to each other: a and d go after v, a first.
    insert(['d', 'a'], 'v', 'after');
    expect(starts('v', 'a', 'd')).toEqual([0, 60, 120]);
    noOverlaps();
  });

  it('a picture selected with its own separate audio: the audio follows (it is not moved twice)', () => {
    const { ed, starts, insert, get } = setup(true);
    insert(['sv', 'v'], 'a', 'before');
    expect(starts('v', 'sv', 'a', 'd', 'sd')).toEqual([0, 0, 60, 120, 120]);
    expect(get('sv').trackId).not.toBe(get('v').trackId);
    expect(ed.history[ed.history.length - 1].summary).toBe('Moved "v.mp4" before "a.mp4"');
  });

  it('clips from different tracks are refused together', () => {
    const { run, audio, insert, starts } = setup();
    run({ type: 'addClip', clip: { id: 'song', trackId: audio, mediaId: 'song', start: 0, in: 0, out: 90 } });
    expect(() => insert(['a', 'song'], 'd', 'after')).toThrow(/Clips from different tracks can't go before or after a clip together/);
    expect(starts('a', 'v', 'd', 'song')).toEqual([0, 60, 120, 0]);
  });
});

describe('agents get the same command: cutroom.moveBeside', () => {
  let workerPath = '';
  let cleanup = () => {};
  beforeAll(async () => {
    ({ workerPath, cleanup } = await buildSandboxWorker());
  });
  afterAll(() => cleanup());

  it('moves a clip before another as one undo step under the agent\'s name; a refusal changes nothing', async () => {
    const { ed, starts } = setup(true);
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const p = await svc.readProject();
    const r = await svc.runScript({ version: p.version, code: `const moved = await cutroom.moveBeside('d', { before: 'a' }); return moved.map((c) => c.start);` }, AGENT);
    expect(r).toMatchObject({ ok: true, value: [0] });
    expect(starts('d', 'a', 'v', 'sd', 'sv')).toEqual([0, 30, 90, 0, 90]);
    expect(JSON.stringify(r.ok ? r.changes : [])).toContain('Moved \\"d.mp4\\" before \\"a.mp4\\"');
    expect(ed.history[ed.history.length - 1]).toMatchObject({ author: AGENT });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(starts('a', 'v', 'd')).toEqual([0, 60, 120]);
    const bad = await svc.runScript({ version: (await svc.readProject()).version, code: `await cutroom.moveBeside('a', {});` }, AGENT);
    expect(bad.ok).toBe(false);
    expect(starts('a', 'v', 'd')).toEqual([0, 60, 120]);
  });
});
