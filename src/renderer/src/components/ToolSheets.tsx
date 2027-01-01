import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { PresetActions } from './Presets';
import { Check, ChevronLeft, ChevronRight, FolderOpen, RotateCcw, Search, X } from 'lucide-react';
import {
  CAPTION_PRESETS,
  DEFAULT_CAPTION_STYLE,
  DEFAULT_STRIKE_COLOR,
  DEFAULT_TRANSFORM,
  FILTER_PRESETS,
  NEUTRAL_ADJUST,
  TEXT_PRESETS,
  adjustMatrix,
  clipEnd,
  clipLength,
  defaultTransitionLength,
  framesToSeconds,
  gainToDb,
  mediaFrames,
  shortTime,
  type Clip,
  type CommandBody,
  type Doc,
  type MediaItem,
  type Author,
  type TextStyle,
  type RangeEdit,
  type RangeEditKind,
  type RangeValue,
  CORNERS,
  CROP_PROPS,
  EASES,
  LOOK_PROPS,
  MASK_PROPS,
  TRANSFORM_PROPS,
  KEY_WORD,
  keyPropsFor,
  keysOf,
  presetCommands,
  valueAt,
  type Corner,
  type Ease,
  type KeyProp,
  type PresetId,
  DIRECTED_EFFECTS,
  TRANSITION_DIRECTIONS,
  TRANSITION_EFFECTS,
  TRANSITION_EFFECT_LABEL,
  type ClipTransition,
  type SlotInfo,
  type TransitionDirection,
  type TransitionEffect,
} from '../../../core';
import { easeAt, keyFramesOf, keyIndexAt, onClip, setEase, toggleKeys, valueChange } from '../keyframeEdits';
import { GROUP_LABEL, TOOL_LABEL, type GroupId, type ToolId } from '../clipTools';
import { AUTO, KEYS, PART, SHEET, TRANSITION_FX } from '../strings';
import { Button, Select, type Icon } from './ui';
import { SheetPages, SubPage, useSheetBack } from './SheetPages';
import { ASPECTS, type AspectId } from '../cropMath';

/** Make one command for a clip (null: nothing to do for it). */
export type MakeBody = (clip: Clip) => CommandBody | null;

export interface SheetContext {
  doc: Doc;
  /** The primary clip (the last one picked). */
  clip: Clip;
  /** Every selected clip (changes apply to all of them as one undo step). */
  clips: readonly Clip[];
  fps: number;
  /**
   * Apply to every selected clip as one undo step. Returns why it was refused, or null.
   * A refusal shows as a toast unless `quiet` (the sheet then says why itself).
   */
  apply(make: MakeBody, label: string, quiet?: boolean): string | null;
  /** Show a change in the preview while a slider is dragged (null: back to the project). */
  live(make: MakeBody | null): void;
  /** Part of the video is marked: the sheet changes only that part. */
  part?: PartContext | null;
  /** The playhead: keyframes are added and shown there. It changes only while paused. */
  frame: number;
  /** Move the playhead (the keyframe arrows). */
  seek(frame: number): void;
}

/** A sheet working on the marked part of the selected clips (an edit on part of the video). */
export interface PartContext {
  /** "0:04–0:09" */
  range: string;
  /** "of talk.mp4" or "across 3 clips" */
  where: string;
  /** The edit of this kind already on exactly this part, if any (its value is shown, and changed). */
  edit(kind: RangeEditKind): RangeEdit | null;
  /** Set this kind on the part (one undo step); returns why it was refused, or null. */
  apply(kind: RangeEditKind, value: RangeValue): string | null;
  /** Show a value in the preview while a slider is dragged (null: back to the project). */
  live(kind: RangeEditKind, value: RangeValue | null): void;
  /** Take this kind off the part (Reset). */
  remove(kind: RangeEditKind): void;
}

const SLIDER_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];

/**
 * A slider row: it shows its value while dragged (and the preview follows),
 * and saves once when let go (pointer up, a key that moves it, or leaving it),
 * so one drag is one undo step.
 */
export function SheetSlider({
  label,
  min,
  max,
  step,
  value,
  format,
  onCommit,
  onLive,
  testId,
  keys,
  after,
  defaultValue,
  parse,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format(v: number): string;
  onCommit(v: number): void;
  onLive?(v: number | null): void;
  testId?: string;
  /** The keyframe controls: previous, the diamond, next. */
  keys?: ReactNode;
  /** A row right under this one (the Easing row, beside the diamond on the playhead). */
  after?: ReactNode;
  /** The value Reset puts back (a small reset button shows while the value differs). */
  defaultValue?: number;
  /** A typed value to the slider's units (default: the number typed; "%" values are shares). */
  parse?(text: string): number | null;
}) {
  const [v, setV] = useState(value);
  const vRef = useRef(value);
  vRef.current = v;
  const dirty = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const [typing, setTyping] = useState<string | null>(null);
  // (Before paint, so a slider let go never flashes its old value.)
  useLayoutEffect(() => setV(value), [value]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const commit = () => {
    window.clearTimeout(timer.current);
    onLive?.(null);
    if (!dirty.current) return;
    dirty.current = false;
    if (vRef.current !== value) {
      onCommit(vRef.current);
      // Show what was saved, not what was asked: when the change is refused or made smaller (a
      // crossfade only as long as fits), the slider snaps back to the real value (the new value,
      // when it differs, arrives with the next render).
      setV(value);
    }
  };
  const readTyped = (text: string): number | null => {
    if (parse) return parse(text);
    const m = /-?\d+(?:[.,]\d+)?/.exec(text);
    if (!m) return null;
    let n = Number(m[0].replace(',', '.'));
    if (/%/.test(format(value))) n /= 100;
    if (/cool/i.test(text)) n = -Math.abs(n);
    return n;
  };
  const commitTyped = (text: string) => {
    setTyping(null);
    const n = readTyped(text);
    if (n === null || !Number.isFinite(n)) return;
    const c = Math.max(min, Math.min(max, n));
    if (c !== value) onCommit(c);
  };
  const changed = defaultValue !== undefined && Math.abs(v - defaultValue) > 1e-9;
  return (
    <>
      <div className={`sheet-row slider-row${keys ? ' keyed-row' : ''}`}>
        <span className="sheet-label">{label}</span>
        <input
          className="slider"
          type="range"
          min={min}
          max={max}
          step={step}
          value={v}
          aria-label={label}
          data-testid={testId}
          onChange={(e) => {
            const n = Number(e.target.value);
            dirty.current = true;
            setV(n);
            onLive?.(n);
          }}
          onPointerUp={commit}
          // Arrow keys: one change for a burst of presses (one undo step, one History line), saved once they pause.
          onKeyUp={(e) => {
            if (!SLIDER_KEYS.includes(e.key)) return;
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(commit, 500);
          }}
          onBlur={commit}
        />
        <span className="sheet-value-cell">
          {changed && (
            <button type="button" className="value-reset" title={`${KEYS.resetValue} ${label.toLowerCase()}`} aria-label={`${KEYS.resetValue} ${label.toLowerCase()}`} data-testid={testId ? `${testId}-reset` : undefined} onClick={() => onCommit(defaultValue!)}>
              <RotateCcw size={11} strokeWidth={2} aria-hidden />
            </button>
          )}
          {typing === null ? (
            <button type="button" className="mono sheet-value value-button" title={KEYS.typeValue} data-testid={testId ? `${testId}-value` : undefined} onClick={() => setTyping(format(v))}>
              {format(v)}
            </button>
          ) : (
            <input
              className="input mono value-field"
              autoFocus
              value={typing}
              aria-label={`${label}, ${KEYS.typeValue.toLowerCase()}`}
              data-testid={testId ? `${testId}-field` : undefined}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setTyping(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitTyped(typing);
                } else if (e.key === 'Escape') {
                  // Escape leaves the value as it was (and does not close the sheet).
                  e.preventDefault();
                  e.stopPropagation();
                  setTyping(null);
                }
              }}
              onBlur={() => typing !== null && commitTyped(typing)}
            />
          )}
        </span>
        {keys}
      </div>
      {after}
    </>
  );
}

