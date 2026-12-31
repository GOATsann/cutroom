/**
 * Where five features meet. Templates keep markers on kept clips (never
 * comments), a kept clip's Remove background and its music bed's beats and drops, and house styles
 * never remove a background; Home never lists a template, not even one opened with Edit; duplicated
 * timelines and the seamless loop carry the new clip fields; markers (M) and beats and drops (B,
 * Shift+B) keep apart in keys, words and API names; the chat's prompt and the API reference name every
 * new tool.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, shell: { showItemInFolder: vi.fn() } }));

import {
  Editor,
  PROJECT_SCHEMA,
  activeTimelineId,
  deriveHouse,
  emptyDoc,
  houseCommands,
  projectFromTemplate,
  templateFrom,
  timelineData,
  type Author,
  type CommandBody,
} from '../../src/core';
import { planSeamlessLoop } from '../../src/core/seamlessLoop';
import { API_DOCS } from '../../src/api/apiDocs.generated';
import { CHAT_SYSTEM_PROMPT, chatSystemPrompt } from '../../src/agent/chat';
import { accessPrompt } from '../../src/agent/chatAccess';
import { SHORTCUTS } from '../../src/renderer/src/shortcuts';
import { AUDIO_KIT, HOME, TEMPLATES } from '../../src/renderer/src/strings';
import { writeProject } from '../../src/main/projectFiles';
import { TemplateStore } from '../../src/main/templates';
import { registerHomeIpc } from '../../src/main/homeIpc';
import { seriesOf } from '../../src/shared/home';
import { media } from './helpers';

const USER: Author = { kind: 'user', name: 'You' };

/** A project: a pinned intro (with a marker and Remove background), the talk (a comment and a marker), a pinned music bed with beats and drops. */
function episode() {
  const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('Episode'), history: [] });
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'addMedia', media: media('intro') });
  exec({ type: 'addMedia', media: media('talk') });
  exec({ type: 'addMedia', media: media('bed', 60, 'audio') });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
  exec({ type: 'addClip', clip: { id: 'intro', trackId: video, mediaId: 'intro', start: 0, in: 0, out: 60 } });
  exec({ type: 'addClip', clip: { id: 'talk', trackId: video, mediaId: 'talk', start: 60, in: 0, out: 240 } });
  exec({ type: 'addClip', clip: { id: 'bed', trackId: audio, mediaId: 'bed', start: 0, in: 0, out: 300 } });
  exec({ type: 'setRemoveBackground', clipId: 'intro', on: true });
  exec({ type: 'setClipAudioKit', clipId: 'bed', beats: [0.5, 1, 1.5], drops: [2] });
  exec({ type: 'addComment', comment: { id: 'mk-intro', clipId: 'intro', at: 30, text: 'Hook ends', kind: 'marker', color: 'red' } });
  exec({ type: 'addComment', comment: { id: 'mk-talk', clipId: 'talk', at: 10, text: 'Best take', kind: 'marker' } });
  exec({ type: 'addComment', comment: { id: 'todo', clipId: 'intro', at: 5, text: 'Make the logo bigger' } });
  exec({ type: 'setKeep', clipIds: ['intro', 'bed'], keep: true });
  return { ed, exec };
}

