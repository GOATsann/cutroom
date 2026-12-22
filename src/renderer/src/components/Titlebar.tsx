import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, CircleAlert, Clapperboard, Copy, FilePlus2, FolderOpen, House, LayoutTemplate, NotebookPen, Pencil, Redo2, Settings, Stamp, Undo2 } from 'lucide-react';
import type { ProjectSettings } from '../../../core';
import { Button, Menu, tip, useMenu } from './ui';
import { AppMenu } from './Updates';
import { ProjectSettingsPopover, type ProjectChange, type SizeSource } from './ProjectSettings';
import { EXPORTING, HOME, PROJECT, TEMPLATES } from '../strings';
import { formatLabel } from '../aspect';
import { exportButtonText, exportPercent, exportRunning } from '../exportStatus';
import type { ExportProgress } from '../../../shared/export';
import { SAVE_WORDS } from '../../../shared/autosave';
import type { SaveStatus } from '../autosave';
import type { SaveProblem } from '../../../shared/api';

interface Props {
  projectName: string;
  /** Autosave: "Saving…" while a write is slow, or a problem with its fix. */
  saveStatus: SaveStatus;
  /** The fix next to a save problem (choose another folder, save as a new file, try again). */
  onSaveAction(): void;
  /** Rename the project (the name is clicked and edited in place). Resolves with a problem to show, or null. */
  onRename(name: string): Promise<string | null>;
  /** File > Rename…: goes up on every request, and opens the name field. */
  renameRequest?: number;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
  settings: ProjectSettings;
  version: number;
  onNew(): void;
  onOpen(): void;
  /** Back to Home; absent where there is no Home (tests of the page alone). */
  onHome?: () => void;
  onSaveCopy(): void;
  /** Make template (a copy of this project), the Templates page, the notes for Claude. */
  onMakeTemplate?(): void;
  onTemplates?(): void;
  onNotes?(): void;
  onUndo(): void;
  onRedo(): void;
  onSettings(): void;
  onExport(): void;
  /** The running or last export: while one runs, the Export button shows how far it is. */
  exportProgress: ExportProgress | null;
  /** Size and frame rate (the chip's popover): pictures that "Match a clip" can take, the first video's rate. */
  sizeSources: readonly SizeSource[];
  firstVideoFps: number | null;
  /** The project has clips or comments (a frame rate change can move their timing a little: it asks first). */
  rateNeedsConfirm: boolean;
  onProjectChange(change: ProjectChange): void;
}

export { formatLabel };

const isMac = window.cutroom?.platform === 'darwin';

/** macOS shows its window buttons in the titlebar except in full screen. */
function useWindowButtons(): boolean {
  const [fullScreen, setFullScreen] = useState(false);
  useEffect(() => window.cutroom?.onWindowState?.((s) => setFullScreen(s.fullScreen)), []);
  return isMac && !fullScreen;
}

