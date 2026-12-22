/**
 * The Tasks panel: every heavy job Cutroom runs, in one list, with who started it,
 * progress, time left and Cancel (as in Final Cut Pro's Background Tasks). The jobs themselves stay
 * where they were (exports, preview copies, reversed copies, auto captions, animation renders); each
 * reports to the main process's task list (src/main/tasks.ts), which sends it to the page.
 */

/** 'machine': a command Claude runs on a render machine. */
export type TaskKind = 'export' | 'proxy' | 'captions' | 'animation' | 'cutout' | 'machine';
export type TaskState = 'waiting' | 'running' | 'failed' | 'done';

export interface TaskView {
  id: string;
  kind: TaskKind;
  /** What it makes, in plain words ("Export Trip.mp4", "Preview copy of talk.mov"). */
  title: string;
  /** Who started it: "You", or an agent's name. */
  by: string;
  state: TaskState;
  /** 0 to 1, or null while it cannot tell yet. */
  progress: number | null;
  /** Seconds left, once it can be told (null before). */
  secondsLeft: number | null;
  /** Why it failed, in plain words. */
  error?: string;
  /** It can be stopped from the panel. */
  cancellable: boolean;
  /** It can be started again from the panel (a failed animation render). */
  retryable?: boolean;
  /** What it is for: an animation's placeholder media id, a file path (so the page can match it). */
  subject?: string;
  startedAt: number;
  /** The render machine it runs on ("Dev PC"); absent on this computer. */
  machine?: string;
  /** A short line about where it is ("Dev PC is offline, waiting", "Uploading to Dev PC (40%)"). */
  note?: string;
}

/** Where a job runs, or why it waits, as its task row shows it. */
export interface TaskWhere {
  /** The render machine's name; null: this computer. */
  machine?: string | null;
  /** A short line; null clears it. */
  note?: string | null;
  /** It waits (for a machine). */
  waiting?: boolean;
}

/**
 * Time left from progress so far: elapsed × (1 − p) / p, once there is enough to go on (5% and
 * 2 seconds), rounded up to whole seconds. Null before that.
 */
export function secondsLeft(progress: number | null, runningMs: number): number | null {
  if (progress === null || !(progress >= 0.05) || runningMs < 2000) return null;
  if (progress >= 1) return 0;
  return Math.ceil(((runningMs / 1000) * (1 - progress)) / progress);
}

/** "12 s left", "3 min left", "1 h 5 min left". */
export function timeLeftLabel(seconds: number | null): string {
  if (seconds === null) return '';
  if (seconds < 60) return `${Math.max(1, seconds)} s left`;
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min left`;
  return `${Math.floor(min / 60)} h ${min % 60} min left`;
}

/** Tasks still going (the rail's count). */
export function activeTasks(tasks: readonly TaskView[]): number {
  return tasks.filter((t) => t.state === 'waiting' || t.state === 'running').length;
}
