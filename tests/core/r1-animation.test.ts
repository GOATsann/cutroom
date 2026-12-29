import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ANIMATION_SPEED_REFUSAL,
  CommandError,
  Editor,
  presetCurve,
  alphaMasterPath,
  animationMedia,
  exportAnimations,
  mediaFiles,
  validateProjectFile,
  type AnimationRecipe,
  type Author,
  type CommandBody,
  type Doc,
} from '../../src/core';
import { ScriptSession, projectInfo, type MediaHost } from '../../src/api/session';
import { EditorHost, applyCommit } from '../../src/agent/editorHost';
import { AgentService } from '../../src/agent/service';
import { TOOLS } from '../../src/agent/tools';
import { ANIMATION_GUIDE } from '../../src/agent/animationGuide';
import { CHAT_SYSTEM_PROMPT } from '../../src/agent/chat';
import { TaskRegistry } from '../../src/main/tasks';
import { secondsLeft, timeLeftLabel, activeTasks } from '../../src/shared/tasks';
import { AnimationRenders, RenderError, codeFailureText, keptRender, recipeKey, renderErrorText, titleSlug, type AnimationRenderTarget, type RenderJob } from '../../src/main/animation/renders';
import { animRequestAllowed, animRequestTarget, lockRenderSession, ANIM_CSP, DEAD_PROXY } from '../../src/main/animation/protocol';
import { listAssets, resolveAssets } from '../../src/main/animation/assets';
import { MasterEncoder, masterArgs } from '../../src/main/animation/master';
import { compileRecipe, esModule } from '../../src/renderer/anim/compile';
import { animationChange } from '../../src/renderer/src/components/AnimationTools';
import { animationStatusFrom, editedPlaceholder, staleRenders } from '../../src/renderer/src/animationClips';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, planRuns, type ExportOptions } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { colorReading } from '../../src/shared/colorMatrix';
import { needsRetimeCopy } from '../../src/shared/retime';

/**
 * Animation clips (the recipe on the media item, placeholders, the swap, the agent API and
 * the make_animation tool), the render queue (with a stand-in target), the locked page's scheme,
 * project files for animations, the ProRes copy and its alpha through a real export, and the Tasks list.
 * The render page itself (Remotion in Electron) is covered by tests/e2e/r1-animation.spec.ts.
 */

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const root = resolve(__dirname, '..', '..');
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-r1anim-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const CODE = `import { AbsoluteFill, useCurrentFrame } from 'remotion';
export default function Animation({ title }: { title: string }) {
  const frame = useCurrentFrame();
  return <AbsoluteFill style={{ opacity: frame / 30 }}>{title}</AbsoluteFill>;
}`;

function recipe(over: Partial<AnimationRecipe> = {}): AnimationRecipe {
  return { id: 'anim1', title: 'Exploded view', code: CODE, width: 1080, height: 1920, fps: 30, frames: 90, transparent: true, props: { title: 'Arduino Uno', labels: ['Chip', 'Port'] }, assets: ['media/uno.glb'], by: AGENT, ...over };
}

/** A 9:16 project with one video clip on V1 (10 s), as the person's footage. */
function project() {
  const ed = new Editor();
  const exec = (body: CommandBody, author: Author = USER, viaImport = false) => ed.apply(body, { author, baseVersion: ed.version, viaImport });
  exec({ type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
  exec({ type: 'addMedia', media: { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 10, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 }, proxy: null } });
  const v1 = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'c1', trackId: v1, mediaId: 'talk', start: 0, in: 0, out: 300 } });
  return { ed, exec, v1 };
}

function fakeHost(over: Partial<MediaHost> = {}): MediaHost {
  const no = async () => {
    throw new CommandError('Not here.');
  };
  return {
    probe: no,
    derive: no,
    importFile: no,
    checkAnimationAssets: async (paths) => {
      for (const p of paths) if (p.includes('missing')) throw new CommandError(`"${p}" is not in the project folder. Put the file there (for example in media/), then try again.`);
    },
    animationAssets: async () => [{ path: 'media/uno.glb', name: 'uno.glb', kind: 'model', sizeBytes: 1234 }],
    ...over,
  };
}

