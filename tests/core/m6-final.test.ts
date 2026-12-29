import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CAPTION_PRESETS, Editor, applyPlainRules, captionTokens, groupCaptions, groupText, nextTrackName, planAutoCaptions, spellNumber, stripPunctuation, wordStateAt, wordTimes, type Author, type Clip, type CaptionGroup, type CaptionRules, type CommandBody, type TranscriptWord } from '../../src/core';
import { AgentSttJobs } from '../../src/main/stt/agentJobs';
import { EASE_MAX, EasedProgress, defaultSpeed, expectedSec, learnSpeed, readSpeed, writeSpeed } from '../../src/main/stt/progress';
import { parseWhisperJson, tokenSeconds } from '../../src/main/stt/run';
import { setupWords } from '../../src/main/stt/service';
import { SttSetupError, buildToolsError, ensureBinary } from '../../src/main/stt/setup';
import { removeAll } from '../e2e/cleanup';

/**
 * Caption fixes: the fillers rule and pauses in the line builder,
 * the comma a filler leaves, one-word captions, money in the numbers rule, word ends, the progress
 * bar between whisper's ticks, the exact build-tool message, the agents' job cap when joining, a
 * caption trimmed by hand, and the e2e cleanup that could block its worker.
 */

const USER: Author = { kind: 'user', name: 'You' };
const work = mkdtempSync(join(tmpdir(), 'cutroom-m6final-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** The test talk as the Small model heard it (59.8 s; the fixture says how it was made). */
const talk: TranscriptWord[] = (JSON.parse(readFileSync(join(__dirname, 'm6-talk-words.json'), 'utf8')) as { words: [string, number, number][] }).words.map(([text, start, end]) => ({ text, start, end }));
const flat = (g: CaptionGroup) => groupText(g).replace(/\n/g, ' ');
const build = (rules: CaptionRules, maxChars: number, maxLines: 1 | 2 = 2, words: readonly TranscriptWord[] = talk) => groupCaptions(applyPlainRules(words, rules, 'en'), { maxChars, maxLines });
/** Words of a text spoken evenly from `at` (0.3 s each, 0.05 s apart). */
const say = (text: string, at = 0): TranscriptWord[] => text.split(' ').map((t, i) => ({ text: t, start: at + i * 0.35, end: at + i * 0.35 + 0.3 }));
const texts = (ws: readonly { text: string }[]) => ws.map((w) => w.text).join(' ');
const WEAK = ['a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'for', 'with', 'about', 'that', 'which', 'is'];
const endsWeak = (g: CaptionGroup) => {
  const last = g.words[g.words.length - 1];
  return !last.stop && WEAK.includes(last.text.toLowerCase());
};
/** A caption of one or two words that is not a whole sentence by itself. */
const stranded = (gs: CaptionGroup[]) => gs.filter((g, i) => g.words.length <= 2 && !(g.words[g.words.length - 1].stop === 'sentence' && (i === 0 || gs[i - 1].words[gs[i - 1].words.length - 1].stop === 'sentence')));
const RULE_SETS: [string, CaptionRules][] = [
  ['no rules', {}],
  ['fillers', { fillers: true }],
  ['fillers and numbers', { fillers: true, numbers: true }],
  ['fillers and punctuation', { fillers: true, punctuation: true }],
  ['every plain rule', { fillers: true, numbers: true, punctuation: true, censor: true }],
];

describe('1. the fillers rule no longer strands captions', () => {
  it('a removed filler is not a pause: the word before it lasts over it', () => {
    const out = applyPlainRules(talk, { fillers: true }, 'en');
    const everyone = out.find((w) => w.text === 'everyone,')!;
    const welcome = out[out.indexOf(everyone) + 1];
    const um = talk.find((w) => w.text === 'um,')!;
    expect(everyone.end).toBe(um.end);
    expect(welcome.text).toBe('welcome');
    expect(welcome.start - everyone.end).toBeLessThan(0.7);
    // No gap of 0.7 s is left where a filler was (the talk has three: um, uh, uh, and "And, um,").
    const before = applyPlainRules(talk, {}, 'en');
    for (const f of before.filter((w) => /^(um|uh),$/i.test(w.text))) {
      const prev = out.filter((w) => w.start < f.start).pop()!;
      const next = out.find((w) => w.start > f.start)!;
      expect(next.start - prev.end, `around "${f.text}" at ${f.start}`).toBeLessThan(0.7);
    }
  });

  it('the test talk at 24 x 2 with fillers on: no "Hi everyone" or "Which is" alone, nothing ends on "that"', () => {
    const caps = build({ fillers: true }, 24).map(flat);
    expect(caps).not.toContain('Hi everyone');
    expect(caps).not.toContain('Hi everyone,');
    expect(caps).not.toContain('Which is');
    expect(caps).not.toContain('a video editor that');
    expect(caps.slice(0, 3)).toEqual(['Hi everyone, welcome back to the channel.', "Today I'm testing Cutroom, a video editor", 'that makes captions by itself.']);
    expect(caps).toContain('Which is kind of amazing.');
    expect(build({ fillers: true }, 24).map(groupText)[0]).toBe('Hi everyone, welcome\nback to the channel.');
  });

  it('with fillers off the same talk reads as before', () => {
    const caps = build({}, 24).map(flat);
    expect(caps.slice(0, 3)).toEqual(['Hi everyone, um, welcome back to the channel.', "Today I'm testing Cutroom, a video editor", 'that, uh, makes captions by itself.']);
    expect(caps).toContain('Which is, uh, kind of amazing.');
  });

  for (const [name, rules] of RULE_SETS) {
    it(`${name}: at 24 x 2 and 32 x 2 no caption is a stranded word or two, none ends on a word like "that", every word once, lines within the setting`, () => {
      for (const maxChars of [24, 32]) {
        const gs = build(rules, maxChars);
        expect(stranded(gs).map(flat), `${maxChars}`).toEqual([]);
        expect(gs.filter(endsWeak).map(flat), `${maxChars}`).toEqual([]);
        expect(gs.map(flat).join(' ')).toBe(texts(applyPlainRules(talk, rules, 'en')));
        for (const g of gs) {
          const lines = groupText(g).split('\n');
          expect(lines.length).toBeLessThanOrEqual(2);
          for (const l of lines) expect(l.length, l).toBeLessThanOrEqual(maxChars);
        }
        for (let i = 1; i < gs.length; i += 1) expect(gs[i].from).toBeGreaterThanOrEqual(gs[i - 1].to);
      }
    });
  }

  it('a real pause inside a sentence is weighed with the other breaks, not forced', () => {
    // "that" hangs before a 0.8 s pause: the break moves so no caption ends on it.
    const a = [...say('we built a video editor that', 0), ...say('makes captions by itself today.', 2.85)];
    expect(a[6].start - a[5].end).toBeCloseTo(0.8, 6);
    const ga = groupCaptions(applyPlainRules(a, {}, 'en'), { maxChars: 24 });
    expect(ga.filter(endsWeak).map(flat)).toEqual([]);
    expect(ga.map(flat).join(' ')).toBe(texts(a));
    // Two words before a 0.9 s pause do not stand alone when the rest fits with them.
    const b = [...say('Hi everyone', 0), ...say('welcome back to the channel.', 1.55)];
    expect(b[2].start - b[1].end).toBeCloseTo(0.9, 6);
    expect(groupCaptions(applyPlainRules(b, {}, 'en'), { maxChars: 24 }).map(flat)).toEqual(['Hi everyone welcome back to the channel.']);
    // Two full captions with a pause between them still break at the pause.
    const c = [...say('we tried it twice', 0), ...say('and then it worked fine', 2.15)];
    expect(groupCaptions(applyPlainRules(c, {}, 'en'), { maxChars: 24 }).map(flat)).toEqual(['we tried it twice', 'and then it worked fine']);
    // A pause of 1.5 s or more always ends the caption.
    const d = [...say('Hi everyone', 0), ...say('welcome back to the channel.', 2.3)];
    expect(groupCaptions(applyPlainRules(d, {}, 'en'), { maxChars: 24 }).map(flat)[0]).toBe('Hi everyone');
  });
});

describe('2. the comma a filler leaves', () => {
  const fill = (text: string) => texts(applyPlainRules(say(text), { fillers: true }, 'en'));
  it('one comma stays after an ordinary word: "Hi everyone, um, welcome" reads "Hi everyone, welcome"', () => {
    expect(fill('Hi everyone, um, welcome back')).toBe('Hi everyone, welcome back');
    expect(fill('Hi everyone um, welcome back')).toBe('Hi everyone, welcome back');
    expect(fill('Hi everyone, um welcome back')).toBe('Hi everyone, welcome back');
    expect(fill('Hi everyone um welcome back')).toBe('Hi everyone welcome back');
    // The comma is still a place to break.
    expect(applyPlainRules(say('Hi everyone, um, welcome'), { fillers: true }, 'en')[1]).toMatchObject({ text: 'everyone,', stop: 'clause' });
  });

  it('both commas go after a word a caption would not end on: "that, uh, makes" reads "that makes"', () => {
    expect(fill('a video editor that, uh, makes captions.')).toBe('a video editor that makes captions.');
    expect(fill('And, um, the whole edit')).toBe('And the whole edit');
    expect(fill('Which is, uh, kind of amazing.')).toBe('Which is kind of amazing.');
    expect(fill('the laptop and, uh, the phone')).toBe('the laptop and the phone');
    expect(applyPlainRules(say('editor that, uh, makes'), { fillers: true }, 'en')[1].stop).toBeUndefined();
  });

  it('a sentence end the filler carried still moves to the word before; a sentence start keeps its capital', () => {
    expect(fill('it was so, um. Then we left.')).toBe('it was so. Then we left.');
    expect(fill('Um, we have apples.')).toBe('We have apples.');
  });
});

describe('5a. money stays in digits', () => {
  it('"$0" is not "$zero" or "zero": an amount keeps its digits and its sign', () => {
    for (const x of ['$0', '$0.', '$3.50', '€20', '20€', '£5,', '¥1,000']) expect(spellNumber(x, 'en'), x).toBeNull();
    const out = (rules: CaptionRules) => texts(applyPlainRules(say('Cutroom costs $0 and saves 25 hours.'), rules, 'en'));
    expect(out({ numbers: true })).toBe('Cutroom costs $0 and saves twenty-five hours.');
    expect(out({ numbers: true, punctuation: true })).toBe('Cutroom costs $0 and saves twenty-five hours');
    expect(out({ punctuation: true })).toBe('Cutroom costs $0 and saves 25 hours');
    expect(stripPunctuation('"$3.50,"')).toBe('$3.50');
    // Plain numbers and percent are spelled as before.
    expect(spellNumber('0', 'en')).toBe('zero');
    expect(spellNumber('25%', 'en')).toBe('twenty-five percent');
  });

  it('the test talk with every plain rule keeps "$0"', () => {
    expect(build({ fillers: true, numbers: true, punctuation: true }, 24).map(flat)).toContain('Marlowe says Cutroom costs $0');
  });
});

describe('5c. one-word captions at 16 x 1', () => {
  const letters = (t: string) => t.replace(/[^\p{L}\p{N}]/gu, '').length;
  for (const [name, rules] of RULE_SETS) {
    it(`${name}: one word alone only when it is long or its sentence ends there; lines at most 20% over`, () => {
      const gs = build(rules, 16, 1);
      const singles = gs.filter((g, i) => g.words.length === 1 && !(g.words[0].stop === 'sentence' && (i === 0 || gs[i - 1].words[gs[i - 1].words.length - 1].stop === 'sentence')));
      // A long word may stand alone ("captions", "twenty-five"); a short one only where its sentence ends and
      // no neighbour has room for it ("in about three" + "weeks." would be 21 characters).
      const short = singles.filter((g) => letters(g.words[0].text) < 8);
      for (const g of short) expect(g.words[0].stop, flat(g)).toBe('sentence');
      expect(short.length, short.map(flat).join(' | ')).toBeLessThanOrEqual(1);
      for (const g of gs) {
        expect(groupText(g)).not.toContain('\n');
        expect(groupText(g).length, groupText(g)).toBeLessThanOrEqual(19);
      }
      expect(gs.map(flat).join(' ')).toBe(texts(applyPlainRules(talk, rules, 'en')));
    });
  }

  it('the test talk: "The", "runs", "NASA", "Now," and "good." have company', () => {
    const caps = build({}, 16, 1).map(flat);
    for (const alone of ['The', 'runs', 'NASA', 'Now,', 'good.', 'think.', 'hours.', 'say?', "That's", 'Tuesday.', 'offline.']) expect(caps, alone).not.toContain(alone);
    expect(caps).toContain("it's pretty good."); // 17 characters: one over, instead of "good." alone
    expect(caps).toContain('The speech-to-text');
    expect(caps).toContain('approve, I think.');
    // A whole sentence of one word stays one caption.
    expect(caps).toContain('Okay.');
    expect(caps).toContain('Bye.');
  });

  it('a line runs over the setting only to save a word from standing alone, and never past 20%', () => {
    const over = build({}, 16, 1).filter((g) => groupText(g).length > 16).map(flat);
    expect(over.length).toBeGreaterThan(0);
    for (const c of over) expect(c.length).toBeLessThanOrEqual(19);
    // "That's it for today." is 20 characters: over 19, so it is two captions of two words.
    expect(build({}, 16, 1).map(flat)).toEqual(expect.arrayContaining(["That's it", 'for today.']));
  });
});

describe('5d. a word ends with its sound', () => {
  const fixture = JSON.parse(readFileSync(join(__dirname, 'm6-talk-whisper.json'), 'utf8')) as { truth: [number, number][] };
  const { words } = parseWhisperJson(readFileSync(join(__dirname, 'm6-talk-whisper.json'), 'utf8'), 0);

  it('on the test talk (Small) no sentence end runs more than 150 ms into the silence (it was up to 250 ms, 7 of 23 over 150)', () => {
    const errs = fixture.truth.map(([start, end]) => {
      const inside = words.filter((w) => w.start >= start - 0.3 && w.start < end);
      return inside[inside.length - 1].end - end;
    });
    expect(errs).toHaveLength(23);
    expect(Math.max(...errs)).toBeLessThanOrEqual(0.15);
    expect(errs.filter((e) => e > 0.1).length).toBeLessThanOrEqual(2);
    // Not cut short either: a caption stays 0.3 s after its last word, so 150 ms early never hides a word being said.
    expect(Math.min(...errs)).toBeGreaterThanOrEqual(-0.15);
    expect(errs.reduce((a, b) => a + Math.abs(b), 0) / errs.length).toBeLessThan(0.08);
  });

  it('a word never ends after the next one starts, and lasts at least a moment', () => {
    expect(words.length).toBeGreaterThan(120);
    for (let i = 0; i + 1 < words.length; i += 1) {
      expect(words[i].end, words[i].text).toBeLessThanOrEqual(words[i + 1].start + 1e-9);
      expect(words[i].end - words[i].start).toBeGreaterThanOrEqual(0.019);
    }
  });

  it('the last token is timed by its letters (a digit is said as a word), then an 80 ms tail', () => {
    expect(tokenSeconds(' a')).toBeCloseTo(0.05, 6);
    expect(tokenSeconds(' 3')).toBeCloseTo(0.11, 6);
    expect(tokenSeconds(' speech-to-text')).toBeCloseTo(0.22, 6);
    const one = parseWhisperJson(JSON.stringify({ transcription: [
      { text: ' channel', offsets: { from: 3230, to: 4180 }, tokens: [{ text: ' channel', t_dtw: 330 }] },
      { text: '.', offsets: { from: 4010, to: 4180 }, tokens: [{ text: '.', t_dtw: 402 }] },
      { text: ' Today', offsets: { from: 4180, to: 4500 }, tokens: [{ text: ' Today', t_dtw: 420 }] },
    ] }), 0).words;
    expect(one.map((w) => w.text)).toEqual(['channel.', 'Today']);
    // 3.30 s less the 0.1 s DTW lead, plus 0.22 for the token (0.02 + 7 x 0.03, at most 0.22), plus the 0.08 tail (it was 3.65).
    expect(one[0]).toMatchObject({ start: 3.2, end: 3.5 });
    // A word followed at once ends where the next begins.
    const two = parseWhisperJson(JSON.stringify({ transcription: [
      { text: ' video', offsets: { from: 0, to: 300 }, tokens: [{ text: ' video', t_dtw: 110 }] },
      { text: ' editor', offsets: { from: 300, to: 600 }, tokens: [{ text: ' editor', t_dtw: 125 }] },
    ] }), 0).words;
    expect(two[0].end).toBe(two[1].start);
  });
});

describe('3. the progress bar between whisper ticks', () => {
  it('moves from the start by elapsed time against the expected time, without a real tick', () => {
    const speed = { startSec: 1, rate: 20 };
    expect(expectedSec(speed, 20)).toBe(2);
    const p = new EasedProgress(20, speed, 0);
    const seen = [0, 100, 200, 500, 1000, 1500, 2000].map((t) => p.value(t));
    expect(seen[0]).toBe(0);
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
    expect(seen[1]).toBeGreaterThan(0.03); // not stuck at 0% (it sat at "Transcribing 0%" for 2.8 s)
    expect(seen[4]).toBeCloseTo(0.4455, 3);
    // No step larger than a tenth of the bar between two 100 ms updates.
    let prev = 0;
    const q = new EasedProgress(20, speed, 0);
    for (let t = 0; t <= 4000; t += 100) {
      const v = q.value(t);
      expect(v - prev).toBeLessThan(0.1);
      prev = v;
    }
  });

  it('never goes backwards, also when a real tick is behind the bar or time is asked again', () => {
    const p = new EasedProgress(20, { startSec: 1, rate: 20 }, 0);
    const at1 = p.value(1000);
    p.tick(0.2, 1000); // whisper says 20%; the bar already shows more
    expect(p.value(1000)).toBe(at1);
    expect(p.value(900)).toBe(at1);
    expect(p.value(1100)).toBeGreaterThan(at1);
    p.tick(0.8, 1200); // a real tick ahead of the bar moves it up at once
    expect(p.value(1200)).toBeGreaterThanOrEqual(0.8);
    p.tick(0.5, 1300);
    expect(p.value(1300)).toBeGreaterThanOrEqual(0.8);
  });

  it('never reaches 100% before the run is done, however slow the run', () => {
    const p = new EasedProgress(5, { startSec: 0.5, rate: 50 }, 0);
    for (const t of [1000, 10_000, 600_000, 86_400_000]) {
      expect(p.value(t)).toBeLessThanOrEqual(EASE_MAX);
      expect(Math.round(p.value(t) * 100)).toBeLessThan(100);
    }
    p.tick(1, 86_400_001);
    expect(p.value(86_400_002)).toBeLessThanOrEqual(EASE_MAX);
    // A run slower than expected still creeps on.
    const slow = new EasedProgress(60, { startSec: 1, rate: 15 }, 0);
    const at10 = slow.value(10_000);
    expect(slow.value(20_000)).toBeGreaterThan(at10);
  });

  it('the speed is measured per model and remembered on disk', async () => {
    const dir = mkdtempSync(join(work, 'speed-'));
    expect(await readSpeed(dir, 'small')).toEqual(defaultSpeed('small'));
    // A long run teaches the rate: 60 s of audio in 4.5 s with a 1.5 s start is 20 s of audio per second.
    const start = { startSec: 1.5, rate: 10 };
    const long = learnSpeed(start, 60, 4.5);
    expect(long).toEqual({ startSec: 1.5, rate: 15 });
    // A short run teaches the start: 3 s of audio in 2.2 s.
    const short = learnSpeed(long, 3, 2.2);
    expect(short.rate).toBe(15);
    expect(short.startSec).toBeCloseTo((1.5 + 2.0) / 2, 6);
    expect(learnSpeed(short, 0, 0)).toEqual(short);
    await writeSpeed(dir, 'small', short);
    await writeSpeed(dir, 'best', { startSec: 3, rate: 6 });
    expect(await readSpeed(dir, 'small')).toEqual({ startSec: 1.75, rate: 15 });
    expect(await readSpeed(dir, 'best')).toEqual({ startSec: 3, rate: 6 });
    expect(await readSpeed(dir, 'tiny.en')).toEqual(defaultSpeed('tiny.en'));
    // A damaged file is just the default again.
    writeFileSync(join(dir, 'speed.json'), '{"small":{"rate":-1,"startSec":"x"}');
    expect(await readSpeed(dir, 'small')).toEqual(defaultSpeed('small'));
  });
});

describe('4. a setup that was killed leaves nothing behind for long', () => {
  it('the next setup removes the work folders an earlier one left (and its own, when it stops)', async () => {
    const dir = mkdtempSync(join(work, 'stt-'));
    mkdirSync(join(dir, 'bin', 'work-Ab12Cd', 'src'), { recursive: true });
    writeFileSync(join(dir, 'bin', 'work-Ab12Cd', 'src', 'half-unpacked.c'), 'x');
    mkdirSync(join(dir, 'bin', 'keep-me'), { recursive: true });
    const stop = new AbortController();
    stop.abort();
    // Stopped before anything is fetched (or refused for missing build tools): either way no download.
    await expect(ensureBinary(dir, { signal: stop.signal, extraPath: [] })).rejects.toBeInstanceOf(SttSetupError);
    expect(readdirSync(join(dir, 'bin'))).toEqual(['keep-me']);
  });
});

describe('5b. the build-tools message says exactly what is missing', () => {
  it('cmake only, the Command Line Tools only, or both', () => {
    expect(setupWords(buildToolsError(['cmake']))).toBe('Speech-to-text is built once on this Mac, and that needs cmake. Install cmake (brew install cmake), then try again.');
    expect(setupWords(buildToolsError(['tools']))).toBe('Speech-to-text is built once on this Mac, and that needs the Xcode Command Line Tools. Install them (xcode-select --install), then try again.');
    expect(setupWords(buildToolsError(['tools', 'cmake']))).toBe('Speech-to-text is built once on this Mac, and that needs the Xcode Command Line Tools and cmake. Install them (xcode-select --install, then brew install cmake), then try again.');
    expect(setupWords(buildToolsError(['cmake']))).not.toContain('xcode-select');
    expect(setupWords(buildToolsError(['tools']))).not.toContain('brew');
  });
});

describe("5e. an agent joining another agent's job counts against its own cap", () => {
  it('with two jobs of its own an agent cannot join a third; asking again for one it waits for is fine', async () => {
    const jobs = new AgentSttJobs<string>({ perAgent: 2, total: 4, keepMs: 10, describe: (e) => String(e) });
    const never = (signal: AbortSignal) => new Promise<string>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
    expect((await jobs.request('k1', 'A', 0, never)).state).toBe('running');
    expect((await jobs.request('k2', 'A', 0, never)).state).toBe('running');
    expect((await jobs.request('k3', 'B', 0, never)).state).toBe('running');
    // A already waits for two: joining B's running job is refused (it was let in).
    expect(await jobs.request('k3', 'A', 0, never)).toMatchObject({ state: 'failed', error: expect.stringContaining('2 per agent') });
    // Asking again for its own jobs still answers.
    expect((await jobs.request('k1', 'A', 0, never)).state).toBe('running');
    expect((await jobs.request('k2', 'A', 0, never)).state).toBe('running');
    // An agent with room joins (no new job), and that join counts: one more start, then no more.
    expect((await jobs.request('k1', 'C', 0, never)).state).toBe('running');
    expect(jobs.size).toBe(3);
    expect((await jobs.request('k4', 'C', 0, never)).state).toBe('running');
    expect(await jobs.request('k3', 'C', 0, never)).toMatchObject({ state: 'failed' });
    jobs.endOwner(null);
  });
});

describe('5f. a caption trimmed by hand keeps every word on screen', () => {
  function setup() {
    const ed = new Editor();
    const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    run({ type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
    run({ type: 'addMedia', media: { id: 'm', path: '/m/m.mp4', name: 'm.mp4', kind: 'video', probe: { durationSec: 60, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 }, proxy: null } });
    run({ type: 'addClip', clip: { id: 'v', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm', start: 0, in: 0, out: 300 } });
    let n = 0;
    const plan = planAutoCaptions(ed.doc, { leadId: 'v', words: say('Hello and welcome to the show. Today we test captions.', 0.5), language: 'en', rules: {}, maxChars: 24, style: CAPTION_PRESETS.Karaoke, newId: (k) => `${k}_${(n += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions') });
    run({ type: 'batch', label: 'Added auto captions', commands: [...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))] });
    const caps = () => ed.doc.clips.filter((c) => c.words).sort((a, b) => a.start - b.start);
    return { ed, run, caps };
  }
  /** How many of a caption's words show (wordTimes: a caption on its own shows a cut-off word at its edge). */
  const shown = (c: Clip) => (wordTimes(c) ?? []).filter(([a]) => a >= c.in && a < c.out).length;

  it('its start trimmed to its last frame: the caption stays, one frame long, with all its words; Undo puts it back', () => {
    const { ed, run, caps } = setup();
    const c = caps()[0];
    const all = caps().length;
    const len = c.out - c.in;
    expect(shown(c)).toBe(c.words!.length);
    // The handle stops one frame before the end; a trim past that is refused, never a delete.
    expect(() => run({ type: 'trimClip', clipId: c.id, edge: 'start', delta: len })).toThrow('at least one frame');
    run({ type: 'trimClip', clipId: c.id, edge: 'start', delta: len - 1 });
    const t = ed.doc.clips.find((x) => x.id === c.id)!;
    expect(caps()).toHaveLength(all);
    expect(t.out - t.in).toBe(1);
    expect(t.text).toBe(c.text);
    expect(t.words).toHaveLength(captionTokens(c.text!).length);
    expect(t.caption).toBeUndefined(); // trimmed by hand: on its own from here
    expect(shown(t)).toBe(c.words!.length); // (every word was hidden: the caption looked deleted)
    expect(t.words).toEqual(c.words); // the stored times are untouched
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((x) => x.id === c.id)).toMatchObject({ start: c.start, in: c.in, out: c.out, words: c.words });
  });

  it('a smaller trim at either end: words cut off show at the new edge, the others keep their times', () => {
    const { ed, run, caps } = setup();
    const c = caps()[0];
    const cut = c.words![2][0] - c.in + 1; // past the start of the third word
    run({ type: 'trimClip', clipId: c.id, edge: 'start', delta: cut });
    const t = ed.doc.clips.find((x) => x.id === c.id)!;
    expect(wordTimes(t)!.slice(0, 3).map(([a]) => a)).toEqual([t.in, t.in, t.in]);
    expect(wordTimes(t)!.slice(3)).toEqual(c.words!.slice(3));
    expect(t.words).toEqual(c.words);
    expect(shown(t)).toBe(c.words!.length);
    const d = caps()[1];
    run({ type: 'trimClip', clipId: d.id, edge: 'end', delta: -(d.out - d.words![1][0]) });
    const e = ed.doc.clips.find((x) => x.id === d.id)!;
    expect(shown(e)).toBe(d.words!.length);
    expect(e.words![0]).toEqual(d.words![0]);
  });

  it('trimmed shorter and then dragged back in a second trim: every word lights on its own frame again', () => {
    const { ed, run, caps } = setup();
    const c = caps()[0];
    const fps = ed.doc.settings.fps;
    const states = (x: Clip) => Array.from({ length: x.out - x.in }, (_, k) => wordStateAt(x, x.start + k, fps, false)?.active);
    const was = states(c);
    const cut = c.words![2][0] - c.in + 1; // past the start of the third word
    run({ type: 'trimClip', clipId: c.id, edge: 'start', delta: cut });
    const t = ed.doc.clips.find((x) => x.id === c.id)!;
    // While it is short, the cut-off words count as spoken from its first frame.
    expect(wordStateAt(t, t.start, fps, false)?.spoken.slice(0, 3)).toEqual([true, true, true]);
    run({ type: 'trimClip', clipId: c.id, edge: 'start', delta: -cut });
    const back = ed.doc.clips.find((x) => x.id === c.id)!;
    expect(back).toMatchObject({ start: c.start, in: c.in, out: c.out, words: c.words });
    expect(states(back)).toEqual(was);
    // The same at the end.
    const d = caps()[1];
    const wasD = states(d);
    const cutEnd = d.out - d.words![1][0];
    run({ type: 'trimClip', clipId: d.id, edge: 'end', delta: -cutEnd });
    run({ type: 'trimClip', clipId: d.id, edge: 'end', delta: cutEnd });
    const backD = ed.doc.clips.find((x) => x.id === d.id)!;
    expect(backD.words).toEqual(d.words);
    expect(states(backD)).toEqual(wasD);
  });
});

describe('4. the e2e cleanup can never block its worker', () => {
  const notEmpty = () => Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' });

  it('a delete that fails because something still writes there is tried again, with the event loop running between tries', async () => {
    let calls = 0;
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 5);
    const left = await removeAll(['a', 'b'], 5000, 40, async (p) => {
      calls += 1;
      if (p === 'a' && calls <= 4) throw notEmpty();
    });
    clearInterval(clock);
    expect(left).toEqual([]);
    expect(calls).toBe(6); // 'a' four times refused, then deleted; 'b' at once
    expect(ticks).toBeGreaterThan(10); // timers ran between the tries: a test timeout could have fired
  });

  it('a delete that never works gives up after the time given and names what is left (Node\'s rmSync slept 505 s here)', async () => {
    let calls = 0;
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 5);
    const t0 = Date.now();
    const left = await removeAll(['stuck', 'fine'], 500, 50, async (p) => {
      calls += 1;
      if (p === 'stuck') throw notEmpty();
    });
    clearInterval(clock);
    const took = Date.now() - t0;
    expect(left).toEqual(['stuck']);
    expect(took).toBeGreaterThanOrEqual(350);
    expect(took).toBeLessThan(1500);
    expect(calls).toBeGreaterThan(5);
    expect(ticks).toBeGreaterThan(30);
  });

  it('a real folder a writer keeps adding to: it goes, and timers keep running meanwhile', async () => {
    const dir = join(work, 'busy');
    for (let d = 0; d < 20; d += 1) {
      mkdirSync(join(dir, `d${d}`, 'deep'), { recursive: true });
      for (let f = 0; f < 40; f += 1) writeFileSync(join(dir, `d${d}`, 'deep', `f${f}`), 'x');
    }
    // A writer that adds files while the folder is there (as a tool that outlived its app did).
    let n = 0;
    const writer = setInterval(() => {
      try {
        writeFileSync(join(dir, 'd19', 'deep', `late${(n += 1)}`), 'x');
      } catch {
        clearInterval(writer); // the folder is gone
      }
    }, 1);
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 1);
    const left = await removeAll([dir], 5000, 20);
    clearInterval(clock);
    clearInterval(writer);
    expect(left).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(ticks).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('what cannot be deleted is reported within the time given, not waited for', async () => {
    const parent = join(work, 'locked');
    mkdirSync(join(parent, 'child'), { recursive: true });
    writeFileSync(join(parent, 'child', 'f'), 'x');
    chmodSync(join(parent, 'child'), 0o500); // its file cannot be removed
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 10);
    const t0 = Date.now();
    try {
      const left = await removeAll([join(parent, 'child'), join(work, 'not-there')], 600, 50);
      expect(left).toEqual([join(parent, 'child')]);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
      expect(ticks).toBeGreaterThan(15);
    } finally {
      clearInterval(clock);
      chmodSync(join(parent, 'child'), 0o700);
    }
  });
});
