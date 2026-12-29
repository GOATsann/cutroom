import { CHAT_MODES, nextMode, type AccessLevel, type ChatMode } from '../shared/chat';

/**
 * What the chat's Claude may use. Cutroom sets ONLY the access scope; permissions are
 * Claude Code's own (a design decision). Pure functions, so every option is a unit test.
 *
 * Access (Settings > Agents; only the main process turns on "All files and tools", after a native question):
 * - "web", shown as "Project and Cutroom tools" (the default): Cutroom's tools, WebSearch, WebFetch and
 *   download_to_media. No other built-in tool, no settings files (no CLAUDE.md, skills or MCP servers of
 *   the person's), in an empty folder of its own. Every download asks in the chat first.
 * - "full", shown as "All files and tools": everything Claude Code can use (every built-in tool, the
 *   person's user and project settings: CLAUDE.md, skills, MCP servers, and their allow and deny rules),
 *   with the project folder as the working folder.
 *
 * Permission mode (the composer's picker, saved per chat; Shift+Tab in the composer cycles it as in
 * Claude Code): the Agent SDK's own permissionMode values, passed as they are. When Claude Code would
 * ask, canUseTool shows its question as an approval card (Allow once, Always allow with the SDK's own
 * suggested rule, Deny). Cutroom adds no rules of its own. Cutroom edits never ask (they are undoable:
 * its tools are pre-approved), and a plan turn simply has no Cutroom edit tools.
 */

export type { AccessLevel, ChatMode };
export { CHAT_MODES, nextMode };

export function cleanMode(v: unknown): ChatMode {
  return (CHAT_MODES as readonly unknown[]).includes(v) ? (v as ChatMode) : 'default';
}

export function cleanAccess(v: unknown): AccessLevel {
  return v === 'full' ? 'full' : 'web';
}

/**
 * Claude Code's built-in tools, as the installed SDK lists them (its BUILTIN_TOOL_NAMES; the chat passes
 * the loaded SDK's own list, this copy is the fallback). "Project and Cutroom tools" refuses all but the web.
 * (Older names are added so a session made by an older Claude Code is refused them too.)
 */
export const BUILT_IN_TOOLS: readonly string[] = ['Agent', 'Artifact', 'AskUserQuestion', 'Bash', 'ClaudeDesign', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EndConversation', 'EnterPlanMode', 'EnterWorktree', 'ExitPlanMode', 'ExitWorktree', 'Glob', 'Grep', 'ListAgents', 'ListMcpResourcesTool', 'LSP', 'Monitor', 'NotebookEdit', 'OfferChromeSetup', 'PowerShell', 'Projects', 'propose_skills', 'PushNotification', 'Read', 'ReadMcpResourceDirTool', 'ReadMcpResourceTool', 'ReadNotifications', 'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendFeedback', 'SendMessage', 'SendUserFile', 'SendUserMessage', 'SetGoal', 'ShareOnboardingGuide', 'ShowOnboardingRolePicker', 'Skill', 'SubagentHandback', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskStop', 'TaskUpdate', 'TodoWrite', 'ToolSearch', 'WaitForMcpServers', 'WebFetch', 'WebSearch', 'Workflow', 'Write', 'BashOutput', 'KillShell', 'MultiEdit', 'LS', 'Task', 'SlashCommand'];
/** The built-ins "Project and Cutroom tools" keeps. */
export const WEB_TOOLS = ['WebSearch', 'WebFetch'];
/** Cutroom's chat-only download tool. */
export const DOWNLOAD_TOOL = 'download_to_media';
/**
 * The chat's own in-process server (not "cutroom", so it can't clash with an MCP entry
 * of that name in the person's own settings, or with their allow rules for it).
 */
export const CHAT_SERVER = 'cutroom_chat';
export const CUTROOM_PREFIX = `mcp__${CHAT_SERVER}__`;
/** A tool name without the chat server's prefix (or the older "cutroom" one, in chats saved before). */
export function bareToolName(name: string): string {
  return name.replace(/^mcp__cutroom(_chat)?__/, '');
}
/** The read-only Cutroom tools a plan turn gets: they read the project, look at its footage or write a report (which sends nothing), and never ask. */
export const PLAN_TOOLS = ['read_project', 'look_at_footage', 'api_docs', 'open_skill', 'write_feedback'];

