import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadVerified, ensureModel, installedBinary, SttSetupError } from '../../src/main/stt/setup';
import { parseWhisperJson, transcribe } from '../../src/main/stt/run';
import { SttService } from '../../src/main/stt/service';
import { readSpeed } from '../../src/main/stt/progress';
import { JobQueue } from '../../src/main/jobQueue';
import { sttPathIsSafe } from '../../src/main/sttCheck';
import { findTool } from '../../src/main/ffprobe';
import { sttTestBinary, sttTestDir } from './sttCache';

/**
 * Speech-to-text on this computer with a real whisper.cpp and the tiny.en model (downloaded once
 * into a cache folder outside the repository, never committed; on macOS the command is built once
 * from the pinned source). The speech is recorded files in tests/fixtures (speech-*.flac, a computer
 * voice: LICENSES/test-media.md), so the tests hear the same sound on every system.
 */

let work = '';
let wav = '';
let dir = '';
const ffmpeg = findTool('ffmpeg');
const FIXTURES = join(__dirname, '..', 'fixtures');

/** A recorded sentence as 16 kHz mono wav, with its own leading silence trimmed. */
function speech(name: 'hello' | 'first' | 'second', out: string): boolean {
  const file = join(FIXTURES, `speech-${name}.flac`);
  return spawnSync(ffmpeg!, ['-v', 'error', '-y', '-i', file, '-af', 'silenceremove=start_periods=1:start_threshold=-50dB', '-ac', '1', '-ar', '16000', out], { timeout: 60_000 }).status === 0;
}