/**
 * Keyframes of one control: an arrow to the previous keyframe, the diamond, an arrow to
 * the next. The diamond is filled when a keyframe is on the playhead (a click removes it), hollow when
 * the property has keyframes elsewhere, and faint when it has none (a click adds one with the value
 * shown now). Several properties can share one control (the crop's four sides).
 */
export function KeyControls({ c, props, what, testId }: { c: SheetContext; props: readonly KeyProp[]; what: string; testId: string }) {
  const clip = c.clip;
  const f = c.frame;
  const keyed = props.some((p) => keysOf(clip, p));
  const on = props.some((p) => keyIndexAt(clip, p, f) >= 0);
  const frames = keyFramesOf(clip, props);
  const prev = [...frames].reverse().find((x) => x < f);
  const next = frames.find((x) => x > f);
  const here = onClip(clip, f);
  const state = on ? 'on' : keyed ? 'elsewhere' : 'none';
  const tip = on ? KEYS.remove(what) : here ? KEYS.add(what) : KEYS.noClip;
  return (
    <span className="key-controls" data-testid={`${testId}-keys`}>
      <button type="button" className="key-arrow" disabled={prev === undefined} title={KEYS.prev} aria-label={`${KEYS.prev} (${what})`} data-testid={`${testId}-key-prev`} onClick={() => prev !== undefined && c.seek(prev)}>
        <ChevronLeft size={12} strokeWidth={2} aria-hidden />
      </button>
      <button
        type="button"
        className={`key-diamond ${state}`}
        disabled={!on && !here}
        aria-pressed={on}
        title={tip}
        aria-label={tip}
        data-testid={`${testId}-key`}
        data-state={state}
        onClick={() => c.apply((x) => toggleKeys(x, props, f, KEYS.changedKeys), KEYS.changedKeys)}
      >
        <span className="diamond-glyph" aria-hidden />
      </button>
      <button type="button" className="key-arrow" disabled={next === undefined} title={KEYS.next} aria-label={`${KEYS.next} (${what})`} data-testid={`${testId}-key-next`} onClick={() => next !== undefined && c.seek(next)}>
        <ChevronRight size={12} strokeWidth={2} aria-hidden />
      </button>
    </span>
  );
}

/** The easing of the keyframes on the playhead (of this sheet's properties), when there are any there. */
function EaseRow({ c, props }: { c: SheetContext; props: readonly KeyProp[] }) {
  const on = props.some((p) => keyIndexAt(c.clip, p, c.frame) >= 0);
  if (!on) return null;
  const value = easeAt(c.clip, props, c.frame);
  return (
    <div className="sheet-row" title={KEYS.easeHint}>
      <span className="sheet-label">{KEYS.easing}</span>
      <Segmented<Ease | 'mixed'>
        label={KEYS.easing}
        testId="key-ease"
        value={value ?? 'mixed'}
        onChange={(e) => e !== 'mixed' && c.apply((x) => setEase(x, [c.frame], e, props), KEYS.changedKeys)}
        options={EASES.map((e) => ({ value: e, label: KEYS.easeShort[e], title: KEYS.ease[e] }))}
      />
    </div>
  );
}

/**
 * The Easing row goes right under the first value of the sheet that has a keyframe on the playhead
 * (beside its diamond, never scrolled away at the bottom); it sets the easing of every keyframe of the
 * sheet on the playhead. Returns the `after` for each slider.
 */
export function easeAfter(c: SheetContext, props: readonly KeyProp[], canKey: boolean): (p: KeyProp) => ReactNode {
  const first = canKey ? props.find((p) => keyIndexAt(c.clip, p, c.frame) >= 0) : undefined;
  return (p) => (p === first ? <EaseRow c={c} props={props} /> : undefined);
}

/** The sheet's own diamond, in its header: a keyframe for every value of the sheet at the playhead (Option+K). */
export function SheetKey({ c, props }: { c: SheetContext; props: readonly KeyProp[] }) {
  const allowed = keyPropsFor(c.doc, c.clip);
  const list = props.filter((p) => allowed.includes(p));
  if (!list.length || c.part) return null;
  // Mask values take keyframes once there is a mask.
  if (list.some((p) => p.startsWith('mask')) && !c.clip.mask) return null;
  const on = list.some((p) => keyIndexAt(c.clip, p, c.frame) >= 0);
  const keyed = list.some((p) => keysOf(c.clip, p));
  const here = onClip(c.clip, c.frame);
  const state = on ? 'on' : keyed ? 'elsewhere' : 'none';
  const tip = on ? KEYS.removeAll : here ? KEYS.addAll : KEYS.noClip;
  return (
    <button type="button" className={`key-diamond sheet-key ${state}`} disabled={!on && !here} aria-pressed={on} title={tip} aria-label={tip} data-testid="sheet-key" data-state={state} onClick={() => c.apply((x) => toggleKeys(x, list, c.frame, KEYS.changedKeys), KEYS.changedKeys)}>
      <span className="diamond-glyph" aria-hidden />
    </button>
  );
}

/** The ready-made animations: each makes keyframes from the playhead, editable afterwards. */
function Animations({ c }: { c: SheetContext }) {
  const run = (preset: PresetId, name: string, corner?: Corner, direction?: 'down' | 'up') =>
    c.apply((x) => {
      const commands = presetCommands(c.doc, x, preset, { at: c.frame, corner, direction });
      return commands.length === 1 ? commands[0] : { type: 'batch', label: KEYS.presetHistory(name), commands };
    }, KEYS.presetHistory(name));
  return (
    <SubPage id="animations" title={KEYS.animations} value={KEYS.animationsValue} testId="animations">
      <p className="sheet-line" title={KEYS.shrinkHint}>
        {KEYS.shrink}
      </p>
      <div className="corner-grid" role="group" aria-label={KEYS.shrink}>
        {CORNERS.map((corner) => (
          <Button key={corner} variant="secondary" size="sm" testId={`preset-shrink-${corner}`} label={`${KEYS.shrink}: ${KEYS.corners[corner].toLowerCase()}`} onClick={() => run('shrinkToCorner', KEYS.shrink, corner)}>
            {KEYS.corners[corner]}
          </Button>
        ))}
      </div>
      {(
        [
          ['punchIn', KEYS.punchIn, KEYS.punchInHint],
          ['pushIn', KEYS.pushIn, KEYS.pushInHint],
          ['kenBurns', KEYS.kenBurns, KEYS.kenBurnsHint],
        ] as const
      ).map(([id, name, hint]) => (
        <Button key={id} variant="secondary" size="sm" className="sheet-action preset-button" testId={`preset-${id}`} label={`${name}: ${hint[0].toLowerCase()}${hint.slice(1)}`} onClick={() => run(id, name)}>
          {name}
        </Button>
      ))}
      <p className="sheet-line" title={KEYS.scrollHint}>
        {KEYS.scroll}
      </p>
      <div className="corner-grid" role="group" aria-label={KEYS.scroll}>
        {(['down', 'up'] as const).map((d) => (
          <Button key={d} variant="secondary" size="sm" testId={`preset-scroll-${d}`} label={`${KEYS.scroll} ${d}: ${KEYS.scrollHint[0].toLowerCase()}${KEYS.scrollHint.slice(1)}`} onClick={() => run('scroll', KEYS.scroll, undefined, d)}>
            {d === 'down' ? KEYS.scrollDown : KEYS.scrollUp}
          </Button>
        ))}
      </div>
    </SubPage>
  );
}

