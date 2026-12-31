import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Copy, Folder, FolderOpen, Film, LayoutTemplate, MoreHorizontal, Pencil, Plus, Search, Settings, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { Button, Dialog, Menu, useMenu, type MenuItem } from './ui';
import { AppMenu } from './Updates';
import { Toasts, type ToastItem, type ToastTone } from './Toasts';
import { NEW_PROJECT_SIZES, editedAgo, filterProjects, formatLength, groupProjects, sizePreset, sortProjects, type HomeProject, type NewProjectSize } from '../../../shared/home';
import type { TemplateInfo } from '../../../shared/api';
import { aspectRatioLabel } from '../aspect';
import { HOME, TEMPLATES } from '../strings';
import { HomeThumbs } from '../homeThumbs';
import '../styles/home.css';

const isMac = window.cutroom?.platform === 'darwin';
/** What the platform calls showing a file in its folder. */
export const revealLabel = isMac ? 'Show in Finder' : 'Show in folder';

/** The last size picked for a new project (a per-computer convenience). */
const SIZE_KEY = 'cutroom.newProjectSize';
function lastSize(): NewProjectSize {
  try {
    return sizePreset(localStorage.getItem(SIZE_KEY)).id;
  } catch {
    return 'auto';
  }
}

interface Props {
  /** "starting": the window is asking how to start (nothing shown yet); "home": the Home screen. */
  mode: 'starting' | 'home';
  /** Goes up on every request to open the size picker (Cmd+N, File > New Project on Home). */
  newRequest: number;
  /** A file drag is over the window. */
  dragging: boolean;
  toasts: ToastItem[];
  onDismissToast(id: number): void;
  toast(text: string, tone?: boolean | ToastTone, action?: ToastItem['action']): void;
  onNew(size: NewProjectSize): void;
  onOpenDialog(): void;
  onOpenRow(id: string): void;
  onTemplate(id: string): void;
  onSettings(): void;
}

/**
 * Home: what Cutroom shows every time it starts, like CapCut. New project (with a
 * size), Open…, files dropped anywhere start a new project, templates,
 * and the recent projects as a grid with a picture of each, its length and when it was edited.
 * Folders in the save folder are series. Right-click a project: Rename, Duplicate, Show in Finder,
 * Move to Trash (with Undo), Make template.
 */