export interface OptionInput {
  access: AccessLevel;
  mode: ChatMode;
  /** A plan turn (the mode is Plan mode, or the open-comments plan step). */
  plan: boolean;
  /** Cutroom tool names this turn has (only the read tools in a plan; download_to_media too otherwise). */
  cutroomTools: readonly string[];
  /** The chat's own empty folder, and the folder of the project open now (when it has a file). */
  chatDir: string;
  projectDir: string | null;
  /** All files and tools: the project folder is trusted (its own .claude settings, .mcp.json and CLAUDE.md load). */
  projectTrusted?: boolean;
  /** The loaded SDK's BUILTIN_TOOL_NAMES (else the copy above). */
  builtIns?: readonly string[];
  /** Project and Cutroom tools: rules you chose "Always allow" for in this chat ("WebFetch(domain:x.org)"). */
  remembered?: readonly string[];
}

export interface AccessOptions {
  cwd: string;
  /** Built-in tools offered (a list), or Claude Code's whole set. */
  tools: string[] | { type: 'preset'; preset: 'claude_code' };
  allowedTools: string[];
  disallowedTools: string[];
  settingSources: ('user' | 'project' | 'local')[];
  /** Only the chat's own MCP server (no server from any settings file). */
  strictMcpConfig?: boolean;
  permissionMode: ChatMode;
  /** The SDK needs this for bypassPermissions. */
  allowDangerouslySkipPermissions?: boolean;
  /** Claude Code's own system prompt with Cutroom's appended (all files and tools), or Cutroom's alone. */
  presetPrompt: boolean;
}

/** The query options one turn gets for its access and mode. */
export function accessOptions(i: OptionInput): AccessOptions {
  const permissionMode: ChatMode = i.plan ? 'plan' : i.mode;
  const bypass = permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {};
  // Cutroom's edit tools never ask (each edit is an undo step). A download asks: in "Project and Cutroom
  // tools" inside the tool itself (so it is pre-approved here), in "All files and tools" through Claude
  // Code's own permissions (so it is not).
  const allowedTools = i.cutroomTools.filter((t) => i.access === 'web' || t !== DOWNLOAD_TOOL).map((t) => `${CUTROOM_PREFIX}${t}`);
  // A plan turn: no Cutroom edit tools, and no way out of the plan from inside it.
  const noCutroomWrites = i.plan ? [...['run_script', 'render_preview', 'make_animation', DOWNLOAD_TOOL].map((t) => `${CUTROOM_PREFIX}${t}`), 'ExitPlanMode'] : [];
  const builtIns = [...new Set([...(i.builtIns ?? []), ...BUILT_IN_TOOLS])];
  if (i.access === 'web') {
    return {
      cwd: i.chatDir,
      tools: [...WEB_TOOLS],
      allowedTools: [...allowedTools, ...(i.remembered ?? []).filter((r) => WEB_TOOLS.includes(r.replace(/\(.*$/, '')))],
      disallowedTools: [...new Set([...builtIns.filter((t) => !WEB_TOOLS.includes(t)), ...noCutroomWrites])],
      settingSources: [],
      strictMcpConfig: true,
      permissionMode,
      ...bypass,
      presetPrompt: false,
    };
  }
  // The project open NOW, also in a chat that began in another project (Claude Code resumes a
  // session from any folder; its transcript stays where it began).
  const cwd = i.projectDir ?? i.chatDir;
  return {
    cwd,
    tools: { type: 'preset', preset: 'claude_code' },
    allowedTools,
    // Claude asks in the chat, not through Claude Code's question tool (the panel can't show it).
    disallowedTools: ['AskUserQuestion', ...noCutroomWrites],
    // A project folder's own settings (hooks, MCP servers, env, allow rules) load only once it is trusted,
    // as Claude Code's workspace trust does; "local" keeps your "Always allow" answers (settings.local.json).
    settingSources: i.projectTrusted ? ['user', 'project', 'local'] : ['user'],
    permissionMode,
    ...bypass,
    presetPrompt: true,
  };
}

/**
 * The access scope (not a permission rule): in "Project and Cutroom tools" a tool outside it is
 * refused even if a call reaches the callback (it is not offered either). Returns why, or null.
 */
export function outsideScope(access: AccessLevel, tool: string): string | null {
  if (access === 'full' || tool.startsWith(CUTROOM_PREFIX) || WEB_TOOLS.includes(tool)) return null;
  return `${tool} is not available with this access (Project and Cutroom tools): you have Cutroom's tools, WebSearch, WebFetch and download_to_media only. The person can turn on Settings > Agents > Access > All files and tools.`;
}

/** What the SDK passes to canUseTool along with the call (the parts shown or answered). */
export interface AskOptions {
  suggestions?: unknown[];
  title?: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
  suppressAlwaysAllowRule?: boolean;
}

/** What an approval card shows: the action in words and the WHOLE input (a command, a file's content, a diff). */
export interface ApprovalCard {
  title: string;
  detail: string;
  /** The path that made Claude Code ask (SDK blockedPath). */
  paths?: string[];
  /** Why Claude Code asks (SDK decisionReason or description). */
  reason?: string;
  /** Too long to show in full: the card can only be denied. */
  tooLong?: boolean;
  /** How many lines the input has (the card's head says so). */
  lines?: number;
}

/** The longest input a card shows (and lets you approve). */
export const APPROVAL_DETAIL_MAX = 1_000_000;

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v, null, 2));