/** Radio choices drawn as rows (Start, End, Background). */
function Choices<T extends string>({ value, options, onChange, label, testId }: { value: T; options: { value: T; label: string; disabled?: boolean }[]; onChange(v: T): void; label: string; testId: string }) {
  return (
    <div className="sheet-choices" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={o.disabled}
          className={`sheet-choice${o.value === value ? ' on' : ''}`}
          data-testid={`${testId}-${o.value}`}
          onClick={() => onChange(o.value)}
        >
          <span className="radio-dot" aria-hidden />
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * The sheet docked at the bottom of the left column. Every sheet is the same height
 * (its content scrolls inside). The header row: Reset at the top left (only for tools
 * that set an edit; enabled while that edit is on the clip), then the tool's name, then
 * Close. The body is a stack of pages (SheetPages): a sub-section opens as a page of its own.
 */
export function ToolSheet({
  tool,
  group,
  icon: IconCmp,
  onClose,
  reset,
  by,
  part,
  pageKey,
  headerKeys,
  children,
}: {
  tool: ToolId;
  group: GroupId;
  icon: Icon;
  onClose(): void;
  /** The sheet's Reset (none for Freeze, Replace and Edit text): its name and tooltip; `onReset` undefined while there is nothing to reset. */
  reset?: { name: string; hint: string; onReset?: () => void } | null;
  /** Who set the edit on the selected clips ("You", "Claude"), only while it is on them (for tests and the clip bar). */
  by?: readonly Author[];
  /** Working on part of the video: the line under the header says which part. */
  part?: { range: string; where: string } | null;
  /** Pages start again at the first one when this changes (another clip). */
  pageKey?: string;
  /** The sheet's own keyframe diamond, before its name. */
  headerKeys?: ReactNode;
  children: ReactNode;
}) {
  const names = [...new Set((by ?? []).map((a) => a.name))];
  // Opening a sheet moves keyboard focus into it, onto its first control.
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const body = ref.current?.querySelector('.sheet-body');
    const first = Array.from(body?.querySelectorAll<HTMLElement>('input, textarea, button:not(:disabled), [tabindex="0"]') ?? []).find((el) => el.getClientRects().length > 0);
    (first ?? ref.current?.querySelector<HTMLElement>('[data-testid=sheet-close]'))?.focus({ preventScroll: true });
  }, [tool]);
  return (
    <section ref={ref} className="pane sheet" aria-label={`${GROUP_LABEL[group]} / ${TOOL_LABEL[tool]}`} data-testid="tool-sheet" data-tool={tool}>
      <div className="sheet-head">
        {reset && (
          <button
            type="button"
            className="btn sm sheet-reset"
            disabled={!reset.onReset}
            aria-label={reset.name}
            title={reset.hint}
            data-testid="sheet-reset"
            data-by={reset.onReset && names.length ? names.join(', ') : undefined}
            onClick={reset.onReset}
          >
            {SHEET.reset}
          </button>
        )}
        <span className="grow" />
        {headerKeys}
        <IconCmp size={16} strokeWidth={1.75} className="fg3" aria-hidden />
        <span className="sheet-title">
          <span className="fg3 sheet-group">{GROUP_LABEL[group]} / </span>
          {TOOL_LABEL[tool]}
        </span>
        <Button icon={X} size="sm" label={SHEET.close} shortcut="Esc" onClick={onClose} testId="sheet-close" />
      </div>
      <div className="sheet-body">
        <SheetPages resetKey={`${tool}:${pageKey ?? ''}`}>
          {part && (
            <p className="sheet-part" data-testid="sheet-part">
              {PART.appliesTo(part.range, part.where)}
            </p>
          )}
          {children}
        </SheetPages>
      </div>
    </section>
  );
}

/** A short single choice as a segmented control (at most six options; longer lists are a sub-page). */
export function Segmented<T extends string | number>({ value, options, onChange, label, testId }: { value: T; options: readonly { value: T; label: string; disabled?: boolean; title?: string }[]; onChange(v: T): void; label: string; testId: string }) {
  // Long labels (Regular, Semibold, Bold, Extra bold) get two columns in a narrow sheet instead of
  // squeezing into one row (app.css: .sheet-seg.long).
  const long = options.reduce((n, o) => n + o.label.length, 0) > 24;
  return (
    <div className={`seg sheet-seg${long ? ' long' : ''}`} role="radiogroup" aria-label={label} data-testid={`${testId}-seg`}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={o.disabled}
          title={o.title}
          className={`btn${o.value === value ? ' on' : ''}`}
          data-testid={`${testId}-${o.value}`}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A labelled row (the label column, then the control). */
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="sheet-row">
      <span className="sheet-label">{label}</span>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- Edit

// Speed (0.1x to 100x and speed curves) is in SpeedSheet.tsx.

/** A freeze frame's length; for a new one, which frame it holds (one line) and Insert. */
export function FreezeSheet({ c, at, onLength, onInsert }: { c: SheetContext; at: number; onLength(frames: number): void; onInsert(frames: number): void }) {
  const [want, setWant] = useState(Math.round(c.fps * 2));
  const fmt = (f: number) => `${framesToSeconds(f, c.fps).toFixed(1)} s`;
  const min = Math.max(1, Math.round(c.fps * 0.2));
  const max = Math.round(c.fps * 10);
  if (c.clip.hold) {
    const len = clipLength(c.clip);
    return <SheetSlider label={SHEET.length} min={min} max={max} step={1} value={len} format={fmt} testId="freeze-length" onCommit={onLength} />;
  }
  // Nothing changes until the button: pick how long, then insert.
  const onClip = at >= c.clip.start && at < clipEnd(c.clip);
  return (
    <>
      <SheetSlider label={SHEET.length} min={min} max={max} step={1} value={want} format={fmt} testId="freeze-new-length" onCommit={setWant} />
      <p className="sheet-line" data-testid="freeze-where">
        {onClip ? SHEET.freezeAt(shortTime(at, c.fps)) : SHEET.freezeNoFrame}
      </p>
      <Button variant="primary" size="sm" disabled={!onClip} onClick={() => onInsert(want)} testId="freeze-insert" className="sheet-action">
        {SHEET.freezeInsert}
      </Button>
    </>
  );
}

/**
 * Replace: pick other media for this clip (from Media or a file on disk). The new
 * clip takes the same start; by default it keeps this clip's length.
 */
export function ReplaceSheet({
  c,
  slot,
  candidates,
  onPick,
  onChooseFile,
}: {
  c: SheetContext;
  /** The clip is a slot of the project's template: the slot decides the length (core/slots.ts). */
  slot?: SlotInfo;
  candidates: MediaItem[];
  onPick(mediaId: string, length: 'clip' | 'media'): void;
  onChooseFile(length: 'clip' | 'media'): void;
}) {
  const [mode, setMode] = useState<'clip' | 'media'>('clip');
  const len = c.clip.out - c.clip.in;
  return (
    <div className="replace-sheet">
      {slot ? (
        <p className="sheet-line" data-testid="replace-slot">{slot.fit === 'talk' ? SHEET.replaceSlotTalk : SHEET.replaceSlotPicture}</p>
      ) : (
      <Choices<'clip' | 'media'>
        label={SHEET.length}
        testId="replace-length"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'clip', label: SHEET.replaceKeep(`${framesToSeconds(clipLength(c.clip), c.fps).toFixed(1)} s`) },
          { value: 'media', label: SHEET.replaceFull, disabled: Boolean(c.clip.hold) },
        ]}
      />
      )}
      <Button variant="secondary" icon={FolderOpen} onClick={() => onChooseFile(mode)} testId="replace-choose-file" className="sheet-action">
        {SHEET.replaceChoose}
      </Button>
      {candidates.length === 0 ? (
        <p className="sheet-line">{SHEET.replaceNone}</p>
      ) : (
        <SubPage id="from-media" title={SHEET.replaceFromMedia} value={SHEET.replaceFromMediaCount(candidates.length)} testId="replace-from-media">
          <ReplaceSearch items={candidates}>
            {(m) => {
              const frames = m.kind === 'image' ? Infinity : mediaFrames(m.probe.durationSec, c.fps);
              const shorter = !slot && mode === 'clip' && frames < len;
              return (
                <button key={m.id} type="button" className="replace-row" data-testid="replace-media" data-media-id={m.id} onClick={() => onPick(m.id, mode)} title={m.path}>
                  <span className="ellipsis">{m.name}</span>
                  <span className="mono fg3">{m.kind === 'image' ? SHEET.replaceImage : `${m.probe.durationSec.toFixed(1)} s`}</span>
                  {shorter && <span className="fg3 replace-gap">{SHEET.replaceShorter}</span>}
                </button>
              );
            }}
          </ReplaceSearch>
        </SubPage>
      )}
    </div>
  );
}

