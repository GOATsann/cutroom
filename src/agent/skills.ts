import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Skills: know-how an agent opens when a job needs it. A skill is a folder with a SKILL.md (YAML
 * frontmatter `name` and `description`, then Markdown) and optional `references/*.md`, the open
 * format Claude Code uses. Adding a skill is adding a folder.
 *
 * Skills come from SOURCES, read in order; the first skill of a name wins. Two ship with the app:
 * `resources/skills` (Cutroom's own) and `resources/video-skills` (a fixed copy of a separate
 * repository, written by scripts/sync-video-skills.mjs; the app works without it). A later source
 * (a person's folder, a template) is one more entry in the list.
 *
 * Everything is read once, into memory: open_skill answers from a map of the files that were found,
 * so no path an agent sends is ever joined to a folder. Links are never followed.
 *
 * This file imports nothing of Cutroom's own: the sync script loads it to check what it copies.
 */

/** The most characters one open_skill result may have: the limit of an api_docs page (scripts/gen-api-docs.mjs says why). */
export const MAX_PAGE_CHARS = 40_000;
export const MAX_DESCRIPTION_CHARS = 1024;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME = 64;
/** Control and invisible formatting characters: they can hide text from a reader, or steer a terminal. */
const HIDDEN = /[\p{Cc}\p{Cf}]/u;
const printable = (s: string) => s.replace(new RegExp(HIDDEN, 'gu'), '?');
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

export interface Skill {
  name: string;
  description: string;
  /** The source it came from ("cutroom", "video-skills"). */
  source: string;
  /** SKILL.md after its frontmatter. */
  body: string;
  /** Its other files by the name open_skill takes ("references/sizes.md"). */
  files: ReadonlyMap<string, string>;
}

export interface SkillSource {
  id: string;
  /** The folder that holds one folder per skill. It may be absent. */
  dir: string;
}

export interface LoadedSkills {
  skills: Skill[];
  /** Folders that were refused, each with the reason. */
  problems: string[];
}

/** One frontmatter value: plain, quoted, or folded (">" with indented lines under it). */
function scalar(raw: string, lines: string[], at: { i: number }, key: string): string {
  const fail = (why: string): never => {
    throw new Error(`frontmatter "${key}": ${why}`);
  };
  if (raw === '>' || raw === '>-') {
    const parts: string[] = [];
    while (at.i < lines.length && /^(\s.*)?$/.test(lines[at.i])) parts.push(lines[at.i++].trim());
    return parts.filter(Boolean).join(' ');
  }
  if (raw.startsWith('"')) {
    try {
      const v: unknown = JSON.parse(raw);
      if (typeof v === 'string') return v;
    } catch {
      // The same message as below.
    }
    return fail('a double-quoted value must close on the same line, with \\" for a quote inside it');
  }
  if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) fail("a single-quoted value must close on the same line, with '' for a quote inside it");
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw === '') fail('it has no value');
  if (/^[[\]{}&*!|>%@`#,?-]/.test(raw)) fail(`a value that starts with "${raw[0]}" is not read (only plain, quoted and folded text). Put it in quotes`);
  if (at.i < lines.length && /^\s+\S/.test(lines[at.i])) fail('its value goes on over several lines. Write it on one line, or as a folded value (">-" and indented lines)');
  if (/:\s|:$|\s#/.test(raw)) fail('a plain value cannot hold ": " or " #". Put it in quotes, or write it as a folded value (">-" and indented lines)');
  return raw;
}

/** The name, the description and the body of a SKILL.md, or an Error that says what to fix. */
export function parseSkillFile(text: string): { name: string; description: string; body: string } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trimEnd() !== '---') throw new Error('SKILL.md must start with frontmatter: a line "---", then name and description, then "---"');
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end < 0) throw new Error('the frontmatter is not closed: add a line "---" after name and description');
  const head = lines.slice(1, end);
  const found = new Map<string, string>();
  const at = { i: 0 };
  while (at.i < head.length) {
    const line = head[at.i++];
    if (line.trim() === '' || line.startsWith('#')) continue;
    const m = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (!m) throw new Error(`frontmatter line ${at.i + 1} is not "key: value": ${JSON.stringify(line.slice(0, 80))}`);
    const key = m[1];
    if (key !== 'name' && key !== 'description') throw new Error(`frontmatter key "${key}" is not read: a skill has name and description only`);
    if (found.has(key)) throw new Error(`frontmatter "${key}" is there twice`);
    found.set(key, scalar((m[2] ?? '').trim(), head, at, key).replace(/\s+/g, ' ').trim());
  }
  const name = found.get('name');
  const description = found.get('description');
  if (!name) throw new Error('the frontmatter has no name');
  if (name.length > MAX_NAME || !NAME.test(name)) throw new Error(`the name ${JSON.stringify(name.slice(0, 80))} must be lowercase letters, digits and single hyphens, at most ${MAX_NAME} characters`);
  if (!description) throw new Error('the frontmatter has no description');
  if (description.length > MAX_DESCRIPTION_CHARS) throw new Error(`the description has ${description.length} characters; the most is ${MAX_DESCRIPTION_CHARS}`);
  if (HIDDEN.test(description)) throw new Error('the description has control or invisible characters. Take them out');
  const body = lines.slice(end + 1).join('\n').trim();
  if (!body) throw new Error('SKILL.md has nothing after its frontmatter');
  return { name, description, body: `${body}\n` };
}

/** A real file's text; a link, a folder or a missing file is refused. */
function readReal(path: string, label: string): string {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw new Error(`${label} is missing`);
  if (!info.isFile()) throw new Error(`${label} is not a plain file (links are not followed)`);
  // A character is at most 4 bytes: a file past this is over the page limit whatever is in it, so it is not read.
  if (info.size > MAX_PAGE_CHARS * 4) throw new Error(`${label} is too big (${info.size} bytes); a page has at most ${MAX_PAGE_CHARS} characters`);
  return readFileSync(path, 'utf8');
}

function loadSkill(source: SkillSource, folder: string): Skill {
  const dir = join(source.dir, folder);
  const { name, description, body } = parseSkillFile(readReal(join(dir, 'SKILL.md'), 'SKILL.md'));
  if (name !== folder) throw new Error(`its name is "${name}", but the folder is "${folder}": they must be the same`);
  const files = new Map<string, string>();
  const refs = join(dir, 'references');
  const refsInfo = lstatSync(refs, { throwIfNoEntry: false });
  if (refsInfo && !refsInfo.isDirectory()) throw new Error('references is not a plain folder (links are not followed)');
  if (refsInfo) {
    for (const file of readdirSync(refs).sort()) {
      if (!file.endsWith('.md')) continue;
      if (!REFERENCE.test(file)) throw new Error(`references/${file}: a file name may have letters, digits, ".", "_" and "-" only`);
      files.set(`references/${file}`, readReal(join(refs, file), `references/${file}`));
    }
  }
  const skill: Skill = { name, description, source: source.id, body, files };
  for (const file of [undefined, ...files.keys()]) {
    const size = skillPage(skill, file).length;
    if (size >= MAX_PAGE_CHARS) throw new Error(`${file ?? 'SKILL.md'} gives a page of ${size} characters; the most is ${MAX_PAGE_CHARS}. Move a part into a file of its own under references/`);
  }
  return skill;
}

/** Every valid skill of the sources, in order. A folder that cannot be read as a skill is left out and named in `problems`. */
export function loadSkills(sources: readonly SkillSource[]): LoadedSkills {
  const skills: Skill[] = [];
  const problems: string[] = [];
  for (const source of sources) {
    if (!lstatSync(source.dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(source.dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || entry.isFile()) continue;
      const where = `${source.id}/${entry.name}`;
      try {
        if (!entry.isDirectory()) throw new Error('it is not a plain folder (links are not followed)');
        const skill = loadSkill(source, entry.name);
        const first = skills.find((s) => s.name === skill.name);
        if (first) throw new Error(`the source "${first.source}" already has a skill of this name, and that one is used`);
        skills.push(skill);
      } catch (e) {
        problems.push(printable(`${where}: ${e instanceof Error ? e.message : String(e)}`));
      }
    }
  }
  return { skills, problems };
}

const call = (name: string, file?: string) => `open_skill({ name: "${name}"${file ? `, file: "${file}"` : ''} })`;

/** What open_skill returns for a skill's guide (no `file`) or one of its files: the text, then where the rest is. */
export function skillPage(skill: Skill, file?: string): string {
  const text = file === undefined ? skill.body : (skill.files.get(file) ?? '');
  const others = [...skill.files.keys()].filter((f) => f !== file);
  const rest = others.length ? `${file === undefined ? 'More files of this skill' : 'Its other files'} (${call(skill.name, '...')}): ${others.join(', ')}` : '';
  const foot = file === undefined ? rest : [`This is ${file} of the skill "${skill.name}". Its guide: ${call(skill.name)}.`, rest].filter(Boolean).join(' ');
  return foot ? `${text.trimEnd()}\n\n---\n${foot}\n` : text;
}

/** One line per skill, as agents see it. */
export function skillList(skills: readonly Skill[]): string {
  if (!skills.length) return 'No skills are turned on. The person can turn them on in Settings > Agents > Skills.';
  return skills.map((s) => `- ${s.name}: ${s.description}`).join('\n');
}

const shown = (v: string) => JSON.stringify(v.slice(0, 80));

/** open_skill's answer. Only a file found when the skills were loaded can be returned; anything else gets the list of what there is. */
export function openSkill(skills: readonly Skill[], name: unknown, file: unknown): { text: string; isError?: boolean } {
  if (name === undefined || name === null || name === '') return { text: `Skills (open one with ${call('...')}):\n${skillList(skills)}` };
  const skill = typeof name === 'string' ? skills.find((s) => s.name === name) : undefined;
  if (!skill) return { text: `No skill is named ${shown(String(name))}. Skills:\n${skillList(skills)}`, isError: true };
  if (file === undefined || file === null || file === '') return { text: skillPage(skill) };
  if (typeof file !== 'string' || !skill.files.has(file)) {
    const names = [...skill.files.keys()];
    return { text: `The skill "${skill.name}" has no file ${shown(String(file))}. ${names.length ? `Its files: ${names.join(', ')}` : `It has no other files: ${call(skill.name)} is all of it`}.`, isError: true };
  }
  return { text: skillPage(skill, file) };
}

/** The skills that are not turned off (Settings > Agents > Skills). */
export function enabledSkills(skills: readonly Skill[], off: readonly string[]): Skill[] {
  return skills.filter((s) => !off.includes(s.name));
}

/**
 * The sources that ship with the app, from the place of the running code: a release's resources
 * folder, else `resources` beside one of the four folders above the code (src/agent in tests,
 * out/main or out/main/chunks in a build). Never the working folder: `cutroom mcp` is started from
 * anywhere, and a folder there must not become know-how.
 */
export function shippedSources(codeDir: string = __dirname, resourcesPath: string | undefined = process.resourcesPath): SkillSource[] {
  const bases = resourcesPath ? [resourcesPath] : [];
  let dir = resolve(codeDir);
  for (let i = 0; i < 4; i += 1) {
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
    bases.push(join(dir, 'resources'));
  }
  const base = bases.find((b) => existsSync(join(b, 'skills')));
  return base
    ? [
        { id: 'cutroom', dir: join(base, 'skills') },
        { id: 'video-skills', dir: join(base, 'video-skills') },
      ]
    : [];
}

let shipped: Skill[] | undefined;

/** The skills that ship with the app, read once. A folder that is refused is named on standard error. */
export function shippedSkills(): readonly Skill[] {
  if (!shipped) {
    const loaded = loadSkills(shippedSources());
    for (const p of loaded.problems) console.error(`Cutroom skills: ${p}`);
    shipped = loaded.skills;
  }
  return shipped;
}
