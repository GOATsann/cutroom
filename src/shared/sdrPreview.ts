import { clipEnd } from '../core/time';
import type { Clip, MediaItem } from '../core/types';

/**
 * The preview's SDR copies of HDR files.
 *
 * The timeline works in SDR (Rec.709). A small SDR copy of each HDR file is made in the
 * background, one file at a time, by the one tone map (libplacebo: src/main/tonemap.ts) that an
 * SDR export and the filmstrips use too. Until a file's copy is ready, the preview shows a loading
 * state for its clips (the filmstrip frame, dimmed, "Preparing preview 40%"), never the HDR
 * picture. The export always reads the original.
 */

/** Where one HDR file's copy is. Files that are not HDR are never listed. */
export interface SdrPreviewState {
  /** The media path the page asked with. */
  path: string;
  /** "waiting": in the queue; "preparing": being made now; "ready": `proxy` plays; "failed": no picture can be shown. */
  status: 'waiting' | 'preparing' | 'ready' | 'failed';
  /** How far the copy is, 0 to 1 (never goes back). */
  done: number;
  /** The copy's path (ready only). */
  proxy?: string;
  /** Why there is no copy (failed only). */
  problem?: 'space' | 'failed';
}

/** All copies together, for the one overall line. */
export interface SdrPreviewSummary {
  /** HDR files asked for. */
  total: number;
  ready: number;
  failed: number;
  /** Seconds until every copy is made, or null while no speed has been measured. */
  etaSec: number | null;
  /** Files asked for that are still being looked at (HDR or not is not known yet). */
  checking: number;
}

export interface SdrPreviewUpdate {
  /** Counts up with every update: a page that gets two out of order keeps the later one. */
  seq: number;
  states: SdrPreviewState[];
  summary: SdrPreviewSummary;
}

/** At most this many files are asked for at a time (the rest of a huge bin waits its turn). */
export const SDR_PREVIEW_MAX_WANTED = 512;

/**
 * The order copies are made in: files of clips at or near the playhead first (nearest first), then
 * the other clips on the timeline (by distance too), then files that are only in the bin (in bin
 * order). Each path once. `skip`: files that cannot be read now.
 */
export function sdrPreviewOrder(doc: { media: readonly Pick<MediaItem, 'id' | 'path' | 'kind'>[]; clips: readonly Clip[] }, playhead: number, skip: (path: string) => boolean = () => false): string[] {
  const videos = new Map(doc.media.filter((m) => m.kind === 'video' && !skip(m.path)).map((m) => [m.id, m.path]));
  const distance = new Map<string, number>();
  for (const c of doc.clips) {
    const path = c.mediaId ? videos.get(c.mediaId) : undefined;
    if (!path) continue;
    const end = clipEnd(c);
    const d = playhead < c.start ? c.start - playhead : playhead >= end ? playhead - end + 1 : 0;
    if (d < (distance.get(path) ?? Number.POSITIVE_INFINITY)) distance.set(path, d);
  }
  const onTimeline = [...distance.entries()].sort((a, b) => a[1] - b[1]).map(([path]) => path);
  const seen = new Set(onTimeline);
  const binOnly: string[] = [];
  for (const path of videos.values()) {
    if (seen.has(path)) continue;
    seen.add(path);
    binOnly.push(path);
  }
  return [...onTimeline, ...binOnly].slice(0, SDR_PREVIEW_MAX_WANTED);
}

/** "about 4 min left", "about 30 s left", or "" while the time is not known. */
export function etaWords(etaSec: number | null): string {
  if (etaSec === null || !Number.isFinite(etaSec)) return '';
  if (etaSec < 50) return `about ${Math.max(10, Math.ceil(etaSec / 10) * 10)} s left`;
  return `about ${Math.max(1, Math.round(etaSec / 60))} min left`;
}

/** The one overall line, or "" when nothing is being made: "Preparing 3 of 12 clips · about 4 min left". */
export function sdrPreviewLine(s: Pick<SdrPreviewSummary, 'total' | 'ready' | 'failed' | 'etaSec'>): string {
  const left = s.total - s.ready - s.failed;
  if (left <= 0) return s.failed > 0 ? (s.failed === 1 ? "Couldn't prepare 1 clip's preview. Its picture can't be shown." : `Couldn't prepare ${s.failed} clips' previews. Their pictures can't be shown.`) : '';
  const eta = etaWords(s.etaSec);
  const n = Math.min(s.total, s.ready + s.failed + 1);
  return `Preparing ${n} of ${s.total} ${s.total === 1 ? 'clip' : 'clips'}${eta ? ` · ${eta}` : ''}`;
}
