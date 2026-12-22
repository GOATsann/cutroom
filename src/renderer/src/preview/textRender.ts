import { CAPTION_BOTTOM, DEFAULT_STRIKE_COLOR, TEXT_MAX_WIDTH, animatesWords, effectiveTextStyle, captionTokens, clipLength, popFrames, popScale, shownWords, wordStateAt, wordStateKey, wordTimes, type CaptionToken, type Clip, type ClipTransform, type TextStyle, type WordState } from '../../../core';
import type { TextSprite } from '../../../shared/export';
import { drawAnimatedStates, drawsAnimated } from './textAnimRender';

/**
 * Text clips are drawn here, with Canvas 2D, for both the preview and the
 * export: the export overlays exactly the image the preview shows.
 *
 * Captions with word times (auto captions) are laid out ONCE from all their words, so
 * nothing reflows as words appear: a word state (which word is spoken, which were, which are
 * popping in) only changes how each word is drawn, never where. The canvas is the same size for
 * every state of a clip, so the export can put all of them in one picture (a sprite) and pick one
 * per frame.
 */

export const MAX_TEXT_LINES = 3;
const LINE_HEIGHT = 1.15;
/** Text wraps within this share of the frame width (core: the safe-zone check measures with it too). */
const MAX_WIDTH = TEXT_MAX_WIDTH;

export interface DrawnText {
  canvas: HTMLCanvasElement;
  /** Size of the drawn box in project pixels (the canvas is drawn 1:1). */
  width: number;
  height: number;
  lines: number;
  truncated: boolean;
  fontPx: number;
}

/** The style a clip draws with: its own, or the default look (titles a little larger). */
export function effectiveStyle(style: TextStyle | undefined, kind: 'captions' | 'text'): { style: TextStyle; autoFit: boolean } {
  return effectiveTextStyle(style, kind);
}

/** Font files loaded for text (by imported font id), so each loads once. */
const fontFiles = new Map<string, Promise<void>>();

/**
 * Make a style's font ready for canvas drawing: imported font files are loaded
 * from Settings once; installed and bundled families are loaded by name.
 * Resolves when ready (or when the font cannot load: text then falls back).
 */
export async function loadTextFont(style: TextStyle): Promise<void> {
  if (style.fontFileId) {
    let job = fontFiles.get(style.fontFileId);
    if (!job) {
      const id = style.fontFileId;
      job = (async () => {
        const data = await window.cutroom?.fontData(id);
        if (!data) return;
        const face = new FontFace(style.font, new Uint8Array(data).buffer as ArrayBuffer);
        await face.load();
        document.fonts.add(face);
      })().catch(() => undefined);
      fontFiles.set(id, job);
    }
    await job;
  }
  await document.fonts.load(fontFor(style, 20)).catch(() => undefined);
}

/** Whether a style's font is ready to draw now. */
export function textFontReady(style: TextStyle): boolean {
  return (!style.fontFileId || fontFiles.has(style.fontFileId)) && document.fonts.check(fontFor(style, 20));
}

function fontFor(style: TextStyle, px: number): string {
  // The bundled Inter is registered as "Inter Variable".
  const family = style.font === 'Inter' ? '"Inter Variable", "Inter"' : `"${style.font}", "Inter Variable"`;
  return `${style.weight} ${px}px ${family}, sans-serif`;
}

/** A word in the layout: its token, its index among the caption's words, its piece (for an ellipsis). */
interface Word {
  token: CaptionToken;
  index: number;
  /** Replaces the token's text (the last word gets an ellipsis when text is cut). */
  suffix?: string;
}

const wordText = (w: Word) => w.token.pieces.map((p) => p.text).join('') + (w.suffix ?? '');

/** Greedy word wrap within `maxW`. Explicit line breaks are kept. */
function wrap(ctx: CanvasRenderingContext2D, words: readonly Word[], maxW: number, single: boolean): Word[][] {
  const lines: Word[][] = [];
  const paras = new Map<number, Word[]>();
  for (const w of words) paras.set(w.token.line, [...(paras.get(w.token.line) ?? []), w]);
  const lineNos = [...paras.keys()].sort((a, b) => a - b);
  for (const ln of lineNos.length ? lineNos : [0]) {
    const para = paras.get(ln) ?? [];
    if (single) {
      lines.push(para);
      continue;
    }
    let line: Word[] = [];
    for (const w of para) {
      const trial = [...line, w];
      if (line.length > 0 && ctx.measureText(trial.map(wordText).join(' ')).width > maxW) {
        lines.push(line);
        line = [w];
      } else line = trial;
    }
    lines.push(line);
  }
  return lines.length ? lines : [[]];
}

const lineText = (l: Word[]) => l.map(wordText).join(' ');

