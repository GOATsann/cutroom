import { describe, expect, it } from 'vitest';
import { BIN_MIN, clampSheetHeight, sheetHeightForKey } from '../../src/renderer/src/layout';
import { DEFAULT_LAYOUT, DEFAULT_SETTINGS, SHEET_HEIGHT, applySettingsChange, cleanSettings } from '../../src/shared/settings';

describe('the divider between Media and the tool sheet', () => {
  it('keeps the sheet at least 140 px and Media at least 96 px', () => {
    // 600 px shared: the sheet can be 140 to 504.
    expect(clampSheetHeight(300, 600)).toBe(300);
    expect(clampSheetHeight(20, 600)).toBe(SHEET_HEIGHT.min);
    expect(clampSheetHeight(590, 600)).toBe(600 - BIN_MIN);
    expect(clampSheetHeight(300.6, 600)).toBe(301);
    // A column too short for both: the sheet keeps its minimum (the CSS still keeps Media's).
    expect(clampSheetHeight(300, 200)).toBe(SHEET_HEIGHT.min);
    // Never past the largest height a setting may hold.
    expect(clampSheetHeight(5000, 9000)).toBe(SHEET_HEIGHT.max);
  });

  it('arrow keys: Up makes the sheet taller, Down shorter, Shift four steps, Home and End the ends', () => {
    expect(sheetHeightForKey('ArrowUp', false, 300, 600)).toBe(316);
    expect(sheetHeightForKey('ArrowDown', false, 300, 600)).toBe(284);
    expect(sheetHeightForKey('ArrowUp', true, 300, 600)).toBe(364);
    expect(sheetHeightForKey('ArrowUp', true, 480, 600)).toBe(504);
    expect(sheetHeightForKey('ArrowDown', true, 150, 600)).toBe(SHEET_HEIGHT.min);
    expect(sheetHeightForKey('Home', false, 300, 600)).toBe(SHEET_HEIGHT.min);
    expect(sheetHeightForKey('End', false, 300, 600)).toBe(504);
    expect(sheetHeightForKey('a', false, 300, 600)).toBeNull();
    expect(sheetHeightForKey('ArrowLeft', false, 300, 600)).toBeNull();
  });

  it('is saved in the app settings: a whole number within limits, null for the default, junk ignored', () => {
    expect(DEFAULT_SETTINGS.layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: null });
    expect(cleanSettings({ layout: { sheetHeight: 250.4 } }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: 250 });
    expect(cleanSettings({ layout: { sheetHeight: 5 } }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: SHEET_HEIGHT.min });
    expect(cleanSettings({ layout: { sheetHeight: 1e9 } }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: SHEET_HEIGHT.max });
    expect(cleanSettings({ layout: { sheetHeight: 'tall' } }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: null });
    expect(cleanSettings({ layout: 7 }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: null });
    const s = applySettingsChange(DEFAULT_SETTINGS, { layout: { sheetHeight: 280 } });
    expect(s.layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: 280 });
    expect(applySettingsChange(s, { layout: { sheetHeight: Number.NaN } }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: 280 });
    expect(applySettingsChange(s, { layout: { sheetHeight: null } }).layout).toEqual({ ...DEFAULT_LAYOUT, sheetHeight: null });
  });
});
