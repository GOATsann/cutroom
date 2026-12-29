/**
 * Pacing and cut checks: cheap timeline math, no models. Like the safe-zone and subject
 * checks, Claude gets the list after run_script (the clips it changed) and with render_preview (the
 * range), and the person sees a quiet note on the selected clip with a one-click fix.
 *
 * - flashFrame: a picture clip shorter than FLASH_SECONDS (a sliver left by a trim or a split), unless it
 *   is part of a fast montage (a touching neighbour is short too).
 * - gap: a gap shorter than FLASH_SECONDS between clips on the main (lowest) video track: a black flash.
 * - shortText: a title or caption on screen for less than its reading time (about 3 words a second, at
 *   least 1 s, half a second more with numbers). Captions timed to the speech (word times) are not checked.
 * - nearBeat: with beat markers on the timeline, a cut one or two frames off a beat (not on it). Cuts in
 *   footage with speech (a transcript) follow the speech and are not checked.
 * - repeatShot: the same part of the same file twice in a row.
 * - midWord: a cut inside a word (the transcript's word times).
 * - audioPop: a hard cut between two clips with sound, with no fade or transition, where the sound
 *   JUMPS: the samples a few ms either side of the cut (read by the caller, `sound`) do not meet. A cut
 *   in silence, or where both sides cross at the same level, does not click and is not flagged; a cut
 *   whose sound is not read (yet) is not flagged either.
 *
 * Each finding carries its fix as commands (the clip bar's button) and as an API call (Claude's), when
 * there is a safe one.
 */
import { timelineBeats } from './audioKit';
import type { CommandBody } from './commands';
import { shortTime } from './ranges';
import { clipEnd, clipLength, framesToSeconds, mediaFrames, trimTiming } from './time';
import type { Clip, Doc, Track } from './types';

export type PacingKind = 'flashFrame' | 'gap' | 'shortText' | 'nearBeat' | 'repeatShot' | 'midWord' | 'audioPop';

export interface PacingFix {
  /** "Extend the clip before", for the button. */
  label: string;
  /** The commands (one undo step: the caller batches them). */
  commands: CommandBody[];
  /** The same as an API call for Claude's run_script. */
  call: string;
}

export interface PacingIssue {
  kind: PacingKind;
  clipId: string;
  /** The clip on the other side of the cut, when there is one. */
  otherClipId?: string;
  /** The timeline frame (the cut, or the clip's start). */
  at: number;
  /** For Claude: what and where. */
  message: string;
  /** For the clip bar: short. */
  note: string;
  fix?: PacingFix;
}

/** Shorter than this (seconds) is a flash frame, or a black flash between clips. */
export const FLASH_SECONDS = 0.25;
/** A neighbour this short (seconds) makes a short clip part of a fast montage. */
const MONTAGE_SECONDS = 0.5;
/** Reading speed (words a second), the least time for any text, and the extra for numbers. */
export const READ_WORDS_PER_SECOND = 3;
export const READ_MIN_SECONDS = 1;
const READ_NUMBER_EXTRA = 0.5;
/** A cut this many frames off a beat (or fewer, but not 0) is "nearly on the beat". */
const BEAT_NEAR = 2;

type PacingDoc = Pick<Doc, 'settings' | 'tracks' | 'clips' | 'media'> & Partial<Pick<Doc, 'transcripts'>>;

const q = (s: string) => JSON.stringify(s);

/** A clip's name for messages: its text or its file's name. */
function clipName(doc: PacingDoc, c: Clip): string {
  const t = c.text?.trim().replace(/\s+/g, ' ');
  if (t) return `"${t.length > 30 ? `${t.slice(0, 29)}…` : t}"`;
  const m = doc.media.find((x) => x.id === c.mediaId);
  return m ? m.name : 'clip';
}

/** Can the clip's edge move by `delta` frames (later is positive) within its file? */
function canTrim(doc: PacingDoc, c: Clip, edge: 'start' | 'end', delta: number): boolean {
  const t = trimTiming(c, edge, delta);
  if (!t) return false;
  const m = doc.media.find((x) => x.id === c.mediaId);
  if (!m || m.kind !== 'video' || c.hold) return true;
  return t.in >= 0 && t.out <= mediaFrames(m.probe.durationSec, doc.settings.fps);
}

