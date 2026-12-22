import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { type Editor } from '../../src/core';
import { appEnv, applyAsAgent, doc, expect, launch, type Launched, makeTalkProject, mediaCache, openInto, openSaved, openTool, root, type Run, setTheme, shot, stubDialogs, test, tmpDir, version, exportAsPreviewed, previewRgb } from './helpers';

/**
 * Feedback after the first real edit. One test (or
 * more) per item, with screenshots in screenshots/ (dark and light, 1280 with the chat open, 1440).
 */

type Crop = { left: number; top: number; right: number; bottom: number };
type ClipX = { id: string; start: number; in: number; out: number; crop?: Crop; opacity?: number; fadeIn?: number; fadeOut?: number; rangeEdits?: { id: string; edit: string; from: number; to: number; opacity?: number; filter?: string }[] };

const seek = (page: Page, f: number) => page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
const clips = async (page: Page) => (await doc(page)).clips as unknown as ClipX[];
const clipOf = async (page: Page, id: string) => (await clips(page)).find((c) => c.id === id)!;
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

/**
 * talk.mp4 as two touching clips on V1 (c1 0-90, c2 90-240) and its sound on A1 (a1 0-240), saved in
 * its own folder (helpers.makeTalkProject). `into`: open it in an app already running (merged tests).
 */
async function openProject(name: string, opts: { size?: [number, number]; chat?: 'open' | 'closed'; build?: (run: Run, ed: Editor) => void; into?: Launched } = {}) {
  const { path, dir, clips } = await makeTalkProject(`m41-${name}`, opts.build);
  const launched = opts.into ? await openInto(opts.into, path, clips) : await openSaved(`m41-${name}`, path, clips, { size: opts.size, chat: opts.chat });
  return { ...launched, path, dir };
}

/** Where frame f is on the ruler (the timeline is scrolled to the start). */
async function rulerX(page: Page, f: number) {
  const r = (await page.getByTestId('ruler').boundingBox())!;
  const zoom = await page.getByTestId('timeline-scroll').evaluate((el) => {
    const c = el.querySelector<HTMLElement>('[data-testid=clip][data-clip-id="c2"]')!;
    return c.offsetLeft / 90;
  });
  return { x: r.x + f * zoom, y: r.y + r.height / 2, zoom };
}

async function dragRuler(page: Page, a: number, b: number) {
  const p0 = await rulerX(page, a);
  const p1 = await rulerX(page, b);
  await page.mouse.move(p0.x + 1, p0.y);
  await page.mouse.down();
  await page.mouse.move((p0.x + p1.x) / 2, p0.y, { steps: 4 });
  await page.mouse.move(p1.x + 1, p1.y, { steps: 4 });
  await page.mouse.up();
}

/** Click a clip at a timeline frame (its lane at that x). */
async function clickClipAt(page: Page, id: string, f: number) {
  const box = (await clipEl(page, id).boundingBox())!;
  const { x } = await rulerX(page, f);
  await page.mouse.click(x + 1, box.y + box.height - 8);
}

/** The words removed from the sheets (behaviour explanations). */
const EXPLANATIONS = [/Later clips/, /keeps its pitch/, /slide to fit/, /make space/, /Fades for the sound/, /Picture fades are under/, /You can also drag/, /Fills the space/, /Starts from the/, /Holds the frame/, /A still frame/];

