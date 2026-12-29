import { cleanTextStyle, type TextStyle } from '../core/textStyle';
import { TEXT_ANIM_PRESETS, type TextAnimation, type TextAnimPreset } from '../core/textAnim';
import { EASES, type Ease } from '../core/ease';
import { validateKitExport } from '../core/validate';
import type { KitExport } from '../core/templates';
import { CHAT_MODES, type ChatMode } from './chat';
import { DEFAULT_SKILLS, cleanSkillSettings, type SkillSettings } from './skills';
/**
 * App settings, stored by the main process in the app's data folder (never in
 * a project). Shared so both sides use the same checks.
 */

export type ThemePref = 'system' | 'dark' | 'light';

/** A font file the user loaded; the file itself is copied into the app's data folder. */
export interface FontFileInfo {
  id: string;
  /** The stored file's extension, kept apart from the (possibly cut) display name. */
  ext: string;
  family: string;
  fileName: string;
}

export type UiFont =
  | { kind: 'inter' }
  | { kind: 'installed'; family: string }
  | { kind: 'file'; id: string };

export interface Settings {
  theme: ThemePref;
  uiFont: UiFont;
  fontFiles: FontFileInfo[];
  /**
   * Reserved for later: the default font for caption clips.
   * Null means captions use the UI font.
   */
  captionFont: null;
  /** Text looks you saved (caption and title styles), reusable in any project. */
  textPresets: TextPreset[];
  /** Export settings you saved (Save export preset), for any project. */
  exportPresets: ExportPreset[];
  /** Text animations you saved (Save text animation), for any project. */
  animPresets: AnimPreset[];
  /** The chat panel's Claude session. */
  chat: ChatSettings;
  /**
   * Where new projects are saved (each in a folder of its own). Null: a "Cutroom" folder in
   * your Movies folder. Only the main process's folder dialog sets it.
   */
  projectsFolder: string | null;
  /** Auto captions: which speech-to-text model runs on this computer. */
  captions: CaptionSettings;
  /** Sizes you dragged in the editor window (the same in every project). */
  layout: LayoutSettings;
  /** Settings > General > Check for updates (on by default; src/main/updates.ts). */
  updates: UpdateSettings;
  /** Settings > Agents > Skills: which skills are turned off (for the chat and for outside agents). */
  skills: SkillSettings;
}

export interface UpdateSettings {
  /** Ask once a day whether a newer Cutroom is out (only the version, system and processor type are sent). */
  check: boolean;
}
export const DEFAULT_UPDATES: UpdateSettings = { check: true };

function cleanUpdates(v: unknown, current: UpdateSettings = DEFAULT_UPDATES): UpdateSettings {
  if (!v || typeof v !== 'object') return { ...current };
  const o = v as Record<string, unknown>;
  return { check: typeof o.check === 'boolean' ? o.check : current.check };
}

export interface LayoutSettings {
  /** The tool sheet's height under Media, in CSS pixels; null: the default height. */
  sheetHeight: number | null;
  /** The left column's width (Media and the tool sheets); null: the default. */
  mediaWidth: number | null;
  /** The Comments / History / Tasks panel's width; null: the default. */
  panelWidth: number | null;
  /** The chat's width; null: the default. */
  chatWidth: number | null;
  /** The timeline's height (the divider under the preview); null: the default. */
  timelineHeight: number | null;
}
/** The tool sheet's height: its default, and the smallest and largest a saved one can be (the window may still make it smaller). */
export const SHEET_HEIGHT = { default: 360, min: 140, max: 2000 } as const;
/**
 * The other sizes you can drag, with their defaults and the smallest and largest a saved
 * one can be. The window can make a column smaller still (down to its min) so the preview keeps
 * its room (layout.ts); the saved size is what it goes back to when there is room again.
 */
