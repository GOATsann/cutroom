import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type Page } from '@playwright/test';
import { applyAsAgent, dismissToasts, doc, expect, type Launched, makeTalkProject, openInto, openSaved, openTool, setSize, setTheme, shot, test } from './helpers';

/**
 * Polish after first real use: every tool sheet the same height with one
 * Reset at its top left, edit dots in one spot, the crossfade that just works (in m3.spec),
 * mouse and trackpad on the timeline, and plain words.
 */

/**
 * talk.mp4 as two touching clips on V1 (c1 0-90, c2 90-240), a sound clip, a caption and a title.
 * `into`: open it in an app already running (merged tests).
 */
async function openProject(name: string, size: [number, number] = [1440, 900], into?: Launched) {
  const { path, clips } = await makeTalkProject(`m31-${name}`, (run, ed) => {
    const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
    run({ type: 'trimClip', clipId: 'a1', edge: 'end', delta: -120 });
    run({ type: 'addTrack', track: { id: 'tt', name: 'Titles', kind: 'text' }, index: 1 });
    run({ type: 'addClip', clip: { id: 't1', trackId: track('captions'), mediaId: null, text: 'Hello there', start: 0, in: 0, out: 45 } });
    run({ type: 'addClip', clip: { id: 'ti', trackId: 'tt', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 45 } });
  });
  return into ? openInto(into, path, clips) : openSaved(`m31-${name}`, path, clips, { size, chat: 'open' });
}

const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const box = async (page: Page, testId: string) => (await page.getByTestId(testId).boundingBox())!;

test('Every tool sheet is the same height, with one Reset at the top left, enabled only while its edit is on', async () => {
  const { page } = await openProject('sheets');
  await setTheme(page, 'dark');
  await clipEl(page, 'c1').click();
  const heights: Record<string, number> = {};
  for (const tool of ['speed', 'freeze', 'replace', 'position', 'crop', 'background', 'filters', 'adjust', 'start', 'end', 'volume']) {
    await openTool(page, tool);
    heights[tool] = Math.round((await box(page, 'tool-sheet')).height);
    // No reset icons under the controls: the only Reset is the one in the header.
    await expect(page.getByTestId('tool-sheet').locator('.sheet-body').getByRole('button', { name: /reset/i })).toHaveCount(0);
    // Freeze and Replace set no edit on the clip, so they have nothing to reset.
    await expect(page.getByTestId('sheet-reset')).toHaveCount(tool === 'freeze' || tool === 'replace' ? 0 : 1);
  }
  await clipEl(page, 't1').click();
  for (const tool of ['editText', 'style']) {
    await openTool(page, tool);
    heights[tool] = Math.round((await box(page, 'tool-sheet')).height);
  }
  expect(new Set(Object.values(heights)).size, JSON.stringify(heights)).toBe(1);
  // Media stays above every sheet (Style no longer takes the whole column), and the Style sheet scrolls inside.
  await expect(page.getByTestId('media-bin')).toBeVisible();
  const scrolls = await page.getByTestId('tool-sheet').locator('.sheet-body').evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(scrolls).toBe(true);
  await page.keyboard.press('Escape');

  // Speed: Reset is there but off until the clip has a speed; it is a plain word at the top left.
  await clipEl(page, 'c1').click();
  await openTool(page, 'speed');
  const reset = page.getByTestId('sheet-reset');
  await expect(reset).toHaveText('Reset');
  await expect(reset).toBeDisabled();
  await expect(reset).toHaveAccessibleName('Reset speed');
  await expect(reset).toHaveAttribute('title', 'Back to normal speed (1×)');
  const sheet = await box(page, 'tool-sheet');
  const r = (await reset.boundingBox())!;
  const close = await box(page, 'sheet-close');
  expect(r.x - sheet.x).toBeLessThan(16); // at the left edge
  expect(Math.abs(r.y + r.height / 2 - (close.y + close.height / 2))).toBeLessThan(2); // on the header row
  // No choice about later clips: they follow the clip (no gap is left).
  await expect(page.getByTestId('speed-ripple')).toHaveCount(0);
  await page.getByTestId('speed-preset-2').click();
  expect((await doc(page)).clips.find((c) => c.id === 'c2')!.start).toBe(45);
  await expect(reset).toBeEnabled();
  // (a tooltip says one thing; who set it is on the tool in the clip bar.)
  await expect(reset).toHaveAttribute('title', 'Back to normal speed (1×)');
  await expect(reset).toHaveAttribute('data-by', 'You');
  // No "by You" text in the header any more.
  await expect(page.getByTestId('sheet-by')).toHaveCount(0);
  await shot(page, 'm31-01-sheet-speed-1440-dark');
  // Keyboard: Reset is reachable with Tab inside the sheet and works with Enter.
  await reset.focus();
  await page.keyboard.press('Enter');
  expect((await doc(page)).clips.find((c) => c.id === 'c1')!.length).toBeUndefined();
  expect((await doc(page)).clips.find((c) => c.id === 'c2')!.start).toBe(90);
  await expect(reset).toBeDisabled();
  // Adjust without a filter: its Reset does not talk about one.
  await openTool(page, 'adjust');
  await expect(reset).toHaveAttribute('title', 'Back to the original color and opacity');
  await expect(page.getByTestId('adjust-filter-note')).toHaveCount(0);
  // Look: an agent's filter; Reset says who set it in its tooltip.
  expect(await applyAsAgent(page, { type: 'setClipAdjust', clipId: 'c1', filter: 'warm' })).toBeNull();
  await openTool(page, 'filters');
  await expect(reset).toHaveAttribute('title', 'Remove the Warm filter and color changes');
  await expect(reset).toHaveAttribute('data-by', 'Claude');
  await expect(reset).toHaveAccessibleName('Reset color');
  // Adjust shares the look with Filters (no note about it; its Reset takes the colour and opacity off).
  await openTool(page, 'adjust');
  await expect(page.getByTestId('adjust-filter-note')).toHaveCount(0);
  await expect(reset).toHaveAttribute('title', 'Back to the original color and opacity');
  await shot(page, 'm31-03-sheet-adjust-filter-1440-dark');
  // Several clips with the same edit by different people: Reset says all of them.
  await openTool(page, 'volume');
  await page.getByTestId('clip-mute').check();
  expect(await applyAsAgent(page, { type: 'setClipAudio', clipId: 'c2', volume: 0.5 })).toBeNull();
  await clipEl(page, 'c2').click({ modifiers: ['Meta'] });
  await openTool(page, 'volume');
  await expect(reset).toHaveAttribute('title', 'Back to 100% volume with no fades');
  await expect(reset).toHaveAttribute('data-by', 'You, Claude');
  // The titlebar has no version chip any more.
  await expect(page.getByTestId('version')).toHaveCount(0);
  await setTheme(page, 'light');
  await shot(page, 'm31-02-sheet-filters-1440-light');
});

