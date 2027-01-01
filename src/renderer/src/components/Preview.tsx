import { useEffect, useRef, useState } from 'react';
import type { CommandBody, Doc } from '../../../core';
import { StageEditor, type CropMode, type MaskMode, type PickMode, type StageEditorHandle } from './StageEditor';
import { Captions, ChevronLeft, ChevronRight, Copy, Eye, Maximize, MessageSquarePlus, Minimize, Pause, Play, Smartphone, SkipBack, SkipForward } from 'lucide-react';
import { formatTimecode } from '../../../core';
import type { PreviewEngine } from '../preview/engine';
import { Button, Menu, tip } from './ui';
import { activePlatforms, clipEnd, platformNames, visibleStart } from '../../../core';
import { SafeZoneOverlay } from './SafeZones';
import { usePlayheadValue } from '../playhead';
import { shortcutKey } from '../shortcuts';
import { FULL_SCREEN, SAFE_ZONES_VIEW } from '../strings';

interface Props {
  engine: PreviewEngine;
  frame: number;
  duration: number;
  playing: boolean;
  /** Playback speed multiple (J/K/L): shown as a badge when it is not 1. */
  rate: number;
  fps: number;
  empty: boolean;
  onTogglePlay(): void;
  onSeek(frame: number): void;
  onCommentAtPlayhead(): void;
  onAddCaption(): void;
  onCopyTimecode(): void;
  /** For editing on screen (select, move, scale items in the preview). */
  doc: Doc;
  selectedClipId: string | null;
  onSelectClip(id: string | null): void;
  /** A click on the black around the picture. */
  onBackdrop?(): void;
  dispatch(body: CommandBody): boolean;
  /** A reversed clip under the playhead whose reversed copy is still rendering (or failed). */
  preparingReverse?: 'pending' | 'failed' | null;
  /** A fast or speed-ramped clip under the playhead whose sped-up preview copy is still rendering (or failed). */
  preparingSpeed?: 'pending' | 'failed' | null;
  /** The note while a clip under the playhead has its background removed (its whole picture shows meanwhile). */
  preparingCutout?: string | null;
  /** Audio kit: a short line while Enhance voice copies or voice detection run ("Preparing Enhance voice…"). */
  audioNote?: string | null;
  /** Play the in-to-out range; undefined when no range is marked. */
  onPlayRange?: () => void;
  /** Part of the video is marked: the picture's handles are hidden and a drag says this. */
  locked?: string | null;
  onLocked?(message: string): void;
  /** The Crop tool is open: a crop box on the picture. */
  crop?: CropMode | null;
  /** The Mask tool's handles, and the chroma key's eyedropper. */
  mask?: MaskMode | null;
  pick?: PickMode | null;
  /** Full-screen video mode: the preview fills the screen with the play controls; the picture cannot be edited there. */
  fullScreen?: boolean;
  onToggleFullScreen?(): void;
  /** Over the top of the preview (the proposal bar, Yours and Claude's). */
  top?: React.ReactNode;
}