export const MEDIA_W = { default: 248, min: 200, max: 480 } as const;
export const PANEL_W = { default: 284, min: 240, max: 520 } as const;
export const CHAT_W = { default: 360, min: 300, max: 720 } as const;
export const TIMELINE_H = { default: 286, min: 140, max: 2000 } as const;

const LAYOUT_RANGES = { sheetHeight: SHEET_HEIGHT, mediaWidth: MEDIA_W, panelWidth: PANEL_W, chatWidth: CHAT_W, timelineHeight: TIMELINE_H } as const;
export const DEFAULT_LAYOUT: LayoutSettings = { sheetHeight: null, mediaWidth: null, panelWidth: null, chatWidth: null, timelineHeight: null };

/**
 * Saved sizes, each on its own: a whole number of pixels within its range, null for the default;
 * a size that is left out or not a number keeps `current`'s (so a change can name one size).
 */
function cleanLayout(v: unknown, current: LayoutSettings = DEFAULT_LAYOUT): LayoutSettings {
  const next = { ...current };
  if (!v || typeof v !== 'object') return next;
  const o = v as Record<string, unknown>;
  for (const key of Object.keys(LAYOUT_RANGES) as (keyof LayoutSettings)[]) {
    if (!(key in o)) continue;
    const h = o[key];
    const r = LAYOUT_RANGES[key];
    if (h === null) next[key] = null;
    else if (typeof h === 'number' && Number.isFinite(h)) next[key] = Math.round(Math.min(r.max, Math.max(r.min, h)));
  }
  return next;
}

/** Small (about 470 MB, the default) or Best (large-v3-turbo, about 550 MB, slower and more accurate). */
export type CaptionModel = 'small' | 'best';
export interface CaptionSettings {
  model: CaptionModel;
}
export const DEFAULT_CAPTIONS: CaptionSettings = { model: 'small' };

function cleanCaptions(v: unknown, current: CaptionSettings = DEFAULT_CAPTIONS): CaptionSettings {
  if (!v || typeof v !== 'object') return { ...current };
  const o = v as Record<string, unknown>;
  return { model: o.model === 'small' || o.model === 'best' ? o.model : current.model };
}

/** One model the chat offers: its id (an alias such as "default" or a full model id), name and the SDK's description. */
export interface ChatModelOption {
  id: string;
  label: string;
  description?: string;
  /** The full model id an alias stands for now (from the SDK), to match a pinned id against it. */
  resolved?: string;
}

/** Claude Code's own recommended model (the SDK's "Default (recommended)"): it follows the newest model. */
export const DEFAULT_CHAT_MODEL = 'default';

/**
 * The built-in list, used only until the live list (the SDK's, for this person's account: agent/chatModels.ts)
 * has been read once on this computer, offline or logged out.
 */
