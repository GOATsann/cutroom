import { describe, expect, it } from 'vitest';
import { INFO_TOAST_MS, KEPT_TIMED, addToast, infoToastMs, trayLayout, type ToastItem, type ToastTone } from '../../src/renderer/src/toastQueue';

/** Which toasts the tray shows and keeps (toastQueue.ts). */

let n = 0;
const t = (tone: ToastTone, text = `${tone} ${(n += 1)}`): ToastItem => ({ id: (n += 1), text, tone });
const texts = (xs: readonly ToastItem[]) => xs.map((x) => x.text);
const shown = (l: { order: ToastItem[]; folded: number }) => texts(l.order.slice(0, l.folded));
const ids = (xs: readonly ToastItem[]) => new Set(xs.map((x) => x.id));

describe('toasts', () => {
  it('free places go to errors first (at most two), and errors never take every place while a timed toast waits', () => {
    const e1 = t('error', 'e1');
    const e2 = t('error', 'e2');
    const e3 = t('error', 'e3');
    const i1 = t('info', 'i1');
    const all = [e1, e2, e3, i1];
    const three = trayLayout(all, 3);
    expect(shown(three)).toEqual(['e1', 'e2', 'i1']);
    expect(texts(three.order.slice(three.folded))).toEqual(['e3']);
    // Room for two: one error, and the waiting info toast still gets a place.
    expect(shown(trayLayout(all, 2))).toEqual(['e1', 'i1']);
    // Room for one: the error shows first.
    expect(shown(trayLayout(all, 1))).toEqual(['e1']);
    // Only errors: two show, the rest fold.
    expect(shown(trayLayout([e1, e2, e3], 3))).toEqual(['e1', 'e2']);
  });

  it('a toast on screen keeps its place: a new error or agent toast waits for a free place, never pushes it off', () => {
    const i1 = t('info', 'i1');
    const i2 = t('info', 'i2');
    const a1 = t('agent', 'a1');
    // Nothing shown yet: the agent toast goes before the waiting info toasts.
    expect(texts(trayLayout([i1, i2, a1], 1).order)).toEqual(['a1', 'i1', 'i2']);
    // i1 is on screen: it stays (room for one); the agent toast is next in line.
    const kept = trayLayout([i1, i2, a1], 1, ids([i1]));
    expect(texts(kept.order)).toEqual(['i1', 'a1', 'i2']);
    expect(kept.folded).toBe(1);
    // An error arrives while the tray is full: the toasts on screen stay; the error waits first in line.
    const e = t('error', 'e');
    const full = trayLayout([i1, i2, a1, e], 3, ids([i1, i2, a1]));
    expect(shown(full)).toEqual(['i1', 'i2', 'a1']);
    expect(texts(full.order.slice(full.folded))).toEqual(['e']);
    // The same with room for one: the info toast on screen stays, the error waits.
    expect(shown(trayLayout([i1, e], 1, ids([i1])))).toEqual(['i1']);
    // When a place frees (i1 left), the error takes it.
    expect(shown(trayLayout([i2, a1, e], 3, ids([i2, a1])))).toEqual(['i2', 'a1', 'e']);
    // With a free place and room to spare, an arriving error takes it at once.
    expect(shown(trayLayout([i1, e], 3, ids([i1])))).toEqual(['i1', 'e']);
  });

  it('the list never drops an undismissed error or warning; old timed toasts go first; a repeat replaces', () => {
    let list: ToastItem[] = [];
    list = addToast(list, t('error', 'first error'));
    list = addToast(list, t('warning', 'a warning'));
    for (let i = 0; i < 60; i += 1) list = addToast(list, t(i % 2 ? 'agent' : 'info', `timed ${i}`));
    expect(texts(list.filter((x) => x.tone === 'error' || x.tone === 'warning'))).toEqual(['first error', 'a warning']);
    expect(list.filter((x) => x.tone === 'info' || x.tone === 'agent')).toHaveLength(KEPT_TIMED);
    expect(texts(list).at(-1)).toBe('timed 59');
    expect(texts(list)).not.toContain('timed 39');
    for (let i = 0; i < 30; i += 1) list = addToast(list, t('error', `error ${i}`));
    expect(list.filter((x) => x.tone === 'error')).toHaveLength(31);
    list = addToast(list, t('error', 'first error'));
    expect(list.filter((x) => x.text === 'first error')).toHaveLength(1);
    expect(texts(list).at(-1)).toBe('first error');
  });
});

describe('info toasts show for 6 seconds (the e2e toast test runs them at 2 s)', () => {
  it('is 6 s in the app; only a positive test-build number changes it', () => {
    expect(INFO_TOAST_MS).toBe(6000);
    expect(infoToastMs()).toBe(6000);
    expect(infoToastMs(2000)).toBe(2000);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '2000', null]) expect(infoToastMs(bad)).toBe(6000);
  });
  it('timed toasts beyond the three on screen are kept to wait their turn, never dropped', () => {
    const t = (id: number, tone: ToastTone = 'info'): ToastItem => ({ id, text: `t${id}`, tone });
    let list: ToastItem[] = [];
    for (let i = 1; i <= 4; i += 1) list = addToast(list, t(i));
    expect(list.map((x) => x.id)).toEqual([1, 2, 3, 4]);
  });
});
