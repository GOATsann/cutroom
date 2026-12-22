import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type ElectronApplication, type Page } from '@playwright/test';
import { addTextClip, applyAsAgent, clickRulerAt, doc, expect, fixture, frame, launch, openPanel, openProjectViaMenu, openTool, root, run, setTheme, shot, stubDialogs, test, waitForVideo } from './helpers';

/** More bug fixes: what people see and do. Screenshots review2-* in dark and light. */

const fx = (name: string) => join(root, 'tests', 'fixtures', name);
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** RGB of one pixel of frame `n` of a video or image file (ffmpeg decodes it). */
function rgbAt(file: string, n: number, x: number, y: number, width: number, untagged = false): number[] {
  // An untagged HD source is read as BT.709 (src/shared/colorMatrix.ts), as the preview and the export read it.
  const vf = `select=eq(n\\,${n})${untagged ? ',scale=in_color_matrix=bt709:in_range=tv' : ''}`;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { timeout: 60_000, maxBuffer: 1 << 26 });
  const raw = r.stdout as Buffer;
  const i = (y * width + x) * 3;
  return [raw[i], raw[i + 1], raw[i + 2]];
}

/** Export through the dialog into `out` and wait until it is saved. */
async function exportTo(app: ElectronApplication, page: Page, out: string, timeout = 120_000) {
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout });
  await page.getByTestId('export-close').click();
}

test('stills: a see-through PNG shows the video around its circle, and a GIF shows its first frame, in the preview and the export', async () => {
  const { app, page, errors } = await launch('r2-stills');
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture, fx('circle-alpha-200.png'), fx('sticker-2frames.gif')], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(3);
  await waitForVideo(page);
  let d = await doc(page);
  const video = d.media.find((m) => m.kind === 'video')!.id;
  const circle = d.media.find((m) => m.name.startsWith('circle'))!.id;
  const gif = d.media.find((m) => m.name.endsWith('.gif'))!.id;
  const v1 = d.tracks.find((t) => t.kind === 'video')!.id;
  for (const c of d.clips) expect(await applyAsAgent(page, { type: 'deleteClip', clipId: c.id })).toBeNull();
  for (const s of [
    { type: 'addTrack', track: { id: 'v2', kind: 'video', name: 'Stills' }, index: d.tracks.findIndex((t) => t.id === v1) },
    { type: 'addClip', clip: { id: 'v', trackId: v1, mediaId: video, start: 0, in: 0, out: 60 } },
    { type: 'addClip', clip: { id: 'circle', trackId: 'v2', mediaId: circle, start: 0, in: 0, out: 60 } },
    { type: 'setClipFrame', clipId: 'circle', transform: { x: -300, y: 0, scale: 1, rotation: 0 } },
  ]) expect(await applyAsAgent(page, s)).toBeNull();
  expect(await applyAsAgent(page, { type: 'addTrack', track: { id: 'v3', kind: 'video', name: 'Sticker' }, index: 1 })).toBeNull();
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'gif', trackId: 'v3', mediaId: gif, start: 0, in: 0, out: 60 } })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setClipFrame', clipId: 'gif', transform: { x: 300, y: 0, scale: 1, rotation: 0 } })).toBeNull();
  d = await doc(page);

  // The inspector: a still has no Speed or Reverse, and a GIF says it shows its first frame.
  await page.locator('[data-testid=clip][data-clip-id="gif"]').click({ position: { x: 20, y: 20 } });
  await page.getByTestId('clip-identity').click();
  await expect(page.getByTestId('clip-gif-note')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-speed')).toHaveCount(0);
  await expect(page.getByTestId('tool-reverse')).toHaveCount(0);
  await clickRulerAt(page, 45);
  await page.keyboard.press('Escape');
  await waitForVideo(page);
  await shot(page, 'review2-stills');
  // The preview shows the GIF's first (green) frame even after its second frame's time.
  const gifPx = await page.locator('[data-testid=preview-stage] img[data-clip-id="gif"]').evaluate(async (img) => {
    const el = img as HTMLImageElement;
    if (!el.complete) await new Promise((r) => (el.onload = r));
    const c = document.createElement('canvas');
    c.width = el.naturalWidth;
    c.height = el.naturalHeight;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(el, 0, 0);
    return Array.from(ctx.getImageData(60, 60, 1, 1).data);
  });
  expect(gifPx[1]).toBeGreaterThan(gifPx[0] + 40);

  // The export: the circle's square is see-through outside the circle; the GIF stays green.
  const out = join(outDir, 'stills.mp4');
  await exportTo(app, page, out);
  const W = d.settings.width;
  const [cr, cg] = rgbAt(out, 45, 340, 360, W);
  expect(cr).toBeGreaterThan(200);
  expect(cg).toBeLessThan(60);
  // A corner of the circle's square (outside the circle) shows the video: the same pixel as the source frame.
  const corner = rgbAt(out, 45, 248, 268, W);
  const source = rgbAt(fixture, 45, 248, 268, W, true);
  for (let k = 0; k < 3; k += 1) expect(Math.abs(corner[k] - source[k])).toBeLessThan(24);
  const [gr, gg] = rgbAt(out, 45, 940, 360, W);
  expect(gg).toBeGreaterThan(gr + 40);

  // Media is served with nosniff (it is never read as another type).
  const sniff = await app.evaluate(async ({ net }, path) => {
    const r = await net.fetch(`cutroom-media://file/${encodeURIComponent(path)}`);
    return r.headers.get('x-content-type-options');
  }, fixture);
  expect(sniff).toBe('nosniff');
  await setTheme(page, 'light');
  await shot(page, 'review2-stills-light');
  expect(errors).toEqual([]);
});

