import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { CLOSE_QUITS, appEnv, applyAsAgent, dismissToasts, doc, expect, fixture, launch, openPanel, openProjectViaMenu, openSettingsAt, root, setTheme, shot, stubDialogs, test, tmpDir } from './helpers';

const USER: Author = { kind: 'user', name: 'You' };

/** The version token after one more change. */
function next(token: string): string {
  const [id, n] = token.split(':');
  return `${id}:${Number(n) + 1}`;
}

function textOf(r: unknown): string {
  return ((r as { content: { type: string; text: string }[] }).content.find((c) => c.type === 'text') ?? { text: '' }).text;
}

/** A saved project on disk with the test video in its media folder and one clip. */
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
  run({ type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 15, text: 'Add a caption that says Hello here' } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

function stdioClient(projectPath: string, userData: string, name: string) {
  const env = appEnv(userData);
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'bin', 'cutroom.mjs'), 'mcp', '--project', projectPath], env, stderr: 'pipe' });
  const client = new Client({ name, version: '1.0.0' });
  return { client, transport };
}

test('an outside agent connects over HTTP and its edits show up live', async () => {
  const { app, page, errors } = await launch('agents-http');
  await setTheme(page, 'dark');
  await stubDialogs(app, { open: [fixture] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(page);

  // Settings > Agents: the address and a link to the Agents page; keys never reach Settings.
  await openSettingsAt(page, 'agents');
  await expect(page.getByTestId('agents-status')).toContainText('http://127.0.0.1:');
  const conn = await page.evaluate(() => window.cutroom.agentConnection());
  expect(conn.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(conn.token).toBe('');
  expect(conn.command).toBeNull();
  await page.getByTestId('agents-section').scrollIntoViewIfNeeded();
  await shot(page, 'm2-01-settings-agents-dark');
  await page.getByTestId('settings-close').click();
  // A key of its own (the Agents page's Make a key), shown only on request.
  const keyRow = await page.evaluate(() => window.cutroom.agentsCreate('e2e agent', 'other'));
  const token = (await page.evaluate((id) => window.cutroom.agentsReveal(id), keyRow.id))!;
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);

  // The agent connects with its key and names itself in initialize.
  const client = new Client({ name: 'e2e-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(conn.url!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  expect(p.clips).toHaveLength(1);
  const clipId = p.clips[0].id;
  const r = await client.callTool({
    name: 'run_script',
    arguments: {
      version: p.version,
      description: 'Split at 2 s and added a caption',
      code: `const [a, b] = await cutroom.split('${clipId}', '2s');
             await cutroom.addText({ text: 'Hello from MCP', start: 0, end: '2s', style: 'Boxed' });
             await cutroom.view.select([b]);
             return b.id;`,
    },
  });
  const out = JSON.parse(textOf(r));
  expect(out).toMatchObject({ ok: true, version: next(p.version) });

  // Live in the UI: the agent's clips carry its chip, a toast says what it did, History names it.
  await expect(page.getByTestId('clip')).toHaveCount(3);
  const agentClips = page.locator('[data-testid=clip][data-agent=true]');
  await expect(agentClips).toHaveCount(3);
  // An outside agent is marked as external everywhere it shows.
  await expect(page.getByTestId('toast').filter({ hasText: 'e2e-agent (external): Split at 2 s and added a caption' })).toBeVisible();
  await expect(page.locator('[data-testid=clip] .agent-chip[data-external=true]').first()).toContainText('external');
  await expect(page.locator(`[data-testid=clip][data-clip-id="${out.result}"]`)).toHaveAttribute('aria-selected', 'true');
  await openPanel(page, 'history');
  await expect(page.getByTestId('history-entry').first()).toContainText('Split at 2 s and added a caption');
  await expect(page.getByTestId('history-entry').first()).toContainText('e2e-agent');
  await shot(page, 'm2-02-agent-edit-live-dark');
  await setTheme(page, 'light');
  await shot(page, 'm2-03-agent-edit-live-light');
  await setTheme(page, 'dark');

  // One undo takes the whole script back.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.getByTestId('clip')).toHaveCount(3);

  // A script written for an old version is refused; the agent is told to read again.
  const stale = await client.callTool({ name: 'run_script', arguments: { version: p.version, code: `await cutroom.remove('${clipId}');` } });
  expect(stale.isError).toBe(true);
  expect(JSON.parse(textOf(stale))).toMatchObject({ ok: false, stale: true });

  // render_preview renders through the export path and returns pictures, captions drawn by the app.
  const prev = await client.callTool({ name: 'render_preview', arguments: { from: 0, to: '1.5s', frames: 2 } });
  expect(prev.isError).toBeFalsy();
  const meta = JSON.parse(textOf(prev));
  expect(meta).toMatchObject({ ok: true, from: 0, to: 45 });
  const images = (prev.content as { type: string; data?: string }[]).filter((c) => c.type === 'image');
  expect(images).toHaveLength(2);
  expect(Buffer.from(images[0].data!, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
  expect(meta.notes ?? []).not.toContainEqual(expect.stringContaining('not drawn'));

  // api_docs is the generated reference.
  expect(textOf(await client.callTool({ name: 'api_docs', arguments: {} }))).toContain('cutroom.comments.resolve(');
  // Skills: listed in open_skill's description, and opened by name (the packaged files, found from the app).
  expect((await client.listTools()).tools.find((t) => t.name === 'open_skill')!.description).toContain('- cutroom-editing: ');
  expect(textOf(await client.callTool({ name: 'open_skill', arguments: { name: 'cutroom-editing' } }))).toContain('# Part 1: Universal craft');
  await client.close();
  expect(errors).toEqual([]);
});

test('stdio: cutroom mcp edits a project file headless (no window)', async () => {
  const dir = join(tmpDir, 'agents-stdio');
  const projectPath = await makeProject(dir);
  const userData = join(tmpDir, 'user-data-agents-stdio-headless');
  rmSync(userData, { recursive: true, force: true });
  const { client, transport } = stdioClient(projectPath, userData, 'stdio-agent');
  await client.connect(transport);
  const tools = await client.listTools();
  // The projects (list, open, create) too.
  expect(tools.tools.map((t) => t.name).sort()).toEqual(['api_docs', 'create_project', 'list_projects', 'look_at_footage', 'make_animation', 'open_project', 'open_skill', 'read_project', 'render_preview', 'run_script', 'wait_for_animation', 'write_feedback']);
  // A report about Cutroom: an outside agent gets the text and a link to the issue form; nothing is posted.
  const report = JSON.parse(textOf(await client.callTool({ name: 'write_feedback', arguments: { title: 'Copy the look of a title', happened: 'I set 14 titles by hand.' } })));
  expect(report).toMatchObject({ ok: true, posted: false });
  expect(report.link).toMatch(/^https:\/\/github\.com\/GOATsann\/cutroom\/issues\/new\?template=agent_feedback\.yml&title=/);
  // The headless server finds the skills from its own code, whatever folder it was started from.
  expect(tools.tools.find((t) => t.name === 'open_skill')!.description).toContain('- animations: ');
  expect(textOf(await client.callTool({ name: 'open_skill', arguments: { name: 'animations', file: 'references/exploded-view.md' } }))).toContain('export default function Animation');
  const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  expect(p.comments).toEqual([expect.objectContaining({ id: 'k1', text: 'Add a caption that says Hello here' })]);
  const r = await client.callTool({
    name: 'run_script',
    arguments: {
      version: p.version,
      description: 'Did the open comment',
      code: `const c = (await cutroom.comments.list())[0];
             await cutroom.addText({ text: 'Hello', start: c.at, length: '2s' });
             await cutroom.comments.resolve(c, 'Added the caption.');`,
    },
  });
  expect(JSON.parse(textOf(r))).toMatchObject({ ok: true, version: next(p.version) });
  // Written to disk, attributed to the agent, comment resolved with the reply.
  const onDisk = JSON.parse(readFileSync(projectPath, 'utf8'));
  expect(onDisk.version).toBe(Number(p.version.split(':')[1]) + 1);
  expect(onDisk.history.at(-1)).toMatchObject({ summary: 'Did the open comment', author: { kind: 'agent', name: 'stdio-agent' } });
  expect(onDisk.doc.clips.find((c: { text?: string }) => c.text === 'Hello').editedBy.name).toBe('stdio-agent');
  expect(onDisk.doc.archivedComments.at(-1)).toMatchObject({ reason: 'resolved', note: 'Added the caption.' });
  // Media paths stay relative to the project folder.
  expect(onDisk.doc.media[0].path).toBe('media/talk.mp4');
  // It sees footage headless too: a sheet of a file, with the times.
  const look = await client.callTool({ name: 'look_at_footage', arguments: { media: 'talk.mp4' } });
  const seen = JSON.parse(textOf(look));
  expect(seen).toMatchObject({ ok: true, media: { name: 'talk.mp4', kind: 'video' } });
  expect(seen.pictures[0].frames[0].at).toMatch(/^0:00/);
  expect((look.content as { type: string }[]).filter((c) => c.type === 'image')).toHaveLength(seen.pictures.length);
  // A preview renders headless too (text is not drawn without the window, and it says so).
  const prev = await client.callTool({ name: 'render_preview', arguments: { from: 0, to: 30, frames: 1 } });
  const meta = JSON.parse(textOf(prev));
  expect(meta.ok).toBe(true);
  expect(meta.notes.join(' ')).toMatch(/not drawn/);
  // A derived file from the allowlist: a background job, then a later script swaps it in (one undo step).
  const v2 = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} }))).version;
  const started = JSON.parse(textOf(await client.callTool({ name: 'run_script', arguments: { version: v2, code: `return await cutroom.media.derive('m1', 'color', { saturation: 1.3 });` } })));
  expect(started).toMatchObject({ ok: true, version: v2, result: { status: expect.stringMatching(/queued|running/) } });
  const jobId = started.result.id;
  await expect
    .poll(async () => JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} }))).jobs.find((j: { id: string }) => j.id === jobId)?.status, { timeout: 120_000 })
    .toBe('done');
  const v3 = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} }))).version;
  const d = await client.callTool({ name: 'run_script', arguments: { version: v3, code: `const m = await cutroom.media.useJob('${jobId}'); await cutroom.replaceMedia('c1', m); return m.path;` } });
  const dOut = JSON.parse(textOf(d));
  expect(dOut).toMatchObject({ ok: true });
  expect(dOut.result).toContain(join('media', 'derived'));
  const after = JSON.parse(readFileSync(projectPath, 'utf8'));
  expect(after.doc.media).toHaveLength(2);
  expect(after.doc.clips.find((c: { id: string }) => c.id === 'c1').mediaId).not.toBe('m1');
  await client.close();
});