describe('the recipe on the media item, placeholders and the swap (core)', () => {
  it('a placeholder and its clip; the render takes its place on every clip as one undo step under the author', () => {
    const { ed, exec, v1 } = project();
    const ph = animationMedia(recipe(), 'ph1', '/p/media/animations/anim1-ph1.webm', true);
    expect(ph.probe.durationSec).toBe(3);
    exec({ type: 'batch', label: 'Added the animation "Exploded view"', commands: [{ type: 'addMedia', media: ph }, { type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } }] }, AGENT, true);
    // It moves and trims like any clip while it renders.
    exec({ type: 'trimClip', clipId: 'a1', edge: 'start', delta: 15 });
    exec({ type: 'addComment', comment: { id: 'k1', clipId: 'a1', at: 40, text: 'Bigger labels' } });
    const rendered = animationMedia(recipe(), 'r1', '/p/media/animations/exploded-view-abc.webm', false, 5000);
    const before = ed.history.length;
    ed.apply({ type: 'batch', label: 'Rendered the animation "Exploded view"', commands: [{ type: 'swapAnimation', fromMediaId: 'ph1', media: rendered }] }, { author: AGENT, baseVersion: ed.version, viaImport: true });
    expect(ed.history.length).toBe(before + 1);
    expect(ed.history.at(-1)).toMatchObject({ author: { kind: 'agent', name: 'Claude' }, summary: 'Rendered the animation "Exploded view"' });
    const clip = ed.doc.clips.find((c) => c.id === 'a1')!;
    expect(clip).toMatchObject({ mediaId: 'r1', start: 315, in: 15, out: 90 });
    expect(ed.doc.media.map((m) => m.id)).toEqual(['talk', 'r1']);
    expect(ed.doc.comments.map((c) => c.id)).toEqual(['k1']);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 'a1')!.mediaId).toBe('ph1');
    expect(ed.doc.media.find((m) => m.id === 'ph1')!.animation!.placeholder).toBe(true);
  });

  it('an edit to a longer animation grows a whole clip only into free time; a shorter one sends a comment past its end to History', () => {
    const { ed, exec, v1 } = project();
    const ph = animationMedia(recipe(), 'ph1', '/p/a.webm', true);
    exec({ type: 'addMedia', media: ph }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } });
    exec({ type: 'addClip', clip: { id: 'c2', trackId: v1, mediaId: 'talk', start: 420, in: 0, out: 30 } });
    exec({ type: 'swapAnimation', fromMediaId: 'ph1', media: animationMedia(recipe({ frames: 180 }), 'ph2', '/p/b.webm', true) });
    expect(ed.doc.clips.find((c) => c.id === 'a1')).toMatchObject({ mediaId: 'ph2', in: 0, out: 120 });
    exec({ type: 'addComment', comment: { id: 'k1', clipId: 'a1', at: 100, text: 'Hold here' } });
    exec({ type: 'swapAnimation', fromMediaId: 'ph2', media: animationMedia(recipe({ frames: 60 }), 'ph3', '/p/c.webm', true) });
    expect(ed.doc.clips.find((c) => c.id === 'a1')).toMatchObject({ in: 0, out: 60 });
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments.at(-1)).toMatchObject({ reason: 'cut-away', comment: { id: 'k1' } });
    expect(ed.history.at(-1)!.summary).toBe('Changed the animation "Exploded view" (it renders again)');
  });

  it('refuses a swap between different animations, onto media that is not an animation, or by an agent with a raw media item', () => {
    const { ed, exec } = project();
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'ph1', '/p/a.webm', true) }, AGENT, true);
    expect(() => exec({ type: 'swapAnimation', fromMediaId: 'ph1', media: animationMedia(recipe({ id: 'other' }), 'x', '/p/x.webm', false) })).toThrow(/different animation/);
    expect(() => exec({ type: 'swapAnimation', fromMediaId: 'talk', media: animationMedia(recipe(), 'x', '/p/x.webm', false) })).toThrow(/Only an animation/);
    expect(() => ed.apply({ type: 'swapAnimation', fromMediaId: 'ph1', media: animationMedia(recipe(), 'x', '/p/x.webm', false) }, { author: AGENT, baseVersion: ed.version })).toThrow(/media import/);
    expect(() => exec({ type: 'addMedia', media: animationMedia(recipe({ assets: ['../secret.glb'] }), 'y', '/p/y.webm', true) })).toThrow(/assets\[0\]/);
    expect(() => exec({ type: 'addMedia', media: { ...animationMedia(recipe(), 'z', '/p/z.webm', false), probe: { durationSec: 9, hasVideo: true, hasAudio: false } } })).toThrow(/does not last as long/);
  });

  it('an animation never plays backwards (a reversed copy has no see-through background)', () => {
    const { exec, v1 } = project();
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'r1', '/p/a.webm', false) }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'r1', start: 300, in: 0, out: 90 } });
    expect(() => exec({ type: 'reverseClip', clipId: 'a1', reverse: true })).toThrow("An animation can't play backwards. Ask Claude to make it run the other way.");
  });

  it('an animation takes 0.1x to 4x but no speed curve and nothing faster (a sped-up copy has no see-through background)', () => {
    const { ed, exec, v1 } = project();
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'ph1', '/p/a.webm', true) }, AGENT, true);
    exec({ type: 'addMedia', media: animationMedia(recipe({ id: 'b' }), 'r1', '/p/b.webm', false) }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a0', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } });
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'r1', start: 400, in: 0, out: 90 } });
    for (const id of ['a0', 'a1']) {
      expect(() => exec({ type: 'setSpeedCurve', clipId: id, curve: presetCurve('hero') })).toThrow(ANIMATION_SPEED_REFUSAL);
      expect(() => exec({ type: 'setClipSpeed', clipId: id, speed: 5 })).toThrow(ANIMATION_SPEED_REFUSAL);
    }
    exec({ type: 'setClipSpeed', clipId: 'a1', speed: 4 });
    exec({ type: 'setClipSpeed', clipId: 'a1', speed: 0.5 });
    const a1 = ed.doc.clips.find((c) => c.id === 'a1')!;
    expect(a1.speed).toBe(0.5);
    // It plays its own render (with its alpha) at any speed, never a sped-up copy.
    const media = ed.doc.media.find((m) => m.id === 'r1')!;
    expect(needsRetimeCopy({ ...a1, speed: 8, length: 12 }, media, 'video')).toBe(false);
    // Footage still can.
    exec({ type: 'setSpeedCurve', clipId: 'c1', curve: presetCurve('hero') });
    // A project file with a curved animation is refused with a reason.
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    const c1 = file.doc.clips.find((c: { id: string }) => c.id === 'c1');
    const bad = structuredClone(file);
    const b1 = bad.doc.clips.find((c: { id: string }) => c.id === 'a1');
    Object.assign(b1, { curve: c1.curve, length: 90, in: 0, out: 90 });
    delete b1.speed;
    expect(() => validateProjectFile(bad)).toThrow(/is an animation with a speed curve/);
  });

  it('the recipe saves and opens with the project; bad recipes in a file are refused with a reason', () => {
    const { ed, exec, v1 } = project();
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'ph1', '/p/a.webm', true) }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    const back = validateProjectFile(file);
    expect(back.doc.media[1].animation).toEqual({ recipe: recipe(), placeholder: true });
    const bad = structuredClone(file);
    bad.doc.media[1].animation.recipe.code = 'x'.repeat(100_001);
    expect(() => validateProjectFile(bad)).toThrow(/code is too long/);
    const bad2 = structuredClone(file);
    bad2.doc.media[1].animation.recipe.assets = ['/etc/passwd.png'];
    expect(() => validateProjectFile(bad2)).toThrow(/relative path/);
    const bad3 = structuredClone(file);
    bad3.doc.media[1].animation.recipe.props = { 'bad key': 'x' };
    expect(() => validateProjectFile(bad3)).toThrow(/not a usable name/);
  });

  it('the export reads the ProRes copy and leaves out what is still rendering, with a note', () => {
    const { ed, exec, v1 } = project();
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'ph1', '/p/a.webm', true) }, AGENT, true);
    exec({ type: 'addMedia', media: animationMedia(recipe({ id: 'b' }), 'r2', '/p/media/animations/b.webm', false) }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } });
    exec({ type: 'addClip', clip: { id: 'a2', trackId: v1, mediaId: 'r2', start: 390, in: 0, out: 90 } });
    expect(mediaFiles(ed.doc.media)).toEqual(['/p/media/talk.mp4', '/p/media/animations/b.webm', '/p/media/animations/b.mov']);
    const doc = structuredClone(ed.doc);
    expect(exportAnimations(doc)).toEqual(['An animation was still rendering, so it is not in this video.']);
    expect(doc.clips.map((c) => c.id)).toEqual(['c1', 'a2']);
    expect(doc.media.find((m) => m.id === 'r2')!.path).toBe('/p/media/animations/b.mov');
    expect(alphaMasterPath('/x/y.webm')).toBe('/x/y.mov');
  });
});

