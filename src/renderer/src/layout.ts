import { CHAT_W, MEDIA_W, PANEL_W, SHEET_HEIGHT, TIMELINE_H, type LayoutSettings } from '../../shared/settings';
/**
 * Column widths for the window. From left
 * to right: Media, Preview (flexible), the Comments or History panel, Chat and
 * the rail. Media, the panel and the chat take the width you dragged them to (it is
 * saved in the app's settings) or their default; panels give up width in a fixed order so
 * the timeline, which spans Media, Preview and the panel, is the last thing to shrink:
 *   1. the preview shrinks first, down to 400 px;
 *   2. then the panel, the chat and Media, in that order, each down to its minimum;
 *   3. below about 1190 px with a panel open, the panel stops docking and slides over the preview;
 *   4. below about 950 px, the chat stops docking too (an overlay that starts closed).
 */
export { CHAT_W, MEDIA_W, PANEL_W, TIMELINE_H };
export const RAIL_W = 36;
export const GAP = 4;
export const PREVIEW_MIN = 400;
/** Below this window width a Comments or History panel opens over the preview. */
export const PANEL_DOCK_MIN = 1190;
/** Below this window width the chat opens over the editor instead of beside it. */
export const CHAT_DOCK_MIN = 950;

export interface Layout {
  media: number;
  /** The preview's width (what is left). */
  preview: number;
  /** The panel's width (0 when closed). */
  panel: number;
  /** The chat column's width (0 when closed). */
  chat: number;
  panelMode: 'dock' | 'overlay' | 'closed';
  chatMode: 'dock' | 'overlay' | 'closed';
}

/** The widths you dragged (null or missing: the default). */
export type WantedWidths = Partial<Pick<LayoutSettings, 'mediaWidth' | 'panelWidth' | 'chatWidth'>>;

const clamp = (v: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, v)));

export function layoutFor(width: number, open: { chat: boolean; panel: boolean }, want: WantedWidths = {}): Layout {
  const chatMode = !open.chat ? 'closed' : width < CHAT_DOCK_MIN ? 'overlay' : 'dock';
  const panelMode = !open.panel ? 'closed' : width < PANEL_DOCK_MIN ? 'overlay' : 'dock';
  let media: number = clamp(want.mediaWidth ?? MEDIA_W.default, MEDIA_W.min, MEDIA_W.max);
  let panel: number = panelMode === 'closed' ? 0 : clamp(want.panelWidth ?? PANEL_W.default, PANEL_W.min, PANEL_W.max);
  let chat: number = chatMode === 'closed' ? 0 : clamp(want.chatWidth ?? CHAT_W.default, CHAT_W.min, CHAT_W.max);
  // Gaps: both edges of the editor area, Media | Preview, and Preview | panel (the chat meets the rail).
  const docked = 3 + (panelMode === 'dock' ? 1 : 0);
  const fixed = () => RAIL_W + GAP * docked + media + (panelMode === 'dock' ? panel : 0) + (chatMode === 'dock' ? chat : 0);
  const steps: { get: () => number; set: (v: number) => void; min: number; on: boolean }[] = [
    { get: () => panel, set: (v) => (panel = v), min: PANEL_W.min, on: panelMode === 'dock' },
    { get: () => chat, set: (v) => (chat = v), min: CHAT_W.min, on: chatMode === 'dock' },
    { get: () => media, set: (v) => (media = v), min: MEDIA_W.min, on: true },
  ];
  for (const s of steps) {
    const short = PREVIEW_MIN - (width - fixed());
    if (short <= 0) break;
    if (!s.on) continue;
    s.set(Math.max(s.min, s.get() - short));
  }
  // A panel over the preview keeps the smaller width; the chat overlay keeps its own.
  if (panelMode === 'overlay') panel = PANEL_W.min + 20;
  if (chatMode === 'overlay') chat = CHAT_W.min;
  return { media, panel, chat, preview: Math.max(0, width - fixed()), panelMode, chatMode };
}

