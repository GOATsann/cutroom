import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installedBinary, modelReady } from '../../src/main/stt/setup';
import { transcribe } from '../../src/main/stt/run';
import { findTool } from '../../src/main/ffprobe';
import { sttTestDir } from './sttCache';

/**
 * Word timing and speed on a clip with known sentence onsets. Runs only when
 * CUTROOM_MEASURE_CLIP names a video and CUTROOM_MEASURE_TRUTH its truth file ({ truth: [{ start, end,
 * text }] }), with the Small model in the test cache. It prints each sentence's first-word error.
 */
const clip = process.env.CUTROOM_MEASURE_CLIP ?? '';
const truthFile = process.env.CUTROOM_MEASURE_TRUTH ?? '';

describe.skipIf(!clip || !existsSync(clip) || !existsSync(truthFile))('word timing on a measured clip (Small)', () => {
  it('first words land on the sentence onsets', async () => {
    const dir = sttTestDir();
    const bin = await installedBinary(dir);
    expect(bin).toBeTruthy();
    expect(await modelReady(dir, 'small')).toBe(true);
    const work = mkdtempSync(join(tmpdir(), 'cutroom-measure-'));
    try {
      const r = await transcribe({ bin: bin!, model: join(dir, 'models', 'ggml-small.bin'), modelId: 'small', ffmpeg: findTool('ffmpeg')!, file: clip, language: 'auto', workDir: work });
      const truth = (JSON.parse(readFileSync(truthFile, 'utf8')) as { truth: { start: number; end: number; text: string }[] }).truth;
      const errs: number[] = [];
      for (const s of truth) {
        const first = r.words.reduce((b, w) => (Math.abs(w.start - s.start) < Math.abs(b.start - s.start) ? w : b));
        const inside = r.words.filter((w) => w.start >= s.start - 0.3 && w.start < s.end);
        const lastEnd = inside.length ? inside[inside.length - 1].end : NaN;
        errs.push(first.start - s.start);
        console.log(`onset ${s.start.toFixed(2)}: "${first.text}" at ${first.start.toFixed(2)} (${((first.start - s.start) * 1000).toFixed(0)} ms); last word ends ${lastEnd.toFixed(2)} vs speech end ${s.end.toFixed(2)} (${((lastEnd - s.end) * 1000).toFixed(0)} ms)`);
      }
      const abs = errs.map(Math.abs);
      console.log(`Small: ${r.audioSec.toFixed(1)} s in ${r.tookSec.toFixed(2)} s (${((r.tookSec / r.audioSec) * 60).toFixed(1)} s per minute); onset error mean ${((abs.reduce((a, b) => a + b, 0) / abs.length) * 1000).toFixed(0)} ms, worst ${(Math.max(...abs) * 1000).toFixed(0)} ms`);
      // No word starts in the silence before the first sentence.
      expect(r.words[0].start).toBeGreaterThan(truth[0].start - 0.15);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 600_000);
});
