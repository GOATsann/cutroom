import { createHash } from 'node:crypto';
import { activeTimelineId, timelineData, timelineList, type Doc } from '../core';
import type { ProjectSnapshot } from './service';

/** How many versions are remembered. A script based on an older one is refused, as any change was before. */
const KEEP = 400;

interface Seen {
  /** The timeline the person saw; null when it was not the same one at every read of this version (switching makes no new version). */
  shown: string | null;
  settings: string;
  kit: string;
  media: ReadonlyMap<string, string>;
  timelines: ReadonlyMap<string, string>;
}

const hash = (value: unknown): string => createHash('sha1').update(JSON.stringify(value) ?? '').digest('base64');

function look(doc: Doc): Seen {
  return {
    shown: activeTimelineId(doc),
    settings: hash(doc.settings),
    kit: hash(doc.kit),
    media: new Map(doc.media.map((m) => [m.id, hash(m)])),
    timelines: new Map(timelineList(doc).map((t) => [t.id, hash([t.name, t.proposal, timelineData(doc, t.id)])])),
  };
}

const same = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) => a.size === b.size && [...a].every(([id, h]) => b.get(id) === h);
const sameContent = (a: Seen, b: Seen) => a.settings === b.settings && a.kit === b.kit && same(a.timelines, b.timelines) && same(a.media, b.media);

/**
 * What each timeline was at the versions agents read, so a script based on an older version still runs
 * when the change was somewhere else: helper agents that each edit their own timeline do not refuse
 * each other's scripts. Snapshots come from the window as copies, so they are compared by content.
 * A version this never saw counts as changed.
 */
export class ReadVersions {
  private project: string | null = null;
  private readonly seen = new Map<number, Seen>();

  /** Remember the project as it is now. */
  note(snap: Pick<ProjectSnapshot, 'file' | 'projectId'>): void {
    if (snap.projectId !== this.project) {
      this.seen.clear();
      this.project = snap.projectId;
    }
    // One timeline: every change is a change of it, so there is nothing to tell apart.
    if (timelineList(snap.file.doc).length < 2) return;
    const v = snap.file.version;
    const now = look(snap.file.doc);
    const had = this.seen.get(v);
    if (had && sameContent(had, now)) {
      if (had.shown !== now.shown) had.shown = null;
      return;
    }
    // The same number with other content: the file was put back to an older one (a headless server keeps
    // its project id then), so what was read before says nothing any more.
    if (had) this.seen.clear();
    this.seen.set(v, now);
    for (const old of this.seen.keys()) {
      if (this.seen.size <= KEEP) break;
      this.seen.delete(old);
    }
  }

  /**
   * Whether a script read at `version` can still run now on `timeline` (left out: the one the person
   * sees, which must be the same one): that timeline, the media files on it, and the project's settings
   * and kit are as they were. Other media may come and change (an animation that finished rendering).
   */
  unchanged(version: number, snap: ProjectSnapshot, timeline?: string): boolean {
    const [then, now] = this.pair(version, snap);
    if (!then || !now) return false;
    // (Switching what the person sees is no new version, so the timeline shown now is read from the project.)
    const shown = activeTimelineId(snap.file.doc);
    if (!timeline && then.shown !== shown) return false;
    if (then.settings !== now.settings || then.kit !== now.kit) return false;
    const id = timeline ?? shown;
    if (!this.sameTimeline(version, snap, id)) return false;
    return (timelineData(snap.file.doc, id)?.clips ?? []).every((c) => !c.mediaId || then.media.get(c.mediaId) === now.media.get(c.mediaId));
  }

  /** Whether this timeline is as it was at `version` (or is new since in both: made by the script itself). */
  sameTimeline(version: number, snap: ProjectSnapshot, id: string): boolean {
    const [then, now] = this.pair(version, snap);
    return Boolean(then && now) && then!.timelines.get(id) === now!.timelines.get(id);
  }

  private pair(version: number, snap: ProjectSnapshot): [Seen | undefined, Seen | undefined] {
    return snap.projectId === this.project ? [this.seen.get(version), this.seen.get(snap.file.version)] : [undefined, undefined];
  }
}
