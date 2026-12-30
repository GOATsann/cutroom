import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { helperCount } from '../../src/agent/chat';
import { EditorHost } from '../../src/agent/editorHost';
import { renderPreview, type PreviewEnv, type PreviewRequest } from '../../src/agent/preview';
import { AgentService } from '../../src/agent/service';
import { TOOLS, type ToolEnv } from '../../src/agent/tools';
import { MAIN_TIMELINE_ID, timelineData } from '../../src/core';
import { reduceChat } from '../../src/renderer/src/components/ChatPanel';
import { AGENT, media, newProjectEditor, run } from './helpers';
import { buildSandboxWorker } from './workerBuild';

let workerPath = '';
let cleanup = () => {};
beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
});
afterAll(() => cleanup());

/** Main, "A" and "B", each with the clip c1. */
function setup() {
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  run(ed, { type: 'addTimeline', timeline: { id: 'tl_a', name: 'A' }, from: MAIN_TIMELINE_ID });
  run(ed, { type: 'addTimeline', timeline: { id: 'tl_b', name: 'B' }, from: MAIN_TIMELINE_ID });
  const svc = new AgentService(new EditorHost(ed), { workerPath });
  const trim = (version: string, end: number, timeline?: string) => svc.runScript({ version, code: `await cutroom.trim('c1', { end: ${end} });`, ...(timeline ? { timeline } : {}) }, AGENT, undefined, 'a');
  return { ed, svc, trim };
}

describe('helper agents that edit different timelines', () => {
  it('do not refuse each other: both start from the same version, again and again', async () => {
    const { ed, svc, trim } = setup();
    const { version } = await svc.readProject('a', 'A');
    const [a1, b1] = await Promise.all([trim(version, 250, 'A'), trim(version, 200, 'B')]);
    expect([a1.ok, b1.ok]).toEqual([true, true]);
    if (!a1.ok || !b1.ok) return;
    // Each goes on from the version its own last script gave.
    const [b2, a2] = await Promise.all([trim(b1.version, 100, 'B'), trim(a1.version, 150, 'A')]);
    expect([a2.ok, b2.ok]).toEqual([true, true]);
    expect(timelineData(ed.doc, 'tl_a')!.clips[0].out).toBe(150);
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(100);
    expect(ed.doc.clips[0].out).toBe(300);
  });

  it('still refuse a script when its own timeline changed, by an agent or the person', async () => {
    const { ed, svc, trim } = setup();
    const { version } = await svc.readProject('a');
    expect((await trim(version, 250, 'A')).ok).toBe(true);
    expect(await trim(version, 200, 'A')).toMatchObject({ ok: false, stale: true });
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -50 });
    expect(await trim(version, 200)).toMatchObject({ ok: false, stale: true });
    expect(ed.doc.clips[0].out).toBe(250);
    // B is as it was read.
    expect((await trim(version, 200, 'B')).ok).toBe(true);
  });

  it('refuse a script that goes on to a timeline that changed (useTimeline), and change nothing', async () => {
    const { ed, svc, trim } = setup();
    const { version } = await svc.readProject('a');
    expect((await trim(version, 250, 'B')).ok).toBe(true);
    const code = `await cutroom.trim('c1', { end: 100 }); await cutroom.useTimeline('B'); await cutroom.trim('c1', { end: 100 });`;
    const r = await svc.runScript({ version, code, timeline: 'A' }, AGENT, undefined, 'a');
    expect(r).toMatchObject({ ok: false, stale: true });
    expect(timelineData(ed.doc, 'tl_a')!.clips[0].out).toBe(300);
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(250);
  });

  it('refuse a script without a timeline when the person shows another one now, and one after a settings change', async () => {
    const { ed, svc, trim } = setup();
    const { version } = await svc.readProject('a');
    expect((await trim(version, 250, 'B')).ok).toBe(true);
    ed.switchTimeline('tl_a');
    expect(await trim(version, 200)).toMatchObject({ ok: false, stale: true });
    ed.switchTimeline(MAIN_TIMELINE_ID);
    run(ed, { type: 'setSettings', settings: { width: 1080, height: 1920 } });
    expect(await trim(version, 200, 'A')).toMatchObject({ ok: false, stale: true });
  });

  it('a version nobody read counts as changed', async () => {
    const { ed, trim } = setup();
    expect(await trim(`p_test:${ed.version - 1}`, 200, 'A')).toMatchObject({ ok: false, stale: true });
  });

  it('one call (make_animation) lands on the timeline it names', async () => {
    const { ed, svc } = setup();
    const r = await svc.runCall({ method: 'trim', args: ['c1', { end: 150 }], timeline: 'B' }, AGENT, undefined, 'a');
    expect(r).toMatchObject({ ok: true });
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(150);
    expect(ed.doc.clips[0].out).toBe(300);
  });

  it('render_preview renders and checks the timeline it names', async () => {
    const { ed, svc } = setup();
    run(ed, { type: 'addTimeline', timeline: { id: 'tl_e', name: 'Empty' } });
    const asked: PreviewRequest[] = [];
    const checked: (string | undefined)[] = [];
    svc.pacingReport = async (_from, _to, timeline) => (checked.push(timeline), null);
    const env = { service: svc, author: () => AGENT, fps: async () => 30, preview: async (req: PreviewRequest) => (asked.push(req), { path: 'p.mp4', from: req.from, to: req.to, seconds: 1, frames: [], notes: [] }) } as unknown as ToolEnv;
    const tool = TOOLS.find((t) => t.name === 'render_preview')!;
    const signal = new AbortController().signal;
    await tool.run({ from: 0, to: 30, timeline: 'B' }, env, signal);
    await tool.run({ from: 0, to: 30 }, env, signal);
    expect(asked.map((r) => r.timeline)).toEqual(['B', undefined]);
    expect(checked).toEqual(['B', undefined]);
    // The render itself reads that timeline: this one has nothing on it, the one shown has.
    const file = (await new EditorHost(ed).snapshot()).file;
    await expect(renderPreview(file, { from: 0, to: 30, frames: 0, timeline: 'Empty' }, {} as PreviewEnv)).rejects.toThrow(/timeline is empty/);
    await expect(renderPreview(file, { from: 0, to: 30, frames: 0, timeline: 'Nope' }, {} as PreviewEnv)).rejects.toThrow(/Nope/);
  });
});

describe('the count of helpers', () => {
  it('counts helper agents, not background commands or watchers', () => {
    expect(helperCount([{ task_type: 'local_agent' }, { task_type: 'local_agent' }, { task_type: 'local_bash' }, { task_type: 'local_agent', ambient: true }])).toBe(2);
    expect(helperCount(undefined)).toBe(0);
  });

  it('is on the status chip while they work and gone when Claude is done', () => {
    let s = reduceChat({ items: [], working: true, sessionId: 's', mode: 'default', access: 'full' }, { type: 'event', event: { type: 'status', state: 'working', sessionId: 's', helpers: 3 } } as never);
    expect(s.helpers).toBe(3);
    s = reduceChat(s, { type: 'event', event: { type: 'status', state: 'idle', sessionId: 's' } } as never);
    expect(s.helpers).toBeUndefined();
  });
});