export function Preview({ engine, frame, duration, playing, rate, fps, empty, onTogglePlay, onSeek, onCommentAtPlayhead, onAddCaption, onCopyTimecode, onPlayRange, preparingReverse, preparingSpeed, preparingCutout, audioNote, doc, selectedClipId, onSelectClip, onBackdrop, dispatch, locked, onLocked, crop, mask, pick, fullScreen, onToggleFullScreen, top }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const editor = useRef<StageEditorHandle>(null);
  const [stageHost, setStageHost] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<DOMRect | null>(null);
  /** A picture is being dragged, scaled or cropped: its parts outside the frame show faintly. */
  const [showOutside, setShowOutside] = useState(false);
  /** The View menu (under the preview) and its Safe zones overlay: off by default, never exported. */
  const [viewMenu, setViewMenu] = useState<DOMRect | null>(null);
  const [safeZones, setSafeZones] = useState(false);
  const platforms = activePlatforms(doc.settings);
  const safeItem = {
    label: platforms.length ? SAFE_ZONES_VIEW.label(platformNames(platforms)) : SAFE_ZONES_VIEW.short,
    icon: Smartphone,
    checked: safeZones && platforms.length > 0,
    disabled: platforms.length === 0,
    title: platforms.length ? SAFE_ZONES_VIEW.tip : SAFE_ZONES_VIEW.none,
    testId: 'view-safe-zones',
    onSelect: () => setSafeZones((v) => !v),
  };
  useEffect(() => {
    if (!ref.current) return;
    engine.mount(ref.current);
    return () => engine.unmount();
  }, [engine]);

  const last = Math.max(0, duration - 1);
  // The items you can click in the preview change only when the clips under the playhead do (not on every played frame).
  const stageFrame = usePlayheadValue(
    engine,
    (f) => f,
    (f) => doc.clips.filter((c) => f >= visibleStart(c) && f < clipEnd(c)).map((c) => c.id).join(' '),
  );
  const playLabel = playing ? 'Pause' : 'Play';
  return (
    <section className={`pane preview${fullScreen ? ' full' : ''}`} aria-label="Preview" data-testid="preview-pane" data-full={fullScreen ? 'true' : 'false'}>
      {!fullScreen && top}
      <div
        className={`stage${showOutside ? ' show-outside' : ''}`}
        ref={setStageHost}
        data-show-outside={showOutside ? 'true' : 'false'}
        data-testid="preview"
        tabIndex={0}
        role="region"
        aria-label="Preview (Shift+F10 for actions)"
        aria-haspopup="menu"
        onClick={() => {
          // Full screen: a click on the picture plays or pauses, as in any video player.
          if (fullScreen) onTogglePlay();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (fullScreen) return;
          const keyboard = e.clientX === 0 && e.clientY === 0;
          setMenu(keyboard ? e.currentTarget.getBoundingClientRect() : new DOMRect(e.clientX, e.clientY, 0, 0));
        }}
        onKeyDown={(e) => {
          // The menu key or Shift+F10 opens the same actions from the keyboard.
          if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
            e.preventDefault();
            e.stopPropagation();
            setMenu(e.currentTarget.getBoundingClientRect());
            return;
          }
          // Arrows nudge the selected item 1 px (Shift: 10 px) while the preview has focus.
          const step = e.shiftKey ? 10 : 1;
          const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
          if (d && !e.metaKey && !e.ctrlKey && !e.altKey && editor.current?.nudge(d[0], d[1])) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        <div className="stage-inner" ref={ref} />
        {safeZones && platforms.length > 0 && !empty && <SafeZoneOverlay host={stageHost} platforms={platforms} width={doc.settings.width} height={doc.settings.height} />}
        {!empty && !fullScreen && <StageEditor ref={editor} doc={doc} frame={playing ? stageFrame : frame} selectedClipId={selectedClipId} onSelectClip={onSelectClip} onBackdrop={onBackdrop} dispatch={dispatch} host={stageHost} locked={locked} onLocked={onLocked} crop={crop} mask={mask} pick={pick} onShowOutside={setShowOutside} />}
        {preparingSpeed && !preparingReverse && (
          <div className="stage-note" data-testid="preparing-speed" role="status">
            {preparingSpeed === 'pending' ? "Preparing the speed change… It may stutter until it's ready." : "Couldn't prepare the speed change, so it may stutter. The export is not affected."}
          </div>
        )}
        {preparingReverse && (
          <div className="stage-note" data-testid="preparing-reverse" role="status">
            {preparingReverse === 'pending' ? "Preparing the reversed clip… It plays slowly until it's ready." : "Couldn't prepare the reversed clip, so it plays slowly."}
          </div>
        )}
        {!preparingReverse && !preparingSpeed && preparingCutout && (
          <div className="stage-note" data-testid="preparing-cutout" role="status">
            {preparingCutout}
          </div>
        )}
        {!preparingReverse && !preparingSpeed && !preparingCutout && audioNote && (
          <div className="stage-note" data-testid="audio-kit-note" role="status">
            {audioNote}
          </div>
        )}
        {empty && (
          <div className="stage-empty">
            <div className="empty-title">Nothing on the timeline yet</div>
            <div className="empty-line">Add media to the timeline to see it here.</div>
          </div>
        )}
      </div>
      {fullScreen && <FullScrub engine={engine} frame={frame} playing={playing} last={last} onSeek={onSeek} />}
      <div className="transport">
        <div className="tp-left">
          <LiveTimecode engine={engine} frame={frame} playing={playing} fps={fps} duration={duration} />
          {playing && rate !== 1 && (
            <span className="rate-badge mono" data-testid="play-rate" title="Playback speed (J, K, L)">
              {rate < 0 ? `back ${Math.abs(rate)}×` : `${rate}×`}
            </span>
          )}
        </div>
        <div className="tp-mid">
          <span className="tp-ends">
            <Button icon={SkipBack} label="Go to start" shortcut="Home" onClick={() => onSeek(0)} />
          </span>
          <Button icon={ChevronLeft} label="Back one frame" shortcut="Left" onClick={() => onSeek(engine.currentFrame - 1)} />
          <button
            type="button"
            className="play"
            onClick={onTogglePlay}
            disabled={duration === 0}
            aria-label={playLabel}
            title={tip(playLabel, 'Space')}
            data-testid="play"
            data-playing={playing ? 'true' : 'false'}
          >
            {playing ? <Pause size={14} fill="currentColor" strokeWidth={0} aria-hidden /> : <Play size={14} fill="currentColor" strokeWidth={0} aria-hidden />}
          </button>
          <Button icon={ChevronRight} label="Forward one frame" shortcut="Right" onClick={() => onSeek(engine.currentFrame + 1)} />
          <span className="tp-ends">
            <Button icon={SkipForward} label="Go to end" shortcut="End" onClick={() => onSeek(last)} />
          </span>
        </div>
        <div className="tp-right">
          <span className="mono fg3 tp-length" data-testid="duration" title="Timeline length">
            / {formatTimecode(duration, fps)}
          </span>
          <Button icon={Eye} label={SAFE_ZONES_VIEW.menu} active={safeZones && platforms.length > 0} ariaExpanded={Boolean(viewMenu)} testId="preview-view" onClick={(e) => setViewMenu(viewMenu ? null : e.currentTarget.getBoundingClientRect())} />
          {onToggleFullScreen && (
            <Button
              icon={fullScreen ? Minimize : Maximize}
              label={fullScreen ? FULL_SCREEN.leave : FULL_SCREEN.enter}
              shortcut={fullScreen ? 'Esc' : shortcutKey('fullScreen')}
              onClick={onToggleFullScreen}
              testId="full-screen"
            />
          )}
        </div>
      </div>
      {menu && (
        <Menu
          label="Preview actions"
          anchor={menu}
          onClose={() => setMenu(null)}
          items={[
            {
              label: playing ? 'Pause' : 'Play',
              icon: playing ? Pause : Play,
              shortcut: 'Space',
              disabled: duration === 0,
              testId: 'preview-menu-play',
              onSelect: onTogglePlay,
            },
            {
              label: 'Play range',
              icon: Play,
              shortcut: '/',
              disabled: !onPlayRange,
              testId: 'preview-menu-play-range',
              onSelect: () => onPlayRange?.(),
            },
            { label: 'Add comment at the playhead', icon: MessageSquarePlus, shortcut: 'C', testId: 'preview-menu-comment', onSelect: onCommentAtPlayhead },
            { label: 'Add caption at the playhead', icon: Captions, testId: 'preview-menu-caption', onSelect: onAddCaption },
            { label: `Copy timecode ${formatTimecode(engine.currentFrame, fps)}`, icon: Copy, testId: 'preview-menu-copy-timecode', onSelect: onCopyTimecode },
            { ...safeItem, section: '', testId: 'preview-menu-safe-zones' },
          ]}
        />
      )}
      {viewMenu && <Menu label={SAFE_ZONES_VIEW.menu} anchor={viewMenu} onClose={() => setViewMenu(null)} items={[safeItem]} />}
    </section>
  );
}

/** Full screen has no timeline: a bar to scrub with, which follows the playhead by itself while it plays. */
function FullScrub({ engine, frame, playing, last, onSeek }: { engine: PreviewEngine; frame: number; playing: boolean; last: number; onSeek(frame: number): void }) {
  const live = usePlayheadValue(engine, (f) => f);
  const f = Math.min(last, playing ? live : frame);
  return (
    <input
      className="full-scrub"
      type="range"
      min={0}
      max={Math.max(1, last)}
      step={1}
      value={f}
      aria-label={FULL_SCREEN.scrub}
      data-testid="full-scrub"
      onChange={(e) => onSeek(Number(e.target.value))}
      style={{ ['--done' as string]: `${(f / Math.max(1, last)) * 100}%` }}
    />
  );
}

/** The timecode and frame number: while playing they follow the engine themselves (only this re-renders on each frame). */
function LiveTimecode({ engine, frame, playing, fps, duration }: { engine: PreviewEngine; frame: number; playing: boolean; fps: number; duration: number }) {
  const live = usePlayheadValue(engine, (f) => f);
  const f = playing ? live : frame;
  return (
    <>
      <span className="tc" data-testid="timecode" title={`Frame ${f}, timeline length ${formatTimecode(duration, fps)}`}>
        {formatTimecode(f, fps)}
      </span>
      <span className="mono fg3 tp-frame" title="Frame number">
        f {f}
      </span>
    </>
  );
}