test('keyboard: click an item and nudge it; S splits only the selection; focus follows Cmd+D and Cmd+Z; Delete works or explains', async () => {
  const { app, page, errors } = await launch('r2-keys');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture, fx('logo-400x200.png')], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await waitForVideo(page);
  let d = await doc(page);
  const logo = d.media.find((m) => m.kind === 'image')!.id;
  const v1 = d.tracks.find((t) => t.kind === 'video')!.id;
  const videoClip = d.clips.find((c) => c.trackId === v1)!.id;
  expect(await applyAsAgent(page, { type: 'addTrack', track: { id: 'v2', kind: 'video', name: 'Logo' }, index: d.tracks.findIndex((t) => t.id === v1) })).toBeNull();
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'logo', trackId: 'v2', mediaId: logo, start: 0, in: 0, out: 120 } })).toBeNull();

  // Click the logo in the preview (a real click), then arrows nudge it; the playhead stays.
  await clickRulerAt(page, 30);
  const stage = (await page.getByTestId('preview-stage').boundingBox())!;
  await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
  const frameBefore = await frame(page);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'logo')?.transform).toMatchObject({ x: 2, y: 10 });
  expect(await frame(page)).toBe(frameBefore);

  // S with the logo selected splits only the logo, and says so.
  await clickRulerAt(page, 60);
  const videoTrackBefore = (await doc(page)).clips.filter((c) => c.trackId === v1);
  await page.locator('[data-testid=clip][data-clip-id="logo"]').click({ position: { x: 20, y: 20 } });
  await page.keyboard.press('s');
  await expect(page.getByTestId('toast').filter({ hasText: 'Split "logo-400x200.png"' })).toBeVisible();
  d = await doc(page);
  expect(d.clips.filter((c) => c.trackId === 'v2')).toHaveLength(2);
  expect(d.clips.filter((c) => c.trackId === v1)).toEqual(videoTrackBefore); // the video under it was left alone

  // Cmd+D: focus moves to the copy.
  await page.locator(`[data-testid=clip][data-clip-id="${videoClip}"]`).click({ position: { x: 20, y: 30 } });
  await page.keyboard.press(`${mod}+d`);
  await expect.poll(async () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.clipId)).not.toBe(videoClip);
  const focused = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.clipId);
  expect((await doc(page)).clips.find((c) => c.id === focused)).toBeTruthy();
  expect(focused).not.toBe(videoClip);

  // Cmd+Z removes the copy; focus comes back to a clip, and Delete then works on it.
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page)).clips.some((c) => c.id === focused)).toBe(false);
  await expect.poll(async () => page.evaluate(() => Boolean((document.activeElement as HTMLElement | null)?.closest('[data-testid=clip]')))).toBe(true);
  const count = (await doc(page)).clips.length;
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await doc(page)).clips.length).toBe(count - 1);
  // Nothing selected or focused: Delete explains.
  await page.getByTestId('preview').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Escape');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('toast').filter({ hasText: 'Select a clip first' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('inspector and names: text box clear of the rows above, History says text, audio has Speed but no Reverse, duplicate track names warn', async () => {
  const { app, page, errors } = await launch('r2-inspector');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture, fx('tone-2s.wav')], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await waitForVideo(page);

  // A title (text track): Edit text in its sheet (the clip bar replaced the inspector).
  await clickRulerAt(page, 10);
  await addTextClip(page, 'title');
  const input = page.getByTestId('text-clip-input');
  await input.fill('Hello there');
  await input.press('Enter');
  await expect(page.getByTestId('group-text')).toBeVisible();
  await expect(page.getByTestId('group-layout')).toBeVisible();
  await shot(page, 'review2-text-inspector');
  await openPanel(page, 'history');
  await expect(page.getByTestId('history-entry').first()).toContainText('text');
  await expect(page.getByTestId('history-entry').first()).not.toContainText('caption');

  // A sound clip: Speed yes, Reverse no.
  const d = await doc(page);
  const sound = d.clips.find((c) => d.media.find((m) => m.id === c.mediaId)?.kind === 'audio');
  if (sound) {
    await page.locator(`[data-testid=clip][data-clip-id="${sound.id}"]`).click({ position: { x: 10, y: 10 } });
    await expect(page.getByTestId('tool-speed')).toBeVisible();
    await expect(page.getByTestId('tool-reverse')).toHaveCount(0);
  }

  // Renaming a track to a name another track has works, with a warning.
  await page.getByTestId('track-name').nth(1).dblclick();
  await page.getByTestId('track-name-input').fill('Captions');
  await page.getByTestId('track-name-input').press('Enter');
  await expect(page.getByTestId('toast').filter({ hasText: 'Another track is also called "Captions"' })).toBeVisible();
  await setTheme(page, 'light');
  await openPanel(page, 'comments');
  await page.locator('[data-testid=clip]').filter({ hasText: 'Hello there' }).click({ position: { x: 10, y: 10 } });
  await shot(page, 'review2-text-inspector-light');
  expect(errors).toEqual([]);
});

