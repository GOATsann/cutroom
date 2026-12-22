import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAX_AT_ONCE, SEGMENT_BYTES, TONEMAP_4K_SEGMENT_BYTES, atOnceByCores, availableMemory, memAvailableBytes, pieceSeconds, segmentsAtOnce, vmStatFreeBytes } from '../../src/main/export/atOnce';
import { setOwnTools } from '../../src/main/ffprobe';
import { LocalFfmpegTarget, type RenderStep, type StepVideo } from '../../src/main/export/target';

/**
 * Segments side by side (src/main/export/atOnce.ts and the pool in target.ts): how many, how a
 * short timeline is cut for them, and what happens when one fails, when the hardware encoder
 * gives up in the middle, when the export is canceled, stalls or takes too long.
 *
 * The pool runs a stand-in for ffmpeg here (a small script that reports frames and ends as its
 * arguments say), so every rule is checked with real processes and no encoder.
 */

const GB = 1024 ** 3;

describe('how many segments render side by side', () => {
  it('by processors: libx264 from 12 (one per six), a hardware encoder from 6; never more than four', () => {
    expect([2, 4, 8, 10, 11].map((c) => atOnceByCores(c, false))).toEqual([1, 1, 1, 1, 1]);
    expect([12, 16, 18, 24, 32, 64].map((c) => atOnceByCores(c, false))).toEqual([2, 2, 3, 4, 4, 4]);
    expect([2, 4, 6, 8, 10, 16, 24, 64].map((c) => atOnceByCores(c, true))).toEqual([1, 1, 2, 2, 2, 3, 4, 4]);
    expect(MAX_AT_ONCE).toBe(4);
  });

  it('no more than the encoder\'s sessions, and the segments together fit in half of the free memory', () => {
    const base = { cores: 32, freeBytes: 64 * GB, hardware: true, sessions: 8, segmentBytes: SEGMENT_BYTES };
    expect(segmentsAtOnce(base)).toBe(4);
    expect(segmentsAtOnce({ ...base, sessions: 3 })).toBe(3);
    expect(segmentsAtOnce({ ...base, sessions: 0 })).toBe(1);
    // 8 GB free: half is 4 GB, two segments of 1.5 GB.
    expect(segmentsAtOnce({ ...base, freeBytes: 8 * GB })).toBe(2);
    // A 4K tone map takes 9 GB a segment: 32 GB free holds one, 40 GB two.
    expect(segmentsAtOnce({ ...base, freeBytes: 32 * GB, segmentBytes: TONEMAP_4K_SEGMENT_BYTES })).toBe(1);
    expect(segmentsAtOnce({ ...base, freeBytes: 40 * GB, segmentBytes: TONEMAP_4K_SEGMENT_BYTES })).toBe(2);
    // Never none, whatever the numbers.
    expect(segmentsAtOnce({ ...base, freeBytes: 0 })).toBe(1);
    expect(segmentsAtOnce({ ...base, freeBytes: NaN })).toBe(1);
    expect(segmentsAtOnce({ ...base, cores: 4, hardware: false })).toBe(1);
  });

  it('a short timeline is cut into a piece for each, never under 5 s and never over 20 s', () => {
    expect(pieceSeconds(20, 1)).toBe(20);
    expect(pieceSeconds(20, 2)).toBe(10);
    expect(pieceSeconds(30, 2)).toBe(15);
    expect(pieceSeconds(45, 3)).toBe(15);
    expect(pieceSeconds(20, 4)).toBe(5);
    expect(pieceSeconds(12, 4)).toBe(5);
    expect(pieceSeconds(22, 4)).toBe(6);
    expect(pieceSeconds(600, 4)).toBe(20);
    // A tone map in the graph follows the frames before: the cuts stay where a serial export has them.
    expect(pieceSeconds(20, 4, true)).toBe(20);
    expect(pieceSeconds(12, 2, true)).toBe(20);
  });

  it('free memory is what the system gives back without swapping', async () => {
    const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               10000.\nPages active:                            500000.\nPages inactive:                          200000.\nPages speculative:                         5000.\nPages purgeable:                           1000.\n';
    expect(vmStatFreeBytes(vm)).toBe((10000 + 200000 + 5000 + 1000) * 16384);
    expect(vmStatFreeBytes('nothing')).toBeNull();
    expect(memAvailableBytes('MemTotal:       65000000 kB\nMemFree:         1000000 kB\nMemAvailable:   48000000 kB\n')).toBe(48000000 * 1024);
    expect(memAvailableBytes('MemTotal: 1 kB\n')).toBeNull();
    expect(await availableMemory()).toBeGreaterThan(0);
    expect(await availableMemory('aix')).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ the pool, with a stand-in for ffmpeg

/**
 * The stand-in: `--codec`, `--frames`, `--ms` (how long it runs), `--log` (a line when it starts
 * and when it ends), `--fail` (a codec it refuses, half way; `any` for every codec, as a full disk
 * or a source that is gone fails whatever encodes), `--alone` (a folder: it refuses to
 * start while another one that was given the folder runs, like a card out of encoder sessions),
 * `--hang` (it reports one frame and then nothing).
 */
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const a = process.argv.slice(2);
const opt = (n, d) => (a.includes(n) ? a[a.indexOf(n) + 1] : d);
const codec = opt('--codec', 'none');
const frames = Number(opt('--frames', '10'));
const ms = Number(opt('--ms', '200'));
const log = opt('--log', '');
const name = opt('--name', '?');
const say = (w) => log && fs.appendFileSync(log, w + ' ' + name + ' ' + codec + ' ' + process.pid + '\\n');
const alone = opt('--alone', '');
let mark = '';
const end = (code, text) => {
  if (mark) fs.rmSync(mark, { force: true });
  if (text) process.stderr.write(text + '\\n');
  say(code ? 'failed' : 'done');
  process.exit(code);
};
say('start');
if (alone && codec === opt('--fail-beside', '')) {
  try {
    fs.closeSync(fs.openSync(path.join(alone, 'session'), 'wx'));
    mark = path.join(alone, 'session');
  } catch {
    end(1, 'OpenEncodeSessionEx failed: out of memory (10)');
  }
}
let n = 0;
const steps = 4;
const timer = setInterval(() => {
  n += 1;
  if (a.includes('--hang') && n > 1) return;
  process.stdout.write('frame=' + Math.round((frames * n) / steps) + '\\nprogress=continue\\n');
  if (codec === opt('--fail', '') && n === 2) end(1, 'Error while encoding: the device was lost');
  if (opt('--fail', '') === 'any' && n === 2) end(1, 'Error writing the file: no space left on device');
  if (n >= steps) {
    clearInterval(timer);
    end(0);
  }
}, ms / steps);
`;

const unix = process.platform !== 'win32';
describe.skipIf(!unix)('segments side by side: the pool', () => {
  let dir = '';
  let log = '';
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-export-pool-'));
    writeFileSync(join(dir, 'ffmpeg'), FAKE);
    chmodSync(join(dir, 'ffmpeg'), 0o755);
    setOwnTools({ ffmpeg: join(dir, 'ffmpeg'), ffprobe: join(dir, 'ffmpeg') });
  });
  afterEach(() => {
    n += 1;
  });
  afterAll(() => {
    setOwnTools(null);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const VIDEO: StepVideo = { quality: 'medium', encoder: 'auto', segmentBytes: SEGMENT_BYTES };
  let logs = 0;
  const newLog = () => (log = join(dir, `log-${(logs += 1)}.txt`));
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split(' ')) : []);
  const segment = (name: string, extra: string[] = [], frames = 10, ms = 300): RenderStep => ({
    frames,
    video: VIDEO,
    // A file next to it, as a real segment has its graph file: written before it runs, gone after.
    build: (e) => ({ args: ['--name', name, '--codec', e?.name ?? 'canonical', '--frames', String(frames), '--ms', String(ms), '--log', log, ...extra], files: [{ path: join(dir, `${name}-${n}.graph`), content: 'x' }] }),
  });
  const join3 = (): RenderStep => ({ frames: 0, args: ['--name', 'join', '--codec', 'copy', '--frames', '0', '--ms', '40', '--log', log] });
  const big = async () => ({ cores: 32, freeBytes: 64 * GB });
  const target = (o: Partial<ConstructorParameters<typeof LocalFfmpegTarget>[0]> = {}, said: string[] = []) =>
    new LocalFfmpegTarget({ timeoutMs: 20_000, stallMs: 5_000, sdr: async () => ({ hardware: 'h264_nvenc' }), load: big, log: (l) => said.push(l), ...o });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** The most stand-ins that ran at the same moment, from the order of the log's lines. */
  const mostAtOnce = () => {
    let now = 0;
    let most = 0;
    for (const [what] of lines()) {
      now += what === 'start' ? 1 : -1;
      most = Math.max(most, now);
    }
    return most;
  };
  const graphsLeft = () => readdirSync(dir).filter((f) => f.endsWith('.graph'));

  it('the segments run side by side up to the limit, each with the picked encoder, then the join alone; progress adds them up and never passes the total', async () => {
    newLog();
    const seen: number[] = [];
    const steps = [...['a', 'b', 'c', 'd', 'e'].map((s) => segment(s)), join3()];
    expect(await target().atOnce(VIDEO)).toBe(3);
    await target().render(steps, 50, { progress: (f) => seen.push(f) }, new AbortController().signal);
    // NVENC's three sessions: three at once, and the join only after the last segment ended.
    expect(mostAtOnce()).toBe(3);
    const l = lines();
    expect(l.filter((x) => x[0] === 'start' && x[2] === 'h264_nvenc').map((x) => x[1]).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(l[l.length - 2].slice(0, 3)).toEqual(['start', 'join', 'copy']);
    expect(l.findIndex((x) => x[1] === 'join')).toBe(l.length - 2);
    expect(Math.max(...seen)).toBe(50);
    expect(seen[seen.length - 1]).toBe(50);
    // Frames of several segments were counted together while they ran.
    expect(seen.some((f) => f > 10 && f < 50)).toBe(true);
    expect(graphsLeft()).toEqual([]);
  });

  it('without a picker, High quality and "Best quality" run as before: one after another, libx264', async () => {
    newLog();
    await new LocalFfmpegTarget({ timeoutMs: 20_000, stallMs: 5_000, load: big }).render([segment('a'), segment('b')], 20, { progress: () => undefined }, new AbortController().signal);
    expect(mostAtOnce()).toBe(1);
    expect(lines().filter((x) => x[0] === 'start').map((x) => x[2])).toEqual(['canonical', 'canonical']);
    // A small computer with libx264: one at a time, with the encoder Automatic picks.
    newLog();
    const small = target({ sdr: async () => ({ hardware: null }), load: async () => ({ cores: 8, freeBytes: 16 * GB }) });
    expect(await small.atOnce(VIDEO)).toBe(1);
    await small.render([segment('a'), segment('b')], 20, { progress: () => undefined }, new AbortController().signal);
    expect(mostAtOnce()).toBe(1);
    expect(lines().filter((x) => x[0] === 'start').map((x) => x[2])).toEqual(['libx264', 'libx264']);
    // Little free memory lowers the count on a big computer too.
    expect(await target({ load: async () => ({ cores: 32, freeBytes: 6 * GB }) }).atOnce(VIDEO)).toBe(2);
    expect(await target({ maxAtOnce: 1 }).atOnce(VIDEO)).toBe(1);
  });

  it('a hardware encoder that fails in the middle: that piece and the pieces it already wrote are encoded again in software, and the export finishes with one line', async () => {
    newLog();
    const said: string[] = [];
    let software = 0;
    // "c" is refused by the hardware encoder half way, twice (alone too); a and b are done by then.
    const steps = [segment('a', [], 10, 120), segment('b', [], 10, 120), segment('c', ['--fail', 'h264_nvenc'], 10, 900), segment('d', [], 10, 900), join3()];
    const seen: number[] = [];
    await target({ onSoftware: () => (software += 1) }, said).render(steps, 40, { progress: (f) => seen.push(f) }, new AbortController().signal);
    const l = lines();
    const ended = (name: string) => l.filter((x) => x[0] === 'done' && x[1] === name).map((x) => x[2]);
    // Every piece's last, finished encode is the software one: no file holds pieces of two encoders.
    for (const name of ['a', 'b', 'c', 'd']) expect(ended(name).pop(), name).toBe('libx264');
    expect(l.filter((x) => x[0] === 'failed').map((x) => x.slice(1, 3))).toEqual([['c', 'h264_nvenc'], ['c', 'h264_nvenc']]);
    // The join ran once, last.
    expect(l.filter((x) => x[1] === 'join').map((x) => x[0])).toEqual(['start', 'done']);
    expect(l[l.length - 1][1]).toBe('join');
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/h264_nvenc refused a segment while others ran beside it, so the segments now run one at a time/);
    expect(said[1]).toMatch(/^\[cutroom\] Export: h264_nvenc failed in the middle of the export, so its pieces are encoded again with libx264 \(.*the device was lost\)$/);
    expect(software).toBe(1);
    expect(seen[seen.length - 1]).toBe(40);
    expect(graphsLeft()).toEqual([]);
    // No stand-in is left running.
    for (const x of l.filter((y) => y[0] === 'start')) expect(alive(Number(x[3]))).toBe(false);
  }, 30_000);

  it('a piece that fails with the software encoder too (a full disk, a source that is gone): the export ends with that error, no finished piece is encoded twice and the card is not blamed', async () => {
    newLog();
    const said: string[] = [];
    let software = 0;
    // "c" fails whatever encodes it; a and b are done by then, and d runs beside it at first.
    const steps = [segment('a', [], 10, 120), segment('b', [], 10, 120), segment('c', ['--fail', 'any'], 10, 600), segment('d', [], 10, 600), join3()];
    await expect(target({ onSoftware: () => (software += 1) }, said).render(steps, 40, { progress: () => undefined }, new AbortController().signal)).rejects.toThrow(/ffmpeg failed: .*no space left on device/);
    const l = lines();
    const starts = (name: string) => l.filter((x) => x[0] === 'start' && x[1] === name).map((x) => x[2]);
    // c: beside others, alone, then alone in software. Every other piece ran once, with the hardware encoder.
    expect(starts('c')).toEqual(['h264_nvenc', 'h264_nvenc', 'libx264']);
    for (const name of ['a', 'b', 'd']) expect(starts(name), name).toEqual(['h264_nvenc']);
    expect(l.some((x) => x[1] === 'join')).toBe(false);
    // Only the line about running one at a time: nothing says the card's encoder failed.
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/now run one at a time/);
    expect(software).toBe(0);
    expect(graphsLeft()).toEqual([]);
    for (const x of l.filter((y) => y[0] === 'start')) expect(alive(Number(x[3]))).toBe(false);
  }, 30_000);

  it('a segment that cannot be built ends the export with its error: no retry, nothing in software', async () => {
    newLog();
    const said: string[] = [];
    const broken: RenderStep = {
      frames: 10,
      video: VIDEO,
      build: () => {
        throw new Error('The converted copy of "a.mov" does not hold the part a clip shows.');
      },
    };
    // Three run side by side; the fourth is built when "a" ends, and cannot be.
    const steps = [segment('a', [], 10, 150), segment('b', [], 10, 20_000), segment('c', [], 10, 20_000), broken, segment('e', [], 10, 150), join3()];
    const started = Date.now();
    await expect(target({}, said).render(steps, 50, { progress: () => undefined }, new AbortController().signal)).rejects.toThrow('The converted copy of "a.mov" does not hold the part a clip shows.');
    expect(Date.now() - started).toBeLessThan(10_000);
    const l = lines();
    // "b" and "c" were stopped, and nothing started after the error.
    expect(l.filter((x) => x[0] === 'start').map((x) => x[1]).sort()).toEqual(['a', 'b', 'c']);
    for (const x of l.filter((y) => y[0] === 'start')) expect(alive(Number(x[3]))).toBe(false);
    expect(said).toEqual([]);
    expect(graphsLeft()).toEqual([]);
  }, 30_000);

  it('a card out of encoder sessions: the refused piece is tried again alone, the rest run one at a time, and the hardware encoder is kept', async () => {
    newLog();
    const said: string[] = [];
    const alone = mkdtempSync(join(dir, 'alone-'));
    const extra = ['--alone', alone, '--fail-beside', 'h264_nvenc'];
    await target({}, said).render([segment('a', extra), segment('b', extra), segment('c', extra), join3()], 30, { progress: () => undefined }, new AbortController().signal);
    const l = lines();
    for (const name of ['a', 'b', 'c']) expect(l.filter((x) => x[0] === 'done' && x[1] === name).map((x) => x[2]), name).toEqual(['h264_nvenc']);
    expect(l.some((x) => x[2] === 'libx264')).toBe(false);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/h264_nvenc refused a segment while others ran beside it, so the segments now run one at a time \(.*OpenEncodeSessionEx failed/);
    expect(l.filter((x) => x[0] === 'failed')).toHaveLength(2);
  }, 30_000);

  it('a software encode that fails ends the export with that one error, after every other ffmpeg stopped', async () => {
    newLog();
    const t = target({ sdr: async () => ({ hardware: null }) });
    const steps = [segment('a', [], 10, 5000), segment('b', ['--fail', 'libx264'], 10, 200), segment('c', [], 10, 5000), join3()];
    const started = Date.now();
    await expect(t.render(steps, 30, { progress: () => undefined }, new AbortController().signal)).rejects.toThrow(/ffmpeg failed: .*the device was lost/);
    expect(Date.now() - started).toBeLessThan(4500);
    const l = lines();
    for (const x of l.filter((y) => y[0] === 'start')) expect(alive(Number(x[3])), x[1]).toBe(false);
    // The join never ran, and nothing is left of the graphs.
    expect(l.some((x) => x[1] === 'join')).toBe(false);
    expect(graphsLeft()).toEqual([]);
  }, 30_000);

  it('cancel stops every ffmpeg that runs and starts no other', async () => {
    newLog();
    const stop = new AbortController();
    const steps = [...['a', 'b', 'c', 'd', 'e', 'f'].map((s) => segment(s, [], 10, 20_000)), join3()];
    const run = target().render(steps, 60, { progress: () => undefined }, stop.signal);
    await new Promise((r) => setTimeout(r, 700));
    stop.abort();
    await expect(run).rejects.toThrow('Export canceled.');
    const l = lines();
    const starts = l.filter((x) => x[0] === 'start');
    expect(starts).toHaveLength(3);
    for (const x of starts) expect(alive(Number(x[3])), x[1]).toBe(false);
    expect(graphsLeft()).toEqual([]);
    // Canceled before it began: nothing runs at all.
    newLog();
    await expect(target().render(steps, 60, { progress: () => undefined }, stop.signal)).rejects.toThrow('Export canceled.');
    expect(lines()).toEqual([]);
    // Canceled while the pool asks for this computer's numbers (after its own look at the signal): nothing runs either.
    newLog();
    const late = new AbortController();
    const asked = target({
      load: async () => {
        late.abort();
        return big();
      },
    });
    await expect(asked.render(steps, 60, { progress: () => undefined }, late.signal)).rejects.toThrow('Export canceled.');
    expect(lines()).toEqual([]);
  }, 30_000);

  it('a stalled segment and an export past its time stop all of them with that error, and no software retry is made', async () => {
    newLog();
    const said: string[] = [];
    const stalled = target({ stallMs: 500 }, said).render([segment('a', ['--hang'], 10, 400), segment('b', [], 10, 20_000)], 20, { progress: () => undefined }, new AbortController().signal);
    await expect(stalled).rejects.toThrow('ffmpeg stopped making progress; the export was stopped.');
    for (const x of lines().filter((y) => y[0] === 'start')) expect(alive(Number(x[3])), x[1]).toBe(false);
    expect(lines().some((x) => x[2] === 'libx264')).toBe(false);
    newLog();
    const late = target({ timeoutMs: 600 }, said).render([segment('a', [], 10, 20_000), segment('b', [], 10, 20_000), segment('c', [], 10, 20_000), segment('d', [], 10, 20_000)], 40, { progress: () => undefined }, new AbortController().signal);
    await expect(late).rejects.toThrow('The export took too long and was stopped.');
    const l = lines();
    for (const x of l.filter((y) => y[0] === 'start')) expect(alive(Number(x[3])), x[1]).toBe(false);
    // The fourth never started, and nothing was tried in software.
    expect(l.filter((x) => x[0] === 'start')).toHaveLength(3);
    expect(said).toEqual([]);
  }, 30_000);
});
