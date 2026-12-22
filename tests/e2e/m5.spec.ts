import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { Editor, clipGainAt, type Author, type Clip, type Doc } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { applyAsAgent, dismissToasts, doc, expect, exportAsPreviewed, fixture, frame, launch, openProjectViaMenu, openTool, previewRgb, setSize, setTheme, shot, stubDialogs, test, tmpDir, version, worstBlock } from './helpers';

/**
 * Keyframes. A diamond beside each slider, diamonds on the clips,
 * ready-made animations, agents in one call, and the export showing every frame as the preview does.
 */

const USER: Author = { kind: 'user', name: 'You' };
type KeyClip = { id: string; start: number; keyframes?: Record<string, { at: number; value: number; ease?: string }[]>; transform?: { x: number; y: number; scale: number; rotation: number }; edits?: { edit: string; by: { name: string } }[] };

const seek = (page: Page, f: number) => page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
const clipOf = async (page: Page, id: string) => ((await doc(page)).clips as KeyClip[]).find((c) => c.id === id)!;
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const diamonds = (page: Page, id: string) => clipEl(page, id).getByTestId('key-diamond');
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** talk.mp4 as one clip on V1 (c1, 0-240) and its sound on A1; or a project made by `make`. */
async function openProject(name: string, opts: { size?: [number, number]; chat?: 'open' | 'closed'; make?: (ed: Editor, dir: string) => void; clips?: number } = {}) {
  const dir = join(tmpDir, `m5-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const ed = new Editor();
  if (opts.make) opts.make(ed, dir);
  else {
    const video = join(dir, 'media', 'talk.mp4');
    copyFileSync(fixture, video);
    const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
    run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
    run({ type: 'addClip', clip: { id: 'c1', trackId: track('video'), mediaId: 'm1', start: 0, in: 0, out: 240 } });
  }
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const launched = await launch(`m5-${name}`, 'e2e', { chat: opts.chat ?? 'closed', env: { CUTROOM_CHAT_MOCK: '1' } });
  await setSize(launched.app, launched.page, ...(opts.size ?? [1440, 900]));
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(opts.clips ?? 1);
  await dismissToasts(launched.page);
  return { ...launched, path, dir };
}

/** Where the picture of a clip is in the preview, in project pixels (from its element's box). */
async function previewBox(page: Page, clipId: string) {
  return page.evaluate((id) => {
    const stage = document.querySelector<HTMLElement>('[data-testid=preview-stage]')!;
    const el = stage.querySelector<HTMLElement>(`video[data-clip-id="${id}"], img[data-clip-id="${id}"]`)!;
    const s = stage.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const k = s.width / stage.offsetWidth;
    return { x: (r.left - s.left) / k, y: (r.top - s.top) / k, w: r.width / k, h: r.height / k };
  }, clipId);
}

test('sheet and timeline: add, change, ease, jump, move and delete keyframes (each one undo step)', async () => {
  const { app, page, errors } = await openProject('sheet');
  await setTheme(page, 'dark');
  await clipEl(page, 'c1').click({ position: { x: 30, y: 20 } });
  await openTool(page, 'position');
  await seek(page, 30);
  const key = page.getByTestId('clip-scale-key');
  await expect(key).toHaveAttribute('data-state', 'none');
  await expect(key).toHaveAttribute('title', 'Add a scale keyframe at the playhead');
  await key.click();
  await expect(key).toHaveAttribute('data-state', 'on');
  expect((await clipOf(page, 'c1')).keyframes).toEqual({ scale: [{ at: 30, value: 1 }] });
  // Elsewhere: the diamond is hollow; moving the slider there adds a keyframe (not the clip's own scale).
  await seek(page, 90);
  await expect(key).toHaveAttribute('data-state', 'elsewhere');
  const slider = page.getByTestId('clip-scale');
  await slider.focus();
  const before = await version(page);
  for (let i = 0; i < 50; i += 1) await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes?.scale?.map((k) => [k.at, k.value])).toEqual([
    [30, 1],
    [90, 0.5],
  ]);
  expect((await clipOf(page, 'c1')).transform).toBeUndefined();
  // The burst of 50 presses is one change (one undo step, one History line).
  expect(await version(page)).toBe(before + 1);
  await expect(key).toHaveAttribute('data-state', 'on');
  // The value shown follows the playhead (paused): halfway in the eased move.
  await seek(page, 60);
  await expect(page.getByTestId('clip-scale-value')).toHaveText('75%');
  // The preview's picture is three quarters of its size there.
  const box = await previewBox(page, 'c1');
  expect(box.w).toBeCloseTo(1280 * 0.75, 0);
  // Arrows jump to the previous and next keyframes.
  await page.getByTestId('clip-scale-key-prev').click();
  expect(await frame(page)).toBe(30);
  await page.getByTestId('clip-scale-key-next').click();
  expect(await frame(page)).toBe(90);
  // Easing of the keyframe on the playhead.
  await seek(page, 30);
  await expect(page.getByTestId('key-ease-inOut')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('key-ease-linear').click();
  expect((await clipOf(page, 'c1')).keyframes!.scale[0]).toEqual({ at: 30, value: 1, ease: 'linear' });
  await seek(page, 60);
  await shot(page, 'm5-01-sheet-dark-1440');
  // The badge on the clip, and its diamonds along the bottom.
  await expect(clipEl(page, 'c1').locator('[data-testid=edit-badge][data-edit=position]')).toHaveCount(1);
  await expect(diamonds(page, 'c1')).toHaveCount(2);
  await expect(diamonds(page, 'c1').first()).toHaveAttribute('title', 'Keyframe at 0:01: scale. Click to go there, drag to move, Delete to remove.');
  // Click one: the playhead goes there.
  await diamonds(page, 'c1').nth(1).click();
  expect(await frame(page)).toBe(90);
  // Drag it later by about a second (it snaps to nothing here): one undo step moves it back.
  await seek(page, 200);
  const d = (await diamonds(page, 'c1').nth(1).boundingBox())!;
  const zoom = await clipEl(page, 'c1').evaluate((el) => el.getBoundingClientRect().width / 240);
  await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
  await page.mouse.down();
  await page.mouse.move(d.x + d.width / 2 + 15 * zoom, d.y + d.height / 2, { steps: 3 });
  await page.mouse.move(d.x + d.width / 2 + 30 * zoom, d.y + d.height / 2, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale.map((k) => k.at)).toEqual([30, 120]);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale.map((k) => k.at)).toEqual([30, 90]);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale.map((k) => k.at)).toEqual([30, 120]);
  // Snapping: dragged near the playhead (200), it lands on it.
  const d2 = (await diamonds(page, 'c1').nth(1).boundingBox())!;
  await page.mouse.move(d2.x + d2.width / 2, d2.y + d2.height / 2);
  await page.mouse.down();
  await page.mouse.move(d2.x + d2.width / 2 + 40 * zoom, d2.y + d2.height / 2, { steps: 3 });
  await page.mouse.move(d2.x + d2.width / 2 + 79 * zoom, d2.y + d2.height / 2, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale.map((k) => k.at)).toEqual([30, 200]);
  // Right-click: the easing menu.
  await diamonds(page, 'c1').nth(1).click({ button: 'right' });
  await page.getByTestId('key-menu-ease-out').click();
  expect((await clipOf(page, 'c1')).keyframes!.scale[1].ease).toBe('out');
  // A box along the row picks both; Delete takes them off in one step, and the value at the playhead stays.
  const lane = (await clipEl(page, 'c1').locator('[data-testid=key-lane][data-row=picture]').boundingBox())!;
  await seek(page, 115);
  // (From inside the clip's ends: its trim handles sit over the very ends.)
  await page.mouse.move(lane.x + 15 * zoom, lane.y + lane.height / 2);
  await page.mouse.down();
  await page.mouse.move(lane.x + 225 * zoom, lane.y + lane.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(clipEl(page, 'c1').locator('[data-testid=key-diamond][aria-pressed=true]')).toHaveCount(2);
  await shot(page, 'm5-02-diamonds-selected-dark-1440');
  // The box gave the picked diamonds the keyboard: Delete removes them, never the clip.
  await expect(diamonds(page, 'c1').first()).toBeFocused();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes).toBeUndefined();
  // The clip is still there (Delete went to the keyframes, not the clip).
  await expect(clipEl(page, 'c1')).toHaveCount(1);
  expect((await clipOf(page, 'c1')).transform!.scale).toBeGreaterThan(0.5);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => Object.keys((await clipOf(page, 'c1')).keyframes ?? {})).toEqual(['scale']);
  expect(errors).toEqual([]);
  await app.close();
});

test('animations: shrink to corner (each corner), punch in, slow push-in and Ken Burns make keyframes at the playhead', async () => {
  const { app, page, errors } = await openProject('presets');
  await setTheme(page, 'dark');
  await clipEl(page, 'c1').click({ position: { x: 30, y: 20 } });
  await openTool(page, 'position');
  await seek(page, 30);
  await page.getByTestId('animations').click();
  await page.getByTestId('preset-shrink-top-left').click();
  const c = await clipOf(page, 'c1');
  expect(Object.keys(c.keyframes!).sort()).toEqual(['scale', 'x', 'y']);
  expect(c.keyframes!.scale.map((k) => k.at)).toEqual([30, 45]);
  // At its end the picture sits in the top-left corner (4% in).
  await seek(page, 60);
  const box = await previewBox(page, 'c1');
  expect(box.x).toBeCloseTo(29, -0.5);
  expect(box.y).toBeCloseTo(29, -0.5);
  expect(box.w).toBeCloseTo(1280 * 0.35, 0);
  await seek(page, 38);
  await shot(page, 'm5-03-shrink-mid-dark-1440');
  for (const corner of ['top-right', 'bottom-left', 'bottom-right'] as const) {
    await page.getByTestId(`preset-shrink-${corner}`).click();
    const k = (await clipOf(page, 'c1')).keyframes!;
    expect(Math.sign(k.x.at(-1)!.value)).toBe(corner.endsWith('left') ? -1 : 1);
    expect(Math.sign(k.y.at(-1)!.value)).toBe(corner.startsWith('top') ? -1 : 1);
  }
  await page.getByTestId('sheet-reset').click();
  expect((await clipOf(page, 'c1')).keyframes).toBeUndefined();
  await seek(page, 60);
  await page.getByTestId('preset-punchIn').click();
  expect((await clipOf(page, 'c1')).keyframes!.scale.map((k) => [k.at, k.value])).toEqual([
    [60, 1],
    [63, 1.25],
  ]);
  await page.getByTestId('preset-pushIn').click();
  expect((await clipOf(page, 'c1')).keyframes!.scale.map((k) => k.at)).toEqual([60, 239]);
  await seek(page, 0);
  await page.getByTestId('preset-kenBurns').click();
  const kb = (await clipOf(page, 'c1')).keyframes!;
  expect(kb.scale.map((k) => k.at)).toEqual([0, 239]);
  // Ken Burns starts exactly where the picture is (no jump) and pans only as far as the zoom covers.
  expect(kb.x[0].value).toBe(0);
  expect(kb.x[1].value).toBeLessThan(0);
  expect(kb.scale[0].value).toBe(1);
  // No room after the playhead: it says so (a toast), nothing changes.
  await seek(page, 239);
  await page.getByTestId('preset-punchIn').click();
  await expect(page.getByTestId('toast').last()).toContainText('Put the playhead inside the clip');
  expect(errors).toEqual([]);
  await app.close();
});

test('an agent animates in one call: "shrink my video into the top left" from the chat (mocked model)', async () => {
  const { app, page, errors } = await openProject('agent', { chat: 'open' });
  await page.getByTestId('chat-input').fill('Shrink my video into the top left');
  await page.getByTestId('chat-input').press('Enter');
  await expect.poll(async () => Object.keys((await clipOf(page, 'c1')).keyframes ?? {}).sort(), { timeout: 20_000 }).toEqual(['scale', 'x', 'y']);
  const c = await clipOf(page, 'c1');
  expect(c.edits).toEqual([expect.objectContaining({ edit: 'position', by: expect.objectContaining({ name: 'Claude' }) })]);
  await expect(diamonds(page, 'c1')).toHaveCount(2);
  await expect(clipEl(page, 'c1').locator('[data-testid=edit-badge][data-edit=position]')).toHaveAttribute('data-by', 'Claude');
  await seek(page, 40);
  await shot(page, 'm5-04-agent-chat-dark-1440');
  expect(errors).toEqual([]);
  await app.close();
});

test('save and reopen: the keyframes come back; the crop and adjust sheets have diamonds too', async () => {
  const { app, page, errors, path } = await openProject('reopen');
  expect(await applyAsAgent(page, { type: 'setKeyframes', clipId: 'c1', keyframes: { saturation: [{ at: 60, value: 1 }, { at: 120, value: 0 }], cropLeft: [{ at: 0, value: 0 }, { at: 60, value: 0.3, ease: 'out' }] } })).toBeNull();
  await page.keyboard.press(`${mod}+s`);
  await expect.poll(() => (JSON.parse(readFileSync(path, 'utf8')) as { doc: Doc }).doc.clips[0].keyframes?.saturation?.length ?? 0).toBe(2);
  await app.close();
  const again = await launch('m5-reopen-2', 'e2e', { chat: 'closed' });
  await setSize(again.app, again.page, 1440, 900);
  await stubDialogs(again.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(again.page);
  await expect(again.page.getByTestId('clip')).toHaveCount(1);
  const back = await clipOf(again.page, 'c1');
  expect(back.keyframes).toEqual({ cropLeft: [{ at: 0, value: 0 }, { at: 60, value: 0.3, ease: 'out' }], saturation: [{ at: 60, value: 1 }, { at: 120, value: 0 }] });
  await dismissToasts(again.page);
  await clipEl(again.page, 'c1').click({ position: { x: 30, y: 20 } });
  await seek(again.page, 90);
  await openTool(again.page, 'adjust');
  await expect(again.page.getByTestId('clip-saturation-key')).toHaveAttribute('data-state', 'elsewhere');
  await expect(again.page.getByTestId('clip-saturation-value')).toHaveText('50%');
  await shot(again.page, 'm5-05-adjust-grey-drain-dark-1440');
  await openTool(again.page, 'crop');
  await expect(again.page.getByTestId('crop-key')).toHaveAttribute('data-state', 'elsewhere');
  expect(again.errors).toEqual([]);
  expect(errors).toEqual([]);
  await again.app.close();
});

/** A frame as 160x90 RGB bytes, decoded by ffmpeg (from a PNG screenshot or an exported video frame). */
function smallFrame(file: string, frameIndex?: number): Buffer {
  const vf = frameIndex === undefined ? 'scale=160:90:flags=area' : `select=eq(n\\,${frameIndex}),scale=160:90:flags=area`;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { timeout: 60_000, maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return r.stdout as Buffer;
}

for (const fps of [30, 59.94]) {
  test(`export matches the preview at ${fps} fps: scale, position, rotation, crop and opacity at keyframes, mid-ease and the edges; volume levels`, async () => {
    test.setTimeout(300_000);
    const n = Math.round(fps * 2);
    const { app, page, errors, dir } = await openProject(`export-${fps}`, {
      make: (ed, d) => {
        // Smooth colour (no sharp detail, so a sub-pixel step never matters) with a tone, tagged BT.709.
        const sweep = "geq=r='255*(0.3+0.6*X/W)':g='255*(0.2+0.6*Y/H)':b='255*(0.8-0.5*X/W)'";
        const media = join(d, 'media', 'sweep.mp4');
        const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=1280x720:r=30:d=2.2,format=gbrp', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.2', '-vf', `${sweep},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`, '-c:v', 'libx264', '-crf', '6', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'aac', '-shortest', media], { timeout: 60_000 });
        if (g.status !== 0) throw new Error(String(g.stderr));
        const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
        run({ type: 'setSettings', settings: { width: 1280, height: 720, fps } });
        run({ type: 'addMedia', media: { id: 'm1', path: media, name: 'sweep.mp4', kind: 'video', probe: { durationSec: 2.2, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
        run({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm1', start: 0, in: 0, out: n } });
        const a = Math.round(n * 0.25);
        const b = Math.round(n * 0.75);
        run({
          type: 'setKeyframes',
          clipId: 'c1',
          keyframes: {
            scale: [{ at: a, value: 1 }, { at: b, value: 0.55 }],
            x: [{ at: a, value: 0 }, { at: b, value: -220 }],
            y: [{ at: a, value: 0 }, { at: b, value: 90, ease: 'out' }],
            rotation: [{ at: a, value: 0 }, { at: b, value: 12, ease: 'linear' }],
            cropLeft: [{ at: a, value: 0 }, { at: b, value: 0.15 }],
            opacity: [{ at: a, value: 1, ease: 'linear' }, { at: b, value: 0.6 }],
            volume: [{ at: a, value: 1, ease: 'linear' }, { at: b, value: 0.3 }],
          },
        });
      },
    });
    void dir;
    const outDir = test.info().outputPath('export');
    mkdirSync(outDir, { recursive: true });
    const out = join(outDir, 'export.mp4');
    await stubDialogs(app, { save: out });
    await page.keyboard.press(`${mod}+e`);
    await page.getByTestId('export-ratio-project').click();
    await page.getByTestId('export-quality-high').click();
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
    expect(existsSync(out)).toBe(true);
    await page.getByTestId('export-close').click();
    await page.keyboard.press('Escape');
    const a = Math.round(n * 0.25);
    const b = Math.round(n * 0.75);
    const c = (await clipOf(page, 'c1')) as unknown as Clip;
    const seen = new Map<number, Buffer>();
    for (const f of [0, a, Math.round((a + b) / 2), Math.round(a + (b - a) * 0.3), b, n - 1]) {
      await seek(page, f);
      seen.set(f, await previewRgb(page));
      // The preview's sound level there is the core's (the export's levels are checked sample by sample in the unit tests).
      const gain = Number(await page.locator('[data-testid=preview-video-layer] video[data-clip-id="c1"]').getAttribute('data-gain'));
      expect(gain).toBeCloseTo(clipGainAt(c, f), 2);
    }
    // The export's sound level in the middle of the move, against the core.
    const pcm = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'], { timeout: 60_000, maxBuffer: 1 << 26 }).stdout as Buffer;
    const s = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    const rms = (t: number) => {
      let sum = 0;
      const i0 = Math.round(t * 48000) - 600;
      for (let i = i0; i < i0 + 1200; i += 1) sum += s[i] * s[i];
      return Math.sqrt(sum / 1200);
    };
    const F = fps === 59.94 ? 60000 / 1001 : fps;
    const unit = rms(0.1);
    const mid = Math.round((a + b) / 2);
    expect(rms((mid + 0.5) / F) / unit).toBeCloseTo(clipGainAt(c, mid + 0.5), 1);
    // The export, shown by the same preview, frame by frame (the same-path check, helpers.ts exportAsPreviewed).
    const exported = await exportAsPreviewed({ app, page, errors }, out, [...seen.keys()]);
    let worstAll = 0;
    for (const [f, px] of seen) {
      const worst = worstBlock(px, exported.get(f)!);
      worstAll = Math.max(worstAll, worst);
      console.log(`keyframes at ${fps} fps: preview vs export (same path) at frame ${f}: worst 10x10 block ${worst.toFixed(2)} of 255`);
      expect(worst, `frame ${f}`).toBeLessThan(8);
    }
    console.log(`keyframes at ${fps} fps: worst block over all frames ${worstAll.toFixed(2)} of 255`);
    expect(errors).toEqual([]);
    await app.close();
  });
}

/** How far an untagged file's colours in the export may be from the preview's, of 255. */
const UNTAGGED_LIMIT = 8;

/** The 75% bars and the strong red, left to right (the same as tests/core/m5-color-convention.test.ts). */
const BARS = [
  [191, 191, 191],
  [191, 191, 0],
  [0, 191, 191],
  [0, 191, 0],
  [191, 0, 191],
  [191, 0, 0],
  [0, 0, 191],
  [230, 40, 40],
] as const;

test('untagged color: SD (480p, made with BT.601) and HD (1080p, BT.709) bars look in the export as they did in the preview', async () => {
  test.setTimeout(300_000);
  const { app, page, errors } = await openProject('untagged', {
    clips: 2,
    make: (ed, d) => {
      const n = BARS.length;
      const pick = (k: number) => BARS.reduceRight<string>((acc, b, i) => (i === n - 1 ? String(b[k]) : `if(lt(X*${n},W*${i + 1}),${b[k]},${acc})`), '');
      const make = (name: string, w: number, h: number, matrix: string) => {
        const path = join(d, 'media', `${name}.mp4`);
        // Untagged, as a camera or tool that writes no colour tags.
        const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${w}x${h}:r=30:d=1.1,format=gbrp`, '-vf', `geq=r='${pick(0)}':g='${pick(1)}':b='${pick(2)}',scale=out_color_matrix=${matrix}:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown:range=unknown`, '-c:v', 'libx264', '-crf', '4', path], { timeout: 60_000 });
        if (g.status !== 0) throw new Error(String(g.stderr));
        return path;
      };
      const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
      run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'sd', path: make('sd', 854, 480, 'bt601'), name: 'sd.mp4', kind: 'video', probe: { durationSec: 1.1, hasVideo: true, hasAudio: false, width: 854, height: 480, fps: 30 }, proxy: null } });
      run({ type: 'addMedia', media: { id: 'hd', path: make('hd', 1920, 1080, 'bt709'), name: 'hd.mp4', kind: 'video', probe: { durationSec: 1.1, hasVideo: true, hasAudio: false, width: 1920, height: 1080, fps: 30 }, proxy: null } });
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'sd', start: 0, in: 0, out: 30, fit: 'fill' } });
      run({ type: 'addClip', clip: { id: 'c2', trackId: v, mediaId: 'hd', start: 30, in: 0, out: 30, fit: 'fill' } });
    },
  });
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'export.mp4');
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  /** Each bar's centre (RGB) in a 160x90 frame. */
  const bars = (px: Buffer) => BARS.map((_, i) => {
    const x = Math.round(((i + 0.5) / BARS.length) * 160);
    const sum = [0, 0, 0];
    for (let y = 40; y < 50; y += 1) for (let xx = x - 3; xx < x + 3; xx += 1) for (let k = 0; k < 3; k += 1) sum[k] += px[(y * 160 + xx) * 3 + k];
    return sum.map((v) => v / 60);
  });
  const fmt = (b: number[][]) => b.map((c) => c.map((v) => v.toFixed(0)).join(',')).join(' ');
  const shots = [['c1', 15, 'SD'], ['c2', 45, 'HD']] as const;
  const seen = new Map<number, number[][]>();
  for (const [, f] of shots) {
    await seek(page, f);
    await expect.poll(() => frame(page)).toBe(f);
    seen.set(f, bars(await previewRgb(page, '160:90', 800)));
  }
  // The file itself: untagged HD video is read as BT.709 (as the preview shows it), so the HD bars,
  // made with BT.709, come out as made. (The SD bars were made with BT.601, as old SD files are: they
  // come out as the preview showed them, checked next. The preview reads untagged SD as BT.709 on a
  // Mac and as BT.601 on Linux, and the export follows it: src/shared/colorMatrix.ts.)
  {
    const made = bars(smallFrame(out, 45));
    console.log(`untagged HD: the export holds ${fmt(made)}`);
    BARS.forEach((bar, i) => {
      for (let k = 0; k < 3; k += 1) expect(Math.abs(made[i][k] - bar[k]), `HD bar ${i} channel ${k}: the export against the bars as made`).toBeLessThanOrEqual(6);
    });
  }
  // And the export, shown by the same preview, has the colours the preview showed for the files
  // (the same-path check, helpers.ts exportAsPreviewed).
  const exported = await exportAsPreviewed({ app, page, errors }, out, shots.map((x) => x[1]));
  for (const [, f, label] of shots) {
    const was = seen.get(f)!;
    const now = bars(exported.get(f)!);
    console.log(`untagged ${label}: preview ${fmt(was)} | the export in the preview ${fmt(now)}`);
    BARS.forEach((_, i) => {
      for (let k = 0; k < 3; k += 1) expect(Math.abs(was[i][k] - now[i][k]), `${label} bar ${i} channel ${k}: preview against the export in the preview`).toBeLessThanOrEqual(UNTAGGED_LIMIT);
    });
  }
  expect(errors).toEqual([]);
  await app.close();
});

