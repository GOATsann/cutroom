import { copyFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../../src/main/settingsStore';
import {
  DEFAULT_SETTINGS,
  applySettingsChange,
  cleanSettings,
  familyFromFileName,
  isSafeFamily,
  looksLikeFont,
} from '../../src/shared/settings';

const realFont = resolve(__dirname, '..', '..', 'node_modules', '@fontsource', 'geist-mono', 'files', 'geist-mono-latin-400-normal.woff2');
const dirs: string[] = [];
function tempDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-settings-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('settings model', () => {
  it('defaults to following the system theme with Inter and no caption font yet', () => {
    expect(cleanSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toEqual({ theme: 'system', uiFont: { kind: 'inter' }, fontFiles: [], captionFont: null, textPresets: [], exportPresets: [], animPresets: [], chat: { model: 'default', access: 'web', defaultMode: 'default' }, projectsFolder: null, captions: { model: 'small' }, layout: { sheetHeight: null, mediaWidth: null, panelWidth: null, chatWidth: null, timelineHeight: null }, updates: { check: true }, skills: { off: [] } });
  });

  it('the projects folder: an absolute path from the main process only; the page cannot set it', () => {
    expect(cleanSettings({ projectsFolder: '/home/x/Movies/Cutroom' }).projectsFolder).toBe('/home/x/Movies/Cutroom');
    expect(cleanSettings({ projectsFolder: 'C:\\Videos\\Cutroom' }).projectsFolder).toBe('C:\\Videos\\Cutroom');
    for (const bad of ['relative/path', '', 42, '/x\0y']) expect(cleanSettings({ projectsFolder: bad }).projectsFolder).toBeNull();
    expect(applySettingsChange(DEFAULT_SETTINGS, { projectsFolder: '/tmp/evil' }).projectsFolder).toBeNull();
  });

  it('chat settings: a model id (the live list decides which exist), the access and the default mode (no old tool switches)', () => {
    expect(cleanSettings({ chat: { model: 'gpt 5 <x>', extraToolsProjects: ['/x/project.cutroom.json'] } }).chat).toEqual({ model: 'default', access: 'web', defaultMode: 'default' });
    const next = applySettingsChange(DEFAULT_SETTINGS, { chat: { model: 'claude-sonnet-5-5', extraTools: true } });
    expect(next.chat).toEqual({ model: 'claude-sonnet-5-5', access: 'web', defaultMode: 'default' });
    for (const bad of ['', 'a b', '../x', 'x'.repeat(101), 42]) expect(applySettingsChange(next, { chat: { model: bad } }).chat.model).toBe('claude-sonnet-5-5');
    // A newer model the account offers is kept as it is (pinned).
    expect(applySettingsChange(next, { chat: { model: 'claude-opus-6' } }).chat.model).toBe('claude-opus-6');
    // Read from disk, All files and tools stays on (only the main process wrote it).
    expect(cleanSettings({ chat: { model: 'claude-opus-5-5', access: 'full' } }).chat.access).toBe('full');
  });

  it('cleans anything unknown or unsafe back to defaults', () => {
    expect(cleanSettings({ theme: 'neon', uiFont: { kind: 'installed', family: 'x"; } body { color: red' } }).uiFont).toEqual({ kind: 'inter' });
    expect(cleanSettings({ theme: 'neon' }).theme).toBe('system');
    expect(cleanSettings({ uiFont: { kind: 'file', id: 'aaaaaaaaaaaaaaaa' } }).uiFont).toEqual({ kind: 'inter' });
    expect(cleanSettings({ fontFiles: [{ id: '../../x', family: 'X', fileName: 'x.ttf' }] }).fontFiles).toEqual([]);
  });

  it('only lets the page change theme and UI font, never add font files', () => {
    const s = applySettingsChange(DEFAULT_SETTINGS, {
      theme: 'light',
      uiFont: { kind: 'installed', family: 'Helvetica Neue' },
      fontFiles: [{ id: 'aaaaaaaaaaaaaaaa', family: 'Evil', fileName: 'evil.ttf' }],
    });
    expect(s.theme).toBe('light');
    expect(s.uiFont).toEqual({ kind: 'installed', family: 'Helvetica Neue' });
    expect(s.fontFiles).toEqual([]);
  });

  it('accepts only family names that are safe inside CSS', () => {
    expect(isSafeFamily('Helvetica Neue')).toBe(true);
    expect(isSafeFamily('Söhne Mono')).toBe(true);
    for (const bad of ['', ' ', 'a"b', 'a;b', 'a{b', 'url(x)', 'x'.repeat(81)]) expect(isSafeFamily(bad)).toBe(false);
    expect(familyFromFileName('My-Font_Bold.ttf')).toBe('My Font Bold');
    expect(familyFromFileName('"};.otf')).toBe('Custom font');
  });

  it('recognises font files by their first bytes', () => {
    const tag = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
    for (const t of ['OTTO', 'true', 'wOFF', 'wOF2', 'ttcf']) expect(looksLikeFont(tag(t))).toBe(true);
    expect(looksLikeFont(new Uint8Array([0, 1, 0, 0]))).toBe(true);
    expect(looksLikeFont(tag('\u0000\u0000\u0000 ftyp'))).toBe(false);
    expect(looksLikeFont(tag('<svg'))).toBe(false);
  });
});

describe('settings store', () => {
  it('copies a picked font file into the data folder and serves it back by id only', async () => {
    const data = tempDir();
    const store = new SettingsStore(data);
    await store.load();
    const font = await store.importFont(realFont);
    expect(font.family).toBe('geist mono latin 400 normal');
    // The extension is stored apart from the display name, and entries without it are dropped.
    expect(font.ext).toBe('woff2');
    expect(cleanSettings({ fontFiles: [{ id: font.id, family: 'X', fileName: 'x.woff2' }] }).fontFiles).toEqual([]);
    expect(readdirSync(join(data, 'fonts'))).toEqual([`${font.id}.woff2`]);
    expect((await store.fontData(font.id))?.length).toBeGreaterThan(1000);
    expect(await store.fontData('../settings')).toBeNull();
    expect(await store.fontData('ffffffffffffffff')).toBeNull();

    // Survives a restart.
    const again = new SettingsStore(data);
    expect((await again.load()).fontFiles.map((f) => f.id)).toEqual([font.id]);
  });

  it('refuses files that are not fonts', async () => {
    const data = tempDir();
    const store = new SettingsStore(data);
    await store.load();
    const fake = join(data, 'fake.ttf');
    writeFileSync(fake, '<svg onload=alert(1)>');
    await expect(store.importFont(fake)).rejects.toThrow(/not a font/);
    const video = join(data, 'clip.mp4');
    copyFileSync(realFont, video);
    await expect(store.importFont(video)).rejects.toThrow(/Choose a font file/);
    expect(store.get().fontFiles).toEqual([]);
  });
});
