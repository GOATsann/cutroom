import { type Locator, type Page } from '@playwright/test';
import { dragBy, expect, launch, openPanel, setSize, shot, test } from './helpers';

/**
 * The left column, the side panel, the chat and the timeline resize by
 * dragging their dividers, like the Media / tool sheet divider: keys when focused, double-click
 * for the default, and the sizes are remembered in the app's settings (a restart keeps them). A
 * smaller window fits them in so the preview keeps its 400 px; a larger one gives them back.
 */

const width = async (l: Locator) => Math.round((await l.boundingBox())!.width);
const height = async (l: Locator) => Math.round((await l.boundingBox())!.height);
const savedLayout = (page: Page) => page.evaluate(() => window.cutroom.getSettings().then((s) => s.layout));

const panes = (page: Page) => ({
  media: page.locator('.left-col'),
  panel: page.getByTestId('side-panel'),
  chat: page.getByTestId('chat-panel'),
  timeline: page.getByTestId('timeline'),
  preview: page.getByTestId('preview-pane'),
});

test('the Media, panel, chat and timeline dividers drag, take keys, are remembered and reset', async () => {
  test.setTimeout(240_000);
  let l = await launch('r3-dividers', 'e2e', { chat: 'open' });
  let page = l.page;
  await setSize(l.app, page, 1680, 1000);
  await openPanel(page, 'comments');
  let p = panes(page);
  // The defaults (the old fixed widths).
  await expect.poll(() => width(p.media)).toBe(248);
  await expect.poll(() => width(p.panel)).toBe(284);
  await expect.poll(() => width(p.chat)).toBe(360);
  await expect.poll(() => height(p.timeline)).toBe(286);

  // Each divider shows the resize cursor and sits in the gap between its two panes.
  for (const id of ['media-split', 'panel-split', 'chat-split']) await expect(page.getByTestId(id)).toHaveCSS('cursor', 'col-resize');
  await expect(page.getByTestId('timeline-split')).toHaveCSS('cursor', 'row-resize');
  const mediaBox = (await p.media.boundingBox())!;
  const split = (await page.getByTestId('media-split').boundingBox())!;
  expect(Math.abs(split.x - (mediaBox.x + mediaBox.width))).toBeLessThanOrEqual(1);

  // Drag: Media 60 px wider, the panel 50 px wider, the chat 40 px wider, the timeline 60 px taller.
  await dragBy(page, (await page.getByTestId('media-split').boundingBox())!, 60);
  await expect.poll(() => width(p.media)).toBe(308);
  await dragBy(page, (await page.getByTestId('panel-split').boundingBox())!, -50);
  await expect.poll(() => width(p.panel)).toBe(334);
  await dragBy(page, (await page.getByTestId('chat-split').boundingBox())!, -40);
  await expect.poll(() => width(p.chat)).toBe(400);
  await dragBy(page, (await page.getByTestId('timeline-split').boundingBox())!, 0, -60);
  await expect.poll(() => height(p.timeline)).toBe(346);
  await expect.poll(() => savedLayout(page)).toMatchObject({ mediaWidth: 308, panelWidth: 334, chatWidth: 400, timelineHeight: 346 });

  // Keys on a focused divider: Left on Media's takes 16 px, Shift+Up on the timeline's adds 64; saved once they pause.
  await page.getByTestId('media-split').focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => width(p.media)).toBe(292);
  await page.getByTestId('timeline-split').focus();
  await page.keyboard.press('Shift+ArrowUp');
  await expect.poll(() => height(p.timeline)).toBe(410);
  await page.getByTestId('chat-split').focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => width(p.chat)).toBe(416);
  await expect.poll(() => savedLayout(page)).toMatchObject({ mediaWidth: 292, panelWidth: 334, chatWidth: 416, timelineHeight: 410 });

  // A long drag stops where the preview keeps 400 px.
  await dragBy(page, (await page.getByTestId('media-split').boundingBox())!, 900);
  await expect.poll(() => width(p.preview)).toBe(400);
  await page.getByTestId('media-split').focus();
  await page.keyboard.press('Home');
  await expect.poll(() => width(p.media)).toBe(200);
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(() => width(p.media)).toBe(264);
  await expect.poll(() => savedLayout(page)).toMatchObject({ mediaWidth: 264 });
  await shot(page, 'r3-dividers-dragged');

  // A small window fits them in: the preview keeps 400 px and its row 200 px; a big one gives them back.
  await setSize(l.app, page, 1200, 700);
  await expect.poll(() => width(p.preview)).toBeGreaterThanOrEqual(400);
  // The window less the titlebar, the clip bar and the gaps (112 px) and the preview row's 200 px.
  const inner = await page.evaluate(() => window.innerHeight);
  await expect.poll(() => height(p.timeline)).toBe(Math.min(410, inner - 112 - 200));
  await expect.poll(() => height(p.preview)).toBeGreaterThanOrEqual(200);
  await shot(page, 'r3-dividers-small-window');
  await setSize(l.app, page, 1680, 1000);
  await expect.poll(() => width(p.media)).toBe(264);
  await expect.poll(() => width(p.panel)).toBe(334);
  await expect.poll(() => width(p.chat)).toBe(416);
  await expect.poll(() => height(p.timeline)).toBe(410);
  expect(l.errors).toEqual([]);

  // Remembered after a restart (the app's settings, not a project).
  await l.app.close();
  l = await launch('r3-dividers', 'e2e', { chat: 'open', keepData: true });
  page = l.page;
  await setSize(l.app, page, 1680, 1000);
  await openPanel(page, 'comments');
  p = panes(page);
  await expect.poll(() => width(p.media)).toBe(264);
  await expect.poll(() => width(p.panel)).toBe(334);
  await expect.poll(() => width(p.chat)).toBe(416);
  await expect.poll(() => height(p.timeline)).toBe(410);
  expect(await page.getByTestId('media-split').getAttribute('aria-valuenow')).toBe('264');
  expect(await page.getByTestId('timeline-split').getAttribute('aria-valuenow')).toBe('410');

  // Double-click: each goes back to its default, saved as the default.
  for (const id of ['media-split', 'panel-split', 'chat-split', 'timeline-split']) await page.getByTestId(id).dblclick();
  await expect.poll(() => width(p.media)).toBe(248);
  await expect.poll(() => width(p.panel)).toBe(284);
  await expect.poll(() => width(p.chat)).toBe(360);
  await expect.poll(() => height(p.timeline)).toBe(286);
  await expect.poll(() => savedLayout(page)).toMatchObject({ mediaWidth: null, panelWidth: null, chatWidth: null, timelineHeight: null });
  await shot(page, 'r3-dividers-reset');
  expect(l.errors).toEqual([]);
});
