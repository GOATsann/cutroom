/**
 * Timelines: the tabs above the timeline ("Main", "Hook 2"...) with "+" and a right-click
 * menu (Duplicate, Rename, Delete), and the proposal bar over the preview: switch between Yours and
 * Claude's, see what changed and what can't apply, then Accept or Reject.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, GitCompare, Pencil, Plus, Trash2, X } from 'lucide-react';
import { previewMerge, timelineData, timelineList, type Doc, type Proposal } from '../../../core';
import { TIMELINES } from '../strings';
import { Menu, useMenu, type MenuItem } from './ui';
import { NO_SELECTION, clickSelection, pruneSelection, type ListSelection } from '../listSelection';
import { canDeleteTimelines } from '../timelineTabs';
import '../styles/timelines.css';

interface TabsProps {
  doc: Doc;
  onSwitch(id: string): void;
  onAdd(): void;
  /** Duplicate these timelines (several: one undo step). */
  onDuplicate(ids: string[]): void;
  onRename(id: string, name: string): void;
  /** Delete these timelines (several: one undo step). */
  onDelete(ids: string[]): void;
}

/** Cmd on a Mac, Ctrl elsewhere (on a Mac, Ctrl+click is a right-click). */
const isMac = typeof window !== 'undefined' && window.cutroom?.platform === 'darwin';

/**
 * The tab of a timeline is the timeline itself; a proposal shows on its timeline's tab (the bar over the preview has it).
 * A click shows a timeline. Cmd or Ctrl+click and Shift+click select several tabs (the shown one
 * stays shown); the menu's Duplicate and Delete then act on all of them.
 */
