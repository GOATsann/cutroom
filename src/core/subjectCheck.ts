/**
 * The "covers the subject" check: which captions, titles, stickers and pictures-in-picture
 * sit over a face in the footage under them, and a clear spot to move each one to. Like the safe-zone
 * check (core/safeZoneCheck.ts, whose boxes it uses), Claude gets the list after its edits and with
 * render_preview, and the person sees a quiet note in the clip bar with "Move to a clear spot".
 *
 * TWO STEPS, so this file stays pure. subjectAsks() lists the footage frames to look at (a few per
 * clip: its start, middle and end, and its position keyframes; at most MAX_SAMPLES); the app reads each
 * one small and finds the faces in it (src/main/subject/, in the background, one at a time, cached).
 * checkSubjects() and clearSpot() then work from a lookup of those faces: a frame not looked at yet is
 * "pending", never a pass.
 *
 * THE FOOTAGE UNDER A CLIP. Upper tracks draw above lower ones, so under a caption or title is every
 * video clip on a lower track at that moment (the top two are read); under a picture-in-picture, the
 * video on the tracks below it. A face is found in the footage's own picture and placed where that clip
 * shows it (its transform and crop at that frame). Rotated footage is not checked.
 *
 * WHAT COUNTS. A face counts when the clip's box covers at least MIN_FACE_SHARE of it; tiny faces (a
 * crowd far away) do not count.
 *
 * THE CLEAR SPOT. The frame is cut into a grid; cells under a face (with room for hair and chin), in a
 * platform's unsafe area (or near the edge when no safe zones apply) and under the other text and
 * pictures on screen at the same time are taken. The clip's box goes to the nearest place where it
 * fits on free cells for every sampled moment, at its size or a little smaller. The largest free
 * rectangle is reported too.
 */
import { DEFAULT_TRANSFORM, type ClipTransform } from './frame';
import type { FaceBox } from './faceModel';
import { TRANSFORM_PROPS, hasKeys } from './keyframes';
import { clipPlacementAt, shortTime } from './ranges';
import { safeCheckFrames, safeItemBox, safeItemKind, type PixelBox, type SafeItemKind } from './safeZoneCheck';
import { activePlatforms, unsafeAreas, zoneSet } from './safeZones';
import { clipEnd, sourceSeconds } from './time';
import type { Clip, Doc, Track } from './types';

/** A footage frame to look for faces in. `key` names it (the same frame of the same file, the same key). */
export interface FaceAsk {
  key: string;
  path: string;
  /** A still picture (an image): its only frame. */
  still: boolean;
  /** Where in the file (seconds; 0 for a still). */
  seconds: number;
  /** The picture's size (the probe's). */
  width: number;
  height: number;
}

/** What the app has found in a frame: its faces, or undefined while it is not read yet. */
export type FaceLookup = (ask: FaceAsk) => readonly FaceBox[] | undefined;

export type SubjectKind = 'face';

export interface SubjectIssue {
  clipId: string;
  kind: SafeItemKind;
  /** The timeline frame where it covers the most. */
  at: number;
  /** The clip's box then (project pixels). */
  box: PixelBox;
  subject: SubjectKind;
  /** The face's box there (project pixels). */
  face: PixelBox;
  /** The share of the face the clip covers (0 to 1). */
  share: number;
  /** For Claude: 'Title "Day 1" covers a face at 0:03 (62% of the face)'. */
  message: string;
  /** For the clip bar: "Covers a face at 0:03". */
  note: string;
}

export interface ClearSpot {
  /** The clip's transform there (set it with setClipFrame / cutroom.setFrame). */
  transform: ClipTransform;
  /** The clip's box there (project pixels). */
  box: PixelBox;
  /** The largest rectangle clear of faces, unsafe areas and other text (project pixels). */
  freeArea: PixelBox | null;
  /** True when the clip had to be made smaller to fit. */
  smaller: boolean;
}

/** A face counts when at least this share of it is covered. */
export const MIN_FACE_SHARE = 0.2;
/** Faces smaller than this share of the frame's height are background people, not the subject. */
const MIN_FACE_HEIGHT = 0.04;
/** At most this many moments are looked at per clip. */
const MAX_SAMPLES = 4;
/** At most this many layers of footage under a clip. */
const MAX_LAYERS = 2;
/** Footage covering at least this share of the frame is the picture itself, not a picture-in-picture. */
const FULL_FRAME = 0.8;
/** Without safe zones, the clear spot keeps this share of the frame from each edge. */
const EDGE_MARGIN = 0.05;
/** How much smaller the clip may get to fit a clear spot (its own size first). */
const SHRINK_STEPS = [1, 0.85, 0.7, 0.55];

