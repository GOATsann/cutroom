import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type Author, type Doc, type ProjectFile } from '../../src/core';
import { displayToHlg, hlgToDisplay, lightToHlgCube, linearToPq, pqToHlg, sceneToHlg, sdrDecodeCube, sdrToHlgPixel } from '../../src/core/hdr';
import { renderPreview } from '../../src/agent/preview';
import { TOOLS } from '../../src/agent/tools';
import { findTool } from '../../src/main/ffprobe';
import { HDR_TAGS, SOFTWARE_HDR_ENCODER, hardwareCandidates, hdrBitrate, pickHdrEncoder, trialArgs, type HdrEncoder } from '../../src/main/export/hdrEncoder';
import { runExport } from '../../src/main/export/job';
import { buildExportPlan, planRuns } from '../../src/main/export/plan';
import { LocalFfmpegTarget, filterGraphFlagSync } from '../../src/main/export/target';
import { JobQueue } from '../../src/main/jobQueue';
import { cleanProxyLeftovers, makeReverseProxy } from '../../src/main/reverseProxy';
import { ensureHdrExportLuts, toneMapFor, type ToneMap } from '../../src/main/tonemap';
import { cleanExportOptions, defaultDynamicRange, footageRange, type DynamicRange, type TextDrawingMessage } from '../../src/shared/export';
import { makeHdrClip } from './hdrClips';

