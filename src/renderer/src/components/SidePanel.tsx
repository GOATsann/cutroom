import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Check, Ellipsis, ListFilter, MessageSquare, Pencil, Plus, RotateCcw, Sparkle, Trash2, X } from 'lucide-react';
import {
  LIMITS,
  MARKER_COLORS,
  archivedInScope,
  formatTimecode,
  hasSeveralTimelines,
  historyInScope,
  notesInScope,
  openPersonComments,
  short,
  type ArchivedComment,
  type Clip,
  type Comment,
  type Doc,
  type HistoryEntry,
  type MarkerColor,
  type ScopePlace,
  type ScopedNote,
  type TimelineScope,
} from '../../../core';
import { Avatar, Button, Kbd, Menu, Who, ago, useAutoGrow, useMenu, type MenuItem } from './ui';
import { TasksPanel } from './TasksPanel';
import { MARKERS, NOTE_EDIT, NOTE_RANGE, PANEL_FILTER, TASKS } from '../strings';
import { activeTasks, type TaskView } from '../../../shared/tasks';
import { DEFAULT_FILTERS, byAuthor, changedCount, effectiveScope, filterSummary, placeLabel, tasksInScope, type AuthorFilter, type PanelFilters } from '../panelFilters';

interface Props {
  tab: 'comments' | 'history' | 'tasks';
  onTab(tab: 'comments' | 'history' | 'tasks'): void;
  /** The Tasks panel. */
  tasks?: readonly TaskView[];
  onTaskCancel?(id: string): void;
  onTaskRetry?(id: string): void;
  onTaskDismiss?(id: string): void;
  /** A task waiting for a machine links to Settings > Render machines. */
  onOpenMachines?(): void;
  onClose(): void;
  /** Slides over the preview (narrow windows) instead of sitting in the row. */
  overlay: boolean;
  doc: Doc;
  history: readonly HistoryEntry[];
  version: number;
  selectedCommentId: string | null;
  /** Each panel's Filter menu (what it shows, who wrote it, This timeline or All timelines), kept for the session. */
  filters?: PanelFilters;
  onFilters?(f: PanelFilters): void;
  /** Open the inline composer on the timeline (a comment at the playhead). */
  onNewComment(): void;
  /** A note was clicked: go to it (`timeline`: the timeline it is on, shown first when it is another). */
  onSelectComment(id: string, clipId: string, timelineFrame: number, timeline?: string): void;
  /** A History line was clicked: go to its timeline and its clip. */
  onSelectEntry?(entry: HistoryEntry, timeline: string | null): void;
  onResolveComment(id: string): void;
  onDeleteComment(id: string): void;
  /** Put the comment into the chat composer as a context chip. */
  onAskClaude(id: string): void;
  /** A comment in History was clicked: go back to where it was (on its timeline). */
  onSelectArchived(a: ArchivedComment, timeline?: string): void;
  /** A comment becomes a marker, or a marker a comment (nothing is lost). */
  onSetNoteKind?(id: string, kind: 'comment' | 'marker'): void;
  onMarkerColor?(id: string, color: MarkerColor): void;
  /** Edit a note you wrote: its text (a marker's name) and, on a marker, its color. One undo step. */
  onEditNote?(id: string, change: { text?: string; color?: MarkerColor }): void;
  /** M's action from the panel. */
  onNewMarker?(): void;
}

/** A row's timeline tag (All timelines, or a row from another timeline). */
function PlaceTag({ place }: { place: ScopePlace | null }) {
  return (
    <span className={`reason place-tag${place?.version ? ' version' : ''}`} data-testid="row-timeline" data-timeline={place?.id ?? ''}>
      {placeLabel(place)}
    </span>
  );
}

/**
 * The Filter button at the top of a panel: an icon only, named "Filter", whose tooltip says
 * what is on ("Filter: Open · This timeline"), with a dot when a choice is not the default. Its menu groups the choices and ends with Reset filters.
 */
