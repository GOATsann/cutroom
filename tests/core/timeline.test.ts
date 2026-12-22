import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Editor, notePlace, noteRange, type Author, type MediaItem } from '../../src/core';
import { rulerStep } from '../../src/renderer/src/components/ruler';
import {
  HEAD_W,
  MIN_ZOOM,
  RULER_H,
  TRACK_H,
  acceptsMedia,
  contentEnd,
  fitZoom,
  laneWidth,
  placeOnEmptyTimeline,
  snapStart,
} from '../../src/renderer/src/timelineMath';

const USER: Author = { kind: 'user', name: 'You' };
const tokens = readFileSync(resolve(__dirname, '..', '..', 'src', 'renderer', 'src', 'styles', 'tokens.css'), 'utf8');
const px = (name: string) => Number(new RegExp(`${name}:\\s*(\\d+)px`).exec(tokens)?.[1]);

function media(id: string, kind: 'video' | 'audio', sec: number): MediaItem {
  return {
    id,
    path: `/m/${id}`,
    name: id,
    kind,
    probe: { durationSec: sec, hasVideo: kind === 'video', hasAudio: true, width: kind === 'video' ? 1280 : undefined, height: kind === 'video' ? 720 : undefined, fps: 30 },
    proxy: null,
  };
}

function editor() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  return { ed, run, video: ed.doc.tracks.find((t) => t.kind === 'video')!, audio: ed.doc.tracks.find((t) => t.kind === 'audio')! };
}

describe('timeline layout', () => {
  it('matches the layout tokens', () => {
    expect(px('--track-h-video')).toBe(TRACK_H.video);
    expect(px('--track-h-audio')).toBe(TRACK_H.audio);
    expect(px('--track-h-captions')).toBe(TRACK_H.captions);
    expect(px('--track-head-w')).toBe(HEAD_W);
    expect(px('--ruler-h')).toBe(RULER_H);
    expect(TRACK_H).toEqual({ video: 56, audio: 44, captions: 32, text: 32 });
  });

  it('scrolls only as far as the content plus a tail, never less than the view', () => {
    expect(laneWidth(0, 4, 1000)).toBe(1000); // empty: exactly the view, no scrolling
    expect(laneWidth(100, 4, 1000)).toBe(1000); // short: still the view
    expect(laneWidth(1000, 4, 1000)).toBe(4300); // long: content plus 30% of the view
    expect(laneWidth(240, 4, 1000)).toBe(1000); // fits (as after Fit): no tail, so no scrollbar
    // The tail does not grow with the playhead or anything else.
    expect(laneWidth(1000, 4, 1000)).toBe(laneWidth(1000, 4, 1000));
  });

  it('fits the content (or a default length) in the visible lanes, long timelines included', () => {
    const vis = 1200;
    for (const end of [30, 900, 30 * 60 * 30, 30 * 60 * 60 * 3]) {
      const z = fitZoom(end, vis, 30);
      expect(end * z).toBeLessThanOrEqual(vis);
      expect(end * z).toBeGreaterThan(vis * 0.9);
    }
    expect(fitZoom(0, vis, 30) * 30 * 30).toBeLessThanOrEqual(vis); // empty: 30 seconds
    expect(MIN_ZOOM).toBeLessThan(1200 / (30 * 60 * 60 * 3));
    // The ruler still has room for its labels when hours fit in view.
    expect(rulerStep(fitZoom(30 * 60 * 60 * 3, vis, 30), 30) * fitZoom(30 * 60 * 60 * 3, vis, 30)).toBeGreaterThanOrEqual(70);
  });

  it('measures the content end', () => {
    const { ed, run, video } = editor();
    expect(contentEnd(ed.doc)).toBe(0);
    run({ type: 'addMedia', media: media('m1', 'video', 4) });
    run({ type: 'addClip', clip: { id: 'c1', trackId: video.id, mediaId: 'm1', start: 30, in: 0, out: 90 } });
    expect(contentEnd(ed.doc)).toBe(120);
  });
});

describe('snapping', () => {
  const targets = [0, 100, 250];
  it('snaps a start or an end to the nearest target within the threshold', () => {
    expect(snapStart(103, 50, targets, 5, false)).toEqual({ start: 100, snapAt: 100 });
    expect(snapStart(197, 50, targets, 5, false)).toEqual({ start: 200, snapAt: 250 }); // its end meets 250
    expect(snapStart(150, 20, targets, 5, false)).toEqual({ start: 150, snapAt: null });
    expect(snapStart(3, 20, targets, 5, false)).toEqual({ start: 0, snapAt: 0 });
  });
  it('puts the first clip on an empty track at 0', () => {
    expect(snapStart(480, 50, targets, 5, true)).toEqual({ start: 0, snapAt: 0 });
  });
});

