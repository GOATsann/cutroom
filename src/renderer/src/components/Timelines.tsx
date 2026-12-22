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
import '../styles/timelines.css';

interface TabsProps {
  doc: Doc;
  onSwitch(id: string): void;
  onAdd(): void;
  onDuplicate(id: string): void;
  onRename(id: string, name: string): void;
  onDelete(id: string): void;
}

/** The tab of a timeline is the timeline itself; a proposal shows on its timeline's tab (the bar over the preview has it). */
export function TimelineTabs({ doc, onSwitch, onAdd, onDuplicate, onRename, onDelete }: TabsProps) {
  const list = useMemo(() => timelineList(doc), [doc]);
  const active = doc.activeTimeline ?? 'main';
  const activeEntry = list.find((t) => t.id === active);
  // While a proposal is shown, its timeline's tab stays the selected one.
  const selected = activeEntry?.proposal ? activeEntry.proposal.of : active;
  const visible = list.filter((t) => !t.proposal);
  const menu = useMenu();
  const [menuFor, setMenuFor] = useState<string | null>(null);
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
  const items: MenuItem[] = menuFor
    ? [
        { label: TIMELINES.duplicate, icon: Copy, title: TIMELINES.duplicateTip, testId: 'timeline-menu-duplicate', onSelect: () => onDuplicate(menuFor) },
        { label: TIMELINES.rename, icon: Pencil, testId: 'timeline-menu-rename', onSelect: () => startRename(menuFor) },
        { label: TIMELINES.delete, icon: Trash2, danger: true, disabled: visible.length <= 1, testId: 'timeline-menu-delete', section: '', onSelect: () => onDelete(menuFor) },
      ]
    : [];

  return (
    <div className="tl-tabs" role="tablist" aria-label={TIMELINES.tabs} data-testid="timeline-tabs">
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
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={on}
            className={`tl-tab${on ? ' on' : ''}`}
            title={TIMELINES.tabTip}
            data-testid="timeline-tab"
            data-timeline={t.id}
            onClick={() => (t.id === active ? undefined : onSwitch(t.id))}
            onDoubleClick={() => startRename(t.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenuFor(t.id);
              menu.openAt(e.clientX, e.clientY);
            }}
            onKeyDown={(e) => {
              if (e.key === 'F2') {
                e.preventDefault();
                startRename(t.id);
              } else if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                e.preventDefault();
                setMenuFor(t.id);
                menu.open(e.currentTarget);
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
          label={TIMELINES.menu(list.find((t) => t.id === menuFor)?.name ?? '')}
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
