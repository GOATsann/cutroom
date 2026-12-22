/** Renaming and deleting saved presets (pure, so it is unit tested apart from the UI). */
import { presetName, type Settings } from '../../shared/settings';

export type PresetListKey = 'textPresets' | 'animPresets' | 'exportPresets';

/** A settings change that renames (or, with `next` null, deletes) a saved preset; null when the new name is unusable or taken. */
export function presetChange(settings: Settings, key: PresetListKey, name: string, next: string | null): Partial<Settings> | null {
  const list = settings[key] as readonly { name: string }[];
  if (next === null) return { [key]: list.filter((p) => p.name !== name) } as Partial<Settings>;
  const clean = presetName(next);
  if (!clean || (clean !== name && list.some((p) => p.name === clean))) return null;
  return { [key]: list.map((p) => (p.name === name ? { ...p, name: clean } : p)) } as Partial<Settings>;
}

