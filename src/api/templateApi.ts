/**
 * Templates and presets for agents (core/templates.ts). "Stays the same", filling slots and the notes for
 * Claude are core commands (validated, undoable, part of the script's one undo step); the templates
 * themselves and the saved presets live outside the project (the Templates folder, the app's
 * settings), so those calls go through the app's host and are refused where there is none (the
 * headless `cutroom mcp --project` server).
 */
import {
  CommandError,
  cleanNotes,
  cleanTextAnimation,
  cleanTextStyle,
  keepProblem,
  planFills,
  projectSlots,
  validateKitExport,
  type Clip,
  type CommandBody,
  type Doc,
  type KitExport,
  type MediaItem,
  type ProjectFile,
  type TextStyle,
  slotOwner,
} from '../core';
import type { ClipInfo } from './types';
import { animFromSeconds, animToSeconds, type SavedAnimation } from '../shared/settings';

function fail(message: string): never {
  throw new CommandError(message);
}

export const PRESET_KINDS = ['captionStyle', 'textAnimation', 'exportSettings'] as const;
export type PresetKind = (typeof PRESET_KINDS)[number];

export interface SavedPresets {
  captionStyle: { name: string; style: TextStyle }[];
  textAnimation: { name: string; animation: SavedAnimation }[];
  exportSettings: { name: string; options: KitExport }[];
}

/** What the Cutroom app does for these calls (the Templates folder, saved presets). */
export interface TemplateHost {
  list(): Promise<{ id: string; name: string; updated: number }[]>;
  /** Make a template from this project as the script had it (its media is copied; example footage as small copies). */
  make(file: ProjectFile, name?: string): Promise<{ id: string; name: string; slots: number; rendering: number }>;
  /** A new project file from a template, in the save folder (not opened). */
  newProject(id: string): Promise<{ path: string; name: string }>;
  presets(): Promise<SavedPresets>;
  /** Saves a preset under `name` (replacing one with that name). */
  savePreset(kind: PresetKind, name: string, value: TextStyle | SavedAnimation | KitExport): Promise<void>;
}

export interface TemplateContext {
  doc(): Doc;
  file(): ProjectFile;
  clipById(ref: unknown): Clip;
  /** Clips of a ref: a clip, a list, or a track code (every clip on it). */
  clipsOf(ref: unknown): Clip[];
  run(body: CommandBody): void;
  clipOut(id: string): ClipInfo;
  mediaById(ref: unknown): MediaItem;
  t(value: unknown, what: string): number;
  newId(): string;
  /**
   * Work that makes files outside the project (a template, a new project, a saved preset): it runs only
   * after the script's changes are committed, so a script that fails or is run again leaves nothing
   * behind. `run` returns the line the agent reads in the script's logs.
   */
  defer(run: () => Promise<string>): void;
  host: TemplateHost | null;
}

type Handler = (...args: unknown[]) => unknown;

const thrower = (m: string): never => fail(m);

function presetName(raw: unknown): string {
  const n = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!n || n.length > 40) fail('A preset needs a name of 1 to 40 characters.');
  return n;
}

function kindOf(raw: unknown): PresetKind {
  if (typeof raw !== 'string' || !(PRESET_KINDS as readonly string[]).includes(raw)) fail(`The preset kind must be one of: ${PRESET_KINDS.join(', ')}.`);
  return raw as PresetKind;
}

const LATER = 'It happens when this script ends without an error; the script\'s logs say how it went.';

