import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { dismissToasts, doc, expect, fixture, launch, openProjectViaMenu, stubDialogs, test, tmpDir } from './helpers';

/**
 * Chat per project: opening a project reopens the chat last used with it,
 * a project without one gets a new chat, and a chat picked from the list in another project becomes
 * that project's last chat (one chat per kind of video). Every turn is the mock (CUTROOM_CHAT_MOCK=1).
 */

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
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

async function open(app: ElectronApplication, page: Page, path: string, folder: string) {
  await stubDialogs(app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath ?? '')).toContain(folder);
  await expect(page.getByTestId('clip')).not.toHaveCount(0);
  await dismissToasts(page);
}

async function send(page: Page, text: string) {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
}

test('the chat follows the project: each project reopens its last chat; a chat picked in another project becomes its last', async () => {
  const a = await makeProject(join(tmpDir, 'r3-cpp-alpha'));
  const b = await makeProject(join(tmpDir, 'r3-cpp-beta'));
  const { app, page, errors } = await launch('r3-chat-projects', 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  // Your messages as you typed them (each row also has its context chips).
  const users = page.getByTestId('chat-user').locator('.bubble');
  const line = page.getByTestId('chat-continued');

  // A: a new chat (no line), and a first message.
  await open(app, page, a, 'r3-cpp-alpha');
  await expect(line).toHaveCount(0);
  await send(page, 'Add a caption in alpha');
  await expect(users).toHaveText(['Add a caption in alpha']);

  // B has no chat of its own yet: a new chat.
  await open(app, page, b, 'r3-cpp-beta');
  await expect(users).toHaveCount(0);
  await expect(line).toHaveCount(0);
  await send(page, 'Add a caption in beta');

  // Back to A: A's chat is back, with a quiet line that says so.
  await open(app, page, a, 'r3-cpp-alpha');
  await expect(users).toHaveText(['Add a caption in alpha']);
  await expect(line).toBeVisible();
  await expect(line).toContainText('Continuing your last chat for this project');
  await expect(line.getByTestId('chat-continued-new')).toHaveText('New chat');

  // In B (its own chat comes back), pick A's chat from the list: the chat goes on in B.
  await open(app, page, b, 'r3-cpp-beta');
  await expect(users).toHaveText(['Add a caption in beta']);
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-resume').filter({ hasText: 'Add a caption in alpha' }).click();
  await expect(users).toHaveText(['Add a caption in alpha']);
  // Picked by you: no line.
  await expect(line).toHaveCount(0);

  // Reopen A, then B: that chat is B's last chat now.
  await open(app, page, a, 'r3-cpp-alpha');
  await expect(users).toHaveText(['Add a caption in alpha']);
  await open(app, page, b, 'r3-cpp-beta');
  await expect(users).toHaveText(['Add a caption in alpha']);
  await expect(line).toBeVisible();

  // It goes on in B: the same session, and the edit lands in B.
  const clipsBefore = (await doc(page)).clips.length;
  await send(page, 'One more caption here in beta');
  await expect(users).toHaveText(['Add a caption in alpha', 'One more caption here in beta']);
  expect((await doc(page)).clips.length).toBe(clipsBefore + 1);
  const calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { prompt: string; options: Record<string, unknown> }[] }).__cutroomChatMockCalls ?? []);
  const list = await page.evaluate(() => window.cutroom.chatSessions());
  const alpha = list.sessions.find((s) => s.title === 'Add a caption in alpha')!;
  expect(list.current).toBe(alpha.id);
  expect(calls.at(-1)!.options.resume).toBe(alpha.id);
  // Claude is told the chat goes on in another project (its tools act on the one open now).
  expect(String(calls.at(-1)!.options.systemPrompt)).toContain('This chat goes on in another project');

  // "New chat" in the line: an empty chat, and the line goes.
  await line.getByTestId('chat-continued-new').click();
  await expect(users).toHaveCount(0);
  await expect(line).toHaveCount(0);
  expect(errors).toEqual([]);
});
