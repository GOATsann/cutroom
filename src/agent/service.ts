import { CommandError, StaleVersionError, activeTimelineId, activePlatforms, entryTimeline, framesToSeconds, renderStatusText, timelineData, timelineList, viewOf, type Author, type HistoryEntry, type ProjectFile, type RenderStatus } from '../core';
import { safeZoneIssues } from '../api/safeZonesApi';
import { timelineByRef } from '../api/timelineApi';
import { ScriptSession, parseVersionToken, projectInfo, trackCodes, versionToken, type MediaHost, type ScriptCommit } from '../api/session';
import type { Platform, ProjectInfo, SafeZoneIssue, ViewInfo } from '../api/types';
import { runScript } from '../sandbox/sandbox';
import type { SandboxLimits } from '../sandbox/quickjs';
import { JobQueue } from '../main/jobQueue';
import { ReadVersions } from './readVersions';
import { AgentJobs, JOBS_PER_AGENT, JOBS_TOTAL, type JobView } from './jobs';
import type { PreviewRequest, PreviewResult } from './preview';
import { subjectReportFor, type SubjectReport, type SubjectSource } from './subjects';
import { pacingReportFor, type CutSoundSource, type PacingReport } from './pacing';

/**
 * Where the project lives: the open editor window (the app) or a project file
 * (headless `cutroom mcp`). Agents never touch it directly; they go through
 * AgentService, which runs their scripts in the sandbox and commits the result.
 */
export interface ProjectSnapshot {
  file: ProjectFile;
  view: ViewInfo;
  projectPath: string | null;
  /**
   * Which project this is. It changes when another project is opened (or the
   * window is closed), so a script read from one project never lands in another.
   */
  projectId: string;
  /** Comments you wrote in this app session (the rest came with the project file). */
  ownCommentIds?: string[];
}

export interface ProjectHost {
  /** The project as it is now, and the view (playhead, selection, marks). */
  snapshot(): Promise<ProjectSnapshot>;
  /** Apply a finished script as one undo step (throws StaleVersionError if the project moved on, CommandError if another project is open). */
  commit(commit: ScriptCommit): Promise<HistoryEntry | null>;
  /** File and ffmpeg functions for the media API (null when there is no saved project folder). */
  mediaHost(projectPath: string | null): MediaHost | null;
  /** Animation clips (the app only): render these placeholders now that their script is committed. */
  renderAnimations?(placeholderIds: string[]): void;
}

export interface RunScriptInput {
  code: string;
  /** The version token from read_project ("<project id>:<version>"). */
  version: string;
  /** Short summary for the history entry. */
  description?: string;
  /** The timeline the script edits: an id or a name; default the one the person sees. */
  timeline?: string;
}

/** Run a script's deferred file work in order; one log line each (what was done, or why not). */
async function runDeferred(list: readonly (() => Promise<string>)[]): Promise<string[]> {
  const out: string[] = [];
  for (const fn of list) {
    try {
      out.push(`After the script: ${await fn()}`);
    } catch (e) {
      out.push(`After the script, this did not work: ${e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '') : String(e)}`);
    }
  }
  return out;
}

/** Clips in a platform's unsafe area (9:16 projects made for one): Claude fixes them itself. */
export interface SafeZoneReport {
  platforms: Platform[];
  issues: SafeZoneIssue[];
  note: string;
}

export const SAFE_ZONE_NOTE = 'These clips sit where the app covers the video (see the rule in read_project safeZones). Move or shrink each one (cutroom.setFrame transform, or its keyframes) unless the person asked for it there, then check again.';

export type RunScriptResult =
  | { ok: true; version: string; changes: string[]; changedClipIds: string[]; value: unknown; logs: string[]; jobs?: JobView[]; safeZones?: SafeZoneReport; subjects?: SubjectReport; pacing?: PacingReport }
  | { ok: false; stale?: boolean; version?: string; error: string; logs: string[] };

export interface ReadProjectResult extends ProjectInfo {
  /** The latest history entries, newest last. */
  history: { summary: string; author: string; version: number; undone?: boolean }[];
  /** Background media jobs (media.derive). */
  jobs: JobView[];
}

