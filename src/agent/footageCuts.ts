import { clipEnd, clipHasSound, framesToSeconds, mainPictureTrack, playsOn, rmsDb, sourceSeconds, type Clip, type CutSoundAsk, type CutSoundLookup, type Doc, type MediaItem, type PacingIssue, type Track, type TranscriptTuple } from '../core';
import { cleanLabel } from '../api/session';
import { timeLabel } from './footageSheet';

/**
 * The cuts of a timeline for look_at_footage's `cuts` view: where the picture on the main picture track
 * changes, and the facts about each cut (the source either side, the words, whether a sentence or loud
 * sound is cut). Pure: the sound comes from the caller (the audioPop check's reader), so every rule here
 * is a unit test. Facts only: whether a cut is good is for the one who looks.
 */

/** How much sound either side of a cut gives its level (the reader's longest window). */
export const CUT_LEVEL_SECONDS = 0.05;
/** Sound at or above this level (dBFS, RMS) just before or after a cut is loud: cut hard, it is heard. */
export const CUT_LOUD_DB = -30;
/** A clip that plays across a cut at or above this level is heard there: the sound runs on. */
export const CUT_HEARD_DB = -45;
/** A fade shorter than this takes a click away, but music or a sentence still breaks off. */
export const CUT_FADE_SECONDS = 0.25;
/** Without sentence marks in a transcript, speech that goes on within this many seconds is the same sentence. */
export const SENTENCE_GAP_SECONDS = 0.6;
/** Words listed either side of a cut, from at most this many seconds of its own two shots. */
const WORDS_LISTED = 6;
const WORDS_SECONDS = 4;
/** A cut on many tracks at once: this many sentence findings and pacing findings are spelled out, the rest counted. */
const SENTENCES_LISTED = 2;
const CHECKS_LISTED = 3;
const CHECK_CHARS = 300;

export interface TimelineCut {
  /** Its number on the timeline, from 1. */
  n: number;
  /** The first frame after the cut. */
  at: number;
  /** The clip that ends at the cut and the one that starts there; null: nothing is on the track there. */
  before: Clip | null;
  after: Clip | null;
  /** The shot before is [from, at), the shot after [at, to): each ends at its own cut. */
  from: number;
  to: number;
}

interface Shot {
  start: number;
  end: number;
  first: Clip | null;
  last: Clip | null;
}

/** The shots of the main picture track in order (a clip split in two that plays on is one shot), with the empty stretches between them. */
function shots(doc: Pick<Doc, 'tracks' | 'clips'>): Shot[] {
  const track = mainPictureTrack(doc);
  const list = track ? doc.clips.filter((c) => c.trackId === track.id).sort((x, y) => x.start - y.start) : [];
  const out: Shot[] = [];
  for (const c of list) {
    const prev = out[out.length - 1];
    const end = prev?.end ?? 0;
    if (prev?.last && c.start === end && playsOn(prev.last, c)) {
      prev.end = clipEnd(c);
      prev.last = c;
      continue;
    }
    if (c.start > end) out.push({ start: end, end: c.start, first: null, last: null });
    out.push({ start: c.start, end: clipEnd(c), first: c, last: c });
  }
  return out;
}

/** Every cut on the main picture track, in order: where one shot ends and another (or nothing) starts. */
export function timelineCuts(doc: Pick<Doc, 'tracks' | 'clips'>): TimelineCut[] {
  const list = shots(doc);
  return list.slice(1).map((s, i) => ({ n: i + 1, at: s.start, before: list[i].last, after: s.first, from: list[i].start, to: s.end }));
}

/** The shots either side of these cuts (each once), in seconds: the median of them is the totals' shot length. */
export function shotSeconds(cuts: readonly TimelineCut[], fps: number): number[] {
  const seen = new Map<number, number>();
  for (const c of cuts) {
    if (c.before) seen.set(c.from, c.at - c.from);
    if (c.after) seen.set(c.at, c.to - c.at);
  }
  return [...seen.values()].map((f) => framesToSeconds(f, fps));
}

