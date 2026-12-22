import { randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { moveFile } from './jobs';
import { basename, dirname, extname, join } from 'node:path';
import { LOCAL_MACHINE, machineAddress, type MachineForm } from '../../shared/machines';
import type { MachineRunRequest, MachinesAccess } from '../../agent/machineTools';
import type { ProjectSnapshot } from '../../agent/service';
import type { TaskRegistry } from '../tasks';
import { isInside } from '../mediaAccess';
import { jobDownloads } from './hooks';
import { remoteCommand } from './jobs';
import { REMOTE_NAME_RE } from './quote';
import type { MachineService } from './service';

/**
 * Claude's side of render machines (src/agent/machineTools.ts): list, add (always through
 * Cutroom's native question), and run: a clip's own job pinned to a machine, or (All files and tools
 * only) a command of Claude's in a job folder there, whose named outputs come back into media/.
 * Commands are Tasks rows "started by Claude" with Cancel, and wait for their machine like any job.
 */

export interface AgentMachinesDeps {
  svc: MachineService;
  tasks: TaskRegistry;
  snapshot(): Promise<ProjectSnapshot>;
  /** Render (again) these animation placeholders. */
  renderAnimations(ids: string[]): void;
  cancelAnimation(id: string): void;
  /** The project's new files may be read by the editor. */
  grant(path: string): void;
  downloads: string;
}

interface ClaudeJob {
  done: Promise<Record<string, unknown>>;
  state: () => Record<string, unknown>;
}

const MAX_FILE = 4 * 1024 ** 3;

/** A free name in `dir` for `name` ("render.mp4", then "render-2.mp4"...). */
async function freeName(dir: string, name: string): Promise<string> {
  const ext = extname(name);
  const stem = basename(name, ext);
  for (let i = 1; i < 1000; i += 1) {
    const p = join(dir, i === 1 ? name : `${stem}-${i}${ext}`);
    if (!(await lstat(p).catch(() => null))) return p;
  }
  throw new Error('No free name in media/.');
}

export function agentMachines(d: AgentMachinesDeps): MachinesAccess {
  const jobs = new Map<string, ClaudeJob>();
  const wait = async (job: ClaudeJob, seconds: number, id: string, signal?: AbortSignal) => {
    const r = await Promise.race([
      job.done,
      new Promise<null>((res) => {
        const t = setTimeout(() => res(null), Math.max(0, Math.min(600, seconds)) * 1000);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          res(null);
        });
      }),
    ]);
    if (r) {
      jobs.delete(id);
      return r;
    }
    return { ok: true, job: id, ...job.state(), note: 'Still going: call run_on_render_machine again with { job } to keep waiting. It shows in Tasks.' };
  };

  return {
    list: () => d.svc.listForAgent(),

    async add(form, by) {
      const m = await d.svc.add(form as MachineForm, by);
      return { name: m.name, address: machineAddress(m), note: 'The person said yes, so it is added. They choose which job types use it (in order) in Settings > Render machines; you can already send work to it with run_on_render_machine.' };
    },

    async run(req: MachineRunRequest, by, access, signal) {
      if (req.job) {
        const job = jobs.get(req.job);
        if (!job) return { ok: false, error: 'No job with that id is running (it may have ended or been cancelled in Tasks).' };
        return wait(job, req.waitSeconds ?? 60, req.job, signal);
      }
      const name = (req.machine ?? '').trim();
      const m = name.toLowerCase() === 'this computer' ? null : d.svc.machine(name);
      if (!m && name.toLowerCase() !== 'this computer') return { ok: false, error: `There is no render machine called "${name}". list_render_machines names them.` };
      const target = m?.id ?? LOCAL_MACHINE;
      const label = m?.name ?? 'This computer';
      if (req.clip) {
        const snap = await d.snapshot();
        const clip = snap.file.doc.clips.find((c) => c.id === req.clip);
        const media = clip?.mediaId ? snap.file.doc.media.find((x) => x.id === clip.mediaId) : null;
        if (!clip || !media) return { ok: false, error: `There is no clip "${req.clip}" with a file.` };
        if (media.animation?.placeholder) {
          d.svc.pins.set(media.id, target);
          d.cancelAnimation(media.id);
          d.renderAnimations([media.id]);
          return { ok: true, status: 'queued', note: `The animation renders on ${label} (it waits there if ${label} is offline or busy). wait_for_animation waits for it.` };
        }
        if (media.animation) return { ok: false, error: 'That animation is rendered already. Change it with make_animation to render it again.' };
        if (clip.removeBg) {
          const real = await realpath(media.path).catch(() => media.path);
          d.svc.pins.set(`cutout:${real}`, target);
          return { ok: true, status: 'pinned', note: `Its cut-out is made on ${label} whenever it is made next (now, if it is not made yet).` };
        }
        return { ok: false, error: 'That clip has no job a render machine can run (an animation placeholder, or a clip with Remove background).' };
      }
      if (!req.command) return { ok: false, error: 'Give a clip (an animation or a clip with Remove background), or a command.' };
      if (access !== 'full') return { ok: false, error: 'Running your own command on a render machine needs "All files and tools" (Settings, Chat). With Project and Cutroom tools you can send an animation clip\'s render or a clip\'s cut-out there.' };
      if (!m) return { ok: false, error: 'Commands run on a render machine; on this computer use your own tools.' };
      const snap = await d.snapshot();
      if (!snap.projectPath) return { ok: false, error: 'The project has no folder yet. Save it first.' };
      const projectDir = await realpath(dirname(snap.projectPath));
      const files: { local: string; name: string }[] = [];
      for (const [i, f] of (req.files ?? []).entries()) {
        const real = await realpath(join(projectDir, f)).catch(() => null);
        const st = real ? await stat(real).catch(() => null) : null;
        if (!real || !isInside(projectDir, real) || !st?.isFile() || st.size > MAX_FILE) return { ok: false, error: `"${f}" is not a file in the project folder (at most 4 GB).` };
        const ext = extname(real).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 8);
        files.push({ local: real, name: `in-${i}${ext}` });
      }
      for (const o of req.outputs ?? []) if (!REMOTE_NAME_RE.test(o)) return { ok: false, error: `"${o}" is not a plain file name (lowercase letters, digits, dot, dash).` };
      const id = `c${randomBytes(6).toString('hex')}`;
      const abort = new AbortController();
      let state: Record<string, unknown> = { status: 'waiting' };
      const task = d.tasks.add({ kind: 'machine', title: `Command on ${m.name}`, by, state: 'waiting', cancel: () => abort.abort() });
      const done = (async (): Promise<Record<string, unknown>> => {
        try {
          const r = await d.svc.router.run(
            'command',
            {
              signal: abort.signal,
              pinned: m.id,
              onWait: (w) => {
                state = w ? { status: 'waiting', note: w.note } : { status: 'running' };
                d.tasks.where(task, w ? { waiting: true, note: w.note } : { note: null });
              },
              onPlace: () => d.tasks.where(task, { machine: m.name, waiting: false }),
            },
            async () => {
              throw new Error('Commands run on a render machine.');
            },
            (mm, sig) =>
              remoteCommand(d.svc.runner, mm, { command: req.command!, files, outputs: req.outputs ?? [] }, { signal: sig, progress: (p) => d.tasks.update(task, { progress: p }), note: (t) => d.tasks.where(task, { note: t }), downloadDir: jobDownloads(d.downloads) }),
          );
          // The outputs go into the project's media folder, each under a free name (never over a file).
          const media = join(projectDir, 'media');
          await mkdir(media, { recursive: true });
          const saved: string[] = [];
          for (const [n, p] of r.files) {
            const to = await freeName(media, n);
            await moveFile(p, to);
            d.grant(to);
            saved.push(`media/${basename(to)}`);
          }
          const missing = (req.outputs ?? []).filter((o) => !r.files.has(o));
          d.tasks.finish(task);
          return {
            ok: r.exitCode === 0 && !missing.length,
            exitCode: r.exitCode,
            output: r.output,
            files: saved,
            ...(missing.length ? { missing, note: `The command did not write ${missing.join(', ')} into out/.` } : {}),
            // Where each project file was in the job folder (the command saw them by these names).
            inputs: Object.fromEntries((req.files ?? []).map((f, i) => [f, `in/${files[i].name}`])),
            machine: m.name,
          };
        } catch (e) {
          const msg = abort.signal.aborted ? 'Cancelled in Tasks.' : e instanceof Error ? e.message : String(e);
          if (abort.signal.aborted) d.tasks.remove(task);
          else d.tasks.fail(task, msg);
          return { ok: false, error: msg, machine: m.name };
        }
      })();
      const job: ClaudeJob = { done, state: () => state };
      jobs.set(id, job);
      return wait(job, req.waitSeconds ?? 60, id, signal);
    },
  };
}
