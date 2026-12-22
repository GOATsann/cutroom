import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { platformNames, unsafeAreas, zoneSet, type Platform } from '../../../core';

/**
 * The preview's Safe zones overlay: the platform's unsafe areas over the frame as soft
 * shaded boxes with their names ("Caption and username", "Buttons"). Only in the preview (never in
 * the export or the pictures Claude gets); it lets clicks through to the picture's handles.
 */
export function SafeZoneOverlay({ host, platforms, width, height }: { host: HTMLElement | null; platforms: readonly Platform[]; width: number; height: number }) {
  const [box, setBox] = useState<{ left: number; top: number; w: number; h: number } | null>(null);
  const measure = useCallback(() => {
    const stage = host?.querySelector<HTMLElement>('[data-testid=preview-stage]');
    if (!host || !stage) return setBox(null);
    const s = stage.getBoundingClientRect();
    const o = host.getBoundingClientRect();
    setBox({ left: s.left - o.left, top: s.top - o.top, w: s.width, h: s.height });
  }, [host]);
  // The frame moves when the preview resizes or the project's size changes.
  useLayoutEffect(() => {
    measure();
  }, [measure, width, height]);
  useEffect(() => {
    if (!host) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(host);
    const stage = host.querySelector<HTMLElement>('[data-testid=preview-stage]');
    if (stage) ro.observe(stage);
    return () => ro.disconnect();
  }, [host, measure]);
  const z = zoneSet(platforms);
  if (!z || !box) return null;
  const areas = unsafeAreas(z);
  // One name per kind of area: on its largest box.
  const named = new Map<string, number>();
  areas.forEach((a, i) => {
    const size = (a.x1 - a.x0) * (a.y1 - a.y0);
    const j = named.get(a.label);
    if (j === undefined || size > (areas[j].x1 - areas[j].x0) * (areas[j].y1 - areas[j].y0)) named.set(a.label, i);
  });
  const labelled = new Set(named.values());
  return (
    <div className="safe-zones" data-testid="safe-zones" aria-label={`Safe zones: ${platformNames(z.platforms)}`} role="img" style={{ left: box.left, top: box.top, width: box.w, height: box.h }}>
      {areas.map((a, i) => (
        <div
          key={i}
          className={`safe-zone ${a.kind}`}
          data-testid="safe-zone"
          data-area={a.kind}
          style={{ left: `${a.x0 * 100}%`, top: `${a.y0 * 100}%`, width: `${(a.x1 - a.x0) * 100}%`, height: `${(a.y1 - a.y0) * 100}%` }}
        >
          {labelled.has(i) && (a.kind === 'top' || a.kind === 'bottom' || a.kind === 'buttons') && <span className="safe-zone-label">{a.label}</span>}
        </div>
      ))}
    </div>
  );
}
