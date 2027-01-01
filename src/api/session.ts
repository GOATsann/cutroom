import { EDIT_KEYS, type EditKey } from '../core/edits';
import {
  CURVE_PRESETS,
  MAX_SPEED,
  MIN_SPEED,
  curveProblem,
  presetCurve,
  type CurvePoint,
  type CurvePreset,
  type SpeedCurve,
  CommandError,
  DEFAULT_CAPTION_STYLE,
  DEFAULT_TRANSFORM,
  Editor,
  NEUTRAL_ADJUST,
  TEXT_PRESETS,
  clipEnd,
  clipLength,
  clipSpeed,
  convertFrames,
  LIMITS,
  describeCommand,
  short,
  duplicateToNewTracks,
  freshRangeIds,
  formatTimecode,
  mediaFrames,
  newId,
  nextTrackName,
  toClipTime,
  notePlace,
  noteRange,
  timelineDuration,
  rangeEditsById,
  rangeKindsFor,
  rangeSpan,
  shortRange,
  autoProjectName,
  safeProjectName,
  CORNERS,
  EASES,
  KEY_PROPS,
  PresetError,
  keyAt,
  keyFrame,
  keyPropsFor,
  presetCommands,
  PRESET_LABEL,
  CAPTION_PRESETS,
  CAPTION_LIMITS,
  DEFAULT_MAX_CHARS,
  captionSourceProblem,
  AutoCaptionError,
  RULE_KEYS,
  captionWindow,
  mergeTranscript,
  planAutoCaptions,
  applyWordEdits,
  speechClips,
  speechTracks,
  usableTranscript,
  wordsInWindow,
  MAX_AI_WORDS,
  type CaptionRules,
  type Transcript,
  type TranscriptWord,
  type Corner,
  type Ease,
  type Keyframe,
  type KeyProp,
  type PresetId,
  type RangeEditKind,
  type RangeValue,
  type Author,
  type Clip,
  type CommandBody,
  type Doc,
  type HistoryEntry,
  type MarkerColor,
  type MediaItem,
  type MediaKind,
  type ProbeInfo,
  type ProjectFile,
  type Track,
  type TrackKind,
} from '../core';
import { unheardIn, voiceNote } from '../core/hearAgain';
import { toFrames } from './time';
import { audioKitHandlers } from './audioKitApi';
import { effectsHandlers } from './effectsApi';
import { effectsInfo } from '../core/effects';
import { textApiHandlers } from './textApi';
import { TRANSITION_DIRECTIONS, TRANSITION_EFFECTS, type TransitionEffect } from '../core/transitionFx';
import { audioKitInfo, type BeatResult } from '../core/audioKit';
import { animationHandlers, animationInfo, type RenderFailures } from './animationApi';
import { timelineByRef, timelineHandlers, timelineInfo, timelineInfos } from './timelineApi';
import { hasSeveralTimelines, historyInScope, notesInScope, type ScopePlace } from '../core/scope';
import { templateHandlers, type TemplateHost } from './templateApi';
import { cleanMadeFor, safeZoneHandlers, safeZonesBrief } from './safeZonesApi';
import { safeTextTransform } from '../core/safeZones';
import { houseText, templateBrief } from '../core/templates';
import { projectSlots } from '../core/slots';
import { exportUpscaleNote } from '../shared/export';
import { activeTimelineId, allTimelines, describeTimelineCommand, isTimelineCommand, sameTimeline, timelineData, timelineList, viewOf } from '../core/timelines';
import type { AgentJobs } from '../agent/jobs';
import type { AdjustmentInfo as RangeEditInfo, ClipInfo, CommentInfo, MediaInfo, MediaOperation, ProjectInfo, RemoveBackgroundInfo, TrackInfo, ViewInfo } from './types';

/**
 * Speech-to-text for auto captions, in the Cutroom app only (whisper.cpp runs there).
 * The same service, job queue and cache the editor's Auto captions sheet uses.
 */
export interface CaptionHost {
  /** Start (or join) the transcription of part of a file and wait up to `waitMs` for it. */
  /** `owner`: the agent connection asking (its jobs are capped, and stop when it disconnects). */
  transcribe(path: string, from: number, to: number, language: string, keywords: string, waitMs: number, owner: string): Promise<{ state: 'done'; result: { language: string; words: TranscriptWord[]; unheard?: [number, number][] }; model: string } | { state: 'running'; progress: number } | { state: 'failed'; error: string }>;
  /** The model in use ("small", "best"), so a transcript already in the project is used when it matches. */
  model(): string;
  /** The Claude rules (Write in Latin letters, Expand acronyms): changed words by index. */
  ai?(words: string[], rules: { latin?: boolean; acronyms?: boolean }, language: string, signal?: AbortSignal): Promise<Map<number, string>>;
}

/** Things only the host can do (files and ffmpeg). Each returns a probed file the host may read. */
export interface MediaHost {
  /** Auto captions: absent in the headless server. */
  captions?: CaptionHost;
  /** Probe a media file the project already uses. */
  probe(path: string): Promise<ProbeInfo>;
  /** Run one allowed operation on a media file to the end and return the new file (written into the project's media folder). Stops on the signal. */
  derive(media: MediaItem, operation: MediaOperation, params: Record<string, unknown>, signal: AbortSignal): Promise<NewMediaFile>;
  /** A file inside the project folder, probed. */
  importFile(path: string): Promise<NewMediaFile>;
  /** Check (and make) the project's media/derived folder before a job starts; throws a clear error if it is a link. */
  prepareDerive?(): Promise<void>;
  /** The real file and its probe right now (the derive limits use these, not the stored probe). */
  probeForDerive?(media: MediaItem): Promise<MediaItem>;
  /** Media files an agent may import: in media/ (and the project folder when it is trusted). */
  listFolder?(): Promise<FolderEntry[]>;
  /**
   * The first free name for the project ("Trip", or "Trip 2" when another project has it), when
   * the project can be renamed here (only while it is open in the Cutroom app,
   * which moves the file to its name). Absent for the headless server.
   */
  freeProjectName?(name: string): Promise<{ name: string; clash: 'project' | 'folder' | null }>;
  /** Audio kit: copy a bundled sound effect into the project's media folder (media/sfx) and probe it. */
  soundEffect?(name: string): Promise<NewMediaFile>;
  /** Audio kit: the beats of a media file the project uses (decoded on this computer). */
  beats?(media: MediaItem): Promise<BeatResult>;
  /** Sync by audio: where each file's recording starts on the first one's clock, in seconds (null: no clear match). */
  soundStarts?(media: readonly MediaItem[]): Promise<(number | null)[]>;
  /** Refuse project files an animation may not load (missing, a link, outside media/ in an untrusted folder). */
  checkAnimationAssets?(paths: readonly string[]): Promise<void>;
  /** The 3D models and pictures in the project folder an animation may load. */
  animationAssets?(): Promise<AnimationAsset[]>;
  /** Templates and saved presets (the Cutroom app only). */
  templates?: TemplateHost;
}

/** A project file an animation may load (cutroom.animationAssets). */
export interface AnimationAsset {
  /** Relative to the project folder, as `assets` takes it ("media/uno.glb"). */
  path: string;
  name: string;
  kind: 'model' | 'image';
  sizeBytes: number;
}

export interface FolderEntry {
  /** Path relative to the project folder, for media.import. */
  path: string;
  name: string;
  kind: MediaKind;
  durationSec?: number;
  width?: number;
  height?: number;
  /** Already in the project. */
  inProject: boolean;
}

export interface NewMediaFile {
  path: string;
  name: string;
  kind: MediaKind;
  probe: ProbeInfo;
}

export interface ViewChange {
  playhead?: number;
  marks?: { in: number | null; out: number | null };
  selection?: string[];
  /** Show this timeline (cutroom.timelines.show). */
  timeline?: string;
  /** cutroom.export: open the Export dialog with these timelines checked. */
  export?: { timelines: string[] };
}

/** What a finished script hands to the host to commit as one undo step. */
export interface ScriptCommit {
  body: CommandBody;
  baseVersion: number;
  author: Author;
  /** True when the batch adds media the host itself created and probed (media functions). */
  viaImport: boolean;
  view: ViewChange | null;
  /** One sentence per change, for the agent and the chat card. */
  changes: string[];
  /** Clips the script added or changed (that still exist), for "Show on timeline". */
  changedClipIds: string[];
  /** Files the media functions wrote (so the host can grant the preview access to them). */
  newFiles: string[];
  /** The project the script read (the host refuses the commit if another project is open now). */
  projectId: string;
  /** Media jobs whose files this script added (kept for good once committed). */
  usedJobs: string[];
  /** Animation placeholders the script made: their renders start once it is committed. */
  animations?: string[];
  /** The timeline the script started on: its edits land there, whatever the person shows meanwhile. */
  timeline?: string;
}

export const SCRIPT_LIMITS = {
  /** API calls per script. */
  maxCalls: 2000,
  /** Changes per script (one batch). */
  maxCommands: 5000,
  /** Media operations per script (each runs ffmpeg). */
  maxMediaOps: 4,
} as const;

const KIND_LETTER: Record<TrackKind, string> = { video: 'V', audio: 'A', captions: 'C', text: 'T' };

function fail(message: string): never {
  throw new CommandError(message);
}

