import { useEffect, useState } from 'react';
import { CHAT_MODELS, DEFAULT_CHAT_MODEL, type ChatModelOption } from '../../shared/settings';

/**
 * The chat's model list in the page: the live list the main process reads from the Claude
 * Agent SDK for this account (agent/chatModels.ts), asked once per page and shared by the composer's
 * picker, Settings > Agents and the Agents page. Until it answers (or without it), the built-in list.
 */

let shared: ChatModelOption[] | null = null;
let asking: Promise<ChatModelOption[]> | null = null;

function ask(): Promise<ChatModelOption[]> {
  asking ??= (window.cutroom?.chatModels?.() ?? Promise.resolve(null))
    .then((r) => (r && r.models.length ? r.models : [...CHAT_MODELS]))
    .catch(() => [...CHAT_MODELS])
    .then((list) => (shared = list));
  return asking;
}

export function useChatModels(): ChatModelOption[] {
  const [list, setList] = useState<ChatModelOption[]>(shared ?? [...CHAT_MODELS]);
  useEffect(() => {
    let live = true;
    void ask().then((l) => live && setList(l));
    return () => {
      live = false;
    };
  }, []);
  return list;
}

/** The options a picker shows: the list, plus a pinned pick it no longer has (so the select still shows it). */
export function modelOptions(list: readonly ChatModelOption[], picked: string): ChatModelOption[] {
  if (!picked || list.some((m) => m.id === picked || m.resolved === picked)) return [...list];
  return [...list, CHAT_MODELS.find((m) => m.id === picked) ?? { id: picked, label: picked, description: 'Not offered for your account now: the chat uses the default' }];
}

/**
 * The options in two groups: the newest of each family (Opus, Sonnet...) with everything that has no
 * version in its name, and the older versions, which a picker lists apart. The order is kept.
 */
export function splitModels(list: readonly ChatModelOption[]): { newest: ChatModelOption[]; older: ChatModelOption[] } {
  const version = (m: ChatModelOption) => {
    const r = /^(?:Claude )?([A-Za-z]+) (\d+)(?:\.(\d+))?/.exec(m.label);
    return r ? { family: r[1].toLowerCase(), n: Number(r[2]) * 1000 + Number(r[3] ?? 0) } : null;
  };
  const top = new Map<string, number>();
  for (const m of list) {
    const v = version(m);
    if (v) top.set(v.family, Math.max(top.get(v.family) ?? 0, v.n));
  }
  const isOlder = (m: ChatModelOption) => {
    const v = version(m);
    return v !== null && v.n < top.get(v.family)!;
  };
  return { newest: list.filter((m) => !isOlder(m)), older: list.filter(isOlder) };
}

/** A model's short name for the composer ("Opus 5.5", "Default"). */
export function modelName(list: readonly ChatModelOption[], id: string | undefined): string {
  const m = list.find((x) => x.id === (id || DEFAULT_CHAT_MODEL)) ?? CHAT_MODELS.find((x) => x.id === (id || DEFAULT_CHAT_MODEL));
  return (m?.label ?? id ?? 'Default').replace(/^Claude /, '').replace(/\s*\(recommended\)$/i, '');
}