test('every sheet has room between controls and no explanations; sub-pages open, go back (arrow and Escape) and keep their state', async () => {
  const { app, page, errors } = await openProject('sheets', {
    build: (run, ed) => {
      run({ type: 'addTrack', track: { id: 'tt', name: 'Text', kind: 'text' }, index: 0 });
      run({ type: 'addClip', clip: { id: 'tx', trackId: 'tt', mediaId: null, text: 'Title', start: 0, in: 0, out: 60 } });
      void ed;
    },
  });
  await setTheme(page, 'dark');
  await clipEl(page, 'c2').click();
  await seek(page, 120);
  const sheets = ['speed', 'freeze', 'replace', 'position', 'crop', 'background', 'filters', 'adjust', 'start', 'end', 'volume'];
  for (const id of sheets) {
    await openTool(page, id);
    const sheet = page.getByTestId('tool-sheet');
    const text = await sheet.innerText();
    for (const re of EXPLANATIONS) expect(text, `${id}: ${re}`).not.toMatch(re);
    // Breathing room: controls in the first page sit at least 12 px apart (the sheet gap is 16 px).
    const gaps = await sheet.locator('[data-testid=sheet-page-root]').evaluate((root) => {
      const kids = Array.from(root.children).filter((k) => (k as HTMLElement).offsetHeight > 0) as HTMLElement[];
      const out: number[] = [];
      for (let i = 1; i < kids.length; i += 1) out.push(kids[i].getBoundingClientRect().top - kids[i - 1].getBoundingClientRect().bottom);
      return out;
    });
    for (const g of gaps) expect(g, `${id} gap`).toBeGreaterThanOrEqual(11.5);
    if (['speed', 'adjust', 'volume', 'crop', 'replace'].includes(id)) await shot(page, `m41-01-sheet-${id}-dark-1440`);
  }
  // Freeze: at most a one-line label.
  await openTool(page, 'freeze');
  await expect(page.getByTestId('freeze-where')).toHaveText('Frame at 0:04');
  // Replace's files in Media are a page of their own (no list inside the sheet).
  await page.getByTestId('sheet-close').click();
  // The title clip: Style has Font, Colours and Save look as pages.
  await clipEl(page, 'tx').click();
  await openTool(page, 'style');
  await shot(page, 'm41-02-style-root-dark-1440');
  await page.getByTestId('text-weight-700').click();
  // State kept: the size slider's place stays while a page is open and after going back.
  const page1 = page.getByTestId('sheet-page-root');
  await expect(page1).toBeVisible();
  await page.getByTestId('text-font').click();
  await expect(page.getByTestId('text-font-page')).toBeVisible();

  await expect(page1).toBeHidden();
  await expect(page.getByTestId('sheet-back')).toBeFocused();
  await shot(page, 'm41-03-style-font-page-dark-1440');
  await page.getByTestId('sheet-back').click();
  await expect(page1).toBeVisible();
  await expect(page.getByTestId('text-font')).toBeFocused();
  await expect(page.getByTestId('text-weight-700')).toHaveAttribute('aria-checked', 'true');
  // Escape goes back a page, not out of the sheet; the next Escape closes the sheet.
  await page.getByTestId('text-colours').click();
  await expect(page.getByTestId('text-colours-page')).toBeVisible();
  await page.getByTestId('text-color').fill('#ff0000');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('text-colours-page')).toHaveCount(0);
  await expect(page.getByTestId('tool-sheet')).toBeVisible();
  await expect(page1).toBeVisible();
  await page.getByTestId('text-colours').click();
  await expect(page.getByTestId('text-color')).toHaveValue('#ff0000');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-sheet')).toHaveCount(0);
  // Reduced motion: the page slide has no duration.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openTool(page, 'style');
  await page.getByTestId('text-save-look').click();
  const anim = await page.getByTestId('text-save-look-page').evaluate((el) => getComputedStyle(el).animationDuration);
  expect(anim).toBe('0s');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Light theme and 1280 with the chat open.
  await setTheme(page, 'light');
  await page.keyboard.press('Escape');
  await clipEl(page, 'c2').click();
  await openTool(page, 'volume');
  await shot(page, 'm41-04-sheet-volume-light-1440');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1280, 800));
  await page.getByTestId('rail-chat').click();
  await expect(page.getByTestId('chat-panel')).toBeVisible();
  await openTool(page, 'adjust');
  await shot(page, 'm41-05-sheet-adjust-light-1280-chat');
  await setTheme(page, 'dark');
  await openTool(page, 'replace');
  await page.getByTestId('replace-from-media').count();
  await shot(page, 'm41-06-sheet-replace-dark-1280-chat');
  // In the narrow sheet the Weight choices get two columns, each with room for its word.
  await page.keyboard.press('Escape');
  await clipEl(page, 'tx').click();
  await openTool(page, 'style');
  for (const w of [400, 600, 700, 800]) {
    const fits = await page.getByTestId(`text-weight-${w}`).evaluate((el) => el.scrollWidth <= el.clientWidth);
    expect(fits, `weight ${w}`).toBe(true);
  }
  const wb = await Promise.all([400, 600, 700, 800].map(async (w) => (await page.getByTestId(`text-weight-${w}`).boundingBox())!));
  expect(Math.min(...wb.map((b) => b.width))).toBeGreaterThan(70);
  await shot(page, 'm41-07-style-weight-dark-1280-chat');
  expect(errors).toEqual([]);
});

