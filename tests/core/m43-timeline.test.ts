import { describe, expect, it } from 'vitest';
import { followScroll } from '../../src/renderer/src/timelineMath';
import { LAYER_WINDOW, layerWindow, type Span } from '../../src/renderer/src/preview/layerWindow';

/** Following the playhead while it plays, and media elements only near the playhead. */

describe('following the playhead (followScroll)', () => {
  it('stays while the playhead is in view, and pages once it reaches the right edge', () => {
    expect(followScroll(500, 0, 1000, 1)).toBeNull();
    expect(followScroll(959, 0, 1000, 1)).toBeNull();
    // Within 40 px of the edge: a page, the playhead a tenth of the way in.
    expect(followScroll(961, 0, 1000, 1)).toBe(861);
    expect(followScroll(5000, 0, 1000, 1)).toBe(4900);
    // Left of the view (a jump back while playing): to a tenth of the way in, never before 0.
    expect(followScroll(300, 2000, 1000, 1)).toBe(200);
    expect(followScroll(50, 2000, 1000, 1)).toBe(0);
  });

  it('playing backwards pages the other way', () => {
    expect(followScroll(2030, 2000, 1000, -1)).toBe(1130);
    expect(followScroll(2500, 2000, 1000, -2)).toBeNull();
    expect(followScroll(3500, 2000, 1000, -1)).toBe(2600);
  });

  it('a narrow view uses 5% of its width as the edge, and no view never scrolls', () => {
    expect(followScroll(390, 0, 400, 1)).toBe(350);
    expect(followScroll(379, 0, 400, 1)).toBeNull();
    expect(followScroll(100, 0, 0, 1)).toBeNull();
  });
});

describe('media elements near the playhead only (layerWindow)', () => {
  const fps = 30;
  /** n touching clips of `len` frames. */
  const clips = (n: number, len: number): Span[] => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, from: i * len, to: (i + 1) * len }));

  it('takes the clip under the playhead, a few seconds before and the next seconds after', () => {
    const spans = clips(100, 60); // 2 s each
    const w = layerWindow(spans, 1000, fps, new Set());
    // 3 s before (frames 910-1000) and 8 s after (to 1240).
    expect([...w].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))).toEqual(['c15', 'c16', 'c17', 'c18', 'c19', 'c20']);
    expect(w.has('c16')).toBe(true); // under the playhead
  });

  it('keeps an element it made while its clip is within twice the distance (no churn at a cut), then drops it', () => {
    const spans = clips(100, 60);
    const first = layerWindow(spans, 1000, fps, new Set());
    const later = layerWindow(spans, 1100, fps, first);
    expect(later.has('c15')).toBe(true); // 4.7 s behind now: kept (a new window would not take it)
    expect(layerWindow(spans, 1100, fps, new Set()).has('c15')).toBe(false);
    const far = layerWindow(spans, 2000, fps, later);
    expect(far.has('c15')).toBe(false);
  });

  it('backwards, the long side is before the playhead', () => {
    const spans = clips(100, 60);
    const w = layerWindow(spans, 1000, fps, new Set(), true);
    expect(w.has('c12')).toBe(true); // 8 s before
    expect(w.has('c19')).toBe(false); // more than 3 s after
  });

  it('never more than the cap, nearest first, so 3,000 tiny clips never make thousands of elements', () => {
    const spans = clips(3000, 2);
    const w = layerWindow(spans, 3000, fps, new Set());
    expect(w.size).toBe(LAYER_WINDOW.max);
    expect(w.has('c1500')).toBe(true);
    expect(w.has('c1499')).toBe(true);
    // Stacked clips under the playhead all count as nearest.
    const stacked: Span[] = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, from: 0, to: 100 }));
    expect(layerWindow([...stacked, ...clips(500, 2).map((s) => ({ ...s, from: s.from + 100, to: s.to + 100 }))], 50, fps, new Set()).has('s9')).toBe(true);
  });

  it('a crossfade lead (a clip showing before its start) counts from where it shows', () => {
    expect(layerWindow([{ id: 'x', from: 980, to: 2000 }], 750, fps, new Set()).has('x')).toBe(true); // shows in 7.7 s
    expect(layerWindow([{ id: 'x', from: 1000, to: 2000 }], 750, fps, new Set()).has('x')).toBe(false); // 8.3 s
    expect(layerWindow([{ id: 'x', from: 980, to: 2000 }], 600, fps, new Set(), false, { ...LAYER_WINDOW, aheadSec: 13 }).has('x')).toBe(true);
  });
});