describe('templates with markers, Remove background, beats and drops', () => {
  it('Make template keeps the markers, never comments', () => {
    const { ed } = episode();
    const made = templateFrom(ed.toFile(), 'Show');
    const doc = made.file.doc;
    expect(doc.clips.map((c) => c.id).sort()).toEqual(['bed', 'intro', 'talk']);
    expect(doc.comments.map((c) => c.id).sort()).toEqual(['mk-intro', 'mk-talk']);
    expect(doc.comments.find((c) => c.id === 'mk-intro')).toMatchObject({ kind: 'marker', color: 'red', text: 'Hook ends' });
  });

  it('a kept clip keeps its Remove background, and a kept music bed its beats and drops', () => {
    const { ed } = episode();
    const doc = templateFrom(ed.toFile(), 'Show').file.doc;
    expect(doc.clips.find((c) => c.id === 'intro')!.removeBg).toBe(true);
    expect(doc.clips.find((c) => c.id === 'bed')!.audioKit).toMatchObject({ beats: [0.5, 1, 1.5], drops: [2] });
  });

  it('a new project from the template keeps its markers and kept clips, under the template', () => {
    const { ed } = episode();
    const template = templateFrom(ed.toFile(), 'Show').file;
    const fresh = projectFromTemplate(template, 'Episode 2', 'Show');
    expect(fresh.doc.comments.map((c) => c.id).sort()).toEqual(['mk-intro', 'mk-talk']);
    expect(fresh.doc.clips.find((c) => c.id === 'intro')!.removeBg).toBe(true);
    expect(fresh.doc.kit?.template).toBe('Show');
  });

  it('house styles never remove a background: new footage takes the look only', () => {
    const { ed, exec } = episode();
    exec({ type: 'setClipAdjust', clipId: 'talk', filter: 'warm' });
    const house = deriveHouse(ed.doc);
    expect(Object.keys(house)).not.toContain('removeBg');
    const fresh = new Editor(projectFromTemplate(templateFrom(ed.toFile(), 'Show').file, 'Ep 3', 'Show'));
    const run = (body: CommandBody) => fresh.apply(body, { author: USER, baseVersion: fresh.version });
    run({ type: 'addMedia', media: media('new') });
    const video = fresh.doc.tracks.find((t) => t.kind === 'video')!.id;
    run({ type: 'addClip', clip: { id: 'n1', trackId: video, mediaId: 'new', start: 600, in: 0, out: 60 } });
    const cmds = houseCommands(fresh.doc, fresh.doc.clips.find((c) => c.id === 'n1')!);
    expect(cmds.map((c) => c.type)).toEqual(['setClipAdjust']);
  });
});

describe('timelines and the seamless loop carry the new fields', () => {
  it('a duplicated timeline keeps Keep in template, Remove background, beats and drops, and markers', () => {
    const { ed, exec } = episode();
    const from = activeTimelineId(ed.doc);
    exec({ type: 'addTimeline', timeline: { id: 'tl2', name: 'Version 2' }, from, activate: false });
    const copy = timelineData(ed.doc, 'tl2')!;
    expect(copy.clips.find((c) => c.id === 'intro')).toMatchObject({ keep: true, removeBg: true });
    expect(copy.clips.find((c) => c.id === 'bed')!.audioKit).toMatchObject({ drops: [2] });
    expect(copy.comments.filter((c) => c.kind === 'marker').map((c) => c.id).sort()).toEqual(['mk-intro', 'mk-talk']);
  });

  it("the loop's blend copy of a cut-out opening clip is cut out too", () => {
    const { ed } = episode();
    const plan = planSeamlessLoop(ed.doc, 10, (() => {
      let n = 0;
      return (kind: 'track' | 'clip') => `${kind}${++n}`;
    })());
    const added = plan.commands.find((c): c is Extract<CommandBody, { type: 'addClip' }> => c.type === 'addClip' && c.clip.mediaId === 'intro');
    expect(added?.clip.removeBg).toBe(true);
  });
});

describe('markers and beats and drops keep apart', () => {
  it('keys: M adds a marker, B taps a beat, Shift+B a drop; no key does two things', () => {
    const byId = new Map(SHORTCUTS.map((s) => [s.id, s.keys]));
    expect(byId.get('marker')).toEqual(['M']);
    expect(byId.get('bladeTool')).toEqual(['B']);
    expect(byId.get('tapBeat')).toEqual(['B']);
    expect(byId.get('tapDrop')).toEqual(['Shift+B']);
    // B is a beat only while playing (its own row), else the Split tool; no other key is shared.
    const all = SHORTCUTS.filter((s) => !('whilePlaying' in s && s.whilePlaying)).flatMap((s) => s.keys.map((k) => k.toLowerCase()));
    expect(new Set(all).size).toBe(all.length);
  });

  it('the API names beats and drops so, and "marker" only for the ruler flag', () => {
    for (const name of ['addMarker', 'addBeat', 'addDrop', 'setBeatKind', 'removeBeat', 'detectBeats']) expect(API_DOCS).toContain(name);
    expect(API_DOCS).not.toContain('setMarkerKind');
    expect(API_DOCS).not.toContain('removeMarker(');
    expect(AUDIO_KIT.markerMenu).not.toMatch(/marker/i);
  });
});