export const CHAT_MODELS: readonly ChatModelOption[] = [
  { id: DEFAULT_CHAT_MODEL, label: 'Default (recommended)', description: 'The model Claude Code recommends for your account; it follows the newest one' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', description: 'Most capable, for complex edits' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', description: 'Fast and capable' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', description: 'Fastest, for quick edits' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
];
/** A model id (an alias or a full id); the live list decides which exist. */
export type ChatModel = string;
const MODEL_ID = /^[A-Za-z0-9][\w.:\-[\]]{0,99}$/;

export interface ChatSettings {
  /** "default" (Claude Code's recommended model, the default) or the model the person picked (pinned). */
  model: ChatModel;
  /**
   * What the chat's Claude may use. "web" (the default): Cutroom's tools, web search, web pages
   * and downloads into media. "full": Claude Code with every tool and your own setup, in the project folder.
   * Only the main process turns Full on (after a native question); the page can only turn it off.
   */
  access: 'web' | 'full';
  /**
   * The permission mode new chats start in (the SDK's modes, as the composer's picker). Each chat
   * can still switch (Shift+Tab). Bypass permissions only after its one-time native warning (main process).
   */
  defaultMode: ChatMode;
}

export const DEFAULT_CHAT: ChatSettings = { model: DEFAULT_CHAT_MODEL, access: 'web', defaultMode: 'default' };

function cleanChat(v: unknown, current: ChatSettings = DEFAULT_CHAT): ChatSettings {
  if (!v || typeof v !== 'object') return { ...current };
  const o = v as Record<string, unknown>;
  let model = typeof o.model === 'string' && MODEL_ID.test(o.model) ? o.model : current.model;
  // Settings saved before the live list (no defaultMode yet) had Opus 5.5 as the fixed default: follow the
  // recommended model now, as new people do.
  if (o.model === 'claude-opus-5-5' && o.defaultMode === undefined) model = DEFAULT_CHAT_MODEL;
  return {
    model,
    access: o.access === 'full' ? 'full' : o.access === 'web' ? 'web' : current.access,
    defaultMode: (CHAT_MODES as readonly unknown[]).includes(o.defaultMode) ? (o.defaultMode as ChatMode) : current.defaultMode ?? 'default',
  };
}

/**
 * A change from the page: the model, the access level only DOWN to "web" (never up to Full), and the
 * default mode never newly to Bypass permissions (the main process sets that after its warning).
 */
function cleanChatChange(v: unknown, current: ChatSettings): ChatSettings {
  const next = cleanChat({ defaultMode: current.defaultMode, ...(v && typeof v === 'object' ? v : {}) }, current);
  return {
    ...next,
    access: next.access === 'web' ? 'web' : current.access,
    defaultMode: next.defaultMode === 'bypassPermissions' && current.defaultMode !== 'bypassPermissions' ? current.defaultMode : next.defaultMode,
  };
}

export interface TextPreset {
  name: string;
  style: TextStyle;
}
export const MAX_TEXT_PRESETS = 50;

/** A saved export preset and a saved text animation (presets saved on their own, not in a template). */
export interface ExportPreset {
  name: string;
  options: KitExport;
}
export interface AnimPreset {
  name: string;
  /** Lengths in seconds, so a saved animation plays the same at any frame rate. */
  animation: SavedAnimation;
}

/** A text animation with its lengths in seconds (a clip's own animation counts frames). */
export type SavedAnimation = Partial<Record<'in' | 'out' | 'loop', { preset: TextAnimPreset; seconds: number; ease?: Ease }>>;

const ANIM_PARTS = ['in', 'out', 'loop'] as const;

/** A clip's animation as a saved one (seconds at this frame rate). */
export function animToSeconds(a: TextAnimation, fps: number): SavedAnimation {
  const out: SavedAnimation = {};
  for (const k of ANIM_PARTS) {
    const p = a[k];
    if (p) out[k] = { preset: p.preset, seconds: Math.round((p.length / fps) * 1000) / 1000, ...(p.ease ? { ease: p.ease } : {}) };
  }
  return out;
}

/** A saved animation on a clip of a project at this frame rate (whole frames, at least one). */
export function animFromSeconds(a: SavedAnimation, fps: number): TextAnimation {
  const out: TextAnimation = {};
  for (const k of ANIM_PARTS) {
    const p = a[k];
    if (p) out[k] = { preset: p.preset, length: Math.max(1, Math.round(p.seconds * fps)), ...(p.ease ? { ease: p.ease } : {}) };
  }
  return out;
}

/** A saved animation from storage or an agent: a clean copy, or an Error. */
export function cleanSavedAnimation(raw: unknown): SavedAnimation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('An animation is an object.');
  const o = raw as Record<string, unknown>;
  const out: SavedAnimation = {};
  for (const k of Object.keys(o)) if (!(ANIM_PARTS as readonly string[]).includes(k)) throw new Error(`Unknown part "${k}".`);
  for (const k of ANIM_PARTS) {
    const p = o[k] as Record<string, unknown> | undefined | null;
    if (p === undefined || p === null) continue;
    if (typeof p !== 'object' || !TEXT_ANIM_PRESETS.includes(p.preset as TextAnimPreset)) throw new Error(`${k}: unknown preset.`);
    if (typeof p.seconds !== 'number' || !(p.seconds >= 0.01 && p.seconds <= 600)) throw new Error(`${k}: seconds must be from 0.01 to 600.`);
    if (p.ease !== undefined && !EASES.includes(p.ease as Ease)) throw new Error(`${k}: unknown easing.`);
    out[k] = { preset: p.preset as TextAnimPreset, seconds: p.seconds, ...(p.ease !== undefined ? { ease: p.ease as Ease } : {}) };
  }
  if (!out.in && !out.out && !out.loop) throw new Error('An animation needs a part.');
  return out;
}