describe('the agent API and the make_animation tool', () => {
  it('makeAnimation: a placeholder clip on a new video track above the others, rendered after the commit', async () => {
    const { ed, v1 } = project();
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, fakeHost(), { projectId: 'p1' });
    const clip = (await s.call('makeAnimation', [{ title: 'Exploded view', code: CODE, start: '2s', duration: '3s', props: { title: 'Uno' }, assets: ['media/uno.glb'] }])) as { id: string; track: string; animation: { status: string; title: string; seconds: number } };
    expect(clip).toMatchObject({ track: 'V2', start: 60, end: 150, animation: { status: 'rendering', title: 'Exploded view', seconds: 3 } });
    const commit = s.finish('Added the animation "Exploded view"')!;
    expect(commit.animations).toHaveLength(1);
    expect(commit.viaImport).toBe(true);
    applyCommit(ed, { playhead: 0, selection: [], marks: { in: null, out: null } }, commit, 'p1');
    const m = ed.doc.media.find((x) => x.id === commit.animations![0])!;
    expect(m.animation).toMatchObject({ placeholder: true, recipe: { title: 'Exploded view', frames: 90, width: 1080, height: 1920, transparent: true, by: { name: 'Claude' } } });
    expect(m.path).toMatch(/^cutroom-placeholder:anim_[\w-]+\/media_[\w-]+$/);
    // The new track is above the footage's track (tracks are listed top first).
    const animTrack = ed.doc.clips.find((c) => c.mediaId === m.id)!.trackId;
    expect(ed.doc.tracks.findIndex((t) => t.id === animTrack)).toBeLessThan(ed.doc.tracks.findIndex((t) => t.id === v1));
  });

  it('editAnimation merges props and renders again in place; getAnimation has the code; plain refusals', async () => {
    const { ed, exec, v1 } = project();
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'r1', '/p/a.webm', false) }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'r1', start: 300, in: 0, out: 90 } });
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, fakeHost(), { projectId: 'p1' });
    expect(((await s.call('getAnimation', ['a1'])) as { code: string }).code).toBe(CODE);
    const out = (await s.call('editAnimation', ['a1', { props: { title: 'Uno R3' }, duration: '4s' }])) as { animation: { status: string; props: Record<string, unknown>; frames: number } };
    expect(out.animation).toMatchObject({ status: 'rendering', frames: 120, props: { title: 'Uno R3', labels: ['Chip', 'Port'] } });
    expect(s.finish()!.animations).toHaveLength(1);
    await expect(s.call('editAnimation', ['c1', { title: 'x' }])).rejects.toThrow(/not an animation/);
    await expect(s.call('makeAnimation', [{ title: 'X', code: CODE, start: 0, duration: '61s' }])).rejects.toThrow(/at most 60 seconds/);
    await expect(s.call('makeAnimation', [{ title: 'X', code: CODE, start: 0, duration: '2s', assets: ['media/missing.glb'] }])).rejects.toThrow(/not in the project folder/);
    await expect(s.call('makeAnimation', [{ title: 'X', start: 0, duration: '2s' }])).rejects.toThrow(/Code must be/);
    await expect(s.call('makeAnimation', [{ title: 'X', code: CODE, start: 0, duration: '2s', track: 'A1' }])).rejects.toThrow(/No track|video track/);
    expect(await s.call('animationAssets', [])).toEqual([{ path: 'media/uno.glb', name: 'uno.glb', kind: 'model', sizeBytes: 1234 }]);
    // The headless server (no animation functions) says where animations render.
    const headless = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, fakeHost({ animationAssets: undefined, checkAnimationAssets: undefined }), {});
    await expect(headless.call('makeAnimation', [{ title: 'X', code: CODE, start: 0, duration: '2s' }])).rejects.toThrow(/render in the Cutroom app/);
  });

  it('make_animation over the agent service: one undo step under the agent, and its render starts', async () => {
    const { ed } = project();
    const started: string[][] = [];
    const host = new EditorHost(ed, '/p/project.cutroom', fakeHost());
    (host as EditorHost & { renderAnimations(ids: string[]): void }).renderAnimations = (ids) => started.push(ids);
    const service = new AgentService(host, { workerPath: join(root, 'missing-worker.js') });
    const tool = TOOLS.find((t) => t.name === 'make_animation')!;
    const env = { service, author: () => AGENT, preview: async () => { throw new Error('no'); }, fps: async () => 30 };
    const r = await tool.run({ title: 'Exploded view', code: CODE, start: 0, duration: '3s' }, env);
    const body = JSON.parse((r.content[0] as { text: string }).text);
    expect(body.ok).toBe(true);
    expect(body.changes.join(' ')).toContain('Exploded view');
    expect(ed.history.at(-1)).toMatchObject({ author: { name: 'Claude' }, summary: 'Added the animation "Exploded view"' });
    expect(started).toHaveLength(1);
    // An edit by clip id, and a refusal that changes nothing.
    const clipId = body.clip.id as string;
    const edit = await tool.run({ clip: clipId, props: { title: 'New' } }, env);
    expect(JSON.parse((edit.content[0] as { text: string }).text).ok).toBe(true);
    const v = ed.version;
    const bad = await tool.run({ title: 'X', code: CODE, start: 0 }, env);
    expect(bad.isError).toBe(true);
    expect(JSON.parse((bad.content[0] as { text: string }).text).error).toMatch(/needs a duration.*Nothing was changed/);
    expect(ed.version).toBe(v);
  });

  it('the tool says what a render depends on: three.js, frame-exact time, the size, alpha rules and project models, with the kit names that exist (the craft is the skill animations: skills.test.ts)', () => {
    for (const w of ['three', 'useCurrentFrame', 'useVideoConfig', 'width x height', 'transparent', 'EMPTY', 'assets', 'useModel', 'modelParts', 'explode', 'toScreen', 'Scene3D', 'Math.random', 'keyframes']) expect(ANIMATION_GUIDE).toContain(w);
    const kit = readFileSync(join(root, 'src/renderer/anim/kit.tsx'), 'utf8');
    const exported = /return \{ ([\w, ]+) \};\s*\}\s*$/.exec(kit)![1].split(', ');
    for (const name of exported) expect(ANIMATION_GUIDE).toContain(name);
    expect(ANIMATION_GUIDE.length).toBeLessThan(4500);
    expect(CHAT_SYSTEM_PROMPT).toContain('make_animation');
    // The imports the guide allows are the ones the player answers.
    const player = readFileSync(join(root, 'src/renderer/anim/compile.ts'), 'utf8');
    for (const m of ["'react'", "'remotion'", "'@remotion/three'", "'@react-three/fiber'", "'three'", "'cutroom'"]) expect(player).toContain(m);
  });
});