/** Seconds of a wav file. */
function seconds(file: string): number {
  return Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim());
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'cutroom-stt-'));
  wav = join(work, 'speech.wav');
  dir = sttTestDir();
  await sttTestBinary();
  await ensureModel(dir, 'tiny.en');
  // "Hello world. This is a test of automatic captions. We have twenty five apples in the kitchen today."
  expect(speech('hello', wav)).toBe(true);
}, 1_800_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe('speech-to-text with whisper.cpp (tiny.en)', () => {
  it('word times follow the speech: nothing before it starts, nothing over a 1 s pause', async () => {
    // 0.5 s of silence, a first part, 1 s of silence, a second part (known times).
    const a = join(work, 'a.wav');
    const b = join(work, 'b.wav');
    expect(speech('first', a)).toBe(true);
    expect(speech('second', b)).toBe(true);
    const da = seconds(a);
    const file = join(work, 'paused.wav');
    const t2 = 0.5 + da + 1;
    const g = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-i', a, '-i', b, '-filter_complex', `[0]adelay=500:all=1[x];[1]adelay=${Math.round(t2 * 1000)}:all=1[y];[x][y]amix=inputs=2:normalize=0,apad=pad_dur=0.5[o]`, '-map', '[o]', '-ac', '1', '-ar', '16000', file]);
    expect(g.status).toBe(0);
    const r = await transcribe({ bin: (await installedBinary(dir))!, model: join(dir, 'models', 'ggml-tiny.en.bin'), modelId: 'tiny.en', ffmpeg: ffmpeg!, file, language: 'en', workDir: work });
    const first = r.words.filter((w) => w.start < t2 - 0.5);
    const second = r.words.filter((w) => w.start >= t2 - 0.5);
    expect(first.length).toBeGreaterThan(4);
    expect(second.length).toBeGreaterThan(4);
    // "Hi" does not light up before the speech starts at 0.5 s.
    expect(r.words[0].start).toBeGreaterThanOrEqual(0.4);
    expect(r.words[0].start).toBeLessThan(0.8);
    // The last word before the pause ends near the end of its speech, not across the pause.
    expect(first[first.length - 1].end).toBeLessThan(0.5 + da + 0.35);
    // The first word after the pause starts with its speech.
    expect(second[0].start).toBeGreaterThan(t2 - 0.15);
    expect(second[0].start).toBeLessThan(t2 + 0.3);
    // No word runs into the next one.
    for (let i = 1; i < r.words.length; i += 1) expect(r.words[i - 1].end).toBeLessThanOrEqual(r.words[i].start + 1e-9);
  }, 120_000);

  it('turns speech into words with times', async () => {
    const r = await transcribe({ bin: (await installedBinary(dir))!, model: join(dir, 'models', 'ggml-tiny.en.bin'), modelId: 'tiny.en', ffmpeg: ffmpeg!, file: wav, language: 'auto', prompt: 'Cutroom', workDir: work });
    const text = r.words.map((w) => w.text.toLowerCase().replace(/[^a-z]/g, '')).join(' ');
    for (const word of ['hello', 'world', 'test', 'apples', 'kitchen']) expect(text).toContain(word);
    expect(r.language).toBe('en');
    // Each word has a time inside the clip, in order, and they spread over the speech.
    for (let i = 0; i < r.words.length; i += 1) {
      const w = r.words[i];
      expect(w.end).toBeGreaterThan(w.start);
      expect(w.start).toBeGreaterThanOrEqual(0);
      expect(w.end).toBeLessThanOrEqual(r.audioSec + 0.5);
      if (i) expect(w.start).toBeGreaterThanOrEqual(r.words[i - 1].start);
    }
    const hello = r.words.find((w) => /hello/i.test(w.text))!;
    const kitchen = r.words.find((w) => /kitchen/i.test(w.text))!;
    expect(hello.start).toBeLessThan(1);
    expect(kitchen.start).toBeGreaterThan(r.audioSec * 0.6);
    console.log(`[tiny.en] ${r.audioSec.toFixed(1)} s of audio in ${r.tookSec.toFixed(2)} s`);
  }, 120_000);

  it('a part of the file: times stay in the file\'s seconds', async () => {
    const r = await transcribe({ bin: (await installedBinary(dir))!, model: join(dir, 'models', 'ggml-tiny.en.bin'), modelId: 'tiny.en', ffmpeg: ffmpeg!, file: wav, from: 2, to: 6, language: 'en', workDir: work });
    expect(r.words.length).toBeGreaterThan(2);
    expect(r.words.every((w) => w.start >= 2 - 0.05 && w.start < 6.2)).toBe(true);
  }, 120_000);

  it('the service: one at a time, a cache by file and settings, and Cancel stops a run', async () => {
    const svc = new SttService({ dir, ffmpeg: () => ffmpeg, queue: new JobQueue(1), offline: true }, 'tiny.en');
    const began = Date.now() - 2000;
    const kept = () => (existsSync(join(dir, 'transcripts')) ? readdirSync(join(dir, 'transcripts')).map((n) => join(dir, 'transcripts', n)).filter((f) => statSync(f).mtimeMs >= began) : []);
    // A copy of the speech, so the cache key (path, size, time) is this test's own.
    const file = join(work, 'copy.wav');
    writeFileSync(file, '');
    spawnSync(ffmpeg!, ['-v', 'error', '-y', '-i', wav, file]);
    const phases: string[] = [];
    const bar: number[] = [];
    const a = await svc.transcribe({ file, from: 0, to: 8, language: 'en', keywords: '', model: 'tiny.en' }, (p, v) => {
      phases.push(p);
      if (p === 'transcribing') bar.push(v);
    }, new AbortController().signal);
    expect(a.cached).toBe(false);
    expect(phases).toContain('transcribing');
    // The bar: it moves between whisper's own ticks, never backwards, and reaches
    // 100% only when the run is done; the speed it ran at is remembered for the next run.
    expect(bar[0]).toBe(0);
    expect(bar[bar.length - 1]).toBe(1);
    expect(bar.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < bar.length; i += 1) expect(bar[i]).toBeGreaterThanOrEqual(bar[i - 1]);
    expect(Math.max(...bar.slice(0, -1))).toBeLessThanOrEqual(0.99);
    expect(bar.slice(1, -1).some((v) => v > 0 && v < 1)).toBe(true);
    expect((await readSpeed(dir, 'tiny.en')).rate).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'speed.json'))).toBe(true);
    const b = await svc.transcribe({ file, from: 0, to: 8, language: 'en', keywords: '', model: 'tiny.en' }, () => undefined, new AbortController().signal);
    expect(b.cached).toBe(true);
    expect(b.words).toEqual(a.words);
    // A kept result that was damaged: stretches that are no numbers, or end before they start, are left out.
    const mine = kept().filter((f) => JSON.stringify((JSON.parse(readFileSync(f, 'utf8')) as { words: unknown[] }).words) === JSON.stringify(a.words));
    expect(mine.length).toBeGreaterThanOrEqual(1);
    const was = JSON.parse(readFileSync(mine[0], 'utf8')) as object;
    writeFileSync(mine[0], JSON.stringify({ ...was, unheard: [[1, 2.5], [null, 3], [4, null], [6, 5], 'x', [7, 1e999], [-1, 2]] }));
    const c = await svc.transcribe({ file, from: 0, to: 8, language: 'en', keywords: '', model: 'tiny.en' }, () => undefined, new AbortController().signal);
    expect(c.cached).toBe(true);
    expect(c.unheard).toEqual([[1, 2.5]]);
    const stop = new AbortController();
    const run = svc.transcribe({ file, from: 0, to: 7.9, language: 'en', keywords: 'apples', model: 'tiny.en' }, () => undefined, stop.signal);
    stop.abort();
    await expect(run).rejects.toThrow('Stopped');
    // This test's own cached results go. Only those: the folder is shared with other tests and test
    // windows running now, and removing its work folder ended their runs ("Speech-to-text failed on this clip").
    for (const f of mine) rmSync(f, { force: true });
  }, 120_000);
});

