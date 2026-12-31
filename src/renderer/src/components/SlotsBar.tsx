import { Wand2 } from 'lucide-react';
import type { SlotInfo } from '../../../core';
import { SLOTS } from '../strings';
import { Button } from './ui';

/**
 * The bar above the timeline of a project made from a template (core/slots.ts): how many of its slots
 * have your own clip, the next empty one, and "Make the video", which asks Claude to fill them. It
 * goes away once every slot is filled.
 */
export function SlotsBar({ slots, files, working, onShow, onMake }: { slots: readonly SlotInfo[]; /** Your own files in Media. */ files: number; working: boolean; onShow(slot: SlotInfo): void; onMake(): void }) {
  const empty = slots.filter((s) => s.empty);
  if (!empty.length) return null;
  const filled = slots.length - empty.length;
  return (
    <div className="slots-bar" data-testid="slots-bar" role="group" aria-label={SLOTS.bar}>
      <span className="slots-count" data-testid="slots-count">{SLOTS.filled(filled, slots.length)}</span>
      <span className="slots-meter" aria-hidden>
        <i style={{ width: `${(filled / slots.length) * 100}%` }} />
      </span>
      <button type="button" className="slots-next" data-testid="slots-next" title={SLOTS.nextTip} onClick={() => onShow(empty[0])}>
        <span className="ellipsis">{files || filled ? SLOTS.next(empty[0]) : SLOTS.start}</span>
      </button>
      <span title={files ? SLOTS.makeTip : SLOTS.makeNoFiles}>
        <Button size="sm" variant={files ? 'primary' : 'secondary'} icon={Wand2} disabled={working || !files} onClick={onMake} testId="slots-make">
          {SLOTS.make}
        </Button>
      </span>
    </div>
  );
}