test('stdio defers to the running app when it has the project open (one writer)', async () => {
  const dir = join(tmpDir, 'agents-defer');
  const projectPath = await makeProject(dir);
  const name = 'agents-defer';
  const { app, page, errors } = await launch(name);
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(1);
  const onDiskBefore = readFileSync(projectPath, 'utf8');

  const { client, transport } = stdioClient(projectPath, join(tmpDir, `user-data-${name}`), 'stdio-agent');
  await client.connect(transport);
  const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  const r = await client.callTool({ name: 'run_script', arguments: { version: p.version, code: `await cutroom.addText({ text: 'Via the app', start: 0, length: 30 });` } });
  expect(JSON.parse(textOf(r))).toMatchObject({ ok: true });
  // The edit landed in the app (live); the app writes the file (autosave), not the headless server.
  await expect(page.locator('[data-testid=clip][data-agent=true]')).toHaveCount(1);
  expect((await doc(page)).clips.find((c) => c.text === 'Via the app')!.editedBy).toMatchObject({ kind: 'agent' });
  expect(onDiskBefore).not.toContain('Via the app');
  await expect.poll(() => readFileSync(projectPath, 'utf8').includes('Via the app')).toBe(true);
  await openPanel(page, 'history');
  await expect(page.getByTestId('history-entry').first()).toContainText('stdio-agent');
  await client.close();
  expect(errors).toEqual([]);
});

