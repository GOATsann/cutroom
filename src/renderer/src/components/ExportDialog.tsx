import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Clapperboard, FolderOpen, Play, Save } from 'lucide-react';
import { projectSlots, type Doc, type KitExport, type SlotInfo } from '../../../core';
import type { ExportPreset } from '../../../shared/settings';
import { PresetActions } from './Presets';
import { EXPORT_FPS, EXPORT_RATIOS, EXPORT_RESOLUTIONS, defaultDynamicRange, exportFrameSize, resolutionShortSide, sharpestFootageAcross, shortSideName, upscaleAdvice, type UpscaleAdvice, type CaptionsMode, type DynamicRange, type EncoderChoice, type ExportOptions, type ExportProgress, type ExportRatio, type ExportResolution, type ExportStarted, type Quality } from '../../../shared/export';
import { Button, Dialog, Segmented, Select, type SelectOption } from './ui';
import { exportRunning, fileName } from '../exportStatus';
import { TIMELINES, AUDIO_KIT, EXPORTING, EXPORT_ENCODER, EXPORT_FRAME, EXPORT_RANGE, SLOTS, TEMPLATES, slotName } from '../strings';
import { UpscaleConfirm } from './UpscaleConfirm';
import { activeTimelineId, hasTimeline, viewOf } from '../../../core/timelines';
import { toggleExportTimeline, type ExportableTimeline } from '../../../shared/exportSelection';
import { formatLength } from '../../../shared/home';
import '../styles/exportDialog.css';

export interface ExportState {
  /** The running or last export (null before the first one). */
  progress: ExportProgress | null;
  /** Where the running export writes. */
  path: string | null;
  /**
   * What the running export was started with (its choices, and the project's size, rate and
   * captions then): the dialog shows these while it runs, not the project as it is now.
   */
  started?: ExportStarted;
}

/** One timeline's file in a batch: waiting, exporting, done, failed (with the reason), canceled, left out empty, or not exported after a stop. */
export type BatchRowState = 'waiting' | 'exporting' | 'done' | 'failed' | 'canceled' | 'empty' | 'stopped';
export interface BatchRow {
  state: BatchRowState;
  reason?: string;
}
/** Several timelines exporting one after another, or the last such batch until the dialog opens again. */
export interface ExportBatch {
  running: boolean;
  /** The folder dialog is open. */
  pickingFolder: boolean;
  /** The timelines that export, in order (empty ones left out). */
  order: string[];
  /** The index in `order` exporting now (-1 before the first). */
  current: number;
  rows: Record<string, BatchRow>;
  /** The last file it finished: Show in folder opens its folder, also after a stop. */
  file?: string;
}

interface Props {
  doc: Doc;
  state: ExportState;
  /** Start: the shown timeline's export, or (with `timelines`) the checked ones, a file each. */
  onStart(options: ExportOptions, timelines?: readonly string[]): Promise<void>;
  onCancel(): void;
  onOpen(how: 'open' | 'reveal'): void;
  onClose(): void;
  /** Opened from a failed export's toast: its details show at once. */
  showDetailsFirst?: boolean;
  /** The project's file (null before its first save): the dynamic range chosen last is remembered for it. */
  projectPath: string | null;
  /**
   * Every timeline (tab order, no proposals). With several, a Timelines panel checks which
   * to export (the settings apply to each): one file each, named after it. With one, no panel.
   */
  timelines?: readonly ExportableTimeline[];
  /** The checked timelines (tab order) and checking them (the app remembers the set per project). */
  selected?: readonly string[];
  onSelect?(ids: string[]): void;
  /** Several exporting (or just done): each file's state, and how far the batch is. */
  batch?: ExportBatch | null;
  /** Export presets saved on their own (Settings), and saving the choices as one. */
  presets?: readonly ExportPreset[];
  onSavePreset?(name: string, options: KitExport): void;
  onRenamePreset?(name: string, next: string): void;
  onDeletePreset?(name: string): void;
  /** Go to a slot that still shows the template's example (the dialog closes). */
  onShowSlot?(slot: SlotInfo, timeline: string): void;
}

/** Export options from kept settings (the project's, or a preset), at this project's rate when they name none. */
export function optionsFrom(kept: KitExport, doc: Doc, range: DynamicRange): ExportOptions {
  return { ratio: kept.ratio, resolution: kept.resolution, fps: kept.fps ?? doc.settings.fps, quality: kept.quality, captions: kept.captions, dynamicRange: kept.dynamicRange ?? range, ...(kept.loudness ? { loudness: kept.loudness } : {}), ...(kept.encoder ? { encoder: kept.encoder } : {}) };
}

