/**
 * Hearing what the first pass of speech-to-text left out.
 *
 * Whisper writes a clean sentence: when a person says a line, slips and says it again, the
 * transcript often holds the line once, with its words (even the pieces of one word) timed partly
 * on the first telling and partly on the second. The voice of the other telling is then sound with
 * no words: an editor reading the transcript cannot see the slip, and a caption word stands still
 * over it. No decoding switch changes this (context, beam, temperature and fallback were tried):
 * the model itself does it whenever both tellings are in one stretch it hears at once.
 *
 * So after the first pass the transcript is laid over the voice (the 10 ms levels the voice
 * detection uses). Where voice goes on with no word to carry it, between a word's own (estimated)
 * length and the next word, only that stretch is heard again on its own, where whisper has nothing
 * to fold it into, and what it says there is put in between: the words on both sides stay as they
 * were, and what the second hearing says of them again (a stretch cut in the middle of speech
 * catches its neighbours) is left out, so nothing is doubled. What is still voice without words
 * after that is named, so that whoever cuts can look or listen there.
 *
 * Nothing here knows a language: lengths come from letters and digits, sameness from the letters
 * of the two words.
 */
import type { TranscriptWord } from './captions';
import { speechSpans } from './audioKit';
import { cleanStretches } from './cleanStretches';

export { cleanStretches };

/** Voice in the uncovered part of a gap, in seconds, from which the gap is heard again. */
export const MIN_VOICE = 0.3;
/** Voice still without words after hearing again is named from this length. */
export const MIN_UNHEARD = 0.5;
/** A stretch longer than this is not heard again (whisper heard it as a whole and found no speech: music, noise). */
export const MAX_PIECE = 10;
/**
 * A gap is heard again only where people are talking: this many words within NEAR_WORDS_SEC of it.
 * (A file of machine noise or music with a stray word or two is all "voice without words"; hearing
 * it again costs time and brings made-up words.)
 */
const NEAR_WORDS = 4;
const NEAR_WORDS_SEC = 10;
/** Pauses from this length cut the voice into runs (finer than the 250 ms the ducking uses). */
const RUN_BRIDGE = 0.12;
/** Quiet kept on both sides of a stretch that is cut at a pause. */
const PAD = 0.1;
/** How far a piece cut in the middle of speech reaches into the word after it (so that word is heard whole and known again). */
const INTO_NEXT = 0.3;

type Span = readonly [number, number];

/**
 * How long a word takes to say, in seconds, at a brisk pace: 60 ms a letter after 80 ms (a digit is
 * said as a word, a Chinese or Japanese character or a Korean syllable as a syllable). On purpose on
 * the short side: a word said slowly then leaves a little voice uncovered, which costs nothing
 * below MIN_VOICE.
 */
export function spokenSeconds(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/\p{N}/u.test(ch)) units += 3;
    else if (/[\p{Script=Han}\p{Script=Hangul}]/u.test(ch)) units += 3;
    else if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) units += 2;
    else if (/\p{L}/u.test(ch)) units += 1;
  }
  return Math.min(2.5, 0.08 + 0.06 * units);
}

/** The voice in levels (10 ms RMS, dBFS) as runs between pauses, in seconds from `offset`. */
export function voiceRuns(levels: Float32Array, hop: number, offset = 0): [number, number][] {
  return speechSpans(levels, hop, { bridge: RUN_BRIDGE, minSpeech: 0.08 }).map(([a, b]) => [a + offset, b + offset]);
}

/**
 * The first of `runs` (in time order, not overlapping) that ends after `t`: found by halves, so a
 * three-hour file with tens of thousands of runs and words is searched in a moment (a scan from the
 * first run for every word took seconds there).
 */
