import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Sparkle, type LucideProps } from 'lucide-react';
import type { Author } from '../../../core';
import { BRAND_MARK } from '../brandMark';

export type Icon = ComponentType<LucideProps>;

const isMac = typeof window !== 'undefined' && window.cutroom?.platform === 'darwin';

/** "Mod+Shift+Z" -> "⇧⌘Z" on macOS, "Ctrl+Shift+Z" elsewhere. */
export function keys(combo: string): string {
  if (!isMac) return combo.replace('Mod', 'Ctrl');
  const parts = combo.split('+');
  const key = parts.pop() ?? '';
  const symbols: Record<string, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘' };
  return ['Ctrl', 'Alt', 'Shift', 'Mod'].filter((m) => parts.includes(m)).map((m) => symbols[m]).join('') + key;
}

/** Tooltip text: "Split at the playhead (S)". */
export function tip(label: string, shortcut?: string): string {
  return shortcut ? `${label} (${keys(shortcut)})` : label;
}

type Variant = 'ghost' | 'secondary' | 'primary' | 'danger';

interface ButtonProps {
  children?: ReactNode;
  icon?: Icon;
  variant?: Variant;
  size?: 'md' | 'sm';
  /** Accessible name and tooltip; required for icon-only buttons. */
  label?: string;
  shortcut?: string;
  active?: boolean;
  disabled?: boolean;
  testId?: string;
  className?: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  type?: 'button' | 'submit';
  ariaExpanded?: boolean;
  /** The id of a line that explains what the button does (read out after its name). */
  describedBy?: string;
}

export function Button({
  children,
  icon: IconCmp,
  variant = 'ghost',
  size = 'md',
  label,
  shortcut,
  active,
  disabled,
  testId,
  className,
  onClick,
  type = 'button',
  ariaExpanded,
  describedBy,
}: ButtonProps) {
  const iconOnly = !children;
  const cls = ['btn', variant, size === 'sm' ? 'sm' : '', iconOnly ? 'icon' : '', active ? 'on' : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <button
      type={type}
      className={cls}
      title={label ? tip(label, shortcut) : undefined}
      aria-label={iconOnly ? label : undefined}
      aria-pressed={active}
      aria-expanded={ariaExpanded}
      aria-describedby={describedBy}
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
    >
      {IconCmp && <IconCmp size={size === 'sm' && !iconOnly ? 14 : 16} strokeWidth={1.75} aria-hidden />}
      {children}
    </button>
  );
}

export function Kbd({ combo }: { combo: string }) {
  return <kbd className="kbd">{keys(combo)}</kbd>;
}

/**
 * An agent connected from outside Cutroom (over MCP: HTTP or stdio). Its
 * session id is set by Cutroom's transport, so an outside agent cannot pass
 * itself off as the built-in chat, whatever name it gives.
 */
export function isExternalAgent(author: Author): boolean {
  return author.kind === 'agent' && /^(mcp|stdio)-/.test(author.session ?? '');
}

/** The agent mark: a sparkle and the agent's own name (any MCP agent can drive Cutroom); outside agents are marked "external". */
export function AgentChip({ author, className, testId }: { author: Author; className?: string; testId?: string }) {
  const external = isExternalAgent(author);
  return (
    <span
      className={`agent-chip ${className ?? ''}`}
      title={external ? `${author.name}: an outside agent` : `${author.name} (built-in chat)`}
      data-testid={testId}
      data-external={external ? 'true' : 'false'}
    >
      <Sparkle size={10} fill="currentColor" strokeWidth={0} aria-hidden />
      {author.name}
      {external && !/\(external\)$/.test(author.name) && <span className="ext"> · external</span>}
    </span>
  );
}

export function Avatar({ author, kind }: { author?: Author; kind?: 'note' }) {
  if (kind === 'note') {
    return (
      <span className="av note" aria-hidden>
        {(author?.name ?? '?').slice(0, 1).toUpperCase()}
      </span>
    );
  }
  if (author?.kind === 'agent') {
    return (
      <span className="av agent" title={author.name} aria-hidden>
        <Sparkle size={12} fill="currentColor" strokeWidth={0} />
      </span>
    );
  }
  return (
    <span className="av you" aria-hidden>
      {(author?.name ?? 'Y').slice(0, 1).toUpperCase()}
    </span>
  );
}

/** Who did it, as words: "You", or the agent chip. */
export function Who({ author }: { author: Author }) {
  return author.kind === 'agent' ? <AgentChip author={author} /> : <span className="who">{author.name}</span>;
}

