import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  AUDIO_MAX_SPEED,
  CURVE_KINDS,
  CURVE_NAME,
  EASES,
  EASE_LABEL,
  MAX_CURVE_POINTS,
  MAX_SPEED,
  MIN_SPEED,
  SPEED_PRESETS,
  clipLength,
  clipSpeed,
  curvePeak,
  curveSpeed,
  framesToSeconds,
  presetCurve,
  curvePartPoints,
  type Clip,
  type CommandBody,
  type CurveKind,
  type CurvePoint,
  type Ease,
  type SpeedCurve,
} from '../../../core';
import { Segmented, type SheetContext } from './ToolSheets';
import { SHEET } from '../strings';
import '../styles/speed.css';

/**
 * Speed, as in CapCut: Normal (one speed, 0.1x to 100x: a slider on a log scale, a typed
 * value and presets) and Curve (a speed ramp: the presets Montage, Hero, Bullet, Jump cut, Flash in
 * and Flash out, or Custom: drag the points, add or delete them, ease each one as keyframes ease).
 * Later clips on the track always follow the clip (no gap is left), as before.
 */

const SLIDER_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];

/** A speed as shown: 0.25×, 2×, 12.5×, 100×. */
export const fmtSpeed = (s: number) => `${Number(s.toFixed(s < 10 ? 2 : 1))}×`;

/** The slider works on a log scale: 0.1x at -1, 1x at 0, 100x at 2. A speed rounds to what a person reads. */
const roundSpeed = (s: number) => Math.min(MAX_SPEED, Math.max(MIN_SPEED, s < 10 ? Math.round(s * 100) / 100 : Math.round(s * 10) / 10));

/** A typed speed ("20", "20x", "0,5×"), or null. */
export function parseSpeed(text: string): number | null {
  const t = text.trim().replace(/[x×]$/i, '').replace(',', '.').trim();
  if (!/^\d*\.?\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= MIN_SPEED && n <= MAX_SPEED ? n : null;
}

/** The curve graph's speed axis: log scale from 0.1x (bottom) to 100x (top). */
const GRAPH_H = 120;
const yOf = (speed: number) => GRAPH_H * (1 - (Math.log10(speed) + 1) / 3);
const speedOf = (y: number) => 10 ** ((1 - y / GRAPH_H) * 3 - 1);

export function SpeedSheet({ c }: { c: SheetContext }) {
  const [mode, setMode] = useState<'normal' | 'curve'>(c.clip.curve ? 'curve' : 'normal');
  useEffect(() => setMode(c.clip.curve ? 'curve' : 'normal'), [c.clip.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="speed-sheet" data-testid="speed-sheet">
      <Segmented<'normal' | 'curve'>
        value={mode}
        options={[
          { value: 'normal', label: SHEET.speedNormal },
          { value: 'curve', label: SHEET.speedCurve },
        ]}
        onChange={setMode}
        label={SHEET.speed}
        testId="speed-mode"
      />
      {mode === 'normal' ? <NormalSpeed c={c} /> : <CurveSpeed c={c} />}
    </div>
  );
}

function NormalSpeed({ c }: { c: SheetContext }) {
  const ripple = true;
  // The speed the person chose (a short clip's length rounds to a frame: 100x of 90 frames measures 90x).
  const chosen = (clip: Clip) => (clip.curve ? 1 : (clip.speed ?? clipSpeed(clip)));
  const speed = chosen(c.clip);
  const [v, setV] = useState(Math.log10(speed));
  const [typed, setTyped] = useState<string | null>(null);
  useEffect(() => setV(Math.log10(chosen(c.clip))), [c.clip]);
  const shown = roundSpeed(10 ** v);
  const sourceSec = framesToSeconds(c.clip.out - c.clip.in, c.fps);
  const set = (s: number) => c.apply((clip) => ({ type: 'setClipSpeed', clipId: clip.id, speed: s, ripple }), SHEET.speedHistory(c.clips.length, fmtSpeed(s)));
  const commit = () => {
    c.live(null);
    if (Math.abs(shown - speed) > 1e-6 || c.clip.curve) set(shown);
  };
  const typedSpeed = typed === null ? null : parseSpeed(typed);
  const commitTyped = () => {
    if (typed === null) return;
    if (typedSpeed !== null) set(typedSpeed);
    setTyped(null);
  };
  return (
    <>
      <div className="speed-big">
        {typed === null ? (
          // The value; a click (or Enter) turns it into a field to type a speed in.
          <button type="button" className="mono speed-value speed-type" title={SHEET.speedTypedHint} data-testid="speed-value" onClick={() => setTyped(String(shown))}>
            {fmtSpeed(shown)}
          </button>
        ) : (
          <input
            className={`input mono speed-input${typedSpeed === null ? ' bad' : ''}`}
            inputMode="decimal"
            aria-label={SHEET.speedTyped}
            title={SHEET.speedTypedHint}
            data-testid="speed-input"
            autoFocus
            value={typed}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setTyped(e.target.value)}
            onBlur={commitTyped}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                e.stopPropagation();
                setTyped(null);
              }
            }}
          />
        )}
        <span className="mono fg3" data-testid="speed-length">
          {sourceSec.toFixed(1)} s → {(sourceSec / shown).toFixed(1)} s
        </span>
      </div>
      <input
        className="slider wide"
        type="range"
        min={-1}
        max={2}
        step={0.005}
        value={v}
        aria-label={SHEET.speed}
        aria-valuetext={fmtSpeed(shown)}
        data-testid="speed-slider"
        onChange={(e) => {
          const n = Number(e.target.value);
          setV(n);
          c.live((clip) => ({ type: 'setClipSpeed', clipId: clip.id, speed: roundSpeed(10 ** n), ripple }));
        }}
        onPointerUp={commit}
        onKeyUp={(e) => SLIDER_KEYS.includes(e.key) && commit()}
      />
      <div className="speed-ticks mono fg3" aria-hidden>
        <span>0.1×</span>
        <span>1×</span>
        <span>10×</span>
        <span>100×</span>
      </div>
      <div className="seg presets speed-presets" role="group" aria-label={SHEET.speedPresets}>
        {[...SPEED_PRESETS.slice(0, 2), 1, ...SPEED_PRESETS.slice(2)].map((s) => (
          <button key={s} type="button" className={`btn${!c.clip.curve && Math.abs(s - speed) < 0.01 ? ' on' : ''}`} aria-pressed={!c.clip.curve && Math.abs(s - speed) < 0.01} data-testid={`speed-preset-${s}`} onClick={() => set(s)}>
            {s}
          </button>
        ))}
      </div>
      {/* Only when the speed muted it (not a clip without audio, nor audio turned back on by hand). */}
      {shown > AUDIO_MAX_SPEED && c.clip.speedMuted && (
        <p className="sheet-note fg3" data-testid="speed-audio-note">
          {SHEET.speedAudioMuted}
        </p>
      )}
    </>
  );
}