function firstEndingAfter(runs: readonly Span[], t: number): number {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid][1] > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
/** The first of `starts` (ascending) that is not before `t`. */
function firstNotBefore(starts: readonly number[], t: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] >= t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const overlap = (runs: readonly Span[], a: number, b: number): [number, number][] => {
  const out: [number, number][] = [];
  for (let i = firstEndingAfter(runs, a); i < runs.length; i += 1) {
    const [x, y] = runs[i];
    if (x >= b) break;
    out.push([Math.max(a, x), Math.min(b, y)]);
  }
  return out;
};
/** The run that holds `t` (a ≤ t < b, or a < t ≤ b with `closed`), if any. */
function runAt(runs: readonly Span[], t: number, closed = false): Span | undefined {
  const r = runs[firstEndingAfter(runs, closed ? t - 1e-9 : t)];
  return r && (closed ? t > r[0] && t <= r[1] : t >= r[0] && t < r[1]) ? r : undefined;
}
const total = (spans: readonly Span[]) => spans.reduce((n, [a, b]) => n + (b - a), 0);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** A gap between two words (or the start, or the end) with voice no word carries. */
interface Gap {
  /** The word before it (-1: the gap is before the first word). */
  after: number;
  /** The part no word covers. */
  from: number;
  to: number;
  /** The voice in it. */
  voice: [number, number][];
  seconds: number;
}

/** A run shorter than this is a click or a breath, not a word left out. */
const MIN_RUN = 0.15;
/** A word's sound starts up to this long before its time (the times are set a little early on purpose). */
const LEAD_IN = 0.15;
/** A short run this close to another belongs to it. */
const NEAR = 0.2;

/** The runs that are speech: not a short one that stands alone (a short one beside another is a syllable of it). */
function solid(runs: readonly Span[]): Span[] {
  return runs.filter(([a, b], i) => b - a >= MIN_RUN || (i > 0 && a - runs[i - 1][1] < NEAR) || (i + 1 < runs.length && runs[i + 1][0] - b < NEAR));
}

function gaps(words: readonly TranscriptWord[], allRuns: readonly Span[], span: Span, min: number): Gap[] {
  const runs = solid(allRuns);
  const out: Gap[] = [];
  for (let i = -1; i < words.length; i += 1) {
    const s = words[i];
    const x = words[i + 1];
    const from = s ? s.start + spokenSeconds(s.text) : span[0];
    const to = x ? x.start - LEAD_IN : span[1];
    if (to - from < min) continue;
    const voice = overlap(runs, from, to);
    const seconds = total(voice);
    if (seconds >= min) out.push({ after: i, from, to, voice, seconds });
  }
  return out;
}

/** A stretch to hear again: [from, to) seconds, and how its ends were cut. */
export interface Piece {
  from: number;
  to: number;
  /** The word before it (-1: none) and the uncovered part it is for. */
  after: number;
  gap: [number, number];
  /** Cut at a pause (clean) or in the middle of speech (the neighbour word is in the piece). */
  cleanStart: boolean;
  cleanEnd: boolean;
}

/**
 * The stretches worth hearing again, the ones with the most voice first, at most `limit`. A stretch
 * starts at a pause when there is one after the word before it, else at that word (heard again and
 * then left out); it ends at a pause before the next word, else a little into that word.
 */