describe('the recipe compiles only inside the render page, with only the allowed modules', () => {
  const modules = { react: esModule({ createElement: () => null }, { createElement: () => null }), remotion: esModule({ useCurrentFrame: () => 0 }) };
  const id = (c: string) => c;
  it('returns the default export', () => {
    const C = compileRecipe(`const { useCurrentFrame } = require('remotion'); exports.default = function A() { return useCurrentFrame(); };`, modules, id) as () => number;
    expect(C()).toBe(0);
  });
  it('refuses other modules and code without a component, in plain words', () => {
    expect(() => compileRecipe(`require('fs'); exports.default = () => null;`, modules, id)).toThrow(/imports "fs", which is not available/);
    expect(() => compileRecipe(`exports.x = 1;`, modules, id)).toThrow(/default export/);
    expect(() => compileRecipe(`whatever`, modules, () => { throw new Error('Unexpected token (1:3)'); })).toThrow(/does not compile: Unexpected token/);
  });
});

describe('the render session is locked', () => {
  it('everything goes to a dead proxy (loopback too), no permissions, no downloads, only its own scheme', async () => {
    const calls: unknown[] = [];
    let filter: ((d: { url: string }, cb: (r: { cancel: boolean }) => void) => void) | null = null;
    let perm: ((wc: unknown, p: string, cb: (g: boolean) => void) => void) | null = null;
    await lockRenderSession({
      setProxy: async (c) => void calls.push(c),
      setPermissionRequestHandler: (h) => void (perm = h),
      setPermissionCheckHandler: (h) => void calls.push(['check', h()]),
      webRequest: { onBeforeRequest: (l) => void (filter = l) },
      on: (_e, l) => {
        let prevented = false;
        l({ preventDefault: () => void (prevented = true) });
        calls.push(['download prevented', prevented]);
      },
    });
    expect(calls).toContainEqual({ proxyRules: DEAD_PROXY, proxyBypassRules: '<-loopback>' });
    expect(calls).toContainEqual(['check', false]);
    expect(calls).toContainEqual(['download prevented', true]);
    const answers: boolean[] = [];
    perm!(null, 'media', (g) => answers.push(g));
    const cancelled: boolean[] = [];
    filter!({ url: 'https://turn.example.com/' }, (r) => cancelled.push(r.cancel));
    filter!({ url: 'cutroom-anim://player/animation.html' }, (r) => cancelled.push(r.cancel));
    expect(answers).toEqual([false]);
    expect(cancelled).toEqual([true, false]);
  });
});