test('Every crossfade path asks for the same length; the edit dot sits in one spot; the wheel and trackpad on the timeline', async () => {
  const L = await openProject('xfade');
  const { app, page, errors } = L;
  await test.step('every crossfade path asks for the same length, short clips get the longest fade that fits, several at once sum up, and an agent hears it too', async () => {
    // c3 and c4: no footage before their start, right after c2 on V1.
    const video = (await doc(page)).clips.find((c) => c.id === 'c1')!.trackId;
    expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'c3', trackId: video, mediaId: 'm1', start: 240, in: 0, out: 60 } })).toBeNull();
    expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'c4', trackId: video, mediaId: 'm1', start: 300, in: 0, out: 60 } })).toBeNull();
    expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'c5', trackId: video, mediaId: 'm1', start: 360, in: 0, out: 10 } })).toBeNull();
    await dismissToasts(page);
    // Several at once: one undo step and one toast that sums up.
    await clipEl(page, 'c3').click();
    await clipEl(page, 'c4').click({ modifiers: ['Meta'] });
    await openTool(page, 'start');
    await page.getByTestId('transition-in-crossfade').click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Crossfades added. Clips moved back 1 s in total.' })).toBeVisible();
    let d = await doc(page);
    expect(d.clips.find((c) => c.id === 'c3')!.transitionIn).toEqual({ kind: 'crossfade', length: 15 });
    expect(d.clips.find((c) => c.id === 'c4')!.transitionIn).toEqual({ kind: 'crossfade', length: 15 });
    await shot(page, 'm31-40-crossfades-at-once-dark');
    await page.keyboard.press('Meta+z');
    expect((await doc(page)).clips.find((c) => c.id === 'c4')!.transitionIn).toBeUndefined();
    await dismissToasts(page);
    // A short clip (10 frames): the sheet, the cut's button and the clip menu all give the same fade.
    const lengths: unknown[] = [];
    for (const how of ['sheet', 'cut', 'menu'] as const) {
      await clipEl(page, 'c5').click();
      if (how === 'sheet') {
        await openTool(page, 'start');
        await page.getByTestId('transition-in-crossfade').click();
      } else if (how === 'cut') {
        await page.locator('[data-testid=cut-transition][data-clip-id=c5]').hover({ force: true });
        await page.locator('[data-testid=cut-transition][data-clip-id=c5]').click({ force: true });
      } else {
        await clipEl(page, 'c5').click({ button: 'right', position: { x: 4, y: 20 } });
        await page.getByTestId('clip-menu-crossfade').click();
      }
      await expect(page.getByTestId('toast').filter({ hasText: "Crossfade added. It's 0.1 s because the clip is short. The clips overlap by 0.1 s." })).toBeVisible();
      lengths.push((await doc(page)).clips.find((c) => c.id === 'c5')!.transitionIn);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Meta+z');
      await expect.poll(async () => (await doc(page)).clips.find((c) => c.id === 'c5')!.transitionIn).toBeUndefined();
      await dismissToasts(page);
    }
    expect(lengths).toEqual([{ kind: 'crossfade', length: 3 }, { kind: 'crossfade', length: 3 }, { kind: 'crossfade', length: 3 }]);
    // An agent over MCP: its toast carries the same note after its description.
    const conn = await page.evaluate(() => window.cutroom.agentConnection());
    const keyRow = await page.evaluate(() => window.cutroom.agentsCreate('Fader', 'other'));
    const key = (await page.evaluate((id) => window.cutroom.agentsReveal(id), keyRow.id))!;
    const client = new Client({ name: 'e2e-fader', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(conn.url!), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    const text = (r: unknown) => ((r as { content: { type: string; text: string }[] }).content.find((c) => c.type === 'text') ?? { text: '' }).text;
    const p = JSON.parse(text(await client.callTool({ name: 'read_project', arguments: {} })));
    const r = JSON.parse(text(await client.callTool({ name: 'run_script', arguments: { version: p.version, description: 'Crossfaded into the third shot', code: `await cutroom.setTransition('c3', 'in', 'crossfade');` } })));
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    await expect(page.getByTestId('toast').filter({ hasText: 'Crossfaded into the third shot. The clips overlap by 0.5 s' })).toBeVisible();
    d = await doc(page);
    expect(d.clips.find((c) => c.id === 'c3')!.transitionIn).toEqual({ kind: 'crossfade', length: 15 });
    await shot(page, 'm31-41-agent-crossfade-toast-dark');
    await client.close();
    await dismissToasts(page);
    // Dragging an existing crossfade past what fits: "updated", and the slider snaps to the real length.
    await clipEl(page, 'c3').click();
    await openTool(page, 'start');
    await page.getByTestId('transition-in-length').focus();
    await page.keyboard.press('End');
    await expect(page.getByTestId('toast').filter({ hasText: /^Crossfade updated\. It's [\d.]+ s because the clip is short\./ })).toBeVisible();
    const real = (await doc(page)).clips.find((c) => c.id === 'c3')!.transitionIn!.length;
    expect(Number(await page.getByTestId('transition-in-length').inputValue())).toBe(real);
    await expect(page.getByTestId('transition-in-length-value')).toHaveText(`${(real / 30).toFixed(2)} s`);
    await page.keyboard.press('Escape');
    await dismissToasts(page);
    // Several clips where one cannot take a crossfade: the message says which one.
    await clipEl(page, 'c1').click();
    await clipEl(page, 'c4').click({ modifiers: ['Meta'] });
    await openTool(page, 'start');
    await page.getByTestId('transition-in-crossfade').click();
    await expect(page.getByTestId('transition-error')).toHaveText(/^The first talk\.mp4 \(at 0:00\): A crossfade needs a clip right before this one/);
    expect(errors, 'every crossfade path asks for the same length, short clips get the longest fade that fits, several at once sum up, and an agent hears it too: console errors').toEqual([]);
  });
  await test.step('the edit dot sits in one spot for every tool, never over the icon', async () => {
    await openProject('dots', undefined, L);
    await setTheme(page, 'dark');
    // Edits in every group: Edit (speed), Layout (background), Look (adjust), Transitions (out), Sound (volume, fade).
    for (const body of [
      { type: 'setClipSpeed', clipId: 'c1', speed: 2, ripple: true },
      { type: 'setClipFrame', clipId: 'c1', background: { kind: 'blur' } },
      { type: 'setClipAdjust', clipId: 'c1', adjust: { exposure: 0.3, contrast: 1, saturation: 1, temperature: 0 } },
      { type: 'setClipTransition', clipId: 'c1', edge: 'out', kind: 'fadeBlack', length: 10 },
      { type: 'setClipAudio', clipId: 'c1', volume: 0.5, fadeIn: 5 },
    ]) {
      expect(await applyAsAgent(page, body)).toBeNull();
    }
    await clipEl(page, 'c1').click();
    const bar = await dotGeometry(page, '[data-testid=clip-bar]');
    expect(bar.map((g) => g.tool).sort()).toEqual(expect.arrayContaining(['tool-speed', 'tool-background', 'tool-adjust', 'tool-end']));
    for (const g of bar) {
      expect(g, JSON.stringify(g)).toMatchObject({ dx: 2, dy: 2, w: 5, h: 5, hit: false, inside: true });
    }
    await shot(page, 'm31-10-dots-1440-dark');
    // Narrow: the groups scroll sideways (no More); every dot, the Audio group's too, sits in the same spot.
    await setSize(app, page, 1000, 700);
    await expect(page.getByTestId('tool-more')).toHaveCount(0);
    await page.getByTestId('tool-volume').scrollIntoViewIfNeeded();
    const narrow = await dotGeometry(page, '[data-testid=clip-bar]');
    expect(narrow.map((g) => g.tool)).toEqual(expect.arrayContaining(['tool-speed', 'tool-background', 'tool-adjust', 'tool-end', 'tool-volume']));
    for (const g of narrow) expect(g, JSON.stringify(g)).toMatchObject({ dx: 2, dy: 2, w: 5, h: 5, hit: false, inside: true });
    await shot(page, 'm31-11-dots-scrolled-1000-dark');
    await setTheme(page, 'light');
    await shot(page, 'm31-12-dots-1000-light');
    expect(errors, 'item 2: the edit dot sits in one spot for every tool, never over the icon: console errors').toEqual([]);
  });
  await test.step('Shift+scroll zooms around the pointer, Cmd/Ctrl+scroll zooms, scroll moves up and down, a sideways swipe and Option+scroll move along', async () => {
    await openProject('wheel', undefined, L);
    await setSize(app, page, 1440, 900);
    // More tracks than fit, so the lanes scroll up and down.
    for (let i = 0; i < 6; i += 1) expect(await applyAsAgent(page, { type: 'addTrack', track: { id: `x${i}`, name: `Extra ${i}`, kind: 'audio' } })).toBeNull();
    const lanes = await box(page, 'timeline-scroll');
    const head = 156;
    // Point at a spot on the lanes, a little in.
    const px = 300;
    const x = lanes.x + head + px;
    const y = lanes.y + 60;
    await page.mouse.move(x, y);
    const z0 = await zoomOf(page);
    const s0 = await scrollOf(page);
    const frameUnder0 = (s0.left + px) / z0;

    // Shift+scroll up zooms in around the pointer: the frame under it stays put.
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Shift');
    await expect.poll(() => zoomOf(page)).toBeGreaterThan(z0 * 1.2);
    const z1 = await zoomOf(page);
    const s1 = await scrollOf(page);
    expect(Math.abs((s1.left + px) / z1 - frameUnder0)).toBeLessThan(1.5);
    expect(s1.top).toBe(s0.top); // it did not scroll the tracks
    // Shift+scroll down zooms back out.
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Shift');
    await expect.poll(() => zoomOf(page)).toBeLessThan(z1 * 0.8);
    // Cmd (Ctrl elsewhere) + scroll zooms too.
    const z2 = await zoomOf(page);
    await page.keyboard.down('Meta');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Meta');
    await expect.poll(() => zoomOf(page)).toBeGreaterThan(z2 * 1.2);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect.poll(() => zoomOf(page)).toBeGreaterThan(z2 * 1.6);
    // Zoom in far enough that the lanes are wider than the view.
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.down('Shift');
      await page.mouse.wheel(0, -100);
      await page.keyboard.up('Shift');
    }
    await expect.poll(() => page.getByTestId('timeline-scroll').evaluate((el) => el.scrollWidth > el.clientWidth + 200)).toBe(true);

    // Plain scroll moves the tracks up and down (not the zoom).
    const z3 = await zoomOf(page);
    const a = await scrollOf(page);
    await page.mouse.wheel(0, 120);
    await expect.poll(async () => (await scrollOf(page)).top).toBeGreaterThan(a.top);
    expect(await zoomOf(page)).toBeCloseTo(z3, 6);
    // A trackpad's sideways swipe (deltaX) moves along the timeline.
    const b = await scrollOf(page);
    await page.mouse.wheel(150, 0);
    await expect.poll(async () => (await scrollOf(page)).left).toBeGreaterThan(b.left);
    // Option/Alt + scroll moves along the timeline too, and not up or down.
    const c = await scrollOf(page);
    await page.keyboard.down('Alt');
    await page.mouse.wheel(0, 200);
    await page.keyboard.up('Alt');
    await expect.poll(async () => (await scrollOf(page)).left).toBeGreaterThan(c.left + 100);
    expect((await scrollOf(page)).top).toBe(c.top);
    expect(await zoomOf(page)).toBeCloseTo(z3, 6);
    // The zoom slider's tooltip says how the mouse works.
    // (the tooltip says one thing, "Zoom"; the help is its description for screen readers.)
    await expect(page.getByTestId('zoom')).toHaveAttribute('title', 'Zoom');
    await expect(page.locator('#timeline-scroll-help')).toContainText('Shift+scroll');
    expect(errors, 'item 4: Shift+scroll zooms around the pointer, Cmd/Ctrl+scroll zooms, scroll moves up and down, a sideways swipe and Option+scroll move along: console errors').toEqual([]);
  });
});