test('opacity in Adjust and fades in Volume (one-thing tooltips); split and delete the first part; band edges snap; a range comment has no point option', async () => {
  const L = await openProject('tools');
  const { page, errors } = L;
  await test.step('opacity is in Adjust (whole clip and range), fades are in Volume, one-thing tooltips', async () => {
    await clipEl(page, 'c2').click();
    await expect(page.getByTestId('tool-fade')).toHaveCount(0);
    await expect(page.getByTestId('tool-opacity')).toHaveCount(0);
    await expect(page.getByTestId('tool-detach')).toHaveAttribute('title', "Put this clip's audio on its own track.");
    // Position has no opacity any more.
    await openTool(page, 'position');
    await expect(page.getByTestId('clip-opacity')).toHaveCount(0);
    // Adjust: the opacity slider (whole clip).
    await openTool(page, 'adjust');
    const op = page.getByTestId('clip-opacity');
    await op.focus();
    for (let i = 0; i < 25; i += 1) await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await clipOf(page, 'c2')).opacity).toBe(0.75);
    await expect(page.getByTestId('sheet-reset')).toBeEnabled();
    await expect(page.getByTestId('sheet-reset')).toHaveAttribute('title', 'Back to the original color and opacity');
    // Volume: fades under the volume.
    await openTool(page, 'volume');
    await page.getByTestId('clip-fade-in').focus();
    for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await clipOf(page, 'c2')).fadeIn).toBe(6);
    // The fade handles and the edit badges say one thing (and "you", not "You").
    await expect(clipEl(page, 'c2').getByTestId('fade-in-handle')).toHaveAttribute('title', 'Fade in 0.2 s');
    await expect(clipEl(page, 'c2').getByTestId('fade-out-handle')).toHaveAttribute('title', 'Fade out 0.0 s');
    await expect(clipEl(page, 'c2').locator('[data-testid=edit-badge][data-by=You]').first()).toHaveAttribute('title', /: set by you$/);
    // The badges come after the clip's name, never over it.
    const name = (await clipEl(page, 'c2').locator('.lbl').boundingBox())!;
    const badge = (await clipEl(page, 'c2').locator('[data-testid=edit-badge]').first().boundingBox())!;
    expect(badge.x).toBeGreaterThanOrEqual(name.x + name.width);
    await page.getByTestId('sheet-reset').click();
    await expect.poll(async () => (await clipOf(page, 'c2')).fadeIn).toBeUndefined();
    // A marked part: Adjust's opacity is an edit on that part.
    await page.keyboard.press('Escape');
    await dragRuler(page, 120, 180);
    await clickClipAt(page, 'c2', 150);
    await expect(page.getByTestId('tool-position')).toHaveCount(0);
    await openTool(page, 'adjust');
    await expect(page.getByTestId('sheet-part')).toBeVisible();
    await page.getByTestId('clip-opacity').focus();
    for (let i = 0; i < 50; i += 1) await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await clipOf(page, 'c2')).rangeEdits?.find((r) => r.edit === 'opacity')?.opacity).toBe(0.5);
    await expect(page.getByTestId('sheet-reset')).toHaveAccessibleName('Remove this color and opacity adjustment');
    // Tooltips say one thing.
    for (const [id, want] of [['tool-blade', 'Click a clip to split it there (B)'], ['zoom', 'Zoom']] as const) await expect(page.getByTestId(id)).toHaveAttribute('title', want);
    await expect(clipEl(page, 'c1')).toHaveAttribute('title', 'talk.mp4');
    // The part's name in the clip bar: just what it is ("Editing 0:04–0:06 of talk.mp4").
    await expect(page.getByTestId('clip-identity-name')).toHaveAttribute('title', /^Range 0:04–0:06 of talk\.mp4$/);
    // The paperclip: one short sentence (the privacy note shows when you attach).
    if ((await page.getByTestId('chat-attach').count()) > 0) await expect(page.getByTestId('chat-attach')).toHaveAttribute('title', /^Attach reference files \((⇧⌘A|Ctrl\+Shift\+A)\)$/);
    expect(errors, 'items 3, 4 and 5: opacity is in Adjust (whole clip and range), fades are in Volume, one-thing tooltips: console errors').toEqual([]);
  });
  await test.step('split and delete the first part: the rest starts at 0, its audio too; one undo step', async () => {
    await openProject('void', { into: L });
    // The sound is a separate clip of the same file here: delete it first so only the picture is under 0-90.
    await clipEl(page, 'c1').click();
    await page.keyboard.press('Delete');
    // c1 was under the sound a1 (0-240): nothing moved.
    expect((await clipOf(page, 'c2')).start).toBe(90);
    await clipEl(page, 'a1').click();
    await seek(page, 90);
    await page.keyboard.press('s');
    // (Wait for the split: read too early, the whole sound clip was taken for its first part and deleted.)
    await expect.poll(async () => (await clips(page)).filter((c) => c.id !== 'c2').length).toBe(2);
    const pieces = (await clips(page)).filter((c) => c.id !== 'c2');
    const head = pieces.find((c) => c.start === 0)!;
    await clipEl(page, head.id).click();
    await page.keyboard.press('Delete');
    await expect.poll(async () => (await clipOf(page, 'c2')).start).toBe(0);
    const rest = (await clips(page)).find((c) => c.id !== 'c2')!;
    expect(rest.start).toBe(0);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    await expect.poll(async () => (await clipOf(page, 'c2')).start).toBe(90);
    expect(errors, 'item 11: split and delete the first part: the rest starts at 0, its audio too; one undo step: console errors').toEqual([]);
  });
  await test.step('band edges are snap points (move, trim, playhead, marking); a range comment has no point option', async () => {
    await openProject('snap', { into: L, build: (run) => run({ type: 'setRangeEdit', id: 'mute', edit: 'volume', value: { volume: 0 }, parts: [{ clipId: 'a1', start: 150, end: 200 }] }) });
    // Marking a part: a drag that ends one frame short of the band's end snaps to it.
    await dragRuler(page, 120, 199);
    await expect(page.getByTestId('part-column')).toBeVisible();
    const col = (await page.getByTestId('part-column').boundingBox())!;
    const { zoom } = await rulerX(page, 0);
    expect(Math.round(col.width / zoom)).toBe(80); // 120-200
    // The playhead: a click on the ruler one frame from the band's start lands on it.
    await page.keyboard.press('Escape');
    const p = await rulerX(page, 151);
    await page.mouse.click(p.x + 1, p.y);
    await expect.poll(async () => Number(await page.getByTestId('preview-stage').getAttribute('data-frame'))).toBe(150);
    // Moving a clip: c2's start (90) dragged near the band's start (150) snaps there.
    const box = (await clipEl(page, 'c2').boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 20 + 59 * zoom, box.y + 10, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await clipOf(page, 'c2')).start).toBe(150);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    // Trimming snaps to the dragged clip's own band edges (its band stays put): a1's
    // end (240) trimmed to one frame past its own band's end (200) lands on it.
    await clipEl(page, 'a1').click();
    const grip = (await clipEl(page, 'a1').getByTestId('trim-end').boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 - 39 * zoom, grip.y + grip.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => { const a = await clipOf(page, 'a1'); return a.out - a.in + a.start; }).toBe(200);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    // The range comment popover keeps only "Comment on this range".
    await dragRuler(page, 30, 60);
    await clipEl(page, 'c1').click();
    await page.getByTestId('timeline-comment').click();
    await expect(page.getByTestId('composer-point-instead')).toHaveCount(0);
    expect(errors, 'items 12 and 13: band edges are snap points (move, trim, playhead, marking); a range comment has no point option: console errors').toEqual([]);
  });
});

