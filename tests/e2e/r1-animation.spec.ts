import { spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { animationMedia, type AnimationRecipe, type Author } from '../../src/core';
import { applyAsAgent, dismissToasts, doc, expect, exportAsPreviewed, makeTalkProject, meanDiff, openSaved, previewRgb, seekTo, shot, stubDialogs, test, tmpDir, waitForVideo, type Launched } from './helpers';

/**
 * Animation clips, placeholders and the Tasks panel. The first
 * use case: "Make an exploded view of an Arduino Uno here" in the chat (mocked: it calls
 * make_animation with an exploded view of a project model). The placeholder lands at once with its
 * progress, can be moved and trimmed while it renders, and the see-through render replaces it in place
 * as one undo step under Claude. The export overlays it with its alpha, and matches the preview
 * (the same-path check). A failing recipe turns red with Retry and the error in plain words; Edit
 * animation renders again. The render page reaches no network and no files. Tasks lists the jobs.
 *
 * Renders run in the real locked page (Remotion's web renderer in Electron); each animation here is
 * short (3 s at 1280x720) so a render takes seconds.
 */

const CLAUDE: Author = { kind: 'agent', name: 'Claude', session: 'chat' };
type Media = { id: string; path: string; name: string; kind: string; animation?: { placeholder?: boolean; recipe: AnimationRecipe } };
const mediaOf = async (page: Page) => (await doc(page)).media as unknown as Media[];
const animClip = async (page: Page) => {
  const d = await doc(page);
  const m = (d.media as unknown as Media[]).find((x) => x.animation);
  return { media: m, clip: m ? d.clips.find((c) => c.mediaId === m.id) : undefined };
};

/**
 * A small glTF model with its buffer inside: a board and three parts on it (each its own mesh with
 * a name), like an Arduino seen as boxes. Enough for modelParts and explode to have parts to move.
 */
function boardGltf(): string {
  // One unit cube (24 vertices, 36 indices), drawn four times with different sizes and places.
  const p: number[] = [];
  const idx: number[] = [];
  const faces = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
  ];
  for (const [n, u, v] of faces) {
    const base = p.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) for (let k = 0; k < 3; k += 1) p.push(0.5 * (n[k] + a * u[k] + b * v[k]));
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const pos = Buffer.from(new Float32Array(p).buffer);
  const ind = Buffer.from(new Uint16Array(idx).buffer);
  const buf = Buffer.concat([pos, ind]);
  const node = (name: string, t: number[], s: number[], m: number) => ({ name, mesh: 0, translation: t, scale: s, extras: { material: m } });
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1, 2, 3] }],
    nodes: [node('Board', [0, 0, 0], [3, 0.1, 2], 0), node('Chip', [0.3, 0.2, 0], [1, 0.2, 0.4], 1), node('USB port', [-1.2, 0.3, 0.5], [0.6, 0.5, 0.5], 1), node('Headers', [0, 0.25, -0.8], [2.4, 0.3, 0.15], 1)],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.1, 0.45, 0.6, 1], metallicFactor: 0.1, roughnessFactor: 0.7 } }],
    buffers: [{ byteLength: buf.length, uri: `data:application/octet-stream;base64,${buf.toString('base64')}` }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.length, target: 34962 },
      { buffer: 0, byteOffset: pos.length, byteLength: ind.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: p.length / 3, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      { bufferView: 1, componentType: 5123, count: idx.length, type: 'SCALAR' },
    ],
  };
  return JSON.stringify(gltf);
}

const probeJson = (file: string, entries: string) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'json', file], { timeout: 60_000 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return JSON.parse(String(r.stdout)) as { streams: Record<string, unknown>[]; format?: Record<string, unknown> };
};

