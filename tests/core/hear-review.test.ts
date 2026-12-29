import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CAPTION_STYLE, SET_SIZE_FLOOR, applyPlainRules, captionFit, groupCaptions, groupText, groupToFit, mergeTranscript, packWords, validateProjectFile, type CapWord, type Editor, type TranscriptWord } from '../../src/core';
import { cleanStretches, endWithVoice, piecesToHear, voiceNote, voiceWithoutWords } from '../../src/core/hearAgain';
import { charEm, textEm } from '../../src/core/textWidth';
import { cleanRunLeftovers, transcribe } from '../../src/main/stt/run';
import { findTool } from '../../src/main/ffprobe';
import { ScriptSession, type CaptionHost, type MediaHost } from '../../src/api/session';
import { AGENT, media, newProjectEditor, run } from './helpers';

/** The review of "what is said twice": one test for each point. */

const timed = <T>(f: () => T): [T, number] => {
  const t = Date.now();
  return [f(), Date.now() - t];
};

describe('1. three hours of speech are laid over the voice in a moment', () => {
  it('40,000 words over 40,000 runs: the stretches, the voice without words and the word ends, each far under the seconds a scan took', () => {
    const N = 40_000;
    const words: TranscriptWord[] = [];
    const runs: [number, number][] = [];
    // A word every 0.27 s on a run of its own; every 50th word is followed by a second of voice with no word.
    let t = 0;
    for (let i = 0; i < N; i += 1) {
      words.push({ text: 'hello', start: t, end: t + 0.9 });
      runs.push([t, t + 0.2]);
      t += 0.27;
      if (i % 50 === 49) {
        runs.push([t, t + 1]);
        t += 1.3;
      }
    }
    const span: [number, number] = [0, t];
    const [pieces, a] = timed(() => piecesToHear(words, runs, span, 12));
    const [unheard, b] = timed(() => voiceWithoutWords(words, runs, span));
    const [ended, c] = timed(() => endWithVoice(words, runs));
    // (Before: 6 s for the word ends alone on this computer. The limit is generous for a slow one.)
    expect(a).toBeLessThan(3000);
    expect(b).toBeLessThan(3000);
    expect(c).toBeLessThan(3000);
    // And they are right: 800 gaps, the 12 with the most voice picked, every word ending with its run.
    expect(unheard).toHaveLength(800);
    expect(unheard.every(([x, y]) => y - x > 0.8 && y - x <= 1.001)).toBe(true);
    expect(pieces).toHaveLength(12);
    expect(pieces.every((p) => p.cleanStart && p.cleanEnd && p.to - p.from > 1 && p.to - p.from < 1.3)).toBe(true);
    expect(ended.every((w, i) => Math.abs(w.end - (runs[i + Math.floor(i / 50)][1])) < 1e-6)).toBe(true);
  });

  it('the same answers as a plain scan, on runs and words at random', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const runs: [number, number][] = [];
    let t = 0;
    while (runs.length < 300) {
      t += 0.05 + rnd() * 0.6;
      const len = 0.05 + rnd() * 1.5;
      runs.push([t, t + len]);
      t += len;
    }
    const words: TranscriptWord[] = [];
    for (let at = 0.2; at < t; at += 0.15 + rnd() * 1.2) words.push({ text: 'w'.repeat(1 + Math.floor(rnd() * 9)), start: at, end: at + 0.1 + rnd() * 3 });
    const plain = words.map((w) => {
      const r = runs.find(([a, b]) => w.start >= a - 0.05 && w.start < b);
      return !r || w.end <= r[1] + 0.05 ? w.end : Math.round(Math.max(w.start + 0.05, r[1]) * 1000) / 1000;
    });
    expect(endWithVoice(words, runs).map((w) => w.end)).toEqual(plain);
    // Words out of order (never from whisper, but nothing breaks): the near-words count sorts them itself.
    const shuffled = [...words].reverse();
    expect(() => piecesToHear(shuffled, runs, [0, t], 12)).not.toThrow();
  });
});

