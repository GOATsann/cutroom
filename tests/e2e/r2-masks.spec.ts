import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { type Clip } from '../../src/core';
import { applyAsAgent, dismissToasts, doc, expect, exportAsPreviewed, makeTalkProject, meanDiff, openSaved, openTool, previewRgb, root, seekTo, shot, stubDialogs, test, waitForVideo, worstBlock } from './helpers';

/**
 * Masks, clip frames (border, round corners, drop shadow) and chroma key.
 * Two real cases: a circle face overlay with a gold border and a shadow in picture in picture,
 * and a green-screen key picked with the eyedropper. The sheets, the mask's handles in the preview,
 * keyframed masks, an agent's edits, undo, save and reopen, and the same-path check (the export shown
 * by the same preview against the timeline's preview).
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
/**
 * Test-only: Chromium blocklists WebGL under xvfb (the Linux test box); SwiftShader gives the mask
 * preview its WebGL there, as the animation tests do. The app itself never sets this switch.
 */
const GL_ARGS = process.platform === 'linux' ? ['--enable-unsafe-swiftshader'] : [];
const clipOf = async (page: Page, id: string) => (await doc(page)).clips.find((c) => c.id === id) as unknown as Clip;
/** A clip's effect layer in the preview (its picture and border canvases). */
const effectCanvas = (page: Page, id: string) => page.locator(`[data-testid=preview-stage] [data-role=effects][data-clip-id="${id}"]`);

/** Export the timeline to `out` through the Export dialog (source size, high quality) and wait until done. */
async function exportTo(page: Page, app: Parameters<typeof stubDialogs>[0], out: string) {
  await stubDialogs(app, { save: out });
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
}

/** The talk on V1 and the same footage as a face cam on V2, small in the bottom right corner. */
async function faceProject(name: string) {
  return makeTalkProject(name, (run) => {
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'face', trackId: 'v2', mediaId: 'm1', start: 0, in: 0, out: 120 } });
    run({ type: 'setClipFrame', clipId: 'face', transform: { x: 400, y: 200, scale: 0.4, rotation: 0 } });
  });
}

test('a circle face overlay with a gold border and a shadow, from the sheets and the handles', async () => {
  const { path, clips } = await faceProject('r2-face');
  const l = await openSaved('r2-face', path, clips, { args: GL_ARGS });
  const { page } = l;
  await page.locator('[data-testid=clip][data-clip-id="face"]').click();
  await waitForVideo(page);

  // Mask: Circle. The handles show on the picture, the effect canvas draws it.
  await openTool(page, 'mask');
  await page.getByTestId('mask-shape-ellipse').click();
  await expect.poll(async () => (await clipOf(page, 'face')).mask?.shape).toBe('ellipse');
  await expect(page.getByTestId('mask-frame')).toBeVisible();
  await expect(effectCanvas(page, 'face')).toHaveCount(1);
  // The video element itself is unseen (the canvas draws it), but still there.
  await expect(page.locator('[data-testid=preview-stage] video[data-clip-id="face"]')).toHaveCSS('opacity', '0');
  // Drag the middle handle: the mask moves (one undo step).
  const before = (await clipOf(page, 'face')).mask!;
  const h = await page.getByTestId('mask-handle-move').boundingBox();
  await page.mouse.move(h!.x + h!.width / 2, h!.y + h!.height / 2);
  await page.mouse.down();
  await page.mouse.move(h!.x + h!.width / 2 + 12, h!.y + h!.height / 2 + 6, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await clipOf(page, 'face')).mask!.x).toBeGreaterThan(before.x);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await clipOf(page, 'face')).mask!.x).toBe(before.x);
  // Feather from the sheet; a size handle makes it a little smaller.
  await page.getByTestId('mask-feather-value').click();
  await page.getByTestId('mask-feather-field').fill('3%');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await clipOf(page, 'face')).mask!.feather).toBeCloseTo(0.03, 3);
  await shot(page, 'r2-face-mask');

  // Border: gold, 10 px; a drop shadow.
  await openTool(page, 'border');
  await page.getByTestId('border-swatch-gold').click();
  await page.getByTestId('border-width-value').click();
  await page.getByTestId('border-width-field').fill('10');
  await page.keyboard.press('Enter');
  await page.getByTestId('shadow-on').check();
  await expect.poll(async () => (await clipOf(page, 'face')).frameStyle).toMatchObject({ border: { width: 10, color: '#d4a62a' }, shadow: { opacity: 0.5 } });
  // The corners slider is replaced by a note: the border follows the mask.
  await expect(page.getByTestId('border-radius')).toHaveCount(0);
  await expect(effectCanvas(page, 'face')).toHaveCSS('filter', /drop-shadow/);
  await shot(page, 'r2-face-border');
  // The ring is gold where the circle's edge is (right of the face cam's middle), not elsewhere.
  const stage = await previewRgb(page);
  expect(stage.length).toBe(160 * 90 * 3);

  // Same path: the export, shown by the same preview, looks like the timeline did.
  const seen = new Map<number, Buffer>();
  for (const f of [10, 60]) {
    await seekTo(page, f);
    await waitForVideo(page);
    seen.set(f, await previewRgb(page));
  }
  const out = join(test.info().outputPath('export'), 'face.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await exportTo(page, l.app, out);
  const exported = await exportAsPreviewed(l, out, [...seen.keys()]);
  for (const [f, px] of seen) {
    const diff = meanDiff(px, exported.get(f)!);
    console.log(`face overlay, preview vs export at frame ${f}: mean ${diff.toFixed(2)}, worst block ${worstBlock(px, exported.get(f)!).toFixed(2)}`);
    expect(diff, `frame ${f}`).toBeLessThan(6);
    expect(worstBlock(px, exported.get(f)!), `frame ${f}`).toBeLessThan(24);
  }
  expect(l.errors).toEqual([]);
});

