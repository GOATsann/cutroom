import { secondsLeft, type TaskKind, type TaskState, type TaskView, type TaskWhere } from '../shared/tasks';

/**
 * The main process's list of heavy tasks, shown in the Tasks panel. Existing jobs are not
 * rewritten: each one adds itself here where it starts and reports where it already reports progress.
 * Cancel and Retry call back into the job's own code. Finished tasks stay a while (done ones for a
 * minute, failed ones until dismissed or retried), so the panel can say what happened.
 */

export interface TaskStart {
  kind: TaskKind;
  title: string;
  by: string;
  subject?: string;
  /** Starts as waiting (in a queue) or running. */
  state?: 'waiting' | 'running';
  cancel?: () => void;
  retry?: () => void;
}

interface Entry {
  view: TaskView;
  /** When it started running (time left counts from here). */
  runningSince: number | null;
  cancel?: () => void;
  retry?: () => void;
  removeTimer?: ReturnType<typeof setTimeout>;
}

export interface TaskRegistryOptions {
  /** Called (throttled) whenever the list changes. */
  onChange?(tasks: TaskView[]): void;
  now?: () => number;
  /** How long a done task stays listed. */
  keepDoneMs?: number;
  /** At most this many updates a second are sent. */
  throttleMs?: number;
  /** Listed tasks at most (the oldest finished ones go first). */
  max?: number;
}

export class TaskRegistry {
  private readonly tasks = new Map<string, Entry>();
  private next = 1;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: TaskRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** A new task; returns its id. */
  add(start: TaskStart): string {
    const id = `task${this.next++}`;
    const at = this.now();
    const state = start.state ?? 'running';
    this.tasks.set(id, {
      view: { id, kind: start.kind, title: start.title, by: start.by, state, progress: null, secondsLeft: null, cancellable: Boolean(start.cancel), ...(start.subject ? { subject: start.subject } : {}), startedAt: at },
      runningSince: state === 'running' ? at : null,
      cancel: start.cancel,
      retry: start.retry,
    });
    this.trim();
    this.changed();
    return id;
  }

  /** Progress (0 to 1) or a new state. Unknown ids are ignored (the task may have been dismissed). */
  update(id: string, change: { progress?: number | null; state?: TaskState; title?: string; by?: string; machine?: string | null; note?: string | null }): void {
    const e = this.tasks.get(id);
    if (!e || e.view.state === 'done' || e.view.state === 'failed') return;
    // Where it runs, and a short line about it (null clears each).
    if (change.machine !== undefined) {
      if (change.machine) e.view.machine = change.machine.slice(0, 40);
      else delete e.view.machine;
    }
    if (change.note !== undefined) {
      if (change.note) e.view.note = change.note.slice(0, 120);
      else delete e.view.note;
    }
    if (change.state === 'running' && e.runningSince === null) e.runningSince = this.now();
    if (change.state) e.view.state = change.state;
    if (change.title) e.view.title = change.title;
    if (change.by) e.view.by = change.by;
    if (change.progress !== undefined) e.view.progress = change.progress === null ? null : Math.max(0, Math.min(1, change.progress));
    e.view.secondsLeft = e.runningSince === null ? null : secondsLeft(e.view.progress, this.now() - e.runningSince);
    this.changed();
  }

  /** Done: listed for a minute more, then gone. */
  finish(id: string): void {
    const e = this.tasks.get(id);
    if (!e) return;
    Object.assign(e.view, { state: 'done' as const, progress: 1, secondsLeft: 0, cancellable: false });
    delete e.view.retryable;
    delete e.view.note;
    e.cancel = undefined;
    e.removeTimer = setTimeout(() => this.remove(id), this.options.keepDoneMs ?? 60_000);
    e.removeTimer.unref?.();
    this.changed();
  }

  /** Failed with a plain reason; stays until dismissed, retried or replaced. */
  fail(id: string, error: string): void {
    const e = this.tasks.get(id);
    if (!e) return;
    Object.assign(e.view, { state: 'failed' as const, secondsLeft: null, cancellable: false, error });
    if (e.retry) e.view.retryable = true;
    delete e.view.note;
    e.cancel = undefined;
    this.changed();
  }

  /** Stopped (by Cancel or because nothing needs it any more): gone from the list at once. */
  remove(id: string): void {
    const e = this.tasks.get(id);
    if (!e) return;
    if (e.removeTimer) clearTimeout(e.removeTimer);
    this.tasks.delete(id);
    this.changed();
  }

  /** The panel's Cancel. Returns false when it cannot be stopped. */
  cancel(id: string): boolean {
    const e = this.tasks.get(id);
    if (!e?.cancel || (e.view.state !== 'running' && e.view.state !== 'waiting')) return false;
    const stop = e.cancel;
    this.remove(id);
    stop();
    return true;
  }

  /** The panel's Retry (a failed task that can start again): the old row goes, the job adds a new one. */
  retry(id: string): boolean {
    const e = this.tasks.get(id);
    if (!e?.retry || e.view.state !== 'failed') return false;
    const again = e.retry;
    this.remove(id);
    again();
    return true;
  }

  /** Remove a finished or failed row (the panel's Dismiss). */
  dismiss(id: string): boolean {
    const e = this.tasks.get(id);
    if (!e || e.view.state === 'running' || e.view.state === 'waiting') return false;
    this.remove(id);
    return true;
  }

  /** Where a task runs or why it waits (a waiting task shows as waiting, its time left reset). */
  where(id: string, w: TaskWhere): void {
    const e = this.tasks.get(id);
    if (!e) return;
    if (w.waiting === true && e.view.state === 'running') {
      e.view.state = 'waiting';
      e.runningSince = null;
      e.view.progress = null;
    }
    this.update(id, { ...(w.machine !== undefined ? { machine: w.machine } : {}), ...(w.note !== undefined ? { note: w.note } : {}), ...(w.waiting === false && e.view.state === 'waiting' ? { state: 'running' as const } : {}) });
  }

  get(id: string): TaskView | null {
    const e = this.tasks.get(id);
    return e ? { ...e.view } : null;
  }

  list(): TaskView[] {
    return [...this.tasks.values()].map((e) => ({ ...e.view }));
  }

  /** Everything stops (the project closed): rows of running and waiting tasks go. */
  clear(kind?: TaskKind): void {
    for (const [id, e] of [...this.tasks]) if (!kind || e.view.kind === kind) this.remove(id);
  }

  private trim(): void {
    const max = this.options.max ?? 100;
    if (this.tasks.size <= max) return;
    for (const [id, e] of this.tasks) {
      if (this.tasks.size <= max) break;
      if (e.view.state === 'done' || e.view.state === 'failed') this.remove(id);
    }
  }

  private changed(): void {
    const send = this.options.onChange;
    if (!send || this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      send(this.list());
    }, this.options.throttleMs ?? 200);
    this.pending.unref?.();
  }
}
