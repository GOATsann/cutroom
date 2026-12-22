import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, CircleAlert, Info, Sparkles, TriangleAlert, X } from 'lucide-react';
import { VISIBLE_TOASTS, infoToastMs, trayLayout, type ToastItem, type ToastTone } from '../toastQueue';

export { VISIBLE_TOASTS, type ToastItem, type ToastTone };

/** How long an info or agent toast stays on screen (shown, not hovered). */
/** How long an info toast shows (toastQueue.ts). Test builds can make it shorter; never in production. */
function toastMs(): number {
  return infoToastMs(import.meta.env.DEV || import.meta.env.MODE === 'e2e' ? (window as unknown as { __cutroomToastMs?: unknown }).__cutroomToastMs : undefined);
}

const ICON = { info: Info, warning: TriangleAlert, error: CircleAlert, agent: Sparkles };

/** The tray is at most this share of the timeline pane's height. */
const TRAY_SHARE = 0.4;
/** The tray's padding under the list, and the gap between toasts (as in app.css). */
const TRAY_PADDING = 8;
const TOAST_GAP = 4;

/**
 * Toasts float in a tray over the bottom right of the timeline pane (at most 40% of it).
 * No toast flashes away: every toast gets its full time ON
 * SCREEN. A newer toast never pushes an older one out: when the tray is full it waits under
 * "+N more" and shows when room frees up. An info or agent toast's 6 seconds count only while it
 * shows and the pointer is not over the tray (hover pauses them); warnings and errors stay until
 * dismissed. The order (toastQueue.ts): toasts on screen keep their places; free places go to
 * errors and warnings first (at most two), then what agents did, then info, each oldest first;
 * errors never take every place while a timed toast waits.
 * When the tray is too short for three, fewer show, never one cut in half (but always at least one).
 */
export function Toasts({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss(id: number): void }) {
  const [expanded, setExpanded] = useState(false);
  /** How many of the oldest fit in the folded tray (at most VISIBLE_TOASTS, at least one). */
  const [fit, setFit] = useState(VISIBLE_TOASTS);
  const listRef = useRef<HTMLDivElement>(null);
  // Toasts on screen keep their places (a newer one, an error too, waits for a free place).
  const onScreen = useRef(new Set<number>());
  const { order, folded } = trayLayout(toasts, fit, onScreen.current);
  const hidden = Math.max(0, order.length - folded);
  // Once the extra toasts are gone, the tray folds again (new ones later start folded).
  useEffect(() => {
    if (hidden === 0) setExpanded(false);
  }, [hidden]);
  const open = expanded && hidden > 0;
  const shown = open ? order : order.slice(0, folded);
  // New toasts, a new size: try three again (the check below takes off what does not fit).
  const ids = toasts.map((t) => t.id).join();
  useLayoutEffect(() => setFit(VISIBLE_TOASTS), [ids]);
  // ---- each toast's time on screen ----
  // Hover pauses: worked out from where the pointer is on every move (a pointer that was already
  // there when the tray appeared, or a toast removed under it, can never leave it paused).
  const [hover, setHover] = useState(false);
  const trayRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const on = (e: PointerEvent) => setHover(Boolean(trayRef.current && e.target instanceof Node && trayRef.current.contains(e.target)));
    const out = () => setHover(false);
    document.addEventListener('pointermove', on, true);
    document.addEventListener('pointerleave', out);
    window.addEventListener('blur', out);
    return () => {
      document.removeEventListener('pointermove', on, true);
      document.removeEventListener('pointerleave', out);
      window.removeEventListener('blur', out);
    };
  }, []);
  const left = useRef(new Map<number, number>());
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const timed = shown.filter((t) => t.tone === 'info' || t.tone === 'agent').map((t) => t.id);
  const timedKey = timed.join();
  useEffect(() => {
    // Test builds can hold toasts on screen while a test looks at the tray (never in production).
    if ((import.meta.env.DEV || import.meta.env.MODE === 'e2e') && (window as unknown as { __cutroomHoldToasts?: boolean }).__cutroomHoldToasts) return;
    if (hover) return;
    const started = performance.now();
    const timers = timed.map((id) => {
      const ms = left.current.get(id) ?? toastMs();
      left.current.set(id, ms);
      return window.setTimeout(() => {
        left.current.delete(id);
        dismissRef.current(id);
      }, ms);
    });
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      // What is left of each toast's time when it stops counting (hovered, folded, or the tray changed).
      const spent = performance.now() - started;
      for (const id of timed) if (left.current.has(id)) left.current.set(id, Math.max(0, left.current.get(id)! - spent));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timedKey, hover]);
  useEffect(() => {
    onScreen.current = new Set(order.slice(0, folded).map((t) => t.id));
  });
  // Times of toasts that are gone are forgotten.
  useEffect(() => {
    const live = new Set(toasts.map((t) => t.id));
    for (const id of [...left.current.keys()]) if (!live.has(id)) left.current.delete(id);

  }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps
  /** The list's room: 40% of the timeline pane, less the tray's bottom padding. */
  const [room, setRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    const pane = listRef.current?.closest<HTMLElement>('.pane');
    if (!pane) return;
    const measure = () => {
      setRoom(Math.max(0, Math.floor(pane.clientHeight * TRAY_SHARE) - TRAY_PADDING));
      setFit(VISIBLE_TOASTS);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(pane);
    return () => ro.disconnect();
  }, [toasts.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  // Folded, the list never cuts a toast: while the shown toasts need more than the room, show one
  // fewer. Layout sizes are used (offsetHeight), so a toast's entrance animation never counts.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (open || !el || room === null || fit === 0) return;
    const items = Array.from(el.children) as HTMLElement[];
    const need = items.reduce((sum, t) => sum + t.offsetHeight, 0) + Math.max(0, items.length - 1) * TOAST_GAP;
    if (need > room && items.length > 1) setFit((f) => Math.max(1, Math.min(f, toasts.length) - 1));
  });
  if (toasts.length === 0) return null;
  // (A tray that empties is not hovered any more.)
  return (
    <div className={`toasts${open ? ' expanded' : ''}`} aria-live="polite" data-testid="toasts" data-paused={hover ? 'true' : 'false'} ref={trayRef}>
      {hidden > 0 && (
        <button type="button" className="toast-more" aria-expanded={open} data-testid="toast-more" onClick={() => setExpanded((v) => !v)}>
          {open ? 'Show fewer' : `+${hidden} more`}
          <ChevronDown size={14} strokeWidth={1.75} aria-hidden className={open ? 'flip' : undefined} />
        </button>
      )}
      <div className="toast-list" ref={listRef} style={room !== null ? { maxHeight: room } : undefined}>
        {shown.map((t) => {
          const ToneIcon = ICON[t.tone];
          return (
            <div key={t.id} className={`toast ${t.tone}`} role={t.tone === 'error' ? 'alert' : 'status'} data-testid="toast" data-tone={t.tone}>
              <ToneIcon size={16} strokeWidth={1.75} className="toast-icon" aria-hidden />
              <span className="toast-text">{t.text}</span>
              {t.action && (
                <button
                  type="button"
                  className="btn ghost sm toast-action"
                  data-testid={t.action.testId ?? 'toast-action'}
                  onClick={() => {
                    t.action?.run();
                    onDismiss(t.id);
                  }}
                >
                  {t.action.label}
                </button>
              )}
              <button type="button" className="btn ghost icon sm toast-close" aria-label="Dismiss" title="Dismiss" data-testid="toast-close" onClick={() => onDismiss(t.id)}>
                <X size={14} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
