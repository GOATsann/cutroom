import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type Author } from '../../src/core';
import { colorTags } from '../../src/main/colorTags';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, planRuns } from '../../src/main/export/plan';
import { colorReading, type ColorReading } from '../../src/shared/colorMatrix';
import { filterGraphFlagSync } from '../../src/main/export/target';

/**
 * Untagged colour video in the export: read as Chromium, and so the preview, reads it on each system
 * (earlier versions read untagged SD as BT.601 everywhere and corrected the preview), with
 * the matrix named to ffmpeg. On macOS that is BT.709 whatever the size; on Linux BT.601 under 720
 * lines. 75% colour bars made the way the system reads them, untagged, come out as
 * they were made; a file tagged BT.601 is still read by its tag.
 */

const USER: Author = { kind: 'user', name: 'You' };
const ffmpeg = findTool('ffmpeg');
/** The 75% bars and the strong red, left to right. */
export const BARS: readonly (readonly [number, number, number])[] = [
  [191, 191, 191],
  [191, 191, 0],
  [0, 191, 191],
  [0, 191, 0],
  [191, 0, 191],
  [191, 0, 0],
  [0, 0, 191],
  [230, 40, 40],
];
let dir = '';

function run(args: string[]) {
  const r = spawnSync(ffmpeg!, args, { timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-1500)}`);
  return r.stdout as Buffer;
}

/** geq expressions drawing BARS as vertical bands. */
function barsExpr(): string {
  const n = BARS.length;
  const pick = (k: number) => BARS.reduceRight((acc, b, i) => (i === n - 1 ? String(b[k]) : `if(lt(X*${n},W*${i + 1}),${b[k]},${acc})`), '');
  return `geq=r='${pick(0)}':g='${pick(1)}':b='${pick(2)}'`;
}

/** Untagged H.264 bars of this size, made with `matrix` (as a camera or tool that writes no tags). */
function makeBars(name: string, w: number, h: number, matrix: 'bt601' | 'bt709') {
  const path = join(dir, `${name}.mp4`);
  run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${w}x${h}:r=30:d=0.2,format=gbrp`, '-vf', `${barsExpr()},scale=out_color_matrix=${matrix}:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown:range=unknown`, '-c:v', 'libx264', '-qp', '0', path]);
  return path;
}

beforeAll(() => {
  if (ffmpeg) dir = mkdtempSync(join(tmpdir(), 'cutroom-m5-color-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!ffmpeg)('untagged colour (export)', () => {
  it.each([
    ['darwin', 'bt709'],
    ['linux', 'bt601'],
  ] as const)('on %s: SD (480p) bars made with %s and HD (1080p) bars made with BT.709, both untagged, export as made', async (platform, sdMatrix) => {
    const sd = makeBars(`sd-${platform}`, 854, 480, sdMatrix);
    const hd = makeBars(`hd-${platform}`, 1920, 1080, 'bt709');
    const W = 320;
    const H = 180;
    const ed = new Editor();
    const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
    exec({ type: 'addMedia', media: { id: 'sd', path: sd, name: 'sd', kind: 'video', probe: { durationSec: 0.2, hasVideo: true, hasAudio: false, width: 854, height: 480, fps: 30 }, proxy: null } });
    exec({ type: 'addMedia', media: { id: 'hd', path: hd, name: 'hd', kind: 'video', probe: { durationSec: 0.2, hasVideo: true, hasAudio: false, width: 1920, height: 1080, fps: 30 }, proxy: null } });
    const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    exec({ type: 'addClip', clip: { id: 'a', trackId: video, mediaId: 'sd', start: 0, in: 0, out: 3, fit: 'fill' } });
    exec({ type: 'addClip', clip: { id: 'b', trackId: video, mediaId: 'hd', start: 3, in: 0, out: 3, fit: 'fill' } });
    // As the export job decides it (src/main/export/job.ts).
    const colorIn = new Map<string, ColorReading>();
    for (const m of ed.doc.media) {
      const c = (await colorTags(m.path))!;
      expect(c.matrix).toBe('');
      colorIn.set(m.id, colorReading({ matrix: c.matrix, range: c.range, pixFmt: c.pixFmt, height: c.height }, platform));
    }
    expect(colorIn.get('sd')!.matrix).toBe(sdMatrix);
    expect(colorIn.get('hd')!.matrix).toBe('bt709');
    const workDir = join(dir, `work-${platform}`);
    mkdirSync(workDir, { recursive: true });
    const out = join(dir, `bars-${platform}.mp4`);
    const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, colorIn }, out);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    const graphs: string[] = [];
    for (const step of planRuns(plan)) {
      for (const f of step.files) {
        writeFileSync(f.path, f.content);
        graphs.push(f.content);
      }
      const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
      run(args);
    }
    // The matrix and range are named to ffmpeg, never left to its default.
    const all = graphs.join('\n');
    expect(all).toContain('in_color_matrix=bt709:in_range=tv');
    if (sdMatrix === 'bt601') expect(all).toContain('in_color_matrix=bt601:in_range=tv');
    expect(all).not.toMatch(/scale=in_color_matrix=auto/);
    // Each bar's centre, as the export holds it (it is tagged BT.709, so any player reads it the same).
    const raw = run(['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const frameBytes = W * H * 3;
    for (const [label, f] of [['SD', 1], ['HD', 4]] as const) {
      let worst = 0;
      BARS.forEach((bar, i) => {
        const x = Math.round(((i + 0.5) / BARS.length) * W);
        const o = f * frameBytes + ((H >> 1) * W + x) * 3;
        for (let k = 0; k < 3; k += 1) worst = Math.max(worst, Math.abs(raw[o + k] - bar[k]));
      });
      console.log(`untagged ${label} bars through the export: worst ${worst} of 255`);
      expect(worst, label).toBeLessThanOrEqual(6);
    }
  }, 120_000);
});
