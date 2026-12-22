/**
 * The Templates page (a dialog) and the Notes for Claude dialog. Templates are listed by the
 * main process (src/main/templates.ts); New project and Edit hand an opened project back to the App,
 * which switches to it the same way Open project does.
 */
import { useCallback, useEffect, useState } from 'react';
import { FilePlus2, FolderInput, LayoutTemplate, NotebookPen, Pencil, Share2, Trash2 } from 'lucide-react';
import type { OpenedProject, TemplateInfo } from '../../../shared/api';
import { Button, Dialog, ago } from './ui';
import { TEMPLATES } from '../strings';

/** An IPC error's message, without Electron's prefix. */
export function plainError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
}

export function TemplatesDialog({
  onClose,
  onOpened,
  toast,
}: {
  onClose(): void;
  /** A project to switch to: a new project from a template (`template` false) or the template itself (`template` true). */
  onOpened(opened: OpenedProject, template: boolean): Promise<void>;
  toast(text: string, kind?: 'warning'): void;
}) {
  const [list, setList] = useState<TemplateInfo[] | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [asking, setAsking] = useState<TemplateInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bridge = window.cutroom?.templates;
  const load = useCallback(async () => {
    try {
      setList((await bridge?.list()) ?? []);
    } catch (err) {
      setError(plainError(err));
      setList([]);
    }
  }, [bridge]);
  useEffect(() => void load(), [load]);

  /** Run an action; its error shows under the list. */
  const act = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      setError(plainError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={TEMPLATES.title}
      icon={LayoutTemplate}
      onClose={onClose}
      testId="templates-dialog"
      width={520}
      actions={
        <>
          <Button
            variant="secondary"
            icon={FolderInput}
            label={TEMPLATES.importTip}
            disabled={busy}
            testId="templates-import"
            onClick={() =>
              void act(async () => {
                const got = await bridge.importFile();
                if (!got) return;
                toast(TEMPLATES.imported(got.name));
                await load();
              })
            }
          >
            {TEMPLATES.import}
          </Button>
          <Button variant="ghost" onClick={onClose} testId="templates-close">
            Close
          </Button>
        </>
      }
    >
      {list && list.length === 0 && (
        <div className="templates-empty" data-testid="templates-empty">
          <div className="templates-empty-title">{TEMPLATES.empty}</div>
          <p className="dialog-text">{TEMPLATES.emptyHint}</p>
        </div>
      )}
      {list && list.length > 0 && (
        <ul className="templates-list" data-testid="templates-list">
          {list.map((t) => (
            <li key={t.id} className="templates-row" data-testid="template-row" data-name={t.name}>
              {t.thumb ? <img className="templates-thumb" src={t.thumb} alt="" data-testid="template-thumb" /> : <span className="templates-thumb" aria-hidden />}
              {renaming === t.id ? (
                <input
                  className="input grow"
                  aria-label={TEMPLATES.nameField}
                  defaultValue={t.name}
                  autoFocus
                  data-testid="template-name-field"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setRenaming(null);
                    }
                    if (e.key === 'Enter') {
                      const name = e.currentTarget.value;
                      setRenaming(null);
                      if (name.trim() && name.trim() !== t.name) void act(async () => {
                        await bridge.rename(t.id, name);
                        await load();
                      });
                    }
                  }}
                  onBlur={() => setRenaming(null)}
                />
              ) : (
                <div className="templates-name">
                  <span className="templates-title">{t.name}</span>
                  <span className="templates-meta mono">{TEMPLATES.updated(ago(new Date(t.updated).toISOString()))}</span>
                </div>
              )}
              <div className="templates-actions">
                <Button
                  variant="primary"
                  size="sm"
                  icon={FilePlus2}
                  label={TEMPLATES.newProjectTip}
                  disabled={busy}
                  testId="template-new-project"
                  onClick={() =>
                    void act(async () => {
                      await onOpened(await bridge.newProject(t.id), false);
                    })
                  }
                >
                  {TEMPLATES.newProject}
                </Button>
                <Button variant="ghost" size="sm" icon={Pencil} label={TEMPLATES.editTip} disabled={busy} testId="template-edit" onClick={() => void act(async () => onOpened(await bridge.open(t.id), true))}>
                  {TEMPLATES.edit}
                </Button>
                <Button variant="ghost" size="sm" label={TEMPLATES.rename} disabled={busy} testId="template-rename" onClick={() => setRenaming(t.id)}>
                  {TEMPLATES.rename}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={Share2}
                  label={TEMPLATES.shareTip}
                  disabled={busy}
                  testId="template-share"
                  onClick={() =>
                    void act(async () => {
                      const path = await bridge.exportFile(t.id);
                      if (path) toast(TEMPLATES.shared(path.split(/[\\/]/).pop() ?? path));
                    })
                  }
                >
                  {TEMPLATES.share}
                </Button>
                <Button variant="ghost" size="sm" icon={Trash2} label={TEMPLATES.delete} disabled={busy} testId="template-delete" onClick={() => setAsking(t)} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {asking && (
        <div className="templates-confirm" role="alertdialog" aria-label={TEMPLATES.deleteAsk(asking.name)} data-testid="template-delete-confirm">
          <p className="dialog-text">
            {TEMPLATES.deleteAsk(asking.name)} {TEMPLATES.deleteHint}
          </p>
          <div className="field-row">
            <Button variant="ghost" size="sm" onClick={() => setAsking(null)} testId="template-delete-cancel">
              {TEMPLATES.cancel}
            </Button>
            <Button
              variant="danger"
              size="sm"
              icon={Trash2}
              testId="template-delete-yes"
              onClick={() => {
                const t = asking;
                setAsking(null);
                void act(async () => {
                  await bridge.remove(t.id);
                  toast(TEMPLATES.deleted(t.name));
                  await load();
                });
              }}
            >
              {TEMPLATES.delete}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <div className="field-error" data-testid="templates-error">
          {error}
        </div>
      )}
    </Dialog>
  );
}

/** Notes for Claude: free text kept in the project (and in a template made from it). */
export function NotesDialog({ notes, onSave, onClose }: { notes: string; onSave(text: string): void; onClose(): void }) {
  const [text, setText] = useState(notes);
  return (
    <Dialog
      title={TEMPLATES.notesTitle}
      icon={NotebookPen}
      onClose={onClose}
      testId="notes-dialog"
      width={460}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} testId="notes-cancel">
            {TEMPLATES.cancel}
          </Button>
          <Button
            variant="primary"
            testId="notes-save"
            onClick={() => {
              onSave(text);
              onClose();
            }}
          >
            {TEMPLATES.save}
          </Button>
        </>
      }
    >
      <p className="dialog-text">{TEMPLATES.notesHint}</p>
      <textarea className="input notes-field" aria-label={TEMPLATES.notesField} placeholder={TEMPLATES.notesPlaceholder} value={text} maxLength={4000} rows={6} autoFocus data-testid="notes-field" onChange={(e) => setText(e.target.value)} />
    </Dialog>
  );
}
