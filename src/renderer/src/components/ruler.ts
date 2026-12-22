/** Pick a ruler step (in frames) that leaves at least ~70px between labels. Always a positive whole number. */
export function rulerStep(zoom: number, fps: number): number {
  const f = Number.isFinite(fps) && fps >= 1 ? Math.round(fps) : 1;
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const steps = [1, 2, 5, 10, Math.round(f / 2), f, 2 * f, 5 * f, 10 * f, 30 * f, 60 * f, 300 * f, 600 * f, 1800 * f, 3600 * f];
  return steps.find((s) => s > 0 && s * z >= 70) ?? 3600 * f;
}

/** Ruler tick positions in [first, last]; never more than `max`, and never loops forever. */
export function rulerTicks(first: number, last: number, step: number, minor: number, max = 4000): { f: number; major: boolean }[] {
  const tickStep = minor > 0 ? minor : step;
  if (!(tickStep > 0) || !Number.isFinite(first) || !Number.isFinite(last)) return [];
  const ticks: { f: number; major: boolean }[] = [];
  for (let f = Math.floor(first / tickStep) * tickStep; f <= last && ticks.length < max; f += tickStep) {
    ticks.push({ f, major: f % step === 0 });
  }
  return ticks;
}
