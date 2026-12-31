import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { clickRulerAt, dismissToasts, doc, expect, fixture, frame, launch, openProjectViaMenu, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * The chat's access (Settings > Agents), Claude Code's own permission
 * modes and its questions as approval cards, download_to_media, grouped tool cards, the scroll rule,
 * and markers. Every chat turn is the mock (CUTROOM_CHAT_MOCK=1): "[approve]", "[download]",
 * "[repeat]" and "beat drop marker" are its scripts (src/agent/chatMock.ts).
 */

const USER: Author = { kind: 'user', name: 'You' };
const CLAUDE: Author = { kind: 'agent', name: 'Claude' };

async function makeProject(dir: string): Promise<string> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(fixture, video);
  const ed = new Editor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0], author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 240 } });
  // Two comments from the person, one question from Claude (not a to-do), and an older project's comment shape.
  run({ type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 60, text: 'Say what happens here' } });
  run({ type: 'addComment', comment: { id: 'k2', clipId: 'c1', at: 150, text: 'Name the place' } });
  run({ type: 'addComment', comment: { id: 'q1', clipId: 'c1', at: 90, text: 'Keep the long take?' } }, CLAUDE);
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

async function start(name: string) {
  const projectDir = join(tmpDir, `${name}-project`);
  const projectPath = await makeProject(projectDir);
  const launched = await launch(name, 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  await stubDialogs(launched.app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(launched.page);
  return { ...launched, projectDir };
}

/**
 * Sends a message and waits until the chat took it (it shows as your message). The main process starts
 * the turn after the send returns, so "Idle" read right after Enter can be the state before the turn;
 * a message sent then is kept in the box ("Claude is working"), which this wait reports at once.
 */
async function send(page: import('@playwright/test').Page, text: string) {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-input').press('Enter');
  // (The last message of the chat shown, so a new chat clearing the list in between is fine.)
  await expect(page.getByTestId('chat-user').last().locator('.bubble')).toHaveText(text);
}

test('access in Settings, Claude Code’s permission modes, and its questions as approval cards', async () => {
  const { app, page, errors } = await start('r3-access');

  // The mode picker sits in the composer bar beside the agent picker; a new chat starts in Default.
  const picker = page.getByTestId('mode-picker');
  await expect(picker).toHaveText(/Default/);
  await expect(page.getByTestId('agent-picker')).toBeVisible();
  // Shift+Tab in the box cycles it as Claude Code does.
  await page.getByTestId('chat-input').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(picker).toHaveAttribute('data-mode', 'acceptEdits');
  await expect(picker).toHaveText(/Accept edits/);
  await page.keyboard.press('Shift+Tab');
  await expect(picker).toHaveAttribute('data-mode', 'plan');
  // Every SDK mode is in the menu, by Claude Code's names.
  await picker.click();
  for (const id of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) await expect(page.getByTestId(`mode-${id}`)).toBeVisible();
  // Every row shows its whole name, and nothing runs past the menu's edge.
  const clipped = await page.locator('.menu').evaluate((menu) => [
    ...(menu.scrollWidth > menu.clientWidth ? ['the menu'] : []),
    ...[...menu.querySelectorAll('.menu-label, .menu-hint, .menu-detail')].filter((el) => el.clientWidth === 0 || el.scrollWidth > el.clientWidth).map((el) => el.textContent),
  ]);
  expect(clipped).toEqual([]);
  await expect(page.getByTestId('mode-plan')).toHaveAttribute('aria-checked', 'true');
  await shot(page, 'r3-mode-menu');
  await page.getByTestId('mode-default').click();
  await expect(picker).toHaveAttribute('data-mode', 'default');

  // Project and Cutroom tools (the default): a command is out of scope, refused without a card.
  await send(page, '[approve] list the media folder');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Understood, I did not run it.');
  await expect(page.getByTestId('approval-card')).toHaveCount(0);
  await expect(page.getByTestId('turn-mode').last()).toHaveText('Default');

  // Settings > Agents > Access (the mode menu's Change access… goes there): All files and tools asks a native question first; Cancel keeps it off.
  await picker.click();
  await page.getByTestId('mode-access').click();
  await expect(page.getByTestId('settings-nav-agents')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('chat-access-web')).toBeFocused();
  await expect(page.getByTestId('chat-settings')).toBeVisible();
  await expect(page.getByTestId('chat-access-hint')).toContainText('Access is set here. Permissions work exactly as in Claude Code.');
  await page.getByTestId('chat-access-full').click();
  await expect(page.getByTestId('chat-access-web')).toHaveAttribute('aria-checked', 'true');
  expect(await app.evaluate(() => (globalThis as { __cutroomFullAccessPrompts?: number }).__cutroomFullAccessPrompts)).toBe(1);
  await app.evaluate(() => {
    (globalThis as { __cutroomFullAccessAnswer?: number }).__cutroomFullAccessAnswer = 0;
  });
  await page.getByTestId('chat-access-full').click();
  await expect(page.getByTestId('chat-access-full')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('chat-access-hint')).toContainText('MCP servers and CLAUDE.md');
  await shot(page, 'r3-01-settings-access');
  await page.getByTestId('settings-close').click();

  // All files and tools: Claude Code asks, the card shows its sentence and the whole command.
  await send(page, '[approve] list the media folder');
  const card = page.getByTestId('approval-card').last();
  await expect(card).toHaveAttribute('data-state', 'waiting');
  await expect(card.getByTestId('approval-title')).toHaveText('Claude wants to run ls media');
  await expect(card.getByTestId('approval-detail')).toContainText('ls media');
  await expect(card.getByTestId('approval-detail')).toContainText('(List the media folder)');
  await expect(card.getByTestId('approval-always')).toBeVisible();
  await shot(page, 'r3-02-approval-card');
  await card.getByTestId('approval-always').click();
  await expect(card.getByTestId('approval-state')).toHaveText('Always allowed');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('The media folder has clip.mp4.');
  const calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown>; permissions?: unknown[] }[] }).__cutroomChatMockCalls ?? []);
  const last = calls.at(-1)!;
  expect(last.options).toMatchObject({ tools: { type: 'preset', preset: 'claude_code' }, settingSources: ['user', 'project', 'local'], permissionMode: 'default' });
  expect(last.permissions).toEqual([expect.objectContaining({ behavior: 'allow', updatedPermissions: [expect.objectContaining({ type: 'addRules' })] })]);

  // Deny goes back as a refusal.
  await send(page, '[approve] list it again');
  await page.getByTestId('approval-card').last().getByTestId('approval-deny').click();
  await expect(page.getByTestId('approval-card').last().getByTestId('approval-state')).toHaveText('Denied');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Understood, I did not run it.');

  // Stop while a card waits: the card says Stopped.
  await send(page, '[approve] one more');
  await expect(page.getByTestId('approval-card').last()).toHaveAttribute('data-state', 'waiting');
  await page.getByTestId('chat-stop').click();
  await expect(page.getByTestId('approval-card').last()).toHaveAttribute('data-state', 'cancelled');

  // The mode goes with the next turn and is shown on it.
  await picker.click();
  await page.getByTestId('mode-acceptEdits').click();
  await send(page, 'Add a caption please');
  await expect(page.getByTestId('turn-mode').last()).toHaveText('Accept edits');
  const calls2 = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  expect(calls2.at(-1)!.options.permissionMode).toBe('acceptEdits');
  expect(errors).toEqual([]);
});

