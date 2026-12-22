import { History as HistoryIcon, ListChecks, MessageSquare, Plug, Sparkle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { keys, type Icon } from './ui';

/** The Chat icon twinkles once per window (on boot), not again each time a project opens. */
let bootTwinkleDone = false;

/**
 * How many times the Chat icon has twinkled: once on boot, and once more each time
 * Claude finishes a reply while the chat is closed. The count is the icon's key, so
 * a new value replays the one-shot CSS animation.
 */
function useChatTwinkle(working: boolean, chatOpen: boolean): number {
  const [n, setN] = useState(() => (bootTwinkleDone ? 0 : 1));
  useEffect(() => {
    bootTwinkleDone = true;
  }, []);
  const wasWorking = useRef(working);
  useEffect(() => {
    if (wasWorking.current && !working && !chatOpen) setN((x) => x + 1);
    wasWorking.current = working;
  }, [working, chatOpen]);
  return n;
}

export type PanelTab = 'comments' | 'history' | 'tasks';

interface Props {
  chatOpen: boolean;
  panel: PanelTab | null;
  /** The agent is working (the Chat tab pulses while the chat is hidden). */
  chatWorking: boolean;
  openComments: number;
  /** Agent changes you have not seen in History yet. */
  unseenHistory: number;
  /** Heavy tasks waiting or running (the Tasks tab's count). */
  activeTasks?: number;
  agentsOpen: boolean;
  onChat(): void;
  onPanel(tab: PanelTab): void;
  onAgents(): void;
}

function Tab({ icon: I, label, shortcut, on, count, tone, testId, pulse, claude, twinkle, onClick }: { icon: Icon; label: string; shortcut?: string; on: boolean; count?: number; tone?: 'comment' | 'agent'; testId: string; pulse?: boolean; claude?: boolean; twinkle?: number; onClick(): void }) {
  return (
    <button
      type="button"
      className={`rail-tab${on ? ' on' : ''}${claude ? ' claude' : ''}`}
      aria-pressed={on}
      title={shortcut ? `${label} (${keys(shortcut)})` : label}
      aria-label={count ? `${label}, ${count}` : label}
      data-testid={testId}
      data-twinkle={twinkle}
      onClick={onClick}
    >
      <span key={twinkle} className={`rail-icon${twinkle ? ' twinkle' : ''}`} aria-hidden>
        <I size={16} strokeWidth={1.75} />
      </span>
      {pulse && <span className="rail-pulse" data-testid="rail-chat-working" aria-hidden />}
      {count ? (
        <span className={`rail-count ${tone ?? ''}`} data-testid={`${testId}-count`}>
          {count > 99 ? '99+' : count}
        </span>
      ) : null}
    </button>
  );
}

/**
 * The rail at the far right: icon-only Chat, Comments, History and
 * Tasks tabs (names in the tooltip and aria-label) with counts, and the Agents button
 * at its foot. Always visible.
 */
export function RightRail(p: Props) {
  const twinkle = useChatTwinkle(p.chatWorking, p.chatOpen);
  return (
    <nav className="rail" aria-label="Side panels" data-testid="rail">
      <Tab icon={Sparkle} label="Chat" shortcut="Mod+J" on={p.chatOpen} testId="rail-chat" pulse={p.chatWorking && !p.chatOpen} claude twinkle={twinkle} onClick={p.onChat} />
      <Tab icon={MessageSquare} label="Comments" shortcut="Mod+Shift+C" on={p.panel === 'comments'} count={p.openComments} tone="comment" testId="rail-comments" onClick={() => p.onPanel('comments')} />
      <Tab icon={HistoryIcon} label="History" shortcut="Mod+Y" on={p.panel === 'history'} count={p.unseenHistory} tone="agent" testId="rail-history" onClick={() => p.onPanel('history')} />
      <Tab icon={ListChecks} label="Tasks" on={p.panel === 'tasks'} count={p.activeTasks} testId="rail-tasks" onClick={() => p.onPanel('tasks')} />
      <span className="grow" />
      <button type="button" className={`rail-foot${p.agentsOpen ? ' on' : ''}`} aria-pressed={p.agentsOpen} title={`Agents (${keys('Mod+Shift+K')})`} aria-label="Agents" data-testid="rail-agents" onClick={p.onAgents}>
        <Plug size={16} strokeWidth={1.75} aria-hidden />
      </button>
    </nav>
  );
}