function CurveSpeed({ c }: { c: SheetContext }) {
  const ripple = true;
  const curve = c.clip.curve;
  const [selected, setSelected] = useState<number | null>(null);
  const [draft, setDraft] = useState<SpeedCurve | null>(null);
  useEffect(() => {
    setDraft(null);
    setSelected(null);
  }, [c.clip.id]);
  // The graph shows the part of the curve this clip plays (a split or trimmed clip plays part of it),
  // as 0 to 1 of the clip; an edit makes that part the clip's own curve, so nothing it shows is lost.
  const shown = draft ?? (curve ? { preset: curve.preset, points: curvePartPoints(curve) } : null);
  const label = (name: string) => SHEET.speedCurveHistory(c.clips.length, name);
  const body = (k: SpeedCurve | null) => (clip: { id: string }): CommandBody => ({ type: 'setSpeedCurve', clipId: clip.id, curve: k, ripple });
  const setCurve = (k: SpeedCurve | null) => c.apply(body(k), label(k ? CURVE_NAME[k.preset] : SHEET.speedNone));
  const pick = (kind: CurveKind | 'none') => {
    setSelected(null);
    if (kind === 'none') return curve && setCurve(null);
    if (kind === 'custom') {
      // Custom starts from the curve the clip has (its points become editable), or a flat 1x line.
      const from = curve ? curvePartPoints(curve) : [{ at: 0, speed: 1 }, { at: 0.5, speed: 1 }, { at: 1, speed: 1 }];
      return setCurve({ preset: 'custom', points: from.map((p) => ({ ...p })) });
    }
    setCurve(presetCurve(kind));
  };
  const edit = (points: CurvePoint[], commit: boolean) => {
    const k: SpeedCurve = { preset: 'custom', points };
    if (commit) {
      c.live(null);
      setDraft(null);
      setCurve(k);
    } else {
      setDraft(k);
      c.live(body(k));
    }
  };
  const sourceSec = framesToSeconds(c.clip.out - c.clip.in, c.fps);
  const lengthSec = framesToSeconds(clipLength(c.clip), c.fps);
  const sel = shown && selected !== null && selected < shown.points.length ? selected : null;
  return (
    <>
      <div className="curve-presets" role="radiogroup" aria-label={SHEET.speedCurvePresets}>
        {(['none', ...CURVE_KINDS] as const).map((k) => {
          const on = k === 'none' ? !curve : curve?.preset === k;
          return (
            <button key={k} type="button" role="radio" aria-checked={on} className={`btn sm${on ? ' on' : ''}`} data-testid={`curve-${k}`} onClick={() => pick(k)}>
              {k === 'none' ? SHEET.speedNone : CURVE_NAME[k]}
            </button>
          );
        })}
      </div>
      {shown && (
        <>
          <CurveGraph curve={shown} selected={sel} onSelect={setSelected} onEdit={edit} />
          <div className="curve-tools">
            <span className="mono fg3" data-testid="curve-length">
              {sourceSec.toFixed(1)} s → {lengthSec.toFixed(1)} s
            </span>
            <span className="grow" />
            <button
              type="button"
              className="btn sm"
              data-testid="curve-add"
              disabled={shown.points.length >= MAX_CURVE_POINTS}
              title={SHEET.speedAddPointHint}
              onClick={() => {
                // A new point at the playhead's place in the clip (the middle when it is not on it), at the speed there.
                const len = clipLength(c.clip);
                const k = c.frame - c.clip.start;
                const at = Math.round((k > 0 && k < len ? k / len : 0.5) * 10000) / 10000;
                const pts = shown.points;
                if (pts.some((p) => Math.abs(p.at - at) < 0.01)) return;
                const next = [...pts, { at, speed: Math.round(curveSpeed(shown, at) * 100) / 100 }].sort((a, b) => a.at - b.at);
                setSelected(next.findIndex((p) => p.at === at));
                edit(next, true);
              }}
            >
              {SHEET.speedAddPoint}
            </button>
            <button
              type="button"
              className="btn sm"
              data-testid="curve-delete"
              disabled={sel === null || sel === 0 || sel === shown.points.length - 1}
              onClick={() => {
                if (sel === null) return;
                setSelected(null);
                edit(shown.points.filter((_, i) => i !== sel), true);
              }}
            >
              {SHEET.speedDeletePoint}
            </button>
          </div>
          {sel !== null && sel < shown.points.length - 1 && (
            <Segmented<Ease>
              value={shown.points[sel].ease ?? 'inOut'}
              options={EASES.map((e) => ({ value: e, label: EASE_LABEL[e] }))}
              onChange={(e: Ease) => edit(shown.points.map((p, i) => (i === sel ? { ...p, ...(e === 'inOut' ? { ease: undefined } : { ease: e }) } : p)).map(clean), true)}
              label={SHEET.speedEase}
              testId="curve-ease"
            />
          )}
          {curvePeak(shown) > AUDIO_MAX_SPEED && (
            <p className="sheet-note fg3" data-testid="curve-audio-note">
              {SHEET.speedCurveSilent}
            </p>
          )}
        </>
      )}
    </>
  );
}