function FilterButton({ panel, summary, changed, items, onReset }: { panel: string; summary: string; changed: number; items: MenuItem[]; onReset(): void }) {
  const menu = useMenu();
  return (
    <>
      <button
        type="button"
        className={`btn ghost icon sm filter-btn${changed ? ' changed' : ''}`}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu.anchor)}
        aria-label={PANEL_FILTER.button}
        title={PANEL_FILTER.buttonTip(summary)}
        data-testid="panel-filter"
        data-summary={summary}
        data-changed={changed}
        onClick={(e) => (menu.anchor ? menu.close() : menu.open(e.currentTarget))}
      >
        <ListFilter size={16} strokeWidth={1.75} aria-hidden />
        {changed > 0 && <span className="filter-dot" role="img" aria-label={PANEL_FILTER.changed} data-testid="panel-filter-dot" />}
      </button>
      {menu.anchor && (
        <Menu
          label={PANEL_FILTER.menu(panel)}
          anchor={menu.anchor}
          onClose={menu.close}
          items={[...items, { label: PANEL_FILTER.reset, icon: RotateCcw, section: '', disabled: changed === 0, testId: 'filter-reset', onSelect: onReset }]}
        />
      )}
    </>
  );
}

/** A group of choices in a Filter menu. */
function choices<T extends string>(section: string, value: T, options: { value: T; label: string; testId: string }[], set: (v: T) => void): MenuItem[] {
  return options.map((o, i) => ({ label: o.label, icon: o.value === value ? Check : undefined, checked: o.value === value, testId: o.testId, ...(i === 0 ? { section } : {}), onSelect: () => set(o.value) }));
}

function scopeChoices(prefix: string, value: TimelineScope, set: (v: TimelineScope) => void): MenuItem[] {
  return choices(PANEL_FILTER.timeline, value, [
    { value: 'this', label: PANEL_FILTER.thisTimeline, testId: `${prefix}-scope-this` },
    { value: 'all', label: PANEL_FILTER.allTimelines, testId: `${prefix}-scope-all` },
  ], set);
}

function authorChoices(prefix: string, value: AuthorFilter, set: (v: AuthorFilter) => void): MenuItem[] {
  return choices(PANEL_FILTER.from, value, [
    { value: 'all', label: PANEL_FILTER.everyone, testId: `${prefix}-all` },
    { value: 'user', label: PANEL_FILTER.you, testId: `${prefix}-user` },
    { value: 'agent', label: PANEL_FILTER.agents, testId: `${prefix}-agent` },
  ], set);
}

/** The clip a note is on, or for a range across clips "start clip → end clip". */
export function noteClips(doc: Doc, x: Pick<ScopedNote, 'comment' | 'clip' | 'endClip'>): string {
  const c = x.comment;
  if (c.endClipId === undefined && c.clipId !== '') return clipName(doc, x.clip);
  const name = (id: string | undefined, clip: Clip | undefined) => (id === '' || id === undefined ? NOTE_RANGE.timeline : clipName(doc, clip));
  return c.endClipId === undefined ? NOTE_RANGE.timeline : NOTE_RANGE.clips(name(c.clipId, x.clip), name(c.endClipId, x.endClip));
}

/** The quiet line on a range whose end clip was deleted or whose clips were reordered. */
function SpanNote({ c }: { c: Comment }) {
  if (!c.loose && !c.reordered) return null;
  return (
    <div className="cc-span-note fg3" data-testid="note-span-note">
      {c.reordered ? NOTE_RANGE.reordered : NOTE_RANGE.loose}
    </div>
  );
}

export function clipName(doc: Doc, clip: Clip | undefined): string {
  if (!clip) return 'clip';
  if (!clip.mediaId) {
    const kind = doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? 'Text' : 'Caption';
    return `${kind} "${short(clip.text ?? '', 20)}"`;
  }
  return doc.media.find((m) => m.id === clip.mediaId)?.name ?? 'clip';
}

/**
 * Comments or History, in one panel next to the chat. Its header
 * carries both as tabs, so you can switch without going back to the rail.
 */