test('in part mode the bar shows only part tools; a click on a clip outside the part or on empty track space goes back to whole clips', async () => {
  const { page, errors } = await openProject('partmode', { size: [1280, 800], chat: 'open' });
  await setTheme(page, 'dark');
  await dragRuler(page, 120, 180);
  await clickClipAt(page, 'c2', 150);
  await expect(page.getByTestId('clip-bar')).toContainText('Range 0:04–0:06');
  for (const id of ['speed', 'reverse', 'position', 'crop', 'background', 'start', 'end', 'detach', 'replace', 'duplicate']) await expect(page.getByTestId(`tool-${id}`)).toHaveCount(0);
  await expect(page.getByTestId('tool-adjust')).toBeVisible();
  await expect(page.getByTestId('clip-bar')).not.toContainText('Whole clip only');
  await expect(page.locator('[data-testid=clip-bar] [disabled][data-testid^=tool-]')).toHaveCount(0);
  await shot(page, 'm41-10-part-bar-dark-1280-chat');
  // A click on the same clip outside the part: whole clip, whole-clip tools back.
  await clickClipAt(page, 'c2', 220);
  await expect(page.getByTestId('part-column')).toHaveCount(0);
  await expect(page.getByTestId('tool-speed')).toBeVisible();
  await expect(clipEl(page, 'c2')).toHaveAttribute('aria-selected', 'true');
  // Again, then a click on empty track space (the captions lane) clears it too.
  await dragRuler(page, 120, 180);
  await clickClipAt(page, 'c2', 150);
  // (The captions lane, the first one, is empty.)
  const lane = (await page.locator('.lane').first().boundingBox())!;
  const { x } = await rulerX(page, 210);
  await page.mouse.click(x, lane.y + lane.height / 2);
  await expect(page.getByTestId('part-column')).toHaveCount(0);
  // And Escape, as before.
  await dragRuler(page, 120, 180);
  await clickClipAt(page, 'c2', 150);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('part-column')).toHaveCount(0);
  // The Volume sheet on a part at 1280 with the chat open: the value stays on the
  // label's line (the slider goes under them), nothing wraps under the label.
  await dragRuler(page, 120, 180);
  await clickClipAt(page, 'c2', 150);
  await openTool(page, 'volume');
  const label = (await page.locator('.slider-row .sheet-label').first().boundingBox())!;
  const value = (await page.getByTestId('clip-volume-value').boundingBox())!;
  expect(Math.abs(value.y + value.height / 2 - (label.y + label.height / 2))).toBeLessThan(3);
  expect(await page.getByTestId('clip-volume-value').evaluate((el) => el.getClientRects().length)).toBe(1);
  await expect(page.getByTestId('clip-volume-value')).toHaveText('100% · +0.0 dB');
  await shot(page, 'm41-11-part-volume-dark-1280-chat');
  // A click on the black around the picture in the preview clears the marked part, as empty track space does.
  // (A 9:16 project, so the 16:9 stage has black at its sides.)
  await page.keyboard.press('Escape');
  expect(await applyAsAgent(page, { type: 'setSettings', settings: { width: 720, height: 1280 } })).toBeNull();
  await dragRuler(page, 120, 180);
  await clickClipAt(page, 'c2', 150);
  await expect(page.getByTestId('part-column')).toBeVisible();
  const stage = (await page.getByTestId('preview').boundingBox())!;
  const k = Math.min(stage.width / 720, stage.height / 1280);
  const mx = (stage.width - 720 * k) / 2;
  const my = (stage.height - 1280 * k) / 2;
  expect(Math.max(mx, my)).toBeGreaterThan(8);
  await page.mouse.click(mx > my ? stage.x + mx / 2 : stage.x + stage.width / 2, mx > my ? stage.y + stage.height / 2 : stage.y + my / 2);
  await expect(page.getByTestId('part-column')).toHaveCount(0);
  expect(errors).toEqual([]);
});

