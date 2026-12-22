import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { TaskWhere } from '../../shared/tasks';
import type { AnimationRenderTarget, RenderIo, RenderJob } from '../animation/renders';
import type { RunCutout } from '../cutout/manager';
import type { RenderEvents, RenderStep, RenderTarget, StepVideo } from '../export/target';
import type { Loudness, LoudnessTarget } from '../export/loudness';
import type { SttRequest } from '../stt/service';
import type { TranscribeResult } from '../stt/run';
import { RemoteExportTarget, remoteAnimation, remoteCaptions, remoteCutout } from './jobs';
import { MachineBusyError, MachineOfflineError, type Placement, type RouteOptions, type WaitInfo } from './router';
import type { MachineService } from './service';

/**
 * Each job type's seam, routed: the job asks where to run (router.ts) and runs there,
 * telling its Tasks row where it is ("on Dev PC", "Dev PC is offline, waiting"). Nothing else in the
 * job changes: on "This computer" the job's own local code runs exactly as before.
 */

/** A download folder of a job's own. */
export function jobDownloads(root: string): string {
  return join(root, `dl-${randomBytes(8).toString('hex')}`);
}

/** Route options that keep a Tasks row in step. */
function placeOptions(signal: AbortSignal, where: (w: TaskWhere) => void, pinned?: string): RouteOptions {
  return {
    signal,
    ...(pinned ? { pinned } : {}),
    onWait: (w: WaitInfo | null) => where(w ? { waiting: true, note: w.note } : { note: null }),
    onPlace: (p: Placement) => where(p.kind === 'remote' ? { machine: p.machine.name, waiting: false, note: null } : { machine: null, waiting: false, note: null }),
  };
}

/** Animations: the local target (this app's render page), or a render machine. */
export function routedAnimationTarget(svc: MachineService, local: AnimationRenderTarget, downloads: string): AnimationRenderTarget {
  return {
    name: local.name,
    render(job: RenderJob, io: RenderIo): Promise<void> {
      const where = io.where ?? (() => undefined);
      const pinned = job.placeholderId ? svc.pins.get(job.placeholderId) : undefined;
      return svc.router.run(
        'animation',
        { ...placeOptions(io.signal, where, pinned), inputBytes: Math.max(1, job.recipe.frames * job.recipe.width * job.recipe.height) / 100 },
        () => local.render(job, io),
        (m, signal) => remoteAnimation(svc.runner, m, job, { signal, progress: io.progress, note: (t) => where({ note: t }), downloadDir: jobDownloads(downloads) }),
      );
    },
  };
}

/** Remove background: this computer's runner, or a render machine (HDR clips stay here: their tone map is this computer's). */
export function routedCutout(svc: MachineService, local: RunCutout, dir: string, downloads: string): RunCutout {
  return (r, o) => {
    const where = o.where ?? (() => undefined);
    if (r.toneMap) return local(r, o);
    return svc.router.run(
      'cutout',
      // (Its size for the speed estimate: the frames' pixels, the same measure here and there.)
      { ...placeOptions(o.signal, where, svc.pins.get(`cutout:${r.path}`)), inputBytes: Math.max(1, (r.to - r.from) * r.width * r.height) / 100 },
      () => local(r, o),
      (m, signal) => remoteCutout(svc.runner, m, r, dir, { signal, progress: o.progress, note: (t) => where({ note: t }), downloadDir: jobDownloads(downloads) }),
    );
  };
}

/** Auto captions: null runs it here (SttService then takes its own path). */
export function captionsRoute(svc: MachineService, downloads: string) {
  return (r: SttRequest, io: { signal: AbortSignal; progress(v: number): void; where(w: TaskWhere): void }): Promise<TranscribeResult | null> =>
    svc.router.run<TranscribeResult | null>(
      'captions',
      { ...placeOptions(io.signal, io.where), inputBytes: Math.max(1, r.to - r.from) * 32_000 },
      async () => null,
      (m, signal) => remoteCaptions(svc.runner, m, { file: r.file, from: r.from, to: r.to, language: r.language, keywords: r.keywords, model: r.model }, { signal, progress: io.progress, note: (t) => io.where({ note: t }), downloadDir: jobDownloads(downloads) }),
    );
}

