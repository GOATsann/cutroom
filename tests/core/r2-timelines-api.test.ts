import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { TOOLS } from '../../src/agent/tools';
import { CHAT_SYSTEM_PROMPT } from '../../src/agent/chat';
import { MAIN_TIMELINE_ID, allTimelines, timelineData, timelineList, type Editor } from '../../src/core';
import { exportAllNames, exportFileName } from '../../src/shared/exportNames';
import { AGENT, USER, media, newProjectEditor, run } from './helpers';
import { buildSandboxWorker } from './workerBuild';

let workerPath = '';
let cleanup = () => {};
beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
});
afterAll(() => cleanup());

function project(): Editor {
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  return ed;
}

async function script(svc: AgentService, code: string, extra: { timeline?: string } = {}) {
  const p = await svc.readProject('a');
  const r = await svc.runScript({ version: p.version, code, ...extra }, AGENT, undefined, 'a');
  if (!r.ok) throw new Error(r.error);
  return r;
}

describe('agents: timelines', () => {
  it('"make 3 versions with different hooks" is one script and one undo step; Main never changes', async () => {
    const ed = project();
    const main = structuredClone(timelineData(ed.doc, MAIN_TIMELINE_ID));
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const r = await script(
      svc,
      `const base = (await cutroom.timelines.list()).find((t) => t.editing);
for (const [i, hook] of ['One', 'Two', 'Three'].entries()) {
  await cutroom.useTimeline(await cutroom.timelines.duplicate(base, { name: 'Hook ' + (i + 1) }));
  await cutroom.addText({ kind: 'title', text: hook, start: 0, length: '2s', style: 'Title', track: 'new' });
}
return (await cutroom.timelines.list()).map((t) => t.name);`,
    );
    expect(r.value).toEqual(['Main', 'Hook 1', 'Hook 2', 'Hook 3']);
    expect(ed.history.filter((h) => h.author.kind === 'agent')).toHaveLength(1);
    expect(timelineList(ed.doc).map((t) => t.name)).toEqual(['Main', 'Hook 1', 'Hook 2', 'Hook 3']);
    // The person still sees Main, unchanged.
    expect(ed.activeTimeline).toBe(MAIN_TIMELINE_ID);
    expect(timelineData(ed.doc, MAIN_TIMELINE_ID)).toEqual(main);
    for (const [i, hook] of ['One', 'Two', 'Three'].entries()) {
      const t = allTimelines(ed.doc).find((x) => x.name === `Hook ${i + 1}`)!;
      expect(t.data.clips.filter((c) => c.text).map((c) => c.text)).toEqual([hook]);
    }
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timelineList(ed.doc).map((t) => t.name)).toEqual(['Main']);
  });

  it('read_project and run_script can name a timeline; the script lands there even when the person shows another', async () => {
    const ed = project();
    run(ed, { type: 'addTimeline', timeline: { id: 'tl_b', name: 'Short cut' }, from: MAIN_TIMELINE_ID });
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const read = await svc.readProject('a', 'Short cut');
    expect(read.timeline?.id).toBe('tl_b');
    expect(read.timeline?.shown).toBe(false);
    expect(read.timelines?.map((t) => t.name)).toEqual(['Main', 'Short cut']);
    const p = await svc.readProject('a');
    // The person switches meanwhile: no version change, and the edit still goes to "Short cut".
    ed.switchTimeline('tl_b');
    ed.switchTimeline(MAIN_TIMELINE_ID);
    const r = await svc.runScript({ version: p.version, code: `await cutroom.trim('c1', { end: 150 });`, timeline: 'Short cut' }, AGENT, undefined, 'a');
    expect(r.ok).toBe(true);
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(150);
    expect(ed.doc.clips[0].out).toBe(300);
    // That step is on "Short cut"'s undo, not Main's.
    expect(ed.nextUndo?.author.kind).toBe('user');
    expect(ed.nextUndoOn('tl_b')?.author.name).toBe('Claude');
  });

  it('timelines.show switches what the person sees when the script ends; a bad name is refused before running', async () => {
    const ed = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    await script(svc, `const t = await cutroom.timelines.create({ name: 'Empty one' }); await cutroom.timelines.show(t);`);
    expect(timelineList(ed.doc).map((t) => t.name)).toEqual(['Main', 'Empty one']);
    expect(ed.doc.clips).toHaveLength(0);
    expect(ed.doc.tracks.map((t) => t.kind)).toEqual(['captions', 'video', 'audio']);
    const p = await svc.readProject('a');
    const bad = await svc.runScript({ version: p.version, code: 'return 1', timeline: 'Nope' }, AGENT, undefined, 'a');
    expect(bad.ok).toBe(false);
  });
});

