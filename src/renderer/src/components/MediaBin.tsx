import { useEffect, useMemo, useRef, useState } from 'react';
import { AudioLines, CircleMinus, Film, Eye, Image as ImageIcon, ListChecks, Plus, ShieldAlert, SquareDashed, TriangleAlert } from 'lucide-react';
import { unusedMedia, type Doc, type MediaItem } from '../../../core';
import { Button, Kbd, Menu, useMenu, type MenuItem } from './ui';
import { HDR_PREVIEW, MEDIA } from '../strings';
import { NO_SELECTION, arrowSelection, clickSelection, menuSelection, pruneSelection, selectAll, type ListSelection } from '../listSelection';
import { sdrPreviewLine, type SdrPreviewState, type SdrPreviewSummary } from '../../../shared/sdrPreview';

export const MEDIA_DRAG_TYPE = 'application/x-cutroom-media';

/** Why a media file can't be shown: missing on disk, or outside the project and not trusted. */
export type MediaProblem = 'missing' | 'untrusted';

/** The media being dragged from the bin, so the timeline can light up only the tracks that take it. */
export interface MediaDragInfo {
  id: string;
  kind: MediaItem['kind'];
  /** Every file dragged with it, in the list's order (several selected rows drag together). */
  ids?: string[];
}

/** Cmd on a Mac, Ctrl elsewhere (on a Mac, Ctrl+click is a right-click). */
const isMac = typeof window !== 'undefined' && window.cutroom?.platform === 'darwin';
const modKey = (e: { metaKey: boolean; ctrlKey: boolean }): boolean => (isMac ? e.metaKey : e.ctrlKey);

interface Props {
  doc: Doc;
  mediaProblems: ReadonlyMap<string, MediaProblem>;
  onImport(): void;
  /** Add files to the timeline, in this order, one after the other. */
  onAddToTimeline(mediaIds: string[]): void;
  /** Play one file, or look at a picture, without adding it to the timeline. */
  onPreview(media: MediaItem): void;
  /** Take files out of the project (never off the disk). */
  onRemove(mediaIds: string[]): void;
  /** A media row started (info) or stopped (null) being dragged. */
  onMediaDrag(info: MediaDragInfo | null): void;
  /** Media row to scroll to and flash ("Show in media bin"); the number changes on every request. */
  reveal: { mediaId: string; n: number } | null;
  /** HDR files whose SDR preview copy is waiting, being made, made or failed, by media path. */
  sdrStates?: ReadonlyMap<string, SdrPreviewState>;
  sdrSummary?: SdrPreviewSummary;
  onRetrySdr?(): void;
}

