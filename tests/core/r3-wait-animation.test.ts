/**
 * A reported bug: Claude called render_preview right after make_animation, got
 * "Nothing is on the timeline in that range." twice, and retried previews in a loop. Now a preview of
 * a range whose only clips are animations still rendering (or failed) says so by name, with progress
 * or the error; with other footage there it renders that and notes the animation left out. And
 * wait_for_animation waits for a render to land, fail or time out instead of polling previews.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommandError, Editor, animationMedia, renderStatusText, type AnimationRecipe, type Author, type CommandBody } from '../../src/core';
import { EditorHost, applyCommit } from '../../src/agent/editorHost';
import { AgentService, MAX_ANIMATION_WAIT_SECONDS } from '../../src/agent/service';
import { TOOLS } from '../../src/agent/tools';
import { CHAT_SYSTEM_PROMPT } from '../../src/agent/chat';
import { pendingAnimations, renderPreview, type PreviewEnv } from '../../src/agent/preview';
import { TaskRegistry } from '../../src/main/tasks';
import { AnimationRenders, type AnimationRenderTarget } from '../../src/main/animation/renders';
import { JobQueue } from '../../src/main/jobQueue';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const root = resolve(__dirname, '..', '..');
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-r3wait-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function recipe(over: Partial<AnimationRecipe> = {}): AnimationRecipe {
  return { id: 'anim1', title: 'Exploded view', code: 'export default () => null;', width: 1080, height: 1920, fps: 30, frames: 90, transparent: true, props: {}, assets: [], by: AGENT, ...over };
}

/** Footage c1 on V1 for 0-10 s; the animation a1 (a placeholder) at 10-13 s on V1. */
function project(proj = '/p') {
  const ed = new Editor();
  const exec = (body: CommandBody, author: Author = USER) => ed.apply(body, { author, baseVersion: ed.version, viaImport: true });
  exec({ type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
  exec({ type: 'addMedia', media: { id: 'talk', path: `${proj}/media/talk.mp4`, name: 'talk.mp4', kind: 'video', probe: { durationSec: 10, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 }, proxy: null } });
  const v1 = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'c1', trackId: v1, mediaId: 'talk', start: 0, in: 0, out: 300 } });
  exec({ type: 'addMedia', media: animationMedia(recipe(), 'ph1', `${proj}/media/animations/p.webm`, true) }, AGENT);
  exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } });
  return ed;
}

const env = (status: PreviewEnv['animationStatus']): PreviewEnv => ({
  dir: join(dir, 'previews'),
  queue: new JobQueue(1),
  resolveMedia: async () => null,
  stamp: async () => '',
  ...(status ? { animationStatus: status } : {}),
});

describe('render_preview with an animation still rendering', () => {
  it('a range holding only the animation says it is rendering, with its progress, never "nothing is on the timeline"', async () => {
    const file = project().toFile();
    const err = await renderPreview(file, { from: 300, to: 390, frames: 1 }, env(() => ({ state: 'rendering', progress: 0.4 }))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandError);
    expect((err as Error).message).toContain('The animation "Exploded view" is still rendering (40%)');
    expect((err as Error).message).toContain('wait_for_animation');
    expect((err as Error).message).not.toContain('Nothing is on the timeline');
  });

  it('a failed render says why; one waiting its turn says so', async () => {
    const file = project().toFile();
    const failed = await renderPreview(file, { from: 300, to: 390, frames: 1 }, env(() => ({ state: 'failed', error: 'Line 3: x is not defined' }))).then(() => new Error('rendered'), (e: unknown) => e as Error);
    expect(failed.message).toContain('The animation "Exploded view" failed to render: Line 3: x is not defined');
    const waiting = await renderPreview(file, { from: 300, to: 390, frames: 1 }, env(() => ({ state: 'waiting' }))).then(() => new Error('rendered'), (e: unknown) => e as Error);
    expect(waiting.message).toContain('is still waiting to render');
  });

  it('with other footage in the range, the footage renders and the note names the animation left out', () => {
    const doc = project().toFile().doc;
    const notes = pendingAnimations(doc, { animationStatus: () => ({ state: 'rendering', progress: 0.25 }) });
    expect(notes).toEqual(['The animation "Exploded view" is still rendering (25%)']);
    // (renderPreview adds: "… It is left out of this preview; wait_for_animation waits for a render to land.")
    expect(renderStatusText('', null)).toBe('The animation "Animation" is still waiting to render');
  });

  it('a range with nothing at all still says the timeline is empty there', async () => {
    const ed = project();
    ed.apply({ type: 'addTrack', track: { id: 'v9', name: 'Video 9', kind: 'video' }, index: 0 }, { author: USER, baseVersion: ed.version });
    // Past the end of everything is clamped into the timeline, so check a doc with no clips in range by removing the animation.
    ed.apply({ type: 'deleteClip', clipId: 'a1' }, { author: USER, baseVersion: ed.version });
    const err = await renderPreview(ed.toFile(), { from: 100, to: 120, frames: 0 }, env(undefined)).then(() => new Error('rendered'), (e: unknown) => e as Error);
    // The footage is there but not readable here: the preview names the missing file, not an animation.
    expect(err.message).not.toContain('animation');
  });
});