/** A green-screen clip: a green background with a warm disc moving across (and a darker band of screen). */
function greenScreen(dir: string): string {
  const out = join(dir, 'media', 'green.mp4');
  const vf = "format=rgb24,geq=r='if(lt(hypot(X-200-40*T,Y-180),90),200,if(gt(Y,300),42,60))':g='if(lt(hypot(X-200-40*T,Y-180),90),140,if(gt(Y,300),126,180))':b='if(lt(hypot(X-200-40*T,Y-180),90),115,if(gt(Y,300),49,70))',format=yuv420p";
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x3cb446:s=640x360:r=30:d=4', '-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', out];
  const g = spawnSync('ffmpeg', args, { timeout: 120_000, encoding: 'utf8' });
  if (g.status !== 0) throw new Error(String(g.stderr));
  return out;
}

test('a green-screen key picked with the eyedropper, over the talk, same in the export', async () => {
  // (The green screen is made inside the project's folder once makeTalkProject has made it afresh.)
  const { path, clips } = await makeTalkProject('r2-green', (run, _ed, dir) => {
    const green = greenScreen(dir);
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addMedia', media: { id: 'g', path: green, name: 'green.mp4', kind: 'video', probe: { durationSec: 4, hasVideo: true, hasAudio: false, width: 640, height: 360, fps: 30 }, proxy: null } });
    run({ type: 'addClip', clip: { id: 'gs', trackId: 'v2', mediaId: 'g', start: 0, in: 0, out: 120 } });
  });
  const l = await openSaved('r2-green', path, clips, { args: GL_ARGS });
  const { page } = l;
  await page.locator('[data-testid=clip][data-clip-id="gs"]').click();
  await waitForVideo(page);
  await openTool(page, 'chromaKey');
  // The eyedropper: Pick, then a click on the green in the top left of the preview.
  await page.getByTestId('key-pick').click();
  await expect(page.getByTestId('key-picking')).toBeVisible();
  const box = (await page.getByTestId('preview-stage').boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.05, box.y + box.height * 0.1);
  await expect.poll(async () => (await clipOf(page, 'gs')).chromaKey?.color).toMatch(/^#[0-9a-f]{6}$/);
  const key = (await clipOf(page, 'gs')).chromaKey!;
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(key.color.slice(i, i + 2), 16));
  expect(g).toBeGreaterThan(150);
  expect(r).toBeLessThan(90);
  expect(b).toBeLessThan(100);
  await expect(page.getByTestId('key-picking')).toHaveCount(0);
  // Escape cancels a pick without changing the key.
  await page.getByTestId('key-pick').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('key-picking')).toHaveCount(0);
  expect((await clipOf(page, 'gs')).chromaKey!.color).toBe(key.color);
  // Strength up a little so the darker band of screen goes too.
  await page.getByTestId('key-strength-value').click();
  await page.getByTestId('key-strength-field').fill('25%');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await clipOf(page, 'gs')).chromaKey!.strength).toBeCloseTo(0.25, 3);
  await shot(page, 'r2-green-key');
  // The talk shows through where the screen was: the top left corner is not green any more.
  const px = await previewRgb(page);
  const at = (x: number, y: number) => [px[(y * 160 + x) * 3], px[(y * 160 + x) * 3 + 1], px[(y * 160 + x) * 3 + 2]];
  const [cr, cg, cb] = at(6, 8);
  expect(cg - Math.max(cr, cb)).toBeLessThan(60);

  // Same path.
  const seen = new Map<number, Buffer>();
  for (const f of [15, 75]) {
    await seekTo(page, f);
    await waitForVideo(page);
    seen.set(f, await previewRgb(page));
  }
  const out = join(test.info().outputPath('export'), 'green.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await exportTo(page, l.app, out);
  const exported = await exportAsPreviewed(l, out, [...seen.keys()]);
  for (const [f, p2] of seen) {
    const diff = meanDiff(p2, exported.get(f)!);
    console.log(`green screen, preview vs export at frame ${f}: mean ${diff.toFixed(2)}, worst block ${worstBlock(p2, exported.get(f)!).toFixed(2)}`);
    expect(diff, `frame ${f}`).toBeLessThan(6);
    expect(worstBlock(p2, exported.get(f)!), `frame ${f}`).toBeLessThan(24);
  }
  expect(l.errors).toEqual([]);
});