/** A preset name: trimmed, 1 to 40 characters. */
export function presetName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const n = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return n && n.length <= 40 ? n : null;
}

function cleanNamed<T>(raw: unknown, key: string, clean: (v: unknown) => T): { name: string; value: T }[] {
  if (!Array.isArray(raw)) return [];
  const out: { name: string; value: T }[] = [];
  for (const p of raw.slice(0, MAX_TEXT_PRESETS)) {
    if (!p || typeof p !== 'object') continue;
    const o = p as Record<string, unknown>;
    const name = presetName(o.name);
    if (!name || out.some((x) => x.name === name)) continue;
    try {
      out.push({ name, value: clean(o[key]) });
    } catch {
      // A damaged preset is skipped.
    }
  }
  return out;
}

function cleanExportPresets(raw: unknown): ExportPreset[] {
  return cleanNamed(raw, 'options', validateKitExport).map((p) => ({ name: p.name, options: p.value }));
}

function cleanAnimPresets(raw: unknown): AnimPreset[] {
  return cleanNamed(raw, 'animation', cleanSavedAnimation).map((p) => ({ name: p.name, animation: p.value }));
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  uiFont: { kind: 'inter' },
  fontFiles: [],
  captionFont: null,
  textPresets: [],
  exportPresets: [],
  animPresets: [],
  chat: DEFAULT_CHAT,
  projectsFolder: null,
  captions: DEFAULT_CAPTIONS,
  layout: DEFAULT_LAYOUT,
  updates: DEFAULT_UPDATES,
  skills: DEFAULT_SKILLS,
};

/** Keep only well-formed saved looks (a bad one is dropped, never trusted). */
function cleanTextPresets(raw: unknown): TextPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: TextPreset[] = [];
  for (const p of raw.slice(0, MAX_TEXT_PRESETS)) {
    if (!p || typeof p !== 'object') continue;
    const o = p as Record<string, unknown>;
    if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 40) continue;
    try {
      out.push({
        name: o.name.trim(),
        style: cleanTextStyle(o.style, (m) => {
          throw new Error(m);
        }),
      });
    } catch {
      // A damaged preset is skipped.
    }
  }
  return out;
}

export const FONT_FILE_EXTENSIONS = ['ttf', 'otf', 'woff', 'woff2'];
export const MAX_FONT_FILES = 50;

const FAMILY_RE = /^[\p{L}\p{N} ._-]{1,80}$/u;
const FONT_ID_RE = /^[a-f0-9]{16}$/;

/** A font family name that is safe to put inside a CSS string. */
export function isSafeFamily(v: unknown): v is string {
  return typeof v === 'string' && FAMILY_RE.test(v) && v.trim().length > 0;
}

export function isFontId(v: unknown): v is string {
  return typeof v === 'string' && FONT_ID_RE.test(v);
}

/** Turn a font file name into a readable family name ("My-Font_Bold.ttf" -> "My Font Bold"). */
export function familyFromFileName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/[_-]+/g, ' ').trim();
  const name = base.replace(/\s+/g, ' ').slice(0, 80);
  return isSafeFamily(name) ? name : 'Custom font';
}

