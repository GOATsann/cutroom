import { type Locator, type Page } from '@playwright/test';
import { addTextClip, deselectAll, dismissToasts, expect, frame, launch, makeTalkProject, openPanel, openSaved, openTool, seekTo, setSize, shot, test } from './helpers';

/**
 * Three layout fixes: (1) the Beats sheet's empty line used the 72px label column of a row and
 * wrapped every two words; every sheet's and panel's empty state is checked for that squeeze at two
 * window sizes. (2) The divider between Media and the tool sheet drags, takes arrow keys, resets
 * on double-click, and is remembered in the app's settings. (3) The playhead's handle stays on the
 * ruler when the tracks are scrolled down, and still scrubs.
 */

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const height = async (l: Locator) => (await l.boundingBox())!.height;

/**
 * A squeezed line: it wraps onto more than one line while it is narrower than 60% of the room its
 * parent gives it (the Beats bug: 72 of 216 px). Returns each visible match's line count and share.
 */
async function squeeze(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((els) =>
    els
      .filter((el) => (el as HTMLElement).offsetParent !== null && el.textContent?.trim())
      .map((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3;
        const parent = el.parentElement!;
        const ps = getComputedStyle(parent);
        const room = parent.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight);
        return { text: el.textContent!.trim().slice(0, 40), lines: Math.round(r.height / lh), share: r.width / room };
      }),
  );
}

/** Every line of text in the open sheet's body (empty states, hints, notes). */
const SHEET_TEXT = '[data-testid=tool-sheet] .sheet-body :is(p, .empty-line, .sheet-line, .sheet-note)';

async function expectNoSqueeze(page: Page, selector: string, where: string, mustShow = true) {
  if (mustShow) await expect(page.locator(selector).first()).toBeVisible();
  const found = await squeeze(page, selector);
  if (mustShow) expect(found.length, `${where}: an empty state (${selector}) shows`).toBeGreaterThan(0);
  for (const f of found) expect(f.lines > 1 && f.share < 0.6, `${where}: "${f.text}" wraps onto ${f.lines} lines in ${Math.round(f.share * 100)}% of its width`).toBe(false);
}

test('the Beats empty line spans the sheet; the Media / sheet divider drags, keys, resets and is remembered', async () => {
  test.setTimeout(240_000);
  const saved = await makeTalkProject('r3-split');
  let l = await openSaved('r3-split', saved.path, saved.clips);
  let page = l.page;
  await clipEl(page, 'a1').click();
  await openTool(page, 'beats');
  const sheet = page.getByTestId('tool-sheet');
  const line = page.getByTestId('beats-line');
  await expect(line).toContainText('No beats yet');
  const lineBox = (await line.boundingBox())!;
  const sheetBox = (await sheet.boundingBox())!;
  expect(lineBox.width / sheetBox.width).toBeGreaterThan(0.6);
  // It starts at the sheet's content edge, like the controls under it.
  const detectBox = (await page.getByTestId('beats-detect').boundingBox())!;
  expect(Math.abs(lineBox.x - detectBox.x)).toBeLessThanOrEqual(1);
  await shot(page, 'r3-split-beats-1440');

  // Drag the divider down 80 px: the sheet loses 80, Media gains 80.
  const bin = page.locator('.left-col > .bin');
  const split = page.getByTestId('sheet-split');
  const sheet0 = await height(sheet);
  const bin0 = await height(bin);
  const sb = (await split.boundingBox())!;
  await split.hover();
  await expect(split).toHaveCSS('cursor', 'row-resize');
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i += 1) await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2 + i * 10);
  await page.mouse.up();
  await expect.poll(() => height(sheet)).toBeCloseTo(sheet0 - 80, 0);
  expect(Math.abs((await height(bin)) - (bin0 + 80))).toBeLessThanOrEqual(1);
  const dragged = Math.round(await height(sheet));
  const savedHeight = () => page.evaluate(() => window.cutroom.getSettings().then((s) => s.layout.sheetHeight));
  await expect.poll(savedHeight).toBe(dragged);

  // A key on the focused divider: Up gives the sheet 16 px, saved once the keys pause.
  await split.focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => height(sheet)).toBeCloseTo(dragged + 16, 0);
  await expect.poll(savedHeight).toBe(dragged + 16);
  // A long drag down stops with the sheet at its minimum, 140 px.
  const sb2 = (await split.boundingBox())!;
  await page.mouse.move(sb2.x + 40, sb2.y + 2);
  await page.mouse.down();
  await page.mouse.move(sb2.x + 40, sb2.y + 1000, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => height(sheet)).toBeCloseTo(140, 0);
  await expect.poll(savedHeight).toBe(140);

  // Remembered after a restart (the app's settings, not the project).
  await split.focus();
  await page.keyboard.press('Shift+ArrowUp');
  await expect.poll(savedHeight).toBe(204);
  await l.app.close();
  l = await openSaved('r3-split', saved.path, saved.clips, { keepData: true });
  page = l.page;
  await clipEl(page, 'a1').click();
  await openTool(page, 'beats');
  await expect.poll(() => height(page.getByTestId('tool-sheet'))).toBeCloseTo(204, 0);
  expect(await page.getByTestId('sheet-split').getAttribute('aria-valuenow')).toBe('204');

  // Double-click: the default height again (360, or less in a short window), saved as the default.
  await page.getByTestId('sheet-split').dblclick();
  await expect.poll(savedHeight).toBeNull();
  await expect.poll(() => height(page.getByTestId('tool-sheet'))).toBeGreaterThan(204);
  expect(l.errors).toEqual([]);
});

