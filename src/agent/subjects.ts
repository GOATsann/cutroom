import { checkSubjects, clearSpot, shortTime, subjectAsks, type ClipTransform, type Doc, type FaceAsk, type FaceBox, type PixelBox, type SubjectOptions } from '../core';

/**
 * The "covers the subject" check for agents (core/subjectCheck.ts): after run_script (the
 * clips it changed) and with render_preview (the range), the captions, titles, stickers and
 * pictures-in-picture that sit over a face, each with a clear spot to move it to in one call. The app's
 * face finder (src/main/subject/) reads the frames in the background; what it has not read in time is
 * counted as pending (render_preview checks again).
 */

/** Where the faces come from (the app's SubjectService; absent in the headless server). */
export interface SubjectSource {
  faces(asks: readonly FaceAsk[], waitMs: number): Promise<Map<string, FaceBox[] | null>>;
  /** Why the check is off for now, or null. */
  readonly unavailable: string | null;
}

const box = (b: PixelBox) => ({ x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 });

export interface SubjectIssueInfo {
  clip: string;
  track: string;
  kind: string;
  text?: string;
  /** Timeline frame, and the same as a time. */
  at: number;
  time: string;
  message: string;
  /** The share of the face covered (0 to 1). */
  share: number;
  face: { x: number; y: number; width: number; height: number };
  box: { x: number; y: number; width: number; height: number };
  /** The nearest place clear of faces, unsafe areas and other text: cutroom.setFrame(clip, { transform }) moves it there. */
  clearSpot?: { transform: ClipTransform; box: { x: number; y: number; width: number; height: number }; smaller?: true; call: string };
  /** The largest rectangle clear of faces, unsafe areas and other text (project pixels). */
  freeArea?: { x: number; y: number; width: number; height: number };
}

export interface SubjectReport {
  issues: SubjectIssueInfo[];
  /** Clips whose footage frames are still being looked at. */
  pending?: number;
  note: string;
}

export const SUBJECT_NOTE =
  'These clips cover a face in the footage. Move each one (its clearSpot.call does it in one step; or pick another empty area: sky, a wall, a table edge) unless the person asked for it there, then render_preview that moment and look.';
const PENDING_NOTE = 'Some footage is still being checked for faces: render_preview lists what it finds.';

/** The findings for a document (the timeline it shows), or null when there is nothing to say. */
export async function subjectReportFor(doc: Doc, source: SubjectSource | undefined, codes: ReadonlyMap<string, string>, opts: SubjectOptions, waitMs: number): Promise<SubjectReport | null> {
  if (!source) return null;
  const asks = subjectAsks(doc, opts);
  if (!asks.length) return null;
  const found = await source.faces(asks, waitMs);
  const lookup = (a: FaceAsk) => {
    if (!found.has(a.key)) return undefined;
    return found.get(a.key) ?? [];
  };
  const { issues, pending } = checkSubjects(doc, lookup, opts);
  if (!issues.length && !pending) return null;
  const fps = doc.settings.fps;
  const list = issues.map((i): SubjectIssueInfo => {
    const clip = doc.clips.find((c) => c.id === i.clipId);
    const text = clip?.shape ? '' : clip?.text?.trim() ?? '';
    const spot = clearSpot(doc, i.clipId, lookup);
    const t = spot?.transform;
    return {
      clip: i.clipId,
      track: clip ? codes.get(clip.trackId) ?? '?' : '?',
      kind: i.kind,
      ...(text ? { text: text.length > 80 ? `${text.slice(0, 79)}…` : text } : {}),
      at: i.at,
      time: shortTime(i.at, fps),
      message: i.message,
      share: i.share,
      face: box(i.face),
      box: box(i.box),
      ...(spot && t
        ? {
            clearSpot: {
              transform: t,
              box: box(spot.box),
              ...(spot.smaller ? { smaller: true as const } : {}),
              call: `await cutroom.setFrame(${JSON.stringify(i.clipId)}, { transform: { x: ${t.x}, y: ${t.y}, scale: ${t.scale} } })`,
            },
          }
        : {}),
      ...(spot?.freeArea ? { freeArea: box(spot.freeArea) } : {}),
    };
  });
  const off = pending && source.unavailable ? ` The face check is off on this computer right now (${source.unavailable}); look at the preview pictures yourself.` : '';
  return {
    issues: list,
    ...(pending ? { pending } : {}),
    note: `${list.length ? SUBJECT_NOTE : ''}${pending ? `${list.length ? ' ' : ''}${source.unavailable ? off.trim() : PENDING_NOTE}` : ''}`,
  };
}