/** A smooth gradient picture (red across, green down), so a sub-pixel offset never matters but a wrong edge does. */
function gradient(): string {
  const grad = join(mediaCache, 'm41-gradient.mp4');
  if (existsSync(grad)) return grad;
  mkdirSync(mediaCache, { recursive: true });
  const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=1280x720:r=30:d=1,format=gbrp', '-vf', "geq=r='40+215*X/W':g='40+215*Y/H':b='128',scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", '-c:v', 'libx264', '-qp', '0', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', grad], { timeout: 60_000 });
  if (g.status !== 0) throw new Error(String(g.stderr));
  return grad;
}

test('crop by dragging a box in the preview (handles, move, shape, Enter, Escape, Reset), and the export matches at its edges', async () => {
  const grad = gradient();
  const { app, page, errors } = await openProject('crop', {
    build: (run, ed) => {
      run({ type: 'addMedia', media: { id: 'g1', path: grad, name: 'gradient.mp4', kind: 'video', probe: { durationSec: 1, hasVideo: true, hasAudio: false, width: 1280, height: 720, fps: 30 }, proxy: null } });
      run({ type: 'addClip', clip: { id: 'g', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'g1', start: 240, in: 0, out: 30 } });
    },
  });
  await setTheme(page, 'dark');
  await clipEl(page, 'c1').click();
  await seek(page, 30);
  await openTool(page, 'crop');
  await expect(page.getByTestId('crop-frame')).toBeVisible();
  await expect(page.getByTestId('stage-selection')).toHaveCount(0);
  const frame = (await page.getByTestId('crop-frame').boundingBox())!;
  // Drag the bottom-right corner in by a quarter of the picture each way.
  const se = (await page.getByTestId('crop-handle-se').boundingBox())!;
  await page.mouse.move(se.x + se.width / 2, se.y + se.height / 2);
  await page.mouse.down();
  await page.mouse.move(se.x + se.width / 2 - frame.width / 4, se.y + se.height / 2 - frame.height / 4, { steps: 6 });
  await page.mouse.up();
  // Drag inside to move it right a little.
  const bx = (await page.getByTestId('crop-box').boundingBox())!;
  await page.mouse.move(bx.x + bx.width / 2, bx.y + bx.height / 2);
  await page.mouse.down();
  await page.mouse.move(bx.x + bx.width / 2 + frame.width / 10, bx.y + bx.height / 2, { steps: 6 });
  await page.mouse.up();
  await shot(page, 'm41-20-crop-box-dark-1440');
  // Escape leaves the clip as it was.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('crop-frame')).toHaveCount(0);
  expect((await clipOf(page, 'c1')).crop).toBeUndefined();
  // First try, as a new user: open Crop on the uncropped clip, drag across the picture, press Enter.
  // (The box starts as the whole picture: the drag draws a new box, it does not move the whole one.)
  await openTool(page, 'crop');
  const f2 = (await page.getByTestId('crop-frame').boundingBox())!;
  await page.mouse.move(f2.x + f2.width * 0.2, f2.y + f2.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(f2.x + f2.width * 0.7, f2.y + f2.height * 0.75, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tool-sheet')).toHaveCount(0);
  const drawn = (await clipOf(page, 'c1')).crop!;
  expect(drawn.left).toBeCloseTo(0.2, 1);
  expect(drawn.top).toBeCloseTo(0.25, 1);
  expect(drawn.right).toBeCloseTo(0.3, 1);
  expect(drawn.bottom).toBeCloseTo(0.25, 1);
  // One undo step takes it off.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect.poll(async () => (await clipOf(page, 'c1')).crop).toBeUndefined();
  // A focused button keeps its Enter: Close closes the tool without cropping.
  await openTool(page, 'crop');
  const f3 = (await page.getByTestId('crop-frame').boundingBox())!;
  await page.mouse.move(f3.x + f3.width * 0.3, f3.y + f3.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(f3.x + f3.width * 0.6, f3.y + f3.height * 0.6, { steps: 6 });
  await page.mouse.up();
  await page.getByTestId('sheet-close').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tool-sheet')).toHaveCount(0);
  expect((await clipOf(page, 'c1')).crop).toBeUndefined();
  // A shape (clicked with the mouse), then Enter: the box is applied.
  await openTool(page, 'crop');
  await page.getByTestId('crop-aspect-1:1').click();
  const rect = (await page.getByTestId('crop-box').getAttribute('data-rect'))!.split(',').map(Number);
  // 1:1 on 16:9 footage: as tall as the picture, 9/16 as wide.
  expect((rect[2] - rect[0]) * 1280).toBeCloseTo((rect[3] - rect[1]) * 720, 0);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tool-sheet')).toHaveCount(0);
  const c = (await clipOf(page, 'c1')).crop!;
  expect((1 - c.left - c.right) * 1280).toBeCloseTo((1 - c.top - c.bottom) * 720, 0);
  // Reset in the Crop sheet takes it off.
  await openTool(page, 'crop');
  await page.getByTestId('sheet-reset').click();
  await expect.poll(async () => (await clipOf(page, 'c1')).crop).toBeUndefined();
  await page.keyboard.press('Escape');
  // Agents still crop with numbers; the preview and the export cut the same edges (a gradient picture).
  expect(await applyAsAgent(page, { type: 'setClipFrame', clipId: 'g', crop: { left: 0.2, top: 0.15, right: 0.1, bottom: 0 } })).toBeNull();
  const out = join(test.info().outputPath('export'), 'crop.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await stubDialogs(app, { save: out });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  await seek(page, 255);
  const a = await previewRgb(page, '320:180', 600);
  // The export as the same preview shows it (the same-path check, helpers.ts exportAsPreviewed).
  const b = (await exportAsPreviewed({ app, page, errors }, out, [255], '320:180')).get(255)!;
  // The picture's left and right edges (where the black bars end) are at the same columns.
  const edges = (x: Buffer) => {
    const row = 90;
    const lum = (i: number) => x[(row * 320 + i) * 3] + x[(row * 320 + i) * 3 + 1] + x[(row * 320 + i) * 3 + 2];
    let l = 0;
    while (l < 319 && lum(l) < 60) l += 1;
    let r = 319;
    while (r > 0 && lum(r) < 60) r -= 1;
    return [l, r];
  };
  const [pa, pb] = [edges(a), edges(b)];
  console.log(`crop edges: preview ${pa.join('-')}, export ${pb.join('-')}`);
  expect(Math.abs(pa[0] - pb[0])).toBeLessThanOrEqual(1);
  expect(Math.abs(pa[1] - pb[1])).toBeLessThanOrEqual(1);
  // The footage at the edges is the same footage (block by block, near the edges too).
  const worst = worstBlock(a, b, 320, 180);
  console.log(`crop: preview vs export worst 10x10 block ${worst.toFixed(2)} of 255`);
  expect(worst).toBeLessThan(12);
  expect(errors).toEqual([]);
});

function worstBlock(x: Buffer, y: Buffer, w: number, h: number): number {
  let worst = 0;
  for (let by = 0; by < h / 10; by += 1) {
    for (let bx = 0; bx < w / 10; bx += 1) {
      let sum = 0;
      for (let yy = by * 10; yy < by * 10 + 10; yy += 1) for (let xx = bx * 10; xx < bx * 10 + 10; xx += 1) for (let k = 0; k < 3; k += 1) sum += Math.abs(x[(yy * w + xx) * 3 + k] - y[(yy * w + xx) * 3 + k]);
      worst = Math.max(worst, sum / 300);
    }
  }
  return worst;
}

test('the titlebar lines up with the panes when the window buttons are hidden (full screen) and clears them when they show', async () => {
  const { app, page, errors } = await launch('m41-titlebar', 'e2e', { chat: 'open' });
  const brandX = async () => (await page.locator('.titlebar .brand').boundingBox())!.x;
  const paneX = async () => {
    const pane = (await page.getByTestId('media-bin').boundingBox())!;
    const title = (await page.locator('[data-testid=media-bin] .pane-title').first().boundingBox())!;
    return { pane: pane.x, title: title.x };
  };
  const mac = process.platform === 'darwin';
  await expect(page.getByTestId('titlebar')).toHaveAttribute('data-window-buttons', mac ? 'true' : 'false');
  if (mac) expect(await brandX()).toBeGreaterThanOrEqual(80);
  else expect(Math.abs((await brandX()) - (await paneX()).title)).toBeLessThanOrEqual(1);
  // Full screen (the buttons hide): the mark lines up with the Media pane's title.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.webContents.send('window-state', { fullScreen: true }));
  await expect(page.getByTestId('titlebar')).toHaveAttribute('data-window-buttons', 'false');
  expect(Math.abs((await brandX()) - (await paneX()).title)).toBeLessThanOrEqual(1);
  await shot(page, 'm41-30-titlebar-fullscreen-light-1440');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.webContents.send('window-state', { fullScreen: false }));
  await expect(page.getByTestId('titlebar')).toHaveAttribute('data-window-buttons', mac ? 'true' : 'false');
  expect(errors).toEqual([]);
});

test('the format chip opens Project settings: size presets, match a clip, custom size, frame rates; times convert; one undo step', async () => {
  const { page, errors } = await openProject('project', { chat: 'open', size: [1280, 800] });
  await setTheme(page, 'dark');
  await page.getByTestId('format-chip').click();
  await expect(page.getByTestId('project-settings')).toBeVisible();
  await shot(page, 'm41-40-project-popover-dark-1280-chat');
  await page.getByTestId('project-size-9:16').click();
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 720, height: 1280 });
  // The fields follow the size buttons, and leaving them without typing changes nothing (no extra undo step).
  await expect(page.getByTestId('project-width')).toHaveValue('720');
  await expect(page.getByTestId('project-height')).toHaveValue('1280');
  const v0 = await version(page);
  await page.getByTestId('project-width').click();
  await page.getByTestId('project-height').click();
  await page.locator('.pp-title').click();
  expect(await version(page)).toBe(v0);
  // Match a clip opens a page in the popover (a back arrow, not a list in place); Escape goes back to it.
  await page.getByTestId('project-size-match').click();
  await expect(page.getByTestId('project-size-match-page')).toBeVisible();
  await expect(page.getByTestId('project-size-9:16')).toBeHidden();
  await shot(page, 'm41-42-project-match-page-dark-1280-chat');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-size-match-page')).toHaveCount(0);
  await expect(page.getByTestId('project-settings')).toBeVisible();
  await page.getByTestId('project-size-match').click();
  await page.getByTestId('project-size-source').first().click();
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 1280, height: 720 });
  // Back on the settings, the fields show the new size.
  await expect(page.getByTestId('project-size-9:16')).toBeVisible();
  await expect(page.getByTestId('project-width')).toHaveValue('1280');
  await expect(page.getByTestId('project-height')).toHaveValue('720');
  await page.getByTestId('project-width').fill('1080');
  await page.getByTestId('project-height').fill('1350');
  await page.getByTestId('project-height').press('Enter');
  await expect.poll(async () => (await doc(page)).settings).toMatchObject({ width: 1080, height: 1350 });
  // 60 fps: every time doubles; the playhead stays on the same moment, and the timeline keeps its
  // scale in seconds (a clip is as wide as before).
  await seek(page, 45);
  const wide = (await clipEl(page, 'c2').boundingBox())!.width;
  await page.getByTestId('project-fps-60').click();
  await page.getByTestId('project-fps-change').click();
  await expect.poll(async () => (await doc(page)).settings.fps).toBe(60);
  expect((await clipOf(page, 'c2'))).toMatchObject({ start: 180, in: 180, out: 480 });
  await expect.poll(async () => Number(await page.getByTestId('preview-stage').getAttribute('data-frame'))).toBe(90);
  await expect(page.getByTestId('format-chip')).toContainText('60 fps');
  await expect.poll(async () => Math.round((await clipEl(page, 'c2').boundingBox())!.width)).toBe(Math.round(wide));
  // (no "Match first video" button; the video's 30 fps is one of the usual rates.)
  await page.getByTestId('project-fps-30').click();
  await page.getByTestId('project-fps-change').click();
  await expect.poll(async () => (await doc(page)).settings.fps).toBe(30);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-settings')).toHaveCount(0);
  // Undo: back to 60 fps, then to the earlier size, one step each.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect.poll(async () => (await doc(page)).settings.fps).toBe(60);
  await setTheme(page, 'light');
  await page.getByTestId('format-chip').click();
  await shot(page, 'm41-41-project-popover-light-1280-chat');
  expect(errors).toEqual([]);
});

