import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LIMITS, PLATFORMS, SAFE_ZONES, activePlatforms, isVertical916, type Platform, type ProjectSettings } from '../../../core';
import { PROJECT } from '../strings';
import { SheetPages, SubPage, popSheetPage, useSheetBack } from './SheetPages';
import { Button, Dialog, useDismiss } from './ui';
import { aspectRatioLabel, evenSize as even, frameRateChoices, matchSources } from '../aspect';

/** A picture in the project whose size "Match a clip" can take. */
export interface SizeSource {
  id: string;
  name: string;
  width: number;
  height: number;
}

export type ProjectChange = Partial<Pick<ProjectSettings, 'width' | 'height' | 'fps' | 'madeFor'>>;

/** The Made for buttons' short names (the full name is the tooltip). */
const PLATFORM_SHORT: Record<Platform, string> = { instagram: 'Reels', tiktok: 'TikTok', youtube: 'Shorts' };

const RATIOS = [
  { id: '9:16', w: 9, h: 16 },
  { id: '16:9', w: 16, h: 9 },
  { id: '1:1', w: 1, h: 1 },
  { id: '4:5', w: 4, h: 5 },
] as const;
export { FRAME_RATES } from '../aspect';

/** A shape at the project's current short side (1080 stays 1080: 9:16 is 1080×1920). */
export function sizeFor(ratio: { w: number; h: number }, s: Pick<ProjectSettings, 'width' | 'height'>): { width: number; height: number } {
  const short = Math.min(s.width, s.height);
  if (ratio.w === ratio.h) return { width: even(short), height: even(short) };
  return ratio.w < ratio.h ? { width: even(short), height: even((short * ratio.h) / ratio.w) } : { width: even((short * ratio.w) / ratio.h), height: even(short) };
}

/** The pictures "Match a clip" offers (each a size the project is not), on a page of their own; a choice goes back to the settings. */
function MatchList({ sources, onPick }: { sources: readonly SizeSource[]; onPick(s: SizeSource): void }) {
  const back = useSheetBack();
  return (
    <div className="pp-list" role="listbox" aria-label={PROJECT.matchClip}>
      {sources.map((m) => (
        <button
          key={m.id}
          type="button"
          role="option"
          aria-selected={false}
          className="pp-row"
          data-testid="project-size-source"
          onClick={() => {
            onPick(m);
            back();
          }}
        >
          <span className="ellipsis">{m.name}</span>
          <span className="mono fg3" data-testid="project-size-source-size">
            {aspectRatioLabel(m.width, m.height)} · {m.width}×{m.height}
          </span>
        </button>
      ))}
    </div>
  );
}

/**
 * Project settings: the titlebar's size and frame-rate chip opens
 * this. Size: four shapes, a clip's size (a page of its own, like a sheet's sub-page: never a
 * dropdown; only when a clip has another size), or your own width and height, with the shape it
 * makes. Frame rate: the usual rates, plus the first video's and the project's own when they are
 * not one of them. Each choice is one undo step (the core converts every time).
 */