/**
 * Exports: where the export runs is chosen at its first step (and kept for the loudness pass and the
 * final step). A machine found busy or offline before anything ran there sends it back to choosing.
 */
export class RoutedExportTarget implements RenderTarget {
  readonly name = 'routed';
  private chosen: { placement: Placement; target: RenderTarget } | null = null;
  /** Decided before the export started (place), used by its first step. */
  private placed: Placement | null = null;
  /** The remote job's stop (removing the machine stops it). */
  private tracked: { signal: AbortSignal; untrack(): void } | null = null;

  /** Where the export runs, decided (and waited for) before it starts: index.ts routes before taking an ffmpeg slot. */
  async place(signal: AbortSignal): Promise<Placement> {
    const p = await this.svc.router.acquire('export', placeOptions(signal, this.o.where));
    placeOptions(signal, this.o.where).onPlace?.(p);
    this.placed = p;
    return p;
  }

  constructor(
    private readonly svc: MachineService,
    private readonly local: RenderTarget,
    private readonly o: { workDir: string; fps: number; downloads: string; where(w: TaskWhere): void },
  ) {}

  async render(steps: readonly RenderStep[], frames: number, events: RenderEvents, signal: AbortSignal): Promise<void> {
    if (this.chosen) return this.chosen.target.render(steps, frames, events, signal);
    for (;;) {
      const placement = this.placed ?? (await this.svc.router.acquire('export', placeOptions(signal, this.o.where)));
      if (!this.placed) placeOptions(signal, this.o.where).onPlace?.(placement);
      this.placed = null;
      if (placement.kind === 'local') {
        this.chosen = { placement, target: this.local };
        return this.local.render(steps, frames, events, signal);
      }
      const remote = new RemoteExportTarget(this.svc.runner, placement.machine, { workDir: this.o.workDir, fps: this.o.fps, downloadDir: jobDownloads(this.o.downloads), note: (t) => this.o.where({ note: t }) });
      this.tracked = this.svc.router.track(placement.machine.id, signal);
      const tracked = this.tracked;
      const target: RenderTarget = {
        name: remote.name,
        render: (st, f, ev) => remote.render(st, f, ev, tracked.signal),
        measureMix: (l, g) => remote.measureMix(l, g, tracked.signal),
        close: () => remote.close(),
      };
      this.chosen = { placement, target };
      try {
        return await target.render(steps, frames, events, signal);
      } catch (e) {
        if (signal.aborted || tracked.signal.aborted || !(e instanceof MachineBusyError || e instanceof MachineOfflineError)) throw e;
        if (e instanceof MachineBusyError) this.svc.router.markBusy(placement.machine.id);
        await remote.close();
        tracked.untrack();
        this.tracked = null;
        this.svc.router.release(placement);
        this.chosen = null;
      }
    }
  }

  /** Asked before the plan is made, when it may still run here: this computer's answer (a machine decides for itself, with the same pieces). */
  atOnce(video: StepVideo): Promise<number> {
    return this.local.atOnce ? this.local.atOnce(video) : Promise.resolve(1);
  }

  get measureMix(): ((listFile: string, target: LoudnessTarget, signal: AbortSignal) => Promise<Loudness | null>) | undefined {
    const t = this.chosen?.target;
    return t?.measureMix ? (l, g, s) => t.measureMix!(l, g, s) : undefined;
  }

  async close(): Promise<void> {
    const c = this.chosen;
    this.chosen = null;
    this.tracked?.untrack();
    this.tracked = null;
    // (Placed but never started: an export cancelled before its first step.)
    if (this.placed) this.svc.router.release(this.placed);
    this.placed = null;
    if (!c) return;
    await c.target.close?.();
    this.svc.router.release(c.placement);
  }
}
