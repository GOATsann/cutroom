/**
 * Text the person has highlighted in the page (a chat message, a comment, an error), outside text
 * fields. Copy then copies that text, as in any app, and not the selected clips.
 */
export function selectedText(sel: Pick<Selection, 'isCollapsed' | 'toString'> | null = window.getSelection()): string {
  return sel && !sel.isCollapsed ? sel.toString() : '';
}

/**
 * Highlighted text is let go by a press anywhere else, also where the press starts a drag (the
 * timeline stops the browser from doing it there). Otherwise Copy would still take the old text
 * after the person picked a clip. A right-click keeps it, for the Copy menu.
 */
export function clearTextOnPress(e: Pick<PointerEvent, 'button' | 'target'>, sel: Selection | null = window.getSelection()): void {
  if (e.button !== 0 || !sel || sel.isCollapsed || !(e.target instanceof Element)) return;
  if (getComputedStyle(e.target).userSelect === 'none') sel.removeAllRanges();
}
