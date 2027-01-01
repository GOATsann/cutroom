import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FRAME_RATES, aspectRatioLabel, evenSize, formatLabel, frameRateChoices, matchSources } from '../../src/renderer/src/aspect';
import { exportButtonText, exportPercent, exportRunning, exportShare, exportStepText, fileName } from '../../src/renderer/src/exportStatus';
import { addToast, type ToastItem } from '../../src/renderer/src/toastQueue';
import type { ExportProgress } from '../../src/shared/export';

/** Four small fixes: exports in the background, the project frame, aspect ratio names, frame rate choices. */

const root = join(__dirname, '..', '..');

describe('an export keeps running with its dialog closed', () => {
  const rendering = (done: number, total: number): ExportProgress => ({ id: 1, state: 'rendering', done, total });

  it('says when an export runs and how far it is', () => {
    expect(exportRunning(null)).toBe(false);
    expect(exportRunning({ id: 1, state: 'planning', done: 0, total: 1 })).toBe(true);
    expect(exportRunning({ id: 1, state: 'preparing', done: 1, total: 3 })).toBe(true);
    expect(exportRunning(rendering(5, 10))).toBe(true);
    expect(exportRunning({ id: 1, state: 'done', path: '/a/b.mp4', notes: [] })).toBe(false);
    expect(exportRunning({ id: 1, state: 'failed', message: 'x' })).toBe(false);
    expect(exportRunning({ id: 1, state: 'canceled', message: 'x' })).toBe(false);
    expect(exportPercent(rendering(42, 100))).toBe(42);
    expect(exportPercent(rendering(1, 3))).toBe(33);
    expect(exportPercent(rendering(0, 0))).toBe(0);
    expect(exportPercent(rendering(12, 10))).toBe(100);
    // Getting ready has no percentage yet; preparing footage has its own.
    expect(exportPercent({ id: 1, state: 'planning', done: 0, total: 1 })).toBe(0);
    expect(exportPercent({ id: 1, state: 'preparing', what: 'hdr', done: 60, total: 240 })).toBe(25);
  });

  it('one file\'s bar never goes back: footage to prepare is the first half', () => {
    const at = (state: 'preparing' | 'rendering', done: number, more: object = {}): ExportProgress => ({ id: 1, state, done, total: 100, ...more });
    const steps = [at('preparing', 0, { what: 'reversed' }), at('preparing', 40, { what: 'hdr' }), at('preparing', 100, { what: 'hdr' }), at('preparing', 3, { what: 'effects' }), at('rendering', 0, { prepared: true }), at('rendering', 50, { prepared: true }), at('rendering', 100, { prepared: true })];
    expect(steps.map(exportShare)).toEqual([0, 0.2, 0.5, 0.5, 0.5, 0.75, 1]);
    // Nothing to prepare: the video is the whole bar.
    expect(exportShare(at('rendering', 50))).toBe(0.5);
    expect(exportShare({ id: 1, state: 'done', path: '/a.mp4', notes: [] })).toBe(0);
  });

  it('the Export button says "Exporting 42%" (or "Getting ready" first)', () => {
    expect(exportButtonText({ id: 1, state: 'rendering', done: 42, total: 100 })).toBe('Exporting 42%');
    expect(exportButtonText({ id: 1, state: 'planning', done: 0, total: 1 })).toBe('Getting ready');
    expect(exportButtonText({ id: 1, state: 'preparing', what: 'hdr', done: 1, total: 2 })).toBe('Preparing 50%');
    // The dialog has room to say what is being prepared.
    expect(exportStepText({ id: 1, state: 'preparing', what: 'hdr', done: 1, total: 2 })).toBe('Converting HDR clips 50%');
    expect(exportStepText({ id: 1, state: 'preparing', what: 'reversed', done: 1, total: 4 })).toBe('Preparing reversed clips 25%');
    expect(exportStepText({ id: 1, state: 'rendering', done: 42, total: 100 })).toBe('Exporting 42%');
    expect(fileName('/home/me/Movies/trip.mp4')).toBe('trip.mp4');
    expect(fileName('C:\\Videos\\trip.mp4')).toBe('trip.mp4');
  });

  it('a toast keeps its one action ("Show in folder")', () => {
    let ran = 0;
    const done: ToastItem = { id: 1, text: 'Exported trip.mp4', tone: 'info', action: { label: 'Show in folder', run: () => (ran += 1) } };
    const list = addToast([], done);
    expect(list[0].action?.label).toBe('Show in folder');
    list[0].action?.run();
    expect(ran).toBe(1);
  });

  it('closing the window or quitting during an export asks first, in plain words', () => {
    const main = readFileSync(join(root, 'src', 'main', 'index.ts'), 'utf8');
    expect(main).toContain("quit: 'An export is still running. Quit and cancel it?'");
    expect(main).toContain("keep: 'Keep exporting'");
  });
});

