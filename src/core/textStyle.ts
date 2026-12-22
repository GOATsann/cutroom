/**
 * The look of a text clip (captions and titles). Sizes are shares of the frame
 * height, so a style looks the same at any export size. Emphasized words are
 * written *like this* in the text and drawn in the highlight colour.
 */
export interface TextStyle {
  /** Font family: "Inter" (bundled), an installed family, or a loaded font file's family. */
  font: string;
  /** Imported font file id (Settings) when the family comes from a font file. */
  fontFileId?: string;
  weight: 400 | 600 | 700 | 800;
  /** Text height as a share of the frame height (0.02 to 0.3). */
  size: number;
  color: string;
  /** Outline (stroke) colour and width as a share of the text size (0 = none). */
  outlineColor: string;
  outlineWidth: number;
  shadow: boolean;
  /** Box behind each line; opacity 0 means no box. */
  boxColor: string;
  boxOpacity: number;
  /** "multi": wraps to at most three lines; "mono": one line, shrunk to fit. */
  lines: 'multi' | 'mono';
  align: 'left' | 'center' | 'right';
  /** Colour for words written *like this*. */
  highlightColor: string;
  // ---- word timing (auto captions): used by captions that have word times.
  /** Show all the words, only the line being spoken, or only the word being spoken. Default all. */
  wordMode?: 'all' | 'line' | 'word';
  /** Colour of the word being spoken. */
  activeColor?: string;
  /** A box behind the word being spoken, in this colour. */
  activeBox?: string;
  /** Opacity of words not spoken yet (0 hides them until they are said; absent: drawn as usual). */
  upcoming?: number;
  /** Each word pops in as it is said. */
  pop?: boolean;
  /** Colour of a ~~struck~~ word and its line (visible corrections). Default red. */
  strikeColor?: string;
}

/** The look of a ~~struck~~ word when the style names none. */
export const DEFAULT_STRIKE_COLOR = '#ff5c5c';

/** Optional fields a style may carry (word timing and corrections). */
const OPTIONAL_STYLE_KEYS = ['fontFileId', 'wordMode', 'activeColor', 'activeBox', 'upcoming', 'pop', 'strikeColor'] as const;

export const DEFAULT_CAPTION_STYLE: TextStyle = {
  font: 'Inter',
  weight: 700,
  size: 0.07,
  color: '#ffffff',
  outlineColor: '#000000',
  outlineWidth: 0,
  shadow: true,
  boxColor: '#000000',
  boxOpacity: 0,
  lines: 'multi',
  align: 'center',
  highlightColor: '#ffd34d',
};

/**
 * The style a text clip draws with: its own, or the default look (titles a little larger). Captions
 * without a style of their own are sized to fit (autoFit: they may shrink further).
 */
export function effectiveTextStyle(style: TextStyle | undefined, kind: 'captions' | 'text'): { style: TextStyle; autoFit: boolean } {
  if (style) return { style, autoFit: false };
  return { style: kind === 'text' ? { ...DEFAULT_CAPTION_STYLE, size: 0.08 } : DEFAULT_CAPTION_STYLE, autoFit: kind === 'captions' };
}

/** Ready-made looks. Saved looks live in Settings; any of them is just a TextStyle. */
export const TEXT_PRESETS: Record<string, TextStyle> = {
  Clean: DEFAULT_CAPTION_STYLE,
  'Bold outline': { ...DEFAULT_CAPTION_STYLE, weight: 800, outlineWidth: 0.12, shadow: false },
  Boxed: { ...DEFAULT_CAPTION_STYLE, weight: 600, size: 0.055, shadow: false, boxOpacity: 0.75 },
  'One line': { ...DEFAULT_CAPTION_STYLE, lines: 'mono', size: 0.06 },
  Yellow: { ...DEFAULT_CAPTION_STYLE, color: '#ffd34d', weight: 800, outlineWidth: 0.08, shadow: false, highlightColor: '#ffffff' },
  Title: { ...DEFAULT_CAPTION_STYLE, weight: 800, size: 0.11, shadow: true },
};

/**
 * Looks for auto captions: the clean caption look with word timing. Highlight lights
 * the word being said; Karaoke also dims the words still to come; Pop has each word pop in as it is
 * said; Word box puts a box behind the word being said; Line by line and Word by word show one line
 * or one word at a time. Any of them is just a TextStyle (font, size, colors, outline and box as usual).
 */
