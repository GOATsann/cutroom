import { type Page } from '@playwright/test';
import { commentHere, expect, frame, makeTalkProject, openPanel, openSaved, seekTo, shot, test } from './helpers';

/**
 * The panels by timeline. Comments on two tabs; the Comments panel shows This timeline by
 * default (the rail counts your open comments on every timeline, and the panel says where the rest
 * are); its Filter menu switches to All timelines, where every row carries its timeline's tag; a click
 * on the other tab's comment shows that tab and goes to the comment.
 */

const tab = (page: Page, name: string) => page.getByTestId('timeline-tab').filter({ hasText: new RegExp(`^${name}$`) });

test('comments on two tabs: This timeline, then All timelines with tags; a click on the other tab’s comment lands there', async () => {
  const { path, clips } = await makeTalkProject('r3-panel-scope', (run) => run({ type: 'addTimeline', timeline: { id: 'tl_b', name: 'Hook B' }, from: 'main' }));
  const { page, errors } = await openSaved('r3-panel-scope', path, clips);

  // A comment on Main at 0:01, one on Hook B at 0:05.
  await seekTo(page, 30);
  await commentHere(page, 'Tighter on Main');
  await tab(page, 'Hook B').click();
  await expect(tab(page, 'Hook B')).toHaveAttribute('aria-selected', 'true');
  await seekTo(page, 150);
  await commentHere(page, 'New hook here');
  await tab(page, 'Main').click();
  await expect(tab(page, 'Main')).toHaveAttribute('aria-selected', 'true');
  // The rail counts your open comments on every timeline.
  await expect(page.getByTestId('rail-comments-count')).toHaveText('2');

  // This timeline (the default): Main's comment, its count, and a line about the other one.
  await openPanel(page, 'comments');
  const cards = page.getByTestId('comment-card');
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('Tighter on Main');
  await expect(page.getByTestId('tab-comments-count')).toHaveText('1');
  await expect(page.getByTestId('comments-elsewhere')).toContainText('1 more of your open comments is on another timeline.');
  const filter = page.getByTestId('panel-filter');
  await expect(filter).toHaveAttribute('aria-label', 'Filter');
  await expect(filter).toHaveAttribute('title', 'Filter: Open · This timeline');
  await expect(page.getByTestId('panel-filter-dot')).toHaveCount(0);

  // The Filter menu, by keyboard: All timelines. Both comments, each tagged with its timeline.
  await filter.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('comments-scope-this')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('comments-scope-all').click();
  await expect(cards).toHaveCount(2);
  await expect(filter).toHaveAttribute('title', 'Filter: Open · All timelines');
  await expect(page.getByTestId('panel-filter-dot')).toHaveCount(1);
  await expect(page.getByTestId('tab-comments-count')).toHaveText('2');
  await expect(page.getByTestId('comments-elsewhere')).toHaveCount(0);
  await expect(cards.filter({ hasText: 'Tighter on Main' }).getByTestId('row-timeline')).toHaveText('Main');
  const other = cards.filter({ hasText: 'New hook here' });
  await expect(other.getByTestId('row-timeline')).toHaveText('Hook B');
  // A row from another tab is for reading and going there: its actions are on its own timeline.
  await expect(other.getByTestId('comment-resolve')).toHaveCount(0);
  await shot(page, 'r3-panel-scope-all');

  // Click it: Hook B is shown, the playhead is on the comment, and its actions are there now.
  await other.click();
  await expect(tab(page, 'Hook B')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => frame(page)).toBe(150);
  await expect(other).toHaveClass(/\bsel\b/);
  await expect(other.getByTestId('comment-resolve')).toHaveCount(1);

  // The choice is kept for the session: closed and opened again, still All timelines; Reset filters goes back.
  await page.getByTestId('panel-close').click();
  await openPanel(page, 'comments');
  await expect(cards).toHaveCount(2);
  await filter.click();
  await page.getByTestId('filter-reset').click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('New hook here');
  expect(errors).toEqual([]);
});
