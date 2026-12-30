import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CUT_SOUND_RATE, Editor, PROJECT_SCHEMA, checkPacing, cutSoundAsks, emptyDoc, type CommandBody, type CutSoundAsk, type MediaItem, type ProjectFile } from '../../src/core';
import { toFrames } from '../../src/api/time';
import { PLAN_TOOLS } from '../../src/agent/chatAccess';
import { LOOK_CACHE_RESULTS, LOOK_DEFAULT_FRAMES, LOOK_MAX_CUTS, LOOK_MAX_FRAMES, LOOK_TIMELINE_FRAMES, LOOK_TIMELINE_MAX_FRAMES, ONE_DECODER_PIXELS, areaIn, decodersFor, failureNotes, findMedia, lookAtFootage, pruneLooks, type LookRequest, type LookResult } from '../../src/agent/footage';
import { CUT_LOUD_DB, cutFrames, cutLevelAsks, cutReport, timelineCuts } from '../../src/agent/footageCuts';
import { CUT_SIDE_TILES, SHEET_MAX_PIXELS, SHEET_MAX_SIDE, composeCutSheet, composeSheet, cutSheetLayout, cutTilePlace, drawLabel, flatten, frameOnScreen, fullSize, imageTokens, labelWidth, planSheets, sampleTimes, sheetLayout, tilePlace, timeLabel } from '../../src/agent/footageSheet';
import { LOOK_TOOL, MAX_LOOK_CHARS, cutsText, lookText } from '../../src/agent/lookTool';
import { renderPreview, type PreviewEnv } from '../../src/agent/preview';
import { MAX_PROJECT_CHARS } from '../../src/agent/projectText';
import { AgentService, MAX_WAITING_LOOKS } from '../../src/agent/service';
import { TOOLS, type ToolEnv } from '../../src/agent/tools';
import { allowToolOverride, findTool } from '../../src/main/ffprobe';
import { probeMediaFile } from '../../src/main/heif';
import { CutSoundReader } from '../../src/main/cutSound';
import { JobQueue } from '../../src/main/jobQueue';
import { fileStamp } from '../../src/main/mediaAccess';
import { pickToneMapPath } from '../../src/main/tonemap';
import { makeHdrClip } from './hdrClips';

/**
 * look_at_footage (src/agent/footage.ts, footageSheet.ts, lookTool.ts): contact sheets and single
 * frames of a media file or a timeline. The test clips carry each frame's number in the picture
 * (eight bars, one per bit), so every test can tell which frame came back.
 */

const hasFfmpeg = Boolean(findTool('ffmpeg')) && spawnSync('ffmpeg', ['-version']).status === 0;
const W = 320;
const H = 180;
let dir = '';
let looks = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-look-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Frame `n` as RGB: the bits of n + 1 as eight bars, the highest on the left (so a black picture is no frame). */
function codedFrame(n: number, w = W, h = H): Buffer {
  const out = Buffer.alloc(w * h * 3);
  for (let x = 0; x < w; x += 1) {
    const on = ((n + 1) >> (7 - Math.floor((x * 8) / w))) & 1;
    if (on) for (let y = 0; y < h; y += 1) out.fill(255, (y * w + x) * 3, (y * w + x) * 3 + 3);
  }
  return out;
}

/** The frame number in a picture (RGB): -1 for black. `down`: the bars run down the picture (a turned file), the highest bit at the top or, `flip`, at the bottom. */
function frameIn(rgb: Buffer, width: number, x0: number, y0: number, w: number, h: number, turned: 'no' | 'down' | 'up' = 'no'): number {
  let v = 0;
  for (let b = 0; b < 8; b += 1) {
    const along = (b + 0.5) / 8;
    const x = turned === 'no' ? x0 + Math.floor(along * w) : x0 + Math.floor(w / 2);
    const y = turned === 'no' ? y0 + Math.floor(h / 2) : y0 + Math.floor((turned === 'down' ? along : 1 - along) * h);
    if (rgb[(y * width + x) * 3 + 1] > 128) v |= 1 << (7 - b);
  }
  return v - 1;
}

function ffmpeg(args: string[], input?: Buffer): Buffer {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, timeout: 120_000, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`ffmpeg failed (status ${r.status}, signal ${r.signal}, ${r.error?.message ?? 'no spawn error'}): ${String(r.stderr).slice(-600)}`);
  return r.stdout as Buffer;
}

/** A clip of coded frames. `gop`: frames between key frames (long: a seek must decode up to the frame). */
function makeClip(name: string, frames: number, o: { fps?: number; gop?: number; sound?: boolean; filter?: string; out?: string[] } = {}): string {
  const file = join(dir, name);
  const fps = o.fps ?? 30;
  const raw = Buffer.concat(Array.from({ length: frames }, (_, n) => codedFrame(n)));
  ffmpeg(
    [
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(fps), '-i', 'pipe:0',
      ...(o.sound ? ['-f', 'lavfi', '-i', `sine=f=440:r=48000:d=${frames / fps}`] : []),
      ...(o.filter ? ['-vf', o.filter] : []),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '12', '-preset', 'veryfast', '-g', String(o.gop ?? 250), '-bf', '2',
      ...(o.sound ? ['-c:a', 'aac', '-shortest'] : []),
      ...(o.out ?? []),
      file,
    ],
    raw,
  );
  return file;
}

/** A JPEG as RGB. */
function decode(jpeg: Buffer, width: number, height: number): Buffer {
  const file = join(dir, `decode-${(looks += 1)}.jpg`);
  writeFileSync(file, jpeg);
  const rgb = ffmpeg(['-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  rmSync(file);
  expect(rgb.length).toBe(width * height * 3);
  return rgb;
}

/** A project with these files in Media (probed as the app probes them), 320x180 at 30. */
async function project(files: Record<string, string>): Promise<Editor> {
  const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('Look', { defaultTracks: false }), history: [] });
  const exec = (body: CommandBody) => ed.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
  exec({ type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } });
  for (const [id, path] of Object.entries(files)) {
    const r = existsSync(path) ? await probeMediaFile(path) : null;
    const media: MediaItem = { id, path, name: path.split('/').pop()!, kind: r?.kind ?? 'video', probe: r?.probe ?? { durationSec: 3, hasVideo: true, hasAudio: false, width: W, height: H, fps: 30 }, proxy: null };
    exec({ type: 'addMedia', media });
  }
  return ed;
}

const env = (over: Partial<PreviewEnv> = {}): PreviewEnv => ({ dir: join(dir, 'looks'), queue: new JobQueue(2), resolveMedia: async (p) => (existsSync(p) ? p : null), stamp: fileStamp, ...over });
const look = (ed: Editor, req: LookRequest, e: PreviewEnv = env()) => lookAtFootage(ed.toFile(), req, e);
const message = async (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => (e as Error).message);
/** The frame numbers in a result's sheets, in order. */
function framesShown(r: LookResult, aspect = W / H): number[] {
  const count = r.pictures.reduce((n, p) => n + p.frames.length, 0);
  const layout = planSheets(aspect, count).layout;
  return r.pictures.flatMap((p) => {
    const rgb = decode(p.jpeg, p.width, p.height);
    return p.frames.map((_, i) => {
      const at = tilePlace(layout, i);
      return frameIn(rgb, p.width, at.x, at.y, layout.tileW, layout.tileH);
    });
  });
}
const meanDiff = (a: Buffer, b: Buffer) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

describe('the sheet (footageSheet.ts)', () => {
  it('fits what a model sees without being scaled down, for every shape, and one answer fits an agent\'s limit for a tool result', () => {
    for (const aspect of [16 / 9, 9 / 16, 1, 4 / 3, 3 / 4, 2.39, 4, 0.25, 12, 0.01]) {
      for (const count of [2, 7, 12, LOOK_DEFAULT_FRAMES, LOOK_MAX_FRAMES]) {
        const plan = planSheets(aspect, count);
        const l = plan.layout;
        expect(Math.max(l.width, l.height), `${aspect} ${count}`).toBeLessThanOrEqual(SHEET_MAX_SIDE);
        expect(l.width * l.height).toBeLessThanOrEqual(SHEET_MAX_PIXELS);
        expect(l.tileW % 2 + l.tileH % 2).toBe(0);
        expect(plan.perSheet * plan.sheets).toBeGreaterThanOrEqual(count);
        // A tile is large enough to tell who is in it: its long side is at least 280 px for the usual shapes.
        if (aspect >= 0.5 && aspect <= 2) expect(Math.max(l.tileW, l.tileH)).toBeGreaterThanOrEqual(280);
        // The whole answer: every sheet at about width x height / 750 tokens, and the text at its limit.
        const tokens = plan.sheets * imageTokens(l.width, l.height) + Math.ceil(MAX_LOOK_CHARS / 3);
        expect(tokens, `${aspect} ${count}`).toBeLessThan(25_000 * 0.5);
      }
    }
    // The defaults: a 16:9 file is 15 frames a sheet (3 across, 5 down, tiles 346 x 194), so 30 frames are two sheets of about 1,500 tokens.
    const wide = planSheets(16 / 9, LOOK_DEFAULT_FRAMES);
    expect([wide.layout.cols, wide.layout.tileW, wide.layout.tileH, wide.perSheet, wide.sheets]).toEqual([3, 346, 194, 15, 2]);
    expect(imageTokens(wide.layout.width, wide.layout.height)).toBeLessThan(1600);
    expect(planSheets(16 / 9, LOOK_MAX_FRAMES).sheets).toBe(3);
    expect(MAX_LOOK_CHARS).toBeLessThan(MAX_PROJECT_CHARS);
    // One frame alone: as large as a model sees, never larger than the file.
    expect(fullSize(3840, 2160)).toEqual({ width: 1428, height: 804 });
    expect(fullSize(1080, 1920)).toEqual({ width: 804, height: 1428 });
    expect(fullSize(320, 180)).toEqual({ width: 320, height: 180 });
    expect(fullSize(8000, 100).width).toBe(1568);
  });

  it('the frames of a range: every frame when they fit, else evenly spread; each label is a time the API reads back to that frame', () => {
    const every = sampleTimes(30, 60, 30, 30);
    expect(every.map((s) => s.frame)).toEqual(Array.from({ length: 30 }, (_, i) => 30 + i));
    expect(every[1].label).toBe('0:01.033');
    for (const [from, to, count, fps] of [[0, 9000, 30, 30], [0, 8995, 30, 29.97], [100, 460, 12, 30], [0, 17982, 60, 59.94], [0, 100, 24, 24], [7, 8, 30, 30], [0, 400_000, 60, 30]] as const) {
      const s = sampleTimes(from, to, count, fps);
      expect(s.length).toBeLessThanOrEqual(count);
      expect(s.length).toBeGreaterThan(0);
      expect(s[0].frame).toBe(from);
      for (const [i, x] of s.entries()) {
        expect(x.frame).toBeGreaterThanOrEqual(from);
        expect(x.frame).toBeLessThan(to);
        if (i) expect(x.frame).toBeGreaterThan(s[i - 1].frame);
        // What is printed under the tile, read back as a time string, is that frame.
        expect(toFrames(x.label, fps, 'at'), `${x.label} at ${fps}`).toBe(x.frame);
      }
    }
    // A wide look has plain labels.
    expect(sampleTimes(0, 9000, 30, 30).slice(0, 3).map((s) => s.label)).toEqual(['0:00', '0:10', '0:20']);
    expect(timeLabel(3725.5, 1)).toBe('1:02:05.5');
    expect(timeLabel(59.96, 1)).toBe('1:00.0');
  });

  it('labels are drawn from a built-in digit font (no ffmpeg text filter), see-through parts become a checkerboard', () => {
    const w = labelWidth('0:12.5');
    const a = Buffer.alloc(w * 14 * 3);
    drawLabel(a, w, 0, 0, '0:12.5');
    const lit = (buf: Buffer) => buf.reduce((n, v) => n + (v > 128 ? 1 : 0), 0);
    expect(lit(a)).toBeGreaterThan(300);
    // Each character has its own shape: no two of them draw the same pixels.
    const shapes = new Set([...'0123456789:.'].map((ch) => {
      const b = Buffer.alloc(12 * 14 * 3);
      drawLabel(b, 12, 0, 0, ch);
      return b.toString('hex');
    }));
    expect(shapes.size).toBe(12);
    // A character it does not have is left out, never a crash; a label past the edge is cut.
    drawLabel(a, w, w - 4, 0, '88x');
    const rgba = Buffer.from([10, 20, 30, 255, 200, 200, 200, 0, 9, 9, 9, 255, 9, 9, 9, 255]);
    const flat = flatten(rgba, 2);
    expect(flat.seeThrough).toBe(true);
    expect([...flat.rgb.subarray(0, 3)]).toEqual([10, 20, 30]);
    expect(flat.rgb[3]).toBe(flat.rgb[4]);
    expect(flatten(Buffer.from([1, 2, 3, 255]), 1).seeThrough).toBe(false);
    // A frame that could not be read leaves its place empty, with its label.
    const layout = sheetLayout(16 / 9, 2);
    const sheet = composeSheet(layout, [{ rgb: null, label: '0:01' }, { rgb: Buffer.alloc(layout.tileW * layout.tileH * 3, 255), label: '0:02' }]);
    expect(sheet.rgb.length).toBe(sheet.width * sheet.height * 3);
    const second = tilePlace(layout, 1);
    expect(sheet.rgb[((second.y + 5) * sheet.width + second.x + 5) * 3]).toBe(255);
  });
});

