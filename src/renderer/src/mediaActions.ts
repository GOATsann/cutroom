/**
 * What the Media panel does to the project, as commands: add files to the timeline (one, or several
 * one after the other) and remove files from the project. Pure: the app dispatches what these
 * return, and a unit test runs them against the editor.
 */
import { clipEnd, mediaUseRefusal, newId as coreNewId, nextTrackName, type Clip, type CommandBody, type Doc, type MediaItem, type Track, type TrackKind } from '../../core';
import { rippleInsert } from './placement';
import { acceptsMedia, defaultLength, insertIndexFor } from './timelineMath';

function trackEnd(doc: Doc, trackId: string): number {
  return doc.clips.filter((c) => c.trackId === trackId).reduce((end, c) => Math.max(end, clipEnd(c)), 0);
}

export interface AddMediaPlan {
  /** In order; one undo step when dispatched as one batch. */
  commands: CommandBody[];
  /** The new clips, in the order the files were given. */
  clipIds: string[];
  /** The files that were added, in order. */
  media: MediaItem[];
  /** Set when the files went in after a clip that was in the way of the drop. */
  insert?: { after: Clip; moved: number };
}

/**
 * Add files from Media to the timeline, in the order given, one after the other.
 *
 * Without a place ("Add to timeline"), each goes at the end of the first track of its kind (a new
 * track when there is none). With a track and a frame (a drop), the files that fit that track go
 * exactly there, end to end; on a spot that is taken they go right after the clip they were dropped
 * on and the later clips on that track move right by their whole length. Files of the other kind (a
 * song dragged with the videos) go to the end of the first track of their kind.
 */
export function addMediaPlan(doc: Doc, mediaIds: readonly string[], o: { trackId?: string; atFrame?: number; newId?: (prefix: string) => string } = {}): AddMediaPlan | null {
  const id = o.newId ?? coreNewId;
  const files = mediaIds.map((m) => doc.media.find((x) => x.id === m)).filter((m): m is MediaItem => Boolean(m) && !m!.animation?.placeholder);
  if (!files.length) return null;
  const fps = doc.settings.fps;
  const commands: CommandBody[] = [];
  const dropTrack = o.trackId ? doc.tracks.find((t) => t.id === o.trackId) : undefined;
  // One file keeps going where it was dropped (the timeline lit up only tracks that take it).
  const fits = (m: MediaItem, t: Track) => files.length === 1 || acceptsMedia(t, m.kind);
  // The tracks as they will be once the tracks made here are in (a project can lack both kinds).
  const tracks = [...doc.tracks];
  const trackFor = (m: MediaItem): Track => {
    if (dropTrack && fits(m, dropTrack)) return dropTrack;
    const kind: TrackKind = m.kind === 'audio' ? 'audio' : 'video';
    const have = tracks.find((t) => t.kind === kind);
    if (have) return have;
    const track: Track = { id: id('track'), name: nextTrackName(tracks, kind), kind, autoName: true };
    const index = insertIndexFor(tracks, kind);
    commands.push({ type: 'addTrack', track, index });
    tracks.splice(index, 0, track);
    return track;
  };
  // Group by the track each file goes on, keeping the order of the list.
  const groups = new Map<string, { track: Track; files: MediaItem[] }>();
  for (const m of files) {
    const track = trackFor(m);
    const g = groups.get(track.id) ?? { track, files: [] };
    g.files.push(m);
    groups.set(track.id, g);
  }
  const clipOf = new Map<MediaItem, string>();
  let insert: AddMediaPlan['insert'];
  const adds: CommandBody[] = [];
  for (const g of groups.values()) {
    const lengths = g.files.map((m) => defaultLength(m, fps));
    const total = lengths.reduce((a, b) => a + b, 0);
    const wanted = g.track === dropTrack && o.atFrame !== undefined ? o.atFrame : trackEnd(doc, g.track.id);
    const hit = rippleInsert(doc.clips.filter((c) => c.trackId === g.track.id), wanted, total);
    if (hit?.moves.length) commands.push({ type: 'moveClips', moves: hit.moves });
    if (hit && g.track === dropTrack) insert = { after: hit.after, moved: hit.moves.length };
    let start = hit?.start ?? wanted;
    g.files.forEach((m, i) => {
      const clipId = id('clip');
      clipOf.set(m, clipId);
      // New footage from Media takes a template's house styles (a paste never does).
      adds.push({ type: 'addClip', clip: { id: clipId, trackId: g.track.id, mediaId: m.id, start, in: 0, out: lengths[i] }, house: true });
      start += lengths[i];
    });
  }
  // The clips are added in the list's order, whichever track each is on.
  const order = new Map(files.map((m, i) => [clipOf.get(m)!, i]));
  adds.sort((a, b) => (a.type === 'addClip' && b.type === 'addClip' ? order.get(a.clip.id)! - order.get(b.clip.id)! : 0));
  commands.push(...adds);
  return { commands, clipIds: files.map((m) => clipOf.get(m)!), media: files, ...(insert ? { insert } : {}) };
}

export interface RemoveMediaPlan {
  /** The files that can go (no timeline uses them), in the order given. */
  removed: MediaItem[];
  /** The command that removes them (one undo step), or null when none can go. */
  command: CommandBody | null;
  /** The files that stay, each with why: which timelines use it and how many clips (the core's words). */
  kept: { media: MediaItem; why: string }[];
}

/**
 * Remove files from the project (never from the disk). A file that a clip on ANY timeline still
 * uses stays, and the plan says which timelines use it and how many clips; the others go in one
 * undo step. `label` is the History line of a removal of several files.
 */
export function removeMediaPlan(doc: Doc, mediaIds: readonly string[], label: (count: number) => string): RemoveMediaPlan {
  const removed: MediaItem[] = [];
  const kept: RemoveMediaPlan['kept'] = [];
  for (const mediaId of new Set(mediaIds)) {
    const media = doc.media.find((m) => m.id === mediaId);
    if (!media) continue;
    const why = mediaUseRefusal(doc, mediaId);
    if (why) kept.push({ media, why });
    else removed.push(media);
  }
  const commands: CommandBody[] = removed.map((m) => ({ type: 'removeMedia', mediaId: m.id }));
  const command: CommandBody | null = commands.length === 0 ? null : commands.length === 1 ? commands[0] : { type: 'batch', label: label(commands.length), commands };
  return { removed, command, kept };
}
