/**
 * Setup snippets for connecting an outside agent to Cutroom (the Agents page).
 * The page shows them with the key masked; the main process writes the real one
 * to the clipboard. Formats checked against each app's docs in December 2026:
 * - Claude Code: `claude mcp add --transport http` (Claude Code's own help).
 * - Codex: ~/.codex/config.toml, [mcp_servers.<name>] with `url` and
 *   `bearer_token_env_var` (the key comes from an environment variable).
 * - Cursor: ~/.cursor/mcp.json (or .cursor/mcp.json in a project), `mcpServers.<name>` with
 *   `url` and `headers` for a server over HTTP, or `command`, `args` and `env` for a local one
 *   (the formats in Cursor's docs). Both are tested against
 *   Cutroom's own servers (tests/e2e/m41.spec.ts).
 */
export type SnippetClient = 'claude-code' | 'codex' | 'cursor' | 'other';

export const CLIENT_LABEL: Record<SnippetClient, string> = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', other: 'Another app' };

export const CLIENT_DOCS: Record<SnippetClient, string> = {
  'claude-code': 'https://docs.claude.com/en/docs/claude-code/mcp',
  codex: 'https://developers.openai.com/codex/mcp',
  cursor: 'https://cursor.com/docs/context/mcp',
  other: 'https://modelcontextprotocol.io/docs/develop/connect-remote-servers',
};

/** Formats we could not verify from the app's current docs. */
export const UNVERIFIED: ReadonlySet<SnippetClient> = new Set<SnippetClient>([]);

/** How an agent starts Cutroom's MCP tools over stdio for one project (works with Cutroom closed). */
export interface StdioLaunch {
  command: string;
  args: string[];
}

/** `node <checkout>/bin/cutroom.mjs mcp --project <file>`: the local server, no key needed (it has its own). */
export function stdioLaunch(binPath: string, projectPath: string): StdioLaunch {
  return { command: 'node', args: [binPath, 'mcp', '--project', projectPath] };
}

/** Cursor's format for a local server (mcp.json). */
export function cursorStdioSnippet(launch: StdioLaunch): string {
  return JSON.stringify({ mcpServers: { cutroom: { command: launch.command, args: launch.args } } }, null, 2);
}

export const MASK = '••••••••••';

/** Where the snippet goes, in plain words. */
export function snippetHint(client: SnippetClient): string {
  switch (client) {
    case 'claude-code':
      return 'Run this in a terminal:';
    case 'codex':
      return 'Add this to ~/.codex/config.toml, and set the key in the terminal you start Codex from. Treat the key like a password: keep it out of shared or synced files.';
    case 'cursor':
      return 'Add this to ~/.cursor/mcp.json (or .cursor/mcp.json in a project):';
    case 'other':
      return 'Point your app at this address and send this header:';
  }
}

export function agentSnippet(client: SnippetClient, url: string, key: string): string {
  switch (client) {
    case 'claude-code':
      return `claude mcp add --transport http cutroom ${url} --header "Authorization: Bearer ${key}"`;
    case 'codex':
      return `[mcp_servers.cutroom]\nurl = "${url}"\nbearer_token_env_var = "CUTROOM_TOKEN"\n\n# In the terminal you start Codex from (keep the key out of shared or synced dotfiles):\nexport CUTROOM_TOKEN="${key}"`;
    case 'cursor':
      return JSON.stringify({ mcpServers: { cutroom: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
    case 'other':
      return `URL: ${url}\nHeader: Authorization: Bearer ${key}`;
  }
}
