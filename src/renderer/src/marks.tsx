import { Fragment, type ReactNode } from 'react';

/**
 * A tiny, safe markup for help text (Settings): **bold** for the consequence or the key term,
 * `code` for addresses and shortcuts. Nothing else is markup, and it becomes React elements, never HTML,
 * so text from anywhere is shown as text. An unclosed mark is plain text.
 */
export type MarkPart = { kind: 'text' | 'bold' | 'code'; text: string };

export function parseMarks(text: string): MarkPart[] {
  const out: MarkPart[] = [];
  const push = (kind: MarkPart['kind'], t: string) => {
    if (!t) return;
    const last = out.at(-1);
    if (last && last.kind === kind && kind === 'text') last.text += t;
    else out.push({ kind, text: t });
  };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        push('bold', text.slice(i + 2, end));
        i = end + 2;
        continue;
      }
    } else if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        push('code', text.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    // Plain text up to the next possible mark.
    let j = i + 1;
    while (j < text.length && text[j] !== '`' && !text.startsWith('**', j)) j += 1;
    push('text', text.slice(i, j));
    i = j;
  }
  return out;
}

/** The text without its marks (for titles and screen-reader labels). */
export function plainMarks(text: string): string {
  return parseMarks(text)
    .map((p) => p.text)
    .join('');
}

/** Help text with its marks shown: bold as <strong>, code as <code>. */
export function Marked({ text }: { text: string }): ReactNode {
  return parseMarks(text).map((p, i) =>
    p.kind === 'bold' ? <strong key={i}>{p.text}</strong> : p.kind === 'code' ? <code key={i}>{p.text}</code> : <Fragment key={i}>{p.text}</Fragment>,
  );
}
