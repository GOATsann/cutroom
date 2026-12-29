/**
 * Stretches as they may be kept and told: [from, to] pairs of finite seconds, from 0 on, never
 * ending before they start, at most `max`. Anything else (a damaged kept result, a machine's answer)
 * is left out.
 */
export function cleanStretches(raw: unknown, max = 500): [number, number][] {
  if (!Array.isArray(raw)) return [];
  const out: [number, number][] = [];
  for (const u of raw) {
    if (out.length >= max) break;
    if (!Array.isArray(u) || u.length !== 2) continue;
    const [a, b] = u as unknown[];
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < a) continue;
    out.push([a, b]);
  }
  return out;
}