/** Control, bidirectional and zero-width characters, removed from names and labels agents send. */
// eslint-disable-next-line no-control-regex
export const INVISIBLE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** A track name not used yet: the name, or the name with the first free number ("Brighter intro 2"). */
export function uniqueTrackName(tracks: readonly { name: string }[], name: string): string {
  const used = new Set(tracks.map((t) => t.name.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let n = 2; ; n += 1) {
    const candidate = `${name.slice(0, TRACK_NAME_MAX - String(n).length - 1)} ${n}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** Longest track name an agent may give (names from people are limited by the project rules). */
export const TRACK_NAME_MAX = 80;

export function cleanLabel(text: unknown, max: number): string {
  return typeof text === 'string' ? text.replace(INVISIBLE_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/**
 * The version token agents send back: the open project's id and its version,
 * so a script is never applied to a different project than the one it read.
 */
export function versionToken(projectId: string, version: number): string {
  return `${projectId}:${version}`;
}

export function parseVersionToken(token: unknown): { projectId: string; version: number } | null {
  if (typeof token !== 'string') return null;
  const m = /^([A-Za-z0-9_-]{1,64}):(\d{1,10})$/.exec(token);
  return m ? { projectId: m[1], version: Number(m[2]) } : null;
}

function refId(ref: unknown, what: string): string {
  if (typeof ref === 'string' && ref.length > 0 && ref.length <= 128) return ref;
  if (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') return (ref as { id: string }).id;
  return fail(what === 'media' ? 'Pass a media id, a media object (with an id), or a file name of up to 128 characters.' : `Pass a ${what} id or a ${what} object (with an id).`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** setSpeedCurve's curve argument as a core curve: a preset name, { preset }, { points } (custom) or null. */
function apiCurve(v: unknown): SpeedCurve | null {
  if (v === null) return null;
  const names = CURVE_PRESETS.map((p) => `"${p}"`).join(', ');
  if (typeof v === 'string') {
    if (!(CURVE_PRESETS as readonly string[]).includes(v)) fail(`Unknown speed curve "${v.slice(0, 40)}". Use ${names}, or { points: [...] } for a custom curve.`);
    return presetCurve(v as CurvePreset);
  }
  const c = opts(v, 'curve', ['preset', 'points']);
  if (c.points === undefined) {
    if (typeof c.preset !== 'string' || !(CURVE_PRESETS as readonly string[]).includes(c.preset)) fail(`Give a preset (${names}) or points.`);
    return presetCurve(c.preset as CurvePreset);
  }
  if (!Array.isArray(c.points)) fail('points must be a list: [{ at: 0, speed: 1 }, { at: 0.5, speed: 0.3 }, { at: 1, speed: 1 }].');
  const points = (c.points as unknown[]).map((p, i) => {
    const q = opts(p, `point ${i + 1}`, ['at', 'speed', 'ease']);
    return { at: q.at, speed: q.speed, ...(q.ease !== undefined && q.ease !== 'inOut' ? { ease: q.ease } : {}) } as CurvePoint;
  });
  // Points given by hand make a custom curve (a preset's name only says where they came from).
  const curve: SpeedCurve = { preset: 'custom', points };
  const problem = curveProblem(curve);
  if (problem) fail(`The speed curve ${problem}`);
  return curve;
}

function opts(v: unknown, what: string, allowed: string[]): Record<string, unknown> {
  if (v === undefined) return {};
  if (!isObj(v)) fail(`${what} must be an object.`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`${what} has an unknown field "${k}". Allowed: ${allowed.join(', ')}.`);
  return v;
}

/** Where a new track of a kind goes when no index is given (as the editor does). */
function insertIndexFor(tracks: readonly Track[], kind: TrackKind): number {
  for (let i = tracks.length - 1; i >= 0; i -= 1) if (tracks[i].kind === kind) return i + 1;
  if (kind === 'captions') return 0;
  if (kind === 'text') {
    let i = 0;
    while (i < tracks.length && tracks[i].kind === 'captions') i += 1;
    return i;
  }
  if (kind === 'video') {
    const firstAudio = tracks.findIndex((t) => t.kind === 'audio');
    return firstAudio === -1 ? tracks.length : firstAudio;
  }
  return tracks.length;
}

/** Track codes: kind letter plus a number counted from the bottom (V1 is the lowest video track). */
export function trackCodes(doc: Pick<Doc, 'tracks'>): Map<string, string> {
  const n: Record<TrackKind, number> = { video: 0, audio: 0, captions: 0, text: 0 };
  const out = new Map<string, string>();
  for (const t of [...doc.tracks].reverse()) out.set(t.id, `${KIND_LETTER[t.kind]}${(n[t.kind] += 1)}`);
  return out;
}

function clipKind(doc: Doc, clip: Clip): ClipInfo['kind'] {
  const track = doc.tracks.find((t) => t.id === clip.trackId);
  if (!clip.mediaId) return track?.kind === 'text' ? 'title' : 'caption';
  const media = doc.media.find((m) => m.id === clip.mediaId);
  if (media?.kind === 'image') return 'image';
  if (media?.kind === 'audio' || track?.kind === 'audio') return 'audio';
  return 'video';
}

/**
 * Remove background: how far a clip's cut-out is, as the app's job queue knows it
 * (src/main/cutout/manager.ts statusFor). Set by the app; the headless server has none.
 */
export type CutoutLookup = (path: string, fps: number, clip: { in: number; out: number; hold?: boolean }) => { status: 'waiting' | 'working' | 'ready' | 'failed' | 'stopped'; progress: number | null; error?: string } | null;
let cutoutLookup: CutoutLookup | null = null;
export function setCutoutLookup(lookup: CutoutLookup | null): void {
  cutoutLookup = lookup;
}

/** A clip's Remove background status for agents (RemoveBackgroundInfo). */
export function removeBackgroundInfo(doc: Doc, clip: Clip): RemoveBackgroundInfo | undefined {
  if (!clip.removeBg) return undefined;
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  if (!cutoutLookup || !m) return { on: true, status: 'unavailable' };
  const s = cutoutLookup(m.path, doc.settings.fps, clip);
  if (!s) return { on: true, status: 'waiting' };
  if (s.status === 'ready') return { on: true, status: 'done' };
  if (s.status === 'working') return { on: true, status: 'working', progress: Math.round((s.progress ?? 0) * 100) / 100 };
  if (s.status === 'failed') return { on: true, status: 'failed', ...(s.error ? { error: s.error } : {}) };
  return { on: true, status: s.status };
}

export function clipInfo(doc: Doc, clip: Clip, codes = trackCodes(doc), failures?: RenderFailures): ClipInfo {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  const info: ClipInfo = {
    id: clip.id,
    kind: clipKind(doc, clip),
    trackId: clip.trackId,
    track: codes.get(clip.trackId) ?? '?',
    start: clip.start,
    end: clipEnd(clip),
    length: clipLength(clip),
    in: clip.in,
    out: clip.out,
    // The speed asked for (frame rounding is handled inside), else the speed the range gives.
    speed: clip.hold ? 0 : (clip.speed ?? Math.round(clipSpeed(clip) * 1000) / 1000),
    ...(clip.curve ? { curve: clip.curve } : {}),
    editedBy: clip.editedBy.name,
    ...(clip.edits?.length ? { edits: Object.fromEntries(clip.edits.map((e) => [e.edit, e.by.name])) } : {}),
    ...(clip.rangeEdits?.length ? { adjustments: clip.rangeEdits.map((r) => r.id) } : {}),
  };
  if (media) {
    info.media = media.id;
    info.mediaName = media.name;
    if (media.animation) info.animation = animationInfo(media, false, failures);
  }
  if (!clip.mediaId) info.text = clip.text ?? '';
  const copy = ['reverse', 'hold', 'volume', 'muted', 'fadeIn', 'fadeOut', 'audioDetached', 'linkedTo', 'transform', 'crop', 'fit', 'opacity', 'background', 'filter', 'transitionIn', 'transitionOut', 'style', 'textAnim', 'counter', 'shape', 'keep'] as const;
  for (const k of copy) if (clip[k] !== undefined) (info as unknown as Record<string, unknown>)[k] = clip[k];
  if (clip.adjust) info.color = clip.adjust;
  // Auto captions: each word's time on the timeline, and the clip it was spoken in.
  if (clip.words?.length) info.words = clip.words.map(([a, b]) => [clip.start + a - clip.in, clip.start + b - clip.in]);
  if (clip.caption) info.captionOf = clip.caption.clip;
  // Audio kit: bleeps and beat markers where they are on the timeline now, and Enhance voice.
  const kit = audioKitInfo(doc, clip);
  if (kit) Object.assign(info, kit);
  // Mask, clip frame and chroma key.
  Object.assign(info, effectsInfo(clip));
  // Remove background, with its cut-out's status.
  const rb = removeBackgroundInfo(doc, clip);
  if (rb) info.removeBackground = rb;
  // Keyframes in timeline frames (where each one sits on the clip now), as agents read and write them.
  if (clip.keyframes) {
    const out: NonNullable<ClipInfo['keyframes']> = {};
    for (const p of KEY_PROPS) {
      const list = clip.keyframes[p];
      if (list?.length) out[p] = list.map((k) => ({ at: Math.round(keyFrame(clip, k.at) * 1000) / 1000, value: k.value, ...(k.ease ? { ease: k.ease } : {}) }));
    }
    if (Object.keys(out).length) info.keyframes = out;
  }
  return info;
}

export function trackInfo(doc: Doc, track: Track, codes = trackCodes(doc)): TrackInfo {
  const info: TrackInfo = {
    id: track.id,
    code: codes.get(track.id) ?? '?',
    name: track.name,
    kind: track.kind,
    clips: doc.clips.filter((c) => c.trackId === track.id).sort((a, b) => a.start - b.start).map((c) => c.id),
  };
  if (track.muted) info.muted = true;
  if (track.solo) info.solo = true;
  if (track.duck) info.ducking = { ...track.duck, voice: codes.get(track.duck.voice) ?? track.duck.voice };
  return info;
}

export function mediaInfo(doc: Doc, m: MediaItem): MediaInfo {
  const info: MediaInfo = {
    id: m.id,
    name: m.name,
    kind: m.kind,
    path: m.path,
    // A still has no length of its own (an image clip is 5 s unless you set its in and out).
    ...(m.kind === 'image' ? {} : { durationSec: m.probe.durationSec, frames: mediaFrames(m.probe.durationSec, doc.settings.fps) }),
    hasVideo: m.probe.hasVideo,
    hasAudio: m.probe.hasAudio,
    usedBy: doc.clips.filter((c) => c.mediaId === m.id).map((c) => c.id),
  };
  if (m.probe.width) info.width = m.probe.width;
  if (m.probe.height) info.height = m.probe.height;
  if (m.probe.fps) info.fps = m.probe.fps;
  if (m.fromTemplate) info.fromTemplate = true;
  return info;
}

/** A timeline's name for agents: "Hook B", or "Main (Claude's version)". */
function placeName(p: ScopePlace): string {
  return p.version ? `${p.name} (${p.version.by}'s version)` : p.name;
}

export function commentInfo(doc: Doc, c: Doc['comments'][number]): CommentInfo {
  // Where it is on the timeline now (a reversed clip's range runs the other way; a range across
  // clips runs from its start clip to its end clip).
  const place = notePlace(doc.clips, c);
  const info: CommentInfo = { id: c.id, clipId: c.clipId, at: place?.start ?? c.at, text: c.text, author: c.author.name, authorKind: c.author.kind === 'user' ? 'person' : 'agent', createdAt: c.createdAt, kind: c.kind === 'marker' ? 'marker' : 'comment' };
  if (c.kind === 'marker') info.color = c.color ?? 'yellow';
  if (c.editedAt) info.editedAt = c.editedAt;
  if (place?.end !== undefined) info.end = place.end;
  if (c.endClipId !== undefined) info.endClipId = c.endClipId;
  if (c.loose) info.loose = true;
  if (c.reordered) info.reordered = true;
  return info;
}

export function projectInfo(doc: Doc, version: string, view: ViewInfo, failures?: RenderFailures, shown = activeTimelineId(doc)): ProjectInfo {
  const codes = trackCodes(doc);
  // Timelines: only in projects with several, so a one-timeline project reads as before.
  const timelines = doc.timelines
    ? { timeline: timelineInfo(doc, allTimelines(doc).find((t) => t.id === activeTimelineId(doc))!, shown), timelines: timelineInfos(doc, shown) }
    : {};
  return {
    ...timelines,
    version,
    settings: { ...doc.settings },
    duration: timelineDuration(doc),
    tracks: doc.tracks.map((t) => trackInfo(doc, t, codes)),
    clips: [...doc.clips].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)).map((c) => clipInfo(doc, c, codes, failures)),
    media: doc.media.map((m) => mediaInfo(doc, m)),
    comments: doc.comments.filter((c) => c.kind !== 'marker').map((c) => commentInfo(doc, c)),
    ...(doc.comments.some((c) => c.kind === 'marker') ? { markers: doc.comments.filter((c) => c.kind === 'marker').map((c) => commentInfo(doc, c)) } : {}),
    ...(doc.clips.some((c) => c.rangeEdits) ? { adjustments: rangeEditInfos(doc, codes) } : {}),
    // The template this project was made from and its notes for Claude (follow them), and its export settings.
    ...(templateBrief(doc) ? { template: templateBrief(doc)! } : {}),
    // The template's slots: which still show its example, and what belongs in each.
    ...(projectSlots(doc).length ? { slots: projectSlots(doc).map(({ clipIds, group: _group, ...s }) => ({ ...s, clips: clipIds })) } : {}),
    ...(doc.kit?.exportSettings ? { exportSettings: { ...doc.kit.exportSettings } } : {}),
    ...(exportUpscaleNote(doc, [activeTimelineId(doc)]) ? { exportUpscale: exportUpscaleNote(doc, [activeTimelineId(doc)])! } : {}),
    // Safe zones (9:16 projects): the rule in plain numbers and the clips in an unsafe area now.
    ...safeZonesPart(doc, codes),
    view: { playhead: view.playhead, selection: [...view.selection], marks: { ...view.marks } },
  };
}

function safeZonesPart(doc: Doc, codes: ReadonlyMap<string, string>): { safeZones?: ProjectInfo['safeZones'] } {
  const brief = safeZonesBrief(doc, codes);
  return brief ? { safeZones: brief } : {};
}

/** Every adjustment as agents read it (the index is built once, so this is linear in the pieces). */
export function rangeEditInfos(doc: Doc, codes = trackCodes(doc)): RangeEditInfo[] {
  const byId = rangeEditsById(doc);
  return [...byId.keys()].map((id) => rangeEditInfo(doc, id, codes, byId)!);
}

/** An adjustment (an edit on a range) as agents read it: where it is on the timeline, its clips, its value and who set it. */
export function rangeEditInfo(doc: Doc, id: string, codes = trackCodes(doc), byId = rangeEditsById(doc)): RangeEditInfo | null {
  const pieces = byId.get(id);
  if (!pieces?.length) return null;
  const parts = pieces.flatMap(({ clip, piece }) => {
    const span = rangeSpan(clip, piece);
    return span ? [{ clip: clip.id, start: span.start, end: span.end }] : [];
  });
  const first = pieces[0].piece;
  const info: RangeEditInfo = {
    id,
    edit: first.edit,
    start: parts.length ? Math.min(...parts.map((p) => p.start)) : pieces[0].clip.start,
    end: parts.length ? Math.max(...parts.map((p) => p.end)) : pieces[0].clip.start,
    track: codes.get(pieces[0].clip.trackId) ?? '?',
    parts,
    by: first.by.name,
  };
  if (first.filter) info.filter = first.filter;
  if (first.adjust) info.color = { ...first.adjust };
  if (first.volume !== undefined) info.volume = first.volume;
  if (first.opacity !== undefined) info.opacity = first.opacity;
  return info;
}

function flatten(body: CommandBody): CommandBody[] {
  return body.type === 'batch' ? body.commands.flatMap(flatten) : [body];
}

type Handler = (...args: unknown[]) => unknown;

/**
 * One run of an agent's script. It works on a scratch copy of the project:
 * each API call is a real command applied (and fully validated) on that copy,
 * so later calls see earlier results. Nothing reaches the real project until
 * the host commits `finish()` as ONE batch, based on the version the script
 * started from (so a change made meanwhile makes the commit stale).
 */
export class ScriptSession {
  private readonly ed: Editor;
  private readonly startDoc: Doc;
  readonly baseVersion: number;
  private readonly commands: CommandBody[] = [];
  /** One line per change; a function is worked out when the script ends, against the final project. */
  private readonly changes: (string | ((doc: Doc) => string))[] = [];
  private view: ViewInfo;
  private viewChange: ViewChange = {};
  private viewChanged = false;
  private readonly createdMedia = new Set<string>();
  private readonly newFiles: string[] = [];
  private calls = 0;
  private mediaOps = 0;
  private readonly handlers: Map<string, Handler>;
  readonly projectId: string;
  private readonly jobs: AgentJobs | null;
  private readonly owner: string;
  /** Jobs this script started (cancelled if the script fails) and used. */
  readonly startedJobs: string[] = [];
  private readonly usedJobs: string[] = [];
  /** Work that makes files outside the project (templates, presets), run after the commit (api/templateApi.ts). */
  readonly deferred: (() => Promise<string>)[] = [];
  /** Animation placeholders made by this script (rendered after the commit). */
  readonly animationRenders: string[] = [];
  /** Animation renders that failed, so agents read status "failed" and the reason. */
  private readonly failures?: RenderFailures;
  /** Stops host work a call is waiting for (the Claude rules) when the script ends, is stopped or runs out of time. */
  private readonly stop = new AbortController();
  /** The timeline the script started on: its commit lands there. Calls after useTimeline go to the scratch copy's active timeline, wrapped in onTimeline. */
  readonly baseTimeline: string;
  /** The timeline the person sees (cutroom.timelines.show changes it when the script ends). */
  private shownTimeline: string;
  /** Changes so far, counted one by one (the limit is on these). */
  private leafCount = 0;

  constructor(
    file: ProjectFile,
    view: ViewInfo,
    private readonly author: Author,
    private readonly mediaHost: MediaHost | null,
    options: { projectId?: string; jobs?: AgentJobs | null; owner?: string; failures?: RenderFailures; timeline?: string } = {},
  ) {
    this.failures = options.failures;
    this.projectId = options.projectId ?? 'project';
    this.jobs = options.jobs ?? null;
    this.owner = options.owner ?? `${author.name}/${author.session ?? ''}`;
    this.ed = new Editor(structuredClone(file));
    this.shownTimeline = this.ed.activeTimeline;
    // run_script's `timeline`: the script works on that timeline (the person's view stays).
    if (options.timeline) this.ed.switchTimeline(options.timeline);
    this.baseTimeline = this.ed.activeTimeline;
    this.startDoc = this.ed.doc;
    this.baseVersion = this.ed.version;
    this.view = structuredClone(view);
    this.handlers = this.buildHandlers();
  }

  /** The script ended (or was stopped): host work still running for it stops. */
  end(): void {
    this.stop.abort();
  }

  /** Method names a script may call (the sandbox builds `cutroom.*` from these). */
  get methods(): string[] {
    return [...this.handlers.keys()];
  }

  get doc(): Doc {
    return this.ed.doc;
  }

  /** Call one API method by name with JSON-like arguments. */
  async call(method: string, args: unknown): Promise<unknown> {
    this.calls += 1;
    if (this.calls > SCRIPT_LIMITS.maxCalls) fail(`A script may make at most ${SCRIPT_LIMITS.maxCalls} API calls.`);
    const handler = typeof method === 'string' ? this.handlers.get(method) : undefined;
    if (!handler) fail(`cutroom.${String(method).slice(0, 60)} is not part of the Cutroom API. Read api_docs.`);
    if (!Array.isArray(args) || args.length > 8) fail('Arguments must be a list.');
    const result = await handler(...args);
    return result === undefined ? null : result;
  }

  /** The timelines this script changed, made or deleted (not the project's shared parts). */
  get touchedTimelines(): string[] {
    const ids = new Set([...timelineList(this.startDoc), ...timelineList(this.ed.doc)].map((t) => t.id));
    return [...ids].filter((id) => !sameTimeline(this.startDoc, this.ed.doc, id));
  }

  /** The batch to commit, or null when the script changed nothing (view changes still apply). */
  finish(label?: string): ScriptCommit | null {
    const view = this.viewChanged ? this.viewChange : null;
    if (this.commands.length === 0 && !view) return null;
    const changed = new Set<string>();
    const before = new Map(this.startDoc.clips.map((c) => [c.id, c]));
    // "Show on timeline" is about the timeline the script started on.
    for (const c of timelineData(this.ed.doc, this.baseTimeline)?.clips ?? []) if (before.get(c.id) !== c) changed.add(c.id);
    const text = cleanLabel(label, 120);
    const n = this.leafCount;
    const body: CommandBody = { type: 'batch', label: text || `Made ${n} change${n === 1 ? '' : 's'}`, commands: this.commands };
    return {
      body,
      baseVersion: this.baseVersion,
      author: this.author,
      viaImport: this.createdMedia.size > 0,
      view,
      // Names are as the script left them (a later layer renames "Video 2" to "Video 3").
      changes: this.changes.map((c) => (typeof c === 'string' ? c : c(this.ed.doc))),
      changedClipIds: [...changed],
      newFiles: [...this.newFiles],
      projectId: this.projectId,
      usedJobs: [...this.usedJobs],
      ...(this.animationRenders.length ? { animations: [...this.animationRenders] } : {}),
      timeline: this.baseTimeline,
    };
  }

  get commandCount(): number {
    return this.leafCount;
  }

  // ------------------------------------------------------------------ internals

  private get fps(): number {
    return this.ed.doc.settings.fps;
  }

  private t(v: unknown, what: string): number {
    return toFrames(v, this.fps, what);
  }

  /**
   * Apply one change. Its line in the change list is the History summary (which names
   * a new track by the name it ended up with), or `line(doc)`, worked out when the whole
   * script has run, so it names things as they are at the end.
   */
  private run(body: CommandBody, line?: (doc: Doc) => string): HistoryEntry {
    const parts = flatten(body);
    if (this.leafCount + parts.length > SCRIPT_LIMITS.maxCommands) fail(`A script may make at most ${SCRIPT_LIMITS.maxCommands} changes.`);
    const viaImport = parts.some((p) => (p.type === 'addMedia' || p.type === 'swapAnimation') && this.createdMedia.has(p.media.id));
    const before = this.ed.doc;
    // The timeline this call edits (cutroom.useTimeline moves it): the scratch copy's active one.
    const target = this.ed.activeTimeline;
    const entry = this.ed.apply(body, { author: this.author, baseVersion: this.ed.version, viaImport });
    // Track names can still change later in the script (default names follow the track codes),
    // so the line is described at the end, with every track under the name it has then.
    if (!line && body.type !== 'batch') {
      line = (end) => {
        const names = new Map(end.tracks.map((t) => [t.id, t.name]));
        // A track this change renames keeps its name from before the change ("Renamed \"A\" to \"B\"");
        // every other track is named as it is at the end.
        const keep = body.type === 'renameTrack' ? body.trackId : null;
        const renamed = { ...before, tracks: before.tracks.map((t) => (t.id !== keep && names.has(t.id) ? { ...t, name: names.get(t.id)! } : t)) };
        const b = body.type === 'addTrack' && names.has(body.track.id) ? { ...body, track: { ...body.track, name: names.get(body.track.id)! } } : body;
        return isTimelineCommand(b) ? describeTimelineCommand(before, b, this.author) : describeCommand(renamed, b);
      };
    }
    // What the core had to tell (a crossfade made shorter, clips overlapped) goes with the line,
    // so the agent learns it too.
    const note = [this.ed.noteFor(entry.id)?.text, this.ed.lineNoteFor(entry.id)].filter(Boolean).map((t) => t!.replace(/\.$/, '')).join('. ');
    const described = line;
    if (described && note) line = (end) => `${described(end).replace(/\.$/, '')}. ${note}`;
    // Changes on another timeline than the one the script started on go in an onTimeline (so the
    // commit lands each where it was made, whatever the person shows meanwhile).
    for (const part of parts) {
      const last = this.commands[this.commands.length - 1];
      if (target === this.baseTimeline || isTimelineCommand(part)) this.commands.push(part);
      else if (last?.type === 'onTimeline' && last.timelineId === target) last.commands.push(part);
      else this.commands.push({ type: 'onTimeline', timelineId: target, commands: [part] });
    }
    this.leafCount += parts.length;
    this.changes.push(line ?? entry.summary);
    return entry;
  }

  private clipById(ref: unknown): Clip {
    const id = refId(ref, 'clip');
    return this.ed.doc.clips.find((c) => c.id === id) ?? fail(`No clip with id "${id.slice(0, 60)}" (it may have been deleted or split; re-read with cutroom.project()).`);
  }

  private trackByRef(ref: unknown): Track {
    const id = refId(ref, 'track');
    const doc = this.ed.doc;
    const byId = doc.tracks.find((t) => t.id === id);
    if (byId) return byId;
    const codes = trackCodes(doc);
    const code = id.toUpperCase();
    for (const [tid, c] of codes) if (c === code) return doc.tracks.find((t) => t.id === tid)!;
    return fail(`No track "${id.slice(0, 60)}". Use a track id or a code such as V1, A1, C1 or T1.`);
  }

  private mediaById(ref: unknown): MediaItem {
    const id = refId(ref, 'media');
    const media = this.ed.doc.media;
    const byId = media.find((m) => m.id === id);
    if (byId) return byId;
    // A file's exact name works too, when only one file has it.
    const named = media.filter((m) => m.name === id);
    if (named.length === 1) return named[0];
    if (named.length > 1) return fail(`${named.length} media files are named "${id.slice(0, 60)}". Pass the id of the one you mean: ${named.slice(0, 5).map((m) => m.id).join(', ')}.`);
    return fail(`No media with the id or name "${id.slice(0, 60)}". cutroom.project() lists the files under "media", each with its id.`);
  }

  private commentById(ref: unknown) {
    const id = refId(ref, 'comment');
    return this.ed.doc.comments.find((c) => c.id === id) ?? fail(`No open comment with id "${id.slice(0, 60)}".`);
  }

  private clipOut(id: string): ClipInfo {
    const clip = this.ed.doc.clips.find((c) => c.id === id) ?? fail('The clip is gone.');
    return clipInfo(this.ed.doc, clip, undefined, this.failures);
  }

  private trackOut(id: string): TrackInfo {
    return trackInfo(this.ed.doc, this.ed.doc.tracks.find((t) => t.id === id)!);
  }

  /** The first track of a kind (top-most), made when there is none. */
  private trackFor(kind: TrackKind): Track {
    const found = this.ed.doc.tracks.find((t) => t.kind === kind);
    if (found) return found;
    const track: Track = { id: newId('track'), name: nextTrackName(this.ed.doc.tracks, kind), kind, autoName: true };
    this.run({ type: 'addTrack', track, index: insertIndexFor(this.ed.doc.tracks, kind) });
    return this.ed.doc.tracks.find((t) => t.id === track.id)!;
  }

  /**
   * Where a new caption or title goes: the first track of that kind (top first)
   * that is free for [start, end), or a new track of that kind above them.
   */
  private textTrackFor(kind: 'captions' | 'text', start: number, end: number): Track {
    const d = this.ed.doc;
    const free = d.tracks.find((t) => t.kind === kind && !d.clips.some((c) => c.trackId === t.id && start < clipEnd(c) && c.start < end));
    if (free) return free;
    const track: Track = { id: newId('track'), name: nextTrackName(d.tracks, kind), kind, autoName: true };
    const first = d.tracks.findIndex((t) => t.kind === kind);
    this.run({ type: 'addTrack', track, index: first >= 0 ? first : insertIndexFor(d.tracks, kind) });
    return this.ed.doc.tracks.find((t) => t.id === track.id)!;
  }

  /**
   * A copy of a clip on a NEW video track right above its own track, at the same
   * time (the agent's work as a layer the person can hide, move or delete). The
   * copy is silent, so the sound is never doubled: the original keeps playing it.
   */
  private layerCopy(clip: Clip, name?: string, range?: { start: number; end: number }): Clip {
    const d = this.ed.doc;
    const source = d.tracks.find((t) => t.id === clip.trackId)!;
    if (source.kind !== 'video') {
      fail(
        source.kind === 'audio'
          ? 'Only clips on video tracks can be layered: two copies of an audio clip would both play. Change the audio clip itself (setAudio), or replace its media in place.'
          : 'Captions and titles are layers already: add new ones on a track of their own with addText({ track: "new" }).',
      );
    }
    // A name already used gets a number ("Brighter intro 2"), so two layers are easy to tell apart.
    const track: Track = name ? { id: newId('track'), name: uniqueTrackName(d.tracks, name), kind: 'video' } : { id: newId('track'), name: nextTrackName(d.tracks, 'video'), kind: 'video', autoName: true };
    const { editedBy: _by, ...rest } = clip;
    const media = clip.mediaId ? d.media.find((m) => m.id === clip.mediaId) : undefined;
    // The copy's edits on parts of it are its own (new ids), so changing one never changes the other.
    const [fresh] = freshRangeIds([rest], newId);
    const copy: Omit<Clip, 'editedBy'> = { ...fresh, id: newId('clip'), trackId: track.id };
    if (media?.probe.hasAudio && media.kind === 'video' && !clip.audioDetached) {
      copy.volume = 0;
      delete copy.fadeIn;
      delete copy.fadeOut;
    }
    // One change in the list: the copy, cut to the part asked for (the trims are part of the same step).
    const a = range?.start ?? clip.start;
    const b = range?.end ?? clipEnd(clip);
    const commands: CommandBody[] = [
      { type: 'addTrack', track, index: d.tracks.findIndex((t) => t.id === source.id) },
      { type: 'addClip', clip: copy },
    ];
    if (a > clip.start) commands.push({ type: 'trimClip', clipId: copy.id, edge: 'start', delta: a - clip.start });
    if (b < clipEnd(clip)) commands.push({ type: 'trimClip', clipId: copy.id, edge: 'end', delta: b - clipEnd(clip) });
    // Names are shortened in the line, so a long file or track name never pushes it past the label limit.
    const what = media ? `"${short(media.name, 40)}"` : 'the clip';
    const part = a > clip.start || b < clipEnd(clip) ? ` (${formatTimecode(a, this.fps)} to ${formatTimecode(b, this.fps)})` : '';
    const label = (name: string) => `Copied ${what}${part} to the new track "${short(name, 40)}"`;
    this.run({ type: 'batch', label: label(track.name), commands }, (doc) => label(doc.tracks.find((t) => t.id === track.id)?.name ?? track.name));
    return this.ed.doc.clips.find((c) => c.id === copy.id)!;
  }

  /**
   * Add a file, and when it is the first video of a project nobody has named yet, name the
   * project after it (the same rule as an import in the editor; only where the
   * project can be renamed, so not on the headless server).
   */
  private async importAndName(file: NewMediaFile): Promise<MediaItem> {
    const auto = autoProjectName(this.ed.doc, [file]);
    const media = this.addMediaItem(file);
    const host = this.mediaHost;
    if (auto && host?.freeProjectName && this.ed.doc.settings.autoName) {
      const { name: free } = await host.freeProjectName(auto);
      if (free) this.run({ type: 'setSettings', settings: { name: free } });
    }
    return media;
  }

  private addMediaItem(file: NewMediaFile): MediaItem {
    const existing = this.ed.doc.media.find((m) => m.path === file.path);
    if (existing) return existing;
    const media: MediaItem = { id: newId('media'), path: file.path, name: file.name, kind: file.kind, probe: file.probe, proxy: null };
    this.createdMedia.add(media.id);
    this.newFiles.push(file.path);
    this.run({ type: 'addMedia', media });
    return this.ed.doc.media.find((m) => m.id === media.id)!;
  }

  /**
   * The clips an edit on part of the video goes on: one clip, a list of clips, or a track (every
   * clip on it under the range that can take this kind of edit).
   */
  private clipsForRange(ref: unknown, edit: RangeEditKind, start: number, end: number): Clip[] {
    const d = this.ed.doc;
    const can = (c: Clip) => rangeKindsFor(d, c).includes(edit);
    if (Array.isArray(ref)) return ref.map((r) => this.clipById(r));
    const id = refId(ref, 'clip or track');
    const clip = d.clips.find((c) => c.id === id);
    if (clip) return [clip];
    const track = this.trackByRef(ref);
    const under = d.clips.filter((c) => c.trackId === track.id && c.start < end && clipEnd(c) > start).sort((a, b) => a.start - b.start);
    const ok = under.filter(can);
    if (!ok.length) fail(`No clip on ${trackCodes(d).get(track.id) ?? 'that track'} at ${shortRange(start, end, this.fps)} can take a ${edit} change${under.length ? '' : ' (there is no clip there)'}. Pick a time with a clip under it, or another track.`);
    return ok;
  }

  /** The { range: { start, end } } option of the edit calls (timeline times), or null for the whole clip. */
  private rangeOption(o: unknown, allowed: string[] = ['range']): { start: number; end: number } | null {
    const { range } = opts(o, 'options', allowed);
    if (range === undefined || range === null) return null;
    const r = opts(range, 'range', ['start', 'end']);
    if (r.start === undefined || r.end === undefined) fail('range needs a start and an end (timeline times).');
    const start = this.t(r.start, 'range.start');
    const end = this.t(r.end, 'range.end');
    if (end <= start) fail('range.end must be after range.start.');
    return { start, end };
  }

  /** Make an edit on part of the video (one id across its clips) and say where it landed. */
  private rangeEdit(ref: unknown, edit: RangeEditKind, value: RangeValue, range: { start: number; end: number }): RangeEditInfo {
    const clips = this.clipsForRange(ref, edit, range.start, range.end);
    const id = newId('part');
    this.run({ type: 'setRangeEdit', id, edit, value, parts: clips.map((c) => ({ clipId: c.id, start: range.start, end: range.end })) });
    const info = rangeEditInfo(this.ed.doc, id)!;
    if (info.start > range.start || info.end < range.end) info.note = `Cut to the clips under it: ${shortRange(info.start, info.end, this.fps)}.`;
    return info;
  }

  private buildHandlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    const doc = () => this.ed.doc;

    // ---- reading
    h.set('project', () => projectInfo(doc(), versionToken(this.projectId, this.ed.version), this.view, this.failures, this.shownTimeline));
    h.set('clip', (ref) => this.clipOut(this.clipById(ref).id));
    h.set('track', (ref) => this.trackOut(this.trackByRef(ref).id));
    h.set('clipsAt', (at, o) => {
      const frame = this.t(at, 'at');
      const { track } = opts(o, 'options', ['track']);
      const only = track !== undefined ? this.trackByRef(track).id : null;
      const out: ClipInfo[] = [];
      const codes = trackCodes(doc());
      for (const tr of doc().tracks) {
        if (only && tr.id !== only) continue;
        for (const c of doc().clips) if (c.trackId === tr.id && frame >= c.start && frame < clipEnd(c)) out.push(clipInfo(doc(), c, codes));
      }
      return out;
    });
    h.set('frames', (v) => this.t(v, 'time'));
    h.set('timecode', (f) => {
      if (typeof f !== 'number' || !Number.isFinite(f)) fail('timecode() takes a number of frames.');
      return formatTimecode(f, this.fps);
    });

    // ---- the project's size and frame rate
    h.set('setSettings', (o) => {
      const { width, height, fps, madeFor } = opts(o, 'change', ['width', 'height', 'fps', 'madeFor']);
      const whole = (v: unknown, what: string) => {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < LIMITS.minSize || v > LIMITS.maxProjectSize) fail(`${what} must be a whole number of pixels from ${LIMITS.minSize} to ${LIMITS.maxProjectSize}.`);
        return v;
      };
      const settings: { width?: number; height?: number; fps?: number; madeFor?: ReturnType<typeof cleanMadeFor> } = {};
      if (width !== undefined) settings.width = whole(width, 'width');
      if (height !== undefined) settings.height = whole(height, 'height');
      if (fps !== undefined) {
        if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < LIMITS.minFps || fps > LIMITS.maxFps) fail(`fps must be a number from ${LIMITS.minFps} to ${LIMITS.maxFps}.`);
        settings.fps = fps;
      }
      if (madeFor !== undefined) settings.madeFor = cleanMadeFor(madeFor);
      if (Object.keys(settings).length === 0) fail('Give width, height, fps or madeFor.');
      const from = doc().settings.fps;
      this.run({ type: 'setSettings', settings });
      // The view's times move to the new rate too (the playhead and marks stay on the same moment).
      const to = doc().settings.fps;
      if (to !== from) {
        const c = (f: number) => convertFrames(f, from, to);
        this.view = { ...this.view, playhead: c(this.view.playhead), marks: { in: this.view.marks.in === null ? null : c(this.view.marks.in), out: this.view.marks.out === null ? null : c(this.view.marks.out) } };
        if (this.viewChange.playhead !== undefined) this.viewChange.playhead = c(this.viewChange.playhead);
        if (this.viewChange.marks) this.viewChange.marks = { in: this.viewChange.marks.in === null ? null : c(this.viewChange.marks.in), out: this.viewChange.marks.out === null ? null : c(this.viewChange.marks.out) };
      }
      return { ...doc().settings };
    });

    // ---- the project's name: it is the file's name too, so the app moves the file
    h.set('renameProject', async (name) => {
      if (typeof name !== 'string') fail('renameProject takes the new name as text.');
      const clean = safeProjectName(name);
      if (!clean) fail('A project name needs at least one letter or number.');
      const host = this.mediaHost;
      if (!host?.freeProjectName) fail('The project can be renamed only while it is open in Cutroom (renaming moves its file). Open it there, then rename it.');
      if (clean === doc().settings.name) return { name: clean };
      const { name: free, clash } = await host.freeProjectName(clean);
      if (!free) fail('A project name needs at least one letter or number.');
      this.run({ type: 'setSettings', settings: { name: free } });
      const notes: string[] = [];
      if (clean !== name.trim()) notes.push(`Names can't use / \\ : * ? " < > | or start or end with a dot, so it is "${clean}".`);
      if (free !== clean) notes.push(clash === 'project' ? `Another project is called "${clean}", so this one is "${free}".` : `A folder called "${clean}" already exists, so this one is "${free}".`);
      return { name: free, ...(notes.length ? { note: notes.join(' ') } : {}) };
    });

    // ---- tracks
    h.set('addTrack', (kind, o) => {
      if (!['video', 'audio', 'captions', 'text'].includes(kind as string)) fail('Track kind must be "video", "audio", "captions" or "text".');
      const k = kind as TrackKind;
      const { name, index } = opts(o, 'options', ['name', 'index']);
      if (name !== undefined && (typeof name !== 'string' || !name.trim())) fail('A track name must be text.');
      if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0)) fail('index must be a whole number from 0 (the top).');
      // Names from agents lose invisible and direction characters, like every label they give.
      const clean = name !== undefined ? cleanLabel(name, TRACK_NAME_MAX) : '';
      if (name !== undefined && !clean) fail('A track name must have visible text.');
      const track: Track = clean ? { id: newId('track'), name: clean, kind: k } : { id: newId('track'), name: nextTrackName(doc().tracks, k), kind: k, autoName: true };
      // By default a new track goes right above the others of its kind, so it draws in front of them.
      const firstOfKind = doc().tracks.findIndex((t) => t.kind === k);
      this.run({ type: 'addTrack', track, index: (index as number | undefined) ?? (firstOfKind >= 0 ? firstOfKind : insertIndexFor(doc().tracks, k)) });
      return this.trackOut(track.id);
    });
    h.set('removeTrack', (ref) => {
      this.run({ type: 'removeTrack', trackId: this.trackByRef(ref).id });
    });
    h.set('renameTrack', (ref, name) => {
      if (typeof name !== 'string') fail('A track name must be text.');
      const clean = cleanLabel(name, TRACK_NAME_MAX);
      if (!clean) fail('A track name must have visible text.');
      const id = this.trackByRef(ref).id;
      this.run({ type: 'renameTrack', trackId: id, name: clean });
      return this.trackOut(id);
    });
    h.set('moveTrack', (ref, index) => {
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) fail('index must be a whole number from 0 (the top).');
      const id = this.trackByRef(ref).id;
      this.run({ type: 'moveTrack', trackId: id, toIndex: index });
      return this.trackOut(id);
    });
    h.set('setTrackAudio', (ref, change) => {
      const { muted, solo } = opts(change, 'change', ['muted', 'solo']);
      if (muted !== undefined && typeof muted !== 'boolean') fail('muted must be true or false.');
      if (solo !== undefined && typeof solo !== 'boolean') fail('solo must be true or false.');
      const id = this.trackByRef(ref).id;
      this.run({ type: 'setTrackAudio', trackId: id, ...(muted !== undefined ? { muted: muted as boolean } : {}), ...(solo !== undefined ? { solo: solo as boolean } : {}) });
      return this.trackOut(id);
    });

    // ---- clips
    h.set('addClip', (o) => {
      const { media: mref, start, track, in: inT, out: outT } = opts(o, 'options', ['media', 'start', 'track', 'in', 'out']);
      const media = this.mediaById(mref);
      const startF = this.t(start, 'start');
      const total = media.kind === 'image' ? Math.round(5 * this.fps) : mediaFrames(media.probe.durationSec, this.fps);
      const inF = inT === undefined ? 0 : this.t(inT, 'in');
      const outF = outT === undefined ? (media.kind === 'image' ? inF + total : total) : this.t(outT, 'out');
      const tr = track !== undefined ? this.trackByRef(track) : this.trackFor(media.kind === 'audio' ? 'audio' : 'video');
      const id = newId('clip');
      // Footage an agent adds takes a template's house styles (layer copies and duplicates never do).
      this.run({ type: 'addClip', clip: { id, trackId: tr.id, mediaId: media.id, start: startF, in: inF, out: outF }, house: true });
      return this.clipOut(id);
    });
    h.set('addText', (o) => {
      const { text, start, end, length, kind, track, style, position } = opts(o, 'options', ['text', 'start', 'end', 'length', 'kind', 'track', 'style', 'position']);
      if (typeof text !== 'string' || !text.trim()) fail('addText needs text.');
      if (kind !== undefined && kind !== 'caption' && kind !== 'title') fail('kind must be "caption" or "title".');
      const startF = this.t(start, 'start');
      let len: number;
      if (end !== undefined) len = this.t(end, 'end') - startF;
      else if (length !== undefined) len = this.t(length, 'length');
      else len = Math.round(2 * this.fps);
      if (len < 1) fail('The text must end after it starts.');
      const textKind = kind === 'title' ? 'text' : 'captions';
      let tr: Track;
      if (track === 'new') {
        // A track of its own, on top of the others of its kind (pass its id to later calls to keep using it).
        const nt: Track = { id: newId('track'), name: nextTrackName(doc().tracks, textKind), kind: textKind, autoName: true };
        const first = doc().tracks.findIndex((t) => t.kind === textKind);
        this.run({ type: 'addTrack', track: nt, index: first >= 0 ? first : insertIndexFor(doc().tracks, textKind) });
        tr = nt;
      } else tr = track !== undefined ? this.trackByRef(track) : this.textTrackFor(textKind, startF, startF + len);
      const id = newId('clip');
      // A project made from a template starts new text in its house style (and animation).
      const house = style === undefined || style === null ? houseText(doc(), textKind) : {};
      // Safe zones: in a 9:16 project made for a platform, text without a position starts inside its safe area.
      const safe = position === undefined ? safeTextTransform(doc().settings, textKind) : null;
      this.run({ type: 'addClip', clip: { id, trackId: tr.id, mediaId: null, text, start: startF, in: 0, out: len, ...house, ...(safe ? { transform: safe } : {}) } });
      if (style !== undefined && style !== null) this.applyTextStyle(id, style);
      if (position !== undefined) {
        const p = opts(position, 'position', ['x', 'y', 'scale']);
        this.run({ type: 'setClipFrame', clipId: id, transform: { ...DEFAULT_TRANSFORM, ...(p as object) } as never });
      }
      return this.clipOut(id);
    });
    h.set('move', (ref, to) => {
      const clip = this.clipById(ref);
      const { start, track } = opts(to, 'to', ['start', 'track']);
      if (start === undefined && track === undefined) fail('move needs a start, a track or both.');
      this.run({ type: 'moveClip', clipId: clip.id, trackId: track !== undefined ? this.trackByRef(track).id : clip.trackId, start: start !== undefined ? this.t(start, 'start') : clip.start });
      return this.clipOut(clip.id);
    });
    h.set('moveMany', (list) => {
      if (!Array.isArray(list) || list.length === 0) fail('moveMany takes a list of moves.');
      const moves = list.map((m, i) => {
        const { clip, start, track } = opts(m, `moves[${i}]`, ['clip', 'start', 'track']);
        const c = this.clipById(clip);
        return { clipId: c.id, trackId: track !== undefined ? this.trackByRef(track).id : c.trackId, start: start !== undefined ? this.t(start, 'start') : c.start };
      });
      this.run({ type: 'moveClips', moves });
      return moves.map((m) => this.clipOut(m.clipId));
    });
    h.set('moveBeside', (refs, where) => {
      const list = Array.isArray(refs) ? refs : [refs];
      if (list.length === 0) fail('moveBeside needs at least one clip.');
      const { before, after } = opts(where, 'where', ['before', 'after']);
      if ((before === undefined) === (after === undefined)) fail('moveBeside needs one of: before (a clip) or after (a clip).');
      const ids = list.map((r) => this.clipById(r).id);
      this.run({ type: 'insertClips', clipIds: ids, targetId: this.clipById(before ?? after).id, side: before !== undefined ? 'before' : 'after' });
      return ids.map((id) => this.clipOut(id));
    });
    h.set('trim', (ref, to) => {
      const clip = this.clipById(ref);
      const { start, end } = opts(to, 'to', ['start', 'end']);
      if (start === undefined && end === undefined) fail('trim needs a new start, a new end or both.');
      const cmds: CommandBody[] = [];
      if (start !== undefined) {
        const d = this.t(start, 'start') - clip.start;
        if (d !== 0) cmds.push({ type: 'trimClip', clipId: clip.id, edge: 'start', delta: d });
      }
      if (end !== undefined) {
        const newEnd = this.t(end, 'end');
        // The end moves by the same frames whatever the start did.
        const d = newEnd - clipEnd(clip);
        if (d !== 0) cmds.push({ type: 'trimClip', clipId: clip.id, edge: 'end', delta: d });
      }
      for (const c of cmds) this.run(c);
      return this.clipOut(clip.id);
    });
    h.set('split', (ref, at) => {
      const clip = this.clipById(ref);
      const newClipId = newId('clip');
      this.run({ type: 'splitClip', clipId: clip.id, at: this.t(at, 'at'), newClipId });
      return [this.clipOut(clip.id), this.clipOut(newClipId)];
    });
    h.set('remove', (refs, o) => {
      const { ripple } = opts(o, 'options', ['ripple']);
      const list = Array.isArray(refs) ? refs : [refs];
      if (list.length === 0) fail('Nothing to remove.');
      const ids = list.map((r) => this.clipById(r).id);
      if (ripple === true) this.run({ type: 'rippleDelete', clipIds: ids });
      else if (ids.length === 1) this.run({ type: 'deleteClip', clipId: ids[0] });
      else this.run({ type: 'batch', label: `Deleted ${ids.length} clips`, commands: ids.map((clipId) => ({ type: 'deleteClip', clipId })) });
    });
    h.set('closeGaps', (ref) => {
      this.run({ type: 'closeGaps', trackId: this.trackByRef(ref).id });
    });
    h.set('slip', (ref, by) => {
      const clip = this.clipById(ref);
      this.run({ type: 'slipClip', clipId: clip.id, delta: toFrames(by, this.fps, 'by', { signed: true }) });
      return this.clipOut(clip.id);
    });
    h.set('replaceMedia', (ref, mref, o) => {
      const original = this.clipById(ref);
      const media = this.mediaById(mref);
      const { in: inT, out: outT, overlay, length } = opts(o, 'options', ['in', 'out', 'overlay', 'length']);
      if (overlay !== undefined && typeof overlay !== 'boolean') fail('overlay must be true or false.');
      if (length !== undefined && length !== 'clip' && length !== 'media') fail('length must be "clip" (keep the clip\'s length) or "media" (the new file\'s full length).');
      if (length !== undefined && (inT !== undefined || outT !== undefined)) fail('Give either length or in/out, not both.');
      if (length === 'media' && overlay === true) fail('length "media" moves the clips after it, so it cannot be used with overlay.');
      // overlay: the new media goes on a new track above, at the same place; the original stays below.
      const clip = overlay === true ? this.layerCopy(original) : original;
      if (inT === undefined && outT === undefined) this.run({ type: 'replaceClipMedia', clipId: clip.id, mediaId: media.id, ...(length ? { length: length as 'clip' | 'media' } : {}) });
      else {
        const inF = inT === undefined ? 0 : this.t(inT, 'in');
        const outF = outT === undefined ? inF + (clip.out - clip.in) : this.t(outT, 'out');
        this.run({ type: 'replaceClipSource', clipId: clip.id, mediaId: media.id, in: inF, out: outF });
      }
      return this.clipOut(clip.id);
    });
    h.set('layer', (ref, o) => {
      const clip = this.clipById(ref);
      const { start, end, name } = opts(o, 'options', ['start', 'end', 'name']);
      if (name !== undefined && (typeof name !== 'string' || !name.trim())) fail('A track name must be text.');
      const a = start === undefined ? clip.start : this.t(start, 'start');
      const b = end === undefined ? clipEnd(clip) : this.t(end, 'end');
      if (a < clip.start || b > clipEnd(clip) || b <= a) {
        fail(`start and end must be inside the clip (${formatTimecode(clip.start, this.fps)} to ${formatTimecode(clipEnd(clip), this.fps)}), with end after start.`);
      }
      // Only the part asked for is copied (the original is untouched).
      const clean = typeof name === 'string' ? cleanLabel(name, TRACK_NAME_MAX) : undefined;
      if (name !== undefined && !clean) fail('A track name must have visible text.');
      const copy = this.layerCopy(clip, clean, { start: a, end: b });
      return this.clipOut(copy.id);
    });
    h.set('duplicate', (refs) => {
      const list = Array.isArray(refs) ? refs : [refs];
      const ids = list.map((r) => this.clipById(r).id);
      const body = duplicateToNewTracks(doc(), ids) ?? fail('Nothing to duplicate.');
      this.run(body);
      const added = flatten(body).flatMap((c) => (c.type === 'addClip' ? [c.clip.id] : []));
      return added.map((id) => this.clipOut(id));
    });
    h.set('setSpeed', (ref, speed, o) => {
      const clip = this.clipById(ref);
      if (typeof speed !== 'number' || !Number.isFinite(speed)) fail(`Speed must be a number from ${MIN_SPEED} to ${MAX_SPEED}.`);
      const { ripple } = opts(o, 'options', ['ripple']);
      this.run({ type: 'setClipSpeed', clipId: clip.id, speed, ripple: ripple !== false });
      return this.clipOut(clip.id);
    });
    h.set('setSpeedCurve', (ref, curve, o) => {
      const clip = this.clipById(ref);
      const { ripple } = opts(o, 'options', ['ripple']);
      this.run({ type: 'setSpeedCurve', clipId: clip.id, curve: apiCurve(curve), ripple: ripple !== false });
      return this.clipOut(clip.id);
    });
    h.set('reverse', (ref, on) => {
      const clip = this.clipById(ref);
      this.run({ type: 'reverseClip', clipId: clip.id, reverse: on !== false });
      return this.clipOut(clip.id);
    });
    h.set('freeze', (ref, at, length) => {
      const clip = this.clipById(ref);
      const holdClipId = newId('clip');
      this.run({ type: 'freezeFrame', clipId: clip.id, at: this.t(at, 'at'), length: this.t(length, 'length'), holdClipId, restClipId: newId('clip') });
      return this.clipOut(holdClipId);
    });
    h.set('setAudio', (ref, change, o) => {
      const { volume, fadeIn, fadeOut, muted } = opts(change, 'change', ['volume', 'fadeIn', 'fadeOut', 'muted']);
      if (volume !== undefined && (typeof volume !== 'number' || !Number.isFinite(volume))) fail('volume must be a number from 0 to 2.');
      if (muted !== undefined && typeof muted !== 'boolean') fail('muted must be true or false.');
      const range = this.rangeOption(o);
      if (range) {
        if (fadeIn !== undefined || fadeOut !== undefined || muted !== undefined || volume === undefined) fail('On part of a clip only the volume can change (fades are for the whole clip).');
        return this.rangeEdit(ref, 'volume', { volume: volume as number }, range);
      }
      const clip = this.clipById(ref);
      this.run({
        type: 'setClipAudio',
        clipId: clip.id,
        ...(volume !== undefined ? { volume: volume as number } : {}),
        ...(muted !== undefined ? { muted: muted as boolean } : {}),
        ...(fadeIn !== undefined ? { fadeIn: this.t(fadeIn, 'fadeIn') } : {}),
        ...(fadeOut !== undefined ? { fadeOut: this.t(fadeOut, 'fadeOut') } : {}),
      });
      return this.clipOut(clip.id);
    });
    h.set('detachAudio', (ref, o) => {
      const clip = this.clipById(ref);
      const { track } = opts(o, 'options', ['track']);
      let tr: Track;
      if (track !== undefined) tr = this.trackByRef(track);
      else {
        // The first audio track with room, or a new one.
        const free = doc().tracks.find((t) => t.kind === 'audio' && !doc().clips.some((c) => c.trackId === t.id && clip.start < clipEnd(c) && c.start < clipEnd(clip)));
        if (free) tr = free;
        else {
          const nt: Track = { id: newId('track'), name: nextTrackName(doc().tracks, 'audio'), kind: 'audio', autoName: true };
          this.run({ type: 'addTrack', track: nt, index: insertIndexFor(doc().tracks, 'audio') });
          tr = nt;
        }
      }
      const newClipId = newId('clip');
      this.run({ type: 'detachAudio', clipId: clip.id, newClipId, trackId: tr.id });
      return this.clipOut(newClipId);
    });
    h.set('setFrame', (ref, change, o) => {
      const c = opts(change, 'change', ['transform', 'crop', 'fit', 'opacity', 'background']);
      const range = this.rangeOption(o);
      if (range) {
        if (Object.keys(c).some((k) => k !== 'opacity') || typeof c.opacity !== 'number') fail('On part of a clip only the opacity can change (position, crop, fit and background are for the whole clip).');
        return this.rangeEdit(ref, 'opacity', { opacity: c.opacity as number }, range);
      }
      const clip = this.clipById(ref);
      const body: Extract<CommandBody, { type: 'setClipFrame' }> = { type: 'setClipFrame', clipId: clip.id };
      if (c.transform !== undefined) {
        if (c.transform === null) body.transform = null;
        else body.transform = { ...(clip.transform ?? DEFAULT_TRANSFORM), ...opts(c.transform, 'transform', ['x', 'y', 'scale', 'rotation']) } as never;
      }
      if (c.crop !== undefined) body.crop = c.crop as never;
      if (c.fit !== undefined) body.fit = c.fit as never;
      if (c.opacity !== undefined) body.opacity = c.opacity as never;
      if (c.background !== undefined) body.background = c.background as never;
      this.run(body);
      return this.clipOut(clip.id);
    });
    h.set('setColor', (ref, color, o) => {
      const range = this.rangeOption(o);
      if (range) {
        if (color === null || typeof color !== 'object') fail('Give the color values for the range (to take an adjustment off, use cutroom.adjustments.remove).');
        const c = opts(color, 'color', ['exposure', 'contrast', 'saturation', 'temperature']);
        return this.rangeEdit(ref, 'look', { adjust: { ...NEUTRAL_ADJUST, ...c } as never }, range);
      }
      const clip = this.clipById(ref);
      if (color === null) this.run({ type: 'setClipAdjust', clipId: clip.id, adjust: null });
      else {
        const c = opts(color, 'color', ['exposure', 'contrast', 'saturation', 'temperature']);
        this.run({ type: 'setClipAdjust', clipId: clip.id, adjust: { ...(clip.adjust ?? NEUTRAL_ADJUST), ...c } as never });
      }
      return this.clipOut(clip.id);
    });
    h.set('setFilter', (ref, filter, o) => {
      if (filter !== null && typeof filter !== 'string') fail('A filter is a name such as "vivid", or null.');
      const range = this.rangeOption(o);
      if (range) {
        if (filter === null) fail('Give a filter name for the range (to take an adjustment off, use cutroom.adjustments.remove).');
        return this.rangeEdit(ref, 'look', { filter: filter as string }, range);
      }
      const clip = this.clipById(ref);
      this.run(filter === null ? { type: 'setClipAdjust', clipId: clip.id, adjust: null, filter: null } : { type: 'setClipAdjust', clipId: clip.id, filter });
      return this.clipOut(clip.id);
    });
    h.set('setTransition', (ref, edge, kind, length, options) => {
      const clip = this.clipById(ref);
      if (edge !== 'in' && edge !== 'out') fail('edge must be "in" or "out".');
      // An effect name is a crossfade with that look (core/transitionFx.ts).
      const effect = TRANSITION_EFFECTS.includes(kind as TransitionEffect) ? (kind as TransitionEffect) : undefined;
      if (kind !== null && kind !== 'crossfade' && kind !== 'fadeBlack' && !effect) fail(`kind must be "crossfade", "fadeBlack", an effect (${TRANSITION_EFFECTS.join(', ')}) or null.`);
      if (effect && edge !== 'in') fail(`A ${effect} transition goes on the start of the later clip (edge "in"), like a crossfade.`);
      const o = opts(options, 'options', ['direction', 'color']);
      if (o.direction !== undefined && !TRANSITION_DIRECTIONS.includes(o.direction as never)) fail(`direction must be one of: ${TRANSITION_DIRECTIONS.join(', ')}.`);
      if (o.color !== undefined && (typeof o.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(o.color))) fail('color must look like #1a2b3c.');
      if (!effect && (o.direction !== undefined || o.color !== undefined)) fail('direction and color go with an effect (whip, slide, push; dip).');
      this.run({
        type: 'setClipTransition',
        clipId: clip.id,
        edge,
        kind: effect ? 'crossfade' : (kind as 'crossfade' | 'fadeBlack' | null),
        ...(length !== undefined && length !== null ? { length: this.t(length, 'length') } : {}),
        ...(effect ? { effect } : {}),
        ...(effect && o.direction !== undefined ? { direction: o.direction as never } : {}),
        ...(effect && o.color !== undefined ? { color: o.color as string } : {}),
      });
      return this.clipOut(clip.id);
    });
    h.set('setText', (ref, text) => {
      const clip = this.clipById(ref);
      if (typeof text !== 'string') fail('Text must be a string.');
      this.run({ type: 'setClipText', clipId: clip.id, text });
      return this.clipOut(clip.id);
    });
    h.set('resetEdit', (ref, edit) => {
      const clip = this.clipById(ref);
      if (typeof edit !== 'string' || !(EDIT_KEYS as readonly string[]).includes(edit)) fail(`edit must be one of: ${EDIT_KEYS.join(', ')}.`);
      this.run({ type: 'resetClipEdit', clipId: clip.id, edit: edit as EditKey });
      return this.clipOut(clip.id);
    });
    h.set('setTextStyle', (ref, style) => {
      const clip = this.clipById(ref);
      if (style === null) this.run({ type: 'setTextStyle', clipId: clip.id, style: null });
      else this.applyTextStyle(clip.id, style);
      return this.clipOut(clip.id);
    });

    // ---- auto captions
    h.set('generateCaptions', async (o) => this.generateCaptions(o));

    // ---- keyframes
    h.set('animate', (ref, prop, keys) => {
      const clip = this.clipById(ref);
      if (typeof prop !== 'string' || !(KEY_PROPS as readonly string[]).includes(prop)) fail(`The property must be one of: ${KEY_PROPS.join(', ')}.`);
      const p = prop as KeyProp;
      if (!keyPropsFor(doc(), clip).includes(p)) fail(p === 'volume' ? 'This clip has no audio to animate (a freeze frame, a still, or audio on its own track: animate that audio clip).' : 'Only video and image clips have a picture to animate.');
      if (p.startsWith('mask') && !clip.mask && keys !== null && (!Array.isArray(keys) || keys.length)) fail('This clip has no mask to animate. Add one with setMask first.');
      if (!Array.isArray(keys)) fail('Give the keyframes as a list: [[time, value], [time, value, "linear"], ...] (an empty list takes them off).');
      if (keys.length > 100) fail('At most 100 keyframes on one property.');
      const end = clipEnd(clip);
      const list: Keyframe[] = keys.map((k, i) => {
        const o = Array.isArray(k) ? { at: k[0], value: k[1], ease: k[2] } : opts(k, `keyframe ${i + 1}`, ['at', 'value', 'ease']);
        const at = this.t(o.at, `keyframe ${i + 1} time`);
        if (at < clip.start || at >= end) fail(`Keyframe ${i + 1} is at ${formatTimecode(at, this.fps)}, outside the clip (${formatTimecode(clip.start, this.fps)} to ${formatTimecode(end, this.fps)}). Put keyframes on the clip.`);
        if (typeof o.value !== 'number' || !Number.isFinite(o.value)) fail(`Keyframe ${i + 1} needs a number value.`);
        if (o.ease !== undefined && o.ease !== null && !(EASES as readonly string[]).includes(o.ease as string)) fail(`Easing must be one of: ${EASES.join(', ')}.`);
        return { at: keyAt(clip, at), value: o.value as number, ...(o.ease && o.ease !== 'inOut' ? { ease: o.ease as Ease } : {}) };
      });
      // In footage order (a reversed clip plays its footage backwards).
      list.sort((x, y) => x.at - y.at);
      for (let i = 1; i < list.length; i += 1) if (list[i].at === list[i - 1].at) fail('Two keyframes are at the same time. Give each keyframe its own time.');
      this.run({ type: 'setKeyframes', clipId: clip.id, keyframes: { [p]: list.length ? list : null } });
      return this.clipOut(clip.id);
    });
    const preset = (id: PresetId) => (ref: unknown, o: unknown) => {
      const clip = this.clipById(ref);
      const allowed = id === 'shrinkToCorner' ? ['at', 'corner', 'length', 'size'] : id === 'punchIn' ? ['at', 'amount', 'length'] : id === 'scroll' ? ['at', 'end', 'direction'] : ['at', 'end', 'amount'];
      const c = opts(o, 'options', allowed);
      const at = c.at !== undefined ? this.t(c.at, 'at') : clip.start;
      if (c.corner !== undefined && !(CORNERS as readonly string[]).includes(c.corner as string)) fail(`corner must be one of: ${CORNERS.join(', ')}.`);
      if (c.direction !== undefined && c.direction !== 'down' && c.direction !== 'up') fail('direction must be "down" or "up".');
      const num = (v: unknown, what: string) => {
        if (v === undefined) return undefined;
        if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${what} must be a number.`);
        return v;
      };
      const length = c.length !== undefined ? this.t(c.length, 'length') : c.end !== undefined ? this.t(c.end, 'end') - at : undefined;
      if (length !== undefined && length < 1) fail('The animation must last at least one frame.');
      try {
        const commands = presetCommands(doc(), clip, id, { at, corner: c.corner as Corner | undefined, length, amount: num(c.size ?? c.amount, id === 'shrinkToCorner' ? 'size' : 'amount'), direction: c.direction as 'down' | 'up' | undefined });
        this.run(commands.length === 1 ? commands[0] : { type: 'batch', label: `Added the ${PRESET_LABEL[id].toLowerCase()} animation`, commands });
      } catch (err) {
        if (err instanceof PresetError) fail(err.message);
        throw err;
      }
      return this.clipOut(clip.id);
    };
    h.set('shrinkToCorner', preset('shrinkToCorner'));
    h.set('punchIn', preset('punchIn'));
    h.set('pushIn', preset('pushIn'));
    h.set('kenBurns', preset('kenBurns'));
    h.set('scroll', preset('scroll'));

    // ---- adjustments (edits on a range); rangeEdits.* is their old name, kept as an alias
    const rangeById = (id: unknown) => {
      if (typeof id !== 'string' && !(id && typeof id === 'object')) fail('Pass the id of an adjustment (from adjustments.list or read_project).');
      const key = refId(id, 'adjustment');
      return rangeEditInfo(doc(), key) ?? fail(`No adjustment with id "${key.slice(0, 60)}" (it may have been reset, or its clips deleted).`);
    };
    h.set('adjustments.list', () => rangeEditInfos(doc()));
    h.set('adjustments.update', (ref, change) => {
      const info = rangeById(ref);
      const c = opts(change, 'change', ['start', 'end', 'filter', 'color', 'volume', 'opacity']);
      const piece = rangeEditsById(doc()).get(info.id)![0].piece;
      let value: RangeValue = { adjust: piece.adjust, filter: piece.filter, volume: piece.volume, opacity: piece.opacity };
      if (info.edit === 'look') {
        if (c.volume !== undefined || c.opacity !== undefined) fail('This is a color adjustment: change its filter or color.');
        if (c.filter !== undefined) {
          if (typeof c.filter !== 'string') fail('A filter is a name such as "vivid".');
          value = { filter: c.filter };
        }
        if (c.color !== undefined) value = { adjust: { ...(piece.adjust ?? NEUTRAL_ADJUST), ...opts(c.color, 'color', ['exposure', 'contrast', 'saturation', 'temperature']) } as never };
      } else if (info.edit === 'volume') {
        if (c.filter !== undefined || c.color !== undefined || c.opacity !== undefined) fail('This is a volume adjustment: change its volume.');
        if (c.volume !== undefined) value = { volume: c.volume as number };
      } else {
        if (c.filter !== undefined || c.color !== undefined || c.volume !== undefined) fail('This is an opacity adjustment: change its opacity.');
        if (c.opacity !== undefined) value = { opacity: c.opacity as number };
      }
      const clean: RangeValue = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
      if (c.start === undefined && c.end === undefined) {
        this.run({ type: 'setRangeEdit', id: info.id, edit: info.edit, value: clean });
        return rangeEditInfo(doc(), info.id);
      }
      // New times: on every track the edit is on, it covers the clips there under the new times.
      const start = c.start !== undefined ? this.t(c.start, 'start') : info.start;
      const end = c.end !== undefined ? this.t(c.end, 'end') : info.end;
      if (end <= start) fail('end must be after start.');
      const tracks = [...new Set(rangeEditsById(doc()).get(info.id)!.map((x) => x.clip.trackId))];
      const d = doc();
      const clips = tracks.flatMap((t) => d.clips.filter((x) => x.trackId === t && x.start < end && clipEnd(x) > start && rangeKindsFor(d, x).includes(info.edit)));
      if (!clips.length) fail(`No clip under ${shortRange(start, end, this.fps)} on the edit's tracks can take it. Pick times over its clips.`);
      this.run({ type: 'setRangeEdit', id: info.id, edit: info.edit, value: clean, parts: clips.map((x) => ({ clipId: x.id, start, end })) });
      return rangeEditInfo(doc(), info.id);
    });
    h.set('adjustments.remove', (ref) => {
      this.run({ type: 'removeRangeEdit', id: rangeById(ref).id });
    });
    for (const m of ['list', 'update', 'remove']) h.set(`rangeEdits.${m}`, h.get(`adjustments.${m}`)!);

    // ---- comments
    h.set('comments.list', (o) => {
      const { kind = 'comment', by, timeline } = o === undefined || o === null ? {} : opts(o, 'options', ['kind', 'by', 'timeline']);
      if (kind !== 'comment' && kind !== 'marker' && kind !== 'all') fail('kind must be "comment", "marker" or "all".');
      if (by !== undefined && by !== 'person' && by !== 'agent') fail('by must be "person" or "agent".');
      const keep = (c: Doc['comments'][number]) => (kind === 'all' || (kind === 'marker') === (c.kind === 'marker')) && (by === undefined || (by === 'person') === (c.author.kind === 'user'));
      if (timeline === undefined) return doc().comments.filter(keep).map((c) => commentInfo(doc(), c));
      // Another timeline, or "all" (a version's notes that its timeline has too are listed once, there).
      const notes = timeline === 'all' ? notesInScope(doc(), 'all') : notesInScope(viewOf(doc(), timelineByRef(doc(), timeline).id), 'this');
      const clipsOf = new Map(allTimelines(doc()).map((t) => [t.id, t.data.clips]));
      return notes
        .filter((n) => keep(n.comment))
        .map((n) => ({ ...commentInfo({ ...doc(), clips: clipsOf.get(n.place.id) ?? [] }, n.comment), timeline: n.place.id, timelineName: placeName(n.place) }));
    });
    // History lines by timeline (the one this script edits, another, or "all").
    h.set('history', (o) => {
      const { timeline, limit } = o === undefined || o === null ? {} : opts(o, 'options', ['timeline', 'limit']);
      if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 200)) fail('limit must be a whole number from 1 to 200.');
      const d = doc();
      const lines = timeline === 'all' ? historyInScope(this.ed.history, d, 'all') : historyInScope(this.ed.history, timeline === undefined ? d : viewOf(d, timelineByRef(d, timeline).id), 'this');
      const named = hasSeveralTimelines(d);
      return lines.slice(-((limit as number | undefined) ?? 20)).map(({ entry: e, place }) => ({
        summary: e.summary,
        author: e.author.name,
        version: e.version,
        ...(e.undone ? { undone: true } : {}),
        ...(named ? { timeline: place ? placeName(place) : 'a deleted timeline' } : {}),
      }));
    });
    const addNote = (o: unknown, marker: boolean) => {
      const { at, end, text: rawText, name, clip, kind, color } = marker ? { ...opts(o, 'options', ['at', 'end', 'name', 'clip', 'color']), text: undefined, kind: 'marker' } : opts(o, 'options', ['at', 'end', 'text', 'clip', 'kind', 'color']);
      const text = marker ? name : rawText;
      if (kind !== undefined && kind !== 'comment' && kind !== 'marker') fail('kind must be "comment" or "marker".');
      const isMarkerNote = kind === 'marker';
      if (typeof text !== 'string' || !text.trim()) fail(isMarkerNote ? 'A marker needs a name.' : 'A comment needs text.');
      if (color !== undefined && !isMarkerNote) fail('Only markers have a color. Pass kind: "marker", or leave color out.');
      const frame = this.t(at, 'at');
      let target: Clip | undefined;
      if (clip !== undefined) target = this.clipById(clip);
      else {
        for (const tr of doc().tracks) {
          target = doc().clips.find((c) => c.trackId === tr.id && frame >= c.start && frame < clipEnd(c));
          if (target) break;
        }
      }
      let range: { clipId: string; at: number; end?: number; endClipId?: string };
      if (end !== undefined) {
        // The whole range asked for, across clips too: its start on the clip under the start
        // (the one named, if it is there), its end on the clip under the end, each moving with its clip.
        const endF = this.t(end, 'end');
        if (endF <= frame) fail('A comment range must end after it starts.');
        if (target && (frame < target.start || frame >= clipEnd(target))) fail('The comment time must be inside the clip.');
        range = noteRange(doc(), frame, endF, target?.id);
      } else {
        if (!target) fail('There is no clip at that time to comment on.');
        if (frame < target.start || frame >= clipEnd(target)) fail('The comment time must be inside the clip.');
        range = { clipId: target.id, at: toClipTime(target, frame) };
      }
      const id = newId('comment');
      this.run({ type: 'addComment', comment: { id, ...range, text: text.trim(), ...(isMarkerNote ? { kind: 'marker' as const } : {}), ...(color !== undefined ? { color: color as MarkerColor } : {}) } });
      return commentInfo(doc(), doc().comments.find((c) => c.id === id)!);
    };
    h.set('comments.add', (o) => addNote(o, false));
    h.set('addMarker', (o) => addNote(o, true));
    h.set('comments.setKind', (ref, kind) => {
      const c = this.commentById(ref);
      if (kind !== 'comment' && kind !== 'marker') fail('kind must be "comment" or "marker".');
      this.run({ type: 'setNoteKind', commentId: c.id, kind });
      return commentInfo(doc(), doc().comments.find((x) => x.id === c.id)!);
    });
    // Edit a note you wrote: new text (a string, or { text }) and/or a marker's color. One undo step.
    const editNote = (ref: unknown, change: unknown, marker: boolean) => {
      const c = this.commentById(ref);
      let text: unknown;
      let color: unknown;
      if (typeof change === 'string') text = change;
      else if (marker) ({ name: text, color } = opts(change, 'change', ['name', 'color']));
      else ({ text, color } = opts(change, 'change', ['text', 'color']));
      if (marker && c.kind !== 'marker') fail('That is a comment, not a marker. Edit it with cutroom.comments.edit.');
      if (text === undefined && color === undefined) fail(marker ? 'Pass a new name and/or color.' : 'Pass new text (or a color for a marker).');
      if (text !== undefined && (typeof text !== 'string' || !text.trim())) fail(c.kind === 'marker' ? 'A marker needs a name.' : 'A comment needs text.');
      if (color !== undefined && c.kind !== 'marker') fail('Only markers have a color. Make it a marker first (comments.setKind).');
      this.run({ type: 'editComment', commentId: c.id, ...(text !== undefined ? { text: (text as string).trim() } : {}), ...(color !== undefined ? { color: color as MarkerColor } : {}) });
      return commentInfo(doc(), doc().comments.find((x) => x.id === c.id)!);
    };
    h.set('comments.edit', (ref, change) => editNote(ref, change, false));
    h.set('editMarker', (ref, change) => editNote(ref, change, true));
    h.set('comments.resolve', (ref, reply) => {
      const c = this.commentById(ref);
      if (reply !== undefined && reply !== null && typeof reply !== 'string') fail('A reply must be text.');
      this.run({ type: 'resolveComment', commentId: c.id, ...(typeof reply === 'string' && reply.trim() ? { note: reply.trim() } : {}) });
    });
    h.set('comments.remove', (ref) => {
      this.run({ type: 'deleteComment', commentId: this.commentById(ref).id });
    });

    // ---- view
    h.set('view.get', () => structuredClone(this.view));
    h.set('view.setPlayhead', (at) => {
      this.view.playhead = this.t(at, 'at');
      this.viewChange.playhead = this.view.playhead;
      this.viewChanged = true;
    });
    h.set('view.setMarks', (marks) => {
      if (marks === null) this.view.marks = { in: null, out: null };
      else {
        const m = opts(marks, 'marks', ['in', 'out']);
        const a = this.t(m.in, 'in');
        const b = this.t(m.out, 'out');
        if (b <= a) fail('The out mark must be after the in mark.');
        this.view.marks = { in: a, out: b };
      }
      this.viewChange.marks = { ...this.view.marks };
      this.viewChanged = true;
    });
    h.set('view.select', (refs) => {
      if (!Array.isArray(refs)) fail('select takes a list of clips.');
      this.view.selection = refs.map((r) => this.clipById(r).id);
      this.viewChange.selection = [...this.view.selection];
      this.viewChanged = true;
    });

    // ---- media
    // ---- animation clips: src/api/animationApi.ts
    for (const [name, fn] of animationHandlers({
      doc,
      run: (body, line) => void this.run(body, line),
      t: (v, what) => this.t(v, what),
      clip: (ref) => this.clipById(ref),
      track: (ref) => this.trackByRef(ref),
      clipOut: (id) => this.clipOut(id),
      markCreated: (id) => void this.createdMedia.add(id),
      host: this.mediaHost,
      author: this.author,
      renders: this.animationRenders,
      failures: this.failures,
    })) h.set(name, fn);

    h.set('media.list', () => doc().media.map((m) => mediaInfo(doc(), m)));
    h.set('media.probe', async (ref) => {
      const media = this.mediaById(ref);
      const host = this.mediaHost ?? fail('Media functions are not available here.');
      const probe = await host.probe(media.path);
      return { ...mediaInfo(doc(), { ...media, probe }), ...pick(probe, ['videoCodec', 'audioCodec', 'sizeBytes', 'hdr']) };
    });
    h.set('media.derive', async (ref, operation, params) => {
      const stored = this.mediaById(ref);
      const host = this.mediaHost ?? fail('Media functions are not available here.');
      const jobs = this.jobs ?? fail('Media jobs are not available here.');
      if (params !== undefined && !isObj(params)) fail('params must be an object.');
      const p = (params ?? {}) as Record<string, unknown>;
      // Checked before the job starts: where new files go, and the file as it is now.
      await host.prepareDerive?.();
      const media = host.probeForDerive ? await host.probeForDerive(stored) : stored;
      const job = jobs.start({ owner: this.owner, projectId: this.projectId, media, operation: operation as string, params: p, run: (signal) => host.derive(media, operation as MediaOperation, p, signal) });
      this.startedJobs.push(job.id);
      return job;
    });
    h.set('media.jobs', () => {
      const jobs = this.jobs ?? fail('Media jobs are not available here.');
      return jobs.list(this.owner, this.projectId);
    });
    h.set('media.job', (id) => {
      const jobs = this.jobs ?? fail('Media jobs are not available here.');
      return jobs.get(typeof id === 'string' ? id : refId(id, 'job'), this.owner, this.projectId) ?? fail(`No media job "${String(typeof id === 'string' ? id : '').slice(0, 40)}" of yours on this project.`);
    });
    h.set('media.listFolder', async () => {
      const host = this.mediaHost ?? fail('Media functions are not available here.');
      if (!host.listFolder) fail('Listing the project folder is not available here.');
      return host.listFolder();
    });
    h.set('media.useJob', async (id) => {
      const jobs = this.jobs ?? fail('Media jobs are not available here.');
      const jobId = typeof id === 'string' ? id : refId(id, 'job');
      const file = jobs.result(jobId, this.owner, this.projectId);
      const media = await this.importAndName(file);
      if (!this.usedJobs.includes(jobId)) this.usedJobs.push(jobId);
      return mediaInfo(doc(), media);
    });
    h.set('media.import', async (path) => {
      if (typeof path !== 'string' || !path || path.length > 4096) fail('import takes a file path.');
      const host = this.mediaHost ?? fail('Media functions are not available here.');
      this.mediaOps += 1;
      if (this.mediaOps > SCRIPT_LIMITS.maxMediaOps * 4) fail('Too many media operations in one script.');
      const file = await host.importFile(path);
      return mediaInfo(doc(), await this.importAndName(file));
    });
    // Timelines and proposals: api/timelineApi.ts.
    for (const [name, handler] of timelineHandlers({
      ed: this.ed,
      author: this.author,
      run: (body, line) => void this.run(body, line),
      shown: (id) => {
        if (id !== undefined && id !== this.shownTimeline) {
          this.shownTimeline = id;
          this.viewChange.timeline = id;
          this.viewChanged = true;
        }
        return this.shownTimeline;
      },
      // Only the app has an Export dialog (its hosts give templates; a project file with no window does not).
      openExport: this.mediaHost?.templates
        ? (ids) => {
            this.viewChange.export = { timelines: [...ids] };
            this.viewChanged = true;
          }
        : null,
    })) h.set(name, handler);
    // Audio kit: sound effects, ducking, bleeps, Enhance voice, beats (api/audioKitApi.ts).
    const host = this.mediaHost;
    for (const [name, handler] of audioKitHandlers({
      doc,
      t: (v, what) => this.t(v, what),
      clipById: (ref) => this.clipById(ref),
      trackByRef: (ref) => this.trackByRef(ref),
      run: (body, line) => void this.run(body, line),
      clipOut: (id) => this.clipOut(id),
      trackOut: (id) => this.trackOut(id),
      soundEffectFile: host?.soundEffect
        ? async (name) => {
            this.mediaOps += 1;
            if (this.mediaOps > SCRIPT_LIMITS.maxMediaOps * 4) fail('Too many media operations in one script.');
            return host.soundEffect!(name);
          }
        : null,
      addMedia: (file) => this.importAndName(file),
      beats: host?.beats ? (m) => host.beats!(m) : null,
      soundStarts: host?.soundStarts ? (m) => host.soundStarts!(m) : null,
    })) h.set(name, handler);
    // Masks, clip frames and chroma key (api/effectsApi.ts).
    for (const [name, handler] of effectsHandlers({
      doc,
      clipById: (ref) => this.clipById(ref),
      run: (body) => void this.run(body),
      clipOut: (id) => this.clipOut(id),
    })) h.set(name, handler);
    // Templates, "Keep in template", the notes for Claude and saved presets (api/templateApi.ts).
    for (const [name, handler] of templateHandlers({
      doc,
      file: () => this.ed.toFile(),
      clipById: (ref) => this.clipById(ref),
      clipsOf: (ref) => {
        if (Array.isArray(ref)) return ref.map((r) => this.clipById(r));
        const id = refId(ref, 'clip or track');
        const clip = doc().clips.find((c) => c.id === id);
        if (clip) return [clip];
        const track = this.trackByRef(ref);
        return doc().clips.filter((c) => c.trackId === track.id).sort((a, b) => a.start - b.start);
      },
      run: (body) => void this.run(body),
      clipOut: (id) => this.clipOut(id),
      mediaById: (ref) => this.mediaById(ref),
      t: (v, what) => this.t(v, what),
      newId: () => newId('clip'),
      defer: (fn) => {
        if (this.deferred.length >= 10) fail('A script may save at most 10 templates, projects or presets.');
        this.deferred.push(fn);
      },
      host: this.mediaHost?.templates ?? null,
    })) h.set(name, handler);
    // Safe zones: getSafeZones and checkSafeZones (api/safeZonesApi.ts).
    for (const [name, handler] of safeZoneHandlers({ doc, codes: () => trackCodes(doc()), clipById: (ref) => this.clipById(ref), t: (v, what) => this.t(v, what) })) h.set(name, handler);
    // Text animations, shapes, counters and the seamless loop (api/textApi.ts).
    for (const [name, handler] of textApiHandlers({
      doc,
      fps: () => this.fps,
      t: (v, what) => this.t(v, what),
      clipById: (ref) => this.clipById(ref),
      run: (body, line) => void this.run(body, line),
      clipOut: (id) => this.clipOut(id),
      addText: (o) => h.get('addText')!(o) as ClipInfo,
    })) h.set(name, handler);
    return h;
  }

  /**
   * Auto captions for agents: the same job and the same captions as the editor's Auto captions sheet.
   * When speech-to-text still has to run, the call returns { status: "transcribing" } and changes
   * nothing; calling again with the same options picks up the result (it keeps running between calls).
   */
  private async generateCaptions(raw: unknown): Promise<unknown> {
    const o = opts(raw, 'generateCaptions options', ['source', 'language', 'keywords', 'rules', 'range', 'style', 'maxChars', 'lines', 'wait']);
    const host = this.mediaHost?.captions ?? fail('Auto captions need the Cutroom app open: speech-to-text runs there, on this computer.');
    const d = this.ed.doc;
    // What to listen to: a clip, a track ("V1"), or (with one track of speech) that track.
    let leads: Clip[];
    if (o.source === undefined) {
      const tracks = speechTracks(d);
      if (tracks.length === 0) fail('No clip on the timeline has speech to caption. Add a video or audio clip with speech first.');
      if (tracks.length > 1) {
        const codes = trackCodes(d);
        fail(`Several tracks have audio (${tracks.map((t) => codes.get(t)).join(', ')}). Pass source: a track code or a clip.`);
      }
      leads = speechClips(d, { trackId: tracks[0] });
    } else {
      const id = refId(o.source, 'clip or track');
      const clip = d.clips.find((c) => c.id === id);
      leads = clip ? speechClips(d, { clipId: clip.id }) : speechClips(d, { trackId: this.trackByRef(o.source).id });
      if (!leads.length) {
        if (clip) fail(captionSourceProblem(d, clip) ?? 'That clip has no speech to caption.');
        fail('That track has no clip with speech to caption.');
      }
    }
    const language = o.language === undefined ? 'auto' : String(o.language);
    if (!/^(auto|[a-z]{2,3}(-[a-z]{2,4})?)$/.test(language)) fail('language must be "auto" or a language code such as "en" or "es".');
    const keywords = (Array.isArray(o.keywords) ? o.keywords.map(String).join(', ') : o.keywords === undefined ? '' : String(o.keywords)).replace(INVISIBLE_CHARS, ' ').trim().slice(0, 400);
    const rules: CaptionRules = {};
    if (o.rules !== undefined) {
      const r = opts(o.rules, 'rules', [...RULE_KEYS]);
      for (const k of RULE_KEYS) if (r[k] !== undefined) rules[k] = r[k] === true;
    }
    if ((rules.latin || rules.acronyms) && !host.ai) fail('The rules latin and acronyms need Claude, which is not set up here.');
    let range: { start: number; end: number } | null = null;
    if (o.range === 'marked') {
      const m = this.view.marks;
      if (m.in === null || m.out === null || m.out <= m.in) fail('No range is marked. Mark In and Out first, or pass range: { start, end }.');
      range = { start: m.in, end: m.out };
    } else if (o.range !== undefined && o.range !== null) {
      const r = opts(o.range, 'range', ['start', 'end']);
      range = { start: this.t(r.start, 'range.start'), end: this.t(r.end, 'range.end') };
      if (range.end <= range.start) fail('The range must end after it starts.');
    }
    // Without a style, a project made from a template uses its house caption style.
    let style = (o.style === undefined ? houseText(d, 'captions').style : undefined) as Clip['style'];
    if (typeof o.style === 'string') {
      const presets = { ...CAPTION_PRESETS, ...TEXT_PRESETS };
      if (!Object.hasOwn(presets, o.style)) fail(`Unknown style "${o.style.slice(0, 40)}". Use one of: ${Object.keys(presets).join(', ')}, or style fields.`);
      style = presets[o.style];
    } else if (o.style !== undefined && o.style !== null) {
      if (!isObj(o.style)) fail('style is a preset name or an object of style fields.');
      style = { ...DEFAULT_CAPTION_STYLE, ...o.style } as Clip['style'];
    }
    const maxChars = o.maxChars === undefined ? DEFAULT_MAX_CHARS : Number(o.maxChars);
    if (!(maxChars >= CAPTION_LIMITS.minChars && maxChars <= CAPTION_LIMITS.maxChars)) fail(`maxChars must be from ${CAPTION_LIMITS.minChars} to ${CAPTION_LIMITS.maxChars}.`);
    const lines = o.lines === undefined ? 2 : Number(o.lines);
    if (lines !== 1 && lines !== 2) fail('lines must be 1 or 2.');
    // `wait` is in seconds (default 20, at most 25).
    const wait = o.wait === undefined ? 20 : Number(o.wait);
    if (!(wait >= 0 && wait <= 25)) fail('wait is in seconds, from 0 to 25.');
    const model = host.model();
    // Speech-to-text for every clip that needs it (all of them start, then we wait for them together).
    const jobs = leads.map((lead) => {
      const media = d.media.find((m) => m.id === lead.mediaId)!;
      const w = captionWindow(d, lead, range);
      return { lead, media, w };
    }).filter((j) => j.w);
    if (!jobs.length) fail('The range is not on a clip with speech. Mark a range over the speech, or leave range out.');
    const heard = new Map<string, Transcript>();
    let running = 0;
    let progress = 0;
    for (const j of jobs) {
      const have = heard.get(j.media.id) ?? (d.transcripts?.find((t) => t.mediaId === j.media.id) as Transcript | undefined);
      if (usableTranscript({ transcripts: have ? [have] : [] }, j.media.id, j.w!, { model, language, keywords })) continue;
      const r = await host.transcribe(j.media.path, j.w!.from, j.w!.to, language, keywords, running ? 0 : wait * 1000, this.owner);
      if (r.state === 'failed') fail(r.error);
      if (r.state === 'running') {
        running += 1;
        progress += r.progress;
        continue;
      }
      heard.set(j.media.id, mergeTranscript(have, { mediaId: j.media.id, language: r.result.language, model: r.model, ...(keywords ? { keywords } : {}), words: r.result.words, ...(r.result.unheard?.length ? { unheard: r.result.unheard } : {}), createdAt: new Date().toISOString(), span: [j.w!.from, j.w!.to] }));
    }
    if (running) {
      return { status: 'transcribing', progress: Math.round((progress / running) * 100) / 100, note: 'Speech-to-text is running on this computer. Call generateCaptions again with the same options in a little while; nothing was changed yet.' };
    }
    for (const t of heard.values()) this.run({ type: 'setTranscript', transcript: t });
    const made: string[] = [];
    const unheard: string[] = [];
    let detected = language;
    for (const j of jobs) {
      const t = this.ed.doc.transcripts?.find((x) => x.mediaId === j.media.id);
      if (!t) continue;
      detected = t.language;
      // Voice in this clip's part that no word carries (often a line said twice): one line, in the file's time.
      const voice = voiceNote(unheardIn(t.unheard, j.w!.from, j.w!.to), ` in "${cleanLabel(j.media.name, 80).replace(/["\\]/g, "'")}" (file time)`);
      if (voice && !unheard.includes(voice)) unheard.push(voice);
      // Only the words of this clip's part (or the range on it), as the editor's sheet does.
      let words: TranscriptWord[] = wordsInWindow(t, j.w);
      if ((rules.latin || rules.acronyms) && host.ai) {
        if (words.length > MAX_AI_WORDS) fail(`The rules latin and acronyms take at most ${MAX_AI_WORDS.toLocaleString('en-US')} words at once. Pass a shorter range, or leave those rules out.`);
        const edits = await host.ai(words.map((w) => w.text), { latin: rules.latin, acronyms: rules.acronyms }, t.language, this.stop.signal);
        if (this.stop.signal.aborted) fail('Stopped.');
        words = applyWordEdits(words, edits);
      }
      const doc0 = this.ed.doc;
      let plan;
      try {
        plan = planAutoCaptions(doc0, { leadId: j.lead.id, words, language: t.language, rules, keywords: keywords ? keywords.split(/,\s*/) : [], maxChars, maxLines: lines as 1 | 2, style, range, newId: (k) => newId(k), trackName: nextTrackName(doc0.tracks, 'captions') });
      } catch (e) {
        if (e instanceof AutoCaptionError && jobs.length > 1) continue;
        throw e instanceof AutoCaptionError ? new CommandError(e.message) : e;
      }
      const commands: CommandBody[] = [
        ...plan.remove.map((id): CommandBody => ({ type: 'deleteClip', clipId: id })),
        ...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions', autoName: true }, index: 0 } as CommandBody] : []),
        ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip })),
      ];
      const name = j.media.name;
      this.run({ type: 'batch', label: `Added auto captions to "${name}"`, commands }, () => `Added ${plan.clips.length} auto caption${plan.clips.length === 1 ? '' : 's'} to "${name}"`);
      made.push(...plan.clips.map((c) => c.id));
    }
    if (!made.length) fail(range ? 'No speech was found in the range.' : 'No speech was found.');
    const doc1 = this.ed.doc;
    return { status: 'done', language: detected, captions: made.map((id) => clipInfo(doc1, doc1.clips.find((c) => c.id === id)!)), ...(unheard.length ? { note: unheard.slice(0, 4).join(' ') } : {}) };
  }

  private applyTextStyle(clipId: string, style: unknown): void {
    const clip = this.clipById(clipId);
    let next;
    if (typeof style === 'string') {
      const presets = { ...TEXT_PRESETS, ...CAPTION_PRESETS };
      if (!Object.hasOwn(presets, style)) fail(`Unknown text style "${style.slice(0, 40)}". Use one of: ${Object.keys(presets).join(', ')}, or style fields.`);
      next = presets[style];
    } else {
      if (!isObj(style)) fail('A style is a preset name or an object of style fields.');
      next = { ...(clip.style ?? DEFAULT_CAPTION_STYLE), ...style };
    }
    this.run({ type: 'setTextStyle', clipId, style: next });
  }
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
