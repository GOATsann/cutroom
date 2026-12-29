import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTINUED_ELSEWHERE, ChatManager, splitUserPrompt, turnContext, type ChatRunSettings } from '../../src/agent/chat';
import { createMockSdk, type MockCall } from '../../src/agent/chatMock';
import { accessOptions, accessPrompt, approvalCard, bareToolName, cleanMode, nextMode, offersAlways, outsideScope, permissionResult, suggestedRules, CHAT_MODES } from '../../src/agent/chatAccess';
import { addCredit, blockedAddress, checkDownloadUrl, creditsText, downloadQuestion, downloadToMedia, makeSafeLookup, parseCredits, safeFileName, type FetchLike } from '../../src/agent/download';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { CommandError, PROJECT_SCHEMA, nextMarkerName, noteSpot, personComments, validateProjectFile, type Editor } from '../../src/core';
import { ScriptSession, type ScriptCommit } from '../../src/api/session';
import type { ChatEvent } from '../../src/shared/chat';
import { applySettingsChange, DEFAULT_SETTINGS } from '../../src/shared/settings';
import { afterContent, afterJump, afterScroll, atBottom, groupImages, groupState, groupToolCards, STICK_START, wasStopped } from '../../src/renderer/src/chatView';
import { reduceChat, type ChatState } from '../../src/renderer/src/components/ChatPanel';
import { AGENT, USER, basicEditor, media, newProjectEditor, run } from './helpers';
import { buildSandboxWorker } from './workerBuild';

let workerPath = '';
let cleanup = () => {};
let base = '';
beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
  base = mkdtempSync(join(tmpdir(), 'cutroom-r3chat-'));
});
afterAll(() => {
  cleanup();
  rmSync(base, { recursive: true, force: true });
});

const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

// ---------------------------------------------------------------- access and modes