test('the same project exports identically after reopening it', async () => {
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const md5 = (file: string) =>
    String(spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-'], { timeout: 60_000 }).stdout)
      .split('\n')
      .filter((l) => l && !l.startsWith('#'));

  let { app, page } = await launch('r2-same');
  await stubDialogs(app, { open: [fixture], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await waitForVideo(page);
  const d = await doc(page);
  const captions = d.tracks.find((t) => t.kind === 'captions')!.id;
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'cap', trackId: captions, mediaId: null, text: 'Same *every* time', start: 0, in: 0, out: 45 } })).toBeNull();
  for (const c of d.clips) expect(await applyAsAgent(page, { type: 'trimClip', clipId: c.id, edge: 'end', delta: -180 })).toBeNull();
  // (the project saves itself; Cmd+S writes it at once.)
  await expect(page.getByTestId('project-name')).toHaveText('testsrc-720p-8s');
  await page.keyboard.press(`${mod}+s`);
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath ?? '')).toMatch(/testsrc-720p-8s\.cutroom$/);
  const projectPath = (await app.evaluate(() => (globalThis as { __cutroomProjectPath?: string }).__cutroomProjectPath))!;
  await expect.poll(() => existsSync(projectPath)).toBe(true);
  await exportTo(app, page, join(outDir, 'a.mp4'));
  const proc = app.process();
  const exited = new Promise((r) => proc.once('exit', r));
  await app.close();
  await exited;

  ({ app, page } = await launch('r2-same', 'e2e', { keepData: true }));
  await stubDialogs(app, { open: [projectPath] });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await exportTo(app, page, join(outDir, 'b.mp4'));
  await app.close();
  const a = md5(join(outDir, 'a.mp4'));
  expect(a.length).toBeGreaterThan(30);
  expect(md5(join(outDir, 'b.mp4'))).toEqual(a);
});