test('screens: dark and light, 1280 with the chat open and 1440', async () => {
  const { app, page, errors } = await openProject('screens', { size: [1280, 800], chat: 'open' });
  expect(await applyAsAgent(page, { type: 'setKeyframes', clipId: 'c1', keyframes: { scale: [{ at: 30, value: 1 }, { at: 60, value: 0.4 }], x: [{ at: 30, value: 0 }, { at: 60, value: -350 }], opacity: [{ at: 90, value: 1 }, { at: 150, value: 0.3 }] } })).toBeNull();
  await clipEl(page, 'c1').click({ position: { x: 30, y: 20 } });
  await seek(page, 60);
  for (const theme of ['dark', 'light'] as const) {
    await setTheme(page, theme);
    await openTool(page, 'position');
    await shot(page, `m5-06-transform-${theme}-1280-chat`);
    await openTool(page, 'adjust');
    await shot(page, `m5-07-adjust-${theme}-1280-chat`);
  }
  await setSize(app, page, 1440, 900);
  for (const theme of ['dark', 'light'] as const) {
    await setTheme(page, theme);
    await openTool(page, 'position');
    await page.getByTestId('animations').click();
    await shot(page, `m5-08-animations-${theme}-1440`);
    await page.keyboard.press('Escape');
  }
  // The narrow sheet keeps every diamond and arrow on screen, beside its value.
  await setSize(app, page, 1280, 800);
  await openTool(page, 'position');
  for (const id of ['clip-scale', 'clip-x', 'clip-y', 'clip-rotation']) {
    const k = (await page.getByTestId(`${id}-keys`).boundingBox())!;
    const sheet = (await page.getByTestId('tool-sheet').boundingBox())!;
    expect(k.x + k.width).toBeLessThanOrEqual(sheet.x + sheet.width);
  }
  expect(errors).toEqual([]);
  await app.close();
});

