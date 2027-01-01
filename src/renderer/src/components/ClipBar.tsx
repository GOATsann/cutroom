import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  UserRoundX,
  ArrowRightFromLine,
  ArrowRightToLine,
  AudioLines,
  Captions,
  ChevronLeft,
  ChevronRight,
  CopyPlus,
  Crop,
  Film,
  Frame,
  Gauge,
  Image as ImageIcon,
  MessageSquarePlus,
  Move,
  Paintbrush,
  Palette,
  Replace,
  Rewind,
  Scissors,
  SlidersHorizontal,
  Snowflake,
  TextCursorInput,
  Trash2,
  Type,
  Unlink,
  Volume2,
  WandSparkles,
  VolumeX,
  AudioWaveform,
  Music4,
  ScissorsLineDashed,
  CircleDashed,
  SquareDashed,
  Pipette,
  Sparkles,
  Shapes,
  Hash,
  Repeat,
  Smartphone,
} from 'lucide-react';
import { checkSafeZones, clipLength, formatTimecode, framesToSeconds, projectSlots, type Clip, type CommandBody, type Doc } from '../../../core';
import { GROUP_LABEL, TOOL_BAR_LABEL, TOOL_LABEL, stripStep, type GroupId, type ToolDef, type ToolGroup, type ToolId } from '../clipTools';
import { CLIP_BAR, PART, TOOL_HINT, slotName } from '../strings';
import { ProblemLabel, type MediaProblem } from './MediaBin';
import { SubjectNote } from './SubjectNote';
import { PacingNote } from './PacingNote';
import { AgentChip, tip, useDismiss, type Icon } from './ui';

export const TOOL_ICON: Record<ToolId, Icon> = {
  split: Scissors,
  speed: Gauge,
  reverse: Rewind,
  freeze: Snowflake,
  duplicate: CopyPlus,
  replace: Replace,
  position: Move,
  crop: Crop,
  background: Frame,
  filters: Palette,
  adjust: SlidersHorizontal,
  start: ArrowRightToLine,
  end: ArrowRightFromLine,
  volume: Volume2,
  detach: Unlink,
  editText: TextCursorInput,
  style: Paintbrush,
  autoCaptions: Captions,
  enhance: WandSparkles,
  bleep: VolumeX,
  ducking: AudioWaveform,
  beats: Music4,
  cutToBeat: ScissorsLineDashed,
  mask: CircleDashed,
  border: SquareDashed,
  chromaKey: Pipette,
  removeBg: UserRoundX,
  animate: Sparkles,
};

const TOOL_KEYS: Partial<Record<ToolId, string>> = { split: 'S', duplicate: 'Mod+D' };

export type AddAction = 'media' | 'title' | 'caption' | 'comment' | 'splitAll' | 'shape' | 'counter' | 'loop';

interface Props {
  doc: Doc;
  /** Selected clips, primary last. */
  clips: readonly Clip[];
  groups: ToolGroup[];
  /** The tool whose sheet is open. */
  openTool: ToolId | null;
  /** The reversed copy of the clip is still being prepared. */
  preparingReverse: boolean;
  /** A small picture of the clip (its poster frame), when one is ready. */
  poster: string | null;
  problem?: MediaProblem;
  /** Track codes by track id ("V1"). */
  trackCodes: ReadonlyMap<string, string>;
  onTool(id: ToolId): void;
  onAdd(action: AddAction): void;
  onDelete(): void;
  /** Escape in the bar: back to the timeline. */
  onLeave(): void;
  /** Escape in the bar while a sheet is open: close it (true when one was open). */
  onEscape?(): boolean;
  /** Part of the video is marked: the identity says what the tools change. */
  /** "Editing 0:04–0:09" and "of talk.mp4" (the name may be shortened, never dropped), and the line under it. */
  part?: { lead: string; rest: string; meta: string } | null;
  /** Delete cuts the marked part out (and closes the gap) instead of deleting whole clips. */
  deletesPart?: boolean;
  /** Tools shown before the groups for this clip (the Animation group of an animation clip). */
  lead?: React.ReactNode;
  /** Apply a command (the subject note's "Move to a clear spot"); without it the note is not shown. */
  onCommand?(body: CommandBody): boolean;
}