/** A roll edit: the cut between `a` and `b` (touching) moves by `d` frames; null when either has no room. */
function roll(doc: PacingDoc, a: Clip, b: Clip, d: number): { commands: CommandBody[]; call: string } | null {
  if (!d || !canTrim(doc, a, 'end', d) || !canTrim(doc, b, 'start', d)) return null;
  const cut = clipEnd(a) + d;
  const ta: CommandBody = { type: 'trimClip', clipId: a.id, edge: 'end', delta: d };
  const tb: CommandBody = { type: 'trimClip', clipId: b.id, edge: 'start', delta: d };
  const ca = `await cutroom.trim(${q(a.id)}, { end: ${cut} });`;
  const cb = `await cutroom.trim(${q(b.id)}, { start: ${cut} });`;
  // The clip that shrinks goes first, so the two never overlap.
  return d > 0 ? { commands: [tb, ta], call: `${cb} ${ca}` } : { commands: [ta, tb], call: `${ca} ${cb}` };
}

/** The main picture track: the lowest video track with a clip on it. */
export function mainPictureTrack(doc: Pick<Doc, 'tracks' | 'clips'>): Track | undefined {
  return [...doc.tracks].reverse().find((t) => t.kind === 'video' && doc.clips.some((c) => c.trackId === t.id));
}

function sortedOn(doc: PacingDoc, track: Track): Clip[] {
  return doc.clips.filter((c) => c.trackId === track.id).sort((x, y) => x.start - y.start);
}

/** Two clips play on: the second carries on the first's source from where it stopped (a plain split). */
function continues(a: Clip, b: Clip): boolean {
  return a.mediaId === b.mediaId && b.in === a.out && !a.reverse && !b.reverse;
}

function hasSound(doc: PacingDoc, c: Clip, track: Track): boolean {
  // (A reversed clip plays silent; so does one muted for its speed.)
  if (track.muted || c.muted || c.hold || c.reverse || c.speedMuted || c.volume === 0) return false;
  if (track.kind === 'video' && c.audioDetached) return false;
  const m = doc.media.find((x) => x.id === c.mediaId);
  return Boolean(m && m.kind !== 'image' && !m.animation && m.probe.hasAudio);
}

/** For the cuts view (agent/footageCuts.ts): the same rules for a split that plays on and for a clip that is heard. */
export { continues as playsOn, hasSound as clipHasSound };

function words(doc: PacingDoc, mediaId: string | null): [string, number, number][] | null {
  const t = mediaId ? doc.transcripts?.find((x) => x.mediaId === mediaId) : undefined;
  return t && t.words.length ? t.words : null;
}

/** The word a source time falls inside (more than a frame from either end), or null. */
function wordAround(list: readonly [string, number, number][], t: number, frame: number): [string, number, number] | null {
  for (const w of list) if (w[1] + frame < t && t < w[2] - frame) return w;
  return null;
}

/** How much sound each side of a cut is read (seconds), and at what rate (mono). */
export const CUT_SOUND_SECONDS = 0.005;
export const CUT_SOUND_RATE = 48_000;
/**
 * A cut clicks when the sound jumps by more than this (a share of full scale, about -20 dBFS) beyond
 * what the waveform moves from one sample to the next anyway on either side.
 */
export const POP_JUMP = 0.1;
/** Samples next to the cut that give the waveform's own sample-to-sample movement (about 0.5 ms). */
const POP_LOCAL_SAMPLES = 24;

/** A few ms of a file's sound the audioPop check needs: mono samples from `from` for `seconds`. */
export interface CutSoundAsk {
  /** The same file and window give the same key. */
  key: string;
  path: string;
  /** Source seconds. */
  from: number;
  seconds: number;
}

/** The samples for an ask (-1 to 1, at CUT_SOUND_RATE); undefined: not read yet; null: can't be read. */
export type CutSoundLookup = (ask: CutSoundAsk) => Float32Array | null | undefined;

