import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { applyAsAgent, dismissToasts, doc, expect, exportAsPreviewed, frame, launch, makeTalkProject, meanDiff, openInto, openProjectViaMenu, openSaved, openTool, previewRgb, setSize, setTheme, shot, stubDialogs, test, tmpDir, type Launched, worstBlock } from './helpers';

/**
 * Editing part of a clip, or across clips, without splitting.
 * A first-time user does it with the mouse only: drag on the ruler, click the clip, pick a tool.
 */

const USER: Author = { kind: 'user', name: 'You' };
type Part = { id: string; edit: string; from: number; to: number; filter?: string; volume?: number; opacity?: number; by: { kind: string; name: string } };
type ClipWithParts = { id: string; rangeEdits?: Part[] };

/**
 * talk.mp4 as two touching clips on V1 (c1 0-90, c2 90-240) and a sound clip on A1
 * (helpers.makeTalkProject). `into`: open it in an app already running (merged tests).
 */
async function openProject(name: string, opts: { size?: [number, number]; chat?: 'open' | 'closed'; into?: Launched } = {}) {
  const { path, clips } = await makeTalkProject(`m4-${name}`);
  return opts.into ? openInto(opts.into, path, clips) : openSaved(`m4-${name}`, path, clips, { size: opts.size, chat: opts.chat });
}

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const parts = async (page: Page, id: string) => ((await doc(page)).clips as ClipWithParts[]).find((c) => c.id === id)?.rangeEdits ?? [];

/** Where frame f is on the ruler (the timeline is scrolled to the start). */
async function rulerX(page: Page, f: number) {
  const r = (await page.getByTestId('ruler').boundingBox())!;
  const zoom = await page.getByTestId('timeline-scroll').evaluate((el) => {
    const c = el.querySelector<HTMLElement>('[data-testid=clip][data-clip-id="c2"]')!;
    return c.offsetLeft / 90;
  });
  return { x: r.x + f * zoom, y: r.y + r.height / 2, zoom };
}

/**
 * Click a clip at a timeline frame (a click on a clip outside the marked part goes
 * back to whole clips, so clicks meant for the part land inside it).
 */
async function clickAt(page: Page, id: string, f: number, opts: { y?: number; button?: 'left' | 'right' } = {}) {
  const { zoom } = await rulerX(page, 0);
  const start = ((await doc(page)).clips as { id: string; start: number }[]).find((c) => c.id === id)!.start;
  await clipEl(page, id).click({ position: { x: (f - start) * zoom + 1, y: opts.y ?? 20 }, ...(opts.button ? { button: opts.button } : {}) });
}

/** Drag on the ruler with the mouse, from frame a to frame b. */
async function dragRuler(page: Page, a: number, b: number) {
  const p0 = await rulerX(page, a);
  const p1 = await rulerX(page, b);
  await page.mouse.move(p0.x + 1, p0.y);
  await page.mouse.down();
  await page.mouse.move((p0.x + p1.x) / 2, p0.y, { steps: 4 });
  await page.mouse.move(p1.x + 1, p1.y, { steps: 4 });
  await page.mouse.up();
}

/** The parts on at the playhead in the preview (the engine marks its picture element). */
async function previewParts(page: Page, clipId: string) {
  return page.locator(`[data-testid=preview-video-layer] video[data-clip-id="${clipId}"]`).getAttribute('data-parts');
}