export interface MenuItem {
  label: string;
  icon?: Icon;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  testId?: string;
  /** Quiet text at the right of the row (for example a relative date). */
  detail?: string;
  /** A sentence about the choice, on its own line under the label (as in a select's list). */
  hint?: string;
  /** Starts a new group: a hairline and this small heading above the row ("" for only the line). */
  section?: string;
  /** An edit is set here (the clip bar's dot): by you, or tinted as an agent's. */
  mark?: 'user' | 'agent';
  /** Tooltip for the row. */
  title?: string;
  /** One choice of a group (a filter menu): a check shows on the chosen one (role menuitemradio). */
  checked?: boolean;
  onSelect: () => void;
}

/**
 * A menu in a portal (so scroll containers never clip it), placed under its
 * anchor and kept inside the window. Closes on Escape or a click outside.
 */
export function Menu({
  anchor,
  items,
  onClose,
  label,
}: {
  anchor: DOMRect;
  items: MenuItem[];
  onClose: () => void;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let top = anchor.bottom + 4;
    if (top + r.height > window.innerHeight - 8) top = Math.max(8, anchor.top - r.height - 4);
    const left = Math.min(anchor.left, window.innerWidth - r.width - 8);
    setPos({ left: Math.max(8, left), top });
  }, [anchor]);
  useDismiss(ref, onClose, { outsideClick: true });
  // Focus one item once, when the menu opens (never again on re-render), and
  // give focus back to where it was when the menu closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    // A menu of choices opens on the chosen one.
    const first = ref.current?.querySelector<HTMLButtonElement>('button[aria-checked=true]:not(:disabled)') ?? ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    first?.focus({ preventScroll: true });
    if (ref.current && first) keepInList(ref.current, first);
    return () => {
      if (before && before !== document.body && document.contains(before) && !document.activeElement?.closest('input, textarea')) {
        before.focus({ preventScroll: true });
      }
    };
  }, []);
  /** Up and Down move between items (wrapping), Home and End jump to the ends. Every key stays in the menu. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    const list = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
    if (list.length === 0) return;
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % list.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + list.length) % list.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    else if (e.key === 'Tab') {
      e.preventDefault();
      onClose();
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    list[next].focus();
  };
  return createPortal(
    <div className={`menu${items.some((it) => it.hint) ? ' has-hints' : ''}`} role="menu" aria-label={label} ref={ref} style={{ left: pos.left, top: pos.top }} onKeyDown={onKeyDown}>
      {items.map((it, i) => (
        <Fragment key={`${i}:${it.label}`}>
          {it.section !== undefined && i > 0 && <div className="menu-sep" role="separator" />}
          {it.section ? (
            <div className="menu-section" aria-hidden>
              {it.section}
            </div>
          ) : null}
          <button
            type="button"
            role={it.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={it.checked}
            className={`menu-item${it.hint ? ' has-hint' : ''}${it.danger ? ' danger' : ''}${it.mark ? ` marked ${it.mark}` : ''}`}
            disabled={it.disabled}
            data-testid={it.testId}
            data-mark={it.mark}
            title={it.title ?? (it.label.length > 40 ? it.label : undefined)}
            onClick={() => {
              onClose();
              it.onSelect();
            }}
          >
            {it.icon ? (
              // The edit mark sits next to the icon exactly as in the clip bar (cb-icon / cb-dot).
              <span className="cb-icon">
                <it.icon size={16} strokeWidth={1.75} aria-hidden />
                {it.mark && <span className="cb-dot menu-mark" data-testid="edit-dot" role="img" aria-label={it.mark === 'agent' ? 'Set by an agent' : 'Changed'} />}
              </span>
            ) : (
              <span className="menu-icon-gap" />
            )}
            {it.hint ? (
              <span className="menu-text">
                <span className="menu-label">{it.label}</span>
                <span className="menu-hint">{it.hint}</span>
              </span>
            ) : (
              <span className="menu-label">{it.label}</span>
            )}
            {it.detail && <span className="menu-detail mono">{it.detail}</span>}
            {it.shortcut && <Kbd combo={it.shortcut} />}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}

/** How many lines a note's text box grows to before it scrolls. */
export const NOTE_BOX_LINES = 4;

/**
 * A text box that grows with its text, from one line up to `maxLines`, then scrolls inside; it
 * shrinks back as text is deleted (the comment composer, the range box, the note editor).
 */
export function useAutoGrow(ref: React.RefObject<HTMLTextAreaElement>, value: string, maxLines = NOTE_BOX_LINES): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const line = parseFloat(cs.lineHeight) || 18;
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const border = cs.boxSizing === 'border-box' ? (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0) : 0;
    const extra = (cs.boxSizing === 'border-box' ? pad : 0) + border;
    el.style.height = 'auto';
    const want = el.scrollHeight - (cs.boxSizing === 'border-box' ? 0 : pad) + border;
    const min = line + extra;
    const max = line * maxLines + extra;
    el.style.height = `${Math.round(Math.max(min, Math.min(want, max)))}px`;
    el.style.overflowY = want > max + 0.5 ? 'auto' : 'hidden';
  }, [ref, value, maxLines]);
}