export function Home(p: Props) {
  const home = window.cutroom?.home;
  const templates = window.cutroom.templates;
  const [projects, setProjects] = useState<HomeProject[] | null>(null);
  const [query, setQuery] = useState('');
  const [folder, setFolder] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<HomeProject | null>(null);
  const [tpl, setTpl] = useState<TemplateInfo[] | null>(null);
  const menu = useMenu();
  const shown = p.mode === 'home';

  const refresh = useCallback(async () => {
    if (!home) {
      setProjects([]);
      return;
    }
    try {
      const l = await home.list();
      setProjects(l.projects);
    } catch {
      setProjects([]);
    }
  }, [home]);
  const refreshTemplates = useCallback(async () => {
    try {
      const rows = await templates.list();
      setTpl(Array.isArray(rows) ? rows : []);
    } catch {
      setTpl([]);
    }
  }, [templates]);

  // Every time Home shows: the list as it is now (a project just closed comes first).
  useEffect(() => {
    if (!shown) return;
    setFolder(null);
    setQuery('');
    void refresh();
    void refreshTemplates();
  }, [shown, refresh, refreshTemplates]);

  // Thumbnails fill in after the list, one at a time in the background (the main process queues them).
  // Each answer is kept whichever draw of the list asked for it: setting one picture draws the list
  // again, and that must not throw away the answers still on their way. Only closing Home does.
  const thumbs = useMemo(
    () =>
      home
        ? new HomeThumbs(
            (id) => home.thumb(id),
            (id, thumb) => setProjects((list) => list?.map((x) => (x.id === id && !x.thumb ? { ...x, thumb, thumbPending: false } : x)) ?? list),
          )
        : null,
    [home],
  );
  useEffect(() => {
    if (shown && projects && thumbs) thumbs.want(projects);
  }, [shown, projects, thumbs]);
  useEffect(() => {
    if (!shown) thumbs?.close();
  }, [shown, thumbs]);
  // Home itself went away (the window closes): nothing is set after that.
  useEffect(() => () => thumbs?.close(), [thumbs]);

  useEffect(() => {
    if (p.newRequest && shown) setPicker(true);
  }, [p.newRequest, shown]);

  // A search looks through every project (folders too); an opened folder shows its projects; else folders, then the rest.
  const visible = useMemo(() => {
    const all = projects ?? [];
    if (query.trim()) return { folders: [], rows: sortProjects(filterProjects(all, query)) };
    if (folder) return { folders: [], rows: sortProjects(all.filter((r) => r.folder === folder)) };
    const g = groupProjects(all);
    return { folders: g.folders, rows: g.loose };
  }, [projects, query, folder]);
  const rows = visible.rows;

  const act = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (e) {
      p.toast(`${what} ${e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e)}`, true);
    }
  };

  const items = (r: HomeProject): MenuItem[] => [
    { label: HOME.rename, icon: Pencil, testId: 'home-menu-rename', onSelect: () => setRenaming(r.id) },
    {
      label: HOME.duplicate,
      icon: Copy,
      testId: 'home-menu-duplicate',
      onSelect: () =>
        void act(HOME.duplicateFailed, async () => {
          const made = await home!.duplicate(r.id);
          p.toast(HOME.duplicated(made.name));
          await refresh();
        }),
    },
    { label: revealLabel, icon: FolderOpen, testId: 'home-menu-reveal', onSelect: () => void act(HOME.revealFailed, () => home!.reveal(r.id)) },
    // Make template… (the templates feature's words): projects in the save folder only.
    ...(!r.outside && !r.damaged
      ? [
          {
            label: TEMPLATES.make,
            icon: LayoutTemplate,
            testId: 'home-menu-template',
            onSelect: () =>
              void act(HOME.templateFailed, async () => {
                const made = await templates.make(r.path);
                const name = made.name ?? r.name;
                p.toast(made.dropped ? TEMPLATES.madeLeftOut(name, made.dropped) : TEMPLATES.made(name));
                await refreshTemplates();
              }),
          },
        ]
      : []),
    {
      label: HOME.trash,
      icon: Trash2,
      danger: true,
      section: '',
      testId: 'home-menu-trash',
      onSelect: () =>
        void act(HOME.trashFailed, async () => {
          const token = await home!.trash(r.id);
          setProjects((list) => list?.filter((x) => x.id !== r.id) ?? list);
          p.toast(HOME.trashed(r.name), 'info', {
            label: 'Undo',
            testId: 'home-trash-undo',
            run: () =>
              void act(HOME.undoFailed, async () => {
                if (!(await home!.untrash(token))) throw new Error(HOME.alreadyTrashed);
                await refresh();
              }),
          });
        }),
    },
  ];

  const openMenu = (r: HomeProject, x: number, y: number) => {
    setMenuFor(r);
    menu.openAt(x, y);
  };

  const commitRename = async (r: HomeProject, value: string) => {
    setRenaming(null);
    const next = value.trim();
    if (!next || next === r.name) return;
    await act(HOME.renameFailed, async () => {
      const done = await home!.rename(r.id, next);
      if (done.name !== next) p.toast(HOME.renamedTo(done.name));
      await refresh();
    });
  };

  const create = (size: NewProjectSize) => {
    try {
      localStorage.setItem(SIZE_KEY, size);
    } catch {
      // A private window: not remembered.
    }
    setPicker(false);
    p.onNew(size);
  };

  const empty = projects !== null && projects.length === 0;
  return (
    <div className={`home${shown ? '' : ' home-starting'}`} data-testid={shown ? 'home' : 'home-starting'} aria-hidden={shown ? undefined : true}>
      {shown && (
        <>
          <header className={`home-bar${isMac ? ' mac' : ''}`}>
            <AppMenu onSettings={p.onSettings} />
            <span className="home-brand">Cutroom</span>
            <div className="grow" />
            <div className="no-drag">
              <Button icon={Settings} label="Settings" shortcut="Mod+," onClick={p.onSettings} testId="home-settings" />
            </div>
          </header>
          <main className="home-main">
            <section className="home-start" aria-label={HOME.start}>
              <button type="button" className="home-start-card primary" onClick={() => setPicker(true)} data-testid="home-new">
                <Plus size={20} strokeWidth={1.75} aria-hidden />
                <span className="home-start-title">{HOME.newProject}</span>
                <span className="home-start-hint">{HOME.newHint}</span>
              </button>
              <button type="button" className="home-start-card" onClick={p.onOpenDialog} data-testid="home-open">
                <FolderOpen size={20} strokeWidth={1.75} aria-hidden />
                <span className="home-start-title">{HOME.open}</span>
                <span className="home-start-hint">{HOME.openHint}</span>
              </button>
              <div className={`home-drop${p.dragging ? ' on' : ''}`} data-testid="home-drop">
                <Upload size={20} strokeWidth={1.75} aria-hidden />
                <span className="home-start-title">{p.dragging ? HOME.dropNow : HOME.drop}</span>
                <span className="home-start-hint">{HOME.dropHint}</span>
              </div>
            </section>

            {tpl && tpl.length > 0 && (
              <section className="home-section" aria-label={HOME.templates} data-testid="home-templates">
                <h2 className="home-h">{HOME.templates}</h2>
                <div className="home-tpl-row">
                  {tpl.map((t) => (
                    <button key={t.id} type="button" className="home-tpl" onClick={() => p.onTemplate(t.id)} data-testid="home-template" title={HOME.fromTemplate(t.name)}>
                      <span className="home-thumb small">{t.thumb && /^(data:image\/|cutroom-media:)/.test(t.thumb) ? <img src={t.thumb} alt="" /> : <LayoutTemplate size={18} strokeWidth={1.75} aria-hidden />}</span>
                      <span className="home-name">{t.name}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            <section className="home-section" aria-label={HOME.recent}>
              <div className="home-section-head">
                {folder && !query.trim() ? (
                  <h2 className="home-h home-crumbs">
                    <button type="button" className="btn ghost sm" onClick={() => setFolder(null)} data-testid="home-folder-back">
                      <ArrowLeft size={14} strokeWidth={1.75} aria-hidden />
                      {HOME.recent}
                    </button>
                    <span className="fg3">/</span>
                    <span data-testid="home-folder-title">{folder}</span>
                  </h2>
                ) : (
                  <h2 className="home-h">{HOME.recent}</h2>
                )}
                <div className="grow" />
                <label className="home-search">
                  <Search size={14} strokeWidth={1.75} aria-hidden />
                  <input
                    className="input"
                    type="search"
                    placeholder={HOME.search}
                    aria-label={HOME.search}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && query) {
                        e.stopPropagation();
                        setQuery('');
                      }
                    }}
                    data-testid="home-search"
                  />
                </label>
              </div>
              {projects === null ? (
                <div className="home-grid" aria-busy="true">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="home-card skeleton" aria-hidden>
                      <span className="home-thumb" />
                    </div>
                  ))}
                </div>
              ) : empty ? (
                <div className="home-empty" data-testid="home-empty">
                  <Film size={28} strokeWidth={1.5} aria-hidden />
                  <p className="home-empty-title">{HOME.emptyTitle}</p>
                  <p className="fg3">{HOME.emptyText}</p>
                </div>
              ) : visible.folders.length === 0 && rows.length === 0 ? (
                <p className="home-none fg3" data-testid="home-no-match">
                  {HOME.noMatch(query.trim())}
                </p>
              ) : (
                <div className="home-grid" data-testid="home-grid">
                  {!folder &&
                    !query.trim() &&
                    visible.folders.map((f) => (
                      <button key={f.name} type="button" className="home-card home-folder" onClick={() => setFolder(f.name)} data-testid="home-folder" data-name={f.name}>
                        <span className="home-thumb">
                          {f.projects.find((x) => x.thumb)?.thumb ? <img src={f.projects.find((x) => x.thumb)!.thumb!} alt="" /> : null}
                          <span className="home-folder-badge">
                            <Folder size={14} strokeWidth={1.75} aria-hidden />
                            {f.projects.length}
                          </span>
                        </span>
                        <span className="home-name">{f.name}</span>
                        <span className="home-meta">{HOME.inFolder(f.projects.length, editedAgo(f.latest))}</span>
                      </button>
                    ))}
                  {rows.map((r) => (
                    <ProjectCard
                      key={r.id}
                      row={r}
                      renaming={renaming === r.id}
                      showFolder={Boolean(query.trim())}
                      onOpen={() => p.onOpenRow(r.id)}
                      onMenu={(x, y) => openMenu(r, x, y)}
                      onRename={(v) => void commitRename(r, v)}
                      onCancelRename={() => setRenaming(null)}
                    />
                  ))}
                </div>
              )}
            </section>
          </main>
          {menu.anchor && menuFor && <Menu label={HOME.projectMenu(menuFor.name)} anchor={menu.anchor} onClose={menu.close} items={items(menuFor)} />}
          {picker && (
            <NewProjectDialog
              onCreate={create}
              onTemplate={(id) => {
                setPicker(false);
                p.onTemplate(id);
              }}
              onClose={() => setPicker(false)}
            />
          )}
          <div className="pane home-toast-pane">
            <div className="tl-footer">
              <Toasts toasts={p.toasts} onDismiss={p.onDismissToast} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function ProjectCard({
  row: r,
  renaming,
  showFolder,
  onOpen,
  onMenu,
  onRename,
  onCancelRename,
}: {
  row: HomeProject;
  renaming: boolean;
  showFolder: boolean;
  onOpen(): void;
  onMenu(x: number, y: number): void;
  onRename(value: string): void;
  onCancelRename(): void;
}) {
  const shape = r.width && r.height ? aspectRatioLabel(r.width, r.height) : '';
  const meta = [editedAgo(r.modified), shape].filter(Boolean).join(' · ');
  return (
    <div
      className={`home-card${r.damaged || r.missing ? ' damaged' : ''}`}
      data-testid="home-project"
      data-name={r.name}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!r.missing) onMenu(e.clientX, e.clientY);
      }}
    >
      <button type="button" className="home-card-open" onClick={onOpen} title={r.path} aria-label={`${HOME.openNamed(r.name)}${r.seconds !== null ? `, ${formatLength(r.seconds)}` : ''}, ${meta}`} data-testid="home-project-open">
        <span className="home-thumb" data-testid="home-thumb" data-has-picture={r.thumb ? 'true' : 'false'}>
          {r.thumb ? <img src={r.thumb} alt="" draggable={false} /> : r.damaged ? <TriangleAlert size={18} strokeWidth={1.75} aria-hidden /> : <Film size={18} strokeWidth={1.5} aria-hidden />}
          {r.seconds !== null && r.seconds > 0 && <span className="home-length mono">{formatLength(r.seconds)}</span>}
        </span>
      </button>
      <div className="home-card-text">
        {renaming ? (
          <RenameField name={r.name} onDone={onRename} onCancel={onCancelRename} />
        ) : (
          <span className="home-name" title={r.name}>
            {r.name}
          </span>
        )}
        <span className="home-meta">
          {r.missing ? HOME.missing : r.damaged ? HOME.damaged : showFolder && r.folder ? `${r.folder} · ${meta}` : r.outside ? `${meta} · ${HOME.outside}` : meta}
        </span>
      </div>
      {!r.missing && (
      <button
        type="button"
        className="btn ghost icon sm home-more"
        aria-label={HOME.projectMenu(r.name)}
        title={HOME.moreTip}
        aria-haspopup="menu"
        data-testid="home-project-more"
        onClick={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          onMenu(b.left, b.bottom + 4);
        }}
      >
        <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden />
      </button>
      )}
    </div>
  );
}