/** The moments a clip is looked at: its start, middle and end, and its position keyframes (at most four). */
export function subjectFrames(clip: Clip, from = -Infinity, to = Infinity): number[] {
  const a = Math.max(clip.start, Math.ceil(from));
  const b = Math.min(clipEnd(clip), Math.floor(to)) - 1;
  if (b < a) return [];
  const out = new Set<number>([a, Math.round((a + b) / 2), b]);
  for (const f of safeCheckFrames(clip, from, to)) out.add(f);
  const all = [...out].sort((x, y) => x - y);
  if (all.length <= MAX_SAMPLES) return all;
  // Spread evenly, the first and the last kept.
  return [...new Set(Array.from({ length: MAX_SAMPLES }, (_, i) => all[Math.round((i * (all.length - 1)) / (MAX_SAMPLES - 1))]))];
}

interface Footage {
  clip: Clip;
  ask: FaceAsk;
}

/** The ask for a footage clip at a timeline frame (null when it is not plain footage: sound, an animation, no size). */
function footageAsk(doc: Pick<Doc, 'media' | 'settings'>, clip: Clip, frame: number): FaceAsk | null {
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  if (!m || (m.kind !== 'video' && m.kind !== 'image') || m.animation || !m.path) return null;
  const width = m.probe.width ?? 0;
  const height = m.probe.height ?? 0;
  if (!(width > 0) || !(height > 0)) return null;
  const still = m.kind === 'image';
  // Tenths of a second: close frames share one read.
  const seconds = still ? 0 : Math.max(0, Math.round(sourceSeconds(clip, frame + 0.5, doc.settings.fps) * 10) / 10);
  return { key: `${m.path}|${still ? 'still' : seconds.toFixed(1)}`, path: m.path, still, seconds, width, height };
}

/** The footage under a clip at a frame, top first (at most MAX_LAYERS). */
function footageUnder(doc: Pick<Doc, 'media' | 'settings' | 'tracks' | 'clips'>, track: Track, self: Clip, frame: number): Footage[] {
  const index = doc.tracks.findIndex((t) => t.id === track.id);
  const out: Footage[] = [];
  for (const t of doc.tracks.slice(index + 1)) {
    if (t.kind !== 'video') continue;
    for (const c of doc.clips) {
      if (c.trackId !== t.id || c.id === self.id || frame < c.start || frame >= clipEnd(c)) continue;
      const ask = footageAsk(doc, c, frame);
      if (ask) out.push({ clip: c, ask });
    }
    if (out.length >= MAX_LAYERS) break;
  }
  return out.slice(0, MAX_LAYERS);
}

function checkedClips(doc: Pick<Doc, 'media' | 'tracks' | 'clips'>, clipIds?: Iterable<string>): { clip: Clip; track: Track; kind: SafeItemKind }[] {
  const only = clipIds ? new Set(clipIds) : null;
  const tracks = new Map(doc.tracks.map((t) => [t.id, t]));
  const out: { clip: Clip; track: Track; kind: SafeItemKind }[] = [];
  for (const clip of doc.clips) {
    if (only && !only.has(clip.id)) continue;
    const track = tracks.get(clip.trackId);
    const kind = safeItemKind(doc, clip, track);
    if (kind && track) out.push({ clip, track, kind });
  }
  return out;
}

export interface SubjectOptions {
  clipIds?: Iterable<string>;
  /** Only the moments in this range of the timeline (frames). */
  from?: number;
  to?: number;
}

type CheckDoc = Pick<Doc, 'settings' | 'tracks' | 'clips' | 'media'>;

/** The footage frames to look at for these clips (each once). */
export function subjectAsks(doc: CheckDoc, opts: SubjectOptions = {}): FaceAsk[] {
  const out = new Map<string, FaceAsk>();
  for (const { clip, track } of checkedClips(doc, opts.clipIds)) {
    for (const at of subjectFrames(clip, opts.from, opts.to)) for (const f of footageUnder(doc, track, clip, at)) out.set(f.ask.key, f.ask);
  }
  return [...out.values()];
}