test('first time, mouse only: drag on the ruler, click the clip, Color > Filters > Vivid, see the band, drag its end, Reset', async () => {
  const { page, errors } = await openProject('first', { size: [1440, 900] });
  await setTheme(page, 'dark');

  // A clip is selected: the one-line hint says how to edit just part of it.
  await clipEl(page, 'c2').click({ position: { x: 30, y: 20 } });
  await expect(page.getByTestId('part-hint')).toHaveText('Drag on the ruler to edit just a range');
  await shot(page, 'm4-01-hint-dark-1440');
  const hintBox = (await page.getByTestId('part-hint').boundingBox())!;
  const rulerBox = (await page.getByTestId('ruler').boundingBox())!;
  expect(hintBox.y + hintBox.height).toBeLessThanOrEqual(rulerBox.y);

  // Drag on the ruler across part of talk.mp4 (0:04 to 0:06): it is marked across the timeline.
  await dragRuler(page, 120, 180);
  await expect(page.getByTestId('ruler-marks')).toBeVisible();
  await expect(page.getByTestId('part-column')).toBeVisible();
  await expect(page.getByTestId('part-hint')).toHaveCount(0);
  // The playhead followed the pointer while dragging, then went to the part's start (the preview shows the part).
  await expect.poll(() => frame(page)).toBe(120);

  // Click the clip in that part: it lights up and the clip bar says it in plain words.
  await clickAt(page, 'c2', 150);
  await expect(page.getByTestId('part-lit')).toHaveCount(1);
  await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:04–0:06 of talk.mp4');
  await expect(page.getByTestId('clip-identity-meta')).toHaveText('Only this range changes');
  // Tools that only change the whole clip are not shown while a part is marked.
  await expect(page.getByTestId('tool-speed')).toHaveCount(0);
  await expect(page.getByTestId('tool-filters')).toBeEnabled();
  await shot(page, 'm4-02-marked-dark-1440');

  // Look > Filters > Vivid: only that part changes.
  await page.getByTestId('tool-filters').click();
  await expect(page.getByTestId('sheet-part')).toHaveText('Applies to 0:04–0:06 of talk.mp4');
  await page.getByTestId('filter-vivid').click();
  let p = await parts(page, 'c2');
  expect(p).toEqual([expect.objectContaining({ edit: 'look', filter: 'vivid', from: 120, to: 180, by: expect.objectContaining({ name: 'You' }) })]);
  expect((await doc(page)).clips.find((c) => c.id === 'c2')!.filter).toBeUndefined();
  expect((await doc(page)).clips).toHaveLength(3); // nothing was split
  const band = page.locator('[data-testid=part-band]');
  await expect(band).toHaveCount(1);
  await expect(band).toHaveAttribute('title', 'Adjustment: Vivid, 0:04–0:06, set by you');
  await expect(band).toHaveAttribute('aria-label', 'Adjustment: Vivid, 0:04–0:06, set by you');
  await expect(band).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('filter-vivid')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('tool-filters')).toHaveAttribute('data-changed', 'true');
  // The preview shows it on exactly those frames.
  const id = p[0].id;
  await page.keyboard.press('Home');
  for (const [f, on] of [[119, false], [120, true], [179, true], [180, false]] as const) {
    await page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
    await expect.poll(() => previewParts(page, 'c2'), { message: `frame ${f}` }).toBe(on ? id : '');
  }
  await shot(page, 'm4-03-band-sheet-dark-1440');

  // One Escape goes back to editing the whole clip ("Press Esc to edit the whole clip"): the marked part
  // goes and its sheet closes; the band stays.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-sheet')).toHaveCount(0);
  await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
  await expect(page.getByTestId('tool-speed')).toBeEnabled();
  await expect(band).not.toHaveClass(/\bon\b/);
  await expect(page.getByTestId('part-handle-end')).toHaveCount(0);
  await shot(page, 'm4-03b-band-alone-dark-1440');

  // Click the band's strip: that edit is selected again (its time is marked, its sheet opens).
  await band.click();
  await expect(page.locator('[data-testid=tool-sheet][data-tool=filters]')).toBeVisible();
  await expect(page.getByTestId('sheet-part')).toHaveText('Applies to 0:04–0:06 of talk.mp4');
  await expect(band).toHaveClass(/\bon\b/);

  // Drag its end 20 frames later.
  const end = (await page.getByTestId('part-handle-end').boundingBox())!;
  const zoom = (await rulerX(page, 0)).zoom;
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2 + 10 * zoom, end.y + end.height / 2, { steps: 3 });
  await page.mouse.move(end.x + end.width / 2 + 20 * zoom, end.y + end.height / 2, { steps: 3 });
  await page.mouse.up();
  p = await parts(page, 'c2');
  expect(p).toEqual([expect.objectContaining({ id, from: 120, to: 200 })]);
  await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:04–0:06.7 of talk.mp4');
  await expect(band).toHaveClass(/\bon\b/);

  // Reset takes it off (one undo step), and the band goes.
  await expect(page.getByTestId('sheet-reset')).toHaveAttribute('title', 'Remove this color adjustment (0:04–0:06.7)');
  await expect(page.getByTestId('sheet-reset')).toHaveAttribute('aria-label', 'Remove this color adjustment');
  await page.getByTestId('sheet-reset').click();
  expect(await parts(page, 'c2')).toEqual([]);
  await expect(band).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(band).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('across clips and from an agent: a range over a cut edits both clips as one adjustment (volume); an agent makes one over MCP HTTP (a band with its name, no split)', async () => {
  const L = await openProject('across');
  const { page, errors } = L;
  await test.step('across clips: a range over a cut edits both clips as one adjustment (volume), and the band reads as one', async () => {
    await setTheme(page, 'dark');
    await dragRuler(page, 60, 150);
    // A click inside the marked part only moves the playhead; it stays marked.
    const inside = await rulerX(page, 100);
    await page.mouse.click(inside.x + 1, inside.y);
    await expect(page.getByTestId('ruler-marks')).toBeVisible();
    // Click one clip under it: every clip on that track under the marked part is selected and lit.
    await clickAt(page, 'c1', 75);
    await expect(page.locator('[data-testid=clip][aria-selected=true]')).toHaveCount(2);
    await expect(page.getByTestId('part-lit')).toHaveCount(2);
    await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:02–0:05 across 2 clips');
    await page.getByTestId('tool-volume').click();
    await expect(page.getByTestId('sheet-part')).toHaveText('Applies to 0:02–0:05 across 2 clips');
    // Keyboard on the slider is also fine; a person drags it. Here: 100% down to 50%.
    const slider = page.getByTestId('clip-volume');
    await slider.focus();
    for (let i = 0; i < 50; i += 1) await slider.press('ArrowLeft');
    await slider.blur();
    const [p1, p2] = [await parts(page, 'c1'), await parts(page, 'c2')];
    expect(p1).toEqual([expect.objectContaining({ edit: 'volume', volume: 0.5, from: 60, to: 90 })]);
    expect(p2).toEqual([expect.objectContaining({ id: p1[0].id, edit: 'volume', volume: 0.5, from: 90, to: 150 })]);
    await expect(page.locator('[data-testid=part-band]')).toHaveCount(2);
    // The preview plays it at half volume there, full volume after.
    for (const [f, g] of [[100, '0.500'], [160, '1.000']] as const) {
      await page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
      await expect.poll(() => page.locator('[data-testid=preview-video-layer] video[data-clip-id="c2"]').getAttribute('data-gain'), { message: `frame ${f}` }).toBe(g);
    }
    // Handles only at the edit's outer ends (one on c1's start, one on c2's end).
    await expect(page.getByTestId('part-handle-start')).toHaveCount(1);
    await expect(page.getByTestId('part-handle-end')).toHaveCount(1);
    await shot(page, 'm4-04-across-dark-1440');

    // One Escape: the part goes, its sheet closes, and the two clips it selected shrink back to the clicked one.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
    await expect(page.locator('[data-testid=clip][aria-selected=true]')).toHaveCount(1);
    await expect(clipEl(page, 'c1')).toHaveAttribute('aria-selected', 'true');
    // Moving a clip moves its part with it (the edit sticks to the footage); dragging clips still moves them.
    const before = (await clipEl(page, 'c2').boundingBox())!;
    await page.mouse.move(before.x + before.width - 30, before.y + 20);
    await page.mouse.down();
    await page.mouse.move(before.x + before.width + 40, before.y + 20, { steps: 5 });
    await page.mouse.move(before.x + before.width + 120, before.y + 20, { steps: 5 });
    await page.mouse.up();
    const moved = (await doc(page)).clips.find((c) => c.id === 'c2')!;
    expect(moved.start).toBeGreaterThan(90);
    expect(await parts(page, 'c2')).toEqual([expect.objectContaining({ from: 90, to: 150 })]);
    // A click on the ruler outside a marked part clears it.
    await dragRuler(page, 20, 40);
    await expect(page.getByTestId('ruler-marks')).toBeVisible();
    const outside = await rulerX(page, 80);
    await page.mouse.click(outside.x + 1, outside.y);
    await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
    expect(errors, 'across clips: a range over a cut edits both clips as one adjustment (volume), and the band reads as one: console errors').toEqual([]);
  });
  await test.step('an agent makes an adjustment over MCP HTTP: a band with its name, no split', async () => {
    await openProject('agent', { into: L });
    const conn = await page.evaluate(() => window.cutroom.agentConnection());
    const keyRow = await page.evaluate(() => window.cutroom.agentsCreate('e2e agent', 'other'));
    const token = (await page.evaluate((id) => window.cutroom.agentsReveal(id), keyRow.id))!;
    const client = new Client({ name: 'Claude', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(conn.url!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const text = (r: unknown) => ((r as { content: { type: string; text: string }[] }).content.find((c) => c.type === 'text') ?? { text: '' }).text;
    const p = JSON.parse(text(await client.callTool({ name: 'read_project', arguments: {} })));
    const r = await client.callTool({
      name: 'run_script',
      arguments: { version: p.version, description: 'Made 1 s to 4 s vivid', code: `return await cutroom.setFilter('V1', 'vivid', { range: { start: '1s', end: '4s' } });` },
    });
    const out = JSON.parse(text(r));
    expect(out.ok).toBe(true);
    expect(out.result).toMatchObject({ edit: 'look', start: 30, end: 120, track: 'V1', filter: 'vivid', by: 'Claude (external)' });
    expect((await doc(page)).clips).toHaveLength(3);
    const bands = page.locator('[data-testid=part-band]');
    await expect(bands).toHaveCount(2);
    await expect(bands.first()).toHaveClass(/\bagent\b/);
    await expect(bands.first()).toHaveAttribute('title', 'Adjustment: Vivid, 0:01–0:03, set by Claude (external)');
    // read_project lists it for the next turn.
    const again = JSON.parse(text(await client.callTool({ name: 'read_project', arguments: {} })));
    expect(again.adjustments).toEqual([expect.objectContaining({ id: out.result.id, start: 30, end: 120 })]);
    // Clicking the agent's band opens it like any other; the sheet's Reset says who set it.
    await bands.first().click();
    await expect(page.getByTestId('sheet-reset')).toHaveAttribute('title', 'Remove this color adjustment (0:01–0:04)');
    await shot(page, 'm4-05-agent-band-dark-1440');
    await client.close();
    expect(errors, 'an agent makes an adjustment over MCP HTTP: a band with its name, no split: console errors').toEqual([]);
  });
});

test('screenshots: marked part, lit clip, clip bar and bands in dark and light at 1000, 1280 and 1440', async () => {
  const { app, page, errors } = await openProject('shots', { chat: 'open' });
  await page.evaluate(() => {
    const api = (window as unknown as { __cutroom: { applyAsAgent(b: unknown, a: unknown, v: number): unknown; version: number } }).__cutroom;
    api.applyAsAgent({ type: 'setRangeEdit', id: 'part_agent', edit: 'look', value: { filter: 'warm' }, parts: [{ clipId: 'c2', start: 190, end: 230 }] }, { name: 'Claude', session: 'e2e' }, api.version);
  });
  await dragRuler(page, 120, 170);
  await clickAt(page, 'c2', 145);
  await page.getByTestId('tool-filters').or(page.getByTestId('tool-more')).first().click();
  if (await page.getByTestId('more-tool-filters').isVisible().catch(() => false)) await page.getByTestId('more-tool-filters').click();
  await page.getByTestId('filter-vivid').click();
  for (const theme of ['dark', 'light'] as const) {
    await setTheme(page, theme);
    for (const w of [1000, 1280, 1440]) {
      await setSize(app, page, w, 900);
      await page.getByTestId('fit').click();
      // The name is shortened when the bar is narrow, never dropped (the tooltip has it all).
      await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:04–0:05.7 of talk.mp4');
      await expect(page.getByTestId('clip-identity-name')).toHaveAttribute('title', 'Range 0:04–0:05.7 of talk.mp4');
      expect((await page.locator('.part-rest').boundingBox())!.width).toBeGreaterThan(20);
      await shot(page, `m4-06-part-${theme}-${w}`);
    }
  }
  expect(errors).toEqual([]);
});

const seek = (page: Page, f: number) => page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);

test('strips, whole-clip tools in range mode, and two tracks', async () => {
  const L = await openProject('strips');
  const { page, errors } = L;
  await test.step('bands are strips (stacked, reachable by keyboard); clicks on the clip keep the range; Delete deletes only the range', async () => {
    await setTheme(page, 'dark');
    // Two overlapping edits on talk.mp4 (c2): they stack as two strips, never over each other.
    expect(await applyAsAgent(page, { type: 'setRangeEdit', id: 'pa', edit: 'look', value: { filter: 'warm' }, parts: [{ clipId: 'c2', start: 100, end: 200 }] })).toBeNull();
    expect(await applyAsAgent(page, { type: 'setRangeEdit', id: 'pb', edit: 'volume', value: { volume: 0 }, parts: [{ clipId: 'c2', start: 150, end: 230 }] })).toBeNull();
    const a = page.locator('[data-testid=part-band][data-part-id=pa]');
    const b = page.locator('[data-testid=part-band][data-part-id=pb]');
    await expect(a).toHaveAttribute('data-row', '0');
    await expect(b).toHaveAttribute('data-row', '1');
    const [ba, bb] = [(await a.boundingBox())!, (await b.boundingBox())!];
    expect(bb.y).toBeGreaterThanOrEqual(ba.y + ba.height);
    await expect(b).toHaveAttribute('title', 'Adjustment: Muted, 0:05–0:07.7, set by Claude');
    await expect(b).toContainText('Muted');

    // Mark 0:04 to 0:05.7, then click the clip's body where the strips sit above: the marked part stays.
    await dragRuler(page, 120, 170);
    const c2 = (await clipEl(page, 'c2').boundingBox())!;
    await page.mouse.click(c2.x + c2.width / 2, c2.y + c2.height - 8);
    await expect(page.getByTestId('ruler-marks')).toBeVisible();
    await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:04–0:05.7 of talk.mp4');
    await shot(page, 'm4-07-strips-dark-1440');

    // The right-click menu works on the part: whole-clip actions say so, Delete deletes the part.
    await clipEl(page, 'c2').click({ button: 'right', position: { x: c2.width / 2, y: c2.height - 8 } });
    await expect(page.getByTestId('clip-menu-duplicate')).toBeDisabled();
    await expect(page.getByTestId('clip-menu-duplicate')).toHaveAttribute('title', 'Press Esc to edit the whole clip.');
    await expect(page.getByTestId('clip-menu-delete')).toHaveCount(0);
    await expect(page.getByTestId('clip-menu-delete-part')).toBeVisible();
    await page.getByTestId('clip-menu-delete-part').click();
    let d = await doc(page);
    const v = d.clips.filter((c) => c.trackId === d.clips.find((x) => x.id === 'c1')!.trackId).sort((x, y) => x.start - y.start);
    expect(v.map((c) => [c.start, c.in, c.out])).toEqual([[0, 0, 90], [90, 90, 120], [120, 170, 240]]);
    await expect(page.getByTestId('ruler-marks')).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByTestId('clip')).toHaveCount(3);

    // The Delete key and the clip bar's Delete do the same while a part is marked.
    // (The playhead stands at 120 from the range before: a drag that starts ON its handle scrubs,
    // so it is moved away first, as a person would start beside it.)
    await page.evaluate(() => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(30));
    await dragRuler(page, 120, 170);
    await clickAt(page, 'c2', 145, { y: c2.height - 8 });
    await expect(page.getByTestId('tool-delete')).toContainText('Delete range');
    await page.keyboard.press('Delete');
    d = await doc(page);
    expect(d.clips.filter((c) => c.mediaId === 'm1').length).toBe(4); // c1, the two halves of c2, a1
    await page.keyboard.press('ControlOrMeta+z');

    // Keyboard: Tab from the clip reaches its strips; Enter opens one; Delete takes one off.
    await clipEl(page, 'c2').click({ position: { x: 30, y: c2.height - 8 } });
    await page.keyboard.press('Escape'); // whole clips again
    await clipEl(page, 'c2').focus();
    await page.keyboard.press('Tab');
    await expect(a).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(b).toBeFocused();
    await page.keyboard.press('Delete');
    await expect(b).toHaveCount(0);
    expect((await doc(page)).clips).toHaveLength(3); // the strip's edit went, not the clip
    await clipEl(page, 'c2').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-testid=tool-sheet][data-tool=filters]')).toBeVisible();
    await expect(page.getByTestId('sheet-part')).toHaveText('Applies to 0:03.3–0:06.7 of talk.mp4');
    expect(errors, 'bands are strips (stacked, reachable by keyboard); clicks on the clip keep the range; Delete deletes only the range: console errors').toEqual([]);
  });
  await test.step('opacity on a range is in Adjust (4.1); the preview handles and the menu stay whole-clip; plain next steps; keyboard selects across a cut', async () => {
    await openProject('tools', { into: L });
    await setTheme(page, 'dark');
    // Click c1, then mark a part that is not on it: the clip bar says what to do next.
    await clipEl(page, 'c1').click({ position: { x: 30, y: 30 } });
    await dragRuler(page, 120, 170);
    await expect(page.getByTestId('clip-identity-meta')).toHaveText("The range isn't on this clip. Click a clip under the range, or mark a new range.");
    await clickAt(page, 'c2', 145, { y: 30 });
    // Only the part's tools show (no Position, no Opacity tool: opacity is in Adjust).
    await expect(page.getByTestId('tool-position')).toHaveCount(0);
    await expect(page.getByTestId('tool-opacity')).toHaveCount(0);
    await expect(page.getByTestId('stage-handle-nw')).toHaveCount(0);
    await openTool(page, 'adjust');
    const slider = page.getByTestId('clip-opacity');
    await slider.focus();
    for (let i = 0; i < 30; i += 1) await slider.press('ArrowLeft');
    await slider.blur();
    expect(await parts(page, 'c2')).toEqual([expect.objectContaining({ edit: 'opacity', opacity: 0.7 })]);
    await expect(page.getByTestId('sheet-reset')).toHaveAttribute('aria-label', 'Remove this color and opacity adjustment');
    await shot(page, 'm4-08-opacity-dark-1440');
    // One Escape: whole clips again, handles back.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tool-position')).toBeEnabled();
    await expect(page.getByTestId('stage-handle-nw')).toHaveCount(1);
    // Shift+Right from a clip adds the next one (to edit across a cut from the keyboard).
    await clipEl(page, 'c1').click({ position: { x: 30, y: 30 } });
    await page.keyboard.press('Shift+ArrowRight');
    await expect(page.locator('[data-testid=clip][aria-selected=true]')).toHaveCount(2);
    // Filters: arrows move between the looks, Enter picks; focus and the chosen look look different.
    await clipEl(page, 'c1').click({ position: { x: 30, y: 30 } });
    await page.getByTestId('tool-filters').click();
    await expect(page.getByTestId('filter-none')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('filter-vivid')).toBeFocused();
    await page.keyboard.press('Enter');
    expect((await doc(page)).clips.find((c) => c.id === 'c1')!.filter).toBe('vivid');
    const ring = (id: string) => page.getByTestId(id).evaluate((el) => getComputedStyle(el).boxShadow);
    expect(await ring('filter-vivid')).not.toEqual(await ring('filter-none'));
    expect(errors, 'opacity on a range is in Adjust (4.1); the preview handles and the menu stay whole-clip; plain next steps; keyboard selects across a cut: console errors').toEqual([]);
  });
  await test.step('dragging the end of an adjustment on two tracks changes that track only', async () => {
    await openProject('twotracks', { into: L });
    const d0 = await doc(page);
    const video = d0.tracks.find((t) => t.kind === 'video')!.id;
    expect(await applyAsAgent(page, { type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: d0.tracks.findIndex((t) => t.id === video) })).toBeNull();
    expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'top', trackId: 'v2', mediaId: 'm1', start: 0, in: 0, out: 240 } })).toBeNull();
    expect(await applyAsAgent(page, { type: 'setRangeEdit', id: 'x', edit: 'look', value: { filter: 'mono' }, parts: [{ clipId: 'c1', start: 30, end: 150 }, { clipId: 'c2', start: 30, end: 150 }, { clipId: 'top', start: 30, end: 150 }] })).toBeNull();
    const top0 = (await parts(page, 'top'))[0];
    await clipEl(page, 'c2').locator('[data-testid=part-band]').click();
    const end = (await clipEl(page, 'c2').getByTestId('part-handle-end').boundingBox())!;
    const zoom = (await rulerX(page, 0)).zoom;
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2 + 20 * zoom, end.y + end.height / 2, { steps: 4 });
    await page.mouse.up();
    expect((await parts(page, 'c2'))[0]).toMatchObject({ from: 90, to: 170 });
    expect((await parts(page, 'top'))[0]).toMatchObject({ from: top0.from, to: top0.to });
    expect(errors, 'dragging the end of an adjustment on two tracks changes that track only: console errors').toEqual([]);
  });
});