export function piecesToHear(words: readonly TranscriptWord[], runs: readonly Span[], span: Span, limit: number): Piece[] {
  // The words' starts in time order (they are; sorted again only when they are not), to count the words near a gap by halves.
  const starts = words.map((w) => w.start);
  if (starts.some((v, i) => i > 0 && v < starts[i - 1])) starts.sort((a, b) => a - b);
  const near = (g: Gap) => firstNotBefore(starts, g.to + NEAR_WORDS_SEC) - firstNotBefore(starts, g.from - NEAR_WORDS_SEC);
  const picked = gaps(words, runs, span, MIN_VOICE)
    .filter((g) => near(g) >= NEAR_WORDS)
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, Math.max(0, limit));
  const out: Piece[] = [];
  for (const g of picked) {
    const s = words[g.after];
    const x = words[g.after + 1];
    const first = g.voice[0];
    const last = g.voice[g.voice.length - 1];
    // The run the uncovered voice starts in: one that began after the word did is another run (a pause lies between).
    const run = runAt(runs, first[0]) ?? first;
    const cleanStart = !s || run[0] > s.start + PAD;
    const from = cleanStart ? Math.max(span[0], s ? s.start : span[0], run[0] - PAD) : Math.max(span[0], s.start - 0.05);
    const endRun = runAt(runs, last[1], true) ?? last;
    const cleanEnd = !x || endRun[1] <= x.start - LEAD_IN;
    const next = words[g.after + 2];
    const to = cleanEnd ? Math.min(span[1], x ? x.start : span[1], endRun[1] + PAD) : Math.min(span[1], next ? next.start : span[1], x.start + Math.min(INTO_NEXT, spokenSeconds(x.text)));
    if (to - from < 0.2 || to - from > MAX_PIECE) continue;
    out.push({ from: r3(from), to: r3(to), after: g.after, gap: [g.from, g.to], cleanStart, cleanEnd });
  }
  return out.sort((a, b) => a.from - b.from);
}

/** A word of a second hearing, with how sure whisper was of it (0..1; absent: not known). */
export interface HeardWord extends TranscriptWord {
  p?: number;
}

/**
 * Is a second hearing speech? Not when it has more words than a person says (over 6 a second, and
 * 2), one word over and over (4 times in a row), or whisper was unsure of it as a whole (under 0.35
 * on average): that is what it writes over noise and music.
 */
export function plausible(piece: Pick<Piece, 'from' | 'to'>, heard: readonly HeardWord[]): boolean {
  if (heard.length > 2 + 6 * (piece.to - piece.from)) return false;
  let row = 1;
  for (let i = 1; i < heard.length; i += 1) {
    row = letters(heard[i].text) === letters(heard[i - 1].text) ? row + 1 : 1;
    if (row >= 4) return false;
  }
  const sure = heard.filter((w) => typeof w.p === 'number');
  if (sure.length && sure.reduce((n, w) => n + w.p!, 0) / sure.length < 0.35) return false;
  return true;
}