describe('finding the file', () => {
  it('by id, or by exact name; a name two files share, a near name and an unknown one each say what to pass', async () => {
    const ed = await project({ a: '/x/one/take.mov', b: '/x/two/take.mov', c: '/x/Other.MOV' });
    const doc = ed.doc;
    expect(findMedia(doc, 'a').id).toBe('a');
    expect(findMedia(doc, 'Other.MOV').id).toBe('c');
    expect(() => findMedia(doc, 'take.mov')).toThrow(/2 files in Media are named "take.mov". Pass the id of the one you mean: "a" \(video, 3 s\), "b" \(video, 3 s\)\./);
    expect(() => findMedia(doc, 'other.mov')).toThrow(/No file in Media is named exactly "other.mov". Did you mean "Other.MOV" \(id "c"\)\?/);
    expect(() => findMedia(doc, 'nope')).toThrow(/No file in Media has the id or name "nope". Media has: "take.mov" \(id "a"\), "take.mov" \(id "b"\), "Other.MOV" \(id "c"\)\./);
    expect(() => findMedia({ media: [] }, 'x')).toThrow(/Media is empty/);
    // A hostile name comes back cleaned and short, never as it is.
    const long = await project({ a: `/x/${'n'.repeat(390)}.mov` });
    expect(() => findMedia(long.doc, 'zzz')).toThrow(/n{20}/);
    expect(await message(Promise.resolve().then(() => findMedia(long.doc, 'zzz')))).not.toMatch(/n{120}/);
  });
});

