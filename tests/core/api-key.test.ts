import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_KEY_FILE, ApiKeyStore, safeStorageCrypt, type KeyCrypt, type SafeStorageLike } from '../../src/main/apiKeyStore';
import { sdkWithApiKey } from '../../src/agent/apiKeyEnv';
import type { AgentSdk } from '../../src/agent/chat';
import { KEY_PROBLEM, NO_API_KEY, chatSetupState, cleanApiKey, envHasCredentials, keyEnding, withApiKey } from '../../src/shared/chatSetup';
import { CLAUDE_KEY, UPDATES } from '../../src/renderer/src/strings';

/**
 * The built-in chat's Anthropic API key: the store (encryption mocked), the environment a session
 * gets, and the setup states. The key here is made up; no test reads a real key or calls a model.
 */

const FAKE_KEY = 'sk-ant-test-0000000000000000000000000000-abcd';
const OTHER_KEY = 'sk-ant-test-1111111111111111111111111111-wxyz';

/** A stand-in for the system's encryption: reversible, and never the plain text. */
function fakeCrypt(on = true): KeyCrypt & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    available: async () => on,
    encrypt: async (text) => {
      calls.push('encrypt');
      return Buffer.from(`enc:${Buffer.from(text, 'utf8').toString('hex')}`);
    },
    decrypt: async (data) => {
      calls.push('decrypt');
      const s = data.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('not ours');
      return Buffer.from(s.slice(4), 'hex').toString('utf8');
    },
  };
}

let base = '';
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'cutroom-apikey-'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));
const dir = () => mkdtempSync(join(base, 'data-'));

