import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatMode } from '../../shared/chat';
import { applySettingsChange, type Settings } from '../../shared/settings';

/** CSS family name used for a loaded font file (safe, and never clashes with an installed font). */
export function fileFontFamily(id: string): string {
  return `CutroomFont-${id}`;
}

/**
 * Loads the app settings and applies them to the page:
 * - theme: `data-theme` on <html> ("system" removes it, so the OS decides);
 * - UI font: overrides `--font-ui` (Inter stays the fallback).
 * Caption fonts are a later feature; the overlay reads `--font-captions`.
 */
export function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const loadedFonts = useRef(new Set<string>());

  const apply = useCallback(async (s: Settings) => {
    setSettings(s);
    const root = document.documentElement;
    if (s.theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = s.theme;

    const font = s.uiFont;
    if (font.kind === 'inter') {
      root.style.removeProperty('--font-ui');
      return;
    }
    if (font.kind === 'installed') {
      root.style.setProperty('--font-ui', `"${font.family}", var(--font-ui-fallback)`);
      return;
    }
    const family = fileFontFamily(font.id);
    if (!loadedFonts.current.has(font.id)) {
      const bytes = await window.cutroom.fontData(font.id);
      if (!bytes) return;
      const face = new FontFace(family, bytes);
      await face.load();
      document.fonts.add(face);
      loadedFonts.current.add(font.id);
    }
    root.style.setProperty('--font-ui', `"${family}", var(--font-ui-fallback)`);
  }, []);

  useEffect(() => {
    void window.cutroom?.getSettings().then(apply);
    // An agent saved a preset (the main process changed the settings): read them again.
    return window.cutroom?.onSettingsChanged?.(() => void window.cutroom.getSettings().then(apply));
  }, [apply]);

  const current = useRef<Settings | null>(null);
  current.current = settings;
  /**
   * Apply a change at once (the same rules the main process uses), then save
   * it in the background. The saved result is applied again in case the main
   * process cleaned anything; if saving fails, the change is rolled back.
   */
  const change = useCallback(
    async (c: Parameters<typeof window.cutroom.changeSettings>[0]) => {
      const before = current.current;
      if (before) await apply(applySettingsChange(before, c));
      try {
        await apply(await window.cutroom.changeSettings(c));
      } catch (err) {
        if (before) await apply(before);
        throw err;
      }
    },
    [apply],
  );

  const importFont = useCallback(async () => {
    const result = await window.cutroom.importFontFile();
    if (result) await apply(result.settings);
    return result;
  }, [apply]);

  /** The chat's access; All files and tools is turned on only after the main process's native question. */
  const setAccess = useCallback(async (level: 'web' | 'full') => {
    await apply(await window.cutroom.chatSetAccess(level));
  }, [apply]);

  /** The mode new chats start in; Bypass permissions only after the main process's one-time warning. */
  const setDefaultMode = useCallback(
    async (mode: ChatMode) => {
      const next = await window.cutroom.chatSetDefaultMode?.(mode);
      if (next) await apply(next);
    },
    [apply],
  );

  return { settings, change, importFont, setAccess, setDefaultMode };
}