test('closing the window closes the project (no saving over it, agents fall back to the file): on macOS the app stays for a new window, elsewhere it quits', async () => {
  const dir = join(tmpDir, 'agents-close');
  const projectPath = await makeProject(dir);
  const name = 'agents-close';
  const { app, page } = await launch(name);
  await stubDialogs(app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(page);
  await expect(page.getByTestId('clip')).toHaveCount(1);
  const fileBefore = readFileSync(projectPath, 'utf8');
  const { client, transport } = stdioClient(projectPath, join(tmpDir, `user-data-${name}`), 'stdio-close');
  await client.connect(transport);
  const inApp = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  expect(inApp.version).toMatch(/^p_/); // answered by the app

  if (CLOSE_QUITS) {
    // Linux and Windows: closing the last window quits the app (there is no Dock to reopen it from).
    const exited = new Promise((r) => app.process().once('exit', r));
    // (Closed after the call returns: the app is gone before it could answer.)
    await app.evaluate(({ BrowserWindow }) => {
      setTimeout(() => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.destroy(), 0);
    });
    await exited;
    expect(readFileSync(projectPath, 'utf8')).toBe(fileBefore);
    // The agent now works on the project FILE (headless).
    const headless = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
    expect(headless.version).toMatch(/^f_/);
    expect(headless.clips).toHaveLength(1);
    // A script read from the closed app's project is refused: that version is gone with the app.
    const stale = await client.callTool({ name: 'run_script', arguments: { version: inApp.version, code: `await cutroom.addText({ text: 'Where am I?', start: 0, length: 30 });` } });
    expect(stale.isError).toBe(true);
    expect(readFileSync(projectPath, 'utf8')).toBe(fileBefore);
    const r = await client.callTool({ name: 'run_script', arguments: { version: headless.version, code: `await cutroom.addText({ text: 'In the file', start: 0, length: 30 });` } });
    expect(JSON.parse(textOf(r))).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(projectPath, 'utf8')).doc.clips.some((c: { text?: string }) => c.text === 'In the file')).toBe(true);
    await client.close();
    return;
  }

  // The window is closed (the app keeps running on macOS) and reopened from the Dock.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.destroy());
  await expect.poll(() => app.evaluate(() => { const v = (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath; return v === undefined ? 'unset' : v; })).toBe(null);
  const before = new Set(app.windows());
  await app.evaluate(({ app: a }) => a.emit('activate'));
  // The new editor window (not a hidden window measuring how video is drawn, which may come and go).
  const editorPage = async () => {
    for (const w of app.windows()) if (!before.has(w) && !w.isClosed() && (await w.getByTestId('timeline').count().catch(() => 0)) > 0) return w;
    return null;
  };
  await expect.poll(editorPage, { timeout: 15_000 }).not.toBeNull();
  const page2 = (await editorPage())!;
  await expect(page2.getByTestId('timeline')).toBeVisible();
  await expect(page2.getByTestId('clip')).toHaveCount(0);

  // The agent now works on the project FILE (headless), not on the new empty window.
  const headless = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  expect(headless.version).toMatch(/^f_/);
  expect(headless.clips).toHaveLength(1);
  // A script read from the closed window's project is refused (another project now).
  const stale = await client.callTool({ name: 'run_script', arguments: { version: inApp.version, code: `await cutroom.addText({ text: 'Where am I?', start: 0, length: 30 });` } });
  expect(stale.isError).toBe(true);
  expect(JSON.parse(textOf(stale)).error).toMatch(/different project/);
  await expect(page2.getByTestId('clip')).toHaveCount(0);
  const r = await client.callTool({ name: 'run_script', arguments: { version: headless.version, code: `await cutroom.addText({ text: 'In the file', start: 0, length: 30 });` } });
  expect(JSON.parse(textOf(r))).toMatchObject({ ok: true });
  expect(JSON.parse(readFileSync(projectPath, 'utf8')).doc.clips.some((c: { text?: string }) => c.text === 'In the file')).toBe(true);
  const fileAfterAgent = readFileSync(projectPath, 'utf8');
  expect(fileAfterAgent).not.toBe(fileBefore);

  // The new window is a new project with a file of its own; Cmd+S writes that one,
  // never the closed project.
  await page2.locator('body').click({ position: { x: 600, y: 300 } });
  await page2.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath ?? '')).toMatch(/projects[\\/]Untitled[\\/]Untitled\.cutroom$/);
  expect(readFileSync(projectPath, 'utf8')).toBe(fileAfterAgent);
  await client.close();
});

