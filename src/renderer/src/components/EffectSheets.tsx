/**
 * The Mask, Border (border, round corners, drop shadow) and Chroma key sheets. Each change is one
 * core command (core/effects.ts), one undo step; mask values follow the keyframe rules of the other
 * sheets (a value with keyframes gets a keyframe at the playhead).
 */
import { Pipette } from 'lucide-react';
import {
  DEFAULT_BORDER,
  DEFAULT_KEY,
  DEFAULT_SHADOW,
  KEY_WORD,
  MASK_PROPS,
  MASK_SHAPES,
  defaultMask,
  keyPropsFor,
  valueAt,
  type ChromaKey,
  type ClipFrameStyle,
  type ClipMask,
  type KeyProp,
  type MaskShape,
} from '../../../core';
import { valueChange } from '../keyframeEdits';
import { EFFECTS } from '../strings';
import { Button } from './ui';
import { KeyControls, Row, SheetSlider, easeAfter, type MakeBody, type SheetContext } from './ToolSheets';
import '../styles/effects.css';

const pct = (v: number) => `${Math.round(v * 100)}%`;

function pictureSize(c: SheetContext): { w: number; h: number } {
  const m = c.doc.media.find((x) => x.id === c.clip.mediaId);
  return { w: m?.probe.width ?? c.doc.settings.width, h: m?.probe.height ?? c.doc.settings.height };
}

export function MaskSheet({ c }: { c: SheetContext }) {
  const clip = c.clip;
  const mask = clip.mask;
  const canKey = keyPropsFor(c.doc, clip).includes('maskX') && Boolean(mask);
  const pick = (shape: MaskShape | null) =>
    c.apply((x) => {
      if (!shape) return x.mask ? { type: 'setMask', clipId: x.id, mask: null } : null;
      const { w, h } = pictureSize({ ...c, clip: x });
      const fresh = defaultMask(shape, w, h);
      const old = x.mask;
      const next: ClipMask = old ? { ...fresh, x: old.x, y: old.y, rotation: old.rotation, feather: old.feather, ...(old.invert ? { invert: true } : {}) } : fresh;
      return { type: 'setMask', clipId: x.id, mask: next };
    }, shape ? EFFECTS.addedMask(EFFECTS.shapes[shape]) : EFFECTS.removedMask);
  const change = (prop: KeyProp, v: number): MakeBody => (x) => valueChange(x, c.frame, { [prop]: v }, EFFECTS.changedMask);
  const ease = easeAfter(c, MASK_PROPS, canKey);
  const value = (p: (typeof MASK_PROPS)[number]) => (canKey ? valueAt(clip, p, c.frame) : (mask?.[FIELD[p]] ?? 0));
  const slider = (label: string, p: (typeof MASK_PROPS)[number], min: number, max: number, step: number, format: (v: number) => string, def?: number) => (
    <SheetSlider
      key={p}
      label={label}
      min={min}
      max={max}
      step={step}
      value={value(p)}
      format={format}
      defaultValue={def}
      testId={`mask-${FIELD[p]}`}
      after={ease(p)}
      onLive={(v) => c.live(v === null ? null : change(p, v))}
      onCommit={(v) => c.apply(change(p, v), EFFECTS.changedMask)}
      keys={canKey ? <KeyControls c={c} props={[p]} what={KEY_WORD[p]} testId={`mask-${FIELD[p]}`} /> : undefined}
    />
  );
  const flag = (patch: Partial<ClipMask>) => c.apply((x) => (x.mask ? { type: 'setMask', clipId: x.id, mask: { ...x.mask, ...patch } } : null), EFFECTS.changedMask);
  return (
    <>
      <div className="mask-shapes" role="radiogroup" aria-label={EFFECTS.shape} data-testid="mask-shapes">
        {[null, ...MASK_SHAPES].map((s) => (
          <button
            key={s ?? 'none'}
            type="button"
            role="radio"
            aria-checked={(mask?.shape ?? null) === s}
            className={`btn sm mask-shape${(mask?.shape ?? null) === s ? ' on' : ''}`}
            data-testid={`mask-shape-${s ?? 'none'}`}
            onClick={() => pick(s)}
          >
            {s ? <ShapeIcon shape={s} /> : null}
            <span>{s ? EFFECTS.shapes[s] : EFFECTS.none}</span>
          </button>
        ))}
      </div>
      {mask && (
        <>
          <p className="sheet-line">{EFFECTS.maskHint}</p>
          {mask.shape !== 'line' && slider(EFFECTS.width, 'maskWidth', 0.02, 4, 0.01, pct)}
          {mask.shape !== 'line' && slider(EFFECTS.height, 'maskHeight', 0.02, 4, 0.01, pct)}
          {slider(EFFECTS.rotation, 'maskRotation', -180, 180, 1, (v) => `${Math.round(v)}°`, 0)}
          {slider(EFFECTS.feather, 'maskFeather', 0, 0.5, 0.005, pct, 0)}
          {slider(EFFECTS.x, 'maskX', -2, 2, 0.005, pct, 0)}
          {slider(EFFECTS.y, 'maskY', -2, 2, 0.005, pct, 0)}
          {mask.shape === 'rectangle' && (
            <SheetSlider label={EFFECTS.round} min={0} max={1} step={0.01} value={mask.round ?? 0} format={pct} defaultValue={0} testId="mask-round" onCommit={(v) => flag({ round: v })} />
          )}
          <Row label={EFFECTS.invert}>
            <label className="check">
              <input type="checkbox" checked={Boolean(mask.invert)} data-testid="mask-invert" onChange={(e) => flag({ invert: e.target.checked || undefined })} /> {EFFECTS.invert}
            </label>
          </Row>
        </>
      )}
    </>
  );
}

