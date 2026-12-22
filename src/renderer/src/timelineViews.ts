import { activeTimelineId, type Doc } from '../../core';

/**
 * Each timeline remembers its own view (zoom, and where its lanes are scrolled to): leave Main at
 * some zoom, press Fit on "Hook B", come back, and Main is exactly as you left it. Kept in memory
 * for the session (one store per open project), never in the project file: a view is not an edit,
 * so it never makes an undo step or marks the project changed.
 */
export interface TimelineView {
  /** Pixels per frame. */
  zoom: number;
  /** Horizontal scroll of the lanes, in pixels. */
  left: number;
  /** Vertical scroll through the tracks, in pixels. */
  top: number;
}

/** Whose view the shown timeline uses: Claude's version (a proposal) shares its timeline's, so Yours/Claude's never jumps. */
export function viewKey(doc: Pick<Doc, 'activeTimeline' | 'timelines'>): string {
  const id = activeTimelineId(doc);
  return doc.timelines?.find((t) => t.id === id)?.proposal?.of ?? id;
}

export class TimelineViews {
  private readonly views = new Map<string, TimelineView>();

  get(key: string): TimelineView | undefined {
    const v = this.views.get(key);
    return v ? { ...v } : undefined;
  }

  /** The shown timeline's view moved (a zoom, a scroll). */
  set(key: string, view: TimelineView): void {
    this.views.set(key, { ...view });
  }

  /** Change part of a timeline's view (one it has, or `base` for one seen the first time). */
  update(key: string, patch: Partial<TimelineView>, base: TimelineView): void {
    this.views.set(key, { ...(this.views.get(key) ?? base), ...patch });
  }

  /** A duplicated timeline starts with the view of the one it was copied from. */
  copy(from: string, to: string): void {
    const v = this.views.get(from);
    if (v && !this.views.has(to)) this.views.set(to, { ...v });
  }

  /** A new frame rate keeps every timeline's scale in seconds (zoom is pixels per frame). */
  scaleZoom(factor: number, clamp: (z: number) => number): void {
    if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
    for (const [k, v] of this.views) this.views.set(k, { ...v, zoom: clamp(v.zoom * factor) });
  }

  /**
   * Showing timeline `key`: the view it had when you left it. One seen the first time keeps the
   * view of the timeline you came from (`current`); an empty one starts at Fit (`fitZoom`, at the start).
   */
  enter(key: string, current: TimelineView, first: { empty: boolean; fitZoom: number }): TimelineView {
    const saved = this.views.get(key);
    const view = saved ?? (first.empty ? { zoom: first.fitZoom, left: 0, top: 0 } : { ...current });
    this.views.set(key, { ...view });
    return { ...view };
  }
}