/** The columns a divider resizes. */
export type Column = 'media' | 'panel' | 'chat';
const COLUMN_W = { media: MEDIA_W, panel: PANEL_W, chat: CHAT_W } as const;

/**
 * How narrow and how wide a docked column can be dragged in this layout: down to its minimum, and
 * up to its maximum or as far as the preview keeps PREVIEW_MIN (the other columns stay as shown).
 */
export function columnRange(layout: Layout, column: Column): { min: number; max: number } {
  const w = COLUMN_W[column];
  const now = layout[column];
  return { min: w.min, max: Math.max(w.min, Math.min(w.max, now + layout.preview - PREVIEW_MIN)) };
}

/**
 * The window's height around the timeline and the preview row: the 40 px titlebar, the 60 px clip
 * bar, the gaps above and below it and the one at the foot. The preview row keeps UPPER_MIN.
 */
export const TIMELINE_CHROME = 40 + 60 + GAP * 3;
export const UPPER_MIN = 200;

/** How short and how tall the timeline can be in a window this tall (the preview row keeps UPPER_MIN). */
export function timelineRange(winHeight: number): { min: number; max: number } {
  return { min: TIMELINE_H.min, max: Math.max(TIMELINE_H.min, Math.min(TIMELINE_H.max, Math.floor(winHeight - TIMELINE_CHROME - UPPER_MIN))) };
}

/** The timeline's height shown in this window: the one you dragged (or the default), made to fit. */
export function timelineHeightFor(winHeight: number, want: number | null | undefined): number {
  const r = timelineRange(winHeight);
  return clamp(want ?? TIMELINE_H.default, r.min, r.max);
}

/** One arrow key press on a divider; with Shift, four. */
export const SPLIT_STEP = 16;

/**
 * A size after a key on a focused divider, or null for a key it does not use. `grow` is the key
 * that makes the size bigger (ArrowRight for Media, whose divider is on its right; ArrowLeft for
 * the panel and the chat; ArrowUp for the timeline and the sheet, which are below theirs); the
 * opposite arrow makes it smaller; Home and End: the smallest and the largest.
 */
export function sizeForKey(key: string, shift: boolean, now: number, range: { min: number; max: number }, grow: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'): number | null {
  const shrink = ({ ArrowLeft: 'ArrowRight', ArrowRight: 'ArrowLeft', ArrowUp: 'ArrowDown', ArrowDown: 'ArrowUp' } as const)[grow];
  const step = shift ? SPLIT_STEP * 4 : SPLIT_STEP;
  const want = key === grow ? now + step : key === shrink ? now - step : key === 'Home' ? range.min : key === 'End' ? range.max : null;
  return want === null ? null : clamp(want, range.min, range.max);
}

/**
 * The divider between Media (above) and a clip's tool sheet (below) in the left column. `room` is
 * what the two share (Media's height plus the sheet's): the sheet keeps at least SHEET_HEIGHT.min,
 * Media at least BIN_MIN, and when the column is too short for both, the sheet's minimum wins
 * (the CSS still lets Media keep its own, see .sheet in app.css).
 */
export const BIN_MIN = 96;

export function clampSheetHeight(want: number, room: number): number {
  const max = Math.min(SHEET_HEIGHT.max, Math.max(SHEET_HEIGHT.min, Math.floor(room - BIN_MIN)));
  return Math.round(Math.min(max, Math.max(SHEET_HEIGHT.min, want)));
}

/** The sheet's height after a key on the focused divider (Up makes the sheet taller), or null for any other key. */
export function sheetHeightForKey(key: string, shift: boolean, now: number, room: number): number | null {
  const step = shift ? SPLIT_STEP * 4 : SPLIT_STEP;
  const want = key === 'ArrowUp' ? now + step : key === 'ArrowDown' ? now - step : key === 'Home' ? SHEET_HEIGHT.min : key === 'End' ? Infinity : null;
  return want === null ? null : clampSheetHeight(want, room);
}
