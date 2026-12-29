/**
 * Auto captions: words with times, the transcription rules, the line builder, how a
 * caption sticks to its footage, and which word is spoken at a frame.
 *
 * THE MODEL. Speech-to-text gives words with times in seconds of the media file (a Transcript,
 * saved in the project per media file). Captions are ordinary caption clips: text on a Captions
 * track, editable, undoable and tagged with who made them. A caption made from footage also keeps:
 *   - `words`: each word's [start, end) in the clip's own time (the same frames as its in and out:
 *     clip time x shows at timeline frame start + (x - in)). Words before `in` or from `out` on are
 *     hidden (their footage was trimmed away). The n-th word of the text has the n-th time.
 *   - `caption`: the link to the clip it was spoken in: its id, the caption's footage [from, to)
 *     and each word's footage [start, end), in that clip's source frames (fractional), plus a hand
 *     `shift` in timeline frames. After every edit the caption is placed again from this link
 *     (placeCaption), so moving, trimming, slipping, speed changes, splits and frame-rate changes of
 *     the footage keep the words on the same picture (the rule adjustments and keyframes follow).
 *
 * Preview and export ask the same function (wordStateAt) which word is spoken at a frame, so word
 * timing is frame-exact in both.
 */
import { clipEnd, clipSpeed, framesToSeconds, secondsToFrames, sourcePos, timelinePos } from './time';
import { bare, censorWord, isFiller, isProfane, ruleLang, spellNumber, stripPunctuation, type RuleLang } from './captionRules';
import { effectiveTextStyle, type TextStyle } from './textStyle';
import type { Clip, Doc } from './types';
import { TEXT_MAX_WIDTH, safeTextTransform } from './safeZones';
import { WEIGHT_FACTOR, charEm, textEm } from './textWidth';
import { cleanStretches } from './cleanStretches';

/** A word as speech-to-text heard it: seconds in the media file. */
export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}

/** What speech-to-text heard in one media file (kept in the project, so rules and styles never re-run it). */
export interface Transcript {
  mediaId: string;
  /** The language spoken (detected, or the one asked for), as a code: "en", "es". */
  language: string;
  /** The model that heard it ("small", "best"). */
  model: string;
  /** The spelling hints it was given. */
  keywords?: string;
  /** The parts of the file that were transcribed, in seconds, sorted and merged. */
  covered: [number, number][];
  /** Each word as [text, start, end] (seconds, to the millisecond): compact in the project file. */
  words: TranscriptTuple[];
  /**
   * Voice no word carries, as [from, to] seconds in the file: something is said (or sounds) there
   * that speech-to-text did not write down, also after hearing it again (core/hearAgain.ts).
   * Absent: none, or a transcript made before this was noted.
   */
  unheard?: [number, number][];
  createdAt: string;
}

export type TranscriptTuple = [string, number, number];

const ms = (v: number) => Math.round(v * 1000) / 1000;
/** A transcript's words as objects. */
export function transcriptWords(t: Pick<Transcript, 'words'>): TranscriptWord[] {
  return t.words.map(([text, start, end]) => ({ text, start, end }));
}
/** Words in the transcript's compact form. */
export function packWords(words: readonly TranscriptWord[]): TranscriptTuple[] {
  return words.map((w) => [w.text, ms(w.start), ms(Math.max(w.end, w.start + 0.001))]);
}

/** A caption's link to the footage it was spoken in (see the model above). */
export interface CaptionLink {
  clip: string;
  from: number;
  to: number;
  words: [number, number][];
  /** Timeline frames the caption was moved by hand. */
  shift?: number;
}

/** The transcription rules. The first four are plain word lists and number spelling; the last two use Claude. */
export interface CaptionRules {
  fillers?: boolean;
  punctuation?: boolean;
  censor?: boolean;
  numbers?: boolean;
  latin?: boolean;
  acronyms?: boolean;
}

export const RULE_KEYS = ['fillers', 'punctuation', 'censor', 'numbers', 'latin', 'acronyms'] as const;
export type RuleKey = (typeof RULE_KEYS)[number];
/** The rules that need Claude (a text-only pass that keeps every word's id, so no time drifts). */
export const AI_RULES: readonly RuleKey[] = ['latin', 'acronyms'];

export const CAPTION_LIMITS = {
  /** Words in one caption. */
  maxWords: 400,
  /** Words in one transcript (about 20 hours of speech). */
  /** Words in one transcript (about 15 hours of speech). */
  maxTranscriptWords: 150_000,
  /** Words in all the project's transcripts together: keeps a project file far under the 32 MB it may be (about 4 MB). */
  maxProjectWords: 150_000,
  /** Words one word may become (a Claude rule, a number spelled out). */
  maxWordsPerWord: 6,
  maxWordText: 120,
  maxKeywords: 400,
  /** Stretches of voice without words kept with one transcript. */
  maxUnheard: 500,
  /** Characters per line: the setting's range. */
  minChars: 8,
  maxChars: 80,
} as const;

export const DEFAULT_MAX_CHARS = 24;

// ------------------------------------------------------------------ tokens

/** One word of a caption as drawn: pieces of text with their marks (a word can mix them: "f~~oo~~"). */
export interface CaptionToken {
  pieces: { text: string; em: boolean; strike: boolean }[];
  /** Line it is on (0 first); explicit line breaks in the text. */
  line: number;
}

const STRIKE = /~~(?=\S)([^~\n]*?\S)~~/g;
// *highlight*: the opening star follows no letter, digit or star, and the closing star is followed by
// none, so a censored "f***" is never read as markup.
export const EM = /(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\p{L}\p{N}*])/gu;

function marked(line: string, re: RegExp): { text: string; on: boolean }[] {
  const out: { text: string; on: boolean }[] = [];
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), on: false });
    out.push({ text: m[1], on: true });
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push({ text: line.slice(last), on: false });
  return out;
}

