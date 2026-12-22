/**
 * Autosave. Every change to the project (yours or an agent's) is written to its
 * file at most about a second after it happens (counted from the first change not on disk yet, so
 * constant edits are written every second too), and at once when the window loses focus, before another
 * project opens or a new one starts, and before the window closes or the app quits. Only the
 * project file is written: exports are made by Export, and media files are never touched.
 *
 * The main process does the writing (atomically, keeping one backup); this keeps the timing:
 * one write at a time, the latest version always gets written, a short "Saving…" only when a
 * write is slow, and a plain problem with its fix when a write fails (then it tries again).
 */
import type { Editor } from '../../core';
import type { SaveProblem, SaveResult } from '../../shared/api';
import { AUTOSAVE_DELAY_MS, AUTOSAVE_RETRY_MS, SAVING_SHOWN_AFTER_MS, SAVE_WORDS } from '../../shared/autosave';

export interface SaveStatus {
  /** A write takes longer than SAVING_SHOWN_AFTER_MS: say "Saving…". */
  slow: boolean;
  /** The last write failed (null: fine). */
  problem: SaveProblem | null;
  message: string;
}

export const SAVE_OK: SaveStatus = { slow: false, problem: null, message: '' };

export interface AutosaveHooks {
  save(token: string, file: ReturnType<Editor['toFile']>): Promise<SaveResult>;
  /** A write landed: the file's path (it moves on a rename), folders that moved, a warning. */
  saved(result: Extract<SaveResult, { ok: true }>, editor: Editor): void;
  status(status: SaveStatus): void;
  /** Whether the latest changes are not on disk yet (closing the window saves them first). */
  unsaved(unsaved: boolean): void;
  /** Keep caption text being typed next to the project (null: none any more). */
  saveDraft?(token: string, draft: Draft | null): Promise<unknown>;
}

export interface Draft {
  clipId: string;
  text: string;
  /** The timeline the caption is on (the same clip id can be on several). */
  timeline?: string;
}

type Timer = ReturnType<typeof setTimeout>;

export class Autosaver {
  private editor: Editor | null = null;
  private token = '';
  private savedVersion = -1;
  /** A new project's file is made at once, before any change. */
  private mustWrite = false;
  private off: (() => void) | null = null;
  private timer: Timer | null = null;
  private retry: Timer | null = null;
  /** When the first change not on disk yet (and not in a write running now) came. */
  private firstUnsaved: number | null = null;
  private draftTimer: Timer | null = null;
  private draftNow: Draft | null = null;
  private draftSent: Draft | null = null;
  private writing: Promise<boolean> | null = null;
  private current: SaveStatus = SAVE_OK;
  private lastUnsaved: boolean | null = null;

  constructor(private readonly hooks: AutosaveHooks) {}

  /** The project the window has open now. `writeNow`: a new project, whose file is made at once. */
  begin(editor: Editor, token: string, options: { writeNow?: boolean } = {}): void {
    this.end();
    this.editor = editor;
    this.token = token;
    this.savedVersion = editor.version;
    this.mustWrite = Boolean(options.writeNow);
    this.off = editor.subscribe(() => this.changed());
    this.setStatus(SAVE_OK);
    if (this.mustWrite) void this.flush();
    this.report();
  }

  /** Stop saving this project (it closed). */
  end(): void {
    this.off?.();
    this.off = null;
    this.clearTimers();
    if (this.draftTimer) clearTimeout(this.draftTimer);
    this.draftTimer = null;
    this.draftNow = this.draftSent = null;
    this.editor = null;
    this.token = '';
    this.mustWrite = false;
    this.firstUnsaved = null;
  }

  get status(): SaveStatus {
    return this.current;
  }

  /** The token of the project being saved ('' before one starts). */
  get projectToken(): string {
    return this.token;
  }

  /** The latest changes are not on disk yet. */
  get unsaved(): boolean {
    const ed = this.editor;
    return Boolean(ed && (ed.version !== this.savedVersion || this.mustWrite || this.writing || this.current.problem));
  }

  /**
   * Something changed: it is written at most AUTOSAVE_DELAY_MS after the first change not on disk
   * yet (later changes never push the write back), so constant edits are written every second.
   */
  changed(): void {
    this.report();
    const ed = this.editor;
    if (!ed || (ed.version === this.savedVersion && !this.mustWrite)) return;
    if (this.firstUnsaved === null) this.firstUnsaved = Date.now();
    if (this.timer || this.writing) return; // a write is coming (a running write schedules the next)
    this.schedule();
  }