/**
 * The export's dynamic range. The choice and its default, the HDR
 * export (HEVC Main 10, HLG with BT.2020, tagged), where SDR footage, captions and PQ land in it,
 * looks on the HLG signal, the SDR export of the same timeline, frame timing across segments, and
 * the reversed copies of HDR footage.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');
const W = 320;
const H = 180;
let dir = '';
let jobs = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-m61-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function run(tool: string, args: string[]): Buffer {
  const r = spawnSync(tool, args, { timeout: 180_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${tool} failed: ${String(r.stderr).slice(-800)}`);
  return r.stdout as Buffer;
}
/** What ffprobe says about a file's picture. */
const stream = (file: string) =>
  (JSON.parse(run(ffprobe!, ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=codec_name,profile,pix_fmt,codec_tag_string,color_transfer,color_primaries,color_space,color_range,nb_read_frames:stream_side_data_list', '-of', 'json', file]).toString()) as { streams: Record<string, unknown>[] }).streams[0];
/** Frame n of a file as 10-bit Y'CbCr 4:4:4 planes (the values the file holds), with filters first if given. */
function planes(file: string, n: number, pre: string[] = []): { y: Uint16Array; u: Uint16Array; v: Uint16Array } {
  const raw = run(ffmpeg!, ['-v', 'error', '-i', file, '-vf', [`select=eq(n\\,${n})`, ...pre, 'format=yuv444p10le'].join(','), '-frames:v', '1', '-f', 'rawvideo', '-']);
  const all = new Uint16Array(raw.buffer, raw.byteOffset, W * H * 3);
  return { y: all.subarray(0, W * H), u: all.subarray(W * H, 2 * W * H), v: all.subarray(2 * W * H) };
}
const at = (p: Uint16Array, x: number, y: number) => p[Math.round(y) * W + Math.round(x)];
/** Average of a small block (encoders smooth single pixels). */
const block = (p: Uint16Array, x: number, y: number, r = 3) => {
  let s = 0;
  let n = 0;
  for (let j = -r; j <= r; j += 1) for (let i = -r; i <= r; i += 1) {
    s += at(p, x + i, y + j);
    n += 1;
  }
  return s / n;
};
const meanAbs = (a: Uint16Array, b: Uint16Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
  return s / a.length;
};
/** A 10-bit limited-range luma code for a signal of 0 to 1. */
const code = (signal: number) => 64 + 876 * signal;

describe('the export choice: SDR or HDR', () => {
  const doc = (clips: { media: string; frames: number; track?: string }[], text = false) => ({
    tracks: [{ id: 'v', kind: 'video' }, { id: 'a', kind: 'audio' }, { id: 'c', kind: 'captions' }],
    media: [
      { id: 'hdr', kind: 'video', probe: { hdr: true } },
      { id: 'sdr', kind: 'video', probe: {} },
      { id: 'img', kind: 'image', probe: {} },
      { id: 'snd', kind: 'audio', probe: {} },
    ],
    clips: [...clips.map((c, i) => ({ trackId: c.track ?? 'v', mediaId: c.media, start: i * 1000, in: 0, out: c.frames })), ...(text ? [{ trackId: 'c', mediaId: null, start: 0, in: 0, out: 30 }] : [])],
  });

  it('counts the picture footage on the timeline by duration (sound, captions and unused media are not footage)', () => {
    expect(footageRange(doc([{ media: 'hdr', frames: 300 }, { media: 'sdr', frames: 100 }, { media: 'img', frames: 50 }, { media: 'snd', frames: 900, track: 'a' }], true))).toEqual({ hdr: 300, total: 450 });
    // A clip at another speed counts by its length on the timeline.
    expect(footageRange({ ...doc([]), clips: [{ trackId: 'v', mediaId: 'hdr', start: 0, in: 0, out: 100, length: 50 }] })).toEqual({ hdr: 50, total: 50 });
  });

  it('starts with HDR only when everything in the picture is HDR footage; any SDR clip, image, caption or text makes it SDR', () => {
    expect(defaultDynamicRange(doc([{ media: 'hdr', frames: 300 }, { media: 'hdr', frames: 200 }]))).toBe('hdr');
    expect(defaultDynamicRange(doc([{ media: 'hdr', frames: 300 }, { media: 'snd', frames: 900, track: 'a' }]))).toBe('hdr');
    expect(defaultDynamicRange(doc([{ media: 'hdr', frames: 3000 }, { media: 'sdr', frames: 10 }]))).toBe('sdr');
    expect(defaultDynamicRange(doc([{ media: 'hdr', frames: 3000 }, { media: 'img', frames: 10 }]))).toBe('sdr');
    expect(defaultDynamicRange(doc([{ media: 'hdr', frames: 3000 }], true))).toBe('sdr');
    expect(defaultDynamicRange(doc([{ media: 'sdr', frames: 300 }]))).toBe('sdr');
    expect(defaultDynamicRange(doc([]))).toBe('sdr');
  });

  it('checks the choice from the page: "hdr" or "sdr", anything else is SDR', () => {
    expect(cleanExportOptions({ dynamicRange: 'hdr' }).dynamicRange).toBe('hdr');
    expect(cleanExportOptions({ dynamicRange: 'sdr' }).dynamicRange).toBe('sdr');
    expect(cleanExportOptions({ dynamicRange: 'HLG' }).dynamicRange).toBe('sdr');
    expect(cleanExportOptions({}).dynamicRange).toBe('sdr');
    expect(cleanExportOptions({ toneMap: false })).not.toHaveProperty('toneMap');
  });

  it('agents choose it too: render_preview takes dynamicRange', () => {
    const shape = TOOLS.find((t) => t.name === 'render_preview')!.shape as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>;
    expect(shape.dynamicRange.safeParse('hdr').success).toBe(true);
    expect(shape.dynamicRange.safeParse('sdr').success).toBe(true);
    expect(shape.dynamicRange.safeParse(undefined).success).toBe(true);
    expect(shape.dynamicRange.safeParse('dolby').success).toBe(false);
  });
});

describe('SDR and PQ into HLG (core/hdr.ts)', () => {
  it('puts SDR white at 75% HLG (203 nits, BT.2408), black at black, and keeps greys neutral', () => {
    const white = sdrToHlgPixel([1, 1, 1]);
    for (const c of white) expect(c).toBeCloseTo(0.75, 2);
    // 75% HLG is 203 nits on a 1000-nit display.
    expect(hlgToDisplay([white[0], white[1], white[2]])[0] * 100).toBeCloseTo(203, 0);
    expect(sdrToHlgPixel([0, 0, 0])).toEqual([0, 0, 0]);
    const grey = sdrToHlgPixel([0.5, 0.5, 0.5]);
    expect(grey[0]).toBeCloseTo(grey[1], 6);
    expect(grey[1]).toBeCloseTo(grey[2], 6);
    // Mid grey: gamma 2.4 light, scaled to 203 nits, as HLG.
    expect(grey[0]).toBeCloseTo(displayToHlg(0.5 ** 2.4, 203), 6);
    // Monotonic.
    let last = -1;
    for (let v = 0; v <= 1.0001; v += 0.02) {
      const g = sdrToHlgPixel([v, v, v])[0];
      expect(g).toBeGreaterThan(last - 1e-12);
      last = g;
    }
  });

  it('keeps a saturated BT.709 colour inside BT.2020 (no channel below zero or over SDR white)', () => {
    for (const rgb of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [0.9, 0.2, 0.6]] as const) {
      const o = sdrToHlgPixel(rgb);
      for (const c of o) {
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(0.7501);
      }
    }
    // Pure BT.709 red is a less saturated colour in BT.2020: some green and blue come in.
    const red = sdrToHlgPixel([1, 0, 0]);
    expect(red[0]).toBeGreaterThan(red[1]);
    expect(red[1]).toBeGreaterThan(0.1);
  });

  it('PQ becomes the HLG signal that shows the same light on a 1000-nit display', () => {
    for (const nits of [1, 50, 203, 600, 1000]) {
      const hlg = pqToHlg(linearToPq(nits / 100));
      expect(hlgToDisplay([hlg, hlg, hlg])[0] * 100).toBeCloseTo(nits, nits < 10 ? 1 : 0);
    }
    // Light over 1000 nits is clipped at the HLG peak.
    expect(pqToHlg(linearToPq(40))).toBeCloseTo(1, 6);
    expect(pqToHlg(0)).toBe(0);
  });

  it('writes its LUTs as .cube files for lut1d', () => {
    const d = sdrDecodeCube(3).trim().split('\n');
    expect(d[1]).toBe('LUT_1D_SIZE 3');
    expect(Number(d[3].split(' ')[0])).toBeCloseTo(0.5 ** 2.4, 6);
    expect(Number(lightToHlgCube(5).trim().split('\n').at(-1)!.split(' ')[0])).toBeCloseTo(0.75, 2);
  });
});

describe('the HDR encoder (export/hdrEncoder.ts)', () => {
  it('tries hardware encoders by system, never by device: VideoToolbox on macOS, NVENC and Quick Sync on Windows, those and VAAPI on Linux', () => {
    expect(hardwareCandidates('darwin')).toEqual(['hevc_videotoolbox']);
    expect(hardwareCandidates('win32')).toEqual(['hevc_nvenc', 'hevc_amf', 'hevc_qsv']);
    expect(hardwareCandidates('linux')).toEqual(['hevc_nvenc', 'hevc_qsv', 'hevc_vaapi']);
  });

  it('the fallback is libx265 in ten bits, tagged HLG with BT.2020 like the rest', () => {
    const args = SOFTWARE_HDR_ENCODER.codec('high', 1080, 1920, 30);
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'libx265', '-profile:v', 'main10']));
    expect(SOFTWARE_HDR_ENCODER.filters).toEqual(['format=yuv420p10le']);
    expect(HDR_TAGS).toEqual(['-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv', '-tag:v', 'hvc1']);
    // The trial runs the encoder exactly as the export does (same filters, options and tags).
    expect(trialArgs(SOFTWARE_HDR_ENCODER)).toEqual(expect.arrayContaining([...SOFTWARE_HDR_ENCODER.codec('small', 320, 240, 30), ...HDR_TAGS]));
  });

  it('gives hardware encoders a bit rate by picture size, rate and quality (about 10 Mbit/s for 1080 x 1920 at 30, High)', () => {
    expect(hdrBitrate('high', 1080, 1920, 30)).toBeGreaterThan(8_000_000);
    expect(hdrBitrate('high', 1080, 1920, 30)).toBeLessThan(12_000_000);
    expect(hdrBitrate('small', 1080, 1920, 30)).toBeLessThan(hdrBitrate('medium', 1080, 1920, 30));
    expect(hdrBitrate('small', 16, 16, 1)).toBe(300_000);
  });

  it.skipIf(!ffmpeg)('picks an encoder that works here (a hardware one where ffmpeg has it and it runs; else libx265)', async () => {
    const picked = await pickHdrEncoder();
    expect(['hevc_videotoolbox', 'hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'hevc_vaapi', 'libx265']).toContain(picked.name);
    expect(picked.hardware).toBe(picked.name !== 'libx265');
    if (picked.hardware) expect(hardwareCandidates()).toContain(picked.name);
    console.log(`HDR encoder picked here: ${picked.name}`);
  }, 60_000);
});

describe.skipIf(!ffmpeg || !ffprobe)('exports through ffmpeg', () => {
  let hlg = '';
  let pq = '';
  let white = '';
  let caption: Uint8Array = new Uint8Array();
  const BOX = { w: 120, h: 40, cx: 160, cy: 40 };

  beforeAll(() => {
    hlg = join(dir, 'hlg10.mov');
    pq = join(dir, 'pq10.mov');
    white = join(dir, 'white.mp4');
    makeHdrClip(hlg, { transfer: 'hlg', bits: 10, frames: 12, width: W, height: H });
    makeHdrClip(pq, { transfer: 'pq', bits: 10, frames: 12, width: W, height: H });
    // An SDR clip: white, BT.709, as any camera or screen recording has it.
    run(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=white:s=${W}x${H}:r=30:d=0.4`, '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', '-c:v', 'libx264', '-crf', '10', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', white]);
    // A caption as the page draws it: here a plain white box (opaque), the brightest a caption can be.
    caption = run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=white:s=${BOX.w}x${BOX.h},format=rgba`, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-']);
  }, 180_000);

  /** HLG (0 to 10, with a caption), PQ (10 to 20), SDR white (20 to 30), HLG with a look (30 to 40). */
  function timeline(): { doc: Doc; texts: TextDrawingMessage[] } {
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    const c = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    const probe = (hdr: boolean) => ({ durationSec: 0.4, hasVideo: true, hasAudio: false, width: W, height: H, fps: 30, ...(hdr ? { hdr: true } : {}) });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'hlg', path: hlg, name: 'hlg.mov', kind: 'video', probe: probe(true), proxy: null } });
    exec({ type: 'addMedia', media: { id: 'pq', path: pq, name: 'pq.mov', kind: 'video', probe: probe(true), proxy: null } });
    exec({ type: 'addMedia', media: { id: 'white', path: white, name: 'white.mp4', kind: 'video', probe: probe(false), proxy: null } });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'hlg', start: 0, in: 0, out: 10 } });
    exec({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'pq', start: 10, in: 0, out: 10 } });
    exec({ type: 'addClip', clip: { id: 'c3', trackId: v, mediaId: 'white', start: 20, in: 0, out: 10 } });
    // One stop darker: the look's matrix is 0.5 on each channel.
    exec({ type: 'addClip', clip: { id: 'c4', trackId: v, mediaId: 'hlg', start: 30, in: 0, out: 10, adjust: { exposure: -1, contrast: 1, saturation: 1, temperature: 0 } } });
    exec({ type: 'addClip', clip: { id: 't1', trackId: c, mediaId: null, text: 'Caption', start: 0, in: 0, out: 10 } });
    return { doc: ed.doc, texts: [{ clipId: 't1', png: caption, width: BOX.w, height: BOX.h, cx: BOX.cx, cy: BOX.cy, scale: 1, rotation: 0 }] };
  }

  async function exportTimeline(dynamicRange: DynamicRange, encoder?: HdrEncoder): Promise<{ out: string; notes: string[]; seconds: number }> {
    const { doc, texts } = timeline();
    const id = (jobs += 1);
    const out = join(dir, `out-${id}.mp4`);
    const started = Date.now();
    const notes = await runExport(
      { doc, options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange, captions: 'video' }, texts, outFile: out, workDir: join(dir, `work-${id}`), stamps: new Map(), hdrEncoder: encoder },
      new LocalFfmpegTarget({ timeoutMs: 170_000, stallMs: 120_000 }),
      { progress: () => undefined },
      new AbortController().signal,
    );
    return { out, notes, seconds: (Date.now() - started) / 1000 };
  }

  /** The grey ramp of the test footage (bottom quarter): the light at x, as a share of the brightest. */
  const rampLight = (x: number) => x / (W - 1);
  const RAMP_Y = Math.round(H * 0.88);
  const RAMP_X = [0.25, 0.5, 0.75].map((k) => Math.round(k * (W - 1)));

  it('an HDR export is HEVC Main 10, HLG with BT.2020, tagged in the file (ffprobe), with the fallback encoder and with the one picked here', async () => {
    const picked = await pickHdrEncoder();
    for (const encoder of picked.hardware ? [SOFTWARE_HDR_ENCODER, picked] : [SOFTWARE_HDR_ENCODER]) {
      const { out, notes, seconds } = await exportTimeline('hdr', encoder);
      console.log(`HDR export of 40 frames at ${W}x${H} with ${encoder.name}: ${seconds.toFixed(1)} s`);
      expect(notes).toEqual([]);
      expect(stream(out), encoder.name).toMatchObject({
        codec_name: 'hevc',
        profile: 'Main 10',
        pix_fmt: 'yuv420p10le',
        codec_tag_string: 'hvc1',
        color_transfer: 'arib-std-b67',
        color_primaries: 'bt2020',
        color_space: 'bt2020nc',
        color_range: 'tv',
        nb_read_frames: '40',
      });
      // No Dolby Vision record: the export is plain HLG, which every HDR player reads.
      const side = (stream(out).side_data_list as { side_data_type?: string }[] | undefined) ?? [];
      expect(side.some((s) => /DOVI/.test(s.side_data_type ?? ''))).toBe(false);

      // An HLG clip keeps its picture (outside the caption): the file's own values.
      const got = planes(out, 5);
      const src = planes(hlg, 5);
      const below = (p: Uint16Array) => p.subarray(W * 70); // rows under the caption box
      expect(meanAbs(below(got.y), below(src.y)), `${encoder.name}: HLG luma`).toBeLessThan(8);
      expect(meanAbs(below(got.u), below(src.u)), `${encoder.name}: HLG chroma`).toBeLessThan(8);

      // A caption (white) lands at HDR reference white: 75% HLG, not at the HLG peak (blown out).
      const cap = block(got.y, BOX.cx, BOX.cy, 6);
      expect(cap, `${encoder.name}: caption white`).toBeGreaterThan(code(0.75) - 16);
      expect(cap, `${encoder.name}: caption white`).toBeLessThan(code(0.75) + 16);
      expect(Math.abs(block(got.u, BOX.cx, BOX.cy, 6) - 512)).toBeLessThan(8);
      expect(Math.abs(block(got.v, BOX.cx, BOX.cy, 6) - 512)).toBeLessThan(8);

      // A PQ clip becomes HLG with the same light: the grey ramp, by its nits.
      const fromPq = planes(out, 15);
      for (const x of RAMP_X) {
        const want = code(displayToHlg(rampLight(x) * 1000, 1));
        expect(Math.abs(block(fromPq.y, x, RAMP_Y) - want), `${encoder.name}: PQ ramp at ${x}`).toBeLessThan(20);
      }

      // An SDR clip (white) lands at HDR reference white too, neutral.
      const sdr = planes(out, 25);
      const sdrWhite = block(sdr.y, W / 2, H / 2, 8);
      console.log(`${encoder.name}: SDR white in the HDR export is luma code ${sdrWhite.toFixed(0)} of 10 bits (75% HLG is ${code(0.75).toFixed(0)}); a caption's white ${cap.toFixed(0)}`);
      expect(Math.abs(sdrWhite - code(0.75))).toBeLessThan(12);
      expect(Math.abs(block(sdr.u, W / 2, H / 2, 8) - 512)).toBeLessThan(6);
      expect(Math.abs(block(sdr.v, W / 2, H / 2, 8) - 512)).toBeLessThan(6);

      // A look on an HDR clip is its matrix on the HLG signal: one stop down halves the signal.
      const looked = planes(out, 35);
      for (const x of RAMP_X) {
        const want = code(0.5 * sceneToHlg(rampLight(x)));
        expect(Math.abs(block(looked.y, x, RAMP_Y) - want), `${encoder.name}: look at ${x}`).toBeLessThan(16);
      }
    }
  }, 180_000);

  it('an SDR export of the same timeline is H.264 with BT.709; the HDR clips go through THE tone map, SDR footage and captions untouched', async () => {
    const { out, notes } = await exportTimeline('sdr');
    expect(notes).toEqual([]);
    expect(stream(out)).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709', nb_read_frames: '40' });
    // (With a tone map, the file is read through it from its first frame, as the export reads the clip.)
    const rgb = (file: string, n: number, toneMap: ToneMap | null = null) =>
      run(ffmpeg!, ['-v', 'error', ...(toneMap?.global ?? []), '-i', file, '-vf', [...(toneMap?.filters ?? []), `select=eq(n\\,${n})`, 'scale=96:54:flags=area:in_color_matrix=bt709:in_range=tv', 'format=rgb24'].join(','), '-frames:v', '1', '-f', 'rawvideo', '-']);
    const diff = (a: Buffer, b: Buffer, fromRow = 0) => {
      let s = 0;
      let n = 0;
      for (let i = fromRow * 96 * 3; i < a.length; i += 1) {
        s += Math.abs(a[i] - b[i]);
        n += 1;
      }
      return s / n;
    };
    // The reference: the same conversion straight on the original (rows under the caption).
    for (const [file, n, f] of [[hlg, 5, 5], [pq, 5, 15]] as const) {
      const ref = rgb(file, n, (await toneMapFor(file, ''))!);
      expect(diff(rgb(out, f), ref, 22), `frame ${f}`).toBeLessThan(4);
    }
    // SDR white stays white, and so does the caption.
    const sdr = planes(out, 25);
    expect(Math.abs(block(sdr.y, W / 2, H / 2, 8) - 940)).toBeLessThan(8);
    expect(Math.abs(block(planes(out, 5).y, BOX.cx, BOX.cy, 6) - 940)).toBeLessThan(8);
  }, 180_000);

  it('an HDR export keeps every frame on its own frame, across segment joins (a clip that shows its frame number)', async () => {
    // Footage whose frame k shows k as 8 bars (white or black), SDR.
    const codeFile = join(dir, 'code.mp4');
    const lum = `if(lt(X,${8 * 16}),if(mod(floor(N/pow(2,floor(X/16))),2),235,16),128)`;
    run(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=30:d=4,format=yuv420p,geq=lum='${lum}':cb=128:cr=128`, '-c:v', 'libx264', '-qp', '0', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p', codeFile]);
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'm', path: codeFile, name: 'code.mp4', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: W, height: H, fps: 30 }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'c', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm', start: 0, in: 7, out: 82 } });
    const picked = await pickHdrEncoder();
    for (const encoder of picked.hardware ? [SOFTWARE_HDR_ENCODER, picked] : [SOFTWARE_HDR_ENCODER]) {
      const workDir = join(dir, `seg-${(jobs += 1)}`);
      mkdirSync(workDir, { recursive: true });
      const out = join(workDir, 'out.mp4');
      const hdr = { encoder, sources: new Map(), luts: await ensureHdrExportLuts(join(workDir, 'hdr')) };
      const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'hdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, hdr, maxSegmentFrames: 30 }, out);
      expect(plan.segments.length).toBe(3);
      for (const f of plan.files) writeFileSync(f.path, f.content);
      for (const step of planRuns(plan)) {
        for (const f of step.files) writeFileSync(f.path, f.content);
        run(ffmpeg!, step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')));
      }
      // Every exported frame, small and grey: frame j shows source frame 7 + j.
      const raw = run(ffmpeg!, ['-v', 'error', '-i', out, '-vf', `crop=${8 * 16}:8:0:${H / 2},scale=8:1:flags=area,format=gray`, '-f', 'rawvideo', '-']);
      expect(raw.length, encoder.name).toBe(75 * 8);
      for (let j = 0; j < 75; j += 1) {
        let n = 0;
        for (let b = 0; b < 8; b += 1) if (raw[j * 8 + b] > 90) n |= 1 << b;
        expect(n, `${encoder.name}: frame ${j}`).toBe(7 + j);
      }
      expect(stream(out)).toMatchObject({ codec_name: 'hevc', profile: 'Main 10', codec_tag_string: 'hvc1', color_transfer: 'arib-std-b67', nb_read_frames: '75' });
    }
  }, 180_000);

  it('render_preview in HDR (agents): an HEVC Main 10, HLG render, and the pictures it returns are SDR stills, not washed out', async () => {
    const { doc } = timeline();
    const file: ProjectFile = { ...new Editor().toFile(), doc };
    const env = { dir: join(dir, 'previews'), queue: new JobQueue(1), resolveMedia: async (p: string) => p, stamp: async () => '' };
    const hdr = await renderPreview(file, { from: 0, to: 40, frames: 2, dynamicRange: 'hdr' }, env);
    expect(stream(hdr.path)).toMatchObject({ codec_name: 'hevc', profile: 'Main 10', color_transfer: 'arib-std-b67', color_primaries: 'bt2020' });
    expect(hdr.frames).toHaveLength(2);
    expect(hdr.notes.join(' ')).toContain('Rendered in HDR');
    const luma = (n: number) => planes(hdr.path, n).y.reduce((t, v) => t + v, 0) / (W * H);
    console.log(`render_preview HDR file: mean 10-bit luma ${luma(5).toFixed(0)} (HLG clip), ${luma(35).toFixed(0)} (the same clip one stop darker)`);
    const sdr = await renderPreview(file, { from: 0, to: 40, frames: 2 }, env);
    expect(stream(sdr.path)).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709' });
    // The same moments, as small pictures: the HDR render's stills look like the SDR render's.
    const small = (jpeg: Buffer) => {
      const f = join(dir, `still-${(jobs += 1)}.jpg`);
      writeFileSync(f, jpeg);
      return run(ffmpeg!, ['-v', 'error', '-i', f, '-vf', 'scale=96:54:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-']);
    };
    for (let i = 0; i < 2; i += 1) {
      const a = small(hdr.frames[i].jpeg);
      const b = small(sdr.frames[i].jpeg);
      let d = 0;
      for (let k = 0; k < a.length; k += 1) d += Math.abs(a[k] - b[k]);
      const mean = (x: Buffer) => (x.reduce((t, v) => t + v, 0) / x.length).toFixed(1);
      console.log(`render_preview still ${i} (frame ${hdr.frames[i].at}): HDR render against SDR render, mean difference ${(d / a.length).toFixed(1)} of 255 (mean level ${mean(a)} against ${mean(b)})`);
      const level = (x: Buffer) => x.reduce((t, v) => t + v, 0) / x.length;
      if (process.platform !== 'darwin' && i === 1) {
        // The clip made one stop darker, in an HDR render without Dolby Vision metadata (every
        // encoder but macOS's VideoToolbox, which writes it): libplacebo measures the darkened
        // scene and maps it brighter, where the SDR render darkens the already-mapped clip. The
        // same HDR file gives the same still on a Mac (measured: 72 of 255 on both; with
        // VideoToolbox's metadata 45). Measured difference: 21.5 with the pinned 9.1 build, 15.0
        // with Ubuntu's 6.1.1. So: lifted, never darker, and still the darkened clip (not near the
        // 20 that "looks the same" allows by more than that lift).
        expect(level(a)).toBeGreaterThan(level(b) - 3);
        expect(d / a.length).toBeLessThan(30);
        continue;
      }
      expect(d / a.length).toBeLessThan(20);
    }
  }, 180_000);

  it("a reversed HDR clip: the preview copy is SDR by THE tone map (H.264, BT.709), the export's master copy ten-bit with the file's tags", async () => {
    const encoder = await pickHdrEncoder();
    const toneMap = (await toneMapFor(hlg, 's'))!;
    const preview = await makeReverseProxy({ path: hlg, stamp: 's', in: 0, out: 10, fps: 30, toneMap }, join(dir, 'proxies'));
    expect(preview).toBeTruthy();
    expect(stream(preview!)).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', color_transfer: 'bt709', color_primaries: 'bt709', nb_read_frames: '10' });
    // Its first frame is the range's last (frame 9 of the file), as the tone map shows it.
    const small = (file: string, n: number, tm: ToneMap | null) =>
      run(ffmpeg!, ['-v', 'error', ...(tm?.global ?? []), '-i', file, '-vf', [...(tm?.filters ?? []), `select=eq(n\\,${n})`, 'scale=96:54:flags=area:in_color_matrix=bt709:in_range=tv', 'format=rgb24'].join(','), '-frames:v', '1', '-f', 'rawvideo', '-']);
    const a = small(preview!, 0, null);
    const b = small(hlg, 9, toneMap);
    let d = 0;
    for (let k = 0; k < a.length; k += 1) d += Math.abs(a[k] - b[k]);
    expect(d / a.length).toBeLessThan(5);
    const master = await makeReverseProxy({ path: hlg, stamp: 's', in: 0, out: 10, fps: 30, quality: 'master', hdr: { encoder } }, join(dir, 'proxies'));
    expect(stream(master!)).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p10le', color_transfer: 'arib-std-b67', color_primaries: 'bt2020', nb_read_frames: '10' });
    expect(meanAbs(planes(master!, 0).y, planes(hlg, 9).y)).toBeLessThan(6);
  }, 180_000);
});

describe('leftovers of the removed SDR preview copies', () => {
  it('at startup the old sdr-* files in the proxies folder are deleted; reversed copies stay', () => {
    const proxies = join(dir, 'old-proxies');
    mkdirSync(proxies, { recursive: true });
    const keep = `reverse-${'0'.repeat(32)}.mp4`;
    for (const name of [`sdr-${'a'.repeat(32)}.mp4`, `sdr-${'b'.repeat(32)}.mp4.part`, `sdr-${'b'.repeat(32)}.mp4.part.pid`, keep]) writeFileSync(join(proxies, name), 'x');
    mkdirSync(join(proxies, `reverse-${'1'.repeat(32)}.mp4.parts`));
    cleanProxyLeftovers(proxies);
    expect(readdirSync(proxies)).toEqual([keep]);
  });
});

describe('a look on a wide-gamut screen (shared/displayColor.ts)', () => {
  it('knows the screens that need the conversions around a look: P3 and other wide primaries; sRGB and unknown ones need none', async () => {
    const { displayGamut } = await import('../../src/shared/displayColor');
    expect(displayGamut('{primaries:BT709, transfer:SRGB, matrix:RGB, range:FULL}')).toBeNull();
    expect(displayGamut('')).toBeNull();
    expect(displayGamut(undefined)).toBeNull();
    expect(displayGamut('{primaries:CUSTOM, transfer:SRGB}')).toBeNull();
    const p3 = displayGamut('{primaries:P3, transfer:SRGB, matrix:RGB, range:FULL}')!;
    // sRGB red in Display P3 (linear): 0.8225, 0.0332, 0.0171, and back; white stays white.
    const mul = (m: number[], v: number[]) => [0, 1, 2].map((r) => m[r * 3] * v[0] + m[r * 3 + 1] * v[1] + m[r * 3 + 2] * v[2]);
    const red = mul(p3.fromSrgb, [1, 0, 0]);
    expect(red[0]).toBeCloseTo(0.8225, 3);
    expect(red[1]).toBeCloseTo(0.0332, 3);
    expect(red[2]).toBeCloseTo(0.0171, 3);
    const back = mul(p3.toSrgb, red);
    expect(back[0]).toBeCloseTo(1, 6);
    expect(back[1]).toBeCloseTo(0, 6);
    for (const c of mul(p3.toSrgb, [1, 1, 1])) expect(c).toBeCloseTo(1, 6);
    expect(displayGamut('{primaries:BT2020, transfer:PQ}')).not.toBeNull();
  });
});