/** What a preset keeps of the choices (the frame rate only when it is not the project's). */
export function keptFrom(o: ExportOptions, doc: Doc): KitExport {
  return { ratio: o.ratio, resolution: o.resolution, quality: o.quality, captions: o.captions, dynamicRange: o.dynamicRange, ...(o.fps !== doc.settings.fps ? { fps: o.fps } : {}), ...(o.loudness ? { loudness: o.loudness } : {}), ...(o.encoder === 'quality' ? { encoder: 'quality' as const } : {}) };
}

/** The dynamic range chosen last for a project (kept in this window's storage, by the project's file). */
const rangeKey = (projectPath: string) => `cutroom.exportRange.${projectPath}`;
export function rememberedRange(projectPath: string | null): DynamicRange | null {
  if (!projectPath) return null;
  try {
    const v = window.localStorage.getItem(rangeKey(projectPath));
    return v === 'sdr' || v === 'hdr' ? v : null;
  } catch {
    return null;
  }
}
function rememberRange(projectPath: string | null, range: DynamicRange): void {
  if (!projectPath) return;
  try {
    window.localStorage.setItem(rangeKey(projectPath), range);
  } catch {
    // Storage unavailable: the choice is asked again next time.
  }
}

/**
 * The Resolution choices for a project of W x H, from least to most sharp: HD, 2K, 4K, with the
 * project's own marked ("HD (project)": the Project choice, in place of the fixed one it equals). A
 * project of another short side has its own choice among them ("1000p (project)").
 */
export function resolutionChoices(W: number, H: number): { value: ExportResolution; label: string; testId: string }[] {
  const own = resolutionShortSide('project', W, H);
  return EXPORT_RESOLUTIONS.filter((r) => r === 'project' || resolutionShortSide(r, W, H) !== own)
    .map((r) => ({ r, s: resolutionShortSide(r, W, H) }))
    .sort((a, b) => a.s - b.s)
    .map(({ r, s }) => ({ value: r, label: r === 'project' ? EXPORT_FRAME.projectResolution(shortSideName(s)) : shortSideName(s), testId: `export-resolution-${r}` }));
}

/** The choice that shows as on: a fixed resolution equal to the project's own shows as the project's. */
export function shownResolution(resolution: ExportResolution, W: number, H: number): ExportResolution {
  return resolution !== 'project' && resolutionShortSide(resolution, W, H) === resolutionShortSide('project', W, H) ? 'project' : resolution;
}

/** The final pixel size, and whether the project is fitted inside it with bars (another shape). */
export function frameHint(ratio: ExportRatio, resolution: ExportResolution, W: number, H: number): string {
  const { w, h } = exportFrameSize(ratio, resolution, W, H);
  const fitW = Math.min(w, Math.round((W * h) / H / 2) * 2);
  const fitH = Math.min(h, Math.round((H * w) / W / 2) * 2);
  return EXPORT_FRAME.size(w, h, fitW < w - 2 || fitH < h - 2);
}

/** The captions choice, in plain words, with one line each on what it does. */
export const CAPTION_CHOICES: SelectOption<CaptionsMode>[] = [
  { value: 'video', label: 'In the video', hint: 'Captions become part of the picture. Choose Off if you will add captions on the platform instead.' },
  { value: 'srt', label: 'As a subtitle file', hint: 'Saves an .srt file next to the video. Sites like YouTube let viewers turn these on or off.' },
  { value: 'both', label: 'Both', hint: 'Captions in the picture, and an .srt file next to the video too.' },
  { value: 'off', label: 'Off', hint: 'No captions in the export, for when you add captions on the platform instead.' },
];

/** The checked timelines in a few words, for the stacked (narrow) dialog: "A1, A2, A3 +3". */
export function pickSummary(timelines: readonly ExportableTimeline[], selected: readonly string[]): string {
  const names = timelines.filter((t) => selected.includes(t.id)).map((t) => t.name);
  if (names.length === 0) return TIMELINES.noneChecked;
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
}

