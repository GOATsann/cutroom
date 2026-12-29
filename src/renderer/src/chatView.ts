/**
 * The chat panel's pure logic (no React, no DOM), so unit tests check it.
 *
 * - groupToolCards: CONSECUTIVE tool cards of the same tool fold into one card ("Previewed its work ×4"),
 *   collapsed by default; anything between them (Claude's text, another tool) starts a new run. A report
 *   (write_feedback) always has a card of its own: it waits for the person.
 * - The scroll rule: the view sticks to the bottom only while you are at the bottom. Scrolled up, nothing
 *   new ever moves it; new content shows "New messages" instead, which jumps down and sticks again.
 */

import { isSkillName, skillTitle } from '../../shared/skills';
import { CHAT_SKILL } from './strings';

export interface ToolLike {
  kind: 'tool';
  id: string;
  name: string;
  state: 'running' | 'done' | 'error';
  images?: string[];
}

export type ChatRow<T> = { kind: 'item'; item: T } | { kind: 'group'; id: string; name: string; items: ToolLike[] };

/** The label of open_skill's card: "Used skill: Covers". Several cards in a row name each skill once. */
export function skillLabel(cards: readonly { state: ToolLike['state']; input?: Record<string, unknown> }[]): string {
  if (cards.some((c) => c.state === 'running')) return CHAT_SKILL.opening;
  const opened = cards.filter((c) => c.state === 'done').map((c) => c.input?.name);
  const titles = [...new Set(opened.filter(isSkillName).map(skillTitle))];
  if (!titles.length) return cards.some((c) => c.state === 'error') ? CHAT_SKILL.failed : CHAT_SKILL.list;
  return titles.length === 1 ? CHAT_SKILL.used(titles[0]) : CHAT_SKILL.usedSeveral(titles.join(', '));
}

/** Rows for the conversation: a run of two or more cards of one tool is one group. */
export function groupToolCards<T extends { kind: string; id: string }>(items: readonly T[]): ChatRow<T>[] {
  const out: ChatRow<T>[] = [];
  let run: ToolLike[] = [];
  const flush = () => {
    if (run.length === 1) out.push({ kind: 'item', item: run[0] as unknown as T });
    else if (run.length > 1) out.push({ kind: 'group', id: `g:${run[0].id}`, name: run[0].name, items: run });
    run = [];
  };
  for (const it of items) {
    if (it.kind === 'tool' && (it as unknown as ToolLike).name !== 'write_feedback') {
      const t = it as unknown as ToolLike;
      if (run.length && run[0].name !== t.name) flush();
      run.push(t);
    } else {
      flush();
      out.push({ kind: 'item', item: it });
    }
  }
  flush();
  return out;
}

/** The result of a call that ended because the person pressed Stop (Claude Code's words, or Cutroom's). */
export function wasStopped(result: string | undefined): boolean {
  return /^The user doesn't want to proceed|interrupted by user|was canceled/.test(result ?? '');
}

/**
 * A group's state: running while any card runs, failed when any failed, else done. Looks at footage
 * failed only when all did: one file without a picture (a sound file) is an answer, not a problem.
 */
export function groupState(items: readonly ToolLike[]): 'running' | 'done' | 'error' {
  if (items.some((t) => t.state === 'running')) return 'running';
  const failed = items.filter((t) => t.state === 'error').length;
  return failed === items.length || (failed > 0 && items[0].name !== 'look_at_footage') ? 'error' : 'done';
}

/** Every picture of a group, in order (the compact strip), at most `max`. */
export function groupImages(items: readonly ToolLike[], max = 12): string[] {
  return items.flatMap((t) => t.images ?? []).slice(0, max);
}

/** How close to the bottom (px) still counts as "at the bottom". */
export const STICK_SLACK = 24;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function atBottom(m: ScrollMetrics, slack = STICK_SLACK): boolean {
  return m.scrollHeight - m.clientHeight - m.scrollTop <= slack;
}

export interface StickState {
  /** Follow new content to the bottom. */
  stick: boolean;
  /** Something new arrived while you were scrolled up ("New messages" shows). */
  unseen: boolean;
}

export const STICK_START: StickState = { stick: true, unseen: false };

/** You scrolled (or the view did): stick again only once you are back at the bottom. */
export function afterScroll(s: StickState, m: ScrollMetrics): StickState {
  const bottom = atBottom(m);
  return { stick: bottom, unseen: bottom ? false : s.unseen };
}

/** New content (a message, streamed text, a card): scroll down only when sticking; else mark it unseen. */
export function afterContent(s: StickState): { state: StickState; scrollToBottom: boolean } {
  return s.stick ? { state: s, scrollToBottom: true } : { state: { stick: false, unseen: true }, scrollToBottom: false };
}

/** "New messages", the End key, or sending a message: go to the bottom and stick again. */
export function afterJump(): StickState {
  return { stick: true, unseen: false };
}