/** Share of the frame height text may take (the safe area). */
const MAX_HEIGHT = 0.9;

export interface WordTiming {
  /** The caption's word times (clip time) and its in and out (words outside are hidden). */
  words?: readonly [number, number][];
  in?: number;
  out?: number;
  /** Which words are spoken now (core wordStateAt); none draws the caption as it would be at rest. */
  state?: WordState | null;
  fps?: number;
  /**
   * The typewriter animation: only the first `reveal` characters of the words are drawn.
   * The layout is still made from the whole text, so nothing moves as letters appear.
   */
  reveal?: number;
}

/**
 * Draw a text clip at project size W x H. Reuses `canvas` when given. With word times and a
 * state, words are coloured, dimmed, boxed and popped by the style's word timing; their places come
 * from the whole caption and never move.
 */
export function drawText(text: string, styleIn: TextStyle | undefined, kind: 'captions' | 'text', W: number, H: number, canvas = document.createElement('canvas'), timing: WordTiming = {}): DrawnText {
  const { style, autoFit } = effectiveStyle(styleIn, kind);
  const ctx = canvas.getContext('2d')!;
  const maxW = W * MAX_WIDTH;
  const tokens = captionTokens(text);
  const timed = Boolean(timing.words && timing.words.length === tokens.length);
  const shown = timed ? shownWords({ in: timing.in ?? -Infinity, out: timing.out ?? Infinity, words: timing.words as [number, number][] }) : tokens.map(() => true);
  const all: Word[] = tokens.map((token, index) => ({ token, index })).filter((w) => shown[w.index]);
  const mode = timed ? (style.wordMode ?? 'all') : 'all';
  let px = Math.round(style.size * H);
  const minPx = Math.round((autoFit ? 0.035 : style.size * 0.25) * H);
  ctx.font = fontFor(style, px);
  let lines = wrap(ctx, all, maxW, style.lines === 'mono');
  const maxLinesFit = style.lines === 'mono' ? 1 : MAX_TEXT_LINES;
  // Any look shrinks (down to its smallest size) until it fits the safe area: at most
  // three lines (one for one-line looks), no line wider than the safe width, and no
  // taller than the safe height. A big title on a narrow 9:16 frame stays inside it.
  const tooBig = () =>
    lines.length > maxLinesFit ||
    lines.some((l) => ctx.measureText(lineText(l)).width > maxW) ||
    Math.min(lines.length, maxLinesFit) * px * LINE_HEIGHT > H * MAX_HEIGHT;
  while (px > minPx && tooBig()) {
    px = Math.max(minPx, Math.floor(px * 0.92));
    ctx.font = fontFor(style, px);
    lines = wrap(ctx, all, maxW, style.lines === 'mono');
  }
  let truncated = false;
  const maxLines = style.lines === 'mono' ? 1 : MAX_TEXT_LINES;
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncated = true;
  }
  // The last line ends in an ellipsis when text was cut or still runs too wide.
  const last = lines[lines.length - 1];
  if (truncated || ctx.measureText(lineText(last)).width > maxW) {
    truncated = true;
    while (last.length > 1 && ctx.measureText(`${lineText(last)}…`).width > maxW) last.pop();
    if (last.length) last[last.length - 1] = { ...last[last.length - 1], suffix: '…' };
  }
  const outline = style.outlineWidth * px;
  const lineH = px * LINE_HEIGHT;
  const padX = style.boxOpacity > 0 ? px * 0.3 : 0;
  const padY = style.boxOpacity > 0 ? px * 0.08 : 0;
  // Room for a word's box and for a word popping a little past its size.
  const extra = timed && (style.activeBox || style.pop) ? Math.ceil(px * 0.14) : 0;
  const margin = Math.ceil(outline + (style.shadow ? px * 0.2 : 0) + 2) + extra;
  const space = ctx.measureText(' ').width;
  const wordW = (w: Word) => ctx.measureText(wordText(w)).width;
  const widths = lines.map((l) => ctx.measureText(lineText(l)).width);
  // One line at a time, or one word at a time: the box fits the widest line (or word), one line tall.
  const boxContentW = mode === 'word' ? Math.max(1, ...all.map(wordW)) : Math.max(1, ...widths);
  const boxW = boxContentW + 2 * padX;
  const width = Math.ceil(boxW + 2 * margin);
  const height = Math.ceil((mode === 'all' ? lines.length : 1) * (lineH + 2 * padY) + 2 * margin);
  canvas.width = width;
  canvas.height = height;
  ctx.font = fontFor(style, px); // resizing a canvas resets its state
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const state = timed ? timing.state ?? null : null;
  const pops = new Map(state?.pops ?? []);
  const popN = popFrames(timing.fps ?? 30);

  // Typewriter: how many characters come before each word, in reading order.
  const charsBefore = new Map<number, number>();
  if (timing.reveal !== undefined) {
    let n = 0;
    for (const w of all) {
      charsBefore.set(w.index, n);
      n += wordText(w).length;
    }
  }

  /** Which line (index in `lines`) holds the word being spoken (line and word modes). */
  const activeLine = state && state.active >= 0 ? lines.findIndex((l) => l.some((w) => w.index === state.active)) : -1;

  const drawLine = (line: Word[], row: number, lineW: number) => {
    // Whole-pixel positions, so the same text always rasterizes the same way.
    const x0 = Math.round(margin + padX + (style.align === 'left' ? 0 : style.align === 'right' ? boxW - 2 * padX - lineW : (boxW - 2 * padX - lineW) / 2));
    const yMid = Math.round(margin + row * (lineH + 2 * padY) + padY + lineH / 2);
    if (style.boxOpacity > 0) {
      ctx.globalAlpha = style.boxOpacity;
      ctx.fillStyle = style.boxColor;
      ctx.beginPath();
      ctx.roundRect(x0 - padX, yMid - lineH / 2 - padY, lineW + 2 * padX, lineH + 2 * padY, px * 0.15);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    let x = x0;
    for (const [k, word] of line.entries()) {
      drawWord(word, x, yMid);
      x += wordW(word) + (k < line.length - 1 ? space : 0);
    }
  };

  const drawWord = (word: Word, x: number, yMid: number) => {
    const i = word.index;
    // Typewriter: the characters this word may still show (none: the word is not typed yet).
    let budget = timing.reveal !== undefined ? timing.reveal - (charsBefore.get(i) ?? 0) : Infinity;
    if (budget <= 0) return;
    const spoken = state ? state.spoken[i] : true;
    const active = state ? state.active === i : false;
    const alpha = state && style.upcoming !== undefined && !spoken ? style.upcoming : 1;
    if (alpha <= 0) return;
    const w = wordW(word);
    const k = pops.get(i);
    const scale = k !== undefined ? popScale(k, popN) : 1;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (scale !== 1) {
      const cx = x + w / 2;
      ctx.translate(cx, yMid);
      ctx.scale(scale, scale);
      ctx.translate(-cx, -yMid);
    }
    if (active && style.activeBox) {
      ctx.fillStyle = style.activeBox;
      ctx.beginPath();
      ctx.roundRect(Math.round(x - px * 0.12), Math.round(yMid - lineH / 2 + px * 0.02), Math.round(w + px * 0.24), Math.round(lineH - px * 0.04), px * 0.14);
      ctx.fill();
    }
    let px0 = x;
    word.token.pieces.forEach((p, pi) => {
      if (budget <= 0) return;
      const whole = p.text + (pi === word.token.pieces.length - 1 ? (word.suffix ?? '') : '');
      const piece = budget < whole.length ? whole.slice(0, budget) : whole;
      budget -= whole.length;
      const pw = ctx.measureText(piece).width;
      const color = active && style.activeColor ? style.activeColor : p.strike ? style.strikeColor ?? DEFAULT_STRIKE_COLOR : p.em ? style.highlightColor : style.color;
      if (outline > 0) {
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = style.outlineColor;
        ctx.lineWidth = outline * 2;
        ctx.strokeText(piece, Math.round(px0), yMid);
      }
      if (style.shadow && !(active && style.activeBox)) {
        ctx.shadowColor = 'rgba(0,0,0,0.6)';
        ctx.shadowBlur = px * 0.12;
        ctx.shadowOffsetY = px * 0.04;
      }
      ctx.fillStyle = color;
      ctx.fillText(piece, Math.round(px0), yMid);
      ctx.shadowColor = 'transparent';
      if (p.strike) {
        // The line through a struck word: its colour, a little thicker than a stroke.
        ctx.fillStyle = style.strikeColor ?? DEFAULT_STRIKE_COLOR;
        ctx.fillRect(Math.round(px0), Math.round(yMid - px * 0.04), Math.round(pw), Math.max(2, Math.round(px * 0.08)));
      }
      px0 += pw;
    });
    ctx.restore();
  };

  if (mode === 'all') {
    lines.forEach((line, row) => drawLine(line, row, widths[row]));
  } else if (mode === 'line') {
    // Before the first word: the first line (dimmed or hidden by the style), so the box keeps its size.
    const li = activeLine >= 0 ? activeLine : 0;
    if (lines[li]) drawLine(lines[li], 0, widths[li]);
  } else {
    const word = state && state.active >= 0 ? all.find((w) => w.index === state.active) : undefined;
    if (word) drawLine([word], 0, wordW(word));
  }
  return { canvas, width, height, lines: mode === 'all' ? lines.length : 1, truncated, fontPx: px };
}