test('export matches the preview for stacked looks (vivid on vivid, a strong exposure part) and a crossfade into a part', async () => {
  const { app, page, errors } = await openProject('export');
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'export.mp4');
  await stubDialogs(app, { save: out });
  const steps: unknown[] = [
    { type: 'setClipAdjust', clipId: 'c1', filter: 'vivid' },
    { type: 'setRangeEdit', id: 'vv', edit: 'look', value: { filter: 'vivid' }, parts: [{ clipId: 'c1', start: 20, end: 60 }] },
    { type: 'setClipTransition', clipId: 'c2', edge: 'in', kind: 'crossfade', length: 12 },
    { type: 'setRangeEdit', id: 'hot', edit: 'look', value: { adjust: { exposure: 1.6, contrast: 1.6, saturation: 1.8, temperature: 0.4 } }, parts: [{ clipId: 'c2', start: 90, end: 140 }] },
  ];
  for (const st of steps) expect(await applyAsAgent(page, st)).toBeNull();
  const xf = (await doc(page)).clips.find((c) => c.id === 'c2')!;
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  // 40: vivid on vivid. xf.start - 4: the crossfade's frames before the clip (they take its first frame's look). 110: strong exposure.
  const seen = new Map<number, Buffer>();
  for (const f of [40, xf.start - 4, 110]) {
    await seek(page, f);
    seen.set(f, await previewRgb(page));
  }
  // The export, shown by the same preview (the same-path check, helpers.ts exportAsPreviewed).
  const exported = await exportAsPreviewed({ app, page, errors }, out, [...seen.keys()]);
  for (const [f, px] of seen) {
    const diff = meanDiff(px, exported.get(f)!);
    console.log(`part looks: preview vs export (same path) at frame ${f}: mean difference ${diff.toFixed(2)} of 255`);
    expect(diff, `frame ${f}`).toBeLessThan(8);
  }
  expect(errors).toEqual([]);
});

