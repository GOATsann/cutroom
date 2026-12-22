import { animatesWords, captionTokens, clipLength, counterTextAt, pictureOnly, REST_STATE, textAnimAt, textPictureKey, wordStateAt, wordStateKey, wordTimes, type Clip, type Shape, type TextAnimState } from '../../../core';
import type { TextSprite } from '../../../shared/export';
import { drawText } from './textRender';

/**
 * Text animations, counters and shapes. Two parts, each from the core at the same whole frame:
 *  - the PICTURE (the text or shape, the letters typed so far, the share wiped on, a blur, a counter's
 *    number, a caption's word state) is drawn here by ONE function (`drawAnimatedFrame`) into a "cell":
 *    the box at rest with room for the blur. The preview shows that cell; the export puts every
 *    distinct cell into one sprite and picks one per frame (the path word-timed captions use).
 *  - the MOTION (a move, a size, an opacity: core textMotionAt) is applied when the cell is placed: by
 *    the preview's transform and by the export's per-frame tables (export/plan.ts), so Slam, Pop,
 *    Bounce and Shake move at the project's frame rate whatever the size of the text.
 *
 * Pictures that change every frame (a long counter at 60 fps on a big title) may be more than one
 * sprite holds: then a new picture is drawn every `stride` frames and held between. The plan says so,
 * and the preview uses the same plan. Should even that not fit, the clip is drawn at rest (never blank).
 */

export interface AnimPlan {
  /** The cell: the box at rest with room for the blur, centred on it (even margins). */
  cellW: number;
  cellH: number;
  /** The box at rest (the widest a counter gets): where the clip is placed, as a still text clip would be. */
  restW: number;
  restH: number;
  /** Frames between new pictures (1: every frame). */
  stride: number;
  /** The distinct pictures do not fit one sprite even then: the clip is drawn at rest. */
  still?: boolean;
}

/**
 * Chromium's canvas side limit, and the most pixels one sprite holds (an eighth of the largest canvas).
 * Text pictures are flat colours on clear pixels, so their PNG is far smaller than 4 bytes a pixel;
 * should one still pass the 32 MB the export takes, the export draws it again holding pictures longer
 * (App.tsx drawTextClips, `minStride`).
 */
const SPRITE_SIDE = 16_384;
const SPRITE_AREA = (16_384 * 16_384) / 8;
/** A clip longer than this many frames changes its picture over its first ones only. */
const MAX_PLAN_FRAMES = 120 * 60 * 15;

function softCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.getContext('2d', { willReadFrequently: true });
  return c;
}

/** Does this clip draw through the animation path (an animation, a counter or a shape)? */
export function drawsAnimated(clip: Pick<Clip, 'textAnim' | 'counter' | 'shape'>): boolean {
  return Boolean(clip.textAnim || clip.counter || clip.shape);
}

/** The grid n cells of cw x ch take in a sprite (columns first), or null when it is too big. */
export function spriteGrid(n: number, cw: number, ch: number, area = SPRITE_AREA): { cols: number; rows: number } | null {
  const cols = Math.max(1, Math.min(n, Math.floor(SPRITE_SIDE / cw)));
  const rows = Math.ceil(n / cols);
  if (cw > SPRITE_SIDE || rows * ch > SPRITE_SIDE || cols * cw * rows * ch > area) return null;
  return { cols, rows };
}

