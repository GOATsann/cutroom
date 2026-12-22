import { describe, expect, it } from 'vitest';
import { rulerStep, rulerTicks } from '../../src/renderer/src/components/ruler';

describe('timeline ruler', () => {
  it('always picks a positive step, even for broken fps or zoom', () => {
    for (const fps of [-30, 0, Number.NaN, Infinity, 0.5, 30, 29.97]) {
      for (const zoom of [-1, 0, Number.NaN, 0.05, 4, 40]) {
        const step = rulerStep(zoom, fps);
        expect(step, `fps ${fps} zoom ${zoom}`).toBeGreaterThan(0);
        expect(Number.isInteger(step)).toBe(true);
      }
    }
  });

  it('never loops forever and caps the tick count', () => {
    expect(rulerTicks(0, 100, 0, 0)).toEqual([]);
    expect(rulerTicks(0, 100, -5, 0)).toEqual([]);
    expect(rulerTicks(0, Infinity, 10, 0)).toEqual([]);
    expect(rulerTicks(0, 1e9, 1, 0)).toHaveLength(4000);
    expect(rulerTicks(0, 60, 30, 10).map((t) => [t.f, t.major])).toEqual([
      [0, true],
      [10, false],
      [20, false],
      [30, true],
      [40, false],
      [50, false],
      [60, true],
    ]);
  });
});