export const CAPTION_PRESETS: Record<string, TextStyle> = {
  Highlight: { ...DEFAULT_CAPTION_STYLE, weight: 800, shadow: true, activeColor: '#ffd34d' },
  Karaoke: { ...DEFAULT_CAPTION_STYLE, weight: 800, shadow: true, activeColor: '#ffd34d', upcoming: 0.35 },
  Pop: { ...DEFAULT_CAPTION_STYLE, weight: 800, outlineWidth: 0.1, shadow: false, upcoming: 0, pop: true },
  'Word box': { ...DEFAULT_CAPTION_STYLE, weight: 800, shadow: false, activeColor: '#111111', activeBox: '#ffd34d' },
  'Line by line': { ...DEFAULT_CAPTION_STYLE, weight: 800, shadow: true, wordMode: 'line', activeColor: '#ffd34d' },
  'Word by word': { ...DEFAULT_CAPTION_STYLE, weight: 800, size: 0.09, outlineWidth: 0.1, shadow: false, wordMode: 'word', pop: true },
  Clean: DEFAULT_CAPTION_STYLE,
};

const HEX = /^#[0-9a-f]{6}$/i;
const FAMILY = /^[A-Za-z0-9 ._-]{1,64}$/;

/** Check a text style from an untrusted source; calls `fail` with a reason. Returns a clean copy. */
export function cleanTextStyle(raw: unknown, fail: (m: string) => never, at = 'style'): TextStyle {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail(`${at} must be an object.`);
  const o = raw as Record<string, unknown>;
  const allowed = new Set<string>([...Object.keys(DEFAULT_CAPTION_STYLE), ...OPTIONAL_STYLE_KEYS]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) fail(`${at} has an unknown field "${k}".`);
  const num = (k: string, lo: number, hi: number) => {
    const v = o[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) fail(`${at}.${k} must be a number from ${lo} to ${hi}.`);
    return v;
  };
  const hex = (k: string) => {
    const v = o[k];
    if (typeof v !== 'string' || !HEX.test(v)) fail(`${at}.${k} must look like #1a2b3c.`);
    return v.toLowerCase();
  };
  const font = o.font;
  if (typeof font !== 'string' || !FAMILY.test(font)) fail(`${at}.font must be a font family name (letters, digits, spaces, dots, dashes).`);
  const weight = o.weight;
  if (weight !== 400 && weight !== 600 && weight !== 700 && weight !== 800) fail(`${at}.weight must be 400, 600, 700 or 800.`);
  const lines = o.lines;
  if (lines !== 'multi' && lines !== 'mono') fail(`${at}.lines must be "multi" or "mono".`);
  const align = o.align;
  if (align !== 'left' && align !== 'center' && align !== 'right') fail(`${at}.align must be left, center or right.`);
  if (typeof o.shadow !== 'boolean') fail(`${at}.shadow must be true or false.`);
  const style: TextStyle = {
    font,
    weight,
    size: num('size', 0.02, 0.3),
    color: hex('color'),
    outlineColor: hex('outlineColor'),
    outlineWidth: num('outlineWidth', 0, 0.3),
    shadow: o.shadow,
    boxColor: hex('boxColor'),
    boxOpacity: num('boxOpacity', 0, 1),
    lines,
    align,
    highlightColor: hex('highlightColor'),
  };
  if (o.fontFileId !== undefined) {
    if (typeof o.fontFileId !== 'string' || !/^[a-f0-9]{8,64}$/.test(o.fontFileId)) fail(`${at}.fontFileId is not a font id.`);
    style.fontFileId = o.fontFileId;
  }
  if (o.wordMode !== undefined) {
    if (o.wordMode !== 'all' && o.wordMode !== 'line' && o.wordMode !== 'word') fail(`${at}.wordMode must be "all", "line" or "word".`);
    if (o.wordMode !== 'all') style.wordMode = o.wordMode;
  }
  if (o.activeColor !== undefined) style.activeColor = hex('activeColor');
  if (o.activeBox !== undefined) style.activeBox = hex('activeBox');
  if (o.upcoming !== undefined) style.upcoming = num('upcoming', 0, 1);
  if (o.pop !== undefined) {
    if (typeof o.pop !== 'boolean') fail(`${at}.pop must be true or false.`);
    if (o.pop) style.pop = true;
  }
  if (o.strikeColor !== undefined) style.strikeColor = hex('strikeColor');
  return style;
}

/** Split text into runs: plain text, and *emphasized* words (asterisks removed). */
export function textRuns(text: string): { text: string; em: boolean }[] {
  const runs: { text: string; em: boolean }[] = [];
  const re = /\*([^*\n]+)\*/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index), em: false });
    runs.push({ text: m[1], em: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last), em: false });
  return runs;
}
