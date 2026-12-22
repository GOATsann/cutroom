import { useRef, useState } from 'react';
import { Check, Diamond, Trash2 } from 'lucide-react';
import { EASES, KEY_WORD, clipEnd, shortTime, type Clip, type CommandBody, type Ease, type KeyProp } from '../../../core';
import { deleteKeys, diamondsOf, easeAt, moveKeys, setEase } from '../keyframeEdits';
import { KEYS } from '../strings';
import { Menu, type MenuItem } from './ui';

/**
 * The keyframes of a clip on the timeline: a small diamond for each moment that holds
 * keyframes, along the bottom of the clip, in one row per kind: the picture's (transform, crop, color,
 * opacity) over the pictures, the audio's (volume) on the clip's audio band, in the audio colour, so
 * dragging one never moves the other. Click one to go there; drag to move it (it snaps to the playhead,
 * cuts and the other keyframes when snapping is on); Shift+click or drag a box along the row to pick
 * several (the picked ones take the keyboard focus, so Delete removes them, never the clip); right-
 * click for the easing, and to work on one value only ("Only scale"). Tab reaches a row's diamonds;
 * the arrows move between them. Each change is one undo step (a whole drag is one).
 */
export function KeyLane({
  clip,
  props,
  row,
  zoom,
  fps,
  bottom,
  selected,
  only,
  onSelect,
  onSeek,
  dispatch,
  snapping,
  playhead,
  cuts,
  snapPx,
}: {
  clip: Clip;
  /** The values this row shows. */
  props: readonly KeyProp[];
  row: 'picture' | 'audio';
  zoom: number;
  fps: number;
  /** Pixels from the clip's bottom. */
  bottom: number;
  /** Timeline frames of the picked diamonds in this row. */
  selected: ReadonlySet<number>;
  /** The picked diamonds work on these values only (from the menu's "Only ..."). */
  only?: readonly KeyProp[];
  onSelect(frames: readonly number[], only?: readonly KeyProp[]): void;
  onSeek(frame: number): void;
  dispatch(body: CommandBody): boolean;
  snapping: boolean;
  playhead: number;
  /** Clip edges on the timeline (snap targets). */
  cuts: readonly number[];
  snapPx: number;
}) {
  const diamonds = diamondsOf(clip, props);
  const [drag, setDrag] = useState<{ frames: number[]; delta: number } | null>(null);
  const [box, setBox] = useState<{ a: number; b: number } | null>(null);
  const [menu, setMenu] = useState<{ anchor: DOMRect; frames: number[] } | null>(null);
  const lane = useRef<HTMLDivElement>(null);
  if (!diamonds.length) return null;
  const end = clipEnd(clip);
  const working = only ?? props;
  const label = (ps: readonly KeyProp[]) => [...new Set(ps.map((p) => KEY_WORD[p]))].join(', ');
  /** Focus the first picked diamond once the row has drawn them (so keys go to the keyframes). */
  const focusPicked = (frames: readonly number[]) =>
    requestAnimationFrame(() => {
      const first = Math.min(...frames);
      lane.current?.querySelector<HTMLButtonElement>(`[data-testid=key-diamond][data-frame="${first}"]`)?.focus({ preventScroll: true });
    });

  const startDiamond = (e: React.PointerEvent<HTMLButtonElement>, frame: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    let frames: number[];
    if (additive) frames = selected.has(frame) ? [...selected].filter((f) => f !== frame) : [...selected, frame];
    else frames = selected.has(frame) ? [...selected] : [frame];
    // A new pick works on every value again; keeping the same pick keeps its "Only ...".
    const keepOnly = selected.has(frame) && !additive ? only : undefined;
    onSelect(frames, keepOnly);
    if (additive || !frames.includes(frame)) return;
    const x0 = e.clientX;
    const others = diamonds.map((d) => d.frame).filter((f) => !frames.includes(f));
    const targets = [playhead, ...cuts, ...others];
    const lo = Math.min(...frames);
    const hi = Math.max(...frames);
    let delta = 0;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      let at = frame + Math.round((ev.clientX - x0) / zoom);
      if (snapping) {
        let best = snapPx / zoom;
        for (const t of targets) {
          if (Math.abs(t - at) < best) {
            best = Math.abs(t - at);
            at = t;
          }
        }
      }
      // The keyframes stay on the clip.
      delta = Math.max(clip.start - lo, Math.min(end - 1 - hi, at - frame));
      setDrag({ frames, delta });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDrag(null);
      if (!moved) {
        onSeek(frame);
        return;
      }
      const body = delta ? moveKeys(clip, frames, delta, keepOnly ?? props) : null;
      if (body && dispatch(body)) onSelect(frames.map((f) => f + delta), keepOnly);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** A drag along the row (not on a diamond) picks the diamonds inside it, and gives them the keyboard. */
  const startBox = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.target !== e.currentTarget) return;
    e.stopPropagation();
    e.preventDefault();
    const left = lane.current!.getBoundingClientRect().left;
    const at = (x: number) => clip.start + (x - left) / zoom;
    const a = at(e.clientX);
    const additive = e.shiftKey || e.metaKey;
    const base = additive ? [...selected] : [];
    setBox({ a, b: a });
    const move = (ev: PointerEvent) => setBox({ a, b: at(ev.clientX) });
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setBox(null);
      const b = at(ev.clientX);
      const [x, y] = a < b ? [a, b] : [b, a];
      const inside = diamonds.filter((d) => d.frame >= x - 0.5 && d.frame <= y + 0.5).map((d) => d.frame);
      const frames = [...new Set([...base, ...inside])];
      onSelect(frames);
      if (frames.length) focusPicked(frames);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const remove = (frames: readonly number[]) => {
    const body = deleteKeys(clip, frames, KEYS.removedKeys, playhead, working);
    if (body && dispatch(body)) onSelect([]);
  };

  const onKey = (e: React.KeyboardEvent<HTMLButtonElement>, frame: number) => {
    const picked = selected.has(frame) ? [...selected] : [frame];
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      remove(picked);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      onSeek(frame);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      const i = diamonds.findIndex((d) => d.frame === frame) + (e.key === 'ArrowLeft' ? -1 : 1);
      if (i < 0 || i >= diamonds.length) return;
      const next = diamonds[i].frame;
      onSelect(e.shiftKey ? [...new Set([...picked, next])] : [next]);
      lane.current?.querySelector<HTMLButtonElement>(`[data-testid=key-diamond][data-frame="${next}"]`)?.focus();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      onSelect([]);
    }
  };

  const menuItems = (frames: number[]): MenuItem[] => {
    const here = diamonds.filter((d) => frames.includes(d.frame)).flatMap((d) => d.props);
    const current = easeAt(clip, working.filter((p) => here.includes(p)), frames[0]);
    const ease = (e: Ease): MenuItem => ({
      label: KEYS.ease[e],
      icon: frames.length === 1 && current === e ? Check : undefined,
      testId: `key-menu-ease-${e}`,
      section: e === EASES[0] ? KEYS.easing : undefined,
      title: KEYS.easeHint,
      onSelect: () => {
        const body = setEase(clip, frames, e, working);
        if (body) dispatch(body);
      },
    });
    // One value only: picks the same moment(s) for just that value (then drag, Delete or easing act on it alone).
    const words = [...new Set(here.map((p) => KEY_WORD[p]))];
    const onlyItems: MenuItem[] =
      words.length > 1
        ? words.map((w, i) => ({
            label: KEYS.only(w),
            icon: only && only.every((p) => KEY_WORD[p] === w) ? Check : undefined,
            section: i === 0 ? '' : undefined,
            title: KEYS.onlyHint,
            testId: `key-menu-only-${w.replace(/\s+/g, '-')}`,
            onSelect: () => onSelect(frames, props.filter((p) => KEY_WORD[p] === w)),
          }))
        : [];
    return [
      { label: KEYS.goTo, icon: Diamond, testId: 'key-menu-go', onSelect: () => onSeek(frames[0]) },
      ...EASES.map(ease),
      ...onlyItems,
      { label: frames.length > 1 ? KEYS.removeKeys(frames.length) : KEYS.removeKey, icon: Trash2, shortcut: 'Delete', danger: true, section: '', testId: 'key-menu-delete', onSelect: () => remove(frames) },
    ];
  };

  // One tab stop per row: the first picked diamond, or the first one.
  const stop = selected.size ? Math.min(...[...selected].filter((f) => diamonds.some((d) => d.frame === f)), Infinity) : diamonds[0].frame;
  const tabStop = Number.isFinite(stop) ? stop : diamonds[0].frame;
  return (
    <div ref={lane} className={`key-lane ${row}`} style={{ bottom }} data-testid="key-lane" data-row={row} onPointerDown={startBox}>
      {diamonds.map((d) => {
        const shift = drag?.frames.includes(d.frame) ? drag.delta : 0;
        const f = d.frame + shift;
        if (f < clip.start || f >= end) return null;
        const shownProps = only && selected.has(d.frame) ? d.props.filter((p) => only.includes(p)) : d.props;
        const tip = row === 'audio' ? KEYS.audioDiamond(shortTime(d.frame, fps)) : KEYS.diamond(label(shownProps), shortTime(d.frame, fps));
        return (
          <button
            key={d.frame}
            type="button"
            tabIndex={d.frame === tabStop ? 0 : -1}
            className={`key-dot${selected.has(d.frame) ? ' sel' : ''}${shift ? ' moving' : ''}${playhead === d.frame ? ' here' : ''}`}
            style={{ left: (f - clip.start + 0.5) * zoom }}
            data-testid="key-diamond"
            data-frame={d.frame}
            data-props={d.props.join(' ')}
            title={tip}
            aria-label={tip}
            aria-pressed={selected.has(d.frame)}
            onPointerDown={(e) => startDiamond(e, d.frame)}
            onKeyDown={(e) => onKey(e, d.frame)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const frames = selected.has(d.frame) ? [...selected] : [d.frame];
              onSelect(frames, selected.has(d.frame) ? only : undefined);
              setMenu({ anchor: (e.currentTarget as HTMLElement).getBoundingClientRect(), frames });
            }}
          />
        );
      })}
      {box && <div className="key-box" style={{ left: (Math.min(box.a, box.b) - clip.start) * zoom, width: Math.abs(box.b - box.a) * zoom }} aria-hidden />}
      {menu && <Menu label={KEYS.diamondMenu} anchor={menu.anchor} items={menuItems(menu.frames)} onClose={() => setMenu(null)} />}
    </div>
  );
}