describe("the chat's prompt and the API reference name every new tool", () => {
  it('API reference: templates, presets, Remove background, markers, beats and drops', () => {
    for (const name of ['listTemplates', 'makeTemplate', 'newFromTemplate', 'setKeepInTemplate', 'setTemplateNotes', 'savePreset', 'applyPreset', 'removeBackground', 'addMarker', 'addDrop', 'setBeatKind']) expect(API_DOCS).toContain(name);
  });

  it("the chat's prompt: Home's project tools (and that the chat has none), templates, Remove background, markers, beats and drops", () => {
    for (const word of ['list_projects', 'open_project', 'create_project', 'makeTemplate', 'newFromTemplate', 'removeBackground', 'addMarker', 'detectBeats', 'setBeatKind']) expect(CHAT_SYSTEM_PROMPT).toContain(word);
  });

  it("the template's notes ride along with every access level, after the access words", () => {
    const doc = { kit: { notes: 'Hook in 2 s.' } };
    for (const access of ['web', 'full'] as const) {
      const p = chatSystemPrompt('normal', doc, accessPrompt(access, 'default', false, '/p'));
      expect(p.startsWith(CHAT_SYSTEM_PROMPT)).toBe(true);
      expect(p).toContain('Your access:');
      expect(p).toContain('Hook in 2 s.');
      expect(p.indexOf('Your access:')).toBeLessThan(p.indexOf('<template-notes>'));
    }
    expect(chatSystemPrompt('plan', doc, accessPrompt('web', 'plan', true))).toContain('This turn is a plan only');
  });

  it("Home and the templates feature share one set of words", () => {
    expect(Object.keys(HOME)).not.toContain('makeTemplate');
    expect(TEMPLATES.make).toBe('Make template…');
  });
});

describe('Home never lists a template', () => {
  let scratch = '';
  let root = '';
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-r3join-')));
    root = join(scratch, 'Cutroom');
    mkdirSync(root, { recursive: true });
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it('the Templates folder is skipped, and a template opened with Edit stays out of the recent list', async () => {
    const file = () => new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('X'), history: [] }).toFile();
    const trip = join(root, 'Trip', 'Trip.cutroom');
    const show = join(root, 'Templates', 'Show', 'Show.cutroom');
    const outside = join(scratch, 'Elsewhere', 'Loose.cutroom');
    for (const p of [trip, show, outside]) await writeProject(p, file(), { backup: false });
    const store = new TemplateStore({ projectsRoot: () => root, trash: async () => undefined });
    mkdirSync(join(scratch, 'data'), { recursive: true });
    const home = registerHomeIpc({
      trusted: () => true,
      userData: join(scratch, 'data'),
      projectsRoot: () => root,
      openPath: () => null,
      allowedMedia: async () => [],
      trash: async () => undefined,
      moved: async () => undefined,
      copied: async () => undefined,
      trashed: async () => undefined,
      ours: () => true,
      isTemplate: (p) => store.isTemplatePath(p),
    });
    // Edit opens the template (it is opened like a project), and a project from elsewhere is opened.
    home.opened(show);
    home.opened(outside);
    await vi.waitFor(async () => expect((await home.list()).projects.map((p) => p.name).sort()).toEqual(['Loose', 'Trip']));
    expect((await home.list()).projects.some((p) => p.path.includes(join('Templates', 'Show')))).toBe(false);
  });
});

describe('Home: a project renamed in a series stays in its series', () => {
  it('alone in a folder inside a series folder: that folder is its own; right under the save folder it stays a series', () => {
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Cooking show/Bread/Rye.cutroom', true)).toBe('Cooking show');
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Cooking show/Bread/Rye.cutroom', false)).toBe('Cooking show / Bread');
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Cooking show/Rye.cutroom', true)).toBe('Cooking show');
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Trip/Trip.cutroom', true)).toBeNull();
  });
});