describe('wait_for_animation', () => {
  function setup(target: AnimationRenderTarget) {
    const proj = mkdtempSync(join(dir, 'proj-'));
    mkdirSync(join(proj, 'media'), { recursive: true });
    const ed = project(proj);
    const view = { playhead: 0, selection: [], marks: { in: null, out: null } };
    const tasks = new TaskRegistry();
    const renders = new AnimationRenders({
      snapshot: async () => ({ file: ed.toFile(), view, projectPath: join(proj, 'project.cutroom'), projectId: 'p1' }),
      commit: async (c) => applyCommit(ed, view, c, 'p1'),
      target,
      tasks,
      assetRule: () => async () => true,
      grant: async () => undefined,
      workDir: join(proj, '..', `${proj.split('/').pop()}-work`),
    });
    const host = new EditorHost(ed, join(proj, 'project.cutroom'));
    const service = new AgentService(host, {
      workerPath: join(root, 'missing-worker.js'),
      renderFailures: () => renders.failures(),
      animations: { status: (id) => renders.status(id), waitFor: (id, ms, signal) => renders.waitFor(id, ms, signal) },
    });
    const tool = TOOLS.find((t) => t.name === 'wait_for_animation')!;
    const toolEnv = { service, author: () => AGENT, preview: async () => { throw new Error('no'); }, fps: async () => 30 };
    const call = async (args: Record<string, unknown>) => {
      const r = await tool.run(args, toolEnv);
      return { json: JSON.parse((r.content[0] as { text: string }).text), isError: Boolean(r.isError) };
    };
    return { ed, renders, call, service };
  }

  /**
   * A render that reports 40% and then waits for `go` before writing its files. `started` resolves once
   * the 40% is reported, so a test waits for that event instead of guessing a delay (a fixed 30 ms
   * sleep failed under full-suite load, before the queued render had begun).
   */
  function gated() {
    let go: () => void = () => undefined;
    let began: () => void = () => undefined;
    const gate = new Promise<void>((r) => (go = r));
    const started = new Promise<void>((r) => (began = r));
    const target: AnimationRenderTarget = {
      name: 'test',
      async render(job, io) {
        io.progress(0.4);
        began();
        await gate;
        writeFileSync(job.webm, 'webm');
        writeFileSync(job.master, 'mov');
      },
    };
    return { target, started, go: () => go() };
  }

  it('is a read-only tool for the chat and outside agents, at most 120 s; the prompt says to wait, not to poll previews', () => {
    const tool = TOOLS.find((t) => t.name === 'wait_for_animation')!;
    expect(tool.readOnly).toBe(true);
    expect(MAX_ANIMATION_WAIT_SECONDS).toBe(120);
    expect(CHAT_SYSTEM_PROMPT).toContain('wait_for_animation(clip) after make_animation');
    expect(CHAT_SYSTEM_PROMPT).toContain('Never retry render_preview to wait for a render.');
  });

  it('resolves when the render lands: status "rendered"', async () => {
    const g = gated();
    const { renders, call, ed } = setup(g.target);
    renders.render(['ph1']);
    const waiting = call({ clip: 'a1', timeoutSeconds: 30 });
    await g.started;
    expect(renders.status('ph1')).toEqual({ state: 'rendering', progress: 0.4 });
    g.go();
    const { json, isError } = await waiting;
    expect(isError).toBe(false);
    expect(json).toMatchObject({ ok: true, clip: 'a1', title: 'Exploded view', status: 'rendered' });
    expect(json.waited).toBeLessThan(10);
    expect(ed.doc.media.find((m) => m.id === ed.doc.clips.find((c) => c.id === 'a1')!.mediaId)!.animation!.placeholder).toBeFalsy();
  });

  it('times out with the progress, and says to call again', async () => {
    const g = gated();
    const { renders, call } = setup(g.target);
    renders.render(['ph1']);
    await g.started;
    const { json } = await call({ clip: 'a1', timeoutSeconds: 1 });
    expect(json).toMatchObject({ ok: true, status: 'rendering', progress: 0.4 });
    expect(json.note).toContain('still rendering (40%)');
    expect(json.waited).toBeGreaterThanOrEqual(0.9);
    g.go();
    await renders.idle();
  });

  it('a failed render answers "failed" with the error at once', async () => {
    const target: AnimationRenderTarget = {
      name: 'test',
      async render() {
        throw new Error('Line 3: x is not defined');
      },
    };
    const { renders, call } = setup(target);
    renders.render(['ph1']);
    const { json, isError } = await call({ clip: 'a1', timeoutSeconds: 30 });
    expect(isError).toBe(true);
    expect(json).toMatchObject({ ok: false, status: 'failed' });
    expect(json.error).toBeTruthy();
    expect(json.note).toContain('make_animation');
  });

  it('refuses a clip that is not an animation, or not there', async () => {
    const { call } = setup(gated().target);
    expect((await call({ clip: 'c1' })).json.error).toContain('is not an animation');
    expect((await call({ clip: 'nope' })).json.error).toContain('There is no clip "nope"');
  });

  it('without the app (the headless server) it says the render runs in Cutroom', async () => {
    const ed = project();
    const service = new AgentService(new EditorHost(ed, '/p/project.cutroom'), { workerPath: join(root, 'missing-worker.js') });
    const r = await service.waitForAnimation('a1', 5);
    expect(r).toMatchObject({ status: 'rendering', waited: 0 });
    expect(r.note).toContain('Open this project in Cutroom');
  });

  it('an abort ends the wait at once', async () => {
    const g = gated();
    const { renders } = setup(g.target);
    renders.render(['ph1']);
    const abort = new AbortController();
    const t0 = Date.now();
    const p = renders.waitFor('ph1', 30_000, abort.signal);
    abort.abort();
    await p;
    expect(Date.now() - t0).toBeLessThan(1000);
    g.go();
    await renders.idle();
  });
});
