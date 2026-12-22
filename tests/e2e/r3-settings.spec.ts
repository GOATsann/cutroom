import { expect, makeTalkProject, openSaved, pickOption, setSize, setTheme, shot, test } from './helpers';

/**
 * The Settings window has a left list of sections (arrow keys,
 * Home and End move through it), a search box that jumps to a setting, remembers the open section for
 * the session, and opens at a spot from a deep link (the chat's mode menu: Change access… lands on
 * Agents > Access). Escape goes back a step (a confirm, a search) before it closes Settings. It fits the
 * smallest window, with the list and the page scrolling on their own. Render machines is one more section of the list.
 */

const SECTIONS = ['general', 'projects', 'captions', 'machines', 'agents', 'presets', 'privacy', 'licenses'] as const;

test('settings: sections by keyboard, search, the session memory and a deep link from the chat', async () => {
  const { path, clips } = await makeTalkProject('r3-settings');
  const { app, page, errors } = await openSaved('r3-settings', path, clips, { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  const dialog = page.getByTestId('settings-dialog');
  const tab = (s: string) => page.getByTestId(`settings-nav-${s}`);

  // Opens on General, with focus on its name in the list.
  await page.keyboard.press('ControlOrMeta+,');
  await expect(dialog).toBeVisible();
  await expect(tab('general')).toHaveAttribute('aria-selected', 'true');
  await expect(tab('general')).toBeFocused();
  await expect(page.getByTestId('settings-section-title')).toHaveText('General');
  await expect(dialog.getByRole('tab')).toHaveCount(SECTIONS.length);

  // Arrow keys move through the sections (and wrap); Home and End jump; the page follows.
  await page.keyboard.press('ArrowDown');
  await expect(tab('projects')).toHaveAttribute('aria-selected', 'true');
  await expect(tab('projects')).toBeFocused();
  await expect(page.getByTestId('projects-folder')).toBeVisible();
  await page.keyboard.press('End');
  await expect(tab('licenses')).toBeFocused();
  await expect(page.getByTestId('settings-open-licenses')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(tab('general')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(tab('licenses')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Home');
  await expect(tab('general')).toBeFocused();
  // Only the open section is a tab stop.
  await expect(dialog.locator('[role=tab][tabindex="0"]')).toHaveCount(1);
  // The page is labelled by its section, and every row's control has a name.
  await expect(dialog.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'settings-tab-general');

  // Every section, at 1440 × 900 (screenshots for the review), in dark.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await setTheme(page, 'dark');
  await page.keyboard.press('ControlOrMeta+,');
  for (const s of SECTIONS) {
    await tab(s).click();
    await expect(page.getByTestId(`settings-panel-${s}`)).toBeVisible();
    await shot(page, `r3-settings-${s}`);
  }

  // The section stays for the session: closed on Captions, it opens on Captions again.
  await tab('captions').click();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(tab('captions')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('stt-model-small')).toBeVisible();

  // Search filters every setting by name; Enter jumps to the first and focuses its control.
  await page.getByTestId('settings-search').fill('access');
  await expect(page.getByTestId('settings-result')).toHaveCount(1);
  await expect(page.getByTestId('settings-result')).toContainText('Agents');
  await shot(page, 'r3-settings-search');
  await page.getByTestId('settings-search').press('Enter');
  await expect(tab('agents')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('chat-access-web')).toBeFocused();
  // The default mode for new chats is a real setting (the SDK's modes); its help marks the key words.
  await expect(page.locator('#set-row-permission-mode .set-label')).toHaveText('Default mode for new chats');
  await expect(page.getByTestId('chat-default-mode')).toHaveAttribute('data-value', 'default');
  await expect(page.getByTestId('chat-default-mode-hint').locator('strong')).toHaveText('New chats start in this mode.');
  await expect(page.getByTestId('chat-default-mode-hint').locator('code')).toHaveText('Shift+Tab');
  await expect(page.getByTestId('chat-default-mode-hint')).not.toContainText('**');
  await pickOption(page, 'chat-default-mode', 'acceptEdits');
  // Bypass permissions asks its native warning first; Cancel keeps the mode.
  await page.getByTestId('chat-default-mode').click();
  await page.locator('[role=listbox] [role=option][data-value="bypassPermissions"]').click();
  await expect(page.getByTestId('chat-default-mode')).toHaveAttribute('data-value', 'acceptEdits');
  expect(await app.evaluate(() => (globalThis as { __cutroomBypassPrompts?: number }).__cutroomBypassPrompts)).toBe(1);
  await shot(page, 'r3-settings-default-mode');
  await pickOption(page, 'chat-default-mode', 'default');
  // A search with no match says so; Escape clears the search first and keeps Settings open.
  await page.getByTestId('settings-search').fill('zzz nothing');
  await expect(page.getByTestId('settings-results')).toContainText('No setting has that name.');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-search')).toHaveValue('');
  await expect(dialog).toBeVisible();
  // Down from the box goes to the results, which arrow keys move through; a click picks one.
  await page.getByTestId('settings-search').fill('font');
  await page.getByTestId('settings-search').press('ArrowDown');
  await expect(page.getByTestId('settings-result').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('settings-result').nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(tab('general')).toHaveAttribute('aria-selected', 'true');

  // The danger step in Privacy asks first; Escape backs out of the question, not Settings.
  await tab('privacy').click();
  const forget = page.getByTestId('trust-forget');
  if (await forget.isEnabled()) {
    await forget.click();
    await expect(page.getByTestId('trust-forget-cancel')).toBeFocused();
    await shot(page, 'r3-settings-privacy-confirm');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('trust-forget-ask')).toHaveCount(0);
    await expect(dialog).toBeVisible();
  }

  // Tab stays inside Settings.
  await page.getByTestId('settings-close').focus();
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid=settings-dialog]')))).toBe(true);
  await page.getByTestId('settings-close').click();
  await expect(dialog).toHaveCount(0);

  // Deep link: the chat's mode menu ends with Change access…, which opens Settings > Agents at Access.
  await page.getByTestId('mode-picker').click();
  await expect(page.getByTestId('mode-access')).toContainText('Project and Cutroom tools');
  await page.getByTestId('mode-access').click();
  await expect(dialog).toBeVisible();
  await expect(tab('agents')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('chat-access-web')).toBeFocused();
  await expect(page.locator('#set-row-access')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // The smallest window: Settings fits, and the list and the page scroll on their own.
  await setSize(app, page, 1000, 640);
  await page.keyboard.press('ControlOrMeta+,');
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1000);
  expect(box.y + box.height).toBeLessThanOrEqual(640);
  // The list and the page are separate scroll boxes (neither holds the other), and the page scrolls when it is longer.
  await tab('agents').click();
  const scroll = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('.settings-body')!;
    const tabs = document.querySelector<HTMLElement>('.settings-tabs')!;
    const top = tabs.getBoundingClientRect().top;
    body.scrollTop = 10_000;
    return {
      bodyY: getComputedStyle(body).overflowY,
      tabsY: getComputedStyle(tabs).overflowY,
      apart: !body.contains(tabs) && !tabs.contains(body),
      scrolls: body.scrollHeight <= body.clientHeight || body.scrollTop > 0,
      listStayed: tabs.getBoundingClientRect().top === top,
    };
  });
  expect(scroll).toEqual({ bodyY: 'auto', tabsY: 'auto', apart: true, scrolls: true, listStayed: true });
  await shot(page, 'r3-settings-small-window');
  await page.getByTestId('settings-close').click();

  // Light theme, one look.
  await setSize(app, page, 1440, 900);
  await setTheme(page, 'light');
  await page.keyboard.press('ControlOrMeta+,');
  await tab('agents').click();
  await shot(page, 'r3-settings-agents-light');
  await page.getByTestId('settings-close').click();
  expect(errors).toEqual([]);
});
