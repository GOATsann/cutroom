import { randomBytes } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import {
  FONT_FILE_EXTENSIONS,
  MAX_FONT_FILES,
  applySettingsChange,
  cleanSettings,
  familyFromFileName,
  isFontId,
  looksLikeFont,
  type FontFileInfo,
  type Settings,
} from '../shared/settings';
import { writeFileAtomic } from './atomicWrite';
import type { ChatMode } from '../shared/chat';

export const MAX_FONT_BYTES = 20 * 1024 * 1024;

/**
 * Settings and user font files, kept in the app's data folder. Font files are
 * treated like picked media: only files the user chose in the dialog are
 * copied in, only font types are accepted, and the page reads them back by id.
 */
export class SettingsStore {
  private settings: Settings = cleanSettings(null);
  private readonly file: string;
  private readonly fontDir: string;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'settings.json');
    this.fontDir = join(dataDir, 'fonts');
  }

  async load(): Promise<Settings> {
    try {
      this.settings = cleanSettings(JSON.parse(await readFile(this.file, 'utf8')));
    } catch {
      this.settings = cleanSettings(null);
    }
    return this.settings;
  }

  get(): Settings {
    return this.settings;
  }

  /** Where new projects go (set only by the main process, from its folder dialog). */
  async setProjectsFolder(folder: string | null): Promise<Settings> {
    this.settings = cleanSettings({ ...this.settings, projectsFolder: folder });
    await this.save();
    return this.settings;
  }

  /** The chat's access level. Only the main process calls this (Full only after its native question). */
  async setChatAccess(access: 'web' | 'full'): Promise<Settings> {
    this.settings = { ...this.settings, chat: { ...this.settings.chat, access: access === 'full' ? 'full' : 'web' } };
    await this.save();
    return this.settings;
  }

  /** The mode new chats start in. Only the main process calls this (Bypass only after its warning). */
  async setDefaultMode(mode: ChatMode): Promise<Settings> {
    this.settings = { ...this.settings, chat: { ...this.settings.chat, defaultMode: mode } };
    await this.save();
    return this.settings;
  }

  async change(change: unknown): Promise<Settings> {
    this.settings = applySettingsChange(this.settings, change);
    await this.save();
    return this.settings;
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.file, JSON.stringify(this.settings, null, 2));
  }

  /**
   * Copy a user-picked font file into the data folder. The file is opened
   * once; its size and first bytes are checked and its content copied from
   * that same handle, so it cannot be swapped between the check and the copy.
   */
  async importFont(path: string): Promise<FontFileInfo> {
    const ext = extname(path).slice(1).toLowerCase();
    if (!FONT_FILE_EXTENSIONS.includes(ext)) throw new Error(`Choose a font file (${FONT_FILE_EXTENSIONS.join(', ')}).`);
    if (this.settings.fontFiles.length >= MAX_FONT_FILES) throw new Error('Too many font files are loaded already.');
    const handle = await open(path, 'r');
    let bytes: Uint8Array;
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('That is not a file.');
      if (info.size > MAX_FONT_BYTES) throw new Error('That font file is larger than 20 MB.');
      bytes = new Uint8Array(await handle.readFile());
    } finally {
      await handle.close();
    }
    if (bytes.length > MAX_FONT_BYTES) throw new Error('That font file is larger than 20 MB.');
    if (!looksLikeFont(bytes.subarray(0, 4))) throw new Error('That file is not a font Cutroom can read.');
    const id = randomBytes(8).toString('hex');
    await writeFileAtomic(join(this.fontDir, `${id}.${ext}`), bytes);
    const font: FontFileInfo = { id, ext, family: familyFromFileName(basename(path)), fileName: basename(path).slice(0, 255) };
    this.settings = { ...this.settings, fontFiles: [...this.settings.fontFiles, font] };
    await this.save();
    return font;
  }

  /** Bytes of a loaded font file, by id (only fonts listed in the settings). */
  async fontData(id: unknown): Promise<Uint8Array | null> {
    if (!isFontId(id)) return null;
    const font = this.settings.fontFiles.find((f) => f.id === id);
    if (!font) return null;
    try {
      return new Uint8Array(await readFile(join(this.fontDir, `${id}.${font.ext}`)));
    } catch {
      return null;
    }
  }
}