describe('the locked page reads only its bundle and this render\'s files', () => {
  const page = '/app/out/renderer';
  const assets = new Map([['media/uno.glb', '/proj/media/uno.glb']]);
  it('serves the page, its scripts and the named project files', () => {
    expect(animRequestTarget('cutroom-anim://player/animation.html', page, assets)).toEqual({ kind: 'page', path: '/app/out/renderer/animation.html' });
    expect(animRequestTarget('cutroom-anim://player/assets/animation-1a2b.js', page, assets)).toMatchObject({ kind: 'page' });
    expect(animRequestTarget('cutroom-anim://player/asset/media/uno.glb', page, assets)).toEqual({ kind: 'asset', file: '/proj/media/uno.glb' });
  });
  it('refuses the editor page, other files, other hosts, tricks and every other scheme', () => {
    for (const url of ['cutroom-anim://player/index.html', 'cutroom-anim://player/asset/media/other.glb', 'cutroom-anim://player/assets/../index.html', 'cutroom-anim://player/assets/%2e%2e/main/index.js', 'cutroom-anim://evil/animation.html', 'cutroom-anim://player/animation.html?x=1', 'cutroom-anim://player/asset/media%2Funo.glb/..', 'app://cutroom/index.html', 'not a url'])
      expect(animRequestTarget(url, page, assets)).toBeNull();
    for (const url of ['https://example.com/x', 'http://127.0.0.1:1234/', 'ws://localhost/', 'file:///etc/hosts', 'cutroom-media://x']) expect(animRequestAllowed(url)).toBe(false);
    for (const url of ['cutroom-anim://player/animation.html', 'blob:cutroom-anim://player/1', 'data:image/png;base64,AA']) expect(animRequestAllowed(url)).toBe(true);
    expect(ANIM_CSP).toContain("default-src 'none'");
    expect(ANIM_CSP).not.toMatch(/https?:|\*/);
    expect(ANIM_CSP).toContain("child-src 'none'");
    // One copy of the policy: the scheme sends it with every answer (none written by hand into the page).
    expect(readFileSync(join(root, 'src/renderer/animation.html'), 'utf8')).not.toContain('http-equiv');
    expect(readFileSync(join(root, 'src/main/animation/electronTarget.ts'), 'utf8')).toContain("'Content-Security-Policy': ANIM_CSP");
  });
});

describe('project files an animation may load', () => {
  it('in media/ (and a trusted folder): plain files only, never links or outside paths', async () => {
    const proj = join(dir, 'assets-proj');
    mkdirSync(join(proj, 'media', 'models'), { recursive: true });
    writeFileSync(join(proj, 'media', 'models', 'uno.glb'), 'glTF');
    writeFileSync(join(proj, 'notes.png'), 'png');
    writeFileSync(join(dir, 'outside.glb'), 'glTF');
    symlinkSync(join(dir, 'outside.glb'), join(proj, 'media', 'link.glb'));
    const inMedia = async (real: string) => real.includes(`${join('assets-proj', 'media')}`);
    const ok = await resolveAssets(proj, ['media/models/uno.glb'], inMedia);
    expect(ok[0]).toMatchObject({ path: 'media/models/uno.glb', sizeBytes: 4 });
    await expect(resolveAssets(proj, ['media/link.glb'], inMedia)).rejects.toThrow(/not a plain file/);
    await expect(resolveAssets(proj, ['notes.png'], inMedia)).rejects.toThrow(/not trusted/);
    await expect(resolveAssets(proj, ['media/none.glb'], inMedia)).rejects.toThrow(/not in the project folder/);
    await expect(resolveAssets(proj, ['../outside.glb'], inMedia)).rejects.toThrow(/must not use/);
    expect((await listAssets(proj, false)).map((a) => [a.path, a.kind])).toEqual([['media/models/uno.glb', 'model']]);
    expect((await listAssets(proj, true)).map((a) => a.path)).toEqual(['media/models/uno.glb', 'notes.png']);
  });
});

describe('Tasks', () => {
  it('rows with progress, time left, Cancel, Retry and Dismiss', () => {
    let now = 0;
    const cancelled: string[] = [];
    const retried: string[] = [];
    const t = new TaskRegistry({ now: () => now });
    const a = t.add({ kind: 'animation', title: 'Animation "Uno"', by: 'Claude', state: 'waiting', subject: 'ph1', cancel: () => cancelled.push('a'), retry: () => retried.push('a') });
    expect(t.get(a)).toMatchObject({ state: 'waiting', cancellable: true, progress: null, secondsLeft: null });
    now = 1000;
    t.update(a, { state: 'running', progress: 0 });
    now = 11_000;
    t.update(a, { progress: 0.25 });
    expect(t.get(a)!.secondsLeft).toBe(30);
    expect(activeTasks(t.list())).toBe(1);
    t.fail(a, 'The animation\'s code failed: boom');
    expect(t.get(a)).toMatchObject({ state: 'failed', retryable: true, cancellable: false, error: "The animation's code failed: boom" });
    expect(t.cancel(a)).toBe(false);
    expect(t.retry(a)).toBe(true);
    expect(retried).toEqual(['a']);
    expect(t.get(a)).toBeNull();
    const b = t.add({ kind: 'export', title: 'Export Trip.mp4', by: 'You', cancel: () => cancelled.push('b') });
    expect(t.cancel(b)).toBe(true);
    expect(cancelled).toEqual(['b']);
    const c = t.add({ kind: 'proxy', title: 'Preview copy of a.mov', by: 'Cutroom' });
    t.finish(c);
    expect(t.get(c)).toMatchObject({ state: 'done', progress: 1 });
    expect(t.dismiss(c)).toBe(true);
    expect(t.list()).toEqual([]);
  });
  it('time left in plain words', () => {
    expect(secondsLeft(0.01, 10_000)).toBeNull();
    expect(secondsLeft(0.5, 1000)).toBeNull();
    expect(secondsLeft(0.5, 10_000)).toBe(10);
    expect(timeLeftLabel(10)).toBe('10 s left');
    expect(timeLeftLabel(150)).toBe('3 min left');
    expect(timeLeftLabel(3900)).toBe('1 h 5 min left');
  });
});

