import { type Page } from '@playwright/test';
import { deselectAll, expect, makeTalkProject, openSaved, openSettingsAt, openTool, setTheme, shot, test } from './helpers';

/**
 * The industry terms in what people read (docs/WORDING.md rule 3): the clip bar, the
 * sheets, the right-click menus, a range and its adjustment, the chat chip and Settings, at 1280 with
 * the chat open (dark). Screenshots terms-after-*.png.
 */

const PREFIX = 'terms-after';
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

async function rulerX(page: Page, f: number) {
  const r = (await page.getByTestId('ruler').boundingBox())!;
  const zoom = await page.getByTestId('timeline-scroll').evaluate((el) => el.querySelector<HTMLElement>('[data-testid=clip][data-clip-id="c2"]')!.offsetLeft / 90);
  return { x: r.x + f * zoom, y: r.y + r.height / 2, zoom };
}

test('terms: the clip bar, sheets, menus, a range and Settings use the industry words', async () => {
  // The talk project with a text clip ("Day 1") on a Text track.
  const { path, clips } = await makeTalkProject('terms', (run) => {
    run({ type: 'addTrack', track: { id: 'tt', name: 'Text', kind: 'text' }, index: 1 });
    run({ type: 'addClip', clip: { id: 'ti', trackId: 'tt', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 45 } });
  });
  const { page, errors } = await openSaved('terms', path, clips, { chat: 'open', size: [1280, 800] });
  await setTheme(page, 'dark');

  // Nothing selected: the titlebar and the Add bar (Text, not Title).
  await expect(page.getByTestId('add-title')).toContainText('Text');
  await shot(page, `${PREFIX}-01-titlebar-add`);

  // A video clip: the Color group, Transform, Canvas; each sheet says its industry name.
  await clipEl(page, 'c2').click({ position: { x: 30, y: 30 } });
  const bar = page.getByTestId('clip-bar');
  await expect(bar).toContainText('Color');
  await expect(bar).toContainText('Transform');
  await expect(bar).toContainText('Canvas');
  await expect(bar).not.toContainText(/Look|Position|Background/);
  await shot(page, `${PREFIX}-02-clip-bar`);
  const sheets: [string, RegExp][] = [
    ['position', /Transform/],
    ['background', /Canvas[\s\S]*Blur[\s\S]*Color/],
    ['adjust', /Adjust/],
    ['freeze', /Freeze frame/],
    ['volume', /Volume/],
  ];
  for (const [i, [tool, words]] of sheets.entries()) {
    await openTool(page, tool);
    await expect(page.getByTestId('tool-sheet')).toContainText(words);
    await shot(page, `${PREFIX}-0${3 + i}-sheet-${tool}`);
    await page.keyboard.press('Escape');
    await clipEl(page, 'c2').click({ position: { x: 30, y: 30 } });
  }
  // The groups that don't fit scroll into view: the Audio group at the end of the strip.
  await page.getByTestId('group-sound').scrollIntoViewIfNeeded();
  await shot(page, `${PREFIX}-08-clip-bar-end`);
  // The right-click menu: Ripple delete (the plain words in its tooltip), Separate audio.
  const c2 = (await clipEl(page, 'c2').boundingBox())!;
  await clipEl(page, 'c2').click({ button: 'right', position: { x: c2.width / 2, y: c2.height - 8 } });
  await expect(page.getByTestId('clip-menu-ripple-delete')).toContainText('Ripple delete');
  await expect(page.getByTestId('clip-menu-ripple-delete')).toHaveAttribute('title', 'Delete and close the gap');
  await expect(page.getByTestId('clip-menu-detach-audio')).toContainText('Separate audio');
  await shot(page, `${PREFIX}-09-context-menu`);
  await page.keyboard.press('Escape');

  // A range on the ruler, then a filter on it: Range in the clip bar and the chat chip, an Adjustment band.
  await deselectAll(page);
  await clipEl(page, 'c2').click({ position: { x: 30, y: 30 } });
  const p0 = await rulerX(page, 120);
  const p1 = await rulerX(page, 180);
  await page.mouse.move(p0.x + 1, p0.y);
  await page.mouse.down();
  await page.mouse.move(p1.x + 1, p1.y, { steps: 6 });
  await page.mouse.up();
  await clipEl(page, 'c2').click({ position: { x: (150 - 90) * p0.zoom + 1, y: 20 } });
  await expect(page.getByTestId('clip-identity-name')).toHaveText('Range 0:04–0:06 of talk.mp4');
  await expect(page.getByTestId('clip-identity-meta')).toHaveText('Only this range changes');
  await expect(page.getByTestId('chat-panel')).toContainText('Range 0:04–0:06');
  await expect(page.getByTestId('tool-delete')).toContainText('Delete range');
  await openTool(page, 'filters');
  await page.getByTestId('filter-vivid').click();
  await expect(page.getByTestId('sheet-reset')).toHaveAttribute('aria-label', 'Remove this color adjustment');
  await shot(page, `${PREFIX}-10-range-sheet`);
  await expect(page.getByTestId('part-band').first()).toHaveAttribute('title', 'Adjustment: Vivid, 0:04–0:06, set by you');
  await page.getByTestId('part-band').first().hover();
  await shot(page, `${PREFIX}-11-range-band`);
  await clipEl(page, 'c2').click({ button: 'right', position: { x: (150 - 90) * p0.zoom + 1, y: c2.height - 8 } });
  await expect(page.getByTestId('clip-menu-delete-part')).toContainText('Delete range');
  await shot(page, `${PREFIX}-12-range-menu`);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // A text clip's Style sheet (Save style) and Settings (Proxies).
  await deselectAll(page);
  await clipEl(page, 'ti').click({ position: { x: 10, y: 10 } });
  await openTool(page, 'style');
  await expect(page.getByTestId('tool-sheet')).toContainText('Save style');
  await expect(page.getByTestId('tool-sheet')).not.toContainText(/Save look|Colours|Text look/);
  await shot(page, `${PREFIX}-13-style-sheet`);
  await page.keyboard.press('Escape');
  await openSettingsAt(page, 'projects');
  await expect(page.getByTestId('proxies-section')).toContainText('Proxies');
  await shot(page, `${PREFIX}-14-settings`);
  await page.getByTestId('settings-close').click();
  expect(errors).toEqual([]);
});
