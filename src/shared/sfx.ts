/**
 * The sound effects library bundled with Cutroom (audio kit): CC0 files in
 * `resources/sfx/` (sources and licenses in `LICENSES/sfx.md`). One list for the panel, the main
 * process and the agent API (`addSoundEffect({ name })`).
 */
export interface SoundEffect {
  /** The name agents and search use ("whoosh"); the file is `<name>.ogg`. */
  name: string;
  /** What the panel shows ("Camera shutter"). */
  label: string;
  /** Extra search words. */
  tags: string[];
  /** Length in seconds (as ffprobe reads the file). */
  seconds: number;
}

export const SOUND_EFFECTS: readonly SoundEffect[] = [
  { name: 'whoosh', label: 'Whoosh', tags: ['transition', 'swipe', 'air', 'fast'], seconds: 0.847 },
  { name: 'swoosh', label: 'Swoosh', tags: ['transition', 'swipe', 'short'], seconds: 0.428 },
  { name: 'swish', label: 'Swish', tags: ['blade', 'slice', 'swipe'], seconds: 0.383 },
  { name: 'pop', label: 'Pop', tags: ['bubble', 'appear', 'text'], seconds: 0.25 },
  { name: 'click', label: 'Click', tags: ['mouse', 'button', 'ui'], seconds: 0.284 },
  { name: 'tick', label: 'Tick', tags: ['clock', 'ui', 'small'], seconds: 0.163 },
  { name: 'toggle', label: 'Toggle', tags: ['switch', 'button', 'ui'], seconds: 0.254 },
  { name: 'blip', label: 'Blip', tags: ['select', 'ui', 'beep'], seconds: 0.322 },
  { name: 'ding', label: 'Ding', tags: ['correct', 'success', 'chime'], seconds: 1.2 },
  { name: 'bell', label: 'Bell', tags: ['ding', 'ring', 'chime'], seconds: 1.35 },
  { name: 'notification', label: 'Notification', tags: ['alert', 'message', 'phone'], seconds: 0.588 },
  { name: 'error', label: 'Error', tags: ['wrong', 'fail', 'buzz'], seconds: 0.235 },
  { name: 'riser', label: 'Riser', tags: ['build', 'tension', 'rise', 'transition'], seconds: 1.849 },
  { name: 'impact', label: 'Impact', tags: ['hit', 'punch', 'hard'], seconds: 0.7 },
  { name: 'boom', label: 'Boom', tags: ['bass', 'drop', 'low', 'impact'], seconds: 1.507 },
  { name: 'explosion', label: 'Explosion', tags: ['blast', 'crunch'], seconds: 0.777 },
  { name: 'glass', label: 'Glass', tags: ['clink', 'break', 'hit'], seconds: 0.461 },
  { name: 'typing', label: 'Typing', tags: ['keyboard', 'keys', 'computer'], seconds: 1.458 },
  { name: 'camera-shutter', label: 'Camera shutter', tags: ['photo', 'snap', 'picture'], seconds: 0.207 },
  { name: 'bleep', label: 'Bleep tone', tags: ['censor', 'beep', 'tone'], seconds: 1 },
  { name: 'glitch', label: 'Glitch', tags: ['digital', 'error', 'stutter', 'transition'], seconds: 0.6 },
  { name: 'laser', label: 'Laser', tags: ['sci-fi', 'shoot', 'zap'], seconds: 0.911 },
  { name: 'zap', label: 'Zap', tags: ['electric', 'sci-fi'], seconds: 0.893 },
  { name: 'power-up', label: 'Power up', tags: ['game', 'level', 'rise'], seconds: 0.969 },
  { name: 'coins', label: 'Coins', tags: ['money', 'cash'], seconds: 0.807 },
  { name: 'page-turn', label: 'Page turn', tags: ['book', 'paper', 'flip'], seconds: 0.705 },
];

/** The effect with this name (case and spaces don't matter: "Camera shutter" finds "camera-shutter"). */
export function soundEffect(name: unknown): SoundEffect | null {
  if (typeof name !== 'string') return null;
  const key = name.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return SOUND_EFFECTS.find((s) => s.name === key) ?? null;
}

/** Effects matching a search: every word of the query starts a word of the name, label or a tag. */
export function searchSoundEffects(query: string): SoundEffect[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...SOUND_EFFECTS];
  return SOUND_EFFECTS.filter((s) => {
    const hay = [s.name, s.label.toLowerCase(), ...s.tags].flatMap((x) => x.split(/[\s-]+/));
    return words.every((w) => hay.some((h) => h.startsWith(w)));
  });
}

/** The file name of an effect in the library folder. */
export function soundEffectFile(s: SoundEffect): string {
  return `${s.name}.ogg`;
}