test('the marked part goes to Claude (chip and context), and "this part" edits just that part', async () => {
  const { page, errors } = await openProject('chat', { chat: 'open' });
  await dragRuler(page, 120, 180);
  await expect(page.getByTestId('chat-panel')).toContainText('Range 0:04–0:06');
  await page.getByTestId('chat-input').fill('Make this part black and white');
  await page.getByTestId('chat-input').press('Enter');
  await expect.poll(async () => (await clipOf(page, 'c2')).rangeEdits?.map((r) => [r.edit, r.filter])).toEqual([['look', 'mono']]);
  expect((await clips(page)).length).toBe(3);
  await shot(page, 'm41-50-chat-marked-dark-1440');
  expect(errors).toEqual([]);
});

test('no toast vanishes before it can be read: a newer toast waits instead of pushing it out, hover pauses it', async () => {
  const { page, errors } = await openProject('toasts', { chat: 'open', size: [1280, 800] });
  // A short timeline (room for one toast), as after dragging the splitter down.
  const splitter = (await page.locator('.splitter').boundingBox())!;
  await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + 2);
  await page.mouse.down();
  await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + 200, { steps: 5 });
  await page.mouse.up();
  // Toasts show for 2 s here instead of 6 (a test-build setting; the same rules, a third of the wait).
  const T = 2000;
  await page.evaluate((ms) => ((window as unknown as { __cutroomToastMs?: number }).__cutroomToastMs = ms), T);
  // The first message's flow: a toast of your own (here a split), then Claude's edit a moment later.
  await seek(page, 30);
  await clipEl(page, 'c1').click();
  await page.keyboard.press('s');
  await page.mouse.move(5, 5);
  const t0 = Date.now();
  await expect(page.getByTestId('toast').first()).toContainText('Split "talk.mp4"');
  await page.getByTestId('chat-input').fill('Add a caption please');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('toast-more')).toBeVisible();
  // The first one stays its whole time on screen; Claude's waits under "+1 more" (never pushes it out).
  await page.waitForTimeout(T - 400);
  await expect(page.getByTestId('toast').first()).toContainText('Split "talk.mp4"');
  expect(Date.now() - t0).toBeGreaterThan(T - 400);
  // Then Claude's shows, for its own full time.
  await expect(page.getByTestId('toast').first()).toContainText('Claude', { timeout: 5000 });
  await page.waitForTimeout(T / 2);
  await expect(page.getByTestId('toast').first()).toContainText('Claude');
  // Hover pauses: the tray keeps its toasts while the pointer is on it (longer than a toast's whole time).
  const tray = (await page.getByTestId('toasts').boundingBox())!;
  await page.mouse.move(tray.x + tray.width - 40, tray.y + tray.height - 10);
  await expect(page.getByTestId('toasts')).toHaveAttribute('data-paused', 'true');
  await page.waitForTimeout(T + 500);
  await expect(page.getByTestId('toast')).not.toHaveCount(0);
  await page.mouse.move(10, 10);
  // Every toast leaves by itself after its own time on screen.
  await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 20_000 });
  expect(errors).toEqual([]);
});

