/**
 * The Animation sheet of a text, counter or shape clip (CapCut's Animation panel for text):
 * In, Out and Loop presets with their length and easing; for a counter its numbers, for a shape its
 * kind, colour and line. Every change is one ordinary command (core/textAnim.ts) on the selected clip.
 */
import {
  EASES,
  EASE_LABEL,
  SHAPE_KINDS,
  SHAPE_LABEL,
  TEXT_ANIM_LABEL,
  TEXT_ANIM_PRESETS,
  defaultAnimLength,
  defaultShape,
  framesToSeconds,
  type Counter,
  type Ease,
  type ShapeKind,
  type TextAnimPart,
  type TextAnimPreset,
  type TextAnimation,
} from '../../../core';
import { Row, Segmented, SheetSlider, type SheetContext } from './ToolSheets';
import { useState } from 'react';
import { Select } from './ui';
import { ANIM, TEMPLATES } from '../strings';
import { animFromSeconds, animToSeconds, type AnimPreset, type SavedAnimation } from '../../../shared/settings';
import { PresetActions } from './Presets';

type Part = 'in' | 'out' | 'loop';
const PART_LABEL: Record<Part, string> = ANIM.parts;
const DEFAULT_EASE: Record<Part, Ease> = { in: 'out', out: 'in', loop: 'linear' };

export function TextAnimSheet({
  c,
  saved = [],
  onSavePreset,
  onRenamePreset,
  onDeletePreset,
}: {
  c: SheetContext;
  saved?: readonly AnimPreset[];
  /** Saved animations keep their lengths in seconds, so they play the same at any frame rate. */
  onSavePreset?(name: string, animation: SavedAnimation): void;
  onRenamePreset?(name: string, next: string): void;
  onDeletePreset?(name: string): void;
}) {
  const [naming, setNaming] = useState<string | null>(null);
  const clip = c.clip;
  const anim: TextAnimation = clip.textAnim ?? {};
  const setAnim = (next: TextAnimation, label: string) => {
    const any = next.in || next.out || next.loop;
    c.apply((x) => ({ type: 'setTextAnimation', clipId: x.id, animation: any ? next : null }), label);
  };
  const setPart = (part: Part, p: TextAnimPart | null) => {
    const next: TextAnimation = { ...anim };
    if (p) next[part] = p;
    else delete next[part];
    setAnim(next, p ? ANIM.history(TEXT_ANIM_LABEL[p.preset], part) : ANIM.removed(PART_LABEL[part]));
  };
  const presetOptions = [{ value: 'none' as const, label: ANIM.none }, ...TEXT_ANIM_PRESETS.map((p) => ({ value: p, label: TEXT_ANIM_LABEL[p] }))];
  const easeOptions = EASES.map((e) => ({ value: e, label: EASE_LABEL[e] }));
  const partRows = (part: Part) => {
    const p = anim[part];
    return (
      <div className="anim-part" key={part} data-testid={`anim-${part}`}>
        <Row label={PART_LABEL[part]}>
          <Select<TextAnimPreset | 'none'>
            value={p?.preset ?? 'none'}
            options={presetOptions}
            label={ANIM.partName(PART_LABEL[part])}
            testId={`anim-${part}-preset`}
            onChange={(v) => setPart(part, v === 'none' ? null : { preset: v, length: p?.length ?? defaultAnimLength(c.fps, part), ...(p?.ease ? { ease: p.ease } : {}) })}
          />
        </Row>
        {p && (
          <>
            <SheetSlider
              label={part === 'loop' ? ANIM.period : ANIM.length}
              min={1}
              max={Math.max(2, Math.round(c.fps * (part === 'loop' ? 4 : 3)))}
              step={1}
              value={p.length}
              format={(f) => `${framesToSeconds(f, c.fps).toFixed(2)} s`}
              testId={`anim-${part}-length`}
              onCommit={(v) => setPart(part, { ...p, length: Math.max(1, Math.round(v)) })}
            />
            <Row label={ANIM.easing}>
              <Select<Ease> value={p.ease ?? DEFAULT_EASE[part]} options={easeOptions} label={ANIM.easeName(PART_LABEL[part])} testId={`anim-${part}-ease`} onChange={(v) => setPart(part, { ...p, ease: v })} />
            </Row>
          </>
        )}
      </div>
    );
  };
  return (
    <>
      {clip.shape && <ShapeRows c={c} />}
      {!clip.shape && <CounterRows c={c} />}
      {partRows('in')}
      {partRows('out')}
      {partRows('loop')}
      {/* Text animations saved on their own (Settings), for any clip in any project. */}
      {saved.length > 0 && (() => {
        const mine = JSON.stringify(animFromSeconds(animToSeconds(anim, c.fps), c.fps));
        const picked = saved.find((p) => JSON.stringify(animFromSeconds(p.animation, c.fps)) === mine)?.name ?? '';
        return (
        <Row label={TEMPLATES.savedAnims}>
          <Select<string>
            value={picked}
            options={[{ value: '', label: ANIM.none }, ...saved.map((p) => ({ value: p.name, label: p.name }))]}
            label={TEMPLATES.savedAnims}
            testId="anim-saved"
            onChange={(name) => {
              const p = saved.find((x) => x.name === name);
              if (p) setAnim(animFromSeconds(p.animation, c.fps), ANIM.applied(p.name));
            }}
          />
          {picked && onRenamePreset && onDeletePreset && <PresetActions name={picked} testId="anim-preset" onRename={(next) => onRenamePreset(picked, next)} onDelete={() => onDeletePreset(picked)} />}
        </Row>
        );
      })()}
      {onSavePreset && (anim.in || anim.out || anim.loop) && (
        <Row label="">
          {naming === null ? (
            <button type="button" className="btn" data-testid="anim-save-preset" onClick={() => setNaming('')}>
              {TEMPLATES.saveTextAnim}
            </button>
          ) : (
            <input
              className="input grow"
              aria-label={TEMPLATES.presetName}
              placeholder={TEMPLATES.presetName}
              value={naming}
              maxLength={40}
              autoFocus
              data-testid="anim-preset-name"
              onChange={(e) => setNaming(e.target.value)}
              onBlur={() => setNaming(null)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setNaming(null);
                }
                if (e.key === 'Enter' && naming.trim()) {
                  onSavePreset(naming.trim(), animToSeconds(anim, c.fps));
                  setNaming(null);
                }
              }}
            />
          )}
        </Row>
      )}
    </>
  );
}