const ADD_TOOLS: { id: AddAction; label: string; icon: Icon; group: 'add' | 'playhead'; hint: string; shortcut?: string }[] = [
  { id: 'media', ...CLIP_BAR.addTools.media, icon: Film, group: 'add', shortcut: 'Mod+I' },
  { id: 'title', ...CLIP_BAR.addTools.title, icon: Type, group: 'add' },
  { id: 'caption', ...CLIP_BAR.addTools.caption, icon: Captions, group: 'add' },
  { id: 'shape', ...CLIP_BAR.addTools.shape, icon: Shapes, group: 'add' },
  { id: 'counter', ...CLIP_BAR.addTools.counter, icon: Hash, group: 'add' },
  { id: 'comment', ...CLIP_BAR.addTools.comment, icon: MessageSquarePlus, group: 'add', shortcut: 'C' },
  { id: 'loop', ...CLIP_BAR.addTools.loop, icon: Repeat, group: 'playhead' },
  { id: 'splitAll', ...CLIP_BAR.addTools.splitAll, icon: Scissors, group: 'playhead', shortcut: 'S' },
];

/**
 * A tool's icon with its edit mark: the dot sits at the same spot next to every icon (just
 * above and right of the glyph, never on it).
 */
export function EditMark({ on, children }: { on: boolean; children: React.ReactNode }) {
  return (
    <span className="cb-icon">
      {children}
      {on && <span className="cb-dot" data-testid="edit-dot" aria-hidden />}
    </span>
  );
}

function clipTitle(doc: Doc, clip: Clip): string {
  if (clip.mediaId) return doc.media.find((m) => m.id === clip.mediaId)?.name ?? 'Clip';
  const kind = doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? 'Text' : 'Caption';
  return clip.text?.trim() ? clip.text.split('\n')[0] : kind;
}

/** How far from the strip's edge a tool must sit to be clear of the scroll arrow and its fade. */
const STRIP_EDGE = 32;

function KindGlyph({ doc, clip }: { doc: Doc; clip: Clip }) {
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : null;
  const trackKind = doc.tracks.find((t) => t.id === clip.trackId)?.kind;
  const G = !media ? (trackKind === 'text' ? Type : Captions) : trackKind === 'audio' || media.kind === 'audio' ? AudioLines : media.kind === 'image' ? ImageIcon : Film;
  const cls = !media ? 'cap' : trackKind === 'audio' || media.kind === 'audio' ? 'aud' : 'vid';
  return (
    <span className={`thumb ${cls}`} aria-hidden>
      <G size={12} strokeWidth={2} />
    </span>
  );
}

/**
 * The clip bar: always there between the preview and the timeline.
 * On the left the clip's identity (click for Clip info); then its tools grouped
 * under Edit, Layout, Look, Transitions, Sound and Text; Delete at the far right.
 * With nothing selected it offers Add and At the playhead. When the groups don't fit, they
 * scroll sideways in one row between the pinned name and Delete (like CapCut's tool strip):
 * a fade and an arrow show at each side with more tools.
 */