describe('the titlebar shows the resolved aspect ratio for any size', () => {
  // [width, height, label]: one name per family.
  const table: [number, number, string][] = [
    // Common shapes by name, also a hair off.
    [1920, 1080, '16:9'],
    [1280, 720, '16:9'],
    [3840, 2160, '16:9'],
    [1366, 768, '16:9'],
    [1080, 1920, '9:16'],
    [720, 1280, '9:16'],
    [1078, 1920, '9:16'],
    [1080, 1080, '1:1'],
    [1080, 1350, '4:5'],
    [1440, 1080, '4:3'],
    [1080, 1440, '3:4'],
    // Ultrawide: one family, 21:9 (2.30 to 2.42).
    [2520, 1080, '21:9'],
    [2560, 1080, '21:9'],
    [3440, 1440, '21:9'],
    [3840, 1600, '21:9'],
    [1080, 2560, '9:21'],
    // Phones and anything longer than 1.9:1: against 9, to the nearest 0.5.
    [1170, 2532, '9:19.5'],
    [1179, 2556, '9:19.5'],
    [1290, 2796, '9:19.5'],
    [1320, 2868, '9:19.5'],
    [1080, 2340, '9:19.5'],
    [1080, 2400, '9:20'],
    [1440, 3200, '9:20'],
    [1080, 2160, '9:18'],
    [2160, 1080, '18:9'],
    [2868, 1320, '19.5:9'],
    [2340, 1080, '19.5:9'],
    [2400, 1080, '20:9'],
    [3200, 900, '32:9'],
    // Below that: exact simple ratios, else against 9.
    [1080, 720, '3:2'],
    [1920, 1200, '8:5'],
    [1280, 1024, '5:4'],
    [720, 576, '5:4'],
    [800, 600, '4:3'],
    [2048, 1080, '17:9'],
    [1998, 1080, '16.5:9'],
    [1668, 2388, '9:13'],
    [1000, 1040, '9:9.5'],
  ];
  it.each(table)('%i×%i is %s', (w, h, label) => {
    expect(aspectRatioLabel(w, h)).toBe(label);
  });

  it('nothing for sizes that are not two finite, positive numbers (and it never hangs)', () => {
    for (const [w, h] of [[0, 1080], [1080, 0], [-1, 5], [Infinity, 1080], [1080, Infinity], [NaN, 1080], [Infinity, Infinity]]) expect(aspectRatioLabel(w, h)).toBe('');
  });

  it('the chip always says shape · size · rate', () => {
    expect(formatLabel({ width: 1320, height: 2868, fps: 59.94 })).toBe('9:19.5 · 1320×2868 · 59.94 fps');
    expect(formatLabel({ width: 1920, height: 1080, fps: 30 })).toBe('16:9 · 1920×1080 · 30 fps');
    expect(formatLabel({ width: 1170, height: 2532, fps: 60000 / 1001 })).toBe('9:19.5 · 1170×2532 · 59.94 fps');
    expect(formatLabel({ width: 1080, height: 2400, fps: 23.976 })).toBe('9:20 · 1080×2400 · 23.976 fps');
  });

  it('the Project popover uses the same helper (the size row and Match a clip)', () => {
    const src = readFileSync(join(root, 'src', 'renderer', 'src', 'components', 'ProjectSettings.tsx'), 'utf8');
    expect(src.match(/aspectRatioLabel\(/g)?.length).toBeGreaterThanOrEqual(2);
    const bar = readFileSync(join(root, 'src', 'renderer', 'src', 'components', 'Titlebar.tsx'), 'utf8');
    expect(bar).toContain("from '../aspect'");
  });
});

describe('frame rate choices', () => {
  const labels = (current: number, first: number | null) => frameRateChoices(current, first).map((c) => `${c.label}${c.firstVideo ? '*' : ''}${c.on ? '(on)' : ''}`);

  it('no video, or a video at a usual rate: the usual rates only', () => {
    expect(labels(30, null)).toEqual(['24', '25', '30(on)', '50', '60']);
    expect(labels(30, 30)).toEqual(['24', '25', '30(on)', '50', '60']);
    expect(labels(25, 60)).toEqual(['24', '25(on)', '30', '50', '60']);
    expect(frameRateChoices(30, null).map((c) => c.fps)).toEqual([...FRAME_RATES]);
  });

  it("the first video's rate is one more button when it is not a usual rate", () => {
    expect(labels(59.94, 59.94)).toEqual(['24', '25', '30', '50', '59.94*(on)', '60']);
    expect(labels(30, 59.94)).toEqual(['24', '25', '30(on)', '50', '59.94*', '60']);
    expect(labels(30, 23.976)).toEqual(['23.976*', '24', '25', '30(on)', '50', '60']);
    // The exact NTSC rate counts as the same rate.
    expect(labels(60000 / 1001, 59.94)).toEqual(['24', '25', '30', '50', '59.94*(on)', '60']);
  });

  it('the rate in use always has exactly one button that is on, also when it is not a usual rate', () => {
    expect(labels(29.97, null)).toEqual(['24', '25', '29.97(on)', '30', '50', '60']);
    expect(labels(29.97, 59.94)).toEqual(['24', '25', '29.97(on)', '30', '50', '59.94*', '60']);
    for (const [current, first] of [[29.97, null], [59.94, 59.94], [23.976, 30], [48, 59.94], [60, null], [59.9404, 59.94], [59.94, 59.9396]] as const) {
      expect(frameRateChoices(current, first).filter((c) => c.on)).toHaveLength(1);
    }
  });

  it('rates that read the same are one button (no two "59.94"), each keyed by its own value', () => {
    // Within 0.0005 of each other, or rounding to the same label: one button.
    expect(labels(59.9404, 59.94)).toEqual(['24', '25', '30', '50', '59.94*(on)', '60']);
    expect(labels(59.94, 59.9396)).toEqual(['24', '25', '30', '50', '59.94*(on)', '60']);
    expect(labels(29.9701, 29.97)).toEqual(['24', '25', '29.97*(on)', '30', '50', '60']);
    for (const [current, first] of [[59.9404, 59.94], [29.97, 29.9699], [24.0002, null], [30, 30.0004]] as const) {
      const c = frameRateChoices(current, first);
      expect(new Set(c.map((x) => x.label)).size).toBe(c.length);
      expect(new Set(c.map((x) => x.fps)).size).toBe(c.length);
    }
  });
});

describe('Match a clip shows only when a clip has another size', () => {
  const clips = [
    { id: 'a', width: 1280, height: 720 },
    { id: 'b', width: 1080, height: 1920 },
    { id: 'c', width: 1281, height: 721 },
  ];
  it('lists only pictures whose (even) size is not the project size', () => {
    expect(matchSources(clips, { width: 1280, height: 720 }).map((c) => c.id)).toEqual(['b', 'c']);
    expect(matchSources(clips, { width: 1080, height: 1920 }).map((c) => c.id)).toEqual(['a', 'c']);
    // 1281×721 becomes 1282×722, so a project of that size matches it.
    expect(matchSources([clips[2]], { width: 1282, height: 722 })).toEqual([]);
    expect(matchSources([clips[0]], { width: 1280, height: 720 })).toEqual([]);
    expect(matchSources([], { width: 1280, height: 720 })).toEqual([]);
    expect(evenSize(1281)).toBe(1282);
  });
});

describe('the preview shows the project frame', () => {
  it('a pasteboard grey outside the frame, a veil at 70% over parts that stick out, a 1 px edge, in both themes', () => {
    const tokens = readFileSync(join(root, 'src', 'renderer', 'src', 'styles', 'tokens.css'), 'utf8');
    expect(tokens.match(/--pasteboard-veil: rgb\(\d+ \d+ \d+ \/ 0\.7\)/g)).toHaveLength(3);
    expect(tokens.match(/--frame-edge:/g)).toHaveLength(3);
    const css = readFileSync(join(root, 'src', 'renderer', 'src', 'styles', 'app.css'), 'utf8');
    expect(css).toMatch(/\.stage\.show-outside \.preview-stage \{\s*overflow: visible;/);
    expect(css).toMatch(/\.stage-frame \{[^}]*box-shadow: 0 0 0 100vmax var\(--pasteboard-veil\)/);
    expect(css).toMatch(/\.stage-frame \{[^}]*outline: 1px solid var\(--frame-edge\)/);
  });
});