/** A shape at rest, with room for its line. The canvas is resized only when its size changes. */
export function drawShape(shape: Shape, canvas: HTMLCanvasElement): { width: number; height: number } {
  const ctx = canvas.getContext('2d')!;
  const m = Math.ceil(shape.stroke) + 2;
  const w = Math.max(1, Math.round(shape.width));
  const h = Math.max(1, Math.round(shape.height));
  // An arrow's head reaches above and below its line.
  const head = shape.kind === 'arrow' ? Math.max(h, shape.stroke * 3) : h;
  const cw = w + 2 * m;
  const ch = Math.ceil(Math.max(head, h)) + 2 * m;
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const cx = cw / 2;
  const cy = ch / 2;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.globalAlpha = shape.opacity ?? 1;
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = shape.stroke;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const x0 = cx - w / 2;
  const y0 = cy - h / 2;
  ctx.beginPath();
  switch (shape.kind) {
    case 'rectangle':
      ctx.roundRect(x0, y0, w, h, Math.min(w, h) * 0.06);
      if (shape.fill) ctx.fill();
      else ctx.stroke();
      break;
    case 'circle':
      ctx.ellipse(cx, cy, Math.max(1, w / 2 - (shape.fill ? 0 : shape.stroke / 2)), Math.max(1, h / 2 - (shape.fill ? 0 : shape.stroke / 2)), 0, 0, Math.PI * 2);
      if (shape.fill) ctx.fill();
      else ctx.stroke();
      break;
    case 'line':
      ctx.moveTo(x0 + shape.stroke / 2, cy);
      ctx.lineTo(x0 + w - shape.stroke / 2, cy);
      ctx.stroke();
      break;
    case 'underline':
    case 'highlight':
      ctx.roundRect(x0, y0, w, h, Math.min(h / 2, w / 2));
      ctx.fill();
      break;
    case 'arrow': {
      const len = Math.max(shape.stroke * 3, Math.min(w * 0.3, head));
      const tip = x0 + w - shape.stroke / 2;
      ctx.moveTo(x0 + shape.stroke / 2, cy);
      ctx.lineTo(tip - shape.stroke, cy);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tip - len, cy - head / 2 + shape.stroke / 2);
      ctx.lineTo(tip, cy);
      ctx.lineTo(tip - len, cy + head / 2 - shape.stroke / 2);
      ctx.stroke();
      break;
    }
  }
  ctx.globalAlpha = 1;
  return { width: cw, height: ch };
}

/** Characters in a text's words (what the typewriter counts). */
function charCount(text: string): number {
  return captionTokens(text).reduce((n, t) => n + t.pieces.reduce((m, p) => m + p.text.length, 0), 0);
}

/** The text a clip shows on a frame (a counter's number in its label). */
function textOn(clip: Clip, frame: number): string {
  return clip.counter ? counterTextAt(clip, frame) : clip.text ?? '';
}

/** The clip's picture on a frame without any blur or wipe (its text or shape, typed so far, its words' state). */
function drawBase(clip: Clip, kind: 'captions' | 'text', W: number, H: number, fps: number, frame: number, st: TextAnimState, canvas: HTMLCanvasElement, words = true): { width: number; height: number } {
  if (clip.shape) return drawShape(clip.shape, canvas);
  const text = textOn(clip, frame);
  const times = wordTimes(clip);
  const state = words && clip.words && animatesWords(clip.style) ? wordStateAt(clip, Math.floor(frame), fps, Boolean(clip.style?.pop)) : null;
  const reveal = st.reveal < 1 ? Math.round(st.reveal * charCount(text)) : undefined;
  const d = drawText(text, clip.style, kind, W, H, canvas, { words: times, in: clip.in, out: clip.out, state, fps, ...(reveal !== undefined ? { reveal } : {}) });
  return { width: d.width, height: d.height };
}

/** What a frame's picture depends on, so frames whose picture is the same share one drawing. */
export function frameKey(clip: Clip, frame: number, fps: number): string {
  const st = textPictureKey(textAnimAt(clip, frame));
  const text = clip.counter ? counterTextAt(clip, frame) : '';
  const words = clip.words && animatesWords(clip.style) ? wordStateKey(wordStateAt(clip, Math.floor(frame), fps, Boolean(clip.style?.pop))) : '';
  return `${st}|${text}|${words}`;
}