/**
 * Close on Escape (and optionally on a click outside `ref`). The listeners are
 * added once; the latest onClose is read through a ref, so a parent passing a
 * new function each render does not re-run anything.
 */
export function useDismiss(ref: React.RefObject<HTMLElement>, onClose: () => void, opts: { outsideClick: boolean; back?: () => boolean }) {
  const latest = useRef(onClose);
  latest.current = onClose;
  const back = useRef(opts.back);
  back.current = opts.back;
  const outside = opts.outsideClick;
  useEffect(() => {
    // Escape closes only the newest open layer (a list opened inside a dialog closes, the dialog stays).
    const token = {};
    dismissStack.push(token);
    const down = (e: PointerEvent) => {
      // A click in a modal dialog opened above this layer (a popover's confirm) belongs to that dialog.
      const inNewerModal = dismissStack.at(-1) !== token && Boolean((e.target as Element | null)?.closest?.('.dialog-backdrop'));
      if (outside && !inNewerModal && !ref.current?.contains(e.target as Node)) latest.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dismissStack.at(-1) === token) {
        e.stopPropagation();
        // A page inside the layer goes back first (the Project popover's "Match a clip").
        if (back.current?.()) {
          e.preventDefault();
          return;
        }
        latest.current();
      }
    };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key, true);
    return () => {
      const i = dismissStack.indexOf(token);
      if (i >= 0) dismissStack.splice(i, 1);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [ref, outside]);
}
const dismissStack: object[] = [];

/** Opens a Menu under the element that was clicked. */
export function useMenu() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  return {
    anchor,
    open: (el: Element) => setAnchor(el.getBoundingClientRect()),
    openAt: (x: number, y: number) => setAnchor(new DOMRect(x, y, 0, 0)),
    close: () => setAnchor(null),
  };
}

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  /** One quiet line under the label in the list. */
  hint?: string;
}

/**
 * Our select (never the native one): a button showing the choice, and a list in
 * a portal styled like a menu. Keyboard: Up, Down, Enter or Space open it; in the
 * list Up and Down move, Home and End jump, a letter jumps to the next option
 * starting with it, Enter or Space picks, Escape or Tab close without a change.
 * The button carries `data-value` (the current value) and the options
 * `data-value` too, for tests.
 */
export function Select<T extends string | number>({
  value,
  options,
  onChange,
  label,
  testId,
  className,
  disabled,
}: {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (v: T) => void;
  /** Accessible name (and the list's name). */
  label: string;
  testId?: string;
  className?: string;
  disabled?: boolean;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const current = options.find((o) => o.value === value);
  const open = () => {
    if (!disabled && btn.current) setAnchor(btn.current.getBoundingClientRect());
  };
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`select${className ? ` ${className}` : ''}`}
        aria-haspopup="listbox"
        aria-expanded={Boolean(anchor)}
        aria-label={`${label}: ${current?.label ?? String(value)}`}
        title={label}
        disabled={disabled}
        data-testid={testId}
        data-value={String(value)}
        onClick={() => (anchor ? setAnchor(null) : open())}
        onKeyDown={(e) => {
          if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
            e.preventDefault();
            e.stopPropagation();
            open();
          }
        }}
      >
        <span className="select-value">{current?.label ?? String(value)}</span>
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {anchor && (
        <SelectList
          anchor={anchor}
          button={btn}
          options={options}
          value={value}
          label={label}
          onClose={() => {
            setAnchor(null);
            btn.current?.focus({ preventScroll: true });
          }}
          onPick={(v) => {
            setAnchor(null);
            btn.current?.focus({ preventScroll: true });
            if (v !== value) onChange(v);
          }}
        />
      )}
    </>
  );
}

/** Scroll the list itself (never the page) so an option is in view. */
function keepInList(list: HTMLElement, el: HTMLElement) {
  if (el.offsetTop < list.scrollTop) list.scrollTop = el.offsetTop;
  else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight;
}

