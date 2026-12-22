import { useState } from 'react';
import { Clapperboard, Play, RotateCcw, Square } from 'lucide-react';
import { ANIMATION_LIMITS, framesToSeconds, type AnimationPropValue, type AnimationRecipe, type MediaItem } from '../../../core';
import { ANIMATION, MACHINES } from '../strings';
import { Button, Dialog } from './ui';

/** What the timeline and the clip bar know about a placeholder's render (from the Tasks list). */
export interface AnimationStatus {
  state: 'idle' | 'waiting' | 'running' | 'failed';
  progress: number | null;
  error?: string;
}

/** The status line of a placeholder clip. */
export function animationStatusText(s: AnimationStatus): string {
  if (s.state === 'running') return ANIMATION.rendering(Math.floor((s.progress ?? 0) * 100));
  if (s.state === 'waiting') return ANIMATION.waiting;
  if (s.state === 'failed') return ANIMATION.failed;
  return ANIMATION.notRendered;
}

/**
 * The clip bar's Animation group, for a clip that shows an animation: Edit animation,
 * and on a placeholder Render, Retry or Stop render.
 */
export function AnimationTools(p: { media: MediaItem; status: AnimationStatus | null; onEdit(): void; onRender(): void; onCancel(): void; machines?: readonly { id: string; name: string }[]; onRenderOn?(machine: string): void }) {
  const placeholder = Boolean(p.media.animation?.placeholder);
  const s = p.status ?? { state: 'idle', progress: null };
  return (
    <div className="cb-group anim-tools" role="group" aria-label={ANIMATION.group} data-testid="group-animation">
      <span className="cb-group-name">{ANIMATION.group}</span>
      <div className="cb-group-tools">
        <button type="button" className="cb-tool" title={ANIMATION.editTip} data-testid="tool-editAnimation" tabIndex={-1} onClick={p.onEdit}>
          <Clapperboard size={16} strokeWidth={1.75} aria-hidden />
          <span className="cb-label">{ANIMATION.edit}</span>
        </button>
        {placeholder && (s.state === 'running' || s.state === 'waiting') && (
          <button type="button" className="cb-tool" title={ANIMATION.cancelTip} data-testid="tool-cancelRender" tabIndex={-1} onClick={p.onCancel}>
            <Square size={16} strokeWidth={1.75} aria-hidden />
            <span className="cb-label">{ANIMATION.cancel}</span>
          </button>
        )}
        {placeholder && (s.state === 'failed' || s.state === 'idle') && (
          <button type="button" className={`cb-tool${s.state === 'failed' ? ' danger' : ''}`} title={s.state === 'failed' && s.error ? ANIMATION.failedTip(s.error) : s.state === 'failed' ? ANIMATION.retryTip : ANIMATION.renderTip} data-testid="tool-renderAnimation" tabIndex={-1} onClick={p.onRender}>
            {s.state === 'failed' ? <RotateCcw size={16} strokeWidth={1.75} aria-hidden /> : <Play size={16} strokeWidth={1.75} aria-hidden />}
            <span className="cb-label">{s.state === 'failed' ? ANIMATION.retry : ANIMATION.render}</span>
          </button>
        )}
        {/* Render on <machine> (only when render machines are set up): pins this render there. */}
        {placeholder && p.machines && p.machines.length > 1 && p.onRenderOn && (
          <select className="cb-select" title={MACHINES.renderOnTip} aria-label={MACHINES.renderOn} data-testid="tool-renderOn" tabIndex={-1} value="" onChange={(e) => e.target.value && p.onRenderOn?.(e.target.value)}>
            <option value="">{MACHINES.renderOn}…</option>
            {p.machines.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

/** What an edit changes (only what differs from the recipe), or null when nothing does. */
export function animationChange(recipe: AnimationRecipe, title: string, seconds: number, props: Record<string, AnimationPropValue>): { title?: string; frames?: number; props?: Record<string, AnimationPropValue> } | null {
  const out: { title?: string; frames?: number; props?: Record<string, AnimationPropValue> } = {};
  const t = title.trim();
  if (t && t !== recipe.title) out.title = t.slice(0, ANIMATION_LIMITS.titleLength);
  const frames = Math.max(1, Math.round(seconds * recipe.fps));
  if (Number.isFinite(seconds) && frames !== recipe.frames) out.frames = frames;
  const changed = Object.keys(props).filter((k) => JSON.stringify(props[k]) !== JSON.stringify(recipe.props[k]));
  if (changed.length) out.props = { ...recipe.props, ...Object.fromEntries(changed.map((k) => [k, props[k]])) };
  return Object.keys(out).length ? out : null;
}

/**
 * Edit animation: its name, its length and the text on screen (the recipe's text props;
 * numbers and switches stay as they are). Apply renders it again in place, as one undo step.
 */
export function EditAnimationSheet(p: { media: MediaItem; onApply(change: NonNullable<ReturnType<typeof animationChange>>): void; onClose(): void }) {
  const recipe = p.media.animation!.recipe;
  const [title, setTitle] = useState(recipe.title);
  const [seconds, setSeconds] = useState(String(Math.round(framesToSeconds(recipe.frames, recipe.fps) * 100) / 100));
  const [props, setProps] = useState<Record<string, AnimationPropValue>>(() => structuredClone(recipe.props));
  const [error, setError] = useState<string | null>(null);
  const texts = Object.entries(props).filter(([, v]) => typeof v === 'string' || Array.isArray(v));
  const apply = () => {
    const sec = Number(seconds.replace(',', '.'));
    if (!seconds.trim() || !Number.isFinite(sec) || sec <= 0) return setError(ANIMATION.noLength);
    if (sec > ANIMATION_LIMITS.maxSeconds) return setError(ANIMATION.tooLong(ANIMATION_LIMITS.maxSeconds));
    const change = animationChange(recipe, title, sec, props);
    if (!change) return setError(ANIMATION.unchanged);
    p.onApply(change);
  };
  return (
    <Dialog
      title={ANIMATION.sheetTitle}
      icon={Clapperboard}
      onClose={p.onClose}
      testId="edit-animation"
      width={440}
      actions={
        <>
          <Button onClick={p.onClose} testId="edit-animation-cancel">
            {ANIMATION.cancelEdit}
          </Button>
          <Button variant="primary" onClick={apply} testId="edit-animation-apply">
            {ANIMATION.apply}
          </Button>
        </>
      }
    >
      <div className="anim-form">
        <span className="fg3 anim-by">{ANIMATION.by(recipe.by.name)}</span>
        <label className="field">
          <span>{ANIMATION.name}</span>
          <input className="input" value={title} maxLength={ANIMATION_LIMITS.titleLength} data-testid="edit-animation-title" onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span>{ANIMATION.length}</span>
          <input className="input mono" inputMode="decimal" value={seconds} data-testid="edit-animation-length" onChange={(e) => setSeconds(e.target.value)} />
        </label>
        <div className="group-label">{ANIMATION.texts}</div>
        {texts.length === 0 && <div className="fg3">{ANIMATION.noTexts}</div>}
        {texts.map(([key, value]) =>
          Array.isArray(value) ? (
            value.map((line, i) => (
              <label className="field" key={`${key}-${i}`}>
                <span>{ANIMATION.textLabel(key, i + 1)}</span>
                <input
                  className="input"
                  value={line}
                  data-testid={`edit-animation-prop-${key}-${i}`}
                  onChange={(e) => setProps((cur) => ({ ...cur, [key]: (cur[key] as string[]).map((x, j) => (j === i ? e.target.value : x)) }))}
                />
              </label>
            ))
          ) : (
            <label className="field" key={key}>
              <span>{ANIMATION.textLabel(key)}</span>
              <input className="input" value={value as string} data-testid={`edit-animation-prop-${key}`} onChange={(e) => setProps((cur) => ({ ...cur, [key]: e.target.value }))} />
            </label>
          ),
        )}
        {error && (
          <div className="anim-error" role="alert" data-testid="edit-animation-error">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}