/** A counter: from, to, decimals and separators; or a button that makes this text count. */
function CounterRows({ c }: { c: SheetContext }) {
  const k = c.clip.counter;
  const set = (next: Counter | null, label: string) => c.apply((x) => ({ type: 'setCounter', clipId: x.id, counter: next }), label);
  if (!k) {
    if (c.clip.words?.length) return null;
    return (
      <Row label={ANIM.counter}>
        <button type="button" className="btn" data-testid="counter-make" onClick={() => set({ from: 0, to: 100 }, ANIM.madeCount)}>
          {ANIM.countANumber}
        </button>
      </Row>
    );
  }
  const num = (label: string, key: 'from' | 'to') => (
    <Row label={label}>
      <input
        type="number"
        className="num-input"
        aria-label={ANIM.countName(key)}
        data-testid={`counter-${key}`}
        defaultValue={k[key]}
        key={`${c.clip.id}-${key}-${k[key]}`}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v) && v !== k[key]) set({ ...k, [key]: v }, ANIM.changedCounter);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
    </Row>
  );
  return (
    <div className="anim-counter" data-testid="counter-rows">
      {num(ANIM.from, 'from')}
      {num(ANIM.to, 'to')}
      <Segmented<number> value={k.decimals ?? 0} options={[0, 1, 2, 3].map((d) => ({ value: d, label: d === 0 ? '1' : `1.${'0'.repeat(d)}` }))} label={ANIM.decimals} testId="counter-decimals" onChange={(d) => set({ ...k, decimals: d }, ANIM.changedCounter)} />
      <Segmented<'on' | 'off'> value={k.separator === false ? 'off' : 'on'} options={[{ value: 'on', label: '10,000' }, { value: 'off', label: '10000' }]} label={ANIM.thousands} testId="counter-separator" onChange={(v) => set({ ...k, separator: v === 'on' }, ANIM.changedCounter)} />
      <p className="sheet-note">{ANIM.labelHint}</p>
      <button type="button" className="btn" data-testid="counter-off" onClick={() => set(null, ANIM.madePlain)}>
        {ANIM.stopCounting}
      </button>
    </div>
  );
}

/** A shape: its kind, colour, line and fill. */
function ShapeRows({ c }: { c: SheetContext }) {
  const s = c.clip.shape!;
  const set = (next: typeof s, label: string = ANIM.changedShape) => c.apply((x) => ({ type: 'setShape', clipId: x.id, shape: next }), label);
  return (
    <div className="anim-shape" data-testid="shape-rows">
      <Row label={ANIM.shape}>
        <Select<ShapeKind> value={s.kind} options={SHAPE_KINDS.map((k) => ({ value: k, label: SHAPE_LABEL[k] }))} label={ANIM.shape} testId="shape-kind" onChange={(k) => set({ ...defaultShape(k, c.doc.settings.height), color: s.color })} />
      </Row>
      <Row label={ANIM.color}>
        <input type="color" className="color-input" aria-label={ANIM.shapeColor} data-testid="shape-color" value={s.color} onChange={(e) => set({ ...s, color: e.target.value })} />
      </Row>
      <SheetSlider label={ANIM.line} min={1} max={80} step={1} value={s.stroke} format={(v) => `${Math.round(v)} px`} testId="shape-stroke" onCommit={(v) => set({ ...s, stroke: Math.max(1, Math.round(v)) })} />
      <SheetSlider label={ANIM.width} min={10} max={c.doc.settings.width} step={1} value={s.width} format={(v) => `${Math.round(v)} px`} testId="shape-width" onCommit={(v) => set({ ...s, width: Math.max(1, Math.round(v)) })} />
      <SheetSlider label={ANIM.height} min={4} max={c.doc.settings.height} step={1} value={s.height} format={(v) => `${Math.round(v)} px`} testId="shape-height" onCommit={(v) => set({ ...s, height: Math.max(1, Math.round(v)) })} />
      {(s.kind === 'rectangle' || s.kind === 'circle') && (
        <Segmented<'line' | 'fill'> value={s.fill ? 'fill' : 'line'} options={[{ value: 'line', label: ANIM.outline }, { value: 'fill', label: ANIM.filled }]} label={ANIM.fill} testId="shape-fill" onChange={(v) => set({ ...s, fill: v === 'fill' })} />
      )}
    </div>
  );
}