test('with many files in Media, the divider follows the pointer both ways and stops where Media has its minimum', async () => {
  const saved = await makeTalkProject('r3-split-many', (run, ed) => {
    const m = ed.doc.media[0];
    for (let i = 1; i <= 23; i += 1) run({ type: 'addMedia', media: { ...m, id: `more${i}`, name: `take ${i}.mp4` } });
  });
  // A short window, as on a laptop: the list is much taller than the column.
  const { page, errors } = await openSaved('r3-split-many', saved.path, saved.clips, { size: [1200, 760] });
  await clipEl(page, 'a1').click();
  await openTool(page, 'beats');
  const sheet = page.getByTestId('tool-sheet');
  const bin = page.locator('.left-col > .bin');
  const split = page.getByTestId('sheet-split');
  const middle = async () => {
    const b = (await split.boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  // The long list takes no room from the sheet: Media is at its minimum, for the default sheet is taller than fits.
  expect(await height(bin)).toBeCloseTo(96, 0);
  // Down, then up, in one drag: the divider stays under the pointer at every step.
  const from = await middle();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (const dy of [2, 10, 30, 50, 40, 20, 5]) {
    await page.mouse.move(from.x, from.y + dy);
    await expect.poll(async () => Math.abs((await middle()).y - (from.y + dy)), { message: `the divider at ${dy}` }).toBeLessThanOrEqual(1);
  }
  // Far up: Media keeps its minimum, and the divider waits there.
  await page.mouse.move(from.x, from.y - 200, { steps: 4 });
  await expect.poll(() => height(bin)).toBeCloseTo(96, 0);
  await page.mouse.move(from.x, from.y + 40, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await middle()).y - (from.y + 40))).toBeLessThanOrEqual(1);
  // A second drag starts from there, with no jump.
  const again = await middle();
  const before = await height(sheet);
  await page.mouse.move(again.x, again.y);
  await page.mouse.down();
  await page.mouse.move(again.x, again.y - 20, { steps: 2 });
  await page.mouse.up();
  await expect.poll(() => height(sheet)).toBeCloseTo(before + 20, 0);
  await shot(page, 'r3-split-many');
  expect(errors).toEqual([]);
});