export function ProjectSettingsPopover({
  anchor,
  settings,
  sources,
  firstVideoFps,
  confirmRate = false,
  onChange,
  onClose,
}: {
  anchor: DOMRect;
  settings: ProjectSettings;
  sources: readonly SizeSource[];
  firstVideoFps: number | null;
  /** Ask before a frame rate change (the project has clips or comments: their timing can shift a little). */
  confirmRate?: boolean;
  onChange(change: ProjectChange): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  /** The frame rate waiting for "Change" in the confirm (null: none asked). */
  const [askRate, setAskRate] = useState<number | null>(null);
  const pickRate = (fps: number) => (confirmRate ? setAskRate(fps) : onChange({ fps }));
  // Escape goes back from the "Match a clip" page first, then closes the popover.
  useDismiss(ref, onClose, { outsideClick: true, back: popSheetPage });
  // What you are typing, only while you type: otherwise the fields show the project's size as it
  // is now (a size button, Match a clip, Undo or an agent change it), and leaving them changes nothing.
  const [draft, setDraft] = useState<{ w: string; h: string } | null>(null);
  const w = draft?.w ?? String(settings.width);
  const h = draft?.h ?? String(settings.height);
  const type = (field: 'w' | 'h', value: string) => setDraft({ w, h, [field]: value.replace(/[^0-9]/g, '') });
  const custom = () => {
    if (!draft) return;
    setDraft(null);
    const width = Number(draft.w);
    const height = Number(draft.h);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < LIMITS.minSize || height < LIMITS.minSize || width > LIMITS.maxProjectSize || height > LIMITS.maxProjectSize) return;
    if (width !== settings.width || height !== settings.height) onChange({ width, height });
  };
  /** Leaving the pair of fields (not moving from width to height) applies what was typed. */
  const leave = (e: React.FocusEvent<HTMLInputElement>) => {
    if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) custom();
  };
  const ratioOn = (r: { w: number; h: number }) => {
    const want = sizeFor(r, settings);
    return want.width === settings.width && want.height === settings.height;
  };
  const matches = matchSources(sources, settings);
  const rates = frameRateChoices(settings.fps, firstVideoFps);
  return createPortal(
    <div
      ref={ref}
      className="popover below project-popover"
      role="dialog"
      aria-label={PROJECT.title}
      data-testid="project-settings"
      style={{ left: Math.max(8, anchor.left), top: anchor.bottom + 8, ['--caret-left' as string]: `${Math.min(anchor.width / 2, 120) - 5}px` }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <SheetPages>
      <div className="pp-title">{PROJECT.title}</div>
      <div className="pp-section">
        <span className="pp-label">{PROJECT.size}</span>
        <div className="seg pp-seg" role="radiogroup" aria-label={PROJECT.size}>
          {RATIOS.map((r) => (
            <button key={r.id} type="button" role="radio" aria-checked={ratioOn(r)} className={`btn${ratioOn(r) ? ' on' : ''}`} data-testid={`project-size-${r.id}`} onClick={() => !ratioOn(r) && onChange(sizeFor(r, settings))}>
              {r.id}
            </button>
          ))}
        </div>
        {matches.length > 0 && (
          <SubPage id="match" title={PROJECT.matchClip} testId="project-size-match">
            <MatchList sources={matches} onPick={(m) => {
              const size = { width: even(m.width), height: even(m.height) };
              if (size.width !== settings.width || size.height !== settings.height) onChange(size);
            }} />
          </SubPage>
        )}
        <div className="pp-custom">
          <input className="input mono" inputMode="numeric" aria-label={PROJECT.width} data-testid="project-width" value={w} onChange={(e) => type('w', e.target.value)} onBlur={leave} onKeyDown={(e) => e.key === 'Enter' && custom()} />
          <span className="fg3">×</span>
          <input className="input mono" inputMode="numeric" aria-label={PROJECT.height} data-testid="project-height" value={h} onChange={(e) => type('h', e.target.value)} onBlur={leave} onKeyDown={(e) => e.key === 'Enter' && custom()} />
          <span className="fg3">px</span>
          {/* The shape only for a size none of the shape buttons above names (they show it when on). */}
          {!RATIOS.some(ratioOn) && <span className="pp-ratio mono fg3" data-testid="project-ratio">{aspectRatioLabel(settings.width, settings.height)}</span>}
        </div>
      </div>
      <div className="pp-section">
        <span className="pp-label">{PROJECT.frameRate}</span>
        <div className="seg pp-seg" role="radiogroup" aria-label={PROJECT.frameRate}>
          {rates.map((r) => {
            const on = r.on;
            return (
              <button
                key={r.fps}
                type="button"
                role="radio"
                aria-checked={on}
                className={`btn mono${on ? ' on' : ''}`}
                title={r.firstVideo ? PROJECT.firstVideoRate : undefined}
                data-testid={`project-fps-${r.label}`}
                data-first-video={r.firstVideo ? 'true' : undefined}
                onClick={() => !on && pickRate(r.fps)}
              >
                {r.label}
              </button>
            );
          })}
        </div>
      </div>
      <MadeFor settings={settings} onChange={onChange} />
      {askRate !== null && (
        <Dialog
          title={PROJECT.rateConfirmTitle}
          onClose={() => setAskRate(null)}
          testId="project-fps-confirm"
          width={360}
          actions={
            <>
              <Button variant="ghost" onClick={() => setAskRate(null)} testId="project-fps-cancel">
                {PROJECT.rateConfirmCancel}
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  const fps = askRate;
                  setAskRate(null);
                  onChange({ fps });
                }}
                testId="project-fps-change"
              >
                {PROJECT.rateConfirmChange}
              </Button>
            </>
          }
        >
          <p className="dialog-text">{PROJECT.rateConfirmBody}</p>
        </Dialog>
      )}
      </SheetPages>
    </div>,
    document.body,
  );
}

/**
 * Made for (safe zones): None, Instagram Reels, TikTok, YouTube Shorts. Several platforms can
 * be on (their unsafe areas add up); None turns them all off. A 9:16 project that never chose is made
 * for Instagram Reels. Each choice is one undo step.
 */
function MadeFor({ settings, onChange }: { settings: ProjectSettings; onChange(change: ProjectChange): void }) {
  const vertical = isVertical916(settings);
  // What is on: the setting, or (never set) the default a 9:16 project gets.
  const on = settings.madeFor ?? (vertical ? activePlatforms(settings) : []);
  const toggle = (p: Platform) => {
    const next = on.includes(p) ? on.filter((x) => x !== p) : PLATFORMS.filter((x) => x === p || on.includes(x));
    onChange({ madeFor: next });
  };
  return (
    <div className="pp-section" data-testid="project-made-for">
      <span className="pp-label">{PROJECT.madeFor}</span>
      <div className="seg pp-seg" role="group" aria-label={PROJECT.madeFor}>
        <button type="button" aria-pressed={on.length === 0} className={`btn${on.length === 0 ? ' on' : ''}`} data-testid="made-for-none" onClick={() => on.length > 0 && onChange({ madeFor: [] })}>
          {PROJECT.madeForNone}
        </button>
        {PLATFORMS.map((p) => (
          <button key={p} type="button" aria-pressed={on.includes(p)} className={`btn${on.includes(p) ? ' on' : ''}`} title={SAFE_ZONES[p].name} aria-label={SAFE_ZONES[p].name} data-testid={`made-for-${p}`} onClick={() => toggle(p)}>
            {PLATFORM_SHORT[p]}
          </button>
        ))}
      </div>
      <span className="pp-label" data-testid="made-for-hint">
        {vertical ? `${PROJECT.madeForHint}${settings.madeFor === undefined ? ` ${PROJECT.madeForDefault}` : ''}` : PROJECT.madeForNot916}
      </span>
    </div>
  );
}