export function ClipBar(p: Props) {
  const barRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  const [info, setInfo] = useState<DOMRect | null>(null);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const primary = p.clips.at(-1) ?? null;
  const fps = p.doc.settings.fps;
  // The groups scroll sideways when they don't fit. The one step that tightens the bar is a
  // shorter name block (more room for the strip); it starts again roomy when the bar or the tools change.
  const stripRef = useRef<HTMLDivElement>(null);
  const [compactId, setCompactId] = useState(false);
  const groupsKey = p.groups.map((g) => `${g.id}:${g.tools.length}`).join(',');
  useLayoutEffect(() => setCompactId(false), [width, groupsKey]);
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (primary && !compactId && el && el.scrollWidth > el.clientWidth + 1) setCompactId(true);
  });

  // Which sides have more tools (a fade and an arrow show there).
  const [edges, setEdges] = useState({ left: false, right: false });
  // (Compared with a ref, not in an updater: an update scheduled from this effect on every commit,
  // even one that changes nothing, renders again and loops.)
  const edgesRef = useRef(edges);
  const measureEdges = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft < max - 1;
    if (edgesRef.current.left === left && edgesRef.current.right === right) return;
    edgesRef.current = { left, right };
    setEdges(edgesRef.current);
  }, []);
  useLayoutEffect(measureEdges);
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const ro = new ResizeObserver(measureEdges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureEdges]);
  // A new selection starts at the first group; the same clip keeps where it was scrolled to.
  const selectionKey = p.clips.map((c) => c.id).join(',');
  useLayoutEffect(() => {
    if (stripRef.current) stripRef.current.scrollLeft = 0;
  }, [selectionKey]);
  // A mouse wheel's up and down scroll the strip sideways (a trackpad's sideways swipe already does).
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = el.scrollWidth - el.clientWidth;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientWidth : e.deltaY;
      if (max <= 0 || (dy < 0 && el.scrollLeft <= 0) || (dy > 0 && el.scrollLeft >= max - 1)) return;
      e.preventDefault();
      el.scrollLeft += dy;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  /** An arrow: about one group further that way (the next group cut off on that side comes into view). */
  const scrollStrip = (dir: 1 | -1) => {
    const el = stripRef.current;
    if (!el) return;
    const groups = Array.from(el.querySelectorAll<HTMLElement>(':scope > .cb-group')).map((g) => ({ left: g.offsetLeft, width: g.offsetWidth }));
    const left = stripStep(groups, el.scrollLeft, el.clientWidth, el.scrollWidth, dir, STRIP_EDGE);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left, behavior: reduce ? 'auto' : 'smooth' });
  };
  /**
   * A tool reached with the keyboard comes fully into view, clear of the arrows. (Not on a mouse
   * press: moving the tool from under the pointer between press and release would lose the click.)
   */
  const onStripFocus = (e: React.FocusEvent) => {
    const el = stripRef.current;
    if (!el || e.target === el || !(e.target as HTMLElement).matches(':focus-visible')) return;
    const s = el.getBoundingClientRect();
    const b = (e.target as HTMLElement).getBoundingClientRect();
    if (b.left < s.left + STRIP_EDGE) el.scrollLeft -= s.left + STRIP_EDGE - b.left;
    else if (b.right > s.right - STRIP_EDGE) el.scrollLeft += b.right - (s.right - STRIP_EDGE);
  };

  /** Left and Right move between the bar's buttons; Escape goes back to the timeline. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const items = Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>('button.cb-tool:not(:disabled), button.clip-id') ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      if (i < 0) return;
      e.preventDefault();
      e.stopPropagation();
      items[(i + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      (e.key === 'Home' ? items[0] : items.at(-1))?.focus();
    } else if (e.key === 'Escape' && i >= 0 && !document.querySelector('.menu, .popover')) {
      // The open sheet closes first; the next Escape goes back to the clip.
      e.preventDefault();
      e.stopPropagation();
      if (!p.onEscape?.()) p.onLeave();
    }
  };

  const toolButton = (t: ToolDef) => {
    const ToolIcon = TOOL_ICON[t.id];
    const label = TOOL_LABEL[t.id];
    const pressed = p.openTool === t.id || (t.id === 'reverse' && Boolean(primary?.reverse)) || (t.id === 'removeBg' && Boolean(primary?.removeBg));
    const busy = t.id === 'reverse' && p.preparingReverse;
    return (
      <button
        key={t.id}
        type="button"
        className={`cb-tool${pressed ? ' on' : ''}${t.changed ? ' changed' : ''}${t.by?.kind === 'agent' ? ' by-agent' : ''}`}
        aria-pressed={pressed}
        disabled={Boolean(t.disabled)}
        title={t.disabled ?? (t.by ? CLIP_BAR.setBy(label, t.by.name) : tip(busy ? CLIP_BAR.preparingReverse : TOOL_HINT[t.id] ?? label, TOOL_KEYS[t.id]))}
        aria-label={TOOL_BAR_LABEL[t.id] ? label : undefined}
        data-by={t.by?.name}
        data-testid={`tool-${t.id}`}
        data-changed={t.changed ? 'true' : undefined}
        tabIndex={-1}
        onClick={() => p.onTool(t.id)}
      >
        <EditMark on={Boolean(t.changed)}>
          <ToolIcon size={16} strokeWidth={1.75} aria-hidden />
        </EditMark>
        <span className="cb-label">{busy ? CLIP_BAR.preparing : TOOL_BAR_LABEL[t.id] ?? label}</span>
      </button>
    );
  };

  const group = (id: GroupId | 'add' | 'playhead', label: string, children: React.ReactNode, note?: string) => (
    <div className="cb-group" key={id} role="group" aria-label={label} data-testid={`group-${id}`}>
      <span className="cb-group-name">{label}</span>
      <div className="cb-group-tools">{children}</div>
      {note && <span className="cb-group-note">{note}</span>}
    </div>
  );

  // Exactly one tab stop in the bar: the first enabled tool (arrows move inside; Left reaches the clip's name).
  useLayoutEffect(() => {
    const items = Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>('button.cb-tool, button.clip-id') ?? []);
    const first = items.find((b) => !b.disabled && b.classList.contains('cb-tool')) ?? items.find((b) => !b.disabled);
    for (const b of items) b.tabIndex = b === first ? 0 : -1;
  });

  const len = primary ? clipLength(primary) : 0;
  // Safe zones: the same words Claude gets, when this clip sits where the platform's app covers it.
  const single = p.clips.length === 1 ? primary : undefined;
  // An empty slot of a template goes by its number, as on the timeline.
  const slot = primary && projectSlots(p.doc).find((s) => s.clipIds.includes(primary.id));
  const name = slot && p.doc.media.find((m) => m.id === primary.mediaId)?.fromTemplate ? slotName(slot) : primary ? clipTitle(p.doc, primary) : '';
  const safeNote = useMemo(() => (single ? checkSafeZones(p.doc, { clipIds: [single.id] })[0]?.message ?? null : null), [p.doc, single]);
  return (
    <div
      className={`pane clip-bar${primary && compactId ? ' compact' : ''}${p.part ? ' editing-part' : ''}`}
      ref={barRef}
      role="toolbar"
      aria-label={CLIP_BAR.name}
      data-testid="clip-bar"
      onKeyDown={onKeyDown}
    >
      {primary ? (
        <button
          type="button"
          className="clip-id"
          data-testid="clip-identity"
          aria-haspopup="dialog"
          aria-expanded={Boolean(info)}
          title={CLIP_BAR.info}
          onClick={(e) => setInfo(info ? null : e.currentTarget.getBoundingClientRect())}
        >
          {p.clips.length === 1 && p.poster ? <img className="poster" src={p.poster} alt="" draggable={false} /> : <KindGlyph doc={p.doc} clip={primary} />}
          <span className="clip-id-text" title={compactId && p.clips.length === 1 ? `${name} · ${framesToSeconds(len, fps).toFixed(1)} s` : undefined}>
            <span className={`clip-id-name${p.part ? ' part-name' : ' ellipsis'}`} data-testid="clip-identity-name" title={p.part ? `${p.part.lead}${p.part.rest ? ` ${p.part.rest}` : ''}` : undefined}>
              {p.part ? (
                <>
                  <span className="part-lead">{`${p.part.lead}${p.part.rest ? ' ' : ''}`}</span>
                  {p.part.rest && <span className="part-rest">{p.part.rest}</span>}
                </>
              ) : p.clips.length > 1 ? CLIP_BAR.many(p.clips.length) : name}
            </span>
            <span className={`clip-id-meta ellipsis${p.part ? ' part' : ' mono'}`} data-testid="clip-identity-meta">
              {p.part ? p.part.meta : p.clips.length > 1 ? CLIP_BAR.manyHint : `${framesToSeconds(len, fps).toFixed(1)} s · ${p.trackCodes.get(primary.trackId) ?? ''} · ${primary.editedBy.name}`}
            </span>
          </span>
        </button>
      ) : (
        <div className="clip-id empty" data-testid="clip-identity">
          <span className="clip-id-text">
            <span className="clip-id-name">{CLIP_BAR.nothing}</span>
            <span className="clip-id-meta">{CLIP_BAR.nothingHint}</span>
          </span>
        </div>
      )}
      {safeNote && (
        <span className="cb-safe-note" data-testid="safe-zone-note" role="status" title={`${safeNote}. Move it into the safe area, or turn on View > Safe zones under the preview to see where that is.`}>
          <Smartphone size={14} strokeWidth={1.75} aria-hidden />
          <span className="ellipsis">{safeNote}</span>
        </span>
      )}
      {single && p.onCommand && <SubjectNote doc={p.doc} clip={single} onCommand={p.onCommand} />}
      {single && p.onCommand && <PacingNote doc={p.doc} clip={single} onCommand={p.onCommand} />}
      <div className="cb-strip" data-testid="clip-bar-strip">
        <div className="cb-groups" ref={stripRef} onScroll={measureEdges} onFocus={onStripFocus} data-testid="clip-bar-groups">
          {primary && p.lead}
          {primary
            ? p.groups.map((g) => group(g.id, GROUP_LABEL[g.id], g.tools.map(toolButton), g.note))
            : [
                group(
                  'add',
                  CLIP_BAR.add,
                  ADD_TOOLS.filter((t) => t.group === 'add').map((t) => (
                    <button key={t.id} type="button" className="cb-tool" title={tip(t.hint, t.shortcut)} data-testid={`add-${t.id}`} tabIndex={-1} onClick={() => p.onAdd(t.id)}>
                      <t.icon size={16} strokeWidth={1.75} aria-hidden />
                      <span className="cb-label">{t.label}</span>
                    </button>
                  )),
                ),
                group(
                  'playhead',
                  CLIP_BAR.atPlayhead,
                  ADD_TOOLS.filter((t) => t.group === 'playhead').map((t) => (
                    <button key={t.id} type="button" className="cb-tool" title={tip(t.hint, t.shortcut)} data-testid={`add-${t.id}`} tabIndex={-1} onClick={() => p.onAdd(t.id)}>
                      <t.icon size={16} strokeWidth={1.75} aria-hidden />
                      <span className="cb-label">{t.label}</span>
                    </button>
                  )),
                ),
              ]}
        </div>
        {(['left', 'right'] as const).map((side) =>
          edges[side] ? (
            <div key={side} className={`cb-edge ${side}`}>
              <span className="cb-fade" aria-hidden />
              <button
                type="button"
                className="cb-scroll"
                title={side === 'left' ? CLIP_BAR.scrollLeft : CLIP_BAR.scrollRight}
                aria-label={side === 'left' ? CLIP_BAR.scrollLeft : CLIP_BAR.scrollRight}
                data-testid={`clip-bar-scroll-${side}`}
                tabIndex={-1}
                // (The keyboard's place stays on its tool; tools come into view as they get focus.)
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => scrollStrip(side === 'left' ? -1 : 1)}
              >
                {side === 'left' ? <ChevronLeft size={16} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={16} strokeWidth={1.75} aria-hidden />}
              </button>
            </div>
          ) : null,
        )}
      </div>
      {primary && (
        <button type="button" className="cb-tool danger" title={tip(p.deletesPart ? PART.deletePartHint : p.clips.length > 1 ? CLIP_BAR.deleteMany(p.clips.length) : CLIP_BAR.deleteOne, 'Delete')} data-testid="tool-delete" tabIndex={-1} onClick={p.onDelete}>
          <span className="cb-icon">
            <Trash2 size={16} strokeWidth={1.75} aria-hidden />
          </span>
          <span className="cb-label">{p.deletesPart ? PART.deletePart : CLIP_BAR.delete}</span>
        </button>
      )}
      {info && primary && <ClipInfo doc={p.doc} clip={primary} problem={p.problem} anchor={info} onClose={() => setInfo(null)} />}
    </div>
  );
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/** Clip info: Start, Length, Source in and out, Edited by, and any file problem. */
function ClipInfo({ doc, clip, problem, anchor, onClose }: { doc: Doc; clip: Clip; problem?: MediaProblem; anchor: DOMRect; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose, { outsideClick: true });
  const fps = doc.settings.fps;
  const len = clipLength(clip);
  const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : null;
  const [top, setTop] = useState(anchor.top - 8);
  useLayoutEffect(() => {
    if (ref.current) setTop(Math.max(8, anchor.top - ref.current.offsetHeight - 8));
  }, [anchor]);
  return createPortal(
    <div className="popover clip-info" ref={ref} role="dialog" aria-label="Clip info" style={{ left: Math.max(8, anchor.left), top }} data-testid="clip-info">
      <dl>
        <dt>Start</dt>
        <dd className="mono">{formatTimecode(clip.start, fps)}</dd>
        <dt>Length</dt>
        <dd className="mono">
          {framesToSeconds(len, fps).toFixed(1)} s · {len} f
        </dd>
        {media && (
          <>
            <dt>Source</dt>
            <dd className="mono" title={`${formatTimecode(clip.in, fps)} to ${formatTimecode(clip.out, fps)}`}>
              {formatDuration(framesToSeconds(clip.in, fps))} → {formatDuration(framesToSeconds(clip.out, fps))}
            </dd>
          </>
        )}
        <dt>Edited by</dt>
        <dd>{clip.editedBy.kind === 'agent' ? <AgentChip author={clip.editedBy} /> : clip.editedBy.name}</dd>
        {clip.hold && (
          <>
            <dt>Speed</dt>
            <dd data-testid="clip-freeze">Freeze frame</dd>
          </>
        )}
        {media?.kind === 'image' && (media.probe.videoCodec === 'gif' || /\.gif$/i.test(media.path)) && (
          <>
            <dt>Image</dt>
            <dd data-testid="clip-gif-note">GIFs show their first frame.</dd>
          </>
        )}
        {problem && (
          <>
            <dt>File</dt>
            <dd>
              <ProblemLabel problem={problem} />
            </dd>
          </>
        )}
        {media && (
          <>
            <dt>File</dt>
            <dd className="mono ellipsis" title={media.path}>
              {media.name}
            </dd>
          </>
        )}
      </dl>
    </div>,
    document.body,
  );
}
