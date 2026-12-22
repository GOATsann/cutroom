import { describe, expect, it } from 'vitest';
import { TimelineViews, viewKey } from '../../src/renderer/src/timelineViews';
import { clampZoom } from '../../src/renderer/src/timelineMath';
import type { Doc } from '../../src/core';

/** Each timeline remembers its own view (zoom and scroll) for the session. */
describe('per-timeline views', () => {
  const at = (zoom: number, left = 0, top = 0) => ({ zoom, left, top });

  it('gives back the view a timeline had when you left it', () => {
    const v = new TimelineViews();
    v.set('main', at(4));
    v.update('main', { zoom: 7 }, at(4));
    v.update('main', { left: 900, top: 60 }, at(7));
    // Over to Hook B (empty, seen the first time): it starts at Fit, at the start.
    expect(v.enter('hookB', v.get('main')!, { empty: true, fitZoom: 1.5 })).toEqual(at(1.5, 0, 0));
    v.update('hookB', { zoom: 2 }, at(1.5));
    // Back to Main: exactly as it was.
    expect(v.enter('main', v.get('hookB')!, { empty: false, fitZoom: 0.5 })).toEqual(at(7, 900, 60));
    // And Hook B kept its own.
    expect(v.enter('hookB', v.get('main')!, { empty: true, fitZoom: 1.5 })).toEqual(at(2, 0, 0));
  });

  it('a timeline seen the first time with clips keeps the view you came from; a copy starts with its source view', () => {
    const v = new TimelineViews();
    v.set('main', at(6, 300, 0));
    expect(v.enter('agentMade', v.get('main')!, { empty: false, fitZoom: 1 })).toEqual(at(6, 300, 0));
    v.copy('main', 'copy');
    expect(v.get('copy')).toEqual(at(6, 300, 0));
    // A copy never overwrites a view the timeline already has.
    v.set('other', at(2));
    v.copy('main', 'other');
    expect(v.get('other')).toEqual(at(2));
  });

  it('returns copies: changing a returned view never changes the stored one', () => {
    const v = new TimelineViews();
    v.set('main', at(4, 10, 0));
    v.get('main')!.left = 999;
    v.enter('main', at(1), { empty: true, fitZoom: 1 }).zoom = 50;
    expect(v.get('main')).toEqual(at(4, 10, 0));
  });

  it('a new frame rate keeps every timeline at the same seconds per pixel', () => {
    const v = new TimelineViews();
    v.set('main', at(4, 100));
    v.set('b', at(10));
    v.scaleZoom(30 / 60, clampZoom);
    expect(v.get('main')).toEqual(at(2, 100));
    expect(v.get('b')).toEqual(at(5));
    v.scaleZoom(Number.NaN, clampZoom);
    expect(v.get('b')).toEqual(at(5));
  });

  it("Claude's version shares the view of the timeline it was made from", () => {
    const timelines = [
      { id: 'main', name: 'Main' },
      { id: 'tl_b', name: 'Hook B' },
      { id: 'p1', name: 'Hook B', proposal: { of: 'tl_b', by: { kind: 'agent', name: 'Claude' }, createdAt: 0, changes: [] } },
    ] as unknown as Doc['timelines'];
    expect(viewKey({ timelines, activeTimeline: 'p1' })).toBe('tl_b');
    expect(viewKey({ timelines, activeTimeline: 'tl_b' })).toBe('tl_b');
    expect(viewKey({ timelines, activeTimeline: undefined })).toBe('main');
    expect(viewKey({ timelines: undefined, activeTimeline: undefined })).toBe('main');
  });
});