test('a squatter on the saved port never gets a working token: the app moves and makes a new token', async () => {
  const name = 'agents-squat';
  const userData = join(tmpDir, `user-data-${name}`);
  rmSync(userData, { recursive: true, force: true });
  mkdirSync(userData, { recursive: true });
  // Something else listens on the port Cutroom saved last time.
  const { createServer } = await import('node:net');
  const squatter = createServer(() => undefined);
  await new Promise<void>((r) => squatter.listen(0, '127.0.0.1', () => r()));
  const port = (squatter.address() as { port: number }).port;
  const oldToken = 'A'.repeat(43);
  writeFileSync(join(userData, 'agent-access.json'), JSON.stringify({ token: oldToken, port }));
  const { app, page } = await launch(name, 'e2e', { keepData: true });
  const conn = await page.evaluate(() => window.cutroom.agentConnection());
  expect(conn.url).not.toContain(`:${port}/`);
  expect(conn.notice).toMatch(/moved to a new one and switched off every agent key/);
  // The old token (sent to the old address) no longer works anywhere: not as the local key, not as a listed key.
  expect(JSON.parse(readFileSync(join(userData, 'agent-access.json'), 'utf8')).token).not.toBe(oldToken);
  expect(JSON.parse(readFileSync(join(userData, 'agent-keys.json'), 'utf8')).legacy).toBeNull();
  const refused = await fetch(conn.url!, { method: 'POST', headers: { Authorization: `Bearer ${oldToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }) });
  expect(refused.status).toBe(401);
  await openSettingsAt(page, 'agents');
  await expect(page.getByTestId('agents-notice')).toContainText('switched off every agent key');
  await app.close();
  squatter.close();
});

test('a Title look on a 9:16 frame shrinks to stay inside it', async () => {
  const { page } = await launch('agents-title');
  // A portrait project with one long title in the Title look (as an agent would add it).
  const err = await applyAsAgent(page, { type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
  expect(err).toBeNull();
  const d = await doc(page);
  const textTrack = { id: 'track_title', name: 'Text', kind: 'text' };
  expect(await applyAsAgent(page, { type: 'addTrack', track: textTrack, index: 0 })).toBeNull();
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'clip_t', trackId: 'track_title', mediaId: null, text: 'Welcome to the longest day of the whole trip', start: 0, in: 0, out: 60 } })).toBeNull();
  const title = { font: 'Inter', weight: 800, size: 0.11, color: '#ffffff', outlineColor: '#000000', outlineWidth: 0, shadow: true, boxColor: '#000000', boxOpacity: 0, lines: 'multi', align: 'center', highlightColor: '#ffd34d' };
  expect(await applyAsAgent(page, { type: 'setTextStyle', clipId: 'clip_t', style: title })).toBeNull();
  expect(d.tracks.length).toBeGreaterThan(0);
  const el = page.locator('[data-testid=preview-stage] .preview-text[data-clip-id="clip_t"]');
  await expect(el).toBeVisible();
  const frameBox = (await page.getByTestId('preview-stage').boundingBox())!;
  const textBox = (await el.boundingBox())!;
  expect(textBox.x).toBeGreaterThanOrEqual(frameBox.x - 1);
  expect(textBox.x + textBox.width).toBeLessThanOrEqual(frameBox.x + frameBox.width + 1);
  // No ellipsis: the whole title is shown, smaller.
  expect(await el.getAttribute('data-truncated')).not.toBe('true');
  await shot(page, 'm2-11-title-fits-9x16');
});

test('stdio: when the agent disconnects mid-job, ffmpeg stops and no partial file is left', async () => {
  const dir = join(tmpDir, 'agents-stdio-quit');
  const projectPath = await makeProject(dir);
  const userData = join(tmpDir, 'user-data-agents-stdio-quit');
  rmSync(userData, { recursive: true, force: true });
  const { client, transport } = stdioClient(projectPath, userData, 'stdio-quitter');
  await client.connect(transport);
  const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
  const started = JSON.parse(textOf(await client.callTool({ name: 'run_script', arguments: { version: p.version, code: `return await cutroom.media.derive('m1', 'stabilize', { strength: 'strong' });` } })));
  expect(started.ok).toBe(true);
  // Wait until ffmpeg is really writing the file.
  const derived = join(dir, 'media', 'derived');
  await expect.poll(() => (existsSync(derived) ? readdirSync(derived).length : 0), { timeout: 30_000, intervals: [50] }).toBe(1);
  const pid = transport.pid!;
  await client.close();
  // The server waited for the job to stop and removed the partial file before it exited.
  expect(() => process.kill(pid, 0)).toThrow();
  expect(readdirSync(derived)).toEqual([]);
  const { execFileSync } = await import('node:child_process');
  const ps = execFileSync('/bin/ps', ['-A', '-o', 'command'], { timeout: 30_000 }).toString();
  expect(ps.includes(derived)).toBe(false);
});
