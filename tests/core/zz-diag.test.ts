import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { appleHelperRoot, buildAppleHelper, frameTimes, makeAppleFramesCopy } from '../../src/main/appleCopy';
import { findTool } from '../../src/main/ffprobe';
import { makeHdrClip } from './hdrClips';

it('diag', async () => {
  const out: unknown[][] = [];
  const W = 320, H = 180;
  const ff = findTool('ffmpeg')!;
  const dir = mkdtempSync(join(tmpdir(), 'diag-'));
  const h = await buildAppleHelper(resolve(__dirname, '../../native/mac/cutroom-sdrcopy.swift'), appleHelperRoot());
  if (typeof h === 'string') throw new Error(h);
  const a = join(dir, 'a.mov');
  makeHdrClip(a, { transfer: 'hlg', bits: 10, frames: 180, width: W, height: H });
  const pts = (await frameTimes(a))!;
  const sc = pts.timeBase.split('/')[1];
  const keys = String(spawnSync(findTool('ffprobe')!, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts,flags', '-of', 'csv=p=0', a]).stdout).split('\n').map((l, i) => (l.includes('K') ? i : -1)).filter((i) => i >= 0);
  const dec = (f: string): Buffer[] => {
    const b = spawnSync(ff, ['-v', 'error', '-i', f, '-vf', 'scale=in_color_matrix=bt709:in_range=tv,format=rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 }).stdout as Buffer;
    const n = W * H * 3;
    return Array.from({ length: b.length / n }, (_, i) => b.subarray(i * n, (i + 1) * n));
  };
  const diff = (x: Buffer, y: Buffer) => { let s = 0; for (let i = 0; i < x.length; i += 7) s += Math.abs(x[i] - y[i]); return s / (x.length / 7); };
  const mean = (x: Buffer) => [0, 1, 2].map((c) => { let s = 0, n = 0; for (let i = c; i < x.length; i += 21) { s += x[i]; n += 1; } return Math.round(s / n); });
  const run = (out: string, extra: string[]) => spawnSync(h.path, [a, out, '1000000', '8000000', ...extra], { timeout: 60000 });
  run(join(dir, 'w.mp4'), []);
  const whole = dec(join(dir, 'w.mp4'));
  out.push(['keys', keys.join(' '), 'tb', pts.timeBase, 'whole', whole.length]);
  const best = (x: Buffer) => { let b = 0, v = 1e9; whole.forEach((w, i) => { const d = diff(x, w); if (d < v) { v = d; b = i; } }); return `looks like ${b} (${v.toFixed(2)}) mean ${mean(x)}`; };
  for (const n of [0, 4, 15, 18, 32, 60, 75, 100, 158]) {
    for (const [from, to] of [[n, n + 1], [n, n + 3], [Math.max(0, n - 1), n + 1]]) {
      const o = join(dir, `p-${n}-${from}-${to}.mp4`);
      const r = run(o, ['range', String(pts.pts[from]), String(pts.pts[to]), sc]);
      out.push([`want ${n} range ${from}-${to}:`, String(r.stdout).trim().split('\n').join(' | '), '::', dec(o).map(best).join(' ; '), '(whole frame mean', String(mean(whole[n])), ')']);
    }
  }
  const o = join(dir, 'f.mp4');
  out.push([await makeAppleFramesCopy({ helper: h, path: a, out: o, workDir: join(dir, 'x'), frames: [4, 18, 32, 46, 60, 74], fps: 30, width: W, height: H }), dec(o).map(best).join(' ; ')]);
  writeFileSync('diag.txt', out.map((l) => l.join(' ')).join('\n') + '\n');
  expect(1).toBe(1);
}, 300000);