/** A face found in a footage clip's picture, placed where that clip shows it at a frame (null: not on screen, or rotated). */
function placeFace(doc: Pick<Doc, 'media' | 'settings'>, footage: Clip, face: FaceBox, frame: number): PixelBox | null {
  const m = doc.media.find((x) => x.id === footage.mediaId);
  if (!m) return null;
  const p = clipPlacementAt(footage, m, doc.settings, frame);
  if (Math.abs(p.rotation % 360) > 0.5) return null;
  const mw = m.probe.width ?? doc.settings.width;
  const mh = m.probe.height ?? doc.settings.height;
  const toX = (u: number) => p.cx - p.w / 2 + ((u * mw - p.crop.x) / p.crop.w) * p.w;
  const toY = (v: number) => p.cy - p.h / 2 + ((v * mh - p.crop.y) / p.crop.h) * p.h;
  // Only the part inside the clip's crop, and inside the frame.
  const left = Math.max(toX(face.x0), p.cx - p.w / 2, 0);
  const right = Math.min(toX(face.x1), p.cx + p.w / 2, doc.settings.width);
  const top = Math.max(toY(face.y0), p.cy - p.h / 2, 0);
  const bottom = Math.min(toY(face.y1), p.cy + p.h / 2, doc.settings.height);
  if (right - left < 2 || bottom - top < 2) return null;
  return { x0: left, y0: top, x1: right, y1: bottom };
}

function overlap(a: PixelBox, b: PixelBox): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return w > 0 && h > 0 ? w * h : 0;
}

const areaOf = (b: PixelBox) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);

/** The share of `subject` that `box` covers (0 to 1). */
export function coveredShare(box: PixelBox, subject: PixelBox): number {
  const a = areaOf(subject);
  return a > 0 ? Math.min(1, overlap(box, subject) / a) : 0;
}

/** The faces on screen under a clip at a frame (project pixels), or undefined while one of the frames is not read yet. */
function facesUnder(doc: CheckDoc, track: Track, clip: Clip, frame: number, lookup: FaceLookup): PixelBox[] | undefined {
  const out: PixelBox[] = [];
  const minH = MIN_FACE_HEIGHT * doc.settings.height;
  for (const f of footageUnder(doc, track, clip, frame)) {
    // Footage filling less than the frame's part under the clip still counts; a full-frame clip is the picture.
    const faces = lookup(f.ask);
    if (faces === undefined) return undefined;
    for (const face of faces) {
      const b = placeFace(doc, f.clip, face, frame);
      if (b && b.y1 - b.y0 >= minH) out.push(b);
    }
  }
  return out;
}

const KIND_LABEL: Record<SafeItemKind, string> = { caption: 'Caption', title: 'Title', sticker: 'Sticker', pictureInPicture: 'Picture-in-picture' };