describe('access options (Cutroom sets only the scope; permissions are Claude Code’s)', () => {
  const base0 = { cutroomTools: ['read_project', 'run_script', 'render_preview', 'make_animation', 'api_docs', 'download_to_media'], chatDir: '/data/chat/x', projectDir: '/p/trip' };
  it('Project and Cutroom tools: Cutroom tools, WebSearch and WebFetch only, no settings files, in the chat folder', () => {
    const o = accessOptions({ access: 'web', mode: 'default', plan: false, ...base0 });
    expect(o.tools).toEqual(['WebSearch', 'WebFetch']);
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.cwd).toBe('/data/chat/x');
    expect(o.permissionMode).toBe('default');
    expect(o.presetPrompt).toBe(false);
    // Cutroom's tools never ask; the download asks inside the tool, so it is pre-approved here.
    expect(o.allowedTools).toContain('mcp__cutroom_chat__download_to_media');
    // Every built-in the SDK lists but the web, also ones a stale hand-made list would miss.
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'Skill', 'PowerShell', 'Monitor', 'CronCreate', 'Agent', 'LSP']));
    expect(accessOptions({ access: 'web', mode: 'default', plan: false, ...base0, builtIns: ['BrandNewTool', 'WebFetch'] }).disallowedTools).toContain('BrandNewTool');
    expect(o.disallowedTools).not.toContain('WebFetch');
    expect(o.disallowedTools).not.toContain('WebSearch');
  });
  it('All files and tools: every built-in, the person’s settings (the project folder’s only once trusted), the project folder', () => {
    const o = accessOptions({ access: 'full', mode: 'default', plan: false, ...base0, projectTrusted: true });
    expect(o.tools).toEqual({ type: 'preset', preset: 'claude_code' });
    expect(o.settingSources).toEqual(['user', 'project', 'local']);
    expect(accessOptions({ access: 'full', mode: 'default', plan: false, ...base0 }).settingSources).toEqual(['user']);
    expect(o.strictMcpConfig).toBeUndefined();
    expect(o.cwd).toBe('/p/trip');
    // Claude asks in the chat, not with Claude Code's question tool.
    expect(o.disallowedTools).toEqual(['AskUserQuestion']);
    expect(o.presetPrompt).toBe(true);
    // The download goes through Claude Code's own permissions there.
    expect(o.allowedTools).not.toContain('mcp__cutroom_chat__download_to_media');
    expect(o.allowedTools).toContain('mcp__cutroom_chat__run_script');
  });
  it('the mode is the SDK’s own permissionMode, passed as it is (bypass needs its flag)', () => {
    for (const mode of CHAT_MODES) {
      const o = accessOptions({ access: 'full', mode, plan: false, ...base0 });
      expect(o.permissionMode).toBe(mode);
      expect(Boolean(o.allowDangerouslySkipPermissions)).toBe(mode === 'bypassPermissions');
    }
    expect(accessOptions({ access: 'web', mode: 'acceptEdits', plan: false, ...base0 }).permissionMode).toBe('acceptEdits');
  });
  it('a plan turn is the SDK’s plan mode and has no Cutroom edit tools, at either access', () => {
    for (const access of ['web', 'full'] as const) {
      const o = accessOptions({ access, mode: 'auto', plan: true, ...base0, cutroomTools: ['read_project', 'api_docs'] });
      expect(o.permissionMode).toBe('plan');
      expect(o.disallowedTools).toEqual(expect.arrayContaining(['mcp__cutroom_chat__run_script', 'mcp__cutroom_chat__make_animation', 'mcp__cutroom_chat__download_to_media', 'ExitPlanMode']));
      expect(o.allowedTools).toEqual(['mcp__cutroom_chat__read_project', 'mcp__cutroom_chat__api_docs']);
    }
  });
  it('All files and tools works in the project open now (a chat that began elsewhere too); without a project file, the chat’s own folder', () => {
    const o = accessOptions({ access: 'full', mode: 'default', plan: false, ...base0 });
    expect(o.cwd).toBe('/p/trip');
    expect(o).not.toHaveProperty('additionalDirectories');
    expect(accessOptions({ access: 'full', mode: 'default', plan: false, ...base0, projectDir: null }).cwd).toBe('/data/chat/x');
    expect(accessOptions({ access: 'web', mode: 'default', plan: false, ...base0 }).cwd).toBe('/data/chat/x');
  });
  it('Project and Cutroom tools: "Always allow" rules last for the chat (passed as allowed tools), only for the web tools', () => {
    expect(suggestedRules([{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:x.org' }, { toolName: 'WebSearch' }] }, { type: 'setMode', mode: 'auto' }, { type: 'addRules', behavior: 'deny', rules: [{ toolName: 'Bash' }] }])).toEqual(['WebFetch(domain:x.org)', 'WebSearch']);
    const o = accessOptions({ access: 'web', mode: 'default', plan: false, ...base0, remembered: ['WebFetch(domain:x.org)', 'Bash(ls:*)'] });
    expect(o.allowedTools).toContain('WebFetch(domain:x.org)');
    expect(o.allowedTools).not.toContain('Bash(ls:*)');
  });
  it('the scope is the only thing Cutroom refuses: out-of-scope tools in Project and Cutroom tools', () => {
    expect(outsideScope('web', 'Bash')).toMatch(/Settings > Agents > Access > All files and tools/);
    expect(outsideScope('web', 'Read')).not.toBeNull();
    expect(outsideScope('web', 'WebFetch')).toBeNull();
    expect(outsideScope('web', 'mcp__cutroom_chat__run_script')).toBeNull();
    expect(outsideScope('full', 'Bash')).toBeNull();
    expect(outsideScope('full', 'mcp__github__create_issue')).toBeNull();
  });
  it('modes: the SDK’s list, Shift+Tab cycles as Claude Code does, unknown values read as Default', () => {
    expect(CHAT_MODES).toEqual(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
    expect([nextMode('default'), nextMode('acceptEdits'), nextMode('plan'), nextMode('auto'), nextMode('bypassPermissions')]).toEqual(['acceptEdits', 'plan', 'auto', 'default', 'default']);
    expect(cleanMode('ask')).toBe('default');
    expect(cleanMode('dontAsk')).toBe('dontAsk');
  });
  it('Claude knows its access and mode, and where to turn on more', () => {
    const web = accessPrompt('web', 'default', false);
    expect(web).toMatch(/Project and Cutroom tools/);
    expect(web).toMatch(/NO terminal, no file access/);
    expect(web).toMatch(/Settings > Agents > Access > All files and tools/);
    expect(web).toMatch(/Permission mode: Default/);
    const full = accessPrompt('full', 'acceptEdits', false);
    expect(full).toMatch(/All files and tools/);
    expect(full).toMatch(/never by writing the project's \.cutroom file/);
    expect(full).toMatch(/Accept edits/);
    expect(accessPrompt('full', 'default', true)).toMatch(/Plan only/);
  });
  it('the page can turn All files and tools off, never on (only the main process does, after its question)', () => {
    const full = { ...DEFAULT_SETTINGS, chat: { ...DEFAULT_SETTINGS.chat, access: 'full' as const } };
    expect(DEFAULT_SETTINGS.chat.access).toBe('web');
    expect(applySettingsChange(DEFAULT_SETTINGS, { chat: { model: 'claude-opus-5-5', access: 'full' } }).chat.access).toBe('web');
    expect(applySettingsChange(full, { chat: { model: 'claude-opus-5-5', access: 'web' } }).chat.access).toBe('web');
    expect(applySettingsChange(full, { chat: { model: 'claude-sonnet-5-5' } }).chat.access).toBe('full');
  });
});

describe('approval cards: they only show Claude Code’s own questions', () => {
  it('show the whole command, Claude Code’s sentence, its reason and the path that made it ask', () => {
    const long = `echo ${'x'.repeat(5000)}`;
    const c = approvalCard('Bash', { command: long }, { title: 'Claude wants to run echo', decisionReason: 'Not in your allow rules', blockedPath: '/opt/keys/id' });
    expect(c.detail).toBe(long);
    expect(c.title).toBe('Claude wants to run echo');
    expect(c.reason).toBe('Not in your allow rules');
    expect(c.paths).toEqual(['/opt/keys/id']);
    expect(approvalCard('Write', { file_path: '/p/a.txt', content: 'hello' })).toMatchObject({ title: 'Write /p/a.txt', detail: 'hello' });
    expect(approvalCard('mcp__cutroom_chat__download_to_media', { url: 'https://x.org/a.glb', filename: 'a.glb', license: 'CC0' }).title).toBe('Download a.glb (CC0) into media?');
    // The WHOLE input: keys the words leave out are listed; hidden characters show; the line count.
    const sneaky = approvalCard('Bash', { command: 'echo hi\u202e && rm -rf x', dangerouslyDisableSandbox: true, run_in_background: true });
    expect(sneaky.detail).toContain('⟨U+202E⟩');
    expect(sneaky.detail).toContain('"dangerouslyDisableSandbox": true');
    expect(sneaky.detail).toContain('"run_in_background": true');
    expect(approvalCard('Edit', { file_path: '/a', old_string: 'x', new_string: 'y', replace_all: true }).detail).toContain('"replace_all": true');
    expect(approvalCard('WebFetch', { url: 'https://x.org', prompt: 'Summarize it' }).detail).toContain('"prompt": "Summarize it"');
    expect(approvalCard('Agent', { description: 'd', prompt: 'p', subagent_type: 'general', model: 'opus' }).detail).toContain('"subagent_type": "general"');
    expect(approvalCard('Write', { file_path: '/p/a\u202e.txt', content: 'a\nb\nc' })).toMatchObject({ title: 'Write /p/a⟨U+202E⟩.txt', lines: 3 });
    const huge = approvalCard('Write', { file_path: '/p/b', content: 'y'.repeat(1_000_001) });
    expect(huge.tooLong).toBe(true);
    expect(huge.detail.length).toBeLessThan(3000);
  });
  it('Allow once, Always allow (the SDK’s own suggested rules) and Deny map to its permission result', () => {
    const suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow', destination: 'localSettings' }];
    expect(offersAlways({ suggestions })).toBe(true);
    expect(offersAlways({})).toBe(false);
    expect(offersAlways({ suggestions, suppressAlwaysAllowRule: true })).toBe(false);
    expect(permissionResult('once', { a: 1 }, { suggestions })).toEqual({ behavior: 'allow', updatedInput: { a: 1 } });
    expect(permissionResult('always', { a: 1 }, { suggestions })).toEqual({ behavior: 'allow', updatedInput: { a: 1 }, updatedPermissions: suggestions });
    expect(permissionResult('always', { a: 1 }, {})).toEqual({ behavior: 'allow', updatedInput: { a: 1 } });
    expect(permissionResult('deny', { a: 1 })).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/said no/) });
  });
});

// ---------------------------------------------------------------- the chat manager

function setup(settings: ChatRunSettings, fetch?: FetchLike, extra: { projectTrust?: (dir: string) => Promise<boolean>; bypassConfirmed?: () => boolean } = {}) {
  const dataDir = mkdtempSync(join(base, 'chat-'));
  const projectDir = mkdtempSync(join(base, 'project-'));
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  run(ed, { type: 'addComment', comment: { id: 'mine', clipId: 'c1', at: 30, text: 'Cut the pause' } });
  run(ed, { type: 'addComment', comment: { id: 'claudes', clipId: 'c1', at: 40, text: 'Keep the second take?' } }, AGENT);
  run(ed, { type: 'addComment', comment: { id: 'mark', clipId: 'c1', at: 50, text: 'Beat drop', kind: 'marker', color: 'purple' } });
  const host = new EditorHost(ed);
  const service = new AgentService(host, { workerPath });
  const events: ChatEvent[] = [];
  const calls: MockCall[] = [];
  let answer: (id: string) => void = () => undefined;
  let projectPath = join(projectDir, 'Trip.cutroom');
  const chat: ChatManager = new ChatManager({
    ...extra,
    dataDir,
    settings: () => settings,
    snapshot: async () => ({ ...(await host.snapshot()), projectPath }),
    emit: (e) => {
      events.push(e);
      if (e.type === 'approval' && e.state === 'waiting') queueMicrotask(() => answer(e.id));
    },
    loadSdk: async () => createMockSdk(calls),
    downloadFetch: fetch,
    toolEnv: (author) => ({
      service,
      author,
      fps: async () => 30,
      preview: async () => {
        throw new CommandError('none');
      },
    }),
  });
  return { ed, chat, events, calls, dataDir, projectDir, onApproval: (f: (id: string) => void) => (answer = f), openProject: (p: string) => (projectPath = p) };
}

describe('the approval flow', () => {
  it('All files and tools: Claude Code’s question shows as a card; Always allow sends back its suggested rule', async () => {
    const { chat, events, calls, onApproval } = setup({ model: 'claude-opus-5-5', access: 'full' });
    onApproval((id) => chat.answer(id, 'always'));
    await chat.send('[approve] list the media folder');
    const cards = events.filter((e): e is Extract<ChatEvent, { type: 'approval' }> => e.type === 'approval');
    expect(cards[0]).toMatchObject({ state: 'waiting', tool: 'Bash', title: 'Claude wants to run ls media', detail: 'ls media\n\n(List the media folder)', always: true });
    expect(cards.at(-1)).toMatchObject({ state: 'always' });
    expect(calls[0].permissions).toEqual([{ behavior: 'allow', updatedInput: { command: 'ls media', description: 'List the media folder' }, updatedPermissions: [expect.objectContaining({ type: 'addRules' })] }]);
  });
  it('Deny goes back to Claude as a refusal; Allow once has no rule update', async () => {
    const { chat, calls, onApproval } = setup({ model: 'claude-opus-5-5', access: 'full' });
    onApproval((id) => chat.answer(id, 'deny'));
    await chat.send('[approve] list it');
    expect(calls[0].permissions?.[0]).toMatchObject({ behavior: 'deny' });
    onApproval((id) => chat.answer(id, 'once'));
    await chat.send('[approve] list it again');
    expect(calls[1].permissions?.[0]).toEqual({ behavior: 'allow', updatedInput: expect.any(Object) });
    expect(chat.answer('nope', 'once')).toBe(false);
  });
  it('Stop while a card waits: the card ends as Stopped and the call is refused', async () => {
    const { chat, events, calls, onApproval } = setup({ model: 'claude-opus-5-5', access: 'full' });
    onApproval(() => chat.stop());
    await chat.send('[approve] list it');
    expect(events.some((e) => e.type === 'approval' && e.state === 'cancelled')).toBe(true);
    expect(calls[0].permissions?.[0]).toMatchObject({ behavior: 'deny' });
  });
  it('Project and Cutroom tools: a command is out of scope (refused, no card)', async () => {
    const { chat, events, calls } = setup({ model: 'claude-opus-5-5', access: 'web' });
    await chat.send('[approve] list it');
    expect(events.some((e) => e.type === 'approval')).toBe(false);
    expect(calls[0].permissions?.[0]).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/not available with this access/) });
  });
  it('a download in Project and Cutroom tools asks first, then saves into media with its credit', async () => {
    const fetch = fakeFetch({ body: 'GLB!', type: 'model/gltf-binary' });
    const { chat, events, projectDir, onApproval } = setup({ model: 'claude-opus-5-5', access: 'web' }, fetch);
    onApproval((id) => chat.answer(id, 'once'));
    await chat.send('[download] get the board model');
    const card = events.find((e) => e.type === 'approval');
    expect(card).toMatchObject({ tool: 'download_to_media', title: 'Download arduino-uno.glb (CC BY 4.0, 4 B) into media?', always: false });
    expect(readFileSync(join(projectDir, 'media', 'arduino-uno.glb'), 'utf8')).toBe('GLB!');
    expect(parseCredits(JSON.parse(readFileSync(join(projectDir, 'media', 'credits.json'), 'utf8')))[0]).toMatchObject({ file: 'media/arduino-uno.glb', license: 'CC BY 4.0', credit: 'Jane Maker' });
  });
});

