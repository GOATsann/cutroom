/**
 * A log line of the main process's file and media code. Always standard error: this code also
 * runs inside `cutroom mcp`, where standard output is the MCP channel and one stray line breaks the
 * agent's connection.
 */
export function logLine(line: string): void {
  process.stderr.write(`${line}\n`);
}
