import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Author } from '../core';
import { createMcpServer } from './mcpServer';
import { agentName, feedbackOn, skillsOf, type ToolEnv } from './tools';

/**
 * Cutroom's MCP server over Streamable HTTP, for agents outside the app.
 * - Listens on 127.0.0.1 only.
 * - Every request needs the install's bearer token (compared in constant time).
 * - The Host header must be this loopback address and port, and browser
 *   requests (anything with an Origin header) are refused, so a web page
 *   cannot drive it even through DNS rebinding.
 * - Each connection is its own MCP session; its identity (shown on every edit)
 *   is the client name from MCP initialize.
 */

export interface McpHttpOptions {
  /** The one install token (older setups and tests). Give this or `authorize`. */
  token?: string;
  /** Which agent key a request's Authorization header carries (its id), or null to refuse it. */
  authorize?(header: string | undefined): string | null;
  /** Port to try first (0 = any free port). */
  port: number;
  /** The tool context for a connection, given the identity the transport established. */
  envFor(author: () => Author): Omit<ToolEnv, 'author'>;
  maxSessions?: number;
  /** Sessions idle this long are closed. */
  idleMs?: number;
  /** A connection ended (its media jobs stop). */
  onSessionEnd?(owner: string): void;
  /** Also serve list_projects, open_project and create_project (the app does; tests of the editing tools leave them out). */
  projectTools?: boolean;
}

export interface McpHttpServer {
  port: number;
  url: string;
  close(): Promise<void>;
  sessionCount(): number;
  /** End every connection made with this key (it was revoked). */
  closeKey(keyId: string): void;
  /** Per key: open connections, when it was last used, and the client name it gave. */
  keyActivity(): Record<string, { sessions: number; lastUsed: number; client?: string }>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastUsed: number;
  /** Open event streams (GET): a client that keeps one open is still there. */
  streams: number;
  /** The agent key this connection was made with. */
  keyId: string;
}

/** A session with no open stream and no request for this long is treated as gone (its jobs stop). */
const GONE_MS = 10 * 60_000;

const MAX_BODY = 4 * 1024 * 1024;

