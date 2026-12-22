import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { archivedInScope, historyInScope, notesInScope, openPersonComments, timelinesInScope, type Editor } from '../../src/core';
import { DEFAULT_FILTERS, changedCount, effectiveScope, filterSummary, placeLabel, taskPlace, tasksInScope } from '../../src/renderer/src/panelFilters';
import type { TaskView } from '../../src/shared/tasks';
import { AGENT, basicEditor, media, run } from './helpers';
import { buildSandboxWorker } from './workerBuild';

let workerPath = '';
let cleanup = () => {};
beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
});
afterAll(() => cleanup());

const on = (ed: Editor, body: Parameters<Editor['apply']>[0], timeline: string, author = AGENT) =>
  ed.apply(body, { author, baseVersion: ed.version, timeline, viaImport: true });

/**
 * Main: your comment k1 at 30, Claude's note a1 at 10, a marker at 60. "Hook B" (a duplicate: the same
 * notes, same ids) gets your comment k2 and a clip of its own (m2). Claude's version of Main gets a note kp.
 */
function project(): Editor {
  const ed = basicEditor();
  run(ed, { type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 30, text: 'Tighter here' } });
  run(ed, { type: 'addComment', comment: { id: 'a1', clipId: 'c1', at: 10, text: 'Is this the take?' } }, AGENT);
  run(ed, { type: 'addComment', comment: { id: 'mk', clipId: 'c1', at: 60, text: 'Beat', kind: 'marker' } });
  run(ed, { type: 'addTimeline', timeline: { id: 'hookb', name: 'Hook B' }, from: 'main' });
  on(ed, { type: 'addComment', comment: { id: 'k2', clipId: 'c1', at: 90, text: 'New hook here' } }, 'hookb', { kind: 'user', name: 'You' });
  run(ed, { type: 'addMedia', media: media('m2') });
  on(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm2', start: 300, in: 0, out: 60 } }, 'hookb', { kind: 'user', name: 'You' });
  run(ed, { type: 'addTimeline', timeline: { id: 'p1', name: "Claude's version" }, from: 'main', proposal: true }, AGENT);
  on(ed, { type: 'addComment', comment: { id: 'kp', clipId: 'c1', at: 120, text: 'Tried a cut here' } }, 'p1');
  return ed;
}

describe('panels by timeline: notes', () => {
  it('This timeline lists the shown timeline only; All lists every tab in order, each in time order, versions under their timeline', () => {
    const doc = project().doc;
    expect(notesInScope(doc, 'this').map((n) => n.comment.id)).toEqual(['a1', 'k1', 'mk']);
    const all = notesInScope(doc, 'all');
    // Claude's version shows only the note Main does not have (the rest are the same notes, listed once).
    expect(all.map((n) => `${n.place.id}:${n.comment.id}`)).toEqual(['main:a1', 'main:k1', 'main:mk', 'p1:kp', 'hookb:a1', 'hookb:k1', 'hookb:mk', 'hookb:k2']);
    const kp = all.find((n) => n.comment.id === 'kp')!;
    expect(kp.place).toMatchObject({ id: 'p1', name: 'Main', version: { of: 'main', by: 'Claude' }, shown: false });
    expect(placeLabel(kp.place)).toBe("Main · Claude's version");
    expect(all.find((n) => n.place.id === 'hookb' && n.comment.id === 'k2')!.at).toBe(90);
    expect(timelinesInScope(doc, 'all').map((t) => t.id)).toEqual(['main', 'p1', 'hookb']);
  });

  it('counts the person’s open comments (never markers or agents’ notes): the rail counts every timeline', () => {
    const ed = project();
    expect(openPersonComments(ed.doc, 'this')).toBe(1);
    // Main's k1, and Hook B's own copy of k1 and its k2: each copy is a to-do of its own.
    expect(openPersonComments(ed.doc, 'all')).toBe(3);
    on(ed, { type: 'resolveComment', commentId: 'k1' }, 'hookb', { kind: 'user', name: 'You' });
    expect(openPersonComments(ed.doc, 'this')).toBe(1);
    expect(openPersonComments(ed.doc, 'all')).toBe(2);
    const resolved = archivedInScope(ed.doc, 'all').filter((a) => a.archived.reason === 'resolved');
    expect(resolved.map((a) => `${a.place.id}:${a.archived.comment.id}`)).toEqual(['hookb:k1']);
    expect(archivedInScope(ed.doc, 'this')).toEqual([]);
  });

  it('a one-timeline project has nothing else to show: the scope stays This timeline', () => {
    const ed = basicEditor();
    expect(effectiveScope(ed.doc, 'all')).toBe('this');
    expect(effectiveScope(project().doc, 'all')).toBe('all');
  });
});