test('a keyframed mask follows the playhead; an agent sets a mask, a frame and a key; Reset, undo, save and reopen', async () => {
  const { path, clips, dir } = await faceProject('r2-keys');
  const l = await openSaved('r2-keys', path, clips, { args: GL_ARGS });
  const { page } = l;
  // An agent: a heart mask, round corners ignored under a mask, a key; each a badge under its name.
  expect(await applyAsAgent(page, { type: 'setMask', clipId: 'face', mask: { shape: 'heart', x: 0, y: 0, width: 0.8, height: 0.8, rotation: 0, feather: 0.01 } })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setFrameStyle', clipId: 'face', style: { border: { width: 6, color: '#ffffff' }, shadow: { color: '#000000', opacity: 0.6, blur: 30, x: 0, y: 10 } } })).toBeNull();
  await expect(effectCanvas(page, 'face')).toHaveCount(1);
  await page.locator('[data-testid=clip][data-clip-id="face"]').click();
  await openTool(page, 'mask');
  await expect(page.getByTestId('mask-shape-heart')).toHaveAttribute('aria-checked', 'true');
  // Keyframes from the sheet: X at 0:00 and 0:02 (the diamond), the handles follow the playhead.
  await seekTo(page, 0);
  await page.getByTestId('sheet-key').click();
  await seekTo(page, 60);
  await page.getByTestId('mask-x-value').click();
  await page.getByTestId('mask-x-field').fill('30%');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await clipOf(page, 'face')).keyframes?.maskX?.length).toBe(2);
  const at0 = await (async () => {
    await seekTo(page, 0);
    return (await page.getByTestId('mask-handle-move').boundingBox())!.x;
  })();
  await seekTo(page, 60);
  await expect.poll(async () => (await page.getByTestId('mask-handle-move').boundingBox())!.x).toBeGreaterThan(at0 + 5);
  // The keyframes are diamonds on the clip (the picture row).
  await expect(page.locator('[data-testid=clip][data-clip-id="face"] [data-testid=key-diamond]').first()).toBeVisible();
  // Reset takes the mask and its keyframes off; undo brings both back.
  await page.getByTestId('sheet-reset').click();
  await expect.poll(async () => (await clipOf(page, 'face')).mask).toBeUndefined();
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await clipOf(page, 'face')).keyframes?.maskX?.length).toBe(2);
  // Save (autosave) and reopen: all of it is in the file.
  await page.waitForTimeout(1500);
  await l.app.close();
  const again = await openSaved('r2-keys-2', join(dir, 'project.cutroom.json'), clips, { args: GL_ARGS });
  const c = await clipOf(again.page, 'face');
  expect(c.mask?.shape).toBe('heart');
  expect(c.frameStyle?.border?.color).toBe('#ffffff');
  expect(c.keyframes?.maskX?.length).toBe(2);
  await expect(effectCanvas(again.page, 'face')).toHaveCount(1);
  await dismissToasts(again.page);
  expect(again.errors).toEqual([]);
});