/** Frames a caption with word timing may last and still animate (longer ones draw at rest). */
const MAX_ANIMATED_FRAMES = 7200;

/** Chromium's canvas limits, with room to spare: a side of 16,384 px and a quarter of its area. */
const SPRITE_SIDE = 16_384;
const SPRITE_AREA = 16_384 * 16_384 / 4;

/** A software canvas (willReadFrequently): text draws the same way every time, in every session. */
function softCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.getContext('2d', { willReadFrequently: true });
  return c;
}

/**
 * A text clip as the export overlays it. A caption with word timing becomes a sprite: one cell per
 * distinct picture (the words spoken, the word popping), and a table of which cell each of its
 * frames shows, worked out with the same wordStateAt the preview uses on that frame. A caption with
 * more pictures than fit drops the pop-in first, then draws as at rest (never seen in practice:
 * a caption of 30 words with pop-in has about 150 cells).
 */
export function drawTextStates(clip: Clip, kind: 'captions' | 'text', W: number, H: number, fps: number, minStride = 1): { canvas: HTMLCanvasElement; width: number; height: number; restWidth?: number; restHeight?: number; sprite?: TextSprite } {
  // Animations, counters and shapes draw through textAnimRender (the same drawing as the preview).
  if (drawsAnimated(clip)) return drawAnimatedStates(clip, kind, W, H, fps, minStride);
  const text = clip.text ?? '';
  const timing = { words: wordTimes(clip), in: clip.in, out: clip.out, fps };
  if (!clip.words?.length || !animatesWords(clip.style)) {
    const d = drawText(text, clip.style, kind, W, H, softCanvas(), timing);
    return { canvas: d.canvas, width: d.width, height: d.height };
  }
  const len = clipLength(clip);
  // A caption far longer than any caption (a minute and more) draws at rest: its per-frame table is
  // never worked out (the length is checked before any work).
  if (len > MAX_ANIMATED_FRAMES || len > fps * 60) {
    const d = drawText(text, clip.style, kind, W, H, softCanvas(), timing);
    return { canvas: d.canvas, width: d.width, height: d.height };
  }
  const plan = (pop: boolean) => {
    const keys = new Map<string, number>();
    const states: number[] = [];
    const reps: (WordState | null)[] = [];
    for (let k = 0; k < len; k += 1) {
      const st = wordStateAt(clip, clip.start + k, fps, pop);
      const key = wordStateKey(st);
      let i = keys.get(key);
      if (i === undefined) {
        i = reps.length;
        keys.set(key, i);
        reps.push(st);
      }
      states.push(i);
    }
    return { states, reps };
  };
  const cell = softCanvas();
  const first = drawText(text, clip.style, kind, W, H, cell, timing);
  const fits = (n: number) => {
    const cols = Math.max(1, Math.floor(SPRITE_SIDE / first.width));
    const rows = Math.ceil(n / cols);
    return rows * first.height <= SPRITE_SIDE && Math.min(n, cols) * first.width * rows * first.height <= SPRITE_AREA ? cols : 0;
  };
  let p = plan(Boolean(clip.style?.pop));
  if (!fits(p.reps.length) && clip.style?.pop) p = plan(false);
  const cols = fits(p.reps.length);
  if (!cols) return { canvas: first.canvas, width: first.width, height: first.height };
  const sprite = softCanvas();
  sprite.width = Math.min(p.reps.length, cols) * first.width;
  sprite.height = Math.ceil(p.reps.length / cols) * first.height;
  const sctx = sprite.getContext('2d')!;
  sctx.imageSmoothingEnabled = false;
  p.reps.forEach((st, i) => {
    drawText(text, clip.style, kind, W, H, cell, { ...timing, state: st });
    sctx.drawImage(cell, (i % cols) * first.width, Math.floor(i / cols) * first.height);
  });
  return { canvas: sprite, width: first.width, height: first.height, sprite: { cols, cells: p.reps.length, states: p.states } };
}

/**
 * Where a drawn text box goes: titles in the middle, captions with their bottom
 * edge 12% up the frame; then moved, scaled and rotated by the clip's transform
 * (about the box centre). The preview and the export both use this.
 */
export function textPlacement(kind: 'captions' | 'text', width: number, height: number, t: ClipTransform | undefined, W: number, H: number) {
  // The box's corner on whole pixels (preview and export place it the same way).
  const left = Math.round(W / 2 + (t?.x ?? 0) - width / 2);
  const top = Math.round((kind === 'text' ? H / 2 : H * (1 - CAPTION_BOTTOM) - height / 2) + (t?.y ?? 0) - height / 2);
  return { left, top, cx: left + width / 2, cy: top + height / 2, scale: t?.scale ?? 1, rotation: t?.rotation ?? 0 };
}
