import { useEffect, useRef, useState } from 'react';
import { AudioLines, Film, Image as ImageIcon, Plus, ShieldAlert, TriangleAlert } from 'lucide-react';
import type { Doc, MediaItem } from '../../../core';
import { Button, Kbd } from './ui';
import { HDR_PREVIEW } from '../strings';
import { sdrPreviewLine, type SdrPreviewState, type SdrPreviewSummary } from '../../../shared/sdrPreview';

export const MEDIA_DRAG_TYPE = 'application/x-cutroom-media';

/** Why a media file can't be shown: missing on disk, or outside the project and not trusted. */
export type MediaProblem = 'missing' | 'untrusted';

/** The media being dragged from the bin, so the timeline can light up only the tracks that take it. */
export interface MediaDragInfo {
  id: string;
  kind: MediaItem['kind'];
}

interface Props {
  doc: Doc;
  mediaProblems: ReadonlyMap<string, MediaProblem>;
  onImport(): void;
  onAddToTimeline(mediaId: string): void;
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
  problem,
  sdr,
  credit,
  onAdd,
  onMediaDrag,
  reveal,
}: {
  m: MediaItem;
  used: boolean;
  problem?: MediaProblem;
  sdr?: SdrPreviewState;
  credit?: { source: string; license?: string; credit?: string };
  onAdd(): void;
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
      className={`media-row${flash ? ' flash' : ''}`}
      data-testid="media-item"
      data-media-id={m.id}
      data-flash={flash ? 'true' : undefined}
      data-problem={problem}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(MEDIA_DRAG_TYPE, m.id);
        e.dataTransfer.effectAllowed = 'copy';
        onMediaDrag({ id: m.id, kind: m.kind });
      }}
      onDragEnd={() => onMediaDrag(null)}
      onDoubleClick={onAdd}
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

export function MediaBin({ doc, mediaProblems, onImport, onAddToTimeline, onMediaDrag, reveal, sdrStates, sdrSummary, onRetrySdr }: Props) {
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
  const listed = doc.media.filter((m) => !m.animation?.placeholder);
  const sdrLine = sdrSummary ? sdrPreviewLine(sdrSummary) : '';
  const sdrDone = sdrSummary ? sdrSummary.total - sdrSummary.ready - sdrSummary.failed <= 0 : true;
  return (
    <section className="pane bin" aria-label="Media" data-testid="media-bin">
      <div className="pane-head">
        <span className="pane-title">Media</span>
        <span className="mono fg3">{listed.length}</span>
        <span className="grow" />
        <Button icon={Plus} size="sm" label="Import media" shortcut="Mod+I" onClick={onImport} testId="import-media" />
      </div>
      <div className="list">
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
              problem={mediaProblems.get(m.path)}
              sdr={sdrStates?.get(m.path)}
              credit={credits[m.path]}
              onAdd={() => onAddToTimeline(m.id)}
              onMediaDrag={onMediaDrag}
              reveal={reveal}
            />
          ))
        )}
      </div>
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