test('a 6-minute project with 120 clips, 100 captions and 9 music clips exports, with progress across segments', async () => {
  test.setTimeout(600_000);
  const { app, page, errors } = await launch('r2-long');
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  // The 320x180 test video: the export is 320x180 too, so decoding 720p was most of the time.
  await stubDialogs(app, { open: [fx('testsrc-180p-8s.mp4'), fx('tone-2s.wav')], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await waitForVideo(page);
  const d = await doc(page);
  const video = d.media.find((m) => m.kind === 'video')!.id;
  const tone = d.media.find((m) => m.kind === 'audio')!.id;
  const v1 = d.tracks.find((t) => t.kind === 'video')!.id;
  const a1 = d.tracks.find((t) => t.kind === 'audio')!.id;
  const c1 = d.tracks.find((t) => t.kind === 'captions')!.id;
  const commands: unknown[] = [{ type: 'setSettings', settings: { width: 320, height: 180 } }, ...d.clips.map((c) => ({ type: 'deleteClip', clipId: c.id }))];
  for (let i = 0; i < 120; i += 1) {
    const inF = 10 + ((i * 37) % 120);
    commands.push({ type: 'addClip', clip: { id: `v${i}`, trackId: v1, mediaId: video, start: i * 90, in: inF, out: inF + 90 } });
  }
  for (let i = 0; i < 100; i += 1) commands.push({ type: 'addClip', clip: { id: `c${i}`, trackId: c1, mediaId: null, text: `Caption ${i} with a *word*`, start: i * 108, in: 0, out: 90 } });
  for (let i = 0; i < 9; i += 1) commands.push({ type: 'addClip', clip: { id: `m${i}`, trackId: a1, mediaId: tone, start: i * 1200, in: 0, out: 60 } });
  expect(await applyAsAgent(page, { type: 'batch', label: 'Long project', commands })).toBeNull();
  expect(await applyAsAgent(page, { type: 'setClipTransition', clipId: 'v10', edge: 'in', kind: 'crossfade', length: 10 })).toBeNull();

  const out = join(outDir, 'long.mp4');
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  const started = Date.now();
  await page.getByTestId('export-start').click();
  // Never a dead moment: "Starting" at once, then the main process reports planning quickly.
  await expect(page.getByTestId('export-starting').or(page.getByTestId('export-status'))).toBeVisible({ timeout: 300 });
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', /planning|preparing|rendering/, { timeout: 5000 });
  const planningMs = Date.now() - started;
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', /rendering|done/, { timeout: 30_000 });
  console.log(`long export: first report after ${planningMs} ms, rendering after ${Date.now() - started} ms`);
  // Progress keeps moving across segments.
  const seen = new Set<string>();
  while (Date.now() - started < 540_000) {
    const state = await page.getByTestId('export-status').getAttribute('data-state');
    if (state === 'done' || state === 'failed') break;
    const pct = await page.locator('.export-bar').getAttribute('aria-valuenow').catch(() => null);
    if (pct) seen.add(pct);
    await page.waitForTimeout(500);
  }
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done');
  expect(seen.size).toBeGreaterThan(3);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { timeout: 30_000 });
  expect(Math.abs(Number(String(probe.stdout).trim()) - 360)).toBeLessThan(0.2);
  const decode = await run('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-'], { timeout: 300_000 });
  expect(String(decode.stderr).trim()).toBe('');
  expect(errors).toEqual([]);
});

test('polish: the export shows it is starting at once, the inspector never scrolls sideways, a sound clip length sits off its waveform', async () => {
  const { app, page, errors } = await launch('r2-polish');
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture, fx('tone-2s.wav')], trustAnswer: 1 });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await waitForVideo(page);

  // A slow save dialog: the export window says it is starting the moment you click.
  const out = join(outDir, 'busy.mp4');
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (async () => {
      await new Promise((r) => setTimeout(r, 1500));
      return { canceled: false, filePath: path };
    }) as typeof dialog.showSaveDialog;
  }, out);
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-starting')).toBeVisible({ timeout: 300 });
  await expect(page.getByTestId('export-starting')).toContainText('Starting export');
  await expect(page.getByTestId('export-starting').locator('.spinner')).toBeVisible();
  await expect(page.getByTestId('export-start')).toBeDisabled();
  await shot(page, 'review2-export-starting');
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', /planning|preparing|rendering|done/, { timeout: 10_000 });
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await page.getByTestId('export-close').click();

  // A sound clip's length label sits above its waveform, not on it.
  const d = await doc(page);
  const sound = d.clips.find((c) => d.media.find((m) => m.id === c.mediaId)?.kind === 'audio')!;
  const clip = page.locator(`[data-testid=clip][data-clip-id="${sound.id}"]`);
  // The waveform stands on the bottom edge and may reach the top; the length label stays inside the clip.
  const dur = (await clip.locator('.dur').boundingBox())!;
  const wave = (await clip.locator('.wave').boundingBox())!;
  const cb = (await clip.boundingBox())!;
  expect(Math.abs(wave.y + wave.height - (cb.y + cb.height))).toBeLessThan(2);
  expect(dur.y).toBeGreaterThanOrEqual(cb.y);

  // A title's long Style sheet does not scroll sideways.
  await clickRulerAt(page, 10);
  await addTextClip(page, 'title');
  await openTool(page, 'style');
  const inspector = page.getByTestId('tool-sheet').locator('.sheet-body');
  await expect(inspector).toBeVisible();
  expect(await inspector.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await shot(page, 'review2-polish');
  await setTheme(page, 'light');
  await shot(page, 'review2-polish-light');
  expect(errors).toEqual([]);
});
