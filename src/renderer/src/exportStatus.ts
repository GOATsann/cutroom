import type { ExportProgress } from '../../shared/export';

/**
 * An export keeps running when its dialog is closed. These say what
 * the titlebar's Export button shows meanwhile; the dialog uses them too.
 */

export type RunningExport = Extract<ExportProgress, { state: 'planning' | 'preparing' | 'rendering' }>;

/** The export is still going (getting ready, preparing reversed clips, or writing the video). */
export function exportRunning(p: ExportProgress | null | undefined): p is RunningExport {
  return p?.state === 'planning' || p?.state === 'preparing' || p?.state === 'rendering';
}

/** How far it is, 0 to 100 (0 while it gets ready). */
export function exportPercent(p: ExportProgress | null | undefined): number {
  if (!exportRunning(p) || p.state !== 'rendering' || !(p.total > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)));
}

/** The Export button's words while an export runs: "Getting ready", then "Exporting 42%". */
export function exportButtonText(p: RunningExport): string {
  return p.state === 'rendering' ? `Exporting ${exportPercent(p)}%` : 'Getting ready';
}

/** The file's name without its folder. */
export const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;
