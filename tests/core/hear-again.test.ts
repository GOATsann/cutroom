import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { endWithVoice, mergeHeard, piecesToHear, plausible, spokenSeconds, voiceNote, voiceWithoutWords, type Piece } from '../../src/core/hearAgain';
import { hearLimit, parseWhisperJson, transcribe } from '../../src/main/stt/run';
import { findTool } from '../../src/main/ffprobe';
import type { TranscriptWord } from '../../src/core';

/**
 * A line said twice is in the transcript twice. The fixture is what whisper.cpp (small) wrote for a
 * real talk with two such lines, as text: the first pass, and the three stretches heard again (every
 * word replaced by a neutral one of the same length, the times kept). The first pass has each line
 * once, with the pieces of one word timed on both tellings.
 */

interface Fixture {
  seconds: number;
  runs: [number, number][];
  first: unknown;
  pieces: unknown[];
}
const FIXTURE = join(__dirname, '..', 'fixtures', 'hear-again-talk.json');
const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
const text = (ws: readonly TranscriptWord[]) => ws.map((w) => w.text).join(' ');
const count = (ws: readonly TranscriptWord[], word: string) => ws.filter((w) => w.text.replace(/[.,]/g, '').toLowerCase() === word).length;

describe('hearing again what the first pass left out (the rules)', () => {
  const first = parseWhisperJson(JSON.stringify(fx.first), 0).words;
  const span: [number, number] = [0, fx.seconds];

  it('the first pass holds each line once, and no word of it is stretched over the other telling', () => {
    expect(text(first)).toContain('Yes team, welcome to chapter 1 of samplebox.tv, starting');
    expect(count(first, 'welcome')).toBe(1);
    expect(count(first, 'aluminium')).toBe(1);
    // "samplebox.tv," has its last pieces timed 3.6 s later (on the second telling); it ends with its own sound.
    const name = first.find((w) => w.text === 'samplebox.tv,')!;
    expect(name.start).toBeCloseTo(3.54, 2);
    expect(name.end).toBeLessThan(4.7);
    expect(Math.max(...first.map((w) => w.end - w.start))).toBeLessThan(1.2);
  });

  it('finds the three stretches of voice no word carries, cut at pauses where there are some', () => {
    const pieces = piecesToHear(first, fx.runs, span, hearLimit(fx.seconds));
    expect(pieces.map((p) => [p.from, p.to, p.cleanStart, p.cleanEnd])).toEqual([
      [1.53, 2.62, true, false],
      [5.32, 7.89, true, true],
      [15.35, 17.42, false, false],
    ]);
    // The voice without words before hearing again: the second telling of each line.
    expect(voiceWithoutWords(first, fx.runs, span)).toEqual([
      [5.42, 7.79],
      [16.02, 17.01],
    ]);
    // Never more stretches than the limit, the ones with the most voice first.
    expect(piecesToHear(first, fx.runs, span, 1).map((p) => p.from)).toEqual([5.32]);
    expect(piecesToHear(first, fx.runs, span, 0)).toEqual([]);
  });

  it('puts in what the second hearing says, and nothing twice', () => {
    const pieces = piecesToHear(first, fx.runs, span, hearLimit(fx.seconds));
    let words = first;
    for (const [i, p] of [...pieces.entries()].reverse()) words = mergeHeard(words, p, parseWhisperJson(JSON.stringify(fx.pieces[i]), p.from).words, fx.runs);
    expect(text(words)).toBe(
      'Yes team, Yes team, welcome to chapter 1 of samplebox.tv, Yes team, welcome to chapter one of sampelbo.tv. starting on to bright out, certainly asking that you listen me. ' +
        "In this video, we're going to be building an open model to move the aluminium to move the aluminium toy loader cart.",
    );
    // The neighbours a stretch was cut through are heard again and left out: "welcome." after the
    // first stretch, "aluminium" before and "toys" (the cut-off "toy") after the last.
    expect(count(words, 'welcome')).toBe(2);
    expect(count(words, 'aluminium')).toBe(2);
    expect(count(words, 'toys')).toBe(0);
    // In time order, each word ending by the next one's start, the new ones where their voice is.
    for (let i = 1; i < words.length; i += 1) {
      expect(words[i].start).toBeGreaterThanOrEqual(words[i - 1].start);
      expect(words[i - 1].end).toBeLessThanOrEqual(words[i].start + 1e-9);
    }
    expect(words[2].start).toBeCloseTo(2.05, 2);
    expect(words.find((w) => w.text === 'sampelbo.tv.')!.start).toBeCloseTo(6.84, 2);
    // Nothing is left without words.
    expect(voiceWithoutWords(words, fx.runs, span)).toEqual([]);
    expect(piecesToHear(words, fx.runs, span, 12)).toEqual([]);
  });

  it('ordinary speech is left alone: no stretch to hear again, no note', () => {
    // Words back to back over one run of voice, a pause, and more words.
    const said = 'so this is how the small arm picks up a cup'.split(' ');
    let t = 0.5;
    const words: TranscriptWord[] = [];
    for (const w of said) {
      const d = spokenSeconds(w) + 0.05;
      words.push({ text: w, start: t, end: t + d });
      t += d + (w === 'arm' ? 0.8 : 0.02);
    }
    const runs: [number, number][] = [
      [0.45, words[6].end + 0.1],
      [words[7].start - 0.05, t + 0.1],
    ];
    expect(piecesToHear(words, runs, [0, t + 1], 12)).toEqual([]);
    expect(voiceWithoutWords(words, runs, [0, t + 1])).toEqual([]);
    // A word said slowly (a little voice past its estimated length) is not a gap either.
    const slow = words.map((w, i) => (i > 3 ? { ...w, start: w.start + 0.25, end: w.end + 0.25 } : w));
    expect(piecesToHear(slow, [[0.45, words[6].end + 0.35], [words[7].start + 0.2, t + 0.4]], [0, t + 1], 12)).toEqual([]);
  });

  it('noise and music with a stray word are not heard again (and still named as voice without words)', () => {
    const words: TranscriptWord[] = [{ text: 'Okay.', start: 0.6, end: 0.9 }];
    const runs: [number, number][] = [
      [0.5, 0.9],
      [1.3, 9.9],
    ];
    expect(piecesToHear(words, runs, [0, 10], 12)).toEqual([]);
    expect(voiceWithoutWords(words, runs, [0, 10])).toEqual([[1.3, 9.9]]);
    // A click (a short run alone) is not voice.
    const talk = 'one two three four five six'.split(' ').map((w, i) => ({ text: w, start: 1 + i * 0.3, end: 1.25 + i * 0.3 }));
    expect(piecesToHear([...talk, { text: 'seven', start: 5, end: 5.3 }], [[0.95, 2.8], [3.6, 3.7], [4.95, 5.4]], [0, 6], 12)).toEqual([]);
  });

  it('what whisper makes up over noise is not taken', () => {
    const piece: Piece = { from: 4, to: 6, after: 0, gap: [4.2, 5.9], cleanStart: true, cleanEnd: true };
    const words: TranscriptWord[] = [
      { text: 'before', start: 3.5, end: 3.9 },
      { text: 'after', start: 6.2, end: 6.5 },
    ];
    const runs: [number, number][] = [[3.4, 3.95], [4.3, 5.8], [6.1, 6.6]];
    const w = (t: string, start: number, p?: number) => ({ text: t, start, end: start + 0.2, ...(p === undefined ? {} : { p }) });
    // One word over and over, far more words than a person says, or whisper unsure of all of it.
    expect(plausible(piece, [w('la', 4.4), w('la', 4.6), w('la', 4.8), w('la', 5)])).toBe(false);
    expect(plausible(piece, Array.from({ length: 20 }, (_, i) => w(`w${i}`, 4.3 + i * 0.05)))).toBe(false);
    expect(plausible(piece, [w('thank', 4.4, 0.2), w('you', 4.7, 0.3)])).toBe(false);
    expect(mergeHeard(words, piece, [w('thank', 4.4, 0.2), w('you', 4.7, 0.3)], runs)).toEqual(words);
    // Real words are; one that starts where there is no voice is not.
    expect(text(mergeHeard(words, piece, [w('once', 4.4, 0.9), w('more', 4.8, 0.8)], runs))).toBe('before once more after');
    expect(text(mergeHeard(words, { ...piece, to: 6.1 }, [w('once', 4.4, 0.9), w('more', 5.9, 0.8)], runs))).toBe('before once after');
  });

  it('a word ends with the voice it starts in', () => {
    const out = endWithVoice([{ text: 'long', start: 1, end: 5.4 }, { text: 'fine', start: 6, end: 6.3 }], [[0.9, 1.6], [5.9, 6.5]]);
    expect(out).toEqual([{ text: 'long', start: 1, end: 1.6 }, { text: 'fine', start: 6, end: 6.3 }]);
  });

  it('lengths come from letters and digits, in any script', () => {
    expect(spokenSeconds('a')).toBeCloseTo(0.14, 6);
    expect(spokenSeconds('gymnasium')).toBeCloseTo(0.62, 6);
    expect(spokenSeconds('25')).toBeCloseTo(0.44, 6);
    expect(spokenSeconds('пример,')).toBeCloseTo(0.44, 6);
    expect(spokenSeconds('你好')).toBeCloseTo(0.44, 6);
    expect(spokenSeconds('x'.repeat(100))).toBe(2.5);
  });

  it('names voice without words in one short line, the longest stretches, with a limit', () => {
    expect(voiceNote([])).toBe('');
    expect(voiceNote([[5.42, 7.79], [16.02, 17.01]])).toBe('voice without words: 5.4–7.8 s, 16.0–17.0 s; listen or look there');
    const many: [number, number][] = Array.from({ length: 9 }, (_, i) => [i * 10, i * 10 + 1 + i * 0.1]);
    expect(voiceNote(many, ' in "talk.mov" (file time)')).toBe('voice without words in "talk.mov" (file time): 30.0–31.3 s, 40.0–41.4 s, 50.0–51.5 s, 60.0–61.6 s, 70.0–71.7 s, 80.0–81.8 s and 3 more; listen or look there');
  });

  it("whisper's sound markers of several words are left out", () => {
    const seg = (t: string, at: number) => ({ offsets: { from: at, to: at + 200 }, text: t });
    const raw = JSON.stringify({ transcription: [seg(' So', 100), seg(' (upbeat', 400), seg(' music)', 600), seg(' here', 900), seg(' *beep*', 1200), seg(' [BLANK', 1500), seg(' _AUDIO]', 1700), seg(' we', 2000), seg(' (go).', 2300)] });
    expect(text(parseWhisperJson(raw, 0).words)).toBe('So here we');
  });
});