describe('panels by timeline: History', () => {
  it('This timeline has the shown one’s lines; All has every line with where it landed, and the clip a step changed', () => {
    const ed = project();
    const here = historyInScope(ed.history, ed.doc, 'this');
    expect(here.every((x) => x.place?.id === 'main')).toBe(true);
    expect(here.some((x) => x.entry.summary.includes('New hook'))).toBe(false);
    const all = historyInScope(ed.history, ed.doc, 'all');
    expect(all.length).toBe(ed.history.length);
    const clip = all.find((x) => x.entry.type === 'addClip' && x.place?.id === 'hookb')!;
    expect(clip.entry.clip).toBe('c2');
    expect(all.find((x) => x.entry.type === 'addComment' && x.place?.id === 'hookb')!.entry.clip).toBe('c1');
    const version = all.find((x) => x.place?.id === 'p1')!;
    expect(version.place!.version?.by).toBe('Claude');
    // A timeline deleted since: its lines stay, tagged as deleted.
    run(ed, { type: 'removeTimeline', timelineId: 'hookb' });
    expect(historyInScope(ed.history, ed.doc, 'all').filter((x) => x.place === null).length).toBeGreaterThan(0);
    expect(placeLabel(null)).toBe('Deleted timeline');
  });

  it('a one-timeline project records no clip on its lines (its file stays as before)', () => {
    expect(basicEditor().history.every((h) => h.clip === undefined)).toBe(true);
  });
});

describe('panel Filter menus', () => {
  it('the button names what is on, and its dot counts what is off the defaults (the timeline only with several)', () => {
    expect(filterSummary('comments', DEFAULT_FILTERS.comments, true)).toBe('Open · This timeline');
    expect(filterSummary('comments', DEFAULT_FILTERS.comments, false)).toBe('Open');
    expect(filterSummary('comments', { show: 'markers', from: 'agent', scope: 'all' }, true)).toBe('Markers · Agents · All timelines');
    expect(filterSummary('history', { from: 'user', scope: 'this' }, true)).toBe('You · This timeline');
    expect(filterSummary('tasks', { state: 'running', scope: 'all' }, true)).toBe('Running · All timelines');
    expect(changedCount('comments', DEFAULT_FILTERS.comments, true)).toBe(0);
    expect(changedCount('comments', { show: 'resolved', from: 'all', scope: 'all' }, true)).toBe(2);
    expect(changedCount('comments', { show: 'open', from: 'all', scope: 'all' }, false)).toBe(0);
    expect(changedCount('tasks', { state: 'finished', scope: 'this' }, true)).toBe(1);
  });

  it('a task belongs to a timeline when it renders an animation used on that timeline only; This timeline hides only other timelines’ tasks', () => {
    const doc = project().doc;
    const task = (id: string, over: Partial<TaskView>): TaskView => ({ id, kind: 'export', title: id, by: 'You', state: 'running', progress: null, secondsLeft: null, cancellable: true, startedAt: 1, ...over });
    const render = task('r', { kind: 'animation', subject: 'm2' });
    const shared = task('s', { kind: 'animation', subject: 'm1' });
    const exp = task('e', { state: 'done' });
    expect(taskPlace(doc, render)).toMatchObject({ id: 'hookb', name: 'Hook B', shown: false });
    expect(taskPlace(doc, shared)).toBeNull();
    expect(taskPlace(doc, exp)).toBeNull();
    const ids = (f: Parameters<typeof tasksInScope>[2]) => tasksInScope(doc, [render, shared, exp], f).map((r) => r.task.id);
    expect(ids({ state: 'all', scope: 'this' })).toEqual(['s', 'e']);
    expect(ids({ state: 'all', scope: 'all' })).toEqual(['r', 's', 'e']);
    expect(ids({ state: 'running', scope: 'all' })).toEqual(['r', 's']);
    expect(ids({ state: 'finished', scope: 'all' })).toEqual(['e']);
  });
});

describe('agents: comments.list and history by timeline', () => {
  it('default the timeline the script edits; another by name; "all" with each note’s timeline', async () => {
    const ed = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const p = await svc.readProject('a');
    // read_project's recent History is the shown timeline's.
    expect(p.history.some((h) => h.summary.includes('New hook'))).toBe(false);
    const r = await svc.runScript(
      {
        version: p.version,
        code: `return {
          here: (await cutroom.comments.list({ kind: 'all' })).map((c) => c.id),
          hook: (await cutroom.comments.list({ timeline: 'Hook B', by: 'person' })).map((c) => c.timelineName + ':' + c.id),
          all: (await cutroom.comments.list({ timeline: 'all' })).map((c) => c.timelineName + ':' + c.id),
          lines: (await cutroom.history()).map((h) => h.timeline),
          every: (await cutroom.history({ timeline: 'all', limit: 200 })).length,
        };`,
      },
      AGENT,
      undefined,
      'a',
    );
    if (!r.ok) throw new Error(r.error);
    const v = r.value as { here: string[]; hook: string[]; all: string[]; lines: string[]; every: number };
    expect(v.here).toEqual(['k1', 'a1', 'mk']);
    expect(v.hook).toEqual(['Hook B:k1', 'Hook B:k2']);
    expect(v.all).toEqual(['Main:a1', 'Main:k1', "Main (Claude's version):kp", 'Hook B:a1', 'Hook B:k1', 'Hook B:k2']);
    expect(new Set(v.lines)).toEqual(new Set(['Main']));
    expect(v.every).toBe(ed.history.length);
  });
});
