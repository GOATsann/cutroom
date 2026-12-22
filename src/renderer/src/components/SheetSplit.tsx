import { useEffect, useRef } from 'react';
import { SHEET_HEIGHT } from '../../../shared/settings';
import { clampSheetHeight, sheetHeightForKey } from '../layout';
import { SPLIT } from '../strings';

/**
 * The divider between Media (the element before it) and a clip's tool sheet (the element
 * after it) in the left column. Drag it, or focus it and press the arrow keys (Shift: bigger steps,
 * Home and End: the smallest and largest sheet); a double-click puts the default height back.
 * While it moves, `onLive` shows the height without saving; `onCommit` saves it in the app's
 * settings (null: the default), so every project opens with it.
 */
export function SheetSplit({ height, onLive, onCommit }: { height: number; onLive(h: number | null): void; onCommit(h: number | null): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const keyTimer = useRef<number | undefined>(undefined);
  const pending = useRef<number | null>(null);
  /** Media's and the sheet's heights as drawn now; their sum is what the two share. */
  const measure = () => {
    const el = ref.current;
    const bin = el?.previousElementSibling?.getBoundingClientRect().height ?? 0;
    const sheet = el?.nextElementSibling?.getBoundingClientRect().height ?? height;
    return { sheet, room: bin + sheet };
  };
  const flush = () => {
    window.clearTimeout(keyTimer.current);
    if (pending.current === null) return;
    const h = pending.current;
    pending.current = null;
    onCommit(h);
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
    const startY = e.clientY;
    const { sheet: start, room } = measure();
    let last: number | null = null;
    el.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      // Down makes the sheet (below the divider) shorter and Media taller.
      last = clampSheetHeight(start - (ev.clientY - startY), room);
      onLive(last);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (last !== null && last !== Math.round(start)) onCommit(last);
      onLive(null);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const { sheet, room } = measure();
    const next = sheetHeightForKey(e.key, e.shiftKey, pending.current ?? sheet, room);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    pending.current = next;
    onLive(next);
    window.clearTimeout(keyTimer.current);
    keyTimer.current = window.setTimeout(flush, 400);
  };

  return (
    <div
      ref={ref}
      className="pane-split"
      role="separator"
      aria-orientation="horizontal"
      aria-label={SPLIT.sheet}
      aria-valuemin={SHEET_HEIGHT.min}
      aria-valuemax={SHEET_HEIGHT.max}
      aria-valuenow={Math.round(height)}
      title={SPLIT.sheetTip}
      tabIndex={0}
      data-testid="sheet-split"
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
