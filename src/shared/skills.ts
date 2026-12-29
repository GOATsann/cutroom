/**
 * Skills, as the page and the settings see them (the loader is agent/skills.ts). A skill's name is
 * its folder's name: lowercase letters, digits and single hyphens, as in the open SKILL.md format.
 */

export const MAX_SKILL_NAME = 64;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isSkillName(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_SKILL_NAME && SKILL_NAME.test(v);
}

/** A skill's name as people read it: "cutroom-editing" is "Cutroom editing". */
export function skillTitle(name: string): string {
  const words = name.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** One short line for a list: the description's first sentence (the rest tells agents when to use it). */
export function skillLine(description: string, max = 90): string {
  const first = /^(.*?[.!?])(\s|$)/.exec(description)?.[1] ?? description;
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
}

/** One skill in Settings > Agents > Skills. */
export interface SkillRow {
  name: string;
  title: string;
  line: string;
  on: boolean;
}

export interface SkillSettings {
  /** Skills turned off: not listed and not opened, for the chat and for outside agents. */
  off: string[];
}
export const DEFAULT_SKILLS: SkillSettings = { off: [] };

export function cleanSkillSettings(v: unknown, current: SkillSettings = DEFAULT_SKILLS): SkillSettings {
  const off = (v as { off?: unknown } | null)?.off;
  if (!Array.isArray(off)) return { off: [...current.off] };
  return { off: [...new Set(off.filter(isSkillName))].sort().slice(0, 500) };
}