test('perf: four keyframed 1080p clips play without re-rendering the editor per frame', async () => {
  test.setTimeout(240_000);
  const { app, page, errors } = await openProject('perf', {
    clips: 4,
    make: (ed, d) => {
      const media = join(d, 'media', 'hd.mp4');
      const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', media], { timeout: 120_000 });
      if (g.status !== 0) throw new Error(String(g.stderr));
      const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
      run({ type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
      run({ type: 'addMedia', media: { id: 'm1', path: media, name: 'hd.mp4', kind: 'video', probe: { durationSec: 6, hasVideo: true, hasAudio: false, width: 1080, height: 1920, fps: 30 }, proxy: null } });
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      for (let i = 0; i < 4; i += 1) {
        const trackId = i === 0 ? v : `v${i}`;
        if (i > 0) run({ type: 'addTrack', track: { id: trackId, name: `Video ${i + 1}`, kind: 'video' }, index: 0 });
        run({ type: 'addClip', clip: { id: `c${i}`, trackId, mediaId: 'm1', start: 0, in: 0, out: 180 } });
        run({ type: 'setKeyframes', clipId: `c${i}`, keyframes: { scale: [{ at: 0, value: 1 - i * 0.2 }, { at: 179, value: 0.3 }], x: [{ at: 0, value: -200 + i * 100 }, { at: 179, value: 200 - i * 100 }], rotation: [{ at: 0, value: 0 }, { at: 179, value: 20 * i }], opacity: [{ at: 0, value: 1 }, { at: 179, value: 0.5 }] } });
      }
    },
  });
  await page.waitForTimeout(1500);
  const renders = () => page.evaluate(() => ({ ...((window as unknown as { __cutroomRenders?: Record<string, number> }).__cutroomRenders ?? {}) }));
  /** Play 4 s from the start; the frame times (rAF) and how often the editor and the timeline rendered. */
  const measure = async () => {
    await seek(page, 0);
    await page.waitForTimeout(500);
    const before = await renders();
    await page.evaluate(() => {
      const w = window as unknown as { __m: { d: number[]; on: boolean } };
      w.__m = { d: [], on: true };
      let last = performance.now();
      const loop = () => {
        if (!w.__m.on) return;
        const now = performance.now();
        w.__m.d.push(now - last);
        last = now;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
    await page.keyboard.press('Space');
    await page.waitForTimeout(4000);
    await page.keyboard.press('Space');
    const frames = await page.evaluate(() => {
      const w = window as unknown as { __m: { d: number[]; on: boolean } };
      w.__m.on = false;
      const d = w.__m.d.slice(2).sort((a, b) => a - b);
      return { n: d.length, median: d[Math.floor(d.length / 2)], p95: d[Math.floor(d.length * 0.95)], over33: d.filter((x) => x > 33.4).length / d.length };
    });
    const after = await renders();
    return { ...frames, played: await frame(page), editor: (after.app ?? 0) - (before.app ?? 0), timeline: (after.timeline ?? 0) - (before.timeline ?? 0) };
  };
  const keyed = await measure();
  // The same four clips without keyframes, for comparison.
  for (let i = 0; i < 4; i += 1) expect(await applyAsAgent(page, { type: 'setKeyframes', clipId: `c${i}`, keyframes: { scale: null, x: null, rotation: null, opacity: null } })).toBeNull();
  const plain = await measure();
  const line = (m: typeof keyed) => `${m.n} frames, median ${m.median.toFixed(1)} ms, p95 ${m.p95.toFixed(1)} ms, ${(m.over33 * 100).toFixed(1)}% over 33 ms, editor renders ${m.editor}, timeline renders ${m.timeline}`;
  console.log(`perf: 4 keyframed 1080x1920 clips playing 4 s: ${line(keyed)}`);
  console.log(`perf: the same clips without keyframes:       ${line(plain)}`);
  expect(keyed.played).toBeGreaterThan(60);
  // Not one render per frame (about 120 frames played): a handful when playing starts and stops.
  expect(keyed.editor).toBeLessThan(20);
  // Keyframes cost no more than a few milliseconds a frame over the same clips without them.
  expect(keyed.p95).toBeLessThan(plain.p95 + 8);
  expect(errors).toEqual([]);
  await app.close();
});

test('typed values, resets, the sheet diamond and Option+K, easing beside the diamond, Mute apart from the keyframes, audio diamonds on their own row, Tab to the diamonds', async () => {
  const { page, errors } = await openProject('review');
  await setTheme(page, 'dark');
  await clipEl(page, 'c1').click({ position: { x: 30, y: 20 } });
  await openTool(page, 'position');
  await seek(page, 30);
  // The sheet's own diamond keyframes every Transform value at the playhead; Option+K takes them off.
  const sheetKey = page.getByTestId('sheet-key');
  await expect(sheetKey).toHaveAttribute('title', 'Keyframe every value here at the playhead (Option+K)');
  await sheetKey.click();
  expect(Object.keys((await clipOf(page, 'c1')).keyframes!).sort()).toEqual(['rotation', 'scale', 'x', 'y']);
  await page.keyboard.press('Alt+k');
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes).toBeUndefined();
  await page.keyboard.press('Alt+k');
  await expect.poll(async () => Object.keys((await clipOf(page, 'c1')).keyframes ?? {}).length).toBe(4);
  // A typed value: Escape leaves it, Enter sets it (a keyframe at the playhead, since scale is animated).
  await page.getByTestId('clip-scale-value').click();
  await page.getByTestId('clip-scale-field').fill('150');
  await page.getByTestId('clip-scale-field').press('Escape');
  await expect(page.getByTestId('tool-sheet')).toBeVisible();
  expect((await clipOf(page, 'c1')).keyframes!.scale[0].value).toBe(1);
  await page.getByTestId('clip-scale-value').click();
  await page.getByTestId('clip-scale-field').fill('150');
  await page.getByTestId('clip-scale-field').press('Enter');
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale[0].value).toBe(1.5);
  // Its reset puts back 100%.
  await page.getByTestId('clip-scale-reset').click();
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale[0].value).toBe(1);
  // The Easing row sits right under the first value with a keyframe on the playhead, in view.
  const ease = page.getByTestId('key-ease-seg');
  await expect(ease).toBeVisible();
  const scaleRow = (await page.getByTestId('clip-scale').boundingBox())!;
  const easeBox = (await ease.boundingBox())!;
  expect(easeBox.y).toBeGreaterThan(scaleRow.y);
  expect(easeBox.y - scaleRow.y).toBeLessThan(90);
  await shot(page, 'm5-09-sheet-key-easing-dark-1440');
  // Mute on a ducked clip: its own switch; the volume keyframes stay.
  expect(await applyAsAgent(page, { type: 'setKeyframes', clipId: 'c1', keyframes: { volume: [{ at: 60, value: 1 }, { at: 90, value: 0.2 }] } })).toBeNull();
  await openTool(page, 'volume');
  await page.getByTestId('clip-mute').check();
  const muted = await clipOf(page, 'c1');
  expect((muted as unknown as { muted?: boolean }).muted).toBe(true);
  expect(muted.keyframes!.volume).toHaveLength(2);
  await page.getByTestId('clip-mute').uncheck();
  // The volume's diamonds are on their own row (the audio band), apart from the picture's.
  await expect(clipEl(page, 'c1').locator('[data-testid=key-lane][data-row=audio] [data-testid=key-diamond]')).toHaveCount(2);
  await expect(clipEl(page, 'c1').locator('[data-testid=key-lane][data-row=picture] [data-testid=key-diamond]')).toHaveCount(1);
  // Dragging the picture's diamond moves only the picture's keyframes.
  const d = (await clipEl(page, 'c1').locator('[data-testid=key-lane][data-row=picture] [data-testid=key-diamond]').first().boundingBox())!;
  const zoom = await clipEl(page, 'c1').evaluate((el) => el.getBoundingClientRect().width / 240);
  await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
  await page.mouse.down();
  await page.mouse.move(d.x + d.width / 2 + 10 * zoom, d.y + d.height / 2, { steps: 3 });
  await page.mouse.move(d.x + d.width / 2 + 20 * zoom, d.y + d.height / 2, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.scale[0].at).not.toBe(30);
  expect((await clipOf(page, 'c1')).keyframes!.volume.map((k) => k.at)).toEqual([60, 90]);
  // The keyboard reaches the diamonds: Tab from the clip, arrows between them, Delete removes the focused one.
  const audioDots = clipEl(page, 'c1').locator('[data-testid=key-lane][data-row=audio] [data-testid=key-diamond]');
  await audioDots.first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(audioDots.nth(1)).toBeFocused();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await clipOf(page, 'c1')).keyframes!.volume.map((k) => k.at)).toEqual([60]);
  await expect(clipEl(page, 'c1')).toHaveCount(1);
  // The animations page: Picture in picture, and Scroll (down or up).
  await openTool(page, 'position');
  await page.getByTestId('animations').click();
  await expect(page.locator('.sheet-line', { hasText: 'Picture in picture' })).toBeVisible();
  await expect(page.getByTestId('preset-scroll-down')).toBeVisible();
  await expect(page.getByTestId('preset-kenBurns')).toHaveAttribute('title', /zooms in slowly and pans across/);
  expect(errors).toEqual([]);
});