/** A word's letters and digits, lower case: what two hearings of one word share. */
const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** The same word, or one a cut-off hearing of the other ("welcome" and "wel"). */
function sameWord(a: string, b: string): boolean {
  const x = letters(a);
  const y = letters(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = x.length <= y.length ? x : y;
  const long = short === x ? y : x;
  return short.length >= 2 && long.startsWith(short);
}

/**
 * Put what a piece's second hearing says into the transcript. Kept: the words that start in the
 * uncovered part. Left out: the word before the piece and the word after it, when the piece was cut
 * through them and they were heard again (by their time, and by their letters when the times of the
 * two hearings differ). With `runs` (the voice), a word that starts where there is no voice is not
 * taken. Returns the words in time order; the word before ends where the new ones start.
 */
export function mergeHeard(words: readonly TranscriptWord[], piece: Piece, heard: readonly HeardWord[], runs?: readonly Span[]): TranscriptWord[] {
  if (!plausible(piece, heard)) return [...words];
  const s = words[piece.after];
  const x = words[piece.after + 1];
  let add = heard.filter((w) => letters(w.text) && w.start >= piece.from - 0.05 && w.start < piece.to + 0.05);
  // A word is only taken where there is voice (whisper makes up words over quiet and clicks).
  if (runs) {
    const voice = solid(runs);
    add = add.filter((w) => voice.some(([a, b]) => w.start >= a - 0.15 && w.start < b + 0.05));
  }
  if (s) {
    // The word before, heard again at the start of a piece cut in speech: by time, then by its letters.
    add = add.filter((w) => w.start >= piece.gap[0] - 0.15);
    if (!piece.cleanStart && add.length && sameWord(add[0].text, s.text) && add[0].start < piece.gap[0] + 0.15) add = add.slice(1);
  }
  if (x) {
    const at = add.findIndex((w) => w.start >= x.start - (piece.cleanEnd ? 0.02 : 0.12));
    if (at >= 0) add = add.slice(0, at);
    if (!piece.cleanEnd) {
      // The word after, heard again (often earlier than the first pass timed it), and anything after it.
      for (let k = Math.max(0, add.length - 2); k < add.length; k += 1) {
        if (sameWord(add[k].text, x.text) && add[k].start >= x.start - 0.45) {
          add = add.slice(0, k);
          break;
        }
      }
    }
  }
  if (!add.length) return [...words];
  // A new word ends by the end of its piece (whisper sometimes times an end past the sound it was given).
  add = add.map((w) => ({ ...w, end: Math.max(w.start + 0.02, Math.min(w.end, piece.to)) }));
  const out: TranscriptWord[] = [];
  words.forEach((w, i) => {
    if (i === piece.after) out.push({ ...w, end: Math.max(w.start + 0.02, Math.min(w.end, add[0].start)) });
    else out.push(w);
    if (i === piece.after) out.push(...add.map((n, k) => ({ text: n.text, start: n.start, end: Math.max(n.start + 0.02, Math.min(n.end, add[k + 1]?.start ?? x?.start ?? Infinity)) })));
  });
  if (piece.after < 0) out.unshift(...add.map((n, k) => ({ text: n.text, start: n.start, end: Math.max(n.start + 0.02, Math.min(n.end, add[k + 1]?.start ?? x?.start ?? Infinity)) })));
  return out;
}

/**
 * A word ends with its voice: one that runs past the end of the voice it starts in (its pieces
 * were timed on two tellings) ends there, so no caption word stands over a pause. `voice`: the
 * voice with the pauses between words bridged (speechSpans as it is).
 */
export function endWithVoice(words: readonly TranscriptWord[], voice: readonly Span[]): TranscriptWord[] {
  return words.map((w) => {
    // The first run that ends after the word starts is the one it starts in (or the next one, 50 ms away at most).
    const r = voice[firstEndingAfter(voice, w.start)];
    const run = r && w.start >= r[0] - 0.05 ? r : undefined;
    if (!run || w.end <= run[1] + 0.05) return w;
    return { ...w, end: r3(Math.max(w.start + 0.05, run[1])) };
  });
}

/** The voice no word carries, in seconds, as [from, to] stretches in time order. */
export function voiceWithoutWords(words: readonly TranscriptWord[], runs: readonly Span[], span: Span): [number, number][] {
  return gaps(words, runs, span, MIN_UNHEARD).map((g) => [r3(g.voice[0][0]), r3(g.voice[g.voice.length - 1][1])] as [number, number]);
}

/** Most stretches named in one answer. */
export const MAX_NAMED = 6;

/**
 * One short line for an agent: "voice without words: 5.4–7.9 s, 16.1–17.2 s; listen or look there".
 * At most MAX_NAMED stretches (the longest), then how many more. `where` says whose times they are
 * (' in "talk.mov" (file time)'). Empty when there are none.
 */
export function voiceNote(stretches: readonly Span[], where = ''): string {
  stretches = cleanStretches(stretches, Infinity);
  if (!stretches.length) return '';
  const named = [...stretches].sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, MAX_NAMED).sort((a, b) => a[0] - b[0]);
  const more = stretches.length - named.length;
  return `voice without words${where}: ${named.map(([a, b]) => `${a.toFixed(1)}–${b.toFixed(1)} s`).join(', ')}${more > 0 ? ` and ${more} more` : ''}; listen or look there`;
}

/** The stretches that lie (at least partly) in [from, to) seconds. */
export function unheardIn(stretches: readonly Span[] | undefined, from: number, to: number): [number, number][] {
  return cleanStretches(stretches ?? [], Infinity).filter(([a, b]) => b > from && a < to);
}
