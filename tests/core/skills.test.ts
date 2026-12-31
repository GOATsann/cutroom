/**
 * Skills: know-how an agent opens with open_skill. The loader (bad frontmatter, duplicates, a missing
 * folder, links), what open_skill may return (only files found when the skills were loaded), the page
 * limit, the list agents see, the off switch, plan mode, the chat's prompt, and the script that copies
 * the generic video skills in.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MAX_DESCRIPTION_CHARS, MAX_PAGE_CHARS, enabledSkills, loadSkills, parseSkillFile, shippedSkills, shippedSources, skillList, skillPage, type Skill } from '../../src/agent/skills';
import { OPEN_SKILL, TOOLS, toolDescription, type ToolEnv } from '../../src/agent/tools';
import { CHAT_SYSTEM_PROMPT, ChatManager, chatSystemPrompt } from '../../src/agent/chat';
import { PLAN_TOOLS, accessOptions, CUTROOM_PREFIX } from '../../src/agent/chatAccess';
import { createMockSdk, type MockCall } from '../../src/agent/chatMock';
import { EDITING_GUIDE_PROMPT } from '../../src/agent/editingGuide';
import { ANIMATION_GUIDE } from '../../src/agent/animationGuide';
import { MCP_INSTRUCTIONS } from '../../src/agent/mcpServer';
import { startMcpHttpServer } from '../../src/agent/mcpHttp';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { API_PAGES } from '../../src/api/apiDocs.generated';
import { CommandError } from '../../src/core';
import { DEFAULT_SETTINGS, applySettingsChange, cleanSettings } from '../../src/shared/settings';
import { cleanSkillSettings, isSkillName, skillLine, skillTitle } from '../../src/shared/skills';
import type { ChatEvent } from '../../src/shared/chat';
import { skillLabel } from '../../src/renderer/src/chatView';
import { newProjectEditor } from './helpers';

const root = resolve(__dirname, '..', '..');
let dir: string;
let n = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-skills-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const md = (name: string, description = `What ${name} is for. Use it when it fits.`, body = `# ${name}\n\nThe guide of ${name}.\n`) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;

/** A source folder with these files ("covers/SKILL.md": text). */
function source(files: Record<string, string>): string {
  const at = join(dir, `source-${++n}`);
  mkdirSync(at, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, rel)), { recursive: true });
    writeFileSync(join(at, rel), text);
  }
  return at;
}

const env = (skills?: readonly Skill[]): ToolEnv => ({ ...(skills ? { skills: () => skills } : {}) }) as ToolEnv;
const tool = TOOLS.find((t) => t.name === OPEN_SKILL)!;
const open = async (args: Record<string, unknown>, skills?: readonly Skill[]) => {
  const r = await tool.run(args, env(skills));
  return { text: (r.content[0] as { text: string }).text, isError: r.isError === true };
};

describe('SKILL.md frontmatter', () => {
  it('reads plain, quoted and folded values', () => {
    expect(parseSkillFile(md('covers'))).toEqual({ name: 'covers', description: 'What covers is for. Use it when it fits.', body: '# covers\n\nThe guide of covers.\n' });
    expect(parseSkillFile('---\nname: "covers"\ndescription: "Say \\"hi\\": then go"\n---\nBody').description).toBe('Say "hi": then go');
    expect(parseSkillFile("---\nname: 'covers'\ndescription: 'It''s short: yes'\n---\nBody").description).toBe("It's short: yes");
    const folded = parseSkillFile('---\n# a comment\nname: covers\n\ndescription: >-\n  Make a cover: one subject,\n  one idea.\n\n  Use it for thumbnails.\n---\n\nBody\n');
    expect(folded.description).toBe('Make a cover: one subject, one idea. Use it for thumbnails.');
    expect(parseSkillFile('---\ndescription: >\n  Folded first.\nname: covers\n---\nBody').name).toBe('covers');
    // Windows line ends and a byte order mark are fine.
    expect(parseSkillFile('\uFEFF---\r\nname: covers\r\ndescription: Short.\r\n---\r\nBody\r\n')).toMatchObject({ name: 'covers', description: 'Short.' });
  });

  it('refuses the rest, and says what to fix', () => {
    const bad = (text: string) => {
      try {
        parseSkillFile(text);
      } catch (e) {
        return (e as Error).message;
      }
      return 'accepted';
    };
    expect(bad('# Covers\n')).toMatch(/must start with frontmatter/);
    expect(bad('---\nname: covers\ndescription: x\n')).toMatch(/not closed/);
    expect(bad('---\ndescription: x\n---\nBody')).toMatch(/no name/);
    expect(bad('---\nname: covers\n---\nBody')).toMatch(/no description/);
    expect(bad('---\nname: covers\ndescription:\n---\nBody')).toMatch(/has no value/);
    expect(bad('---\nname: covers\nname: covers\ndescription: x\n---\nBody')).toMatch(/"name" is there twice/);
    expect(bad('---\nname: covers\ndescription: x\nallowed-tools: Bash\n---\nBody')).toMatch(/key "allowed-tools" is not read/);
    expect(bad('---\nname: covers\ndescription: [a, b]\n---\nBody')).toMatch(/starts with "\["/);
    expect(bad('---\nname: covers\ndescription: |\n  literal\n---\nBody')).toMatch(/starts with "\|"/);
    expect(bad('---\nname: covers\ndescription: Make a cover: fast\n---\nBody')).toMatch(/cannot hold ": "/);
    expect(bad('---\nname: covers\ndescription: Make a cover # fast\n---\nBody')).toMatch(/cannot hold/);
    expect(bad('---\nname: covers\ndescription: one\n  two\n---\nBody')).toMatch(/over several lines/);
    expect(bad('---\nname: covers\ndescription: "open\n---\nBody')).toMatch(/must close on the same line/);
    expect(bad("---\nname: covers\ndescription: 'it's'\n---\nBody")).toMatch(/must close on the same line/);
    expect(bad('---\nname: covers\n  - item\n---\nBody')).toMatch(/over several lines/);
    expect(bad('---\nname covers\ndescription: x\n---\nBody')).toMatch(/line 2 is not "key: value"/);
    for (const name of ['Covers', 'my_skill', '-covers', 'covers-', 'a--b', '../covers', 'a'.repeat(65)]) expect(bad(`---\nname: "${name}"\ndescription: x\n---\nBody`), name).toMatch(/must be lowercase letters, digits and single hyphens/);
    expect(bad(`---\nname: covers\ndescription: ${'x'.repeat(MAX_DESCRIPTION_CHARS + 1)}\n---\nBody`)).toMatch(/the most is 1024/);
    expect(bad('---\nname: covers\ndescription: x\n---\n\n')).toMatch(/nothing after its frontmatter/);
    for (const c of ['\u001b[2J', '\u0000', '\u202e', '\u200b']) expect(bad(`---\nname: covers\ndescription: Make a cover${c}now\n---\nBody`), JSON.stringify(c)).toMatch(/control or invisible characters/);
  });

  it('the page and the settings agree with the loader on what a name is', () => {
    for (const name of ['covers', 'cutroom-editing', 'a1-b2']) {
      expect(isSkillName(name)).toBe(true);
      expect(parseSkillFile(md(name)).name).toBe(name);
    }
    for (const name of ['Covers', 'a--b', '', '..', 'a'.repeat(65), 7, null]) expect(isSkillName(name)).toBe(false);
  });
});