/** "Download arduino-uno.glb (CC BY 4.0) into media?" before the size is known. */
function downloadTitle(input: Record<string, unknown>): string {
  const name = String(input.filename ?? 'a file').split(/[\\/]/).pop();
  return `Download ${name}${typeof input.license === 'string' && input.license ? ` (${input.license})` : ''} into media?`;
}

/** The card for a call Claude Code asks about: its own sentence when it gives one, and the whole input. */
/** Control and direction characters shown as ⟨U+202E⟩, so nothing in a card hides or reorders what runs. */
export function visibleControls(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

/** The keys each card shows in words; every other key of the input is listed after them, so the WHOLE input shows. */
const SHOWN_KEYS: Record<string, string[]> = {
  Bash: ['command', 'description'],
  Write: ['file_path', 'content'],
  Edit: ['file_path', 'old_string', 'new_string'],
  MultiEdit: ['file_path', 'edits'],
  NotebookEdit: ['notebook_path', 'new_source'],
  WebFetch: ['url'],
  Read: ['file_path'],
  Glob: ['path', 'pattern'],
  Grep: ['path', 'pattern'],
  LS: ['path'],
  Task: ['description', 'prompt'],
  Agent: ['description', 'prompt'],
  Skill: ['skill', 'command', 'args'],
  [`${CUTROOM_PREFIX}${DOWNLOAD_TOOL}`]: ['url'],
};

export function approvalCard(tool: string, input: Record<string, unknown>, ask: AskOptions = {}): ApprovalCard {
  let title: string;
  let detail: string;
  switch (tool) {
    case 'Bash':
      title = 'Run a command';
      detail = [str(input.command), input.description !== undefined ? `(${str(input.description)})` : ''].filter(Boolean).join('\n\n');
      break;
    case 'Write':
      title = `Write ${str(input.file_path)}`;
      detail = str(input.content);
      break;
    case 'Edit':
      title = `Change ${str(input.file_path)}`;
      detail = `- ${str(input.old_string).replace(/\n/g, '\n- ')}\n+ ${str(input.new_string).replace(/\n/g, '\n+ ')}`;
      break;
    case 'MultiEdit':
      title = `Change ${str(input.file_path)}`;
      detail = (Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [])
        .map((e) => `- ${str(e.old_string).replace(/\n/g, '\n- ')}\n+ ${str(e.new_string).replace(/\n/g, '\n+ ')}${Object.keys(e).some((k) => k !== 'old_string' && k !== 'new_string') ? `\n${JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'old_string' && k !== 'new_string')))}` : ''}`)
        .join('\n\n');
      break;
    case 'NotebookEdit':
      title = `Change ${str(input.notebook_path)}`;
      detail = str(input.new_source);
      break;
    case 'WebFetch':
      title = 'Open a web page';
      detail = str(input.url);
      break;
    case 'Read':
      title = `Read ${str(input.file_path)}`;
      detail = '';
      break;
    case 'Glob':
    case 'Grep':
    case 'LS':
      title = 'Look through files';
      detail = [str(input.path), str(input.pattern)].filter(Boolean).join('\n');
      break;
    case 'Task':
    case 'Agent':
      title = 'Start a helper agent';
      detail = [str(input.description), str(input.prompt)].filter(Boolean).join('\n\n');
      break;
    case 'Skill':
      title = `Use the skill ${str(input.skill ?? input.command)}`;
      detail = str(input.args);
      break;
    case `${CUTROOM_PREFIX}${DOWNLOAD_TOOL}`:
      title = downloadTitle(input);
      detail = str(input.url);
      break;
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(tool);
      title = m ? `Use ${m[2]} from ${m[1]}` : `Use ${tool}`;
      detail = JSON.stringify(input, null, 2);
    }
  }
  // Every key the words above leave out (run_in_background, dangerouslyDisableSandbox, replace_all, a
  // web page's prompt, a helper's type and model…), so the card is the whole input.
  const shown = SHOWN_KEYS[tool];
  if (shown) {
    const rest = Object.fromEntries(Object.entries(input).filter(([k]) => !shown.includes(k)));
    if (Object.keys(rest).length) detail = `${detail}${detail ? '\n\n' : ''}${JSON.stringify(rest, null, 2)}`;
  }
  // Claude Code's own sentence ("Claude wants to read foo.txt") leads when it gives one.
  if (ask.title) title = ask.title;
  title = visibleControls(title);
  detail = visibleControls(detail);
  const reason = ask.decisionReason ?? ask.description;
  const lines = detail ? detail.split('\n').length : 0;
  const extra = { ...(ask.blockedPath ? { paths: [visibleControls(ask.blockedPath)] } : {}), ...(reason ? { reason: visibleControls(reason) } : {}), lines };
  if (detail.length > APPROVAL_DETAIL_MAX) return { title, detail: `${detail.slice(0, 2000)}\n\n(${detail.length.toLocaleString('en-US')} characters: too long to show here, so it can't be allowed.)`, tooLong: true, ...extra };
  return { title, detail, ...extra };
}

