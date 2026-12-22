import type { CommandBody } from './commands';
import { nextTrackName } from './editor';
import { newId } from './ids';
import { freshRangeIds } from './ranges';
import type { Doc, Track } from './types';

/**
 * Duplicate clips onto new tracks: for each source track, a new track of the
 * same kind directly above it, holding copies at the same times. One command
 * (one undo step) built from addTrack and addClip, so an agent can do the same.
 * Comments are not copied. Returns null when no clip ids match.
 */
export function duplicateToNewTracks(doc: Doc, clipIds: readonly string[], makeId: (prefix: string) => string = newId): CommandBody | null {
  const clips = doc.clips.filter((c) => clipIds.includes(c.id));
  if (clips.length === 0) return null;
  const commands: CommandBody[] = [];
  const tracks: Track[] = [...doc.tracks];
  const newTrackFor = new Map<string, string>();
  // Top to bottom, so each new track lands right above its source.
  for (const source of doc.tracks) {
    if (!clips.some((c) => c.trackId === source.id)) continue;
    const track: Track = { id: makeId('track'), name: nextTrackName(tracks, source.kind), kind: source.kind, autoName: true };
    const index = tracks.findIndex((t) => t.id === source.id);
    tracks.splice(index, 0, track);
    commands.push({ type: 'addTrack', track, index });
    newTrackFor.set(source.id, track.id);
  }
  const ids = new Map(clips.map((c) => [c.id, makeId('clip')]));
  // The copies get edits of their own (an edit on part of a clip is not shared with its copy).
  for (const c of freshRangeIds(clips, makeId)) {
    const { editedBy: _by, linkedTo, ...rest } = c;
    // A copied sound stays linked only to the copy of its picture (when that was copied too).
    const link = linkedTo && ids.has(linkedTo) ? { linkedTo: ids.get(linkedTo)! } : {};
    commands.push({ type: 'addClip', clip: { ...rest, ...link, id: ids.get(c.id)!, trackId: newTrackFor.get(c.trackId)! } });
  }
  return { type: 'batch', label: `Duplicated ${clips.length} clip${clips.length > 1 ? 's' : ''} to new track${newTrackFor.size > 1 ? 's' : ''}`, commands };
}