/**
 * The words of a caption or title, in order, with their marks: *highlight* and ~~strikethrough~~
 * (a visible correction: "~~2025~~ 2035"). Words are split at spaces; a line break starts a line.
 */
export function captionTokens(text: string): CaptionToken[] {
  const tokens: CaptionToken[] = [];
  text.split('\n').forEach((line, li) => {
    let cur: CaptionToken | null = null;
    for (const s of marked(line, STRIKE)) {
      for (const e of marked(s.text, EM)) {
        // Split at spaces; a piece that does not start with a space continues the word before it.
        const parts = e.text.split(/(\s+)/);
        for (const p of parts) {
          if (!p) continue;
          if (/^\s+$/.test(p)) {
            cur = null;
            continue;
          }
          if (!cur) {
            cur = { pieces: [], line: li };
            tokens.push(cur);
          }
          cur.pieces.push({ text: p, em: e.on, strike: s.on });
        }
      }
    }
  });
  return tokens;
}

export const tokenText = (t: CaptionToken) => t.pieces.map((p) => p.text).join('');

/** Tokens back into caption text (marks written again; lines renumbered from the first token's line). */
export function tokensToText(tokens: readonly CaptionToken[]): string {
  const lines: string[] = [];
  const first = tokens[0]?.line ?? 0;
  for (const t of tokens) {
    const w = t.pieces.map((p) => (p.strike ? `~~${p.em ? `*${p.text}*` : p.text}~~` : p.em ? `*${p.text}*` : p.text)).join('');
    const l = t.line - first;
    lines[l] = lines[l] ? `${lines[l]} ${w}` : w;
  }
  return lines.filter((l) => l !== undefined).join('\n');
}

/** The plain text people read (marks dropped; struck words left out), for subtitle files. */
export function plainCaptionText(text: string, words?: readonly [number, number][], span?: { in: number; out: number }): string {
  const tokens = captionTokens(text);
  const keep = (i: number) => !words || !span || words.length !== tokens.length || (words[i][0] >= span.in && words[i][0] < span.out);
  const lines: string[] = [];
  tokens.forEach((t, i) => {
    if (!keep(i)) return;
    const shown = t.pieces.filter((p) => !p.strike).map((p) => p.text).join('');
    if (!shown) return;
    lines[t.line] = lines[t.line] ? `${lines[t.line]} ${shown}` : shown;
  });
  return lines.filter(Boolean).join('\n');
}

/**
 * Word times after the text was edited: words that stayed keep their times (matched in order,
 * ignoring case and punctuation); a changed run of words shares the time of the words it replaced;
 * a word added on its own takes the time of the word before it (so "~~said~~ correct" shows the
 * correction with the word it corrects).
 */
export function realignWords(oldText: string, oldWords: readonly [number, number][], newText: string, whole = true): [number, number][] {
  const a = captionTokens(oldText).map((t) => bare(tokenText(t)));
  const b = captionTokens(newText).map((t) => bare(tokenText(t)));
  if (b.length === 0) return [];
  if (a.length !== oldWords.length || a.length === 0) {
    // No usable times: spread the old span (or nothing) evenly.
    if (!oldWords.length) return [];
    return spread(oldWords[0][0], oldWords[oldWords.length - 1][1], b.length, whole);
  }
  // Longest common subsequence (word lists are short: at most a few hundred words).
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1;
    else j += 1;
  }
  const out: ([number, number] | null)[] = new Array(m).fill(null);
  for (const [i, j] of pairs) out[j] = [oldWords[i][0], oldWords[i][1]];
  // The gaps between matches: a replaced run spreads over the time of the words it replaced.
  const anchors: [number, number][] = [[-1, -1], ...pairs, [n, m]];
  for (let k = 0; k + 1 < anchors.length; k += 1) {
    const [i0, j0] = anchors[k];
    const [i1, j1] = anchors[k + 1];
    if (j1 - j0 <= 1) continue;
    if (i1 - i0 > 1) {
      const t = spread(oldWords[i0 + 1][0], oldWords[i1 - 1][1], j1 - j0 - 1, whole);
      for (let j = j0 + 1; j < j1; j += 1) out[j] = t[j - j0 - 1];
    }
  }
  // Words still without a time (added on their own) share the time of the word before (or after).
  for (let j = 0; j < m; j += 1) if (!out[j] && j > 0 && out[j - 1]) out[j] = [...out[j - 1]!];
  for (let j = m - 1; j >= 0; j -= 1) if (!out[j] && j + 1 < m && out[j + 1]) out[j] = [...out[j + 1]!];
  return out.map((t) => t ?? [oldWords[0][0], oldWords[0][1]]);
}

function spread(a: number, b: number, count: number, whole: boolean): [number, number][] {
  if (!whole) {
    const d = (b - a) / count;
    return Array.from({ length: count }, (_, i) => [a + d * i, a + d * (i + 1)]);
  }
  const span = Math.max(count, b - a);
  return Array.from({ length: count }, (_, i) => {
    const s = a + Math.floor((span * i) / count);
    const e = a + Math.floor((span * (i + 1)) / count);
    return [s, Math.max(s + 1, e)];
  });
}

// ------------------------------------------------------------------ rules

/** A word on its way to a caption: its text after the rules, its times (seconds), and where speech stopped after it. */
export interface CapWord {
  text: string;
  start: number;
  end: number;
  stop?: 'sentence' | 'clause';
}