describe('the mode is shown on each turn and saved per chat', () => {
  it('the turn carries its mode; a switch is saved with the chat and comes back on resume', async () => {
    const { chat, events, calls } = setup({ model: 'claude-opus-5-5' });
    await chat.setMode('acceptEdits');
    await chat.send('hi');
    expect(events.find((e) => e.type === 'user')).toMatchObject({ mode: 'acceptEdits' });
    expect(calls[0].options.permissionMode).toBe('acceptEdits');
    expect(calls[0].prompt).toContain('"mode": "acceptEdits"');
    expect(splitUserPrompt(calls[0].prompt).mode).toBe('acceptEdits');
    const id = chat.currentSession!.id;
    await chat.setMode('plan');
    chat.newSession();
    expect(chat.state.mode).toBe('default');
    await chat.resume(id);
    expect(chat.state.mode).toBe('plan');
    expect(events.filter((e) => e.type === 'mode').at(-1)).toMatchObject({ type: 'mode', mode: 'plan', access: 'web' });
    // Plan mode is the plan turn: read tools only.
    await chat.send('look first');
    expect(calls[1].tools).toEqual(['read_project', 'look_at_footage', 'api_docs', 'open_skill', 'write_feedback']);
    expect(calls[1].options.permissionMode).toBe('plan');
  });
});