export function Titlebar(p: Props) {
  const menu = useMenu();
  const buttons = useWindowButtons();
  const [projectAnchor, setProjectAnchor] = useState<DOMRect | null>(null);
  const [renaming, setRenaming] = useState(false);
  useEffect(() => {
    if (p.renameRequest) setRenaming(true);
  }, [p.renameRequest]);
  /** The name just given, shown until the file has it (a moment), so the old name never flashes back. */
  const [given, setGiven] = useState<{ name: string; was: string } | null>(null);
  useEffect(() => {
    if (!given) return;
    if (p.projectName !== given.was) {
      setGiven(null);
      return;
    }
    const t = window.setTimeout(() => setGiven(null), 3000);
    return () => window.clearTimeout(t);
  }, [given, p.projectName]);
  const shownName = given?.name ?? p.projectName;
  const commit = async (value: string) => {
    setRenaming(false);
    const next = value.trim();
    if (!next || next === p.projectName) return;
    setGiven({ name: next, was: p.projectName });
    const problem = await p.onRename(next);
    if (problem) setGiven(null);
  };
  const st = p.saveStatus;
  const centerRef = useRef<HTMLDivElement>(null);
  return (
    <header className={`titlebar${isMac ? ' mac' : ''}${buttons ? ' window-buttons' : ''}`} data-testid="titlebar" data-window-buttons={buttons ? 'true' : 'false'}>
      <AppMenu onSettings={p.onSettings} />
      {p.onHome && (
        <span className="no-drag">
          <Button icon={House} label={HOME.homeTip} onClick={p.onHome} testId="go-home" className="home-button" />
        </span>
      )}
      <div className="project no-drag">
        {renaming ? (
          <NameField name={p.projectName} onDone={(v) => void commit(v)} onCancel={() => setRenaming(false)} />
        ) : (
          <button type="button" className="project-name" onClick={() => setRenaming(true)} title={PROJECT.renameTip} aria-label={`${PROJECT.renameLabel}: ${shownName}. ${PROJECT.renameTip}`} data-testid="project-name">
            {shownName}
          </button>
        )}
        <button
          type="button"
          className="project-chevron"
          onClick={(e) => menu.open(e.currentTarget)}
          aria-haspopup="menu"
          aria-expanded={Boolean(menu.anchor)}
          aria-label={PROJECT.menuTip}
          title={PROJECT.menuTip}
          data-testid="project-menu"
        >
          <ChevronDown size={12} strokeWidth={2} aria-hidden />
        </button>
      </div>
      {menu.anchor && (
        <Menu
          label="Project"
          anchor={menu.anchor}
          onClose={menu.close}
          items={[
            { label: 'New project', icon: FilePlus2, shortcut: 'Mod+N', onSelect: p.onNew, testId: 'menu-new' },
            { label: 'Open project…', icon: FolderOpen, shortcut: 'Mod+O', onSelect: p.onOpen, testId: 'menu-open' },
            { label: PROJECT.rename, icon: Pencil, onSelect: () => setRenaming(true), testId: 'menu-rename' },
            { label: PROJECT.saveCopy, icon: Copy, shortcut: 'Mod+Shift+S', onSelect: p.onSaveCopy, testId: 'menu-save-copy' },
            { label: 'Export video…', icon: Clapperboard, shortcut: 'Mod+E', onSelect: p.onExport, testId: 'menu-export' },
            ...(p.onMakeTemplate ? [{ label: TEMPLATES.make, icon: Stamp, section: '', onSelect: p.onMakeTemplate, testId: 'menu-make-template' }] : []),
            ...(p.onTemplates ? [{ label: TEMPLATES.page, icon: LayoutTemplate, onSelect: p.onTemplates, testId: 'menu-templates' }] : []),
            ...(p.onNotes ? [{ label: TEMPLATES.notes, icon: NotebookPen, onSelect: p.onNotes, testId: 'menu-notes' }] : []),
          ]}
        />
      )}
      <button
        type="button"
        className="chip mono format-chip no-drag"
        data-testid="format-chip"
        title={PROJECT.chipTip}
        aria-haspopup="dialog"
        aria-expanded={Boolean(projectAnchor)}
        onClick={(e) => setProjectAnchor(projectAnchor ? null : e.currentTarget.getBoundingClientRect())}
      >
        {formatLabel(p.settings)}
      </button>
      {projectAnchor && (
        <ProjectSettingsPopover anchor={projectAnchor} settings={p.settings} sources={p.sizeSources} firstVideoFps={p.firstVideoFps} confirmRate={p.rateNeedsConfirm} onChange={p.onProjectChange} onClose={() => setProjectAnchor(null)} />
      )}

      <div className="tb-center no-drag" ref={centerRef}>
        <Button
          icon={Undo2}
          label={p.undoLabel ? `Undo: ${p.undoLabel}` : 'Nothing to undo'}
          shortcut={p.undoLabel ? 'Mod+Z' : undefined}
          disabled={!p.canUndo}
          onClick={p.onUndo}
          testId="undo"
        />
        <Button
          icon={Redo2}
          label={p.redoLabel ? `Redo: ${p.redoLabel}` : 'Nothing to redo'}
          shortcut={p.redoLabel ? 'Mod+Shift+Z' : undefined}
          disabled={!p.canRedo}
          onClick={p.onRedo}
          testId="redo"
        />
      </div>

      <div className="grow" />
      <div className="no-drag tb-actions">
        {/* Autosave's state, only when it matters: on the right, where there is room, never over Undo and Redo. */}
        {st.problem ? (
          <SaveProblemStatus problem={st.problem} message={st.message} onFix={p.onSaveAction} centerRef={centerRef} />
        ) : st.slow ? (
          <span className="save-state no-drag" role="status" title={PROJECT.savingTip} data-testid="save-status" data-problem="none">
            {SAVE_WORDS.saving}
          </span>
        ) : null}
        <ExportButton progress={p.exportProgress} onClick={p.onExport} />
        <Button icon={Settings} label="Settings" shortcut="Mod+," onClick={p.onSettings} testId="open-settings" />
      </div>
    </header>
  );
}

/** Space kept free between Redo and the save status. */
const STATUS_GAP = 16;

/**
 * A save problem in the titlebar: the message and its fix, in the space between
 * Redo and Export, never over Undo and Redo. When the whole message does not fit there (a narrow
 * window, a long reason) it is a warning icon and "Not saved"; its tooltip and a click show the
 * full message with the fix.
 */
