import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_W, MEDIA_W, PANEL_W, PREVIEW_MIN, TIMELINE_CHROME, TIMELINE_H, UPPER_MIN, columnRange, layoutFor, sizeForKey, timelineHeightFor, timelineRange } from '../../src/renderer/src/layout';
import { DEFAULT_LAYOUT, DEFAULT_SETTINGS, applySettingsChange, cleanSettings } from '../../src/shared/settings';
import { BRAND_MARK, parseMark } from '../../src/renderer/src/brandMark';

/**
 * The left column, the side panel, the chat and the timeline take the size you dragged
 * (saved in the app's settings), fitted to the window so the preview never collapses.
 */
describe('dragged column widths', () => {
  it('a saved width is used when there is room, and the defaults are the old fixed widths', () => {
    expect(layoutFor(1920, { chat: true, panel: true })).toMatchObject({ media: MEDIA_W.default, panel: PANEL_W.default, chat: CHAT_W.default });
    const l = layoutFor(1920, { chat: true, panel: true }, { mediaWidth: 320, panelWidth: 400, chatWidth: 500 });
    expect(l).toMatchObject({ media: 320, panel: 400, chat: 500, panelMode: 'dock', chatMode: 'dock' });
    expect(l.preview).toBe(1920 - 36 - 16 - 320 - 400 - 500);
  });

  it('a saved width out of its range is held to it', () => {
    expect(layoutFor(3000, { chat: true, panel: true }, { mediaWidth: 5, panelWidth: 9999, chatWidth: 10 })).toMatchObject({ media: MEDIA_W.min, panel: PANEL_W.max, chat: CHAT_W.min });
  });

  it('a narrower window shrinks the saved widths (panel, chat, Media) so the preview keeps 400 px; a wider one gives them back', () => {
    const want = { mediaWidth: 400, panelWidth: 480, chatWidth: 600 };
    const narrow = layoutFor(1500, { chat: true, panel: true }, want);
    expect(narrow.preview).toBe(PREVIEW_MIN);
    expect(narrow.panel).toBe(PANEL_W.min);
    expect(narrow.chat).toBeLessThan(600);
    expect(narrow.chat).toBeGreaterThanOrEqual(CHAT_W.min);
    expect(narrow.media).toBe(400);
    // At the smallest window (1000 px): the panel goes over the preview, the chat and Media at their minimums at most.
    const smallest = layoutFor(1000, { chat: true, panel: true }, want);
    expect(smallest).toMatchObject({ panelMode: 'overlay', chatMode: 'dock' });
    expect(smallest.preview).toBeGreaterThanOrEqual(PREVIEW_MIN);
    expect(layoutFor(2400, { chat: true, panel: true }, want)).toMatchObject({ media: 400, panel: 480, chat: 600 });
  });

  it('a column can be dragged from its minimum up to where the preview keeps 400 px (or its maximum)', () => {
    const l = layoutFor(1440, { chat: true, panel: true });
    expect(l.preview).toBe(496);
    expect(columnRange(l, 'media')).toEqual({ min: MEDIA_W.min, max: 248 + 96 });
    expect(columnRange(l, 'panel')).toEqual({ min: PANEL_W.min, max: 284 + 96 });
    expect(columnRange(l, 'chat')).toEqual({ min: CHAT_W.min, max: 360 + 96 });
    const wide = layoutFor(3000, { chat: true, panel: false });
    expect(columnRange(wide, 'chat').max).toBe(CHAT_W.max);
    // No room left: the column can only get narrower.
    const tight = layoutFor(1200, { chat: true, panel: true });
    expect(tight.preview).toBe(PREVIEW_MIN);
    expect(columnRange(tight, 'media')).toEqual({ min: MEDIA_W.min, max: tight.media });
    // Dragging to the largest leaves exactly PREVIEW_MIN.
    const r = columnRange(l, 'chat');
    expect(layoutFor(1440, { chat: true, panel: true }, { chatWidth: r.max }).preview).toBe(PREVIEW_MIN);
  });
});