test('download_to_media asks first, saves into media with its credit', async () => {
  const { page, projectDir, errors } = await start('r3-download');
  await send(page, '[download] get the Arduino model');
  const card = page.getByTestId('approval-card').last();
  await expect(card.getByTestId('approval-title')).toHaveText(/^Download arduino-uno\.glb \(CC BY 4\.0, \d+ B\) into media\?$/);
  // Downloads never offer "Always allow".
  await expect(card.getByTestId('approval-always')).toHaveCount(0);
  await card.getByTestId('approval-allow').click();
  await expect(page.getByTestId('chat-agent').last()).toHaveText('The model is in media, with its credit.');
  expect(existsSync(join(projectDir, 'media', 'arduino-uno.glb'))).toBe(true);
  const credits = JSON.parse(readFileSync(join(projectDir, 'media', 'credits.json'), 'utf8'));
  expect(credits.files[0]).toMatchObject({ file: 'media/arduino-uno.glb', license: 'CC BY 4.0', credit: 'Jane Maker' });
  // Deny saves nothing.
  await send(page, '[download] again');
  await page.getByTestId('approval-card').last().getByTestId('approval-deny').click();
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Nothing was downloaded.');
  expect(existsSync(join(projectDir, 'media', 'arduino-uno 2.glb'))).toBe(false);
  expect(errors).toEqual([]);
});