export function TimelineTabs({ doc, onSwitch, onAdd, onDuplicate, onRename, onDelete }: TabsProps) {
  const list = useMemo(() => timelineList(doc), [doc]);
  const active = doc.activeTimeline ?? 'main';
  const activeEntry = list.find((t) => t.id === active);
  // While a proposal is shown, its timeline's tab stays the selected one.
  const selected = activeEntry?.proposal ? activeEntry.proposal.of : active;
  const visible = list.filter((t) => !t.proposal);
  const orderKey = visible.map((t) => t.id).join('\n');
  const order = useMemo(() => orderKey.split('\n'), [orderKey]);
  // The tabs selected together (none: the menu is about the one tab it was opened on).
  const [pickedRaw, setPicked] = useState<ListSelection>(NO_SELECTION);
  const picked = pruneSelection(order, pickedRaw);
  useEffect(() => {
    if (picked !== pickedRaw) setPicked(picked);
  }, [picked, pickedRaw]);
  const menu = useMenu();
  const [menuFor, setMenuFor] = useState<string[] | null>(null);
  const openMenu = (id: string): string[] => {
    // A selected tab's menu is about the whole selection; any other tab's menu is about that tab alone.
    const ids = picked.ids.length > 1 && picked.ids.includes(id) ? picked.ids : [id];
    if (ids.length === 1) setPicked(NO_SELECTION);
    setMenuFor(ids);
    return ids;
  };
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming) input.current?.select();
  }, [renaming]);

  const startRename = (id: string) => {
    setDraft(list.find((t) => t.id === id)?.name ?? '');
    setRenaming(id);
  };
  const finishRename = (save: boolean) => {
    const id = renaming;
    setRenaming(null);
    if (!save || !id) return;
    const name = draft.trim();
    if (name && name !== list.find((t) => t.id === id)?.name) onRename(id, name);
  };
  const many = (menuFor?.length ?? 0) > 1;
  const canDelete = menuFor ? canDeleteTimelines(doc, menuFor) : false;
  const act = (run: (ids: string[]) => void) => () => {
    if (!menuFor) return;
    setPicked(NO_SELECTION);
    run(menuFor);
  };
  const items: MenuItem[] = menuFor
    ? [
        { label: many ? TIMELINES.duplicateMany(menuFor.length) : TIMELINES.duplicate, icon: Copy, title: many ? TIMELINES.duplicateManyTip : TIMELINES.duplicateTip, testId: 'timeline-menu-duplicate', onSelect: act(onDuplicate) },
        // One name at a time: Rename is for a single tab.
        { label: TIMELINES.rename, icon: Pencil, disabled: many, testId: 'timeline-menu-rename', onSelect: () => startRename(menuFor[0]) },
        {
          label: many ? TIMELINES.deleteMany(menuFor.length) : TIMELINES.delete,
          icon: Trash2,
          danger: true,
          disabled: !canDelete,
          title: canDelete ? undefined : TIMELINES.keepOne,
          testId: 'timeline-menu-delete',
          section: '',
          onSelect: act(onDelete),
        },
      ]
    : [];

  return (
    <div className="tl-tabs" role="tablist" aria-label={TIMELINES.tabs} aria-multiselectable="true" data-testid="timeline-tabs">
      {visible.map((t) => {
        const on = t.id === selected;
        const proposals = list.filter((p) => p.proposal?.of === t.id).length;
        if (renaming === t.id) {
          return (
            <input
              key={t.id}
              ref={input}
              className="tl-tab-input"
              aria-label={TIMELINES.renameLabel}
              data-testid="timeline-rename-input"
              value={draft}
              maxLength={60}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => finishRename(true)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') finishRename(true);
                else if (e.key === 'Escape') finishRename(false);
              }}
            />
          );
        }
        const isPicked = picked.ids.includes(t.id);
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            // The shown tab; while several are selected (the tab list takes several), exactly those, and the shown one is "current".
            aria-selected={picked.ids.length ? isPicked : on}
            aria-current={on && picked.ids.length > 0 ? 'true' : undefined}
            className={`tl-tab${on ? ' on' : ''}${isPicked ? ' picked' : ''}`}
            title={TIMELINES.tabTip}
            data-testid="timeline-tab"
            data-timeline={t.id}
            data-picked={isPicked ? 'true' : undefined}
            onClick={(e) => {
              const toggle = isMac ? e.metaKey : e.ctrlKey;
              if (toggle || e.shiftKey) {
                // Selecting starts from the tab on screen: it is part of the first selection.
                const from: ListSelection = picked.ids.length ? picked : toggle ? { ids: [selected], anchor: selected } : { ids: [], anchor: selected };
                setPicked(clickSelection(order, from, t.id, { toggle, range: e.shiftKey }));
                return;
              }
              // A plain click shows the timeline, as always, and ends a selection.
              setPicked(NO_SELECTION);
              if (t.id !== active) onSwitch(t.id);
            }}
            onDoubleClick={(e) => {
              if (e.shiftKey || e.metaKey || e.ctrlKey) return;
              startRename(t.id);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              openMenu(t.id);
              menu.openAt(e.clientX, e.clientY);
            }}
            onKeyDown={(e) => {
              if (e.key === 'F2') {
                e.preventDefault();
                startRename(t.id);
              } else if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                e.preventDefault();
                openMenu(t.id);
                menu.open(e.currentTarget);
              } else if (e.key === 'Escape' && picked.ids.length) {
                // Escape ends the selection of tabs first (and goes no further).
                e.preventDefault();
                e.stopPropagation();
                setPicked(NO_SELECTION);
              }
            }}
          >
            <span className="tl-tab-name">{t.name}</span>
            {proposals > 0 && <span className="tl-tab-dot" aria-label={TIMELINES.bar} title={TIMELINES.bar} />}
          </button>
        );
      })}
      <button type="button" className="btn ghost icon sm tl-tab-add" title={TIMELINES.addTip} aria-label={TIMELINES.add} data-testid="timeline-add" onClick={onAdd}>
        <Plus size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {menu.anchor && menuFor && (
        <Menu
          anchor={menu.anchor}
          items={items}
          label={many ? TIMELINES.menuMany(menuFor.length) : TIMELINES.menu(list.find((t) => t.id === menuFor[0])?.name ?? '')}
          onClose={() => {
            menu.close();
            setMenuFor(null);
          }}
        />
      )}
    </div>
  );
}

