import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService } from '../../src/agent/service';
import { editAuthor } from '../../src/core';
import { EditorHost } from '../../src/agent/editorHost';
import { AGENT, USER, media, newProjectEditor, run } from './helpers';
import { buildSandboxWorker } from './workerBuild';
import { API_DOCS } from '../../src/api/apiDocs.generated';
import type { MediaHost } from '../../src/api/session';

let workerPath = '';
let cleanup = () => {};
beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
});
afterAll(() => cleanup());

function host() {
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  run(ed, { type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 30, text: 'Cut the first second' } });
  return new EditorHost(ed);
}

describe('AgentService: read, run, commit', () => {
  it('read_project gives the version, open comments and recent history', async () => {
    const h = host();
    const p = await new AgentService(h, { workerPath }).readProject();
    expect(p.version).toBe(`p_test:${h.editor.version}`);
    expect(p.comments).toEqual([expect.objectContaining({ id: 'k1', at: 30, text: 'Cut the first second', author: 'You' })]);
    expect(p.history.at(-1)!.summary).toContain('Commented');
  });

  it('runs a script as one undo step by the agent, with the changes listed', async () => {
    const h = host();
    const svc = new AgentService(h, { workerPath });
    const v0 = h.editor.version;
    const r = await svc.runScript(
      {
        version: `p_test:${v0}`,
        description: 'Did the open comment',
        code: `const [a] = await cutroom.split('c1', '1s');
               await cutroom.remove(a, { ripple: true });
               for (const c of await cutroom.comments.list()) await cutroom.comments.resolve(c, 'Cut the first second.');
               await cutroom.view.setPlayhead(0);
               console.log('done');
               return 'ok';`,
      },
      AGENT,
    );
    expect(r).toMatchObject({ ok: true, version: `p_test:${v0 + 1}`, value: 'ok', logs: ['done'] });
    if (!r.ok) return;
    expect(r.changes.length).toBe(3);
    expect(h.editor.history.at(-1)).toMatchObject({ summary: 'Did the open comment', author: AGENT });
    expect(h.editor.doc.comments).toHaveLength(0);
    expect(h.editor.doc.archivedComments.at(-1)).toMatchObject({ reason: 'resolved', note: 'Cut the first second.' });
    h.editor.undo({ author: USER, baseVersion: h.editor.version });
    expect(h.editor.doc.clips).toHaveLength(1);
    expect(h.editor.doc.comments).toHaveLength(1);
  });

  it('refuses a script written for an old version before running it', async () => {
    const h = host();
    const svc = new AgentService(h, { workerPath });
    const r = await svc.runScript({ version: `p_test:${h.editor.version - 1}`, code: `await cutroom.remove('c1');` }, AGENT);
    expect(r).toMatchObject({ ok: false, stale: true, version: `p_test:${h.editor.version}` });
    if (!r.ok) expect(r.error).toMatch(/read_project/);
    expect(h.editor.doc.clips).toHaveLength(1);
  });

  it('refuses the commit when someone edited while the script ran', async () => {
    const h = host();
    const commit = h.commit.bind(h);
    // The user changes the project just before the script's result arrives.
    h.commit = async (c) => {
      run(h.editor, { type: 'setClipAudio', clipId: 'c1', volume: 0.5 });
      return commit(c);
    };
    const r = await new AgentService(h, { workerPath }).runScript({ version: `p_test:${h.editor.version}`, code: `await cutroom.remove('c1');` }, AGENT);
    expect(r).toMatchObject({ ok: false, stale: true });
    expect(h.editor.doc.clips).toHaveLength(1);
    expect(h.editor.history.at(-1)!.author).toEqual(USER);
  });

  it('a failing script changes nothing and says why', async () => {
    const h = host();
    const v0 = h.editor.version;
    const r = await new AgentService(h, { workerPath }).runScript({ version: `p_test:${v0}`, code: `await cutroom.remove('c1');\nthrow new Error('changed my mind');` }, AGENT);
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toBe('Error: changed my mind (script line 2) Nothing was changed.');
    expect(h.editor.version).toBe(v0);
  });

  it('runs scripts one at a time: the second sees the first as a new version and is refused', async () => {
    const h = host();
    const svc = new AgentService(h, { workerPath });
    const v0 = h.editor.version;
    const [a, b] = await Promise.all([
      svc.runScript({ version: `p_test:${v0}`, code: `await cutroom.setAudio('c1', { volume: 0.8 });` }, AGENT),
      svc.runScript({ version: `p_test:${v0}`, code: `await cutroom.setAudio('c1', { volume: 0.2 });` }, { kind: 'agent', name: 'Other agent' }),
    ]);
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: false, stale: true });
    expect(h.editor.doc.clips[0].volume).toBe(0.8);
  });

  it('a version token from another project is refused, even with the same number', async () => {
    const h = host();
    const r = await new AgentService(h, { workerPath }).runScript({ version: `p_other:${h.editor.version}`, code: `await cutroom.remove('c1');` }, AGENT);
    expect(r).toMatchObject({ ok: false, stale: true });
    if (!r.ok) expect(r.error).toMatch(/different project/);
    expect(h.editor.doc.clips).toHaveLength(1);
    // And at commit time: the project changed under the script (window closed, another opened).
    const h2 = host();
    const commit = h2.commit.bind(h2);
    h2.commit = async (c) => {
      h2.projectId = 'p_new';
      return commit(c);
    };
    const r2 = await new AgentService(h2, { workerPath }).runScript({ version: `p_test:${h2.editor.version}`, code: `await cutroom.remove('c1');` }, AGENT);
    expect(r2).toMatchObject({ ok: false, stale: true });
    expect(h2.editor.doc.clips).toHaveLength(1);
  });

  it('the version must be a token from read_project', async () => {
    const h = host();
    const r = await new AgentService(h, { workerPath }).runScript({ version: 7 as unknown as string, code: `return 1;` }, AGENT);
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/version token/);
  });

  it('previews render one at a time, and more than two waiting are refused', async () => {
    const h = host();
    const svc = new AgentService(h, { workerPath });
    let running = 0;
    let most = 0;
    const slow = () => async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 30));
      running -= 1;
      return { path: '/x.mp4', from: 0, to: 1, seconds: 0, frames: [], notes: [] };
    };
    const a = svc.preview(slow());
    const b = svc.preview(slow());
    await expect(svc.preview(slow())).rejects.toThrow(/waiting/);
    await Promise.all([a, b]);
    expect(most).toBe(1);
  });

  it('every api_docs example runs, in order, against a small project (the docs cannot drift)', async () => {
    // @ts-expect-error plain .mjs script without types
    const { exampleScripts } = await import('../../scripts/gen-api-docs.mjs');
    const scripts: string[] = exampleScripts(API_DOCS);
    expect(scripts.length).toBeGreaterThanOrEqual(8);
    const ed = newProjectEditor();
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run(ed, { type: 'addMedia', media: media('m1') });
    run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
    run(ed, { type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 100, text: 'Add a caption' } });
    const host: MediaHost = {
      probe: async () => media('m1').probe,
      derive: async (m) => ({ path: `/p/media/derived/${m.id}-denoise.mp4`, name: 'denoised.mp4', kind: 'video', probe: m.probe }),
      importFile: async () => {
        throw new Error('not in this test');
      },
      prepareDerive: async () => undefined,
      listFolder: async () => [{ path: 'media/extra.mp4', name: 'extra.mp4', kind: 'video', durationSec: 3, inProject: false }],
    };
    const h = new EditorHost(ed, '/p/project.cutroom.json', host);
    const svc = new AgentService(h, { workerPath });
    for (const [i, code] of scripts.entries()) {
      // Give the background job a moment before the "later script" example.
      if (code.includes('useJob')) await expect.poll(() => svc.jobs.list('docs', 'p_test')[0]?.status).toBe('done');
      const p = await svc.readProject('docs');
      const r = await svc.runScript({ version: p.version, code }, AGENT, undefined, 'docs');
      expect(r.ok, `example ${i + 1} failed: ${(r as { error?: string }).error}\n${code}`).toBe(true);
    }
    expect(ed.doc.comments).toHaveLength(0);
    // Edits stay on the clip. Only the "put a file on the timeline" example makes a video track, with its one clip.
    const added = ed.doc.tracks.filter((t) => t.kind === 'video' && t.id !== v.id);
    expect(added).toHaveLength(1);
    expect(ed.doc.clips.filter((c) => c.trackId === added[0].id).map((c) => [c.mediaId, c.start])).toEqual([['m1', ed.doc.settings.fps]]);
    const derived = ed.doc.clips.filter((c) => c.mediaId && c.mediaId !== 'm1');
    expect(derived).toHaveLength(1);
    // The intro's edits are marked with the agent; the example's resetEdit took its look back off.
    const intro = ed.doc.clips.find((c) => editAuthor(c, 'transitionIn'))!;
    for (const k of ['transitionIn', 'volume', 'fades'] as const) expect(editAuthor(intro, k)?.name).toBe(AGENT.name);
    expect(editAuthor(intro, 'look')).toBeUndefined();
    expect(intro.adjust).toBeUndefined();
    // The range edit examples left bands on the clip, by the agent, without splitting it.
    const parts = ed.doc.clips.flatMap((c) => c.rangeEdits ?? []);
    expect(new Set(parts.map((r) => r.edit))).toEqual(new Set(['look', 'volume']));
    expect(parts.every((r) => r.by.name === AGENT.name)).toBe(true);
    // The keyframes example animated the clip (position and volume), under the agent's name.
    const animated = ed.doc.clips.find((c) => c.keyframes)!;
    expect(Object.keys(animated.keyframes!).sort()).toEqual(['scale', 'volume', 'x', 'y']);
    expect(editAuthor(animated, 'position')?.name).toBe(AGENT.name);
  });
});