/** The 1-pixel RGB of a frame of a file, at (x, y), decoded with ffmpeg. */
function filePixel(file: string, frame: number, x: number, y: number, decoder: string[] = []): number[] {
  const r = spawnSync('ffmpeg', ['-v', 'error', ...decoder, '-i', file, '-vf', `select=eq(n\\,${frame}),crop=2:2:${x}:${y},format=rgba`, '-frames:v', '1', '-f', 'rawvideo', '-'], { timeout: 60_000 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return [...(r.stdout as Buffer).subarray(0, 4)];
}

async function waitRendered(page: Page, timeout = 120_000) {
  // A rendered animation's media has its recipe and no placeholder flag (the key is left out, not false).
  await expect
    .poll(async () => {
      const m = (await animClip(page)).media;
      return Boolean(m?.animation) && !m!.animation!.placeholder;
    }, { timeout })
    .toBe(true);
}

test.describe.configure({ timeout: 300_000 });

/**
 * WebGL for the 3D renders. The Linux test machine runs under xvfb with no GPU, where Chromium
 * blocklists WebGL ("Error creating WebGL context"); there the tests allow its software WebGL
 * (SwiftShader), which draws the real three.js scene on the CPU. The app never sets this switch: the
 * render page runs a model's code, and software WebGL is not for untrusted pages on people's computers.
 */
const GL_ARGS = process.platform === 'linux' ? ['--enable-unsafe-swiftshader'] : [];

test('the exploded view from the chat: placeholder at once, editable while it renders, the see-through render in place, export = preview', async () => {
  const { path, dir, clips } = await makeTalkProject('r1-exploded', () => undefined);
  writeFileSync(join(dir, 'media', 'board.gltf'), boardGltf());
  const l = await openSaved('r1-exploded', path, clips, { chat: 'open', args: GL_ARGS });
  const { page } = l;
  await seekTo(page, 30);
  await page.getByTestId('chat-input').fill('Make an exploded view of media/board.gltf here');
  await page.getByTestId('chat-input').press('Enter');

  // The placeholder lands at once on a new track at the playhead, with its progress.
  const ph = page.getByTestId('animation-placeholder');
  await expect(ph).toBeVisible({ timeout: 30_000 });
  await expect(ph).toHaveAttribute('data-state', /waiting|running|idle/);
  const before = await animClip(page);
  expect(before.media?.animation?.placeholder).toBe(true);
  expect(before.clip).toMatchObject({ start: 30, in: 0, out: 90 });
  expect(before.media!.animation!.recipe).toMatchObject({ title: 'Exploded view', assets: ['media/board.gltf'], transparent: true, by: { name: 'Claude' } });
  await shot(page, 'r1-placeholder');

  // Tasks: in the rail with a count; the row says who started it, its progress and Cancel.
  await expect(page.getByTestId('rail-tasks-count')).toBeVisible();
  await page.getByTestId('rail-tasks').click();
  const row = page.locator('[data-testid=task-row][data-kind=animation]').first();
  await expect(row).toContainText('Exploded view');
  await expect(row).toContainText('Started by Claude');
  await expect(row.getByTestId('task-cancel')).toBeVisible();
  await shot(page, 'r1-tasks');

  // It moves and trims like any clip while it renders (the test hook applies the same commands a drag does).
  await page.locator(`[data-testid=clip][data-clip-id="${before.clip!.id}"]`).click();
  const pc = (await doc(page)).clips.find((c) => c.id === before.clip!.id)!;
  expect(await applyAsAgent(page, { type: 'moveClip', clipId: pc.id, trackId: pc.trackId, start: 15 })).toBeNull();
  expect(await applyAsAgent(page, { type: 'trimClip', clipId: pc.id, edge: 'end', delta: -15 })).toBeNull();
  expect((await doc(page)).clips.find((c) => c.id === pc.id)).toMatchObject({ start: 15, out: 75 });

  // Done: the render replaced the placeholder in place (same clip, place and trim), one undo step under Claude.
  await waitRendered(page);
  await expect(page.getByTestId('animation-placeholder')).toHaveCount(0);
  const after = await animClip(page);
  expect(after.clip).toMatchObject({ id: pc.id, start: 15, in: 0, out: 75 });
  await page.getByTestId('rail-history').click();
  await expect(page.getByTestId('history-entry').first()).toContainText('Rendered the animation "Exploded view"');
  await expect(page.getByTestId('history-entry').first()).toHaveAttribute('data-author', 'agent');
  await shot(page, 'r1-rendered');

  // The files: VP9 with alpha in WebM (the preview), ProRes 4444 with alpha (the export), 90 frames each.
  const webm = after.media!.path;
  const mov = webm.replace(/\.webm$/, '.mov');
  expect(existsSync(webm) && existsSync(mov)).toBe(true);
  // (The WebM's alpha is checked by the same-path comparison below: without it the preview would hide the footage.)
  const w = probeJson(webm, 'stream=codec_name,width,height');
  expect(w.streams[0]).toMatchObject({ codec_name: 'vp9', width: 1280, height: 720 });
  const m = probeJson(mov, 'stream=codec_name,profile,pix_fmt,nb_frames');
  expect(m.streams[0]).toMatchObject({ codec_name: 'prores' });
  expect(String(m.streams[0].pix_fmt)).toMatch(/^yuva444p1[02]le$/);
  expect(Number(m.streams[0].nb_frames)).toBe(90);
  // See-through: a corner of the first frame (before the parts move) is clear and its middle is the
  // board; at the widest point (frame 45) the parts have moved apart and the middle is clear.
  expect(filePixel(mov, 0, 4, 4)[3]).toBeLessThan(8);
  expect(filePixel(mov, 0, 638, 358)[3]).toBeGreaterThan(200);
  expect(filePixel(mov, 45, 638, 358)[3]).toBeLessThan(8);
  expect(readdirSync(join(dir, 'media', 'animations')).filter((f) => f.startsWith('.'))).toEqual([]);

  // Preview against export at frames of the animation (the same-path check), and the footage shows through.
  const frames = [30, 60];
  const seen = new Map<number, Buffer>();
  for (const f of frames) {
    await seekTo(page, f);
    await waitForVideo(page);
    seen.set(f, await previewRgb(page));
  }
  const out = join(tmpDir, 'r1-exploded-export.mp4');
  await stubDialogs(l.app, { save: out });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  await page.getByTestId('export-close').click();
  // The footage's own corner shows through the animation in the export.
  const plain = filePixel(join(dir, 'media', 'talk.mp4'), 45, 4, 4);
  const exported = filePixel(out, 45, 4, 4);
  for (let k = 0; k < 3; k += 1) expect(Math.abs(plain[k] - exported[k])).toBeLessThan(24);
  const again = await exportAsPreviewed(l as Launched, out, frames);
  for (const f of frames) {
    const diff = meanDiff(seen.get(f)!, again.get(f)!);
    console.log(`animation: preview vs export (same path) at frame ${f}: mean difference ${diff.toFixed(2)} of 255`);
    expect(diff).toBeLessThan(6);
  }
  expect(l.errors).toEqual([]);
});

test('a failing animation turns red with Retry and the reason; Edit animation fixes its text and renders again; Undo brings the placeholder back', async () => {
  // A recipe that fails while its title is "boom" (as a model's mistake would), as a placeholder in the project file.
  const code = `import { AbsoluteFill } from 'remotion';
export default function Animation({ title }: { title: string }) {
  if (title === 'boom') throw new Error('labels is undefined');
  return <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', color: 'white', fontSize: 80 }}>{title}</AbsoluteFill>;
}`;
  const recipe: AnimationRecipe = { id: 'anim_fail', title: 'Title card', code, width: 1280, height: 720, fps: 30, frames: 45, transparent: true, props: { title: 'boom' }, assets: [], by: CLAUDE };
  const { path, clips } = await makeTalkProject('r1-fail', (run, ed, dir) => {
    ed.apply({ type: 'addMedia', media: animationMedia(recipe, 'ph1', join(dir, 'media', 'animations', 'anim_fail-ph1.webm'), true) }, { author: CLAUDE, baseVersion: ed.version, viaImport: true });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: ed.doc.tracks.indexOf(v) });
    run({ type: 'addClip', clip: { id: 'an', trackId: 'v2', mediaId: 'ph1', start: 0, in: 0, out: 45 } });
  });
  const { page } = await openSaved('r1-fail', path, clips);
  // A placeholder from the file: not rendered yet, with Render (no render starts by itself on open).
  const ph = page.getByTestId('animation-placeholder');
  await expect(ph).toHaveAttribute('data-state', 'idle');
  await page.getByTestId('animation-retry').click();
  await expect(ph).toHaveAttribute('data-state', 'failed', { timeout: 120_000 });
  await expect(ph).toHaveAttribute('title', /The render failed: .*labels is undefined/);
  await page.getByTestId('rail-tasks').click();
  await expect(page.getByTestId('task-error')).toContainText('labels is undefined');
  await expect(page.getByTestId('task-retry')).toBeVisible();
  await shot(page, 'r1-failed');

  // Edit animation (clip bar): change its text; it renders again in place.
  await page.locator('[data-testid=clip][data-clip-id=an]').click();
  await page.getByTestId('tool-editAnimation').click();
  await expect(page.getByTestId('edit-animation')).toBeVisible();
  await page.getByTestId('edit-animation-prop-title').fill('Arduino Uno');
  await shot(page, 'r1-edit-sheet');
  await page.getByTestId('edit-animation-apply').click();
  await waitRendered(page);
  const done = await animClip(page);
  expect(done.clip).toMatchObject({ id: 'an', start: 0, in: 0, out: 45 });
  expect(done.media!.animation!.recipe.props).toEqual({ title: 'Arduino Uno' });
  expect((await mediaOf(page)).filter((m) => m.animation)).toHaveLength(1);

  // An animation never plays backwards (its reversed copy would lose the see-through background).
  expect(await applyAsAgent(page, { type: 'reverseClip', clipId: 'an', reverse: true })).toMatch(/can't play backwards/);
  // The text fields have visible labels; a length of 0 gets its own message.
  await page.getByTestId('tool-editAnimation').click();
  await expect(page.getByTestId('edit-animation')).toContainText('Title');
  await page.getByTestId('edit-animation-length').fill('0');
  await page.getByTestId('edit-animation-apply').click();
  await expect(page.getByTestId('edit-animation-error')).toHaveText('Type a length in seconds, like 6.');
  await page.getByTestId('edit-animation-cancel').click();

  // Undo the render: the placeholder is back; Render lands the kept render again at once.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.getByTestId('animation-placeholder')).toHaveAttribute('data-state', 'idle');
  await page.getByTestId('animation-retry').click();
  await waitRendered(page, 15_000);
  await dismissToasts(page);
});

test('the render page reaches no network and no files; a recipe that tries still renders, and nothing it asked for arrived', async () => {
  // A listener on this computer that the recipe tries to reach as a TURN server over TCP, through an
  // iframe's own WebRTC (the request filter and the CSP do not see WebRTC; the dead proxy does).
  const hits: string[] = [];
  const listener = createServer((sock) => {
    hits.push('connection');
    sock.destroy();
  });
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', () => r()));
  const port = (listener.address() as AddressInfo).port;
  // Every request fails inside the page; the recipe would throw (failing the render) if one got through.
  const code = `import { AbsoluteFill, delayRender, continueRender } from 'remotion';
import { useEffect, useState } from 'react';
export default function Animation({ port }: { port: number }) {
  const [h] = useState(() => delayRender('probe'));
  useEffect(() => {
    const tries = ['https://example.com/', 'http://127.0.0.1:' + port + '/', 'file:///etc/hosts', 'cutroom-media://local/etc/hosts', 'app://cutroom/index.html'].map((u) => fetch(u).then(() => u));
    // TURN over TCP from an iframe's realm (its RTCPeerConnection was not removed like the page's).
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const RTC = (frame.contentWindow as any)?.RTCPeerConnection;
    if (RTC) {
      const pc = new RTC({ iceServers: [{ urls: 'turn:127.0.0.1:' + port + '?transport=tcp', username: 'u', credential: 'p' }], iceTransportPolicy: 'relay' });
      pc.createDataChannel('x');
      pc.createOffer().then((o: any) => pc.setLocalDescription(o)).catch(() => undefined);
    }
    Promise.allSettled(tries).then((r) => {
      const got = r.filter((x) => x.status === 'fulfilled');
      if (got.length) throw new Error('reached ' + JSON.stringify(got));
      if (typeof (globalThis as any).process !== 'undefined' || typeof (globalThis as any).WebSocket === 'function' || typeof (globalThis as any).RTCPeerConnection === 'function') throw new Error('has node or sockets');
      // Give WebRTC time to try (its candidates gather in a few seconds).
      setTimeout(() => continueRender(h), 5000);
    });
  }, [h, port]);
  return <AbsoluteFill />;
}`;
  const recipe: AnimationRecipe = { id: 'anim_net', title: 'Probe', code, width: 320, height: 180, fps: 30, frames: 15, transparent: true, props: { port }, assets: [], by: CLAUDE };
  const { path, clips } = await makeTalkProject('r1-locked', (run, ed, dir) => {
    ed.apply({ type: 'addMedia', media: animationMedia(recipe, 'ph1', join(dir, 'media', 'animations', 'p.webm'), true) }, { author: CLAUDE, baseVersion: ed.version, viaImport: true });
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'an', trackId: 'v2', mediaId: 'ph1', start: 0, in: 0, out: 15 } });
  });
  const { page } = await openSaved('r1-locked', path, clips);
  // A half-second clip is too narrow for the Render button on it: the clip bar's Render.
  await page.locator('[data-testid=clip][data-clip-id=an]').click();
  await page.getByTestId('tool-renderAnimation').click();
  await waitRendered(page, 120_000);
  // Neither the fetch to the listener nor the TURN attempt ever connected.
  expect(hits).toEqual([]);
  await new Promise<void>((r) => listener.close(() => r()));
});

