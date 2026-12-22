import { useEffect, useRef } from 'react';
import { sizeForKey } from '../layout';

type Arrow = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

/**
 * A divider that resizes one pane, the same way as the Media / tool sheet divider
 * (SheetSplit.tsx): drag it (a bar shows on hover and while dragged, the cursor says which way), or
 * focus it and press the arrow keys (Shift: bigger steps, Home and End: the smallest and largest);
 * a double-click puts the default back. While it moves, `onLive` shows the size without saving;
 * `onCommit` saves it in the app's settings (null: the default), so every project opens with it.
 *
 * `grow` is the arrow that makes the pane bigger, which is also the way a drag makes it bigger:
 * ArrowRight for Media (the divider is on its right), ArrowLeft for the panel and the chat,
 * ArrowUp for the timeline (the divider is above it). `range` is asked at the start of each drag
 * and key, so it follows the window.
 */
export function PaneDivider({
  size,
  range,
  grow,
  label,
  tip,
  testId,
  className,
  onLive,
  onCommit,
}: {
  size: number;
  range(): { min: number; max: number };
  grow: Arrow;
  label: string;
  tip: string;
  testId: string;
  className: string;
  onLive(v: number | null): void;
  onCommit(v: number | null): void;
}) {
  const keyTimer = useRef<number | undefined>(undefined);
  const pending = useRef<number | null>(null);
  const horizontal = grow === 'ArrowUp' || grow === 'ArrowDown';
  /** +1 when moving the pointer right (or down) makes the pane bigger. */
  const sign = grow === 'ArrowRight' || grow === 'ArrowDown' ? 1 : -1;
  const flush = () => {
    window.clearTimeout(keyTimer.current);
    if (pending.current === null) return;
    const v = pending.current;
    pending.current = null;
    onCommit(v);
    onLive(null);
  };
  // Keys held down save once they pause (one settings write, not one per press); leaving saves at once.
  useEffect(() => () => window.clearTimeout(keyTimer.current), []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    flush();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const start = horizontal ? e.clientY : e.clientX;
    const from = size;
    const { min, max } = range();
    let last: number | null = null;
    el.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      const moved = (horizontal ? ev.clientY : ev.clientX) - start;
      last = Math.round(Math.min(max, Math.max(min, from + sign * moved)));
      onLive(last);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (last !== null && last !== Math.round(from)) onCommit(last);
      onLive(null);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const next = sizeForKey(e.key, e.shiftKey, pending.current ?? size, range(), grow);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    pending.current = next;
    onLive(next);
    window.clearTimeout(keyTimer.current);
    keyTimer.current = window.setTimeout(flush, 400);
  };

  const r = range();
  return (
    <div
      className={`${className} pane-divider ${horizontal ? 'rows' : 'cols'}`}
      role="separator"
      // A separator's orientation is the line's: a bar between columns is vertical.
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuemin={r.min}
      aria-valuemax={r.max}
      aria-valuenow={Math.round(size)}
      title={tip}
      tabIndex={0}
      data-testid={testId}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onBlur={flush}
      onDoubleClick={() => {
        pending.current = null;
        window.clearTimeout(keyTimer.current);
        onCommit(null);
        onLive(null);
      }}
    />
  );
}