describe('agents: proposals', () => {
  it('names each timeline change in the result (the edit card shows these lines)', async () => {
    const ed = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const r = await script(svc, `const t = await cutroom.timelines.duplicate(undefined, { name: 'Teaser' }); await cutroom.timelines.rename(t, 'Teaser 2'); await cutroom.timelines.create({ name: 'Empty' });`);
    expect(r.ok && r.changes).toEqual(['Duplicated the timeline "Main" as "Teaser"', 'Renamed the timeline "Teaser" to "Teaser 2"', 'Added the timeline "Empty"']);
  });

  it('openProposal edits a copy; status lists the changes and clashes; only the person accepts', async () => {
    const ed = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const r = await script(svc, `const p = await cutroom.openProposal(); await cutroom.setFilter('c1', 'warm'); await cutroom.trim('c1', { end: 200 }); return p.id;`);
    const pid = r.value as string;
    expect(ed.doc.clips[0].out).toBe(300);
    expect(ed.doc.clips[0].filter).toBeUndefined();
    const status = (await script(svc, `return await cutroom.proposals.status(${JSON.stringify(pid)});`)).value as { changes: string[]; clashes: unknown[]; by: string };
    expect(status.by).toBe('Claude');
    expect(status.changes).toHaveLength(1);
    expect(status.clashes).toEqual([]);
    // A later script continues in the proposal by naming it.
    await script(svc, `await cutroom.setAudio('c1', { volume: 0.5 });`, { timeline: pid });
    // An agent can't accept.
    expect(() => ed.apply({ type: 'acceptProposal', proposalId: pid }, { author: AGENT, baseVersion: ed.version })).toThrow(/Only the person accepts/);
    // The person keeps editing their version meanwhile; Accept lands Claude's changes on top.
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: 10 });
    const entry = run(ed, { type: 'acceptProposal', proposalId: pid });
    expect(entry.summary).toMatch(/^Accepted Claude's version/);
    expect(ed.doc.clips[0].filter).toBe('warm');
    expect(ed.doc.clips[0].volume).toBe(0.5);
    expect(ed.doc.clips[0].in).toBe(10);
    expect(ed.doc.clips[0].out).toBe(200);
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID]);
  });

  it('the agent may discard its own proposal', async () => {
    const ed = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const pid = (await script(svc, `return (await cutroom.openProposal()).id;`)).value as string;
    await script(svc, `await cutroom.proposals.discard(${JSON.stringify(pid)});`);
    expect(timelineList(ed.doc)).toHaveLength(1);
  });
});

describe('agents: tools and prompt', () => {
  it('read_project and run_script take a timeline; the chat prompt says when to propose', () => {
    expect(Object.keys(TOOLS.find((t) => t.name === 'read_project')!.shape)).toContain('timeline');
    expect(Object.keys(TOOLS.find((t) => t.name === 'run_script')!.shape)).toContain('timeline');
    expect(CHAT_SYSTEM_PROMPT).toMatch(/openProposal/);
    expect(CHAT_SYSTEM_PROMPT).toMatch(/try a version/);
  });
});

describe('Export all: file names', () => {
  it('names each file after its timeline; clashes and files already there get a number', () => {
    expect(exportAllNames(['Main', 'Hook 2', 'Hook 3'])).toEqual(['Main.mp4', 'Hook 2.mp4', 'Hook 3.mp4']);
    expect(exportAllNames(['Hook', 'hook'])).toEqual(['Hook.mp4', 'hook 2.mp4']);
    expect(exportAllNames(['Main', 'Hook 2'], (stem) => stem === 'Main')).toEqual(['Main 2.mp4', 'Hook 2.mp4']);
    expect(exportAllNames(['a/b:c'])).toEqual(['a b c.mp4']);
  });

  it('the normal Export suggests the project name, or the timeline name when there are several', () => {
    expect(exportFileName('Trip', null)).toBe('Trip.mp4');
    expect(exportFileName('Trip', 'Hook 2')).toBe('Hook 2.mp4');
  });
});
