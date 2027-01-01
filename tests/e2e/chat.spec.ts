import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { clickRulerAt, dismissToasts, doc, expect, fixture, launch, openProjectViaMenu, openSettingsAt, pickOption, setTheme, shot, stubDialogs, test, tmpDir } from './helpers';

const USER: Author = { kind: 'user', name: 'You' };

async function makeProject(dir: string): Promise<string> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(fixture, video);
  const ed = new Editor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 240 } });
  run({ type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 60, text: 'Say what happens here' } });
  run({ type: 'addComment', comment: { id: 'k2', clipId: 'c1', at: 150, text: 'Name the place' } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

test('chat panel: a Claude session (mocked SDK) edits live, with cards, undo, stop and login help', async () => {
  const projectPath = await makeProject(join(tmpDir, 'chat-project'));
  const { app, page, errors } = await launch('chat', 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(page);

  // The chat column is open from the start and teaches its first step.
  const panel = page.getByTestId('chat-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Ask Claude to edit this project');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  await expect(page.getByTestId('chat-do-comments')).toHaveText('Do open comments (2)');
  await shot(page, 'm2-04-chat-empty-dark');

  // A message: the context (playhead, comments) goes with it, Claude's tool calls show as cards.
  await clickRulerAt(page, 30);
  await page.getByTestId('chat-input').fill('Add a caption here please');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-user')).toContainText('Add a caption here please');
  await expect(page.getByTestId('chat-user')).toContainText('2 open comments');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');
  const cards = page.getByTestId('tool-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0).getByTestId('tool-label')).toHaveText('Read the project');
  await expect(cards.nth(1).getByTestId('tool-label')).toHaveText('Edited the timeline · 1 change');
  await expect(cards.nth(1).getByTestId('tool-changes')).toContainText('Added caption "Hello from Claude"');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  // Live on the timeline, under Claude's name.
  const caption = page.locator('[data-testid=clip][data-agent=true]');
  await expect(caption).toHaveCount(1);
  const d = await doc(page);
  const cap = d.clips.find((c) => c.text === 'Hello from Claude')!;
  expect(cap.start).toBe(30);
  expect(cap.editedBy).toMatchObject({ kind: 'agent' });
  await shot(page, 'm2-05-chat-edit-dark');
  await setTheme(page, 'light');
  await shot(page, 'm2-06-chat-edit-light');
  await setTheme(page, 'dark');

  // The session got only Cutroom's tools (no shell or files) and the default model; nothing is auto-approved.
  const calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { prompt: string; options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  expect(calls).toHaveLength(1);
  // The default access is Project and Cutroom tools (Cutroom's tools, web search and pages, downloads).
  expect(calls[0].options).toMatchObject({ tools: ['WebSearch', 'WebFetch'], permissionMode: 'default', settingSources: [], hasPermissionCallback: true });
  // The default model is Claude Code's recommended one (no fixed id is passed).
  expect(calls[0].options).not.toHaveProperty('model');
  expect(calls[0].prompt).toContain('"timecode": "00:00:01:00"');
  expect(calls[0].prompt).toContain('Say what happens here');
  expect(calls[0].prompt).toContain('the project file (I may not have written it');

  // A check: render_preview's frames show as thumbnails on the card.
  await page.getByTestId('chat-input').fill('[check] look at the first second');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('The first second looks right.');
  await expect(page.getByTestId('tool-thumbs').locator('img')).toHaveCount(2);
  await expect.poll(() => page.getByTestId('tool-thumbs').locator('img').first().evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await shot(page, 'm2-05b-chat-check-thumbs-dark');

  // A look at the footage: look_at_footage's contact sheet shows as one picture on its card, in the sheet's own shape.
  await page.getByTestId('chat-input').fill('[look] which part is best');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('I looked at the footage.');
  await expect(cards).toHaveCount(4);
  await expect(cards.nth(3).getByTestId('tool-label')).toHaveText('Looked at the footage');
  const sheet = cards.nth(3).getByTestId('tool-thumbs').locator('img');
  await expect(sheet).toHaveCount(1);
  await expect.poll(() => sheet.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(500);
  const fit = await sheet.evaluate((img) => {
    const el = img as HTMLImageElement;
    const box = el.parentElement!.getBoundingClientRect();
    return { picture: el.naturalWidth / el.naturalHeight, box: box.width / box.height };
  });
  expect(Math.abs(fit.picture - fit.box)).toBeLessThan(0.05);
  await shot(page, 'm2-05c-chat-look-sheet-dark');

  // Show on timeline selects what the script changed; Undo all takes the script back.
  await cards.nth(1).getByTestId('tool-show').click();
  await expect(page.locator(`[data-testid=clip][data-clip-id="${cap.id}"]`)).toHaveAttribute('aria-selected', 'true');
  await cards.nth(1).getByTestId('tool-undo').click();
  await expect(caption).toHaveCount(0);
  await expect(cards.nth(1)).toContainText('Undone');

  // Do open comments: these came with the project file, so Claude first lists what it would do,
  // and nothing changes until you confirm in the panel.
  const versionBefore = (await doc(page)).archivedComments.length;
  await page.getByTestId('chat-do-comments').click();
  await expect(page.getByTestId('chat-agent').last()).toContainText('Here is what I would do');
  await expect(page.getByTestId('chat-agent').last()).toContainText('"Say what happens here"');
  await expect(page.getByTestId('chat-confirm-comments')).toBeVisible();
  expect((await doc(page)).archivedComments.length).toBe(versionBefore);
  await shot(page, 'm2-07a-chat-comments-confirm-dark');
  await page.getByTestId('chat-confirm-go').click();
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: each comment is resolved with a note.');
  await expect(page.getByTestId('chat-do-comments')).toHaveCount(0);
  // Each turn keeps its own cards: the earlier edit still says Undone, the new one lists 4 changes.
  await expect(cards).toHaveCount(7);
  await expect(cards.nth(1)).toContainText('Undone');
  await expect(cards.nth(6).getByTestId('tool-label')).toHaveText('Edited the timeline · 4 changes');
  await expect(cards.nth(6).getByTestId('tool-undo')).toBeVisible();
  await shot(page, 'm2-07b-chat-comments-dark');
  expect((await doc(page)).archivedComments.filter((a) => a.reason === 'resolved')).toHaveLength(2);
  // The second turn continued the same session.
  const calls2 = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  expect(calls2[1].options.resume).toMatch(/^mock-session-/);
  expect(calls2[3].options.resume).toBe(calls2[1].options.resume);

  // Stop cancels a run.
  await page.getByTestId('chat-input').fill('[slow] think hard');
  await page.getByTestId('chat-send').click();
  await expect(page.getByTestId('chat-status')).toHaveText('Working');
  await expect(page.getByTestId('chat-stop')).toBeVisible();
  // Busy shows right under the newest message, in view.
  await expect(page.getByTestId('chat-busy')).toBeInViewport();
  await shot(page, 'chat-busy');
  // Enter while Claude works queues the message: it leaves the box and waits under the chat.
  const queued = page.getByTestId('chat-queued');
  await expect(page.getByTestId('chat-send')).toHaveCount(0);
  await page.getByTestId('chat-input').fill('one more thing');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-input')).toHaveValue('');
  await page.getByTestId('chat-input').fill('not this one');
  await page.getByTestId('chat-send').click();
  await page.getByTestId('chat-input').fill('and the title');
  await page.getByTestId('chat-input').press('Enter');
  await expect(queued).toHaveCount(3);
  await expect(queued.first()).toContainText('one more thing');
  await expect(queued.first()).toContainText('Queued');
  // One can be taken out again.
  await queued.nth(1).getByTestId('chat-queued-remove').click();
  await expect(queued).toHaveCount(2);
  await page.getByTestId('chat-input').fill('still typing');
  await shot(page, 'm2-07-chat-working-dark');
  // Stop: nothing goes by itself; the messages come back to the box, before what is typed.
  await page.getByTestId('chat-stop').click();
  await expect(page.getByTestId('chat-busy')).toHaveCount(0);
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  await expect(page.getByTestId('chat-send')).toBeVisible();
  await expect(page.getByTestId('chat-error')).toHaveCount(0);
  await expect(queued).toHaveCount(0);
  await expect(page.getByTestId('chat-input')).toHaveValue('one more thing\n\nand the title\n\nstill typing');

  // Claude gets done by itself: the queued messages go one after the other, also with the panel closed.
  const agent = page.getByTestId('chat-agent');
  const answers = await agent.count();
  await page.getByTestId('chat-input').fill('[wait] first');
  await page.getByTestId('chat-input').press('Enter');
  await page.getByTestId('chat-input').fill('[wait] second');
  await page.getByTestId('chat-input').press('Enter');
  // The last one has a photo, and comes into view when it is queued.
  await stubDialogs(app, { open: [join(fixture, '..', 'face-portrait-500.jpg')] });
  await page.getByTestId('chat-attach').click();
  await expect(page.locator('[data-testid=attach-chip][data-state=ready]')).toHaveCount(1);
  await expect(page.getByTestId('chat-input')).toHaveAttribute('placeholder', 'Say what to do with the file…');
  await page.getByTestId('chat-input').fill('[wait] third');
  await page.getByTestId('chat-input').press('Enter');
  await expect(queued.filter({ hasText: '[wait] third' })).toBeInViewport({ ratio: 0.9 });
  await page.getByTestId('chat-input').fill('kept');
  await page.keyboard.press('ControlOrMeta+j');
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+j');
  // (What was typed is still in the box.)
  await expect(page.getByTestId('chat-input')).toHaveValue('kept');
  await page.getByTestId('chat-input').fill('');
  await expect(page.getByTestId('chat-user').filter({ hasText: '[wait] second' })).toHaveCount(1);
  await expect(agent).toHaveCount(answers + 3, { timeout: 15_000 });
  await expect(queued).toHaveCount(0);
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  expect((await page.getByTestId('chat-user').allTextContents()).slice(-3).map((t) => /\[wait\] (first|second|third)/.exec(t)?.[0])).toEqual(['[wait] first', '[wait] second', '[wait] third']);
  const sentCalls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { blocks?: string[] }[] }).__cutroomChatMockCalls ?? []);
  expect(sentCalls.at(-1)!.blocks).toContain('image');

  // No working setup: the panel offers an API key, with a button to Settings (no sign-in walkthrough).
  await page.getByTestId('chat-input').fill('[login] hello');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-error')).toContainText('Add an Anthropic API key in Settings > Agents');
  await expect(page.getByTestId('chat-error-key')).toHaveText('Add an API key');
  await shot(page, 'm2-08-chat-login-help-dark');

  // The session can be reopened in Claude Code: the menu copies `cd <folder> && claude --resume <id>`.
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-copy-resume').click();
  const copied = await app.evaluate(() => (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard);
  // The chat runs in an empty folder of its own in the app data (never the project folder).
  expect(copied).toMatch(/^cd .*user-data-chat\/chat\/[0-9a-f]{16} && claude --resume mock-session-/);

  // Cmd+J focuses the composer; again (while it is focused) closes the column; the conversation is kept.
  await page.locator('body').click({ position: { x: 5, y: 300 } });
  await page.keyboard.press('ControlOrMeta+j');
  await expect(page.getByTestId('chat-input')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+j');
  await expect(panel).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+j');
  await expect(page.getByTestId('chat-user')).toHaveCount(10);
  expect(errors).toEqual([]);
});

test('by default (Project and Cutroom tools) a model asking for Bash is refused; Settings has the access choice and the skills', async () => {
  const { app, page } = await launch('chat-settings', 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  await openSettingsAt(page, 'agents');
  await expect(page.getByTestId('chat-model')).toHaveAttribute('data-value', 'default');
  await pickOption(page, 'chat-model', 'claude-sonnet-5-5');
  await expect(page.getByTestId('chat-extra-tools')).toHaveCount(0);
  // The access lives here (r3-chat.spec.ts covers turning on All files and tools).
  await expect(page.getByTestId('chat-access-web')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('chat-settings')).toContainText('Permissions work exactly as in Claude Code.');
  await page.getByTestId('chat-settings').scrollIntoViewIfNeeded();
  await shot(page, 'm2-09-settings-chat');
  expect((await page.evaluate(() => window.cutroom.getSettings())).chat).toEqual({ model: 'claude-sonnet-5-5', access: 'web', defaultMode: 'default' });
  // The old tool switch is gone; the approval answer is the one bridge call for cards.
  expect(await page.evaluate(() => ['chatExtraTools', 'chatSetExtraTools'].filter((k) => k in window.cutroom))).toEqual([]);
  await page.getByTestId('settings-close').click();
  await expect(page.getByTestId('chat-panel')).toBeVisible();
  await page.getByTestId('chat-input').fill('[bash] list my home folder');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Understood, I did not run it.');
  const calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { options: Record<string, unknown>; permissions?: { behavior: string }[] }[] }).__cutroomChatMockCalls ?? []);
  expect(calls.at(-1)!.permissions).toEqual([expect.objectContaining({ behavior: 'deny' })]);
  expect(calls.at(-1)!.options.tools).toEqual(['WebSearch', 'WebFetch']);
  expect(calls.at(-1)!.options.model).toBe('claude-sonnet-5-5');
  await expect(page.getByTestId('approval-card')).toHaveCount(0);

  // Skills: Claude opens one before a job, and a quiet card names it.
  await page.getByTestId('chat-input').fill('[skill] tidy the intro');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('I read the editing skill.');
  const used = page.locator('[data-testid="tool-card"][data-tool="open_skill"]').last();
  await expect(used).toHaveAttribute('data-state', 'done');
  await expect(used.getByTestId('tool-label')).toHaveText('Used skill: Cutroom editing');
  await shot(page, 'skills-01-chat-card');
  // Settings > Agents > Skills: each skill's name, one short line and a switch; nothing scrolls sideways.
  await openSettingsAt(page, 'agents');
  const skills = page.getByTestId('skills-section');
  await skills.scrollIntoViewIfNeeded();
  await expect(skills.getByTestId('skill-row')).toHaveCount((await page.evaluate(() => window.cutroom.skillsList())).length);
  const row = skills.locator('[data-testid="skill-row"][data-skill="cutroom-editing"]');
  await expect(row.locator('b')).toHaveText('Cutroom editing');
  await expect(row.locator('.fg3')).toHaveText('How to edit footage well in Cutroom and check your own work.');
  await expect(row.getByTestId('skill-on')).toBeChecked();
  await expect(skills.locator('[data-skill="animations"]').getByTestId('skill-on')).toBeChecked();
  await shot(page, 'skills-02-settings');
  expect(await skills.evaluate((el) => [el.closest('.settings-body')!, ...el.querySelectorAll('.skill-list, .skill-row, .skill-main')].filter((e) => e.scrollWidth > e.clientWidth).map((e) => `${e.className} ${e.scrollWidth} > ${e.clientWidth}`))).toEqual([]);
  // Off: saved, and Claude's next turn can neither see nor open it.
  await row.getByTestId('skill-on').uncheck();
  await expect.poll(async () => (await page.evaluate(() => window.cutroom.getSettings())).skills).toEqual({ off: ['cutroom-editing'] });
  await page.getByTestId('settings-close').click();
  await page.getByTestId('chat-input').fill('[skill] and the outro');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('That skill is turned off.');
  const refused = page.locator('[data-testid="tool-card"][data-tool="open_skill"]').last();
  await expect(refused).toHaveAttribute('data-state', 'error');
  await expect(refused.getByTestId('tool-label')).toHaveText('Found no skill of that name');
  // On again: back in the list for the next turn.
  await openSettingsAt(page, 'agents');
  await page.locator('[data-testid="skill-row"][data-skill="cutroom-editing"]').getByTestId('skill-on').check();
  await expect.poll(async () => (await page.evaluate(() => window.cutroom.getSettings())).skills).toEqual({ off: [] });
  await page.getByTestId('settings-close').click();
  await page.getByTestId('chat-input').fill('[skill] once more');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('I read the editing skill.');

  // A report about Cutroom: a card with its text. The person changes it, copies it, drops it, brings it back and opens it on GitHub.
  await page.getByTestId('chat-input').fill('[feedback] setting 14 titles by hand takes forever');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('The report is in the card.');
  const report = page.getByTestId('feedback-card').last();
  await expect(report).toHaveAttribute('data-state', 'draft');
  await expect(report.getByTestId('feedback-text')).toContainText('I made 14 titles. Each one needed the same font, size and shadow');
  await expect(report.getByTestId('feedback-about')).toHaveText(/^Cutroom \S+, \S+, written with Claude in Cutroom\. This will be public on GitHub\.$/);
  await shot(page, 'feedback-01-card');
  await report.getByTestId('feedback-edit').click();
  await expect(report.getByTestId('feedback-title-input')).toBeFocused();
  await shot(page, 'feedback-02-edit');
  // Escape leaves the text as it was.
  await report.getByTestId('feedback-title-input').fill('Something else');
  await page.keyboard.press('Escape');
  await expect(report.getByTestId('feedback-text')).toContainText('Copy the look of one title to the others');
  await report.getByTestId('feedback-edit').click();
  await report.getByTestId('feedback-cancel').click();
  await report.getByTestId('feedback-edit').click();
  await report.getByTestId('feedback-title-input').fill('Copy the look of a title');
  await report.getByTestId('feedback-happened-input').fill('I set 14 titles by hand, from ' + ['', 'Users', ''].join('/') + 'someone/Movies/a.mov.');
  await report.getByTestId('feedback-done').click();
  await expect(report.getByTestId('feedback-text')).toContainText('I set 14 titles by hand, from (a file on my computer)');
  // Closing the chat keeps what was written.
  await page.getByTestId('chat-close').click();
  await expect(page.getByTestId('chat-panel')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+j');
  await expect(report.getByTestId('feedback-text')).toContainText('Copy the look of a title');
  await report.getByTestId('feedback-copy').click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard)).toMatch(/^Copy the look of a title\n\nI set 14 titles by hand/);
  await report.getByTestId('feedback-drop').click();
  await expect(report).toHaveAttribute('data-state', 'dropped');
  await report.getByTestId('feedback-back').click();
  const links = () => app.evaluate(() => (globalThis as { __cutroomOpenedLinks?: string[] }).__cutroomOpenedLinks ?? []);
  const before = (await links()).length;
  await report.getByTestId('feedback-open').click();
  await expect(report.getByTestId('feedback-opened')).toHaveText('Opened on GitHub. Submit it there to post it.');
  expect((await links()).length).toBe(before + 1);
  const link = new URL((await links()).at(-1)!);
  expect(link.origin + link.pathname).toBe('https://github.com/GOATsann/cutroom/issues/new');
  expect(link.searchParams.get('title')).toBe('Copy the look of a title');
  expect(link.searchParams.get('happened')).toBe('I set 14 titles by hand, from (a file on my computer).');
  await shot(page, 'feedback-03-opened');
  expect(await report.evaluate((el) => [el, ...el.querySelectorAll('*')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map((e) => e.className))).toEqual([]);
});

test('chat text can be highlighted and copied, also with a clip selected', async () => {
  const projectPath = await makeProject(join(tmpDir, 'chat-copy-project'));
  const { app, page } = await launch('chat-copy', 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  // The project is open first: a message sent before that belongs to the closing one, and is stopped.
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(page);
  await page.getByTestId('chat-input').fill('Add a caption here please');
  await page.getByTestId('chat-input').press('Enter');
  const answer = page.getByTestId('chat-agent').last();
  await expect(answer).toHaveText('Done: the caption is on the timeline.');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  const clipboard = () => app.evaluate(({ clipboard: c }) => c.readText());
  const highlighted = () => page.evaluate(() => window.getSelection()!.toString().trim());
  const copy = `${process.platform === 'darwin' ? 'Meta' : 'Control'}+c`;

  // A clip is selected first: Copy still takes the words that are highlighted.
  await app.evaluate(({ clipboard: c }) => c.writeText('before'));
  const clip = page.locator('[data-testid=clip][data-kind=video]').first();
  await ((await clip.count()) ? clip : page.getByTestId('clip').first()).click();
  await answer.click({ clickCount: 3 });
  expect(await highlighted()).toBe('Done: the caption is on the timeline.');
  await page.keyboard.press(copy);
  await expect.poll(clipboard).toContain('Done: the caption is on the timeline.');
  await expect(page.getByTestId('toast').filter({ hasText: 'Copied' })).toHaveCount(0);
  // Your own message too.
  await page.getByTestId('chat-user').locator('.bubble').click({ clickCount: 3 });
  expect(await highlighted()).toBe('Add a caption here please');

  // Picking a clip lets the words go, so Copy means the clip again.
  await page.getByTestId('clip').first().click();
  expect(await highlighted()).toBe('');
  await page.keyboard.press(copy);
  await expect(page.getByTestId('toast').filter({ hasText: 'Copied 1 clip.' })).toHaveCount(1);

  // Helpers go on after Claude ends its message: the chip counts them, and a message waits for them.
  await page.getByTestId('chat-input').fill('[helpers] make another version');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-status')).toHaveText('2 helpers work');
  await page.getByTestId('chat-input').fill('And then a caption here');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-queued')).toContainText('Queued until the helpers are done');
  await shot(page, 'chat-helpers-dark');
  await expect(page.getByTestId('chat-agent').filter({ hasText: 'Both helpers are done.' })).toHaveCount(1);
  await expect(page.getByTestId('chat-queued')).toHaveCount(0);
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  // The helper edited its own timeline: what you see stayed, and "Show on timeline" goes there.
  const shown = page.getByTestId('timeline-tab').and(page.locator('[aria-selected="true"]'));
  await expect(shown).not.toContainText('Helper');
  await page.getByTestId('tool-card').filter({ hasText: 'Helper caption' }).getByTestId('tool-show').click();
  await expect(shown).toContainText('Helper');
  await expect(page.locator('[data-testid=clip][aria-selected="true"]')).toHaveCount(1);
});