describe('the timeline height', () => {
  it('fits the window: the preview row keeps its 200 px', () => {
    expect(timelineRange(900)).toEqual({ min: TIMELINE_H.min, max: 900 - TIMELINE_CHROME - UPPER_MIN });
    expect(timelineHeightFor(900, null)).toBe(TIMELINE_H.default);
    expect(timelineHeightFor(900, 500)).toBe(500);
    expect(timelineHeightFor(900, 2000)).toBe(900 - TIMELINE_CHROME - UPPER_MIN);
    expect(timelineHeightFor(900, 3)).toBe(TIMELINE_H.min);
    // The smallest window (640 px tall) still shows the default 286 px.
    expect(timelineHeightFor(640, null)).toBe(286);
    expect(timelineHeightFor(640, 600)).toBe(640 - TIMELINE_CHROME - UPPER_MIN);
    // A window too short for both: the timeline keeps its minimum.
    expect(timelineHeightFor(300, 500)).toBe(TIMELINE_H.min);
  });
});

describe('divider keys', () => {
  const r = { min: 200, max: 480 };
  it('the grow arrow adds 16 px (Shift: 64), the other one takes it away, Home and End go to the ends', () => {
    expect(sizeForKey('ArrowRight', false, 248, r, 'ArrowRight')).toBe(264);
    expect(sizeForKey('ArrowLeft', false, 248, r, 'ArrowRight')).toBe(232);
    expect(sizeForKey('ArrowRight', true, 248, r, 'ArrowRight')).toBe(312);
    expect(sizeForKey('ArrowLeft', false, 248, r, 'ArrowLeft')).toBe(264);
    expect(sizeForKey('ArrowUp', false, 286, { min: 140, max: 588 }, 'ArrowUp')).toBe(302);
    expect(sizeForKey('ArrowDown', true, 286, { min: 140, max: 588 }, 'ArrowUp')).toBe(222);
    expect(sizeForKey('Home', false, 300, r, 'ArrowRight')).toBe(200);
    expect(sizeForKey('End', false, 300, r, 'ArrowLeft')).toBe(480);
  });
  it('stops at the range, and other keys (the cross arrows too) are not used', () => {
    expect(sizeForKey('ArrowLeft', true, 210, r, 'ArrowRight')).toBe(200);
    expect(sizeForKey('ArrowRight', true, 470, r, 'ArrowRight')).toBe(480);
    expect(sizeForKey('ArrowUp', false, 300, r, 'ArrowRight')).toBeNull();
    expect(sizeForKey('Enter', false, 300, r, 'ArrowRight')).toBeNull();
  });
});

describe('saved sizes in the app settings', () => {
  it('each size is cleaned on its own; a change names only the sizes it changes', () => {
    expect(DEFAULT_SETTINGS.layout).toEqual(DEFAULT_LAYOUT);
    expect(cleanSettings({ layout: { mediaWidth: 300.6, panelWidth: 1e9, chatWidth: 'wide', timelineHeight: 2 } }).layout).toEqual({
      sheetHeight: null,
      mediaWidth: 301,
      panelWidth: PANEL_W.max,
      chatWidth: null,
      timelineHeight: TIMELINE_H.min,
    });
    let s = applySettingsChange(DEFAULT_SETTINGS, { layout: { sheetHeight: 250 } });
    s = applySettingsChange(s, { layout: { mediaWidth: 320 } });
    s = applySettingsChange(s, { layout: { timelineHeight: 400, chatWidth: Number.NaN } });
    expect(s.layout).toEqual({ sheetHeight: 250, mediaWidth: 320, panelWidth: null, chatWidth: null, timelineHeight: 400 });
    expect(applySettingsChange(s, { layout: { mediaWidth: null } }).layout).toEqual({ ...s.layout, mediaWidth: null });
  });
});

describe('the brand mark', () => {
  it('the titlebar draws the master file: the plate and the cut, with their colours', () => {
    const svg = readFileSync(join(__dirname, '../../resources/brand/cutroom-mark.svg'), 'utf8');
    expect(parseMark(svg)).toEqual(BRAND_MARK);
    expect(BRAND_MARK.viewBox).toBe('0 0 20 20');
    expect(BRAND_MARK.parts).toEqual([
      { tag: 'rect', props: { className: 'mark-plate', x: '1', y: '1', width: '18', height: '18', rx: '5', fill: '#ff7a4d' } },
      { tag: 'path', props: { className: 'mark-cut', d: 'M6 14.5 13.5 5.5', fill: 'none', stroke: '#0c0c0d', strokeWidth: '2.2', strokeLinecap: 'round' } },
    ]);
  });
  it('only known shapes and attributes are drawn', () => {
    const odd = parseMark('<svg viewBox="0 0 4 4"><script/><rect x="1" onload="x()" style="a"/><image href="y"/></svg>');
    expect(odd.parts).toEqual([{ tag: 'rect', props: { x: '1' } }]);
  });
});