test('empty states in sheets and panels use their width, at two window sizes', async () => {
  test.setTimeout(300_000);
  const saved = await makeTalkProject('r3-empties');
  const l = await openSaved('r3-empties', saved.path, saved.clips);
  const page = l.page;
  for (const [w, h] of [
    [1680, 1000],
    [1024, 700],
  ] as const) {
    await setSize(l.app, page, w, h);
    const at = `${w}x${h}`;
    // Sound tools on the video's sound (A1).
    await clipEl(page, 'a1').click();
    await openTool(page, 'beats');
    await expectNoSqueeze(page, SHEET_TEXT, `Beats ${at}`);
    await shot(page, `r3-empty-beats-${at}`);
    await openTool(page, 'bleep');
    await expectNoSqueeze(page, SHEET_TEXT, `Bleep ${at}`);
    await openTool(page, 'speed');
    await expectNoSqueeze(page, SHEET_TEXT, `Speed ${at}`, false);
    await expectNoSqueeze(page, '[data-testid=tool-sheet] .sheet-label', `Speed labels ${at}`, false);
    // Picture tools on the video (V1).
    await deselectAll(page);
    await clipEl(page, 'c1').click();
    await openTool(page, 'mask');
    await expectNoSqueeze(page, SHEET_TEXT, `Mask ${at}`, false);
    await shot(page, `r3-empty-mask-${at}`);
    await openTool(page, 'chromaKey');
    await expectNoSqueeze(page, SHEET_TEXT, `Chroma key ${at}`);
    // A title's Animate sheet.
    await addTextClip(page, 'title');
    await openTool(page, 'animate');
    await expectNoSqueeze(page, SHEET_TEXT, `Animate ${at}`, false);
    await expectNoSqueeze(page, '[data-testid=tool-sheet] .sheet-label', `Animate labels ${at}`, false);
    await shot(page, `r3-empty-animate-${at}`);
    await deselectAll(page);
    // Panels: Comments, Tasks (History has the title's add and undo).
    await openPanel(page, 'comments');
    await expectNoSqueeze(page, '.empty .empty-line', `Comments ${at}`);
    await shot(page, `r3-empty-comments-${at}`);
    await page.getByTestId('rail-tasks').click();
    await expectNoSqueeze(page, '.empty .empty-line', `Tasks ${at}`);
    await page.getByTestId('rail-tasks').click();
    // Sound effects that match nothing.
    await page.getByTestId('left-tab-sfx').click();
    await page.getByTestId('sfx-search').fill('zzzz');
    await expectNoSqueeze(page, '[data-testid=sfx-panel] .empty-line', `Sound effects ${at}`);
    await shot(page, `r3-empty-sfx-${at}`);
    await page.getByTestId('sfx-search').fill('');
    await page.getByTestId('left-tab-media').click();
  }
  expect(l.errors).toEqual([]);
  await l.app.close();

  // A new, empty project: Media, History and the Templates dialog (no templates yet).
  const fresh = await launch('r3-empties-new');
  for (const [w, h] of [
    [1680, 1000],
    [1024, 700],
  ] as const) {
    await setSize(fresh.app, fresh.page, w, h);
    const at = `${w}x${h}`;
    await expectNoSqueeze(fresh.page, '.bin .empty .empty-line', `Media ${at}`);
    await openPanel(fresh.page, 'history');
    await expectNoSqueeze(fresh.page, '.empty .empty-line', `History ${at}`);
    await shot(fresh.page, `r3-empty-media-history-${at}`);
    await fresh.page.getByTestId('rail-history').click();
    await fresh.page.getByTestId('project-menu').click();
    await fresh.page.getByTestId('menu-templates').click();
    await expectNoSqueeze(fresh.page, '[data-testid=templates-empty] .dialog-text', `Templates ${at}`);
    await shot(fresh.page, `r3-empty-templates-${at}`);
    await fresh.page.getByTestId('templates-close').click();
  }
  expect(fresh.errors).toEqual([]);
});

test('the playhead handle stays on the ruler when the tracks scroll down, and still scrubs', async () => {
  test.setTimeout(180_000);
  const saved = await makeTalkProject('r3-playhead', (run) => {
    for (let i = 2; i <= 9; i += 1) run({ type: 'addTrack', track: { id: `x${i}`, name: `Audio ${i}`, kind: 'audio' } });
  });
  const { page, errors } = await openSaved('r3-playhead', saved.path, saved.clips);
  await dismissToasts(page);
  const scroll = page.getByTestId('timeline-scroll');
  const handle = page.getByTestId('playhead-handle');
  const ruler = page.getByTestId('ruler');
  /** The handle's middle is on the ruler, on the line, and the handle is what the pointer finds there. */
  const onRuler = async () => {
    const hb = (await handle.boundingBox())!;
    const rb = (await ruler.boundingBox())!;
    const lb = (await page.getByTestId('playhead').boundingBox())!;
    const cx = hb.x + hb.width / 2;
    const cy = hb.y + hb.height / 2;
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null, [cx, cy]);
    return { top: Math.abs(hb.y - rb.y) <= 1, onLine: Math.abs(cx - (lb.x + lb.width / 2)) <= 1.5, hit };
  };
  await seekTo(page, 30);
  expect(await onRuler()).toEqual({ top: true, onLine: true, hit: 'playhead-handle' });
  const max = await scroll.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(max).toBeGreaterThan(100);
  await scroll.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  expect(await onRuler()).toEqual({ top: true, onLine: true, hit: 'playhead-handle' });
  await shot(page, 'r3-playhead-scrolled');

  // Drag it 40 px right (4 px per frame): 10 frames later.
  const hb = (await handle.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2 + 40, hb.y + hb.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => frame(page)).toBe(40);
  expect(await onRuler()).toEqual({ top: true, onLine: true, hit: 'playhead-handle' });

  // Zoomed in and scrolled sideways (the view keeps the playhead in it): still on the ruler and the line.
  await seekTo(page, 200);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('=');
  await expect.poll(() => scroll.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await onRuler()).toEqual({ top: true, onLine: true, hit: 'playhead-handle' });
  await shot(page, 'r3-playhead-zoomed');
  expect(errors).toEqual([]);
});