/** A command that answers like whisper-cli with the fixture: the first pass for -f, the pieces for piece-N.wav files. */
function fakeWhisper(dir: string): { bin: string; log: string } {
  const bin = join(dir, 'whisper-fake.js');
  const log = join(dir, 'calls.txt');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('fs');
const fx = JSON.parse(fs.readFileSync(${JSON.stringify(FIXTURE)}, 'utf8'));
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
if (a.includes('-f')) fs.writeFileSync(a[a.indexOf('-of') + 1] + '.json', JSON.stringify(fx.first));
else for (const p of a) { const m = /piece-(\\d+)\\.wav$/.exec(p); if (m) fs.writeFileSync(p + '.json', JSON.stringify(fx.pieces[Number(m[1])])); }
`,
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

/** 16 kHz mono sound with noise where the fixture's voice is and silence elsewhere. */
function voiceWav(file: string): void {
  const n = Math.round(fx.seconds * 16000);
  const data = Buffer.alloc(n * 2);
  let seed = 12345;
  for (const [a, b] of fx.runs) {
    for (let i = Math.round(a * 16000); i < Math.min(n, Math.round(b * 16000)); i += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      data.writeInt16LE(Math.round((seed / 0x7fffffff - 0.5) * 20000), i * 2);
    }
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24);
  head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([head, data]));
}

const ffmpeg = findTool('ffmpeg');

describe.skipIf(process.platform === 'win32' || !ffmpeg)('a transcription hears the stretches again (whisper answered from the fixture)', () => {
  let work = '';
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'cutroom-hear-'));
    mkdirSync(join(work, 'stt'), { recursive: true });
    voiceWav(join(work, 'talk.wav'));
  });
  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });
  const run = (again?: boolean, from?: number) => {
    const { bin, log } = fakeWhisper(work);
    rmSync(log, { force: true });
    return transcribe({ bin, model: join(work, 'model.bin'), modelId: 'small', ffmpeg: ffmpeg!, file: join(work, 'talk.wav'), language: 'auto', prompt: 'Cutroom', workDir: join(work, 'stt'), ...(again === undefined ? {} : { again }), ...(from === undefined ? {} : { from, to: from + fx.seconds }) }).then((r) => ({ r, calls: readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) }));
  };

  it('what is said twice is in the transcript twice, with its times; one more run of the command, on the pieces only', async () => {
    const { r, calls } = await run();
    expect(text(r.words)).toBe(
      'Yes team, Yes team, welcome to chapter 1 of samplebox.tv, Yes team, welcome to chapter one of sampelbo.tv. starting on to bright out, certainly asking that you listen me. ' +
        "In this video, we're going to be building an open model to move the aluminium to move the aluminium toy loader cart.",
    );
    expect(r.unheard).toBeUndefined();
    expect(Object.keys(r.words[0]).sort()).toEqual(['end', 'start', 'text']);
    // The second telling of the first line starts at 5.38 s; no word stands over the pause before it.
    expect(r.words.find((w, i) => w.text === 'Yes' && i > 5)!.start).toBeCloseTo(5.38, 2);
    expect(r.words.find((w) => w.text === 'samplebox.tv,')!.end).toBeLessThanOrEqual(4.25);
    expect(Math.max(...r.words.map((w) => w.end - w.start))).toBeLessThan(1.2);
    // Two runs: the whole talk, then the three pieces in the language the first pass heard, with the
    // spelling hints and no retries.
    expect(calls).toHaveLength(2);
    const again = calls[1];
    expect(again.filter((a) => /piece-\d+\.wav$/.test(a))).toHaveLength(3);
    expect(again.slice(again.indexOf('-l'), again.indexOf('-l') + 2)).toEqual(['-l', 'en']);
    expect(again).toContain('-nf');
    expect(again.slice(again.indexOf('-ac'), again.indexOf('-ac') + 2)).toEqual(['-ac', '512']);
    expect(again.slice(again.indexOf('--prompt'), again.indexOf('--prompt') + 2)).toEqual(['--prompt', 'Cutroom']);
    expect(again).not.toContain('-f');
  });

  it('the first pass alone has each line once and names the voice it has no words for', async () => {
    const { r, calls } = await run(false);
    expect(calls).toHaveLength(1);
    expect(count(r.words, 'welcome')).toBe(1);
    expect(count(r.words, 'aluminium')).toBe(1);
    expect(r.unheard).toEqual([
      [5.42, 7.79],
      [16.02, 17.01],
    ]);
  });
});