/** The files of the Replace page with a search field over them: Enter takes the first match, the arrow keys move through the rows. */
function ReplaceSearch({ items, children }: { items: MediaItem[]; children(m: MediaItem): ReactNode }) {
  const [query, setQuery] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = items.filter((m) => words.every((w) => m.name.toLowerCase().includes(w)));
  // (The page puts focus on its back arrow in a layout effect; the field takes it right after.)
  useEffect(() => field.current?.focus({ preventScroll: true }), []);
  const rows = () => [...(list.current?.querySelectorAll<HTMLElement>('.replace-row') ?? [])];
  return (
    <>
      <div className="settings-search replace-search">
        <Search size={14} strokeWidth={1.75} aria-hidden />
        <input
          ref={field}
          className="input"
          type="search"
          placeholder={SHEET.replaceSearch}
          aria-label={SHEET.replaceSearch}
          value={query}
          data-testid="replace-search"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              // The first Escape empties the field; the next one goes back a page.
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
            } else if (e.key === 'Enter' && words.length && shown.length) {
              e.preventDefault();
              rows()[0]?.click();
            } else if (e.key === 'ArrowDown' && shown.length) {
              e.preventDefault();
              e.stopPropagation();
              rows()[0]?.focus();
            }
          }}
        />
      </div>
      <div
        className="replace-list"
        ref={list}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          e.stopPropagation();
          const all = rows();
          const at = all.indexOf(document.activeElement as HTMLElement);
          if (e.key === 'ArrowUp' && at <= 0) field.current?.focus();
          else all[Math.min(all.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))]?.focus();
        }}
      >
        {shown.map(children)}
      </div>
      {shown.length === 0 && <p className="sheet-line" role="status" data-testid="replace-no-match">{SHEET.replaceNoMatch}</p>}
    </>
  );
}

// ---------------------------------------------------------------- Layout

type FrameChange = Omit<Extract<CommandBody, { type: 'setClipFrame' }>, 'type' | 'clipId'>;

/** Size and place: fit or fill, scale, rotation and position (whole clip). */
export function PositionSheet({ c }: { c: SheetContext }) {
  const clip = c.clip;
  const isText = !clip.mediaId;
  const t = clip.transform ?? DEFAULT_TRANSFORM;
  const W = c.doc.settings.width;
  const H = c.doc.settings.height;
  // Keyframes on pictures: the values shown are the ones at the playhead.
  const canKey = keyPropsFor(c.doc, clip).includes('x');
  const frame = (change: FrameChange): MakeBody => (x) => ({ type: 'setClipFrame', clipId: x.id, ...change });
  const set = (change: FrameChange) => c.apply(frame(change), SHEET.changedPosition);
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const change = (key: keyof typeof t, v: number): MakeBody => (x) => valueChange(x, c.frame, { [key]: v }, SHEET.changedPosition);
  // (In the order the sliders are shown, so the row lands under the first one with a keyframe here.)
  const ease = easeAfter(c, ['scale', 'rotation', 'x', 'y'], canKey);
  const slider = (label: string, key: keyof typeof t, min: number, max: number, step: number, format: (v: number) => string) => (
    <SheetSlider
      defaultValue={DEFAULT_TRANSFORM[key]}
      after={ease(key)}
      label={label}
      min={min}
      max={max}
      step={step}
      value={canKey ? valueAt(clip, key, c.frame) : t[key]}
      format={format}
      testId={`clip-${key === 'x' ? 'x' : key === 'y' ? 'y' : key}`}
      onLive={(v) => c.live(v === null ? null : change(key, v))}
      onCommit={(v) => c.apply(change(key, v), SHEET.changedPosition)}
      keys={canKey ? <KeyControls c={c} props={[key]} what={KEY_WORD[key] === 'position' ? (key === 'x' ? 'X position' : 'Y position') : KEY_WORD[key]} testId={`clip-${key}`} /> : undefined}
    />
  );
  return (
    <>
      {!isText && (
        <Row label={SHEET.frame}>
          <Segmented<'fit' | 'fill'> label={SHEET.fitOrFill} testId="clip" value={clip.fit ?? 'fit'} onChange={(f) => set({ fit: f })} options={[{ value: 'fit', label: SHEET.fit }, { value: 'fill', label: SHEET.fill }]} />
        </Row>
      )}
      {slider(SHEET.scale, 'scale', 0.05, 4, 0.01, pct)}
      {slider(SHEET.rotation, 'rotation', -180, 180, 1, (v) => `${v}°`)}
      {slider('X', 'x', -W, W, 1, (v) => `${Math.round(v)} px`)}
      {slider('Y', 'y', -H, H, 1, (v) => `${Math.round(v)} px`)}
      {canKey && <Animations c={c} />}
    </>
  );
}

/**
 * Crop: the box is dragged on the picture in the preview (StageEditor). This sheet
 * picks its shape and applies it; Enter applies too, Escape leaves it as it was.
 */
export function CropSheet({ aspect, onAspect, onDone, size, c }: { aspect: AspectId; onAspect(a: AspectId): void; onDone(): void; size: string | null; c?: SheetContext | null }) {
  const canKey = Boolean(c && keyPropsFor(c.doc, c.clip).includes('cropLeft'));
  return (
    <>
      {canKey && c && (
        <div className="sheet-row slider-row keyed-row crop-keys">
          <span className="sheet-label">{KEYS.crop}</span>
          <span />
          <span />
          <KeyControls c={c} props={CROP_PROPS} what="crop" testId="crop" />
        </div>
      )}
      {/* Right under the crop's diamond, when a crop keyframe is on the playhead. */}
      {canKey && c && <EaseRow c={c} props={CROP_PROPS} />}
      <Row label={SHEET.aspect}>
        <Segmented<AspectId> label={SHEET.aspect} testId="crop-aspect" value={aspect} onChange={onAspect} options={ASPECTS.map((a) => ({ value: a.id, label: a.id === 'free' ? SHEET.aspectFree : a.id }))} />
      </Row>
      {size && (
        <p className="sheet-line mono" data-testid="crop-size">
          {size}
        </p>
      )}
      <Button variant="primary" size="sm" icon={Check} label={SHEET.cropApply} shortcut="Enter" onClick={onDone} testId="crop-done" className="sheet-action">
        {SHEET.cropDone}
      </Button>
    </>
  );
}