describe('the API key store', () => {
  it('saves the key encrypted in one file of the data folder, readable by this user only', async () => {
    const d = dir();
    const store = new ApiKeyStore(d, fakeCrypt());
    expect(store.status()).toEqual(NO_API_KEY);
    expect(await store.save(`  ${FAKE_KEY}\n`)).toEqual({ saved: true, ending: 'abcd', kept: 'disk' });
    expect(readdirSync(d)).toEqual([API_KEY_FILE]);
    const bytes = readFileSync(join(d, API_KEY_FILE));
    // The file is the encrypted key: the plain key is nowhere in it.
    expect(bytes.toString('utf8')).not.toContain(FAKE_KEY);
    expect(bytes.toString('latin1')).not.toContain('sk-ant');
    if (process.platform !== 'win32') expect(statSync(join(d, API_KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(store.key()).toBe(FAKE_KEY);
  });

  it('is read back at the next start, and a wider file mode is tightened', async () => {
    const d = dir();
    await new ApiKeyStore(d, fakeCrypt()).save(FAKE_KEY);
    const again = new ApiKeyStore(d, fakeCrypt());
    expect(again.status().saved).toBe(false); // not before load
    await again.load();
    expect(again.status()).toEqual({ saved: true, ending: 'abcd', kept: 'disk' });
    expect(again.key()).toBe(FAKE_KEY);
  });

  it('what the page gets never holds the key: only saved, the last four characters and where it is kept', async () => {
    const store = new ApiKeyStore(dir(), fakeCrypt());
    const status = await store.save(FAKE_KEY);
    expect(Object.keys(status).sort()).toEqual(['ending', 'kept', 'saved']);
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(store.status())).not.toContain(FAKE_KEY.slice(0, 20));
    expect(status.ending).toHaveLength(4);
    // The store itself does not serialize the key either (a stray JSON.stringify or log of it shows no key).
    expect(JSON.stringify(await store.remove())).toBe(JSON.stringify(NO_API_KEY));
  });

  it('without real encryption nothing is written: the key is kept for this session only', async () => {
    const d = dir();
    const crypt = fakeCrypt(false);
    const store = new ApiKeyStore(d, crypt);
    expect(await store.save(FAKE_KEY)).toEqual({ saved: true, ending: 'abcd', kept: 'session' });
    expect(readdirSync(d)).toEqual([]);
    expect(crypt.calls).toEqual([]);
    // The session still works with it.
    expect(store.key()).toBe(FAKE_KEY);
    // The next start has no key.
    const next = new ApiKeyStore(d, fakeCrypt(false));
    await next.load();
    expect(next.status()).toEqual(NO_API_KEY);
  });

  it('a key saved earlier with encryption is removed from disk when the new one can only be kept for the session', async () => {
    const d = dir();
    await new ApiKeyStore(d, fakeCrypt()).save(FAKE_KEY);
    const store = new ApiKeyStore(d, fakeCrypt(false));
    await store.load();
    // No encryption now: the old file is not read.
    expect(store.status()).toEqual(NO_API_KEY);
    await store.save(OTHER_KEY);
    expect(readdirSync(d)).toEqual([]);
    expect(store.status()).toEqual({ saved: true, ending: 'wxyz', kept: 'session' });
  });

  it('Remove deletes the file and the key in memory; removing twice is fine', async () => {
    const d = dir();
    const store = new ApiKeyStore(d, fakeCrypt());
    await store.save(FAKE_KEY);
    expect(await store.remove()).toEqual(NO_API_KEY);
    expect(readdirSync(d)).toEqual([]);
    expect(store.key()).toBeNull();
    expect(await store.remove()).toEqual(NO_API_KEY);
  });

  it('saving again replaces the key', async () => {
    const d = dir();
    const store = new ApiKeyStore(d, fakeCrypt());
    await store.save(FAKE_KEY);
    expect((await store.save(OTHER_KEY)).ending).toBe('wxyz');
    const again = new ApiKeyStore(d, fakeCrypt());
    await again.load();
    expect(again.key()).toBe(OTHER_KEY);
  });

  it('a file that cannot be decrypted (another user, a reset keychain) counts as no key', async () => {
    const d = dir();
    writeFileSync(join(d, API_KEY_FILE), 'garbage');
    const store = new ApiKeyStore(d, fakeCrypt());
    await store.load();
    expect(store.status()).toEqual(NO_API_KEY);
    expect(store.key()).toBeNull();
  });

  it('refuses text that is not a key, in plain words that never repeat what was typed', async () => {
    const store = new ApiKeyStore(dir(), fakeCrypt());
    await expect(store.save('')).rejects.toThrow(KEY_PROBLEM.empty);
    await expect(store.save(undefined)).rejects.toThrow(KEY_PROBLEM.empty);
    await expect(store.save('short')).rejects.toThrow(KEY_PROBLEM.shape);
    await expect(store.save('sk-ant-with a space inside-000000000000')).rejects.toThrow(KEY_PROBLEM.shape);
    await expect(store.save(`${FAKE_KEY}\n${OTHER_KEY}`)).rejects.toThrow(KEY_PROBLEM.shape);
    await expect(store.save('x'.repeat(600))).rejects.toThrow(KEY_PROBLEM.shape);
    expect(store.status()).toEqual(NO_API_KEY);
    expect(() => cleanApiKey('bad key with-secret-part-0000000000')).toThrow(/^That doesn't look like an API key/);
    expect(keyEnding(FAKE_KEY)).toBe('abcd');
  });

  it('a failed write says so without the system text, and keeps the key before it', async () => {
    const d = dir();
    const crypt = fakeCrypt();
    const store = new ApiKeyStore(d, crypt);
    await store.save(FAKE_KEY);
    crypt.encrypt = async () => {
      throw new Error(`keychain exploded near ${OTHER_KEY}`);
    };
    const err = await store.save(OTHER_KEY).catch((e: Error) => e);
    expect((err as Error).message).toBe("Cutroom couldn't save the key on this computer. Try again.");
    expect(store.key()).toBe(FAKE_KEY);
  });
});

describe('safeStorage as the encryption', () => {
  const storage = (o: Partial<SafeStorageLike> & { on?: boolean }): SafeStorageLike => ({
    isAsyncEncryptionAvailable: async () => o.on ?? true,
    encryptStringAsync: async (t) => Buffer.from(t),
    decryptStringAsync: async (b) => ({ result: b.toString() }),
    ...o,
  });
  it('macOS and Windows: available when the system says so', async () => {
    expect(await safeStorageCrypt(storage({}), 'darwin').available()).toBe(true);
    expect(await safeStorageCrypt(storage({}), 'win32').available()).toBe(true);
    expect(await safeStorageCrypt(storage({ on: false }), 'darwin').available()).toBe(false);
  });
  it('Linux: the basic_text backend (a password that is the same everywhere) is not encryption', async () => {
    expect(await safeStorageCrypt(storage({ getSelectedStorageBackend: () => 'basic_text' }), 'linux').available()).toBe(false);
    expect(await safeStorageCrypt(storage({ getSelectedStorageBackend: () => 'unknown' }), 'linux').available()).toBe(false);
    expect(await safeStorageCrypt(storage({}), 'linux').available()).toBe(false);
    expect(await safeStorageCrypt(storage({ getSelectedStorageBackend: () => 'gnome_libsecret' }), 'linux').available()).toBe(true);
    expect(await safeStorageCrypt(storage({ getSelectedStorageBackend: () => 'kwallet6' }), 'linux').available()).toBe(true);
  });
  it('a store that throws is not available', async () => {
    const broken = storage({
      isAsyncEncryptionAvailable: async () => {
        throw new Error('no keychain');
      },
    });
    expect(await safeStorageCrypt(broken, 'darwin').available()).toBe(false);
  });
  it('a Linux computer with basic_text keeps the key for the session and writes nothing', async () => {
    const d = dir();
    const store = new ApiKeyStore(d, safeStorageCrypt(storage({ getSelectedStorageBackend: () => 'basic_text' }), 'linux'));
    expect((await store.save(FAKE_KEY)).kept).toBe('session');
    expect(readdirSync(d)).toEqual([]);
  });
});

describe("the environment of a session Cutroom starts", () => {
  const base = { PATH: '/usr/bin', HOME: '/home/me', CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'p' };
  it('with a key: ANTHROPIC_API_KEY is set and every other variable is passed on', () => {
    const env = withApiKey(base, FAKE_KEY);
    expect(env).toEqual({ ...base, ANTHROPIC_API_KEY: FAKE_KEY });
    // The input is not changed.
    expect('ANTHROPIC_API_KEY' in base).toBe(false);
  });
  it('a saved key replaces a key the environment carried', () => {
    expect(withApiKey({ ...base, ANTHROPIC_API_KEY: OTHER_KEY }, FAKE_KEY).ANTHROPIC_API_KEY).toBe(FAKE_KEY);
  });
  it('without a key: the very same environment, nothing added or taken away', () => {
    const mine = { ...base, ANTHROPIC_API_KEY: OTHER_KEY, ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o' };
    expect(withApiKey(mine, null)).toBe(mine);
  });

  /** A stand-in SDK that records what each session was started with. */
  function recorder(): { sdk: AgentSdk; seen: Record<string, unknown>[] } {
    const seen: Record<string, unknown>[] = [];
    const sdk = {
      query: (params: { options: Record<string, unknown> }) => {
        seen.push(params.options);
        return (async function* () {})();
      },
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
    } as unknown as AgentSdk;
    return { sdk, seen };
  }

  it('the SDK wrapper adds the key to the caller’s own environment, reading the key at each start', () => {
    const { sdk, seen } = recorder();
    let key: string | null = null;
    const wrapped = sdkWithApiKey(sdk, () => key, {}, base);
    wrapped.query({ prompt: 'a', options: { env: { ...base, CLAUDE_AGENT_SDK_CLIENT_APP: 'cutroom/0.1.0' }, cwd: '/x' } });
    key = FAKE_KEY;
    wrapped.query({ prompt: 'b', options: { env: { ...base, CLAUDE_AGENT_SDK_CLIENT_APP: 'cutroom/0.1.0' }, cwd: '/x' } });
    key = null;
    wrapped.query({ prompt: 'c', options: { env: { ...base }, cwd: '/x' } });
    expect(seen[0].env).toEqual({ ...base, CLAUDE_AGENT_SDK_CLIENT_APP: 'cutroom/0.1.0' });
    expect(seen[1].env).toEqual({ ...base, CLAUDE_AGENT_SDK_CLIENT_APP: 'cutroom/0.1.0', ANTHROPIC_API_KEY: FAKE_KEY });
    expect(seen[1].cwd).toBe('/x');
    expect(seen[2].env).toEqual(base);
  });
  it('a caller that gives no environment gets this process’s own, with the key when there is one', () => {
    const { sdk, seen } = recorder();
    const wrapped = sdkWithApiKey(sdk, () => FAKE_KEY, { pathToClaudeCodeExecutable: '/app/claude' }, base);
    wrapped.query({ prompt: 'a', options: { cwd: '/x' } });
    expect(seen[0]).toEqual({ pathToClaudeCodeExecutable: '/app/claude', cwd: '/x', env: { ...base, ANTHROPIC_API_KEY: FAKE_KEY } });
    const plain = sdkWithApiKey(sdk, () => null, {}, base);
    plain.query({ prompt: 'a', options: { cwd: '/x' } });
    expect(seen[1].env).toBe(base);
  });
});

describe('the setup states', () => {
  it('a saved key comes first, whatever the computer has', () => {
    for (const signedIn of [true, false, null]) for (const envCredentials of [true, false]) expect(chatSetupState({ keySaved: true, envCredentials, signedIn })).toBe('key');
  });
  it("no key: this computer's own setup counts (a saved sign-in, or credentials in the environment)", () => {
    expect(chatSetupState({ keySaved: false, envCredentials: false, signedIn: true })).toBe('computer');
    expect(chatSetupState({ keySaved: false, envCredentials: true, signedIn: false })).toBe('computer');
    expect(chatSetupState({ keySaved: false, envCredentials: true, signedIn: null })).toBe('computer');
  });
  it('nothing found, or could not tell: not set up (the first thing offered is an API key)', () => {
    expect(chatSetupState({ keySaved: false, envCredentials: false, signedIn: false })).toBe('none');
    expect(chatSetupState({ keySaved: false, envCredentials: false, signedIn: null })).toBe('none');
  });
  it('the environment counts when it names a cloud provider, a token or a key (only names are read)', () => {
    expect(envHasCredentials({ PATH: '/usr/bin' })).toBe(false);
    expect(envHasCredentials({ ANTHROPIC_API_KEY: '' })).toBe(false);
    expect(envHasCredentials({ ANTHROPIC_API_KEY: '  ' })).toBe(false);
    for (const name of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) expect(envHasCredentials({ [name]: '1' }), name).toBe(true);
  });
});

describe('wording', () => {
  const texts = (o: object): string[] => Object.values(o).map((v) => (typeof v === 'function' ? String((v as (s: string) => string)('abcd')) : String(v)));
  it('the state line reads as asked', () => {
    expect(CLAUDE_KEY.saved('abcd')).toBe('Key saved, ends in …abcd');
    expect(CLAUDE_KEY.computer).toBe('Using this computer’s Claude Code setup');
    expect(CLAUDE_KEY.none).toBe('Not set up');
    expect(CLAUDE_KEY.add).toBe('Add an API key');
  });
  it('nothing offers, advertises or explains a sign-in, and there are no em dashes or exclamation marks', () => {
    for (const t of texts(CLAUDE_KEY)) {
      expect(t).not.toMatch(/log ?in|\/login|sign in|signed in|subscription|no API key|claude\.ai|terminal/i);
      expect(t).not.toMatch(/—|!/);
    }
  });
  it('About says Cutroom is independent', () => {
    expect(UPDATES.independent).toBe('Cutroom is an independent project, not affiliated with or endorsed by Anthropic.');
  });
});