describe('renders: one at a time, kept by content, landing as one undo step', () => {
  function setup(target: AnimationRenderTarget) {
    const proj = mkdtempSync(join(dir, 'proj-'));
    mkdirSync(join(proj, 'media'), { recursive: true });
    writeFileSync(join(proj, 'media', 'uno.glb'), 'glTF');
    const { ed, exec, v1 } = project();
    const view = { playhead: 0, selection: [], marks: { in: null, out: null } };
    exec({ type: 'addMedia', media: animationMedia(recipe(), 'ph1', join(proj, 'media', 'animations', 'p.webm'), true) }, AGENT, true);
    exec({ type: 'addClip', clip: { id: 'a1', trackId: v1, mediaId: 'ph1', start: 300, in: 0, out: 90 } });
    const tasks = new TaskRegistry();
    const granted: string[] = [];
    const at = { projectPath: join(proj, 'project.cutroom') };
    const renders = new AnimationRenders({
      snapshot: async () => ({ file: ed.toFile(), view, projectPath: at.projectPath, projectId: 'p1' }),
      commit: async (c) => applyCommit(ed, view, c, 'p1'),
      target,
      tasks,
      assetRule: () => async () => true,
      grant: async (p) => void granted.push(p),
      workDir: join(proj, '..', `${proj.split('/').pop()}-work`),
    });
    return { ed, renders, tasks, granted, proj, at };
  }
  const writing = (calls: RenderJob[]): AnimationRenderTarget => ({
    name: 'test',
    async render(job, io) {
      calls.push(job);
      io.progress(0.5);
      writeFileSync(job.webm, 'webm');
      writeFileSync(job.master, 'mov');
    },
  });

  it('renders, grants both files, and swaps the placeholder under the author; the same recipe again is not rendered again', async () => {
    const calls: RenderJob[] = [];
    const { ed, renders, tasks, granted } = setup(writing(calls));
    renders.render(['ph1'], () => ({ title: 'Exploded view', by: 'Claude' }));
    expect(tasks.list()[0]).toMatchObject({ kind: 'animation', by: 'Claude', state: 'waiting', subject: 'ph1' });
    await renders.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0].assets.map((a) => a.path)).toEqual(['media/uno.glb']);
    const m = ed.doc.media.find((x) => x.animation && !x.animation.placeholder)!;
    expect(m.path).toMatch(/exploded-view-[0-9a-f]{16}\.webm$/);
    expect(granted).toEqual([m.path, alphaMasterPath(m.path)]);
    expect(ed.doc.clips.find((c) => c.id === 'a1')!.mediaId).toBe(m.id);
    expect(ed.history.at(-1)).toMatchObject({ author: { name: 'Claude' }, summary: 'Rendered the animation "Exploded view"' });
    expect(tasks.list()[0]).toMatchObject({ state: 'done' });
    // Undo, then render again: the kept files are used at once.
    ed.undo({ author: USER, baseVersion: ed.version });
    renders.render(['ph1']);
    await renders.idle();
    expect(calls).toHaveLength(1);
    expect(ed.doc.clips.find((c) => c.id === 'a1')!.mediaId).not.toBe('ph1');
  });

  it('a failure is a red row with Retry and its message; Cancel stops it and the clip stays a placeholder', async () => {
    let fail = true;
    const { ed, renders, tasks } = setup({
      name: 'test',
      async render(job, io) {
        if (fail) throw new RenderError("The animation's code failed: labels is undefined");
        await new Promise<void>((_resolve, reject) => io.signal.addEventListener('abort', () => reject(new Error('Cancelled.'))));
        writeFileSync(job.webm, 'x');
      },
    });
    renders.render(['ph1']);
    await renders.idle();
    const row = tasks.list()[0];
    expect(row).toMatchObject({ state: 'failed', retryable: true, error: "The animation's code failed: labels is undefined" });
    fail = false;
    tasks.retry(row.id);
    for (let i = 0; i < 200 && tasks.list()[0]?.state !== 'running'; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(tasks.list()[0]).toMatchObject({ state: 'running' });
    expect(tasks.cancel(tasks.list()[0].id)).toBe(true);
    await renders.idle();
    expect(tasks.list()).toEqual([]);
    expect(ed.doc.media.find((m) => m.id === 'ph1')!.animation!.placeholder).toBe(true);
  });

  it('a Cancel before the target starts never reaches it', async () => {
    const calls: RenderJob[] = [];
    const { renders, tasks } = setup(writing(calls));
    renders.render(['ph1']);
    expect(tasks.cancel(tasks.list()[0].id)).toBe(true);
    await renders.idle();
    expect(calls).toHaveLength(0);
    expect(tasks.list()).toEqual([]);
  });

  it('a placeholder that leaves during its render: no Done row, nothing lands; agents read a failure with its reason', async () => {
    let release = () => undefined as void;
    let rendering = false;
    const { ed, renders, tasks } = setup({
      name: 'test',
      async render(job) {
        await new Promise<void>((r) => {
          release = r;
          rendering = true;
        });
        writeFileSync(job.webm, 'webm');
        writeFileSync(job.master, 'mov');
      },
    });
    renders.render(['ph1']);
    // Wait for the render itself (the row says "running" a few awaits earlier: a busy computer lost the race).
    for (let i = 0; i < 500 && !rendering; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(tasks.list()[0]?.state).toBe('running');
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    release();
    await renders.idle();
    expect(tasks.list()).toEqual([]);
    expect(ed.doc.media.some((m) => m.animation)).toBe(false);
  });

  it('a failed render is "failed" with its reason for agents, until it is tried again; raw system errors become a plain sentence', async () => {
    const { ed, renders } = setup({ name: 'test', render: async () => { throw new RenderError("The animation's code failed: x is not defined"); } });
    renders.render(['ph1']);
    await renders.idle();
    expect(renders.failures()).toEqual(new Map([['ph1', "The animation's code failed: x is not defined"]]));
    const info = projectInfo(ed.doc, 'p1:1', { playhead: 0, selection: [], marks: { in: null, out: null } }, renders.failures());
    expect(info.clips.find((c) => c.id === 'a1')!.animation).toMatchObject({ status: 'failed', error: "The animation's code failed: x is not defined" });
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, fakeHost(), { failures: renders.failures() });
    expect(await s.call('getAnimation', ['a1'])).toMatchObject({ status: 'failed', error: expect.stringContaining('x is not defined') });
    renders.cancelAll();
    expect(renders.failures().size).toBe(0);
    const err = Object.assign(new Error("ENOENT: no such file or directory, rename '/srv/elsewhere/secret/a.webm'"), { code: 'ENOENT' });
    expect(renderErrorText(err)).toBe('The animation could not be rendered. Try again.');
    // No WebGL (no GPU): the computer's graphics, not the code, in plain words.
    expect(codeFailureText('Error creating WebGL context.')).toMatch(/^This computer's graphics can't draw 3D animations here/);
    expect(codeFailureText('labels is undefined')).toBe("The animation's code failed: labels is undefined");
  });

  it('a project renamed during the render: the files go to its folder as it is when the render ends', async () => {
    const { ed, renders, proj, at } = setup({
      name: 'test',
      async render(job) {
        // The project folder is renamed while the animation renders.
        const moved = `${proj}-renamed`;
        renameSync(proj, moved);
        at.projectPath = join(moved, 'project.cutroom');
        writeFileSync(job.webm, 'webm');
        writeFileSync(job.master, 'mov');
      },
    });
    renders.render(['ph1']);
    await renders.idle();
    const m = ed.doc.media.find((x) => x.animation && !x.animation.placeholder)!;
    expect(m.path.startsWith(realpathSync(`${proj}-renamed`))).toBe(true);
    expect(existsSync(m.path) && existsSync(alphaMasterPath(m.path))).toBe(true);
  });

  it('a kept render that is a link is never used or granted (a shared project cannot point Cutroom at other files)', async () => {
    const folder = join(dir, 'kept');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(dir, 'secret.webm'), 'secret');
    writeFileSync(join(dir, 'secret.mov'), 'secret');
    symlinkSync(join(dir, 'secret.webm'), join(folder, 'x-1.webm'));
    symlinkSync(join(dir, 'secret.mov'), join(folder, 'x-1.mov'));
    expect(await keptRender(realpathSync(folder), 'x-1')).toBeNull();
    writeFileSync(join(folder, 'x-2.webm'), 'w');
    writeFileSync(join(folder, 'x-2.mov'), 'm');
    expect(await keptRender(realpathSync(folder), 'x-2')).toEqual({ webm: join(realpathSync(folder), 'x-2.webm'), master: join(realpathSync(folder), 'x-2.mov') });
  });

  it('the editor stops renders whose placeholder left the project', () => {
    const row = (subject: string, state: 'running' | 'failed') => ({ id: subject, kind: 'animation' as const, title: 'x', by: 'Claude', state, progress: 0.1, secondsLeft: null, cancellable: true, subject, startedAt: 1 });
    const media = [animationMedia(recipe(), 'ph1', 'cutroom-placeholder:a/ph1', true)];
    expect(staleRenders([row('ph1', 'running'), row('gone', 'running'), row('old', 'failed')], media)).toEqual(['gone']);
  });

  it('a placeholder undone before its turn is skipped', async () => {
    const calls: RenderJob[] = [];
    const { ed, renders, tasks } = setup(writing(calls));
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    renders.render(['ph1']);
    await renders.idle();
    expect(calls).toHaveLength(0);
    expect(tasks.list()).toEqual([]);
  });

  it('names: the hash follows everything that shapes the picture', () => {
    const a = recipeKey(recipe(), []);
    expect(recipeKey(recipe({ title: 'Other', by: USER }), [])).toBe(a);
    expect(recipeKey(recipe({ props: { title: 'x' } }), [])).not.toBe(a);
    expect(recipeKey(recipe(), [{ path: 'media/uno.glb', file: '/x', sizeBytes: 5 }])).not.toBe(a);
    expect(titleSlug('Exploded view: Arduino Uno!')).toBe('exploded-view-arduino-uno');
    expect(titleSlug('???')).toBe('animation');
  });
});