/** The six frames shown of a cut: about 1 s and 0.3 s before it and its last frame, its first frame and about 0.3 s and 1 s after, each inside its own shot. */
export function cutFrames(cut: TimelineCut, fps: number): number[] {
  const far = Math.round(fps);
  const near = Math.round(fps * 0.3);
  return [...[-far, -near, -1].map((d) => Math.max(cut.from, cut.at + d)), ...[0, near, far].map((d) => Math.min(cut.to - 1, cut.at + d))];
}

type CutDoc = Pick<Doc, 'settings' | 'tracks' | 'clips' | 'media'> & Partial<Pick<Doc, 'transcripts'>>;

/** A file's speech, ready to search: the spoken words in order of time, their start times, and whether any ends a sentence. */
interface Speech {
  words: TranscriptTuple[];
  starts: number[];
  marks: boolean;
}

/** What every cut of one report looks up, made once: a timeline can have thousands of clips and a transcript tens of thousands of words. */
interface Prepared {
  doc: CutDoc;
  tracks: Map<string, Track>;
  media: Map<string, MediaItem>;
  startsAt: Map<number, Clip[]>;
  endsAt: Map<number, Clip[]>;
  speech(mediaId: string | null): Speech | null;
}

function prepare(doc: CutDoc): Prepared {
  const startsAt = new Map<number, Clip[]>();
  const endsAt = new Map<number, Clip[]>();
  const add = (map: Map<number, Clip[]>, at: number, c: Clip) => map.set(at, [...(map.get(at) ?? []), c]);
  for (const c of doc.clips) {
    add(startsAt, c.start, c);
    add(endsAt, clipEnd(c), c);
  }
  const heard = new Map<string, Speech | null>();
  return {
    doc,
    tracks: new Map(doc.tracks.map((t) => [t.id, t])),
    media: new Map(doc.media.map((m) => [m.id, m])),
    startsAt,
    endsAt,
    speech(mediaId) {
      if (!mediaId) return null;
      if (!heard.has(mediaId)) {
        const words = spoken(doc.transcripts?.find((t) => t.mediaId === mediaId)?.words ?? []).sort((a, b) => a[1] - b[1]);
        heard.set(mediaId, words.length ? { words, starts: words.map((w) => w[1]), marks: words.some(([text]) => SENTENCE_END.test(text.trim())) } : null);
      }
      return heard.get(mediaId) ?? null;
    },
  };
}

