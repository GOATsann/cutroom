import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { startMcpHttpServer, type McpHttpServer } from '../../src/agent/mcpHttp';
import { agentName } from '../../src/agent/tools';
import { CommandError } from '../../src/core';
import { media, newProjectEditor, run } from './helpers';
import { agentSnippet, cursorStdioSnippet, stdioLaunch } from '../../src/shared/agentSnippets';
import { buildSandboxWorker } from './workerBuild';

let workerPath = '';
let cleanup = () => {};
let server: McpHttpServer;
const ended: string[] = [];
let host: EditorHost;
const TOKEN = 'test-token-0123456789abcdef';

beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  run(ed, { type: 'addComment', comment: { id: 'k_user', clipId: 'c1', at: 20, text: 'Keep this shot' } });
  host = new EditorHost(ed);
  const service = new AgentService(host, { workerPath });
  server = await startMcpHttpServer({
    token: TOKEN,
    port: 0,
    onSessionEnd: (owner) => ended.push(owner),
    envFor: () => ({
      service,
      fps: async () => 30,
      preview: async () => {
        throw new CommandError('No renders in this test.');
      },
    }),
  });
});
afterAll(async () => {
  await server?.close();
  cleanup();
});

async function connect(name: string, token = TOKEN) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

function textOf(r: unknown): string {
  return ((r as { content: { type: string; text: string }[] }).content.find((c) => c.type === 'text') ?? { text: '' }).text;
}