describe('2. lines that fit are found without regrouping everything for each length', () => {
  const said = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dogs.', 'Seriously,', 'hoping', 'that', 'you', 'follow', 'along', 'with', 'everything.'];
  const talk = (n: number): TranscriptWord[] => Array.from({ length: n }, (_, i) => ({ text: said[(i * 7 + Math.floor(i / 16)) % said.length], start: i * 0.3, end: i * 0.3 + 0.25 }));
  /** The plain way: every caption grouped again for each length. */
  const plain = (words: readonly CapWord[], maxChars: number, W: number, H: number) => {
    const S = DEFAULT_CAPTION_STYLE;
    const helped = (g: ReturnType<typeof groupCaptions>[number]) => g.words.length > 1 && captionFit(groupText(g), S, W, H) < 1 && g.words.every((w) => captionFit(w.text, S, W, H) >= 1);
    let m = maxChars;
    let groups = groupCaptions(words, { maxChars: m, maxLines: 2 });
    while (m > 8 && groups.some(helped)) {
      m -= 1;
      groups = groupCaptions(words, { maxChars: m, maxLines: 2 });
    }
    return { m, texts: groups.map(groupText) };
  };

  it('40,000 words in a 9:16 project in well under the seconds it took, with the same captions as the plain way', () => {
    const words = applyPlainRules(talk(40_000), {}, 'en');
    const [r, ms] = timed(() => groupToFit(words, { maxChars: 80, maxLines: 2 }, DEFAULT_CAPTION_STYLE, 1080, 1920));
    // (Before: 10 s from 80 characters on this computer, 2.5 s from 24. Now about half a second.)
    expect(ms).toBeLessThan(5000);
    // Whatever the computer: several times quicker than the plain way on the same words.
    const part = words.slice(0, 10_000);
    const [, slow] = timed(() => plain(part, 80, 1080, 1920));
    const [, quick] = timed(() => groupToFit(part, { maxChars: 80, maxLines: 2 }, DEFAULT_CAPTION_STYLE, 1080, 1920));
    expect(quick * 3).toBeLessThan(slow);
    expect(r.size).toBe(DEFAULT_CAPTION_STYLE.size);
    expect(r.groups.every((g) => captionFit(groupText(g), DEFAULT_CAPTION_STYLE, 1080, 1920) === 1)).toBe(true);
    const few = applyPlainRules(talk(600), {}, 'en');
    for (const [W, H, max] of [[1080, 1920, 80], [1080, 1920, 24], [1080, 1350, 30], [1920, 1080, 24], [720, 1280, 12]] as const) {
      const want = plain(few, max, W, H);
      const got = groupToFit(few, { maxChars: max, maxLines: 2 }, DEFAULT_CAPTION_STYLE, W, H);
      expect([got.maxChars, got.groups.map(groupText)], `${W}x${H} from ${max}`).toEqual([want.m, want.texts]);
    }
  });

  it('a frame or a line length that is no number changes nothing', () => {
    const words = applyPlainRules(talk(8), {}, 'en');
    for (const [W, H] of [[0, 1920], [1080, 0], [NaN, 1920], [1080, NaN]] as const) expect(groupToFit(words, { maxChars: 24 }, DEFAULT_CAPTION_STYLE, W, H).size).toBe(DEFAULT_CAPTION_STYLE.size);
    expect(groupToFit(words, { maxChars: NaN }, DEFAULT_CAPTION_STYLE, 1920, 1080).maxChars).toBe(24);
  });
});

