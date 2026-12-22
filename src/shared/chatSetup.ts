/**
 * How the built-in chat reaches Claude: an Anthropic API key saved in Cutroom, or whatever this
 * computer's Claude Code setup already provides. Pure functions, shared by the main process, the page
 * and the tests.
 *
 * The chat runs the Claude Agent SDK, which starts the Claude Code program. That program picks its
 * credential in this order (Claude Code's "Authentication precedence", checked against the SDK version
 * in package.json):
 *   1. a cloud provider, when CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX or CLAUDE_CODE_USE_FOUNDRY is set;
 *   2. ANTHROPIC_AUTH_TOKEN;
 *   3. ANTHROPIC_API_KEY (always used when present, because the SDK runs the program without its prompt);
 *   4. an apiKeyHelper from the person's settings;
 *   5. CLAUDE_CODE_OAUTH_TOKEN;
 *   6. a sign-in the program saved earlier.
 * So a key saved in Cutroom is passed as ANTHROPIC_API_KEY in the environment of the sessions Cutroom
 * starts, and nothing else is changed: a cloud provider or a bearer token in the environment still wins,
 * and with no saved key the program uses whatever it finds, exactly as before. Cutroom never removes or
 * blocks one of the program's own sign-in methods.
 */

/** Where a new key is made: the Claude Console's key page. */
export const CONSOLE_KEYS_URL = 'https://platform.claude.com/settings/keys';
/** How to install and set up Claude Code: Anthropic's own guide. */
export const CLAUDE_CODE_SETUP_URL = 'https://code.claude.com/docs/en/setup';

/** What the page may know about the saved key: never the key itself. */
export interface ApiKeyStatus {
  saved: boolean;
  /** The key's last four characters ("saved, ends in …abcd"), or null with no key. */
  ending: string | null;
  /**
   * "disk": encrypted in the app's data folder. "session": this computer has no real encryption for it,
   * so it is kept in memory until Cutroom closes. Null with no key.
   */
  kept: 'disk' | 'session' | null;
}

/** "key": a key saved in Cutroom. "computer": this computer's Claude Code setup. "none": nothing found. */
export type ChatSetupState = 'key' | 'computer' | 'none';

export interface ChatSetup {
  state: ChatSetupState;
  /**
   * With "none": Cutroom could not tell whether this computer has a setup (it found none, but could
   * not look everywhere). Features that only switch themselves off when Claude is surely missing stay on.
   */
  unsure: boolean;
  key: ApiKeyStatus;
}

export const NO_API_KEY: ApiKeyStatus = { saved: false, ending: null, kept: null };

/** Environment variables that already give the program a credential or a provider. */
const CREDENTIAL_VARS = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

/** Does the environment Cutroom was started with already carry a credential or a cloud provider? Only names are looked at. */
export function envHasCredentials(env: Record<string, string | undefined>): boolean {
  return CREDENTIAL_VARS.some((name) => Boolean(env[name]?.trim()));
}

/**
 * The setup state. A saved key comes first (it is what the sessions use); then anything this computer
 * already provides (the environment, or a sign-in the program saved); otherwise nothing was found.
 * `signedIn` null means Cutroom could not tell, which is shown as "not set up": the chat still sends.
 */
export function chatSetupState(o: { keySaved: boolean; envCredentials: boolean; signedIn: boolean | null }): ChatSetupState {
  if (o.keySaved) return 'key';
  return o.envCredentials || o.signedIn === true ? 'computer' : 'none';
}

/** Why a pasted key is refused, in plain words (thrown to the page; the key is never part of the text). */
export const KEY_PROBLEM = {
  empty: 'Paste an API key first.',
  shape: "That doesn't look like an API key. Copy the whole key from the Claude Console, with no spaces or line breaks.",
} as const;

/** A pasted key, trimmed and checked for shape only (printable, no spaces, a sane length). Throws KEY_PROBLEM text. */
export function cleanApiKey(raw: unknown): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) throw new Error(KEY_PROBLEM.empty);
  if (key.length < 20 || key.length > 512 || !/^[\x21-\x7e]+$/.test(key)) throw new Error(KEY_PROBLEM.shape);
  return key;
}

/** The last four characters, for "ends in …abcd". */
export function keyEnding(key: string): string {
  return key.slice(-4);
}

/**
 * The environment of a session Cutroom starts. With a saved key: the same environment with
 * ANTHROPIC_API_KEY set to it (it replaces a key the environment carried; every other variable, cloud
 * provider ones included, is passed on untouched). Without: the environment as it is.
 */
export function withApiKey(env: Record<string, string | undefined>, key: string | null): Record<string, string | undefined> {
  return key ? { ...env, ANTHROPIC_API_KEY: key } : env;
}