function cleanUiFont(v: unknown, files: FontFileInfo[]): UiFont {
  if (!v || typeof v !== 'object') return { kind: 'inter' };
  const o = v as Record<string, unknown>;
  if (o.kind === 'installed' && isSafeFamily(o.family)) return { kind: 'installed', family: o.family.trim() };
  if (o.kind === 'file' && isFontId(o.id) && files.some((f) => f.id === o.id)) return { kind: 'file', id: o.id };
  return { kind: 'inter' };
}

/** Clean settings read from disk: anything unknown or invalid falls back to the default. */
export function cleanSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
  const o = raw as Record<string, unknown>;
  const theme: ThemePref = o.theme === 'dark' || o.theme === 'light' ? o.theme : 'system';
  const fontFiles: FontFileInfo[] = [];
  if (Array.isArray(o.fontFiles)) {
    for (const f of o.fontFiles.slice(0, MAX_FONT_FILES)) {
      if (!f || typeof f !== 'object') continue;
      const ff = f as Record<string, unknown>;
      if (
        isFontId(ff.id) &&
        typeof ff.ext === 'string' &&
        FONT_FILE_EXTENSIONS.includes(ff.ext) &&
        isSafeFamily(ff.family) &&
        typeof ff.fileName === 'string' &&
        ff.fileName.length <= 255
      ) {
        fontFiles.push({ id: ff.id, ext: ff.ext, family: ff.family, fileName: ff.fileName });
      }
    }
  }
  const folder = typeof o.projectsFolder === 'string' && o.projectsFolder.length < 4096 && /^(\/|[A-Za-z]:[\\/])/.test(o.projectsFolder) && !o.projectsFolder.includes('\0') ? o.projectsFolder : null;
  return { theme, uiFont: cleanUiFont(o.uiFont, fontFiles), fontFiles, captionFont: null, textPresets: cleanTextPresets(o.textPresets), exportPresets: cleanExportPresets(o.exportPresets), animPresets: cleanAnimPresets(o.animPresets), chat: cleanChat(o.chat), projectsFolder: folder, captions: cleanCaptions(o.captions), layout: cleanLayout(o.layout), updates: cleanUpdates(o.updates), skills: cleanSkillSettings(o.skills) };
}

/**
 * Apply a change from the page. Only theme, uiFont, saved looks and the chat model can change this way;
 * font files are added only through the main process's own file dialog.
 */
export function applySettingsChange(current: Settings, change: unknown): Settings {
  if (!change || typeof change !== 'object') return current;
  const c = change as Record<string, unknown>;
  const next = { ...current };
  if ('theme' in c) next.theme = c.theme === 'dark' || c.theme === 'light' ? c.theme : 'system';
  if ('uiFont' in c) next.uiFont = cleanUiFont(c.uiFont, current.fontFiles);
  if ('textPresets' in c) next.textPresets = cleanTextPresets(c.textPresets);
  if ('exportPresets' in c) next.exportPresets = cleanExportPresets(c.exportPresets);
  if ('animPresets' in c) next.animPresets = cleanAnimPresets(c.animPresets);
  if ('chat' in c) next.chat = cleanChatChange(c.chat, current.chat);
  if ('captions' in c) next.captions = cleanCaptions(c.captions, current.captions);
  if ('layout' in c) next.layout = cleanLayout(c.layout, current.layout);
  if ('updates' in c) next.updates = cleanUpdates(c.updates, current.updates);
  if ('skills' in c) next.skills = cleanSkillSettings(c.skills, current.skills);
  return next;
}

/** Check a font file's first bytes: TrueType, OpenType, WOFF or WOFF2. */
export function looksLikeFont(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  const tag = String.fromCharCode(head[0], head[1], head[2], head[3]);
  if (tag === 'OTTO' || tag === 'true' || tag === 'wOFF' || tag === 'wOF2' || tag === 'ttcf') return true;
  return head[0] === 0x00 && head[1] === 0x01 && head[2] === 0x00 && head[3] === 0x00;
}