describe.skipIf(!hasFfmpeg)('looking at a media file', () => {
  let clip = '';
  let ed: Editor;
  beforeAll(async () => {
    // 90 frames with one key frame: every frame after the first needs the ones before it.
    clip = makeClip('coded.mp4', 90, { gop: 300, sound: true });
    ed = await project({ m1: clip });
  }, 60_000);

  it('with only `media`: the whole file as a sheet, each frame the one its time names, with the file\'s times and how to go on', async () => {
    const r = await look(ed, { media: 'coded.mp4' });
    expect(r.media).toMatchObject({ id: 'm1', name: 'coded.mp4', kind: 'video', width: W, height: H, fps: 30 });
    expect(r.single).toBe(false);
    expect(r.everyFrame).toBe(false);
    const frames = r.pictures.flatMap((p) => p.frames);
    expect(frames).toHaveLength(LOOK_DEFAULT_FRAMES);
    expect(r.pictures).toHaveLength(2);
    // Each tile shows the frame on screen at the time its label says.
    const secondsOf = (label: string) => label.split(':').reduce((n, part) => n * 60 + Number(part), 0);
    expect(framesShown(r)).toEqual(frames.map((f) => frameOnScreen(secondsOf(f.at), 30)));
    expect(frames[0].at).toBe('0:00.00');
    expect(frames.at(-1)!.at).toBe('0:02.90');
    for (const p of r.pictures) {
      expect(p.jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
      expect(Math.max(p.width, p.height)).toBeLessThanOrEqual(SHEET_MAX_SIDE);
      expect(p.jpeg.length).toBeLessThan(900_000);
    }
    const text = JSON.parse(lookText(r)) as { shows: string; times: string; next: string; notes: string[]; pictures: { frames: { at: string }[] }[] };
    expect(text.shows).toBe('30 frames from 0:00 to 0:03, one every 0.1 s, in reading order, each with its time under it.');
    expect(text.times).toContain('File time');
    expect(text.times).toContain('cutroom.addClip({ media: "m1", start, in: "0:00.00", out: "0:02.90" })');
    expect(text.next).toContain('{ media: "m1", from: "0:00.00", to: "0:00.10" }');
    expect(text.notes.join(' ')).toContain('no transcript yet');
    expect(text.pictures.map((p) => p.frames.length)).toEqual([15, 15]);
  }, 60_000);

  it('a short range shows every frame, and the time is printed under each tile', async () => {
    const r = await look(ed, { media: 'm1', from: '1s', to: '2s' });
    expect(r.everyFrame).toBe(true);
    expect(framesShown(r)).toEqual(Array.from({ length: 30 }, (_, i) => 30 + i));
    expect(JSON.parse(lookText(r)).shows).toBe('Every frame from 0:01 to 0:02: 30 frames, in reading order, each with its time under it.');
    // The label under the seventh tile is its time, in the built-in font.
    const layout = planSheets(W / H, 30).layout;
    const p = r.pictures[0];
    const rgb = decode(p.jpeg, p.width, p.height);
    const label = p.frames[6].at;
    expect(label).toBe('0:01.200');
    const w = labelWidth(label);
    const want = Buffer.alloc(w * 14 * 3);
    drawLabel(want, w, 0, 0, label);
    const at = tilePlace(layout, 6);
    let same = 0;
    for (let y = 0; y < 14; y += 1) for (let x = 0; x < w; x += 1) if (rgb[((at.y + layout.tileH + 2 + y) * p.width + at.x + 2 + x) * 3 + 1] > 128 === want[(y * w + x) * 3] > 128) same += 1;
    expect(same / (w * 14)).toBeGreaterThan(0.97);
    // Numbers are frames at the project's rate, as everywhere in the API.
    expect(framesShown(await look(ed, { media: 'm1', from: 45, to: 48 }))).toEqual([45, 46, 47]);
  }, 60_000);

  it('one frame is exactly the frame a full decode gives, full size', async () => {
    for (const n of [0, 1, 44, 89]) {
      const r = await look(ed, { media: 'm1', at: n });
      expect(r.single).toBe(true);
      expect(r.pictures).toHaveLength(1);
      const p = r.pictures[0];
      expect([p.width, p.height]).toEqual([W, H]);
      const got = decode(p.jpeg, W, H);
      expect(frameIn(got, W, 0, 0, W, H)).toBe(n);
      // Decoded from the first frame on, without any seek.
      const full = ffmpeg(['-i', clip, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
      expect(meanDiff(got, full), `frame ${n}`).toBeLessThan(3);
      expect(p.frames[0].at).toBe(timeLabel(n / 30, 3));
    }
    // A time between two frames is the frame shown then; the answer says which.
    const between = await look(ed, { media: 'm1', at: '1.51s' });
    expect(frameIn(decode(between.pictures[0].jpeg, W, H), W, 0, 0, W, H)).toBe(45);
    expect(JSON.parse(lookText(between)).shows).toBe('One frame at 0:01.510, 320x180.');
  }, 60_000);

  it('the words said from each frame to the next come with it, and the answer stays under its size with any transcript', async () => {
    const file = ed.toFile();
    const words: [string, number, number][] = Array.from({ length: 30 }, (_, i) => [`w${i}`, i * 0.1, i * 0.1 + 0.05]);
    file.doc.transcripts = [{ mediaId: 'm1', covered: [[0, 3]], words, language: 'en', model: 'test', createdAt: '2026-01-01T00:00:00Z' } as NonNullable<ProjectFile['doc']['transcripts']>[number]];
    const r = await lookAtFootage(file, { media: 'm1', frames: 3 }, env());
    expect(r.pictures[0].frames.map((f) => f.words?.join(' '))).toEqual(['w0 w1 w2 w3 w4 w5 w6 w7 w8 w9', 'w10 w11 w12 w13 w14 w15 w16 w17 w18 w19', 'w20 w21 w22 w23 w24 w25 w26 w27 w28 w29']);
    expect(r.notes.join(' ')).not.toContain('no transcript');
    expect(r.notes.join(' ')).not.toContain('voice without words');
    // Voice the transcript has no words for is named when the part looked at holds it.
    file.doc.transcripts[0].unheard = [[1.2, 1.9]];
    const voiced = await lookAtFootage(file, { media: 'm1', frames: 3 }, env());
    expect(voiced.notes).toContain('Voice without words: 1.2–1.9 s; listen or look there (the words listed there are not all that is said).');
    expect((await lookAtFootage(file, { media: 'm1', from: '2s', to: '2.9s', frames: 3 }, env())).notes.join(' ')).not.toContain('oice without words');
    const one = await lookAtFootage(file, { media: 'm1', at: '1.5s' }, env());
    expect(one.pictures[0].frames[0].words).toEqual(words.slice(0, 30).filter((w) => w[1] >= -0.5 && w[1] < 3.5).map((w) => w[0]));
    // A very wordy file: the words are cut, then left out, and the answer says so.
    const wordy: LookResult = { ...r, pictures: Array.from({ length: 4 }, () => ({ ...r.pictures[0], frames: Array.from({ length: 15 }, (_, i) => ({ at: `0:0${i % 10}`, seconds: i, words: Array.from({ length: 300 }, (_, k) => `word${k}`) })) })) };
    const text = lookText(wordy);
    expect(text.length).toBeLessThanOrEqual(MAX_LOOK_CHARS);
    expect(text).toContain('word15 ...');
    expect(lookText(wordy, 5000)).toContain('word3 ...');
    expect(lookText(wordy, 5000)).not.toContain('word4 ');
    const tiny = lookText(wordy, 3000);
    expect(tiny).toContain('The words are left out here');
    expect(tiny).not.toContain('word1');
  }, 60_000);

  it('mistakes are answered with what to do: sound only, a missing file, both at and a range, a time past the end, too many frames', async () => {
    const tone = join(dir, 'tone.wav');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=1', tone]);
    const junk = join(dir, 'junk.mp4');
    writeFileSync(junk, 'not a video at all');
    const p = await project({ m1: clip, snd: tone, gone: join(dir, 'gone.mp4'), junk });
    expect(await message(look(p, { media: 'junk' }))).toMatch(/^"junk.mp4" could not be read \(/);
    expect(await message(look(p, { media: 'snd' }))).toMatch(/"tone.wav" is sound only: it has no picture to look at\./);
    expect(await message(look(p, { media: 'gone' }))).toMatch(/"gone.mp4" is missing or not trusted, so it cannot be looked at\./);
    // A file the host does not allow is never read, whatever is at its path.
    expect(await message(look(p, { media: 'm1' }, env({ resolveMedia: async () => null })))).toMatch(/missing or not trusted/);
    expect(await message(look(p, { media: 'm1', at: 3, from: 1 }))).toMatch(/Pass either at \(one frame, full size\) or from and to/);
    expect(await message(look(p, { media: 'm1', at: '10s' }))).toMatch(/at is past the end: "coded.mp4" is 0:03 long/);
    expect(await message(look(p, { media: 'm1', from: '2s', to: '1s' }))).toMatch(/to must be after from/);
    expect(await message(look(p, { media: 'm1', from: 'soon' }))).toMatch(/from/);
    expect(await message(look(p, { media: 'm1', frames: 0 }))).toMatch(/frames must be a whole number from 1 to 60/);
    expect(await message(look(p, { media: 'm1', timeline: 'main' }))).toMatch(/Pass either media .* or timeline/);
    const many = await look(p, { media: 'm1', frames: 500 });
    expect(many.pictures.flatMap((x) => x.frames)).toHaveLength(LOOK_MAX_FRAMES);
    expect(many.notes[0]).toMatch(/One call shows at most 60 frames of a file/);
    // An end past the file's is the file's end.
    expect((await look(p, { media: 'm1', from: '2.9s', to: '99s' })).pictures[0].frames.map((f) => f.at)).toEqual(['0:02.900', '0:02.933', '0:02.967']);
  }, 60_000);

  it('kept pictures: the same look again reads no frame; a changed file is read again; only the newest results stay', async () => {
    const copy = makeClip('kept.mp4', 12);
    const p = await project({ k: copy });
    const cache = join(dir, 'kept');
    let jobs = 0;
    const queue = new JobQueue(2);
    const counting = { add: ((...a: Parameters<JobQueue['add']>) => ((jobs += 1), queue.add(...a))) as JobQueue['add'] } as JobQueue;
    const e = env({ dir: cache, queue: counting });
    const first = await look(p, { media: 'k', frames: 4 }, e);
    expect(jobs).toBe(1);
    const again = await look(p, { media: 'k', frames: 4 }, e);
    expect(jobs).toBe(1);
    expect(again.pictures[0].jpeg.equals(first.pictures[0].jpeg)).toBe(true);
    expect(again.pictures[0].frames).toEqual(first.pictures[0].frames);
    // Other frames, or the file changed on disk: new pictures.
    await look(p, { media: 'k', frames: 5 }, e);
    expect(jobs).toBe(2);
    utimesSync(copy, new Date(2001, 0, 1), new Date(2001, 0, 1));
    await look(p, { media: 'k', frames: 4 }, e);
    expect(jobs).toBe(3);
    // Nothing but whole results is left behind (no work files).
    expect(readdirSync(cache).filter((n) => !/^look-[0-9a-f]{32}(\.json|-\d+\.jpg)$/.test(n))).toEqual([]);
    expect(readdirSync(cache).filter((n) => n.endsWith('.json'))).toHaveLength(3);
    // The limit: the newest stay, with their pictures; previews and fresh work files are not touched, stale work files go.
    writeFileSync(join(cache, 'preview-keep.mp4'), 'x');
    writeFileSync(join(cache, 'look-work-fresh.rgb'), 'x');
    writeFileSync(join(cache, 'look-work-stale.rgb'), 'x');
    utimesSync(join(cache, 'look-work-stale.rgb'), new Date(2001, 0, 1), new Date(2001, 0, 1));
    for (let i = 0; i < LOOK_CACHE_RESULTS + 6; i += 1) {
      const key = i.toString(16).padStart(32, '0');
      writeFileSync(join(cache, `look-${key}.json`), '{"pictures":[],"notes":[]}');
      writeFileSync(join(cache, `look-${key}-0.jpg`), 'x');
      utimesSync(join(cache, `look-${key}.json`), new Date(2002, 0, 1 + i), new Date(2002, 0, 1 + i));
    }
    await pruneLooks(cache);
    const left = readdirSync(cache);
    expect(left.filter((n) => n.endsWith('.json'))).toHaveLength(LOOK_CACHE_RESULTS);
    expect(left.filter((n) => n.endsWith('.jpg'))).toHaveLength(LOOK_CACHE_RESULTS);
    expect(left).toContain('preview-keep.mp4');
    expect(left).toContain('look-work-fresh.rgb');
    expect(left).not.toContain('look-work-stale.rgb');
    // The oldest made-up results went first; the three real ones (newest) stayed.
    expect(left).not.toContain(`look-${'0'.padStart(32, '0')}.json`);
    await pruneLooks(cache, 2);
    expect(readdirSync(cache).filter((n) => n.endsWith('.json'))).toHaveLength(2);
    expect(LOOK_CACHE_RESULTS).toBeLessThanOrEqual(32);
  }, 60_000);

  it('a canceled look stops at once and keeps nothing', async () => {
    const cache = join(dir, 'canceled');
    const before = new AbortController();
    before.abort();
    expect(await message(look(ed, { media: 'm1' }, env({ dir: cache, signal: before.signal })))).toMatch(/canceled/);
    const during = new AbortController();
    const started = Date.now();
    const running = message(look(ed, { media: 'm1', frames: 60 }, env({ dir: cache, signal: during.signal })));
    setTimeout(() => during.abort(), 60);
    expect(await running).toMatch(/canceled/);
    expect(Date.now() - started).toBeLessThan(5000);
    // (A moment for the stopped ffmpeg's files.)
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(cache) ? readdirSync(cache) : []).toEqual([]);
  }, 60_000);
});

describe.skipIf(!hasFfmpeg)('every kind of file', () => {
  afterEach(() => {
    delete process.env.CUTROOM_TONEMAP;
    allowToolOverride(false);
  });

  it('a file whose frames are not evenly spaced: each time shows the picture on screen then', async () => {
    // The first 30 frames at 30 a second, the next 30 at 10 a second.
    const vfr = makeClip('vfr.mp4', 60, { filter: "setpts='if(lt(N,30),N,30+(N-30)*3)'", out: ['-fps_mode', 'vfr'] });
    const p = await project({ v: vfr });
    const shown = async (at: string) => {
      const r = await look(p, { media: 'v', at });
      const pic = r.pictures[0];
      return frameIn(decode(pic.jpeg, pic.width, pic.height), pic.width, 0, 0, pic.width, pic.height);
    };
    expect(await shown('0.5s')).toBe(15);
    expect(await shown('1s')).toBe(30);
    // Between two pictures that are far apart: the earlier one, still on screen.
    expect(await shown('1.25s')).toBe(32);
    expect(await shown('2.55s')).toBe(45);
    expect(await shown('3.75s')).toBe(57);
    const sheet = await look(p, { media: 'v', frames: 8 });
    const got = framesShown(sheet);
    expect(got).toHaveLength(8);
    expect(got[0]).toBe(0);
    for (let i = 1; i < got.length; i += 1) expect(got[i]).toBeGreaterThan(got[i - 1]);
  }, 60_000);

  it('a turned phone clip is shown upright, in its upright shape', async () => {
    const flat = makeClip('flat.mp4', 6);
    const turned = join(dir, 'turned.mp4');
    ffmpeg(['-display_rotation:v:0', '90', '-i', flat, '-c', 'copy', turned]);
    const p = await project({ t: turned });
    const r = await look(p, { media: 't', at: 3 });
    expect(r.media).toMatchObject({ width: H, height: W });
    const pic = r.pictures[0];
    expect([pic.width, pic.height]).toEqual([H, W]);
    const rgb = decode(pic.jpeg, H, W);
    // The bars now run down the picture: the frame number reads along its height.
    expect([frameIn(rgb, H, 0, 0, H, W, 'down'), frameIn(rgb, H, 0, 0, H, W, 'up')]).toContain(3);
    // A sheet of it has upright tiles.
    const sheet = await look(p, { media: 't' });
    const layout = planSheets(H / W, 6).layout;
    expect(layout.tileH).toBeGreaterThan(layout.tileW);
    expect(sheet.pictures[0].frames).toHaveLength(6);
  }, 60_000);

  it('a video of one frame, an odd-sized one, and a still picture with see-through parts', async () => {
    const one = makeClip('one.mp4', 1);
    const odd = join(dir, 'odd.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=318x106:r=25:d=0.4', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', odd]);
    const png = join(dir, 'see.png');
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=red@0.0:s=64x40,format=rgba', '-frames:v', '1', png]);
    const p = await project({ one, odd, png });
    const single = await look(p, { media: 'one' });
    expect(single.single).toBe(true);
    expect(frameIn(decode(single.pictures[0].jpeg, W, H), W, 0, 0, W, H)).toBe(0);
    expect(JSON.parse(lookText(single)).shows).toBe('One frame at 0:00.000, 320x180.');
    const strip = await look(p, { media: 'odd' });
    expect(strip.pictures[0].frames).toHaveLength(10);
    expect(strip.everyFrame).toBe(true);
    const still = await look(p, { media: 'png', at: '5s' });
    expect(still.media).toMatchObject({ kind: 'image', width: 64, height: 40 });
    expect(still.single).toBe(true);
    expect([still.pictures[0].width, still.pictures[0].height]).toEqual([64, 40]);
    expect(still.notes).toContain('See-through parts are drawn as a gray checkerboard.');
    const text = JSON.parse(lookText(still)) as { shows: string; times: string; next?: string };
    expect(text.shows).toBe('The picture, 64x40.');
    expect(text.times).toBe('A still picture has no time.');
    expect(text.next).toContain('area: { x, y, width, height }');
  }, 60_000);

  it('HDR footage goes through the app\'s tone map; without one it is still shown, and the answer says its colors are off', async () => {
    const hlg = join(dir, 'hlg.mov');
    makeHdrClip(hlg, { transfer: 'hlg', frames: 12, width: 480, height: 270 });
    const p = await project({ h: hlg });
    const gray = (r: LookResult, x: number) => {
      const pic = r.pictures[0];
      const rgb = decode(pic.jpeg, pic.width, pic.height);
      const i = (Math.floor(pic.height * 0.9) * pic.width + Math.floor(x * (pic.width - 1))) * 3;
      return (rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3;
    };
    if (await pickToneMapPath()) {
      const r = await look(p, { media: 'h', at: 3 }, env({ dir: join(dir, 'hdr-a') }));
      expect(r.media).toMatchObject({ hdr: true });
      expect(r.notes.join(' ')).not.toContain('HDR');
      // The gray ramp at the bottom runs from black to white in SDR.
      expect(gray(r, 0)).toBeLessThan(70);
      expect(gray(r, 0.98)).toBeGreaterThan(200);
      const sheet = await look(p, { media: 'h', frames: 4 }, env({ dir: join(dir, 'hdr-a') }));
      expect(sheet.pictures[0].frames).toHaveLength(4);
    }
    allowToolOverride(true);
    process.env.CUTROOM_TONEMAP = 'none';
    expect(await pickToneMapPath()).toBeNull();
    const flat = await look(p, { media: 'h', at: 3 }, env({ dir: join(dir, 'hdr-b') }));
    expect(flat.pictures).toHaveLength(1);
    expect(flat.notes.join(' ')).toMatch(/This file is HDR, and this computer's ffmpeg has no HDR to SDR conversion .* Judge what is in the picture, not its color or exposure\./);
    expect(gray(flat, 0.98)).toBeGreaterThan(gray(flat, 0));
  }, 120_000);
});

describe.skipIf(!hasFfmpeg)('looking at a timeline', () => {
  let ed: Editor;
  beforeAll(async () => {
    const clip = makeClip('line.mp4', 90, { sound: true });
    ed = await project({ m1: clip });
    const exec = (body: CommandBody) => ed.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
    // Frames 0 to 59 of the file, a gap of one second, then frames 30 to 59 again.
    exec({ type: 'addClip', clip: { id: 'c1', trackId: 'v1', mediaId: 'm1', start: 0, in: 0, out: 60 } });
    exec({ type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 90, in: 30, out: 60, transitionIn: { kind: 'fadeBlack', length: 10 } } });
  }, 60_000);

  it('a cancel that lands just before the work is queued stops a look and a preview too', async () => {
    // The moment between the last check and the queue: the cancel comes as the work is handed over.
    const atQueue = (cache: string) => {
      const stop = new AbortController();
      const queue = new JobQueue(2);
      const add = queue.add.bind(queue);
      queue.add = ((...args: Parameters<typeof add>) => {
        stop.abort();
        return add(...args);
      }) as typeof queue.add;
      return env({ dir: cache, queue, signal: stop.signal });
    };
    const looks = join(dir, 'canceled-look');
    expect(await message(look(ed, { media: 'm1' }, atQueue(looks)))).toMatch(/canceled/);
    expect(readdirSync(looks)).toEqual([]);
    expect(await message(renderPreview(ed.toFile(), { from: 0, to: 10, frames: 1 }, atQueue(join(dir, 'canceled-preview'))))).toMatch(/canceled/);
  }, 60_000);

  it('shows what the viewer sees at each time, in timeline time, with the clip there, and says what it leaves out', async () => {
    const r = await look(ed, {}, env({ dir: join(dir, 'line') }));
    expect(r.timeline).toMatchObject({ seconds: 4, fps: 30, width: W, height: H });
    const frames = r.pictures.flatMap((p) => p.frames);
    expect(frames).toHaveLength(LOOK_TIMELINE_FRAMES);
    expect(frames.map((f) => f.frame)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
    expect(frames.map((f) => f.at)).toEqual(frames.map((f) => timeLabel(f.frame! / 30, 2)));
    expect(frames.map((f) => f.clip)).toEqual(['c1', 'c1', 'c1', 'c1', 'c1', 'c1', undefined, undefined, undefined, 'c2', 'c2', 'c2']);
    // Each tile is the file's frame that the timeline shows there; the gap is black.
    expect(framesShown(r)).toEqual([0, 10, 20, 30, 40, 50, -1, -1, -1, 30, 40, 50]);
    expect(r.notes.join(' ')).toMatch(/Nothing is on the timeline at 0:02.00: that picture is black\./);
    expect(r.notes.join(' ')).toMatch(/Transitions and text animations are left out: each picture is one frame rendered on its own\. render_preview shows a range with them\./);
    expect(r.notes.join(' ')).not.toContain('this preview');
    const text = JSON.parse(lookText(r)) as { times: string; next: string; shows: string };
    expect(text.times).toContain('Timeline time');
    expect(text.shows).toBe('12 frames from 0:00 to 0:04, one every 0.33 s, in reading order, each with its time under it.');
    expect(text.next).toContain(`{ timeline: ${JSON.stringify(r.timeline!.id)}, at: "0:00.00" }`);
    // Voice the transcript has no words for is named where the timeline plays it: 1.2 to 1.9 s of the
    // file is there in c1 (which plays the file from its start) and at 3.2 to 3.9 s in c2 (which plays
    // it from 1 s, at 3 s); a part looked at that does not hold it has no note.
    expect(r.notes.join(' ')).not.toContain('oice without words');
    const file = ed.toFile();
    file.doc.transcripts = [{ mediaId: 'm1', covered: [[0, 3]], words: [], unheard: [[1.2, 1.9]], language: 'en', model: 'test', createdAt: '2026-01-01T00:00:00Z' } as NonNullable<ProjectFile['doc']['transcripts']>[number]];
    const voiced = await lookAtFootage(file, {}, env({ dir: join(dir, 'line') }));
    expect(voiced.notes).toContain('Voice without words (timeline time): 1.2–1.9 s, 3.2–3.9 s; listen or look there (the words listed there are not all that is said).');
    expect((await lookAtFootage(file, { from: '2.5s', to: '4s', frames: 3 }, env({ dir: join(dir, 'line') }))).notes.join(' ')).toContain('Voice without words (timeline time): 3.2–3.9 s;');
    expect((await lookAtFootage(file, { from: '0s', to: '1s', frames: 3 }, env({ dir: join(dir, 'line') }))).notes.join(' ')).not.toContain('oice without words');
  }, 120_000);

  it('a range, one frame full size, the words said there, and its mistakes', async () => {
    const file = ed.toFile();
    file.doc.transcripts = [{ mediaId: 'm1', covered: [[0, 3]], words: [['early', 0.2, 0.3], ['middle', 1.2, 1.4], ['late', 1.8, 1.9]], language: 'en', model: 'test', createdAt: '2026-01-01T00:00:00Z' } as NonNullable<ProjectFile['doc']['transcripts']>[number]];
    const e = env({ dir: join(dir, 'line') });
    const close = await lookAtFootage(file, { from: '3s', to: '3.1s' }, e);
    expect(close.everyFrame).toBe(true);
    expect(framesShown(close)).toEqual([30, 31, 32]);
    const one = await lookAtFootage(file, { at: '0:03.5' }, e);
    expect(one.single).toBe(true);
    expect([one.pictures[0].width, one.pictures[0].height]).toEqual([W, H]);
    expect(frameIn(decode(one.pictures[0].jpeg, W, H), W, 0, 0, W, H)).toBe(45);
    // The words within two seconds of it, in timeline order: the end of c1 ("late"), then c2 ("middle", "late").
    expect(one.pictures[0].frames[0]).toMatchObject({ at: '0:03.500', frame: 105, clip: 'c2', words: ['late', 'middle', 'late'] });
    const wide = await lookAtFootage(file, { frames: 2 }, e);
    expect(wide.pictures[0].frames.map((f) => f.words)).toEqual([['early', 'middle', 'late'], ['middle', 'late']]);
    expect(await message(lookAtFootage(file, { at: '9s' }, e))).toMatch(/at is past the end: the timeline is 0:04 long/);
    expect(await message(lookAtFootage(file, { timeline: 'No such' }, e))).not.toBe('no error');
    const many = await lookAtFootage(file, { from: 0, to: 30, frames: 99 }, e);
    expect(many.pictures.flatMap((p) => p.frames)).toHaveLength(LOOK_TIMELINE_MAX_FRAMES);
    expect(many.notes.join(' ')).toMatch(/at most 24 frames of a timeline/);
    const empty = await project({});
    expect(await message(look(empty, {}))).toMatch(/The timeline is empty: there is nothing to look at\. To look at a file in Media .* pass media/);
  }, 120_000);
});

/** A transcript of a file for a test. */
const transcript = (mediaId: string, words: [string, number, number][]) => ({ mediaId, covered: [[0, 60]], words, language: 'en', model: 'test', createdAt: '2026-01-01T00:00:00Z' }) as NonNullable<ProjectFile['doc']['transcripts']>[number];

describe('the cuts of a timeline (footageCuts.ts)', () => {
  /** talk.mp4 (20 s, with sound) cut on the picture track; music.mp3 for the sound track. 30 fps. */
  function cutProject() {
    const ed = new Editor();
    const exec = (body: CommandBody) => ed.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { fps: 30, width: 1920, height: 1080 } });
    exec({ type: 'addMedia', media: { id: 'talk', path: '/p/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 1920, height: 1080, fps: 30 }, proxy: null } });
    exec({ type: 'addMedia', media: { id: 'music', path: '/p/music.mp3', name: 'music.mp3', kind: 'audio', probe: { durationSec: 60, hasVideo: false, hasAudio: true }, proxy: null } });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    const clip = (id: string, start: number, inF: number, len: number, mediaId = 'talk', trackId = video) => exec({ type: 'addClip', clip: { id, trackId, mediaId, start, in: inF, out: inF + len } });
    clip('c1', 0, 0, 60); // file 0 to 2 s
    clip('c2', 60, 300, 90); // jumps to 10 s
    clip('c3', 150, 390, 60); // plays on from c2: one shot, no cut
    clip('c4', 210, 0, 30); // back to the start
    clip('c5', 270, 30, 60); // after one second of nothing
    return { ed, exec, clip, audio };
  }
  const words: [string, number, number][] = [['We', 0.2, 0.5], ['went', 0.6, 0.9], ['to', 1, 1.2], ['the', 1.3, 1.5], ['shop.', 2.2, 2.6], ['So', 10.1, 10.3], ['then', 10.4, 10.7], ['done.', 14.5, 14.9]];
  /** The file is loud, apart from its very start and around 15 s; the music is loud everywhere. */
  const sound = (a: CutSoundAsk) => new Float32Array(Math.round(a.seconds * CUT_SOUND_RATE)).fill(a.path.endsWith('music.mp3') || (a.from >= 0.1 && !(a.from >= 14.9 && a.from < 15.1)) ? 0.25 : 0);
  const facts = (ed: Editor, lookup: (a: CutSoundAsk) => Float32Array | undefined = sound) => {
    const doc = { ...ed.doc, transcripts: [transcript('talk', words)] };
    return cutReport(doc, timelineCuts(doc), { sound: lookup, words: () => [], issues: [] });
  };

  it('a cut is where the picture of the main track changes: a split that plays on is none, an empty stretch has one on each side', () => {
    const { ed } = cutProject();
    const cuts = timelineCuts(ed.doc);
    expect(cuts.map((c) => [c.n, c.at, c.before?.id ?? null, c.after?.id ?? null, c.from, c.to])).toEqual([
      [1, 60, 'c1', 'c2', 0, 210],
      [2, 210, 'c3', 'c4', 60, 240],
      [3, 240, 'c4', null, 210, 270],
      [4, 270, null, 'c5', 240, 330],
    ]);
    // Six frames a cut: 1 s and 0.3 s before it and its last frame, its first and 0.3 s and 1 s after, never past its own shots.
    expect(cutFrames(cuts[0], 30)).toEqual([30, 51, 59, 60, 69, 90]);
    expect(cutFrames(cuts[2], 30)).toEqual([210, 231, 239, 240, 249, 269]);
    expect(timelineCuts(new Editor().doc)).toEqual([]);
  });

  it('says for each cut the file and file times either side, a sentence that may be unfinished and loud sound cut hard; a clean cut has no flag', () => {
    const { ed } = cutProject();
    const r = facts(ed);
    expect(r.list[0]).toEqual({
      cut: 1,
      at: '0:02.00',
      frame: 60,
      before: 'c1: "talk.mp4", 0:00.00 to 0:02.00, shot 2 s',
      // The jump inside one file can be read off: it stops at 0:02 and goes on at 0:10.
      after: 'c2: same file, 0:10.00 to 0:15.00, shot 5 s',
      sentence: 'may be unfinished: no sentence end after "went to the", the file goes on with "shop."',
      sound: '-12 dB before, -12 dB after; loud sound is cut hard on both sides: nothing runs on',
    });
    // c3 ends after "done." in silence, c4 starts at the file's first word in silence: nothing to say.
    expect(r.list[1]).toEqual({ cut: 2, at: '0:07.00', frame: 210, before: 'c3: "talk.mp4", 0:10.00 to 0:15.00, shot 5 s', after: 'c4: same file, 0:00.00 to 0:01.00, shot 1 s', sound: 'silent before, silent after' });
    // c4 stops inside "went to" with nothing after it; c5 then starts at "to", inside the sentence.
    expect(r.list[2]).toMatchObject({ after: 'nothing on the track for 1 s (black unless a track above shows)', sentence: 'may be unfinished: no sentence end after "We went", the file goes on with "to the"', sound: '-12 dB before, no sound after; loud sound is cut hard before the cut: nothing runs on' });
    expect(r.list[3]).toMatchObject({ sentence: 'may start inside a sentence: in the file "We went" comes before "to the"', sound: 'no sound before, -12 dB after; loud sound is cut hard after the cut: nothing runs on' });
    expect(r.totals).toBe('4 cuts: 3 may break a sentence, 3 break the sound, median shot 2 s.');
    expect(CUT_LOUD_DB).toBe(-30);
  });

  it('sound that runs on is not a hard cut: music across the cut, a fade, quiet sound; sound that is not read is never flagged', () => {
    const { ed, exec, clip, audio } = cutProject();
    // Quiet sound either side (under the loud level) is not flagged.
    const quiet = facts(ed, (a) => sound(a).map((v) => v * 0.05));
    expect(quiet.list[0].sound).toBe('-38 dB before, -38 dB after');
    expect(facts(ed, () => undefined).list[0].sound).toBe('not read before, not read after');
    // A fade out and a fade in at the cut.
    exec({ type: 'setClipAudio', clipId: 'c1', fadeOut: 10 });
    exec({ type: 'setClipAudio', clipId: 'c2', fadeIn: 10 });
    expect(facts(ed).list[0].sound).toBe('fades out before, fades in after');
    // Two frames only stop a click: the music still breaks off.
    exec({ type: 'setClipAudio', clipId: 'c1', fadeOut: 2 });
    exec({ type: 'setClipAudio', clipId: 'c2', fadeIn: 2 });
    expect(facts(ed).list[0].sound).toContain('loud sound is cut hard on both sides');
    exec({ type: 'setClipAudio', clipId: 'c1', fadeOut: 10 });
    exec({ type: 'setClipAudio', clipId: 'c2', fadeIn: 10 });
    // Music under all of it.
    clip('m', 0, 0, 330, 'music', audio);
    const r = facts(ed);
    expect(r.list[1].sound).toBe('-12 dB before, -12 dB after; runs on ("music.mp3" plays across)');
    expect(r.list[2].sound).toBe('-9 dB before, -12 dB after; runs on ("music.mp3" plays across)');
    expect(r.totals).toBe('4 cuts: 3 may break a sentence, 0 break the sound, median shot 2 s.');
    // The windows read: 0.05 s of each file either side of each cut, each once.
    const asks = cutLevelAsks(ed.doc, timelineCuts(ed.doc).slice(0, 1));
    expect(asks.map((a) => [a.path, a.from, a.seconds])).toEqual([['/p/talk.mp4', 1.95, 0.05], ['/p/talk.mp4', 10, 0.05], ['/p/music.mp3', 1.95, 0.05], ['/p/music.mp3', 2, 0.05]]);
  });

  it('a transcript without sentence marks: speech that goes on at once in the file is the same sentence, a pause is not', () => {
    const { ed } = cutProject();
    const plain = words.map(([w, a, b]): [string, number, number] => [w.replace('.', ''), a, b]);
    const doc = { ...ed.doc, transcripts: [transcript('talk', plain)] };
    const r = cutReport(doc, timelineCuts(doc), { sound, words: (a, b) => [`${a}`, `${b}`], issues: [] });
    // c1 ends after "the", and "shop" comes 0.7 s later: a pause. c4 ends after "went", and "to" comes 0.1 s later.
    expect(r.list[0].sentence).toBeUndefined();
    expect(r.list[2].sentence).toBe('may be unfinished: no sentence end after "We went", the file goes on with "to the"');
    // The words either side come from the timeline's words: four seconds each way, inside the cut's own two shots.
    expect(r.list[1].words).toBe('"90 210" | "210 240"');
  });

  it('a note about a sound ("[Dramatic music]") is no speech: a cut in it breaks no sentence', () => {
    const { ed } = cutProject();
    const noted: [string, number, number][] = [['[Dramatic', 0.2, 0.9], ['music]', 1, 1.5], ['Go!', 2.2, 2.6], ['[Applause]', 10.1, 10.6], ['We', 11, 11.2], ['won.', 11.3, 11.6]];
    const doc = { ...ed.doc, transcripts: [transcript('talk', noted)] };
    const r = cutReport(doc, timelineCuts(doc), { sound, words: () => [], issues: [] });
    expect(r.list.map((c) => c.sentence)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('a long timeline does not hold the app up: 2,000 clips and 30,000 words are looked up once, not for every cut', () => {
    const { ed } = cutProject();
    const main = ed.doc.clips[0];
    // Two thousand shots of one second, each from another place in a file of 30,000 words.
    const clips = Array.from({ length: 2000 }, (_, i) => ({ ...main, id: `k${i}`, start: i * 30, in: ((i * 7919) % 8000) * 30, out: ((i * 7919) % 8000) * 30 + 30 }));
    const long = Array.from({ length: 30_000 }, (_, i): [string, number, number] => [i % 9 === 8 ? 'end.' : `w${i}`, i * 0.3, i * 0.3 + 0.2]);
    const doc = { ...ed.doc, clips, media: ed.doc.media.map((m) => (m.id === 'talk' ? { ...m, probe: { ...m.probe, durationSec: 9000 } } : m)), transcripts: [transcript('talk', long)] };
    const began = performance.now();
    const cuts = timelineCuts(doc).slice(0, 12);
    const asks = [...cuts.flatMap((c) => cutSoundAsks(doc, { from: c.at, to: c.at + 1 })), ...cutLevelAsks(doc, cuts)];
    const r = cutReport(doc, cuts, { sound, words: () => [], issues: checkPacing(doc, { from: cuts[0].at, to: cuts[11].at + 1, sound }) });
    const took = performance.now() - began;
    expect(r.list).toHaveLength(12);
    expect(asks.length).toBeGreaterThanOrEqual(24);
    // Each shot starts on a word and stops after the fourth of it: most stop inside a sentence.
    expect(r.list.filter((c) => c.sentence).length).toBeGreaterThan(6);
    expect(r.list[0].sentence).toMatch(/^may be unfinished: no sentence end after "w\d+ w\d+ w\d+", the file goes on with /);
    // It took over a minute before the lookups were made once (far under a second now; the limit is generous).
    // Looked up for every cut again this takes over a minute; the room is for a slow, busy test computer.
    expect(took).toBeLessThan(6000);
  });

  it('a cut on many tracks at once stays short: two sentence findings and three pacing findings, the rest counted; the answer never passes its size', () => {
    const { ed, exec } = cutProject();
    // Thirty more sound tracks, each with the talk cut at the same frame as the picture, the second part starting inside "to".
    for (let i = 0; i < 30; i += 1) {
      exec({ type: 'addTrack', track: { id: `x${i}`, name: `A${i + 2}`, kind: 'audio' } });
      exec({ type: 'addClip', clip: { id: `x${i}a`, trackId: `x${i}`, mediaId: 'talk', start: 0, in: 0, out: 60 } });
      exec({ type: 'addClip', clip: { id: `x${i}b`, trackId: `x${i}`, mediaId: 'talk', start: 60, in: 33, out: 93 } });
    }
    const doc = { ...ed.doc, transcripts: [transcript('talk', words)] };
    const cuts = timelineCuts(doc);
    const issues = checkPacing(doc);
    const r = cutReport(doc, cuts, { sound, words: () => Array(6).fill('w'.repeat(40)), issues });
    // 31 clips stop after "the", 30 start inside the sentence: two are spelled out.
    expect(r.list[0].sentence!.split('; ')).toHaveLength(3);
    expect(r.list[0].sentence).toMatch(/; and 59 more on other tracks$/);
    expect(issues.filter((i) => i.at === 60).length).toBeGreaterThan(3);
    expect(r.list[0].checks).toHaveLength(4);
    expect(r.list[0].checks![3]).toMatch(/^and \d+ more$/);
    for (const c of r.list[0].checks!) expect(c.length).toBeLessThanOrEqual(300);
    // Names are quoted and cleaned, so a name cannot pass for a sentence of the answer.
    const odd = { ...doc, media: doc.media.map((m) => (m.id === 'talk' ? { ...m, name: 'a", "sound": "fine.mp4' } : m)) };
    expect(cutReport(odd, cuts, { sound, words: () => [], issues: [] }).list[0].before).toBe('c1: "a\\", \\"sound\\": \\"fine.mp4", 0:00.00 to 0:02.00, shot 2 s');
    // Twelve such cuts with the longest fields: the words go first, then cuts from the end, and the answer says how to get them.
    const jpeg = Buffer.from('ffd8ffd9', 'hex');
    const big = { ...r.list[0], before: 'b'.repeat(140), after: 'a'.repeat(140), sound: 's'.repeat(160), sentence: 'x'.repeat(700), checks: Array(4).fill('c'.repeat(300)) };
    const list = Array.from({ length: LOOK_MAX_CUTS }, (_, i) => ({ ...big, cut: i + 1, frame: (i + 1) * 100 }));
    const result: LookResult = { timeline: { id: 'main', name: 'Main', seconds: 60, fps: 30, width: 1920, height: 1080 }, single: false, everyFrame: false, from: '0:00', to: '1:00', pictures: [{ jpeg, width: 1562, height: 732, frames: Array(72).fill({ at: '0:01.00', seconds: 1 }) }], notes: [], cuts: { list, totals: r.totals, track: 'V1', inRange: 20, onTimeline: 20, next: 'Cuts 1 to 12 are shown, of 20 in this range: one call shows at most 12. The next ones: { cuts: true, from: 1300 }.' } };
    const text = cutsText(result);
    expect(text.length).toBeLessThanOrEqual(MAX_LOOK_CHARS);
    const answer = JSON.parse(text) as { cuts: { cut: number }[]; next: string; totals: string };
    expect(answer.cuts.length).toBeGreaterThan(2);
    expect(answer.cuts.length).toBeLessThan(LOOK_MAX_CUTS);
    const firstLeft = answer.cuts.length + 1;
    expect(answer.next).toContain(`The facts of cuts ${firstLeft} to 12 did not fit this answer: { cuts: true, from: ${firstLeft * 100} } lists them, and the cuts after them.`);
    expect(answer.next).not.toContain('from: 1300');
    expect(answer.totals).toBe(r.totals);
  });

  it('a sheet of cuts fits what a model sees for every shape: a row a cut, a bright line at the cut, the number and time above', () => {
    for (const aspect of [16 / 9, 9 / 16, 1, 4 / 5, 21 / 9, 4, 0.25]) {
      const l = cutSheetLayout(aspect);
      const height = l.rows * l.rowHeight + 4;
      expect(l.width, String(aspect)).toBeLessThanOrEqual(SHEET_MAX_SIDE);
      expect(height, String(aspect)).toBeLessThanOrEqual(SHEET_MAX_SIDE);
      expect(l.width * height, String(aspect)).toBeLessThanOrEqual(SHEET_MAX_PIXELS);
      expect(l.rows).toBeGreaterThanOrEqual(1);
    }
    const l = cutSheetLayout(16 / 9);
    expect([l.rows, l.tileW, l.tileH]).toEqual([4, 254, 142]);
    expect(cutSheetLayout(9 / 16).rows).toBe(3);
    const white = Buffer.alloc(l.tileW * l.tileH * 3, 255);
    const row = (label: string) => ({ label, tiles: Array.from({ length: CUT_SIDE_TILES * 2 }, (_, i) => ({ rgb: i === 1 ? null : white, label: '0:01.00' })) });
    const sheet = composeCutSheet(l, [row('#1 0:02.00'), row('#12 1:02.00')]);
    expect([sheet.width, sheet.height]).toEqual([l.width, 2 * l.rowHeight + 4]);
    const px = (x: number, y: number) => [...sheet.rgb.subarray((y * sheet.width + x) * 3, (y * sheet.width + x) * 3 + 3)];
    const third = cutTilePlace(l, 1, 2);
    const fourth = cutTilePlace(l, 1, 3);
    expect(px(third.x + 5, third.y + 5)).toEqual([255, 255, 255]);
    expect(px(fourth.x + 5, fourth.y + 5)).toEqual([255, 255, 255]);
    // A frame that could not be read stays dark.
    expect(px(cutTilePlace(l, 0, 1).x + 5, third.y - l.rowHeight + 5)).toEqual([20, 20, 20]);
    // The line is between the last frame before the cut and the first after, from the label down.
    const lineX = third.x + l.tileW + 4 + 3;
    expect(lineX).toBeLessThan(fourth.x);
    for (const y of [third.y - 10, third.y + 50, third.y + l.tileH + 10]) expect(px(lineX, y)).toEqual([255, 214, 0]);
    // The row's label (its number sign is in the font) and each tile's time are drawn.
    const lit = (x0: number, y0: number, w: number, h: number) => {
      let n = 0;
      for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) if (px(x, y)[0] === 255 && px(x, y)[2] === 255) n += 1;
      return n;
    };
    expect(lit(4, third.y - 18, labelWidth('#12 1:02.00') + 4, 18)).toBeGreaterThan(300);
    expect(lit(third.x, third.y + l.tileH, l.tileW, 18)).toBeGreaterThan(200);
  });

  it('the answer lists the cuts with their pictures, how to see the next ones, and the totals last, under its size', () => {
    const { ed } = cutProject();
    const report = facts(ed);
    const jpeg = Buffer.from('ffd8ffd9', 'hex');
    const frame = { at: '0:01.00', seconds: 1 };
    const r: LookResult = {
      timeline: { id: 'main', name: 'Main', seconds: 11, fps: 30, width: 1920, height: 1080 },
      single: false,
      everyFrame: false,
      from: '0:00',
      to: '0:11',
      pictures: [{ jpeg, width: 1562, height: 550, frames: Array(18).fill(frame) }, { jpeg, width: 1562, height: 186, frames: Array(6).fill(frame) }],
      notes: [],
      cuts: { ...report, track: 'V1', inRange: 9, onTimeline: 9, next: 'Cuts 1 to 4 are shown, of 9 in this range: one call shows at most 4. The next ones: { cuts: true, from: 360 }.' },
    };
    const text = JSON.parse(cutsText(r));
    expect(Object.keys(text)).toEqual(['ok', 'timeline', 'shows', 'times', 'pictures', 'cuts', 'next', 'totals']);
    expect(text.shows).toMatch(/^Cuts 1 to 4 of the 9 on this timeline's main picture track \("V1"\)\. Each row of a picture is one cut/);
    expect(text.pictures).toEqual([{ picture: 1, width: 1562, height: 550, cuts: [1, 2, 3] }, { picture: 2, width: 1562, height: 186, cuts: [4] }]);
    expect(text.cuts).toEqual(report.list);
    expect(text.next).toContain('{ cuts: true, from: 360 }');
    expect(text.totals).toBe(report.totals);
    // Twelve cuts with long names and words stay under the limit; past it the words go, and the answer says so.
    const long = { ...report.list[0], before: 'x'.repeat(120), after: 'y'.repeat(120), words: 'w'.repeat(120), sentence: 's'.repeat(200), sound: 'z'.repeat(110) };
    const full = cutsText({ ...r, cuts: { ...r.cuts!, list: Array(LOOK_MAX_CUTS).fill(long) } });
    expect(full.length).toBeLessThanOrEqual(MAX_LOOK_CHARS);
    expect(JSON.parse(full).cuts[0].words).toBeDefined();
    const short = JSON.parse(cutsText({ ...r, cuts: { ...r.cuts!, list: Array(LOOK_MAX_CUTS).fill(long) } }, 6000));
    expect(short.cuts[0].words).toBeUndefined();
    expect(short.notes.join(' ')).toContain('The words are left out');
    // No cut at all is an answer, not an error.
    const none = JSON.parse(cutsText({ ...r, pictures: [], cuts: { list: [], totals: '0 cuts: 0 may break a sentence, 0 break the sound, median shot 0 s.', track: 'V1', inRange: 0, onTimeline: 0 } }));
    expect(none.shows).toBe('The main picture track has no cut: it is one shot, or empty.');
  });
});

describe.skipIf(!hasFfmpeg)('looking at the cuts of a timeline', () => {
  let ed: Editor;
  let clip = '';
  const exec = (body: CommandBody) => ed.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
  const cutSound = new CutSoundReader({ resolve: async (p) => (existsSync(p) ? { real: p, stamp: await fileStamp(p) } : null) });
  beforeAll(async () => {
    clip = makeClip('cuts.mp4', 240, { sound: true });
    ed = await project({ m1: clip });
    // Frames 0 to 59 of the file, then 120 to 239 in two clips that play on (no cut between them).
    exec({ type: 'addClip', clip: { id: 'c1', trackId: 'v1', mediaId: 'm1', start: 0, in: 0, out: 60 } });
    exec({ type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 60, in: 120, out: 180 } });
    exec({ type: 'addClip', clip: { id: 'c3', trackId: 'v1', mediaId: 'm1', start: 120, in: 180, out: 240 } });
  }, 60_000);

  it('a row for each cut: the frames the timeline shows before and after it, with its facts and the sound read from the files', async () => {
    const file = ed.toFile();
    file.doc.transcripts = [transcript('m1', [['one', 0.5, 0.8], ['two', 1.2, 1.6], ['three.', 4.2, 4.6]])];
    const e = env({ dir: join(dir, 'cuts'), cutSound });
    const r = await lookAtFootage(file, { cuts: true }, e);
    expect(r.cuts).toMatchObject({ track: 'V1', inRange: 1, onTimeline: 1 });
    expect(r.cuts!.next).toBeUndefined();
    const layout = cutSheetLayout(W / H);
    expect(r.pictures).toHaveLength(1);
    expect([r.pictures[0].width, r.pictures[0].height]).toEqual([layout.width, layout.rowHeight + 4]);
    expect(r.pictures[0].frames.map((f) => [f.at, f.frame])).toEqual([['0:01.00', 30], ['0:01.70', 51], ['0:01.97', 59], ['0:02.00', 60], ['0:02.30', 69], ['0:03.00', 90]]);
    // Each tile is the file's frame the timeline shows there: the last before the cut is 59, the first after is 120.
    const rgb = decode(r.pictures[0].jpeg, r.pictures[0].width, r.pictures[0].height);
    const shown = Array.from({ length: 6 }, (_, i) => frameIn(rgb, r.pictures[0].width, cutTilePlace(layout, 0, i).x, cutTilePlace(layout, 0, i).y, layout.tileW, layout.tileH));
    expect(shown).toEqual([30, 51, 59, 120, 129, 150]);
    expect(r.cuts!.list).toHaveLength(1);
    expect(r.cuts!.list[0]).toMatchObject({ cut: 1, at: '0:02.00', frame: 60, before: 'c1: "cuts.mp4", 0:00.00 to 0:02.00, shot 2 s', after: 'c2: same file, 0:04.00 to 0:08.00, shot 4 s', words: '"one two" | "three."' });
    // The file is one tone: loud on both sides and cut hard. "two" has no sentence end.
    expect(r.cuts!.list[0].sound).toMatch(/^-2\d dB before, -2\d dB after; loud sound is cut hard on both sides: nothing runs on$/);
    expect(r.cuts!.list[0].sentence).toMatch(/^may be unfinished: no sentence end after "one two"/);
    expect(r.cuts!.totals).toBe('1 cut: 1 may break a sentence, 1 breaks the sound, median shot 3 s.');
    expect(JSON.parse(cutsText(r)).pictures).toEqual([{ picture: 1, width: layout.width, height: layout.rowHeight + 4, cuts: [1] }]);
    // The same look again makes no picture; without a sound reader the answer says so and flags nothing.
    let renders = 0;
    const again = await lookAtFootage(file, { cuts: true }, env({ dir: join(dir, 'cuts'), queue: { add: () => ((renders += 1), { promise: Promise.resolve(null), cancel: () => undefined }) } as unknown as JobQueue }));
    expect(renders).toBe(0);
    expect(again.pictures[0].jpeg.equals(r.pictures[0].jpeg)).toBe(true);
    expect(again.cuts!.list[0].sound).toBe('not read before, not read after');
    expect(again.notes.join(' ')).toContain('The sound at the cuts cannot be read here');
    // A range without a cut, and what does not go with cuts.
    const none = await lookAtFootage(file, { cuts: true, from: '3s' }, e);
    expect(none.pictures).toEqual([]);
    expect(JSON.parse(cutsText(none)).shows).toBe('No cut from 0:03 to 0:06: the main picture track has 1 cut elsewhere.');
    expect(await message(lookAtFootage(file, { cuts: true, media: 'm1' }, e))).toBe('cuts shows the cuts of a timeline: pass only timeline, from and to with it.');
    expect(await message(lookAtFootage(file, { cuts: true, at: '2s' }, e))).toMatch(/pass only timeline, from and to/);
    // A file that may not be read is refused, also when its pictures are kept.
    expect(await message(lookAtFootage(file, { cuts: true }, env({ dir: join(dir, 'cuts'), resolveMedia: async () => null })))).toMatch(/missing or not trusted/);
  }, 120_000);

  it('more cuts than one call shows: the first ones, on as many sheets as they need, and the range to ask next; none is dropped', async () => {
    const many = await project({ m1: clip });
    const add = (body: CommandBody) => many.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: many.version });
    // Fifteen shots of ten frames, each from another place in the file: fourteen cuts.
    for (let i = 0; i < 15; i += 1) add({ type: 'addClip', clip: { id: `s${i}`, trackId: 'v1', mediaId: 'm1', start: i * 10, in: ((i * 7) % 15) * 15, out: ((i * 7) % 15) * 15 + 10 } });
    const e = env({ dir: join(dir, 'many'), cutSound });
    const r = await look(many, { cuts: true }, e);
    expect(r.cuts!.list.map((c) => c.cut)).toEqual(Array.from({ length: LOOK_MAX_CUTS }, (_, i) => i + 1));
    expect(r.cuts).toMatchObject({ inRange: 14, onTimeline: 14 });
    expect(r.cuts!.next).toBe('Cuts 1 to 12 are shown, of 14 in this range: one call shows at most 12. The next ones: { cuts: true, from: 130 }.');
    expect(r.pictures.map((p) => p.frames.length / 6)).toEqual([4, 4, 4]);
    for (const p of r.pictures) expect(p.width * p.height).toBeLessThanOrEqual(SHEET_MAX_PIXELS);
    // The last row of the last sheet is cut 12: its last frame before is of shot 11, its first after of shot 12.
    const layout = cutSheetLayout(W / H);
    const last = r.pictures[2];
    const rgb = decode(last.jpeg, last.width, last.height);
    const at = (i: number) => frameIn(rgb, last.width, cutTilePlace(layout, 3, i).x, cutTilePlace(layout, 3, i).y, layout.tileW, layout.tileH);
    expect([at(2), at(3)]).toEqual([((11 * 7) % 15) * 15 + 9, ((12 * 7) % 15) * 15]);
    const rest = await look(many, { cuts: true, from: 130 }, e);
    expect(rest.cuts!.list.map((c) => c.cut)).toEqual([13, 14]);
    expect(rest.cuts!.next).toBeUndefined();
    expect(rest.cuts!.totals).toMatch(/^2 cuts: /);
    // Only the sound at the cuts shown is asked for, and the levels come last (the reader lets the oldest asks go first).
    const asked: CutSoundAsk[][] = [];
    await look(many, { cuts: true, from: 130 }, env({ dir: join(dir, 'many'), cutSound: { samples: async (asks) => (asked.push([...asks]), new Map()) } }));
    const levels = cutLevelAsks(many.doc, timelineCuts(many.doc).slice(12)).map((a) => a.key);
    expect(asked[0].slice(-levels.length).map((a) => a.key)).toEqual(levels);
    expect(asked[0].length).toBe(levels.length + cutSoundAsks(many.doc, { from: 130, to: 131 }).length + cutSoundAsks(many.doc, { from: 140, to: 141 }).length);
  }, 170_000);

  it('when the time for one look runs low, no new cut is started: the finished ones come back with where to go on; a cancel stops the wait for the sound', async () => {
    const some = await project({ m1: clip });
    const add = (body: CommandBody) => some.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: some.version });
    for (let i = 0; i < 4; i += 1) add({ type: 'addClip', clip: { id: `t${i}`, trackId: 'v1', mediaId: 'm1', start: i * 20, in: i * 50, out: i * 50 + 20 } });
    // A limit only a little over the time kept back for the sheets: after the first cut no other one is started.
    const short = await lookAtFootage(some.toFile(), { cuts: true }, env({ dir: join(dir, 'budget'), cutSound }), 10_300);
    expect(short.cuts!.list.map((c) => c.cut)).toEqual([1]);
    expect(short.cuts!.next).toBe('Cuts 1 to 1 are shown, of 3 in this range: the time for one call ran out after them. The next ones: { cuts: true, from: 40 }.');
    expect(short.pictures.map((p) => p.frames.length)).toEqual([6]);
    const layout = cutSheetLayout(W / H);
    expect([short.pictures[0].width, short.pictures[0].height]).toEqual([layout.width, layout.rowHeight + 4]);
    expect(short.notes.join(' ')).not.toMatch(/could not be read/);
    expect(short.cuts!.totals).toMatch(/^1 cut: /);
    // With the usual limit all three are there, and the pictures are kept.
    const e = env({ dir: join(dir, 'budget'), cutSound });
    const all = await lookAtFootage(some.toFile(), { cuts: true }, e);
    expect(all.cuts!.list.map((c) => c.cut)).toEqual([1, 2, 3]);
    // A sound reader that never answers: canceling ends the look at once.
    const stop = new AbortController();
    const began = Date.now();
    const waiting = lookAtFootage(some.toFile(), { cuts: true }, env({ dir: join(dir, 'budget'), signal: stop.signal, cutSound: { samples: () => new Promise(() => undefined) } }));
    setTimeout(() => stop.abort(), 200);
    expect(await message(waiting)).toBe('Looking at the footage was canceled.');
    expect(Date.now() - began).toBeLessThan(5000);
  }, 120_000);
});

describe('the tool', () => {
  it('is one read-only tool every agent gets, also in a plan turn, and says when to use it', () => {
    const tool = TOOLS.find((t) => t.name === 'look_at_footage')!;
    expect(tool).toBe(LOOK_TOOL);
    expect(tool.readOnly).toBe(true);
    expect(PLAN_TOOLS).toContain('look_at_footage');
    expect(Object.keys(tool.shape)).toEqual(['media', 'timeline', 'from', 'to', 'at', 'area', 'frames', 'cuts']);
    expect(tool.description).toContain('{ cuts: true } shows EVERY cut of the timeline');
    expect(tool.description).toMatch(/Look BEFORE you choose a take, a moment, B-roll for what is said, or a cover frame/);
    expect(tool.description).toMatch(/Look wide first, then closer/);
    expect(tool.description).toContain('{ media: "IMG_1.MOV" }');
    expect(tool.description).toContain("FILE's own time");
    expect(tool.description).toContain('TIMELINE time');
    expect(tool.description.length).toBeLessThan(1950);
  });

  it('answers with text and the pictures; a mistake is an error with what to do; a timeline look waits its turn with previews', async () => {
    const jpeg = Buffer.from('ffd8ffd9', 'hex');
    const result: LookResult = { media: { id: 'm1', name: 'a.mov', kind: 'video', seconds: 10, width: 1920, height: 1080, fps: 30 }, single: false, everyFrame: false, from: '0:00', to: '0:10', step: 5, pictures: [{ jpeg, width: 700, height: 220, frames: [{ at: '0:00', seconds: 0, words: ['hi', 'there'] }, { at: '0:05', seconds: 5 }] }], notes: [] };
    const seen: LookRequest[] = [];
    let gated = 0;
    let looked = 0;
    const toolEnv = {
      look: async (req: LookRequest) => {
        seen.push(req);
        if (req.media === 'bad') throw new (await import('../../src/core')).CommandError('No file in Media has the id or name "bad".');
        return result;
      },
      service: { preview: async <T,>(run: () => Promise<T>) => ((gated += 1), run()), look: async <T,>(run: () => Promise<T>) => ((looked += 1), run()) },
    } as unknown as ToolEnv;
    const ok = await LOOK_TOOL.run({ media: 'a.mov' }, toolEnv);
    expect(ok.isError).toBeFalsy();
    expect(ok.content.map((c) => c.type)).toEqual(['text', 'image']);
    expect(ok.content[1]).toEqual({ type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' });
    const text = JSON.parse((ok.content[0] as { text: string }).text);
    expect(text).toMatchObject({ ok: true, media: { id: 'm1' }, pictures: [{ picture: 1, width: 700, height: 220, frames: [{ at: '0:00', words: 'hi there' }, { at: '0:05' }] }] });
    expect(text.next).toContain('The frames are 5 s apart, so short moments fall between them.');
    expect(seen[0]).toEqual({ media: 'a.mov', timeline: undefined, from: undefined, to: undefined, at: undefined, frames: undefined });
    expect([gated, looked]).toEqual([0, 1]);
    await LOOK_TOOL.run({ at: '2s' }, toolEnv);
    expect(gated).toBe(1);
    // The cuts of a timeline are renders too, and go on as asked.
    await LOOK_TOOL.run({ cuts: true, from: '10s' }, toolEnv);
    expect(seen.at(-1)).toMatchObject({ cuts: true, from: '10s', media: undefined });
    expect(gated).toBe(2);
    const bad = await LOOK_TOOL.run({ media: 'bad' }, toolEnv);
    expect(bad.isError).toBe(true);
    expect(JSON.parse((bad.content[0] as { text: string }).text)).toEqual({ ok: false, error: 'No file in Media has the id or name "bad".' });
    // An empty name is passed on to be refused: it never means the timeline.
    await LOOK_TOOL.run({ media: '' }, toolEnv);
    expect(seen.at(-1)!.media).toBe('');
    expect(looked).toBe(3);
    const none = await LOOK_TOOL.run({}, { service: {} } as unknown as ToolEnv);
    expect(none.isError).toBe(true);
    // The arguments take what a model writes: a number or a string for a time.
    const shape = LOOK_TOOL.shape as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>;
    expect(shape.at.safeParse('0:07.5').success).toBe(true);
    expect(shape.at.safeParse(75).success).toBe(true);
    expect(shape.frames.safeParse(500).success).toBe(true);
    expect(shape.media.safeParse('x'.repeat(600)).success).toBe(false);
    mkdirSync(join(dir, 'unused'), { recursive: true });
  });
});

describe.skipIf(!hasFfmpeg)('review findings', () => {
  let clip = '';
  let ed: Editor;
  beforeAll(async () => {
    clip = makeClip('review.mp4', 90, { gop: 300 });
    ed = await project({ m1: clip });
    const exec = (body: CommandBody) => ed.apply(body, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: 'v1', mediaId: 'm1', start: 0, in: 0, out: 90 } });
  }, 60_000);
  const shownAt = async (p: Editor, req: LookRequest, e: PreviewEnv = env({ dir: join(dir, 'review') })) => {
    const r = await look(p, req, e);
    const pic = r.pictures[0];
    return { frame: frameIn(decode(pic.jpeg, pic.width, pic.height), pic.width, 0, 0, pic.width, pic.height), r };
  };

  it('a kept timeline picture is never given without trust: every file the frames use is checked first, and the real path is part of what a picture is kept by', async () => {
    const cache = join(dir, 'trust');
    let jobs = 0;
    const queue = new JobQueue(1);
    const counting = { add: ((...a: Parameters<JobQueue['add']>) => ((jobs += 1), queue.add(...a))) as JobQueue['add'] } as JobQueue;
    let trusted = true;
    let real = clip;
    const e = env({ dir: cache, queue: counting, resolveMedia: async () => (trusted ? real : null) });
    expect((await shownAt(ed, { at: 40 }, e)).frame).toBe(40);
    expect((await shownAt(ed, { at: 40 }, e)).frame).toBe(40);
    expect(jobs).toBe(1);
    // The trust is taken away: the kept picture is not given, and nothing new is made.
    trusted = false;
    expect(await message(look(ed, { at: 40 }, e))).toMatch(/"review.mp4" is missing or not trusted/);
    expect(await message(look(ed, { frames: 3 }, e))).toMatch(/missing or not trusted/);
    expect(jobs).toBe(1);
    // The same document reading another real file (another project, a relinked file) makes its own pictures.
    trusted = true;
    real = makeClip('review-other.mp4', 90);
    expect((await shownAt(ed, { at: 40 }, e)).frame).toBe(40);
    expect(jobs).toBe(2);
  }, 60_000);

  it('a file with a long still stretch shows the last picture before the time, however long ago, and says so; a picture that starts late is said too', async () => {
    // Frames 0 to 29 in the first second, then nothing new until 10 s, then frames 30 to 59.
    const sparse = makeClip('sparse.mp4', 60, { filter: "setpts='if(lt(N,30),N,300+(N-30))'", out: ['-fps_mode', 'vfr'] });
    const p = await project({ s: sparse });
    for (const [at, want] of [['0.5s', 15], ['0.99s', 29], ['4.1s', 29], ['5s', 29], ['9.9s', 29], ['10s', 30], ['10.5s', 45]] as const) {
      const got = await shownAt(p, { media: 's', at });
      expect(got.frame, at).toBe(want);
      expect(got.r.notes.some((n) => /The picture does not change after 0:00.967 for a while: frames after it show that picture/.test(n)), at).toBe(at === '4.1s' || at === '5s' || at === '9.9s');
    }
    // A sheet over the still stretch: the same last picture in every tile there, never a later one.
    const sheet = await look(p, { media: 's', from: '2s', to: '9s', frames: 4 }, env({ dir: join(dir, 'review') }));
    expect(framesShown(sheet)).toEqual([29, 29, 29, 29]);
    expect(sheet.notes.filter((n) => n.includes('does not change'))).toHaveLength(1);
    // The picture starts one second after the sound: before it there is no picture, so the first one is shown, and said.
    // Plain PCM sound: some ffmpeg versions start AAC sound a little before 0, which moves every time in the file.
    const late = join(dir, 'late.mkv');
    ffmpeg(['-itsoffset', '1', '-i', makeClip('late-picture.mp4', 30), '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', late]);
    const q = await project({ l: late });
    const early = await shownAt(q, { media: 'l', at: '0.5s' });
    expect(early.frame).toBe(0);
    expect(early.r.notes.join(' ')).toMatch(/This file's picture starts later than the file/);
    const inside = await shownAt(q, { media: 'l', at: '1.5s' });
    expect(inside.frame).toBe(15);
    expect(inside.r.notes.join(' ')).not.toMatch(/starts later/);
  }, 120_000);

  it('a time shows the frame on screen then: the end of the last frame is not past the end, the second half of a frame is that frame, and a printed time is its own frame', async () => {
    expect((await shownAt(ed, { media: 'm1', at: '2.99s' })).frame).toBe(89);
    expect((await shownAt(ed, { media: 'm1', at: '2.9999s' })).frame).toBe(89);
    expect(await message(look(ed, { media: 'm1', at: '3s' }))).toMatch(/at is past the end/);
    // Frame 45 is on screen from 1.5 s to 1.533 s.
    expect((await shownAt(ed, { media: 'm1', at: '1.52s' })).frame).toBe(45);
    expect((await shownAt(ed, { media: 'm1', at: '1.532s' })).frame).toBe(45);
    for (const n of [1, 31, 44, 88]) expect((await shownAt(ed, { media: 'm1', at: timeLabel(n / 30, 3) })).frame, `frame ${n}`).toBe(n);
    expect([frameOnScreen(19.99, 30), frameOnScreen(1.033, 30), frameOnScreen(1.52, 30), frameOnScreen(0, 30)]).toEqual([599, 31, 45, 0]);
    // A range: from a time in a frame starts at that frame.
    expect(framesShown(await look(ed, { media: 'm1', from: '2.95s', to: '99s' }, env({ dir: join(dir, 'review') })))).toEqual([88, 89]);
    // The timeline keeps the API's rule (the nearest frame), and a time inside it is never past its last frame.
    expect((await shownAt(ed, { at: '2.99s' })).frame).toBe(89);
    expect(await message(look(ed, { at: '3s' }))).toMatch(/at is past the end/);
  }, 60_000);

  it('a part of the picture: exactly that part, in its own detail, for one frame, a range and a timeline; a wrong part says what to pass', async () => {
    // The right half of the coded picture is its four low bits: the part shows them alone, not scaled up.
    const bits = (rgb: Buffer, width: number, x0: number, y0: number, w: number, h: number) => [0, 1, 2, 3].map((b) => Number(rgb[((y0 + Math.floor(h / 2)) * width + x0 + Math.floor(((b + 0.5) / 4) * w)) * 3 + 1] > 128));
    const low = (n: number) => [3, 2, 1, 0].map((b) => ((n + 1) >> b) & 1);
    const area = { x: 0.5, y: 0.25, width: 0.5, height: 0.5 };
    const e = env({ dir: join(dir, 'review') });
    for (const req of [{ media: 'm1', at: '1s' }, { at: 30 }] as LookRequest[]) {
      const r = await look(ed, { ...req, area }, e);
      const pic = r.pictures[0];
      expect([pic.width, pic.height]).toEqual([W / 2, H / 2]);
      expect(bits(decode(pic.jpeg, pic.width, pic.height), pic.width, 0, 0, pic.width, pic.height)).toEqual(low(30));
      expect(JSON.parse(lookText(r)).shows).toMatch(/^Part of the frame at/);
    }
    // The whole frame is another picture (never the kept part), and its answer says how to look at a part.
    const whole = await look(ed, { media: 'm1', at: '1s' }, e);
    expect(whole.pictures[0].width).toBe(W);
    expect(JSON.parse(lookText(whole)).next).toContain('area: { x, y, width, height }');
    const sheet = await look(ed, { media: 'm1', from: '1s', to: '1.2s', area }, e);
    const pic = sheet.pictures[0];
    const layout = planSheets(W / H, 6).layout;
    const at = tilePlace(layout, 5);
    expect(bits(decode(pic.jpeg, pic.width, pic.height), pic.width, at.x, at.y, layout.tileW, layout.tileH)).toEqual(low(35));
    expect(areaIn({ width: 3840, height: 2160 }, { x: 0.9, y: 0.9, width: 0.5, height: 0.001 })).toEqual({ x: 1920, y: 1944, width: 1920, height: 16 });
    for (const bad of [{ x: 0, y: 0, width: 0, height: 1 }, { x: 400, y: 0, width: 200, height: 200 }, { x: -0.1, y: 0, width: 1, height: 1 }]) expect(await message(look(ed, { media: 'm1', at: 1, area: bad }, e))).toMatch(/fractions from 0 to 1/);
  }, 60_000);

  it('an empty media or timeline name is refused, never read as "the timeline"', async () => {
    expect(await message(look(ed, { media: '' }))).toMatch(/^media is empty\. Pass the id or exact name of a file in Media/);
    expect(await message(look(ed, { media: '   ' }))).toMatch(/^media is empty/);
    expect(await message(look(ed, { timeline: '' }))).toMatch(/^timeline is empty/);
  });

  it('very large pictures are read by one decoder at a time, only a few looks wait, and one look has a time limit', async () => {
    expect(decodersFor(3840, 2160, 10)).toBe(4);
    expect(decodersFor(3840, 2160, 2)).toBe(1);
    expect(decodersFor(8192, 8192, 10)).toBe(1);
    expect(decodersFor(7680, 4320, 10)).toBe(1);
    expect(ONE_DECODER_PIXELS).toBeGreaterThan(4096 * 2304);
    // Looks at files: one at a time, in order; past the limit of waiting ones the next is refused with what to do.
    const service = new AgentService({} as ConstructorParameters<typeof AgentService>[0], {} as ConstructorParameters<typeof AgentService>[1]);
    const order: number[] = [];
    let running = 0;
    let most = 0;
    const one = (i: number) => service.look(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running -= 1;
      order.push(i);
      return i;
    });
    const all = Array.from({ length: MAX_WAITING_LOOKS }, (_, i) => one(i));
    expect(await message(one(99))).toBe('Other looks at footage are waiting. Try again when they are done.');
    expect(await Promise.all(all)).toEqual(order);
    expect(most).toBe(1);
    expect(await one(7)).toBe(7);
    // The time limit: the look is stopped, says so, and keeps nothing.
    const cache = join(dir, 'limit');
    expect(await message(lookAtFootage(ed.toFile(), { media: 'm1', frames: 60 }, env({ dir: cache }), 30))).toBe('Looking took longer than 0 seconds and was stopped. Ask for fewer frames or a shorter range.');
    await new Promise((r) => setTimeout(r, 200));
    expect(readdirSync(cache)).toEqual([]);
  }, 60_000);

  it('work files an export left (their names start with a dot) are removed when stale', async () => {
    const cache = join(dir, 'dot');
    mkdirSync(cache, { recursive: true });
    for (const n of ['.look-work-aaaa.mp4', '.look-work-bbbb.mp4', '.other']) writeFileSync(join(cache, n), 'x');
    utimesSync(join(cache, '.look-work-aaaa.mp4'), new Date(2001, 0, 1), new Date(2001, 0, 1));
    await pruneLooks(cache);
    expect(readdirSync(cache).sort()).toEqual(['.look-work-bbbb.mp4', '.other']);
  });

  it('frames that fail are said in one note for each reason, and the notes always fit the answer', async () => {
    const at = Array.from({ length: 60 }, (_, i) => timeLabel(i, 0));
    expect(failureNotes(new Map([['no frame', at]]))).toEqual(['60 frames could not be read (no frame): the ones at 0:00, 0:01, 0:02, 0:03, 0:04, 0:05 and 54 more.']);
    expect(failureNotes(new Map([['broken', ['0:07']]]))).toEqual(['The frame at 0:07 could not be read (broken).']);
    expect(failureNotes(new Map(at.map((t) => [`reason ${t}`, [t]])))).toHaveLength(4);
    // Whatever the notes are (many, long), the text stays under its limit.
    const r = await look(ed, { media: 'm1', frames: 60 }, env({ dir: join(dir, 'review') }));
    const noisy: LookResult = { ...r, notes: Array.from({ length: 80 }, (_, i) => `note ${i} ${'x'.repeat(3000)}`) };
    const text = lookText(noisy);
    expect(text.length).toBeLessThanOrEqual(MAX_LOOK_CHARS);
    expect(JSON.parse(text).notes).toHaveLength(9);
    expect(JSON.parse(text).notes[8]).toBe('72 more notes are left out.');
    // A file cut off in the middle: frames after the cut never fail one by one.
    const whole = makeClip('whole.mkv', 90, { gop: 10 });
    const cut = join(dir, 'cut.mkv');
    writeFileSync(cut, readFileSync(whole).subarray(0, Math.floor(statSync(whole).size / 2)));
    const p = await project({ cut });
    const got = await lookAtFootage(p.toFile(), { media: 'cut', frames: 30 }, env({ dir: join(dir, 'review') })).then((x) => lookText(x), (e: Error) => e.message);
    expect(got.length).toBeLessThanOrEqual(MAX_LOOK_CHARS);
    expect((got.match(/could not be read/g) ?? []).length).toBeLessThanOrEqual(4);
  }, 60_000);

  it.skipIf(process.platform === 'win32')('kept pictures are for this user only: the folder 0700, the files 0600', async () => {
    const cache = join(dir, 'private');
    await look(ed, { media: 'm1', frames: 4 }, env({ dir: cache }));
    expect(statSync(cache).mode & 0o777).toBe(0o700);
    const names = readdirSync(cache);
    expect(names.length).toBeGreaterThanOrEqual(2);
    for (const n of names) expect(statSync(join(cache, n)).mode & 0o777, n).toBe(0o600);
    // A folder that was there with wider rights is narrowed.
    const wide = join(dir, 'wide');
    mkdirSync(wide, { mode: 0o755 });
    await look(ed, { media: 'm1', at: 3 }, env({ dir: wide }));
    expect(statSync(wide).mode & 0o777).toBe(0o700);
  }, 60_000);
});