interface BarProps {
  doc: Doc;
  onSwitch(id: string): void;
  onAccept(proposalId: string): void;
  onReject(proposalId: string): void;
}

/** Yours and Claude's: shown over the preview while the timeline on screen has a proposal (or is one). */
export function ProposalBar({ doc, onSwitch, onAccept, onReject }: BarProps) {
  const list = useMemo(() => timelineList(doc), [doc]);
  const active = doc.activeTimeline ?? 'main';
  const activeEntry = list.find((t) => t.id === active);
  const parent = activeEntry?.proposal ? activeEntry.proposal.of : active;
  const proposals = list.filter((t): t is typeof t & { proposal: Proposal } => t.proposal?.of === parent);
  const [open, setOpen] = useState(false);
  // The one being compared: the shown proposal, else the newest.
  const current = proposals.find((p) => p.id === active) ?? proposals[proposals.length - 1];
  // What can't apply now: the merge is replayed only when your timeline, the shared media or the
  // version's changes change (never on a playhead move or an edit on another timeline).
  const docRef = useRef(doc);
  docRef.current = doc;
  const mine = timelineData(doc, parent);
  const plan = useMemo(
    () => (current ? previewMerge(docRef.current, current.id) : null),
    [current?.id, current?.proposal, mine?.tracks, mine?.clips, mine?.comments, doc.media, doc.settings],
  );
  if (!current || !plan) return null;
  const by = current.proposal.by.name;
  const changes = current.proposal.changes;
  return (
    <div className="proposal-bar" role="group" aria-label={TIMELINES.bar} data-testid="proposal-bar">
      <GitCompare size={14} strokeWidth={1.75} aria-hidden className="proposal-icon" />
      <div className="seg" role="radiogroup" aria-label={TIMELINES.bar}>
        <button type="button" role="radio" aria-checked={active === parent} className={`btn sm${active === parent ? ' on' : ''}`} title={TIMELINES.showYours} data-testid="proposal-yours" onClick={() => active !== parent && onSwitch(parent)}>
          {TIMELINES.yours}
        </button>
        <button type="button" role="radio" aria-checked={active === current.id} className={`btn sm${active === current.id ? ' on' : ''}`} title={TIMELINES.showTheirs(by)} data-testid="proposal-theirs" onClick={() => active !== current.id && onSwitch(current.id)}>
          {TIMELINES.theirs(by)}
        </button>
      </div>
      <button type="button" className="btn ghost sm" aria-expanded={open} title={TIMELINES.changesTip} data-testid="proposal-changes" onClick={() => setOpen((v) => !v)}>
        {TIMELINES.changes(changes.length)}
        {plan.clashes.length > 0 && <span className="proposal-clash-count" data-testid="proposal-clash-count">{` · ${TIMELINES.clashes(plan.clashes.length)}`}</span>}
      </button>
      <button type="button" className="btn primary sm" title={TIMELINES.acceptTip} data-testid="proposal-accept" onClick={() => onAccept(current.id)}>
        <Check size={14} strokeWidth={1.75} aria-hidden />
        {TIMELINES.accept}
      </button>
      <button type="button" className="btn ghost sm" title={TIMELINES.rejectTip} data-testid="proposal-reject" onClick={() => onReject(current.id)}>
        <X size={14} strokeWidth={1.75} aria-hidden />
        {TIMELINES.reject}
      </button>
      {open && (
        <div className="proposal-list" data-testid="proposal-list">
          {changes.length === 0 ? <p className="proposal-empty">{TIMELINES.noChanges}</p> : (
            <ol>
              {changes.map((c) => (
                <li key={c.id}>{c.summary}</li>
              ))}
            </ol>
          )}
          {plan.clashes.length > 0 && (
            <div className="proposal-clashes" data-testid="proposal-clashes">
              <p>{TIMELINES.clashHint}</p>
              <ul>
                {plan.clashes.map((c, i) => (
                  <li key={i}>{TIMELINES.clashLine(c.change, c.reason)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