  /** The next write: AUTOSAVE_DELAY_MS after the first change it carries. */
  private schedule(): void {
    const wait = Math.max(0, (this.firstUnsaved ?? Date.now()) + AUTOSAVE_DELAY_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  /**
   * Caption text being typed (not a change to the project until it is committed): kept next to the
   * project at most every AUTOSAVE_DELAY_MS, so a crash while typing loses at most about a second.
   * null: nothing is being typed any more (it was committed, or dropped).
   */
  draft(d: Draft | null): void {
    this.draftNow = d;
    if (!this.hooks.saveDraft || !this.token) return;
    if (d === null) {
      if (this.draftTimer) clearTimeout(this.draftTimer);
      this.draftTimer = null;
      if (this.draftSent) void this.hooks.saveDraft(this.token, null).catch(() => undefined);
      this.draftSent = null;
      return;
    }
    if (this.draftTimer) return;
    this.draftTimer = setTimeout(() => {
      this.draftTimer = null;
      const now = this.draftNow;
      if (!now || !this.hooks.saveDraft || !this.token) return;
      this.draftSent = now;
      void this.hooks.saveDraft(this.token, now).catch(() => undefined);
    }, AUTOSAVE_DELAY_MS);
  }

  /**
   * Write now (blur, switching project, closing, quitting, Cmd+S). Resolves true when every change
   * up to now is on disk; false when the write failed (the status says why) or the project closed.
   */
  async flush(): Promise<boolean> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // A write already running: wait for it, then write what came after it.
    for (let i = 0; i < 10; i += 1) {
      if (this.writing) await this.writing.catch(() => false);
      else break;
    }
    const ed = this.editor;
    if (!ed) return true;
    if (ed.version === this.savedVersion && !this.mustWrite && !this.current.problem) return true;
    const run = this.write(ed, this.token);
    this.writing = run;
    this.report();
    try {
      return await run;
    } finally {
      if (this.writing === run) this.writing = null;
      this.report();
      // Changes that came in while it wrote get their own write, a second after the first of them.
      if (this.editor === ed && ed.version !== this.savedVersion && !this.current.problem && !this.timer) this.schedule();
    }
  }

  private async write(ed: Editor, token: string): Promise<boolean> {
    const version = ed.version;
    // Changes from now on are for the next write.
    this.firstUnsaved = null;
    const file = ed.toFile();
    const slow = setTimeout(() => {
      if (this.editor === ed) this.setStatus({ ...this.current, slow: true });
    }, SAVING_SHOWN_AFTER_MS);
    let result: SaveResult;
    try {
      result = await this.hooks.save(token, file);
    } catch (e) {
      result = { ok: false, problem: 'other', message: `${SAVE_WORDS.other} ${(e instanceof Error ? e.message : String(e)).replace(/\.$/, '')}.` };
    } finally {
      clearTimeout(slow);
    }
    // The window moved on to another project meanwhile: this answer is not for it.
    if (this.editor !== ed || this.token !== token) return result.ok;
    if (result.ok) {
      this.savedVersion = Math.max(this.savedVersion, version);
      this.mustWrite = false;
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
      this.setStatus(SAVE_OK);
      this.hooks.saved(result, ed);
      return ed.version === version;
    }
    if (result.problem === 'closed') {
      this.setStatus(SAVE_OK);
      return false;
    }
    this.setStatus({ slow: false, problem: result.problem, message: result.message });
    // Try again in a while (a folder that comes back, space freed); every change tries too.
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.editor === ed && this.current.problem && this.current.problem !== 'changed') void this.flush();
    }, AUTOSAVE_RETRY_MS);
    return false;
  }

  /** Try again now (the Try again button), even when nothing changed since the failure. */
  retryNow(): Promise<boolean> {
    return this.flush();
  }

  /**
   * A write elsewhere landed (Save somewhere else): the project is on disk at its new path as it
   * was at `version` (when the dialog opened). Changes made since are written there next.
   */
  savedElsewhere(version: number): void {
    const ed = this.editor;
    if (!ed) return;
    this.savedVersion = Math.max(this.savedVersion, version);
    this.mustWrite = false;
    this.setStatus(SAVE_OK);
    this.report();
    this.changed();
  }

  private setStatus(next: SaveStatus): void {
    const was = this.current;
    if (was.slow === next.slow && was.problem === next.problem && was.message === next.message) return;
    this.current = next;
    this.hooks.status(next);
  }

  private report(): void {
    const u = this.unsaved;
    if (u === this.lastUnsaved) return;
    this.lastUnsaved = u;
    this.hooks.unsaved(u);
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.retry) clearTimeout(this.retry);
    this.timer = null;
    this.retry = null;
  }
}