/** The frame whose picture shows on `frame` (the same frame, or the last one drawn when the plan holds pictures). */
export function shownFrame(clip: Pick<Clip, 'start'>, frame: number, plan: Pick<AnimPlan, 'stride'>): number {
  const f = Math.floor(frame);
  if (plan.stride <= 1) return f;
  const k = f - clip.start;
  return clip.start + k - (k % plan.stride);
}

/** The frames the export draws a picture from, one per distinct picture, and which one each clip frame shows. */
function pictureTable(clip: Clip, fps: number, stride: number): { reps: number[]; states: number[] } {
  const len = Math.min(clipLength(clip), MAX_PLAN_FRAMES);
  const keys = new Map<string, number>();
  const reps: number[] = [];
  const states: number[] = [];
  for (let k = 0; k < len; k += 1) {
    const f = shownFrame(clip, clip.start + k, { stride });
    const key = frameKey(clip, f, fps);
    let i = keys.get(key);
    if (i === undefined) {
      i = reps.length;
      keys.set(key, i);
      reps.push(f);
    }
    states.push(i);
  }
  return { reps, states };
}

const plans = new Map<string, AnimPlan>();

function planKey(clip: Clip, kind: string, W: number, H: number, fps: number, extra: string): string {
  return JSON.stringify([clip.text ?? '', clip.style ?? null, clip.textAnim ?? null, clip.counter ?? null, clip.shape ?? null, clip.words ?? null, clip.in, clip.out, clip.length ?? null, kind, W, H, fps, extra]);
}

/**
 * The cell and stride for a clip (the same for the preview and the export). `extra` names anything
 * else the drawing depends on (the preview: whether the font is ready).
 */
export function animPlan(clip: Clip, kind: 'captions' | 'text', W: number, H: number, fps: number, extra = ''): AnimPlan {
  const key = planKey(clip, kind, W, H, fps, extra);
  const hit = plans.get(key);
  if (hit) return hit;
  const len = clipLength(clip);
  const scratch = softCanvas();
  // The box at rest: a counter's widest text (its first, last and a few counts between).
  let restW = 1;
  let restH = 1;
  const samples = clip.counter ? [0, 0.25, 0.5, 0.75, 1].map((u) => clip.start + Math.round(u * (len - 1))) : [clip.start + len - 1];
  for (const f of samples) {
    const b = drawBase(clip, kind, W, H, fps, f, REST_STATE, scratch, false);
    restW = Math.max(restW, b.width);
    restH = Math.max(restH, b.height);
  }
  scratch.width = 0;
  scratch.height = 0;
  // Room for the largest blur any frame has (the picture's only part that reaches past its box).
  let blur = 0;
  const a = clip.textAnim;
  if (a && [a.in, a.out, a.loop].some((p) => p?.preset === 'blurIn')) for (let k = 0; k < Math.min(len, MAX_PLAN_FRAMES); k += 1) blur = Math.max(blur, textAnimAt(clip, clip.start + k).blur);
  const pad = Math.ceil(blur * restH * 3);
  const cellW = restW + 2 * pad;
  const cellH = restH + 2 * pad;
  // The smallest stride (1, 2, 4…) whose distinct pictures fit one sprite.
  let stride = 1;
  let still = false;
  for (;;) {
    const n = pictureTable(clip, fps, stride).reps.length;
    if (n <= 1 || spriteGrid(n, cellW, cellH)) break;
    if (stride >= 1024) {
      still = true;
      break;
    }
    stride *= 2;
  }
  const plan: AnimPlan = { cellW, cellH, restW, restH, stride, ...(still ? { still } : {}) };
  if (plans.size > 200) plans.clear();
  plans.set(key, plan);
  return plan;
}

/**
 * Draw a clip's picture on a frame into `canvas` (cell sized): THE drawing the preview shows and the
 * export overlays (its motion is applied when it is placed). `base` is a scratch canvas.
 */
