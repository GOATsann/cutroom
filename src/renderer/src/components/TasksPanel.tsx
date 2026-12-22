import { AlertCircle, Check, Clapperboard, Captions, Copy, RotateCcw, ScanFace, Server, Sparkle, Upload, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { timeLeftLabel, type TaskKind, type TaskView } from '../../../shared/tasks';
import { PANEL_FILTER, TASKS } from '../strings';
import { Button, type Icon } from './ui';

const KIND_ICON: Record<TaskKind, Icon> = {
  export: Upload,
  proxy: Copy,
  captions: Captions,
  animation: Clapperboard,
  cutout: ScanFace,
  machine: Server,
};

interface Props {
  tasks: readonly TaskView[];
  /** The Filter row (and its note) at the top. */
  head?: ReactNode;
  /** The timeline a task belongs to (an animation render), by task id. */
  tags?: ReadonlyMap<string, string>;
  /** The filters leave tasks out (the empty state says so). */
  filtered?: boolean;
  onCancel(id: string): void;
  onRetry(id: string): void;
  onDismiss(id: string): void;
  /** Open Settings > Render machines (a job waiting for a machine links there). */
  onOpenMachines?(): void;
}

/** A job waiting for a machine ("Dev PC is offline, waiting"): the note replaces "Waiting" and links to the machines. */
const waitsForMachine = (t: TaskView): boolean => t.state === 'waiting' && Boolean(t.note && /waiting$/.test(t.note));

/**
 * The Tasks panel: every heavy job with who started it, its progress, time left and
 * Cancel. Running ones first, newest first within each state.
 */
export function TasksPanel(p: Props) {
  const order = { running: 0, waiting: 1, failed: 2, done: 3 } as const;
  const list = [...p.tasks].sort((a, b) => order[a.state] - order[b.state] || b.startedAt - a.startedAt);
  if (!list.length) {
    return (
      <div className="pane-scroll" data-testid="tasks-panel">
        {p.head}
        <div className="empty">
          <div className="empty-title">{p.filtered ? PANEL_FILTER.noneHere : TASKS.empty}</div>
          <div className="empty-line">{p.filtered ? PANEL_FILTER.noneHereLine : TASKS.emptyLine}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="pane-scroll" data-testid="tasks-panel">
      {p.head}
      <div className="list tasks-list">
        {list.map((t) => {
          const KindIcon = KIND_ICON[t.kind];
          const pct = t.progress === null ? null : Math.floor(t.progress * 100);
          const agent = t.by !== 'You' && t.by !== 'Cutroom';
          return (
            <div key={t.id} className={`task-row ${t.state}`} data-testid="task-row" data-kind={t.kind} data-state={t.state} data-subject={t.subject}>
              <span className={`task-icon${agent ? ' agent' : ''}`} aria-hidden>
                {t.state === 'done' ? <Check size={14} strokeWidth={2} /> : t.state === 'failed' ? <AlertCircle size={14} strokeWidth={2} /> : agent ? <Sparkle size={14} strokeWidth={1.75} /> : <KindIcon size={14} strokeWidth={1.75} />}
              </span>
              <div className="task-main">
                <span className="task-title ellipsis" title={t.title}>
                  {t.title}
                </span>
                <span className="task-meta">
                  <span>{TASKS.by(t.by)}</span>
                  {t.machine && (
                    <span className="task-machine" data-testid="task-machine">
                      {TASKS.on(t.machine)}
                    </span>
                  )}
                  {p.tags?.get(t.id) && (
                    <span className="reason place-tag" data-testid="row-timeline">
                      {p.tags.get(t.id)}
                    </span>
                  )}
                  {t.state === 'waiting' && <span>{waitsForMachine(t) ? t.note : TASKS.waiting}</span>}
                  {waitsForMachine(t) && p.onOpenMachines && (
                    <button type="button" className="link-btn" title={TASKS.openMachinesTip} data-testid="task-open-machines" onClick={() => p.onOpenMachines?.()}>
                      {TASKS.openMachines}
                    </button>
                  )}
                  {t.state === 'running' && pct !== null && <span className="mono">{TASKS.percent(pct)}</span>}
                  {t.state === 'running' && t.secondsLeft !== null && <span className="mono" data-testid="task-time-left">{timeLeftLabel(t.secondsLeft)}</span>}
                  {t.state === 'done' && <span>{TASKS.done}</span>}
                  {t.state === 'failed' && <span className="task-failed">{TASKS.failed}</span>}
                </span>
                {(t.state === 'running' || t.state === 'waiting') && (
                  <span
                    className={`task-bar${pct === null ? ' busy' : ''}${agent ? ' agent' : ''}`}
                    role="progressbar"
                    aria-label={t.title}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct ?? undefined}
                  >
                    <span className="fill" style={{ width: `${Math.max(2, pct ?? 0)}%` }} />
                  </span>
                )}
                {t.note && !waitsForMachine(t) && (t.state === 'running' || t.state === 'waiting') && (
                  <span className="task-note" data-testid="task-note">
                    {t.note}
                  </span>
                )}
                {t.state === 'failed' && t.error && (
                  <span className="task-error" data-testid="task-error">
                    {t.error}
                  </span>
                )}
              </div>
              <div className="task-actions">
                {t.cancellable && (t.state === 'running' || t.state === 'waiting') && (
                  <Button size="sm" icon={X} label={TASKS.cancelTip(t.title)} testId="task-cancel" onClick={() => p.onCancel(t.id)}>
                    {TASKS.cancel}
                  </Button>
                )}
                {t.state === 'failed' && t.retryable && (
                  <Button size="sm" icon={RotateCcw} label={TASKS.retry} testId="task-retry" onClick={() => p.onRetry(t.id)}>
                    {TASKS.retry}
                  </Button>
                )}
                {(t.state === 'failed' || t.state === 'done') && <Button size="sm" icon={X} label={TASKS.dismiss} testId="task-dismiss" onClick={() => p.onDismiss(t.id)} />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
