/**
 * Selecting several rows of a list (Media, the timeline tabs) the way file lists work everywhere:
 * a click selects one, Cmd or Ctrl+click adds or removes one, Shift+click selects from the row
 * clicked last to this one. Pure, so a unit test runs it.
 */
export interface ListSelection {
  /** The selected ids, always in the list's own order. */
  ids: string[];
  /** The row a Shift+click counts from (the last one clicked without Shift). */
  anchor: string | null;
}

export const NO_SELECTION: ListSelection = { ids: [], anchor: null };

export interface ClickKeys {
  /** Cmd on a Mac, Ctrl elsewhere. */
  toggle?: boolean;
  /** Shift. */
  range?: boolean;
}

const inOrder = (order: readonly string[], ids: Iterable<string>): string[] => {
  const want = new Set(ids);
  return order.filter((id) => want.has(id));
};

/** The selection after a click on `id` in a list whose rows are `order`. */
export function clickSelection(order: readonly string[], sel: ListSelection, id: string, keys: ClickKeys = {}): ListSelection {
  if (!order.includes(id)) return pruneSelection(order, sel);
  if (keys.range) {
    const anchor = sel.anchor && order.includes(sel.anchor) ? sel.anchor : id;
    const a = order.indexOf(anchor);
    const b = order.indexOf(id);
    const span = order.slice(Math.min(a, b), Math.max(a, b) + 1);
    // With Cmd or Ctrl held too, the span is added to what is selected already.
    return { ids: inOrder(order, keys.toggle ? [...sel.ids, ...span] : span), anchor };
  }
  if (keys.toggle) {
    const ids = sel.ids.includes(id) ? sel.ids.filter((x) => x !== id) : [...sel.ids, id];
    return { ids: inOrder(order, ids), anchor: id };
  }
  return { ids: [id], anchor: id };
}

/** The selection without rows that left the list (a removed file, a deleted timeline). */
export function pruneSelection(order: readonly string[], sel: ListSelection): ListSelection {
  const ids = inOrder(order, sel.ids);
  const anchor = sel.anchor && order.includes(sel.anchor) ? sel.anchor : null;
  return ids.length === sel.ids.length && anchor === sel.anchor ? sel : { ids, anchor };
}

/** Every row. */
export function selectAll(order: readonly string[], sel: ListSelection): ListSelection {
  return { ids: [...order], anchor: sel.anchor && order.includes(sel.anchor) ? sel.anchor : (order[0] ?? null) };
}

/**
 * The selection after an arrow key moved from the row `from` to its neighbor (`step` -1 or 1):
 * that row alone, or with Shift the rows from the anchor to it. Null at the end of the list.
 */
export function arrowSelection(order: readonly string[], sel: ListSelection, from: string | null, step: -1 | 1, extend: boolean): { sel: ListSelection; focus: string } | null {
  if (!order.length) return null;
  const at = from ? order.indexOf(from) : -1;
  const next = at < 0 ? (step > 0 ? 0 : order.length - 1) : at + step;
  if (next < 0 || next >= order.length) return null;
  const focus = order[next];
  return { sel: clickSelection(order, sel, focus, { range: extend }), focus };
}

/** What a right-click on `id` acts on: the whole selection when the row is in it, else that row alone (which becomes the selection). */
export function menuSelection(order: readonly string[], sel: ListSelection, id: string): ListSelection {
  return sel.ids.includes(id) ? pruneSelection(order, sel) : clickSelection(order, sel, id);
}