function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function refuse(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

export async function startMcpHttpServer(options: McpHttpOptions): Promise<McpHttpServer> {
  const sessions = new Map<string, Session>();
  const maxSessions = options.maxSessions ?? 32;
  const idleMs = options.idleMs ?? 60 * 60_000;
  let port = 0;
  const authorize = options.authorize ?? ((h: string | undefined) => (options.token !== undefined && tokenMatches(h, options.token) ? 'token' : null));
  /** Last use and client name per key, kept after its connections end. */
  const seen = new Map<string, { lastUsed: number; client?: string }>();

  const closeSession = (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    options.onSessionEnd?.(`mcp:${id}`);
    void s.transport.close().catch(() => undefined);
    void s.server.close().catch(() => undefined);
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) if (now - s.lastUsed > (s.streams > 0 ? idleMs : Math.min(idleMs, GONE_MS))) closeSession(id);
  }, 30_000);
  sweep.unref();

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const remote = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return refuse(res, 403, 'Local connections only.');
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return refuse(res, 403, 'Wrong host.');
    if (req.headers.origin !== undefined) return refuse(res, 403, 'Browser requests are not allowed.');
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (url.pathname !== '/mcp') return refuse(res, 404, 'Not found. The MCP endpoint is /mcp.');
    const keyId = authorize(req.headers.authorization);
    if (!keyId) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return refuse(res, 401, 'Missing, wrong or revoked key. Make a key on Cutroom\'s Agents page.');
    }
    seen.set(keyId, { ...seen.get(keyId), lastUsed: Date.now() });
    const sid = req.headers['mcp-session-id'];
    const sessionId = typeof sid === 'string' ? sid : undefined;
    let body: unknown;
    if (req.method === 'POST') {
      try {
        body = await readBody(req);
      } catch (e) {
        return refuse(res, (e as Error).message === 'too large' ? 413 : 400, (e as Error).message === 'too large' ? 'Request too large.' : 'The body is not valid JSON.');
      }
    }
    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return refuse(res, 404, 'Unknown or expired session. Connect again.');
      // A session belongs to the key it was made with: another key cannot use it.
      if (s.keyId !== keyId) return refuse(res, 403, 'This session was made with another key.');
      s.lastUsed = Date.now();
      if (req.method === 'GET') {
        s.streams += 1;
        res.on('close', () => {
          s.streams = Math.max(0, s.streams - 1);
          s.lastUsed = Date.now();
        });
      }
      await s.transport.handleRequest(req, res, body);
      if (req.method === 'DELETE') closeSession(sessionId);
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) return refuse(res, 400, 'Start with an initialize request.');
    if (sessions.size >= maxSessions) return refuse(res, 503, 'Too many agent connections. Close some and try again.');
    let mySession = '';
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        mySession = id;
        sessions.set(id, { transport, server, lastUsed: Date.now(), streams: 0, keyId });
        seen.set(keyId, { ...seen.get(keyId), lastUsed: Date.now() });
      },
    });
    transport.onclose = () => {
      if (mySession && sessions.delete(mySession)) options.onSessionEnd?.(`mcp:${mySession}`);
    };
    const server = createMcpServer((srv) => {
      // Identity from the connection: the client name from initialize, and this session.
      // "mcp-" marks an outside agent: the UI shows it as external, whatever name it gives.
      const author = (): Author => ({ kind: 'agent', name: agentName(srv.server.getClientVersion()?.name), session: `mcp-${mySession.slice(0, 8)}` });
      return { ...options.envFor(author), author, owner: () => `mcp:${mySession}` };
    }, undefined, { projectTools: options.projectTools === true, feedback: feedbackOn(skillsOf(options.envFor(() => ({ kind: 'agent', name: 'Agent' })))) });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const http: Server = createServer((req, res) => {
    handle(req, res).catch((e) => refuse(res, 500, e instanceof Error ? e.message : 'Server error.'));
  });
  http.headersTimeout = 20_000;
  http.requestTimeout = 0; // tool calls (renders) can take minutes; SSE streams stay open

  const listen = (p: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (e: Error) => {
        http.off('listening', onListening);
        reject(e);
      };
      const onListening = () => {
        http.off('error', onError);
        resolve((http.address() as AddressInfo).port);
      };
      http.once('error', onError);
      http.once('listening', onListening);
      http.listen(p, '127.0.0.1');
    });
  try {
    port = await listen(options.port);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || options.port === 0) throw e;
    port = await listen(0);
  }
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    sessionCount: () => sessions.size,
    closeKey: (keyId) => {
      for (const [id, s] of [...sessions]) if (s.keyId === keyId) closeSession(id);
      seen.delete(keyId);
    },
    keyActivity: () => {
      const out: Record<string, { sessions: number; lastUsed: number; client?: string }> = {};
      for (const [k, v] of seen) out[k] = { sessions: 0, ...v };
      for (const s of sessions.values()) {
        // The client's name is known once its initialize request was answered.
        const name = s.server.server.getClientVersion()?.name;
        const client = name ? agentName(name) : out[s.keyId]?.client;
        if (name) seen.set(s.keyId, { ...seen.get(s.keyId)!, client });
        out[s.keyId] = { ...(out[s.keyId] ?? { lastUsed: s.lastUsed }), sessions: (out[s.keyId]?.sessions ?? 0) + 1, ...(client ? { client } : {}) };
      }
      return out;
    },
    close: async () => {
      clearInterval(sweep);
      for (const id of [...sessions.keys()]) closeSession(id);
      const closed = new Promise<void>((r) => http.close(() => r()));
      http.closeAllConnections();
      await closed;
    },
  };
}