/** A small ring: how far a file's preview copy is; a dashed ring while it waits. */
function SdrRing({ state }: { state: SdrPreviewState }) {
  const pct = Math.floor(state.done * 100);
  const preparing = state.status === 'preparing';
  const R = 6;
  const C = 2 * Math.PI * R;
  const tip = preparing ? HDR_PREVIEW.preparingTip(pct) : HDR_PREVIEW.waitingTip;
  return (
    <span className="sdr-ring" data-testid="sdr-ring" data-state={state.status} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={preparing ? pct : undefined} aria-label={tip} title={tip}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
        <circle className="track" cx="8" cy="8" r={R} fill="none" strokeWidth="2" strokeDasharray={preparing ? undefined : '2 2.7'} />
        {preparing && <circle className="arc" cx="8" cy="8" r={R} fill="none" strokeWidth="2" strokeLinecap="round" strokeDasharray={`${(C * Math.max(2, pct)) / 100} ${C}`} transform="rotate(-90 8 8)" />}
      </svg>
    </span>
  );
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

export function ProblemLabel({ problem }: { problem: MediaProblem }) {
  return problem === 'missing' ? (
    <span className="problem" title="This file was not found">
      <TriangleAlert size={12} strokeWidth={2} aria-hidden />
      Missing
    </span>
  ) : (
    <span className="problem" title="This file is outside the project folder and you chose not to trust it">
      <ShieldAlert size={12} strokeWidth={2} aria-hidden />
      Not trusted
    </span>
  );
}

function MediaRow({
  m,
  used,
  selected,
  tabStop,
  problem,
  sdr,
  credit,
  onAdd,
  onPick,
  onMenu,
  onFocusRow,
  onDragRow,
  onMediaDrag,
  reveal,
}: {
  m: MediaItem;
  used: boolean;
  selected: boolean;
  /** The one row Tab stops on (arrows move between rows). */
  tabStop: boolean;
  problem?: MediaProblem;
  sdr?: SdrPreviewState;
  credit?: { source: string; license?: string; credit?: string };
  onAdd(): void;
  onPick(keys: { toggle: boolean; range: boolean }): void;
  onMenu(x: number, y: number): void;
  onFocusRow(): void;
  /** A drag starts on this row: the files that go with it. */
  onDragRow(): string[];
  onMediaDrag: Props['onMediaDrag'];
  reveal: Props['reveal'];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!reveal || reveal.mediaId !== m.id) return;
    ref.current?.scrollIntoView({ block: 'nearest' });
    setFlash(true);
    const t = window.setTimeout(() => setFlash(false), 1600);
    return () => window.clearTimeout(t);
  }, [reveal, m.id]);
  const meta = [m.kind === 'image' ? 'Image' : formatDuration(m.probe.durationSec), m.probe.width ? `${m.probe.width}×${m.probe.height}` : null, m.probe.fps ? `${m.probe.fps} fps` : null]
    .filter(Boolean)
    .join(' · ');
  return (
    <div
      ref={ref}
      className={`media-row${flash ? ' flash' : ''}${selected ? ' selected' : ''}`}
      role="option"
      aria-selected={selected}
      tabIndex={tabStop ? 0 : -1}
      data-testid="media-item"
      data-media-id={m.id}
      data-selected={selected ? 'true' : undefined}
      data-flash={flash ? 'true' : undefined}
      data-problem={problem}
      draggable
      onDragStart={(e) => {
        const ids = onDragRow();
        e.dataTransfer.setData(MEDIA_DRAG_TYPE, m.id);
        e.dataTransfer.effectAllowed = 'copy';
        onMediaDrag({ id: m.id, kind: m.kind, ...(ids.length > 1 ? { ids } : {}) });
      }}
      onDragEnd={() => onMediaDrag(null)}
      onFocus={onFocusRow}
      onClick={(e) => {
        // The row's own button (Add to timeline) keeps its click.
        if ((e.target as Element).closest('button')) return;
        onPick({ toggle: modKey(e), range: e.shiftKey });
      }}
      onDoubleClick={(e) => {
        if ((e.target as Element).closest('button')) return;
        onAdd();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.clientX, e.clientY);
      }}
      title={m.path}
    >
      <div className={`thumb ${m.kind === 'audio' ? 'aud' : 'vid'}`} aria-hidden>
        {m.kind === 'image' ? <ImageIcon size={12} strokeWidth={2} /> : m.kind === 'video' ? <Film size={12} strokeWidth={2} /> : <AudioLines size={12} strokeWidth={2} />}
      </div>
      <div className="meta">
        <span className="name">{m.name}</span>
        <span className="sub mono">
          {problem ? <ProblemLabel problem={problem} /> : meta}
          {!problem && m.probe.hasAudio && m.kind === 'video' ? ' · audio' : ''}
          {!problem && sdr?.status === 'waiting' ? ` · ${HDR_PREVIEW.waiting}` : ''}
        </span>
        {credit && (
          <span className="credit" data-testid="media-credit" title={credit.source}>
            {[credit.credit ? `By ${credit.credit}` : null, credit.license].filter(Boolean).join(' · ') || credit.source}
          </span>
        )}
      </div>
      {!problem && sdr && (sdr.status === 'waiting' || sdr.status === 'preparing') && <SdrRing state={sdr} />}
      {used && <span className="used" title="On the timeline" />}
      <Button icon={Plus} size="sm" label="Add to timeline" className="row-action" onClick={onAdd} testId="add-to-timeline" />
    </div>
  );
}

