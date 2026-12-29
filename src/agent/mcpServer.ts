import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FEEDBACK_PROMPT, PROJECT_TOOLS, skillsOf, toolDescription, toolsFor, type ToolEnv } from './tools';

export const MCP_SERVER_NAME = 'cutroom';
export const MCP_INSTRUCTIONS =
  'Cutroom is a video editor. Work like this: read_project (note its version and the open comments), api_docs once to learn the API (its main page lists the topic pages; read a topic before you use its calls), then run_script with JavaScript that edits through the cutroom API (one undo step under your name). Before you choose a take, a moment, B-roll or a cover frame, look at the footage with look_at_footage (contact sheets of a whole media file or timeline, then a short range, then one frame full size): first wide, then closer. Use render_preview to check a range after an edit. If run_script says the project changed, read it again and retry. Skills are know-how for one kind of job: the description of open_skill lists them, one line each, and open_skill with no arguments returns the same list. Open the skill that fits BEFORE you start a job it covers (cutroom-editing before you edit footage) and work by it; where they differ, the words of the person come first, then the template notes of the project, then the skill. Always: never put text over a face, the hands or the product being shown; fix what run_script and render_preview list under "subjects" and "safeZones", and look at the preview pictures before you report.';

export const MCP_PROJECT_INSTRUCTIONS =
  'When Cutroom shows Home (no project open), read_project says so: call list_projects, then open_project or create_project.';

/**
 * An MCP server with Cutroom's tools. `envFor` gives each call its context; the
 * agent's identity comes from the connection (the client name it sent in
 * initialize), never from tool arguments. `feedback: false` when reports about Cutroom are
 * turned off: the instructions do not name them.
 */
export function createMcpServer(envFor: (server: McpServer) => ToolEnv, version = '0.1.0', options: { projectTools?: boolean; feedback?: boolean } = {}): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version },
    { instructions: [MCP_INSTRUCTIONS, ...(options.feedback === false ? [] : [FEEDBACK_PROMPT]), ...(options.projectTools ? [MCP_PROJECT_INSTRUCTIONS] : [])].join(' ') },
  );
  // The skills turned on when the connection starts are listed in open_skill's description.
  const skills = skillsOf(envFor(server));
  // The projects (Home's list, open, create) for agents outside the app; the in-app chat lives inside one project and has none.
  for (const tool of options.projectTools ? [...toolsFor(skills), ...PROJECT_TOOLS] : toolsFor(skills)) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: toolDescription(tool, skills), inputSchema: tool.shape, annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false } },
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