describe('3. one very wide word does not make the whole set tiny', () => {
  const S = DEFAULT_CAPTION_STYLE;
  const words = (texts: string[]) => applyPlainRules(texts.map((text, i) => ({ text, start: i * 0.4, end: i * 0.4 + 0.3 })), {}, 'en');

  it('marks, selectors and joiners have no width; a joined emoji and a flag are one picture', () => {
    expect(textEm('e\u0301')).toBe(textEm('e'));
    expect(textEm('नमस्ते')).toBeLessThan(textEm('नमसत') + 0.01);
    expect(textEm('\u2764\ufe0f')).toBe(textEm('\u2764'));
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}';
    expect(textEm(family)).toBe(textEm('\u{1F468}'));
    expect(textEm('\u{1F44B}\u{1F3FD}')).toBe(textEm('\u{1F44B}'));
    expect(textEm('\u{1F1E9}\u{1F1EA}')).toBe(textEm('\u{1F468}'));
    expect(textEm('a\u200bb\u200e')).toBe(textEm('ab'));
    // Plain text is as before: the sum of its characters.
    expect(textEm('Hello, wörld 你好')).toBeCloseTo([...'Hello, wörld 你好'].reduce((n, ch) => n + charEm(ch), 0), 9);
  });

  it('two family emoji beside ordinary words: the set keeps its size', () => {
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}';
    const r = groupToFit(words([family + family, 'hello', 'there', 'everyone.']), { maxChars: 24 }, S, 1080, 1920);
    expect(r.size).toBe(S.size);
  });

  it('a word of 120 letters: the set goes to 70% of its size and no further; the word alone is drawn smaller', () => {
    const long = 'Donaudampfschifffahrtsgesellschaftskapitaen'.repeat(3).slice(0, 120);
    const r = groupToFit(words(['hi', 'there,', long, 'is', 'a', 'word.']), { maxChars: 24 }, S, 1080, 1920);
    // (Before: 0.02, the smallest size there is, for every caption of the set.)
    expect(r.size).toBeCloseTo(S.size * SET_SIZE_FLOOR, 6);
    const smaller = { ...S, size: r.size };
    const fits = r.groups.map((g) => captionFit(groupText(g), smaller, 1080, 1920));
    expect(fits.filter((f) => f < 1)).toHaveLength(1);
    expect(groupText(r.groups[fits.findIndex((f) => f < 1)])).toBe(long);
    // A word a little too wide still brings the set down just as far as it needs.
    const some = groupToFit(words(['Look.', 'Uncharacteristic.', 'Now.']), { maxChars: 24 }, S, 1080, 1920);
    expect(some.size).toBeGreaterThan(S.size * SET_SIZE_FLOOR);
    expect(some.size).toBeLessThan(S.size);
    expect(some.groups.every((g) => captionFit(groupText(g), { ...S, size: some.size }, 1080, 1920) === 1)).toBe(true);
  });
});