const FIELD: Record<(typeof MASK_PROPS)[number], 'x' | 'y' | 'width' | 'height' | 'rotation' | 'feather'> = {
  maskX: 'x',
  maskY: 'y',
  maskWidth: 'width',
  maskHeight: 'height',
  maskRotation: 'rotation',
  maskFeather: 'feather',
};

function ShapeIcon({ shape }: { shape: MaskShape }) {
  const d: Record<MaskShape, string> = {
    rectangle: 'M3 4h10v8H3z',
    ellipse: 'M8 3a5 5 0 1 0 0.01 0z',
    line: 'M2 9h12',
    mirror: 'M2 6h12M2 10h12',
    heart: 'M8 13 3 8a2.6 2.6 0 0 1 5-3 2.6 2.6 0 0 1 5 3z',
    star: 'M8 2l1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3 4.3 13.3l.8-4.1L2 6.3l4.2-.5z',
  };
  return (
    <svg className="mask-shape-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
      <path d={d[shape]} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

const SWATCHES = [
  { color: DEFAULT_BORDER.color, name: EFFECTS.swatchGold },
  { color: '#ffffff', name: EFFECTS.swatchWhite },
  { color: '#000000', name: EFFECTS.swatchBlack },
];

export function BorderSheet({ c }: { c: SheetContext }) {
  const fs: ClipFrameStyle = c.clip.frameStyle ?? {};
  const set = (patch: (cur: ClipFrameStyle) => ClipFrameStyle) =>
    c.apply((x) => {
      const next = patch(x.frameStyle ?? {});
      const empty = !next.border && !next.radius && !next.shadow;
      if (empty && !x.frameStyle) return null;
      return { type: 'setFrameStyle', clipId: x.id, style: empty ? null : next };
    }, EFFECTS.changedBorder);
  const live = (patch: ((cur: ClipFrameStyle) => ClipFrameStyle) | null) => c.live(patch ? (x) => ({ type: 'setFrameStyle', clipId: x.id, style: patch(x.frameStyle ?? {}) }) : null);
  const borderWidth = (v: number) => (cur: ClipFrameStyle): ClipFrameStyle => {
    const { border: _b, ...rest } = cur;
    return v > 0 ? { ...rest, border: { width: v, color: cur.border?.color ?? DEFAULT_BORDER.color } } : rest;
  };
  const shadow = fs.shadow;
  const shadowPatch = (p: Partial<typeof DEFAULT_SHADOW>) => (cur: ClipFrameStyle): ClipFrameStyle => ({ ...cur, shadow: { ...(cur.shadow ?? DEFAULT_SHADOW), ...p } });
  return (
    <>
      <SheetSlider label={EFFECTS.borderWidth} min={0} max={60} step={1} value={fs.border?.width ?? 0} format={(v) => `${Math.round(v)} px`} defaultValue={0} testId="border-width" onLive={(v) => live(v === null ? null : borderWidth(v))} onCommit={(v) => set(borderWidth(v))} />
      <Row label={EFFECTS.color}>
        <div className="effect-swatches">
          {SWATCHES.map((s) => (
            <button key={s.color} type="button" className="effect-swatch" style={{ background: s.color }} title={s.name} aria-label={s.name} data-testid={`border-swatch-${s.name.toLowerCase()}`} onClick={() => set((cur) => ({ ...cur, border: { width: cur.border?.width || DEFAULT_BORDER.width, color: s.color } }))} />
          ))}
          <input type="color" className="color-input" aria-label={EFFECTS.colorName} data-testid="border-color" value={fs.border?.color ?? DEFAULT_BORDER.color} onChange={(e) => set((cur) => ({ ...cur, border: { width: cur.border?.width || DEFAULT_BORDER.width, color: e.target.value } }))} />
        </div>
      </Row>
      {c.clip.mask ? (
        <p className="sheet-line">{EFFECTS.cornersMasked}</p>
      ) : (
        <SheetSlider
          label={EFFECTS.corners}
          min={0}
          max={400}
          step={1}
          value={fs.radius ?? 0}
          format={(v) => `${Math.round(v)} px`}
          defaultValue={0}
          testId="border-radius"
          onLive={(v) => live(v === null ? null : (cur) => ({ ...cur, radius: v || undefined }))}
          onCommit={(v) => set((cur) => ({ ...cur, radius: v || undefined }))}
        />
      )}
      <Row label={EFFECTS.shadow}>
        <label className="check">
          <input
            type="checkbox"
            checked={Boolean(shadow)}
            data-testid="shadow-on"
            onChange={(e) =>
              set((cur) => {
                const { shadow: _s, ...rest } = cur;
                return e.target.checked ? { ...rest, shadow: { ...DEFAULT_SHADOW } } : rest;
              })
            }
          />{' '}
          {EFFECTS.shadowOn}
        </label>
      </Row>
      {shadow && (
        <>
          <SheetSlider label={EFFECTS.blur} min={0} max={120} step={1} value={shadow.blur} format={(v) => `${Math.round(v)} px`} defaultValue={DEFAULT_SHADOW.blur} testId="shadow-blur" onLive={(v) => live(v === null ? null : shadowPatch({ blur: v }))} onCommit={(v) => set(shadowPatch({ blur: v }))} />
          <SheetSlider label={EFFECTS.opacity} min={0.05} max={1} step={0.01} value={shadow.opacity} format={pct} defaultValue={DEFAULT_SHADOW.opacity} testId="shadow-opacity" onLive={(v) => live(v === null ? null : shadowPatch({ opacity: v }))} onCommit={(v) => set(shadowPatch({ opacity: v }))} />
          <SheetSlider label={EFFECTS.distanceX} min={-100} max={100} step={1} value={shadow.x} format={(v) => `${Math.round(v)} px`} defaultValue={DEFAULT_SHADOW.x} testId="shadow-x" onLive={(v) => live(v === null ? null : shadowPatch({ x: v }))} onCommit={(v) => set(shadowPatch({ x: v }))} />
          <SheetSlider label={EFFECTS.distanceY} min={-100} max={100} step={1} value={shadow.y} format={(v) => `${Math.round(v)} px`} defaultValue={DEFAULT_SHADOW.y} testId="shadow-y" onLive={(v) => live(v === null ? null : shadowPatch({ y: v }))} onCommit={(v) => set(shadowPatch({ y: v }))} />
          <Row label={EFFECTS.shadowColor}>
            <input type="color" className="color-input" aria-label={EFFECTS.shadowColor} data-testid="shadow-color" value={shadow.color} onChange={(e) => set(shadowPatch({ color: e.target.value }))} />
          </Row>
        </>
      )}
    </>
  );
}

export function ChromaKeySheet({ c, picking, onPick }: { c: SheetContext; picking: boolean; onPick(on: boolean): void }) {
  const key = c.clip.chromaKey;
  const set = (patch: Partial<ChromaKey> | null) =>
    c.apply((x) => {
      if (!patch) return x.chromaKey ? { type: 'setChromaKey', clipId: x.id, key: null } : null;
      return { type: 'setChromaKey', clipId: x.id, key: { ...(x.chromaKey ?? { color: '#00ff00', ...DEFAULT_KEY }), ...patch } };
    }, EFFECTS.changedKey);
  const live = (patch: Partial<ChromaKey> | null) => c.live(patch ? (x) => ({ type: 'setChromaKey', clipId: x.id, key: { ...(x.chromaKey ?? { color: '#00ff00', ...DEFAULT_KEY }), ...patch } }) : null);
  const slider = (label: string, field: 'strength' | 'softness' | 'spill', max: number) => (
    <SheetSlider label={label} min={0} max={max} step={0.005} value={key?.[field] ?? DEFAULT_KEY[field]} format={pct} defaultValue={DEFAULT_KEY[field]} testId={`key-${field}`} onLive={(v) => live(v === null ? null : { [field]: v })} onCommit={(v) => set({ [field]: v })} />
  );
  return (
    <>
      <Row label={EFFECTS.key}>
        <label className="check">
          <input type="checkbox" checked={Boolean(key)} data-testid="key-on" onChange={(e) => set(e.target.checked ? {} : null)} /> {EFFECTS.keyOn}
        </label>
      </Row>
      <Row label={EFFECTS.keyColor}>
        <div className="effect-swatches">
          <input type="color" className="color-input" aria-label={EFFECTS.keyColor} data-testid="key-color" value={key?.color ?? '#00ff00'} onChange={(e) => set({ color: e.target.value })} />
          <Button size="sm" icon={Pipette} variant="secondary" active={picking} disabled={c.clips.length !== 1} testId="key-pick" label={c.clips.length !== 1 ? EFFECTS.pickOne : EFFECTS.pickHint} onClick={() => onPick(!picking)}>
            {EFFECTS.pick}
          </Button>
        </div>
      </Row>
      {picking ? <p className="sheet-line" data-testid="key-picking">{EFFECTS.picking}</p> : !key && <p className="sheet-line">{EFFECTS.keyHint}</p>}
      {key && (
        <>
          {slider(EFFECTS.strength, 'strength', 1)}
          {slider(EFFECTS.softness, 'softness', 0.5)}
          {slider(EFFECTS.spill, 'spill', 1)}
        </>
      )}
    </>
  );
}
