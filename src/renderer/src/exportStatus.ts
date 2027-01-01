import type { ExportProgress } from '../../shared/export';
import { EXPORTING } from './strings';

/**
 * An export keeps running when its dialog is closed. These say what
 * the titlebar's Export button shows meanwhile; the dialog uses them too.
 */

export type RunningExport = Extract<ExportProgress, { state: 'planning' | 'preparing' | 'rendering' }>;

/** The export is still going (getting ready, preparing reversed clips, or writing the video). */
export function exportRunning(p: ExportProgress | null | undefined): p is RunningExport {
  return p?.state === 'planning' || p?.state === 'preparing' || p?.state === 'rendering';
}

/** How far the step it is at is, 0 to 100: preparing footage, then writing the video (0 before both). */
export function exportPercent(p: ExportProgress | null | undefined): number {
  if (!exportRunning(p) || p.state === 'planning' || !(p.total > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)));
}

/** How much of one file is done, 0 to 1: with footage to prepare, that is the first half. */
export function exportShare(p: ExportProgress | null | undefined): number {
  if (!exportRunning(p)) return 0;
  const step = exportPercent(p) / 100;
  if (p.state === 'preparing') return p.what === 'effects' ? 0.5 : step / 2;
  return p.prepared ? 0.5 + step / 2 : step;
}

/** The Export button's words while an export runs: "Getting ready", "Preparing 30%", then "Exporting 42%". */
export function exportButtonText(p: RunningExport): string {
  if (p.state === 'planning') return EXPORTING.gettingReady;
  return p.state === 'rendering' ? `Exporting ${exportPercent(p)}%` : EXPORTING.preparing(exportPercent(p));
}

/** The Export dialog's line: the same, and what is being prepared. */
export function exportStepText(p: RunningExport): string {
  return p.state === 'preparing' && p.what ? EXPORTING.preparingWhat[p.what](exportPercent(p)) : exportButtonText(p);
}

/** The file's name without its folder. */
export const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;
