import { chmod, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomicWrite';
import { NO_API_KEY, cleanApiKey, keyEnding, type ApiKeyStatus } from '../shared/chatSetup';

/**
 * The Anthropic API key for the built-in chat (Settings > Agents).
 *
 * - It is kept encrypted by the operating system's own store (Electron safeStorage: the Keychain on
 *   macOS, DPAPI on Windows, the desktop's secret service on Linux) in ONE file in the app's data
 *   folder, readable by this user only (mode 0600).
 * - It is never written to the settings file or a project, and never logged.
 * - The page only ever gets `status()`: whether a key is saved, its last four characters, and where it
 *   is kept. `key()` is for the main process, which passes it to the sessions it starts.
 * - Where the system has no real encryption (a Linux desktop without a secret service, where
 *   safeStorage falls back to a fixed password), nothing is written: the key is held in memory until
 *   Cutroom closes, and the page says so.
 */

/** The file in the app's data folder. Its content is the encrypted key, nothing else. */
export const API_KEY_FILE = 'anthropic-api-key.bin';

/** The encryption the store uses (Electron safeStorage in the app; a stand-in in tests). */
export interface KeyCrypt {
  /** True only when the system really encrypts (not safeStorage's plain-text fallback). */
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/** The parts of Electron's safeStorage this needs. */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(text: string): Promise<Buffer>;
  decryptStringAsync(data: Buffer): Promise<{ result: string }>;
  getSelectedStorageBackend?(): string;
}

/**
 * safeStorage as a KeyCrypt. On Linux the "basic_text" backend encrypts with a password that is the
 * same on every computer, and "unknown" means the backend could not be named, so neither counts as
 * encryption.
 */
export function safeStorageCrypt(storage: SafeStorageLike, platform: NodeJS.Platform = process.platform): KeyCrypt {
  return {
    async available() {
      try {
        if (!(await storage.isAsyncEncryptionAvailable())) return false;
        if (platform !== 'linux') return true;
        const backend = storage.getSelectedStorageBackend?.() ?? 'unknown';
        return backend !== 'basic_text' && backend !== 'unknown';
      } catch {
        return false;
      }
    },
    encrypt: (text) => storage.encryptStringAsync(text),
    decrypt: async (data) => (await storage.decryptStringAsync(data)).result,
  };
}

export class ApiKeyStore {
  private current: string | null = null;
  private kept: 'disk' | 'session' | null = null;
  private readonly file: string;

  constructor(
    dir: string,
    private readonly crypt: KeyCrypt,
  ) {
    this.file = join(dir, API_KEY_FILE);
  }

  /** Read the saved key at start. A file that cannot be decrypted (another user, a reset keychain) counts as no key. */
  async load(): Promise<void> {
    let data: Buffer;
    try {
      data = await readFile(this.file);
    } catch {
      return;
    }
    try {
      if (!(await this.crypt.available())) return;
      this.current = cleanApiKey(await this.crypt.decrypt(data));
      this.kept = 'disk';
      // An older copy of the file with wider permissions is tightened.
      await chmod(this.file, 0o600).catch(() => undefined);
    } catch {
      this.current = null;
      this.kept = null;
    }
  }

  /**
   * Save a key (it replaces the one before). With real encryption it is written to the data folder;
   * without, it is kept for this session only and any older file is removed. Throws plain text when
   * the key has the wrong shape.
   */
  async save(raw: unknown): Promise<ApiKeyStatus> {
    const key = cleanApiKey(raw);
    if (await this.crypt.available()) {
      try {
        await writeFileAtomic(this.file, await this.crypt.encrypt(key), 0o600);
      } catch {
        // The system's message could name internals; the key is never part of what is thrown.
        throw new Error("Cutroom couldn't save the key on this computer. Try again.");
      }
      this.kept = 'disk';
    } else {
      await unlink(this.file).catch(() => undefined);
      this.kept = 'session';
    }
    this.current = key;
    return this.status();
  }

  /** Remove the key from memory and from the data folder. */
  async remove(): Promise<ApiKeyStatus> {
    this.current = null;
    this.kept = null;
    await unlink(this.file).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw new Error("Cutroom couldn't delete the saved key file. Try again.");
    });
    return this.status();
  }

  /** What the page may know: never the key. */
  status(): ApiKeyStatus {
    return this.current ? { saved: true, ending: keyEnding(this.current), kept: this.kept } : NO_API_KEY;
  }

  /** The key itself, for the main process only. */
  key(): string | null {
    return this.current;
  }
}
