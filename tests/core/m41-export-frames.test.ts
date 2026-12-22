import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, clipEnd, fpsArg, frameMiddleSeconds, mediaFrames, toClipTime, type Author, type Doc, type MediaItem } from '../../src/core';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, type ExportOptions, planRuns } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';

/**
 * A fixed bug: the export showed the NEXT source frame (one frame late) at 29.97,
 * 59.94 and 23.976 fps when a clip did not start at the beginning of its footage. Here footage
 * shows its own frame number as a barcode, clips start, cut, carry a band (a part edit), end on
 * the footage's last frame and hold a frame, and EVERY exported frame must be the frame the preview
 * shows there: source frame n of the clip (core toClipTime), and of the file the last picture that
 * starts at or before the middle of frame n (core frameMiddleSeconds, what the preview seeks to).
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const W = 96;
const H = 32;
const BITS = 11;
const SECONDS = 6;
const DARK = { exposure: -1, contrast: 1, saturation: 1, temperature: 0 };
let dir = '';
let jobs = 0;

function run(args: string[], timeout = 180_000) {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-800)}`);
  return r.stdout as Buffer;
}

const footage = new Map<string, string>();
/** SECONDS of footage at `rate` (as ffmpeg reads it, "60000/1001") whose frame k shows k as 11 bars. */
function codeFile(rate: string): string {
  const have = footage.get(rate);
  if (have) return have;
  const file = join(dir, `code-${rate.replace('/', '_')}.mp4`);
  const lum = `if(lt(X,${BITS * 8}),if(mod(floor(N/pow(2,floor(X/8))),2),235,16),235)`;
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${rate}:d=${SECONDS},format=yuv420p,geq=lum='${lum}':cb=128:cr=128`, '-c:v', 'libx264', '-qp', '0', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p', file]);
  footage.set(rate, file);
  return file;
}

beforeAll(() => {
  if (ffmpeg) dir = mkdtempSync(join(tmpdir(), 'cutroom-m41-frames-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function renderPlan(doc: Doc, fps: number) {
  const workDir = join(dir, `work-${(jobs += 1)}`);
  mkdirSync(workDir, { recursive: true });
  const out = join(dir, `out-${jobs}.mp4`);
  const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
  const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir }, out);
  for (const f of plan.files) writeFileSync(f.path, f.content);
  for (const step of planRuns(plan)) {
    for (const f of step.files) writeFileSync(f.path, f.content);
    const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
    const crf = args.indexOf('-crf');
    if (crf >= 0) args.splice(crf, 2, '-qp', '0');
    run(args, 300_000);
  }
  return out;
}

/** Each exported frame's barcode (null where the frame is black: a gap). */
function readCodes(file: string): (number | null)[] {
  const raw = run(['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  const out: (number | null)[] = [];
  for (let off = 0; off + W * H <= raw.length; off += W * H) {
    const at = (x: number) => raw[off + (H >> 1) * W + x];
    const marker = at(BITS * 8 + 4);
    let n = 0;
    for (let b = 0; b < BITS; b += 1) if (at(b * 8 + 4) > Math.max(40, marker / 2)) n |= 1 << b;
    out.push(marker > 40 ? n : null);
  }
  return out;
}

/**
 * The project: A starts mid-footage, B right after it (a cut), a gap, C with a band (a darker part)
 * that runs to the footage's last frame, then D holding one frame.
 */
function project(projectFps: number, fileRate: string) {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: projectFps } });
  const [num, den = '1'] = fileRate.split('/');
  const fileFps = Number(num) / Number(den);
  const m: MediaItem = { id: 'm', path: codeFile(fileRate), name: 'code', kind: 'video', probe: { durationSec: SECONDS, hasVideo: true, hasAudio: false, width: W, height: H, fps: Number(fileFps.toFixed(3)) }, proxy: null };
  exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const M = mediaFrames(SECONDS, projectFps);
  const r = (k: number) => Math.round(k * M);
  const lenA = r(0.15);
  exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'm', start: 0, in: r(0.1) + 1, out: r(0.1) + 1 + lenA } });
  exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'm', start: lenA, in: r(0.4) + 3, out: r(0.4) + 3 + r(0.15) } });
  const cStart = clipEnd(ed.doc.clips.find((c) => c.id === 'b')!) + 5;
  exec({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: cStart, in: r(0.6) + 2, out: M } });
  exec({ type: 'setRangeEdit', id: 'band', edit: 'look', value: { adjust: DARK }, parts: [{ clipId: 'c', start: cStart + r(0.1) + 1, end: cStart + r(0.2) + 2 }] });
  const dStart = clipEnd(ed.doc.clips.find((c) => c.id === 'c')!);
  exec({ type: 'addClip', clip: { id: 'd', trackId: video, mediaId: 'm', start: dStart, in: r(0.95) + 1, out: r(0.95) + 2, length: 8, hold: true } });
  return { doc: ed.doc, fileFps };
}

/** The file frame the preview shows at timeline frame f (null in a gap). */
function previewFrame(doc: Doc, f: number, fileFps: number): number | null {
  const c = doc.clips.find((x) => f >= x.start && f < clipEnd(x));
  if (!c) return null;
  const n = toClipTime(c, f);
  return Math.floor(frameMiddleSeconds(n, doc.settings.fps) * fileFps + 1e-9);
}

describe.skipIf(!ffmpeg)('the export shows the frame the preview shows, at every rate', () => {
  const cases: [number, string][] = [
    [23.976, '24000/1001'],
    [29.97, '30000/1001'],
    [59.94, '60000/1001'],
    [30, '30'],
    // Footage at another rate than the project: 30 fps footage in a 29.97 project, and 24 fps in 60
    // (where a picture starts exactly on a frame's middle: the preview shows it there, so does the export).
    [29.97, '30'],
    [60, '24'],
  ];
  for (const [projectFps, fileRate] of cases) {
    it(`${fileRate} fps footage in a ${projectFps} fps project: clip starts, the cut, band edges, the out point, a held frame`, () => {
      const { doc, fileFps } = project(projectFps, fileRate);
      const got = readCodes(renderPlan(doc, projectFps));
      const total = Math.max(...doc.clips.map(clipEnd));
      expect(got.length).toBe(total);
      const wrong: string[] = [];
      for (let f = 0; f < total; f += 1) {
        const want = previewFrame(doc, f, fileFps);
        if (got[f] !== want) wrong.push(`timeline ${f}: export ${got[f]}, preview ${want}`);
      }
      expect(wrong.slice(0, 8), `${wrong.length} frames differ`).toEqual([]);
      // The places late frames were found at: the first frame of each clip and the last of C (its out point).
      const c = doc.clips.find((x) => x.id === 'c')!;
      expect(got[0]).toBe(previewFrame(doc, 0, fileFps));
      expect(got[clipEnd(c) - 1]).toBe(previewFrame(doc, clipEnd(c) - 1, fileFps));
    }, 300_000);
  }

  it('ffmpeg reads the exact rates', () => {
    expect(fpsArg(59.94)).toBe('60000/1001');
    expect(fpsArg(29.97)).toBe('30000/1001');
    expect(fpsArg(23.976)).toBe('24000/1001');
    expect(fpsArg(30)).toBe('30');
  });
});