/** A whisper stand-in: one word at 0.3 s and one at 3 s for the whole file (a gap with voice between them); what it does for the pieces is `second`. */
function fake(dir: string, second: string): { bin: string; log: string } {
  const bin = join(dir, 'whisper-fake.js');
  const log = join(dir, 'calls.txt');
  const seg = (text: string, at: number) => ({ offsets: { from: at * 10, to: at * 10 + 200 }, text, tokens: [{ text, t_dtw: at, p: 0.9 }] });
  const first = { result: { language: 'en' }, transcription: [' one', ' two', ' three', ' four'].map((w, i) => seg(w, 40 + i * 25)).concat([seg(' five', 300), seg(' six', 325)]) };
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
if (a.includes('-f')) {
  const of = a[a.indexOf('-of') + 1];
  fs.writeFileSync(of + '.json', ${JSON.stringify(JSON.stringify(first))});
  ${second === 'no room' ? "fs.mkdirSync(path.join(path.dirname(of), 'piece-0.wav'));" : ''}
} else {
  ${second === 'hangs' ? 'setTimeout(() => {}, 60000);' : second === 'refused' ? 'process.exit(3);' : ''}
}
`,
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

/** Four seconds: voice from 0.3 to 1.3 s (four words), from 1.6 to 2.6 s (no word) and from 2.95 to 3.5 s (two words). */
function wav(file: string): void {
  const n = 4 * 16000;
  const data = Buffer.alloc(n * 2);
  let seed = 99;
  for (const [a, b] of [[0.3, 1.3], [1.6, 2.6], [2.95, 3.5]]) {
    for (let i = Math.round(a * 16000); i < Math.round(b * 16000); i += 1) {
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

describe.skipIf(process.platform === 'win32' || !ffmpeg)('4. the second hearing going wrong never loses the first pass', () => {
  let work = '';
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'cutroom-hear-review-'));
    wav(join(work, 'talk.wav'));
  });
  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });
  const go = (second: string, signal?: AbortSignal) => {
    const dir = mkdtempSync(join(work, 'case-'));
    const { bin, log } = fake(dir, second);
    mkdirSync(join(dir, 'stt'));
    return { log, dir, run: transcribe({ bin, model: join(dir, 'model.bin'), modelId: 'small', ffmpeg: ffmpeg!, file: join(work, 'talk.wav'), language: 'auto', workDir: join(dir, 'stt'), ...(signal ? { signal } : {}) }) };
  };
  const calls = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0);

  it('the pieces cannot be written (no room), or the command is refused: the first pass is the result, with its voice without words', async () => {
    for (const second of ['no room', 'refused']) {
      const { run: r, log, dir } = go(second);
      const out = await r;
      expect(out.words.map((w) => w.text).join(' '), second).toBe('one two three four five six');
      expect(out.unheard, second).toEqual([[1.6, 2.6]]);
      // "no room": the pieces were never written, so the command did not run again; "refused": it ran and failed.
      expect(calls(log), second).toBe(second === 'no room' ? 1 : 2);
      // The run folder is gone either way.
      expect(spawnSync('ls', [join(dir, 'stt')], { encoding: 'utf8' }).stdout.trim(), second).toBe('');
    }
  });

  it('a stop by the person during the second hearing still ends the run as stopped', async () => {
    const stop = new AbortController();
    const { run: r, log } = go('hangs', stop.signal);
    const done = r.then(() => 'done', (e: Error) => e.message);
    for (let i = 0; i < 200 && calls(log) < 2; i += 1) await new Promise((res) => setTimeout(res, 50));
    expect(calls(log)).toBe(2);
    stop.abort();
    expect(await done).toBe('Stopped.');
  }, 30_000);
});

describe('5. voice without words that makes no sense is refused or left out', () => {
  it('a project file: a stretch must not end before it starts', () => {
    const ed = newProjectEditor();
    run(ed, { type: 'addMedia', media: media('m1') });
    run(ed, { type: 'setTranscript', transcript: { mediaId: 'm1', language: 'en', model: 'small', covered: [[0, 10]], words: packWords([{ text: 'a', start: 1, end: 1.2 }]), unheard: [[2, 3]], createdAt: '2026-12-29T00:00:00Z' } });
    const file = JSON.parse(JSON.stringify(ed.toFile())) as ReturnType<Editor['toFile']>;
    expect(validateProjectFile(file).doc.transcripts![0].unheard).toEqual([[2, 3]]);
    const bad = (unheard: unknown) => ({ ...file, doc: { ...file.doc, transcripts: [{ ...file.doc.transcripts![0], unheard }] } });
    expect(() => validateProjectFile(bad([[3, 2]]))).toThrow('must not end before it starts');
    expect(validateProjectFile(bad([[3, 3]])).doc.transcripts![0].unheard).toEqual([[3, 3]]);
    expect(() => validateProjectFile(bad([[null, 2]]))).toThrow();
  });

  it('kept results and answers: only pairs of finite seconds in order (the service test damages a kept file)', () => {
    expect(cleanStretches([[1, 2.5], [null, 3], [4, null], [6, 5], 'x', [7, Infinity], [NaN, 8], [-1, 2], [1, 2, 3], [9, 9]])).toEqual([[1, 2.5], [9, 9]]);
    expect(cleanStretches('nope')).toEqual([]);
    expect(cleanStretches(Array.from({ length: 600 }, (_, i) => [i, i + 0.5]))).toHaveLength(500);
    expect(voiceNote([[1, 2], [5, 3], [NaN, 4]] as [number, number][])).toBe('voice without words: 1.0–2.0 s; listen or look there');
  });
});

describe('6. a part transcribed again replaces the voice without words of that part', () => {
  const base = { mediaId: 'm', language: 'en', model: 'small', createdAt: 'x' };
  it('an old stretch that reaches into the part keeps only what lies outside it', () => {
    const a = mergeTranscript(undefined, { ...base, words: [{ text: 'a', start: 1, end: 1.2 }], unheard: [[2, 9], [9.5, 12]], span: [0, 10] });
    // New stretches are cut to the part itself.
    expect(a.unheard).toEqual([[2, 9], [9.5, 10]]);
    // [5, 10) again, and nothing is without words there now: (before, [2, 9] stayed whole.)
    expect(mergeTranscript(a, { ...base, words: [{ text: 'b', start: 6, end: 6.2 }], span: [5, 10] }).unheard).toEqual([[2, 5]]);
    // A part in the middle of a stretch leaves both sides; a sliver under a tenth of a second is dropped.
    expect(mergeTranscript(a, { ...base, words: [], unheard: [[4.2, 4.8]], span: [4, 8.95] }).unheard).toEqual([[2, 4], [4.2, 4.8], [9.5, 10]]);
    // Values that are no times never get in.
    expect(mergeTranscript(undefined, { ...base, words: [], unheard: [[NaN, 3], [4, NaN], [4.5, Infinity], [-1, 2], [6, 5]] as [number, number][], span: [0, 10] }).unheard).toBeUndefined();
  });
});

describe('8. a file name with quotes does not break the line an agent reads', () => {
  it('the quotes in the name become plain ones', async () => {
    const ed = newProjectEditor();
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run(ed, { type: 'addMedia', media: { ...media('m1'), name: 'my "best" take\\.mp4' } });
    run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
    const captions: CaptionHost = {
      transcribe: async () => ({ state: 'done', result: { language: 'en', words: [{ text: 'Hello.', start: 1, end: 1.4 }], unheard: [[5.4, 7.9]] }, model: 'small' }),
      model: () => 'small',
    };
    const mh: MediaHost = { captions, probe: async () => media('x').probe, derive: async () => { throw new Error('no'); }, importFile: async () => { throw new Error('no'); } };
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, mh);
    const r = (await s.call('generateCaptions', [{}])) as { note?: string };
    // (Before: voice without words in "my "best" take\.mp4" (file time): ...)
    expect(r.note).toBe(`voice without words in "my 'best' take'.mp4" (file time): 5.4–7.9 s; listen or look there`);
  });
});

describe('two Cutrooms that share a folder do not stop each other', () => {
  it("a start removes the run folders of processes that are gone, never one of a process that is running", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cutroom-runs-'));
    try {
      const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
      expect(Number(gone)).toBeGreaterThan(1);
      const names = { live: `run-${process.ppid}-abc123`, gone: `run-${gone}-def456`, own: `run-${process.pid}-ghi789`, old: 'run-jkl012', other: 'keep-me' };
      for (const n of Object.values(names)) {
        mkdirSync(join(dir, n));
        writeFileSync(join(dir, n, 'in.wav'), 'x');
      }
      await cleanRunLeftovers(dir);
      // Another process that is running now keeps its folder (before, it lost it and its whisper in the
      // middle of a run: "Speech-to-text failed on this clip"). Folders of processes that ended, of this
      // process's own id (an earlier session), and with the earlier kind of name go.
      expect(existsSync(join(dir, names.live, 'in.wav'))).toBe(true);
      expect(existsSync(join(dir, names.gone))).toBe(false);
      expect(existsSync(join(dir, names.own))).toBe(false);
      expect(existsSync(join(dir, names.old))).toBe(false);
      expect(existsSync(join(dir, names.other))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