/** The first index of a sorted list whose value is not under `x` (its length when all are). */
function firstFrom(sorted: readonly number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface Sounding {
  clip: Clip;
  /** Its sound ends at the cut, starts there, or plays across it (also: the same source plays on in the next clip). */
  role: 'ends' | 'starts' | 'across';
  before?: CutSoundAsk;
  after?: CutSoundAsk;
}

function ask(path: string, from: number, seconds: number): CutSoundAsk | undefined {
  if (!(seconds > 0)) return undefined;
  const f = Number(from.toFixed(5));
  return { key: `${path}|${f}|${seconds.toFixed(5)}`, path, from: f, seconds: Number(seconds.toFixed(5)) };
}

/** Every clip heard just before or just after a timeline frame, on any track, with the sound to read of it. */
function soundingAt(p: Prepared, at: number): Sounding[] {
  const doc = p.doc;
  const fps = doc.settings.fps;
  const heard = doc.clips.filter((c) => {
    if (c.start > at || clipEnd(c) < at) return false;
    const track = p.tracks.get(c.trackId);
    return track && clipHasSound(doc, c, track);
  });
  return heard.map((clip): Sounding => {
    const path = p.media.get(clip.mediaId!)!.path;
    const t = sourceSeconds(clip, at, fps);
    const ends = clipEnd(clip) === at;
    const starts = clip.start === at;
    // A clip split in two that plays on is one sound.
    const on = ends ? heard.some((x) => x.start === at && x.trackId === clip.trackId && playsOn(clip, x)) : starts && heard.some((x) => clipEnd(x) === at && x.trackId === clip.trackId && playsOn(x, clip));
    const from = Math.max(0, t - CUT_LEVEL_SECONDS);
    return { clip, role: on || (!ends && !starts) ? 'across' : ends ? 'ends' : 'starts', ...(starts ? {} : { before: ask(path, from, t - from) }), ...(ends ? {} : { after: ask(path, t, CUT_LEVEL_SECONDS) }) };
  });
}

/** The sound to read for these cuts' levels (a few hundredths of a second either side of each), each window once. */
export function cutLevelAsks(doc: CutDoc, cuts: readonly TimelineCut[]): CutSoundAsk[] {
  const out = new Map<string, CutSoundAsk>();
  const p = prepare(doc);
  for (const cut of cuts) for (const s of soundingAt(p, cut.at)) for (const a of [s.before, s.after]) if (a) out.set(a.key, a);
  return [...out.values()];
}

/** Levels added as sound adds (power); undefined: none was read. */
function together(levels: readonly (number | undefined)[]): number | undefined {
  const read = levels.filter((v): v is number => v !== undefined);
  return read.length ? 10 * Math.log10(read.reduce((sum, v) => sum + 10 ** (v / 10), 0)) : undefined;
}

const dbText = (v: number | undefined) => (v === undefined ? 'not read' : v <= -90 ? 'silent' : `${Math.round(v)} dB`);

function cutSound(p: Prepared, at: number, sound: CutSoundLookup): { text: string; hard: boolean } {
  const doc = p.doc;
  const list = soundingAt(p, at);
  if (!list.length) return { text: 'no sound either side', hard: false };
  const level = (s: Sounding, a: CutSoundAsk | undefined) => {
    const x = a ? sound(a) : undefined;
    return x ? rmsDb(x) + 20 * Math.log10(s.clip.volume ?? 1) : undefined;
  };
  // A fade or a transition people can hear brings that side to silence: nothing breaks off.
  const fades = (s: Sounding) => {
    const [fade, transition] = s.role === 'ends' ? [s.clip.fadeOut, s.clip.transitionOut] : s.role === 'starts' ? [s.clip.fadeIn, s.clip.transitionIn] : [];
    return framesToSeconds(Math.max(fade ?? 0, transition?.length ?? 0), doc.settings.fps) >= CUT_FADE_SECONDS;
  };
  const side = (which: 'before' | 'after') => {
    const there = list.filter((s) => s[which]);
    if (!there.length) return 'no sound';
    const plain = there.filter((s) => !fades(s));
    return plain.length ? dbText(together(plain.map((s) => level(s, s[which])))) : which === 'before' ? 'fades out' : 'fades in';
  };
  const across = list.filter((s) => s.role === 'across');
  const unread = list.some((s) => (s.before && level(s, s.before) === undefined) || (s.after && level(s, s.after) === undefined));
  const runsOn = across.filter((s) => Math.max(level(s, s.before) ?? -100, level(s, s.after) ?? -100) >= CUT_HEARD_DB);
  const loud = (role: 'ends' | 'starts') => list.some((s) => s.role === role && !fades(s) && (level(s, role === 'ends' ? s.before : s.after) ?? -100) >= CUT_LOUD_DB);
  const [end, start] = [loud('ends'), loud('starts')];
  const hard = !unread && !runsOn.length && (end || start);
  const name = (s: Sounding) => JSON.stringify(cleanLabel(p.media.get(s.clip.mediaId!)?.name, 40));
  const tail = hard
    ? `; loud sound is cut hard ${end && start ? 'on both sides' : end ? 'before the cut' : 'after the cut'}: nothing runs on`
    : runsOn.length
      ? `; runs on (${[...new Set(runsOn.map(name))].slice(0, 2).join(', ')} plays across)`
      : '';
  return { text: `${side('before')} before, ${side('after')} after${tail}`, hard };
}

const SENTENCE_END = /[.!?…。！？]["'”’)\]]*$/;
const said = (w: readonly TranscriptTuple[]) => w.map(([text]) => cleanLabel(text, 40)).filter(Boolean).join(' ');
/** The next words of a sentence, a few: up to its end. */
const onward = (w: readonly TranscriptTuple[]) => said(w.slice(0, w.findIndex((x) => SENTENCE_END.test(x[0].trim())) + 1 || w.length));

/** The words people say: a speech-to-text note about a sound ("[Dramatic music]") is no speech. */
function spoken(words: readonly TranscriptTuple[]): TranscriptTuple[] {
  let note = false;
  return words.filter(([text]) => {
    const opens = text.trim().startsWith('[');
    const inNote = note || opens;
    note = inNote && !text.includes(']');
    return !inNote;
  });
}

/** Whether speech is cut at this frame: a clip with a transcript that stops before its sentence ends, or starts inside one. */
function cutSentence(p: Prepared, at: number): string | undefined {
  const fps = p.doc.settings.fps;
  const out: string[] = [];
  // Only the clips that end or start here, each with its file's speech (made once for the report).
  const speaking = (clips: readonly Clip[] | undefined) =>
    (clips ?? []).flatMap((clip) => {
      const track = p.tracks.get(clip.trackId);
      const speech = p.speech(clip.mediaId);
      return track && speech && clipHasSound(p.doc, clip, track) ? [{ clip, ...speech }] : [];
    });
  const ending = speaking(p.endsAt.get(at));
  const starting = speaking(p.startsAt.get(at));
  const ended = (w: TranscriptTuple) => SENTENCE_END.test(w[0].trim());
  for (const { clip, words, starts, marks } of ending) {
    if (starting.some((s) => s.clip.trackId === clip.trackId && playsOn(clip, s.clip))) continue;
    const i = firstFrom(starts, sourceSeconds(clip, at, fps) - 1e-6) - 1;
    const last = i >= 0 && words[i][1] >= sourceSeconds(clip, clip.start, fps) - 1e-6 ? words[i] : undefined;
    const next = words[i + 1];
    // (A word the cut is inside is the pacing check's "Cut mid-word".)
    if (last && !ended(last) && (marks ? true : next !== undefined && next[1] - last[2] < SENTENCE_GAP_SECONDS)) {
      out.push(`may be unfinished: no sentence end after "${said(words.slice(Math.max(0, i - 2), i + 1))}"${next ? `, the file goes on with "${onward(words.slice(i + 1, i + 3))}"` : ''}`);
    }
  }
  for (const { clip, words, starts, marks } of starting) {
    if (ending.some((s) => s.clip.trackId === clip.trackId && playsOn(s.clip, clip))) continue;
    const i = firstFrom(starts, sourceSeconds(clip, at, fps) - 1e-6);
    const first = i < words.length && words[i][1] < sourceSeconds(clip, clipEnd(clip), fps) ? words[i] : undefined;
    const prev = i > 0 ? words[i - 1] : undefined;
    if (first && prev && !ended(prev) && (marks ? true : first[1] - prev[2] < SENTENCE_GAP_SECONDS)) {
      out.push(`may start inside a sentence: in the file "${said(words.slice(Math.max(0, i - 2), i))}" comes before "${onward(words.slice(i, i + 2))}"`);
    }
  }
  if (out.length > SENTENCES_LISTED) out.splice(SENTENCES_LISTED, out.length, `and ${out.length - SENTENCES_LISTED} more on other tracks`);
  return out.length ? out.join('; ') : undefined;
}

export interface CutFacts {
  cut: number;
  /** Timeline time of the first frame after the cut, and that frame. */
  at: string;
  frame: number;
  /** The shot either side: its clip, its file and the file's own times, its length. */
  before: string;
  after: string;
  /** The last words before the cut and the first after, when a transcript has them. */
  words?: string;
  /** Speech that looks cut ("may be unfinished ..."); left out when nothing says so. */
  sentence?: string;
  /** The level just before and just after, and whether loud sound is cut hard. */
  sound: string;
  /** What the pacing check says about this cut (mid-word, a pop, the same shot twice, nearly on the beat). */
  checks?: string[];
}

export interface CutReport {
  list: CutFacts[];
  /** The last line: how many cuts, how many break a sentence, how many break the sound, the median shot. */
  totals: string;
}

const CUT_CHECKS = new Set<PacingIssue['kind']>(['midWord', 'audioPop', 'repeatShot', 'nearBeat']);

export interface CutFactsOptions {
  /** The samples for a window of sound (cutLevelAsks); undefined: not read. */
  sound: CutSoundLookup;
  /** The words said on the timeline between two of its frames. */
  words(from: number, to: number): string[];
  /** The pacing check's findings in the range of these cuts. */
  issues: readonly PacingIssue[];
}

/** The facts about each of these cuts, and their totals. */
export function cutReport(doc: CutDoc, cuts: readonly TimelineCut[], o: CutFactsOptions): CutReport {
  const fps = doc.settings.fps;
  const p = prepare(doc);
  const time = (seconds: number) => timeLabel(seconds, 2);
  const length = (frames: number) => `${Math.round(framesToSeconds(frames, fps) * 10) / 10} s`;
  let sentences = 0;
  let sounds = 0;
  const list = cuts.map((cut): CutFacts => {
    const shot = (clip: Clip | null, from: number, to: number, other: Clip | null) => {
      if (!clip) return `nothing on the track for ${length(to - from)} (black unless a track above shows)`;
      const id = cleanLabel(clip.id, 60);
      const media = clip.mediaId ? p.media.get(clip.mediaId) : undefined;
      if (!media) return `${id}: ${clip.text?.trim() ? `text ${JSON.stringify(cleanLabel(clip.text, 30))}` : 'a clip without a file'}, shot ${length(to - from)}`;
      const first = p.startsAt.get(from)?.find((c) => c.trackId === clip.trackId) ?? clip;
      const last = p.endsAt.get(to)?.find((c) => c.trackId === clip.trackId) ?? clip;
      const source = clip.hold ? `a freeze of ${time(sourceSeconds(clip, clip.start, fps))}` : `${time(sourceSeconds(first, from, fps))} to ${time(sourceSeconds(last, to, fps))}`;
      return `${id}: ${other?.mediaId === media.id && clip === cut.after ? 'same file' : JSON.stringify(cleanLabel(media.name, 60))}, ${source}, shot ${length(to - from)}`;
    };
    // (Inside the cut's own two shots: the words of the shot before last are not this cut's.)
    const lastWords = o.words(Math.max(cut.from, cut.at - Math.round(WORDS_SECONDS * fps)), cut.at).slice(-WORDS_LISTED);
    const firstWords = o.words(cut.at, Math.min(cut.to, cut.at + Math.round(WORDS_SECONDS * fps))).slice(0, WORDS_LISTED);
    const checks = o.issues.filter((i) => i.at === cut.at && CUT_CHECKS.has(i.kind));
    const sentence = cutSentence(p, cut.at);
    const sound = cutSound(p, cut.at, o.sound);
    if (sentence || checks.some((i) => i.kind === 'midWord')) sentences += 1;
    if (sound.hard || checks.some((i) => i.kind === 'audioPop')) sounds += 1;
    return {
      cut: cut.n,
      at: time(framesToSeconds(cut.at, fps)),
      frame: cut.at,
      before: shot(cut.before, cut.from, cut.at, cut.after),
      after: shot(cut.after, cut.at, cut.to, cut.before),
      ...(lastWords.length || firstWords.length ? { words: `${lastWords.length ? `"${lastWords.join(' ')}"` : 'no words'} | ${firstWords.length ? `"${firstWords.join(' ')}"` : 'no words'}` } : {}),
      ...(sentence ? { sentence } : {}),
      sound: sound.text,
      ...(checks.length ? { checks: [...checks.slice(0, CHECKS_LISTED).map((i) => cleanLabel(i.message, CHECK_CHARS)), ...(checks.length > CHECKS_LISTED ? [`and ${checks.length - CHECKS_LISTED} more`] : [])] } : {}),
    };
  });
  const lengths = shotSeconds(cuts, fps).sort((a, b) => a - b);
  const median = lengths.length ? (lengths[Math.floor((lengths.length - 1) / 2)] + lengths[Math.ceil((lengths.length - 1) / 2)]) / 2 : 0;
  const n = cuts.length;
  return { list, totals: `${n} cut${n === 1 ? '' : 's'}: ${sentences} may break a sentence, ${sounds} break${sounds === 1 ? 's' : ''} the sound, median shot ${Math.round(median * 10) / 10} s.` };
}