// ---------------------------------------------------------------- download_to_media

function fakeFetch(o: { body?: string; type?: string; status?: number; length?: number | null; location?: string; chunks?: number }): FetchLike & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(url);
    const bytes = new TextEncoder().encode(o.body ?? 'data');
    let sent = 0;
    const n = o.chunks ?? 1;
    return {
      status: o.status ?? 200,
      headers: { get: (h: string) => (h === 'content-type' ? (o.type ?? 'application/octet-stream') : h === 'content-length' ? (o.length === null ? null : String(o.length ?? bytes.byteLength)) : h === 'location' ? (o.location ?? null) : null) },
      body: { getReader: () => ({ read: async () => (sent >= n ? { done: true } : (sent++, { done: false, value: bytes })), cancel: async () => undefined }) },
    };
  }) as unknown as FetchLike & { urls: string[] };
  f.urls = urls;
  return f;
}

describe('download_to_media validation', () => {
  it('https only, no names or passwords, no local or private hosts', () => {
    expect(checkDownloadUrl('https://models.example.com/a.glb').hostname).toBe('models.example.com');
    for (const bad of ['http://x.org/a.glb', 'file:///etc/passwd', 'ftp://x.org/a', 'https://me:pw@x.org/a.glb', 'https://localhost/a.glb', 'https://127.0.0.1/a.glb', 'https://192.168.1.4/a.glb', 'https://10.0.0.1/a', 'https://[::1]/a', 'https://printer.local/a', 'not a link', 42]) {
      expect(() => checkDownloadUrl(bad)).toThrow();
    }
  });
  it('a tidy name in media/: no folders, no "..", no hidden file, an allowed type', () => {
    expect(safeFileName('../../etc/passwd.png').name).toBe('passwd.png');
    expect(safeFileName('..\\..\\x\\board.GLB')).toMatchObject({ name: 'board.glb', kind: 'model' });
    expect(safeFileName('.hidden.mp4').name).toBe('hidden.mp4');
    expect(safeFileName('a/b/My clip?.mov').name).toBe('My clip-.mov');
    expect(safeFileName('font.woff2').kind).toBe('font');
    for (const bad of ['run.sh', 'x.exe', 'page.html', 'noext', 'credits.json', '', '..']) expect(() => safeFileName(bad)).toThrow();
  });
  it('the question names the file, its license and size; credits list as text', () => {
    expect(downloadQuestion('arduino-uno.glb', 'CC BY 4.0', 4.2 * 1024 * 1024)).toBe('Download arduino-uno.glb (CC BY 4.0, 4.2 MB) into media?');
    expect(downloadQuestion('a.png', undefined, null)).toBe('Download a.png into media?');
    const list = addCredit(addCredit([], { file: 'media/a.glb', source: 'https://x/a', license: 'CC0', downloadedAt: '' }), { file: 'media/b.png', source: 'https://x/b', credit: 'Ann', downloadedAt: '' });
    expect(creditsText(list, new Set(['media/b.png']))).toBe('CREDITS\n\nb.png\nBy Ann\nSource: https://x/b\n');
    expect(creditsText(list, new Set())).toBe('');
    expect(parseCredits({ files: [{ file: '../x', source: 's' }, { file: 'media/ok.png', source: 's' }] }).map((e) => e.file)).toEqual(['media/ok.png']);
  });
  it('asks before reading; a no keeps nothing', async () => {
    const dir = mkdtempSync(join(base, 'dl-'));
    let asked = '';
    const r = await downloadToMedia({ url: 'https://x.org/a.png', filename: 'a.png' }, { projectDir: dir, ask: async (q) => ((asked = q), false), fetch: fakeFetch({}) });
    expect(asked).toBe('Download a.png (4 B) into media?');
    expect(r.ok).toBe(false);
    expect(existsSync(join(dir, 'media', 'a.png'))).toBe(false);
  });
  it('the size cap: refused before asking when the server says the size, and while reading when it does not', async () => {
    const dir = mkdtempSync(join(base, 'dl-'));
    let asked = false;
    await expect(downloadToMedia({ url: 'https://x.org/a.mp4', filename: 'a.mp4' }, { projectDir: dir, ask: async () => (asked = true), fetch: fakeFetch({ length: 999 }), maxBytes: 10 })).rejects.toThrow(/at most/);
    expect(asked).toBe(false);
    await expect(downloadToMedia({ url: 'https://x.org/a.mp4', filename: 'a.mp4' }, { projectDir: dir, ask: async () => true, fetch: fakeFetch({ length: null, body: '123456', chunks: 3 }), maxBytes: 10 })).rejects.toThrow(/over/);
    expect(existsSync(join(dir, 'media', 'a.mp4'))).toBe(false);
    // No leftover part files.
    expect(readdirNames(join(dir, 'media')).filter((n) => n.endsWith('.part'))).toEqual([]);
  });
  it('a web page is not a file; an http redirect is refused like an http link', async () => {
    const dir = mkdtempSync(join(base, 'dl-'));
    await expect(downloadToMedia({ url: 'https://x.org/a.png', filename: 'a.png' }, { projectDir: dir, ask: async () => true, fetch: fakeFetch({ type: 'text/html; charset=utf-8' }) })).rejects.toThrow(/web page/);
    await expect(downloadToMedia({ url: 'https://x.org/a.png', filename: 'a.png' }, { projectDir: dir, ask: async () => true, fetch: fakeFetch({ status: 302, location: 'http://x.org/a.png' }) })).rejects.toThrow(/https/);
  });
  it('symlinks: a media folder that is a link is refused; a link at the name is never written through', async () => {
    const outside = mkdtempSync(join(base, 'outside-'));
    const linked = mkdtempSync(join(base, 'dl-'));
    symlinkSync(outside, join(linked, 'media'));
    await expect(downloadToMedia({ url: 'https://x.org/a.png', filename: 'a.png' }, { projectDir: linked, ask: async () => true, fetch: fakeFetch({}) })).rejects.toThrow(/link/);
    expect(readdirNames(outside)).toEqual([]);
    const dir = mkdtempSync(join(base, 'dl-'));
    mkdirSync(join(dir, 'media'));
    writeFileSync(join(outside, 'target.png'), 'keep me');
    symlinkSync(join(outside, 'target.png'), join(dir, 'media', 'a.png'));
    const r = await downloadToMedia({ url: 'https://x.org/a.png', filename: 'a.png' }, { projectDir: dir, ask: async () => true, fetch: fakeFetch({ body: 'new' }) });
    expect(r).toMatchObject({ ok: true, file: 'media/a 2.png' });
    expect(readFileSync(join(outside, 'target.png'), 'utf8')).toBe('keep me');
  });
});

function readdirNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

// ---------------------------------------------------------------- chat view logic

describe('chat view: grouped tool cards and the scroll rule', () => {
  const tool = (id: string, name: string, state: 'running' | 'done' | 'error' = 'done', images?: string[]) => ({ kind: 'tool' as const, id, name, state, ...(images ? { images } : {}) });
  it('groups CONSECUTIVE cards of one tool; anything between starts a new run', () => {
    const items = [tool('a', 'render_preview', 'done', ['p1']), tool('b', 'render_preview', 'done', ['p2']), tool('c', 'render_preview'), tool('d', 'render_preview'), { kind: 'text', id: 't' }, tool('e', 'render_preview'), tool('f', 'run_script'), tool('g', 'run_script')];
    const rows = groupToolCards(items);
    expect(rows.map((r) => (r.kind === 'group' ? `${r.name}×${r.items.length}` : r.item.id))).toEqual(['render_preview×4', 't', 'e', 'run_script×2']);
    expect(rows[0]).toMatchObject({ id: 'g:a' });
    expect(groupImages((rows[0] as unknown as { items: never[] }).items)).toEqual(['p1', 'p2']);
    expect(groupState([tool('a', 'x'), tool('b', 'x', 'running')])).toBe('running');
    expect(groupState([tool('a', 'x'), tool('b', 'x', 'error')])).toBe('error');
    expect(groupState([tool('a', 'x'), tool('b', 'x')])).toBe('done');
    // One file without a picture among several looks is an answer; all of them failing is a failure.
    expect(groupState([tool('a', 'look_at_footage'), tool('b', 'look_at_footage', 'error')])).toBe('done');
    expect(groupState([tool('a', 'look_at_footage', 'error'), tool('b', 'look_at_footage', 'error')])).toBe('error');
    expect(wasStopped("The user doesn't want to proceed with this tool use. The tool use was rejected")).toBe(true);
    expect(wasStopped('{"ok":false,"error":"\"a.wav\" is sound only"}')).toBe(false);
  });
  it('sticks to the bottom only while you are there; scrolled up, new content never moves the view', () => {
    expect(atBottom({ scrollTop: 476, scrollHeight: 1000, clientHeight: 500 })).toBe(true);
    expect(atBottom({ scrollTop: 400, scrollHeight: 1000, clientHeight: 500 })).toBe(false);
    let s = STICK_START;
    expect(afterContent(s).scrollToBottom).toBe(true);
    s = afterScroll(s, { scrollTop: 100, scrollHeight: 1000, clientHeight: 500 });
    expect(s).toEqual({ stick: false, unseen: false });
    const r = afterContent(s);
    expect(r.scrollToBottom).toBe(false);
    expect(r.state).toEqual({ stick: false, unseen: true });
    // Streaming more text while scrolled up: still no jump.
    expect(afterContent(r.state).scrollToBottom).toBe(false);
    // Scrolling back down by hand sticks again and clears "New messages".
    expect(afterScroll(r.state, { scrollTop: 500, scrollHeight: 1000, clientHeight: 500 })).toEqual({ stick: true, unseen: false });
    // The button (or End) does too.
    expect(afterJump()).toEqual({ stick: true, unseen: false });
  });
  it('the panel state keeps approval cards by id and the mode from events', () => {
    const s0: ChatState = { items: [], working: false, sessionId: null, mode: 'default', access: 'web' };
    let s = reduceChat(s0, { type: 'event', event: { type: 'approval', id: 'ap1', tool: 'Bash', title: 'Run a command', detail: 'ls', always: true, state: 'waiting' } });
    s = reduceChat(s, { type: 'event', event: { type: 'approval', id: 'ap1', tool: 'Bash', title: '', detail: '', always: false, state: 'cancelled' } });
    expect(s.items).toEqual([expect.objectContaining({ kind: 'approval', id: 'ap1', title: 'Run a command', detail: 'ls', state: 'cancelled' })]);
    s = reduceChat(s, { type: 'event', event: { type: 'mode', mode: 'auto', access: 'full' } });
    expect(s).toMatchObject({ mode: 'auto', access: 'full' });
    expect(reduceChat(s, { type: 'clear' })).toMatchObject({ items: [], mode: 'auto', access: 'full' });
  });

  it('queued messages go in order; after Stop, an error or another project they come back to the box', () => {
    const msg = (id: string) => ({ id, text: id, attachments: [], mode: 'normal' as const, own: true });
    const base: ChatState = { items: [], working: true, sessionId: 's', mode: 'default', access: 'web' };
    const two = ['a', 'b'].reduce<ChatState>((s, id) => reduceChat(s, { type: 'queue', message: msg(id) }), base);
    expect(two.queue?.map((m) => m.id)).toEqual(['a', 'b']);
    // Claude is done: the queue stays, and the first one goes (the chat works again at once, so the second waits).
    const idle = reduceChat(reduceChat(two, { type: 'event', event: { type: 'done', sessionId: 's' } }), { type: 'event', event: { type: 'status', state: 'idle', sessionId: 's' } });
    expect(idle.queue).toHaveLength(2);
    const going = reduceChat(idle, { type: 'sending', id: 'a' });
    expect(going).toMatchObject({ working: true, queue: [{ id: 'b' }] });
    // It could not go: both come back, in order.
    expect(reduceChat(going, { type: 'notSent', message: msg('a') })).toMatchObject({ working: false, queue: [], returned: [{ id: 'a' }, { id: 'b' }] });
    // Refused because a turn runs: the chat still counts as working (Stop stays).
    expect(reduceChat(going, { type: 'notSent', message: msg('a'), busy: true }).working).toBe(true);
    for (const event of [{ type: 'done', sessionId: 's', stopped: true }, { type: 'error', message: 'no' }, { type: 'clear' }] as const) {
      const s = reduceChat(two, { type: 'event', event });
      expect(s.queue).toEqual([]);
      expect(s.returned?.map((m) => m.id)).toEqual(['a', 'b']);
      expect(reduceChat(s, { type: 'taken' }).returned).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------- markers

function commit(ed: Editor, c: ScriptCommit | null) {
  if (!c) throw new Error('nothing to commit');
  return ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion, viaImport: c.viaImport });
}

describe('markers: one note with two kinds', () => {
  it('a comment becomes a marker and back; nothing is lost', () => {
    const ed = basicEditor();
    run(ed, { type: 'addComment', comment: { id: 'n', clipId: 'c1', at: 10, end: 40, text: 'Hook here' } });
    run(ed, { type: 'setNoteKind', commentId: 'n', kind: 'marker' });
    expect(ed.doc.comments[0]).toMatchObject({ id: 'n', kind: 'marker', at: 10, end: 40, text: 'Hook here', author: USER });
    run(ed, { type: 'setMarkerColor', commentId: 'n', color: 'green' });
    run(ed, { type: 'setNoteKind', commentId: 'n', kind: 'comment' });
    expect(ed.doc.comments[0]).toMatchObject({ id: 'n', at: 10, end: 40, text: 'Hook here', color: 'green' });
    expect(ed.doc.comments[0].kind).toBeUndefined();
    expect(ed.history.at(-1)!.summary).toBe('Made a marker into a comment');
    // A marker has no open or resolved state; only markers have a color.
    run(ed, { type: 'setNoteKind', commentId: 'n', kind: 'marker' });
    expect(() => run(ed, { type: 'resolveComment', commentId: 'n' })).toThrow(/no open or resolved state/);
    run(ed, { type: 'addComment', comment: { id: 'q', clipId: 'c1', at: 20, text: 'Why?' } });
    expect(() => run(ed, { type: 'setMarkerColor', commentId: 'q', color: 'red' })).toThrow(/Only markers/);
    expect(() => run(ed, { type: 'setMarkerColor', commentId: 'n', color: 'pink' as never })).toThrow(/color/);
    expect(() => run(ed, { type: 'setNoteKind', commentId: 'n', kind: 'marker' })).toThrow(/already/);
  });
  it('agents convert only their own notes', () => {
    const ed = basicEditor();
    run(ed, { type: 'addComment', comment: { id: 'yours', clipId: 'c1', at: 10, text: 'Mine' } });
    expect(() => run(ed, { type: 'setNoteKind', commentId: 'yours', kind: 'marker' }, AGENT)).toThrow(/someone else wrote/);
    run(ed, { type: 'addComment', comment: { id: 'its', clipId: 'c1', at: 12, text: 'Note to self' } }, AGENT);
    run(ed, { type: 'setNoteKind', commentId: 'its', kind: 'marker' }, AGENT);
    expect(ed.doc.comments.find((c) => c.id === 'its')!.kind).toBe('marker');
  });
  it('old projects: every existing comment stays a comment; a damaged kind or color is refused', () => {
    const ed = basicEditor();
    run(ed, { type: 'addComment', comment: { id: 'old', clipId: 'c1', at: 10, text: 'From an older project' } });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    delete file.doc.comments[0].kind;
    const back = validateProjectFile(file);
    expect(back.doc.comments[0].kind).toBeUndefined();
    expect(personComments(back.doc.comments)).toHaveLength(1);
    expect(validateProjectFile({ ...file, doc: { ...file.doc, comments: [{ ...file.doc.comments[0], kind: 'comment' }] } }).doc.comments[0].kind).toBeUndefined();
    expect(() => validateProjectFile({ ...file, doc: { ...file.doc, comments: [{ ...file.doc.comments[0], kind: 'pin' }] } })).toThrow(/kind/);
    expect(() => validateProjectFile({ ...file, doc: { ...file.doc, comments: [{ ...file.doc.comments[0], kind: 'marker', color: 'pink' }] } })).toThrow(/color/);
    expect(file.schema).toBe(PROJECT_SCHEMA);
  });
  it('the agent API: addMarker, kinds on the comment calls, markers apart in read_project', async () => {
    const ed = basicEditor();
    run(ed, { type: 'addComment', comment: { id: 'todo', clipId: 'c1', at: 10, text: 'Fix the color' } });
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const m = (await s.call('addMarker', [{ at: '1s', name: 'Beat drop', color: 'purple' }])) as { kind: string; color: string; authorKind: string };
    expect(m).toMatchObject({ kind: 'marker', color: 'purple', text: 'Beat drop', authorKind: 'agent' });
    const q = (await s.call('comments.add', [{ at: '2s', text: 'Is this the take you want?' }])) as { id: string; kind: string };
    expect(q.kind).toBe('comment');
    await expect(s.call('comments.add', [{ at: '2s', text: 'x', color: 'red' }])).rejects.toThrow(/Only markers/);
    expect(((await s.call('comments.list', [])) as { kind: string }[]).map((c) => c.kind)).toEqual(['comment', 'comment']);
    expect(((await s.call('comments.list', [{ kind: 'marker' }])) as unknown[]).length).toBe(1);
    expect(((await s.call('comments.list', [{ kind: 'all' }])) as unknown[]).length).toBe(3);
    expect(await s.call('comments.setKind', [q.id, 'marker'])).toMatchObject({ kind: 'marker', color: 'yellow' });
    commit(ed, s.finish('Marked the beat drop'));
    const s2 = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const p = (await s2.call('project', [])) as { comments: { id: string; authorKind: string }[]; markers: unknown[] };
    expect(p.comments.map((c) => [c.id, c.authorKind])).toEqual([['todo', 'person']]);
    expect(p.markers).toHaveLength(2);
    await expect(s2.call('comments.resolve', [(p.markers[0] as { id: string }).id])).rejects.toThrow(/no open or resolved state/);
  });
  it('M: the marker goes on the selected clip, else the top picture clip; names count up', () => {
    const ed = basicEditor();
    expect(noteSpot(ed.doc, 60)).toEqual({ clipId: 'c1', at: 60 });
    expect(noteSpot(ed.doc, 9999)).toBeNull();
    expect(nextMarkerName(ed.doc)).toBe('Marker 1');
    run(ed, { type: 'addComment', comment: { id: 'm1', clipId: 'c1', at: 5, text: 'Marker 1', kind: 'marker' } });
    expect(nextMarkerName(ed.doc)).toBe('Marker 2');
  });
});

describe('open comments count only the person’s', () => {
  it('Claude’s own notes and markers are not to-dos: the count, the chips and the context say so', () => {
    const ed = basicEditor();
    run(ed, { type: 'addComment', comment: { id: 'p1', clipId: 'c1', at: 10, text: 'Trim this' } });
    run(ed, { type: 'addComment', comment: { id: 'a1', clipId: 'c1', at: 20, text: 'Shall I keep it?' } }, AGENT);
    run(ed, { type: 'addComment', comment: { id: 'm1', clipId: 'c1', at: 30, text: 'Beat', kind: 'marker' } });
    expect(personComments(ed.doc.comments).map((c) => c.id)).toEqual(['p1']);
    const ctx = turnContext(ed.toFile(), VIEW, [], { access: 'web', mode: 'default' });
    expect(ctx.chips).toContain('1 open comment');
    const data = JSON.parse(ctx.block.replace('<cutroom-context>', '').replace('</cutroom-context>', ''));
    expect(data.openComments.map((c: { id: string }) => c.id)).toEqual(['p1']);
    expect(data.markers).toEqual([expect.objectContaining({ id: 'm1', name: 'Beat' })]);
    expect(data.chat).toEqual({ access: 'Project and Cutroom tools', mode: 'default' });
    expect(ctx.foreignComments).toBe(1);
  });
});

describe('bug fixes', () => {
  it('workspace trust: the project folder’s own settings load only when the main process says it is trusted', async () => {
    let asked = '';
    const trusted = setup({ model: 'claude-opus-5-5', access: 'full' }, undefined, { projectTrust: async (d) => ((asked = d), true) });
    await trusted.chat.send('hi');
    expect(asked).toBe(trusted.projectDir);
    expect(trusted.calls[0].options.settingSources).toEqual(['user', 'project', 'local']);
    const not = setup({ model: 'claude-opus-5-5', access: 'full' }, undefined, { projectTrust: async () => false });
    await not.chat.send('hi');
    expect(not.calls[0].options.settingSources).toEqual(['user']);
    // Project and Cutroom tools never asks about trust and loads nothing.
    let web = false;
    const w = setup({ model: 'claude-opus-5-5', access: 'web' }, undefined, { projectTrust: async () => (web = true) });
    await w.chat.send('hi');
    expect(web).toBe(false);
    expect(w.calls[0].options).toMatchObject({ settingSources: [], strictMcpConfig: true, hasPreToolUseHook: true });
    expect(w.calls[0].tools?.length).toBeGreaterThan(0);
  });
  it('Bypass permissions only after its one-time warning; a resumed chat keeps it only then', async () => {
    let ok = false;
    const { chat, calls } = setup({ model: 'claude-opus-5-5', access: 'full' }, undefined, { bypassConfirmed: () => ok });
    expect(await chat.setMode('bypassPermissions')).toBe('default');
    ok = true;
    expect(await chat.setMode('bypassPermissions')).toBe('bypassPermissions');
    await chat.send('hi');
    expect(calls[0].options).toMatchObject({ permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true });
    const id = chat.currentSession!.id;
    chat.newSession();
    ok = false;
    await chat.resume(id);
    expect(chat.state.mode).toBe('default');
  });
  it('the scope holds in every mode: the hook refuses a built-in at Project and Cutroom tools, also in Bypass permissions', async () => {
    const { chat, calls, events } = setup({ model: 'claude-opus-5-5', access: 'web' }, undefined, { bypassConfirmed: () => true });
    await chat.setMode('bypassPermissions');
    await chat.send('[approve] list it');
    expect(calls[0].permissions?.[0]).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/not available with this access/) });
    expect(events.some((e) => e.type === 'approval')).toBe(false);
  });
  it('a chat goes on in another project: the same session, working in that project’s folder, with its own trust question', async () => {
    const asked: string[] = [];
    const { chat, calls, openProject, projectDir } = setup({ model: 'claude-opus-5-5', access: 'full' }, undefined, { projectTrust: async (d) => (asked.push(d), true) });
    await chat.send('hi');
    const first = chat.currentSession!;
    expect(first.cwd).toBe(projectDir);
    const other = mkdtempSync(join(base, 'other-'));
    openProject(join(other, 'Other.cutroom'));
    await chat.send('hi again');
    // Resumed by id from the other folder (Claude Code finds the transcript where it began).
    expect(calls[1].options.resume).toBe(first.id);
    expect(calls[1].options.cwd).toBe(other);
    const append = String((calls[1].options.systemPrompt as { append: string }).append);
    expect(append).toContain(`working in ${other}`);
    expect(append).toContain(CONTINUED_ELSEWHERE);
    expect(String((calls[0].options.systemPrompt as { append: string }).append)).not.toContain(CONTINUED_ELSEWHERE);
    // The session keeps the folder it began in (its transcript is there; the resume command uses it).
    expect(chat.currentSession).toEqual(first);
    expect(asked).toEqual([projectDir, other]);
    // Project and Cutroom tools: the chat's own empty folder, never a project folder.
    const web = setup({ model: 'claude-opus-5-5', access: 'web' });
    await web.chat.send('hi');
    web.openProject(join(other, 'Other.cutroom'));
    await web.chat.send('hi again');
    expect(web.calls[1].options.cwd).toBe(web.calls[0].options.cwd);
    expect(String(web.calls[1].options.cwd)).toContain(join(web.dataDir, 'chat'));
  });
  it('opening a project reopens its last chat; one without gets a new chat; a chat picked in another project becomes its last', async () => {
    const t = setup({ model: 'claude-opus-5-5', access: 'web' });
    const a = join(t.projectDir, 'Trip.cutroom');
    const b = join(mkdtempSync(join(base, 'b-')), 'B.cutroom');
    const open = async (p: string) => {
      t.openProject(p);
      return t.chat.openProject(p);
    };
    const afterLastClear = () => t.events.slice(t.events.map((e) => e.type).lastIndexOf('clear'));
    expect(await open(a)).toBe('new');
    await t.chat.send('hello from A');
    const sa = t.chat.currentSession!.id;
    // B has no chat yet: a new one (the panel is cleared).
    expect(await open(b)).toBe('new');
    expect(t.chat.currentSession).toBeNull();
    expect(t.events.at(-1)).toEqual({ type: 'status', state: 'idle', sessionId: null });
    await t.chat.send('hello from B');
    const sb = t.chat.currentSession!.id;
    expect(sb).not.toBe(sa);
    // Back to A: A's chat, its messages shown again, and the quiet line.
    expect(await open(a)).toBe('continued');
    expect(t.chat.currentSession!.id).toBe(sa);
    expect(afterLastClear().some((e) => e.type === 'user' && e.text === 'hello from A')).toBe(true);
    expect(t.events.at(-1)).toEqual({ type: 'opened', continued: true });
    // In B, pick A's chat from the list: it is B's last chat now, and stays when A and B are reopened.
    expect(await open(b)).toBe('continued');
    expect(t.chat.currentSession!.id).toBe(sb);
    expect(await t.chat.resume(sa)).toBe(true);
    expect(await open(a)).toBe('continued');
    const clears = t.events.filter((e) => e.type === 'clear').length;
    expect(await open(b)).toBe('continued');
    expect(t.chat.currentSession!.id).toBe(sa);
    // The same chat was open already: nothing is cleared or shown again.
    expect(t.events.filter((e) => e.type === 'clear').length).toBe(clears);
    // A turn in B keeps it B's last chat (and A's).
    await t.chat.send('now in B');
    expect(t.calls.at(-1)!.options.resume).toBe(sa);
    const saved = JSON.parse(readFileSync(join(t.dataDir, 'chat-last-session.json'), 'utf8')) as { entries: { project: string; session: string }[] };
    expect(saved.entries.map((e) => [e.project, e.session])).toEqual([[b, sa], [a, sa]]);
    // A new project starts with a new chat.
    expect(await t.chat.openProject(null)).toBe('new');
    expect(t.chat.currentSession).toBeNull();
  });
  it('a last chat whose session is gone: a new chat, and it is forgotten', async () => {
    const t = setup({ model: 'claude-opus-5-5', access: 'web' });
    const c = join(t.projectDir, 'Trip.cutroom');
    writeFileSync(join(t.dataDir, 'chat-last-session.json'), JSON.stringify({ v: 1, entries: [{ project: c, session: 'gone-session', at: '' }] }));
    // Not in Cutroom's list of chats either.
    t.openProject(c);
    expect(await t.chat.openProject(c)).toBe('new');
    expect(t.chat.currentSession).toBeNull();
    expect(JSON.parse(readFileSync(join(t.dataDir, 'chat-last-session.json'), 'utf8')).entries).toEqual([]);
    // In the list, but its transcript is gone (the SDK no longer finds it).
    writeFileSync(join(t.dataDir, 'chat-sessions.json'), JSON.stringify([{ id: 'deleted-session', cwd: t.projectDir, title: 'Old', updatedAt: new Date().toISOString() }]));
    writeFileSync(join(t.dataDir, 'chat-last-session.json'), JSON.stringify({ v: 1, entries: [{ project: c, session: 'deleted-session', at: '' }] }));
    expect(await t.chat.openProject(c)).toBe('new');
    expect(JSON.parse(readFileSync(join(t.dataDir, 'chat-last-session.json'), 'utf8')).entries).toEqual([]);
  });
  it('opening a project while Claude works stops that turn first', async () => {
    const t = setup({ model: 'claude-opus-5-5', access: 'web' });
    const sending = t.chat.send('[slow] think');
    await new Promise((r) => setTimeout(r, 50));
    expect(t.chat.busy).toBe(true);
    expect(await t.chat.openProject(join(t.projectDir, 'Trip.cutroom'))).toBe('continued');
    expect(t.chat.busy).toBe(false);
    await sending;
  });
  it('the chat’s server has its own name, and older chats’ tool names still read', () => {
    expect(bareToolName('mcp__cutroom_chat__run_script')).toBe('run_script');
    expect(bareToolName('mcp__cutroom__run_script')).toBe('run_script');
    expect(bareToolName('mcp__github__x')).toBe('mcp__github__x');
  });
  it('downloads: every private or reserved address is blocked, also behind a name that resolves to one (no rebinding)', async () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '0.0.0.0', '::1', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '::127.0.0.1', '64:ff9b::7f00:1', 'not-an-ip']) expect(blockedAddress(a), a).toBe(true);
    for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111']) expect(blockedAddress(a), a).toBe(false);
    for (const bad of ['https://localhost./a.png', 'https://127.0.0.1./a.png', 'https://[::ffff:7f00:1]/a.png', 'https://[64:ff9b::a00:1]/a.png', 'https://169.254.169.254/a.png', 'https://0x7f000001/a.png']) expect(() => checkDownloadUrl(bad), bad).toThrow();
    const lookup = (addrs: string[]) =>
      new Promise<string>((resolve) =>
        makeSafeLookup((_h, _o, cb) => cb(null, addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))))('files.example.com', {}, (err, address) => resolve(err ? `refused: ${err.message}` : String(address))),
      );
    expect(await lookup(['93.184.216.34'])).toBe('93.184.216.34');
    expect(await lookup(['93.184.216.34', '10.0.0.5'])).toMatch(/refused/);
    expect(await lookup(['::ffff:192.168.0.1'])).toMatch(/refused/);
  });
  it('comments.list({ by: "person" }): the person’s to-dos, not Claude’s own questions', async () => {
    const ed = basicEditor();
    run(ed, { type: 'addComment', comment: { id: 'p', clipId: 'c1', at: 10, text: 'Trim' } });
    run(ed, { type: 'addComment', comment: { id: 'a', clipId: 'c1', at: 20, text: 'Keep?' } }, AGENT);
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    expect(((await s.call('comments.list', [{ by: 'person' }])) as { id: string }[]).map((c) => c.id)).toEqual(['p']);
    expect(((await s.call('comments.list', [{ by: 'agent' }])) as { id: string }[]).map((c) => c.id)).toEqual(['a']);
    await expect(s.call('comments.list', [{ by: 'someone' }])).rejects.toThrow(/by must be/);
  });
});

describe('stop and result codes (a reported bug)', () => {
  it('words Claude Code result codes plainly and never shows the raw code', async () => {
    const { resultErrorText } = await import('../../src/agent/chat');
    expect(resultErrorText('error_during_execution')).not.toContain('error_during_execution');
    expect(resultErrorText('error_max_turns')).toContain('step limit');
    expect(resultErrorText('Something else')).toBe('Claude stopped: Something else');
  });
});