/**
 * How far a block of the export may be from the preview's, of 255. Without a look: 0.1. With a
 * brightening look on fully saturated colours: 6 to 10 on a Mac, where Chromium draws
 * hardware-decoded video with Apple's gamma before the look is applied.
 */
const COLOUR_LIMIT = 13;

test('colour: on saturated footage, a brightening look matches the export block by block (the export shown by the same preview)', async () => {
  const dir = join(tmpDir, 'm4-colour');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const bars = join(dir, 'media', 'bars.mp4');
  // A smooth sweep of fully saturated hues (left to right), darker towards the bottom, tagged BT.709 like
  // phone and camera footage. Smooth, so a sub-pixel offset between screenshot and frame never matters.
  const sweep = "geq=r='255*(Y/H*0.5+0.5)*(0.5+0.5*sin(2*PI*X/W))':g='255*(Y/H*0.5+0.5)*(0.5+0.5*sin(2*PI*X/W+2.094))':b='255*(Y/H*0.5+0.5)*(0.5+0.5*sin(2*PI*X/W+4.189))'";
  const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=1280x720:r=30:d=2,format=gbrp', '-vf', `${sweep},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`, '-c:v', 'libx264', '-crf', '6', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', bars], { timeout: 60_000 });
  expect(g.status, String(g.stderr)).toBe(0);
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: bars, name: 'bars.mp4', kind: 'video', probe: { durationSec: 2, hasVideo: true, hasAudio: false, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm1', start: 0, in: 0, out: 60 } });
  run({ type: 'setClipAdjust', clipId: 'c1', adjust: { exposure: 0.4, contrast: 1, saturation: 1, temperature: 0 } });
  run({ type: 'setRangeEdit', id: 'v', edit: 'look', value: { filter: 'vivid' }, parts: [{ clipId: 'c1', start: 30, end: 60 }] });
  // The same footage with no look at all, after it (the baseline: the preview shows the file as the export does).
  run({ type: 'addClip', clip: { id: 'c2', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm1', start: 60, in: 0, out: 30 } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const { app, page, errors } = await launch('m4-colour', 'e2e', { chat: 'closed' });
  await setSize(app, page, 1440, 900);
  await stubDialogs(app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await dismissToasts(page);
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'export.mp4');
  await stubDialogs(app, { save: out });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e');
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  const seen = new Map<number, Buffer>();
  for (const f of [70, 10, 45]) {
    await seek(page, f);
    seen.set(f, await previewRgb(page));
  }
  // The window draws in the display's colours now, so the export is compared as the
  // same preview shows it: both pictures go through the same renderer and display.
  const exported = await exportAsPreviewed({ app, page, errors }, out, [...seen.keys()]);
  for (const [f, px] of seen) {
    const worst = worstBlock(px, exported.get(f)!);
    console.log(`colour: preview vs export (same path) at frame ${f}: worst 10x10 block ${worst.toFixed(2)} of 255`);
    expect(worst, `frame ${f}`).toBeLessThan(f === 70 ? 2 : COLOUR_LIMIT);
  }
  expect(errors).toEqual([]);
});

test('the "Add a transition here" button sits below the strips at a cut; a strip click there opens the edit, never a crossfade; whole-clip tools fold first', async () => {
  const { page, errors } = await openProject('cut', { size: [1280, 800], chat: 'open' });
  await setTheme(page, 'dark');
  expect(await applyAsAgent(page, { type: 'setRangeEdit', id: 'xc', edit: 'look', value: { filter: 'warm' }, parts: [{ clipId: 'c1', start: 60, end: 90 }, { clipId: 'c2', start: 90, end: 130 }] })).toBeNull();
  // One edit across the cut reads as one band: the word once, the pieces joined.
  const pieces = page.locator('[data-testid=part-band][data-part-id=xc]');
  await expect(pieces).toHaveCount(2);
  await expect(pieces.nth(0)).toContainText('Warm');
  await expect(pieces.nth(1)).not.toContainText('Warm');
  await expect(pieces.nth(0)).toHaveClass(/\bto-right\b/);
  await expect(pieces.nth(1)).toHaveClass(/\bfrom-left\b/);
  // Hover the lane: the cut's button shows, below the strip row.
  const lane = (await clipEl(page, 'c2').boundingBox())!;
  await page.mouse.move(lane.x + 40, lane.y + lane.height - 6);
  const cut = page.locator('[data-testid=cut-transition][data-clip-id=c2]');
  await expect(cut).toBeVisible();
  const [cb, sb] = [(await cut.boundingBox())!, (await pieces.nth(1).boundingBox())!];
  expect(cb.y).toBeGreaterThanOrEqual(sb.y + sb.height);
  // A click on the strip next to the cut (where the round button used to sit, past the clip's trim
  // handle) opens the edit and adds no crossfade.
  expect(cb.x + cb.width).toBeGreaterThan(sb.x + 8);
  await page.mouse.click(sb.x + 8, sb.y + sb.height / 2);
  await expect(page.locator('[data-testid=tool-sheet][data-tool=filters]')).toBeVisible();
  expect((await doc(page)).clips.find((c) => c.id === 'c2')!.transitionIn).toBeUndefined();
  // At 1280 with the chat open the part's tools stay in the bar (only the part's tools show).
  await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:02–0:04.3 across 2 clips');
  for (const id of ['filters', 'adjust', 'volume']) await expect(page.getByTestId(`tool-${id}`)).toBeVisible();
  await expect(page.getByTestId('tool-speed')).toHaveCount(0);
  await expect(page.getByTestId('tool-more')).toHaveCount(0);
  // The title wraps instead of cutting a word: "Editing 0:02–0:04.3" then "across 2 clips", both whole.
  const rest = page.locator('.part-rest');
  await expect(rest).toHaveText('across 2 clips');
  expect(await rest.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await page.locator('.part-lead').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(page.getByTestId('clip-bar')).not.toContainText('Whole clip only');
  await shot(page, 'm4-09-cut-strips-1280-chat');
  expect(errors).toEqual([]);
});