test('the same tool four times is one card, closed, with a compact strip; the view sticks only at the bottom', async () => {
  const { page, errors } = await start('r3-group');
  const list = page.getByTestId('chat-messages');
  // Enough messages to scroll.
  for (let i = 0; i < 5; i += 1) {
    await send(page, `Add a caption please ${i}`);
    await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  }
  await send(page, '[repeat] check four moments');
  // Scrolled up while the previews arrive (scrolled as soon as the message is in, before its four
  // renders: scrolling only after the fourth card raced the turn's last reply): the view never jumps;
  // "New messages" shows.
  await list.evaluate((el) => (el.scrollTop = 0));
  const group = page.getByTestId('tool-group').last();
  // (Each preview renders through the export path, one at a time: the fourth call can take a while on a slow computer.)
  await expect(group).toHaveAttribute('data-count', '4', { timeout: 120_000 });
  await expect(page.getByTestId('chat-status')).toHaveText('Idle', { timeout: 120_000 });
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(page.getByTestId('chat-new-messages')).toBeVisible();
  await page.getByTestId('chat-new-messages').click();
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(25);
  await expect(page.getByTestId('chat-new-messages')).toHaveCount(0);
  // The group: "Previewed its work ×4", closed, with small thumbnails in boxes of the project's shape.
  await expect(group.getByTestId('tool-group-label')).toHaveText('Previewed its work ×4');
  // The whole label shows, with its count.
  expect(await group.getByTestId('tool-group-label').evaluate((el) => [el.scrollWidth <= el.clientWidth, el.parentElement!.clientWidth - el.clientWidth < 80])).toEqual([true, true]);
  await expect(group).toHaveAttribute('data-open', 'false');
  const thumbs = group.getByTestId('tool-group-thumbs').locator('.thumb-box');
  await expect(thumbs).toHaveCount(4);
  const box = (await thumbs.first().boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(37);
  expect(Math.abs(box.width / box.height - 16 / 9)).toBeLessThan(0.05);
  await shot(page, 'r3-03-grouped-cards');
  await group.getByTestId('tool-group-toggle').click();
  await expect(group).toHaveAttribute('data-open', 'true');
  await expect(group.getByTestId('tool-card')).toHaveCount(4);
  // End jumps to the bottom (focus in the list, not in the box).
  await list.evaluate((el) => (el.scrollTop = 0));
  await list.focus();
  await page.keyboard.press('End');
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(25);
  expect(errors).toEqual([]);
});

test('markers: M adds a flag on the ruler; comment and marker turn into each other; only the person’s comments count', async () => {
  const { page, errors } = await start('r3-markers');
  // Two comments from the person; Claude's own question does not count.
  await expect(page.getByTestId('chat-do-comments')).toHaveText('Do open comments (2)');
  await clickRulerAt(page, 45);
  await page.keyboard.press('m');
  const flag = page.getByTestId('marker-flag');
  await expect(flag).toHaveCount(1);
  await expect(flag).toHaveText('Marker 1');
  let d = await doc(page);
  expect(d.comments.find((c) => c.kind === 'marker')).toMatchObject({ text: 'Marker 1', clipId: 'c1' });
  // Markers do not count as open comments.
  await expect(page.getByTestId('chat-do-comments')).toHaveText('Do open comments (2)');
  // The chip over the message field says the same number.
  await expect(page.locator('.ctx-chip', { hasText: 'open comment' })).toHaveText('2 open comments');
  // The comment box makes a marker too: the switch, then Enter.
  await clickRulerAt(page, 60);
  await page.keyboard.press('c');
  await page.getByTestId('composer-input').fill('The song starts here');
  await page.getByTestId('note-kind-marker').click();
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await expect(page.getByTestId('composer-submit')).toHaveText('Add marker');
  await shot(page, 'r3-composer-marker');
  // Closed and opened again: the text and the choice are still there.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('comment-composer')).toHaveCount(0);
  await page.keyboard.press('c');
  await expect(page.getByTestId('note-kind-marker')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('composer-input')).toHaveValue('The song starts here');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('comment-composer')).toHaveCount(0);
  await expect(flag).toHaveCount(2);
  d = await doc(page);
  expect(d.comments.find((c) => c.text === 'The song starts here')).toMatchObject({ kind: 'marker' });
  await expect(page.getByTestId('chat-do-comments')).toHaveText('Do open comments (2)');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(flag).toHaveCount(1);
  // Comments panel: the Markers filter lists it; a color, then "Make a comment" and back.
  await page.keyboard.press('ControlOrMeta+Shift+c');
  // The filters are in the panel's Filter menu.
  await page.getByTestId('panel-filter').click();
  await page.getByTestId('comments-filter-markers').click();
  await expect(page.getByTestId('marker-card')).toHaveCount(1);
  await page.getByTestId('marker-more').click();
  await page.getByTestId('marker-color-purple').click();
  await expect(flag).toHaveAttribute('data-marker-color', 'purple');
  await shot(page, 'r3-04-markers');
  await page.getByTestId('marker-make-comment').click();
  await expect(flag).toHaveCount(0);
  // The filters are in the panel's Filter menu.
  await page.getByTestId('panel-filter').click();
  await page.getByTestId('comments-filter-open').click();
  await expect(page.getByTestId('comment-card').filter({ hasText: 'Marker 1' })).toHaveCount(1);
  await expect(page.getByTestId('chat-do-comments')).toHaveText('Do open comments (3)');
  await page.getByTestId('comment-card').filter({ hasText: 'Marker 1' }).getByTestId('comment-more').click();
  await page.getByTestId('comment-make-marker').click();
  await expect(flag).toHaveCount(1);
  d = await doc(page);
  expect(d.comments.find((c) => c.text === 'Marker 1')).toMatchObject({ kind: 'marker', color: 'purple' });
  // A click on the flag goes there.
  await clickRulerAt(page, 200);
  await flag.click();
  await expect.poll(() => frame(page)).toBe(45);
  // Claude marks a beat drop with a marker (a tag), not a comment.
  await send(page, 'Add a beat drop marker here');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Added a purple "Beat drop" marker at the playhead.');
  await expect(page.getByTestId('marker-flag')).toHaveCount(2);
  await expect(page.getByTestId('chat-do-comments')).toHaveText('Do open comments (2)');
  expect(errors).toEqual([]);
});

