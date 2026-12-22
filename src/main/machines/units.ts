/** "12 MB", "1.4 GB" (sizes in Tasks notes and messages). */
export function mbText(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'plenty of space';
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Measured copy speed to and from each machine (bytes a second, averaged), for the estimates in Tasks. */
const links = new Map<string, number>();

export function recordLink(machineId: string, bytes: number, ms: number): void {
  if (bytes < 4 * 1024 ** 2 || !(ms > 0)) return;
  const v = bytes / (ms / 1000);
  const old = links.get(machineId);
  links.set(machineId, old === undefined ? v : old * 0.6 + v * 0.4);
}

/** "about 2 min" for copying `bytes` (null before anything was measured). */
export function copyEstimate(machineId: string, bytes: number): string | null {
  const v = links.get(machineId);
  if (!v) return null;
  const s = Math.ceil(bytes / v);
  return s < 60 ? `about ${Math.max(1, s)} s` : `about ${Math.round(s / 60)} min`;
}
