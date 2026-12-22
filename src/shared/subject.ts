import type { FaceAsk, FaceBox } from '../core';
import type { FaceTile } from '../core/faceModel';

/**
 * The "covers the subject" check, between its parts: the editor asks the main process for the
 * faces in some footage frames (`subject:faces`), the main process reads each frame small with ffmpeg
 * and hands its pixels to the locked face page (src/renderer/subject/page.ts) over a MessagePort.
 */

/** Main process to the face page. */
export type SubjectToPage = { kind: 'detect'; id: number; rgb: Uint8Array; width: number; height: number; tiles: FaceTile[] } | { kind: 'stop' };

/** The face page to the main process. */
export type SubjectFromPage = { kind: 'ready' } | { kind: 'faces'; id: number; faces: FaceBox[] } | { kind: 'fail'; id?: number; message: string };

/** The page's only bridge (its preload). */
export interface SubjectBridge {
  next(): Promise<SubjectToPage>;
  send(m: SubjectFromPage): void;
}

/** What the editor gets back for each ask: the faces (shares of the picture), or null when the frame could not be read. */
export interface SubjectFacesReply {
  key: string;
  faces: FaceBox[] | null;
}

/** The asks the editor may send at once. */
export const MAX_SUBJECT_ASKS = 24;

/** An ask from the editor, checked (null when it is not one). */
export function checkFaceAsk(v: unknown): FaceAsk | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.key !== 'string' || o.key.length > 5000 || typeof o.path !== 'string' || !o.path || o.path.length > 4096) return null;
  const num = (x: unknown, max: number) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max ? x : null);
  const seconds = num(o.seconds, 1e7);
  const width = num(o.width, 100_000);
  const height = num(o.height, 100_000);
  if (seconds === null || !width || !height) return null;
  return { key: o.key, path: o.path, still: o.still === true, seconds, width, height };
}