/** The rules an "Always allow" answer adds, as allowedTools strings ("WebFetch(domain:x.org)", "Bash"). */
export function suggestedRules(suggestions: readonly unknown[] = []): string[] {
  const out: string[] = [];
  for (const s of suggestions) {
    const u = s as { type?: string; behavior?: string; rules?: { toolName?: unknown; ruleContent?: unknown }[] };
    if ((u.type !== 'addRules' && u.type !== 'replaceRules') || u.behavior !== 'allow' || !Array.isArray(u.rules)) continue;
    for (const r of u.rules) if (typeof r.toolName === 'string') out.push(typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
  }
  return out;
}

/** The choices on an approval card. */
export type ApprovalChoice = 'once' | 'always' | 'deny';

/** "Always allow" is offered when Claude Code suggests a rule for it (and does not forbid one). */
export function offersAlways(ask: AskOptions): boolean {
  return Array.isArray(ask.suggestions) && ask.suggestions.length > 0 && !ask.suppressAlwaysAllowRule;
}

export type PermissionReply = { behavior: 'allow'; updatedInput: Record<string, unknown>; updatedPermissions?: unknown[] } | { behavior: 'deny'; message: string };

/** The SDK permission result for an answer: "Always allow" sends back the SDK's own suggested rules. */
export function permissionResult(choice: ApprovalChoice, input: Record<string, unknown>, ask: AskOptions = {}): PermissionReply {
  if (choice === 'deny') return { behavior: 'deny', message: 'The person said no to this in the chat. Do not try it again; ask them, or do it another way.' };
  return { behavior: 'allow', updatedInput: input, ...(choice === 'always' && offersAlways(ask) ? { updatedPermissions: ask.suggestions } : {}) };
}

/** How the modes read (Claude Code's own names). */
export const MODE_NAMES: Record<ChatMode, string> = {
  default: 'Default',
  acceptEdits: 'Accept edits',
  plan: 'Plan mode',
  auto: 'Auto mode',
  dontAsk: "Don't ask",
  bypassPermissions: 'Bypass permissions',
};

/** What Claude is told about its access and mode (added to the system prompt every turn). */
export function accessPrompt(access: AccessLevel, mode: ChatMode, plan: boolean, cwd?: string): string {
  const lines: string[] = [];
  if (access === 'web') {
    lines.push(
      "Your access: Project and Cutroom tools. You have Cutroom's tools, WebSearch, WebFetch and download_to_media (it saves a file from an https link into the project's media folder with its license and credit; every download asks the person first). You have NO terminal, no file access, and none of the person's own Claude Code setup (their CLAUDE.md, skills or MCP servers).",
      'If the person asks for something that needs those (run a terminal command, read or change files on their computer, use their skills or MCP servers), say plainly that you cannot with this access, and that they can turn on Settings > Agents > Access > All files and tools. Never pretend to have done it.',
    );
  } else {
    lines.push(
      `Your access: All files and tools. You have everything Claude Code has (terminal, files, web, helper agents, skills) and the person's own setup (their CLAUDE.md, skills and MCP servers)${cwd ? `, working in ${cwd}` : ''}. Ask the person your questions in your reply, not with a question tool. Permissions work as in Claude Code: the person's allow and deny rules apply, and when Claude Code asks, the person answers in the chat. Edit the project with Cutroom's tools (run_script), never by writing the project's .cutroom file or its backups: Cutroom saves that file itself.`,
    );
  }
  const m = plan ? 'plan' : mode;
  lines.push(
    m === 'plan'
      ? 'Permission mode: Plan mode. Plan only: read and look things up, then list what you would do and wait for the go-ahead. Do not edit, run commands, change files or download.'
      : `Permission mode: ${MODE_NAMES[m]} (Claude Code's own). Cutroom edits never ask; a refusal in the chat is the person's answer, so do not retry it.`,
  );
  return lines.join('\n');
}