export function MediaBin({ doc, mediaProblems, onImport, onAddToTimeline, onPreview, onRemove, onMediaDrag, reveal, sdrStates, sdrSummary, onRetrySdr }: Props) {
  const used = new Set(doc.clips.map((c) => c.mediaId));
  // Where downloaded files came from (the chat's download_to_media keeps it in media/credits.json).
  const [credits, setCredits] = useState<Record<string, { source: string; license?: string; credit?: string }>>({});
  const mediaKey = doc.media.map((m) => m.path).join('\n');
  useEffect(() => {
    let live = true;
    void window.cutroom?.mediaCredits?.().then((c) => live && setCredits(c ?? {})).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [mediaKey]);
  // An animation still rendering has no file to show yet (its clip shows the progress).
  // A template's own files (its slots, cards and sounds) are not listed: Media shows what you add. One
  // that is missing is: that is where it is found again.
  const listed = doc.media.filter((m) => !m.animation?.placeholder && (!m.fromTemplate || mediaProblems.has(m.path)));
  const orderKey = listed.map((m) => m.id).join('\n');
  const order = useMemo(() => (orderKey ? orderKey.split('\n') : []), [orderKey]);
  const sdrLine = sdrSummary ? sdrPreviewLine(sdrSummary) : '';
  const sdrDone = sdrSummary ? sdrSummary.total - sdrSummary.ready - sdrSummary.failed <= 0 : true;

  // The selection: a click selects one file, Cmd or Ctrl+click adds or removes one, Shift+click
  // selects a run. It is the panel's own (not the project's): no undo step, not saved.
  const [sel, setSel] = useState<ListSelection>(NO_SELECTION);
  // A file that left the list (removed, or another project) leaves the selection.
  const live = pruneSelection(order, sel);
  useEffect(() => {
    if (live !== sel) setSel(live);
  }, [live, sel]);
  const selected = new Set(live.ids);
  /** The row that has (or last had) the keyboard focus: the one Tab stops on. */
  const [focusId, setFocusId] = useState<string | null>(null);
  const tabStop = focusId && order.includes(focusId) ? focusId : (live.ids[0] ?? order[0] ?? null);
  const list = useRef<HTMLDivElement>(null);
  const rowEl = (id: string) => list.current?.querySelector<HTMLElement>(`[data-media-id="${CSS.escape(id)}"]`) ?? null;
  // Files no timeline uses (the dot on a row is about the timeline shown; this is about all of them).
  const unused = useMemo(() => unusedMedia(doc).filter((id) => order.includes(id)), [doc, order]);

  const menu = useMenu();
  /** The files the open menu acts on (none: the menu of the empty part of the list). */
  const [menuIds, setMenuIds] = useState<string[] | null>(null);
  const openMenu = (ids: string[], at: { x: number; y: number } | Element) => {
    setMenuIds(ids);
    if (at instanceof Element) menu.open(at);
    else menu.openAt(at.x, at.y);
  };
  const remove = (ids: string[]) => {
    if (!ids.length) return;
    // The rows go: the list keeps the focus, so the next key still belongs to Media.
    list.current?.focus({ preventScroll: true });
    onRemove(ids);
  };
  /** Preview is for one file. */
  const only = menuIds?.length === 1 ? listed.find((m) => m.id === menuIds[0]) : undefined;
  const items: MenuItem[] = menuIds
    ? [
        ...(menuIds.length ? [{ label: MEDIA.add, icon: Plus, testId: 'media-menu-add', onSelect: () => onAddToTimeline(menuIds) }] : []),
        ...(only ? [{ label: MEDIA.preview, icon: Eye, testId: 'media-menu-preview', disabled: mediaProblems.has(only.path), ...(mediaProblems.has(only.path) ? { title: MEDIA.previewMissing } : {}), onSelect: () => onPreview(only) }] : []),
        {
          label: MEDIA.selectAll,
          icon: ListChecks,
          shortcut: 'Mod+A',
          section: '',
          testId: 'media-menu-select-all',
          disabled: order.length === 0,
          onSelect: () => {
            setSel((s) => selectAll(order, s));
            // The next key (Delete) belongs to these files, not to the timeline.
            list.current?.focus({ preventScroll: true });
          },
        },
        {
          label: MEDIA.selectUnused,
          icon: SquareDashed,
          title: unused.length ? MEDIA.selectUnusedTip : MEDIA.noneUnused,
          testId: 'media-menu-select-unused',
          disabled: unused.length === 0,
          onSelect: () => {
            setSel({ ids: unused, anchor: unused[0] ?? null });
            const first = unused[0] ? rowEl(unused[0]) : null;
            first?.scrollIntoView({ block: 'nearest' });
            first?.focus({ preventScroll: true });
          },
        },
        ...(menuIds.length ? [{ label: MEDIA.remove, hint: MEDIA.removeHint(menuIds.length), icon: CircleMinus, danger: true, shortcut: 'Delete', section: '', testId: 'media-menu-remove', onSelect: () => remove(menuIds) }] : []),
      ]
    : [];

  /** Keys while Media has the focus. Each one handled here stops there: Delete never reaches the timeline's clips. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // A focused button in a row (Add to timeline) keeps Enter and Space.
    const onButton = target.tagName === 'BUTTON';
    const row = target.closest<HTMLElement>('[data-media-id]');
    const focused = row?.dataset.mediaId ?? null;
    // What a key acts on: the selection, else the focused row.
    const acting = live.ids.length ? live.ids : focused ? [focused] : [];
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const done = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if ((e.key === 'Delete' || e.key === 'Backspace') && !e.shiftKey && !mod && !e.altKey) {
      done();
      remove(acting);
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
      done();
      setSel((s) => selectAll(order, s));
    } else if (e.key === 'Escape') {
      // The first Escape clears Media's selection; with none, Escape goes on to the editor.
      if (!live.ids.length) return;
      done();
      setSel(NO_SELECTION);
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !mod && !e.altKey) {
      done();
      const next = arrowSelection(order, live, focused, e.key === 'ArrowDown' ? 1 : -1, e.shiftKey);
      if (!next) return;
      setSel(next.sel);
      const el = rowEl(next.focus);
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && !onButton && !mod && !e.altKey) {
      if (!acting.length) return;
      done();
      onAddToTimeline(acting);
    } else if (((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') && row && focused) {
      done();
      const next = menuSelection(order, live, focused);
      setSel(next);
      openMenu(next.ids, row);
    }
  };

  return (
    <section className="pane bin" aria-label="Media" data-testid="media-bin">
      <div className="pane-head">
        <span className="pane-title">Media</span>
        <span className="mono fg3">{listed.length}</span>
        {live.ids.length > 1 && (
          <span className="fg3 bin-selected" data-testid="media-selected" aria-live="polite">
            {MEDIA.selected(live.ids.length)}
          </span>
        )}
        <span className="grow" />
        <Button icon={Plus} size="sm" label="Import media" shortcut="Mod+I" onClick={onImport} testId="import-media" />
      </div>
      <div
        className="list"
        ref={list}
        // (An empty panel shows what to do, not a list.)
        role={listed.length ? 'listbox' : undefined}
        aria-label={listed.length ? MEDIA.list : undefined}
        aria-multiselectable={listed.length ? true : undefined}
        tabIndex={-1}
        data-testid="media-list"
        onKeyDown={onKeyDown}
        onMouseDown={(e) => {
          // A press on the empty part of the list leaves Media: keys such as Delete act on the timeline again.
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          (document.activeElement as HTMLElement | null)?.blur();
        }}
        onClick={(e) => {
          // A click on the empty part of the list selects nothing.
          if (e.target === e.currentTarget) setSel(NO_SELECTION);
        }}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget || listed.length === 0) return;
          e.preventDefault();
          openMenu([], { x: e.clientX, y: e.clientY });
        }}
      >
        {listed.length === 0 ? (
          <div className="empty">
            <div className="empty-title">Drop video or audio here</div>
            <div className="empty-line">Or bring in files from your computer.</div>
            <Button variant="secondary" onClick={onImport}>
              Import media <Kbd combo="Mod+I" />
            </Button>
          </div>
        ) : (
          listed.map((m) => (
            <MediaRow
              key={m.id}
              m={m}
              used={used.has(m.id)}
              selected={selected.has(m.id)}
              tabStop={tabStop === m.id}
              problem={mediaProblems.get(m.path)}
              sdr={sdrStates?.get(m.path)}
              credit={credits[m.path]}
              onAdd={() => onAddToTimeline([m.id])}
              onPick={(keys) => setSel((s) => clickSelection(order, pruneSelection(order, s), m.id, keys))}
              onMenu={(x, y) => {
                const next = menuSelection(order, live, m.id);
                setSel(next);
                openMenu(next.ids, { x, y });
              }}
              onFocusRow={() => setFocusId(m.id)}
              onDragRow={() => {
                // Dragging a selected row takes the whole selection; any other row goes alone and becomes the selection.
                if (selected.has(m.id)) return live.ids;
                setSel({ ids: [m.id], anchor: m.id });
                return [m.id];
              }}
              onMediaDrag={onMediaDrag}
              reveal={reveal}
            />
          ))
        )}
      </div>
      {menu.anchor && menuIds && (
        <Menu
          anchor={menu.anchor}
          items={items}
          label={MEDIA.menu(menuIds.length, listed.find((m) => m.id === menuIds[0])?.name ?? '')}
          onClose={() => {
            menu.close();
            setMenuIds(null);
          }}
        />
      )}
      {/* HDR footage: one line for all the preview copies being made in the background. */}
      {sdrLine && (
        <div className="bin-status" data-testid="sdr-overall" data-state={sdrDone ? 'failed' : 'preparing'} role="status">
          <span className="line">{sdrLine}</span>
          {sdrDone && onRetrySdr && (
            <button type="button" className="note-action" data-testid="sdr-retry" onClick={onRetrySdr}>
              {HDR_PREVIEW.retry}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