function SaveProblemStatus({ problem, message, onFix, centerRef }: { problem: SaveProblem; message: string; onFix(): void; centerRef: React.RefObject<HTMLDivElement> }) {
  const wrap = useRef<HTMLSpanElement>(null);
  const full = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const fit = () => {
      const center = centerRef.current?.getBoundingClientRect();
      const after = wrap.current?.nextElementSibling?.getBoundingClientRect();
      const need = full.current?.getBoundingClientRect().width;
      if (!center || !after || need === undefined) return;
      // From Redo's right edge (plus a gap) to the Export button, less the status's own margin.
      const room = after.left - 8 - (center.right + STATUS_GAP);
      setCompact(need > room);
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [centerRef, message, problem]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', away);
    window.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', esc, true);
    };
  }, [open]);
  useEffect(() => {
    if (!compact) setOpen(false);
  }, [compact]);
  const action = SAVE_WORDS.actions[problem];
  return (
    <span className="save-state-wrap no-drag" ref={wrap} data-testid="save-status-wrap">
      {/* The whole status as it would show, measured (never seen, never read out). */}
      <span className="save-state error save-measure" ref={full} aria-hidden>
        <CircleAlert size={14} strokeWidth={2} />
        <span className="save-state-text">{message}</span>
        <span className="btn ghost sm save-fix">{action}</span>
      </span>
      {compact ? (
        <>
          <button
            type="button"
            className="btn ghost sm save-state error save-compact"
            title={message}
            aria-label={`${PROJECT.notSaved}. ${message}`}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
            data-testid="save-status"
            data-problem={problem}
            data-compact="true"
          >
            <CircleAlert size={14} strokeWidth={2} aria-hidden />
            {PROJECT.notSaved}
          </button>
          {open && (
            <span className="save-popover" role="dialog" aria-label={PROJECT.notSaved} data-testid="save-popover">
              <span className="save-popover-text" role="alert">
                {message}
              </span>
              <button
                type="button"
                className="btn secondary sm"
                title={SAVE_WORDS.actionTips[problem]}
                data-testid="save-fix"
                onClick={() => {
                  setOpen(false);
                  onFix();
                }}
              >
                {action}
              </button>
            </span>
          )}
        </>
      ) : (
        <span className="save-state error" role="alert" data-testid="save-status" data-problem={problem} data-compact="false">
          <CircleAlert size={14} strokeWidth={2} aria-hidden />
          <span className="save-state-text" title={message}>
            {message}
          </span>
          <button type="button" className="btn ghost sm save-fix" onClick={onFix} title={SAVE_WORDS.actionTips[problem]} data-testid="save-fix">
            {action}
          </button>
        </span>
      )}
    </span>
  );
}

/**
 * The project name, edited in place: it takes the name's width, all of it is
 * selected, Enter or a click elsewhere renames, Escape leaves it as it was.
 */
function NameField({ name, onDone, onCancel }: { name: string; onDone(value: string): void; onCancel(): void }) {
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(80);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  useLayoutEffect(() => {
    if (measure.current) setWidth(Math.min(360, Math.max(80, Math.ceil(measure.current.getBoundingClientRect().width) + 18)));
  }, [value]);
  const finish = (cancel: boolean) => {
    if (done.current) return;
    done.current = true;
    if (cancel) onCancel();
    else onDone(value);
  };
  return (
    <>
      <span ref={measure} className="project-name-measure" aria-hidden>
        {value || ' '}
      </span>
      <input
        ref={ref}
        className="project-name-input"
        value={value}
        style={{ width }}
        maxLength={200}
        spellCheck={false}
        aria-label={PROJECT.renameLabel}
        data-testid="project-name-input"
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => finish(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            finish(false);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(true);
          }
        }}
      />
    </>
  );
}

/**
 * Export, or (while an export runs, with its dialog closed or open) how far it is: a thin bar
 * along the button's foot and "Exporting 42%". A click opens the dialog with its progress and
 * Cancel, so a second export never starts while one runs.
 */
function ExportButton({ progress, onClick }: { progress: ExportProgress | null; onClick(): void }) {
  if (!exportRunning(progress)) {
    return (
      <Button variant="primary" size="sm" icon={Clapperboard} label="Export video" shortcut="Mod+E" onClick={onClick} testId="open-export">
        Export
      </Button>
    );
  }
  const pct = exportPercent(progress);
  const text = exportButtonText(progress);
  return (
    <button
      type="button"
      className="btn secondary sm export-running"
      title={tip(EXPORTING.buttonTip, 'Mod+E')}
      aria-label={`${text}. ${EXPORTING.buttonTip}`}
      data-testid="open-export"
      data-state={progress.state}
      data-percent={pct}
      onClick={onClick}
    >
      <Clapperboard size={14} strokeWidth={1.75} aria-hidden />
      <span className="export-running-text">{text}</span>
      <span className="export-running-bar" aria-hidden>
        <span style={{ width: `${pct}%` }} />
      </span>
    </button>
  );
}
