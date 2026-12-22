import { randomBytes, randomInt } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from '../main/atomicWrite';

/**
 * How outside agents reach this install: a bearer token and a port, both made
 * once per install and kept in the app's data folder (readable by this user
 * only). The port is random but stays the same across launches, so a
 * `claude mcp add` command keeps working; it changes only when taken.
 */
export interface AgentAccess {
  token: string;
  port: number;
}

export const ACCESS_FILE = 'agent-access.json';
/** Written while the app runs: which projects it has open and where its MCP server listens (no token). */
export const APP_STATE_FILE = 'mcp-app.json';

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function randomPort(): number {
  return randomInt(20000, 60000);
}

/** The app's data folder, as Electron names it (also used by the headless `cutroom mcp`). */
export function defaultUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'cutroom');
  if (process.platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'cutroom');
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'cutroom');
}

function valid(v: unknown): v is AgentAccess {
  const o = v as AgentAccess;
  return Boolean(o) && typeof o.token === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(o.token) && Number.isInteger(o.port) && o.port > 1024 && o.port < 65536;
}

export async function readAccess(dir: string): Promise<AgentAccess | null> {
  try {
    const v = JSON.parse(await readFile(join(dir, ACCESS_FILE), 'utf8'));
    return valid(v) ? { token: v.token, port: v.port } : null;
  } catch {
    return null;
  }
}

export async function writeAccess(dir: string, access: AgentAccess): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(join(dir, ACCESS_FILE), JSON.stringify(access), 0o600);
}

/** The stored access, or a new one (saved). */
export async function loadOrCreateAccess(dir: string): Promise<AgentAccess> {
  const found = await readAccess(dir);
  if (found) return found;
  const access = { token: newToken(), port: randomPort() };
  await writeAccess(dir, access);
  return access;
}

export interface AppState {
  pid: number;
  port: number;
  /** Real paths of project files open in the app. */
  projects: string[];
}

export async function writeAppState(dir: string, state: AppState): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(join(dir, APP_STATE_FILE), JSON.stringify(state), 0o600);
}

export async function clearAppState(dir: string): Promise<void> {
  await rm(join(dir, APP_STATE_FILE), { force: true }).catch(() => undefined);
}

/**
 * Is a process with this id running as this user? A process of another user
 * (EPERM) does not count: Cutroom's own processes always run as you, and a
 * reused id that now belongs to someone else must not keep a lock or a claim.
 */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The running app's state, when an app is running (its process is alive). */
export async function readAppState(dir: string): Promise<AppState | null> {
  try {
    const v = JSON.parse(await readFile(join(dir, APP_STATE_FILE), 'utf8')) as AppState;
    if (!Number.isInteger(v.pid) || !Number.isInteger(v.port) || !Array.isArray(v.projects)) return null;
    return alive(v.pid) ? v : null;
  } catch {
    return null;
  }
}

/** The command that connects Claude Code to this install (the token is part of it). */
export function claudeMcpAddCommand(url: string, token: string): string {
  return `claude mcp add --transport http cutroom ${url} --header "Authorization: Bearer ${token}"`;
}
