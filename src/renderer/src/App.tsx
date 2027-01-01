import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  houseText,
  safeTextTransform,
  applyCommand,
  AutoCaptionError,
  CommandError,
  StaleVersionError,
  LIMITS,
  Editor,
  duplicateToNewTracks,
  planSync,
  syncClips,
  SYNC_MAX_FILES,
  freshRangeIds,
  visibleStart,
  clipEnd,
  convertFrames,
  exactFps,
  framesToSeconds,
  formatTimecode,
  newId,
  nextTrackName,
  entryTimeline,
  hasTimeline,
  timelineDuration,
  clipLength,
  describeCommand,
  editAuthor,
  editValue,
  toClipTime,
  toTimelineTime,
  rangeEditsById,
  rangeKindsFor,
  rangeSpan,
  shortRange,
  autoProjectName,
  emptyDoc,
  movedPath,
  safeProjectName,
  PROJECT_SCHEMA,
  UNTITLED,
  type RangeEdit,
  type RangeEditKind,
  CROP_PROPS,
  DEFAULT_KEY,
  cropAt,
  hasKeys,
  omitKeys,
  type RangeValue,
  type Author,
  type Clip,
  type CommandBody,
  type Doc,
  type HistoryEntry,
  type MediaItem,
  type TrackKind,
  checkLoop,
  defaultAnimLength,
  defaultShape,
  planSeamlessLoop,
} from '../../core';
import { projectNameFromPath, type AgentReply, type MenuAction, type NewProject, type OpenedProject, type ProbeResult, type SaveResult } from '../../shared/api';
import { NotesDialog, TemplatesDialog, plainError } from './components/Templates';
import { presetChange, type PresetListKey } from './components/Presets';
import { TEMPLATES } from './strings';
import { Autosaver, SAVE_OK, type SaveStatus } from './autosave';
import { HtmlVideoEngine } from './preview/htmlVideoEngine';
import { reverseKey, type PreviewEngine } from './preview/engine';
import { usePlayheadValue } from './playhead';
import { sdrPreviewOrder, type SdrPreviewUpdate } from '../../shared/sdrPreview';
import { askCovers, askKey, coveringAsk, cutoutAsk, wantsCutout, type CutoutAsk, type CutoutState } from '../../shared/cutout';
import { needsRetimeCopy, retimeKey, retimeOffset, retimeShape, retimeSoundPath, retimeTiming, retimeWithPicture, retimeWithSound, type RetimeShape, type RetimeTiming } from '../../shared/retime';
import { SpeedSheet } from './components/SpeedSheet';
import { countRender } from './renderCount';
import { TextOverlay } from './preview/textOverlay';
import { Captions, CircleAlert } from 'lucide-react';
import { MediaBin, type MediaDragInfo, type MediaProblem } from './components/MediaBin';
import { BeatsSheet, BleepSheet, DuckingSheet, LeftTabs, SoundEffectsPanel, soundEffectCommands, type LeftTab } from './components/AudioKit';
import { useAudioKitPreview } from './audioKitPreview';
import { addMarker, beatCuts, hasMarkers, timelineBeats, timelineDrops, timelineToSource, type MarkerKind } from '../../core/audioKit';
import { framesToSeconds as kitSeconds } from '../../core/time';
import { AUDIO_KIT, LOOP, REMOVE_BG, SPLIT } from './strings';
import { Preview } from './components/Preview';
import { SettingsDialog } from './components/SettingsDialog';
import { ExportDialog, keptFrom, type BatchRow, type ExportBatch, type ExportState } from './components/ExportDialog';
import { drawTextStates, effectiveStyle, loadTextFont, textPlacement } from './preview/textRender';
import { TextAnimSheet } from './components/TextAnimSheet';
import { AutoCaptionStopped, makeAutoCaptions, type AutoPhase } from './autoCaptions';
import { AutoCaptionsSheet, DEFAULT_AUTO_CHOICES, TEMPLATE_PRESET, autoPresets, effectiveSource, type AutoChoices } from './components/AutoCaptionsSheet';
import type { SttStatusMessage } from '../../shared/api';
import { MAX_PNG_BYTES, captionsInPicture, type ExportOptions, type TextDrawingMessage } from '../../shared/export';
import { currentExportTimeline, exportTargetFor, exportableTimelines, inTabOrder, initialExportSelection } from '../../shared/exportSelection';
import { SidePanel, clipName } from './components/SidePanel';
import { AnimationTools, EditAnimationSheet } from './components/AnimationTools';
import { useMachines } from './components/RenderMachines';
import { LOCAL_MACHINE } from '../../shared/machines';
import { MACHINES } from './strings';
import { animationStatusFrom, editedPlaceholder, staleRenders, useTasks } from './animationClips';
import { activeTasks } from '../../shared/tasks';
import { ChatPanel, useChat } from './components/ChatPanel';
import { Timeline, type ClipAction, type Strip } from './components/Timeline';
import { ProposalBar, TimelineTabs } from './components/Timelines';
import { SlotsBar } from './components/SlotsBar';
import { MARKERS, MEDIA, SLOTS, TIMELINES } from './strings';
import { allTimelines, canBeSlot, copyName, isSlot, planFills, projectSlots, slotOwner, type SlotInfo, defaultTracks, openPersonComments, personComments, noteSpot, notePlace, nextMarkerName, newTimelineName, timelineData, timelineList, uniqueTimelineName, viewOf } from '../../core';
import { ClipBar, TOOL_ICON, type AddAction } from './components/ClipBar';
import { RightRail, type PanelTab } from './components/RightRail';
import { AgentsPage } from './components/AgentsPage';
import {
  AdjustSheet,
  BackgroundSheet,
  CropSheet,
  EditTextSheet,
  FiltersSheet,
  FreezeSheet,
  PositionSheet,
  ReplaceSheet,
  StyleSheet,
  ToolSheet,
  TransitionSheet,
  VolumeSheet,
  type MakeBody,
  type PartContext,
  type SheetContext,
  SHEET_KEY_PROPS,
  SheetKey,
} from './components/ToolSheets';
import { SHEET_TOOLS, TOOL_EDITS, groupsForPart, groupsForSelection, type ToolId } from './clipTools';
import { popSheetPage } from './components/SheetPages';
import { ASPECTS, boxRatio, clampRect, cropFromRect, fitAspect, isFull, rectFromCrop, type AspectId, type CropRect } from './cropMath';
import { columnRange, layoutFor, timelineHeightFor, timelineRange } from './layout';
import { PaneDivider } from './components/PaneDivider';
import { SheetSplit } from './components/SheetSplit';
import { SHEET_HEIGHT } from '../../shared/settings';
import { Titlebar } from './components/Titlebar';
import { Home, NewProjectDialog } from './components/Home';
import { sizePreset, type NewProjectSize } from '../../shared/home';
import type { ProjectFile } from '../../core/types';
import { Toasts, type ToastItem, type ToastTone } from './components/Toasts';
import { addToast } from './toastQueue';
import { Button, Dialog, isExternalAgent } from './components/ui';
import { useSettings } from './settings';
import { AUTO, EXPORTING, HOME, KEYS, PART, PROJECT, RESET_HINT, RESET_NAME, SHEET, TOASTS, TOOL_RESET, filterName } from './strings';
import { exportRunning, fileName } from './exportStatus';
import { toggleKeys, valueChange } from './keyframeEdits';
import { BorderSheet, ChromaKeySheet, MaskSheet } from './components/EffectSheets';
import type { MaskValues } from './components/EffectHandles';
import { EFFECTS, type SettingsTarget } from './strings';
import { nearestFreeStart } from './placement';
import { addMediaPlan, removeMediaPlan } from './mediaActions';
import { deleteTimelinesPlan, duplicateTimelinesPlan } from './timelineTabs';
import { clearTextOnPress, selectedText } from './textSelection';
import { isShortcut, matchShortcut, type ShortcutId } from './shortcuts';
import { MediaPreview } from './components/MediaPreview';
import { ShortcutsDialog } from './components/ShortcutsDialog';
import { acceptsMedia, clampZoom, defaultLength, freeOffset, insertIndexFor, placeOnEmptyTimeline } from './timelineMath';
import { TimelineViews } from './timelineViews';
import { DEFAULT_FILTERS, type PanelFilters } from './panelFilters';

export const USER: Author = { kind: 'user', name: 'You' };


/** The part edits each tool makes while part of the video is marked (Adjust: colour and opacity). */
const PART_KINDS: Partial<Record<ToolId, readonly RangeEditKind[]>> = { filters: ['look'], adjust: ['look', 'opacity'], volume: ['volume'] };

/** Open layers that keep every key while they are open: menus, our select lists, popovers. */
const OPEN_LAYERS = '.menu, .select-list, .popover';

/** Panes F6 moves between, in order. */
const PANES = ['media-bin', 'tool-sheet', 'preview', 'side-panel', 'clip-bar', 'timeline', 'agents-page', 'chat-panel'];

function readStored<T extends string>(key: string, allowed: readonly T[]): T | null {
  try {
    const v = window.localStorage.getItem(key);
    return allowed.includes(v as T) ? (v as T) : null;
  } catch {
    return null;
  }
}
function store(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: not important.
  }
}

/** Readable message from an error, without Electron's "Error invoking remote method" wrapper. */
function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']*': /, '').replace(/^(\w*Error): /, '');
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** The History line a replace with a new file will get (the media is not in the project yet). */
function describeReplace(doc: Doc, clip: Clip, media: MediaItem, length: 'clip' | 'media'): string {
  const d = doc.media.some((m) => m.id === media.id) ? doc : { ...doc, media: [...doc.media, media] };
  return describeCommand(d, { type: 'replaceClipMedia', clipId: clip.id, mediaId: media.id, length });
}

function useEditorState(editor: Editor) {
  const subscribe = useCallback((cb: () => void) => editor.subscribe(cb), [editor]);
  const doc = useSyncExternalStore(subscribe, () => editor.doc);
  const version = useSyncExternalStore(subscribe, () => editor.version);
  return { doc, version };
}

/**
 * Caption and title pictures for a document, drawn by the one text renderer
 * the preview uses (for the export and for agents' preview renders).
 */
async function drawTextClips(d: Doc, burnCaptions: boolean): Promise<TextDrawingMessage[]> {
  const { width: W, height: H } = d.settings;
  const texts: TextDrawingMessage[] = [];
  for (const track of d.tracks) {
    if (track.kind !== 'captions' && track.kind !== 'text') continue;
    if (track.kind === 'captions' && !burnCaptions) continue;
    for (const clip of d.clips) {
      if (clip.trackId !== track.id || clip.mediaId || (!clip.text?.trim() && !clip.shape && !clip.counter)) continue;
      await loadTextFont(effectiveStyle(clip.style, track.kind).style);
      await document.fonts.ready;
      // A software canvas (willReadFrequently) draws text the same way every time, so a
      // project exports identically in every session.
      // A caption with word timing comes as a sprite with a picture per frame (drawTextStates).
      let drawn = drawTextStates(clip, track.kind, W, H, d.settings.fps);
      let blob = await new Promise<Blob | null>((resolve) => drawn.canvas.toBlob(resolve, 'image/png'));
      // A sprite whose PNG is over the export's limit is drawn again holding pictures longer
      // (2, 4 … frames; at rest past 1024), never dropped.
      for (let stride = 2; blob && blob.size > MAX_PNG_BYTES && drawn.sprite && stride <= 2048; stride *= 2) {
        drawn.canvas.width = 0;
        drawn.canvas.height = 0;
        drawn = drawTextStates(clip, track.kind, W, H, d.settings.fps, stride);
        blob = await new Promise<Blob | null>((resolve) => drawn.canvas.toBlob(resolve, 'image/png'));
      }
      if (!blob) continue;
      // An animated clip's cell is centred on its box at rest, which is what is placed.
      const place = textPlacement(track.kind, drawn.restWidth ?? drawn.width, drawn.restHeight ?? drawn.height, clip.transform, W, H);
      texts.push({ clipId: clip.id, png: new Uint8Array(await blob.arrayBuffer()), width: drawn.width, height: drawn.height, cx: place.cx, cy: place.cy, scale: place.scale, rotation: place.rotation, ...(drawn.sprite ? { sprite: drawn.sprite } : {}), ...(drawn.restWidth !== undefined ? { restWidth: drawn.restWidth, restHeight: drawn.restHeight } : {}) });
      // The canvas is let go at once (a sprite can be large).
      drawn.canvas.width = 0;
      drawn.canvas.height = 0;
    }
  }
  return texts;
}

/** The editor's toast trays while Home shows its own. */
const NO_TOASTS: ToastItem[] = [];

/** A new project's file: empty, named "Untitled" (or the first free "Untitled N"), and named after the first video imported. */
function newProjectFile(name: string): ProjectFile {
  const doc = emptyDoc(name);
  return { schema: PROJECT_SCHEMA, version: 0, doc: { ...doc, settings: { ...doc.settings, autoName: true } }, history: [] };
}