function RenameField({ name, onDone, onCancel }: { name: string; onDone(v: string): void; onCancel(): void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      className="input home-rename"
      defaultValue={name}
      aria-label={HOME.rename}
      maxLength={120}
      data-testid="home-rename-input"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          done.current = true;
          onDone(e.currentTarget.value);
        } else if (e.key === 'Escape') {
          done.current = true;
          onCancel();
        }
      }}
      onBlur={(e) => {
        if (!done.current) onDone(e.currentTarget.value);
      }}
    />
  );
}

/** New project: the size (a frame of each shape) or a template, and Create. */
export function NewProjectDialog({ onCreate, onTemplate, onClose }: { onCreate(size: NewProjectSize): void; onTemplate(id: string): void; onClose(): void }) {
  const [size, setSize] = useState<NewProjectSize>(lastSize);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  /** The template picked instead of a size. */
  const [template, setTemplate] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void window.cutroom?.templates
      ?.list()
      .then((t) => live && setTemplates(t))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const go = () => (template ? onTemplate(template) : onCreate(size));
  const onChoiceKey = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      go();
      return;
    }
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=radio]')];
    const next = all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length];
    next?.focus();
    next?.click();
  };
  return (
    <Dialog
      title={HOME.newProject}
      onClose={onClose}
      testId="new-project-dialog"
      width={560}
      actions={
        <>
          <Button variant="secondary" onClick={onClose} testId="new-project-cancel">
            Cancel
          </Button>
          <Button variant="primary" onClick={go} testId="new-project-create">
            {HOME.create}
          </Button>
        </>
      }
    >
      {/* One choice: a size or a template. The arrow keys move it, Tab goes on to the buttons. */}
      <div className="home-new-choices" role="radiogroup" aria-label={HOME.newProject} onKeyDown={onChoiceKey}>
        <div className="home-sizes" role="group" aria-label={HOME.size}>
          {NEW_PROJECT_SIZES.map((s) => {
            const w = s.width ?? 16;
            const h = s.height ?? 9;
            const k = 44 / Math.max(w, h);
            return (
              <button
                key={s.id}
                type="button"
                role="radio"
                aria-checked={!template && size === s.id}
                tabIndex={!template && size === s.id ? 0 : -1}
                className={`home-size${!template && size === s.id ? ' on' : ''}`}
                onClick={() => {
                  setTemplate(null);
                  setSize(s.id);
                }}
                onDoubleClick={() => onCreate(s.id)}
                data-testid={`new-project-size-${s.id}`}
                title={s.hint}
              >
                <span className="home-size-frame">
                  <span className={`home-size-shape${s.id === 'auto' ? ' auto' : ''}`} style={{ width: Math.round(w * k), height: Math.round(h * k) }} />
                </span>
                <span className="home-size-label">{s.id === 'auto' ? HOME.autoSize : s.label}</span>
                <span className="home-size-hint">{s.width ? `${s.width}×${s.height}` : s.hint}</span>
              </button>
            );
          })}
        </div>
        {templates.length > 0 && (
          <>
            <div className="group-label" id="new-project-templates">
              {HOME.fromATemplate}
            </div>
            <div className="home-new-tpls" role="group" aria-labelledby="new-project-templates">
              {templates.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={template === t.id}
                  tabIndex={template === t.id ? 0 : -1}
                  className={`home-new-tpl${template === t.id ? ' on' : ''}`}
                  onClick={() => setTemplate(t.id)}
                  onDoubleClick={() => onTemplate(t.id)}
                  data-testid="new-project-template"
                  title={HOME.fromTemplate(t.name)}
                >
                  <LayoutTemplate size={16} strokeWidth={1.75} aria-hidden />
                  <span className="home-name">{t.name}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      <p className="dialog-text fg3 home-new-note">{template ? HOME.templateNote : HOME.frameRateNote}</p>
    </Dialog>
  );
}