export interface AgentServiceOptions {
  workerPath: string;
  /** The ffmpeg queue media jobs and previews run in. */
  queue?: JobQueue;
  limits?: Partial<SandboxLimits>;
  /** Agent media jobs that may wait or run at once (default 4 in all, 2 per agent). */
  maxJobs?: number;
  maxJobsPerAgent?: number;
  /** Previews that may wait behind the one rendering (default 2). */
  maxWaitingPreviews?: number;
  /** Animation renders that failed, so agents read why and can fix their code. */
  renderFailures?(): ReadonlyMap<string, string>;
  /** The app's animation renders: where one is, and waiting for one to end (wait_for_animation). */
  animations?: {
    status(placeholderId: string): RenderStatus | null;
    waitFor(placeholderId: string, ms: number, signal?: AbortSignal): Promise<void>;
  };
  /** The "covers the subject" check's face finder (the app; absent in the headless server). */
  subjects?: SubjectSource;
  /** The audioPop check's sound reader (the sound either side of hard cuts); without it no cut is flagged as a pop. */
  cutSound?: CutSoundSource;
}

/** run_script waits this long for the faces under the clips it changed (the rest are pending). */
export const SUBJECT_WAIT_SCRIPT_MS = 3000;
/** render_preview waits this long after its render for the faces in its range. */
export const SUBJECT_WAIT_PREVIEW_MS = 6000;

/** What wait_for_animation answers. */
export interface AnimationWait {
  clip: string;
  title: string;
  /** rendered: in the timeline as video; rendering or waiting: not yet (timed out); failed: see error. */
  status: 'rendered' | 'rendering' | 'waiting' | 'failed';
  progress?: number;
  error?: string;
  /** Seconds this call waited. */
  waited: number;
  note: string;
}

/** wait_for_animation waits at most this long per call. */
export const MAX_ANIMATION_WAIT_SECONDS = 120;

/** Runs one agent script at a time per project (a later one waits, then re-checks its version). */
/** Looks at media files that may wait for the one running (an agent often asks for a few files at once). */
export const MAX_WAITING_LOOKS = 6;

export class AgentService {
  private queue: Promise<unknown> = Promise.resolve();
  readonly jobs: AgentJobs;
  private previews: Promise<unknown> = Promise.resolve();
  private waitingPreviews = 0;
  private looks: Promise<unknown> = Promise.resolve();
  private waitingLooks = 0;
  /** What each timeline was at the versions agents read (a change on another timeline does not refuse a script). */
  private readonly versions = new ReadVersions();

  constructor(
    private readonly host: ProjectHost,
    private readonly options: AgentServiceOptions,
  ) {
    this.jobs = new AgentJobs(options.queue ?? new JobQueue(1), { maxActive: options.maxJobs ?? JOBS_TOTAL, maxPerOwner: options.maxJobsPerAgent ?? JOBS_PER_AGENT, unusedTtlMs: 60 * 60_000 });
  }

  /** The project for an agent; `owner` picks which media jobs it sees (only its own). */
  async readProject(owner?: string, timeline?: string): Promise<ReadProjectResult> {
    const snap = await this.host.snapshot();
    this.versions.note(snap);
    // Another timeline than the one shown: read as that timeline, the version token is the project's.
    const doc = timeline ? viewOf(snap.file.doc, timelineByRef(snap.file.doc, timeline).id) : snap.file.doc;
    const info = projectInfo(doc, versionToken(snap.projectId, snap.file.version), snap.view, this.options.renderFailures?.(), activeTimelineId(snap.file.doc));
    // With several timelines, the recent History of the timeline read (cutroom.history({ timeline: 'all' }) has every line).
    const read = activeTimelineId(doc);
    const lines = doc.timelines ? snap.file.history.filter((h) => entryTimeline(h) === read) : snap.file.history;
    const history = lines.slice(-15).map((h) => ({ summary: h.summary, author: h.author.name, version: h.version, ...(h.undone ? { undone: true } : {}) }));
    return { ...info, history, jobs: owner ? this.jobs.list(owner, snap.projectId) : [] };
  }