test('workspace trust, the Bypass warning, the waiting card, Claude’s comments in their own group', async () => {
  const { app, page, projectDir, errors } = await start('r3-review');
  // Claude's own question is listed apart from your comments (the badge counts yours).
  await page.keyboard.press('ControlOrMeta+Shift+c');
  await expect(page.getByTestId('comment-group-agents')).toHaveText('From Claude and other agents (1)');
  await expect(page.getByTestId('comment-card')).toHaveCount(3);

  // Bypass permissions: a native warning once; Cancel keeps the mode.
  const picker = page.getByTestId('mode-picker');
  await picker.click();
  await page.getByTestId('mode-bypassPermissions').click();
  await expect(picker).toHaveAttribute('data-mode', 'default');
  expect(await app.evaluate(() => (globalThis as { __cutroomBypassPrompts?: number }).__cutroomBypassPrompts)).toBe(1);
  await app.evaluate(() => {
    (globalThis as { __cutroomBypassAnswer?: number }).__cutroomBypassAnswer = 0;
  });
  await picker.click();
  await page.getByTestId('mode-bypassPermissions').click();
  await expect(picker).toHaveAttribute('data-mode', 'bypassPermissions');
  // A mode switch is announced to screen readers.
  await expect(page.getByTestId('chat-announce')).toHaveText('Permission mode: Bypass permissions');
  await picker.click();
  await page.getByTestId('mode-default').click();

  // A project folder with its own Claude Code settings: All files and tools asks to trust it first.
  mkdirSync(join(projectDir, '.claude'), { recursive: true });
  await app.evaluate(() => {
    (globalThis as { __cutroomFullAccessAnswer?: number }).__cutroomFullAccessAnswer = 0;
  });
  await page.keyboard.press('ControlOrMeta+,');
  await page.getByTestId('settings-nav-agents').click();
  await page.getByTestId('chat-access-full').click();
  await page.getByTestId('settings-close').click();
  await send(page, 'hi');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  expect(await app.evaluate(() => (globalThis as { __cutroomProjectTrustPrompts?: number }).__cutroomProjectTrustPrompts)).toBe(1);
  let calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  expect(calls.at(-1)!.options.settingSources).toEqual(['user']);
  // Asked once per chat: a new chat asks again.
  await send(page, 'still here');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  expect(await app.evaluate(() => (globalThis as { __cutroomProjectTrustPrompts?: number }).__cutroomProjectTrustPrompts)).toBe(1);
  await app.evaluate(() => {
    (globalThis as { __cutroomProjectTrustAnswer?: number }).__cutroomProjectTrustAnswer = 0;
  });
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-new').click();
  await send(page, 'hi again');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  expect(calls.at(-1)!.options.settingSources).toEqual(['user', 'project', 'local']);
  // Trusted now (kept in the trust store): a new chat is not asked again.
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-new').click();
  await send(page, 'and again');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  expect(await app.evaluate(() => (globalThis as { __cutroomProjectTrustPrompts?: number }).__cutroomProjectTrustPrompts)).toBe(2);

  // A card waits while you are scrolled up: "Claude is waiting for you" takes you to it, and it is announced.
  const done = page.getByTestId('chat-agent').filter({ hasText: 'Done: the caption is on the timeline.' });
  const doneBefore = await done.count();
  for (let i = 0; i < 4; i += 1) {
    await send(page, `Add a caption please ${i}`);
    // The turn's own reply, then Idle: never the Idle from before the turn started.
    await expect(done).toHaveCount(doneBefore + i + 1);
    await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  }
  await send(page, '[approve] list it');
  await expect(page.getByTestId('approval-card').last()).toHaveAttribute('data-state', 'waiting');
  await expect(page.getByTestId('chat-announce')).toContainText('Claude is waiting for you');
  await page.getByTestId('chat-messages').evaluate((el) => (el.scrollTop = 0));
  await expect(page.getByTestId('chat-jump-waiting')).toBeVisible();
  await page.getByTestId('chat-jump-waiting').click();
  await expect(page.getByTestId('approval-card').last()).toBeInViewport();
  await page.getByTestId('approval-card').last().getByTestId('approval-deny').click();
  expect(errors).toEqual([]);
});