test('Cursor on the Agents page: the HTTP snippet and the local (stdio) snippet both connect', async () => {
  const { page, errors, path } = await openProject('cursor');
  await page.getByTestId('rail-agents').click();
  await page.getByTestId('connect-tab-cursor').click();
  await expect(page.getByTestId('connect-unverified')).toHaveCount(0);
  await page.getByTestId('connect-make-key').click();
  await page.getByTestId('connect-show').click();
  // (The key arrives from the main process: wait until the snippet shows it, not the mask.)
  await expect(page.getByTestId('connect-snippet')).not.toContainText('•');
  const cfg = JSON.parse(await page.getByTestId('connect-snippet').innerText()) as { mcpServers: { cutroom: { url: string; headers: Record<string, string> } } };
  const client = new Client({ name: 'cursor-vscode', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.cutroom.url), { requestInit: { headers: cfg.mcpServers.cutroom.headers } }));
  expect((await client.listTools()).tools.map((t) => t.name)).toContain('read_project');
  await client.close();
  await expect(page.getByTestId('connect-status')).toContainText('Connected');
  // The saved project: Cursor can start Cutroom's tools itself (the command and args as shown).
  await expect(page.getByTestId('connect-stdio-snippet')).toBeVisible();
  const local = JSON.parse(await page.getByTestId('connect-stdio-snippet').innerText()) as { mcpServers: { cutroom: { command: string; args: string[] } } };
  expect(local.mcpServers.cutroom.args).toEqual([join(root, 'bin', 'cutroom.mjs'), 'mcp', '--project', path]);
  // (The test's data folder and settings, as every app a test starts: helpers.ts appEnv. It ran with the real ones.)
  const env = appEnv(join(tmpDir, 'user-data-m41-cursor'));
  const stdio = new Client({ name: 'cursor-vscode', version: '1.0.0' });
  await stdio.connect(new StdioClientTransport({ command: local.mcpServers.cutroom.command, args: local.mcpServers.cutroom.args, env, stderr: 'pipe' }));
  expect((await stdio.listTools()).tools.map((t) => t.name)).toContain('run_script');
  await stdio.close();
  // Hide the key before the screenshot (screenshots never hold a key, even a test one).
  await page.getByTestId('connect-show').click();
  await expect(page.getByTestId('connect-snippet')).toContainText('•');
  await shot(page, 'm41-60-agents-cursor-light-1440');
  expect(errors).toEqual([]);
});
