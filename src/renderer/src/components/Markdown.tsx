import { Fragment, createElement, type ReactNode } from 'react';
import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';

/**
 * Markdown for chat messages (yours and Claude's), drawn as React elements from
 * markdown-it's tokens. Nothing is ever set as HTML: raw HTML in the text is not
 * parsed (`html: false`, so it shows as text), and only the elements below can
 * appear. Links keep only http and https addresses; they open in the system
 * browser after a click (the page never navigates).
 */
const md = new MarkdownIt({ html: false, linkify: false, typographer: false, breaks: true });

/** The address of a link we may open: http or https only, as a normalised string; otherwise null. */
export function safeHref(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Element names a token may open (anything else is dropped, its text kept). */
const TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 's', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'hr', 'br']);

interface Node {
  tag: string | null;
  token: Token | null;
  children: (Node | ReactNode)[];
}

function inline(tokens: Token[], key: { n: number }, onLink: (href: string) => void): ReactNode[] {
  const root: Node = { tag: null, token: null, children: [] };
  const stack: Node[] = [root];
  const top = () => stack[stack.length - 1];
  for (const t of tokens) {
    if (t.type === 'text') top().children.push(t.content);
    else if (t.type === 'code_inline') top().children.push(createElement('code', { key: key.n++ }, t.content));
    else if (t.type === 'softbreak' || t.type === 'hardbreak') top().children.push(createElement('br', { key: key.n++ }));
    else if (t.nesting === 1) {
      const node: Node = { tag: TAGS.has(t.tag) ? t.tag : null, token: t, children: [] };
      top().children.push(node);
      stack.push(node);
    } else if (t.nesting === -1 && stack.length > 1) stack.pop();
    else if (t.type === 'image') top().children.push(t.content || t.attrGet('alt') || '');
    else if (t.content) top().children.push(t.content);
  }
  return render(root.children, key, onLink);
}

/** The plain text of parsed children (for a link's text). */
function nodeText(children: (Node | ReactNode)[]): string {
  return children
    .map((c) => {
      if (typeof c === 'string' || typeof c === 'number') return String(c);
      if (c && typeof c === 'object' && 'token' in c && 'children' in c) return nodeText((c as Node).children);
      if (c && typeof c === 'object' && 'props' in c) {
        const kids = (c as { props: { children?: unknown } }).props.children;
        return typeof kids === 'string' ? kids : '';
      }
      return '';
    })
    .join('');
}

/**
 * The real host of a link, when its text looks like an address (a URL, or a
 * domain such as "google.com") for a different host; null otherwise.
 */
export function misleadingHost(text: string, href: string): string | null {
  let real: string;
  try {
    real = new URL(href).hostname;
  } catch {
    return null;
  }
  // A host with non-ASCII letters (a look-alike such as "аpple.com") is always written out
  // in the form browsers use for it (xn--...), whatever the text says.
  if (real.split('.').some((label) => label.startsWith('xn--'))) return real;
  const t = text.trim();
  const bare = (h: string) => h.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
  // "me@paypal.com": the part after the @ is the site the text names.
  const email = /^[^\s@/]+@([\p{L}\p{N}._-]+)$/u.exec(t);
  let claimedText: string | null = email ? email[1] : null;
  if (!claimedText && /^(https?:\/\/)?([\p{L}\p{N}_-]+\.)+[\p{L}-]{2,}\.?(:\d+)?([/?#].*)?$/iu.test(t)) claimedText = t;
  if (!claimedText) return null;
  let claimed: string;
  try {
    claimed = new URL(/^https?:\/\//i.test(claimedText) ? claimedText : `https://${claimedText}`).hostname;
  } catch {
    return real;
  }
  return bare(claimed) === bare(real) ? null : real;
}

function render(children: (Node | ReactNode)[], key: { n: number }, onLink: (href: string) => void): ReactNode[] {
  return children.map((c) => {
    if (!c || typeof c !== 'object' || !('children' in c) || !('token' in c)) return c as ReactNode;
    const kids = render(c.children, key, onLink);
    if (!c.tag) return createElement(Fragment, { key: key.n++ }, ...kids);
    if (c.tag === 'a') {
      const href = safeHref(c.token?.attrGet('href'));
      if (!href) return createElement('span', { key: key.n++ }, ...kids);
      // Link text that looks like an address but is not the real one ("google.com" pointing to
      // another site) gets the real site written next to it.
      const shown = misleadingHost(nodeText(c.children), href);
      const link = createElement(
        'a',
        {
          key: key.n++,
          href,
          title: href,
          rel: 'noreferrer noopener',
          onClick: (e: React.MouseEvent) => {
            e.preventDefault();
            onLink(href);
          },
        },
        ...kids,
      );
      if (!shown) return link;
      return createElement(Fragment, { key: key.n++ }, link, createElement('span', { className: 'md-host', title: 'Where this link really goes' }, ` (${shown})`));
    }
    const align = c.token?.attrGet('style');
    const props: Record<string, unknown> = { key: key.n++ };
    if ((c.tag === 'th' || c.tag === 'td') && align) {
      const m = /text-align:(left|right|center)/.exec(align);
      if (m) props.style = { textAlign: m[1] };
    }
    if (c.tag === 'ol' && c.token?.attrGet('start')) props.start = Number(c.token.attrGet('start'));
    return createElement(c.tag, props, ...kids);
  });
}

/** Markdown text as React elements (no HTML strings anywhere). */
export function markdownElements(text: string, onLink: (href: string) => void): ReactNode[] {
  const tokens = md.parse(text, {});
  const key = { n: 0 };
  const root: Node = { tag: null, token: null, children: [] };
  const stack: Node[] = [root];
  const top = () => stack[stack.length - 1];
  for (const t of tokens) {
    if (t.type === 'inline') top().children.push(...inline(t.children ?? [], key, onLink));
    else if (t.type === 'fence' || t.type === 'code_block') {
      top().children.push(createElement('pre', { key: key.n++ }, createElement('code', null, t.content.replace(/\n$/, ''))));
    } else if (t.type === 'hr') top().children.push(createElement('hr', { key: key.n++ }));
    else if (t.type === 'html_block') top().children.push(createElement('p', { key: key.n++ }, t.content));
    else if (t.nesting === 1) {
      // Tight lists hide their paragraphs.
      const node: Node = { tag: t.type === 'paragraph_open' && t.hidden ? null : TAGS.has(t.tag) ? t.tag : null, token: t, children: [] };
      top().children.push(node);
      stack.push(node);
    } else if (t.nesting === -1 && stack.length > 1) stack.pop();
  }
  return render(root.children, key, onLink);
}

/** A chat message rendered from Markdown. */
export function Markdown({ text, onLink, className }: { text: string; onLink: (href: string) => void; className?: string }) {
  return <div className={`md${className ? ` ${className}` : ''}`}>{markdownElements(text, onLink)}</div>;
}