/** Each edit dot's place against its own icon and button: the same offset everywhere, never on the glyph. */
async function dotGeometry(page: Page, scope: string) {
  return page.evaluate((sel) => {
    return Array.from(document.querySelectorAll(`${sel} [data-testid=edit-dot]`)).map((dot) => {
      const icon = dot.parentElement!.querySelector('svg')!.getBoundingClientRect();
      const d = dot.getBoundingClientRect();
      const host = (dot.closest('button') as HTMLElement).getBoundingClientRect();
      const hit = d.left < icon.right && d.right > icon.left && d.top < icon.bottom && d.bottom > icon.top;
      return {
        tool: (dot.closest('button') as HTMLElement).dataset.testid,
        dx: Math.round((d.left - icon.right) * 10) / 10,
        dy: Math.round((icon.top - d.top) * 10) / 10,
        w: Math.round(d.width * 10) / 10,
        h: Math.round(d.height * 10) / 10,
        hit,
        inside: d.left >= host.left && d.right <= host.right && d.top >= host.top && d.bottom <= host.bottom,
      };
    });
  }, scope);
}

/** The timeline's zoom (pixels per frame), read from its slider. */
const zoomOf = async (page: Page) => Math.exp(Number(await page.getByTestId('zoom').inputValue()));
const scrollOf = (page: Page) => page.getByTestId('timeline-scroll').evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));