function soundAsk(doc: PacingDoc, c: Clip, side: 'end' | 'start'): CutSoundAsk | null {
  const m = doc.media.find((x) => x.id === c.mediaId);
  if (!m) return null;
  const fps = doc.settings.fps;
  const at = framesToSeconds(side === 'end' ? c.out : c.in, fps);
  const from = side === 'end' ? Math.max(0, at - CUT_SOUND_SECONDS) : at;
  const seconds = side === 'end' ? at - from : CUT_SOUND_SECONDS;
  if (!(seconds > 0)) return null;
  const f = Number(from.toFixed(5));
  return { key: `${m.path}|${f}|${seconds.toFixed(5)}`, path: m.path, from: f, seconds: Number(seconds.toFixed(5)) };
}

/** Mean sample-to-sample movement over x[from, to). */
function meanStep(x: Float32Array, from: number, to: number): number {
  let sum = 0;
  let n = 0;
  for (let i = Math.max(1, from); i < to; i += 1) {
    sum += Math.abs(x[i] - x[i - 1]);
    n += 1;
  }
  return n ? sum / n : 0;
}

/**
 * How far the sound jumps at a cut, beyond its own movement: `before` is the outgoing sound up to the
 * cut, `after` the incoming one from it (playback order, gain applied). 0 in silence, or where both
 * sides meet at the same level and slope (a cut at a zero crossing); near 2 between two loud waves cut
 * at opposite peaks.
 */
export function cutJump(before: Float32Array, after: Float32Array): number {
  if (!before.length || !after.length) return 0;
  const last = before[before.length - 1];
  const step = Math.abs(after[0] - last);
  const local = Math.max(meanStep(before, before.length - POP_LOCAL_SAMPLES, before.length), meanStep(after, 1, POP_LOCAL_SAMPLES + 1));
  return Math.max(0, step - 2 * local);
}

/** The level of samples in dBFS (RMS); -100 for silence. */
export function rmsDb(x: Float32Array): number {
  let s = 0;
  for (const v of x) s += v * v;
  const r = x.length ? Math.sqrt(s / x.length) : 0;
  return r > 1e-5 ? 20 * Math.log10(r) : -100;
}

function scaled(x: Float32Array, gain: number): Float32Array {
  return gain === 1 ? x : x.map((v) => v * gain);
}

/** A hard cut between two clips with sound and no fade or transition (an audioPop candidate). */
function hardSoundCut(doc: PacingDoc, track: Track, c: Clip, next: Clip): boolean {
  return hasSound(doc, c, track) && hasSound(doc, next, track) && !continues(c, next) && !c.transitionOut && !next.transitionIn && !(c.fadeOut ?? 0) && !(next.fadeIn ?? 0);
}

function kept(opts: PacingOptions, only: Set<string> | null, clipId: string, otherClipId: string | undefined, at: number): boolean {
  if (only && !only.has(clipId) && !(otherClipId !== undefined && only.has(otherClipId))) return false;
  return (opts.from === undefined || at >= opts.from) && (opts.to === undefined || at < opts.to);
}

/**
 * The sound the audioPop check needs read (the windows either side of each hard sound cut, within the
 * options' clips and range), each once.
 */
export function cutSoundAsks(doc: PacingDoc, opts: PacingOptions = {}): CutSoundAsk[] {
  const only = opts.clipIds ? new Set(opts.clipIds) : null;
  const out = new Map<string, CutSoundAsk>();
  for (const track of doc.tracks) {
    const list = sortedOn(doc, track);
    for (let i = 0; i + 1 < list.length; i += 1) {
      const c = list[i];
      const next = list[i + 1];
      if (clipEnd(c) !== next.start || !hardSoundCut(doc, track, c, next) || !kept(opts, only, next.id, c.id, next.start)) continue;
      for (const a of [soundAsk(doc, c, 'end'), soundAsk(doc, next, 'start')]) if (a) out.set(a.key, a);
    }
  }
  return [...out.values()];
}

export interface PacingOptions {
  /** Only findings about these clips (either side of a cut). */
  clipIds?: Iterable<string>;
  /** Only findings in this range of the timeline (frames). */
  from?: number;
  to?: number;
  /** The sound either side of hard sound cuts (cutSoundAsks); without it no cut is flagged as a pop. */
  sound?: CutSoundLookup;
}