describe('the editor side', () => {
  it('Edit animation changes only what differs; the new placeholder goes to media/animations', () => {
    const r = recipe();
    expect(animationChange(r, 'Exploded view', 3, r.props)).toBeNull();
    expect(animationChange(r, ' New name ', 4, { ...r.props, title: 'Uno R3' })).toEqual({ title: 'New name', frames: 120, props: { title: 'Uno R3', labels: ['Chip', 'Port'] } });
    const m = animationMedia(r, 'r1', '/p/media/animations/a.webm', false);
    const next = editedPlaceholder(m, { frames: 60 }, USER);
    expect(next.animation).toMatchObject({ placeholder: true, recipe: { id: 'anim1', frames: 60, by: USER } });
    expect(next.path).toBe(`cutroom-placeholder:anim1/${next.id}`);
  });
  it('a placeholder shows its newest task: waiting, rendering with progress, failed with the reason, or not rendered', () => {
    const row = (o: object) => ({ id: 't', kind: 'animation' as const, title: 'x', by: 'Claude', state: 'running' as const, progress: 0.4, secondsLeft: null, cancellable: true, subject: 'ph1', startedAt: 1, ...o });
    expect(animationStatusFrom([], 'ph1')).toEqual({ state: 'idle', progress: null });
    expect(animationStatusFrom([row({})], 'ph1')).toEqual({ state: 'running', progress: 0.4 });
    expect(animationStatusFrom([row({ state: 'failed', error: 'boom', startedAt: 1 }), row({ id: 'u', state: 'waiting', progress: null, startedAt: 2 })], 'ph1')).toEqual({ state: 'waiting', progress: null });
    expect(animationStatusFrom([row({ state: 'failed', error: 'boom' })], 'ph1')).toEqual({ state: 'failed', progress: null, error: 'boom' });
  });
});