/** One setting: its label on the left, the control on the right with its hint under it. */
function Row({ label, children, hint, hintTestId }: { label: string; children: ReactNode; hint?: ReactNode; hintTestId?: string }) {
  return (
    <div className="export-row">
      <div className="export-row-label">{label}</div>
      <div className="export-row-control">
        {children}
        {hint !== undefined && (
          <div className="field-hint" data-testid={hintTestId}>
            {hint}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Export the timeline as an MP4: size, frame rate, quality, dynamic range, captions and loudness;
 * with several timelines, which ones (a file each). The footer is pinned: Close and Export, and while
 * it exports, how far it is with Cancel export. Closing it (Close, Escape) never stops an export: it
 * keeps running, the titlebar's Export button shows how far it is and opens this again.
 */
export function ExportDialog({ doc, state, onStart, onCancel, onOpen, onClose, showDetailsFirst, projectPath, timelines = [], selected = [], onSelect, batch = null, presets = [], onSavePreset, onRenamePreset, onDeletePreset, onShowSlot }: Props) {
  // With several timelines, which ones to export (the panel is hidden with one).
  const picking = timelines.length > 1 && Boolean(onSelect);
  /** The checked timelines that have something to export (an empty one makes no file). */
  /** Slots nobody filled on the timelines to export: the template's old footage would go out with the video. */
  const emptySlots = useMemo(
    () => (picking ? selected : [activeTimelineId(doc)]).filter((id) => hasTimeline(doc, id)).flatMap((id) => projectSlots(viewOf(doc, id)).flatMap((slot) => (slot.empty ? [{ slot, timeline: id }] : []))),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `selected` is a new list on every render
    [doc, picking, selected.join(' ')],
  );
  const filled = selected.filter((id) => timelines.find((t) => t.id === id)?.seconds !== 0);
  const p = state.progress;
  const running = exportRunning(p);
  const batchRunning = Boolean(batch?.running);
  // While an export runs, the dialog shows what it was started with (choices locked, and the project's
  // size, rate and captions then); otherwise the project as it is now, for the next export.
  const live = {
    width: doc.settings.width,
    height: doc.settings.height,
    fps: doc.settings.fps,
    hasCaptions: doc.clips.some((c) => !c.mediaId && doc.tracks.find((t) => t.id === c.trackId)?.kind === 'captions'),
    // Only HDR footage that is on the timeline matters (an unused HDR file in Media is not exported).
    hasHdr: doc.clips.some((c) => Boolean(c.mediaId && doc.media.find((m) => m.id === c.mediaId)?.probe.hdr)),
  };
  const facts = running && state.started ? state.started : live;
  // The dynamic range: what this project was exported with last, else what its footage suggests.
  // A project that keeps export settings (its own, or its template's) starts from them.
  // The range picked last in this window for this project wins over the kept settings'.
  const defaults = (): ExportOptions => {
    const remembered = rememberedRange(projectPath);
    const range = remembered ?? defaultDynamicRange(doc);
    return doc.kit?.exportSettings ? { ...optionsFrom(doc.kit.exportSettings, doc, range), ...(remembered ? { dynamicRange: remembered } : {}) } : { ratio: 'project', resolution: 'project', fps: doc.settings.fps, quality: 'high', dynamicRange: range, captions: 'video' };
  };
  const [presetName, setPresetName] = useState<string | null>(null);
  const [ownOptions, setOptions] = useState<ExportOptions>(() => (running && state.started ? state.started.options : defaults()));
  // When the export ends (done, failed or canceled), the choices go back to the usual ones for the
  // project as it is now, so the next export never takes the old export's rate or size.
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setOptions(defaults());
    wasRunning.current = running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);
  const options = running && state.started ? state.started.options : ownOptions;
  /** The saved preset the choices are now, if any. */
  const picked = presets.find((p) => JSON.stringify(optionsFrom(p.options, doc, options.dynamicRange)) === JSON.stringify(options))?.name ?? '';
  const projectFps = Math.round(facts.fps * 1000) / 1000;
  const fpsChoices = [...new Set([...EXPORT_FPS, projectFps, options.fps])].sort((a, b) => a - b);
  const [error, setError] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(Boolean(showDetailsFirst));
  // The stacked (narrow) dialog folds the timelines into one line until Change opens the list.
  const [listOpen, setListOpen] = useState(false);
  /** Everything was exported in this dialog, and nothing was changed since: the footer says so. */
  const [finished, setFinished] = useState(false);
  /** The export that was there before Export was pressed here: an old one never counts as this one's success. */
  const before = useRef<ExportProgress | null>(null);
  const batchBefore = useRef<ExportBatch | null>(null);
  /** The batch this window's Export made (not one that came back after no folder was picked). */
  const ownBatch = batch && batch !== batchBefore.current ? batch : null;
  const exportingNow = running || batchRunning;
  const wasExporting = useRef(exportingNow);
  useEffect(() => {
    if (wasExporting.current && !exportingNow) setFinished(true);
    wasExporting.current = exportingNow;
  }, [exportingNow]);
  /** A choice of the person: the next export is a new one, so the footer offers Export again. */
  const change = (next: (o: ExportOptions) => ExportOptions) => {
    setFinished(false);
    setOptions(next);
  };
  const pick = (ids: string[]) => {
    setFinished(false);
    onSelect?.(ids);
  };
  const set = (patch: Partial<ExportOptions>) => change((o) => ({ ...o, ...patch }));
  // From the click until the main process reports: drawing text, the save dialog, the job starting.
  const [starting, setStarting] = useState(false);
  const busy = (starting && !running) || batchRunning;
  // The choices are locked while anything exports: they are what it exports with.
  const locked = running || busy;
  const { hasHdr, hasCaptions } = facts;
  // Export pressed with a resolution sharper than the footage being exported: asked first (UpscaleConfirm).
  const [askUpscale, setAskUpscale] = useState<UpscaleAdvice | null>(null);
  const pct = running && p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
  /** How far the export running now is, in a word or two: "Getting ready" or "40%". */
  const how = running && p.state === 'rendering' ? `${pct}%` : EXPORTING.gettingReady;

  const run = async (opts: ExportOptions) => {
    setError(null);
    setFinished(false);
    before.current = p;
    batchBefore.current = batch;
    setStarting(true);
    try {
      if (picking) await onStart(opts, selected);
      else await onStart(opts);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, ''));
    } finally {
      setStarting(false);
    }
  };
  /**
   * Export: first, a resolution sharper than the sharpest footage of what exports (the checked
   * timelines, or the shown one) asks whether to export at the best fit instead (Instagram Edits' check).
   */
  const start = () => {
    const footage = sharpestFootageAcross(doc, picking ? selected : [activeTimelineId(doc)]);
    const advice = upscaleAdvice(options.ratio, options.resolution, doc.settings.width, doc.settings.height, footage);
    if (advice) setAskUpscale(advice);
    else void run(options);
  };

  // The footer's left side: how far the export (or the batch) is.
  // Before it starts: slots that still show the template's own footage.
  let footStatus: ReactNode = emptySlots.length ? (
    <div className="export-foot-line" role="status" data-testid="export-empty-slots">
      <CircleAlert size={16} strokeWidth={2} className="tone-warning" aria-hidden />
      <span className="export-foot-text">{SLOTS.exportEmpty(emptySlots.map((e) => slotName(e.slot)), timelines.length > 1 && new Set(emptySlots.map((e) => e.timeline)).size === 1 ? timelines.find((t) => t.id === emptySlots[0].timeline)?.name : undefined)}</span>
      {onShowSlot && (
        <Button size="sm" variant="secondary" onClick={() => onShowSlot(emptySlots[0].slot, emptySlots[0].timeline)} testId="export-show-slot">
          {SLOTS.exportShow}
        </Button>
      )}
    </div>
  ) : null;
  if (batch?.running) {
    if (batch.pickingFolder || batch.current < 0) {
      footStatus = (
        <div className="export-foot-line" data-testid="export-batch">
          <span className="spinner" aria-hidden />
          <span className="export-foot-text">{batch.pickingFolder ? TIMELINES.exportPickFolder : EXPORTING.gettingReady}</span>
        </div>
      );
    } else {
      const n = batch.order.length;
      const name = timelines.find((t) => t.id === batch.order[batch.current])?.name ?? '';
      const share = running && p.state === 'rendering' ? pct / 100 : 0;
      const overall = n > 0 ? Math.round(((batch.current + share) / n) * 100) : 0;
      footStatus = (
        <>
          <div className="export-foot-line">
            <span className="export-foot-text" data-testid="export-batch" title={name}>
              {TIMELINES.batchLine(batch.current + 1, n, name, how)}
            </span>
          </div>
          <div className="export-bar" role="progressbar" aria-label={TIMELINES.exportTimelines} aria-valuemin={0} aria-valuemax={100} aria-valuenow={overall}>
            <div style={{ width: `${overall}%` }} />
          </div>
        </>
      );
    }
  } else if (busy) {
    footStatus = (
      <div className="export-foot-line" aria-live="polite" data-testid="export-starting">
        <span className="spinner" aria-hidden />
        <span className="export-foot-text">{EXPORTING.starting}</span>
      </div>
    );
  } else if (running) {
    footStatus =
      p.state === 'planning' ? (
        <div className="export-foot-line" aria-live="polite" data-testid="export-status" data-state={p.state}>
          <span className="spinner" aria-hidden />
          <span className="export-foot-text">{EXPORTING.gettingReady}…</span>
        </div>
      ) : (
        <div className="export-foot-progress" aria-live="polite" data-testid="export-status" data-state={p.state}>
          <span className="export-foot-text">
            {p.state === 'preparing' ? `Preparing reversed clips (${p.done + 1} of ${p.total})…` : `Exporting ${pct}%`}
            {state.path ? ` to ${fileName(state.path)}` : ''}
          </span>
          <div className="export-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <div style={{ width: `${pct}%` }} />
          </div>
        </div>
      );
  }

  // How many files the export that just ended made; 0 when one failed, was canceled or did not run.
  const files = batch ? (ownBatch && ownBatch.order.length > 0 && ownBatch.order.every((id) => ownBatch.rows[id]?.state === 'done') ? ownBatch.order.length : 0) : p?.state === 'done' && p !== before.current ? 1 : 0;
  const success = finished && !busy && !running && !error && files > 0;
  const ended = finished && !busy && !running;
  /** Several were asked for, and it stopped before the end: how many files are there. */
  const some = ended && !success && ownBatch ? ownBatch.order.filter((id) => ownBatch.rows[id]?.state === 'done').length : 0;
  const failed = ended && p?.state === 'failed' && p !== before.current;
  // The reason stands under the settings: in a small window it is brought into view.
  const result = useRef<HTMLElement>(null);
  useEffect(() => {
    if (failed) result.current?.scrollIntoView({ block: 'nearest' });
  }, [failed]);
  if (failed || some > 0) {
    footStatus = (
      <div className="export-foot-line" role="status" data-testid="export-ended">
        <CircleAlert size={16} strokeWidth={2} className={failed ? 'tone-danger' : 'tone-warning'} aria-hidden />
        <span className="export-foot-text done">{some > 0 && batch ? TIMELINES.exportedSome(some, batch.order.length) : TIMELINES.exportFailed}</span>
      </div>
    );
  }
  if (success) {
    footStatus = (
      <div className="export-foot-line" role="status" data-testid="export-success">
        <Check size={16} strokeWidth={2} className="tone-success" aria-hidden />
        <span className="export-foot-text done">{TIMELINES.exportedNow(files)}</span>
      </div>
    );
  }

  const exporting = exportingNow;
  const footer = (
    <>
      <div className="export-foot-status">{footStatus}</div>
      {exporting ? (
        <>
          <Button variant="ghost" onClick={onClose} testId="export-close">
            Close
          </Button>
          <Button variant="secondary" disabled={!running} onClick={onCancel} testId="export-cancel">
            Cancel export
          </Button>
        </>
      ) : (
        <>
          <Button variant="ghost" onClick={onClose} testId="export-close">
            {p ? 'Close' : 'Cancel'}
          </Button>
          {some > 0 && (
            <Button variant="secondary" icon={FolderOpen} onClick={() => onOpen('reveal')} testId="export-reveal">
              {EXPORTING.showInFolder}
            </Button>
          )}
          <Button variant={success ? 'secondary' : 'primary'} disabled={busy || (picking && selected.length === 0)} onClick={start} testId="export-start">
            {success ? TIMELINES.exportAgain : emptySlots.length ? SLOTS.exportAnyway : TIMELINES.exportButton(picking ? Math.max(1, filled.length) : 1)}
          </Button>
          {success && (
            <Button variant="primary" icon={FolderOpen} onClick={() => onOpen('reveal')} testId="export-reveal">
              {EXPORTING.showInFolder}
            </Button>
          )}
        </>
      )}
    </>
  );

  /** A row's right side: its length, or its file's state while (and after) several export. */
  const rowMeta = (t: ExportableTimeline): ReactNode => {
    const r = batch?.rows[t.id];
    if (!r) return t.seconds !== undefined ? <span className="export-tl-length">{formatLength(t.seconds)}</span> : null;
    switch (r.state) {
      case 'waiting':
        return TIMELINES.rowWaiting;
      case 'exporting':
        return (
          <>
            <span className="spinner small" aria-hidden />
            {how}
          </>
        );
      case 'done':
        return (
          <>
            <Check size={14} strokeWidth={2} aria-hidden />
            {TIMELINES.rowDone}
          </>
        );
      case 'failed':
        return (
          <>
            <CircleAlert size={14} strokeWidth={2} aria-hidden />
            {TIMELINES.rowFailed}
          </>
        );
      case 'canceled':
        return TIMELINES.rowCanceled;
      case 'empty':
        return TIMELINES.rowEmpty;
      case 'stopped':
        return TIMELINES.rowStopped;
    }
  };

  const timelinesPanel = picking && onSelect && (
    <section className={`export-timelines${listOpen ? ' open' : ''}`} data-testid="export-timelines" aria-labelledby="export-timelines-label">
      {/* Stacked (a narrow window): one line with the checked names until Change opens the list. */}
      <div className="export-tl-summary" data-testid="export-timelines-summary">
        <span className="export-tl-summary-label">{TIMELINES.exportTimelines}</span>
        <span className="export-tl-summary-names">{pickSummary(timelines, selected)}</span>
        <Button variant="ghost" size="sm" onClick={() => setListOpen((v) => !v)} ariaExpanded={listOpen} testId="export-timelines-change">
          {listOpen ? TIMELINES.changeDone : TIMELINES.change}
        </Button>
      </div>
      <div className="export-tl-panel">
        <div className="export-tl-head">
          <span className="export-tl-title" id="export-timelines-label">
            {TIMELINES.exportTimelines}
          </span>
          <span className="export-tl-count" data-testid="export-timelines-count">
            {TIMELINES.selectedCount(selected.length, timelines.length)}
          </span>
          <Button variant="ghost" size="sm" label={TIMELINES.selectAll} disabled={locked || selected.length === timelines.length} onClick={() => pick(timelines.map((t) => t.id))} testId="export-select-all">
            {TIMELINES.selectAllShort}
          </Button>
          <Button variant="ghost" size="sm" label={TIMELINES.selectNone} disabled={locked || selected.length === 0} onClick={() => pick([])} testId="export-select-none">
            {TIMELINES.selectNoneShort}
          </Button>
        </div>
        <div className="export-timeline-list" role="group" aria-labelledby="export-timelines-label">
          {timelines.map((t) => {
            const r = batch?.rows[t.id];
            return (
              <label key={t.id} className={`export-tl-row${locked ? ' locked' : ''}`} data-testid="export-timeline" data-timeline-id={t.id} data-timeline-name={t.name} data-state={r?.state ?? 'idle'}>
                <input type="checkbox" checked={selected.includes(t.id)} disabled={locked} onChange={(e) => pick(toggleExportTimeline(timelines, selected, t.id, e.target.checked))} />
                <span className="export-tl-main">
                  <span className="export-timeline-name" data-testid="export-timeline-name" title={t.name}>
                    {t.name}
                  </span>
                  {r?.state === 'failed' && r.reason && (
                    <span className="export-tl-reason" data-testid="export-timeline-reason">
                      {r.reason}
                    </span>
                  )}
                </span>
                {/* ("empty" is a style of its own in this app: the empty panels'.) */}
                <span className={`export-tl-meta${r && r.state !== 'empty' ? ` ${r.state}` : ''}`} data-testid="export-timeline-state">
                  {rowMeta(t)}
                </span>
              </label>
            );
          })}
        </div>
        <div className="export-tl-foot field-hint" data-testid="export-timelines-hint">
          {TIMELINES.exportPickHint(selected.length ? Math.max(1, filled.length) : 0)}
        </div>
      </div>
    </section>
  );

  return (
    <Dialog title="Export video" icon={Clapperboard} onClose={onClose} testId="export-dialog" width={picking ? 820 : 520} className={`export-dialog${picking ? ' two' : ''}`} actions={footer}>
      <div className={`export-layout${picking ? ' two' : ''}`}>
        {timelinesPanel}
        <fieldset className="export-options" disabled={locked} data-testid="export-options">
          {(presets.length > 0 || onSavePreset) && (
            <Row label={TEMPLATES.preset}>
              <div className="field-row">
                {presets.length > 0 && (
                  <Select<string>
                    label={TEMPLATES.preset}
                    testId="export-preset"
                    value={picked}
                    onChange={(name) => {
                      const p = presets.find((x) => x.name === name);
                      if (p) change(() => optionsFrom(p.options, doc, options.dynamicRange));
                    }}
                    options={[{ value: '', label: TEMPLATES.presetNone }, ...presets.map((p) => ({ value: p.name, label: p.name }))]}
                  />
                )}
                {picked && onRenamePreset && onDeletePreset && <PresetActions name={picked} testId="export-preset" onRename={(next) => onRenamePreset(picked, next)} onDelete={() => onDeletePreset(picked)} />}
                {onSavePreset && presetName === null && (
                  <Button variant="ghost" size="sm" icon={Save} onClick={() => setPresetName('')} testId="export-save-preset">
                    {TEMPLATES.saveExportPreset}
                  </Button>
                )}
              </div>
              {onSavePreset && presetName !== null && (
                <div className="preset-save">
                  <input
                    className="input grow"
                    aria-label={TEMPLATES.presetName}
                    placeholder={TEMPLATES.presetName}
                    value={presetName}
                    maxLength={40}
                    autoFocus
                    data-testid="export-preset-name"
                    onChange={(e) => setPresetName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setPresetName(null);
                      }
                      if (e.key === 'Enter' && presetName.trim()) {
                        onSavePreset(presetName.trim(), keptFrom(options, doc));
                        setPresetName(null);
                      }
                    }}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!presetName.trim()}
                    testId="export-preset-save"
                    onClick={() => {
                      onSavePreset(presetName.trim(), keptFrom(options, doc));
                      setPresetName(null);
                    }}
                  >
                    {TEMPLATES.save}
                  </Button>
                </div>
              )}
            </Row>
          )}
          <Row label={EXPORT_FRAME.ratio}>
            <Segmented<ExportRatio>
              label={EXPORT_FRAME.ratio}
              value={options.ratio}
              onChange={(ratio) => set({ ratio })}
              options={EXPORT_RATIOS.map((v) => ({ value: v, label: v === 'project' ? EXPORT_FRAME.project : v, testId: `export-ratio-${v}` }))}
            />
          </Row>
          <Row label={EXPORT_FRAME.resolution} hint={frameHint(options.ratio, options.resolution, facts.width, facts.height)} hintTestId="export-size-hint">
            <Segmented<ExportResolution> label={EXPORT_FRAME.resolution} value={shownResolution(options.resolution, facts.width, facts.height)} onChange={(resolution) => set({ resolution })} options={resolutionChoices(facts.width, facts.height)} />
          </Row>
          <Row label="Frame rate">
            <Select<number>
              label="Frame rate"
              testId="export-fps"
              value={options.fps}
              onChange={(fps) => set({ fps })}
              options={fpsChoices.map((f) => ({ value: f, label: `${f} fps${f === projectFps ? ' (project)' : ''}` }))}
            />
          </Row>
          <Row label="Quality" hint="Saves an MP4 video.">
            <Segmented<Quality>
              label="Quality"
              value={options.quality}
              onChange={(quality) => set({ quality })}
              options={[
                { value: 'high', label: 'High', testId: 'export-quality-high' },
                { value: 'medium', label: 'Medium' },
                { value: 'small', label: 'Small file' },
              ]}
            />
          </Row>
          <Row label={EXPORT_RANGE.label} hint={options.dynamicRange === 'hdr' ? EXPORT_RANGE.hdr : hasHdr ? EXPORT_RANGE.sdrConverts : EXPORT_RANGE.sdr} hintTestId="export-range-hint">
            <Segmented<DynamicRange>
              label={EXPORT_RANGE.label}
              value={options.dynamicRange}
              onChange={(dynamicRange) => {
                set({ dynamicRange });
                rememberRange(projectPath, dynamicRange);
              }}
              options={[
                { value: 'sdr', label: 'SDR', testId: 'export-range-sdr' },
                { value: 'hdr', label: 'HDR', testId: 'export-range-hdr' },
              ]}
            />
          </Row>
          {/* SDR only (below the range, so choosing HDR moves nothing above it): an HDR export has one encoder. Automatic is faster; the other writes the smallest file. */}
          {options.dynamicRange === 'sdr' && (
            <Row label={EXPORT_ENCODER.label} hint={options.encoder === 'quality' ? EXPORT_ENCODER.qualityHint : EXPORT_ENCODER.autoHint} hintTestId="export-encoder-hint">
              <Segmented<EncoderChoice>
                label={EXPORT_ENCODER.label}
                value={options.encoder ?? 'auto'}
                onChange={(v) =>
                  change((o) => {
                    const { encoder: _e, ...rest } = o;
                    return v === 'quality' ? { ...rest, encoder: 'quality' } : rest;
                  })
                }
                options={[
                  { value: 'auto', label: EXPORT_ENCODER.auto, testId: 'export-encoder-auto' },
                  { value: 'quality', label: EXPORT_ENCODER.quality, testId: 'export-encoder-quality' },
                ]}
              />
            </Row>
          )}
          <Row label="Captions" hint={hasCaptions ? CAPTION_CHOICES.find((c) => c.value === options.captions)?.hint : 'This project has no captions yet.'} hintTestId="export-captions-hint">
            <Select<CaptionsMode> label="Captions in the export" testId="export-captions" value={options.captions} onChange={(captions) => set({ captions })} options={CAPTION_CHOICES} />
          </Row>
          {/* Audio kit: Normalize loudness (two-pass loudnorm on the finished file; its LUFS is shown when it is done). */}
          <Row label={AUDIO_KIT.loudness} hint={AUDIO_KIT.loudnessHint} hintTestId="export-loudness-hint">
            <Segmented<'off' | '-14' | '-16'>
              label={AUDIO_KIT.loudness}
              value={options.loudness ? (String(options.loudness) as '-14' | '-16') : 'off'}
              onChange={(v) =>
                change((o) => {
                  const { loudness: _l, ...rest } = o;
                  return v === 'off' ? rest : { ...rest, loudness: v === '-14' ? -14 : -16 };
                })
              }
              options={[
                { value: 'off', label: AUDIO_KIT.loudnessOff, testId: 'export-loudness-off' },
                { value: '-14', label: AUDIO_KIT.loudnessSocial, testId: 'export-loudness-14' },
                { value: '-16', label: AUDIO_KIT.loudness16, testId: 'export-loudness-16' },
              ]}
            />
          </Row>
        </fieldset>
      </div>

      {/* How the last export ended (while one runs, its progress is in the footer). After several, the
          rows say how each file ended: only a failure's message and details show here. */}
      {p && !running && !busy && (!batch || p.state === 'failed') && (
        <section ref={result} className="export-result" aria-live="polite" data-testid="export-status" data-state={p.state}>
          {p.state === 'done' && (
            <>
              <div className="export-result-line" data-testid="export-done-line">
                <Check size={16} strokeWidth={2} className="tone-success" aria-hidden />
                <span>{EXPORTING.done(fileName(p.path))}</span>
              </div>
              {p.notes.map((n) => (
                <div key={n} className="field-hint">
                  {n}
                </div>
              ))}
              <div className="field-row">
                <Button variant="secondary" icon={Play} onClick={() => onOpen('open')} testId="export-open">
                  Open video
                </Button>
                {/* (Just exported: the footer has this button.) */}
                {!success && (
                  <Button variant="ghost" icon={FolderOpen} onClick={() => onOpen('reveal')} testId="export-reveal">
                    {EXPORTING.showInFolder}
                  </Button>
                )}
              </div>
            </>
          )}
          {p.state === 'canceled' && <div className="field-hint">{p.message}</div>}
          {p.state === 'failed' && (
            <>
              <div className="export-error" data-testid="export-error">
                <CircleAlert size={16} aria-hidden />
                <span>{p.message}</span>
              </div>
              {p.details && p.details !== p.message && (
                <>
                  <Button variant="ghost" size="sm" className="export-details-toggle" onClick={() => setShowDetails((v) => !v)} ariaExpanded={showDetails} testId="export-details-toggle">
                    {showDetails ? 'Hide details' : EXPORTING.showDetails}
                  </Button>
                  {showDetails && (
                    <pre className="export-details" data-testid="export-details">
                      {p.details}
                    </pre>
                  )}
                </>
              )}
            </>
          )}
        </section>
      )}
      {error && <div className="field-error">{error}</div>}
      {askUpscale && (
        <UpscaleConfirm
          footage={shortSideName(askUpscale.footage)}
          fit={shortSideName(askUpscale.fit)}
          chosen={shortSideName(askUpscale.chosen)}
          onUseFit={() => {
            const fitted = { ...options, resolution: askUpscale.instead };
            setAskUpscale(null);
            setOptions(fitted);
            void run(fitted);
          }}
          onAnyway={() => {
            setAskUpscale(null);
            void run(options);
          }}
          onCancel={() => setAskUpscale(null)}
        />
      )}
    </Dialog>
  );
}
