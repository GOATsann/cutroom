import type { AgentSdk } from './chat';
import { withApiKey } from '../shared/chatSetup';

/**
 * The Agent SDK with the saved Anthropic API key added to the environment of every session it starts
 * (the chat, the caption rules, the model list), for that session only: nothing is written to
 * process.env, a settings file or a project. `key` is read at each start, so saving or removing the
 * key applies from the next message. With no key the session's environment is what the caller gave
 * (or this process's own), untouched: a cloud provider's variables or a sign-in the Claude Code program
 * already has keep working. `extra` are options added under the caller's own (the packaged command's path).
 * The precedence between a key and other credentials is in shared/chatSetup.ts.
 */
export function sdkWithApiKey(sdk: AgentSdk, key: () => string | null, extra: Record<string, unknown> = {}, baseEnv: Record<string, string | undefined> = process.env): AgentSdk {
  return {
    ...sdk,
    query: (params) => {
      const own = params.options.env as Record<string, string | undefined> | undefined;
      return sdk.query({ ...params, options: { ...extra, ...params.options, env: withApiKey(own ?? baseEnv, key()) } });
    },
  };
}
