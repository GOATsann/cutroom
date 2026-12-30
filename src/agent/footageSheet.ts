/**
 * Contact sheets for look_at_footage: which frames to show, how the tiles are laid out, and the
 * picture itself, drawn as raw pixels. Pure: no files and no ffmpeg, so every number here is a unit
 * test. The times under the tiles are drawn with a small built-in digit font, because many ffmpeg
 * builds have no drawtext filter.
 */

/** Claude scales a picture down past this on its long side, so a sheet is never larger. */
export const SHEET_MAX_SIDE = 1568;
/** ...and past about this many pixels (1,600 tokens), so a sheet stays under it and arrives as it was made. */
export const SHEET_MAX_PIXELS = 1_150_000;
/** A tile's long side is at least this, so a face in a talking-head shot is still readable. */
export const MIN_TILE_SIDE = 280;
/** No tile needs to be larger than this: one frame alone is shown full size instead. */
const MAX_TILE_SIDE = 640;
const GAP = 4;
/** The band under each tile with its time: the digits are 14 px tall. */
const LABEL_HEIGHT = 18;
const LABEL_SCALE = 2;
const BACKGROUND = 20;

/** What a picture costs Claude to read, about. */
export function imageTokens(width: number, height: number): number {
  return Math.ceil((width * height) / 750);
}

export interface SheetLayout {
  cols: number;
  rows: number;
  tileW: number;
  tileH: number;
  width: number;
  height: number;
}

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
/** Panoramas and very tall pictures get bars inside a tile of a usable shape. */
const tileAspect = (aspect: number) => Math.min(4, Math.max(0.25, aspect > 0 && Number.isFinite(aspect) ? aspect : 16 / 9));

function sizeOf(cols: number, rows: number, tileW: number, tileH: number): { width: number; height: number } {
  return { width: cols * tileW + GAP * (cols + 1), height: rows * (tileH + LABEL_HEIGHT) + GAP * (rows + 1) };
}

/**
 * The grid for `count` tiles of a picture `aspect` (width / height) wide: the columns that give
 * the largest tiles while the sheet stays inside SHEET_MAX_SIDE and SHEET_MAX_PIXELS.
 */
export function sheetLayout(aspect: number, count: number): SheetLayout {
  const a = tileAspect(aspect);
  const n = Math.max(1, Math.floor(count));
  let best: SheetLayout | null = null;
  for (let cols = 1; cols <= n; cols += 1) {
    const rows = Math.ceil(n / cols);
    let tileW = Math.min(even(a >= 1 ? MAX_TILE_SIDE : MAX_TILE_SIDE * a), Math.floor((SHEET_MAX_SIDE - GAP * (cols + 1)) / cols / 2) * 2);
    for (; tileW >= 2; tileW -= 2) {
      const s = sizeOf(cols, rows, tileW, even(tileW / a));
      if (s.width <= SHEET_MAX_SIDE && s.height <= SHEET_MAX_SIDE && s.width * s.height <= SHEET_MAX_PIXELS) break;
    }
    if (tileW < 2) continue;
    const tileH = even(tileW / a);
    if (!best || tileW * tileH > best.tileW * best.tileH) best = { cols, rows, tileW, tileH, ...sizeOf(cols, rows, tileW, tileH) };
  }
  return best ?? { cols: 1, rows: 1, tileW: 2, tileH: 2, ...sizeOf(1, 1, 2, 2) };
}

/** How many tiles of that shape one sheet holds before they get smaller than MIN_TILE_SIDE. */
export function sheetCapacity(aspect: number): number {
  let fit = 1;
  for (let n = 2; n <= 64; n += 1) {
    const l = sheetLayout(aspect, n);
    if (Math.max(l.tileW, l.tileH) < MIN_TILE_SIDE) break;
    fit = n;
  }
  return fit;
}

/** `count` frames over as few sheets as keep the tiles readable: the layout every sheet uses, and how many tiles each holds. */
export function planSheets(aspect: number, count: number): { layout: SheetLayout; perSheet: number; sheets: number } {
  const sheets = Math.max(1, Math.ceil(count / sheetCapacity(aspect)));
  const perSheet = Math.ceil(count / sheets);
  return { layout: sheetLayout(aspect, perSheet), perSheet, sheets };
}

/** The largest size inside SHEET_MAX_SIDE and SHEET_MAX_PIXELS for one whole picture (never larger than it is). */
export function fullSize(width: number, height: number): { width: number; height: number } {
  const w = Math.max(2, width);
  const h = Math.max(2, height);
  const k = Math.min(1, SHEET_MAX_SIDE / Math.max(w, h), Math.sqrt(SHEET_MAX_PIXELS / (w * h)));
  // Rounded down, so both limits hold after rounding.
  return { width: Math.max(2, Math.floor((w * k) / 2) * 2), height: Math.max(2, Math.floor((h * k) / 2) * 2) };
}

/**
 * The frame of a file that is on screen at a time: the one that started at or before it. Half a
 * millisecond is forgiven, so a time printed to the millisecond names the frame it was printed for.
 */
