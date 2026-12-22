import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AgentKeyStore, INTERNAL_KEY_ID, KEYS_FILE, LEGACY_KEY_ID, cleanKeyName } from '../../src/agent/agentKeys';
import { startMcpHttpServer } from '../../src/agent/mcpHttp';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { agentSnippet, MASK } from '../../src/shared/agentSnippets';
import { CommandError } from '../../src/core';
import { newProjectEditor } from './helpers';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'cutroom-keys-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const LEGACY = 'legacy-token-0123456789abcdefghijklmnop';
const INTERNAL = 'internal-token-0123456789abcdefghijklmn';

describe('one key per agent', () => {
  it('a new install has no older key; an older install keeps its token as "Key from an earlier version"', async () => {
    const fresh = new AgentKeyStore(tmp(), () => INTERNAL);
    await fresh.load(null);
    expect(fresh.list()).toEqual([]);
    const dir = tmp();
    const store = new AgentKeyStore(dir, () => INTERNAL);
    await store.load(LEGACY);
    expect(store.list()).toEqual([{ id: LEGACY_KEY_ID, name: 'Key from an earlier version', client: 'legacy', createdAt: expect.any(String) }]);
    const k = await store.create('  My Codex\u202E ', 'codex');
    expect(k).toMatchObject({ name: 'My Codex', client: 'codex' });
    expect(JSON.stringify(store.list())).not.toContain(store.token(k.id)!); // the list never carries keys
    expect(statSync(join(dir, KEYS_FILE)).mode & 0o777).toBe(0o600);
    // It survives a restart (and a second migration offer is ignored: the file exists now).
    const again = new AgentKeyStore(dir, () => INTERNAL);
    await again.load('another-token-0123456789abcdefghijklmnop');
    expect(again.list().map((x) => x.id)).toEqual([LEGACY_KEY_ID, k.id]);
    expect(again.match('Bearer another-token-0123456789abcdefghijklmnop')).toBeNull();
    await expect(store.create('', 'codex')).rejects.toThrow(/name/);
    await expect(store.create('x', 'evil')).rejects.toThrow(/Unknown/);
    expect(cleanKeyName('a'.repeat(80))).toHaveLength(40);
  });

  it('matches a request to its key (every key compared), a revoked key stops at once, and the local command keeps its own key', async () => {
    const dir = tmp();
    const store = new AgentKeyStore(dir, () => INTERNAL);
    await store.load(LEGACY);
    const a = await store.create('Claude Code', 'claude-code');
    const b = await store.create('Cursor', 'cursor');
    expect(store.match(`Bearer ${store.token(a.id)}`)).toBe(a.id);
    expect(store.match(`Bearer ${store.token(b.id)}`)).toBe(b.id);
    expect(store.match(`Bearer ${LEGACY}`)).toBe(LEGACY_KEY_ID);
    expect(store.match(`Bearer ${INTERNAL}`)).toBe(INTERNAL_KEY_ID);
    for (const bad of [undefined, '', 'Bearer', `Bearer ${LEGACY}x`, `Basic ${LEGACY}`, `bearer ${LEGACY}`]) expect(store.match(bad)).toBeNull();
    expect(await store.revoke(a.id)).toBe(true);
    expect(store.match(`Bearer ${store.token(b.id)}`)).toBe(b.id);
    expect(await store.revoke(LEGACY_KEY_ID)).toBe(true);
    expect(store.match(`Bearer ${LEGACY}`)).toBeNull();
    // Revoking every listed key never breaks the local `cutroom mcp` command.
    expect(store.match(`Bearer ${INTERNAL}`)).toBe(INTERNAL_KEY_ID);
    expect(store.list().map((k) => k.id)).toEqual([b.id]);
    expect(JSON.parse(readFileSync(join(dir, KEYS_FILE), 'utf8')).legacy).toBeNull();
  });

  it('the MCP server takes each key, closes a revoked key\'s connections, and reports live status per key', async () => {
    const store = new AgentKeyStore(tmp(), () => INTERNAL);
    await store.load(null);
    const a = await store.create('Claude Code', 'claude-code');
    const b = await store.create('Codex', 'codex');
    const host = new EditorHost(newProjectEditor());
    const service = new AgentService(host, { workerPath: '' });
    const server = await startMcpHttpServer({
      authorize: (h) => store.match(h),
      port: 0,
      envFor: () => ({ service, fps: async () => 30, preview: async () => { throw new CommandError('no'); } }),
    });
    const connect = async (key: string, name: string) => {
      const c = new Client({ name, version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
      return c;
    };
    const ca = await connect(store.token(a.id)!, 'claude-code');
    const cb = await connect(store.token(b.id)!, 'codex');
    expect(server.keyActivity()[a.id]).toMatchObject({ sessions: 1, client: 'Claude Code' });
    expect(server.keyActivity()[b.id]).toMatchObject({ sessions: 1 });
    await store.revoke(a.id);
    server.closeKey(a.id);
    expect(server.keyActivity()[a.id]).toBeUndefined();
    await expect(ca.callTool({ name: 'api_docs', arguments: {} })).rejects.toThrow();
    // The other agent keeps working.
    expect(((await cb.callTool({ name: 'api_docs', arguments: {} })) as { content: { text: string }[] }).content[0].text).toContain('cutroom');
    // And the revoked key cannot connect again.
    await expect(connect(store.token(b.id)!.replace(/.$/, 'x'), 'x')).rejects.toThrow();
    await cb.close();
    await server.close();
  });

  it('setup snippets: Claude Code command, Codex config.toml with the key in an environment variable, masked until shown', () => {
    const url = 'http://127.0.0.1:5000/mcp';
    expect(agentSnippet('claude-code', url, 'K')).toBe('claude mcp add --transport http cutroom http://127.0.0.1:5000/mcp --header "Authorization: Bearer K"');
    expect(agentSnippet('codex', url, 'K')).toContain('[mcp_servers.cutroom]\nurl = "http://127.0.0.1:5000/mcp"\nbearer_token_env_var = "CUTROOM_TOKEN"');
    expect(agentSnippet('codex', url, 'K')).toContain('export CUTROOM_TOKEN="K"');
    expect(JSON.parse(agentSnippet('cursor', url, 'K'))).toEqual({ mcpServers: { cutroom: { url, headers: { Authorization: 'Bearer K' } } } });
    expect(agentSnippet('other', url, MASK)).not.toMatch(/Bearer [A-Za-z0-9_-]{20}/);
  });
});