/** Every pacing finding, in timeline order. */
export function checkPacing(doc: PacingDoc, opts: PacingOptions = {}): PacingIssue[] {
  const fps = doc.settings.fps;
  const sec = (f: number) => framesToSeconds(f, fps);
  const out: PacingIssue[] = [];
  const main = mainPictureTrack(doc);
  const beats = timelineBeats(doc as Doc);
  const frame = 1 / fps;

  for (const track of doc.tracks) {
    const list = sortedOn(doc, track);
    const touching = (i: number, j: number) => list[i] && list[j] && clipEnd(list[i]) === list[j].start;
    for (let i = 0; i < list.length; i += 1) {
      const c = list[i];
      const len = clipLength(c);
      const prev = touching(i - 1, i) ? list[i - 1] : undefined;
      const next = touching(i, i + 1) ? list[i + 1] : undefined;

      // (A sliver that plays on from the clip before it, or into the clip after it, is a plain split: no flash.)
      if (track.kind === 'video' && c.mediaId && sec(len) < FLASH_SECONDS && !(prev && continues(prev, c)) && !(next && continues(c, next))) {
        const near = [prev, next].filter((x): x is Clip => Boolean(x));
        const montage = near.some((x) => sec(clipLength(x)) < MONTAGE_SECONDS);
        if (!montage) {
          // Extending a neighbour over the sliver: the sliver plays on from where the clip before it
          // stopped (or leads into the clip after it), so the picture never jumps; a plain delete
          // would let the clips after it slide left (the void rule).
          const plain = (x: Clip) => x.length === undefined && !x.reverse && !x.hold;
          let fix: PacingFix;
          if (prev && plain(prev) && plain(c) && prev.mediaId && canTrim(doc, prev, 'end', len))
            fix = { label: 'Extend the clip before', commands: [{ type: 'replaceClipSource', clipId: c.id, mediaId: prev.mediaId, in: prev.out, out: prev.out + len }], call: `await cutroom.replaceMedia(${q(c.id)}, ${q(prev.mediaId)}, { in: ${prev.out}, out: ${prev.out + len} });` };
          else if (next && plain(next) && plain(c) && next.mediaId && next.in >= len)
            fix = { label: 'Extend the clip after', commands: [{ type: 'replaceClipSource', clipId: c.id, mediaId: next.mediaId, in: next.in - len, out: next.in }], call: `await cutroom.replaceMedia(${q(c.id)}, ${q(next.mediaId)}, { in: ${next.in - len}, out: ${next.in} });` };
          else fix = { label: 'Remove it and close the gap', commands: [{ type: 'rippleDelete', clipIds: [c.id] }], call: `await cutroom.remove(${q(c.id)}, { ripple: true });` };
          out.push({
            kind: 'flashFrame',
            clipId: c.id,
            at: c.start,
            message: `Flash frame: ${clipName(doc, c)} is only ${len} frame${len === 1 ? '' : 's'} (${sec(len).toFixed(2)} s) at ${shortTime(c.start, fps)}, a sliver left by a trim or a split`,
            note: `Flash frame: ${len} frame${len === 1 ? '' : 's'} long`,
            fix,
          });
        }
      }

      // A black flash: a tiny gap on the main video track.
      if (track === main && list[i + 1]) {
        const b = list[i + 1];
        const g = b.start - clipEnd(c);
        if (g > 0 && sec(g) < FLASH_SECONDS) {
          let fix: PacingFix;
          if (canTrim(doc, c, 'end', g)) fix = { label: 'Close it (extend the clip before)', commands: [{ type: 'trimClip', clipId: c.id, edge: 'end', delta: g }], call: `await cutroom.trim(${q(c.id)}, { end: ${b.start} });` };
          else if (canTrim(doc, b, 'start', -g)) fix = { label: 'Close it (extend the clip after)', commands: [{ type: 'trimClip', clipId: b.id, edge: 'start', delta: -g }], call: `await cutroom.trim(${q(b.id)}, { start: ${clipEnd(c)} });` };
          else {
            const later = list.slice(i + 1);
            fix = {
              label: 'Close the gap',
              commands: [{ type: 'moveClips', moves: later.map((x) => ({ clipId: x.id, trackId: track.id, start: x.start - g })) }],
              call: `await cutroom.moveMany([${later.map((x) => `{ clip: ${q(x.id)}, start: ${x.start - g} }`).join(', ')}]);`,
            };
          }
          out.push({ kind: 'gap', clipId: b.id, otherClipId: c.id, at: clipEnd(c), message: `Black flash: a ${g}-frame gap (${sec(g).toFixed(2)} s) on the main video track at ${shortTime(clipEnd(c), fps)}, between ${clipName(doc, c)} and ${clipName(doc, b)}`, note: `Black flash: a ${g}-frame gap before it`, fix });
        }
      }

      // Text too short to read.
      if ((track.kind === 'text' || track.kind === 'captions') && !c.shape && !c.counter && !c.words?.length && c.text?.trim()) {
        const n = c.text.trim().split(/\s+/).length;
        const need = Math.max(READ_MIN_SECONDS, n / READ_WORDS_PER_SECOND) + (/\d/.test(c.text) ? READ_NUMBER_EXTRA : 0);
        if (sec(len) + frame / 2 < need) {
          const target = c.start + Math.ceil(need * fps - 1e-6);
          const later = list[i + 1];
          const end = Math.min(target, later ? later.start : Infinity);
          const grow = end - clipEnd(c);
          out.push({
            kind: 'shortText',
            clipId: c.id,
            at: c.start,
            message: `Too short to read: ${clipName(doc, c)} is on screen ${sec(len).toFixed(1)} s at ${shortTime(c.start, fps)}; ${n} word${n === 1 ? '' : 's'} need about ${need.toFixed(1)} s`,
            note: `Too short to read (${sec(len).toFixed(1)} s of ${need.toFixed(1)} s)`,
            ...(grow > 0 ? { fix: { label: 'Make it long enough to read', commands: [{ type: 'trimClip', clipId: c.id, edge: 'end', delta: grow }], call: `await cutroom.trim(${q(c.id)}, { end: ${end} });` } } : {}),
          });
        }
      }

      if (!next) continue;
      const cut = clipEnd(c);

      // Nearly on the beat (picture cuts, not in speech).
      if (track.kind === 'video' && beats.length && !continues(c, next) && !words(doc, c.mediaId) && !words(doc, next.mediaId) && !beats.includes(cut)) {
        const b = beats.find((x) => Math.abs(x - cut) <= BEAT_NEAR);
        if (b !== undefined) {
          const r = roll(doc, c, next, b - cut);
          out.push({
            kind: 'nearBeat',
            clipId: next.id,
            otherClipId: c.id,
            at: cut,
            message: `Nearly on the beat: the cut at ${shortTime(cut, fps)} is ${Math.abs(b - cut)} frame${Math.abs(b - cut) === 1 ? '' : 's'} off the beat at frame ${b}`,
            note: `Cut ${Math.abs(b - cut)} frame${Math.abs(b - cut) === 1 ? '' : 's'} off the beat`,
            ...(r ? { fix: { label: 'Snap the cut to the beat', ...r } } : {}),
          });
        }
      }

      // The same shot twice in a row.
      if (track.kind === 'video' && c.mediaId && c.mediaId === next.mediaId && !c.hold && !next.hold && !continues(c, next)) {
        const m = doc.media.find((x) => x.id === c.mediaId);
        const lo = (x: Clip) => Math.min(x.in, x.out);
        const hi = (x: Clip) => Math.max(x.in, x.out);
        const ov = Math.min(hi(c), hi(next)) - Math.max(lo(c), lo(next));
        if (m?.kind === 'video' && ov >= Math.min(Math.round(0.5 * fps), Math.floor(Math.min(hi(c) - lo(c), hi(next) - lo(next)) / 2)) && ov > 0) {
          out.push({
            kind: 'repeatShot',
            clipId: next.id,
            otherClipId: c.id,
            at: cut,
            message: `The same shot twice in a row: ${clipName(doc, next)} at ${shortTime(cut, fps)} repeats ${sec(ov).toFixed(1)} s of the clip before it`,
            note: 'Repeats the shot before it',
            fix: { label: 'Remove the repeat', commands: [{ type: 'rippleDelete', clipIds: [next.id] }], call: `await cutroom.remove(${q(next.id)}, { ripple: true });` },
          });
        }
      }

      // A cut in the middle of a word (picture tracks, and sound on its own track).
      if ((track.kind === 'video' || (track.kind === 'audio' && !c.linkedTo)) && !continues(c, next)) {
        const plain = (x: Clip) => x.length === undefined && !x.reverse && !x.hold;
        const wa = plain(c) ? words(doc, c.mediaId) : null;
        const end = wa ? wordAround(wa, sec(c.out), frame) : null;
        const wb = plain(next) ? words(doc, next.mediaId) : null;
        const start = !end && wb ? wordAround(wb, sec(next.in), frame) : null;
        if (end) {
          const r = roll(doc, c, next, Math.ceil(end[2] * fps - 1e-6) - c.out);
          out.push({ kind: 'midWord', clipId: c.id, otherClipId: next.id, at: cut, message: `Cut mid-word: ${clipName(doc, c)} ends inside "${end[0]}" at ${shortTime(cut, fps)}`, note: `Cuts off "${end[0]}"`, ...(r ? { fix: { label: 'Finish the word', ...r } } : {}) });
        } else if (start) {
          const r = roll(doc, c, next, Math.floor(start[1] * fps + 1e-6) - next.in);
          out.push({ kind: 'midWord', clipId: next.id, otherClipId: c.id, at: cut, message: `Cut mid-word: ${clipName(doc, next)} starts inside "${start[0]}" at ${shortTime(cut, fps)}`, note: `Starts inside "${start[0]}"`, ...(r ? { fix: { label: 'Start at the word', ...r } } : {}) });
        }
      }

      // A hard sound cut with no fade where the sound jumps: it clicks. (Cuts in silence, or where both
      // sides meet at the same level, do not; a cut whose sound is not read is not flagged.)
      const ea = opts.sound && hardSoundCut(doc, track, c, next) ? soundAsk(doc, c, 'end') : null;
      const sa = ea ? soundAsk(doc, next, 'start') : null;
      const before = ea && opts.sound ? opts.sound(ea) : null;
      const after = sa && opts.sound ? opts.sound(sa) : null;
      const jump = before && after ? cutJump(scaled(before, c.volume ?? 1), scaled(after, next.volume ?? 1)) : 0;
      if (before && after && jump > POP_JUMP) {
        out.push({
          kind: 'audioPop',
          clipId: next.id,
          otherClipId: c.id,
          at: cut,
          message: `Audio pop: a hard sound cut at ${shortTime(cut, fps)} between ${clipName(doc, c)} and ${clipName(doc, next)} jumps by ${Math.round(jump * 100)}% of full scale (${Math.round(rmsDb(scaled(before, c.volume ?? 1)))} dBFS before, ${Math.round(rmsDb(scaled(after, next.volume ?? 1)))} dBFS after), with no fade`,
          note: 'Sound jumps at the cut: may click',
          fix: {
            label: 'Add a tiny fade',
            commands: [
              { type: 'setClipAudio', clipId: c.id, fadeOut: 1 },
              { type: 'setClipAudio', clipId: next.id, fadeIn: 1 },
            ],
            call: `await cutroom.setAudio(${q(c.id)}, { fadeOut: 1 }); await cutroom.setAudio(${q(next.id)}, { fadeIn: 1 });`,
          },
        });
      }
    }
  }
  const only = opts.clipIds ? new Set(opts.clipIds) : null;
  return out.filter((i) => kept(opts, only, i.clipId, i.otherClipId, i.at)).sort((a, b) => a.at - b.at);
}

/** Which finding a clip's note shows first: what breaks the picture or the words before what is polish. */
export const PACING_ORDER: readonly PacingKind[] = ['flashFrame', 'gap', 'midWord', 'shortText', 'repeatShot', 'nearBeat', 'audioPop'];

/** One finding's fix as one undo step (a batch when it has several commands). */
export function pacingFixCommand(fix: PacingFix): CommandBody {
  return fix.commands.length === 1 ? fix.commands[0] : { type: 'batch', label: fix.label, commands: fix.commands };
}