export function frameOnScreen(seconds: number, fps: number): number {
  return Math.max(0, Math.floor((seconds + TIME_SLACK) * fps));
}
/** The forgiven half millisecond (a little more, for rounding). */
export const TIME_SLACK = 0.00051;

/** "1:05", "0:07.5", "1:02:03.250": a time a person reads and the Cutroom API takes as it is. */
export function timeLabel(seconds: number, decimals: number): string {
  const unit = 10 ** decimals;
  const total = Math.round(Math.max(0, seconds) * unit);
  const whole = Math.floor(total / unit);
  const frac = decimals > 0 ? `.${String(total % unit).padStart(decimals, '0')}` : '';
  const s = String(whole % 60).padStart(2, '0');
  const m = Math.floor(whole / 60) % 60;
  const h = Math.floor(whole / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}${frac}` : `${m}:${s}${frac}`;
}

export interface Sample {
  /** The frame, counted at `fps` from the start. */
  frame: number;
  /** The time looked at: the label's time. */
  seconds: number;
  /** Its time as printed under the tile and listed in the answer. */
  label: string;
}

/**
 * The frames to show of [from, to) (frames at `fps`): every frame when the range has no more than
 * `count`, else `count` of them, evenly spread from the start. Each label is a round time, and
 * its frame is the frame at that time, so a label read off the picture finds the same frame again.
 */
export function sampleTimes(from: number, to: number, count: number, fps: number, frameOf: (seconds: number, fps: number) => number = (s, f) => Math.round(s * f)): Sample[] {
  const total = to - from;
  if (total <= 0 || count <= 0) return [];
  if (total <= count) return Array.from({ length: total }, (_, i) => ({ frame: from + i, seconds: (from + i) / fps, label: timeLabel((from + i) / fps, 3) }));
  const step = total / count / fps;
  // As few decimals as still tell neighbors apart: whole seconds for a wide look.
  const decimals = step >= 5 ? 0 : step >= 0.5 ? 1 : step >= 0.05 ? 2 : 3;
  const unit = 10 ** decimals;
  const out: Sample[] = [];
  for (let i = 0; i < count; i += 1) {
    const at = Math.round((from / fps + i * step) * unit) / unit;
    let frame = frameOf(at, fps);
    let sample: Sample = { frame, seconds: at, label: timeLabel(at, decimals) };
    // A rounded time that fell out of the range: the frame at its edge, with its full time.
    if (frame < from || frame >= to) {
      frame = Math.min(to - 1, Math.max(from, frame));
      sample = { frame, seconds: frame / fps, label: timeLabel(frame / fps, 3) };
    }
    if (!out.length || frame > out[out.length - 1].frame) out.push(sample);
  }
  return out;
}

// ------------------------------------------------------------------ the digit font

/** 5x7 digits, a colon, a point and a number sign: rows from the top, one bit per pixel. */
const GLYPHS: Record<string, readonly string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  ':': ['000', '010', '010', '000', '010', '010', '000'],
  '.': ['000', '000', '000', '000', '000', '010', '010'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
};

/** How wide a label is when drawn at `scale`. */
export function labelWidth(text: string, scale = LABEL_SCALE): number {
  let w = 0;
  for (const ch of text) w += ((GLYPHS[ch]?.[0].length ?? 3) + 1) * scale;
  return Math.max(0, w - scale);
}

/** Draw a time in white into an RGB picture `width` wide, its top left corner at (x, y). Characters the font lacks leave a space. */
export function drawLabel(rgb: Buffer, width: number, x: number, y: number, text: string, scale = LABEL_SCALE): void {
  const height = rgb.length / 3 / width;
  let left = x;
  for (const ch of text) {
    const glyph = GLYPHS[ch];
    const cols = glyph?.[0].length ?? 3;
    if (glyph) {
      for (let r = 0; r < glyph.length; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          if (glyph[r][c] !== '1') continue;
          for (let dy = 0; dy < scale; dy += 1) {
            for (let dx = 0; dx < scale; dx += 1) {
              const px = left + c * scale + dx;
              const py = y + r * scale + dy;
              if (px < 0 || py < 0 || px >= width || py >= height) continue;
              rgb.fill(255, (py * width + px) * 3, (py * width + px) * 3 + 3);
            }
          }
        }
      }
    }
    left += (cols + 1) * scale;
  }
}

/** RGBA to RGB: see-through parts show a gray checkerboard, as picture editors draw them. `seeThrough` says whether there were any. */
export function flatten(rgba: Buffer, width: number): { rgb: Buffer; seeThrough: boolean } {
  const pixels = rgba.length / 4;
  const rgb = Buffer.allocUnsafe(pixels * 3);
  let seeThrough = false;
  for (let i = 0; i < pixels; i += 1) {
    const a = rgba[i * 4 + 3];
    if (a === 255) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
      continue;
    }
    seeThrough = true;
    const back = (Math.floor((i % width) / 8) + Math.floor(Math.floor(i / width) / 8)) % 2 ? 150 : 205;
    for (let c = 0; c < 3; c += 1) rgb[i * 3 + c] = Math.round((rgba[i * 4 + c] * a + back * (255 - a)) / 255);
  }
  return { rgb, seeThrough };
}

/** Where tile `i` of a sheet starts (its top left corner); its label is under it. */
export function tilePlace(layout: SheetLayout, i: number): { x: number; y: number } {
  return { x: GAP + (i % layout.cols) * (layout.tileW + GAP), y: GAP + Math.floor(i / layout.cols) * (layout.tileH + LABEL_HEIGHT + GAP) };
}

/** One sheet as RGB pixels: the tiles in reading order, each with its time under it. A missing tile stays dark. */
export function composeSheet(layout: SheetLayout, tiles: readonly { rgb: Buffer | null; label: string }[]): { rgb: Buffer; width: number; height: number } {
  const rows = Math.max(1, Math.ceil(tiles.length / layout.cols));
  const { width, height } = sizeOf(layout.cols, rows, layout.tileW, layout.tileH);
  const rgb = Buffer.alloc(width * height * 3, BACKGROUND);
  const line = layout.tileW * 3;
  tiles.forEach((tile, i) => {
    const { x, y } = tilePlace(layout, i);
    if (tile.rgb && tile.rgb.length === line * layout.tileH) {
      for (let r = 0; r < layout.tileH; r += 1) tile.rgb.copy(rgb, ((y + r) * width + x) * 3, r * line, (r + 1) * line);
    }
    drawLabel(rgb, width, x + 2, y + layout.tileH + 2, tile.label);
  });
  return { rgb, width, height };
}

// ------------------------------------------------------------------ a sheet of cuts

/** The frames of one cut: this many before it and as many after. */
export const CUT_SIDE_TILES = 3;
/** The line at the cut, between the last frame before it and the first after. */
const CUT_LINE = 6;
const CUT_LINE_COLOR = [255, 214, 0] as const;

export interface CutSheetLayout {
  /** Cuts (rows) a sheet holds. */
  rows: number;
  tileW: number;
  tileH: number;
  width: number;
  rowHeight: number;
}

/**
 * A sheet of cuts: one row per cut, its frames before, a bright line, its frames after; above the row the
 * cut's number and time, under each tile its time. The tiles are as large as six fit across (a long side of
 * MIN_TILE_SIDE at most), and a sheet holds the rows that fit SHEET_MAX_SIDE and SHEET_MAX_PIXELS.
 */
export function cutSheetLayout(aspect: number): CutSheetLayout {
  const a = tileAspect(aspect);
  const n = CUT_SIDE_TILES * 2;
  const across = SHEET_MAX_SIDE - GAP * (n + 2) - CUT_LINE;
  const tileW = Math.min(even(a >= 1 ? MIN_TILE_SIDE : MIN_TILE_SIDE * a), Math.floor(across / n / 2) * 2);
  const tileH = even(tileW / a);
  const width = n * tileW + GAP * (n + 2) + CUT_LINE;
  const rowHeight = tileH + 2 * LABEL_HEIGHT + GAP;
  const rows = Math.max(1, Math.floor((Math.min(SHEET_MAX_SIDE, Math.floor(SHEET_MAX_PIXELS / width)) - GAP) / rowHeight));
  return { rows, tileW, tileH, width, rowHeight };
}

/** Where tile `i` (0 to 5) of row `row` starts on a sheet of cuts. */
export function cutTilePlace(layout: CutSheetLayout, row: number, i: number): { x: number; y: number } {
  return { x: GAP + i * (layout.tileW + GAP) + (i >= CUT_SIDE_TILES ? CUT_LINE + GAP : 0), y: GAP + row * layout.rowHeight + LABEL_HEIGHT };
}

/** One sheet of cuts as RGB pixels. `label` is drawn above its row ("#3 0:12.40"). A missing tile stays dark. */
export function composeCutSheet(layout: CutSheetLayout, rows: readonly { label: string; tiles: readonly { rgb: Buffer | null; label: string }[] }[]): { rgb: Buffer; width: number; height: number } {
  const width = layout.width;
  const height = Math.max(1, rows.length) * layout.rowHeight + GAP;
  const rgb = Buffer.alloc(width * height * 3, BACKGROUND);
  const line = layout.tileW * 3;
  rows.forEach((row, r) => {
    const top = GAP + r * layout.rowHeight;
    drawLabel(rgb, width, GAP + 2, top + 2, row.label);
    row.tiles.forEach((tile, i) => {
      const { x, y } = cutTilePlace(layout, r, i);
      if (tile.rgb && tile.rgb.length === line * layout.tileH) {
        for (let k = 0; k < layout.tileH; k += 1) tile.rgb.copy(rgb, ((y + k) * width + x) * 3, k * line, (k + 1) * line);
      }
      drawLabel(rgb, width, x + 2, y + layout.tileH + 2, tile.label);
    });
    const lineX = cutTilePlace(layout, r, CUT_SIDE_TILES).x - GAP - CUT_LINE;
    for (let y = top; y < top + layout.rowHeight - GAP; y += 1) {
      for (let x = lineX; x < lineX + CUT_LINE; x += 1) for (let c = 0; c < 3; c += 1) rgb[(y * width + x) * 3 + c] = CUT_LINE_COLOR[c];
    }
  });
  return { rgb, width, height };
}