test('a render whose placeholder is undone stops, and its row goes (no Done)', async () => {
  const { path, dir, clips } = await makeTalkProject('r1-stale', () => undefined);
  writeFileSync(join(dir, 'media', 'board.gltf'), boardGltf());
  const l = await openSaved('r1-stale', path, clips, { chat: 'open', args: GL_ARGS });
  const { page } = l;
  await page.getByTestId('chat-input').fill('Make an exploded view of media/board.gltf here');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('animation-placeholder')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('rail-tasks').click();
  await expect(page.locator('[data-testid=task-row][data-kind=animation]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.getByTestId('animation-placeholder')).toHaveCount(0);
  await expect(page.locator('[data-testid=task-row][data-kind=animation]')).toHaveCount(0, { timeout: 15_000 });
  expect((await mediaOf(page)).some((m) => m.animation)).toBe(false);
});

test('Tasks lists an export with its progress and Cancel; Cancel stops it', async () => {
  const { path, clips } = await makeTalkProject('r1-tasks-export');
  const l = await openSaved('r1-tasks-export', path, clips);
  const { page } = l;
  await stubDialogs(l.app, { save: join(tmpDir, 'r1-cancelled.mp4') });
  await page.getByTestId('rail-tasks').click();
  await expect(page.getByTestId('tasks-panel')).toContainText('Nothing running');
  // A long timeline (the second clip at 0.1x: 50 s), so the export is still running when Cancel is pressed.
  expect(await applyAsAgent(page, { type: 'setClipSpeed', clipId: 'c2', speed: 0.1 })).toBeNull();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await page.getByTestId('export-start').click();
  const row = page.locator('[data-testid=task-row][data-kind=export]');
  await expect(row).toContainText('Export r1-cancelled.mp4');
  await expect(row).toContainText('Started by you');
  // The export dialog is modal: close it (the export keeps running), then cancel from Tasks.
  await page.getByTestId('export-close').click();
  await row.getByTestId('task-cancel').click();
  await expect(row).toHaveCount(0);
  // Opened again, the dialog says the export was cancelled.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'canceled', { timeout: 30_000 });
  expect(existsSync(join(tmpDir, 'r1-cancelled.mp4'))).toBe(false);
});