function SelectList<T extends string | number>({
  anchor: firstAnchor,
  button,
  options,
  value,
  label,
  onClose,
  onPick,
}: {
  anchor: DOMRect;
  button: React.RefObject<HTMLButtonElement>;
  options: readonly SelectOption<T>[];
  value: T;
  label: string;
  onClose: () => void;
  onPick: (v: T) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Where its button is now: the list follows it when what is under it scrolls.
  const [anchor, setAnchor] = useState(firstAnchor);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let top = anchor.bottom + 4;
    if (top + r.height > window.innerHeight - 8) top = Math.max(8, anchor.top - r.height - 4);
    setPos({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - r.width - 8)), top });
  }, [anchor]);
  useDismiss(ref, onClose, { outsideClick: true });
  useEffect(() => {
    const list = ref.current;
    const sel = list?.querySelector<HTMLElement>('[aria-selected=true]') ?? list?.querySelector<HTMLElement>('[role=option]');
    sel?.focus({ preventScroll: true });
    if (list && sel) keepInList(list, sel);
  }, []);
  // The list stays with its button: when anything under it scrolls (the inspector, a dialog) or
  // the window resizes, it moves with the button, and closes once the button is out of view.
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  useEffect(() => {
    const follow = (e: Event) => {
      if (e.type === 'scroll' && e.target instanceof Node && ref.current?.contains(e.target)) return; // its own scrolling
      const b = button.current;
      const r = b?.getBoundingClientRect();
      // Out of view: the nearest scrolling box no longer shows the button.
      let box: HTMLElement | null = b?.parentElement ?? null;
      while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      const view = box ? box.getBoundingClientRect() : new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      if (!r || !b?.isConnected || r.bottom <= view.top || r.top >= view.bottom || r.right <= view.left || r.left >= view.right) {
        latestClose.current();
        return;
      }
      setAnchor(r);
    };
    window.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    return () => {
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    };
  }, [button]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    // Every key stays in the open list: none reaches the editor's shortcuts (Backspace, S, N, arrows...).
    e.stopPropagation();
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role=option]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = Math.min(items.length - 1, i + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, i - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (i >= 0) onPick(options[i].value);
      return;
    } else if (e.key === 'Tab') {
      e.preventDefault();
      onClose();
      return;
    } else if (e.key.length === 1 && /\S/.test(e.key)) {
      // Type-ahead: the next option whose label starts with that letter.
      const k = e.key.toLowerCase();
      for (let s = 1; s <= items.length; s += 1) {
        const j = (i + s) % items.length;
        if (options[j].label.toLowerCase().startsWith(k)) {
          next = j;
          break;
        }
      }
    }
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    items[next].focus({ preventScroll: true });
    if (ref.current) keepInList(ref.current, items[next]);
  };
  return createPortal(
    <div className="menu select-list" role="listbox" aria-label={label} ref={ref} style={{ left: pos.left, top: pos.top, minWidth: Math.max(160, anchor.width) }} onKeyDown={onKeyDown}>
      {options.map((o) => (
        <div
          key={String(o.value)}
          role="option"
          tabIndex={-1}
          aria-selected={o.value === value}
          data-value={String(o.value)}
          className={`menu-item select-option${o.hint ? ' has-hint' : ''}`}
          onClick={() => onPick(o.value)}
        >
          {o.value === value ? <Check size={14} strokeWidth={2} aria-hidden /> : <span className="select-check-gap" />}
          <span className="select-text">
            <span className="menu-label">{o.label}</span>
            {o.hint && <span className="select-hint">{o.hint}</span>}
          </span>
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** A modal dialog in a portal. Escape closes it. */
export function Dialog({
  title,
  icon: IconCmp,
  tone,
  children,
  actions,
  onClose,
  testId,
  width = 420,
  className,
}: {
  title: string;
  icon?: Icon;
  tone?: 'danger' | 'warning';
  children: ReactNode;
  /** The footer: pinned under the body, which scrolls when the dialog is taller than the window. */
  actions?: ReactNode;
  onClose: () => void;
  testId?: string;
  width?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose, { outsideClick: false });
  // Focus the dialog once when it opens, and give focus back when it closes.
  // (Re-focusing on every render stole focus from its own inputs while video played.)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => {
      if (before && document.contains(before)) before.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <div className="dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={className ? `dialog ${className}` : 'dialog'} role="dialog" aria-modal="true" aria-label={title} ref={ref} tabIndex={-1} data-testid={testId} style={{ width }}>
        <div className="dialog-head">
          {IconCmp && <IconCmp size={18} strokeWidth={1.75} className={tone ? `tone-${tone}` : undefined} aria-hidden />}
          <h2 className="dialog-title" title={title}>{title}</h2>
        </div>
        <div className="dialog-body">{children}</div>
        {actions && <div className="dialog-actions">{actions}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: T; label: string; testId?: string; title?: string }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={`btn${o.value === value ? ' on' : ''}`}
          title={o.title}
          data-testid={o.testId}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** "now", "2m", "3h", or a clock time. */
export function ago(iso: string, now = Date.now()): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** The Cutroom mark: a rounded square with one diagonal cut. */
/** Cutroom's mark (the master file, resources/brand/cutroom-mark.svg), in the theme's colours. */
export function BrandMark() {
  return (
    <svg className="brand" viewBox={BRAND_MARK.viewBox} aria-label="Cutroom" role="img">
      {BRAND_MARK.parts.map(({ tag: Tag, props }, i) => (
        <Tag key={i} {...props} />
      ))}
    </svg>
  );
}