  /**
   * Wait for an animation clip's render (wait_for_animation): resolves when it lands, fails or the
   * time is up, with where it is then. Instead of polling previews after make_animation.
   */
  async waitForAnimation(clipId: string, seconds: number, signal?: AbortSignal): Promise<AnimationWait> {
    const ms = Math.round(Math.min(MAX_ANIMATION_WAIT_SECONDS, Math.max(0, Number.isFinite(seconds) ? seconds : 60)) * 1000);
    const find = async () => {
      const doc = (await this.host.snapshot()).file.doc;
      for (const t of timelineList(doc)) {
        const clip = timelineData(doc, t.id)?.clips.find((c) => c.id === clipId);
        if (!clip) continue;
        const media = clip.mediaId ? doc.media.find((m) => m.id === clip.mediaId) : undefined;
        if (!media?.animation) throw new CommandError(`Clip "${clipId}" is not an animation. wait_for_animation waits for clips make_animation made.`);
        return media;
      }
      throw new CommandError(`There is no clip "${clipId.slice(0, 80)}". Pass the clip id make_animation returned.`);
    };
    const started = Date.now();
    let media = await find();
    if (media.animation!.placeholder) {
      if (!this.options.animations) {
        const title = media.animation!.recipe.title;
        return { clip: clipId, title, status: 'rendering', waited: 0, note: 'Animations render in the Cutroom app. Open this project in Cutroom; the render starts there.' };
      }
      await this.options.animations.waitFor(media.id, ms, signal);
      media = await find();
    }
    const waited = Math.round((Date.now() - started) / 100) / 10;
    const title = media.animation!.recipe.title;
    if (!media.animation!.placeholder) {
      const r = media.animation!.recipe;
      return { clip: clipId, title, status: 'rendered', waited, note: `Rendered (${Math.round(framesToSeconds(r.frames, r.fps) * 10) / 10} s): render_preview shows it now.` };
    }
    const st = this.options.animations?.status(media.id) ?? null;
    const failed = st?.state === 'failed' ? st.error : this.options.renderFailures?.().get(media.id);
    if (failed !== undefined) return { clip: clipId, title, status: 'failed', error: failed, waited, note: `${renderStatusText(title, { state: 'failed', error: failed })} Fix the code with make_animation (clip: "${clipId}"), then wait again.` };
    if (st?.state === 'rendering') return { clip: clipId, title, status: 'rendering', progress: Math.round(st.progress * 100) / 100, waited, note: `${renderStatusText(title, st)}. Call wait_for_animation again to keep waiting.` };
    return { clip: clipId, title, status: 'waiting', waited, note: st ? `${renderStatusText(title, st)} (other renders go first). Call wait_for_animation again to keep waiting.` : 'Its render is not queued (cancelled in Tasks?). Ask the person to press Render on the clip, or change it with make_animation.' };
  }

  /** An agent's connection ended: its unfinished jobs stop and its unused files go. */
  endSession(owner: string): Promise<void> {
    return this.jobs.endOwner(owner);
  }

  /** Cutroom is closing or the project closed: stop every agent job. */
  endAll(): Promise<void> {
    return this.jobs.endOwner(null);
  }

  /** The project as one timeline shows it (an id or a name); left out: the one the person sees. */
  private async timelineDoc(timeline?: string): Promise<ProjectFile['doc']> {
    const doc = (await this.host.snapshot()).file.doc;
    return timeline ? viewOf(doc, timelineByRef(doc, timeline).id) : doc;
  }

  /**
   * The safe-zone check (render_preview): the clips of a timeline in an unsafe area
   * between `from` and `to` (timeline frames). Null when the project has no safe zones or none is hit.
   */
  async safeZoneReport(from: number, to: number, timeline?: string): Promise<SafeZoneReport | null> {
    const doc = await this.timelineDoc(timeline);
    return safeZoneReportFor(doc, { from, to });
  }

  /**
   * The "covers the subject" check (render_preview): the captions, titles, stickers and pictures-in-
   * picture of a timeline that cover a face between `from` and `to`, waiting at most
   * `waitMs` for frames not read yet (0: start reading them and answer from what is known).
   */
  async subjectReport(from: number, to: number, waitMs: number, timeline?: string): Promise<SubjectReport | null> {
    if (!this.options.subjects) return null;
    const doc = await this.timelineDoc(timeline);
    return subjectReportFor(doc, this.options.subjects, trackCodes(doc), { from, to }, waitMs);
  }

  /** The pacing and cut checks (render_preview): what in this range of a timeline needs a look. */
  async pacingReport(from: number, to: number, timeline?: string): Promise<PacingReport | null> {
    const doc = await this.timelineDoc(timeline);
    return pacingReportFor(doc, { from, to }, this.options.cutSound);
  }