export function SidePanel(p: Props) {
  const ref = useRef<HTMLElement>(null);
  // Over the preview (narrow windows): a click outside or Escape closes it.
  useDismissIf(p.overlay, ref, p.onClose);
  const filters = p.filters ?? DEFAULT_FILTERS;
  // Counts follow the scope shown (the rail's badge counts every timeline).
  const openHere = openPersonComments(p.doc, effectiveScope(p.doc, filters.comments.scope));
  const taskRows = tasksInScope(p.doc, p.tasks ?? [], { ...filters.tasks, state: 'all' });
  const activeHere = activeTasks(taskRows.map((r) => r.task));
  return (
    <section ref={ref} className={`pane side${p.overlay ? ' overlay' : ''}`} aria-label={p.tab === 'comments' ? 'Comments' : p.tab === 'tasks' ? TASKS.title : 'History'} data-testid="side-panel" data-mode={p.overlay ? 'overlay' : 'dock'}>
      <div className="pane-head">
        <div className="tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={p.tab === 'comments'}
            className={`tab${p.tab === 'comments' ? ' on' : ''}`}
            onClick={() => p.onTab('comments')}
            data-testid="tab-comments"
          >
            Comments <span className="n" data-testid="tab-comments-count">{openHere}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={p.tab === 'history'}
            className={`tab${p.tab === 'history' ? ' on' : ''}`}
            onClick={() => p.onTab('history')}
            data-testid="tab-history"
          >
            History
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={p.tab === 'tasks'}
            className={`tab${p.tab === 'tasks' ? ' on' : ''}`}
            onClick={() => p.onTab('tasks')}
            data-testid="tab-tasks"
          >
            {TASKS.title} {activeHere > 0 && <span className="n">{activeHere}</span>}
          </button>
        </div>
        <span className="grow" />
        {p.tab === 'comments' && <Button icon={Bookmark} size="sm" label={MARKERS.add} shortcut="M" onClick={() => p.onNewMarker?.()} testId="panel-new-marker" />}
        {p.tab === 'comments' && <Button icon={Plus} size="sm" label="Comment at the playhead" shortcut="C" onClick={p.onNewComment} testId="panel-new-comment" />}
        <Button icon={X} size="sm" label={p.tab === 'comments' ? 'Close comments' : p.tab === 'tasks' ? TASKS.close : 'Close history'} shortcut={p.tab === 'comments' ? 'Mod+Shift+C' : p.tab === 'tasks' ? undefined : 'Mod+Y'} onClick={p.onClose} testId="panel-close" />
      </div>
      {p.tab === 'comments' ? (
        <Comments {...p} />
      ) : p.tab === 'tasks' ? (
        <Tasks {...p} />
      ) : (
        <History {...p} />
      )}
    </section>
  );
}

/** useDismiss only while `on` (the panel docked in the row stays open on outside clicks). */
function useDismissIf(on: boolean, ref: React.RefObject<HTMLElement>, onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (!on) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      // The rail toggles the panel itself; menus and popovers opened from the panel live in portals.
      if (!ref.current?.contains(t) && !t?.closest?.('.rail, .menu, .popover')) latest.current();
    };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [on, ref]);
}