describe('drop targets', () => {
  it('takes video only on video tracks and audio only on audio tracks', () => {
    const { ed } = editor();
    const byKind = Object.fromEntries(ed.doc.tracks.map((t) => [t.kind, t]));
    expect(acceptsMedia(byKind.video, 'video')).toBe(true);
    expect(acceptsMedia(byKind.audio, 'video')).toBe(false);
    expect(acceptsMedia(byKind.captions, 'video')).toBe(false);
    expect(acceptsMedia(byKind.audio, 'audio')).toBe(true);
    expect(acceptsMedia(byKind.video, 'audio')).toBe(false);
    expect(acceptsMedia(byKind.captions, 'audio')).toBe(false);
  });
});

describe('range comments', () => {
  it('keep the range picked: on one clip inside it, across clips from the start clip to the end clip', () => {
    const { ed, run, video } = editor();
    run({ type: 'addMedia', media: media('m1', 'video', 8) });
    run({ type: 'addClip', clip: { id: 'a', trackId: video.id, mediaId: 'm1', start: 0, in: 30, out: 90 } });
    run({ type: 'addClip', clip: { id: 'b', trackId: video.id, mediaId: 'm1', start: 60, in: 0, out: 60 } });
    // Inside one clip: clip time is used.
    expect(noteRange(ed.doc, 10, 40)).toEqual({ clipId: 'a', at: 40, end: 70 });
    // Dragged right to left: same range.
    expect(noteRange(ed.doc, 40, 10)).toEqual({ clipId: 'a', at: 40, end: 70 });
    // Across two clips: the start on the first, the end on the second (no clamp).
    expect(noteRange(ed.doc, 50, 100)).toEqual({ clipId: 'a', at: 80, endClipId: 'b', end: 40 });
    // Nothing under it: on the timeline itself.
    expect(noteRange(ed.doc, 200, 220)).toEqual({ clipId: '', at: 200, end: 220 });
    // The comment it makes is valid in the core and spans the whole range.
    const r = noteRange(ed.doc, 50, 100);
    run({ type: 'addComment', comment: { id: 'k', ...r, text: 'tighten' } });
    expect(notePlace(ed.doc.clips, ed.doc.comments[0])).toEqual({ start: 50, end: 100 });
  });
});

describe('import into an empty timeline', () => {
  it('places files in order from 0, videos on video and audio on audio, as one undo step', () => {
    const { ed, run, video, audio } = editor();
    const items = [media('v1', 'video', 2), media('s1', 'audio', 1), media('v2', 'video', 3)];
    const commands = [...items.map((m) => ({ type: 'addMedia' as const, media: m }))];
    commands.push(...(placeOnEmptyTimeline(ed.doc, items, (m) => Math.round(m.probe.durationSec * 30)) as never[]));
    run({ type: 'batch', label: 'Imported 3 files to the timeline', commands });
    const clips = ed.doc.clips.map((c) => ({ media: c.mediaId, track: c.trackId, start: c.start }));
    expect(clips).toEqual([
      { media: 'v1', track: video.id, start: 0 },
      { media: 's1', track: audio.id, start: 0 },
      { media: 'v2', track: video.id, start: 60 },
    ]);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips).toHaveLength(0);
    expect(ed.doc.media).toHaveLength(0);
  });

  it('leaves a timeline that has clips alone', () => {
    const { ed, run, video } = editor();
    run({ type: 'addMedia', media: media('v1', 'video', 2) });
    run({ type: 'addClip', clip: { id: 'c', trackId: video.id, mediaId: 'v1', start: 0, in: 0, out: 60 } });
    expect(placeOnEmptyTimeline(ed.doc, [media('v2', 'video', 1)], () => 30)).toEqual([]);
  });

  it('adds an audio track when there is none', () => {
    const { ed, run, audio } = editor();
    run({ type: 'removeTrack', trackId: audio.id });
    const cmds = placeOnEmptyTimeline(ed.doc, [media('s1', 'audio', 1)], () => 30);
    expect(cmds.map((c) => c.type)).toEqual(['addTrack', 'addClip']);
  });
});
