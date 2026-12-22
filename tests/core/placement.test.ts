import { describe, expect, it } from 'vitest';
import type { Clip } from '../../src/core';
import { nearestFreeStart } from '../../src/renderer/src/placement';
import { fontStatus } from '../../src/renderer/src/components/SettingsDialog';

const clip = (id: string, start: number, len: number): Clip => ({
  id,
  trackId: 't',
  mediaId: null,
  text: id,
  start,
  in: 0,
  out: len,
  editedBy: { kind: 'user', name: 'You' },
});

describe('placing a new caption (12)', () => {
  it('uses the playhead when it is free', () => {
    expect(nearestFreeStart([clip('a', 0, 60)], 100, 90)).toBe(100);
  });

  it('moves to the nearest free gap when the playhead spot is taken', () => {
    // Taken 0-60 and 150-240; a 90-frame caption wanted at 100.
    const clips = [clip('a', 0, 60), clip('b', 150, 90)];
    expect(nearestFreeStart(clips, 100, 90)).toBe(60); // 60-150 fits exactly, 40 frames away
    expect(nearestFreeStart(clips, 200, 90)).toBe(240); // after b
    expect(nearestFreeStart([clip('a', 0, 300)], 10, 30)).toBe(300);
  });

  it('never goes below zero', () => {
    expect(nearestFreeStart([clip('a', 20, 50)], 30, 30)).toBe(70);
  });
});

describe('font status line (8)', () => {
  it('describes what is typed, not the font in use', () => {
    expect(fontStatus('Nonexistent', true, false, 'Georgia')).toBe('Nonexistent is not installed on this computer.');
    expect(fontStatus('Georgia', true, true, 'Georgia')).toBe('Using Georgia.');
    expect(fontStatus('', true, false, 'Georgia')).toBe('Using Georgia.');
    expect(fontStatus('Arial', true, true, null)).toBe('Arial is installed.');
    expect(fontStatus('a"b', false, false, null)).toMatch(/letters/);
  });
});