describe('getting it ready safely', () => {
  it('a download that does not match its checksum is deleted and never kept', async () => {
    const server = createServer((_req, res) => res.end('not the model'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const dest = join(work, 'dl', 'model.bin');
    try {
      const url = `http://127.0.0.1:${port}/model.bin`;
      const good = createHash('sha256').update('not the model').digest('hex');
      // Only https (this local server is allowed for the test alone).
      await expect(downloadVerified(url, dest, good)).rejects.toThrow('not a secure address');
      await expect(downloadVerified(url, dest, '0'.repeat(64), { allowHttp: true })).rejects.toBeInstanceOf(SttSetupError);
      expect(existsSync(dest)).toBe(false);
      expect(existsSync(`${dest}.part`)).toBe(false);
      // Past its pinned size: stopped and deleted.
      await expect(downloadVerified(url, dest, good, { allowHttp: true, bytes: 5 })).rejects.toThrow('larger than it should be');
      expect(existsSync(`${dest}.part`)).toBe(false);
      // The right size and checksum keep it.
      await downloadVerified(url, dest, good, { allowHttp: true, bytes: 13 });
      expect(existsSync(dest)).toBe(true);
    } finally {
      server.close();
    }
  });

  it('the command runs only from folders that are yours and closed to others, and unchanged since it was installed', async () => {
    const root = join(work, 'safe');
    mkdirSync(join(root, 'bin', 'x'), { recursive: true, mode: 0o700 });
    const bin = join(root, 'bin', 'x', 'whisper-cli');
    writeFileSync(bin, '#!/bin/sh\n', { mode: 0o700 });
    expect(await sttPathIsSafe(root, bin)).toBe(true);
    chmodSync(join(root, 'bin'), 0o777);
    expect(await sttPathIsSafe(root, bin)).toBe(false);
    chmodSync(join(root, 'bin'), 0o700);
    expect(await sttPathIsSafe(root, join(work, 'speech.wav'))).toBe(false);
    // The installed command in the test cache passes; it is re-hashed before every use.
    expect(await installedBinary(dir)).toBeTruthy();
  });

  it("whisper's JSON: word pieces, sound markers left out, a lone comma joins its word", () => {
    const raw = JSON.stringify({
      result: { language: 'en' },
      transcription: [
        { offsets: { from: 0, to: 60 }, text: '' },
        { offsets: { from: 60, to: 400 }, text: ' Hello' },
        { offsets: { from: 400, to: 420 }, text: ',' },
        { offsets: { from: 420, to: 900 }, text: ' [MUSIC]' },
        { offsets: { from: 900, to: 1200 }, text: ' world.' },
      ],
    });
    expect(parseWhisperJson(raw, 10)).toEqual({ language: 'en', words: [{ text: 'Hello,', start: 10.06, end: 10.31 }, { text: 'world.', start: 10.9, end: 11.15 }] });
  });

  it("word times come from the tokens' DTW times (a little earlier), never stretched over a pause", () => {
    const tok = (text: string, dtw: number) => ({ text, t_dtw: dtw, offsets: { from: 0, to: 0 } });
    const raw = JSON.stringify({
      result: { language: 'en' },
      transcription: [
        { offsets: { from: 0, to: 530 }, text: ' Hi', tokens: [tok('[_BEG_]', -1), tok(' Hi', 66)] },
        // A punctuation token is timed at the pause: it does not count.
        { offsets: { from: 530, to: 3000 }, text: ' everyone.', tokens: [tok(' everyone', 110), tok('.', 280), tok('[_TT_150]', -1)] },
        { offsets: { from: 3000, to: 3400 }, text: ' Next', tokens: [tok(' Next', 320)] },
      ],
    });
    const w = parseWhisperJson(raw, 0).words;
    expect(w.map((x) => x.start)).toEqual([0.56, 1, 3.1]);
    // A word ends 80 ms after its last token's estimated end (0.02 s + 0.03 s a letter, at most 0.22 s;
    // earlier it was 0.12 s + 0.05 s a letter up to 0.45 s): "everyone." ends 0.3 s after its
    // last word token, not at "Next"; no word runs into the next.
    expect(w[0].end).toBeCloseTo(0.56 + 0.16, 6);
    expect(w[1].end).toBeCloseTo(1.3, 6);
    expect(w[2].end).toBeCloseTo(3.1 + 0.22, 6);
  });

  it('a language whisper does not know is refused in plain words', async () => {
    await expect(transcribe({ bin: '/x', model: '/x', modelId: 'tiny.en', ffmpeg: '/x', file: '/x', language: 'xx', workDir: work })).rejects.toThrow('Unknown language "xx". Use auto, or a language code such as en or es.');
  });
});