describe('MCP over Streamable HTTP', () => {
  it('lists the tools (code mode, make_animation and open_skill) and runs a script under the client name from initialize', async () => {
    const client = await connect('claude-code');
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['api_docs', 'look_at_footage', 'make_animation', 'open_skill', 'read_project', 'render_preview', 'run_script', 'wait_for_animation', 'write_feedback']);
    const p = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
    expect(p.clips[0].id).toBe('c1');
    const docs = textOf(await client.callTool({ name: 'api_docs', arguments: {} }));
    expect(docs).toContain('cutroom.split(');
    // A forged author in the arguments is ignored: identity comes from the connection.
    const r = await client.callTool({ name: 'run_script', arguments: { version: p.version, code: `await cutroom.addText({ text: 'Hi', start: 0 });`, description: 'Added a caption', author: { kind: 'user', name: 'You' } } });
    expect(JSON.parse(textOf(r))).toMatchObject({ ok: true, version: `p_test:${Number(p.version.split(':')[1]) + 1}` });
    const last = host.editor.history.at(-1)!;
    expect(last.author).toMatchObject({ kind: 'agent', name: 'Claude Code' });
    expect(last.author.session).toMatch(/^mcp-[0-9a-f-]{8}$/);
    expect(host.editor.doc.clips.find((c) => c.text === 'Hi')!.editedBy.name).toBe('Claude Code');
    // A stale script is refused with a clear message.
    const stale = await client.callTool({ name: 'run_script', arguments: { version: p.version, code: `await cutroom.remove('c1');` } });
    expect(stale.isError).toBe(true);
    expect(JSON.parse(textOf(stale))).toMatchObject({ ok: false, stale: true });
    await client.close();
  });

  it('Cursor\'s snippet, read as Cursor reads mcp.json (url + headers), connects to this server', async () => {
    const cfg = JSON.parse(agentSnippet('cursor', server.url, TOKEN)) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    const entry = cfg.mcpServers.cutroom;
    expect(Object.keys(entry).sort()).toEqual(['headers', 'url']);
    const client = new Client({ name: 'cursor-vscode', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('run_script');
    await client.close();
    // A wrong key in the same format is refused.
    const bad = new Client({ name: 'cursor-vscode', version: '1.0.0' });
    await expect(bad.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: { Authorization: 'Bearer nope' } } }))).rejects.toThrow();
    // The local format: command and args, no key in it.
    const local = JSON.parse(cursorStdioSnippet(stdioLaunch('/x/bin/cutroom.mjs', '/p/project.cutroom.json')));
    expect(local).toEqual({ mcpServers: { cutroom: { command: 'node', args: ['/x/bin/cutroom.mjs', 'mcp', '--project', '/p/project.cutroom.json'] } } });
  });

  it('two connections are two identities', async () => {
    const a = await connect('agent-one');
    const b = await connect('Other Agent');
    const v = JSON.parse(textOf(await a.callTool({ name: 'read_project', arguments: {} }))).version;
    await a.callTool({ name: 'run_script', arguments: { version: v, code: `await cutroom.setAudio('c1', { volume: 0.9 });` } });
    expect(host.editor.history.at(-1)!.author.name).toBe('agent-one');
    const v2 = JSON.parse(textOf(await b.callTool({ name: 'read_project', arguments: {} }))).version;
    await b.callTool({ name: 'run_script', arguments: { version: v2, code: `await cutroom.setAudio('c1', { volume: 0.8 });` } });
    expect(host.editor.history.at(-1)!.author.name).toBe('Other Agent');
    await a.close();
    await b.close();
  });

  it("an agent over HTTP cannot delete or change a person's comment, only resolve it; its own it may delete", async () => {
    const client = await connect('cleaner');
    const read = async () => JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
    const del = await client.callTool({ name: 'run_script', arguments: { version: (await read()).version, code: `await cutroom.comments.remove('k_user');` } });
    expect(del.isError).toBe(true);
    expect(JSON.parse(textOf(del)).error).toMatch(/cannot change or delete comments someone else wrote/);
    const edit = await client.callTool({ name: 'run_script', arguments: { version: (await read()).version, code: `await cutroom.comments.edit('k_user', 'Cut this shot');` } });
    expect(edit.isError).toBe(true);
    expect(host.editor.doc.comments.find((c) => c.id === 'k_user')!.text).toBe('Keep this shot');
    // Its own comment it may delete.
    const add = JSON.parse(textOf(await client.callTool({ name: 'run_script', arguments: { version: (await read()).version, code: `return (await cutroom.comments.add({ at: 40, text: 'temp note' })).id;` } })));
    expect(add.ok).toBe(true);
    const mine = await client.callTool({ name: 'run_script', arguments: { version: (await read()).version, code: `await cutroom.comments.remove('${add.result}');` } });
    expect(JSON.parse(textOf(mine)).ok).toBe(true);
    // Resolving the person's comment with a reply is allowed.
    const res = await client.callTool({ name: 'run_script', arguments: { version: (await read()).version, code: `await cutroom.comments.resolve('k_user', 'Kept it.');` } });
    expect(JSON.parse(textOf(res)).ok).toBe(true);
    expect(host.editor.doc.archivedComments.at(-1)).toMatchObject({ reason: 'resolved', note: 'Kept it.' });
    await client.close();
  });

  it('a connection that ends stops its media jobs (its owner is reported)', async () => {
    const client = new Client({ name: 'leaver', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } });
    await client.connect(transport);
    const sid = transport.sessionId!;
    await transport.terminateSession();
    await client.close();
    expect(ended).toContain(`mcp:${sid}`);
  });

  it('refuses a wrong token, browser origins, other hosts and other paths', async () => {
    await expect(connect('x', 'wrong-token')).rejects.toThrow();
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };
    const post = (headers: Record<string, string>, path = '/mcp') =>
      fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(init) });
    expect((await post({})).status).toBe(401);
    expect((await post({ Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ Authorization: `Bearer ${TOKEN}`, Origin: 'null' })).status).toBe(403);
    expect((await post({ Authorization: `Bearer ${TOKEN}` }, '/other')).status).toBe(404);
    expect((await post({ Authorization: `Bearer ${TOKEN}${TOKEN}` })).status).toBe(401);
    // A forged session id gets nowhere.
    expect((await post({ Authorization: `Bearer ${TOKEN}`, 'mcp-session-id': 'not-a-session' })).status).toBe(404);
  });

  it('refuses a Host header that is not the loopback address (DNS rebinding)', async () => {
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: '/mcp', method: 'POST', headers: { Host: `evil.example:${server.port}`, Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end('{}');
    });
    expect(status).toBe(403);
  });

  it('cleans up agent names', () => {
    expect(agentName('claude-code')).toBe('Claude Code');
    expect(agentName('my‮agent\u0007')).toBe('myagent');
    expect(agentName('')).toBe('Agent');
    expect(agentName(undefined)).toBe('Agent');
    expect(agentName('x'.repeat(100))).toHaveLength(40);
  });
});