  /** Looks at media files one at a time; at most a few wait (look_at_footage with `media`). */
  async look<T>(run: () => Promise<T>): Promise<T> {
    if (this.waitingLooks >= MAX_WAITING_LOOKS) throw new CommandError('Other looks at footage are waiting. Try again when they are done.');
    this.waitingLooks += 1;
    const job = this.looks.then(async () => {
      this.waitingLooks -= 1;
      return run();
    });
    this.looks = job.catch(() => undefined);
    return job;
  }

  /** Renders one at a time; at most a few wait (render_preview, and look_at_footage's timeline frames). */
  async preview<T = PreviewResult>(run: () => Promise<T>, _req?: PreviewRequest): Promise<T> {
    if (this.waitingPreviews >= (this.options.maxWaitingPreviews ?? 2)) {
      throw new CommandError('Other previews are waiting to render. Try again when they are done.');
    }
    this.waitingPreviews += 1;
    const job = this.previews.then(async () => {
      this.waitingPreviews -= 1;
      return run();
    });
    this.previews = job.catch(() => undefined);
    return job;
  }

  runScript(input: RunScriptInput, author: Author, signal?: AbortSignal, owner?: string): Promise<RunScriptResult> {
    const job = this.queue.then(() => this.runNow(input, author, signal, owner));
    this.queue = job.catch(() => undefined);
    return job;
  }

