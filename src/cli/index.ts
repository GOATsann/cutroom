import { readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Author } from '../core';
import { AgentService } from '../agent/service';
import { FileHost } from '../agent/fileHost';
import { createMcpServer } from '../agent/mcpServer';
import { renderPreview } from '../agent/preview';
import { lookAtFootage } from '../agent/footage';
import { PROJECT_TOOL_NAMES, agentName, feedbackOn, type ProjectsAccess, type ToolResult } from '../agent/tools';
import { defaultUserDataDir, readAccess, readAppState } from '../agent/access';
import { allowToolOverride } from '../main/ffprobe';
import { CommandError } from '../core/commands';
import { ProjectIndex, RECENT_FILE, RecentStore, agentRows, listProjects } from '../main/homeList';
import { defaultProjectsRoot } from '../main/projectsFolder';
import { CutSoundReader } from '../main/cutSound';
import { fileStamp } from '../main/mediaAccess';
import { enabledSkills, shippedSkills } from '../agent/skills';
import { cleanSkillSettings } from '../shared/skills';

/** The save folder as the app has it: Settings' folder, else "Cutroom" in the videos folder (as Electron names it). */
async function headlessProjectsRoot(userData: string): Promise<string> {
  if (process.env.CUTROOM_PROJECTS_DIR && isAbsolute(process.env.CUTROOM_PROJECTS_DIR)) return process.env.CUTROOM_PROJECTS_DIR;
  try {
    const s = JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8')) as { projectsFolder?: unknown };
    if (typeof s.projectsFolder === 'string' && isAbsolute(s.projectsFolder)) return s.projectsFolder;
  } catch {
    // No settings yet: the default folder.
  }
  const videos = join(homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos');
  return defaultProjectsRoot((name) => (name === 'videos' ? videos : name === 'documents' ? join(homedir(), 'Documents') : homedir()));
}

/** The skills turned off in the app's Settings (read on every call, so a change there holds here too). */
function skillsOff(userData: string): string[] {
  try {
    return cleanSkillSettings((JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as { skills?: unknown }).skills).off;
  } catch {
    return [];
  }
}

/**
 * Projects with the app closed. Listing reads the save folder and the recent list; opening
 * and making a project need the app (when it runs, those calls are forwarded to it).
 */
function headlessProjects(userData: string): ProjectsAccess {
  const index = new ProjectIndex();
  const needsApp = () => {
    throw new CommandError('Opening or making a project needs the Cutroom app. Start Cutroom, then call this again.');
  };
  return {
    async list(query) {
      const root = await headlessProjectsRoot(userData);
      const recents = new RecentStore(join(userData, RECENT_FILE));
      await recents.load();
      const { rows } = await listProjects(root, recents.list(), index);
      return { saveFolder: root, open: null, projects: agentRows(rows, query) };
    },
    open: async () => needsApp(),
    create: async () => needsApp(),
  };
}

/**
 * `cutroom mcp --project <file>`: Cutroom's MCP tools over stdio, with no
 * window, against a project file. For agents when the app is closed. When the
 * app has the same project open, every call is forwarded to the app (so there
 * is only ever one writer, and the edit shows up live there).
 *
 * stdout is the MCP channel: nothing else may print to it.
 */

const USAGE = 'Usage: cutroom mcp --project <path to project.cutroom.json>';

function log(message: string): void {
  process.stderr.write(`cutroom mcp: ${message}\n`);
}

/**
 * From here on console.log, console.info and console.debug write to standard error, so a log line
 * of Cutroom's own code or of a package it uses can never land between MCP messages.
 */
export function keepStdoutForMcp(): void {
  const toStderr = (...args: unknown[]): void => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'mcp') {
    log(USAGE);
    return 2;
  }
  keepStdoutForMcp();
  const i = rest.indexOf('--project');
  const given = i >= 0 ? rest[i + 1] : undefined;
  if (!given) {
    log(USAGE);
    return 2;
  }
  let projectPath: string;
  try {
    projectPath = await realpath(given);
  } catch {
    log(`No project file at ${given}.`);
    return 2;
  }
  // Tool overrides (CUTROOM_FFMPEG/FFPROBE) are for development and tests, as in the app.
  allowToolOverride(process.env.CUTROOM_DEV_TOOLS === '1');
  const userData = process.env.CUTROOM_USER_DATA || defaultUserDataDir();
  const host = new FileHost(projectPath, userData);
  try {
    await host.load();
  } catch (e) {
    log(e instanceof Error ? e.message : String(e));
    return 2;
  }
  // The audioPop check reads a few ms of the project's own (trusted) media either side of hard cuts.
  const cutSound = new CutSoundReader({
    resolve: async (path) => {
      const real = await host.previewEnv('').resolveMedia(path);
      return real ? { real, stamp: await fileStamp(real).catch(() => '') } : null;
    },
  });
  const service = new AgentService(host, { workerPath: join(__dirname, 'sandboxWorker.js'), queue: host.queue, cutSound });
  const previewDir = join(userData, 'agent-previews');

  // One forwarding client to the app, made when the app turns out to have the project open.
  const state: { forward: { client: Client; port: number } | null } = { forward: null };
  const forwardTo = async (port: number, name: string): Promise<Client> => {
    if (state.forward && state.forward.port === port) return state.forward.client;
    await state.forward?.client.close().catch(() => undefined);
    const access = await readAccess(userData);
    if (!access) throw new Error('Cutroom is open with this project, but its agent token could not be read.');
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${access.token}` } } }));
    state.forward = { client, port };
    return client;
  };

  const projects = headlessProjects(userData);
  const server = createMcpServer((srv) => {
    const clientName = srv.server.getClientVersion()?.name;
    const author = (): Author => ({ kind: 'agent', name: agentName(clientName), session: `stdio-${process.pid}` });
    return {
      service,
      author,
      owner: () => `stdio:${process.pid}`,
      fps: async () => (await host.load()).doc.settings.fps,
      preview: async (req, signal) => renderPreview(await host.load(), req, host.previewEnv(previewDir, signal)),
      look: async (req, signal) => lookAtFootage(await host.load(), req, { ...host.previewEnv(previewDir, signal), cutSound }),
      projects,
      skills: () => enabledSkills(shippedSkills(), skillsOff(userData)),
      intercept: async (tool, args) => {
        // The projects go to the app whenever it runs (it may show Home); the rest only when it has this project open.
        const running = PROJECT_TOOL_NAMES.includes(tool) ? await readAppState(userData) : null;
        const app = running ? { port: running.port } : await host.appHasProject();
        if (!app) return null;
        try {
          // The app names the agent after this client, so edits carry the same identity.
          const client = await forwardTo(app.port, typeof clientName === 'string' ? clientName : 'agent');
          return (await client.callTool({ name: tool, arguments: args })) as ToolResult;
        } catch (e) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `${running ? 'Cutroom is open' : 'This project is open in Cutroom'}, and the call could not reach the app (${e instanceof Error ? e.message : String(e)}). Connect to the app instead (Settings > Agents), or close the project there.` }) }],
            isError: true,
          };
        }
      },
    };
  }, undefined, { projectTools: true, feedback: feedbackOn(enabledSkills(shippedSkills(), skillsOff(userData))) });
  await server.connect(new StdioServerTransport());
  log(`serving ${projectPath} over stdio`);
  await new Promise<void>((resolve) => {
    process.stdin.on('end', resolve);
    process.stdin.on('close', resolve);
    // A client that stops the server with a signal gets the same clean exit.
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
    process.once('SIGHUP', resolve);
  });
  // The agent went away: stop its media jobs and wait until their ffmpeg has ended and
  // partial or unused files are removed, before this process exits.
  await service.endAll().catch(() => undefined);
  await state.forward?.client.close().catch(() => undefined);
  await server.close().catch(() => undefined);
  return 0;
}