export function templateHandlers(c: TemplateContext): Map<string, Handler> {
  const h = new Map<string, Handler>();
  const host = (): TemplateHost => c.host ?? fail('Templates and presets need the Cutroom app open (they live outside the project).');

  h.set('listTemplates', async () => (await host().list()).map((t) => ({ id: t.id, name: t.name, updated: t.updated })));
  h.set('makeTemplate', (o) => {
    if (o !== undefined && o !== null && (typeof o !== 'object' || Array.isArray(o))) fail('makeTemplate takes { name? }.');
    const raw = (o ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(raw)) if (k !== 'name') fail(`makeTemplate has an unknown option "${k.slice(0, 40)}". Allowed: name.`);
    if (raw.name !== undefined && typeof raw.name !== 'string') fail('name must be text.');
    const t = host();
    // The project as the script has it now (what stays the same, and its notes), saved once the script has committed.
    const file = c.file();
    const name = (raw.name as string | undefined) ?? file.doc.settings.name;
    c.defer(async () => {
      const made = await t.make(file, name);
      const left = [`${made.slots} slot${made.slots === 1 ? '' : 's'} for the person's own clips`, made.rendering ? `left out ${made.rendering} animation${made.rendering === 1 ? '' : 's'} still rendering` : ''].filter(Boolean);
      return `Saved the template "${made.name}" (id "${made.id}")${left.length ? `; ${left.join('; ')}` : ''}.`;
    });
    return { name, note: `The template is saved after the script. ${LATER}` };
  });
  h.set('newFromTemplate', async (ref) => {
    if (typeof ref !== 'string' || !ref) fail('newFromTemplate takes a template id or name (listTemplates).');
    const t = host();
    const list = await t.list();
    const tpl = list.find((x) => x.id === ref) ?? list.find((x) => x.name.toLowerCase() === ref.toLowerCase()) ?? fail(`No template "${ref.slice(0, 60)}". These are there: ${list.map((x) => x.name).join(', ') || 'none'}.`);
    c.defer(async () => {
      const made = await t.newProject(tpl.id);
      return `Made the project "${made.name}" from the template "${tpl.name}" in the save folder. The person opens it from Home or Open project.`;
    });
    return { template: tpl.name, note: `The new project is made after the script. ${LATER}` };
  });
  h.set('setKeepInTemplate', (ref, keep) => {
    if (keep !== undefined && typeof keep !== 'boolean') fail('keep must be true or false.');
    const clips = c.clipsOf(ref);
    if (!clips.length) fail('No clips to keep.');
    const on = keep !== false;
    if (on) for (const cl of clips) {
      const problem = keepProblem(c.doc(), cl);
      if (problem) fail(problem);
    }
    const ids = clips.filter((cl) => Boolean(cl.keep) !== on).map((cl) => cl.id);
    if (ids.length) c.run({ type: 'setKeep', clipIds: ids, keep: on });
    return clips.map((cl) => c.clipOut(cl.id));
  });
  h.set('fillSlots', (rawSlots, rawMedia, rawOptions) => {
    const doc = c.doc();
    const slots = projectSlots(doc);
    if (!slots.length) fail('This project has no template slots (read_project lists them under "slots" in a project made from a template with slots). Use addClip or replaceMedia.');
    const refs = Array.isArray(rawSlots) ? rawSlots : [rawSlots];
    const text = refs.find((r) => typeof r === 'string' && /^\d{1,4}$/.test(r));
    if (text !== undefined) fail(`A slot's number is a number, not text: fillSlots(${String(text)}, file).`);
    if (!refs.length) fail('Say which slot: its number in read_project\'s "slots", or a clip of it.');
    const ids = refs.flatMap((r) => {
      if (typeof r !== 'number') return [slotOwner(doc, c.clipById(r).id)];
      return (slots.find((s) => s.n === r) ?? fail(`There is no slot ${r}. This project has slots 1 to ${slots.length}.`)).clipIds;
    });
    const clipIds = [...new Set(ids)];
    const media = (Array.isArray(rawMedia) ? rawMedia : [rawMedia]).map((m) => c.mediaById(m).id);
    if (!media.length) fail('Give the file (or files) for the slot.');
    if (rawOptions !== undefined && rawOptions !== null && (typeof rawOptions !== 'object' || Array.isArray(rawOptions))) fail('fillSlots options are { in?, out? }.');
    const o = (rawOptions ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== 'in' && k !== 'out') fail(`fillSlots has an unknown option "${k.slice(0, 40)}". Allowed: in, out.`);
    if ((o.in !== undefined || o.out !== undefined) && media.length > 1) fail('in and out pick a part of one file: give one file.');
    if (media.length > clipIds.length) fail(`${media.length} files for ${clipIds.length === 1 ? 'one clip' : `${clipIds.length} clips`}: give at most one file for each.`);
    const part = { ...(o.in !== undefined ? { in: c.t(o.in, 'in') } : {}), ...(o.out !== undefined ? { out: c.t(o.out, 'out') } : {}) };
    // Which slots these are, in timeline order (a clip that is given counts as its own).
    const wanted = refs.length > 1 ? [...new Map(refs.flatMap((r) => (typeof r === 'number' ? slots.filter((s) => s.n === r) : slots.filter((s) => s.clipIds.includes(c.clipById(r).id)))).map((s) => [s.n, s])).values()].sort((x, y) => x.n - y.n) : [];
    const whole = wanted.length > 1 && wanted.reduce((n, s) => n + s.clipIds.length, 0) === clipIds.length;
    if (media.length === 1 && wanted.filter((s) => s.fit === 'talk').length > 1) fail('One file in several talk slots would say the same things again. Fill each talk slot on its own with its part of the file: fillSlots(slot, file, { in, out }).');
    if (whole && media.length === wanted.length) {
      // As many files as slots: one each, in timeline order (a slot of fast cuts spreads its file over them).
      c.run({ type: 'fillSlots', fills: wanted.flatMap((s, i) => planFills(doc, s.clipIds, [media[i]], () => c.newId())) });
    } else {
      if (whole && media.length > 1 && media.length !== clipIds.length) fail(`${media.length} files for ${wanted.length} slots (${clipIds.length} clips): give one file for each slot, or fill the slots one by one.`);
      c.run({ type: 'fillSlots', fills: planFills(doc, clipIds, media, () => c.newId(), part) });
    }
    return clipIds.map((id) => c.clipOut(id));
  });
  h.set('getTemplateNotes', () => c.doc().kit?.notes ?? '');
  h.set('setTemplateNotes', (notes) => {
    if (notes !== null && typeof notes !== 'string') fail('The notes are text (or null to remove them).');
    const clean = notes === null ? '' : cleanNotes(notes);
    if ((c.doc().kit?.notes ?? '') !== clean) c.run({ type: 'setKit', notes: clean || null });
    return clean;
  });

  h.set('listPresets', async () => {
    const p = await host().presets();
    return { captionStyle: p.captionStyle.map((x) => x.name), textAnimation: p.textAnimation.map((x) => x.name), exportSettings: p.exportSettings.map((x) => x.name) };
  });
  h.set('savePreset', async (rawKind, rawName, from, rawOptions) => {
    const kind = kindOf(rawKind);
    const name = presetName(rawName);
    if (rawOptions !== undefined && rawOptions !== null && (typeof rawOptions !== 'object' || Array.isArray(rawOptions) || Object.keys(rawOptions).some((k) => k !== 'replace'))) fail('savePreset options are { replace?: true }.');
    const replace = (rawOptions as { replace?: unknown } | undefined)?.replace === true;
    let value: TextStyle | SavedAnimation | KitExport;
    if (kind === 'exportSettings') {
      value = from === undefined || from === null ? (c.doc().kit?.exportSettings ?? fail('This project has no export settings yet. Pass them: { ratio, resolution, quality, captions, fps?, dynamicRange?, loudness?, encoder? }.')) : validateKitExport(from);
    } else {
      const clip = c.clipById(from);
      if (clip.mediaId) fail('Pick a caption or text clip.');
      if (kind === 'captionStyle') value = cleanTextStyle(clip.style ?? fail('That clip has the default style. Give it a style first.'), thrower);
      else value = animToSeconds(cleanTextAnimation(clip.textAnim ?? fail('That clip has no animation. Give it one first (setTextAnimation).'), thrower) ?? fail('That clip has no animation.'), c.doc().settings.fps);
    }
    const t = host();
    const taken = (p: SavedPresets) => (kind === 'captionStyle' ? p.captionStyle : kind === 'textAnimation' ? p.textAnimation : p.exportSettings).some((x) => x.name === name);
    // Never over a preset the person saved, unless asked.
    if (!replace && taken(await t.presets())) fail(`There is already a ${kind} preset called "${name}". Pass { replace: true } to replace it, or pick another name.`);
    c.defer(async () => {
      if (!replace && taken(await t.presets())) throw new CommandError(`A ${kind} preset called "${name}" was saved meanwhile, so it was not replaced.`);
      await t.savePreset(kind, name, value);
      return `Saved the ${kind} preset "${name}".`;
    });
    return { name, note: `The preset is saved after the script. ${LATER}` };
  });
  h.set('applyPreset', async (rawKind, rawName, to) => {
    const kind = kindOf(rawKind);
    const name = presetName(rawName);
    const p = await host().presets();
    if (kind === 'exportSettings') {
      const found = p.exportSettings.find((x) => x.name === name) ?? fail(`No export preset "${name}". Saved: ${p.exportSettings.map((x) => x.name).join(', ') || 'none'}.`);
      c.run({ type: 'setKit', exportSettings: found.options });
      return { exportSettings: found.options };
    }
    const clips = c.clipsOf(to).filter((cl) => !cl.mediaId);
    if (!clips.length) fail('Pick caption or text clips (a clip, a list, or a track code such as C1).');
    if (kind === 'captionStyle') {
      const found = p.captionStyle.find((x) => x.name === name) ?? fail(`No saved style "${name}". Saved: ${p.captionStyle.map((x) => x.name).join(', ') || 'none'}.`);
      for (const cl of clips) if (!cl.shape) c.run({ type: 'setTextStyle', clipId: cl.id, style: found.style });
    } else {
      const found = p.textAnimation.find((x) => x.name === name) ?? fail(`No saved text animation "${name}". Saved: ${p.textAnimation.map((x) => x.name).join(', ') || 'none'}.`);
      const animation = animFromSeconds(found.animation, c.doc().settings.fps);
      for (const cl of clips) c.run({ type: 'setTextAnimation', clipId: cl.id, animation });
    }
    return clips.map((cl) => c.clipOut(cl.id));
  });
  return h;
}
