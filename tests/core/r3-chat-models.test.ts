/**
 * The chat's live model list (agent/chatModels.ts) with a mocked SDK (no model is ever called),
 * the default model and mode in settings, the mode new chats start in, and the help text's tiny markup.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ChatModelCatalog, MODELS_MAX_AGE_MS, readModelsWithSdk, toOptions, type SdkModelInfo } from '../../src/agent/chatModels';
import { ChatManager, type ChatRunSettings } from '../../src/agent/chat';
import { createMockSdk, type MockCall } from '../../src/agent/chatMock';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { CommandError } from '../../src/core';
import type { ChatEvent } from '../../src/shared/chat';
import { CHAT_MODELS, DEFAULT_SETTINGS, applySettingsChange, cleanSettings } from '../../src/shared/settings';
import { splitModels } from '../../src/renderer/src/chatModels';
import { parseMarks, plainMarks } from '../../src/renderer/src/marks';
import { newProjectEditor } from './helpers';

const base = mkdtempSync(join(tmpdir(), 'cutroom-models-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const file = () => join(base, `models-${++n}.json`);

const ROWS: SdkModelInfo[] = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 for your account', resolvedModel: 'claude-opus-5-5' },
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Most capable' },
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Fast' },
];

describe('the live model list', () => {
  it('a new model the account gets appears after the daily read; the list is kept in the data folder', async () => {
    let rows = ROWS;
    let reads = 0;
    let now = Date.parse('2026-12-21T10:00:00Z');
    const f = file();
    const cat = new ChatModelCatalog({ file: f, read: async () => (reads++, rows), now: () => now });
    // Never read on this computer: the built-in list.
    expect((await cat.current()).source).toBe('builtin');
    expect((await cat.current()).models).toEqual(CHAT_MODELS);
    const first = await cat.refresh();
    expect(first.source).toBe('live');
    expect(first.models.map((m) => m.id)).toEqual(['default', 'claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(first.models[0]).toMatchObject({ label: 'Default (recommended)', description: 'Opus 5.5 for your account', resolved: 'claude-opus-5-5' });
    // A newer model arrives; within a day the list is not read again.
    rows = [...ROWS, { value: 'claude-opus-6', displayName: 'Opus 6', description: 'Newest' }];
    now += 3600_000;
    expect((await cat.refresh()).models.map((m) => m.id)).not.toContain('claude-opus-6');
    expect(reads).toBe(1);
    now += MODELS_MAX_AGE_MS;
    const later = await cat.refresh();
    expect(reads).toBe(2);
    expect(later.models.map((m) => m.label)).toContain('Opus 6');
    // Kept on disk: a new app start sees it at once, as the cache.
    const saved = JSON.parse(readFileSync(f, 'utf8')) as { models: { id: string }[] };
    expect(saved.models.map((m) => m.id)).toContain('claude-opus-6');
    const again = new ChatModelCatalog({ file: f, read: async () => rows, now: () => now });
    expect((await again.current()).source).toBe('cache');
  });

  it('a pinned model the account no longer has falls back to the default, with a note; the default is left to Claude Code', async () => {
    const cat = new ChatModelCatalog({ file: file(), read: async () => ROWS });
    await cat.refresh();
    expect(await cat.resolve('default')).toEqual({});
    expect(await cat.resolve('claude-sonnet-5-5')).toEqual({ model: 'claude-sonnet-5-5' });
    // A pinned full id that an alias row stands for is still offered.
    expect(await cat.resolve('claude-opus-5-5')).toEqual({ model: 'claude-opus-5-5' });
    const gone = await cat.resolve('claude-haiku-5-5');
    expect(gone.model).toBeUndefined();
    expect(gone.note).toBe('Claude Haiku 5.5 is no longer offered for your account, so this chat uses Default. Pick another model in the composer or in Settings > Agents.');
  });

  it('offline or logged out: the kept list, else the built-in one (and a pinned pick is tried as it is)', async () => {
    const f = file();
    writeFileSync(f, JSON.stringify({ fetchedAt: '2026-12-01T00:00:00.000Z', models: [{ id: 'default', label: 'Default (recommended)' }, { id: 'claude-opus-6', label: 'Opus 6' }] }));
    const offline = async (): Promise<SdkModelInfo[]> => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    const cached = new ChatModelCatalog({ file: f, read: offline });
    const r = await cached.refresh();
    expect(r.source).toBe('cache');
    expect(r.models.map((m) => m.id)).toEqual(['default', 'claude-opus-6']);
    const fresh = new ChatModelCatalog({ file: file(), read: offline });
    expect(await fresh.refresh()).toEqual({ models: CHAT_MODELS, source: 'builtin' });
    expect(await fresh.resolve('claude-opus-5-5')).toEqual({ model: 'claude-opus-5-5' });
    // A broken cache file is ignored.
    const bad = file();
    writeFileSync(bad, '{not json');
    expect((await new ChatModelCatalog({ file: bad, read: offline }).current()).source).toBe('builtin');
  });

  it('the SDK rows are cleaned: bad ids dropped, each once, "default" first', () => {
    const rows = [{ value: 'claude-x', displayName: 'X' }, { value: 'default', displayName: '' }, { value: 'bad id' }, { value: 'claude-x' }, { value: 42 } as unknown as SdkModelInfo];
    expect(toOptions(rows)).toEqual([
      { id: 'default', label: 'default' },
      { id: 'claude-x', label: 'X' },
    ]);
  });

  it('reads the list from a session that sends no message, and closes it', async () => {
    const seen: { options?: Record<string, unknown>; sent: number; closed: boolean } = { sent: 0, closed: false };
    const sdk = {
      query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
        seen.options = options;
        // Read the prompt stream as the SDK would: it must end without a message once the read is done.
        void (async () => {
          for await (const _m of prompt) seen.sent += 1;
        })();
        return { supportedModels: async () => ROWS, close: () => (seen.closed = true) };
      },
    };
    expect(await readModelsWithSdk(sdk, { cwd: '/tmp/x' })).toEqual(ROWS);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toMatchObject({ sent: 0, closed: true });
    expect(seen.options).toMatchObject({ cwd: '/tmp/x', settingSources: [], strictMcpConfig: true, tools: [] });
    // An SDK that hangs is given up.
    const slow = { query: () => ({ supportedModels: () => new Promise<SdkModelInfo[]>(() => undefined) }) };
    await expect(readModelsWithSdk(slow, { cwd: '/tmp/x', timeoutMs: 20 })).rejects.toThrow(/too long/);
  });
});

describe('settings: the default model and mode', () => {
  it('new people follow the recommended model; settings from before the live list do too; a pick stays pinned', () => {
    expect(DEFAULT_SETTINGS.chat).toEqual({ model: 'default', access: 'web', defaultMode: 'default' });
    // Saved before (no default mode yet): Opus 5.5 was the fixed default.
    expect(cleanSettings({ chat: { model: 'claude-opus-5-5', access: 'web' } }).chat.model).toBe('default');
    expect(cleanSettings({ chat: { model: 'claude-sonnet-5-5', access: 'web' } }).chat.model).toBe('claude-sonnet-5-5');
    // Picked now: pinned.
    const pinned = applySettingsChange(DEFAULT_SETTINGS, { chat: { model: 'claude-opus-5-5' } });
    expect(pinned.chat.model).toBe('claude-opus-5-5');
    expect(cleanSettings(JSON.parse(JSON.stringify(pinned))).chat.model).toBe('claude-opus-5-5');
  });

  it('the default mode: any SDK mode, but the page never turns Bypass permissions on (the main process does, after its warning)', () => {
    const accept = applySettingsChange(DEFAULT_SETTINGS, { chat: { defaultMode: 'acceptEdits' } });
    expect(accept.chat.defaultMode).toBe('acceptEdits');
    expect(applySettingsChange(accept, { chat: { defaultMode: 'bypassPermissions' } }).chat.defaultMode).toBe('acceptEdits');
    expect(applySettingsChange(accept, { chat: { defaultMode: 'nope' } }).chat.defaultMode).toBe('acceptEdits');
    // A model change from the page keeps the mode.
    expect(applySettingsChange(accept, { chat: { model: 'claude-sonnet-5-5' } }).chat.defaultMode).toBe('acceptEdits');
    // Written by the main process (after the warning), it loads.
    expect(cleanSettings({ chat: { model: 'default', defaultMode: 'bypassPermissions' } }).chat.defaultMode).toBe('bypassPermissions');
  });
});

describe('the chat: default mode and model', () => {
  function setup(settings: ChatRunSettings, extra: { bypassConfirmed?(): boolean; resolveModel?(m: string): Promise<{ model?: string; note?: string }> } = {}) {
    const dataDir = mkdtempSync(join(base, 'chat-'));
    const ed = newProjectEditor();
    const host = new EditorHost(ed);
    const service = new AgentService(host, { workerPath: '/nonexistent' });
    const events: ChatEvent[] = [];
    const calls: MockCall[] = [];
    const chat = new ChatManager({
      dataDir,
      settings: () => settings,
      snapshot: () => host.snapshot(),
      emit: (e) => events.push(e),
      loadSdk: async () => createMockSdk(calls),
      toolEnv: (author) => ({ service, author, fps: async () => 30, preview: async () => { throw new CommandError('none'); } }),
      ...extra,
    });
    return { chat, events, calls };
  }

  it('new chats start in Settings’ default mode; a chat can still switch; Bypass only once confirmed', async () => {
    const s: ChatRunSettings = { model: 'default', defaultMode: 'acceptEdits' };
    const { chat, calls } = setup(s);
    expect(chat.state.mode).toBe('acceptEdits');
    await chat.send('hello');
    expect(calls[0].options.permissionMode).toBe('acceptEdits');
    await chat.setMode('plan');
    expect(chat.state.mode).toBe('plan');
    chat.newSession();
    expect(chat.state.mode).toBe('acceptEdits');
    s.defaultMode = 'bypassPermissions';
    chat.newSession();
    expect(chat.state.mode).toBe('default');
    let ok = false;
    const b = setup({ model: 'default', defaultMode: 'bypassPermissions' }, { bypassConfirmed: () => ok });
    expect(b.chat.state.mode).toBe('default');
    ok = true;
    b.chat.newSession();
    expect(b.chat.state.mode).toBe('bypassPermissions');
  });

  it('the default model is left to Claude Code; a pick that left the list falls back with one quiet note', async () => {
    const s: ChatRunSettings = { model: 'default' };
    const cat = new ChatModelCatalog({ file: file(), read: async () => ROWS });
    await cat.refresh();
    const { chat, calls, events } = setup(s, { resolveModel: (m) => cat.resolve(m) });
    await chat.send('one');
    expect(calls[0].options).not.toHaveProperty('model');
    s.model = 'claude-sonnet-5-5';
    await chat.send('two');
    expect(calls[1].options.model).toBe('claude-sonnet-5-5');
    s.model = 'claude-haiku-5-5';
    await chat.send('three');
    await chat.send('four');
    expect(calls[2].options).not.toHaveProperty('model');
    const notes = events.filter((e) => e.type === 'notice' && /no longer offered/.test(e.text));
    expect(notes).toHaveLength(1);
  });
});

describe('help text markup', () => {
  it('**bold** and `code` only; anything else (and an unclosed mark) is text', () => {
    expect(parseMarks('Claude can run **terminal commands** at `http://127.0.0.1:1/mcp`.')).toEqual([
      { kind: 'text', text: 'Claude can run ' },
      { kind: 'bold', text: 'terminal commands' },
      { kind: 'text', text: ' at ' },
      { kind: 'code', text: 'http://127.0.0.1:1/mcp' },
      { kind: 'text', text: '.' },
    ]);
    expect(parseMarks('<b>x</b> *y* **open')).toEqual([{ kind: 'text', text: '<b>x</b> *y* **open' }]);
    expect(parseMarks('a ` b')).toEqual([{ kind: 'text', text: 'a ` b' }]);
    expect(plainMarks('Press `Shift+Tab` for **modes**')).toBe('Press Shift+Tab for modes');
  });
});

describe('the picker lists older versions apart', () => {
  const opts = (...labels: string[]) => labels.map((label) => ({ id: label.toLowerCase().replace(/\W+/g, '-'), label }));
  const names = (list: { label: string }[]) => list.map((m) => m.label);
  it('keeps the newest of each family and everything with no version, in the order given', () => {
    const { newest, older } = splitModels(opts('Default (recommended)', 'Fable 5.2', 'Haiku 5.5', 'Opus 5.5', 'Haiku 4.5', 'Opus 5', 'Opus 4.8', 'My gateway model'));
    expect(names(newest)).toEqual(['Default (recommended)', 'Fable 5.2', 'Haiku 5.5', 'Opus 5.5', 'My gateway model']);
    expect(names(older)).toEqual(['Haiku 4.5', 'Opus 5', 'Opus 4.8']);
  });
  it('compares versions as numbers, with or without "Claude", and keeps two rows of the newest version', () => {
    const { newest, older } = splitModels(opts('Claude Opus 4.9', 'Opus 4.10', 'Opus 4.10 (1M context)'));
    expect(names(newest)).toEqual(['Opus 4.10', 'Opus 4.10 (1M context)']);
    expect(names(older)).toEqual(['Claude Opus 4.9']);
  });
  it('the built-in list has no older versions', () => {
    expect(splitModels(CHAT_MODELS).older).toEqual([]);
  });
});