export function drawAnimatedFrame(clip: Clip, kind: 'captions' | 'text', W: number, H: number, fps: number, frame: number, plan: AnimPlan, canvas: HTMLCanvasElement, base: HTMLCanvasElement = softCanvas()): void {
  // A plan that cannot hold the changing pictures draws the clip at rest, on its last counting frame (never blank).
  const f = plan.still ? clip.start + clipLength(clip) - 1 : shownFrame(clip, frame, plan);
  const st = plan.still ? REST_STATE : pictureOnly(textAnimAt(clip, f));
  const b = drawBase(clip, kind, W, H, fps, f, st, base, !plan.still);
  if (canvas.width !== plan.cellW || canvas.height !== plan.cellH) {
    canvas.width = plan.cellW;
    canvas.height = plan.cellH;
  }
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, plan.cellW, plan.cellH);
  ctx.save();
  // The base on whole pixels (as a still text clip is), centred in the cell.
  const x0 = Math.round((plan.cellW - b.width) / 2);
  const y0 = Math.round((plan.cellH - b.height) / 2);
  // A shape types as a wipe.
  const wipe = clip.shape ? Math.min(st.wipe, st.reveal) : st.wipe;
  if (wipe < 1) {
    ctx.beginPath();
    ctx.rect(x0, y0, b.width * Math.max(0, wipe), b.height);
    ctx.clip();
  }
  if (st.blur > 0) ctx.filter = `blur(${(st.blur * plan.restH).toFixed(2)}px)`;
  ctx.drawImage(base, x0, y0);
  ctx.restore();
}

/**
 * The export's picture of an animated clip: every distinct picture in one sprite and the table of
 * which one each clip frame shows (from the same functions the preview draws with). `restWidth` and
 * `restHeight` are the box at rest the motion is placed from.
 */
export function drawAnimatedStates(clip: Clip, kind: 'captions' | 'text', W: number, H: number, fps: number, minStride = 1): { canvas: HTMLCanvasElement; width: number; height: number; restWidth: number; restHeight: number; sprite?: TextSprite; cellFrames?: number[] } {
  const planned = animPlan(clip, kind, W, H, fps);
  // (A sprite whose PNG came out too big is drawn again with pictures held longer; past that, at rest.)
  const plan: AnimPlan = minStride <= planned.stride ? planned : minStride > 1024 ? { ...planned, still: true } : { ...planned, stride: minStride };
  const cell = softCanvas();
  const base = softCanvas();
  const one = (f: number) => {
    drawAnimatedFrame(clip, kind, W, H, fps, f, plan, cell, base);
    base.width = 0;
    base.height = 0;
    return { canvas: cell, width: plan.cellW, height: plan.cellH, restWidth: plan.restW, restHeight: plan.restH };
  };
  if (plan.still) return one(clip.start);
  const { reps, states } = pictureTable(clip, fps, plan.stride);
  if (reps.length <= 1) return one(reps[0] ?? clip.start);
  const grid = spriteGrid(reps.length, plan.cellW, plan.cellH);
  // (animPlan chose the stride so this fits; a guard that still never draws a blank frame.)
  if (!grid) return one(clip.start);
  const sprite = softCanvas();
  sprite.width = grid.cols * plan.cellW;
  sprite.height = grid.rows * plan.cellH;
  const sctx = sprite.getContext('2d')!;
  sctx.imageSmoothingEnabled = false;
  reps.forEach((f, i) => {
    drawAnimatedFrame(clip, kind, W, H, fps, f, plan, cell, base);
    sctx.drawImage(cell, (i % grid.cols) * plan.cellW, Math.floor(i / grid.cols) * plan.cellH);
  });
  for (const c of [cell, base]) {
    c.width = 0;
    c.height = 0;
  }
  // (cellFrames: the frame each cell was drawn from, for tests.)
  return { canvas: sprite, width: plan.cellW, height: plan.cellH, restWidth: plan.restW, restHeight: plan.restH, sprite: { cols: grid.cols, cells: reps.length, states }, cellFrames: reps };
}
