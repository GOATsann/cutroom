import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../main/atomicWrite';
import { newToken } from './access';

/**
 * One key per connected agent. Each outside agent
 * (Claude Code, Codex, Cursor, another MCP app) gets its own key, so one can be
 * revoked without breaking the others. An install that had the single token from
 * an early version keeps it as the "Key from an earlier version" entry, working
 * until it is revoked; a new install has no such entry. The local `cutroom mcp`
 * command has its own internal key (agent-access.json), which is never listed and
 * never revoked here, so revoking keys never breaks it.
 *
 * Keys are stored in the app's data folder, readable only by you (0600). They are
 * compared in constant time, against a hash, so a wrong key takes as long to refuse
 * whichever key it is closest to.
 */

export type AgentClient = 'claude-code' | 'codex' | 'cursor' | 'other';
export const AGENT_CLIENTS: readonly AgentClient[] = ['claude-code', 'codex', 'cursor', 'other'];
export const LEGACY_KEY_ID = 'legacy';
export const LEGACY_NAME = 'Key from an earlier version';
/** The local `cutroom mcp` command's own key (not listed). */
export const INTERNAL_KEY_ID = 'internal';
export const KEYS_FILE = 'agent-keys.json';
const MAX_KEYS = 32;
const NAME_MAX = 40;

export interface AgentKey {
  id: string;
  name: string;
  client: AgentClient | 'legacy';
  token: string;
  createdAt: string;
}

/** What the page may see about a key (never the key itself unless asked for with Show). */
export interface AgentKeyInfo {
  id: string;
  name: string;
  client: AgentClient | 'legacy';
  createdAt: string;
}

interface KeysFile {
  keys: AgentKey[];
  /** The single token an earlier version used for every agent, kept until revoked (null: none). */
  legacy: { token: string; createdAt: string } | null;
}

/** A name for a key: visible text, no invisible or direction characters, at most 40 characters. */
export function cleanKeyName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g, '').trim().slice(0, NAME_MAX);
  return s ? s : null;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export class AgentKeyStore {
  private file: KeysFile = { keys: [], legacy: null };

  /** `internalToken` is the local `cutroom mcp` command's key (agent-access.json). */
  constructor(
    private readonly dir: string,
    private readonly internalToken: () => string,
  ) {}

  /**
   * Read the keys. `migrate`: the single token of an install from an early version,
   * used only when there is no keys file yet; it becomes the "Key from an earlier version".
   */
  async load(migrate: string | null = null): Promise<void> {
    let raw: string | null = null;
    try {
      raw = await readFile(join(this.dir, KEYS_FILE), 'utf8');
    } catch {
      raw = null;
    }
    if (raw === null) {
      this.file = { keys: [], legacy: migrate && migrate.length >= 32 ? { token: migrate, createdAt: new Date().toISOString() } : null };
      if (this.file.legacy) await this.save();
      return;
    }
    try {
      const v = JSON.parse(raw) as Partial<KeysFile>;
      const keys = Array.isArray(v.keys) ? v.keys : [];
      this.file = {
        legacy: v.legacy && typeof v.legacy.token === 'string' && v.legacy.token.length >= 32 ? { token: v.legacy.token, createdAt: String(v.legacy.createdAt ?? '') } : null,
        keys: keys
          .filter((k): k is AgentKey => Boolean(k) && typeof k.id === 'string' && /^k_[a-f0-9]{16}$/.test(k.id) && typeof k.token === 'string' && k.token.length >= 32 && AGENT_CLIENTS.includes(k.client as AgentClient))
          .map((k) => ({ id: k.id, name: cleanKeyName(k.name) ?? 'Agent', client: k.client, token: k.token, createdAt: typeof k.createdAt === 'string' ? k.createdAt : new Date(0).toISOString() }))
          .slice(0, MAX_KEYS),
      };
    } catch {
      this.file = { keys: [], legacy: null };
    }
  }

  private async save(): Promise<void> {
    await writeFileAtomic(join(this.dir, KEYS_FILE), JSON.stringify(this.file, null, 2), 0o600);
  }

  /** Every listed key that works now, the key from an earlier version first (while it is there). */
  private all(): AgentKey[] {
    const legacy: AgentKey[] = this.file.legacy ? [{ id: LEGACY_KEY_ID, name: LEGACY_NAME, client: 'legacy', token: this.file.legacy.token, createdAt: this.file.legacy.createdAt }] : [];
    return [...legacy, ...this.file.keys];
  }

  list(): AgentKeyInfo[] {
    return this.all().map(({ token: _t, ...info }) => info);
  }

  /** The key itself (for Show and Copy), or null. */
  token(id: unknown): string | null {
    return this.all().find((k) => k.id === id)?.token ?? null;
  }

  async create(name: unknown, client: unknown): Promise<AgentKeyInfo> {
    const n = cleanKeyName(name);
    if (!n) throw new Error('Give the agent a name.');
    if (!AGENT_CLIENTS.includes(client as AgentClient)) throw new Error('Unknown kind of agent.');
    if (this.file.keys.length >= MAX_KEYS) throw new Error(`At most ${MAX_KEYS} agent keys. Revoke one you no longer use.`);
    const key: AgentKey = { id: `k_${randomBytes(8).toString('hex')}`, name: n, client: client as AgentClient, token: newToken(), createdAt: new Date().toISOString() };
    this.file.keys.push(key);
    await this.save();
    const { token: _t, ...info } = key;
    return info;
  }

  async rename(id: unknown, name: unknown): Promise<void> {
    const n = cleanKeyName(name);
    const k = this.file.keys.find((x) => x.id === id);
    if (!k || !n) throw new Error('That key or name is not valid.');
    k.name = n;
    await this.save();
  }

  /** Revoke a key (the older shared key too): it stops working at once. Returns whether one was revoked. */
  async revoke(id: unknown): Promise<boolean> {
    if (id === LEGACY_KEY_ID) {
      if (!this.file.legacy) return false;
      this.file.legacy = null;
    } else {
      const before = this.file.keys.length;
      this.file.keys = this.file.keys.filter((k) => k.id !== id);
      if (this.file.keys.length === before) return false;
    }
    await this.save();
    return true;
  }

  /** Revoke every listed key (the address changed: agents set up for the old one may have sent theirs elsewhere). */
  async revokeAll(): Promise<void> {
    this.file = { keys: [], legacy: null };
    await this.save();
  }

  /**
   * Which key a request's "Authorization: Bearer <key>" header carries, or null. Every
   * key is compared (in constant time, as SHA-256 digests), so the time taken does not
   * depend on which key, if any, matched.
   */
  match(header: string | undefined): string | null {
    const m = /^Bearer (.+)$/.exec(header ?? '');
    const given = digest(m ? m[1] : '');
    let found: string | null = null;
    const internal = this.internalToken();
    for (const k of [...this.all(), ...(internal ? [{ id: INTERNAL_KEY_ID, token: internal }] : [])]) {
      if (timingSafeEqual(given, digest(k.token)) && m) found = k.id;
    }
    return found;
  }
}
