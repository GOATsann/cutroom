import { applyCommand } from './apply';
import type { CommandBody } from './commands';
import { nextTrackName } from './editor';
import { newId } from './ids';
import { clipEnd, clipLength, secondsToFrames } from './time';
import type { Clip, Doc, MediaItem, Track } from './types';

/** Files one sync listens to at most. */
export const SYNC_MAX_FILES = 12;

/** Why a clip can't be lined up by its sound. */
export type SyncSkip = 'noSound' | 'speed';

/**
 * The clips a sync can use, of those selected: each with sound, at normal speed. A separate audio
 * clip stands for its picture (they move together). `media`: their files, the anchor's first.
 */
export function syncClips(doc: Doc, clipIds: readonly string[], anchorId: string): { clips: Clip[]; media: MediaItem[]; skipped: { clipId: string; why: SyncSkip }[] } {
  const byId = new Map(doc.clips.map((c) => [c.id, c]));
  const lead = (id: string): Clip | undefined => {
    const c = byId.get(id);
    return c?.linkedTo ? (byId.get(c.linkedTo) ?? c) : c;
  };
  const clips: Clip[] = [];
  const media: MediaItem[] = [];
  const skipped: { clipId: string; why: SyncSkip }[] = [];
  const seen = new Set<string>();
  for (const id of [anchorId, ...clipIds]) {
    const c = lead(id);
    if (!c || seen.has(c.id)) continue;
    seen.add(c.id);
    const m = c.mediaId ? doc.media.find((x) => x.id === c.mediaId) : undefined;
    if (!m || m.kind === 'image' || !m.probe.hasAudio) skipped.push({ clipId: c.id, why: 'noSound' });
    else if (c.reverse || c.hold || c.curve || clipLength(c) !== c.out - c.in) skipped.push({ clipId: c.id, why: 'speed' });
    else {
      clips.push(c);
      if (!media.some((x) => x.id === m.id)) media.push(m);
    }
  }
  return { clips, media, skipped };
}

export interface SyncPlan {
  /** Empty when every clip was already in place. */
  commands: CommandBody[];
  /** Clips that were lined up (moved or already right), without the anchor. */
  synced: string[];
  /** Clips whose sound matched nothing: they stay where they are. */
  unmatched: string[];
  /** Clips that would lie wholly before the start of the timeline: they stay where they are. */
  outside: string[];
  /** Frames cut off the start of clips that began before the timeline does (drag the clip's start to get them back). */
  trimmed: number;
}

/**
 * Line clips up by their sound. The anchor stays where it is and the others move to it; a clip that would
 * cover another one goes to a free track of its kind, or a new one. A recording that began before
 * the timeline does has its start trimmed, except when nothing else is on the timeline: then all of
 * them move right together, so nothing is cut.
 * `startsAt`: per media id, where its recording starts on the clock of the anchor's (seconds), null when unknown.
 */
export function planSync(doc: Doc, clips: readonly Clip[], anchorId: string, startsAt: ReadonlyMap<string, number | null>, makeId: (prefix: string) => string = newId): SyncPlan {
  const fps = doc.settings.fps;
  const anchor = clips.find((c) => c.id === anchorId);
  const plan: SyncPlan = { commands: [], synced: [], unmatched: [], outside: [], trimmed: 0 };
  if (!anchor) return plan;
  const target = new Map<string, number>([[anchor.id, anchor.start]]);
  for (const c of clips) {
    if (c.id === anchor.id) continue;
    const at = startsAt.get(c.mediaId!);
    if (at === null || at === undefined) plan.unmatched.push(c.id);
    // Where the anchor's recording starts, then where this one does, then this clip's part of it.
    else target.set(c.id, anchor.start - anchor.in + Math.round(secondsToFrames(at, fps)) + c.in);
  }

  let work = doc;
  const run = (body: CommandBody) => {
    work = applyCommand(work, body, { commandId: 'sync', author: anchor.editedBy, timestamp: '' });
    plan.commands.push(body);
  };
  const follows = (c: Clip) => (c.linkedTo !== undefined && target.has(c.linkedTo)) || (c.caption !== undefined && target.has(c.caption.clip));
  const early = Math.min(...target.values());
  if (early < 0) {
    if (doc.clips.every((c) => target.has(c.id) || follows(c))) for (const [id, start] of target) target.set(id, start - early);
    else {
      for (const [id, start] of [...target]) {
        if (start >= 0) continue;
        const c = doc.clips.find((x) => x.id === id)!;
        if (start + clipLength(c) <= 0) {
          target.delete(id);
          plan.outside.push(id);
          continue;
        }
        run({ type: 'trimClip', clipId: id, edge: 'start', delta: -start });
        plan.trimmed = Math.max(plan.trimmed, -start);
        target.set(id, 0);
      }
    }
  }
  plan.synced = [...target.keys()].filter((id) => id !== anchor.id);

  // What moves: the clips and their separate audio (captions follow their clip by themselves).
  const starts = new Map<string, number>();
  for (const [id, start] of target) {
    const c = work.clips.find((x) => x.id === id)!;
    if (c.start === start) continue;
    starts.set(id, start);
    for (const f of work.clips) if (f.linkedTo === id) starts.set(f.id, f.start + start - c.start);
  }
  if (!starts.size) return plan;
  const placed = work.clips.filter((c) => !starts.has(c.id) && !(c.caption && starts.has(c.caption.clip)));
  const free = (trackId: string, start: number, length: number) => !placed.some((c) => c.trackId === trackId && c.start < start + length && start < clipEnd(c));
  const moves: { clipId: string; trackId: string; start: number }[] = [];
  const tracks = [...work.tracks];
  for (const [id, start] of [...starts].sort((a, b) => a[1] - b[1])) {
    const c = work.clips.find((x) => x.id === id)!;
    const own = tracks.findIndex((t) => t.id === c.trackId);
    const kind = tracks[own].kind;
    let trackId = [c.trackId, ...tracks.filter((t) => t.kind === kind).map((t) => t.id)].find((t) => free(t, start, clipLength(c)));
    if (!trackId) {
      const track: Track = { id: makeId('track'), name: nextTrackName(tracks, kind), kind, autoName: true };
      tracks.splice(own, 0, track);
      run({ type: 'addTrack', track, index: own });
      trackId = track.id;
    }
    placed.push({ ...c, trackId, start });
    moves.push({ clipId: id, trackId, start });
  }
  run({ type: 'moveClips', moves });
  return plan;
}