function Comments(p: Props) {
  const filters = p.filters ?? DEFAULT_FILTERS;
  const f = filters.comments;
  const setF = (next: Partial<typeof f>) => p.onFilters?.({ ...filters, comments: { ...f, ...next } });
  const several = hasSeveralTimelines(p.doc);
  const scope = effectiveScope(p.doc, f.scope);
  const tagged = scope === 'all';
  const fps = p.doc.settings.fps;
  const notes = useMemo(() => notesInScope(p.doc, scope).filter((x) => byAuthor(f.from, x.comment.author)), [p.doc, scope, f.from]);
  // Comments (to-dos) and markers (tags) are one kind of note, listed apart.
  // Your comments first (what the badge counts), then Claude's and other agents' in their own group.
  const sorted = [...notes.filter((x) => x.comment.kind !== 'marker' && x.comment.author.kind === 'user'), ...notes.filter((x) => x.comment.kind !== 'marker' && x.comment.author.kind !== 'user')];
  const firstAgent = sorted.findIndex((x) => x.comment.author.kind !== 'user');
  const markers = notes.filter((x) => x.comment.kind === 'marker');
  const resolved = archivedInScope(p.doc, scope).filter((x) => x.archived.reason === 'resolved' && byAuthor(f.from, x.archived.comment.author));
  // The rail counts your open comments on every timeline: say where the others are.
  const elsewhere = several && scope === 'this' ? openPersonComments(p.doc, 'all') - openPersonComments(p.doc, 'this') : 0;
  const changed = changedCount('comments', f, several);
  const menu = useMenu();
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // The note being edited in place (only notes you wrote, on the timeline shown).
  const [editing, setEditing] = useState<string | null>(null);
  const menuNote = p.doc.comments.find((c) => c.id === menuFor);
  const canEdit = (c: Comment) => Boolean(p.onEditNote) && c.author.kind === 'user';
  const saveEdit = (c: Comment, next: { text: string; color?: MarkerColor }) => {
    const change: { text?: string; color?: MarkerColor } = {};
    if (next.text !== c.text) change.text = next.text;
    if (next.color !== undefined && next.color !== (c.color ?? 'yellow')) change.color = next.color;
    if (change.text !== undefined || change.color !== undefined) p.onEditNote?.(c.id, change);
    setEditing(null);
  };
  /** The note's text, or the editor while it is being edited; a double-click on your own note edits it. */
  const noteBody = (x: ScopedNote, testId: string) => {
    const c = x.comment;
    if (editing === c.id && x.place.shown) {
      return <NoteEditor note={c} onSave={(next) => saveEdit(c, next)} onCancel={() => setEditing(null)} />;
    }
    const editable = x.place.shown && canEdit(c);
    return (
      <div
        className="cc-text"
        data-testid={testId}
        onDoubleClick={
          editable
            ? (e) => {
                e.stopPropagation();
                setEditing(c.id);
              }
            : undefined
        }
      >
        {c.text}
        {c.editedAt && <EditedLabel at={c.editedAt} />}
      </div>
    );
  };
  /** The pencil that shows on hover over your own note. */
  const pencil = (x: ScopedNote) =>
    x.place.shown && canEdit(x.comment) && editing !== x.comment.id ? (
      <Button
        icon={Pencil}
        size="sm"
        className="cc-edit"
        label={NOTE_EDIT.pencil(x.comment.kind === 'marker')}
        testId="note-edit"
        onClick={(e) => {
          e.stopPropagation();
          setEditing(x.comment.id);
        }}
      />
    ) : null;
  const filterItems: MenuItem[] = [
    ...choices(PANEL_FILTER.show, f.show, [
      { value: 'open', label: PANEL_FILTER.open, testId: 'comments-filter-open' },
      { value: 'markers', label: PANEL_FILTER.markers, testId: 'comments-filter-markers' },
      { value: 'resolved', label: PANEL_FILTER.resolved, testId: 'comments-filter-resolved' },
    ], (show) => setF({ show })),
    ...authorChoices('comments-from', f.from, (from) => setF({ from })),
    ...(several ? scopeChoices('comments', f.scope, (s) => setF({ scope: s })) : []),
  ];
  const filtered = f.from !== 'all';
  const noneMatch = (
    <div className="empty">
      <div className="empty-title">{PANEL_FILTER.noneHere}</div>
      <div className="empty-line">{PANEL_FILTER.noneHereLine}</div>
      <Button size="sm" icon={RotateCcw} testId="filter-reset-empty" onClick={() => p.onFilters?.({ ...filters, comments: DEFAULT_FILTERS.comments })}>
        {PANEL_FILTER.reset}
      </Button>
    </div>
  );
  /** A note on another timeline: a click shows that timeline first; its actions are there. */
  const go = (x: ScopedNote) => p.onSelectComment(x.comment.id, x.comment.clipId, x.at, x.place.shown ? undefined : x.place.id);

  return (
    <div className="pane-scroll">
      <div className="subbar">
        <FilterButton panel="Comments" summary={filterSummary('comments', f, several)} changed={changed} items={filterItems} onReset={() => p.onFilters?.({ ...filters, comments: DEFAULT_FILTERS.comments })} />
        <span className="grow" />
        <span className="fg3 subbar-note">{f.show === 'resolved' ? 'Newest first' : 'In timeline order'}</span>
      </div>
      {elsewhere > 0 && (
        <div className="scope-note fg3" data-testid="comments-elsewhere">
          <span>{PANEL_FILTER.elsewhere(elsewhere)}</span>
          <button type="button" className="link-btn" data-testid="comments-show-all" onClick={() => setF({ scope: 'all' })}>
            {PANEL_FILTER.showAll}
          </button>
        </div>
      )}
      {f.show === 'resolved' ? (
        resolved.length === 0 ? (
          filtered ? noneMatch : (
            <div className="empty">
              <div className="empty-title">No resolved comments</div>
              <div className="empty-line">Resolved comments stay here with their reply.</div>
            </div>
          )
        ) : (
          <div className="list">
            {resolved.map((x) => (
              <ArchivedRow key={`${x.place.id}-${x.archived.comment.id}-${x.archived.commandId}`} a={x.archived} place={x.place} tagged={tagged} doc={p.doc} onSelect={p.onSelectArchived} />
            ))}
          </div>
        )
      ) : f.show === 'markers' ? (
        markers.length === 0 ? (
          filtered ? noneMatch : (
            <div className="empty">
              <div className="empty-title">{MARKERS.none}</div>
              <div className="empty-line">
                Press <Kbd combo="M" /> {MARKERS.noneLine}
              </div>
            </div>
          )
        ) : (
          <div className="list">
            {markers.map((x) => {
              const { comment: c, at } = x;
              return (
                <div
                  key={`${x.place.id}:${c.id}`}
                  className={`comment-card marker${p.selectedCommentId === c.id && x.place.shown ? ' sel' : ''}${x.place.shown ? '' : ' elsewhere'}`}
                  data-testid="marker-card"
                  data-timeline={x.place.id}
                  data-marker-color={c.color ?? 'yellow'}
                  title={x.place.shown ? undefined : PANEL_FILTER.goTo(placeLabel(x.place))}
                  onClick={() => go(x)}
                >
                  <div className="cc-top">
                    <span className="marker-swatch" aria-hidden />
                    <Who author={c.author} />
                    <span className="mono fg3" data-testid="marker-card-time">
                      {formatTimecode(at, fps)}
                      {x.end !== undefined && ` → ${formatTimecode(x.end, fps)}`}
                    </span>
                    {tagged && <PlaceTag place={x.place} />}
                    <span className="grow" />
                    {pencil(x)}
                  </div>
                  {noteBody(x, 'marker-name')}
                  <div className="cc-clip fg3 ellipsis">{noteClips(p.doc, x)}</div>
                  <SpanNote c={c} />
                  {x.place.shown && (
                    <div className="cc-actions">
                      <Button
                        icon={MessageSquare}
                        size="sm"
                        testId="marker-make-comment"
                        onClick={(e) => {
                          e.stopPropagation();
                          p.onSetNoteKind?.(c.id, 'comment');
                        }}
                      >
                        {MARKERS.makeComment}
                      </Button>
                      <span className="grow" />
                      <Button
                        icon={Ellipsis}
                        size="sm"
                        label="More"
                        testId="marker-more"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenuFor(c.id);
                          menu.open(e.currentTarget);
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : sorted.length === 0 ? (
        filtered ? noneMatch : (
          <div className="empty">
            <div className="empty-title">No comments yet</div>
            <div className="empty-line">
              Press <Kbd combo="C" /> to comment at the playhead.
            </div>
          </div>
        )
      ) : (
        <div className="list">
          {sorted.map((x, i) => {
            const { comment: c, at } = x;
            return (
              <Fragment key={`${x.place.id}:${c.id}`}>
                {i === firstAgent && (
                  <div className="comment-group-label" data-testid="comment-group-agents">
                    {MARKERS.fromAgents(sorted.length - firstAgent)}
                  </div>
                )}
                <div
                  className={`comment-card${p.selectedCommentId === c.id && x.place.shown ? ' sel' : ''}${x.place.shown ? '' : ' elsewhere'}`}
                  data-testid="comment-card"
                  data-timeline={x.place.id}
                  title={x.place.shown ? undefined : PANEL_FILTER.goTo(placeLabel(x.place))}
                  onClick={() => go(x)}
                >
                  <div className="cc-top">
                    <Avatar author={c.author} kind="note" />
                    <Who author={c.author} />
                    {x.end === undefined && (
                      <span className="mono fg3" data-testid="comment-card-time">
                        {formatTimecode(at, fps)}
                      </span>
                    )}
                    {x.end !== undefined && (
                      <span className="mono fg3 cc-range" data-testid="comment-card-time">
                        {formatTimecode(at, fps)} → {formatTimecode(x.end, fps)}
                      </span>
                    )}
                    {tagged && <PlaceTag place={x.place} />}
                    <span className="grow" />
                    {pencil(x)}
                  </div>
                  {noteBody(x, 'comment-text')}
                  <div className="cc-clip fg3 ellipsis">{noteClips(p.doc, x)}</div>
                  <SpanNote c={c} />
                  {x.place.shown && (
                    <div className="cc-actions">
                      <Button
                        icon={Check}
                        size="sm"
                        testId="comment-resolve"
                        onClick={(e) => {
                          e.stopPropagation();
                          p.onResolveComment(c.id);
                        }}
                      >
                        Resolve
                      </Button>
                      <Button
                        icon={Sparkle}
                        size="sm"
                        testId="comment-ask-claude"
                        label="Add this comment to your next chat message"
                        onClick={(e) => {
                          e.stopPropagation();
                          p.onAskClaude(c.id);
                        }}
                      >
                        Ask Claude
                      </Button>
                      <span className="grow" />
                      <Button
                        icon={Ellipsis}
                        size="sm"
                        label="More"
                        testId="comment-more"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenuFor(c.id);
                          menu.open(e.currentTarget);
                        }}
                      />
                    </div>
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>
      )}
      {/* (The empty state already says this.) */}
      {f.show === 'open' && sorted.length > 0 && (
        <div className="panel-hint fg3">
          Press <Kbd combo="C" /> to comment at the playhead.
        </div>
      )}
      {menu.anchor && menuNote && (
        <Menu
          label={menuNote.kind === 'marker' ? 'Marker' : 'Comment'}
          anchor={menu.anchor}
          onClose={menu.close}
          items={
            menuNote.kind === 'marker'
              ? [
                  ...(canEdit(menuNote) ? [{ label: NOTE_EDIT.edit, icon: Pencil, testId: 'marker-rename', onSelect: () => setEditing(menuNote.id) }] : []),
                  ...MARKER_COLORS.map((color, i) => ({
                    label: MARKERS.colors[color],
                    icon: (menuNote.color ?? 'yellow') === color ? Check : Bookmark,
                    testId: `marker-color-${color}`,
                    ...(i === 0 ? { section: MARKERS.color } : {}),
                    onSelect: () => p.onMarkerColor?.(menuNote.id, color),
                  })),
                  { label: MARKERS.delete, icon: Trash2, danger: true, section: '', testId: 'marker-delete', onSelect: () => p.onDeleteComment(menuNote.id) },
                ]
              : [
                  ...(canEdit(menuNote) ? [{ label: NOTE_EDIT.edit, icon: Pencil, testId: 'comment-edit', onSelect: () => setEditing(menuNote.id) }] : []),
                  { label: MARKERS.makeMarker, icon: Bookmark, testId: 'comment-make-marker', onSelect: () => p.onSetNoteKind?.(menuNote.id, 'marker') },
                  { label: 'Delete', icon: Trash2, danger: true, testId: 'comment-delete', onSelect: () => p.onDeleteComment(menuNote.id) },
                ]
          }
        />
      )}
    </div>
  );
}

/** The quiet "edited" label on a note, with when (the full time on hover). */
function EditedLabel({ at }: { at: string }) {
  return (
    <span className="cc-edited fg3" data-testid="note-edited" title={NOTE_EDIT.editedTitle(at)}>
      {NOTE_EDIT.edited(ago(at))}
    </span>
  );
}

/**
 * Edit a note in place, in the composer's style: the text field (it grows) with Save beside
 * it, and a marker's colors above. Enter saves, Shift+Enter adds a line, Escape cancels.
 */
function NoteEditor({ note, onSave, onCancel }: { note: Comment; onSave(next: { text: string; color?: MarkerColor }): void; onCancel(): void }) {
  const marker = note.kind === 'marker';
  const [text, setText] = useState(note.text);
  const [color, setColor] = useState<MarkerColor>(note.color ?? 'yellow');
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // The field grows with what you write (up to four lines, then it scrolls), as the composer's does.
  useAutoGrow(input, text);
  const save = () => {
    if (text.trim()) onSave({ text: text.trim(), ...(marker ? { color } : {}) });
  };
  return (
    <div
      className="note-editor"
      data-testid="note-editor"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // Keys here are typing, never the app's shortcuts.
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      {marker && (
        <div className="note-editor-colors" role="radiogroup" aria-label={MARKERS.color}>
          {MARKER_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={color === c}
              aria-label={MARKERS.colors[c]}
              title={MARKERS.colors[c]}
              className={`note-color${color === c ? ' on' : ''}`}
              data-marker-color={c}
              data-testid={`note-editor-color-${c}`}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
      )}
      <div className="cc-row">
        <textarea
          ref={input}
          className="input text-input"
          rows={1}
          maxLength={LIMITS.textLength}
          aria-label={NOTE_EDIT.field(marker)}
          data-testid="note-editor-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              save();
            }
          }}
        />
        <Button size="sm" variant="primary" onClick={save} disabled={!text.trim()} testId="note-editor-save" label={NOTE_EDIT.saveLabel} shortcut="Enter">
          {NOTE_EDIT.save}
        </Button>
      </div>
      <div className="note-editor-foot">
        <button type="button" className="link-btn" data-testid="note-editor-cancel" onClick={onCancel}>
          {NOTE_EDIT.cancel}
        </button>
        <span className="fg3">Esc</span>
      </div>
    </div>
  );
}

const REASON_LABEL: Record<string, string> = {
  'clip-deleted': 'Clip deleted',
  'cut-away': 'Cut away',
  'clip-replaced': 'Clip replaced',
  'track-deleted': 'Track deleted',
  'comment-deleted': 'Deleted',
  resolved: 'Resolved',
};

function ArchivedRow({ a, place, tagged, doc, onSelect }: { a: ArchivedComment; place: ScopePlace; tagged: boolean; doc: Doc; onSelect(a: ArchivedComment, timeline?: string): void }) {
  const resolved = a.reason === 'resolved';
  const clip = place.shown ? doc.clips.find((c) => c.id === a.comment.clipId) : undefined;
  const where = !place.shown
    ? PANEL_FILTER.goTo(placeLabel(place))
    : clip
      ? `Go to ${clipName(doc, clip)}`
      : a.timelineAt !== undefined
        ? `Go to ${formatTimecode(a.timelineAt, doc.settings.fps)}, where it was`
        : undefined;
  return (
    <button
      type="button"
      className={`h-row archived${resolved ? ' resolved' : ''}`}
      data-testid="archived-comment"
      data-reason={a.reason}
      data-timeline={place.id}
      title={where}
      onClick={() => onSelect(a, place.shown ? undefined : place.id)}
    >
      <Avatar author={a.comment.author} kind="note" />
      <div className="h-main">
        <span className="h-text quote">“{a.comment.text}”</span>
        <span className="h-meta">
          <span className={`reason${resolved ? ' resolved' : ''}`} data-testid="archived-reason">
            {resolved && <Check size={11} strokeWidth={2.5} aria-hidden />}
            {REASON_LABEL[a.reason] ?? a.reason}
          </span>
          {tagged && <PlaceTag place={place} />}
          <span>{a.note}</span>
        </span>
      </div>
      <span className="when mono" title={new Date(a.archivedAt).toLocaleString()}>
        {ago(a.archivedAt)}
      </span>
    </button>
  );
}

function History(p: Props) {
  const filters = p.filters ?? DEFAULT_FILTERS;
  const f = filters.history;
  const setF = (next: Partial<typeof f>) => p.onFilters?.({ ...filters, history: { ...f, ...next } });
  const several = hasSeveralTimelines(p.doc);
  const scope = effectiveScope(p.doc, f.scope);
  const tagged = scope === 'all';
  // p.version is in the deps because history entries change in place.
  const entries = useMemo(
    () => historyInScope(p.history, p.doc, scope).filter((x) => byAuthor(f.from, x.entry.author)).reverse(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.history, p.version, p.doc, scope, f.from],
  );
  const archived = archivedInScope(p.doc, scope).filter((x) => f.from === 'all' || x.archived.by.kind === f.from || x.archived.comment.author.kind === f.from);
  const clipIds = useMemo(() => new Set(p.doc.clips.map((c) => c.id)), [p.doc.clips]);
  const filterItems: MenuItem[] = [...authorChoices('history-filter', f.from, (from) => setF({ from })), ...(several ? scopeChoices('history', f.scope, (s) => setF({ scope: s })) : [])];

  return (
    <div className="pane-scroll">
      <div className="subbar">
        <FilterButton panel="History" summary={filterSummary('history', f, several)} changed={changedCount('history', f, several)} items={filterItems} onReset={() => p.onFilters?.({ ...filters, history: DEFAULT_FILTERS.history })} />
        <span className="grow" />
        <span className="mono fg3">v{p.version}</span>
      </div>
      {/* Undo stays per timeline: All timelines is for reading and going there. */}
      {tagged && (
        <div className="scope-note fg3" data-testid="history-undo-note">
          {PANEL_FILTER.undoNote}
        </div>
      )}

      {archived.length > 0 && (
        <>
          <div className="group-label">Comments moved to history</div>
          <div className="list">
            {archived.map((x) => (
              <ArchivedRow key={`${x.place.id}-${x.archived.comment.id}-${x.archived.commandId}`} a={x.archived} place={x.place} tagged={tagged} doc={p.doc} onSelect={p.onSelectArchived} />
            ))}
          </div>
        </>
      )}

      <div className="group-label">Changes</div>
      {entries.length === 0 ? (
        <div className="empty">
          <div className="empty-title">No changes yet</div>
          <div className="empty-line">Changes you and your agents make show up here.</div>
        </div>
      ) : (
        <div className="list">
          {entries.map(({ entry: h, place }) => {
            const elsewhere = Boolean(place && !place.shown);
            // A line goes somewhere: to its timeline (another one), or to the clip it changed (still there).
            const go = elsewhere || Boolean(h.clip && place?.shown && clipIds.has(h.clip));
            const body = (
              <>
                <Avatar author={h.author} />
                <div className="h-main">
                  <span className="h-text">{h.summary}</span>
                  <span className="h-meta">
                    <Who author={h.author} />
                    <span className="mono">v{h.version}</span>
                    {/* A change on another timeline says which one (every line in All timelines). */}
                    {(tagged || (h.timeline && !place?.shown)) && <PlaceTag place={place} />}
                    {h.undone && <span className="reason">Undone</span>}
                  </span>
                </div>
                <span className="when mono" title={new Date(h.timestamp).toLocaleString()}>
                  {ago(h.timestamp)}
                </span>
              </>
            );
            return go ? (
              <button
                key={h.id}
                type="button"
                className={`h-row go${h.undone ? ' undone' : ''}`}
                data-testid="history-entry"
                data-author={h.author.kind}
                data-timeline={place?.id ?? ''}
                title={elsewhere ? PANEL_FILTER.goTo(placeLabel(place)) : undefined}
                onClick={() => p.onSelectEntry?.(h, elsewhere ? place!.id : null)}
              >
                {body}
              </button>
            ) : (
              <div key={h.id} className={`h-row${h.undone ? ' undone' : ''}`} data-testid="history-entry" data-author={h.author.kind} data-timeline={place?.id ?? ''}>
                {body}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Tasks(p: Props) {
  const filters = p.filters ?? DEFAULT_FILTERS;
  const f = filters.tasks;
  const setF = (next: Partial<typeof f>) => p.onFilters?.({ ...filters, tasks: { ...f, ...next } });
  const several = hasSeveralTimelines(p.doc);
  const scope = effectiveScope(p.doc, f.scope);
  const rows = tasksInScope(p.doc, p.tasks ?? [], f);
  const hidden = scope === 'this' ? tasksInScope(p.doc, p.tasks ?? [], { ...f, scope: 'all' }).length - rows.length : 0;
  const filterItems: MenuItem[] = [
    ...choices(PANEL_FILTER.show, f.state, [
      { value: 'all', label: PANEL_FILTER.allTasks, testId: 'tasks-filter-all' },
      { value: 'running', label: PANEL_FILTER.running, testId: 'tasks-filter-running' },
      { value: 'finished', label: PANEL_FILTER.finished, testId: 'tasks-filter-finished' },
    ], (state) => setF({ state })),
    ...(several ? scopeChoices('tasks', f.scope, (s) => setF({ scope: s })) : []),
  ];
  const tags = new Map(rows.filter((r) => r.place).map((r) => [r.task.id, placeLabel(r.place)]));
  return (
    <TasksPanel
      tasks={rows.map((r) => r.task)}
      tags={tags}
      filtered={f.state !== 'all' || hidden > 0}
      head={
        <>
          <div className="subbar">
            <FilterButton panel={TASKS.title} summary={filterSummary('tasks', f, several)} changed={changedCount('tasks', f, several)} items={filterItems} onReset={() => p.onFilters?.({ ...filters, tasks: DEFAULT_FILTERS.tasks })} />
          </div>
          {hidden > 0 && (
            <div className="scope-note fg3" data-testid="tasks-elsewhere">
              <span>{PANEL_FILTER.tasksElsewhere(hidden)}</span>
              <button type="button" className="link-btn" onClick={() => setF({ scope: 'all' })}>
                {PANEL_FILTER.showAll}
              </button>
            </div>
          )}
        </>
      }
      onCancel={(id) => p.onTaskCancel?.(id)}
      onRetry={(id) => p.onTaskRetry?.(id)}
      onDismiss={(id) => p.onTaskDismiss?.(id)}
      onOpenMachines={p.onOpenMachines}
    />
  );
}