/** 'Title "Day 1"', 'Caption "So today we…"', 'Sticker'. */
export function subjectClipLabel(clip: Pick<Clip, 'text' | 'shape'>, kind: SafeItemKind): string {
  const text = clip.shape ? '' : clip.text?.trim().replace(/\s+/g, ' ') ?? '';
  if (!text) return KIND_LABEL[kind];
  return `${KIND_LABEL[kind]} "${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;
}

const round = (b: PixelBox): PixelBox => ({ x0: Math.round(b.x0), y0: Math.round(b.y0), x1: Math.round(b.x1), y1: Math.round(b.y1) });

/**
 * Captions, titles, stickers and pictures-in-picture over a face (the worst moment of each), and how
 * many of the clips asked about still wait for their frames to be read (`pending`).
 */
export function checkSubjects(doc: CheckDoc, lookup: FaceLookup, opts: SubjectOptions = {}): { issues: SubjectIssue[]; pending: number } {
  const { width: W, height: H, fps } = doc.settings;
  const issues: SubjectIssue[] = [];
  let pending = 0;
  for (const { clip, track, kind } of checkedClips(doc, opts.clipIds)) {
    let worst: { at: number; box: PixelBox; face: PixelBox; share: number } | null = null;
    let waiting = false;
    for (const at of subjectFrames(clip, opts.from, opts.to)) {
      const box = safeItemBox(doc, clip, track, at);
      if (!box || !(areaOf(box) > 0)) continue;
      // Footage filling the frame at this moment is the picture itself, not an item on it.
      if (track.kind === 'video' && areaOf(box) >= FULL_FRAME * W * H) continue;
      const faces = facesUnder(doc, track, clip, at, lookup);
      if (faces === undefined) {
        waiting = true;
        continue;
      }
      for (const face of faces) {
        const share = coveredShare(box, face);
        if (!worst || share > worst.share) worst = { at, box, face, share };
      }
    }
    if (waiting && (!worst || worst.share < MIN_FACE_SHARE)) {
      pending += 1;
      continue;
    }
    if (!worst || worst.share < MIN_FACE_SHARE) continue;
    const pct = Math.round(worst.share * 100);
    const when = shortTime(worst.at, fps);
    issues.push({
      clipId: clip.id,
      kind,
      at: worst.at,
      box: round(worst.box),
      subject: 'face',
      face: round(worst.face),
      share: Math.round(worst.share * 100) / 100,
      message: `${subjectClipLabel(clip, kind)} covers a face at ${when} (${pct}% of the face)`,
      note: `Covers a face at ${when}`,
    });
  }
  return { issues, pending };
}

/** The grid the clear spot is found on: which cells are taken. */
class Grid {
  readonly cols: number;
  readonly rows: number;
  readonly cell: number;
  private readonly taken: Uint8Array;
  private sums: Int32Array | null = null;

  constructor(
    readonly W: number,
    readonly H: number,
  ) {
    this.cell = Math.max(4, Math.round(Math.min(W, H) / 54));
    this.cols = Math.ceil(W / this.cell);
    this.rows = Math.ceil(H / this.cell);
    this.taken = new Uint8Array(this.cols * this.rows);
  }

  /** Take every cell the box touches. */
  take(b: PixelBox): void {
    const c0 = Math.max(0, Math.floor(b.x0 / this.cell));
    const c1 = Math.min(this.cols - 1, Math.ceil(b.x1 / this.cell) - 1);
    const r0 = Math.max(0, Math.floor(b.y0 / this.cell));
    const r1 = Math.min(this.rows - 1, Math.ceil(b.y1 / this.cell) - 1);
    for (let r = r0; r <= r1; r += 1) for (let c = c0; c <= c1; c += 1) this.taken[r * this.cols + c] = 1;
    this.sums = null;
  }

  /** Taken cells in the rectangle of cells [c, c + w) x [r, r + h). */
  count(c: number, r: number, w: number, h: number): number {
    if (!this.sums) {
      const s = new Int32Array((this.cols + 1) * (this.rows + 1));
      const n = this.cols + 1;
      for (let y = 0; y < this.rows; y += 1) for (let x = 0; x < this.cols; x += 1) s[(y + 1) * n + x + 1] = this.taken[y * this.cols + x] + s[y * n + x + 1] + s[(y + 1) * n + x] - s[y * n + x];
      this.sums = s;
    }
    const s = this.sums;
    const n = this.cols + 1;
    return s[(r + h) * n + c + w] - s[r * n + c + w] - s[(r + h) * n + c] + s[r * n + c];
  }

  /** The largest rectangle of free cells (project pixels), or null when every cell is taken. */
  largestFree(): PixelBox | null {
    const heights = new Int32Array(this.cols);
    let best = { area: 0, c0: 0, c1: 0, r0: 0, r1: 0 };
    for (let r = 0; r < this.rows; r += 1) {
      for (let c = 0; c < this.cols; c += 1) heights[c] = this.taken[r * this.cols + c] ? 0 : heights[c] + 1;
      // The largest rectangle under this row's histogram (a stack of rising heights).
      const stack: number[] = [];
      for (let c = 0; c <= this.cols; c += 1) {
        const h = c < this.cols ? heights[c] : 0;
        while (stack.length && heights[stack[stack.length - 1]] >= h) {
          const top = stack.pop()!;
          const height = heights[top];
          const left = stack.length ? stack[stack.length - 1] + 1 : 0;
          const area = height * (c - left);
          if (area > best.area) best = { area, c0: left, c1: c, r0: r - height + 1, r1: r + 1 };
        }
        stack.push(c);
      }
    }
    if (!best.area) return null;
    const k = this.cell;
    return { x0: best.c0 * k, y0: best.r0 * k, x1: Math.min(this.W, best.c1 * k), y1: Math.min(this.H, best.r1 * k) };
  }
}

/** Grow a face's box for the clear spot: room for the hair above and the chin below. */
function faceRoom(f: PixelBox): PixelBox {
  const w = f.x1 - f.x0;
  const h = f.y1 - f.y0;
  return { x0: f.x0 - w * 0.25, y0: f.y0 - h * 0.35, x1: f.x1 + w * 0.25, y1: f.y1 + h * 0.3 };
}

/**
 * The nearest place for a clip clear of the faces under it, the platform's unsafe areas (or the frame's
 * edge) and the other text and pictures on screen with it, for every moment looked at; a little smaller
 * when it does not fit at its size. Null when the clip is not checked, moves by keyframes (move those
 * instead), its frames are not read yet, or nothing fits.
 */
export function clearSpot(doc: CheckDoc, clipId: string, lookup: FaceLookup): ClearSpot | null {
  const target = checkedClips(doc, [clipId])[0];
  if (!target) return null;
  const { clip, track } = target;
  if (hasKeys(clip, TRANSFORM_PROPS)) return null;
  const { width: W, height: H } = doc.settings;
  const grid = new Grid(W, H);
  // The platforms' unsafe areas, or a margin from the edge.
  const zones = zoneSet(activePlatforms(doc.settings));
  if (zones) for (const a of unsafeAreas(zones)) grid.take({ x0: a.x0 * W, y0: a.y0 * H, x1: a.x1 * W, y1: a.y1 * H });
  else {
    const mx = EDGE_MARGIN * W;
    const my = EDGE_MARGIN * H;
    for (const b of [
      { x0: 0, y0: 0, x1: W, y1: my },
      { x0: 0, y0: H - my, x1: W, y1: H },
      { x0: 0, y0: 0, x1: mx, y1: H },
      { x0: W - mx, y0: 0, x1: W, y1: H },
    ])
      grid.take(b);
  }
  const frames = subjectFrames(clip);
  let current: PixelBox | null = null;
  for (const at of frames) {
    const faces = facesUnder(doc, track, clip, at, lookup);
    if (faces === undefined) return null;
    for (const f of faces) grid.take(faceRoom(f));
    current ??= safeItemBox(doc, clip, track, at);
  }
  if (!current) return null;
  // The other text, stickers and pictures-in-picture on screen at the same time.
  const end = clipEnd(clip);
  for (const other of checkedClips(doc)) {
    if (other.clip.id === clip.id || clipEnd(other.clip) <= clip.start || other.clip.start >= end) continue;
    const at = Math.max(clip.start, other.clip.start);
    const b = safeItemBox(doc, other.clip, other.track, at);
    if (!b) continue;
    // Full-frame footage is the picture itself.
    if (other.track.kind === 'video' && areaOf(b) >= FULL_FRAME * W * H) continue;
    grid.take(b);
  }
  const freeArea = grid.largestFree();
  const bw = current.x1 - current.x0;
  const bh = current.y1 - current.y0;
  const ccx = (current.x0 + current.x1) / 2;
  const ccy = (current.y0 + current.y1) / 2;
  const k = grid.cell;
  for (const f of SHRINK_STEPS) {
    const cw = Math.ceil((bw * f) / k);
    const ch = Math.ceil((bh * f) / k);
    if (cw > grid.cols || ch > grid.rows) continue;
    let best: { d: number; c: number; r: number } | null = null;
    for (let r = 0; r + ch <= grid.rows; r += 1) {
      for (let c = 0; c + cw <= grid.cols; c += 1) {
        if (grid.count(c, r, cw, ch)) continue;
        const dx = (c + cw / 2) * k - ccx;
        const dy = (r + ch / 2) * k - ccy;
        const d = dx * dx + dy * dy;
        if (!best || d < best.d) best = { d, c, r };
      }
    }
    if (!best) continue;
    const t0 = clip.transform ?? DEFAULT_TRANSFORM;
    const nx = (best.c + cw / 2) * k;
    const ny = (best.r + ch / 2) * k;
    const transform: ClipTransform = { x: Math.round(t0.x + nx - ccx), y: Math.round(t0.y + ny - ccy), scale: Math.round(t0.scale * f * 1000) / 1000, rotation: t0.rotation };
    const box = safeItemBox(doc, { ...clip, transform }, track, frames[0]) ?? current;
    return { transform, box: round(box), freeArea: freeArea ? round(freeArea) : null, smaller: f < 1 };
  }
  return null;
}