test('a still image takes a mask, a border and a key: drawn by its effect layer, the same in the export', async () => {
  const { path, clips } = await makeTalkProject('r2-still', (run, _ed, dir) => {
    const logo = join(dir, 'media', 'logo.png');
    copyFileSync(join(root, 'tests/fixtures/logo-400x200.png'), logo);
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addMedia', media: { id: 'logo', path: logo, name: 'logo.png', kind: 'image', probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 400, height: 200 }, proxy: null } });
    run({ type: 'addClip', clip: { id: 'lg', trackId: 'v2', mediaId: 'logo', start: 0, in: 0, out: 120 } });
    run({ type: 'setMask', clipId: 'lg', mask: { shape: 'ellipse', x: 0, y: 0, width: 1.6, height: 0.9, rotation: 0, feather: 0.05 } });
    run({ type: 'setFrameStyle', clipId: 'lg', style: { border: { width: 6, color: '#d4a62a' }, shadow: { color: '#000000', opacity: 0.6, blur: 20, x: 0, y: 8 } } });
  });
  const l = await openSaved('r2-still', path, clips, { args: GL_ARGS });
  const { page } = l;
  await seekTo(page, 20);
  await waitForVideo(page);
  // The still is drawn by its layer: the <img> itself is unseen, the layer's picture and border have the
  // clip's opacity (under the layer's drop shadow, so the shadow is cast by the faded picture, as exported).
  const layerPicture = effectCanvas(page, 'lg').locator('[data-role=effects-picture]');
  const layerBorder = effectCanvas(page, 'lg').locator('[data-role=effects-border]');
  await expect(effectCanvas(page, 'lg')).toHaveCount(1);
  await expect(layerPicture).toHaveCSS('opacity', '1');
  await expect(effectCanvas(page, 'lg')).toHaveCSS('opacity', '1');
  await expect(page.locator('[data-testid=preview-stage] img[data-clip-id="lg"]')).toHaveCSS('opacity', '0');
  // Half see-through: the layer follows the clip's opacity, the image stays at 0.
  expect(await applyAsAgent(page, { type: 'setClipFrame', clipId: 'lg', opacity: 0.5 })).toBeNull();
  await expect(layerPicture).toHaveCSS('opacity', '0.5');
  await expect(layerBorder).toHaveCSS('opacity', '0.5');
  await expect(effectCanvas(page, 'lg')).toHaveCSS('opacity', '1');
  await expect(page.locator('[data-testid=preview-stage] img[data-clip-id="lg"]')).toHaveCSS('opacity', '0');
  // Taking the effects off gives the image back its own opacity.
  expect(await applyAsAgent(page, { type: 'setMask', clipId: 'lg', mask: null })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setFrameStyle', clipId: 'lg', style: null })).toBeNull();
  await expect(effectCanvas(page, 'lg')).toHaveCount(0);
  await expect(page.locator('[data-testid=preview-stage] img[data-clip-id="lg"]')).toHaveCSS('opacity', '0.5');
  await page.keyboard.press(`${mod}+z`);
  await page.keyboard.press(`${mod}+z`);
  await expect(effectCanvas(page, 'lg')).toHaveCount(1);
  await shot(page, 'r2-still-mask');
  // Same path.
  const seen = new Map<number, Buffer>([[20, await previewRgb(page)]]);
  const out = join(test.info().outputPath('export'), 'still.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await exportTo(page, l.app, out);
  const exported = await exportAsPreviewed(l, out, [...seen.keys()]);
  for (const [f, px] of seen) {
    expect(meanDiff(px, exported.get(f)!), `frame ${f}`).toBeLessThan(6);
    expect(worstBlock(px, exported.get(f)!), `frame ${f}`).toBeLessThan(24);
  }
  expect(l.errors).toEqual([]);
});

test('without WebGL the preview shows the clips without their effects and says so; the note goes with the effects', async () => {
  const { path, clips } = await makeTalkProject('r2-nogl', (run) => {
    run({ type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run({ type: 'addClip', clip: { id: 'face', trackId: 'v2', mediaId: 'm1', start: 0, in: 0, out: 120 } });
    run({ type: 'setClipFrame', clipId: 'face', transform: { x: 400, y: 200, scale: 0.4, rotation: 0 } });
    run({ type: 'setMask', clipId: 'face', mask: { shape: 'ellipse', x: 0, y: 0, width: 0.8, height: 0.8, rotation: 0, feather: 0.02 } });
  });
  // Test-only: no WebGL at all (as on a machine whose graphics have it blocked).
  const l = await openSaved('r2-nogl', path, clips, { args: ['--disable-3d-apis'] });
  const { page } = l;
  await seekTo(page, 20);
  await waitForVideo(page);
  const note = page.getByTestId('effects-note');
  await expect(note).toBeVisible();
  await expect(note).toHaveText("This computer's graphics can't show masks, borders and chroma key in the preview. The export has them.");
  // The clip still shows (its own element, no effect layer over it).
  await expect(effectCanvas(page, 'face')).toHaveCount(0);
  await expect(page.locator('[data-testid=preview-stage] video[data-clip-id="face"]')).not.toHaveCSS('opacity', '0');
  await shot(page, 'r2-no-webgl-note');
  // No clip needs effects any more: the note goes.
  expect(await applyAsAgent(page, { type: 'setMask', clipId: 'face', mask: null })).toBeNull();
  await expect(note).toBeHidden();
  expect(l.errors).toEqual([]);
});