const clean = (p: CurvePoint): CurvePoint => (p.ease ? p : { at: p.at, speed: p.speed });

/**
 * The curve: speed (log scale, 0.1x to 100x) over the clip's play time. Points can be dragged: up
 * and down change their speed, left and right move them (the first and last stay at the ends).
 */
function CurveGraph({ curve, selected, onSelect, onEdit }: { curve: SpeedCurve; selected: number | null; onSelect(i: number | null): void; onEdit(points: CurvePoint[], commit: boolean): void }) {
  const svg = useRef<SVGSVGElement | null>(null);
  const drag = useRef<{ i: number; points: CurvePoint[] } | null>(null);
  const W = 300;
  const line: string[] = [];
  for (let i = 0; i <= 96; i += 1) line.push(`${((i / 96) * W).toFixed(1)},${yOf(curveSpeed(curve, i / 96)).toFixed(1)}`);
  const place = (e: ReactPointerEvent, i: number, pts: CurvePoint[]): CurvePoint[] => {
    const r = svg.current!.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(GRAPH_H, Math.max(0, ((e.clientY - r.top) / r.height) * GRAPH_H));
    const speed = roundSpeed(speedOf(y));
    const last = pts.length - 1;
    const at = i === 0 ? 0 : i === last ? 1 : Math.round(Math.min(pts[i + 1].at - 0.01, Math.max(pts[i - 1].at + 0.01, x)) * 10000) / 10000;
    return pts.map((p, j) => (j === i ? { ...p, at, speed } : p));
  };
  return (
    <svg
      ref={svg}
      className="curve-graph"
      viewBox={`0 0 ${W} ${GRAPH_H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={SHEET.speedCurveGraph(CURVE_NAME[curve.preset])}
      data-testid="curve-graph"
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        d.points = place(e, d.i, d.points);
        onEdit(d.points, false);
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (d) onEdit(d.points, true);
      }}
    >
      {[0.1, 1, 10, 100].map((s) => (
        <g key={s}>
          <line className={`curve-grid${s === 1 ? ' one' : ''}`} x1={0} x2={W} y1={yOf(s)} y2={yOf(s)} />
          <text className="curve-axis" x={3} y={Math.min(GRAPH_H - 2, Math.max(9, yOf(s) - 2))}>
            {s}×
          </text>
        </g>
      ))}
      <polyline className="curve-line" points={line.join(' ')} />
      {curve.points.map((p, i) => (
        <circle
          key={i}
          className={`curve-point${selected === i ? ' on' : ''}`}
          cx={p.at * W}
          cy={yOf(p.speed)}
          r={selected === i ? 6 : 5}
          data-testid={`curve-point-${i}`}
          aria-label={`${fmtSpeed(p.speed)}`}
          onPointerDown={(e) => {
            e.preventDefault();
            (e.target as Element).setPointerCapture?.(e.pointerId);
            onSelect(i);
            drag.current = { i, points: curve.points.map((q) => ({ ...q })) };
          }}
        >
          <title>{fmtSpeed(p.speed)}</title>
        </circle>
      ))}
    </svg>
  );
}