export function BackgroundSheet({ c }: { c: SheetContext }) {
  const bg = c.clip.background ?? { kind: 'none' as const };
  const set = (background: NonNullable<FrameChange['background']>) => c.apply((x) => ({ type: 'setClipFrame', clipId: x.id, background }), SHEET.changedBackground);
  return (
    <>
      <Choices<'none' | 'blur' | 'color'>
        label={SHEET.background}
        testId="clip-background"
        value={bg.kind}
        onChange={(kind) => set(kind === 'color' ? { kind, color: bg.color ?? '#000000' } : { kind })}
        options={[
          { value: 'none', label: SHEET.bgNone },
          { value: 'blur', label: SHEET.bgBlur },
          { value: 'color', label: SHEET.bgColor },
        ]}
      />
      {bg.kind === 'color' && (
        <Row label={SHEET.bgColor}>
          <input type="color" className="color-input" aria-label={SHEET.bgColorName} data-testid="clip-background-color" value={bg.color ?? '#000000'} onChange={(e) => set({ kind: 'color', color: e.target.value })} />
        </Row>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Look

/** A thumbnail of the clip's frame with a look applied (the same colour matrix the preview uses). */
function LookThumb({ src, name }: { src: string | null; name: string }) {
  const id = `look-${name}`;
  const a = name === 'none' ? NEUTRAL_ADJUST : FILTER_PRESETS[name];
  const { m, offset } = adjustMatrix(a);
  const values = [0, 1, 2].map((r) => `${m[r * 3]} ${m[r * 3 + 1]} ${m[r * 3 + 2]} 0 ${offset[r]}`).join(' ') + ' 0 0 0 1 0';
  return (
    <svg className="look-thumb" viewBox="0 0 64 64" preserveAspectRatio="xMidYMid slice" aria-hidden>
      <defs>
        <filter id={id} colorInterpolationFilters="sRGB">
          <feColorMatrix type="matrix" values={values} />
        </filter>
        <linearGradient id={`${id}-g`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#c98a5a" />
          <stop offset="0.5" stopColor="#5a7fa8" />
          <stop offset="1" stopColor="#2c3b2a" />
        </linearGradient>
      </defs>
      <g filter={`url(#${id})`}>{src ? <image href={src} x="0" y="0" width="64" height="64" preserveAspectRatio="xMidYMid slice" /> : <rect width="64" height="64" fill={`url(#${id}-g)`} />}</g>
    </svg>
  );
}

export function FiltersSheet({ c, frameUrl }: { c: SheetContext; frameUrl: string | null }) {
  const part = c.part;
  const look = part?.edit('look');
  const current = part ? (look ? look.filter ?? 'custom' : 'none') : c.clip.filter ?? (c.clip.adjust ? 'custom' : 'none');
  const choose = (n: string) => {
    if (!part) return c.apply((x) => ({ type: 'setClipAdjust', clipId: x.id, ...(n === 'none' ? { adjust: null, filter: null } : { filter: n }) }), n === 'none' ? SHEET.removedFilters : SHEET.appliedFilter(n));
    if (n === 'none') return look ? part.remove('look') : undefined;
    return part.apply('look', { filter: n });
  };
  const names = ['none', ...Object.keys(FILTER_PRESETS)];
  /** Arrow keys move between the looks (one tab stop for the grid, like any radio group); Enter or Space picks. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const cells = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.look-cell'));
    const i = cells.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const cols = cells.filter((x) => x.offsetTop === cells[0].offsetTop).length || 1;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols, Home: -i, End: cells.length - 1 - i }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    cells[Math.max(0, Math.min(cells.length - 1, i + step))].focus();
  };
  const stop = names.includes(current) ? current : 'none';
  return (
    <div className="look-grid" role="radiogroup" aria-label={SHEET.filter} onKeyDown={onKeyDown}>
      {names.map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={current === n}
          tabIndex={n === stop ? 0 : -1}
          className={`look-cell${current === n ? ' on' : ''}`}
          data-testid={`filter-${n}`}
          onClick={() => choose(n)}
        >
          <LookThumb src={frameUrl} name={n} />
          <span>{n === 'none' ? SHEET.none : n[0].toUpperCase() + n.slice(1)}</span>
        </button>
      ))}
    </div>
  );
}

/** Colour (exposure, contrast, saturation, temperature) and opacity: of the whole clip, or of the marked part. */
export function AdjustSheet({ c }: { c: SheetContext }) {
  const part = c.part;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  if (part) {
    // On part of the video: the part's own colour change and opacity, on top of the clip's.
    const a = part.edit('look')?.adjust ?? NEUTRAL_ADJUST;
    const row = (k: keyof typeof a, label: string, min: number, max: number, step: number, format: (v: number) => string) => (
      <SheetSlider key={k} label={label} min={min} max={max} step={step} value={a[k]} format={format} testId={`clip-${k}`} onLive={(v) => part.live('look', v === null ? null : { adjust: { ...a, [k]: v } })} onCommit={(v) => part.apply('look', { adjust: { ...a, [k]: v } })} />
    );
    return (
      <>
        <AdjustRows row={row} />
        <SheetSlider label={SHEET.opacity} min={0} max={1} step={0.01} value={part.edit('opacity')?.opacity ?? 1} format={pct} testId="clip-opacity" onLive={(v) => part.live('opacity', v === null ? null : { opacity: v })} onCommit={(v) => part.apply('opacity', { opacity: v })} />
      </>
    );
  }
  // The values at the playhead (keyframed or not); a change on an animated value is a keyframe there.
  const canKey = keyPropsFor(c.doc, c.clip).includes('exposure');
  const body = (k: KeyProp, v: number): MakeBody => (x) => valueChange(x, c.frame, { [k]: v }, SHEET.adjustedColor);
  const ease = easeAfter(c, [...LOOK_PROPS, 'opacity'], canKey);
  const row = (k: (typeof LOOK_PROPS)[number], label: string, min: number, max: number, step: number, format: (v: number) => string) => (
    <SheetSlider
      key={k}
      defaultValue={NEUTRAL_ADJUST[k]}
      after={ease(k)}
      label={label}
      min={min}
      max={max}
      step={step}
      value={valueAt(c.clip, k, c.frame)}
      format={format}
      testId={`clip-${k}`}
      onLive={(v) => c.live(v === null ? null : body(k, v))}
      onCommit={(v) => c.apply(body(k, v), SHEET.adjustedColor)}
      keys={canKey ? <KeyControls c={c} props={[k]} what={KEY_WORD[k]} testId={`clip-${k}`} /> : undefined}
    />
  );
  const opacity = (v: number): MakeBody => (x) => (x.mediaId ? valueChange(x, c.frame, { opacity: v }, SHEET.changedOpacity) : null);
  return (
    <>
      <AdjustRows row={row} />
      <SheetSlider
        label={SHEET.opacity}
        min={0}
        max={1}
        step={0.01}
        value={valueAt(c.clip, 'opacity', c.frame)}
        format={pct}
        testId="clip-opacity"
        onLive={(v) => c.live(v === null ? null : opacity(v))}
        onCommit={(v) => c.apply(opacity(v), SHEET.changedOpacity)}
        keys={canKey ? <KeyControls c={c} props={['opacity']} what="opacity" testId="clip-opacity" /> : undefined}
        defaultValue={1}
        after={ease('opacity')}
      />
    </>
  );
}

type AdjustRow = (k: 'exposure' | 'contrast' | 'saturation' | 'temperature', label: string, min: number, max: number, step: number, format: (v: number) => string) => ReactNode;
/** The four colour sliders. */
function AdjustRows({ row }: { row: AdjustRow }) {
  return (
    <>
      {row('exposure', SHEET.exposure, -2, 2, 0.05, (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}`)}
      {row('contrast', SHEET.contrast, 0, 2, 0.01, (v) => `${Math.round(v * 100)}%`)}
      {row('saturation', SHEET.saturation, 0, 2, 0.01, (v) => `${Math.round(v * 100)}%`)}
      {row('temperature', SHEET.temperature, -1, 1, 0.05, (v) => (v === 0 ? '0' : v > 0 ? `warm ${v.toFixed(2)}` : `cool ${(-v).toFixed(2)}`))}
    </>
  );
}

// ---------------------------------------------------------------- Transitions

/**
 * Start (crossfade from the clip before, or fade from black) or End (fade to black),
 * with a length. A crossfade that cannot be made says why here (the core's reason).
 */
export function TransitionSheet({ c, edge, autoCrossfade }: { c: SheetContext; edge: 'in' | 'out'; autoCrossfade?: number }) {
  const t = edge === 'in' ? c.clip.transitionIn : c.clip.transitionOut;
  const [error, setError] = useState<string | null>(null);
  const kind = t?.kind ?? 'none';
  /**
   * Pick a transition. Every path asks the core for the length it wants (the current one, or the
   * default); a crossfade just works: the core picks the longest fade that fits, overlaps the clips
   * when there is no spare footage, and the app's toast says what it did.
   */
  const choose = (k: 'none' | 'crossfade' | 'fadeBlack') => {
    const length = k !== 'none' && t ? t.length : undefined;
    const why = c.apply((x) => ({ type: 'setClipTransition', clipId: x.id, edge, kind: k === 'none' ? null : k, ...(length !== undefined ? { length } : {}) }), k === 'none' ? SHEET.removedTransitions : SHEET.addedTransitions, true);
    setError(why);
  };
  // "Add a transition here" on a cut: try the crossfade at once (it may say why it cannot).
  const asked = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (autoCrossfade === undefined || asked.current === autoCrossfade) return;
    asked.current = autoCrossfade;
    if (c.clip.transitionIn?.kind !== 'crossfade') choose('crossfade');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCrossfade]);
  // (The sheet is made anew for each clip, so nothing here clears what the crossfade just said.)
  const options =
    edge === 'in'
      ? [
          { value: 'none' as const, label: SHEET.none },
          { value: 'crossfade' as const, label: SHEET.crossfade },
          { value: 'fadeBlack' as const, label: SHEET.fadeFromBlack },
        ]
      : [
          { value: 'none' as const, label: SHEET.none },
          { value: 'fadeBlack' as const, label: SHEET.fadeToBlack },
        ];
  const len = t?.length ?? defaultTransitionLength(c.fps);
  return (
    <>
      <Choices label={edge === 'in' ? SHEET.into : SHEET.outOf} testId={`transition-${edge}`} value={kind} onChange={choose} options={options} />
      {error && (
        <p className="sheet-error" role="alert" data-testid="transition-error">
          {error}
        </p>
      )}
      {t && (
        <SheetSlider
          label={SHEET.length}
          min={1}
          max={Math.max(1, clipLength(c.clip))}
          step={1}
          value={len}
          format={(f) => `${framesToSeconds(f, c.fps).toFixed(2)} s`}
          testId={`transition-${edge}-length`}
          onCommit={(v) => setError(c.apply((x) => ({ type: 'setClipTransition', clipId: x.id, edge, kind: t.kind, length: v, ...transitionLook(t) }), SHEET.changedTransitions, true))}
        />
      )}
      {t?.kind === 'crossfade' && <TransitionEffectRows c={c} t={t} onError={setError} />}
    </>
  );
}

/** A transition's look, to send again with a new length so the look stays. */
function transitionLook(t: ClipTransition): Pick<ClipTransition, 'effect' | 'direction' | 'color'> {
  return { ...(t.effect ? { effect: t.effect } : {}), ...(t.direction ? { direction: t.direction } : {}), ...(t.color ? { color: t.color } : {}) };
}

/**
 * A crossfade's look (CapCut's transitions): plain, or whip, flash, zoom in and out, slide,
 * push, dip to color, blur or glitch; with the way it moves, or the colour it dips to.
 */
function TransitionEffectRows({ c, t, onError }: { c: SheetContext; t: ClipTransition; onError(why: string | null): void }) {
  const set = (look: Pick<ClipTransition, 'effect' | 'direction' | 'color'>) =>
    onError(c.apply((x) => ({ type: 'setClipTransition', clipId: x.id, edge: 'in', kind: 'crossfade', length: t.length, ...look }), SHEET.changedTransitions, true));
  return (
    <>
      <Row label={TRANSITION_FX.effect}>
        <Select<TransitionEffect | 'plain'>
          value={t.effect ?? 'plain'}
          options={[{ value: 'plain', label: TRANSITION_FX.crossfade }, ...TRANSITION_EFFECTS.map((e) => ({ value: e, label: TRANSITION_EFFECT_LABEL[e] }))]}
          label={TRANSITION_FX.effectName}
          testId="transition-effect"
          onChange={(v) => set(v === 'plain' ? {} : { effect: v, ...(DIRECTED_EFFECTS.includes(v) && t.direction ? { direction: t.direction } : {}), ...(v === 'dip' && t.color ? { color: t.color } : {}) })}
        />
      </Row>
      {t.effect && DIRECTED_EFFECTS.includes(t.effect) && (
        <Segmented<TransitionDirection>
          value={t.direction ?? 'left'}
          options={TRANSITION_DIRECTIONS.map((d) => ({ value: d, label: TRANSITION_FX.directions[d] }))}
          label={TRANSITION_FX.direction}
          testId="transition-direction"
          onChange={(d) => set({ effect: t.effect, direction: d })}
        />
      )}
      {t.effect === 'dip' && (
        <Row label={TRANSITION_FX.color}>
          <input type="color" className="color-input" aria-label={TRANSITION_FX.dipColor} data-testid="transition-color" value={t.color ?? '#000000'} onChange={(e) => set({ effect: 'dip', color: e.target.value })} />
        </Row>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Sound

/** Volume (whole clip, or the marked part) and, for the whole clip, the sound fades under it. */
export function VolumeSheet({ c }: { c: SheetContext }) {
  const part = c.part;
  const canKey = !part && keyPropsFor(c.doc, c.clip).includes('volume');
  const vol = part ? part.edit('volume')?.volume ?? 1 : valueAt(c.clip, 'volume', c.frame);
  const last = useRef(vol > 0 ? vol : 1);
  if (vol > 0) last.current = vol;
  const db = (v: number) => {
    const d = gainToDb(v);
    return Number.isFinite(d) ? `${d >= 0 ? '+' : ''}${d.toFixed(1)} dB` : SHEET.silent;
  };
  const set = (v: number) => (part ? part.apply('volume', { volume: v }) : c.apply((x) => valueChange(x, c.frame, { volume: v }, SHEET.volumeHistory(Math.round(v * 100))), SHEET.volumeHistory(Math.round(v * 100))));
  const len = clipLength(c.clip);
  const fi = c.clip.fadeIn ?? 0;
  const fo = c.clip.fadeOut ?? 0;
  const setFade = (which: 'fadeIn' | 'fadeOut', v: number) => c.apply((x) => ({ type: 'setClipAudio', clipId: x.id, [which]: v }), SHEET.changedFades);
  const liveFade = (which: 'fadeIn' | 'fadeOut') => (v: number | null) => c.live(v === null ? null : (x) => ({ type: 'setClipAudio', clipId: x.id, [which]: v }));
  return (
    <>
      <SheetSlider
        label={SHEET.volume}
        min={0}
        max={2}
        step={0.01}
        value={vol}
        format={(v) => `${Math.round(v * 100)}% · ${db(v)}`}
        testId="clip-volume"
        onLive={(v) => (part ? part.live('volume', v === null ? null : { volume: v }) : c.live(v === null ? null : (x) => valueChange(x, c.frame, { volume: v }, 'live')))}
        onCommit={set}
        keys={canKey ? <KeyControls c={c} props={['volume']} what="volume" testId="clip-volume" /> : undefined}
        defaultValue={1}
        after={easeAfter(c, ['volume'], canKey)('volume')}
      />
      <Row label="">
        <label className="check">
          {/* Mute is its own switch on the whole clip: the volume and its keyframes stay as they are. */}
          <input
            type="checkbox"
            checked={part ? vol === 0 : Boolean(c.clip.muted)}
            data-testid="clip-mute"
            onChange={(e) => (part ? set(e.target.checked ? 0 : last.current) : c.apply((x) => ({ type: 'setClipAudio', clipId: x.id, muted: e.target.checked }), e.target.checked ? KEYS.mute : SHEET.volumeHistory(Math.round(vol * 100))))}
          />{' '}
          {SHEET.mute}
        </label>
      </Row>
      {!part && (
        <>
          <SheetSlider label={SHEET.fadeIn} min={0} max={Math.max(0, len - fo)} step={1} value={fi} format={(f) => `${framesToSeconds(f, c.fps).toFixed(1)} s`} testId="clip-fade-in" onLive={liveFade('fadeIn')} onCommit={(v) => setFade('fadeIn', v)} />
          <SheetSlider label={SHEET.fadeOut} min={0} max={Math.max(0, len - fi)} step={1} value={fo} format={(f) => `${framesToSeconds(f, c.fps).toFixed(1)} s`} testId="clip-fade-out" onLive={liveFade('fadeOut')} onCommit={(v) => setFade('fadeOut', v)} />
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Text

export function EditTextSheet({ c, onDraft, onCommit }: { c: SheetContext; onDraft(clipId: string, text: string): void; onCommit(): void }) {
  const clip = c.clip;
  const [text, setText] = useState(clip.text ?? '');
  // The app commits pending text before the selection changes, so resetting here never loses it.
  useEffect(() => setText(clip.text ?? ''), [clip.id, clip.text]);
  return (
    <>
      <textarea
        className="input text-input"
        rows={3}
        value={text}
        autoFocus
        aria-label={c.doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? SHEET.titleText : SHEET.captionText}
        data-testid="text-clip-input"
        onChange={(e) => {
          setText(e.target.value);
          onDraft(clip.id, e.target.value);
        }}
        // Blur is the one place an edit is saved; Enter just leaves the box.
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            (e.target as HTMLTextAreaElement).blur();
          } else if (e.key === 'Escape') {
            // Escape throws away what was typed: back to the saved text, nothing to save.
            e.preventDefault();
            e.stopPropagation();
            setText(clip.text ?? '');
            onDraft(clip.id, clip.text ?? '');
            (e.target as HTMLTextAreaElement).blur();
          }
        }}
      />
      <p className="sheet-line">{SHEET.editTextNote}</p>
    </>
  );
}

/**
 * The look of a text clip: ready-made and saved looks first, then font, weight,
 * size, colours, outline, box, lines, alignment and Save look. Each change is one undo step.
 */
export function StyleSheet({
  c,
  presets,
  fontFiles,
  onSavePreset,
  onRenamePreset,
  onDeletePreset,
}: {
  c: SheetContext;
  presets: { name: string; style: TextStyle }[];
  fontFiles: { id: string; family: string }[];
  onSavePreset(name: string, style: TextStyle): void;
  /** Rename or delete the saved style picked here. */
  onRenamePreset?(name: string, next: string): void;
  onDeletePreset?(name: string): void;
}) {
  const clip = c.clip;
  const kind = c.doc.tracks.find((t) => t.id === clip.trackId)?.kind === 'text' ? 'text' : 'captions';
  const st: TextStyle = clip.style ?? (kind === 'text' ? { ...DEFAULT_CAPTION_STYLE, size: 0.08 } : DEFAULT_CAPTION_STYLE);
  const onChange = (style: TextStyle | null) => c.apply((x) => ({ type: 'setTextStyle', clipId: x.id, style }), SHEET.styledText);
  const set = (patch: Partial<TextStyle>) => onChange({ ...st, ...patch });
  const [name, setName] = useState('');
  // A caption with word times (auto captions) also gets the word-timing looks.
  const worded = Boolean(clip.words?.length);
  const all = [...(worded ? Object.entries(CAPTION_PRESETS).filter(([n]) => n !== 'Clean') : []), ...Object.entries(TEXT_PRESETS)].map(([n, style]) => ({ name: n, style })).concat(presets);
  const current = clip.style ? all.find((p) => JSON.stringify(p.style) === JSON.stringify(clip.style))?.name ?? 'custom' : 'default';
  const fontValue = st.fontFileId ? `file:${st.fontFileId}` : st.font === 'Inter' ? 'Inter' : 'installed';
  const unique = all.filter((p, i) => all.findIndex((x) => x.name === p.name) === i);
  return (
    <>
      <div className="look-chips" role="radiogroup" aria-label={SHEET.textLook} data-testid="text-look" data-value={current}>
        {[{ name: 'default', label: SHEET.lookDefault }, ...unique.map((p) => ({ name: p.name, label: p.name }))].map((p) => (
          <button
            key={p.name}
            type="button"
            role="radio"
            aria-checked={current === p.name}
            className={`look-chip${current === p.name ? ' on' : ''}`}
            data-testid={`text-look-${p.name}`}
            onClick={() => {
              if (p.name === 'default') onChange(null);
              else {
                const found = all.find((x) => x.name === p.name);
                if (found) onChange(found.style);
              }
            }}
          >
            {p.label}
          </button>
        ))}
        {current === 'custom' && <span className="look-chip on">{SHEET.lookCustom}</span>}
      </div>
      {onRenamePreset && onDeletePreset && presets.some((p) => p.name === current) && (
        <PresetActions name={current} testId="style-preset" onRename={(next) => onRenamePreset(current, next)} onDelete={() => onDeletePreset(current)} />
      )}
      <SubPage id="font" title={SHEET.font} value={st.fontFileId ? fontFiles.find((f) => f.id === st.fontFileId)?.family ?? st.font : st.font} testId="text-font">
        <div className="sheet-list" role="radiogroup" aria-label={SHEET.font}>
          {[{ value: 'Inter', label: SHEET.fontBuiltIn }, ...fontFiles.map((f) => ({ value: `file:${f.id}`, label: f.family })), ...(fontValue === 'installed' ? [{ value: 'installed', label: st.font }] : [])].map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={fontValue === o.value}
              className={`sheet-choice${fontValue === o.value ? ' on' : ''}`}
              data-testid={`text-font-${o.value === 'Inter' ? 'inter' : o.value === 'installed' ? 'installed-current' : o.value}`}
              onClick={() => {
                if (o.value === 'Inter') set({ font: 'Inter', fontFileId: undefined });
                else if (o.value.startsWith('file:')) {
                  const f = fontFiles.find((x) => x.id === o.value.slice(5));
                  if (f) set({ font: f.family, fontFileId: f.id });
                }
              }}
            >
              <span className="radio-dot" aria-hidden />
              {o.label}
            </button>
          ))}
        </div>
        <Row label={SHEET.otherFont}>
          <input
            className="input grow"
            placeholder={SHEET.otherFontPlaceholder}
            aria-label={SHEET.otherFontName}
            data-testid="text-font-installed"
            defaultValue={fontValue === 'installed' ? st.font : ''}
            key={`${clip.id}-${st.font}`}
            onKeyDown={(e) => {
              const v = (e.target as HTMLInputElement).value.trim();
              if (e.key === 'Enter' && /^[A-Za-z0-9 ._-]{1,64}$/.test(v)) set({ font: v, fontFileId: undefined });
            }}
          />
        </Row>
      </SubPage>
      <Row label={SHEET.weight}>
        <Segmented<TextStyle['weight']> label={SHEET.weight} testId="text-weight" value={st.weight} onChange={(weight) => set({ weight })} options={([400, 600, 700, 800] as const).map((w) => ({ value: w, label: SHEET.weights[w] }))} />
      </Row>
      <SheetSlider label={SHEET.size} min={0.02} max={0.2} step={0.005} value={st.size} format={(v) => `${(v * 100).toFixed(1)}%`} testId="text-size" onCommit={(v) => set({ size: v })} />
      <SubPage id="colours" title={SHEET.colors} value={<span className="swatches" aria-hidden>{[st.color, st.highlightColor, st.outlineColor, st.boxColor].map((col, i) => <span key={i} className="swatch" style={{ background: col }} />)}</span>} testId="text-colours">
        {(
          [
            [SHEET.textColor, 'color', 'text-color'],
            [SHEET.highlightColor, 'highlightColor', 'text-highlight'],
            [SHEET.outlineColor, 'outlineColor', 'text-outline-color'],
            [SHEET.boxColor, 'boxColor', 'text-box-color'],
          ] as const
        ).map(([label, key, testId]) => (
          <Row key={key} label={label}>
            <input type="color" className="color-input" aria-label={label} data-testid={testId} value={st[key]} onChange={(e) => set({ [key]: e.target.value })} />
          </Row>
        ))}
        <Row label="">
          <label className="check">
            <input type="checkbox" checked={st.shadow} data-testid="text-shadow" onChange={(e) => set({ shadow: e.target.checked })} /> {SHEET.shadow}
          </label>
        </Row>
      </SubPage>
      <SheetSlider label={SHEET.outline} min={0} max={0.3} step={0.01} value={st.outlineWidth} format={(v) => `${Math.round(v * 100)}%`} testId="text-outline" onCommit={(v) => set({ outlineWidth: v })} />
      <SheetSlider label={SHEET.box} min={0} max={1} step={0.05} value={st.boxOpacity} format={(v) => `${Math.round(v * 100)}%`} testId="text-box" onCommit={(v) => set({ boxOpacity: v })} />
      <Row label={SHEET.lines}>
        <Segmented<'multi' | 'mono'> label={SHEET.lines} testId="text-lines" value={st.lines} onChange={(l) => set({ lines: l })} options={[{ value: 'multi', label: SHEET.wrap }, { value: 'mono', label: SHEET.oneLine }]} />
      </Row>
      <Row label={SHEET.align}>
        <Segmented<'left' | 'center' | 'right'> label={SHEET.align} testId="text-align" value={st.align} onChange={(al) => set({ align: al })} options={(['left', 'center', 'right'] as const).map((al) => ({ value: al, label: SHEET.alignShort[al], title: SHEET.alignNames[al] }))} />
      </Row>
      {worded && (
        <SubPage id="word-timing" title={AUTO.wordTiming} value={AUTO.wordModes[st.wordMode ?? 'all']} testId="text-word-timing">
          <Row label={AUTO.wordMode}>
            <Segmented<'all' | 'line' | 'word'> label={AUTO.wordMode} testId="text-word-mode" value={st.wordMode ?? 'all'} onChange={(m) => set({ wordMode: m === 'all' ? undefined : m })} options={(['all', 'line', 'word'] as const).map((m) => ({ value: m, label: AUTO.wordModes[m], title: AUTO.wordModeTips[m] }))} />
          </Row>
          {(
            [
              [AUTO.activeColor, 'activeColor', '#ffd34d', 'text-active-color'],
              [AUTO.activeBox, 'activeBox', '#ffd34d', 'text-active-box'],
            ] as const
          ).map(([label, key, fallback, testId]) => (
            <Row key={key} label={label}>
              <label className="check">
                <input type="checkbox" checked={Boolean(st[key])} data-testid={`${testId}-on`} onChange={(e) => set({ [key]: e.target.checked ? fallback : undefined })} />
              </label>
              <input type="color" className="color-input" aria-label={label} data-testid={testId} disabled={!st[key]} value={st[key] ?? fallback} onChange={(e) => set({ [key]: e.target.value })} />
            </Row>
          ))}
          <SheetSlider label={AUTO.upcoming} min={0} max={1} step={0.05} value={st.upcoming ?? 1} format={(v) => `${Math.round(v * 100)}%`} testId="text-upcoming" onCommit={(v) => set({ upcoming: v >= 0.999 ? undefined : v })} />
          <Row label="">
            <label className="check">
              <input type="checkbox" checked={Boolean(st.pop)} data-testid="text-pop" onChange={(e) => set({ pop: e.target.checked || undefined })} /> {AUTO.pop}
            </label>
          </Row>
          <Row label={AUTO.strikeColor}>
            <input type="color" className="color-input" aria-label={AUTO.strikeColor} data-testid="text-strike-color" value={st.strikeColor ?? DEFAULT_STRIKE_COLOR} onChange={(e) => set({ strikeColor: e.target.value })} />
          </Row>
        </SubPage>
      )}
      <SubPage id="save-look" title={SHEET.saveLook} testId="text-save-look">
        <Row label={SHEET.name}>
          <input className="input grow" placeholder={SHEET.name} aria-label={SHEET.lookName} data-testid="text-preset-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
        </Row>
        <SaveLookButton
          disabled={!name.trim()}
          onSave={() => {
            onSavePreset(name.trim(), st);
            setName('');
          }}
        />
      </SubPage>
    </>
  );
}

/** Save look: saves, then goes back to the Style page, where the new look is chosen. */
function SaveLookButton({ disabled, onSave }: { disabled: boolean; onSave(): void }) {
  const back = useSheetBack();
  return (
    <Button
      size="sm"
      variant="primary"
      disabled={disabled}
      testId="text-preset-save"
      className="sheet-action"
      onClick={() => {
        onSave();
        back();
      }}
    >
      {SHEET.save}
    </Button>
  );
}

/** The values each sheet keyframes together with its header diamond and Option+K. */
export const SHEET_KEY_PROPS: Partial<Record<ToolId, readonly KeyProp[]>> = {
  position: TRANSFORM_PROPS,
  crop: CROP_PROPS,
  adjust: [...LOOK_PROPS, 'opacity'],
  volume: ['volume'],
  mask: MASK_PROPS,
};
