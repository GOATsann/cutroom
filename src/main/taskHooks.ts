import { basename } from 'node:path';
import type { ExportProgress } from '../shared/export';
import type { SdrPreviewUpdate } from '../shared/sdrPreview';
import type { TaskWhere } from '../shared/tasks';
import type { TaskRegistry } from './tasks';

/**
 * The existing jobs, reported to the Tasks panel without rewriting them: each hook is fed
 * from where the job already reports (the export's progress, the preview copies' updates, a
 * reversed copy's promise, a transcription's progress) and keeps one task row in step.
 */
export class TaskHooks {
  private readonly exports = new Map<number, string>();
  private readonly copies = new Map<string, string>();

  constructor(private readonly tasks: TaskRegistry) {}

  /** An export's progress, as the dialog gets it. */
  exportProgress(p: ExportProgress, info: () => { file: string; cancel(): void } | null): void {
    let id = this.exports.get(p.id);
    // (The first report can come before the export is listed as running: its row starts with the next one, with Cancel.)
    const i = !id && (p.state === 'planning' || p.state === 'preparing' || p.state === 'rendering') ? info() : null;
    if (i) {
      id = this.tasks.add({ kind: 'export', title: `Export ${basename(i.file)}`, by: 'You', state: 'running', cancel: i.cancel });
      this.exports.set(p.id, id);
    }
    if (!id) return;
    if (p.state === 'done') this.tasks.finish(id);
    else if (p.state === 'failed' || p.state === 'canceled') {
      if (p.state === 'failed') this.tasks.fail(id, p.message);
      else this.tasks.remove(id);
    } else if ('total' in p) this.tasks.update(id, { progress: p.total > 0 ? p.done / p.total : null });
    if (p.state === 'done' || p.state === 'failed' || p.state === 'canceled') this.exports.delete(p.id);
  }

  /** Where an export runs (a render machine), or why it waits. */
  exportWhere(exportId: number, w: TaskWhere): void {
    const id = this.exports.get(exportId);
    if (id) this.tasks.where(id, w);
  }

  /** The preview copies of HDR files: one row per copy waiting or being made. */
  sdrUpdate(update: SdrPreviewUpdate): void {
    const seen = new Set<string>();
    for (const s of update.states) {
      seen.add(s.path);
      let id = this.copies.get(s.path);
      if (!id && (s.status === 'waiting' || s.status === 'preparing')) {
        id = this.tasks.add({ kind: 'proxy', title: `Preview copy of ${basename(s.path)}`, by: 'Cutroom', state: s.status === 'waiting' ? 'waiting' : 'running', subject: s.path });
        this.copies.set(s.path, id);
      }
      if (!id) continue;
      if (s.status === 'ready') {
        this.tasks.finish(id);
        this.copies.delete(s.path);
      } else if (s.status === 'failed') {
        this.tasks.fail(id, s.problem === 'space' ? 'There is not enough free disk space for the preview copy.' : 'The preview copy could not be made.');
        this.copies.delete(s.path);
      } else this.tasks.update(id, { state: s.status === 'waiting' ? 'waiting' : 'running', progress: s.done });
    }
    // Copies no longer asked for were stopped.
    for (const [path, id] of [...this.copies]) {
      if (seen.has(path)) continue;
      this.tasks.remove(id);
      this.copies.delete(path);
    }
  }

  /** A reversed clip's preview copy: a row while it is made. */
  reverseCopy(path: string, done: Promise<string | null>): void {
    const id = this.tasks.add({ kind: 'proxy', title: `Reversed copy of ${basename(path)}`, by: 'Cutroom', state: 'running', subject: path });
    done.then(
      (r) => (r ? this.tasks.finish(id) : this.tasks.remove(id)),
      () => this.tasks.fail(id, 'The reversed copy could not be made.'),
    );
  }

  /** A sped-up (or slowed, or speed-curve) preview copy of a clip (speed): a row while it is made. */
  speedCopy(path: string, done: Promise<string | null>): void {
    const id = this.tasks.add({ kind: 'proxy', title: `Speed copy of ${basename(path)}`, by: 'Cutroom', state: 'running', subject: path });
    done.then(
      (r) => (r ? this.tasks.finish(id) : this.tasks.remove(id)),
      () => this.tasks.fail(id, 'The speed copy could not be made.'),
    );
  }

  /** An Enhance voice copy of a file (audio kit): a row while it is made (not when it was already made). */
  enhanceCopy(path: string, done: Promise<string | null>): void {
    const id = this.tasks.add({ kind: 'proxy', title: `Enhance voice for ${basename(path)}`, by: 'Cutroom', state: 'running', subject: path });
    done.then(
      (r) => (r ? this.tasks.finish(id) : this.tasks.fail(id, 'The Enhance voice copy could not be made.')),
      () => this.tasks.fail(id, 'The Enhance voice copy could not be made.'),
    );
  }

  /** A transcription for auto captions: a row with its progress and Cancel. */
  captions(path: string, cancel: () => void): { progress(phase: string, v: number): void; done(): void; fail(message: string): void; where(w: TaskWhere): void } {
    const id = this.tasks.add({ kind: 'captions', title: `Auto captions for ${basename(path)}`, by: 'You', state: 'waiting', cancel });
    return {
      where: (w) => this.tasks.where(id, w),
      progress: (phase, v) => this.tasks.update(id, phase === 'transcribing' ? { state: 'running', progress: v } : { state: phase === 'waiting' ? 'waiting' : 'running', progress: null }),
      done: () => this.tasks.finish(id),
      fail: (message) => (message === 'Stopped.' ? this.tasks.remove(id) : this.tasks.fail(id, message)),
    };
  }
}
