import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../main/atomicWrite';
import { CHAT_MODELS, DEFAULT_CHAT_MODEL, type ChatModelOption } from '../shared/settings';

/**
 * The chat's model list, live: the models this person's Claude account can use, as the
 * Claude Agent SDK reports them (Query.supportedModels(): value, displayName, description). Kept in the
 * app's data folder, read again at app start and at most once a day; offline or logged out, the last
 * list kept, else the built-in one (shared/settings.ts CHAT_MODELS).
 *
 * "default" is Claude Code's own recommended model (the SDK's "Default (recommended)" row): new people
 * get it, so a newer model needs no Cutroom update. A model the person picked stays pinned; if it leaves
 * the list, the chat uses the default and says so once in a quiet line.
 */

/** One row of Query.supportedModels() (the fields used here; sdk.d.ts ModelInfo). */
export interface SdkModelInfo {
  value: string;
  displayName?: string;
  description?: string;
  resolvedModel?: string;
}

export interface ModelList {
  models: ChatModelOption[];
  /** live: read now; cache: the list kept from an earlier read; builtin: never read on this computer. */
  source: 'live' | 'cache' | 'builtin';
  /** When the list was read (ISO), for live and cache. */
  fetchedAt?: string;
}

/** Read again after this long. */
export const MODELS_MAX_AGE_MS = 24 * 3600 * 1000;
/** A read that takes longer than this (no network, Claude Code starting slowly) is given up. */
export const MODELS_TIMEOUT_MS = 20_000;
const MAX_MODELS = 40;

const ID = /^[A-Za-z0-9][\w.:\-[\]]{0,99}$/;

/** The SDK's rows as the picker's options (bad rows dropped, "default" first, each id once). */
export function toOptions(rows: readonly SdkModelInfo[]): ChatModelOption[] {
  const out: ChatModelOption[] = [];
  for (const r of rows) {
    if (!r || typeof r.value !== 'string' || !ID.test(r.value) || out.some((m) => m.id === r.value)) continue;
    const label = (typeof r.displayName === 'string' && r.displayName.trim() ? r.displayName.trim() : r.value).slice(0, 80);
    const description = typeof r.description === 'string' ? r.description.trim().slice(0, 200) : '';
    const resolved = typeof r.resolvedModel === 'string' && ID.test(r.resolvedModel) ? r.resolvedModel : undefined;
    out.push({ id: r.value, label, ...(description ? { description } : {}), ...(resolved ? { resolved } : {}) });
    if (out.length >= MAX_MODELS) break;
  }
  const d = out.findIndex((m) => m.id === DEFAULT_CHAT_MODEL);
  if (d > 0) out.unshift(...out.splice(d, 1));
  return out;
}

/** The query the model read needs (the parts of the SDK's Query used here). */
interface ModelQuery {
  supportedModels?(): Promise<SdkModelInfo[]>;
  close?(): void;
}

/**
 * Ask the SDK for the models: a session that is started and closed without a message (the list comes
 * with Claude Code's start-up answer), so no model is called. Nothing of the person's own setup loads.
 */
export async function readModelsWithSdk(
  sdk: { query(params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): unknown },
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number },
): Promise<SdkModelInfo[]> {
  const abort = new AbortController();
  // A prompt stream that never sends a message, and ends when the read is done.
  const prompt = (async function* () {
    await new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
  })();
  const q = sdk.query({
    prompt,
    options: { cwd: options.cwd, settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: [], permissionMode: 'default', abortController: abort, ...(options.env ? { env: options.env } : {}) },
  }) as ModelQuery;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof q.supportedModels !== 'function') throw new Error('This Claude Agent SDK cannot list models.');
    return await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Reading the model list took too long.')), options.timeoutMs ?? MODELS_TIMEOUT_MS))),
    ]);
  } finally {
    clearTimeout(timer);
    abort.abort();
    try {
      q.close?.();
    } catch {
      // Already gone.
    }
  }
}

export interface ChatModelCatalogOptions {
  /** The cache file (in the app's data folder). */
  file: string;
  /** Read the list (the SDK; tests pass a stand-in). Throws when it can't (offline, logged out). */
  read(): Promise<SdkModelInfo[]>;
  now?(): number;
  maxAgeMs?: number;
}

interface CacheFile {
  fetchedAt: string;
  models: ChatModelOption[];
}

export class ChatModelCatalog {
  private list: ModelList = { models: [...CHAT_MODELS], source: 'builtin' };
  private loaded: Promise<void> | null = null;
  private reading: Promise<ModelList> | null = null;

  constructor(private readonly o: ChatModelCatalogOptions) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Read the cache file once. */
  private load(): Promise<void> {
    this.loaded ??= readFile(this.o.file, 'utf8')
      .then((text) => {
        const c = JSON.parse(text) as Partial<CacheFile>;
        const models = Array.isArray(c.models) ? toOptions(c.models.map((m) => ({ value: m?.id, displayName: m?.label, description: m?.description, resolvedModel: m?.resolved }) as SdkModelInfo)) : [];
        if (models.length && typeof c.fetchedAt === 'string' && Number.isFinite(Date.parse(c.fetchedAt))) this.list = { models, source: 'cache', fetchedAt: c.fetchedAt };
      })
      .catch(() => undefined);
    return this.loaded;
  }

  /** The list now (the cache, or the built-in one, until a read lands). */
  async current(): Promise<ModelList> {
    await this.load();
    return this.list;
  }

  /** Is the list older than a day (or never read)? */
  private stale(): boolean {
    if (this.list.source === 'builtin' || !this.list.fetchedAt) return true;
    return this.now() - Date.parse(this.list.fetchedAt) >= (this.o.maxAgeMs ?? MODELS_MAX_AGE_MS);
  }

  /**
   * Read the list again when it is older than a day (or `force`); one read at a time. A failed read keeps
   * what there was (the cache, or the built-in list).
   */
  async refresh(force = false): Promise<ModelList> {
    await this.load();
    if (!force && !this.stale()) return this.list;
    this.reading ??= (async () => {
      try {
        const models = toOptions(await this.o.read());
        if (!models.length) return this.list;
        const fetchedAt = new Date(this.now()).toISOString();
        this.list = { models, source: 'live', fetchedAt };
        await mkdir(dirname(this.o.file), { recursive: true }).catch(() => undefined);
        await writeFileAtomic(this.o.file, JSON.stringify({ fetchedAt, models } satisfies CacheFile, null, 1), 0o600).catch(() => undefined);
        return this.list;
      } catch {
        return this.list;
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }

  /**
   * The model a turn runs with: the default is left to Claude Code (undefined), a pinned pick is passed
   * as it is while the list has it. A pick the account's list (read live or kept) no longer has falls back
   * to the default, with a note; against the built-in list nothing is known, so the pick is tried.
   */
  async resolve(picked: string): Promise<{ model?: string; note?: string }> {
    await this.load();
    if (!picked || picked === DEFAULT_CHAT_MODEL) return {};
    const { models, source } = this.list;
    if (source === 'builtin' || models.some((m) => m.id === picked || m.resolved === picked)) return { model: picked };
    const name = CHAT_MODELS.find((m) => m.id === picked)?.label ?? picked;
    const def = models.find((m) => m.id === DEFAULT_CHAT_MODEL)?.label ?? 'the default model';
    return { note: `${name} is no longer offered for your account, so this chat uses ${def.replace(/\s*\(recommended\)$/i, '')}. Pick another model in the composer or in Settings > Agents.` };
  }
}