describe('loading skills', () => {
  it('reads each folder with a SKILL.md and its references; other files are not served', () => {
    const at = source({
      'covers/SKILL.md': md('covers'),
      'covers/references/sizes.md': '# Sizes\n',
      'covers/references/notes.txt': 'not served',
      'covers/scripts/run.sh': 'not served',
      'cutting/SKILL.md': md('cutting'),
      'SOURCE.json': '{}',
      'LICENSE': 'text',
      '.git/SKILL.md': md('git'),
    });
    const { skills, problems } = loadSkills([{ id: 'test', dir: at }]);
    expect(problems).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(['covers', 'cutting']);
    expect(skills[0]).toMatchObject({ source: 'test', description: 'What covers is for. Use it when it fits.' });
    expect([...skills[0].files.keys()]).toEqual(['references/sizes.md']);
    expect([...skills[1].files.keys()]).toEqual([]);
  });

  it('a source folder that is not there gives no skills and no problem', () => {
    expect(loadSkills([{ id: 'video-skills', dir: join(dir, 'not-there') }])).toEqual({ skills: [], problems: [] });
    expect(loadSkills([])).toEqual({ skills: [], problems: [] });
  });

  it('leaves out a folder that is not a valid skill, names why, and keeps the others', () => {
    const at = source({
      'covers/SKILL.md': md('covers'),
      'broken/SKILL.md': '# No frontmatter\n',
      'renamed/SKILL.md': md('other-name'),
      'empty/readme.md': 'no SKILL.md here',
      'spaces/SKILL.md': md('spaces'),
      'spaces/references/my file.md': 'x',
    });
    const { skills, problems } = loadSkills([{ id: 'test', dir: at }]);
    expect(skills.map((s) => s.name)).toEqual(['covers']);
    expect(problems).toEqual([
      expect.stringMatching(/^test\/broken: SKILL\.md must start with frontmatter/),
      expect.stringMatching(/^test\/empty: SKILL\.md is missing/),
      expect.stringMatching(/^test\/renamed: its name is "other-name", but the folder is "renamed"/),
      expect.stringMatching(/^test\/spaces: references\/my file\.md: a file name may have/),
    ]);
  });

  it('does not read a file far over the limit, and keeps control characters of a folder name out of the message', () => {
    const at = join(dir, 'odd');
    mkdirSync(join(at, 'huge'), { recursive: true });
    writeFileSync(join(at, 'huge', 'SKILL.md'), md('huge', 'Too big.', 'x'.repeat(MAX_PAGE_CHARS * 5)));
    if (process.platform !== 'win32') mkdirSync(join(at, 'red\u001b[31m'));
    const { skills, problems } = loadSkills([{ id: 'odd', dir: at }]);
    expect(skills).toEqual([]);
    expect(problems[0]).toMatch(/^odd\/huge: SKILL\.md is too big \(\d+ bytes\)/);
    if (process.platform !== 'win32') expect(problems[1]).toMatch(/^odd\/red\?\[31m: /);
  });

  it('the first source wins a name; the second one is named as a problem', () => {
    const own = source({ 'covers/SKILL.md': md('covers', 'The first one.') });
    const other = source({ 'covers/SKILL.md': md('covers', 'The second one.'), 'cutting/SKILL.md': md('cutting') });
    const { skills, problems } = loadSkills([
      { id: 'cutroom', dir: own },
      { id: 'video-skills', dir: other },
    ]);
    expect(skills.map((s) => [s.name, s.source, s.description])).toEqual([
      ['covers', 'cutroom', 'The first one.'],
      ['cutting', 'video-skills', 'What cutting is for. Use it when it fits.'],
    ]);
    expect(problems).toEqual(['video-skills/covers: the source "cutroom" already has a skill of this name, and that one is used']);
  });

  it.skipIf(process.platform === 'win32')('never follows a link: a linked folder, SKILL.md, references folder or reference file is refused', () => {
    const secret = join(dir, 'secret.md');
    writeFileSync(secret, md('linked', 'A file outside every skill.'));
    const outside = source({ 'real/SKILL.md': md('real'), 'real/references/a.md': 'outside' });
    const at = source({ 'ok/SKILL.md': md('ok') });
    symlinkSync(join(outside, 'real'), join(at, 'real'));
    mkdirSync(join(at, 'linked'));
    symlinkSync(secret, join(at, 'linked', 'SKILL.md'));
    mkdirSync(join(at, 'refs'));
    writeFileSync(join(at, 'refs', 'SKILL.md'), md('refs'));
    symlinkSync(join(outside, 'real', 'references'), join(at, 'refs', 'references'));
    mkdirSync(join(at, 'file', 'references'), { recursive: true });
    writeFileSync(join(at, 'file', 'SKILL.md'), md('file'));
    symlinkSync(secret, join(at, 'file', 'references', 'a.md'));
    const { skills, problems } = loadSkills([{ id: 'test', dir: at }]);
    expect(skills.map((s) => s.name)).toEqual(['ok']);
    expect(problems).toEqual([
      'test/file: references/a.md is not a plain file (links are not followed)',
      'test/linked: SKILL.md is not a plain file (links are not followed)',
      'test/real: it is not a plain folder (links are not followed)',
      'test/refs: references is not a plain folder (links are not followed)',
    ]);
  });

  it('refuses a file whose page would pass the limit of one tool result', () => {
    const at = source({
      'long/SKILL.md': md('long', 'Too long.', 'x'.repeat(MAX_PAGE_CHARS)),
      'ref/SKILL.md': md('ref'),
      'ref/references/big.md': 'y'.repeat(MAX_PAGE_CHARS),
      'fits/SKILL.md': md('fits', 'Just under.', 'z'.repeat(MAX_PAGE_CHARS - 2)),
    });
    const { skills, problems } = loadSkills([{ id: 'test', dir: at }]);
    expect(skills.map((s) => s.name)).toEqual(['fits']);
    expect(skillPage(skills[0]).length).toBeLessThan(MAX_PAGE_CHARS);
    expect(problems).toEqual([expect.stringMatching(/^test\/long: SKILL\.md gives a page of \d+ characters; the most is 40000/), expect.stringMatching(/^test\/ref: references\/big\.md gives a page of/)]);
  });
});

describe('the skills that ship with Cutroom', () => {
  it('load without a problem, the copied video skills with their source, license and credits', () => {
    const sources = shippedSources();
    expect(sources).toEqual([
      { id: 'cutroom', dir: join(root, 'resources', 'skills') },
      { id: 'video-skills', dir: join(root, 'resources', 'video-skills') },
    ]);
    const { skills, problems } = loadSkills(sources);
    expect(problems).toEqual([]);
    expect(skills.filter((s) => s.source === 'cutroom').map((s) => s.name)).toEqual(['animations', 'cutroom-editing', 'feedback']);
    expect(shippedSkills().map((s) => s.name)).toEqual(skills.map((s) => s.name));
    // A copy of the video skills always comes with where it is from and its license.
    const copied = join(root, 'resources', 'video-skills');
    expect(JSON.parse(readFileSync(join(copied, 'SOURCE.json'), 'utf8'))).toMatchObject({ repo: 'https://github.com/GOATsann/video-skills', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    for (const notice of ['LICENSE', 'CREDITS.md']) expect(existsSync(join(copied, notice)), notice).toBe(true);
    expect(skills.filter((s) => s.source === 'video-skills').map((s) => s.name)).toEqual(expect.arrayContaining(['edit-video', 'find-moments', 'cutting', 'covers', 'music-edit']));
  });

  it('every file is a page that fits one tool result (the limit of an api_docs page)', async () => {
    // @ts-expect-error plain .mjs script without types
    const gen = await import('../../scripts/gen-api-docs.mjs');
    expect(MAX_PAGE_CHARS).toBe(gen.MAX_PAGE_CHARS);
    let pages = 0;
    for (const skill of shippedSkills()) {
      for (const file of [undefined, ...skill.files.keys()]) {
        const r = await open({ name: skill.name, ...(file ? { file } : {}) });
        expect(r.isError, `${skill.name} ${file ?? ''}`).toBe(false);
        expect(r.text.length, `${skill.name} ${file ?? ''}`).toBeGreaterThan(200);
        expect(r.text.length, `${skill.name} ${file ?? ''}`).toBeLessThan(MAX_PAGE_CHARS);
        pages += 1;
      }
      expect(skill.description.length, skill.name).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    // The list, in the tool's description, stays small next to a page.
    expect(toolDescription(tool, shippedSkills()).length).toBeLessThan(MAX_PAGE_CHARS / 2);
  });

  it('are found from the code in a build and in a packaged app, never from the working folder', () => {
    const checkout = join(dir, 'checkout');
    mkdirSync(join(checkout, 'resources', 'skills'), { recursive: true });
    const wanted = [
      { id: 'cutroom', dir: join(checkout, 'resources', 'skills') },
      { id: 'video-skills', dir: join(checkout, 'resources', 'video-skills') },
    ];
    for (const code of [join(checkout, 'out', 'main'), join(checkout, 'out', 'main', 'chunks'), join(checkout, 'src', 'agent')]) expect(shippedSources(code, undefined), code).toEqual(wanted);
    // A packaged app: its resources folder comes first (electron-builder puts the skills there).
    const resources = join(dir, 'Resources');
    mkdirSync(join(resources, 'skills'), { recursive: true });
    expect(shippedSources(join(checkout, 'out', 'main'), resources)[0]).toEqual({ id: 'cutroom', dir: join(resources, 'skills') });
    const builder = readFileSync(join(root, 'electron-builder.config.cjs'), 'utf8');
    expect(builder).toContain("{ from: 'resources/skills', to: 'skills' }");
    expect(builder).toContain("{ from: 'resources/video-skills', to: 'video-skills' }");
    // Development: Electron's own resources folder has no skills, so the checkout's are used.
    expect(shippedSources(join(checkout, 'out', 'main'), join(dir, 'electron-dist'))).toEqual(wanted);
    // Code somewhere with no skills near it finds none, whatever the working folder holds.
    const elsewhere = join(dir, 'elsewhere', 'a', 'b', 'c', 'd', 'e');
    mkdirSync(elsewhere, { recursive: true });
    const cwd = process.cwd();
    process.chdir(checkout);
    try {
      expect(shippedSources(elsewhere, undefined)).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });

  it('the packaged app is checked for every skill file', () => {
    const hooks = createRequire(__filename)(join(root, 'scripts', 'after-pack.cjs')) as { skillFiles(projectDir: string): string[] };
    const need = hooks.skillFiles(root);
    for (const skill of shippedSkills().filter((s) => s.source === 'cutroom')) {
      expect(need).toContain(`skills/${skill.name}/SKILL.md`);
      for (const file of skill.files.keys()) expect(need).toContain(`skills/${skill.name}/${file}`);
    }
    // With a copy of the video skills: its files, its SOURCE.json and its LICENSE, also when one is missing in the project.
    const project = join(dir, 'project');
    mkdirSync(join(project, 'resources', 'skills', 'own'), { recursive: true });
    writeFileSync(join(project, 'resources', 'skills', 'own', 'SKILL.md'), md('own'));
    expect(hooks.skillFiles(project)).toEqual(['skills/own/SKILL.md']);
    mkdirSync(join(project, 'resources', 'video-skills', 'covers'), { recursive: true });
    writeFileSync(join(project, 'resources', 'video-skills', 'covers', 'SKILL.md'), md('covers'));
    expect(hooks.skillFiles(project).sort()).toEqual(['skills/own/SKILL.md', 'video-skills/LICENSE', 'video-skills/SOURCE.json', 'video-skills/covers/SKILL.md']);
  });
});

describe('the moved guides', () => {
  it('the editing guide is the skill cutroom-editing, whole; api_docs no longer has a page "editing"', async () => {
    const guide = (await open({ name: 'cutroom-editing' })).text;
    for (const topic of ['# Part 1: Universal craft', '# Part 2: Style defaults', '## Text, captions, titles and stickers', '## Cuts', '## Audio', '## Picture', '## Process', '3 words a second', 'J and L cuts', 'flashFrame', 'nearBeat', 'midWord', 'audioPop', 'repeatShot', 'shortText', 'clearSpot', 'freeArea', '"pending"', '"subjects"', '"safeZones"', '"pacing"', 'render_preview', 'cutroom.generateCaptions', 'cutroom.setFrame', 'Short vertical', 'Wide and longer', 'Talking head', 'Tutorial or demo', 'Montage to music', 'Story or interview', 'template notes'])
      expect(guide, topic).toContain(topic);
    expect(guide.length).toBeLessThan(9500);
    const docs = TOOLS.find((t) => t.name === 'api_docs')!;
    const pages = (docs.shape.page as unknown as { unwrap(): { options: string[] } }).unwrap().options;
    expect(pages).not.toContain('editing');
    // A caller that still asks for it gets the main page, as for any unknown page.
    expect(((await docs.run({ page: 'editing' }, {} as ToolEnv)).content[0] as { text: string }).text).toBe(API_PAGES.api);
    // Nothing points there any more: the prompts, every tool's description and schema, the reference, the skills.
    const texts = [CHAT_SYSTEM_PROMPT, EDITING_GUIDE_PROMPT, MCP_INSTRUCTIONS, chatSystemPrompt('normal'), chatSystemPrompt('plan'), ...Object.values(API_PAGES), ...TOOLS.map((t) => toolDescription(t, shippedSkills())), ...TOOLS.map((t) => JSON.stringify(Object.values(t.shape).map((s) => (s as { description?: string }).description)))];
    for (const skill of shippedSkills()) texts.push(skill.body, ...skill.files.values());
    for (const t of texts) expect(t).not.toMatch(/page: "editing"|page "editing"|"editing" \(|editing guide \(api_docs/);
    expect(API_PAGES.api).toContain('open_skill lists them');
    expect(EDITING_GUIDE_PROMPT).toContain('the skill cutroom-editing has the full guide');
  });

  it('make_animation keeps what a render depends on; the craft and the example are the skill animations', async () => {
    // The tool's own description: the contract, the imports, the rules that make a render fail or come out empty, the license.
    for (const w of ['DEFAULT export', 'placeholder', 'Never bake footage', '"react"', '"remotion"', '"three"', '"@remotion/three"', '"@react-three/fiber"', '"cutroom"', 'useCurrentFrame', 'useVideoConfig', 'Never use Date', 'Math.random', 'random("seed")', 'width x height', 'transparent', 'EMPTY', 'scene.background', '"props"', '"assets"', 'cutroom.animationAssets()', 'useModel', 'useAsset', 'wait_for_animation', 'render_preview', 'Remotion License', 'open_skill({ name: "animations" })'])
      expect(ANIMATION_GUIDE, w).toContain(w);
    expect(ANIMATION_GUIDE.length).toBeLessThan(4500);
    expect(ANIMATION_GUIDE).not.toContain('export default function Animation({ labels }');
    const skill = shippedSkills().find((s) => s.name === 'animations')!;
    const guide = (await open({ name: 'animations' })).text;
    for (const w of ['middle 90%', '3.5% of the frame', 'textShadow / WebkitTextStroke', 'Plain HTML and CSS', 'system fonts', 'react-three-fiber children', '<ambientLight intensity={0.6} />', 'fitModel centres it', 'explode(parts, amount)', 'ONE mesh cannot come apart', 'toScreen(point, camera, width, height)', 'STL files have no colors', "useAsset('media/logo.png')", 'Never use Date', 'EMPTY', 'Remotion License', 'wait_for_animation', 'references/exploded-view.md'])
      expect(guide, w).toContain(w);
    expect([...skill.files.keys()]).toEqual(['references/exploded-view.md']);
    const example = (await open({ name: 'animations', file: 'references/exploded-view.md' })).text;
    for (const w of ["import { Scene3D, useModel, fitModel, modelParts, explode, toScreen } from 'cutroom';", 'export default function Animation({ labels }', "useModel('media/arduino-uno.glb')", 'explode(parts, amount, (_p, i) => 0.6 + (i % 3) * 0.2);', '"ATmega328P"', 'assets: ["media/arduino-uno.glb"]', 'pick parts by name', 'Its guide: open_skill({ name: "animations" })']) expect(example, w).toContain(w);
    // The names both promise are the ones the kit has.
    const kit = readFileSync(join(root, 'src/renderer/anim/kit.tsx'), 'utf8');
    for (const name of /return \{ ([\w, ]+) \};\s*\}\s*$/.exec(kit)![1].split(', ')) {
      expect(ANIMATION_GUIDE, name).toContain(name);
      expect(guide, name).toContain(name);
    }
  });
});

describe('open_skill', () => {
  let skills: Skill[];
  beforeAll(() => {
    const at = source({
      'covers/SKILL.md': md('covers', 'Make a cover people open. Use for thumbnails.'),
      'covers/references/sizes.md': '# Sizes\n\n1280 by 720.\n',
      'covers/references/places.md': '# Places\n',
      'cutting/SKILL.md': md('cutting'),
    });
    writeFileSync(join(at, 'covers', 'private.md'), 'A file beside SKILL.md is not part of the skill.');
    writeFileSync(join(at, 'secret.txt'), 'top secret');
    skills = loadSkills([{ id: 'test', dir: at }]).skills;
  });

  it('returns the guide and names the other files; `file` returns one of them and names the rest', async () => {
    expect(await open({ name: 'covers' }, skills)).toEqual({
      isError: false,
      text: '# covers\n\nThe guide of covers.\n\n---\nMore files of this skill (open_skill({ name: "covers", file: "..." })): references/places.md, references/sizes.md\n',
    });
    expect(await open({ name: 'covers', file: 'references/sizes.md' }, skills)).toEqual({
      isError: false,
      text: '# Sizes\n\n1280 by 720.\n\n---\nThis is references/sizes.md of the skill "covers". Its guide: open_skill({ name: "covers" }). Its other files (open_skill({ name: "covers", file: "..." })): references/places.md\n',
    });
    // A skill with no other files is its guide and nothing else.
    expect((await open({ name: 'cutting' }, skills)).text).toBe('# cutting\n\nThe guide of cutting.\n');
    expect(tool.readOnly).toBe(true);
  });

  it('lists the skills, one line each, for no name and for an unknown name', async () => {
    const list = '- covers: Make a cover people open. Use for thumbnails.\n- cutting: What cutting is for. Use it when it fits.';
    expect(skillList(skills)).toBe(list);
    expect(await open({}, skills)).toEqual({ isError: false, text: `Skills (open one with open_skill({ name: "..." })):\n${list}` });
    expect(await open({ name: 'thumbnails' }, skills)).toEqual({ isError: true, text: `No skill is named "thumbnails". Skills:\n${list}` });
    expect(toolDescription(tool, skills)).toBe(`${tool.description}\nSkills:\n${list}`);
    expect(toolDescription(TOOLS[0], skills)).toBe(TOOLS[0].description);
    expect(skillList([])).toBe('No skills are turned on. The person can turn them on in Settings > Agents > Skills.');
    expect((await open({ name: 'covers' }, [])).text).toContain('No skills are turned on');
  });

  it('the description says when to open one and whose word comes first', () => {
    expect(tool.description).toMatch(/BEFORE you start a job it covers/);
    expect(tool.description).toMatch(/the person's words come first, then the project's template notes, then the skill/);
    expect(tool.description).not.toMatch(/—|!/);
  });

  it('opens only files that belong to a skill: no path, link, absolute path or odd value gets out', async () => {
    const secret = join(dir, 'outside-secret.md');
    writeFileSync(secret, 'kept away');
    const files = [
      '../secret.txt',
      '../../secret.txt',
      'references/../private.md',
      'references/../../secret.txt',
      'references/../SKILL.md',
      './references/sizes.md',
      'references//sizes.md',
      'references/sizes.md/',
      'references\\sizes.md',
      'references/sizes.md\0',
      'references/sizes.md\0.png',
      'private.md',
      'SKILL.md',
      'sizes.md',
      'references/sizes',
      'REFERENCES/SIZES.MD',
      secret,
      `file://${secret}`,
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      '~/.ssh/id_rsa',
      '%2e%2e/secret.txt',
      '__proto__',
      'constructor',
      'toString',
      'x'.repeat(5000),
    ];
    for (const file of files) {
      const r = await open({ name: 'covers', file }, skills);
      expect(r.isError, file).toBe(true);
      expect(r.text, file).toMatch(/^The skill "covers" has no file ".*"\. Its files: references\/places\.md, references\/sizes\.md\.$/s);
      expect(r.text.length, file).toBeLessThan(400);
      expect(r.text).not.toMatch(/top secret|kept away|not part of the skill/);
    }
    for (const file of [7, true, {}, ['references/sizes.md'], { toString: () => 'references/sizes.md' }]) expect((await open({ name: 'covers', file }, skills)).isError, String(file)).toBe(true);
    expect((await open({ name: 'cutting', file: 'references/sizes.md' }, skills)).text).toBe('The skill "cutting" has no file "references/sizes.md". It has no other files: open_skill({ name: "cutting" }) is all of it.');
    for (const name of ['../covers', 'covers/', 'covers/../cutting', 'test/covers', dir, '__proto__', 'constructor', 'COVERS', ' covers', 'covers\0', 7, {}, ['covers']]) {
      const r = await open({ name }, skills);
      expect(r.isError, String(name)).toBe(true);
      expect(r.text, String(name)).toMatch(/^No skill is named /);
      expect(r.text).not.toContain('The guide of');
    }
    // A long or odd name is shown short and quoted, never as it came.
    const long = await open({ name: `${'a'.repeat(3000)}\n- fake: a line that looks like a skill` }, skills);
    expect(long.text.split('\n')[0].length).toBeLessThan(140);
    expect(long.text).not.toContain('- fake');
    // The schema an agent sees holds both to a length.
    const schema = z.object(tool.shape);
    expect(schema.safeParse({ name: 'covers', file: 'references/sizes.md' }).success).toBe(true);
    expect(schema.safeParse({ name: 'a'.repeat(81) }).success).toBe(false);
    expect(schema.safeParse({ name: 'covers', file: 'a'.repeat(201) }).success).toBe(false);
  });

  it('a skill that is turned off is not listed and cannot be opened', async () => {
    const on = enabledSkills(skills, ['covers', 'not-a-skill']);
    expect(on.map((s) => s.name)).toEqual(['cutting']);
    expect(enabledSkills(skills, [])).toEqual(skills);
    expect(toolDescription(tool, on)).not.toContain('- covers');
    expect((await open({}, on)).text).not.toContain('covers');
    const r = await open({ name: 'covers' }, on);
    expect(r).toEqual({ isError: true, text: 'No skill is named "covers". Skills:\n- cutting: What cutting is for. Use it when it fits.' });
    expect((await open({ name: 'covers', file: 'references/sizes.md' }, on)).isError).toBe(true);
    // The context is asked on every call, so a switch in Settings holds from the next call on.
    let off: string[] = [];
    const live = env();
    live.skills = () => enabledSkills(skills, off);
    expect((await tool.run({ name: 'covers' }, live)).isError).toBeUndefined();
    off = ['covers'];
    expect((await tool.run({ name: 'covers' }, live)).isError).toBe(true);
  });

  it('the setting keeps only names, and a change from the page is cleaned the same way', () => {
    expect(DEFAULT_SETTINGS.skills).toEqual({ off: [] });
    expect(cleanSettings({}).skills).toEqual({ off: [] });
    expect(cleanSettings({ skills: { off: ['covers', 'covers', '../x', 'Covers', 7, 'animations'] } }).skills).toEqual({ off: ['animations', 'covers'] });
    expect(cleanSkillSettings({ off: 'covers' }, { off: ['cutting'] })).toEqual({ off: ['cutting'] });
    const next = applySettingsChange(DEFAULT_SETTINGS, { skills: { off: ['covers', '/etc/passwd'] } });
    expect(next.skills).toEqual({ off: ['covers'] });
    expect(applySettingsChange(next, { theme: 'dark' }).skills).toEqual({ off: ['covers'] });
    expect(applySettingsChange(next, { skills: { off: [] } }).skills).toEqual({ off: [] });
  });
});

describe('skills in the chat', () => {
  it('the prompt points to open_skill and says the order of authority, without the list', () => {
    for (const mode of ['normal', 'plan'] as const) {
      const prompt = chatSystemPrompt(mode);
      expect(prompt).toContain('- open_skill for know-how');
      expect(prompt).toMatch(/Open the skill that fits BEFORE you start a job it covers/);
      expect(prompt).toMatch(/the person's words come first, then the project's template notes, then the skill/);
      expect(prompt).toMatch(/open_skill with no arguments returns the same list/);
      // The list is in the tool's description only: no skill's description is in the prompt.
      for (const skill of shippedSkills()) expect(prompt, skill.name).not.toContain(skill.description);
    }
    expect(chatSystemPrompt('plan')).toContain('you have read_project, look_at_footage (to see the footage), api_docs, open_skill and, when it is listed, write_feedback, nothing else');
  });

  it('plan mode has open_skill, pre-approved and marked as read only', () => {
    expect(PLAN_TOOLS).toEqual(['read_project', 'look_at_footage', 'api_docs', 'open_skill', 'write_feedback']);
    for (const access of ['web', 'full'] as const) {
      const o = accessOptions({ access, mode: 'plan', plan: true, cutroomTools: PLAN_TOOLS, chatDir: '/chat', projectDir: '/project' });
      expect(o.allowedTools).toContain(`${CUTROOM_PREFIX}open_skill`);
      expect(o.disallowedTools).not.toContain(`${CUTROOM_PREFIX}open_skill`);
      expect(o.permissionMode).toBe('plan');
    }
  });

  it('every turn gets open_skill with the list of the skills that are on, at both access levels and in a plan', async () => {
    const data = mkdtempSync(join(dir, 'chat-'));
    const host = new EditorHost(newProjectEditor());
    const service = new AgentService(host, { workerPath: join(dir, 'no-worker.cjs') });
    const calls: MockCall[] = [];
    const described: Record<string, string>[] = [];
    const readOnly: Record<string, boolean | undefined> = {};
    const events: ChatEvent[] = [];
    const settings = { model: 'default', access: 'web' as 'web' | 'full' };
    let off: string[] = [];
    const chat = new ChatManager({
      dataDir: data,
      settings: () => settings,
      snapshot: () => host.snapshot(),
      emit: (e) => events.push(e),
      loadSdk: async () => {
        const base = createMockSdk(calls);
        const seen: Record<string, string> = {};
        described.push(seen);
        return { ...base, tool: (name, d, shape, handler, extras) => ((seen[name] = d), (readOnly[name] = extras?.annotations?.readOnlyHint), base.tool(name, d, shape, handler, extras)) };
      },
      toolEnv: (author) => ({
        service,
        author,
        fps: async () => 30,
        preview: async () => {
          throw new CommandError('none');
        },
        skills: () => enabledSkills(shippedSkills(), off),
      }),
    });
    await chat.send('[skill] trim the intro');
    expect(calls[0].tools).toContain('open_skill');
    expect(calls[0].options.allowedTools).toContain('mcp__cutroom_chat__open_skill');
    expect(described[0].open_skill).toContain('\nSkills:\n- animations: ');
    expect(described[0].open_skill).toContain('\n- cutroom-editing: ');
    expect(readOnly.open_skill).toBe(true);
    // The mock opened the editing skill: the card has its name, and the result is the guide.
    const cards = events.filter((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool');
    expect(cards[0]).toMatchObject({ name: 'open_skill', state: 'running', input: { name: 'cutroom-editing' } });
    expect(cards[1]).toMatchObject({ state: 'done' });
    expect(cards[1].result).toContain('# Part 1: Universal craft');
    expect(String(calls[0].options.systemPrompt)).not.toContain('# Part 1: Universal craft');

    // Turned off in Settings: not in the next turn's list, and the same call is refused.
    off = ['cutroom-editing'];
    settings.access = 'full';
    await chat.send('[skill] again');
    expect(calls[1].tools).toContain('open_skill');
    expect(calls[1].options.allowedTools).toContain('mcp__cutroom_chat__open_skill');
    expect(described[1].open_skill).toContain('- animations: ');
    expect(described[1].open_skill).not.toContain('cutroom-editing');
    const later = events.filter((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool').slice(2);
    expect(later[1]).toMatchObject({ state: 'error' });
    expect(later[1].result).toMatch(/^No skill is named "cutroom-editing"\. Skills:\n- animations: /);

    // A plan turn: the read tools only, open_skill among them.
    off = [];
    await chat.send('[skill] plan it', 'plan');
    expect(calls[2].tools).toEqual(['read_project', 'look_at_footage', 'api_docs', 'open_skill', 'write_feedback']);
    expect(calls[2].options.allowedTools).toEqual(['mcp__cutroom_chat__read_project', 'mcp__cutroom_chat__look_at_footage', 'mcp__cutroom_chat__api_docs', 'mcp__cutroom_chat__open_skill', 'mcp__cutroom_chat__write_feedback']);
    expect(calls[2].options.disallowedTools).not.toContain('mcp__cutroom_chat__open_skill');
    expect(events.filter((e) => e.type === 'tool').at(-1)).toMatchObject({ state: 'done' });
    expect(events.some((e) => e.type === 'approval')).toBe(false);

    // Claude read the list earlier in the chat, so a change is told: off, then on again, and on every turn after.
    const told = (n: number) => /<cutroom-context>([\s\S]*?)<\/cutroom-context>/.exec(calls[n].prompt)?.[1];
    const skillsTold = (n: number) => JSON.parse(told(n)!).skills;
    expect(skillsTold(0)).toBeUndefined();
    expect(skillsTold(1)).toEqual({ turnedOff: 'cutroom-editing. Not available any more.' });
    await chat.send('[skill] once more');
    for (const n of [2, 3]) expect(skillsTold(n)).toEqual({ turnedOn: expect.stringMatching(/^cutroom-editing\. .*call open_skill for it first/) });
    // A new chat reads the list fresh: nothing to tell.
    chat.newSession();
    await chat.send('[skill] a new chat');
    expect(skillsTold(4)).toBeUndefined();
    await service.endAll().catch(() => undefined);
  });

  it('the card reads "Used skill: Covers"', () => {
    expect(skillTitle('covers')).toBe('Covers');
    expect(skillTitle('cutroom-editing')).toBe('Cutroom editing');
    expect(skillLabel([{ state: 'running', input: { name: 'covers' } }])).toBe('Opening a skill');
    expect(skillLabel([{ state: 'done', input: { name: 'covers' } }])).toBe('Used skill: Covers');
    expect(skillLabel([{ state: 'done', input: { name: 'covers', file: 'references/sizes.md' } }])).toBe('Used skill: Covers');
    expect(skillLabel([{ state: 'done', input: {} }])).toBe('Looked at the skills');
    expect(skillLabel([{ state: 'error', input: { name: 'thumbnails' } }])).toBe('Found no skill of that name');
    // Cards in a row fold into one: each skill is named once.
    expect(skillLabel([{ state: 'done', input: { name: 'covers' } }, { state: 'done', input: { name: 'covers', file: 'references/sizes.md' } }])).toBe('Used skill: Covers');
    expect(skillLabel([{ state: 'done', input: { name: 'edit-video' } }, { state: 'done', input: { name: 'covers' } }, { state: 'error', input: { name: 'x' } }])).toBe('Used skills: Edit video, Covers');
    // A name that is not a skill's name is never shown.
    expect(skillLabel([{ state: 'done', input: { name: '<b>Covers</b>' } }])).toBe('Looked at the skills');
  });

  it('Settings shows one short line for a skill: the first sentence of its description', () => {
    expect(skillLine('Make a cover people open. Use when someone asks for a thumbnail.')).toBe('Make a cover people open.');
    expect(skillLine('No full stop here')).toBe('No full stop here');
    expect(skillLine(`${'A very long first sentence '.repeat(8)}. Then more.`)).toMatch(/^A very long first sentence .{50,64}…$/);
    for (const skill of shippedSkills()) {
      const line = skillLine(skill.description);
      expect(line.length, skill.name).toBeLessThanOrEqual(90);
      expect(line.length, skill.name).toBeGreaterThan(10);
      // People read it: no tool names or other internal words (docs/WORDING.md).
      expect(line, skill.name).not.toMatch(/_|\b(MCP|SDK|API|script)\b/);
    }
  });
});

describe('skills for outside agents (MCP over HTTP)', () => {
  it('open_skill is listed with the skills that are on, opens them, and follows the switch', async () => {
    const host = new EditorHost(newProjectEditor());
    const service = new AgentService(host, { workerPath: join(dir, 'no-worker.cjs') });
    let off: string[] = [];
    const server = await startMcpHttpServer({
      token: 'test-token-0123456789abcdef',
      port: 0,
      projectTools: true,
      envFor: () => ({
        service,
        fps: async () => 30,
        preview: async () => {
          throw new CommandError('No renders in this test.');
        },
        skills: () => enabledSkills(shippedSkills(), off),
      }),
    });
    const connect = async () => {
      const client = new Client({ name: 'claude-code', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: 'Bearer test-token-0123456789abcdef' } } }));
      return client;
    };
    const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
    try {
      const client = await connect();
      // Clients that load tool descriptions late still learn where the list is.
      expect(client.getInstructions()).toMatch(/the description of open_skill lists them, one line each, and open_skill with no arguments returns the same list/);
      expect(client.getInstructions()).toMatch(/the words of the person come first, then the template notes of the project, then the skill/);
      expect(client.getInstructions()).toContain(MCP_INSTRUCTIONS);
      const listed = (await client.listTools()).tools.find((t) => t.name === 'open_skill')!;
      expect(listed.annotations).toMatchObject({ readOnlyHint: true });
      expect(listed.description).toBe(toolDescription(tool, shippedSkills()));
      expect(listed.description).toContain('- cutroom-editing: ');
      expect(textOf(await client.callTool({ name: 'open_skill', arguments: { name: 'cutroom-editing' } }))).toContain('# Part 1: Universal craft');
      expect(textOf(await client.callTool({ name: 'open_skill', arguments: {} }))).toContain('- animations: ');
      const out = await client.callTool({ name: 'open_skill', arguments: { name: 'animations', file: '../cutroom-editing/SKILL.md' } });
      expect(out.isError).toBe(true);
      expect(textOf(out)).toBe('The skill "animations" has no file "../cutroom-editing/SKILL.md". Its files: references/exploded-view.md.');
      // Turned off while connected: the same call is refused at once.
      off = ['cutroom-editing'];
      const refused = await client.callTool({ name: 'open_skill', arguments: { name: 'cutroom-editing' } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).not.toContain('cutroom-editing:');
      // A new connection does not list it.
      const second = await connect();
      expect((await second.listTools()).tools.find((t) => t.name === 'open_skill')!.description).not.toContain('cutroom-editing');
      await client.close();
      await second.close();
    } finally {
      await server.close();
      await service.endAll().catch(() => undefined);
    }
  });
});

describe('scripts/sync-video-skills.mjs', () => {
  const script = join(root, 'scripts', 'sync-video-skills.mjs');
  const hasGit = spawnSync('git', ['--version'], { timeout: 20_000 }).status === 0;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', timeout: 60_000 }).trim();
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const sync = (to: string, ref?: string) => spawnSync(process.execPath, [script, repo, ...(ref ? [ref] : []), '--to', to], { encoding: 'utf8', timeout: 100_000 });
  /** Every file under a folder, as "covers/SKILL.md". */
  const tree = (at: string, rel = ''): string[] => readdirSync(join(at, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(at, `${rel}${e.name}/`) : [`${rel}${e.name}`])).sort();

  beforeAll(() => {
    if (!hasGit) return;
    repo = join(dir, 'video-skills-repo');
    mkdirSync(repo);
    git('init', '-q');
    put('LICENSE', 'A license for the skills.\n');
    put('CREDITS.md', '# Credits\n');
    put('README.md', '# Not copied\n');
    put('skills/covers/SKILL.md', md('covers', 'Make a cover people open. Use for thumbnails.'));
    put('skills/covers/references/sizes.md', '# Sizes\n');
    put('skills/covers/scripts/measure.py', 'print(1)\n');
    put('skills/cutting/SKILL.md', md('cutting'));
    put('skills/README.md', '# Not a skill\n');
  });

  it.skipIf(!hasGit)('copies the skills at a commit with LICENSE, CREDITS and SOURCE.json, from git and not from the work tree', () => {
    const first = commit('Two skills');
    // Not committed: never copied.
    put('skills/covers/SKILL.md', md('covers', 'A dirty edit that was not committed.'));
    put('skills/draft/SKILL.md', md('draft'));
    const to = join(dir, 'synced', 'video-skills');
    const r = sync(to);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Copied 2 skills (3 files) at ${first.slice(0, 12)}: covers, cutting.`);
    expect(r.stdout).toContain('Left out (open_skill serves SKILL.md and references/*.md only): skills/README.md, skills/covers/scripts/measure.py.');
    expect(tree(to)).toEqual(['CREDITS.md', 'LICENSE', 'SOURCE.json', 'covers/SKILL.md', 'covers/references/sizes.md', 'cutting/SKILL.md']);
    const sourceFile = JSON.parse(readFileSync(join(to, 'SOURCE.json'), 'utf8'));
    expect(sourceFile).toEqual({ repo: 'https://github.com/GOATsann/video-skills', commit: first, date: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    // Nothing of this computer is written down.
    expect(readFileSync(join(to, 'SOURCE.json'), 'utf8')).not.toContain(dir);
    expect(readFileSync(join(to, 'covers', 'SKILL.md'), 'utf8')).toBe(md('covers', 'Make a cover people open. Use for thumbnails.'));
    expect(readFileSync(join(to, 'LICENSE'), 'utf8')).toBe('A license for the skills.\n');
    // The app loads the copy as its second source.
    const loaded = loadSkills([
      { id: 'cutroom', dir: join(root, 'resources', 'skills') },
      { id: 'video-skills', dir: to },
    ]);
    expect(loaded.problems).toEqual([]);
    expect(loaded.skills.filter((s) => s.source === 'video-skills').map((s) => s.name)).toEqual(['covers', 'cutting']);
    expect(readdirSync(dirname(to))).toEqual(['video-skills']);
    git('checkout', '-q', '--', '.');
    rmSync(join(repo, 'skills', 'draft'), { recursive: true });
  });

  it.skipIf(!hasGit)('a skill that is gone from the repository is removed, and an older ref can be copied again', () => {
    const to = join(dir, 'synced', 'video-skills');
    const before = git('rev-parse', 'HEAD');
    git('rm', '-q', '-r', 'skills/cutting');
    put('skills/find-moments/SKILL.md', md('find-moments'));
    const second = commit('Cutting is gone, find-moments is new');
    writeFileSync(join(to, 'stale.txt'), 'left by hand');
    expect(sync(to, 'HEAD').status).toBe(0);
    expect(tree(to)).toEqual(['CREDITS.md', 'LICENSE', 'SOURCE.json', 'covers/SKILL.md', 'covers/references/sizes.md', 'find-moments/SKILL.md']);
    expect(JSON.parse(readFileSync(join(to, 'SOURCE.json'), 'utf8')).commit).toBe(second);
    expect(sync(to, before).status).toBe(0);
    expect(tree(to)).toContain('cutting/SKILL.md');
    expect(tree(to)).not.toContain('find-moments/SKILL.md');
    expect(JSON.parse(readFileSync(join(to, 'SOURCE.json'), 'utf8')).commit).toBe(before);
  });

  it.skipIf(!hasGit)('refuses a skill that is not valid, a name Cutroom has, a link and a missing license, and changes nothing', () => {
    const to = join(dir, 'synced', 'video-skills');
    expect(sync(to, 'HEAD').status).toBe(0);
    const kept = tree(to).map((f) => `${f}:${readFileSync(join(to, f), 'utf8')}`);
    const refused = (message: string, why: RegExp) => {
      commit(message);
      const r = sync(to, 'HEAD');
      expect(r.status, message).toBe(1);
      expect(r.stderr, message).toMatch(why);
      expect(r.stdout, message).toBe('');
      expect(tree(to).map((f) => `${f}:${readFileSync(join(to, f), 'utf8')}`), message).toEqual(kept);
      expect(readdirSync(dirname(to)), message).toEqual(['video-skills']);
      git('reset', '-q', '--hard', 'HEAD~1');
    };
    put('skills/broken/SKILL.md', '---\nname: broken\ndescription: [a, list]\n---\nBody\n');
    put('skills/renamed/SKILL.md', md('other'));
    refused('Bad frontmatter', /Not copied\. Fix these in the skills repository first:\n- broken: frontmatter "description": a value that starts with "\["[^\n]*\n- renamed: its name is "other", but the folder is "renamed"/);
    put('skills/animations/SKILL.md', md('animations'));
    refused('A name Cutroom has', /- animations: the source "cutroom" already has a skill of this name/);
    put('skills/big/SKILL.md', md('big', 'Too big.', 'x'.repeat(MAX_PAGE_CHARS)));
    refused('Too long', /- big: SKILL\.md gives a page of \d+ characters; the most is 40000/);
    put('skills/My_Skill/SKILL.md', md('my-skill'));
    refused('A bad folder name', /skills\/My_Skill: a skill's folder is named in lowercase letters/);
    put('skills/only-references/references/a.md', 'x');
    refused('No SKILL.md', /- only-references: SKILL\.md is missing/);
    if (process.platform !== 'win32') {
      symlinkSync('/etc/hosts', join(repo, 'skills', 'covers', 'references', 'hosts.md'));
      refused('A link', /skills\/covers\/references\/hosts\.md is a link or not a file/);
    }
    git('rm', '-q', 'LICENSE');
    refused('No license', /has no LICENSE file at that commit/);
    // A folder with someone's own files is not replaced.
    const mine = join(dir, 'mine');
    mkdirSync(mine);
    writeFileSync(join(mine, 'notes.txt'), 'keep me');
    const kept2 = sync(mine, 'HEAD');
    expect(kept2.status).toBe(1);
    expect(kept2.stderr).toMatch(/not replaced/);
    expect(tree(mine)).toEqual(['notes.txt']);
    // A ref that is not there, and a folder that is not a checkout.
    const none = sync(to, 'no-such-ref');
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(/is not a git checkout that has the commit "no-such-ref"/);
    const usage = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 100_000 });
    expect(usage.status).toBe(2);
    expect(usage.stderr).toMatch(/^Usage: node scripts\/sync-video-skills\.mjs/);
  });

  it.skipIf(!hasGit || process.platform === 'win32')("does not run a program that the checkout's own git settings name", () => {
    const ran = join(dir, 'signature-program-ran');
    const program = join(dir, 'signature-program.sh');
    writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    // A commit with a signature header, made without signing.
    const [tree0, parent] = [git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'HEAD')];
    const who = 'Test <test@example.com> 1700000000 +0000';
    const signed = execFileSync('git', ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: `tree ${tree0}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nSigned\n`,
      encoding: 'utf8',
      timeout: 60_000,
    }).trim();
    git('config', 'log.showSignature', 'true');
    git('config', 'gpg.program', program);
    // The trap works: plain git show runs it.
    spawnSync('git', ['-C', repo, 'show', '-s', signed], { timeout: 60_000 });
    expect(existsSync(ran)).toBe(true);
    rmSync(ran);
    expect(sync(join(dir, 'synced', 'video-skills'), signed).status).toBe(0);
    expect(existsSync(ran)).toBe(false);
  });
});
