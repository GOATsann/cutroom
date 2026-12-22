/**
 * Which toasts the tray shows, and which are kept. Pure, so it is
 * unit tested (tests/core/m41-review-ui.test.ts); the tray (components/Toasts.tsx) draws the result.
 *
 * - Errors and warnings stay until dismissed ("sticky"); info and agent toasts leave after their
 *   time on screen.
 * - Toasts on screen keep their places: a newer toast, an error too, never pushes one off; it
 *   waits under "+N more" for a free place.
 * - Free places go to errors and warnings first (at most two showing), then what agents did,
 *   then info, each oldest first.
 * - Errors never take every place: while a timed toast is waiting and the tray has room for two
 *   or more, the last free place is kept for it, so errors left on screen cannot hold the others
 *   back forever. (In a tray with room for one toast only, an error shows first.)
 * - The list keeps at most `cap` timed toasts (the oldest timed ones go first); an undismissed
 *   error or warning is never dropped.
 */

export type ToastTone = 'info' | 'warning' | 'error' | 'agent';

export interface ToastItem {
  id: number;
  text: string;
  tone: ToastTone;
  /** One button on the toast ("Show in folder" after an export); it also dismisses the toast. */
  action?: { label: string; run(): void; testId?: string };
}

/** How long an info or agent toast stays on screen (its own time, counted only while it shows). */
export const INFO_TOAST_MS = 6000;

/**
 * An info toast's time: INFO_TOAST_MS, or a shorter time a test build asks for (a positive number;
 * Toasts.tsx passes one only in dev and e2e builds, so a production toast always shows 6 s).
 */
export function infoToastMs(testOverride?: unknown): number {
  return typeof testOverride === 'number' && Number.isFinite(testOverride) && testOverride > 0 ? testOverride : INFO_TOAST_MS;
}

/** At most this many toasts show at once; the rest fold into "+N more". */
export const VISIBLE_TOASTS = 3;
/** At most this many errors and warnings show at once (the newest). */
export const VISIBLE_STICKY = 2;
/** Timed toasts kept in the list (shown or waiting). */
export const KEPT_TIMED = 20;

export const isSticky = (t: Pick<ToastItem, 'tone'>) => t.tone === 'error' || t.tone === 'warning';

/** A new toast: the same message again replaces the old one; old timed toasts beyond the cap go. */
export function addToast(list: readonly ToastItem[], item: ToastItem, cap = KEPT_TIMED): ToastItem[] {
  const next = [...list.filter((x) => x.text !== item.text || x.tone !== item.tone), item];
  let extra = next.filter((t) => !isSticky(t)).length - cap;
  if (extra <= 0) return next;
  return next.filter((t) => isSticky(t) || extra-- <= 0);
}

/**
 * The tray's order (everything, for the open list) and how many of its first ones show while it
 * is folded, given room for `fit` toasts. `onScreen`: the toasts showing now (folded).
 *
 * Toasts on screen keep their places: nothing new ever pushes one off. Free places go to waiting
 * toasts: errors and warnings first (at most two showing in all), then what agents did, then info,
 * each oldest first. An error takes the last free place only when no timed toast is waiting (or
 * the tray has room for one), so errors left on screen cannot hold the others back forever.
 */
export function trayLayout(toasts: readonly ToastItem[], fit: number, onScreen: ReadonlySet<number> = new Set()): { order: ToastItem[]; folded: number } {
  const room = Math.max(1, Math.min(fit, VISIBLE_TOASTS));
  const front = toasts.filter((t) => onScreen.has(t.id)).slice(0, room);
  const kept = new Set(front.map((t) => t.id));
  const waiting = toasts.filter((t) => !kept.has(t.id));
  const queue = [...waiting.filter(isSticky), ...waiting.filter((t) => t.tone === 'agent'), ...waiting.filter((t) => !isSticky(t) && t.tone !== 'agent')];
  let sticky = front.filter(isSticky).length;
  const rest: ToastItem[] = [];
  for (const t of queue) {
    const timedWaiting = queue.some((x) => !isSticky(x) && !kept.has(x.id));
    const free = room - front.length;
    const fits = free > 0 && (!isSticky(t) || (sticky < VISIBLE_STICKY && (free > 1 || !timedWaiting || room === 1)));
    // With nothing on screen, the first in line always shows.
    if (fits || front.length === 0) {
      front.push(t);
      kept.add(t.id);
      if (isSticky(t)) sticky += 1;
    } else rest.push(t);
  }
  return { order: [...front, ...rest], folded: Math.max(1, Math.min(front.length, room)) };
}
