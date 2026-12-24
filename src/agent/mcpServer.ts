import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PROJECT_TOOLS, TOOLS, type ToolEnv } from './tools';

export const MCP_SERVER_NAME = 'cutroom';
export const MCP_INSTRUCTIONS =
  'Cutroom is a video editor. Work like this: read_project (note its version and the open comments), api_docs once to learn the API (its main page lists the topic pages; read a topic before you use its calls), then run_script with JavaScript that edits through the cutroom API (one undo step under your name). Use render_preview to look at a range when it helps. If run_script says the project changed, read it again and retry. Before editing footage, read api_docs({ page: "editing" }): never put text over a face, the hands or the product being shown; fix what run_script and render_preview list under "subjects" and "safeZones", and look at the preview pictures before you report.';

export const MCP_PROJECT_INSTRUCTIONS =
  'When Cutroom shows Home (no project open), read_project says so: call list_projects, then open_project or create_project.';

/**
 * An MCP server with Cutroom's tools. `envFor` gives each call its context; the
 * agent's identity comes from the connection (the client name it sent in
 * initialize), never from tool arguments.
 */
export function createMcpServer(envFor: (server: McpServer) => ToolEnv, version = '0.1.0', options: { projectTools?: boolean } = {}): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version }, { instructions: options.projectTools ? `${MCP_INSTRUCTIONS} ${MCP_PROJECT_INSTRUCTIONS}` : MCP_INSTRUCTIONS });
  // The projects (Home's list, open, create) for agents outside the app; the in-app chat lives inside one project and has none.
  for (const tool of options.projectTools ? [...TOOLS, ...PROJECT_TOOLS] : TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.shape,
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false },
        // Claude Code's own limit for one result is 25,000 tokens; a long project's read_project can pass it.
        ...(tool.name === 'read_project' ? { _meta: { 'anthropic/maxResultSizeChars': 200_000 } } : {}),
      },
      async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
        try {
          const env = envFor(server);
          const forwarded = env.intercept ? await env.intercept(tool.name, args ?? {}, extra.signal) : null;
          return forwarded ?? (await tool.run(args ?? {}, env, extra.signal));
        } catch (e) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }) }], isError: true };
        }
      },
    );
  }
  return server;
}