  /**
   * One API call as its own undo step, without a script (the make_animation tool: the animation's
   * code is a plain argument there, never JavaScript inside JavaScript). The same session, checks and
   * commit as run_script; the version token is optional (without it, the project as it is now).
   */
  runCall(call: { method: string; args: unknown[]; version?: string; description?: string; timeline?: string }, author: Author, signal?: AbortSignal, owner?: string): Promise<RunScriptResult> {
    const job = this.queue.then(() => this.runNow({ code: '', version: call.version ?? '', description: call.description, timeline: call.timeline }, author, signal, owner, call));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async runNow(input: RunScriptInput, author: Author, signal?: AbortSignal, owner?: string, direct?: { method: string; args: unknown[]; version?: string }): Promise<RunScriptResult> {
    if (!direct && (typeof input?.code !== 'string' || !input.code.trim())) return { ok: false, error: 'Send the script as text in "code".', logs: [] };
    const snap = await this.host.snapshot();
    const now = versionToken(snap.projectId, snap.file.version);
    const token = direct && !direct.version ? { projectId: snap.projectId, version: snap.file.version } : parseVersionToken(input.version);
    if (!token) return { ok: false, error: 'Send the version token your script is based on as "version" (the "version" from read_project, like "p_1a2b:12").', logs: [] };
    if (token.projectId !== snap.projectId) {
      return { ok: false, stale: true, version: now, error: 'A different project is open now than the one you read (it was closed or another was opened). Nothing was run. Call read_project again.', logs: [] };
    }
    this.versions.note(snap);
    let timeline: string | undefined;
    if (input.timeline) {
      try {
        timeline = timelineByRef(snap.file.doc, input.timeline).id;
      } catch (e) {
        if (e instanceof CommandError) return { ok: false, error: `${e.message} Nothing was run.`, logs: [] };
        throw e;
      }
    }
    // Read at an older version: it still runs when only OTHER timelines changed since (helper agents each edit their own).
    const older = token.version !== snap.file.version;
    if (older && !this.versions.unchanged(token.version, snap, timeline)) {
      return {
        ok: false,
        stale: true,
        version: now,
        error: `The project changed since you read it (your version ${token.version}, now ${snap.file.version}). Nothing was run. Call read_project again and rewrite the script for what is there now.`,
        logs: [],
      };
    }
    const session = new ScriptSession(snap.file, snap.view, author, this.host.mediaHost(snap.projectPath), { projectId: snap.projectId, jobs: this.jobs, owner, failures: this.options.renderFailures?.(), ...(timeline ? { timeline } : {}) });
    const outcome = direct
      ? await session
          .call(direct.method, direct.args)
          .then((value) => ({ ok: true as const, value, logs: [] as string[] }))
          .catch((e: unknown) => {
            if (!(e instanceof CommandError)) throw e;
            return { ok: false as const, error: e.message, logs: [] as string[] };
          })
          .finally(() => session.end())
      : await runScript(input.code, session, { workerPath: this.options.workerPath, limits: this.options.limits, signal }).finally(() => session.end());
    // A failed or stopped script takes back the jobs it started.
    const dropJobs = async () => {
      for (const id of session.startedJobs) await this.jobs.discard(id);
    };
    if (!outcome.ok) {
      await dropJobs();
      return { ok: false, error: `${outcome.error} Nothing was changed.`, logs: outcome.logs };
    }
    const started = session.startedJobs.map((id) => this.jobs.peek(id)).filter((j): j is JobView => Boolean(j));
    // It went on to a timeline that changed since it was read (cutroom.useTimeline): that part is out of date.
    if (older && !session.touchedTimelines.every((id) => this.versions.sameTimeline(token.version, snap, id))) {
      await dropJobs();
      return { ok: false, stale: true, version: now, error: 'The script edits a timeline that changed since you read it. Nothing was changed. Call read_project again and rewrite the script for what is there now.', logs: outcome.logs };
    }
    const commit = session.finish(input.description);
    if (!commit) return { ok: true, version: now, changes: [], changedClipIds: [], value: outcome.value, logs: [...outcome.logs, ...(await runDeferred(session.deferred))], ...(started.length ? { jobs: started } : {}) };
    let entry: HistoryEntry | null;
    try {
      entry = await this.host.commit(commit);
    } catch (e) {
      await dropJobs();
      if (e instanceof StaleVersionError) {
        return { ok: false, stale: true, error: 'The project changed while your script ran (someone edited it). Nothing was changed. Call read_project again and run the script for what is there now.', logs: outcome.logs };
      }
      if (e instanceof CommandError) return { ok: false, stale: /different project/.test(e.message) || undefined, error: `${e.message} Nothing was changed.`, logs: outcome.logs };
      throw e;
    }
    // The version this answer names: known even when someone edits before the agent's next call.
    if (timelineList(session.doc).length > 1) this.versions.note(await this.host.snapshot());
    this.jobs.markUsed(commit.usedJobs);
    // Animation clips: their placeholders are in the project now, so their renders can start.
    if (commit.animations?.length) this.host.renderAnimations?.(commit.animations);
    // Templates, new projects and presets the script asked for, now that it has committed.
    const after = await runDeferred(session.deferred);
    // Safe zones: the clips this script changed that now sit where the platform's app covers them.
    const safe = commit.changedClipIds.length ? safeZoneReportFor(viewOf(session.doc, session.baseTimeline), { clipIds: commit.changedClipIds }) : null;
    // The subject check: the changed clips that now cover a face (a short wait; the rest are pending).
    const shown = commit.changedClipIds.length && this.options.subjects ? viewOf(session.doc, session.baseTimeline) : null;
    // The pacing and cut checks: flash frames, black flashes, short text, near-beat cuts and so on, about the changed clips.
    const pacing = commit.changedClipIds.length ? await pacingReportFor(viewOf(session.doc, session.baseTimeline), { clipIds: commit.changedClipIds }, this.options.cutSound).catch(() => null) : null;
    const subjects = shown ? await subjectReportFor(shown, this.options.subjects, trackCodes(shown), { clipIds: commit.changedClipIds }, SUBJECT_WAIT_SCRIPT_MS).catch(() => null) : null;
    return {
      ok: true,
      version: versionToken(snap.projectId, entry?.version ?? snap.file.version),
      changes: commit.changes,
      changedClipIds: commit.changedClipIds,
      value: outcome.value,
      logs: [...outcome.logs, ...after],
      ...(started.length ? { jobs: started } : {}),
      ...(safe ? { safeZones: safe } : {}),
      ...(subjects ? { subjects } : {}),
      ...(pacing ? { pacing } : {}),
    };
  }
}

/** The safe-zone findings for a document (the timeline it shows), or null when there are none. */
export function safeZoneReportFor(doc: ProjectFile['doc'], opts: { clipIds?: readonly string[]; from?: number; to?: number }): SafeZoneReport | null {
  const platforms = activePlatforms(doc.settings);
  if (!platforms.length) return null;
  const issues = safeZoneIssues(doc, trackCodes(doc), opts);
  return issues.length ? { platforms, issues, note: SAFE_ZONE_NOTE } : null;
}