/**
 * The ProRes copy keeps its alpha through a real export (a short headless render, a few seconds).
 * Skipped without ffmpeg, and in quick runs (CUTROOM_QUICK_TESTS=1).
 */
const ffmpeg = findTool('ffmpeg');
describe.skipIf(!ffmpeg || process.env.CUTROOM_QUICK_TESTS === '1')('alpha through the export (heavy, under 30 s)', () => {
  const W = 48;
  const H = 32;
  const F = 30;
  const run = (args: string[]) => {
    const r = spawnSync(ffmpeg!, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-600)}`);
    return r.stdout as Buffer;
  };
  it('masterArgs: ProRes 4444 with 16-bit alpha, BT.709 tags', () => {
    const a = masterArgs({ width: 4, height: 2, fps: 29.97, pixFmt: 'rgba', out: '/x/y.mov' });
    expect(a.join(' ')).toContain('-c:v prores_ks -profile:v 4444 -alpha_bits 16');
    expect(a.join(' ')).toContain('-framerate 30000/1001');
    expect(a.at(-1)).toBe('file:/x/y.mov');
  });

  it('the animation lays over the footage: clear left, half see-through middle, solid right', async () => {
    const work = mkdtempSync(join(dir, 'alpha-'));
    // The footage: solid blue.
    const blue = join(work, 'blue.mp4');
    run(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x0000ff:s=${W}x${H}:r=${F}:d=1`, '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', blue]);
    // The render page's frames: red with alpha 0, 128 and 255 in three bands.
    const webm = join(work, 'anim.webm');
    writeFileSync(webm, 'stands in for the WebM the page wrote');
    const enc = new MasterEncoder(ffmpeg!, { width: W, height: H, fps: F, pixFmt: 'rgba', out: alphaMasterPath(webm) });
    const frame = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) frame.set([255, 0, 0, x < 16 ? 0 : x < 32 ? 128 : 255], (y * W + x) * 4);
    for (let i = 0; i < 15; i += 1) await enc.write(frame);
    await enc.finish();
    expect(existsSync(alphaMasterPath(webm))).toBe(true);
    // A project: the blue footage on V1, the animation (a rendered recipe) on V2 above it.
    const ed = new Editor();
    const exec = (body: CommandBody, author: Author = USER) => ed.apply(body, { author, baseVersion: ed.version, viaImport: true });
    exec({ type: 'setSettings', settings: { width: W, height: H, fps: F } });
    exec({ type: 'addMedia', media: { id: 'b', path: blue, name: 'blue.mp4', kind: 'video', probe: { durationSec: 1, hasVideo: true, hasAudio: false, width: W, height: H, fps: F }, proxy: null } });
    exec({ type: 'addMedia', media: animationMedia(recipe({ width: W, height: H, fps: F, frames: 15, assets: [] }), 'r', webm, false) }, AGENT);
    const v1 = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    exec({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: ed.doc.tracks.findIndex((t) => t.id === v1) });
    exec({ type: 'addClip', clip: { id: 'c1', trackId: v1, mediaId: 'b', start: 0, in: 0, out: 15 } });
    exec({ type: 'addClip', clip: { id: 'a1', trackId: 'v2', mediaId: 'r', start: 0, in: 0, out: 15 } });
    exec({ type: 'setClipAdjust', clipId: 'a1', filter: 'warm' }); // a look on the animation keeps its alpha
    const doc: Doc = structuredClone(ed.doc);
    expect(exportAnimations(doc)).toEqual([]);
    const out = join(work, 'out.mp4');
    const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: F, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
    const workDir = join(work, 'w');
    mkdirSync(workDir);
    const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, colorIn: new Map([['r', colorReading({ matrix: 'bt709', range: 'tv' })], ['b', colorReading({ matrix: 'bt709', range: 'tv' })]]) }, out);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    for (const step of planRuns(plan)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      run(step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')));
    }
    const raw = run(['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const px = (x: number) => [...raw.subarray((16 * W + x) * 3, (16 * W + x) * 3 + 3)];
    const [left, middle, right] = [px(6), px(24), px(42)];
    // Clear: the footage. Solid: the animation (warmed). Half: both.
    expect(left[2]).toBeGreaterThan(200);
    expect(left[0]).toBeLessThan(40);
    expect(right[0]).toBeGreaterThan(200);
    expect(right[2]).toBeLessThan(60);
    expect(middle[0]).toBeGreaterThan(90);
    expect(middle[0]).toBeLessThan(170);
    expect(middle[2]).toBeGreaterThan(80);
    expect(middle[2]).toBeLessThan(170);
  }, 30_000);
});