export function App() {
  countRender('app');
  // The window starts with a new project (or the one double-clicked, once the main process hands it over).
  const [editor, setEditor] = useState(() => new Editor(newProjectFile(UNTITLED)));
  const { doc, version } = useEditorState(editor);
  const [projectPath, setProjectPathState] = useState<string | null>(null);
  /** The project's file as of the latest write (a ref, so code right after a flush reads the new path). */
  const projectPathRef = useRef<string | null>(null);
  const setProjectPath = useCallback((p: string | null) => {
    projectPathRef.current = p;
    setProjectPathState(p);
  }, []);
  /**
   * Home: "starting" while the window asks how to start (Home covers the empty editor
   * meanwhile, so it never flashes), "home" while Home shows (no project is open), null in a project.
   */
  const [homeMode, setHomeMode] = useState<'starting' | 'home' | null>(() => (!window.cutroom?.startProject ? null : 'starting'));
  const homeRef = useRef(homeMode);
  homeRef.current = homeMode;
  /** Cmd+N and File > New Project open the size picker: Home's (goes up on every request), or the editor's. */
  const [homeNewRequest, setHomeNewRequest] = useState(0);
  const [newDialog, setNewDialog] = useState(false);
  /** A file drag over Home (its drop hint lights up). */
  const [homeDragging, setHomeDragging] = useState(false);
  /** Autosave's state for the titlebar: "Saving…" on a slow write, or a problem and its fix. */
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(SAVE_OK);
  /** File > Rename… opens the name field in the titlebar (goes up on every request). */
  const [renameRequest, setRenameRequest] = useState(0);
  /** Selected clips, in the order they were picked; the last one is the primary (shown in the inspector). */
  const [selectedClipIds, setSelectedClipIds] = useState<readonly string[]>([]);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  /** Playback speed multiple (J/K/L shuttle); 1 when paused or normal. */
  const [rate, setRate] = useState(1);
  /**
   * In and out marks (I and O). They are a viewing aid like the playhead, not
   * part of the project, so they are not commands and not in the undo history.
   * `out` is exclusive: the marked range is [in, out).
   */
  const [marks, setMarks] = useState<{ in: number | null; out: number | null }>({ in: null, out: null });
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const [zoom, setZoom] = useState(4); // pixels per frame (the shown timeline's)
  /** Each timeline's own zoom and scroll, for this session (one store per open project; never saved). */
  const timelineViews = useMemo(() => new TimelineViews(), [editor]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  /** A pane size while its divider is dragged or keyed (saved in the app's settings when let go). */
  const [mediaLive, setMediaLive] = useState<number | null>(null);
  const [panelLive, setPanelLive] = useState<number | null>(null);
  const [chatLive, setChatLive] = useState<number | null>(null);
  const [timelineLive, setTimelineLive] = useState<number | null>(null);
  /** The tool sheet's height while its divider is dragged or keyed (saved in the app's settings when let go). */
  const [sheetLive, setSheetLive] = useState<number | null>(null);
  /** The Comments or History panel next to the chat (one slot), remembered per window. */
  /** Each panel's Filter menu choices, kept for the session (every project). */
  const [panelFilters, setPanelFilters] = useState<PanelFilters>(DEFAULT_FILTERS);
  const [panel, setPanelState] = useState<PanelTab | null>(() => readStored('cutroom.panel', ['comments', 'history'] as const));
  const setPanel = useCallback((next: PanelTab | null) => {
    setPanelState(next);
    store('cutroom.panel', next ?? 'none');
  }, []);
  const togglePanel = useCallback((tab: PanelTab) => setPanelState((cur) => {
    const next = cur === tab ? null : tab;
    store('cutroom.panel', next ?? 'none');
    return next;
  }), []);
  /** The open tool sheet (bottom of the left column). `auto` asks the Start sheet to try a crossfade at once. */
  const [sheet, setSheet] = useState<{ tool: ToolId; auto?: number } | null>(null);
  /** Auto captions: the sheet's choices (kept while Cutroom is open), a running job, speech-to-text's state. */
  const [autoChoices, setAutoChoices] = useState<AutoChoices>(DEFAULT_AUTO_CHOICES);
  const autoChoicesRef = useRef(autoChoices);
  autoChoicesRef.current = autoChoices;
  const [autoRun, setAutoRun] = useState<{ phase: AutoPhase; value: number } | null>(null);
  const autoAbortRef = useRef<AbortController | null>(null);
  const autoJobRef = useRef('');
  const [sttStatus, setSttStatus] = useState<SttStatusMessage | null>(null);
  const [claudeReady, setClaudeReady] = useState<boolean | null>(null);
  const claudeReadyRef = useRef(claudeReady);
  claudeReadyRef.current = claudeReady;
  /** F: the timeline follows the playhead again and shows it; goes up on every press. */
  const [followRequest, setFollowRequest] = useState(0);
  /** Opens the inline comment composer on the timeline (C, Comment buttons, Add > Comment). */
  const [commentRequest, setCommentRequest] = useState<{ n: number; frame: number; clipId?: string } | null>(null);
  const [timelineTool, setTimelineTool] = useState<'select' | 'blade'>('select');
  /** Comments put into the chat composer with Ask Claude. */
  const [askRefs, setAskRefs] = useState<string[]>([]);
  /** Filmstrips the timeline made (the clip bar's poster frame and the Filters thumbnails). */
  const [strips, setStrips] = useState<ReadonlyMap<string, ReadonlyMap<number, Strip | null>>>(new Map());
  /** The window's size, for the panel layout and the timeline's height (each saved size is fitted to it). */
  const [winWidth, setWinWidth] = useState(() => window.innerWidth);
  const [winHeight, setWinHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const on = () => {
      setWinWidth(window.innerWidth);
      setWinHeight(window.innerHeight);
    };
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  /** What Cmd+\\ hid (to bring it back). */
  const hiddenRight = useRef<{ chat: boolean; panel: PanelTab | null } | null>(null);
  /** Media files (by path) that can't be shown: missing on disk or not trusted. */
  const [mediaProblems, setMediaProblems] = useState<ReadonlyMap<string, MediaProblem>>(new Map());
  const problemsRef = useRef(mediaProblems);
  problemsRef.current = mediaProblems;
  const [errorDialog, setErrorDialog] = useState<{ title: string; text: string } | null>(null);
  /** Settings, and where it opens (a deep link names a section and a row; empty: the section open last). */
  const [settingsOpen, setSettingsOpen] = useState<SettingsTarget | null>(null);
  /** The Templates page and the Notes for Claude dialog. */
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  /** The read-only list of keyboard shortcuts (Settings, or the ? key). */
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** Full-screen video mode: the preview fills the screen with the play controls (Cmd+Shift+F, or its button). Escape leaves it. */
  const [fullScreen, setFullScreen] = useState(false);
  const fullScreenRef = useRef(false);
  fullScreenRef.current = fullScreen;
  const [exportOpen, setExportOpen] = useState(false);
  const [exportState, setExportState] = useState<ExportState>({ progress: null, path: null });
  /** The export dialog opens with a failed export's details showing (from its toast). */
  const [exportDetails, setExportDetails] = useState(false);
  /** The timelines checked in the Export dialog, and the set checked last per project (this session only). */
  const [exportPick, setExportPick] = useState<string[]>([]);
  const exportPicksRef = useRef(new Map<string, string[]>());
  /** Several timelines exporting (or the last such batch, until the dialog opens again): each file's state. */
  const [exportBatch, setExportBatch] = useState<ExportBatch | null>(null);
  const exportBatchRef = useRef(exportBatch);
  exportBatchRef.current = exportBatch;
  /** The batch before the one that starts (it comes back when no folder is picked). */
  const lastBatchRef = useRef<ExportBatch | null>(null);
  /** The Export dialog's timelines, each with its length (only worked out while the dialog is open). */
  const exportTimelines = useMemo(
    () => (exportOpen ? exportableTimelines(timelineList(doc)).map((t) => ({ ...t, seconds: timelineDuration(viewOf(doc, t.id)) / doc.settings.fps })) : []),
    [exportOpen, doc],
  );
  /** Snap to 0, clip edges and the playhead while dragging (N, or the magnet button). */
  const [snapping, setSnapping] = useState(true);
  // Audio kit: the left column's tab (Media or Sound effects), and Snap to beat.
  const [leftTab, setLeftTab] = useState<LeftTab>('media');
  const [snapBeats, setSnapBeats] = useState(false);
  /** The file from Media that plays in its own window (Preview in its menu). */
  const [previewed, setPreviewed] = useState<MediaItem | null>(null);
  const tapBeatRef = useRef<(kind?: MarkerKind) => boolean>(() => false);
  const cutToBeatRef = useRef<() => void>(() => undefined);
  const [mediaDrag, setMediaDrag] = useState<MediaDragInfo | null>(null);
  const mediaDragRef = useRef<MediaDragInfo | null>(null);
  mediaDragRef.current = mediaDrag;
  /** "Show in media bin": the row to scroll to and flash. */
  const [reveal, setReveal] = useState<{ mediaId: string; n: number } | null>(null);
  const { settings, change: changeSettings, importFont, setAccess, setDefaultMode } = useSettings();
  const chat = useChat((text) => toast(text));
  /**
   * The chat column (Cmd+J). Open by default at every window width (the other
   * panes shrink to make room); once you close or open it, that choice is remembered.
   */
  const [chatOpen, setChatOpen] = useState(() => {
    try {
      const saved = window.localStorage.getItem('cutroom.chatOpen');
      if (saved === '1' || saved === '0') return saved === '1';
    } catch {
      // Storage unavailable: use the default.
    }
    // Open by default wherever it can dock; in very narrow windows it is an overlay that starts closed.
    return window.innerWidth >= 950;
  });
  const setChatOpenTo = useCallback((v: boolean) => {
    setChatOpen(v);
    store('cutroom.chatOpen', v ? '1' : '0');
  }, []);
  const engineRef = useRef<PreviewEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new HtmlVideoEngine();
    engineRef.current.addOverlay(new TextOverlay());
  }
  const engine = engineRef.current;

  const editorRef = useRef(editor);
  editorRef.current = editor;
  /** What autosave tells the window when a write lands (set below, once its helpers exist). */
  const savedRef = useRef<(r: Extract<SaveResult, { ok: true }>, ed: Editor) => void>(() => undefined);
  /** Autosave: one per window; it follows whichever project is open. */
  const [autosaver] = useState(
    () =>
      new Autosaver({
        save: (token, file) => window.cutroom.saveProject(token, file),
        saved: (r, ed) => savedRef.current(r, ed),
        status: (st) => setSaveStatus(st),
        unsaved: (u) => window.cutroom?.setDirty?.(u),
        saveDraft: (token, d) => window.cutroom.saveDraft(token, d),
      }),
  );
  const autosaverRef = useRef(autosaver);
  /** File stamps (size and modified time) by media path, so the preview never shows a replaced file's old frames. */
  const stampsRef = useRef(new Map<string, string>());

  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  /** Show a toast. Info toasts leave by themselves; warnings and errors stay until dismissed. */
  const toast = useCallback(
    (text: string, error: boolean | ToastTone = false, action?: ToastItem['action']) => {
      const tone: ToastTone = error === true ? 'error' : error === false ? 'info' : error;
      const id = Date.now() + Math.random();
      // The tray shows errors first (at most two), then agents' and info toasts oldest first, and folds
      // the rest into "+N more" (toastQueue.ts). The same message again replaces the old one instead of
      // stacking up. At most 20 timed toasts are kept; an error or warning is kept until dismissed.
      // (Each toast's time on screen is kept by the tray: it counts only while the toast shows, see Toasts.)
      setToasts((t) => addToast(t, { id, text, tone, ...(action ? { action } : {}) }));
    },
    [],
  );

  /**
   * Comments you wrote in this session. Agents are told which comments are
   * yours; the rest came with the project file (maybe from someone else).
   */
  const ownCommentsRef = useRef(new Set<string>());
  /** Which project this window has open, for agents' version tokens: new for every open or new project. */
  const projectIdRef = useRef<{ editor: Editor | null; id: string }>({ editor: null, id: '' });
  /** The window is switching to another project: agents' scripts for this one are refused. */
  const closingRef = useRef(false);
  if (projectIdRef.current.editor !== editor) {
    projectIdRef.current = { editor, id: newId('p') };
    ownCommentsRef.current = new Set();
  }

  /** A crossfade that had to overlap the clips (no spare footage) says so in a short toast. */
  // (One crossfade: "Crossfade added. It's 0.13 s because the clip is short." Several at once:
  // "Crossfades added. Clips moved back 1 s in total." Agents' changes carry it in their History line.)
  const reportOverlap = useCallback(() => {
    const ed = editorRef.current;
    const last = ed.history.at(-1);
    const note = last ? ed.noteFor(last.id) : undefined;
    if (note) toast(`${note.title} ${note.text}`);
  }, [toast]);

  /** Run a command as the user. Returns false (and shows why) if it was refused. */
  // The Tasks panel and animation clips.
  const tasks = useTasks();
  const animationStatus = useCallback((placeholderId: string) => animationStatusFrom(tasks, placeholderId), [tasks]);
  const renderAnimation = useCallback((placeholderId: string) => void window.cutroom?.renderAnimation(placeholderId).catch(() => undefined), []);
  // The render machines a clip can be sent to ("Render on"), this computer first.
  const machinesView = useMachines();
  const renderMachines = useMemo(() => (machinesView?.machines.length ? [{ id: LOCAL_MACHINE, name: MACHINES.thisComputer }, ...machinesView.machines.map((m) => ({ id: m.id, name: m.name }))] : undefined), [machinesView]);
  /** The animation media whose Edit animation sheet is open. */
  const [editAnimation, setEditAnimation] = useState<string | null>(null);
  // A render whose placeholder left the project (Undo, Delete, another edit) stops, and its row goes.
  useEffect(() => {
    for (const id of staleRenders(tasks, editorRef.current.doc.media)) void window.cutroom?.cancelAnimation(id).catch(() => undefined);
  }, [tasks, version]);

  const dispatch = useCallback(
    (body: CommandBody, timeline?: string): boolean => {
      const ed = editorRef.current;
      try {
        ed.apply(body, { author: USER, baseVersion: ed.version, ...(timeline ? { timeline } : {}) });
        reportOverlap();
        const note = (b: CommandBody): void => {
          if (b.type === 'addComment') ownCommentsRef.current.add(b.comment.id);
          else if (b.type === 'batch') b.commands.forEach(note);
        };
        note(body);
        return true;
      } catch (err) {
        if (err instanceof CommandError) toast(err.message, true);
        else throw err;
        return false;
      }
    },
    [toast, reportOverlap],
  );

  /**
   * Caption text being typed in the inspector, not yet saved as a command.
   * It is committed before anything that could lose it: selecting another
   * clip, saving, starting or opening a project.
   */
  const draftRef = useRef<{ clipId: string; text: string; timeline: string } | null>(null);
  const setDraft = useCallback((clipId: string, text: string) => {
    // The timeline it is typed on: the same clip id can be on another timeline too.
    const timeline = editorRef.current.activeTimeline;
    draftRef.current = { clipId, text, timeline };
    // Kept next to the project at least every second while typing.
    autosaverRef.current.draft({ clipId, text, timeline });
  }, []);
  const flushDraft = useCallback(() => {
    const draft = draftRef.current;
    draftRef.current = null;
    if (!draft) return;
    autosaverRef.current.draft(null);
    const ed = editorRef.current;
    const clip = timelineData(ed.doc, draft.timeline)?.clips.find((c) => c.id === draft.clipId);
    if (!clip || clip.mediaId || draft.text === (clip.text ?? '')) return;
    try {
      ed.apply({ type: 'setClipText', clipId: draft.clipId, text: draft.text }, { author: USER, baseVersion: ed.version, timeline: draft.timeline });
    } catch (err) {
      if (err instanceof CommandError) toast(err.message, true);
      else throw err;
    }
  }, [toast]);
  /**
   * Select a clip (or none), saving any caption text typed for the previous one first.
   * "toggle" adds or removes it (Cmd or Shift click), "replace" selects only it.
   */
  const selectClip = useCallback(
    (id: string | null, mode: 'replace' | 'toggle' = 'replace') => {
      flushDraft();
      setSelectedClipIds((prev) => {
        if (mode === 'toggle' && id) return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
        return id ? [id] : [];
      });
    },
    [flushDraft],
  );
  /** Select exactly these clips (marquee, select all). */
  const selectClips = useCallback(
    (ids: readonly string[], additive = false) => {
      flushDraft();
      setSelectedClipIds((prev) => (additive ? [...prev, ...ids.filter((id) => !prev.includes(id))] : [...ids]));
    },
    [flushDraft],
  );

  /**
   * Grant generation per media path. It goes up whenever access to that file
   * may have changed (a project opened, the file imported, trust forgotten),
   * so the preview gets a new URL and never reuses a failed or stale one.
   */
  const generationsRef = useRef(new Map<string, number>());
  const generationCounter = useRef(0);
  const [sourcesTick, setSourcesTick] = useState(0);
  const bumpGenerations = useCallback((paths: Iterable<string>) => {
    for (const p of paths) generationsRef.current.set(p, (generationCounter.current += 1));
    setSourcesTick((t) => t + 1);
  }, []);

  /** What the preview may load per media path: a versioned URL, or nothing when missing or untrusted. */
  const sourcesFor = useCallback((d: Doc, problems: ReadonlyMap<string, MediaProblem>) => {
    const out = new Map<string, string | null>();
    for (const m of d.media) {
      // (An animation still rendering has no file: the preview shows nothing for it.)
      out.set(m.path, problems.has(m.path) || m.animation?.placeholder ? null : `${stampsRef.current.get(m.path) ?? 'x'}.g${generationsRef.current.get(m.path) ?? 0}`);
    }
    return out;
  }, []);

  // A button clicked with the mouse lets go of focus afterwards, so Space and Enter
  // go back to the editor (play, and so on). Keyboard focus (Tab) still presses buttons. A choice in a
  // dialog keeps it: the editor's keys are off there, and the arrow keys and Enter go on from the choice.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.detail === 0) return; // keyboard-triggered click
      const btn = (e.target as Element | null)?.closest?.('button');
      if (btn && document.activeElement === btn && !btn.matches('.dialog [role=radio]')) btn.blur();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  /**
   * Reversed clips play a reversed preview copy rendered by the main process.
   * By reverseKey: the copy's path when ready, 'pending' while it renders, 'failed'.
   */
  const [reverseState, setReverseState] = useState<ReadonlyMap<string, string>>(new Map());
  /** The request behind each copy, so a copy no longer needed can be released (and its job cancelled). */
  const reverseRequests = useRef(new Map<string, [string, number, number, number]>());
  useEffect(() => {
    const needed = new Set<string>();
    for (const c of doc.clips) {
      if (!c.reverse || !c.mediaId) continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      if (!m || mediaProblems.has(m.path)) continue;
      needed.add(reverseKey(m.path, c.in, c.out));
    }
    // A copy another timeline uses goes on while you look at this one (a long clip takes a minute or more).
    for (const t of allTimelines(doc)) {
      for (const c of t.data.clips) {
        const m = c.reverse && c.mediaId ? doc.media.find((x) => x.id === c.mediaId) : undefined;
        if (m && !mediaProblems.has(m.path)) needed.add(reverseKey(m.path, c.in, c.out));
      }
    }
    // Copies no clip needs any more (trimmed, un-reversed, deleted): release them.
    for (const [key, req] of reverseRequests.current) {
      if (needed.has(key)) continue;
      reverseRequests.current.delete(key);
      void window.cutroom.releaseReverseProxy(...req).catch(() => undefined);
      setReverseState((prev) => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    }
    for (const c of doc.clips) {
      if (!c.reverse || !c.mediaId) continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      if (!m || mediaProblems.has(m.path)) continue;
      const key = reverseKey(m.path, c.in, c.out);
      // (The requests say what is asked for, never the state: right after a release it can still hold the old copy.)
      if (reverseRequests.current.has(key)) continue;
      const req: [string, number, number, number] = [m.path, c.in, c.out, doc.settings.fps];
      reverseRequests.current.set(key, req);
      setReverseState((prev) => new Map(prev).set(key, 'pending'));
      // A released request ends as "no copy": that is not a failure, and never the answer to a newer request.
      const done = (v: string) => {
        if (reverseRequests.current.get(key) === req) setReverseState((prev) => new Map(prev).set(key, v));
      };
      void window.cutroom
        .reverseProxy(...req)
        .then((proxy) => done(proxy ?? 'failed'))
        .catch(() => done('failed'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.clips, doc.timelines, doc.media, mediaProblems]);
  /**
   * Sped-up preview copies (shared/retime.ts): clips faster than 4x or with a speed curve.
   * By retimeKey: the copy's path when ready, 'pending' while it renders, 'failed'. Until it is ready
   * the clip plays the original file, the element's rate following the speed.
   */
  const [retimeState, setRetimeState] = useState<ReadonlyMap<string, string>>(new Map());
  // Audio kit in the preview: ducking envelopes and Enhance voice copies (audioKitPreview.ts). A
  // sped-up copy of a clip with Enhance voice takes its sound from the Enhance voice copy.
  const kitWork = useAudioKitPreview(doc, engine);
  const enhancedCopies = kitWork.enhanced;
  const retimeRequests = useRef(new Map<string, [string, RetimeTiming, number, boolean, boolean, string | null]>());
  /** The shape of each requested copy (curved clips), so a trimmed clip can play its earlier copy. */
  const retimeShapes = useRef(new Map<string, RetimeShape>());
  /** Which copy each clip's key plays, at what frame offset (a trim that only shrank a curved clip keeps its copy). */
  const [retimeServe, setRetimeServe] = useState<ReadonlyMap<string, { key: string; offset: number }>>(new Map());
  useEffect(() => {
    const fps = doc.settings.fps;
    const wanted = new Map<string, [string, RetimeTiming, number, boolean, boolean, string | null]>();
    const serve = new Map<string, { key: string; offset: number }>();
    for (const c of doc.clips) {
      const m = c.mediaId ? doc.media.find((x) => x.id === c.mediaId) : undefined;
      const kind = doc.tracks.find((t) => t.id === c.trackId)?.kind;
      if (!m || mediaProblems.has(m.path) || !needsRetimeCopy(c, m, kind)) continue;
      const soundPath = retimeSoundPath(c, m, enhancedCopies);
      const key = retimeKey(m.path, c, m, kind, fps, soundPath);
      const shape = retimeShape(m.path, c, m, kind, fps, soundPath);
      let reuse: { key: string; offset: number } | null = null;
      if (shape && !retimeRequests.current.has(key)) {
        for (const [pk, ps] of retimeShapes.current) {
          if (retimeState.get(pk) === 'failed' || !retimeRequests.current.has(pk)) continue;
          const offset = retimeOffset(shape, ps);
          if (offset !== null) {
            reuse = { key: pk, offset };
            break;
          }
        }
      }
      if (reuse) {
        wanted.set(reuse.key, retimeRequests.current.get(reuse.key)!);
        serve.set(key, reuse);
        continue;
      }
      wanted.set(key, [m.path, retimeTiming(c), fps, retimeWithSound(c, m, kind), retimeWithPicture(m, kind), soundPath]);
      if (shape) retimeShapes.current.set(key, shape);
      serve.set(key, { key, offset: 0 });
    }
    setRetimeServe((prev) => (JSON.stringify([...prev]) === JSON.stringify([...serve]) ? prev : serve));
    // Copies no clip needs any more (another speed, trimmed, deleted): release them (their jobs stop).
    for (const [key, req] of retimeRequests.current) {
      if (wanted.has(key)) continue;
      retimeRequests.current.delete(key);
      retimeShapes.current.delete(key);
      void window.cutroom.releaseRetimeProxy(...req).catch(() => undefined);
      setRetimeState((prev) => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    }
    for (const [key, req] of wanted) {
      if (retimeRequests.current.has(key)) continue;
      retimeRequests.current.set(key, req);
      setRetimeState((prev) => new Map(prev).set(key, 'pending'));
      const done = (v: string) => setRetimeState((prev) => (retimeRequests.current.get(key) === req ? new Map(prev).set(key, v) : prev));
      void window.cutroom
        .retimeProxy(...req)
        .then((proxy) => done(proxy ?? 'failed'))
        .catch(() => done('failed'));
    }
  }, [doc.clips, doc.media, doc.tracks, doc.settings.fps, mediaProblems, retimeState, enhancedCopies]);
  /** 'pending' or 'failed' for a clip whose sped-up copy is not ready; null otherwise. */
  const retimeStatus = useCallback(
    (clip: Clip): 'pending' | 'failed' | null => {
      const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
      const kind = doc.tracks.find((t) => t.id === clip.trackId)?.kind;
      // (Only pictures show the note: a sound-only copy is waited for silently.)
      if (!m || kind === 'audio' || !needsRetimeCopy(clip, m, kind)) return null;
      const key = retimeKey(m.path, clip, m, kind, doc.settings.fps, retimeSoundPath(clip, m, enhancedCopies));
      const v = retimeState.get(retimeServe.get(key)?.key ?? key);
      return v === undefined || v === 'pending' ? 'pending' : v === 'failed' ? 'failed' : null;
    },
    [doc.media, doc.tracks, doc.settings.fps, retimeState, retimeServe, enhancedCopies],
  );
  const readyProxies = useMemo(() => {
    const out = new Map<string, string>();
    for (const [k, v] of reverseState) if (v !== 'pending' && v !== 'failed') out.set(k, v);
    // Each clip's key gets the copy it plays (its own, or the one it reuses at an offset).
    for (const [k, s] of retimeServe) {
      const v = retimeState.get(s.key);
      if (v !== undefined && v !== 'pending' && v !== 'failed') out.set(k, v);
    }
    return out;
  }, [reverseState, retimeState, retimeServe]);
  const proxyOffsets = useMemo(() => new Map([...retimeServe].filter(([, s]) => s.offset !== 0).map(([k, s]) => [k, s.offset])), [retimeServe]);

  /**
   * Remove background (shared/cutout.ts): the cut-outs the clips need, made by the main
   * process in the background (Tasks). A clip keeps a cut-out it already has whenever that one holds
   * its frames (a trim inside the handles makes nothing new). Until its cut-out is made, the clip
   * shows its whole picture with a note over the preview.
   */
  const [cutoutStates, setCutoutStates] = useState<readonly CutoutState[]>([]);
  const cutoutStatesRef = useRef<readonly CutoutState[]>([]);
  cutoutStatesRef.current = cutoutStates;
  useEffect(() => window.cutroom?.onCutoutStates?.((list) => setCutoutStates(list)), []);
  useEffect(() => {
    if (!window.cutroom?.wantCutouts) return;
    const fps = doc.settings.fps;
    const asks = new Map<string, CutoutAsk>();
    const known = cutoutStatesRef.current.map((x) => x.ask);
    // Every timeline and proposal of the project (an edit on a hidden one, a tab switch or an export of several never drops one).
    for (const tl of allTimelines(doc)) {
      for (const c of tl.data.clips) {
        const m = c.mediaId ? doc.media.find((x) => x.id === c.mediaId) : undefined;
        const kind = tl.data.tracks.find((t) => t.id === c.trackId)?.kind;
        if (!m || mediaProblems.has(m.path) || !wantsCutout(c, m, kind)) continue;
        const a = coveringAsk([...asks.values(), ...known], c, m, fps) ?? cutoutAsk(c, m, fps);
        asks.set(askKey(a), a);
      }
    }
    void window.cutroom
      .wantCutouts([...asks.values()])
      .then((list) => setCutoutStates((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list)))
      .catch(() => undefined);
  }, [doc, mediaProblems]);
  /** Each clip's cut-out state (the made one first), by clip id. */
  const cutoutOf = useMemo(() => {
    const out = new Map<string, CutoutState>();
    const rank = { ready: 5, working: 4, waiting: 3, failed: 2, stopped: 1 } as const;
    for (const c of doc.clips) {
      if (!c.removeBg || !c.mediaId) continue;
      const m = doc.media.find((x) => x.id === c.mediaId);
      if (!m) continue;
      for (const st of cutoutStates) {
        if (!askCovers(st.ask, m.path, doc.settings.fps, c)) continue;
        const cur = out.get(c.id);
        if (!cur || rank[st.status] > rank[cur.status]) out.set(c.id, st);
      }
    }
    return out;
  }, [doc.clips, doc.media, doc.settings.fps, cutoutStates]);
  /** The preview copies the engine plays, by clip id (only made ones). */
  const cutoutCopies = useMemo(() => {
    const out = new Map<string, { preview: string; from: number }>();
    for (const [id, st] of cutoutOf) if (st.status === 'ready' && st.files) out.set(id, { preview: st.files.preview, from: st.ask.from });
    return out;
  }, [cutoutOf]);
  /** 'pending' or 'failed' for a reversed clip whose copy is not ready; null otherwise. */
  const reverseStatus = useCallback(
    (clip: Clip): 'pending' | 'failed' | null => {
      if (!clip.reverse || !clip.mediaId) return null;
      const m = doc.media.find((x) => x.id === clip.mediaId);
      if (!m) return null;
      const v = reverseState.get(reverseKey(m.path, clip.in, clip.out));
      return v === undefined || v === 'pending' ? 'pending' : v === 'failed' ? 'failed' : null;
    },
    [doc.media, reverseState],
  );

  /**
   * HDR footage: the timeline works in SDR, so the main process makes a small SDR
   * copy of each HDR file, one at a time, and the preview shows a loading state for a clip until
   * its file's copy is ready (never the HDR picture). The page only says
   * which video files it wants and in what order (near the playhead first, then the rest of the
   * timeline, then the bin); the main process decides what is HDR (ffprobe) and answers with where
   * each copy is. A file whose identity changed is dropped first, so it gets a new copy.
   */
  const sdrWanted = usePlayheadValue(
    engine,
    (f) => sdrPreviewOrder(doc, f, (path) => mediaProblems.has(path)),
    (list) => list.join('\n'),
  );
  const [sdrUpdate, setSdrUpdateRaw] = useState<SdrPreviewUpdate>({ seq: 0, states: [], summary: { total: 0, ready: 0, failed: 0, etaSec: null, checking: 0 } });
  /** Answers and events can arrive out of order: the later one (by its number) stays. */
  const setSdrUpdate = useCallback((u: SdrPreviewUpdate) => setSdrUpdateRaw((prev) => (u.seq > prev.seq ? u : prev)), []);
  /** For tests: the list asked for last, the list the main process answered last, and its answer. */
  const sdrSeen = useRef({ wanted: '', answered: ' ', update: sdrUpdate });
  sdrSeen.current.wanted = sdrWanted.join('\n');
  sdrSeen.current.update = sdrUpdate;
  useEffect(() => window.cutroom?.onSdrPreviews?.(setSdrUpdate), [setSdrUpdate]);
  const sdrVersions = useRef(new Map<string, string>());
  const sdrAskNo = useRef(0);
  useEffect(() => {
    const ask = window.cutroom?.sdrPreviews;
    if (!ask) return;
    const version = (path: string) => stampsRef.current.get(path) ?? '';
    const changed = new Set(sdrWanted.filter((path) => sdrVersions.current.has(path) && sdrVersions.current.get(path) !== version(path)));
    sdrVersions.current = new Map(sdrWanted.map((path) => [path, version(path)]));
    // Only the newest list counts: an older request still on its way never asks after a newer one.
    const no = (sdrAskNo.current += 1);
    void (async () => {
      if (changed.size) await ask(sdrWanted.filter((path) => !changed.has(path))).catch(() => null);
      if (no !== sdrAskNo.current) return;
      const update = await ask(sdrWanted).catch(() => null);
      if (update && no === sdrAskNo.current) sdrSeen.current.answered = sdrWanted.join('\n');
      if (update) setSdrUpdate(update);
    })();
  }, [sdrWanted, sourcesTick, setSdrUpdate]);
  const sdrStates = useMemo(() => new Map(sdrUpdate.states.map((s) => [s.path, s])), [sdrUpdate]);
  /** What the engine needs, changing only when a copy becomes ready or a file turns out to be HDR (not on progress). */
  const sdrEngineKey = sdrUpdate.states.map((s) => `${s.path}|${s.status === 'ready' ? s.proxy ?? '' : ''}`).join('\n');
  const sdrForEngine = useMemo(() => {
    const ready = new Map<string, string>();
    const hdr = new Set<string>();
    for (const s of sdrUpdate.states) {
      hdr.add(s.path);
      if (s.status === 'ready' && s.proxy) ready.set(s.path, s.proxy);
    }
    return { ready, hdr };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sdrEngineKey]);
  /** For a clip of an HDR file whose copy is not made yet: waiting, or how far it is. */
  const sdrStatus = useCallback(
    (clip: Clip): { status: 'waiting' | 'preparing'; done: number } | null => {
      const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
      const s = m ? sdrStates.get(m.path) : undefined;
      return s && (s.status === 'waiting' || s.status === 'preparing') ? { status: s.status, done: s.done } : null;
    },
    [doc.media, sdrStates],
  );
  const retrySdr = useCallback(() => {
    void window.cutroom?.retrySdrPreviews?.().then(setSdrUpdate).catch(() => undefined);
  }, [setSdrUpdate]);

  /** Clips under the playhead (video tracks), as state that changes only when they do (not on every played frame). */
  const idsUnderPlayhead = usePlayheadValue(
    engine,
    (f) => doc.clips.filter((c) => c.mediaId && f >= visibleStart(c) && f < clipEnd(c) && doc.tracks.find((t) => t.id === c.trackId)?.kind === 'video').map((c) => c.id),
    (ids) => ids.join(' '),
  );
  // The clips themselves as the document has them NOW (the playhead value is kept while the same clips
  // are under it, so an edit to one, like Remove background turned on, was not seen until the playhead moved).
  const clipsUnderPlayhead = useMemo(() => idsUnderPlayhead.map((id) => doc.clips.find((c) => c.id === id)).filter((c): c is NonNullable<typeof c> => Boolean(c)), [idsUnderPlayhead, doc]);

  useEffect(
    () =>
      engine.subscribe((s) => {
        // While playing, the playhead moves outside React (playhead.ts): the timeline's playhead, the
        // timecode and usePlayheadValue read the engine, so the editor is not re-rendered on every frame.
        if (!s.playing) setFrame(s.frame);
        setPlaying(s.playing);
        setRate(s.rate);
      }),
    [engine],
  );

  // A new frame rate (the project popover, an agent, or Undo) keeps the playhead and the marks on
  // the same moment: they are frames, so they move to the new rate like every time in the project.
  const fpsRef = useRef({ editor, fps: doc.settings.fps });
  useEffect(() => {
    const was = fpsRef.current;
    fpsRef.current = { editor, fps: doc.settings.fps };
    if (was.editor !== editor || was.fps === doc.settings.fps) return;
    const c = (f: number) => convertFrames(f, was.fps, doc.settings.fps);
    // (After the engine has the converted project, so the new time is inside it.)
    const target = c(engine.currentFrame);
    requestAnimationFrame(() => engine.seek(target));
    setMarks((m) => ({ in: m.in === null ? null : c(m.in), out: m.out === null ? null : c(m.out) }));
    // The timeline keeps its scale in seconds (zoom is pixels per frame): twice the frames, half the pixels each.
    const scale = exactFps(was.fps) / exactFps(doc.settings.fps);
    timelineViews.scaleZoom(scale, clampZoom);
    setZoom((z) => clampZoom(z * scale));
  }, [editor, doc.settings.fps, engine, timelineViews]);

  const duration = timelineDuration(doc);
  // Clips that were deleted (by undo, an agent, ...) drop out of the selection.
  const selection = useMemo(() => selectedClipIds.filter((id) => doc.clips.some((c) => c.id === id)), [selectedClipIds, doc.clips]);
  const selectedClipId = selection.at(-1) ?? null;
  const primaryRef = useRef(selectedClipId);
  primaryRef.current = selectedClipId;
  const selectedClip = doc.clips.find((c) => c.id === selectedClipId) ?? null;
  // The name is the file's name; before a new project's file is made, the name it will get.
  const projectName = projectPath ? projectNameFromPath(projectPath) : doc.settings.name || UNTITLED;

  useEffect(() => {
    // On Home no project is open: the window is just Cutroom.
    window.cutroom?.setTitle(homeMode ? 'Cutroom' : `${projectName} - Cutroom`);
  }, [projectName, homeMode]);
  const projectNameRef = useRef(projectName);
  projectNameRef.current = projectName;

  // ---- actions ----

  /** Turn probe results from the main process into one import command. */
  const addImported = useCallback(
    async (results: ProbeResult[]) => {
      if (results.length === 0) return;
      // A new project is named after the first video imported into it, once. The
      // name is part of the import (one undo step); "Trip 2" when another project is called "Trip".
      const wanted = autoProjectName(editorRef.current.doc, results.flatMap((r) => (r.ok && r.kind ? [{ kind: r.kind, name: r.name ?? basename(r.path) }] : [])));
      const name = wanted ? (await window.cutroom.freeProjectName(wanted).catch(() => ({ name: '' }))).name : '';
      const ed = editorRef.current;
      const commands: CommandBody[] = [];
      // The first video sets the project's size and frame rate (its display size,
      // so upright phone footage makes a 9:16 project). Audio never locks the size.
      const firstVideo = results.find((r) => r.ok && r.kind === 'video' && r.probe?.width);
      // (Sound placed on the timeline first does not count: the size follows the first video.)
      if (firstVideo?.probe && !ed.doc.media.some((m) => m.kind === 'video')) {
        const p = firstVideo.probe;
        // Projects are at most 8K on a side: larger footage keeps its shape, fitted inside.
        const k = Math.min(1, LIMITS.maxProjectSize / Math.max(p.width!, p.height!));
        const even = (v: number) => Math.max(LIMITS.minSize, Math.round((v * k) / 2) * 2);
        // A size picked for this new project stays; the video still sets the frame rate.
        const picked = Boolean(ed.doc.settings.sizePicked);
        commands.push({
          type: 'setSettings',
          settings: {
            ...(picked ? {} : { width: k < 1 ? even(p.width!) : p.width!, height: k < 1 ? even(p.height!) : p.height! }),
            fps: p.fps && p.fps >= LIMITS.minFps && p.fps <= LIMITS.maxFps ? p.fps : 30,
            // (Still unnamed after the wait for the name: nobody named it meanwhile.)
            ...(name && ed.doc.settings.autoName ? { name } : {}),
          },
        });
      }
      const again: string[] = [];
      for (const r of results) {
        if (!r.ok || !r.kind || !r.probe) {
          toast(`Could not import ${r.name ?? basename(r.path)}: ${r.error ?? 'unknown error'}`, true);
          continue;
        }
        if (r.stamp) stampsRef.current.set(r.path, r.stamp);
        // Importing a file the project already has (for example one marked missing
        // or not trusted) makes it available again instead of adding a second row.
        // (A template's own file is not listed in Media: one you import is added, so you see it there.)
        if (ed.doc.media.some((m) => m.path === r.path && (!m.fromTemplate || problemsRef.current.has(r.path)))) {
          again.push(r.name ?? basename(r.path));
          continue;
        }
        const media: MediaItem = {
          id: newId('media'),
          path: r.path,
          name: r.name ?? basename(r.path),
          kind: r.kind,
          probe: r.probe,
          proxy: null,
        };
        commands.push({ type: 'addMedia', media });
      }
      // A file you import is readable now, even if a project had it marked missing or untrusted.
      const okPaths = new Set(results.filter((r) => r.ok).map((r) => r.path));
      if (okPaths.size > 0) {
        setMediaProblems((prev) => {
          if (![...okPaths].some((p) => prev.has(p))) return prev;
          const next = new Map(prev);
          for (const p of okPaths) next.delete(p);
          return next;
        });
        // A new grant: new URLs for these files.
        bumpGenerations(okPaths);
      }
      if (again.length > 0) {
        toast(`${again.join(', ')} ${again.length > 1 ? 'are' : 'is'} available again.`);
      }
      const added = commands.filter((c) => c.type === 'addMedia').length;
      if (added === 0) return;
      // An empty timeline gets the new files straight away, in import order from 0
      // (videos on the first video track, sound on the first audio track). One undo step.
      const settingsCmd = commands.find((c): c is Extract<CommandBody, { type: 'setSettings' }> => c.type === 'setSettings');
      const fps = settingsCmd?.settings.fps ?? ed.doc.settings.fps;
      const newMedia = commands.flatMap((c) => (c.type === 'addMedia' ? [c.media] : []));
      const placed = placeOnEmptyTimeline(ed.doc, newMedia, (m) => defaultLength(m, fps));
      commands.push(...placed);
      const label = `Imported ${added} file${added > 1 ? 's' : ''}${placed.length ? ' to the timeline' : ''}`;
      const ok = dispatch(commands.length === 1 ? commands[0] : { type: 'batch', label, commands });
      if (ok) toast(`${label}.`);
    },
    [dispatch, toast, bumpGenerations],
  );

  const importViaDialog = useCallback(async () => {
    await addImported(await window.cutroom.importViaDialog());
  }, [addImported]);

  /** Put files in slots of the project's template (core/slots.ts). One undo step. */
  const fillSlots = useCallback(
    (clipIds: readonly string[], mediaIds: readonly string[]): boolean => {
      const d = editorRef.current.doc;
      const fills = planFills(d, clipIds, mediaIds, () => newId('clip'));
      if (!fills.length || !dispatch({ type: 'fillSlots', fills })) return false;
      if (clipIds.length === 1) selectClip(clipIds[0]);
      return true;
    },
    [dispatch],
  );

  /** Add a media item to a track at a frame, or at the end of the first fitting track. */
  /** Audio kit: add a bundled sound effect at a frame (the playhead by default), on a free audio track. */
  const addSoundEffect = useCallback(
    async (name: string, trackId?: string, atFrame?: number) => {
      const ask = () => window.cutroom?.audioKit?.addSoundEffect(name).catch(() => null);
      let r = await ask();
      // A new project without its folder yet: write it first (that makes the folder), then copy the
      // sound into its media/sfx. The project never points at Cutroom's own copy of the sound.
      if (r && !r.ok && r.error === 'noFolder') {
        await autosaverRef.current.flush();
        r = await ask();
      }
      const at = atFrame ?? engine.currentFrame;
      const plan = r ? soundEffectCommands(editorRef.current.doc, r, at, trackId) : null;
      if (!r || !plan) {
        toast(r && !r.ok && r.error && r.error !== 'noFolder' ? r.error : AUDIO_KIT.couldNotAdd, true);
        return;
      }
      if (r.stamp) stampsRef.current.set(r.path, r.stamp);
      bumpGenerations(new Set([r.path]));
      if (dispatch({ type: 'batch', label: plan.label, commands: plan.commands })) selectClip(plan.clipId);
    },
    [bumpGenerations, dispatch, engine, toast],
  );

  const addMediaToTimeline = useCallback(
    (mediaId: string | readonly string[], trackId?: string, atFrame?: number, slotClipId?: string) => {
      const ids = typeof mediaId === 'string' ? [mediaId] : mediaId;
      // A sound effect dragged from its panel (its id says so): copied into the project, then placed.
      if (ids.length === 1 && ids[0].startsWith('sfx:')) {
        void addSoundEffect(ids[0].slice(4), trackId, atFrame);
        return;
      }
      const d = editorRef.current.doc;
      // "Add to timeline" appends to the end of the track. A drop goes exactly where it was
      // dropped; on a spot that is taken it goes right after the clip it was dropped on, and the
      // later clips on that track move right to make room (their linked audio and their captions
      // follow them: the core's rules for a moved picture). Several files go in the list's order,
      // one after the other. One undo step, nothing refused (mediaActions.ts).
      // Dropped on a template's slot: it goes in the slot (a run of fast cuts: in all of them).
      const slot = slotClipId ? projectSlots(d).find((s) => s.clipIds.includes(slotClipId)) : undefined;
      if (slot) {
        fillSlots(slot.clipIds, ids);
        return;
      }
      const plan = addMediaPlan(d, ids, { trackId, atFrame });
      if (!plan) return;
      const first = plan.media[0];
      const insert = plan.insert;
      const label =
        plan.media.length > 1
          ? MEDIA.addedLine(plan.media.length)
          : insert
            ? TOASTS.insertedAfter(first.name, insert.after.mediaId ? `"${clipName(d, insert.after)}"` : clipName(d, insert.after), insert.moved)
            : `Added "${first.name}" to the timeline`;
      if (!dispatch(plan.commands.length === 1 ? plan.commands[0] : { type: 'batch', label, commands: plan.commands })) return;
      if (plan.clipIds.length === 1) selectClip(plan.clipIds[0]);
      else {
        flushDraft();
        setSelectedClipIds(plan.clipIds);
      }
    },
    [addSoundEffect, dispatch, fillSlots, flushDraft],
  );

  /** A step's Undo in its toast: it undoes that step, never whatever is newest by then. */
  const undoStepRef = useRef<(entry: HistoryEntry) => void>(() => undefined);
  /**
   * Remove files from the project (the Media panel's menu and Delete key). The files on disk are
   * never touched. A file a clip on any timeline still uses stays, and a toast says which timelines
   * use it and how many clips; the others go in one undo step.
   */
  const removeMediaFiles = useCallback(
    (ids: readonly string[]) => {
      flushDraft();
      const plan = removeMediaPlan(editorRef.current.doc, ids, MEDIA.removedLine);
      if (plan.command && dispatch(plan.command)) {
        const entry = editorRef.current.history.at(-1)!;
        toast(MEDIA.removed(plan.removed.map((m) => m.name)), false, { label: MEDIA.undo, testId: 'toast-undo-media', run: () => undoStepRef.current(entry) });
      }
      if (plan.kept.length) toast(MEDIA.kept(plan.kept.map((k) => k.why)), true);
    },
    [dispatch, flushDraft, toast],
  );

  const addTrack = useCallback(
    (kind: TrackKind) => {
      const d = editorRef.current.doc;
      dispatch({
        type: 'addTrack',
        track: { id: newId('track'), name: nextTrackName(d.tracks, kind), kind, autoName: true },
        index: insertIndexFor(d.tracks, kind),
      });
    },
    [dispatch],
  );

  /**
   * Add a text clip at the playhead: "captions" (subtitles) on the selected or
   * first captions track, "text" (titles, free text) on the text track nearest
   * the selected clip. A track is made when there is none.
   */
  const addTextClip = useCallback((kind: 'captions' | 'text', onTrack?: string, extra?: { text: string; label: string; what: string; commands(clipId: string): CommandBody[] }) => {
    const d = editorRef.current.doc;
    const commands: CommandBody[] = [];
    const selectedTrack = d.tracks.find((t) => t.id === d.clips.find((c) => c.id === selectedClipId)?.trackId);
    const from = selectedTrack ? d.tracks.indexOf(selectedTrack) : 0;
    // A caption typed by hand on a Captions track (its menu): that track.
    const asked = onTrack ? d.tracks.find((t) => t.id === onTrack && t.kind === kind) : undefined;
    const nearest = asked ?? d.tracks
      .map((t, i) => ({ t, dist: Math.abs(i - from) }))
      .filter((x) => x.t.kind === kind)
      .sort((a, b) => a.dist - b.dist)[0]?.t;
    let track = nearest;
    if (!track) {
      track = { id: newId('track'), name: nextTrackName(d.tracks, kind), kind, autoName: true };
      commands.push({ type: 'addTrack', track, index: insertIndexFor(d.tracks, kind) });
    }
    const length = Math.round(d.settings.fps * 3);
    const wanted = engine.currentFrame;
    // If the playhead spot is taken, use the nearest free gap and say where it went.
    const start = nearestFreeStart(
      d.clips.filter((c) => c.trackId === track!.id),
      wanted,
      length,
    );
    const clipId = newId('clip');
    // A project made from a template starts new text and captions in its house style.
    const house = extra ? {} : houseText(d, kind);
    // Safe zones: in a 9:16 project made for a platform, a new caption or title starts inside its safe area.
    const safe = extra ? null : safeTextTransform(d.settings, kind);
    commands.push({ type: 'addClip', clip: { id: clipId, trackId: track.id, mediaId: null, text: extra?.text ?? (kind === 'text' ? 'Text' : 'Caption'), start, in: 0, out: length, ...house, ...(safe ? { transform: safe } : {}) } });
    // A shape or a counter is a text clip with one more command (one undo step).
    if (extra) commands.push(...extra.commands(clipId));
    if (dispatch(commands.length === 1 ? commands[0] : { type: 'batch', label: extra?.label ?? (kind === 'text' ? 'Added text' : 'Added a caption'), commands })) {
      selectClip(clipId);
      if (start !== wanted) {
        toast(`The playhead spot on "${track.name}" was taken, so the ${extra?.what ?? (kind === 'text' ? 'text' : 'caption')} went to ${formatTimecode(start, d.settings.fps)}.`);
      }
    }
  }, [dispatch, engine, selectedClipId, selectClip, toast]);
  const addCaption = useCallback((onTrack?: string) => addTextClip('captions', onTrack), [addTextClip]);
  const addText = useCallback(() => addTextClip('text'), [addTextClip]);
  /** An arrow (change its kind in Animation) and a counter, at the playhead, as text clips are added. */
  const addShape = useCallback(
    () => addTextClip('text', undefined, { text: 'Arrow', label: 'Added a shape', what: 'shape', commands: (id) => [{ type: 'setShape', clipId: id, shape: defaultShape('arrow', editorRef.current.doc.settings.height) }, { type: 'setTextAnimation', clipId: id, animation: { in: { preset: 'wipe', length: defaultAnimLength(editorRef.current.doc.settings.fps, 'in') } } }] }),
    [addTextClip],
  );
  const addCounter = useCallback(
    () => addTextClip('text', undefined, { text: '{n}', label: 'Added a counter', what: 'counter', commands: (id) => [{ type: 'setCounter', clipId: id, counter: { from: 0, to: 10000 } }] }),
    [addTextClip],
  );
  /** The seamless loop over half a second, one undo step; the toast says what the first and last frames show. */
  const makeLoop = useCallback(() => {
    const d = editorRef.current.doc;
    let plan;
    try {
      plan = planSeamlessLoop(d, Math.round(d.settings.fps / 2), (k) => newId(k));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      return;
    }
    if (!dispatch({ type: 'batch', label: 'Made a seamless loop', commands: plan.commands })) return;
    const check = checkLoop(editorRef.current.doc);
    toast(check.continuous ? LOOP.done(framesToSeconds(plan.length, d.settings.fps).toFixed(2)) : LOOP.notContinuous);
    selectClip(plan.copyId);
  }, [dispatch, selectClip, toast]);

  /**
   * S: split at the playhead. With clips selected, only the selected clips under
   * the playhead; with none selected, every clip there. A toast says what was split.
   */
  const split = useCallback(() => {
    const d = editorRef.current.doc;
    const at = engine.currentFrame;
    const inside = (c: Clip) => at > c.start && at < clipEnd(c);
    const selected = d.clips.filter((c) => selection.includes(c.id));
    const targets = selected.length ? selected.filter(inside) : d.clips.filter(inside);
    if (targets.length === 0) {
      toast(selected.length ? 'The selected clip is not under the playhead. Move the playhead into it, or press Escape to split everything there.' : 'Put the playhead inside a clip to split it.');
      return;
    }
    const commands: CommandBody[] = targets.map((c) => ({ type: 'splitClip', clipId: c.id, at, newClipId: newId('clip') }));
    if (dispatch(commands.length === 1 ? commands[0] : { type: 'batch', label: `Split ${commands.length} clips`, commands })) {
      const name = (c: Clip) => (c.mediaId ? `"${d.media.find((m) => m.id === c.mediaId)?.name ?? 'clip'}"` : `"${(c.text ?? '').slice(0, 24)}"`);
      toast(targets.length === 1 ? `Split ${name(targets[0])} at ${formatTimecode(at, d.settings.fps)}.` : `Split ${targets.length} clips at ${formatTimecode(at, d.settings.fps)}.`);
    }
  }, [dispatch, engine, selection, toast]);

  /**
   * Delete the selected clip. From the keyboard, selection and focus move to the
   * next clip on the same track (or the previous one when it was the last), so
   * you can keep going without the mouse.
   */
  /** With part of the video marked, Delete cuts that part out instead (set once it is defined below); true when it did. */
  const deletePartRef = useRef<() => boolean>(() => false);
  const deleteSelected = useCallback(
    (fromKeyboard = false) => {
      if (deletePartRef.current()) return;
      if (selection.length > 1) {
        const commands: CommandBody[] = selection.map((clipId) => ({ type: 'deleteClip', clipId }));
        if (dispatch({ type: 'batch', label: `Deleted ${commands.length} clips`, commands })) selectClip(null);
        return;
      }
      let target: string | null = selectedClipId;
      if (!target && fromKeyboard) {
        // Nothing selected, but a clip has keyboard focus (after an undo, for example): delete that one.
        target = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-testid=clip]')?.dataset.clipId ?? null;
        if (!target) {
          toast(TOASTS.selectToDelete);
          return;
        }
      }
      if (!target) return;
      const clipId = target;
      const clips = editorRef.current.doc.clips;
      const gone = clips.find((c) => c.id === clipId);
      const track = gone ? clips.filter((c) => c.trackId === gone.trackId).sort((a, b) => a.start - b.start) : [];
      const i = track.findIndex((c) => c.id === clipId);
      const neighbour = track[i + 1] ?? track[i - 1] ?? null;
      if (!dispatch({ type: 'deleteClip', clipId: clipId })) return;
      if (fromKeyboard && neighbour) {
        selectClip(neighbour.id);
        requestAnimationFrame(() =>
          document.querySelector<HTMLElement>(`[data-testid=clip][data-clip-id="${neighbour.id}"]`)?.focus(),
        );
      } else {
        selectClip(null);
      }
    },
    [dispatch, selectedClipId, selection, selectClip, toast],
  );

  /** Delete the selection and close the gaps it leaves (Shift+Delete). */
  const rippleDeleteSelected = useCallback(() => {
    if (deletePartRef.current()) return;
    if (selection.length === 0) return;
    if (dispatch({ type: 'rippleDelete', clipIds: [...selection] })) selectClip(null);
  }, [dispatch, selection, selectClip]);

  /**
   * Cmd+Shift+Left/Right: the selected clips (of one track) go before the clip on their left, or
   * after the clip on their right. The same command as a drag onto that clip.
   */
  const moveSelectedBeside = useCallback(
    (side: 'before' | 'after') => {
      const d = editorRef.current.doc;
      const ids = new Set(selection);
      // Separate audio and captions selected with their picture follow it.
      const picked = d.clips.filter((c) => ids.has(c.id) && !(c.linkedTo && ids.has(c.linkedTo)) && !(c.caption && ids.has(c.caption.clip)));
      if (picked.length === 0) return;
      const others = d.clips.filter((c) => c.trackId === picked[0].trackId && !ids.has(c.id)).sort((a, b) => a.start - b.start);
      const first = Math.min(...picked.map((c) => c.start));
      const last = Math.max(...picked.map((c) => c.start));
      const target = side === 'before' ? others.filter((c) => c.start < first).pop() : others.find((c) => c.start > last);
      // Nothing on that side: the clips are first (or last) already.
      if (!target) return;
      dispatch({ type: 'insertClips', clipIds: [...selection], targetId: target.id, side });
    },
    [dispatch, selection],
  );

  /** Clips copied with Cmd+C (inside Cutroom), earliest first. */
  const clipboardRef = useRef<Omit<Clip, 'editedBy'>[]>([]);
  const copySelected = useCallback(() => {
    const d = editorRef.current.doc;
    const clips = d.clips.filter((c) => selection.includes(c.id)).sort((a, b) => a.start - b.start);
    if (clips.length === 0) return false;
    clipboardRef.current = clips.map(({ editedBy: _by, ...rest }) => rest);
    toast(`Copied ${clips.length} clip${clips.length > 1 ? 's' : ''}.`);
    return true;
  }, [selection, toast]);

  /**
   * Add copies of clips shifted by `offset` frames, on the same tracks, as one
   * undo step; the copies become the selection. Returns false if refused.
   */
  const placeCopies = useCallback(
    (clips: readonly Omit<Clip, 'editedBy'>[], offset: number, label: string) => {
      const d = editorRef.current.doc;
      const usable = clips.filter((c) => d.tracks.some((t) => t.id === c.trackId) && (!c.mediaId || d.media.some((m) => m.id === c.mediaId)));
      if (usable.length === 0) {
        toast(TOASTS.pasteNothing, true);
        return false;
      }
      // The asked spot, or the nearest free one after it (the clips keep their spacing).
      const at = freeOffset(d, usable, offset);
      const ids = new Map(usable.map((c) => [c.id, newId('clip')]));
      // A copied sound stays linked only to the copy of its picture (when that was copied too).
      // Edits on part of a clip are copied as edits of the copies' own (new ids).
      const copies = freshRangeIds(usable, newId).map(({ linkedTo, ...c }) => ({ ...c, id: ids.get(c.id)!, start: c.start + at, ...(linkedTo && ids.has(linkedTo) ? { linkedTo: ids.get(linkedTo)! } : {}) }));
      const ok = dispatch(
        copies.length === 1 ? { type: 'addClip', clip: copies[0] } : { type: 'batch', label, commands: copies.map((clip) => ({ type: 'addClip' as const, clip })) },
      );
      if (ok) {
        selectClips(copies.map((c) => c.id));
        if (at !== offset) toast(`That spot was taken, so the clips went to ${formatTimecode(copies[0].start, d.settings.fps)}.`);
      }
      return ok;
    },
    [dispatch, selectClips, toast],
  );

  /** Paste at the playhead: the earliest copied clip starts there. */
  const paste = useCallback(() => {
    const clips = clipboardRef.current;
    if (clips.length === 0) return;
    placeCopies(clips, engine.currentFrame - clips[0].start, `Pasted ${clips.length} clip${clips.length > 1 ? 's' : ''}`);
  }, [engine, placeCopies]);

  /**
   * Duplicate the selection onto new tracks: one new track of the same kind
   * right above each source track, with copies at the same times (one undo step).
   */
  const duplicateSelected = useCallback(() => {
    const ed = editorRef.current;
    const body = duplicateToNewTracks(ed.doc, selection);
    if (!body || body.type !== 'batch') return;
    const copies = body.commands.flatMap((c) => (c.type === 'addClip' ? [c.clip.id] : []));
    if (dispatch(body)) {
      selectClips(copies);
      // Keyboard focus follows the copy, so the next key acts on it.
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid=clip][data-clip-id="${copies.at(-1)}"]`)?.focus({ preventScroll: false }));
    }
  }, [dispatch, selection, selectClips]);

  const selectAll = useCallback(() => selectClips(editorRef.current.doc.clips.map((c) => c.id)), [selectClips]);

  /**
   * After undo or redo, keyboard focus stays useful: if it was on a clip that is
   * gone (or nowhere), it moves to the selected clip, or else to the timeline's tab stop.
   */
  const refocusAfterHistory = useCallback(() => {
    requestAnimationFrame(() => {
      const active = document.activeElement as HTMLElement | null;
      const lost = !active || active === document.body || !active.isConnected;
      const onClip = active?.closest('[data-testid=clip]');
      if (!lost && !onClip) return; // typing somewhere else: leave it
      const target =
        document.querySelector<HTMLElement>('[data-testid=clip][aria-selected=true]') ?? document.querySelector<HTMLElement>('[data-testid=clip][tabindex="0"]');
      if (target && target !== active) target.focus({ preventScroll: true });
    });
  }, []);

  const undo = useCallback(() => {
    const ed = editorRef.current;
    const entry = ed.undo({ author: USER, baseVersion: ed.version });
    if (!entry) toast('Nothing to undo.');
    else refocusAfterHistory();
  }, [toast, refocusAfterHistory]);

  const redo = useCallback(() => {
    const ed = editorRef.current;
    const entry = ed.redo({ author: USER, baseVersion: ed.version });
    if (!entry) toast('Nothing to redo.');
    else refocusAfterHistory();
  }, [toast, refocusAfterHistory]);

  const resetSession = useCallback(
    (
      next: Editor,
      path: string | null,
      token: string,
      problems: ReadonlyMap<string, MediaProblem> = new Map(),
      stamps: Record<string, string> = {},
    ) => {
      // A new session starts clean: no media elements, toasts or drafts from the last one.
      engine.reset();
      draftRef.current = null;
      closingRef.current = false;
      // (At once, so what runs right after this, like files dropped on Home, works on the new project.)
      editorRef.current = next;
      // Autosave follows the new project; a new one gets its file at once. No token: Home (nothing to save).
      if (token) autosaverRef.current.begin(next, token, { writeNow: path === null });
      else autosaverRef.current.end();
      stampsRef.current = new Map(Object.entries(stamps));
      // Opening a project is a new grant decision for every file in it: new URLs for all,
      // so a URL that failed before (or loaded before a trust change) is never reused.
      bumpGenerations(next.doc.media.map((m) => m.path));
      setToasts([]);
      setEditor(next);
      setProjectPath(path);
      setSelectedClipIds([]);
      setMarks({ in: null, out: null });
      // Ask again, also for a clip the last project had too (a copy of it): grants are per session.
      for (const req of reverseRequests.current.values()) void window.cutroom.releaseReverseProxy(...req).catch(() => undefined);
      reverseRequests.current.clear();
      setReverseState(new Map());
      setSelectedCommentId(null);
      setMediaProblems(problems);
      // A project made from a template captions in its template's style by default.
      setAutoChoices((c) => ({ ...c, preset: houseText(next.doc, 'captions').style ? TEMPLATE_PRESET : c.preset === TEMPLATE_PRESET ? DEFAULT_AUTO_CHOICES.preset : c.preset }));
      engine.setSources(sourcesFor(next.doc, problems));
      engine.load(next.doc);
      engine.seek(0);
    },
    [engine, bumpGenerations, sourcesFor],
  );

  /**
   * Forget all trust. Main drops every read grant, so the open project's media
   * stops here too: each file is marked not trusted (its elements and sources
   * go away) and gets a new generation, so a later grant never reuses an old URL.
   */
  const forgetTrust = useCallback(async () => {
    await window.cutroom.forgetTrust();
    setReverseState(new Map()); // the reversed copies' grants were forgotten too
    const paths = editorRef.current.doc.media.map((m) => m.path);
    setMediaProblems((prev) => {
      const next = new Map(prev);
      for (const p of paths) if (next.get(p) !== 'missing') next.set(p, 'untrusted');
      return next;
    });
    bumpGenerations(paths);
  }, [bumpGenerations]);

  /**
   * Before another project opens or a new one starts, this one's latest changes (typed caption
   * text too) are written (nothing is asked). Only when that write fails does a
   * question come up, since going on would lose them: save somewhere else, don't save, or stay.
   */
  const [leaveAsk, setLeaveAsk] = useState<{ reason: string; go: () => void; stay?: () => void } | null>(null);
  const saveThenLeave = useCallback(
    async (go: () => void, stay?: () => void) => {
      flushDraft();
      if (await autosaverRef.current.flush()) go();
      else setLeaveAsk({ reason: autosaverRef.current.status.message || 'Your latest changes could not be written.', go, stay });
    },
    [flushDraft],
  );

  /**
   * Rename from the titlebar: one undo step under your name; the file, and its own
   * folder in the projects folder, follow at once. A name another project has gets a number
   * ("Trip 2"). Returns what to say when the name can't be used, else null.
   */
  const renameProject = useCallback(
    async (raw: string): Promise<string | null> => {
      const clean = safeProjectName(raw);
      if (!clean) {
        toast(PROJECT.nameEmpty);
        return PROJECT.nameEmpty;
      }
      if (clean === projectNameRef.current) return null;
      const { name: free, clash } = await window.cutroom.freeProjectName(clean).catch(() => ({ name: '', clash: null }));
      if (!free) {
        toast(PROJECT.nameEmpty);
        return PROJECT.nameEmpty;
      }
      if (free !== editorRef.current.doc.settings.name && !dispatch({ type: 'setSettings', settings: { name: free } })) return null;
      void autosaverRef.current.flush();
      if (free !== clean) toast(clash === 'project' ? PROJECT.nameTaken(clean, free) : PROJECT.folderTaken(clean, free));
      return null;
    },
    [dispatch, toast],
  );

  /** Cmd+S: write now (quietly; the project saves itself anyway). */
  const saveNow = useCallback(async () => {
    flushDraft();
    await autosaverRef.current.flush();
  }, [flushDraft]);

  /** Save a copy elsewhere (a dialog); you keep working on this project. */
  const saveCopy = useCallback(async () => {
    flushDraft();
    try {
      const path = await window.cutroom.saveCopy(editorRef.current.toFile());
      if (path) toast(`Saved a copy as ${basename(path)}.`);
    } catch (err) {
      setErrorDialog({ title: "Couldn't save a copy", text: errorText(err) });
    }
  }, [flushDraft, toast]);

  /** The project can't be saved where it is: pick a new place and keep working there. */
  const saveElsewhere = useCallback(async (): Promise<boolean> => {
    flushDraft();
    const ed = editorRef.current;
    const token = autosaverRef.current.projectToken;
    // What is written there is the project as it is now; changes made while the dialog is open come after.
    const version = ed.version;
    const r = await window.cutroom.saveElsewhere(token, ed.toFile()).catch((err): SaveResult => ({ ok: false, problem: 'other', message: errorText(err) }));
    if (!r) return false;
    if (!r.ok) {
      if (r.problem !== 'closed') toast(r.message, true);
      return false;
    }
    if (editorRef.current === ed) {
      setProjectPath(r.path);
      // Changes made while the dialog was open are written there next.
      autosaverRef.current.savedElsewhere(version);
    }
    toast(`Saved as ${basename(r.path)}. Cutroom keeps saving it there.`);
    return true;
  }, [flushDraft, toast]);

  /**
   * Open a project (the dialog), or `pending`: the file double-clicked or named on the command line.
   * The project open now keeps saving while the file is picked and read (and its media trusted);
   * then its last changes are written, and only then does the window switch.
   */
  /**
   * Switch to a project the main process has read (Open project, Home, a new project from a template,
   * a template itself): this one's last changes are written first, then the window switches.
   */
  const switchTo = useCallback(async (opened: OpenedProject): Promise<boolean> => {
    const go = await new Promise<boolean>((resolve) => void saveThenLeave(() => resolve(true), () => resolve(false)));
    if (!go) {
      await window.cutroom.cancelOpen(opened.switchId);
      return false;
    }
    // From here on, a script an agent read from this project is refused (it would land nowhere).
    closingRef.current = true;
    const token = await window.cutroom.switchProject(opened.switchId).catch(() => null);
    if (!token) {
      closingRef.current = false;
      setErrorDialog({ title: "Couldn't open this project", text: 'Something else was opened meanwhile. Try again.' });
      return false;
    }
    const problems = new Map<string, MediaProblem>();
    for (const p of opened.missing) problems.set(p, 'missing');
    for (const p of opened.untrusted) problems.set(p, 'untrusted');
    // The main process already validated the file; the Editor checks it again before using it.
    const next = new Editor(opened.file);
    resetSession(next, opened.path, token, problems, opened.stamps);
    if (opened.restored) toast(opened.restored, 'warning');
    // Caption text that was being typed when Cutroom stopped: put back, as your change.
    if (opened.draft) {
      try {
        next.apply({ type: 'setClipText', clipId: opened.draft.clipId, text: opened.draft.text }, { author: USER, baseVersion: next.version, ...(opened.draft.timeline ? { timeline: opened.draft.timeline } : {}) });
        toast(TOASTS.draftRestored);
      } catch {
        // The clip can't take it any more: nothing to put back.
      }
      void window.cutroom.saveDraft(token, null);
    }
    if (opened.untrusted.length) {
      const n = opened.untrusted.length;
      toast(n === 1 ? '1 media file was not loaded because you chose not to trust it.' : `${n} media files were not loaded because you chose not to trust them.`, 'warning');
    }
    if (opened.missing.length) {
      const n = opened.missing.length;
      toast(`${n === 1 ? '1 media file is' : `${n} media files are`} missing: ${opened.missing.map(basename).join(', ')}. Find the file and import it again to use it.`, 'warning');
    }
    if (!opened.untrusted.length && !opened.missing.length && !opened.restored) toast(`Opened ${basename(opened.path)}.`);
    // A project is open: Home goes.
    setHomeMode(null);
    return true;
  }, [saveThenLeave, resetSession, toast]);

  /** Read the project a ticket names (lock, read, trust prompt), then switch to it. `onError`: who hears why it failed (default: a dialog). */
  const openTicket = useCallback(
    async (ticket: string, onError?: (text: string) => void): Promise<boolean> => {
      let opened;
      try {
        opened = await window.cutroom.openProject(ticket);
      } catch (err) {
        if (onError) onError(errorText(err));
        else setErrorDialog({ title: "Couldn't open this project", text: errorText(err) });
        return false;
      }
      if (!opened) return false;
      return switchTo(opened);
    },
    [switchTo],
  );

  const open = useCallback(async (pending = false): Promise<boolean> => {
    const ticket = await window.cutroom.pickProject(pending).catch(() => null);
    // Back from the file dialog: the titlebar's project button no longer holds the focus, so
    // Space plays instead of opening its menu again.
    const focused = document.activeElement;
    if (focused instanceof HTMLButtonElement && focused.closest('.titlebar')) focused.blur();
    if (!ticket) return false;
    return openTicket(ticket);
  }, [openTicket]);

  /**
   * A new, empty project ("Untitled"): its file is made at once. At a size
   * picked on Home or in the New project picker ("auto": the first video sets it, as before), and
   * with a name an agent gave.
   */
  const startNew = useCallback(async (made?: NewProject, options: { size?: NewProjectSize; name?: string } = {}) => {
    // (Agents' scripts for the project closing now are refused; see closingRef.)
    closingRef.current = true;
    try {
      const p = made ?? (await window.cutroom.newProject());
      const file = newProjectFile(p.name);
      const preset = sizePreset(options.size);
      // A picked size is kept in the file (sizePicked): the first video then sets only the frame rate.
      if (preset.width && preset.height) file.doc.settings = { ...file.doc.settings, width: preset.width, height: preset.height, sizePicked: true };
      if (options.name) {
        const named = safeProjectName(options.name);
        if (named) {
          file.doc.settings = { ...file.doc.settings, name: named };
          delete file.doc.settings.autoName;
        }
      }
      resetSession(new Editor(file), null, p.token);
      setHomeMode(null);
    } finally {
      closingRef.current = false;
    }
  }, [resetSession]);

  /** Start a new project at a size (Home, the picker, an agent): the open one's changes are written first. */
  const newProjectAt = useCallback(
    (size: NewProjectSize, then?: () => void) => {
      void saveThenLeave(() =>
        void startNew(undefined, { size })
          .then(then)
          .catch((err) => setErrorDialog({ title: "Couldn't start a new project", text: errorText(err) })),
      );
    },
    [saveThenLeave, startNew],
  );

  /** Cmd+N, File > New Project, the project menu: the size picker (Home's on Home). */
  const newProject = useCallback(() => {
    if (homeRef.current === 'home') setHomeNewRequest((n) => n + 1);
    else if (!homeRef.current) setNewDialog(true);
  }, []);

  /**
   * Back to Home: the open project's last changes are written (as before opening another),
   * then it closes; a new project that never had anything in it goes to the Trash, as always.
   */
  const goHome = useCallback(() => {
    if (!window.cutroom?.home) return;
    void saveThenLeave(async () => {
      closingRef.current = true;
      autosaverRef.current.end();
      try {
        await window.cutroom.home!.leave();
      } catch {
        // Closed here anyway; Home lists what is on disk.
      }
      resetSession(new Editor(newProjectFile(UNTITLED)), null, '');
      // Nothing is open: agents' scripts and reads are refused until a project opens.
      closingRef.current = true;
      setHomeMode('home');
    });
  }, [saveThenLeave, resetSession]);

  // Agents: open_project and create_project run the person's own paths.
  const agentOpenRef = useRef(openTicket);
  agentOpenRef.current = openTicket;
  const agentCreateRef = useRef<(size: NewProjectSize, name?: string) => Promise<{ name: string; width: number; height: number }>>(async () => ({ name: '', width: 0, height: 0 }));
  agentCreateRef.current = (size, name) =>
    new Promise((resolve, reject) => {
      void saveThenLeave(
        () =>
          void startNew(undefined, { size, ...(name ? { name } : {}) })
            .then(async () => {
              // Its file is made at once; the name is the one its place got ("Trip 2" when "Trip" is taken).
              await autosaverRef.current.flush();
              const st = editorRef.current.doc.settings;
              resolve({ name: st.name, width: st.width, height: st.height });
            })
            .catch(reject),
        () => reject(new Error('The person stayed in the open project, so no new project was made.')),
      );
    });

  /** Home's template cards: a new project from the template opens like any other. */
  const newFromTemplate = useCallback(
    async (id: string) => {
      try {
        await switchTo(await window.cutroom.templates.newProject(id));
      } catch (err) {
        setErrorDialog({ title: "Couldn't start a project from this template", text: errorText(err) });
      }
    },
    [switchTo],
  );

  // A write landed: the file may have moved (a rename). When its own folder moved, the media in
  // it is under the new folder now: the editor moves the paths it holds (undo steps too), and the
  // preview gets new URLs for them.
  savedRef.current = (r, ed) => {
    if (ed !== editorRef.current) return;
    setProjectPath(r.path);
    if (r.moved?.length) {
      const before = new Set(ed.doc.media.map((m) => m.path));
      for (const m of r.moved) ed.relocate(m.from, m.to);
      const mv = (p: string) => movedPath(p, r.moved!);
      stampsRef.current = new Map([...stampsRef.current].map(([p, v]) => [mv(p), v]));
      setMediaProblems((prev) => (prev.size ? new Map([...prev].map(([p, v]) => [mv(p), v])) : prev));
      bumpGenerations(ed.doc.media.map((m) => m.path).filter((p) => !before.has(p)));
    }
    // The place had to take another name ("Alpha 2"): the project is called that too.
    if (r.name) ed.setPlacedName(r.name);
    if (r.warning) {
      const detail = r.warningDetail;
      toast(r.warning, 'warning', detail ? { label: TOASTS.showDetails, run: () => setErrorDialog({ title: TOASTS.renameFailedTitle, text: detail }) } : undefined);
    }
  };

  // The project the window starts with: the one double-clicked or named on the command line, or a
  // new one, whose file is made at once (the empty editor shown meanwhile is that new project).
  const startedRef = useRef(false);
  useEffect(() => {
    if (startedRef.current || !window.cutroom?.startProject) return;
    startedRef.current = true;
    void (async () => {
      try {
        const start = await window.cutroom.startProject();
        if (start.pending) {
          // A double-clicked project skips Home; if it can't be opened, Home (or, in test runs without Home, a new project).
          if (!(await open(true)) && !autosaverRef.current.projectToken) {
            if (window.cutroom.home && start.home) setHomeMode('home');
            else await startNew();
          }
          return;
        }
        // Home, every time Cutroom starts.
        if (start.home) {
          closingRef.current = true;
          setHomeMode('home');
          return;
        }
        setHomeMode(null);
        const ed = editorRef.current;
        // Untouched: start over under the free name ("Untitled 2"); touched: keep the work as it is.
        if (ed.version === 0 && ed.doc.settings.name !== start.name) resetSession(new Editor(newProjectFile(start.name)), null, start.token);
        else autosaverRef.current.begin(ed, start.token, { writeNow: true });
      } catch (err) {
        setHomeMode(null);
        setErrorDialog({ title: "Couldn't start a project", text: errorText(err) });
      }
    })();
    // (Once per window: the handlers it uses are the first ones, which is all it needs.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Leaving the window (another app, another window) writes what is not on disk yet.
  useEffect(() => {
    const onBlur = () => {
      flushDraft();
      void autosaverRef.current.flush();
    };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [flushDraft]);

  /**
   * J/K/L shuttle. L plays forward and each press doubles the speed (up to 8×);
   * J does the same backwards; K stops.
   */
  const shuttle = useCallback(
    (dir: 1 | -1) => {
      const current = engine.playing ? engine.rate : 0;
      const next = Math.sign(current) === dir ? Math.max(-8, Math.min(8, current * 2)) : dir;
      engine.play({ rate: next });
    },
    [engine],
  );

  /** The marked range, when both marks are set and in order. */
  const markedRange = marks.in !== null && marks.out !== null && marks.out > marks.in ? { from: marks.in, to: marks.out } : null;
  const markIn = useCallback(() => {
    const f = engine.currentFrame;
    setMarks((m) => ({ in: f, out: m.out !== null && m.out > f ? m.out : null }));
  }, [engine]);
  const markOut = useCallback(() => {
    // Out is exclusive: marking at a frame includes that frame.
    const f = Math.min(engine.durationInFrames, engine.currentFrame + 1);
    setMarks((m) => ({ in: m.in !== null && m.in < f ? m.in : null, out: f }));
  }, [engine]);
  const clearMarks = useCallback(() => setMarks({ in: null, out: null }), []);
  /** Play only the marked range (or say how to mark one). */
  const playRange = useCallback(() => {
    if (!markedRange) {
      toast('Mark a range first: press I at its start and O at its end.');
      return;
    }
    engine.play({ range: markedRange });
  }, [engine, markedRange, toast]);

  const togglePlay = useCallback(() => {
    if (engine.playing) engine.pause();
    else engine.play();
  }, [engine]);

  const seek = useCallback((f: number) => engine.seek(f), [engine]);

  /** Put the playhead somewhere and open the inline comment composer there (on that clip, when given). */
  const commentAt = useCallback(
    (f: number, clipId?: string) => {
      if (clipId) selectClip(clipId);
      engine.seek(f);
      setCommentRequest((r) => ({ n: (r?.n ?? 0) + 1, frame: f, ...(clipId ? { clipId } : {}) }));
    },
    [engine, selectClip],
  );

  const copyTimecode = useCallback(
    (f: number) => {
      const tc = formatTimecode(f, editorRef.current.doc.settings.fps);
      window.cutroom.copyText(tc);
      toast(`Copied ${tc}.`);
    },
    [toast],
  );

  /** Sync by audio: listen to the clips' files, then line them up with `anchorId` (one undo step). */
  const syncing = useRef(false);
  const syncByAudio = useCallback(
    async (clickedId: string, ids: readonly string[]) => {
      if (syncing.current) return;
      const timeline = editorRef.current.activeTimeline;
      const { media, clips, anchorId } = syncClips(editorRef.current.doc, ids, clickedId);
      if (media.length < 2 || !clips.some((c) => c.id === anchorId)) return toast(TOASTS.syncSpeed);
      if (media.length > SYNC_MAX_FILES) return toast(TOASTS.syncTooMany(SYNC_MAX_FILES));
      syncing.current = true;
      toast(TOASTS.syncListening);
      const starts = await window.cutroom?.audioKit?.soundStarts(media.map((m) => m.path)).catch(() => null);
      syncing.current = false;
      if (!starts) return toast(TOASTS.syncFailed, true);
      // You can go on editing while it listens: the plan is made for the timeline as it is now.
      const ed = editorRef.current;
      const now = syncClips(ed.doc, ids, anchorId);
      if (ed.activeTimeline !== timeline || !now.clips.some((c) => c.id === anchorId)) return toast(TOASTS.syncChanged);
      let plan;
      try {
        plan = planSync(ed.doc, now.clips, anchorId, new Map(media.map((m, i) => [m.id, starts[i]])));
      } catch (e) {
        // The core says in plain words why the clips can't go there.
        return toast(e instanceof Error ? e.message : String(e), true);
      }
      const nameOf = (id: string) => clipName(ed.doc, ed.doc.clips.find((c) => c.id === id));
      const names = (list: readonly string[]) => [...new Set(list.map((id) => `"${nameOf(id)}"`))].join(', ');
      if (plan.commands.length) {
        const label = TOASTS.synced(plan.synced.length, nameOf(anchorId));
        if (!dispatch({ type: 'batch', label, commands: plan.commands })) return;
        toast(`${label}.${plan.trimmed ? ` ${TOASTS.syncTrimmed(framesToSeconds(plan.trimmed, ed.doc.settings.fps).toFixed(1))}` : ''}`);
      } else if (plan.synced.length) toast(TOASTS.syncAlready);
      if (plan.unmatched.length) toast(TOASTS.syncNoMatch(names(plan.unmatched)), 'warning');
      if (plan.outside.length) toast(TOASTS.syncOutside(names(plan.outside)), 'warning');
    },
    [dispatch, toast],
  );

  /** Quick actions from a clip's right-click menu. */
  const clipAction = useCallback(
    (action: ClipAction, clipId: string, at: number) => {
      const d = editorRef.current.doc;
      const clip = d.clips.find((c) => c.id === clipId);
      if (!clip) return;
      switch (action) {
        case 'autoCaptions':
          // Auto captions from this clip's speech: the sheet opens with it as the source.
          setAutoChoices((c) => ({ ...c, source: { clipId } }));
          setSheet({ tool: 'autoCaptions' });
          break;
        case 'split': {
          const f = engine.currentFrame;
          if (f > clip.start && f < clipEnd(clip)) dispatch({ type: 'splitClip', clipId, at: f, newClipId: newId('clip') });
          else toast('Put the playhead inside this clip to split it.');
          break;
        }
        case 'delete':
          if (selection.length > 1 && selection.includes(clipId)) deleteSelected();
          else if (dispatch({ type: 'deleteClip', clipId })) selectClip(null);
          break;
        case 'deletePart':
          deletePartRef.current();
          break;
        case 'rippleDelete':
          if (dispatch({ type: 'rippleDelete', clipIds: selection.length > 1 && selection.includes(clipId) ? [...selection] : [clipId] })) selectClip(null);
          break;
        case 'replace':
          // Replace...: the clip bar's Edit > Replace sheet (a file from disk, or from Media).
          selectClip(slotOwner(d, clipId));
          setSheet({ tool: 'replace' });
          break;
        case 'crossfade':
          dispatch({ type: 'setClipTransition', clipId, edge: 'in', kind: 'crossfade' });
          break;
        case 'fadeIn':
          dispatch({ type: 'setClipTransition', clipId, edge: 'in', kind: 'fadeBlack' });
          break;
        case 'fadeOut':
          dispatch({ type: 'setClipTransition', clipId, edge: 'out', kind: 'fadeBlack' });
          break;
        case 'slotFit': {
          const slot = projectSlots(d).find((s) => s.clipIds.includes(clipId));
          if (slot) dispatch({ type: 'setSlotFit', clipIds: slot.clipIds, fit: slot.fit === 'talk' ? 'picture' : 'talk' });
          break;
        }
        case 'keep': {
          // Keep in template, on the selection when this clip is in it (captions are never kept).
          const ids = selectedClipIds.includes(clipId) ? selectedClipIds : [clipId];
          const kinds = new Map(d.tracks.map((t) => [t.id, t.kind]));
          const files = new Map(d.media.map((m) => [m.id, m]));
          const targets = d.clips.filter((c) => ids.includes(c.id) && canBeSlot(c, kinds, files));
          if (targets.length) dispatch({ type: 'setKeep', clipIds: targets.map((c) => c.id), keep: !clip.keep });
          break;
        }
        case 'removeTransitions': {
          const commands: CommandBody[] = [];
          if (clip.transitionIn) commands.push({ type: 'setClipTransition', clipId, edge: 'in', kind: null });
          if (clip.transitionOut) commands.push({ type: 'setClipTransition', clipId, edge: 'out', kind: null });
          if (commands.length) dispatch(commands.length === 1 ? commands[0] : { type: 'batch', label: 'Removed transitions', commands });
          break;
        }
        case 'reverse':
          dispatch({ type: 'reverseClip', clipId, reverse: !clip.reverse });
          break;
        case 'freeze': {
          // A 2-second still of the frame at the playhead; everything after it moves right.
          const f = engine.currentFrame;
          if (f < clip.start || f >= clipEnd(clip)) {
            toast('Put the playhead on this clip to freeze a frame.');
            break;
          }
          const holdClipId = newId('clip');
          if (dispatch({ type: 'freezeFrame', clipId, at: f, length: Math.round(d.settings.fps * 2), holdClipId, restClipId: newId('clip') })) selectClip(holdClipId);
          break;
        }
        case 'detachAudio': {
          // The first audio track with room at the clip's spot, or a new audio track.
          const end = clipEnd(clip);
          const free = d.tracks.find((t) => t.kind === 'audio' && !d.clips.some((c) => c.trackId === t.id && c.start < end && clip.start < clipEnd(c)));
          const commands: CommandBody[] = [];
          let trackId = free?.id;
          if (!trackId) {
            const track = { id: newId('track'), name: nextTrackName(d.tracks, 'audio'), kind: 'audio' as const, autoName: true };
            commands.push({ type: 'addTrack', track, index: insertIndexFor(d.tracks, 'audio') });
            trackId = track.id;
          }
          const soundId = newId('clip');
          commands.push({ type: 'detachAudio', clipId, newClipId: soundId, trackId });
          if (dispatch(commands.length === 1 ? commands[0] : { type: 'batch', label: TOASTS.separatedSound, commands })) selectClip(soundId);
          break;
        }
        case 'syncSound':
          void syncByAudio(clipId, selection);
          break;
        case 'duplicate': {
          // Onto a new track above, at the same time (the whole selection when this clip is in it).
          const ids = selection.length > 1 && selection.includes(clipId) ? [...selection] : [clipId];
          const body = duplicateToNewTracks(d, ids);
          if (body?.type === 'batch' && dispatch(body)) selectClips(body.commands.flatMap((c) => (c.type === 'addClip' ? [c.clip.id] : [])));
          break;
        }
        case 'comment':
          commentAt(at, clipId);
          break;
        case 'copyTimecode':
          copyTimecode(at);
          break;
        case 'reveal':
          if (clip.mediaId) setReveal((r) => ({ mediaId: clip.mediaId!, n: (r?.n ?? 0) + 1 }));
          break;
        case 'editText':
          selectClip(clipId);
          setSheet({ tool: 'editText' });
          break;
      }
    },
    [commentAt, copyTimecode, deleteSelected, dispatch, engine, selectClip, selectClips, selection, syncByAudio, toast],
  );

  /** A range comment from the timeline's range tool (times are clip time). */
  const addRangeComment = useCallback(
    (clipId: string, at: number, end: number | undefined, text: string, endClipId?: string, kind?: 'comment' | 'marker') => {
      const id = newId('comment');
      const ok = dispatch({ type: 'addComment', comment: { id, clipId, at, ...(end !== undefined ? { end } : {}), ...(endClipId !== undefined ? { endClipId } : {}), text, ...(kind === 'marker' ? { kind } : {}) } });
      if (ok) setSelectedCommentId(id);
      return ok;
    },
    [dispatch],
  );

  // ---- keyboard and menu ----

  const openSettings = useCallback(() => setSettingsOpen({}), []);
  /** A deep link into Settings (the chat's Change access opens Agents at Access). */
  const openSettingsAt = useCallback((to: SettingsTarget) => setSettingsOpen(to), []);
  const openShortcuts = useCallback(() => {
    setSettingsOpen(null);
    setShortcutsOpen(true);
  }, []);
  /**
   * Full-screen video: the preview covers the window, and the window goes full screen with it
   * (the main process does that, and puts the window back as it was on leaving).
   */
  const setVideoFullScreen = useCallback((on: boolean) => {
    if (fullScreenRef.current === on) return;
    fullScreenRef.current = on;
    // Nothing is typed or edited there: the focus leaves any text box, so the playback keys work.
    if (on) (document.activeElement as HTMLElement | null)?.blur?.();
    setFullScreen(on);
    void window.cutroom?.setVideoFullScreen?.(on);
  }, []);
  const toggleFullScreen = useCallback(() => setVideoFullScreen(!fullScreenRef.current), [setVideoFullScreen]);
  const leaveFullScreen = useCallback(() => setVideoFullScreen(false), [setVideoFullScreen]);
  // The window left full screen another way (its green button, the View menu): the mode ends with it.
  useEffect(() => {
    let wasFull = false;
    return window.cutroom?.onWindowState?.((st) => {
      if (st.fullScreen) wasFull = true;
      else if (wasFull) {
        wasFull = false;
        if (fullScreenRef.current) {
          fullScreenRef.current = false;
          setFullScreen(false);
        }
      }
    });
  }, []);
  // After a reload the page asks for an export that is still running, so the button and dialog keep showing it.
  useEffect(() => {
    void window.cutroom?.currentExport?.().then((run) => {
      if (run && exportRunning(run.progress)) setExportState((s) => (exportRunning(s.progress) ? s : { progress: run.progress, path: run.path, started: run.started }));
    });
  }, []);

  /**
   * Export (Cmd+E, the menu, the titlebar button). While an export runs this opens its dialog with
   * the live progress and Cancel, so a second export never starts (no queue).
   */
  const exportPickKey = () => projectPathRef.current ?? projectIdRef.current.id;
  /**
   * The timelines checked when the dialog opens: `pick` (an agent's cutroom.export, or "all"),
   * else the set checked last for this project, else the timeline shown. Kept while several export.
   */
  const pickExportTimelines = useCallback((pick: readonly string[] | 'all' | null) => {
    if (exportBatchRef.current?.running) return;
    // A finished batch's rows (done, failed) are for the dialog they ran in.
    setExportBatch(null);
    const d = editorRef.current.doc;
    const list = timelineList(d);
    setExportPick(initialExportSelection(exportableTimelines(list), currentExportTimeline(list, editorRef.current.activeTimeline), { pick, remembered: exportPicksRef.current.get(exportPickKey()) ?? null }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const openExportWith = useCallback(
    (pick: readonly string[] | 'all' | null) => {
      pickExportTimelines(pick);
      setExportDetails(false);
      setExportOpen(true);
    },
    [pickExportTimelines],
  );
  const openExport = useCallback(() => openExportWith(null), [openExportWith]);
  const openExportRef = useRef(openExportWith);
  openExportRef.current = openExportWith;
  const selectExportTimelines = useCallback((ids: string[]) => {
    setExportPick(ids);
    exportPicksRef.current.set(exportPickKey(), ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Export progress from the main process. The export keeps running with its dialog closed; then a
  // toast says how it ended: "Exported x.mp4" with Show in folder, or the plain error (its details
  // are in the dialog, which Show details opens).
  const exportOpenRef = useRef(exportOpen);
  exportOpenRef.current = exportOpen;
  /**
   * The choices of each running export, by its id. The project keeps an export's
   * settings only once it is done (templates' "the settings it was last exported with"); a cancelled or
   * failed export changes nothing, so the dialog then goes back to the usual choices.
   */
  const exportChoicesRef = useRef(new Map<number, { o: ExportOptions; projectFps: number }>());
  const keepExportSettingsRef = useRef<(o: ExportOptions, projectFps: number) => void>(() => undefined);
  useEffect(
    () =>
      window.cutroom?.onExportProgress((progress) => {
        if ('id' in progress && (progress.state === 'done' || progress.state === 'failed' || progress.state === 'canceled')) {
          const choices = exportChoicesRef.current.get(progress.id);
          exportChoicesRef.current.delete(progress.id);
          if (choices && progress.state === 'done') keepExportSettingsRef.current(choices.o, choices.projectFps);
        }
        setExportState((s) => ({ ...s, progress }));
        if (exportOpenRef.current) return;
        if (progress.state === 'done') {
          toast(EXPORTING.done(fileName(progress.path)), false, { label: EXPORTING.showInFolder, testId: 'toast-show-in-folder', run: () => void window.cutroom.openExport(progress.path, 'reveal') });
        } else if (progress.state === 'canceled') {
          // Cancelled with its dialog closed: by "Quit" at the close or quit question.
          toast(EXPORTING.canceled);
        } else if (progress.state === 'failed') {
          const more = progress.details && progress.details !== progress.message;
          toast(progress.message, true, more ? { label: EXPORTING.showDetails, testId: 'toast-export-details', run: () => {
            pickExportTimelines(null);
            setExportDetails(true);
            setExportOpen(true);
          } } : undefined);
        }
      }),
    [toast, pickExportTimelines],
  );

  /**
   * The project keeps the export settings it was last exported with (the Export dialog starts
   * from them, and a template made from it keeps them). One History line when they change.
   */
  const keepExportSettings = useCallback(
    (o: ExportOptions, projectFps: number) => {
      const d = editorRef.current.doc;
      // Measured against the project as it was when the export started (its rate may have changed since).
      const atStart = { ...d, settings: { ...d.settings, fps: projectFps } };
      const kept = keptFrom(o, atStart);
      const was = d.kit?.exportSettings;
      // The usual choices (the project's ratio and resolution, High, captions in the video, the project's rate) need no keeping:
      // the dialog starts from them anyway, and an export with them adds no History step (Cmd+Z after an
      // export still undoes the last edit).
      if (!was && o.ratio === 'project' && o.resolution === 'project' && o.quality === 'high' && o.captions === 'video' && o.fps === projectFps && !o.loudness && o.encoder !== 'quality') return;
      if (was && JSON.stringify({ ...was, fps: was.fps ?? d.settings.fps }) === JSON.stringify({ ...kept, fps: kept.fps ?? d.settings.fps })) return;
      // Shared settings never change inside Claude's version (a proposal): they go on the timeline it was made from.
      const shown = timelineList(d).find((t) => t.id === editorRef.current.activeTimeline);
      dispatch({ type: 'setKit', exportSettings: kept }, shown?.proposal ? shown.proposal.of : undefined);
    },
    [dispatch],
  );
  keepExportSettingsRef.current = keepExportSettings;

  /**
   * Start an export: text clips are drawn here (as the preview draws them) and sent with the project.
   * No `timelineId`: what is shown (a proposal shown included). With one (one timeline checked
   * in the dialog), that timeline, through the usual save dialog, named after it.
   */
  const startExport = useCallback(async (options: ExportOptions, timelineId?: string) => {
    const whole = editorRef.current.toFile();
    const picked = timelineId !== undefined && timelineId !== editorRef.current.activeTimeline ? timelineList(whole.doc).find((t) => t.id === timelineId && !t.proposal) : undefined;
    const file = picked ? { ...whole, doc: viewOf(whole.doc, picked.id) } : whole;
    const doc = file.doc;
    const texts = await drawTextClips(doc, captionsInPicture(options.captions));
    // With several timelines the shown one is exported, and the file is named after it.
    const shown = picked ?? (doc.timelines ? timelineList(doc).find((t) => t.id === editorRef.current.activeTimeline) : undefined);
    const started = await window.cutroom.exportVideo(file, options, texts, shown && !shown.proposal ? { name: shown.name } : undefined);
    if (started) exportChoicesRef.current.set(started.id, { o: options, projectFps: doc.settings.fps });
    // Until the main process reports (it says "planning" at once), show that the export is being planned.
    if (started) setExportState((s) => (s.progress && 'id' in s.progress && s.progress.id === started.id ? { ...s, path: started.path, started: started.started } : { path: started.path, started: started.started, progress: { id: started.id, state: 'planning', done: 0, total: 1 } }));
  }, []);
  /**
   * Several timelines: the checked ones in tab order, one file each named
   * after it, into one folder picked once; one export at a time, and a stop (Cancel, a failure) ends the rest.
   */
  const exportSeveral = useCallback(
    async (options: ExportOptions, ids: readonly string[]) => {
      // The dialog's Export button stays off from here until the last file is done; its rows show
      // each file's state (waiting, exporting, done, failed with the reason) and stay after the batch.
      const row = (id: string, r: BatchRow) => setExportBatch((b) => (b ? { ...b, rows: { ...b.rows, [id]: r } } : b));
      const last = lastBatchRef.current;
      setExportBatch({ running: true, pickingFolder: true, order: [], current: -1, rows: {} });
      let folder: string | null = null;
      try {
        folder = await window.cutroom.chooseExportFolder();
      } finally {
        // No folder picked: the window is as it was.
        if (!folder) setExportBatch(last);
      }
      if (!folder) return;
      const file = editorRef.current.toFile();
      const checked = timelineList(file.doc).filter((t) => !t.proposal && ids.includes(t.id));
      const list = checked.filter((t) => timelineDuration(viewOf(file.doc, t.id)) > 0);
      const empty = checked.filter((t) => !list.includes(t));
      if (empty.length) toast(TIMELINES.exportSkippedEmpty(empty.length, empty.map((t) => t.name).join(', ')));
      setExportBatch({
        running: true,
        pickingFolder: false,
        order: list.map((t) => t.id),
        current: -1,
        rows: Object.fromEntries([...list.map((t) => [t.id, { state: 'waiting' }] as const), ...empty.map((t) => [t.id, { state: 'empty' }] as const)]),
      });
      let done = 0;
      try {
        for (const [i, t] of list.entries()) {
          setExportBatch((b) => (b ? { ...b, current: i, rows: { ...b.rows, [t.id]: { state: 'exporting' } } } : b));
          const doc = viewOf(file.doc, t.id);
          const texts = await drawTextClips(doc, captionsInPicture(options.captions));
          // Each export ends (done, failed or canceled) before the next starts.
          let ended: (p: { state: string; message?: string }) => void = () => {};
          const end = new Promise<{ state: string; message?: string }>((resolve) => (ended = resolve));
          let id = -1;
          const early: { id: number; state: string; message?: string }[] = [];
          const off = window.cutroom.onExportProgress((p) => {
            if (p.state !== 'done' && p.state !== 'failed' && p.state !== 'canceled') return;
            const message = p.state === 'done' ? undefined : p.message;
            if (p.id === id) ended({ state: p.state, message });
            else early.push({ id: p.id, state: p.state, message });
          });
          try {
            const started = await window.cutroom.exportVideo({ ...file, doc }, options, texts, { name: t.name, folder: true });
            if (!started) {
              row(t.id, { state: 'stopped' });
              break;
            }
            id = started.id;
            exportChoicesRef.current.set(started.id, { o: options, projectFps: doc.settings.fps });
            setExportState({ path: started.path, started: started.started, progress: { id: started.id, state: 'planning', done: 0, total: 1 } });
            const already = early.find((e) => e.id === id);
            if (already) ended(already);
            const how = await end;
            if (how.state !== 'done') {
              row(t.id, how.state === 'failed' ? { state: 'failed', reason: how.message } : { state: 'canceled' });
              break;
            }
            row(t.id, { state: 'done' });
            setExportBatch((b) => (b ? { ...b, file: started.path } : b));
            done += 1;
          } finally {
            off();
          }
        }
      } catch (e) {
        const message = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e);
        toast(message, true);
        setExportBatch((b) => (b ? { ...b, rows: Object.fromEntries(Object.entries(b.rows).map(([k, r]) => [k, r.state === 'exporting' ? { state: 'failed', reason: message } : r])) } : b));
      } finally {
        // What did not run (after a stop) says so; the rows stay until the dialog opens again.
        setExportBatch((b) =>
          b ? { ...b, running: false, rows: Object.fromEntries(Object.entries(b.rows).map(([k, r]) => [k, r.state === 'waiting' || r.state === 'exporting' ? { state: 'stopped' } : r])) } : b,
        );
      }
      if (list.length) toast(done === list.length ? TIMELINES.exportedAll(done) : TIMELINES.exportStopped(done, list.length));
    },
    [toast],
  );
  /** The Export button: the timeline shown as before, another one alone, or several into a folder. */
  const exportPicked = useCallback(
    async (options: ExportOptions, ids?: readonly string[]) => {
      if (!exportBatchRef.current?.running) {
        lastBatchRef.current = exportBatchRef.current;
        setExportBatch(null);
      }
      if (!ids) return startExport(options);
      const list = timelineList(editorRef.current.doc);
      const current = currentExportTimeline(list, editorRef.current.activeTimeline);
      const target = exportTargetFor(ids.length);
      if (target === 'none') return;
      // The current timeline alone: exactly what Export did before (what is shown, a proposal shown included).
      if (target === 'file') return startExport(options, ids[0] === current ? undefined : ids[0]);
      return exportSeveral(options, ids);
    },
    [startExport, exportSeveral],
  );

  /** Rename (or, with `next` null, delete) a saved preset; refused with a toast when the name is taken or empty. */
  const changePreset = useCallback(
    (key: PresetListKey, name: string, next: string | null) => {
      if (!settings) return;
      const c = presetChange(settings, key, name, next);
      if (!c) {
        toast(TEMPLATES.presetTaken);
        return;
      }
      void changeSettings(c as Parameters<typeof changeSettings>[0]).then(() => toast(next === null ? TEMPLATES.presetDeleted(name) : TEMPLATES.presetRenamed(next.trim())));
    },
    [settings, changeSettings, toast],
  );

  /**
   * Make template. The project's latest changes are written first; the main process then
   * saves a COPY of it as a template (later edits here never change it).
   */
  const makeTemplate = useCallback(async () => {
    flushDraft();
    await autosaverRef.current.flush();
    const path = projectPathRef.current;
    if (!path) {
      toast(TEMPLATES.noFile);
      return;
    }
    toast(TEMPLATES.making);
    try {
      const made = await window.cutroom.templates.make(path);
      const name = made.name ?? made.id;
      toast(TEMPLATES.made(name, made.slots), undefined, { label: TEMPLATES.show, run: () => setTemplatesOpen(true) });
    } catch (err) {
      setErrorDialog({ title: TEMPLATES.makeFailed, text: plainError(err) });
    }
  }, [flushDraft, toast]);
  /** A project from the Templates page (a new one from a template, or the template itself). */
  const openFromTemplates = useCallback(
    async (opened: OpenedProject, template: boolean) => {
      if (await switchTo(opened)) {
        setTemplatesOpen(false);
        if (template) toast(TEMPLATES.editing(projectNameFromPath(opened.path)));
      } else await window.cutroom.cancelOpen(opened.switchId);
    },
    [switchTo, toast],
  );

  // ---- Timelines: the tabs, and Claude's proposals.
  const showTimeline = useCallback(
    (id: string) => {
      flushDraft();
      const ed = editorRef.current;
      try {
        ed.switchTimeline(id);
      } catch (err) {
        if (err instanceof CommandError) toast(err.message, true);
        else throw err;
        return;
      }
      // The selection was on the other timeline (the same clip ids can be on both): start clean.
      setSelectedClipIds([]);
      if (engine.currentFrame > timelineDuration(ed.doc)) engine.seek(timelineDuration(ed.doc));
    },
    [engine, flushDraft, toast],
  );
  const addTimelineTab = useCallback(() => {
    flushDraft();
    const doc = editorRef.current.doc;
    if (dispatch({ type: 'addTimeline', timeline: { id: newId('tl'), name: newTimelineName(doc) }, tracks: defaultTracks(), activate: true })) setSelectedClipIds([]);
  }, [dispatch, flushDraft]);
  const duplicateTimelineTab = useCallback(
    (id: string) => {
      flushDraft();
      const doc = editorRef.current.doc;
      const copy = newId('tl');
      // The copy starts with the view of the timeline it came from.
      const from = timelineList(doc).find((t) => t.id === id)?.proposal?.of ?? id;
      timelineViews.copy(from, copy);
      if (dispatch({ type: 'addTimeline', timeline: { id: copy, name: copyName(doc, id) }, from: id, activate: true })) setSelectedClipIds([]);
    },
    [dispatch, flushDraft, timelineViews],
  );
  const renameTimelineTab = useCallback(
    (id: string, name: string) => {
      dispatch({ type: 'renameTimeline', timelineId: id, name: uniqueTimelineName(editorRef.current.doc, name, id) });
    },
    [dispatch],
  );
  const deleteTimelineTab = useCallback(
    (id: string) => {
      flushDraft();
      const name = timelineList(editorRef.current.doc).find((t) => t.id === id)?.name ?? '';
      if (!dispatch({ type: 'removeTimeline', timelineId: id })) return;
      setSelectedClipIds([]);
      // The toast's Undo undoes this delete, never whatever is newest on the tab shown then.
      const entry = editorRef.current.history.at(-1)!;
      toast(TIMELINES.deleted(name), false, {
        label: TIMELINES.undo,
        testId: 'toast-undo-timeline',
        run: () => {
          const ed = editorRef.current;
          const on = entry.timeline ?? ed.activeTimeline;
          if (entry.undone || ed.nextUndoOn(on)?.id !== entry.id) {
            toast(TIMELINES.undoLater);
            return;
          }
          if (on !== ed.activeTimeline) showTimeline(on);
          undo();
        },
      });
    },
    [dispatch, flushDraft, toast, undo, showTimeline],
  );
  // The Undo of a toast (a removed file, deleted timelines): that step, and only while it is the next one to undo.
  undoStepRef.current = (entry) => {
    const ed = editorRef.current;
    const on = entry.timeline ?? ed.activeTimeline;
    if (entry.undone || ed.nextUndoOn(on)?.id !== entry.id) {
      toast(TIMELINES.undoLater);
      return;
    }
    if (on !== ed.activeTimeline) showTimeline(on);
    undo();
  };
  /** Duplicate from the tabs' menu: one tab as always; several selected tabs as one undo step. */
  const duplicateTimelineTabs = useCallback(
    (ids: string[]) => {
      if (ids.length === 1) return duplicateTimelineTab(ids[0]);
      flushDraft();
      const plan = duplicateTimelinesPlan(editorRef.current.doc, ids, () => newId('tl'), TIMELINES.duplicatedLine);
      if (!plan) return;
      // Each copy starts with the view of the timeline it came from.
      for (const c of plan.copies) timelineViews.copy(c.from, c.id);
      dispatch(plan.command);
    },
    [dispatch, duplicateTimelineTab, flushDraft, timelineViews],
  );
  /** Delete from the tabs' menu: one tab as always; several selected tabs as one undo step (one timeline always stays). */
  const deleteTimelineTabs = useCallback(
    (ids: string[]) => {
      if (ids.length === 1) return deleteTimelineTab(ids[0]);
      flushDraft();
      const plan = deleteTimelinesPlan(editorRef.current.doc, ids, TIMELINES.deletedLine);
      if (!plan) {
        toast(TIMELINES.keepOne, true);
        return;
      }
      if (!dispatch(plan.command)) return;
      setSelectedClipIds([]);
      const entry = editorRef.current.history.at(-1)!;
      toast(TIMELINES.deletedMany(plan.names.length), false, { label: TIMELINES.undo, testId: 'toast-undo-timeline', run: () => undoStepRef.current(entry) });
    },
    [deleteTimelineTab, dispatch, flushDraft, toast],
  );
  const acceptProposal = useCallback(
    (id: string) => {
      flushDraft();
      if (dispatch({ type: 'acceptProposal', proposalId: id })) setSelectedClipIds([]);
    },
    [dispatch, flushDraft],
  );
  const rejectProposal = useCallback(
    (id: string) => {
      flushDraft();
      if (dispatch({ type: 'removeTimeline', timelineId: id })) setSelectedClipIds([]);
    },
    [dispatch, flushDraft],
  );
  /** Cmd+\\: hide everything on the right except the rail, or bring back what was open. */
  const toggleRight = useCallback(() => {
    const hidden = hiddenRight.current;
    if (!chatOpen && !panel && hidden) {
      hiddenRight.current = null;
      if (hidden.chat) setChatOpenTo(true);
      if (hidden.panel) setPanel(hidden.panel);
      return;
    }
    if (!chatOpen && !panel) return;
    hiddenRight.current = { chat: chatOpen, panel };
    if (chatOpen) setChatOpenTo(false);
    setPanel(null);
  }, [chatOpen, panel, setPanel]);
  /** The Agents page, in the editor area (the chat stays visible for a test message). */
  const [agentsOpen, setAgentsOpen] = useState(false);
  const agentsOpenRef = useRef(agentsOpen);
  agentsOpenRef.current = agentsOpen;
  /** Open the Agents page; keyboard focus goes to its heading (also when it is already open). */
  const openAgents = useCallback(() => {
    setSettingsOpen(null);
    setAgentsOpen(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid=agents-title]')?.focus());
  }, []);
  /** F6: the next pane (Media, Preview, the open panel, the clip bar, the timeline, the chat). */
  const cyclePanes = useCallback((dir: 1 | -1) => {
    // Only panes on screen (the editor's panes are hidden while the Agents page is open, and the other way round).
    const panes = PANES.map((id) => document.querySelector<HTMLElement>(`[data-testid=${id}]`)).filter((el): el is HTMLElement => Boolean(el) && el!.getClientRects().length > 0);
    if (panes.length === 0) return;
    const at = panes.findIndex((el) => el.contains(document.activeElement));
    const next = panes[(at + dir + panes.length) % panes.length];
    // The pane's own tab stop if it has one, else its first visible control, else the pane itself.
    const visible = (el: HTMLElement) => el.getClientRects().length > 0;
    const pick = (sel: string) => Array.from(next.querySelectorAll<HTMLElement>(sel)).find(visible);
    const target = pick('[tabindex="0"]') ?? pick('button:not(:disabled), textarea, input, [tabindex]:not([tabindex="-1"])') ?? next;
    if (target === next && !next.hasAttribute('tabindex')) next.tabIndex = -1;
    target.focus({ preventScroll: true });
  }, []);
  const commentHere = useCallback(() => commentAt(engine.currentFrame), [commentAt, engine]);
  /** M adds a marker at the playhead, on the clip there (it moves with that footage, as comments do). */
  const addMarkerHere = useCallback(() => {
    const d = editorRef.current.doc;
    const spot = noteSpot(d, engine.currentFrame, selectedClipId);
    if (!spot) {
      toast(MARKERS.noClip);
      return;
    }
    const id = newId('comment');
    const name = nextMarkerName(d, MARKERS.defaultName);
    if (dispatch({ type: 'addComment', comment: { id, ...spot, text: name, kind: 'marker' } })) setSelectedCommentId(id);
  }, [dispatch, engine, selectedClipId, toast]);
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;
  const overlayPanelRef = useRef(false);
  /** The Close button: close the tool sheet and give keyboard focus back to its tool. */
  const closeSheetToTool = useCallback(() => {
    const open = sheetRef.current;
    if (!open) return false;
    setSheet(null);
    requestAnimationFrame(() => {
      const btn = document.querySelector<HTMLElement>(open.tool === 'autoCaptions' ? '[data-testid=add-caption]' : `[data-testid=tool-${open.tool}]`);
      btn?.focus();
    });
    return true;
  }, []);
  /**
   * Escape with a sheet open: close it and put focus on the selected clip, so the next Escape
   * deselects (two presses from an open sheet to nothing selected, and each one does something).
   */
  const closeSheetToClip = useCallback(() => {
    if (!sheetRef.current) return false;
    setSheet(null);
    const id = primaryRef.current;
    requestAnimationFrame(() =>
      (document.querySelector<HTMLElement>(`[data-testid=clip][data-clip-id="${CSS.escape(id ?? '')}"]`) ?? document.querySelector<HTMLElement>('[data-testid=clip][aria-selected=true]'))?.focus({ preventScroll: true }),
    );
    return true;
  }, []);
  /** Escape: close a panel lying over the preview, else the tool sheet; false when neither was open. */
  const closeSheet = useCallback(() => {
    if (overlayPanelRef.current) {
      setPanel(null);
      return true;
    }
    return closeSheetToClip();
  }, [setPanel, closeSheetToClip]);
  /** The clips a click under a marked part selected (on its track), and the one clicked: Escape shrinks back to it. */
  const partSelectionRef = useRef<{ ids: string[]; clicked: string } | null>(null);
  /** Enter with the Crop tool open (set once it is defined below). */
  const applyCropRef = useRef<() => void>(() => undefined);
  /** Option+K: the open sheet's keyframe at the playhead (set where the sheet context is made). */
  const toggleSheetKeysRef = useRef<() => void>(() => undefined);
  /** Escape's step that clears the marked part (set once it is defined below). */
  const clearPartRef = useRef<() => boolean>(() => false);
  /**
   * Closing the window or quitting: the latest changes are written first, with no
   * question. Only if that fails is there one (in the main process): save them somewhere else,
   * close without them, or cancel.
   */
  const flushAndCloseRef = useRef<() => void>(() => undefined);
  flushAndCloseRef.current = () => {
    void (async () => {
      flushDraft();
      if (await autosaverRef.current.flush()) {
        window.cutroom.closeWindow();
        return;
      }
      for (;;) {
        const answer = await window.cutroom.closeUnsaved(autosaverRef.current.status.message || 'Your latest changes could not be written.');
        if (answer !== 0) return; // closed without them, or staying
        if (await saveElsewhere()) {
          window.cutroom.closeWindow();
          return;
        }
      }
    })();
  };
  const handlers = useRef({ undo, redo, saveNow, saveCopy, flushAndClose: (): void => undefined, open, newProject, importViaDialog, split, deleteSelected, togglePlay, openSettings, openExport, copySelected, paste, duplicateSelected, selectAll, moveSelectedBeside, rippleDeleteSelected, shuttle, markIn, markOut, clearMarks, playRange, togglePanel, toggleRight, openAgents, cyclePanes, commentHere, addMarkerHere, closeSheet, openShortcuts, toggleFullScreen, leaveFullScreen, clearPart: (): boolean => false, applyCrop: (): void => undefined, toggleSheetKeys: (): void => undefined });
  handlers.current = { undo, redo, saveNow, saveCopy, flushAndClose: () => flushAndCloseRef.current(), open, newProject, importViaDialog, split, deleteSelected, togglePlay, openSettings, openExport, copySelected, paste, duplicateSelected, selectAll, moveSelectedBeside, rippleDeleteSelected, shuttle, markIn, markOut, clearMarks, playRange, togglePanel, toggleRight, openAgents, cyclePanes, commentHere, addMarkerHere, closeSheet, openShortcuts, toggleFullScreen, leaveFullScreen, clearPart: () => clearPartRef.current(), applyCrop: () => applyCropRef.current(), toggleSheetKeys: () => toggleSheetKeysRef.current() };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const h = handlers.current;
      const target = e.target as HTMLElement | null;
      const nonText = ['range', 'checkbox', 'radio', 'button'];
      const typing =
        target &&
        ((target.tagName === 'INPUT' && !nonText.includes((target as HTMLInputElement).type)) ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      // While a dialog is open, editor shortcuts stay off; the dialog handles its own keys.
      if (document.querySelector('.dialog-backdrop')) return;
      // On the Agents page only the window-wide keys work (the timeline is not on screen).
      if (agentsOpenRef.current && e.key !== 'F6' && !(mod && ['j', 'k', ',', '\\'].includes(key)) && !(mod && e.shiftKey && key === 'c')) return;
      // While a menu, a select's list or a popover is open, every key stays with it
      // (Backspace in an open list never deletes a clip).
      if (target?.closest(OPEN_LAYERS) || document.querySelector(OPEN_LAYERS)) return;
      // With the Crop tool open, Enter applies the box (the preview has the focus after a drag),
      // except on a focused button (Enter presses it: Reset, Close, a Shape) or in a text field.
      const onButton = target && (target.tagName === 'BUTTON' || ['button', 'menuitem', 'tab', 'radio'].includes(target.getAttribute('role') ?? ''));
      if (e.key === 'Enter' && !mod && !typing && !onButton && sheetRef.current?.tool === 'crop') {
        e.preventDefault();
        h.applyCrop();
        return;
      }
      // A focused control keeps its own keys: Space and Enter press a focused
      // button, and arrows, Home and End move a focused slider.
      if (!mod && target) {
        const isButton = target.tagName === 'BUTTON' || ['button', 'menuitem', 'tab', 'radio'].includes(target.getAttribute('role') ?? '');
        if (isButton && (e.key === ' ' || e.key === 'Enter')) return;
        const isSlider = target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'range';
        if (isSlider && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) return;
      }
      // Every key below comes from the one table (shortcuts.ts), which the Keyboard shortcuts list
      // shows too. In full-screen video only the playback keys and the way out work.
      const full = fullScreenRef.current;
      const hit = matchShortcut(e, { typing: Boolean(typing) && !full, fullScreen: full, playing: engine.playing });
      if (!hit) return;
      // On Home no project is open: only New, Open, Settings and the shortcuts list work.
      if (homeRef.current && !['newProject', 'open', 'settings', 'shortcuts'].includes(hit.id)) return;
      const fps = editorRef.current.doc.settings.fps;
      /** What each shortcut does. An action that returns false leaves the key to the browser. */
      const run: Record<ShortcutId, () => boolean | void> = {
        export: () => h.openExport(),
        settings: () => h.openSettings(),
        // Cmd+S writes at once (the project saves itself anyway); Cmd+Shift+S saves a copy elsewhere.
        saveCopy: () => void h.saveCopy(),
        saveNow: () => void h.saveNow(),
        open: () => void h.open(false),
        newProject: () => h.newProject(),
        import: () => void h.importViaDialog(),
        // The right side: Comments (Cmd+Shift+C), History (Cmd+Y), all of it (Cmd+\\), Agents (Cmd+Shift+K).
        commentsPanel: () => h.togglePanel('comments'),
        historyPanel: () => h.togglePanel('history'),
        rightSide: () => h.toggleRight(),
        agents: () => h.openAgents(),
        // Cmd+J has its own listener below (it works on the Agents page and over dialogs too).
        chat: () => false,
        panesBack: () => h.cyclePanes(-1),
        panes: () => h.cyclePanes(1),
        fullScreen: () => h.toggleFullScreen(),
        redo: () => h.redo(),
        undo: () => h.undo(),
        // Clip clipboard and selection (text boxes keep their own copy, paste and select all).
        // Highlighted text (a chat message) is what Copy means then; the browser copies it.
        copy: () => (selectedText() ? false : h.copySelected()),
        cut: () => {
          if (selectedText()) return false;
          if (!h.copySelected()) return false;
          h.deleteSelected();
        },
        paste: () => h.paste(),
        duplicate: () => h.duplicateSelected(),
        selectAll: () => h.selectAll(),
        moveBefore: () => h.moveSelectedBeside('before'),
        moveAfter: () => h.moveSelectedBeside('after'),
        // Option+K: a keyframe for every value of the open sheet at the playhead (or takes them off there).
        keyframeAll: () => h.toggleSheetKeys(),
        clearRange: () => h.clearMarks(),
        shortcuts: () => h.openShortcuts(),
        playPause: () => h.togglePlay(),
        split: () => h.split(),
        rippleDelete: () => h.rippleDeleteSelected(),
        delete: () => h.deleteSelected(true),
        backSecond: () => engine.seek(engine.currentFrame - Math.round(fps)),
        backFrame: () => engine.seek(engine.currentFrame - 1),
        forwardSecond: () => engine.seek(engine.currentFrame + Math.round(fps)),
        forwardFrame: () => engine.seek(engine.currentFrame + 1),
        shuttleForward: () => h.shuttle(1),
        shuttleBack: () => h.shuttle(-1),
        pause: () => engine.pause(),
        markIn: () => h.markIn(),
        markOut: () => h.markOut(),
        playRange: () => h.playRange(),
        goStart: () => engine.seek(0),
        goEnd: () => engine.seek(engine.durationInFrames),
        comment: () => h.commentHere(),
        marker: () => h.addMarkerHere(),
        // B while playing (its own row): a beat marker on the music under the playhead (audio kit).
        tapBeat: () => {
          tapBeatRef.current('beat');
        },
        // B paused: the Split tool (again: back to Select).
        bladeTool: () => setTimelineTool((t) => (t === 'blade' ? 'select' : 'blade')),
        // Shift+B: a drop marker on the music at the playhead, playing or paused.
        tapDrop: () => {
          tapBeatRef.current('drop');
        },
        selectTool: () => setTimelineTool('select'),
        zoomIn: () => {
          setZoom((z) => clampZoom(z * 1.25));
          return false;
        },
        zoomOut: () => {
          setZoom((z) => clampZoom(z / 1.25));
          return false;
        },
        snapping: () => setSnapping((v) => !v),
        follow: () => setFollowRequest((n) => n + 1),
        escape: () => {
          // Full-screen video first: Escape leaves it and nothing else.
          if (full) return h.leaveFullScreen();
          // A sub-page of the open sheet goes back first.
          if (popSheetPage()) return false;
          // Escape closes the tool sheet; a second Escape deselects the clip.
          // A panel over the preview closes first; then a marked part goes in one press (with its sheet),
          // so "Press Esc to edit the whole clip" is true; then a sheet; then the selection.
          if (overlayPanelRef.current && h.closeSheet()) return false;
          if (h.clearPart()) return false;
          if (h.closeSheet()) return false;
          selectClip(null);
          setSelectedCommentId(null);
          return false;
        },
      };
      if (run[hit.id]() !== false) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', clearTextOnPress, true);
    const offMenu = window.cutroom?.onMenu((action: MenuAction) => {
      const h = handlers.current;
      // On Home only New, Open (and a double-clicked project), Settings and closing mean anything.
      if (homeRef.current && !['new', 'open', 'openPending', 'settings', 'flushAndClose'].includes(action)) return;
      if (action === 'undo') h.undo();
      else if (action === 'redo') h.redo();
      else if (action === 'saveCopy') void h.saveCopy();
      else if (action === 'rename') setRenameRequest((n) => n + 1);
      else if (action === 'open') void h.open();
      else if (action === 'openPending') void h.open(true);
      else if (action === 'new') h.newProject();
      else if (action === 'import') void h.importViaDialog();
      else if (action === 'settings') h.openSettings();
      else if (action === 'export') h.openExport();
      // The window is closing (or the app quitting): write what is not on disk yet, then close.
      else if (action === 'flushAndClose') h.flushAndClose();
    });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', clearTextOnPress, true);
      offMenu?.();
    };
  }, [engine]);

  // Files dragged in from the desktop anywhere on the window are imported.
  useEffect(() => {
    const isFileDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    // On Home the drop starts a new project with the files ("auto" size: the first video sets it).
    let dragOff: number | undefined;
    const onOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (homeRef.current !== 'home') return;
      setHomeDragging(true);
      window.clearTimeout(dragOff);
      dragOff = window.setTimeout(() => setHomeDragging(false), 200);
    };
    const onDrop = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (homeRef.current === 'starting') return;
      if (homeRef.current === 'home') {
        setHomeDragging(false);
        if (files.length) newProjectAt('auto', () => void window.cutroom.importDropped(files).then(addImported));
        return;
      }
      void window.cutroom.importDropped(files).then(addImported);
    };
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.clearTimeout(dragOff);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [addImported, newProjectAt]);

  // Development and e2e builds only (compiled out of production builds): run a
  // command as an agent from the dev tools or a test, to try agent edits without
  // an agent connection. The caller must send the version it read, so stale
  // changes are refused. It can only act as an agent, never as the user.
  useEffect(() => {
    if (!(import.meta.env.DEV || import.meta.env.MODE === 'e2e')) return;
    const w = window as unknown as { __cutroom?: unknown };
    w.__cutroom = Object.freeze({
      get doc() {
        return editorRef.current.doc;
      },
      get version() {
        return editorRef.current.version;
      },
      applyAsAgent: (body: CommandBody, agent: { name: string; session?: string }, baseVersion: number) => {
        const author: Author = { kind: 'agent', name: agent?.name, ...(agent?.session ? { session: agent.session } : {}) };
        return editorRef.current.apply(body, { author, baseVersion });
      },
      /** Move the playhead without touching the ruler (a click there would clear the marked part). */
      seek: (frame: number) => engine.seek(frame),
      /** The SDR preview copies of HDR files: whether the main process answered the latest list, and where each copy is. */
      get sdr() {
        const s = sdrSeen.current;
        return { asked: s.wanted === s.answered, states: s.update.states, summary: s.update.summary };
      },
    });
    return () => {
      delete w.__cutroom;
    };
  }, [engine]);

  // Agents (outside agents over MCP, and the chat panel): the main process asks for the
  // project and hands over finished scripts. They are applied here with the same Editor
  // (validated, one undo step, tagged with the agent), so they show up live and in History.
  const viewRef = useRef({ selection, marks });
  viewRef.current = { selection, marks };
  useEffect(() => {
    if (!window.cutroom?.onAgentRequest) return;
    return window.cutroom.onAgentRequest((req) => {
      const reply = (r: AgentReply) => void window.cutroom.replyAgent(req.id, r).catch(() => undefined);
      void (async () => {
        try {
          // Agents open a project or make a new one (the open one is written first, as when you do it).
          if (req.kind === 'openProject') {
            let why = '';
            const ok = await agentOpenRef.current(req.ticket, (t) => (why = t));
            if (!ok) throw new Error(why || 'The project was not opened (the person cancelled, or it could not be read).');
            reply({ ok: true, value: null });
            return;
          }
          if (req.kind === 'createProject') {
            const made = await agentCreateRef.current(req.size, req.name);
            reply({ ok: true, value: made });
            return;
          }
          // On Home no project is open.
          if (homeRef.current && (req.kind === 'snapshot' || req.kind === 'commit')) throw new Error(HOME.noProject);
          if (req.kind === 'snapshot') {
            const v = viewRef.current;
            reply({
              ok: true,
              value: {
                file: editorRef.current.toFile(),
                view: { playhead: engine.currentFrame, selection: [...v.selection], marks: { ...v.marks } },
                projectId: projectIdRef.current.id,
                ownCommentIds: [...ownCommentsRef.current],
              },
            });
          } else if (req.kind === 'commit') {
            const c = req.commit;
            const ed = editorRef.current;
            // A script read from another project (since closed or replaced here) never lands in this one.
            if (closingRef.current || c.projectId !== projectIdRef.current.id) throw new Error('A different project is open now than the one your script read (it was closed or another was opened). Call read_project again.');
            let entry = null;
            // The timeline the script started on, whatever is shown now.
            if (c.body.type !== 'batch' || c.body.commands.length > 0) entry = ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion, viaImport: c.viaImport, ...(c.timeline ? { timeline: c.timeline } : {}) });
            if (c.view) {
              if (c.view.timeline !== undefined && c.view.timeline !== ed.activeTimeline) {
                flushDraft();
                ed.switchTimeline(c.view.timeline);
                setSelectedClipIds([]);
              }
              if (c.view.playhead !== undefined) engine.seek(c.view.playhead);
              if (c.view.marks) setMarks({ ...c.view.marks });
              if (c.view.selection) selectClips(c.view.selection);
              // cutroom.export: the Export dialog with these timelines checked; the person starts it.
              if (c.view.export) openExportRef.current(c.view.export.timelines);
            }
            if (entry) toast(`${c.author.name}${isExternalAgent(c.author) && !/\(external\)$/.test(c.author.name) ? ' (external)' : ''}: ${entry.summary}`, 'agent');
            reply({ ok: true, value: entry });
          } else if (req.kind === 'drawTexts') {
            reply({ ok: true, value: await drawTextClips(req.doc, true) });
          }
        } catch (e) {
          if (e instanceof StaleVersionError) reply({ ok: false, error: { message: e.message, stale: true, baseVersion: e.baseVersion, currentVersion: e.currentVersion } });
          else reply({ ok: false, error: { message: e instanceof Error ? e.message : String(e) } });
        }
      })();
    });
  }, [engine, toast, selectClips]);

  // Cmd+J opens and closes the chat column (and focuses its composer when opening).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not in full-screen video (the chat is under it).
      if (isShortcut('chat', e) && !e.shiftKey && !e.altKey && !fullScreenRef.current && !homeRef.current) {
        // Show the chat and focus its composer; again while the composer is focused hides it.
        e.preventDefault();
        const input = document.querySelector<HTMLTextAreaElement>('[data-testid=chat-input]');
        if (input && document.activeElement === input) {
          input.blur();
          setChatOpenTo(false);
          return;
        }
        setChatOpenTo(true);
        window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('[data-testid=chat-input]')?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setChatOpenTo]);

  /**
   * A chat card's edit, by its full version token ("<project id>:<version>"): only an edit
   * made in the project open now, by the chat's own Claude (not an outside agent), counts.
   */
  const chatEntry = useCallback((token: string) => {
    const i = token.lastIndexOf(':');
    const projectId = token.slice(0, i);
    const v = Number(token.slice(i + 1));
    const sameProject = i > 0 && projectId === projectIdRef.current.id && Number.isInteger(v);
    const entry = sameProject
      ? editorRef.current.history.find((h) => h.version === v && !h.targetId && h.author.kind === 'agent' && h.author.name === 'Claude' && !isExternalAgent(h.author))
      : undefined;
    return { sameProject, entry };
  }, []);
  /** "Show on timeline" on a chat card: select what the script changed and go to the first of it. */
  const showClips = useCallback(
    (ids: string[], token: string): string | null => {
      const { sameProject, entry } = chatEntry(token);
      if (!sameProject) return 'That edit was made in another project.';
      // The edit may be on another timeline (copies have clips with the same ids): show that one first.
      const on = entry && entryTimeline(entry);
      if (on && on !== editorRef.current.activeTimeline && hasTimeline(editorRef.current.doc, on)) showTimeline(on);
      const d = editorRef.current.doc;
      const clips = d.clips.filter((c) => ids.includes(c.id));
      if (!clips.length) return 'Those clips are no longer on the timeline.';
      selectClips(clips.map((c) => c.id));
      engine.seek(Math.min(...clips.map((c) => c.start)));
      return null;
    },
    [chatEntry, engine, selectClips, showTimeline],
  );
  /** "Undo all" on a chat card: the script is one undo step, so it can be undone while it is the latest change. */
  const undoEdit = useCallback(
    (token: string): string | null => {
      const { sameProject, entry } = chatEntry(token);
      if (!sameProject) return 'That edit was made in another project, so it cannot be undone here.';
      if (!entry) return 'That edit is not in this session’s history.';
      if (entry.undone) return 'That edit is already undone.';
      // The edit may be on another timeline: show it, then undo there.
      const on = entry.timeline ?? editorRef.current.activeTimeline;
      if (editorRef.current.nextUndoOn(on)?.id !== entry.id) return 'Changes were made after this edit. Undo those first (Cmd+Z), then use Undo all.';
      if (on !== editorRef.current.activeTimeline) showTimeline(on);
      undo();
      return null;
    },
    [chatEntry, undo, showTimeline],
  );
  const editState = useCallback(
    (token: string) => {
      const { sameProject, entry } = chatEntry(token);
      return { sameProject, found: Boolean(entry), undone: Boolean(entry?.undone) };
    },
    // History entries change in place: the version makes cards ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatEntry, editor, version],
  );
  const chatContext = useMemo(() => {
    // (The playhead chip comes first and follows the playhead itself: ChatPanel's PlayheadChip.)
    const chips: string[] = [];
    // The marked part goes with the message too: "this part" means it.
    if (markedRange) chips.push(`Range ${shortRange(markedRange.from, markedRange.to, doc.settings.fps)}`);
    if (selection.length) chips.push(selection.length === 1 ? '1 selected clip' : `${selection.length} selected clips`);
    // As the message itself says it (turnContext): markers and agents' notes are not to-dos.
    const todo = personComments(doc.comments).length;
    if (todo) chips.push(todo === 1 ? '1 open comment' : `${todo} open comments`);
    return chips;
  }, [doc, selection, markedRange]);

  // ---- the clip bar and its sheets ----
  const selectedClips = useMemo(() => selection.map((id) => doc.clips.find((c) => c.id === id)).filter((c): c is Clip => Boolean(c)), [selection, doc.clips]);
  // ---- editing part of the video ----
  /**
   * The marked part on the selected clips: the clips it touches and its time, cut to them. Tools in
   * the clip bar then change only that part; with nothing marked they change whole clips, as before.
   */
  const partScope = useMemo(() => {
    if (!markedRange || selectedClips.length === 0) return null;
    const clips = selectedClips.filter((c) => c.start < markedRange.to && clipEnd(c) > markedRange.from).sort((a, b) => a.start - b.start);
    if (!clips.length) return { outside: true as const };
    const start = Math.max(markedRange.from, Math.min(...clips.map((c) => c.start)));
    const end = Math.min(markedRange.to, Math.max(...clips.map(clipEnd)));
    return { outside: false as const, clips, start, end };
  }, [markedRange, selectedClips]);
  const partOn = partScope && !partScope.outside ? partScope : null;
  /** The part edit of this kind already on exactly the marked part of these clips (the newest), if any. */
  const partEditFor = useCallback(
    (kind: RangeEditKind): RangeEdit | null => {
      if (!partOn) return null;
      const ids = new Set(partOn.clips.filter((c) => rangeKindsFor(doc, c).includes(kind)).map((c) => c.id));
      let found: RangeEdit | null = null;
      for (const pieces of rangeEditsById(doc).values()) {
        if (pieces[0].piece.edit !== kind || pieces.length !== ids.size || !pieces.every((x) => ids.has(x.clip.id))) continue;
        const spans = pieces.flatMap((x) => (rangeSpan(x.clip, x.piece) ? [rangeSpan(x.clip, x.piece)!] : []));
        if (!spans.length) continue;
        // Within a frame: a slow clip's part covers whole source frames, which can reach one frame further.
        if (Math.abs(Math.min(...spans.map((x) => x.start)) - partOn.start) <= 1 && Math.abs(Math.max(...spans.map((x) => x.end)) - partOn.end) <= 1) found = pieces[0].piece;
      }
      return found;
    },
    [doc, partOn],
  );
  const toolGroups = useMemo(() => {
    if (!partOn) return groupsForSelection(doc, selectedClips);
    // The dots in the bar show the part's own edits here, not the whole clip's.
    return groupsForPart(doc, partOn.clips).map((g) => ({
      ...g,
      tools: g.tools.map((t) => {
        const kinds = PART_KINDS[t.id];
        if (!kinds || t.disabled) return t;
        const edits = kinds.map((k) => partEditFor(k)).filter((e): e is RangeEdit => Boolean(e));
        // Filters shows a named look; Adjust a hand-made look or an opacity change; Volume its volume.
        const on = edits.find((e) => (t.id === 'filters' ? Boolean(e.filter) : t.id === 'adjust' ? e.edit === 'opacity' || !e.filter : true));
        return { ...t, changed: on ? true : undefined, by: on ? on.by : undefined };
      }),
    }));
  }, [doc, selectedClips, partOn, partEditFor]);
  const availableTools = useMemo(() => new Set(toolGroups.flatMap((g) => g.tools.filter((t) => !t.disabled).map((t) => t.id))), [toolGroups]);
  // A sheet whose tool the selection no longer has (another clip, nothing selected) closes.
  useEffect(() => {
    if (sheet && sheet.tool !== 'autoCaptions' && !availableTools.has(sheet.tool)) setSheet(null);
  }, [sheet, availableTools]);

  /**
   * Which selected clip a change failed on, as people can find it: "The second talk.mp4 (at 0:03): ".
   * The commands are tried one by one on a copy until one is refused.
   */
  const whichClipFailed = (d: Doc, clips: readonly Clip[], commands: readonly CommandBody[]): string | null => {
    let cur = d;
    for (const cmd of commands) {
      try {
        cur = applyCommand(cur, cmd, { commandId: 'check', author: USER, timestamp: '' });
      } catch {
        const id = 'clipId' in cmd ? cmd.clipId : null;
        const clip = clips.find((c) => c.id === id);
        if (!clip) return null;
        const name = clipName(d, clip);
        const same = [...clips].filter((c) => clipName(d, c) === name).sort((a, b) => a.start - b.start);
        const ordinal = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'][same.indexOf(clip)];
        const sec = Math.floor(clip.start / d.settings.fps);
        const at = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
        return same.length > 1 && ordinal ? `The ${ordinal} ${name} (at ${at}): ` : `${name} (at ${at}): `;
      }
    }
    return null;
  };

  /** Apply one command per selected clip as one undo step; returns why it was refused, or null. */
  const applyToSelection = useCallback(
    (make: MakeBody, label: string, quiet = false): string | null => {
      const ed = editorRef.current;
      const clips = selection.map((id) => ed.doc.clips.find((c) => c.id === id)).filter((c): c is Clip => Boolean(c));
      let commands: CommandBody[] = [];
      try {
        // (Inside: making a command can be refused too, for example an animation with no room after the playhead.)
        commands = clips.map(make).filter((b): b is CommandBody => Boolean(b));
        if (commands.length === 0) return null;
        ed.apply(commands.length === 1 ? commands[0] : { type: 'batch', label, commands }, { author: USER, baseVersion: ed.version });
        reportOverlap();
        return null;
      } catch (err) {
        if (!(err instanceof CommandError)) throw err;
        // With several clips selected, say which one could not take the change, so it can be found.
        const message = commands.length > 1 ? `${whichClipFailed(ed.doc, clips, commands) ?? ''}${err.message}` : err.message;
        if (!quiet) toast(message, true);
        return message;
      }
    },
    [selection, toast, reportOverlap],
  );

  /** A change shown in the preview while a slider is dragged (not saved until it is let go). */
  const [live, setLive] = useState<CommandBody | null>(null);
  const liveFor = useCallback(
    (make: MakeBody | null) => {
      if (!make) return setLive(null);
      const clips = selection.map((id) => editorRef.current.doc.clips.find((c) => c.id === id)).filter((c): c is Clip => Boolean(c));
      const commands = clips.map(make).filter((b): b is CommandBody => Boolean(b));
      setLive(commands.length ? { type: 'batch', label: 'live', commands } : null);
    },
    [selection],
  );
  const liveDoc = useMemo(() => {
    if (!live) return null;
    try {
      return applyCommand(doc, live, { commandId: 'live', author: USER, timestamp: '' });
    } catch {
      return null;
    }
  }, [doc, live]);

  // ---- the Crop tool: a box on the picture in the preview ----
  /** The box being dragged (shares of the clip's whole picture) while the Crop sheet is open. */
  const [cropDraft, setCropDraft] = useState<CropRect | null>(null);
  const [cropAspect, setCropAspect] = useState<AspectId>('free');
  const cropClip = sheet?.tool === 'crop' && selection.length === 1 ? selectedClip : null;
  const cropMedia = cropClip?.mediaId ? doc.media.find((m) => m.id === cropClip.mediaId) ?? null : null;
  const cropClipId = cropClip?.id ?? null;
  // A keyframed crop: the box shows the crop at the playhead, and follows it (and the keyframes).
  const cropKeyed = cropClip ? hasKeys(cropClip, CROP_PROPS) : false;
  const cropKeyedAt = cropKeyed ? `${frame}:${JSON.stringify(cropClip!.keyframes)}` : '';
  useEffect(() => {
    // Opening the tool (or picking another clip with it open) starts from the clip's crop, in any shape.
    const c = cropClipId ? editorRef.current.doc.clips.find((x) => x.id === cropClipId) : undefined;
    setCropDraft(c ? rectFromCrop(hasKeys(c, CROP_PROPS) ? cropAt(c, engine.currentFrame) : c.crop) : null);
    if (!cropKeyedAt) setCropAspect('free');
  }, [cropClipId, cropKeyedAt, engine]);
  /** The shape in box units for this picture (null: free). */
  const cropRatio = (a: AspectId) => {
    const r = ASPECTS.find((x) => x.id === a)?.ratio ?? null;
    const mw = cropMedia?.probe.width ?? doc.settings.width;
    const mh = cropMedia?.probe.height ?? doc.settings.height;
    return r === null ? null : boxRatio(r, mw, mh);
  };
  const chooseAspect = useCallback(
    (a: AspectId) => {
      setCropAspect(a);
      const k = cropRatio(a);
      setCropDraft((r) => (r ? fitAspect(clampRect(r), k) : r));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cropMedia, doc.settings.width, doc.settings.height],
  );
  /** Done or Enter: the box becomes the clip's crop (one undo step), and the tool closes. */
  const applyCrop = useCallback(() => {
    const clip = cropClipId ? editorRef.current.doc.clips.find((c) => c.id === cropClipId) : undefined;
    if (!clip || !cropDraft) return;
    const next = isFull(cropDraft) ? null : cropFromRect(clampRect(cropDraft));
    if (hasKeys(clip, CROP_PROPS)) {
      // Animated: the box is the crop at the playhead (a keyframe there, changed or added).
      const at = engine.currentFrame;
      const was = cropAt(clip, at);
      const v = next ?? { left: 0, top: 0, right: 0, bottom: 0 };
      if (JSON.stringify(v) !== JSON.stringify(was)) {
        const body = valueChange(clip, at, { cropLeft: v.left, cropTop: v.top, cropRight: v.right, cropBottom: v.bottom }, SHEET.changedPosition);
        if (body && !dispatch(body)) return;
      }
      setSheet(null);
      return;
    }
    const had = clip.crop && (clip.crop.left || clip.crop.top || clip.crop.right || clip.crop.bottom) ? clip.crop : null;
    if (JSON.stringify(next) !== JSON.stringify(had) && !dispatch({ type: 'setClipFrame', clipId: clip.id, crop: next })) return;
    setSheet(null);
  }, [cropClipId, cropDraft, dispatch, engine]);
  applyCropRef.current = applyCrop;
  const cropMode = cropClip && cropDraft ? { clipId: cropClip.id, rect: cropDraft, ratio: cropRatio(cropAspect), onChange: (r: CropRect) => setCropDraft(r) } : null;
  // ---- The Mask tool's handles and the chroma key's eyedropper (components/EffectHandles.tsx) ----
  const [pickingKey, setPickingKey] = useState(false);
  const effectClip = selection.length === 1 ? selectedClip : null;
  // Picking stops when the sheet closes or the selection changes (it works on one clip).
  useEffect(() => {
    setPickingKey(false);
  }, [sheet?.tool, effectClip?.id, selection.length]);
  const maskMode =
    sheet?.tool === 'mask' && effectClip?.mask
      ? {
          clipId: effectClip.id,
          onChange: (values: MaskValues, final: boolean) => {
            const make: MakeBody = (x) => valueChange(x, frame, values, EFFECTS.changedMask);
            if (!final) return liveFor(Object.keys(values).length ? make : null);
            liveFor(null);
            applyToSelection(make, EFFECTS.changedMask);
          },
        }
      : null;
  const pickMode =
    sheet?.tool === 'chromaKey' && pickingKey && effectClip
      ? {
          clipId: effectClip.id,
          onColor: (hex: string | null) => {
            setPickingKey(false);
            if (hex) applyToSelection((x) => ({ type: 'setChromaKey', clipId: x.id, key: { ...(x.chromaKey ?? { color: hex, ...DEFAULT_KEY }), color: hex } }), EFFECTS.changedKey);
          },
        }
      : null;
  const cropSize = cropDraft && cropMedia?.probe.width && cropMedia.probe.height ? `${Math.round(cropMedia.probe.width * (cropDraft.x1 - cropDraft.x0))} × ${Math.round(cropMedia.probe.height * (cropDraft.y1 - cropDraft.y0))} px` : null;
  /** While cropping, the preview shows the clip's whole picture (the box shows what stays). */
  const cropView = useMemo(() => {
    if (!cropClipId) return null;
    return {
      ...doc,
      clips: doc.clips.map((c) => {
        if (c.id !== cropClipId || (!c.crop && !hasKeys(c, CROP_PROPS))) return c;
        const { crop: _c, keyframes, ...rest } = c;
        const kf = omitKeys(keyframes, CROP_PROPS);
        return kf ? { ...rest, keyframes: kf } : rest;
      }),
    };
  }, [doc, cropClipId]);

  /** Set this kind of edit on the marked part (one undo step): the one already there, or a new one. */
  const applyPart = useCallback(
    (kind: RangeEditKind, value: RangeValue): string | null => {
      if (!partOn) return null;
      const existing = partEditFor(kind);
      const clips = partOn.clips.filter((c) => rangeKindsFor(doc, c).includes(kind));
      const body: CommandBody = existing
        ? { type: 'setRangeEdit', id: existing.id, edit: kind, value }
        : { type: 'setRangeEdit', id: newId('part'), edit: kind, value, parts: clips.map((c) => ({ clipId: c.id, start: partOn.start, end: partOn.end })) };
      return dispatch(body) ? null : 'refused';
    },
    [dispatch, doc, partEditFor, partOn],
  );
  /** A fresh id for a not-yet-made part edit shown while a slider is dragged (never one a project could use). */
  const liveIdRef = useRef(newId('part'));
  const livePart = useCallback(
    (kind: RangeEditKind, value: RangeValue | null) => {
      if (!partOn || !value) return setLive(null);
      const existing = partEditFor(kind);
      const clips = partOn.clips.filter((c) => rangeKindsFor(doc, c).includes(kind));
      setLive(
        existing
          ? { type: 'setRangeEdit', id: existing.id, edit: kind, value }
          : { type: 'setRangeEdit', id: liveIdRef.current, edit: kind, value, parts: clips.map((c) => ({ clipId: c.id, start: partOn.start, end: partOn.end })) },
      );
    },
    [doc, partEditFor, partOn],
  );
  const removePart = useCallback(
    (kind: RangeEditKind) => {
      const e = partEditFor(kind);
      if (e) dispatch({ type: 'removeRangeEdit', id: e.id });
    },
    [dispatch, partEditFor],
  );
  const partName = (c: Clip) => (c.mediaId ? doc.media.find((m) => m.id === c.mediaId)?.name ?? 'clip' : c.text?.split('\n')[0] ?? 'caption');
  const partRange = partOn ? shortRange(partOn.start, partOn.end, doc.settings.fps) : '';
  const partCtx: PartContext | null = partOn
    ? { range: partRange, where: partOn.clips.length === 1 ? PART.ofClip(partName(partOn.clips[0])) : PART.acrossClips(partOn.clips.length), edit: partEditFor, apply: applyPart, live: livePart, remove: removePart }
    : null;
  /** What the clip bar says while part of the video is marked. */
  const partBar = partOn
    ? { lead: PART.editing(partRange), rest: partOn.clips.length === 1 ? PART.ofName(partName(partOn.clips[0])) : PART.acrossN(partOn.clips.length), meta: PART.onlyThisPart }
    : partScope?.outside && selectedClip
      ? { lead: partName(selectedClip), rest: '', meta: PART.notOnClip }
      : null;
  /**
   * Delete with part of the video marked: that part is cut out of the selected clips under it and
   * the gap closed on their tracks (each clip is split at the part's ends; the middle goes), as one
   * undo step. Never the whole clips.
   */
  const deletePart = useCallback((): boolean => {
    if (!partOn) return false;
    const commands: CommandBody[] = [];
    const middles: string[] = [];
    for (const c of partOn.clips) {
      const a = Math.max(partOn.start, c.start);
      const b = Math.min(partOn.end, clipEnd(c));
      let mid = c.id;
      if (a > c.start) {
        mid = newId('clip');
        commands.push({ type: 'splitClip', clipId: c.id, at: a, newClipId: mid });
      }
      if (b < clipEnd(c)) commands.push({ type: 'splitClip', clipId: mid, at: b, newClipId: newId('clip') });
      middles.push(mid);
    }
    commands.push({ type: 'rippleDelete', clipIds: middles });
    const where = partOn.clips.length === 1 ? PART.ofClip(partName(partOn.clips[0])) : PART.acrossClips(partOn.clips.length);
    if (dispatch({ type: 'batch', label: PART.deletedPart(partRange, where), commands })) {
      setMarks({ in: null, out: null });
      setSheet(null);
      engine.seek(partOn.start);
      selectClip(null);
    }
    return true;
  }, [dispatch, engine, partOn, partRange, selectClip]);
  deletePartRef.current = deletePart;

  /** Click a band: select that part edit (its clips, its time) and open its tool. */
  const selectPart = useCallback(
    (id: string) => {
      const d = editorRef.current.doc;
      const pieces = rangeEditsById(d).get(id);
      if (!pieces?.length) return;
      const spans = pieces.flatMap((x) => (rangeSpan(x.clip, x.piece) ? [rangeSpan(x.clip, x.piece)!] : []));
      if (!spans.length) return;
      setMarks({ in: Math.min(...spans.map((x) => x.start)), out: Math.max(...spans.map((x) => x.end)) });
      selectClips(pieces.map((x) => x.clip.id));
      const r = pieces[0].piece;
      setSheet({ tool: r.edit === 'look' ? (r.filter ? 'filters' : 'adjust') : r.edit === 'volume' ? 'volume' : 'adjust' });
    },
    [selectClips],
  );
  /** The first-time hint, until part of the video is marked once. */
  const [partHintSeen, setPartHintSeen] = useState(() => {
    try {
      return localStorage.getItem('cutroom.partHintSeen') === '1';
    } catch {
      return false;
    }
  });
  const markRange = useCallback((range: { from: number; to: number } | null) => {
    setMarks(range ? { in: range.from, out: range.to } : { in: null, out: null });
    if (!range) return;
    setPartHintSeen(true);
    try {
      localStorage.setItem('cutroom.partHintSeen', '1');
    } catch {
      // A private window: the hint shows again next time.
    }
  }, []);
  /**
   * Escape with part of the video marked: one press goes back to editing whole clips. The marked
   * part goes, an open sheet closes, and the clips the part had selected on its track shrink back
   * to the one that was clicked (true when a part was marked).
   */
  const clearPart = useCallback(() => {
    if (marks.in === null && marks.out === null) return false;
    setMarks({ in: null, out: null });
    setSheet(null);
    if (selection.length > 1 && partSelectionRef.current && selection.every((id) => partSelectionRef.current!.ids.includes(id))) selectClip(partSelectionRef.current.clicked);
    partSelectionRef.current = null;
    return true;
  }, [marks, selection, selectClip]);
  clearPartRef.current = clearPart;
  /** Picture handles in the preview change the whole clip, so they never act while part of the video is marked. */
  const previewDispatch = useCallback(
    (body: CommandBody) => {
      if (partOn && body.type === 'setClipFrame') {
        toast(PART.dragWhole);
        return false;
      }
      return dispatch(body);
    },
    [dispatch, partOn, toast],
  );

  // A clip's look is applied in sRGB whatever the screen: the engine is told the screen's colours.
  useEffect(() => window.cutroom?.onWindowState?.((s) => engine.setDisplayColorSpace(s.colorSpace)), [engine]);

  // The preview engine follows the document, the media problems and every grant change.
  useEffect(() => {
    engine.setSources(sourcesFor(doc, mediaProblems));
    engine.setReverseProxies(readyProxies);
    engine.setProxyOffsets?.(proxyOffsets);
    engine.setSdrPreviews(sdrForEngine.ready, sdrForEngine.hdr);
    engine.setCutouts?.(cutoutCopies);
    // While a sheet's slider is dragged, the preview shows the change before it is saved.
    engine.load(liveDoc ?? cropView ?? doc);
  }, [engine, doc, liveDoc, cropView, mediaProblems, sourcesTick, sourcesFor, readyProxies, proxyOffsets, sdrForEngine, cutoutCopies]);

  // The loading state of an HDR clip whose copy is not ready: how far the copy is, and the
  // filmstrip frame at the playhead (the closest spacing made; the first picture until then).
  const hdrWaits = useMemo(() => {
    const waits = new Map<string, { status: 'waiting' | 'preparing' | 'failed'; done: number }>();
    for (const s of sdrUpdate.states) if (s.status !== 'ready') waits.set(s.path, { status: s.status, done: s.done });
    return waits;
  }, [sdrUpdate]);
  const waitFrame = useCallback(
    (path: string, sec: number): string | null => {
      const byInterval = strips.get(path);
      if (!byInterval) return null;
      let best: Strip | null = null;
      for (const st of byInterval.values()) if (st && st.interval > 0 && st.urls.length && (!best || st.interval < best.interval)) best = st;
      best ??= byInterval.get(0) ?? null;
      if (!best || best.urls.length === 0) return null;
      let i = 0;
      while (i + 1 < best.times.length && best.times[i + 1] <= sec) i += 1;
      return best.urls[i] ?? null;
    },
    [strips],
  );
  useEffect(() => engine.setHdrWaits(hdrWaits, waitFrame), [engine, hdrWaits, waitFrame]);

  /** A small frame of a media file at a source time, from the timeline's filmstrips. */
  const frameOf = useCallback(
    (path: string, sec: number): string | null => {
      const byInterval = strips.get(path);
      if (!byInterval) return null;
      let best: Strip | null = null;
      for (const st of byInterval.values()) if (st && (!best || st.interval < best.interval)) best = st;
      if (!best || best.urls.length === 0) return null;
      let i = 0;
      while (i + 1 < best.times.length && best.times[i + 1] <= sec) i += 1;
      return best.urls[i] ?? null;
    },
    [strips],
  );
  const primaryMedia = selectedClip?.mediaId ? doc.media.find((m) => m.id === selectedClip.mediaId) ?? null : null;
  const poster = selectedClip && primaryMedia && !mediaProblems.has(primaryMedia.path) ? frameOf(primaryMedia.path, framesToSeconds(selectedClip.in, doc.settings.fps)) : null;
  const lookFrame =
    selectedClip && primaryMedia && !mediaProblems.has(primaryMedia.path)
      ? frameOf(primaryMedia.path, framesToSeconds(frame >= selectedClip.start && frame < clipEnd(selectedClip) ? toClipTime(selectedClip, frame) : selectedClip.in, doc.settings.fps))
      : null;

  /** The Freeze sheet's button: a still of the frame at the playhead, `frames` long; everything after it moves right. */
  const insertFreeze = useCallback(
    (frames: number) => {
      const d = editorRef.current.doc;
      const clip = d.clips.find((c) => c.id === selectedClipId);
      const f = engine.currentFrame;
      if (!clip || clip.hold || f < clip.start || f >= clipEnd(clip)) return;
      const holdClipId = newId('clip');
      if (dispatch({ type: 'freezeFrame', clipId: clip.id, at: f, length: frames, holdClipId, restClipId: newId('clip') })) selectClip(holdClipId);
    },
    [dispatch, engine, selectClip, selectedClipId],
  );

  /** A freeze frame's new length: the hold grows or shrinks and the clips after it move with its end (one undo step). */
  const setFreezeLength = useCallback(
    (frames: number) => {
      const d = editorRef.current.doc;
      const hold = d.clips.find((c) => c.id === selectedClipId);
      if (!hold?.hold) return;
      const end = clipEnd(hold);
      const delta = frames - clipLength(hold);
      if (delta === 0) return;
      const later = d.clips.filter((c) => c.trackId === hold.trackId && c.id !== hold.id && c.start >= end);
      const move: CommandBody | null = later.length ? { type: 'moveClips', moves: later.map((c) => ({ clipId: c.id, trackId: c.trackId, start: c.start + delta })) } : null;
      const trim: CommandBody = { type: 'trimClip', clipId: hold.id, edge: 'end', delta };
      const commands: (CommandBody | null)[] = delta > 0 ? [move, trim] : [trim, move];
      dispatch({ type: 'batch', label: `Made the freeze frame ${(frames / d.settings.fps).toFixed(1)} s long`, commands: commands.filter((c): c is CommandBody => Boolean(c)) });
    },
    [dispatch, selectedClipId],
  );

  /** Media in the project that could replace this clip (fits its track). */
  const replaceCandidates = useMemo(() => {
    if (!selectedClip?.mediaId) return [];
    const track = doc.tracks.find((t) => t.id === selectedClip.trackId);
    return track ? doc.media.filter((m) => m.id !== selectedClip.mediaId && !m.fromTemplate && acceptsMedia(track, m.kind)) : [];
  }, [doc, selectedClip]);
  /** Say what a replace did when the history line has news (a gap left, or the clips after it moved). */
  const reportReplace = useCallback(() => {
    const entry = editorRef.current.history.at(-1);
    if (entry && /gap|moved|separate audio/.test(entry.summary)) toast(`${entry.summary}.`);
  }, [toast]);
  const replaceWith = useCallback(
    (mediaId: string, length: 'clip' | 'media') => {
      if (!selectedClipId) return;
      const slotId = slotOwner(editorRef.current.doc, selectedClipId);
      const slot = editorRef.current.doc.clips.find((c) => c.id === slotId);
      if (slot && isSlot(slot) && editorRef.current.doc.kit?.template) {
        if (fillSlots([slotId], [mediaId])) setSheet(null);
        return;
      }
      if (dispatch({ type: 'replaceClipMedia', clipId: selectedClipId, mediaId, length })) {
        setSheet(null);
        reportReplace();
      }
    },
    [dispatch, fillSlots, reportReplace, selectedClipId],
  );
  /** Replace with a file from disk: it is imported and swapped in as one undo step. */
  const replaceFromFile = useCallback(
    async (length: 'clip' | 'media') => {
      const clipId = selectedClipId && slotOwner(editorRef.current.doc, selectedClipId);
      if (!clipId) return;
      const results = await window.cutroom.importViaDialog();
      const r = results.find((x) => x.ok && x.kind && x.probe);
      if (!r) {
        for (const x of results) toast(`Could not import ${x.name ?? basename(x.path)}: ${x.error ?? 'unknown error'}`, true);
        return;
      }
      if (r.stamp) stampsRef.current.set(r.path, r.stamp);
      setMediaProblems((prev) => {
        if (!prev.has(r.path)) return prev;
        const next = new Map(prev);
        next.delete(r.path);
        return next;
      });
      bumpGenerations([r.path]);
      const d = editorRef.current.doc;
      const clip = d.clips.find((c) => c.id === clipId);
      const track = d.tracks.find((t) => t.id === clip?.trackId);
      if (!clip || !track) return;
      if (!acceptsMedia(track, r.kind!)) {
        toast(`"${r.name ?? basename(r.path)}" cannot go on ${track.kind} track "${track.name}", so the clip was not replaced.`, true);
        return;
      }
      const existing = d.media.find((m) => m.path === r.path);
      const media: MediaItem = existing ?? { id: newId('media'), path: r.path, name: r.name ?? basename(r.path), kind: r.kind!, probe: r.probe!, proxy: null };
      const commands: CommandBody[] = [
        ...(existing ? [] : [{ type: 'addMedia' as const, media }]),
        isSlot(clip) && d.kit?.template ? { type: 'fillSlots', fills: [{ clipId, mediaId: media.id, holdId: newId('clip') }] } : { type: 'replaceClipMedia', clipId, mediaId: media.id, length },
      ];
      const label = isSlot(clip) && d.kit?.template ? `Put "${media.name}" in a slot` : describeReplace(d, clip, media, length);
      if (dispatch(commands.length === 1 ? commands[0] : { type: 'batch', label, commands })) {
        setSheet(null);
        if (/gap|moved/.test(label)) toast(`${label}.`);
      }
    },
    [bumpGenerations, dispatch, selectedClipId, toast],
  );

  /** A tool in the clip bar: tools with settings open their sheet; the rest act at once. */
  const onTool = useCallback(
    (id: ToolId) => {
      const clip = selectedClip;
      if (!clip) return;
      switch (id) {
        case 'split':
          split();
          return;
        case 'duplicate':
          duplicateSelected();
          return;
        case 'reverse':
          applyToSelection((c) => ({ type: 'reverseClip', clipId: c.id, reverse: !clip.reverse }), clip.reverse ? 'Played clips forwards' : 'Reversed clips');
          return;
        case 'detach':
          clipAction('detachAudio', clip.id, engine.currentFrame);
          return;
        case 'cutToBeat':
          cutToBeatRef.current();
          return;
        case 'enhance': {
          const on = !clip.audioKit?.enhance;
          applyToSelection((c) => ({ type: 'setClipAudioKit', clipId: c.id, enhance: on }), on ? AUDIO_KIT.enhanceOn(selection.length) : AUDIO_KIT.enhanceOff);
          return;
        }
        case 'removeBg': {
          // A switch; the cut-out is made in the background (Tasks) and the clip switches to it when made.
          const on = !clip.removeBg;
          applyToSelection((c) => (Boolean(c.removeBg) === on ? null : { type: 'setRemoveBackground', clipId: c.id, on }), on ? REMOVE_BG.on(selection.length) : REMOVE_BG.off);
          return;
        }
        // Freeze opens its sheet like its neighbours; the sheet's button inserts the still.
      }
      if (SHEET_TOOLS.has(id)) setSheet((cur) => (cur?.tool === id ? null : { tool: id }));
    },
    [applyToSelection, clipAction, duplicateSelected, engine, selectedClip, selection.length, split],
  );
  const onAddAction = useCallback(
    (a: AddAction) => {
      if (a === 'media') void importViaDialog();
      else if (a === 'title') addText();
      else if (a === 'shape') addShape();
      else if (a === 'counter') addCounter();
      else if (a === 'loop') makeLoop();
      else if (a === 'caption') setSheet((cur) => (cur?.tool === 'autoCaptions' ? null : { tool: 'autoCaptions' }));
      else if (a === 'comment') commentAt(engine.currentFrame);
      else split();
    },
    [addText, addShape, addCounter, makeLoop, commentAt, engine, importViaDialog, split],
  );
  const focusClipBar = useCallback(() => {
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid=clip-bar] button[tabindex="0"]')?.focus());
  }, []);
  const focusSelectedClip = useCallback(() => {
    document.querySelector<HTMLElement>('[data-testid=clip][aria-selected=true]')?.focus();
  }, []);
  const trackCodes = useMemo(() => {
    const count: Record<string, number> = {};
    const letter: Record<string, string> = { video: 'V', audio: 'A', captions: 'C', text: 'T' };
    return new Map([...doc.tracks].reverse().map((t) => [t.id, `${letter[t.kind]}${(count[t.kind] = (count[t.kind] ?? 0) + 1)}`]));
  }, [doc.tracks]);

  // History counts agent changes you have not seen yet; opening History clears it. Your own changes never count.
  const [historySeen, setHistorySeen] = useState(() => editor.history.length);
  useEffect(() => setHistorySeen(editor.history.length), [editor]);
  useEffect(() => {
    if (panel === 'history') setHistorySeen(editor.history.length);
  }, [panel, editor, version]);
  const unseenHistory = panel === 'history' ? 0 : editor.history.slice(historySeen).filter((h) => h.author.kind === 'agent' && !h.targetId).length;

  /** Ask Claude: the comment goes into the chat composer as a context chip (the chat opens). */
  const askClaude = useCallback(
    (id: string) => {
      setAskRefs((r) => (r.includes(id) ? r : [...r, id]));
      setChatOpenTo(true);
      window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('[data-testid=chat-input]')?.focus(), 0);
    },
    [setChatOpenTo],
  );
  const chatRefs = useMemo(
    () =>
      askRefs.flatMap((id) => {
        const c = doc.comments.find((x) => x.id === id);
        if (!c) return [];
        const clip = doc.clips.find((x) => x.id === c.clipId) ?? (c.endClipId ? doc.clips.find((x) => x.id === c.endClipId) : undefined);
        const place = notePlace(doc.clips, c);
        const at = place ? formatTimecode(place.start, doc.settings.fps) : '';
        return [{ id, label: c.text, text: `My comment at ${at} on ${clipName(doc, clip)}: "${c.text}"` }];
      }),
    [askRefs, doc],
  );

  /** The slots of the template this project was made from (none in any other project). */
  const slots = useMemo(() => projectSlots(doc), [doc]);
  const showSlot = useCallback(
    (s: SlotInfo) => {
      selectClip(s.clipIds[0]);
      seek(s.start);
    },
    [seek, selectClip],
  );

  const saved = settings?.layout;
  const layout = layoutFor(
    winWidth,
    { chat: chatOpen, panel: panel !== null },
    { mediaWidth: mediaLive ?? saved?.mediaWidth, panelWidth: panelLive ?? saved?.panelWidth, chatWidth: chatLive ?? saved?.chatWidth },
  );
  overlayPanelRef.current = layout.panelMode === 'overlay';
  /** The timeline's height: the one dragged (or the default), fitted to the window so the preview keeps its room. */
  const timelineHeight = timelineHeightFor(winHeight, timelineLive ?? saved?.timelineHeight);
  /** Save a dragged size in the app's settings (null: back to the default). */
  const saveSize = (key: 'mediaWidth' | 'panelWidth' | 'chatWidth' | 'timelineHeight', v: number | null) => settings && void changeSettings({ layout: { [key]: v } });

  const audioNote = kitWork.enhancing ? AUDIO_KIT.preparing : kitWork.findingSpeech ? AUDIO_KIT.findingSpeech : null;
  /** B while playing (a beat) or Shift+B (a drop): a marker at the playhead on the music there (the selected audio clip first). */
  tapBeatRef.current = (kind: MarkerKind = 'beat') => {
    const d = editorRef.current.doc;
    const f = engine.currentFrame;
    const audioTracks = new Set(d.tracks.filter((t) => t.kind === 'audio').map((t) => t.id));
    const under = d.clips.filter((c) => audioTracks.has(c.trackId) && c.mediaId && f >= c.start && f < c.start + (c.length ?? c.out - c.in));
    const clip = under.find((c) => c.id === selectedClip?.id) ?? under.find(hasMarkers) ?? under[0];
    if (!clip) {
      toast(AUDIO_KIT.noMusic);
      return true;
    }
    const sec = kitSeconds(timelineToSource(clip, f), d.settings.fps);
    dispatch({ type: 'setClipAudioKit', clipId: clip.id, ...addMarker(clip.audioKit, sec, kind) });
    return true;
  };
  /** The track "Cut to the beat" works on: the lowest video track. */
  const cutTrack = [...doc.tracks].reverse().find((t) => t.kind === 'video') ?? null;
  /**
   * Cut to the beat: the clips (of one track) laid end to end, each ending on a beat of `beatsFrom`.
   * From the Beats sheet: the lowest video track, on the music's beats. From the clip bar: the
   * selected clips (or, with one selected, its whole track), on the beats of the other tracks.
   */
  const cutToBeat = (every: number | 'drop', trackId: string, clipIds: readonly string[] | null, beatsFrom: (c: Clip) => boolean) => {
    const d = editorRef.current.doc;
    const targets = d.clips.filter((c) => c.trackId === trackId && (!clipIds || clipIds.includes(c.id)));
    // Drops count as beats; "Drops" cuts on the drops only.
    const from = { ...d, clips: d.clips.filter(beatsFrom) };
    const plan = beatCuts(targets, every === 'drop' ? timelineDrops(from) : timelineBeats(from), every === 'drop' ? 1 : every);
    const commands: CommandBody[] = [];
    for (const p of plan) {
      const now = d.clips.find((c) => c.id === p.id)!;
      const len = now.length ?? now.out - now.in;
      if (p.length !== len) commands.push({ type: 'trimClip', clipId: p.id, edge: 'end', delta: p.length - len });
      if (p.start !== now.start) commands.push({ type: 'moveClip', clipId: p.id, trackId: now.trackId, start: p.start });
    }
    if (commands.length) dispatch({ type: 'batch', label: AUDIO_KIT.cutHistory(new Set(commands.map((c) => ('clipId' in c ? c.clipId : ''))).size), commands });
    else toast(every === 'drop' ? AUDIO_KIT.noDropCut : AUDIO_KIT.noBeatCut);
  };
  cutToBeatRef.current = () => {
    const d = editorRef.current.doc;
    const picked = selection.map((id) => d.clips.find((c) => c.id === id)).filter((c): c is Clip => Boolean(c));
    const track = picked.at(-1)?.trackId;
    if (!track) return;
    const ids = picked.filter((c) => c.trackId === track).map((c) => c.id);
    cutToBeat(1, track, ids.length > 1 ? ids : null, (c) => c.trackId !== track);
  };
  const sheetCtx: SheetContext | null = selectedClip ? { doc, clip: selectedClip, clips: selectedClips, fps: doc.settings.fps, apply: applyToSelection, live: liveFor, part: partCtx, frame, seek } : null;
  toggleSheetKeysRef.current = () => {
    const props = sheet ? SHEET_KEY_PROPS[sheet.tool] : undefined;
    if (!props || !sheetCtx || sheetCtx.part) return;
    const at = engine.currentFrame;
    applyToSelection((x) => toggleKeys(x, props, at, KEYS.changedKeys), KEYS.changedKeys);
  };
  const sheetEdits = sheet ? TOOL_EDITS[sheet.tool] ?? [] : [];
  /** The part edits the open sheet works on (its kinds for this tool). */
  const sheetPartKinds: readonly RangeEditKind[] = sheet ? PART_KINDS[sheet.tool] ?? [] : [];
  const sheetParts = partOn ? sheetPartKinds.map((k) => partEditFor(k)).filter((e): e is RangeEdit => Boolean(e)) : [];
  const activePartId = partOn ? (sheetParts[0] ?? partEditFor('look') ?? partEditFor('volume') ?? partEditFor('opacity'))?.id ?? null : null;
  const sheetGroup = sheet ? toolGroups.find((g) => g.tools.some((t) => t.id === sheet.tool))?.id ?? 'edit' : 'edit';
  // Reset is enabled only while one of the sheet's edits is on a selected clip; "by" names who set them.
  const sheetEditsOn = sheetEdits.filter((k) => selectedClips.some((c) => editValue(c, k) !== undefined));
  // Filters and Adjust are one look: their Reset names the filter when one is on.
  const lookFilter = selectedClips.find((c) => c.filter)?.filter ?? null;
  const sheetReset = (() => {
    if (!sheet) return null;
    if (partOn) {
      if (!sheetPartKinds.length) return null;
      return {
        name: PART.resetName(sheetPartKinds),
        hint: PART.resetHint(sheetPartKinds, partRange),
        onReset: sheetParts.length ? () => dispatch(sheetParts.length === 1 ? { type: 'removeRangeEdit', id: sheetParts[0].id } : { type: 'batch', label: 'Removed the adjustments on this range', commands: sheetParts.map((e) => ({ type: 'removeRangeEdit' as const, id: e.id })) }) : undefined,
      };
    }
    if (!sheetEdits.length) return null;
    const own = TOOL_RESET[sheet.tool];
    const hint = sheet.tool === 'filters' && lookFilter ? SHEET.resetLookWithFilter(filterName(lookFilter)) : own?.hint ?? RESET_HINT[sheetEdits[0]];
    return {
      name: own?.name ?? RESET_NAME[sheetEdits[0]],
      hint,
      onReset: sheetEditsOn.length
        ? () => {
            if (sheet.tool === 'crop') setCropDraft(rectFromCrop(undefined));
            applyToSelection((c) => {
              const on = sheetEditsOn.filter((k) => editValue(c, k) !== undefined);
              if (on.length === 0) return null;
              const bodies: CommandBody[] = on.map((edit) => ({ type: 'resetClipEdit', clipId: c.id, edit }));
              return bodies.length === 1 ? bodies[0] : { type: 'batch', label: 'Reset edits', commands: bodies };
            }, 'Reset edits');
          }
        : undefined,
    };
  })();
  const sheetBy = partOn ? sheetParts.map((e) => e.by) : selectedClips.flatMap((c) => sheetEditsOn.filter((k) => editValue(c, k) !== undefined).map((k) => editAuthor(c, k))).filter((a): a is NonNullable<typeof a> => Boolean(a));
  // ---- auto captions: the sheet's choices, the job's progress, Cancel.
  const autoOpen = sheet?.tool === 'autoCaptions';
  useEffect(() => {
    if (!autoOpen) return;
    let live = true;
    void window.cutroom?.sttStatus().then((st) => live && setSttStatus(st)).catch(() => undefined);
    void window.cutroom?.chatSetup().then((st) => live && setClaudeReady(st.state !== 'none' || st.unsure)).catch(() => live && setClaudeReady(false));
    const off = window.cutroom?.onSttStatus((st) => setSttStatus(st));
    return () => {
      live = false;
      off?.();
    };
  }, [autoOpen]);
  const generateCaptions = useCallback(async () => {
    if (autoAbortRef.current) return;
    const abort = new AbortController();
    autoAbortRef.current = abort;
    const job = `cap${Date.now().toString(36)}`;
    autoJobRef.current = job;
    setAutoRun({ phase: 'waiting', value: 0 });
    // The timeline the captions are for: they land there, whatever is shown when they finish.
    const tl = editorRef.current.activeTimeline;
    const d0 = editorRef.current.doc;
    const c = autoChoicesRef.current;
    const source = effectiveSource(d0, c.source);
    const style = autoPresets(settings?.textPresets ?? [], d0).find((p) => p.name === c.preset)?.style ?? null;
    // The two Claude rules only when Claude is set up (the sheet shows "Needs Claude" otherwise).
    const rules = claudeReadyRef.current === false ? { ...c.rules, latin: false, acronyms: false } : c.rules;
    const m = marksRef.current;
    const range = m.in !== null && m.out !== null && m.out > m.in ? { start: m.in, end: m.out } : null;
    try {
      if (!source) throw new AutoCaptionError(AUTO.noSpeech);
      const r = await makeAutoCaptions(() => viewOf(editorRef.current.doc, tl), { source, range, language: c.language, keywords: c.keywords, rules, style, maxChars: c.maxChars, lines: c.lines }, window.cutroom, job, (phase, value) => {
        if (!abort.signal.aborted) setAutoRun({ phase, value });
      }, abort.signal);
      if (abort.signal.aborted) throw new AutoCaptionStopped('Stopped.');
      if (dispatch(r.body, tl)) toast(AUTO.added(r.count));
    } catch (e) {
      if (abort.signal.aborted || e instanceof AutoCaptionStopped) toast(AUTO.stopped);
      else toast(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e), true);
    } finally {
      autoAbortRef.current = null;
      setAutoRun(null);
    }
  }, [dispatch, settings, toast]);
  const cancelCaptions = useCallback(() => {
    autoAbortRef.current?.abort();
    void window.cutroom?.sttCancel(autoJobRef.current);
  }, []);
  const autoEl = autoOpen ? (
    <ToolSheet tool="autoCaptions" group="text" icon={Captions} onClose={closeSheetToTool}>
      <AutoCaptionsSheet
        doc={doc}
        choices={autoChoices}
        onChoices={setAutoChoices}
        saved={settings?.textPresets ?? []}
        range={markedRange ? shortRange(markedRange.from, markedRange.to, doc.settings.fps) : null}
        claudeReady={claudeReady}
        stt={sttStatus}
        onRetrySetup={() => void window.cutroom?.sttPrepare().then(setSttStatus)}
        running={autoRun}
        onGenerate={() => void generateCaptions()}
        onCancel={cancelCaptions}
      />
    </ToolSheet>
  ) : null;

  const sheetEl =
    autoEl ??
    (sheet && sheetCtx && availableTools.has(sheet.tool) ? (
      <ToolSheet
        tool={sheet.tool}
        group={sheetGroup}
        icon={TOOL_ICON[sheet.tool]}
        onClose={closeSheetToTool}
        reset={sheetReset}
        by={sheetBy}
        pageKey={selectedClip?.id}
        headerKeys={SHEET_KEY_PROPS[sheet.tool] ? <SheetKey c={sheetCtx} props={SHEET_KEY_PROPS[sheet.tool]!} /> : undefined}
        part={partCtx && sheetPartKinds.length ? { range: partCtx.range, where: partCtx.where } : null}
      >
        {sheet.tool === 'speed' && <SpeedSheet c={sheetCtx} />}
        {sheet.tool === 'freeze' && <FreezeSheet c={sheetCtx} at={frame} onLength={setFreezeLength} onInsert={insertFreeze} />}
        {sheet.tool === 'replace' && <ReplaceSheet c={sheetCtx} slot={slots.find((s) => s.clipIds.includes(slotOwner(doc, sheetCtx.clip.id)))} candidates={replaceCandidates} onPick={replaceWith} onChooseFile={(m) => void replaceFromFile(m)} />}
        {sheet.tool === 'position' && <PositionSheet c={sheetCtx} />}
        {sheet.tool === 'crop' && <CropSheet aspect={cropAspect} onAspect={chooseAspect} onDone={applyCrop} size={cropSize} c={sheetCtx} />}
        {sheet.tool === 'background' && <BackgroundSheet c={sheetCtx} />}
        {sheet.tool === 'mask' && <MaskSheet c={sheetCtx} />}
        {sheet.tool === 'border' && <BorderSheet c={sheetCtx} />}
        {sheet.tool === 'chromaKey' && <ChromaKeySheet c={sheetCtx} picking={pickingKey} onPick={setPickingKey} />}
        {sheet.tool === 'filters' && <FiltersSheet c={sheetCtx} frameUrl={lookFrame} />}
        {sheet.tool === 'adjust' && <AdjustSheet c={sheetCtx} />}
        {sheet.tool === 'start' && <TransitionSheet key={selectedClip!.id} c={sheetCtx} edge="in" autoCrossfade={sheet.auto} />}
        {sheet.tool === 'end' && <TransitionSheet key={selectedClip!.id} c={sheetCtx} edge="out" />}
        {sheet.tool === 'volume' && <VolumeSheet c={sheetCtx} />}
        {sheet.tool === 'bleep' && <BleepSheet c={sheetCtx} range={markedRange} />}
        {sheet.tool === 'ducking' && <DuckingSheet c={sheetCtx} />}
        {sheet.tool === 'beats' && (
          <BeatsSheet
            c={sheetCtx}
            snapBeats={snapBeats && snapping}
            onSnapBeats={(on) => {
              setSnapBeats(on);
              if (on) setSnapping(true);
            }}
            onCut={(every) => {
              const music = selectedClip?.id;
              if (cutTrack && music) cutToBeat(every, cutTrack.id, null, (c) => c.id === music);
            }}
            cutTrack={cutTrack?.name ?? null}
          />
        )}
        {sheet.tool === 'editText' && <EditTextSheet c={sheetCtx} onDraft={setDraft} onCommit={flushDraft} />}
        {sheet.tool === 'animate' && (
          <TextAnimSheet
            key={selectedClip!.id}
            c={sheetCtx}
            saved={settings?.animPresets ?? []}
            onRenamePreset={(name, next) => changePreset('animPresets', name, next)}
            onDeletePreset={(name) => changePreset('animPresets', name, null)}
            onSavePreset={(name, animation) => {
              const list = settings?.animPresets ?? [];
              void changeSettings({ animPresets: [...list.filter((p) => p.name !== name), { name, animation }] }).then(() => toast(TEMPLATES.presetSaved(name)));
            }}
          />
        )}
        {sheet.tool === 'style' && (
          <StyleSheet
            c={sheetCtx}
            presets={settings?.textPresets ?? []}
            fontFiles={settings?.fontFiles ?? []}
            onSavePreset={(name, style) => {
              const others = (settings?.textPresets ?? []).filter((x) => x.name !== name);
              void changeSettings({ textPresets: [...others, { name, style }] }).then(() => toast(`Saved the style "${name}".`));
            }}
            onRenamePreset={(name, next) => changePreset('textPresets', name, next)}
            onDeletePreset={(name) => changePreset('textPresets', name, null)}
          />
        )}
      </ToolSheet>
    ) : null);

  /** Pictures on the timeline whose size "Match a clip" can take (one per file), and the first video's frame rate. */
  const sizeSources = useMemo(() => {
    const used = new Set(doc.clips.map((c) => c.mediaId));
    return doc.media.filter((m) => used.has(m.id) && m.kind !== 'audio' && m.probe.width && m.probe.height).map((m) => ({ id: m.id, name: m.name, width: m.probe.width!, height: m.probe.height! }));
  }, [doc.clips, doc.media]);
  const firstVideoFps = useMemo(() => {
    const first = [...doc.clips].filter((c) => doc.media.find((m) => m.id === c.mediaId)?.kind === 'video').sort((a, b) => a.start - b.start)[0];
    const m = first ? doc.media.find((x) => x.id === first.mediaId) : doc.media.find((x) => x.kind === 'video');
    const f = m?.probe.fps;
    return f && f >= LIMITS.minFps && f <= LIMITS.maxFps ? f : null;
  }, [doc.clips, doc.media]);
  // A frame rate change moves every time onto the new rate's frames (core/projectSettings.ts): with
  // clips or comments in any timeline their timing can shift a little, so the popover asks first.
  const rateNeedsConfirm = useMemo(() => allTimelines(doc).some((t) => t.data.clips.length > 0 || t.data.comments.length > 0), [doc]);

  const sheetHeight = sheetLive ?? settings?.layout.sheetHeight ?? SHEET_HEIGHT.default;
  const chatDocked = chatOpen && layout.chatMode === 'dock';
  const panelDocked = panel !== null && layout.panelMode === 'dock';
  return (
    <div
      className="app"
      style={{
        ['--timeline-h' as string]: `${timelineHeight}px`,
        ['--media-w' as string]: `${layout.media}px`,
        ['--panel-w' as string]: `${layout.panel}px`,
        ['--chat-w' as string]: `${layout.chat}px`,
      }}
    >
      <Titlebar
        projectName={projectName}
        saveStatus={saveStatus}
        onSaveAction={() => {
          const problem = saveStatus.problem;
          if (problem === 'readonly' || problem === 'changed' || problem === 'moved') void saveElsewhere();
          else void autosaverRef.current.retryNow();
        }}
        onRename={renameProject}
        renameRequest={renameRequest}
        canUndo={editor.canUndo}
        canRedo={editor.canRedo}
        undoLabel={editor.nextUndo?.summary}
        redoLabel={editor.nextRedo?.summary}
        onNew={newProject}
        onHome={window.cutroom?.home ? goHome : undefined}
        onOpen={open}
        onSaveCopy={() => void saveCopy()}
        onMakeTemplate={() => void makeTemplate()}
        onTemplates={() => setTemplatesOpen(true)}
        onNotes={() => setNotesOpen(true)}
        onUndo={undo}
        onRedo={redo}
        onSettings={openSettings}
        onExport={openExport}
        exportProgress={exportState.progress}
        settings={doc.settings}
        version={version}
        sizeSources={sizeSources}
        firstVideoFps={firstVideoFps}
        rateNeedsConfirm={rateNeedsConfirm}
        onProjectChange={(change) => dispatch({ type: 'setSettings', settings: change })}
      />
      <div className={`body${chatDocked ? ' with-chat' : ''}`}>
        {agentsOpen && (
          <div className="work agents-work">
            <AgentsPage
              model={settings?.chat?.model ?? 'claude-opus-5-5'}
              onModel={(model) => settings && void changeSettings({ chat: { ...settings.chat, model } })}
              onClose={() => setAgentsOpen(false)}
              onNotice={(t) => toast(t)}
              onOpenKey={() => openSettingsAt({ section: 'agents', row: 'api-key' })}
            />
            {/* Toasts show here while the timeline (their usual place) is hidden. */}
            <div className="tl-footer">
              <Toasts toasts={homeMode ? NO_TOASTS : toasts} onDismiss={dismissToast} />
            </div>
          </div>
        )}
        <div className="work" hidden={agentsOpen}>
          <div className={`upper${panelDocked ? ' with-panel' : ''}`}>
            <div className={`left-col${sheetEl ? ' with-sheet' : ''}`} style={{ ['--sheet-h' as string]: `${sheetHeight}px` }}>
              <LeftTabs tab={leftTab} onTab={setLeftTab} />
              {leftTab === 'sfx' ? (
                <SoundEffectsPanel onAdd={(name) => void addSoundEffect(name)} onMediaDrag={setMediaDrag} />
              ) : (
                <MediaBin doc={doc} mediaProblems={mediaProblems} onImport={() => void importViaDialog()} onAddToTimeline={(ids) => addMediaToTimeline(ids)} onPreview={(m) => { engine.pause(); setPreviewed(m); }} onRemove={removeMediaFiles} onMediaDrag={setMediaDrag} reveal={reveal} sdrStates={sdrStates} sdrSummary={sdrUpdate.summary} onRetrySdr={retrySdr} />
              )}
              {sheetEl && (
                <SheetSplit
                  height={sheetHeight}
                  onLive={setSheetLive}
                  onCommit={(h) => settings && void changeSettings({ layout: { sheetHeight: h } })}
                />
              )}
              {sheetEl}
            </div>
            {/* The dividers beside Media and the docked panel sit in the gaps (app.css, .pane-divider). */}
            <PaneDivider
              className="media-split"
              size={layout.media}
              range={() => columnRange(layout, 'media')}
              grow="ArrowRight"
              label={SPLIT.media}
              tip={SPLIT.mediaTip}
              testId="media-split"
              onLive={setMediaLive}
              onCommit={(v) => saveSize('mediaWidth', v)}
            />
            {panelDocked && (
              <PaneDivider
                className="panel-split"
                size={layout.panel}
                range={() => columnRange(layout, 'panel')}
                grow="ArrowLeft"
                label={SPLIT.panel}
                tip={SPLIT.panelTip}
                testId="panel-split"
                onLive={setPanelLive}
                onCommit={(v) => saveSize('panelWidth', v)}
              />
            )}
            <Preview
              top={<ProposalBar doc={doc} onSwitch={showTimeline} onAccept={acceptProposal} onReject={rejectProposal} />}
              engine={engine}
              frame={frame}
              duration={duration}
              playing={playing}
              rate={rate}
              fps={doc.settings.fps}
              empty={doc.clips.length === 0}
              onTogglePlay={togglePlay}
              onSeek={seek}
              onCommentAtPlayhead={() => commentAt(engine.currentFrame)}
              onAddCaption={() => addCaption()}
              onCopyTimecode={() => copyTimecode(engine.currentFrame)}
              onPlayRange={markedRange ? playRange : undefined}
              fullScreen={fullScreen}
              onToggleFullScreen={toggleFullScreen}
              doc={doc}
              selectedClipId={selectedClipId}
              onSelectClip={selectClip}
              onBackdrop={() => {
                // The black around the picture, like empty track space: no clip selected, whole clips again.
                selectClip(null);
                if (markedRange) markRange(null);
              }}
              dispatch={previewDispatch}
              locked={partOn ? PART.dragWhole : null}
              onLocked={(m) => toast(m)}
              crop={cropMode}
              mask={maskMode}
              pick={pickMode}
              audioNote={audioNote}
              preparingReverse={(() => {
                const c = clipsUnderPlayhead.find((x) => x.reverse && !retimeStatus(x));
                return c ? reverseStatus(c) : null;
              })()}
              preparingSpeed={(() => {
                for (const c of clipsUnderPlayhead) {
                  const st = retimeStatus(c);
                  if (st) return st;
                }
                return null;
              })()}
              preparingCutout={(() => {
                // A clip under the playhead whose background is still being removed.
                for (const c of clipsUnderPlayhead) {
                  if (!c.removeBg) continue;
                  const st = cutoutOf.get(c.id);
                  if (st?.status === 'ready') continue;
                  if (!st || st.status === 'waiting') return REMOVE_BG.waiting;
                  if (st.status === 'working') return REMOVE_BG.working(st.progress === null ? null : Math.max(1, Math.min(99, Math.round(st.progress * 100))));
                  return st.status === 'failed' ? REMOVE_BG.failed : REMOVE_BG.stopped;
                }
                return null;
              })()}
            />
            {panel && (
              <SidePanel
                tab={panel}
                onTab={setPanel}
                onClose={() => setPanel(null)}
                tasks={tasks}
                onTaskCancel={(id) => void window.cutroom?.cancelTask(id).catch(() => undefined)}
                onTaskRetry={(id) => void window.cutroom?.retryTask(id).catch(() => undefined)}
                onTaskDismiss={(id) => void window.cutroom?.dismissTask(id).catch(() => undefined)}
                onOpenMachines={() => openSettingsAt({ section: 'machines', row: 'machines' })}
                overlay={layout.panelMode === 'overlay'}
                doc={doc}
                history={editor.history}
                version={version}
                selectedCommentId={selectedCommentId}
                onNewComment={() => commentAt(engine.currentFrame)}
                filters={panelFilters}
                onFilters={setPanelFilters}
                onSelectComment={(id, clipId, timelineFrame, timeline) => {
                  // A note on another timeline (All timelines): show that timeline first, with its own view.
                  if (timeline && timeline !== editorRef.current.activeTimeline) {
                    showTimeline(timeline);
                    if (editorRef.current.activeTimeline !== timeline) return;
                  }
                  setSelectedCommentId(id);
                  // (A range that starts on empty timeline has no start clip.)
                  selectClip(clipId || null);
                  engine.seek(timelineFrame);
                }}
                onSelectEntry={(entry, timeline) => {
                  // A History line goes to its timeline and the clip it changed (reading and going there only; undo stays per timeline).
                  if (timeline && timeline !== editorRef.current.activeTimeline) {
                    showTimeline(timeline);
                    if (editorRef.current.activeTimeline !== timeline) return;
                  }
                  const clip = entry.clip ? editorRef.current.doc.clips.find((c) => c.id === entry.clip) : undefined;
                  if (!clip) return;
                  setSelectedCommentId(null);
                  selectClip(clip.id);
                  engine.seek(clip.start);
                }}
                onResolveComment={(id) => dispatch({ type: 'resolveComment', commentId: id })}
                onDeleteComment={(id) => dispatch({ type: 'deleteComment', commentId: id })}
                onSetNoteKind={(id, kind) => dispatch({ type: 'setNoteKind', commentId: id, kind })}
                onMarkerColor={(id, color) => dispatch({ type: 'setMarkerColor', commentId: id, color })}
                onEditNote={(id, change) => dispatch({ type: 'editComment', commentId: id, ...change })}
                onNewMarker={addMarkerHere}
                onAskClaude={askClaude}
                onSelectArchived={(a, timeline) => {
                  if (timeline && timeline !== editorRef.current.activeTimeline) {
                    showTimeline(timeline);
                    if (editorRef.current.activeTimeline !== timeline) return;
                  }
                  // Back to where the comment was: its clip, if it is still on the timeline, else its saved time.
                  const clip = editorRef.current.doc.clips.find((c) => c.id === a.comment.clipId);
                  setSelectedCommentId(null);
                  if (clip) {
                    selectClip(clip.id);
                    engine.seek(Math.max(clip.start, Math.min(clipEnd(clip) - 1, toTimelineTime(clip, a.comment.at))));
                  } else if (a.timelineAt !== undefined) {
                    selectClip(null);
                    const end = timelineDuration(editorRef.current.doc);
                    if (a.timelineAt >= end) {
                      // That moment is past the end now: show the end and say why.
                      engine.seek(end);
                      toast('That part of the video was removed; showing the end of the timeline.');
                    } else engine.seek(a.timelineAt);
                  } else toast(TOASTS.oldComment);
                }}
              />
            )}
          </div>
          <PaneDivider
            className="splitter"
            size={timelineHeight}
            range={() => timelineRange(window.innerHeight)}
            grow="ArrowUp"
            label={SPLIT.timeline}
            tip={SPLIT.timelineTip}
            testId="timeline-split"
            onLive={setTimelineLive}
            onCommit={(v) => saveSize('timelineHeight', v)}
          />
          <ClipBar
            doc={doc}
            clips={selectedClips}
            groups={toolGroups}
            openTool={sheetEl ? sheet?.tool ?? null : null}
            preparingReverse={Boolean(selectedClip && reverseStatus(selectedClip) === 'pending')}
            poster={poster}
            problem={primaryMedia ? mediaProblems.get(primaryMedia.path) : undefined}
            trackCodes={trackCodes}
            onTool={onTool}
            onAdd={onAddAction}
            onDelete={() => deleteSelected()}
            onLeave={focusSelectedClip}
            onEscape={closeSheetToClip}
            part={partBar}
            deletesPart={Boolean(partOn)}
            onCommand={dispatch}
            lead={
              selectedClips.length === 1 && primaryMedia?.animation ? (
                <AnimationTools
                  media={primaryMedia}
                  status={primaryMedia.animation.placeholder ? animationStatus(primaryMedia.id) : null}
                  onEdit={() => setEditAnimation(primaryMedia.id)}
                  onRender={() => renderAnimation(primaryMedia.id)}
                  onCancel={() => void window.cutroom?.cancelAnimation(primaryMedia.id).catch(() => undefined)}
                  machines={renderMachines}
                  onRenderOn={(machine) => void window.cutroom?.renderAnimationOn(primaryMedia.id, machine).catch(() => undefined)}
                />
              ) : undefined
            }
          />
          <div className="bar-gap" aria-hidden />
          <Timeline
            slotsBar={
              slots.some((s) => s.empty) ? (
                <SlotsBar
                  slots={slots}
                  files={doc.media.filter((m) => !m.fromTemplate && m.kind !== 'audio').length}
                  working={chat.state.working}
                  onShow={showSlot}
                  onMake={() => {
                    setChatOpenTo(true);
                    chat.queue({ text: SLOTS.ask, attachments: [], mode: 'normal', own: true });
                  }}
                />
              ) : null
            }
            tabs={
              <TimelineTabs
                doc={doc}
                onSwitch={showTimeline}
                onAdd={addTimelineTab}
                onDuplicate={duplicateTimelineTabs}
                onRename={renameTimelineTab}
                onDelete={deleteTimelineTabs}
              />
            }
            doc={doc}
            frame={frame}
            playhead={engine}
            playing={playing}
            followRequest={followRequest}
            sdrStatus={sdrStatus}
            animationStatus={animationStatus}
            onRenderAnimation={renderAnimation}
            zoom={zoom}
            onZoom={setZoom}
            views={timelineViews}
            snapping={snapping}
            marks={marks}
            reverseStatus={reverseStatus}
            onToggleSnap={() => setSnapping((v) => !v)}
            snapBeats={snapBeats}
            markerLaneClipId={sheet?.tool === 'beats' ? selectedClip?.id ?? null : null}
            onToggleSnapBeats={() => {
              const on = !(snapBeats && snapping);
              setSnapBeats(on);
              if (on) setSnapping(true);
            }}
            mediaDrag={mediaDrag}
            selectedClipId={selectedClipId}
            selectedClipIds={selection}
            onSelectClips={selectClips}
            selectedCommentId={selectedCommentId}
            mediaProblems={mediaProblems}
            onResolveComment={(id) => dispatch({ type: 'resolveComment', commentId: id })}
            onDeleteComment={(id) => dispatch({ type: 'deleteComment', commentId: id })}
            onSelectClip={selectClip}
            onSelectComment={(id) => setSelectedCommentId(id)}
            onSeek={seek}
            dispatch={dispatch}
            slots={slots}
            onDropMedia={(id, trackId, at, slotClipId) => {
              // Several files selected in Media were dragged together: all of them, in the list's order.
              const together = mediaDragRef.current?.ids;
              addMediaToTimeline(together && together.length > 1 && together.includes(id) ? together : id, trackId, at, slotClipId);
            }}
            onAddTrack={addTrack}
            onAddCaption={(trackId) => addCaption(trackId)}
            onClipAction={clipAction}
            onAddRangeComment={addRangeComment}
            onNotice={(text) => toast(text)}
            onInfo={(text) => toast(text)}
            commentRequest={commentRequest}
            onComment={() => commentAt(engine.currentFrame)}
            tool={timelineTool}
            onTool={setTimelineTool}
            onTransitionAt={(clipId) => {
              selectClip(clipId);
              setSheet({ tool: 'start', auto: Date.now() });
            }}
            onFocusClipBar={focusClipBar}
            onStrips={setStrips}
            footer={agentsOpen ? null : <Toasts toasts={homeMode ? NO_TOASTS : toasts} onDismiss={dismissToast} />}
            onMarkRange={markRange}
            showPartHint={!partHintSeen && Boolean(selectedClip?.mediaId)}
            onSelectPart={selectPart}
            onSelectPartClips={(ids, clicked) => {
              selectClips(ids);
              partSelectionRef.current = { ids: [...ids], clicked };
            }}
            activePartId={activePartId}
          />
        </div>
        {chatDocked && (
          <PaneDivider
            className="chat-split"
            size={layout.chat}
            range={() => columnRange(layout, 'chat')}
            grow="ArrowLeft"
            label={SPLIT.chat}
            tip={SPLIT.chatTip}
            testId="chat-split"
            onLive={setChatLive}
            onCommit={(v) => saveSize('chatWidth', v)}
          />
        )}
        {chatOpen && (
          <ChatPanel
            overlay={layout.chatMode === 'overlay'}
            chat={chat.state}
            onClear={chat.clear}
            box={chat.box}
            onQueue={chat.queue}
            onUnqueue={chat.unqueue}
            onTaken={chat.taken}
            onClose={() => setChatOpenTo(false)}
            openComments={personComments(doc.comments).length}
            foreignComments={personComments(doc.comments).filter((c) => !ownCommentsRef.current.has(c.id)).length}
            frameAspect={doc.settings.width / Math.max(1, doc.settings.height)}
            contextChips={chatContext}
            playhead={{ source: engine, fps: doc.settings.fps }}
            references={chatRefs}
            onRemoveReference={(id) => setAskRefs((r) => r.filter((x) => x !== id))}
            onClearReferences={() => setAskRefs([])}
            onShowClips={showClips}
            onUndoEdit={undoEdit}
            editState={editState}
            onNotice={(t) => toast(t)}
            model={settings?.chat?.model}
            onModel={(model) => settings && void changeSettings({ chat: { ...settings.chat, model } })}
            onManageAgents={openAgents}
            onOpenAccess={() => openSettingsAt({ section: 'agents', row: 'access' })}
            onOpenKey={() => openSettingsAt({ section: 'agents', row: 'api-key' })}
            mediaRef={(id) => {
              const m = editorRef.current.doc.media.find((x) => x.id === id);
              return m && !mediaProblems.has(m.path) ? { path: m.path, name: m.name } : null;
            }}
          />
        )}
        <RightRail
          chatOpen={chatOpen}
          panel={panel}
          chatWorking={chat.state.working}
          openComments={openPersonComments(doc, 'all')}
          unseenHistory={unseenHistory}
          activeTasks={activeTasks(tasks)}
          agentsOpen={agentsOpen}
          onChat={() => setChatOpenTo(!chatOpen)}
          onPanel={togglePanel}
          onAgents={openAgents}
        />
      </div>

      {editAnimation && (() => {
        // Edit animation: a new placeholder with the change takes the clip's place (one undo step), then renders.
        const m = doc.media.find((x) => x.id === editAnimation && x.animation);
        if (!m) return null;
        return (
          <EditAnimationSheet
            media={m}
            onClose={() => setEditAnimation(null)}
            onApply={(change) => {
              const next = editedPlaceholder(m, change, USER);
              setEditAnimation(null);
              if (dispatch({ type: 'swapAnimation', fromMediaId: m.id, media: next })) renderAnimation(next.id);
            }}
          />
        );
      })()}
      {errorDialog && (
        <Dialog
          title={errorDialog.title}
          icon={CircleAlert}
          tone="danger"
          onClose={() => setErrorDialog(null)}
          testId="error-dialog"
          actions={
            <Button variant="secondary" onClick={() => setErrorDialog(null)} testId="error-dialog-close">
              OK
            </Button>
          }
        >
          <p className="dialog-text">{errorDialog.text}</p>
          <p className="dialog-text fg3">Your current project is still open and unchanged.</p>
        </Dialog>
      )}

      {homeMode && (
        <Home
          mode={homeMode}
          newRequest={homeNewRequest}
          dragging={homeDragging}
          toasts={toasts}
          onDismissToast={dismissToast}
          toast={toast}
          onNew={(size) => newProjectAt(size)}
          onOpenDialog={() => void open(false)}
          onOpenRow={(id) =>
            void window.cutroom.home
              ?.open(id)
              .then((ticket) => (ticket ? openTicket(ticket) : false))
              .catch((err) => setErrorDialog({ title: "Couldn't open this project", text: errorText(err) }))
          }
          onTemplate={(id) => void newFromTemplate(id)}
          onSettings={openSettings}
        />
      )}
      {newDialog && (
        <NewProjectDialog
          onClose={() => setNewDialog(false)}
          onCreate={(size) => {
            setNewDialog(false);
            newProjectAt(size);
          }}
          onTemplate={(id) => {
            setNewDialog(false);
            void newFromTemplate(id);
          }}
        />
      )}

      {leaveAsk && (
        <Dialog
          title={`Your latest changes to "${projectName}" aren't saved`}
          onClose={() => {
            leaveAsk.stay?.();
            setLeaveAsk(null);
          }}
          testId="leave-dialog"
          actions={
            <>
              <Button
                variant="secondary"
                onClick={() => {
                  leaveAsk.stay?.();
                  setLeaveAsk(null);
                }}
                testId="leave-cancel"
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                testId="leave-anyway"
                onClick={() => {
                  const next = leaveAsk.go;
                  setLeaveAsk(null);
                  next();
                }}
              >
                Don&apos;t save
              </Button>
              <Button
                variant="primary"
                testId="leave-save-elsewhere"
                onClick={() => {
                  const ask = leaveAsk;
                  setLeaveAsk(null);
                  void saveElsewhere().then((ok) => (ok ? ask.go() : ask.stay?.()));
                }}
              >
                Save somewhere else…
              </Button>
            </>
          }
        >
          <p className="dialog-text">{leaveAsk.reason}</p>
        </Dialog>
      )}

      {exportOpen && (
        <ExportDialog
          doc={doc}
          state={exportState}
          onStart={exportPicked}
          onCancel={() => {
            const id = exportState.progress?.id;
            if (id !== undefined) void window.cutroom.cancelExport(id);
          }}
          onOpen={(how) => {
            const p = exportState.progress;
            const path = p?.state === 'done' ? p.path : exportBatch?.file;
            if (path) void window.cutroom.openExport(path, how);
          }}
          onClose={() => setExportOpen(false)}
          onShowSlot={(s, timeline) => {
            setExportOpen(false);
            if (timeline !== editorRef.current.activeTimeline) showTimeline(timeline);
            showSlot(s);
          }}
          showDetailsFirst={exportDetails}
          projectPath={projectPath}
          timelines={exportTimelines}
          selected={inTabOrder(exportTimelines, exportPick)}
          onSelect={selectExportTimelines}
          batch={exportBatch}
          presets={settings?.exportPresets ?? []}
          onRenamePreset={(name, next) => changePreset('exportPresets', name, next)}
          onDeletePreset={(name) => changePreset('exportPresets', name, null)}
          onSavePreset={(name, options) => {
            const list = settings?.exportPresets ?? [];
            void changeSettings({ exportPresets: [...list.filter((p) => p.name !== name), { name, options }] }).then(() => toast(TEMPLATES.presetSaved(name)));
          }}
        />
      )}
      {previewed && <MediaPreview media={previewed} playPath={sdrForEngine.ready.get(previewed.path)} onClose={() => setPreviewed(null)} />}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      {templatesOpen && <TemplatesDialog onClose={() => setTemplatesOpen(false)} onOpened={openFromTemplates} toast={(text, kind) => toast(text, kind)} />}
      {notesOpen && (
        <NotesDialog
          notes={doc.kit?.notes ?? ''}
          onClose={() => setNotesOpen(false)}
          onSave={(text) => {
            if (text.trim() !== (doc.kit?.notes ?? '')) dispatch({ type: 'setKit', notes: text.trim() ? text : null });
          }}
        />
      )}
      {settingsOpen && settings && (
        <SettingsDialog
          settings={settings}
          onChange={changeSettings}
          onImportFont={importFont}
          onForgetTrust={forgetTrust}
          onOpenAgents={openAgents}
          onClose={() => setSettingsOpen(null)}
          initial={settingsOpen}
          onOpenShortcuts={openShortcuts}
          onPresetChange={(c) => void changeSettings(c as Parameters<typeof changeSettings>[0])}
          onAccess={setAccess}
          onDefaultMode={setDefaultMode}
        />
      )}
    </div>
  );
}