test('The Agents page says the chat is Claude only; plain words in the menus; screenshots at three widths', async () => {
  const { app, page } = await openProject('words');
  await page.getByTestId('rail-agents').click();
  await expect(page.getByTestId('chat-claude-only')).toHaveText(/works with Claude only for now/);
  await shot(page, 'm31-20-agents-1440-dark');
  await page.getByTestId('agents-back').click();
  // The clip menu says what happens, in plain words.
  await clipEl(page, 'c1').click({ button: 'right', position: { x: 30, y: 20 } });
  const menu = page.getByRole('menu', { name: 'Clip actions' });
  await expect(menu.getByTestId('clip-menu-ripple-delete')).toContainText('Ripple delete');
  await expect(menu.getByTestId('clip-menu-ripple-delete')).toHaveAttribute('title', 'Delete and close the gap');
  await expect(menu.getByTestId('clip-menu-detach-audio')).toContainText('Separate audio');
  await expect(menu.getByTestId('clip-menu-reveal')).toContainText('Show in Media');
  await page.keyboard.press('Escape');
  await clipEl(page, 'c1').click();
  await expect(page.getByTestId('tool-detach')).toContainText('Separate');
  // Screenshots with a sheet open and an edit dot, dark and light, at 1000, 1280 and 1440.
  expect(await applyAsAgent(page, { type: 'setClipFrame', clipId: 'c1', background: { kind: 'blur' } })).toBeNull();
  for (const theme of ['dark', 'light'] as const) {
    await setTheme(page, theme);
    for (const [w, h] of [
      [1000, 700],
      [1280, 800],
      [1440, 900],
    ] as const) {
      await setSize(app, page, w, h);
      await clipEl(page, 'c1').click();
      await openTool(page, 'background');
      await shot(page, `m31-30-sheet-${w}-${theme}`);
      await page.keyboard.press('Escape');
    }
  }
});