function stopOf(text: string): CapWord['stop'] {
  if (/[.!?…。？！]["')\]”’»]*$/.test(text)) return 'sentence';
  if (/[,;:—–]["')\]”’»]*$/.test(text)) return 'clause';
  return undefined;
}

/** Split one word's time evenly between the words it became ("25" -> "twenty-five"; "100" -> "one hundred"). */
function splitWord(w: CapWord, texts: string[]): CapWord[] {
  if (texts.length <= 1) return [{ ...w, text: texts[0] ?? w.text }];
  const d = (w.end - w.start) / texts.length;
  return texts.map((text, i) => ({ text, start: w.start + d * i, end: w.start + d * (i + 1), ...(i === texts.length - 1 && w.stop ? { stop: w.stop } : {}) }));
}

/**
 * The plain rules, in this order: remove filler words, spell out numbers, remove punctuation,
 * censor profanity. Where speech stopped (a full stop, a comma) is kept for the line builder even
 * when the punctuation is removed.
 */
export function applyPlainRules(words: readonly TranscriptWord[], rules: CaptionRules, language: string): CapWord[] {
  const lang: RuleLang = ruleLang(language);
  let out: CapWord[] = words.map((w) => ({ text: w.text.trim(), start: w.start, end: w.end, ...(stopOf(w.text) ? { stop: stopOf(w.text) } : {}) })).filter((w) => w.text);
  if (rules.fillers) {
    const next: CapWord[] = [];
    let capNext = false;
    for (const w of out) {
      if (isFiller(w.text, lang)) {
        // "Um, we went" -> "We went": the word after a filler that started a sentence takes its capital.
        const sentenceStart = next.length === 0 || next[next.length - 1].stop === 'sentence';
        if (sentenceStart && /^[^\p{L}]*\p{Lu}/u.test(w.text)) capNext = true;
        const prev = next[next.length - 1];
        const after = /[^\p{L}\p{N}]*$/u.exec(w.text)?.[0] ?? '';
        if (prev && !sentenceStart) {
          // A sentence end the filler carried moves to the word before ("so, um." -> "so."). After a word
          // a caption would not end on ("that, uh, makes", "and, um, the", "which is, uh, kind") both commas
          // go with the filler: "that makes". After any other word one comma stays: "Hi everyone, um,
          // welcome" -> "Hi everyone, welcome" (not "Hi everyone welcome").
          let t = prev.text;
          if (/[.!?…]/.test(after)) t = t.replace(/[,;:]+$/, '') + after.replace(/[^.!?…"'”’»)]/g, '');
          else if (FUNCTION_WORDS.has(bare(t))) t = t.replace(/,+$/, '');
          else if (/,/.test(after) && !stopOf(t)) t += ',';
          // The word before lasts over the filler: the time the filler was spoken is not a pause.
          next[next.length - 1] = { ...prev, text: t, end: Math.max(prev.end, w.end), ...(stopOf(t) ? { stop: stopOf(t) } : {}) };
          if (!stopOf(t)) delete next[next.length - 1].stop;
        }
        continue;
      }
      next.push(capNext ? { ...w, text: w.text.replace(/^([^\p{L}]*)(\p{Ll})/u, (_m, p: string, ch: string) => p + ch.toUpperCase()) } : w);
      capNext = false;
    }
    out = next;
  }
  if (rules.numbers) out = out.flatMap((w) => {
    const s = spellNumber(w.text, lang);
    return s ? splitWord(w, s.split(' ')) : [w];
  });
  if (rules.punctuation) out = out.map((w) => ({ ...w, text: stripPunctuation(w.text) })).filter((w) => w.text);
  if (rules.censor) out = out.map((w) => (isProfane(w.text, lang) ? { ...w, text: censorWord(w.text) } : w));
  return out;
}

/** Words edited by Claude (each id kept; a text with spaces is several words sharing that word's time; empty drops it). */
export function applyWordEdits(words: readonly TranscriptWord[], edits: ReadonlyMap<number, string>): TranscriptWord[] {
  const out: TranscriptWord[] = [];
  words.forEach((w, i) => {
    const text = edits.has(i) ? edits.get(i)!.trim() : w.text;
    if (!text) return;
    const parts = text.split(/\s+/).filter(Boolean).slice(0, CAPTION_LIMITS.maxWordsPerWord);
    const d = (w.end - w.start) / parts.length;
    parts.forEach((p, k) => out.push({ text: p, start: w.start + d * k, end: k === parts.length - 1 ? w.end : w.start + d * (k + 1) }));
  });
  return out;
}

// ------------------------------------------------------------------ the line builder

export interface CaptionGroup {
  words: CapWord[];
  /** The line each word is on (0 or 1). */
  lines: number[];
  /** When the caption shows, in seconds of the media file. */
  from: number;
  to: number;
}

const chars = (ws: readonly CapWord[]) => ws.reduce((n, w, i) => n + w.text.length + (i ? 1 : 0), 0);

/** Where a caption of these words breaks into lines (null: it does not fit in maxLines lines of maxChars). */
/**
 * Short words a line or a caption should not end on (articles, prepositions, conjunctions), in the
 * rule languages: "built this thing in" / "about 3 weeks" reads better as "built this thing" / "in
 * about 3 weeks".
 */
const FUNCTION_WORDS = new Set(
  (
    'a an the and or but nor so of to in on at for with from by as into onto over under about than that if ' +
    'which who whose is are was were am ' +
    'el la los las un una unos unas y o pero de del al en con por para que ' +
    'le les une des et ou mais du au aux dans sur pour par avec ' +
    'der die das den dem des ein eine einen einem einer und oder aber zu im an auf mit von für dass ' +
    'os as um uma e mas do da dos das no na nos nas com'
  ).split(' '),
);
const endsWeak = (w: CapWord | undefined) => Boolean(w && !w.stop && FUNCTION_WORDS.has(bare(w.text)));

export function splitLines(ws: readonly CapWord[], maxChars: number, maxLines: number): number[] | null {
  if (ws.length === 0) return [];
  if (chars(ws) <= maxChars || ws.length === 1) return ws.map(() => 0);
  if (maxLines < 2) return null;
  let best: { k: number; cost: number } | null = null;
  for (let k = 1; k < ws.length; k += 1) {
    const a = chars(ws.slice(0, k));
    const b = chars(ws.slice(k));
    if (a > maxChars || b > maxChars) continue;
    const prev = ws[k - 1];
    const pause = ws[k].start - prev.end;
    // Balanced lines; a break after punctuation or at a pause reads better; never after "the", "of"...
    const cost = Math.max(a, b) + Math.abs(a - b) * 0.3 - (prev.stop ? 6 : 0) - (pause >= 0.25 ? 4 : 0) + (endsWeak(prev) ? 10 : 0) + (ws.length - k === 1 && b < 8 ? 6 : 0);
    if (!best || cost < best.cost) best = { k, cost };
  }
  if (!best) return null;
  return ws.map((_, i) => (i < best!.k ? 0 : 1));
}

export interface LineOptions {
  maxChars: number;
  maxLines?: 1 | 2;
}

/** Most words in one caption. */
const MAX_CAPTION_WORDS = 24;
/** A pause this long always ends a caption (seconds). */
const HARD_PAUSE = 1.5;
/** A pause this long is a strong place to end a caption, weighed with the other breaks. */
const LONG_PAUSE = 0.7;
/** How far over `maxChars` a line may run to keep a short word from standing alone. */
const OVER_LIMIT = 1.2;

/** The line length asked for, inside its limits (anything that is not a number: the default). */
const lineChars = (v: number) => Math.max(CAPTION_LIMITS.minChars, Math.min(CAPTION_LIMITS.maxChars, Number.isFinite(v) ? Math.round(v) : DEFAULT_MAX_CHARS));

/**
 * Sentences: cut at a sentence end and at a very long pause. A shorter pause (0.7 s and more) is a
 * strong place to break, chosen with the other breaks (as a forced cut it
 * left "Hi everyone" and "Which is" alone and ended a caption on "that").
 */
function sentencesOf(words: readonly CapWord[]): CapWord[][] {
  const sentences: CapWord[][] = [];
  let cur: CapWord[] = [];
  for (const w of words) {
    const last = cur[cur.length - 1];
    if (last && (last.stop === 'sentence' || w.start - last.end >= HARD_PAUSE)) {
      sentences.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) sentences.push(cur);
  return sentences;
}

/** One sentence's words into captions (the breaks chosen together; see groupCaptions). */
function groupSentence(sw: readonly CapWord[], maxChars: number, maxLines: number): CapWord[][] {
  const capacity = maxChars * maxLines;
  /** A line may run this long to save a word from standing alone (20% over the setting). */
  const loose = Math.floor(maxChars * OVER_LIMIT);
  /** A long word may stand alone: 8 letters or half a line, whichever is more (punctuation aside). */
  const long = (w: CapWord) => bare(w.text).length >= Math.max(8, Math.ceil(maxChars / 2));
  const n = sw.length;
  // best[j]: the cheapest way to caption words [0, j); from[j]: where its last caption starts.
  const best = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(-1);
  best[0] = 0;
  for (let j = 1; j <= n; j += 1) {
    for (let i = j - 1; i >= 0 && j - i <= MAX_CAPTION_WORDS; i -= 1) {
      if (best[i] === Infinity) continue;
      const seg = sw.slice(i, j);
      if (!splitLines(seg, maxChars, maxLines)) break; // longer ones fit even less
      const filled = chars(seg);
      const last = seg[seg.length - 1];
      const gapAfter = j < n ? sw[j].start - last.end : Infinity;
      let cost = 10 + ((capacity - filled) / capacity) * 6;
      if (j < n) {
        if (endsWeak(last)) cost += 40;
        if (last.stop === 'clause') cost -= 8;
        if (gapAfter >= LONG_PAUSE) cost -= 12;
        else if (gapAfter >= 0.35) cost -= 8;
      }
      if (n > seg.length) {
        // One word alone: fine for a long word, tolerable at the end of the sentence, else avoided.
        if (seg.length === 1) cost += long(seg[0]) ? 5 : j === n ? 35 : 60;
        // A stranded pair or a short tail ("say?", "of 6 hours."), when the sentence has more.
        else if (filled <= capacity * 0.25 || (seg.length === 2 && filled <= capacity * 0.4)) cost += 35;
      }
      // A pause inside a caption reads badly: break there instead (unless that strands words).
      for (let k = 1; k < seg.length; k += 1) {
        const gap = seg[k].start - seg[k - 1].end;
        if (gap >= LONG_PAUSE) cost += 22;
        else if (gap >= 0.5) cost += 15;
      }
      if (best[i] + cost < best[j]) {
        best[j] = best[i] + cost;
        from[j] = i;
      }
    }
  }
  const cuts: number[] = [];
  for (let j = n; j > 0; j = from[j]) {
    if (from[j] < 0) {
      // Nothing fits (one word longer than a line): one word per caption.
      cuts.length = 0;
      for (let k = n - 1; k >= 0; k -= 1) cuts.push(k);
      break;
    }
    cuts.push(from[j]);
  }
  cuts.reverse();
  const own = cuts.map((c, k) => sw.slice(c, cuts[k + 1] ?? n));
  // A short word still alone joins a neighbour of its sentence when the two fit in lines up to 20%
  // over the setting ("it's pretty" + "good." at 16 characters): the nearer one in time and sense.
  for (let k = 0; k < own.length && own.length > 1; k += 1) {
    if (own[k].length !== 1 || long(own[k][0])) continue;
    let pick: { at: number; merged: CapWord[]; cost: number } | null = null;
    for (const at of [k - 1, k]) {
      if (at < 0 || at + 1 >= own.length) continue;
      const merged = [...own[at], ...own[at + 1]];
      if (merged.length > MAX_CAPTION_WORDS || !splitLines(merged, loose, maxLines)) continue;
      const before = own[at][own[at].length - 1];
      const gap = own[at + 1][0].start - before.end;
      const cost = chars(merged) + (gap >= 0.5 ? 12 : 0) + (before.stop ? 6 : 0) + (at + 2 < own.length && endsWeak(merged[merged.length - 1]) ? 20 : 0);
      if (!pick || cost < pick.cost) pick = { at, merged, cost };
    }
    if (!pick) continue;
    own.splice(pick.at, 2, pick.merged);
    k = Math.max(-1, pick.at - 1);
  }
  return own;
}

/** The line each word of a caption is on. */
const linesOf = (ws: readonly CapWord[], maxChars: number, maxLines: number) => splitLines(ws, maxChars, maxLines) ?? splitLines(ws, Math.floor(maxChars * OVER_LIMIT), maxLines) ?? ws.map(() => 0);

/**
 * Words into captions of at most two lines and `maxChars` characters per line (chosen
 * with look-ahead). A caption always ends at a sentence end or a pause of 1.5 s; within a sentence
 * the breaks are chosen together (the fewest, fullest captions): a break after punctuation or at a
 * pause (most of all one of 0.7 s) is preferred, a caption never ends on an article, preposition or
 * conjunction when another break fits, and no caption is a stranded word or two ("say?" alone after
 * "...every single word I"), also next to a pause. One word alone is for long words and sentence
 * ends; any other joins a neighbour, in lines up to 20% over `maxChars` when that is what it takes.
 * Each caption shows from its first word until shortly after its last (0.3 s), never into the next
 * one; a gap under 0.4 s is bridged.
 */
export function groupCaptions(words: readonly CapWord[], o: LineOptions): CaptionGroup[] {
  const maxChars = lineChars(o.maxChars);
  const maxLines = o.maxLines ?? 2;
  const groups = sentencesOf(words).flatMap((sw) => groupSentence(sw, maxChars, maxLines));
  return groups.map((ws, i) => {
    const next = groups[i + 1]?.[0]?.start ?? Infinity;
    const start = ws[0].start;
    let to = Math.max(ws[ws.length - 1].end, start + 0.05) + 0.3;
    if (next - to < 0.4) to = next;
    to = Math.min(to, next);
    return { words: ws, lines: linesOf(ws, maxChars, maxLines), from: start, to: Math.max(to, start + 0.05) };
  });
}

export function groupText(g: CaptionGroup): string {
  const lines: string[] = [];
  g.words.forEach((w, i) => {
    const l = g.lines[i] ?? 0;
    lines[l] = lines[l] ? `${lines[l]} ${w.text}` : w.text;
  });
  return lines.filter((l) => l !== undefined).join('\n');
}

// ------------------------------------------------------------------ one size for a set

/**
 * How much of its style's size a caption keeps when it is drawn in a W x H project: 1 when every
 * line of it fits the width text may take (TEXT_MAX_WIDTH of the frame), less when its widest line
 * does not (the drawing then makes that caption smaller, and it alone). Measured without a canvas
 * (core/textWidth.ts, erring wide).
 */
export function captionFit(text: string, style: TextStyle, W: number, H: number): number {
  const k = WEIGHT_FACTOR[style.weight] ?? 1;
  const px = Math.round(style.size * H);
  let widest = 0;
  for (const line of text.split('\n')) {
    const tokens = captionTokens(line);
    const em = tokens.reduce((n, t) => n + textEm(tokenText(t)) * k, 0) + Math.max(0, tokens.length - 1) * charEm(' ') * k;
    widest = Math.max(widest, em);
  }
  const maxW = W * TEXT_MAX_WIDTH;
  // A frame or a size that is no number (never a real project) fits as it is: nothing is made smaller for it.
  if (!(maxW > 0) || !(px > 0) || !Number.isFinite(maxW) || !Number.isFinite(px)) return 1;
  return widest * px <= maxW ? 1 : maxW / (widest * px);
}

/** A set is never made smaller than this share of its style's size for one wide word. */
export const SET_SIZE_FLOOR = 0.7;

/**
 * The captions of one set all have one size. `maxChars` is what was asked for; in a narrow project
 * (9:16) fewer characters fit a line at the style's size, and a caption with a longer line would be
 * drawn smaller than the others. So the lines get shorter (fewer words in a caption, another line
 * break) until every caption fits at the style's size: the longest line length, from `maxChars`
 * down, at which no caption that other breaks could help is too wide.
 *
 * A single word wider than the frame cannot be broken: then `size` is the smaller size the whole
 * set takes, but never under SET_SIZE_FLOOR (70%) of the style's: a word still too wide then (a
 * web address, a word of 120 letters) is drawn smaller alone, as any text clip is, and the others
 * keep a size one can read.
 *
 * Sentences are grouped apart from each other, so each line length is tried on the sentence that
 * stood in the way last, and on all of them only when that one fits (a regroup of everything for
 * each length took seconds on an hour of speech). The result is the same.
 */
export function groupToFit(words: readonly CapWord[], o: LineOptions, style: TextStyle, W: number, H: number): { groups: CaptionGroup[]; maxChars: number; size: number } {
  let maxChars = lineChars(o.maxChars);
  const maxLines = o.maxLines ?? 2;
  const textOf = (ws: readonly CapWord[], m: number) => groupText({ words: ws as CapWord[], lines: linesOf(ws, m, maxLines), from: 0, to: 0 });
  // A caption whose every word fits on a line of its own can be made to fit by breaking it differently.
  const alone = new Map<string, boolean>();
  const fitsAlone = (w: CapWord) => {
    let v = alone.get(w.text);
    if (v === undefined) alone.set(w.text, (v = captionFit(w.text, style, W, H) >= 1));
    return v;
  };
  const sentences = sentencesOf(words);
  const helped = (at: number, m: number) => groupSentence(sentences[at], m, maxLines).some((ws) => ws.length > 1 && captionFit(textOf(ws, m), style, W, H) < 1 && ws.every(fitsAlone));
  let inTheWay = -1;
  while (maxChars > CAPTION_LIMITS.minChars) {
    if (inTheWay < 0 || !helped(inTheWay, maxChars)) {
      const was = inTheWay;
      inTheWay = -1;
      for (let at = 0; at < sentences.length; at += 1) {
        if (at !== was && helped(at, maxChars)) {
          inTheWay = at;
          break;
        }
      }
      if (inTheWay < 0) break;
    }
    maxChars -= 1;
  }
  const groups = groupCaptions(words, { ...o, maxChars });
  const least = groups.reduce((n, g) => Math.min(n, captionFit(groupText(g), style, W, H)), 1);
  const size = least >= 1 ? style.size : Math.min(style.size, Math.max(0.02, Math.floor(style.size * Math.max(SET_SIZE_FLOOR, least) * 1000) / 1000));
  return { groups, maxChars, size };
}

// ------------------------------------------------------------------ sticking to the footage

/** Where a linked caption goes on the timeline now, from its link and the clip it was spoken in; null when all its footage is trimmed away. */
export function placeCaption(link: CaptionLink, lead: Pick<Clip, 'start' | 'in' | 'out' | 'length' | 'speed' | 'hold' | 'reverse' | 'curve'>): { start: number; in: number; out: number; words: [number, number][] } | null {
  const speed = clipSpeed(lead);
  if (!(speed > 0)) return null;
  // The one time map (a speed curve too: core/speedCurve.ts).
  const F = (x: number) => Math.round(timelinePos(lead, x) + 1e-9) + (link.shift ?? 0);
  const va = Math.max(link.from, lead.in);
  const vb = Math.min(link.to, lead.out);
  if (vb <= va) return null;
  const start = F(va);
  const end = Math.max(start + 1, F(vb));
  const origin = F(link.from);
  const words = link.words.map(([a, b]): [number, number] => {
    const s = F(a) - origin;
    return [s, Math.max(s + 1, F(b) - origin)];
  });
  return { start, in: start - origin, out: end - origin, words };
}

/** The words of a caption that show (their footage is not trimmed away), by index. */
export function shownWords(clip: Pick<Clip, 'in' | 'out' | 'words'>): boolean[] {
  return (clip.words ?? []).map(([a]) => a >= clip.in && a < clip.out);
}

/**
 * A caption's word times as they show. A linked caption keeps its footage times: words trimmed away
 * with their footage are hidden (shownWords). A caption on its own (trimmed by hand, or its footage
 * deleted) shows every word of its text: a word whose time is outside the caption shows from the
 * caption's first frame, or on its last one. The stored times never change with a trim, so a
 * caption dragged shorter and then longer again has every word back on its own frame.
 */
export function wordTimes(clip: Pick<Clip, 'in' | 'out' | 'words'> & { caption?: unknown }): [number, number][] | undefined {
  const words = clip.words;
  if (!words?.length || clip.caption) return words;
  const last = Math.max(clip.in, clip.out - 1);
  if (words.every(([a]) => a >= clip.in && a <= last)) return words;
  return words.map(([a, b]): [number, number] => {
    const at = Math.min(last, Math.max(clip.in, a));
    return [at, Math.max(at + 1, b)];
  });
}

// ------------------------------------------------------------------ the spoken word at a frame

/** How many frames a word takes to pop in (about 0.12 s). */
export function popFrames(fps: number): number {
  return Math.max(2, Math.round(0.12 * fps));
}

/** A popping word's size, from 70% through a small overshoot (108%) to 100%; k frames after it was spoken. */
export function popScale(k: number, frames: number): number {
  if (k >= frames) return 1;
  const u = (k + 1) / frames;
  // easeOutBack: overshoots a little, then settles.
  const c = 1.9;
  const e = 1 + (c + 1) * Math.pow(u - 1, 3) + c * Math.pow(u - 1, 2);
  return 0.7 + 0.3 * e;
}

export interface WordState {
  /** The word being spoken (the last one started), or -1 before the first. */
  active: number;
  /** For each word: has it been spoken (started) by this frame. */
  spoken: boolean[];
  /** Words still popping in: index -> frames since it started. */
  pops: [number, number][];
}

/** Does this style animate words? (a highlight, dimmed or hidden words still to come, pop-in, or one line or word at a time) */
export function animatesWords(style: TextStyle | undefined): boolean {
  return Boolean(style && (style.activeColor || style.activeBox || style.upcoming !== undefined || style.pop || (style.wordMode && style.wordMode !== 'all')));
}

/**
 * Which words are spoken at timeline `frame` (an integer), from the caption's own word times. Null
 * when the caption has no word times that match its text. The preview and the export both use this.
 */
export function wordStateAt(clip: Pick<Clip, 'start' | 'in' | 'out' | 'words' | 'text'> & { caption?: unknown }, frame: number, fps: number, pop: boolean): WordState | null {
  const words = wordTimes(clip);
  if (!words?.length || captionTokens(clip.text ?? '').length !== words.length) return null;
  const x = clip.in + (Math.floor(frame) - clip.start);
  const shown = shownWords({ in: clip.in, out: clip.out, words });
  const spoken = words.map(([a], i) => shown[i] && a <= x);
  let active = -1;
  for (let i = 0; i < words.length; i += 1) if (spoken[i] && (active < 0 || words[i][0] >= words[active][0])) active = i;
  const pops: [number, number][] = [];
  if (pop) {
    const n = popFrames(fps);
    words.forEach(([a], i) => {
      if (spoken[i] && x - a < n) pops.push([i, x - a]);
    });
  }
  return { active, spoken, pops };
}

/** A short key for a word state (frames with the same key draw the same picture). */
export function wordStateKey(s: WordState | null): string {
  if (!s) return '';
  return `${s.active}|${s.spoken.map((v) => (v ? 1 : 0)).join('')}|${s.pops.map(([i, k]) => `${i}:${k}`).join(',')}`;
}

// ------------------------------------------------------------------ making the captions

export interface AutoCaptionRequest {
  /** The clip whose audio is captioned (video or audio). */
  leadId: string;
  /** The words to use (seconds in the media file), after the Claude rules when any ran. */
  words: readonly TranscriptWord[];
  language: string;
  rules: CaptionRules;
  maxChars: number;
  maxLines?: 1 | 2;
  style?: TextStyle | null;
  /** Timeline frames: only words spoken here are captioned. */
  range?: { start: number; end: number } | null;
  /** New ids (commands carry the ids they create). */
  newId(kind: 'clip' | 'track'): string;
  /** The name a new Captions track gets. */
  trackName: string;
  /** Spelled exactly as given wherever they are heard. */
  keywords?: readonly string[];
}

export interface AutoCaptionPlan {
  /** Captions to delete (an earlier run on the same footage and time), then maybe a new track, then the new captions. */
  remove: string[];
  track: { id: string; name: string } | null;
  trackId: string;
  clips: Omit<Clip, 'editedBy'>[];
}

export class AutoCaptionError extends Error {}

/** Why this clip can't get auto captions (null when it can). */
export function captionSourceProblem(doc: Pick<Doc, 'media' | 'tracks'>, clip: Clip): string | null {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
  const track = doc.tracks.find((t) => t.id === clip.trackId);
  if (!media || track?.kind === 'captions' || track?.kind === 'text') return 'Captions and text have no audio to caption. Pick a video or audio clip.';
  if (media.kind === 'image' || !media.probe.hasAudio) return `"${media.name}" has no audio to caption. Pick a clip with speech.`;
  if (clip.hold) return 'A freeze frame has no audio. Pick the clip it came from.';
  if (clip.reverse) return 'A reversed clip plays without audio. Play it forwards first.';
  return null;
}

/** Clips with speech to caption on a track (or the clip itself), in time order. */
export function speechClips(doc: Doc, source: { trackId?: string; clipId?: string }): Clip[] {
  const list = source.clipId ? doc.clips.filter((c) => c.id === source.clipId) : doc.clips.filter((c) => c.trackId === source.trackId);
  return list.filter((c) => !captionSourceProblem(doc, c)).sort((a, b) => a.start - b.start);
}

/**
 * The tracks auto captions can listen to: video and audio tracks with at least one clip with speech
 * (top first, as the timeline shows them).
 */
export function speechTracks(doc: Doc): string[] {
  return doc.tracks.filter((t) => (t.kind === 'video' || t.kind === 'audio') && speechClips(doc, { trackId: t.id }).length > 0).map((t) => t.id);
}

/** The part of a clip's media file to transcribe (seconds), for the whole clip or the part of it under `range`. Null when the range misses it. */
export function captionWindow(doc: Pick<Doc, 'settings'>, lead: Clip, range?: { start: number; end: number } | null): { from: number; to: number } | null {
  const fps = doc.settings.fps;
  const speed = clipSpeed(lead);
  let w0 = lead.start;
  let w1 = clipEnd(lead);
  if (range) {
    w0 = Math.max(w0, range.start);
    w1 = Math.min(w1, range.end);
  }
  if (w1 <= w0 || !(speed > 0)) return null;
  const src = (t: number) => framesToSeconds(sourcePos(lead, t), fps);
  return { from: Math.max(0, src(w0)), to: src(w1) };
}

/** The transcript's words spoken in this part of the file (all of them without a part). */
export function wordsInWindow(t: Pick<Transcript, 'words'>, w: { from: number; to: number } | null): TranscriptWord[] {
  const all = transcriptWords(t);
  return w ? all.filter((x) => x.start >= w.from - 0.05 && x.start < w.to) : all;
}

/**
 * Keywords spelled exactly as given (whisper's prompt alone can make a name
 * worse, "Cutroom" heard as "CuTroom"): a word that matches a keyword ignoring case and punctuation
 * takes the keyword's spelling; the punctuation around it stays.
 */
export function respellKeywords(words: readonly TranscriptWord[], keywords: readonly string[]): TranscriptWord[] {
  const map = new Map<string, string>();
  for (const k of keywords) {
    const kw = k.trim();
    if (kw && !/\s/.test(kw)) map.set(bare(kw), kw);
  }
  if (!map.size) return [...words];
  return words.map((w) => {
    const m = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u.exec(w.text);
    const k = m ? map.get(bare(m[2])) : undefined;
    return k && m ? { ...w, text: `${m[1]}${k}${m[3]}` } : w;
  });
}

/** Most words one pass of the Claude rules takes (a longer talk: mark a range). */
export const MAX_AI_WORDS = 5000;

/** A transcript that already covers this part of the file with these settings (null: run speech-to-text). */
export function usableTranscript(doc: Pick<Doc, 'transcripts'>, mediaId: string, w: { from: number; to: number }, s: { model: string; language: string; keywords: string }): Transcript | null {
  const t = doc.transcripts?.find((x) => x.mediaId === mediaId);
  if (!t || t.model !== s.model || (t.keywords ?? '') !== s.keywords) return null;
  if (s.language !== 'auto' && t.language !== s.language) return null;
  return uncovered(t.covered, w.from, w.to).length === 0 ? t : null;
}

/**
 * The captions for one clip's speech (a pure plan; the caller turns it into commands). Captions an
 * earlier run made from the same clip over the same time are replaced. They go on the Captions track
 * those were on, else the first Captions track that is free there, else a new one at the top.
 */
export function planAutoCaptions(doc: Doc, req: AutoCaptionRequest): AutoCaptionPlan {
  const lead = doc.clips.find((c) => c.id === req.leadId);
  if (!lead) throw new AutoCaptionError('That clip no longer exists (it may have been deleted).');
  const problem = captionSourceProblem(doc, lead);
  if (problem) throw new AutoCaptionError(problem);
  const fps = doc.settings.fps;
  const F = (x: number) => timelinePos(lead, x);
  // The time to caption: the range on this clip, or the whole clip.
  let w0 = lead.start;
  let w1 = clipEnd(lead);
  if (req.range) {
    w0 = Math.max(w0, req.range.start);
    w1 = Math.min(w1, req.range.end);
    if (w1 <= w0) throw new AutoCaptionError("The range isn't on this clip. Mark a range over its speech, or clear the range.");
  }
  // Captions an earlier run made from this clip over this time are replaced (the time grows to cover them).
  const old = doc.clips.filter((c) => c.caption?.clip === lead.id && c.start < w1 && clipEnd(c) > w0);
  for (const c of old) {
    w0 = Math.min(w0, c.start);
    w1 = Math.max(w1, clipEnd(c));
  }
  const toSrc = (s: number) => secondsToFrames(s, fps);
  const inWindow = respellKeywords(req.words, req.keywords ?? []).filter((w) => {
    const a = toSrc(w.start);
    if (a < lead.in || a >= lead.out) return false;
    const t = F(a);
    return t >= w0 - 1e-9 && t < w1;
  });
  const words = applyPlainRules(inWindow, req.rules, req.language);
  // Where the captions go: where the person put the ones they replace, or (a 9:16 project made for
  // a platform) inside its safe area (core/safeZones.ts), or the usual place.
  const place = old.find((c) => c.transform)?.transform ?? safeTextTransform(doc.settings, 'captions');
  // One size for the whole set: lines as long as fit at the style's size, never one caption drawn smaller.
  const look = effectiveTextStyle(req.style ?? undefined, 'captions').style;
  const fitted = groupToFit(words, { maxChars: req.maxChars, maxLines: req.maxLines ?? 2 }, look, doc.settings.width, doc.settings.height);
  const groups = fitted.groups;
  const style: TextStyle | null | undefined = fitted.size < look.size ? { ...look, size: fitted.size } : req.style;
  // The last caption ends by the end of the time asked for.
  const endSec = sourcePos(lead, w1) / secondsToFrames(1, fps);
  const clips: Omit<Clip, 'editedBy'>[] = [];
  const spans: [number, number][] = [];
  const oldIds = new Set(old.map((c) => c.id));
  for (const g of groups) {
    const text = groupText(g);
    if (!text.trim()) continue;
    const to = Math.min(g.to, endSec);
    const link: CaptionLink = {
      clip: lead.id,
      from: round6(toSrc(g.from)),
      to: round6(Math.max(toSrc(to), toSrc(g.from) + 1)),
      words: g.words.map((w) => [round6(toSrc(w.start)), round6(Math.max(toSrc(w.end), toSrc(w.start) + 0.5))]),
    };
    const placed = placeCaption(link, lead);
    if (!placed) continue;
    // Captions never overlap each other: one that would start before the last ends starts after it.
    const prevEnd = spans.length ? spans[spans.length - 1][1] : -Infinity;
    if (placed.start < prevEnd) continue;
    spans.push([placed.start, placed.start + (placed.out - placed.in)]);
    clips.push({
      id: req.newId('clip'),
      trackId: '',
      mediaId: null,
      text,
      start: placed.start,
      in: placed.in,
      out: placed.out,
      words: placed.words,
      caption: link,
      ...(style ? { style } : {}),
      ...(place ? { transform: { ...place } } : {}),
    });
  }
  if (!clips.length) throw new AutoCaptionError(req.range ? 'No speech was found in the range.' : 'No speech was found in this clip.');
  const free = (trackId: string) =>
    !doc.clips.some((c) => c.trackId === trackId && !oldIds.has(c.id) && spans.some(([a, b]) => a < clipEnd(c) && c.start < b));
  const oldTracks = [...new Set(old.map((c) => c.trackId))];
  let trackId = oldTracks.length === 1 && free(oldTracks[0]) ? oldTracks[0] : doc.tracks.find((t) => t.kind === 'captions' && free(t.id))?.id;
  let track: AutoCaptionPlan['track'] = null;
  if (!trackId) {
    track = { id: req.newId('track'), name: req.trackName };
    trackId = track.id;
  }
  for (const c of clips) c.trackId = trackId;
  return { remove: old.map((c) => c.id), track, trackId, clips };
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Merge a span into sorted, merged spans. */
export function addCovered(covered: readonly [number, number][], span: [number, number]): [number, number][] {
  const all = [...covered, span].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of all) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 0.05) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of [a, b) a transcript does not cover yet (seconds). */
export function uncovered(covered: readonly [number, number][], a: number, b: number): [number, number][] {
  const out: [number, number][] = [];
  let at = a;
  for (const [c0, c1] of covered) {
    if (c1 <= at) continue;
    if (c0 >= b) break;
    if (c0 > at + 0.05) out.push([at, Math.min(c0, b)]);
    at = Math.max(at, c1);
    if (at >= b) break;
  }
  if (at < b - 0.05) out.push([at, b]);
  return out;
}

/** A transcript with new words for a part of the file: words already there for that part are replaced. */
export function mergeTranscript(old: Transcript | undefined, next: Omit<Transcript, 'covered' | 'words'> & { words: readonly TranscriptWord[]; span: [number, number] }): Transcript {
  const [a, b] = next.span;
  const keepOld = old && old.model === next.model && old.language === next.language && (old.keywords ?? '') === (next.keywords ?? '');
  const kept = keepOld ? transcriptWords(old!).filter((w) => w.start < a || w.start >= b) : [];
  const words = [...kept, ...next.words.filter((w) => w.start >= a - 0.05 && w.start < b + 0.05)].sort((x, y) => x.start - y.start);
  // The voice without words of that part is replaced with it, like the words: an old stretch that
  // reaches into the part keeps only what lies outside it (a tenth of a second and more), a new one
  // only what lies inside.
  const outside = (keepOld ? cleanStretches(old!.unheard) : []).flatMap(([x, y]): [number, number][] => [[x, Math.min(y, a)], [Math.max(x, b), y]]);
  const inside = cleanStretches(next.unheard).map(([x, y]): [number, number] => [Math.max(x, a), Math.min(y, b)]);
  const unheard = [...outside.filter(([x, y]) => y - x >= 0.1), ...inside.filter(([x, y]) => y > x)]
    .map(([x, y]): [number, number] => [ms(x), ms(y)])
    .sort((x, y) => x[0] - y[0])
    .slice(0, CAPTION_LIMITS.maxUnheard);
  const { span: _s, words: _w, unheard: _u, ...rest } = next;
  return { ...rest, covered: addCovered(keepOld ? old!.covered : [], [a, b]), words: packWords(words), ...(unheard.length ? { unheard } : {}) };
}
