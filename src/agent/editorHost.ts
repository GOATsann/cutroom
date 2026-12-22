import { CommandError, type Editor, type HistoryEntry } from '../core';
import type { MediaHost, ScriptCommit } from '../api/session';
import type { ViewInfo } from '../api/types';
import type { ProjectHost, ProjectSnapshot } from './service';

/** The refusal when a script read one project and another is open now. */
export const OTHER_PROJECT = 'A different project is open now than the one your script read (it was closed or another was opened). Call read_project again.';

/** Apply a finished script to an editor (one undo step) and its view changes. */
export function applyCommit(editor: Editor, view: ViewInfo, commit: ScriptCommit, projectId: string): HistoryEntry | null {
  if (commit.projectId !== projectId) throw new CommandError(OTHER_PROJECT);
  let entry: HistoryEntry | null = null;
  const body = commit.body;
  if (body.type !== 'batch' || body.commands.length > 0) {
    // The timeline the script started on, whatever is shown now.
    entry = editor.apply(body, { author: commit.author, baseVersion: commit.baseVersion, viaImport: commit.viaImport, ...(commit.timeline ? { timeline: commit.timeline } : {}) });
  }
  if (commit.view) {
    if (commit.view.timeline !== undefined) editor.switchTimeline(commit.view.timeline);
    if (commit.view.playhead !== undefined) view.playhead = commit.view.playhead;
    if (commit.view.marks) view.marks = { ...commit.view.marks };
    if (commit.view.selection) view.selection = [...commit.view.selection];
  }
  return entry;
}

/** A project held in memory by an Editor (tests, and the base of the headless host). */
export class EditorHost implements ProjectHost {
  view: ViewInfo = { playhead: 0, selection: [], marks: { in: null, out: null } };

  constructor(
    public editor: Editor,
    public projectPath: string | null = null,
    private readonly media: MediaHost | null = null,
    public projectId = 'p_test',
  ) {}

  async snapshot(): Promise<ProjectSnapshot> {
    return { file: this.editor.toFile(), view: structuredClone(this.view), projectPath: this.projectPath, projectId: this.projectId };
  }

  async commit(commit: ScriptCommit): Promise<HistoryEntry | null> {
    return applyCommit(this.editor, this.view, commit, this.projectId);
  }

  mediaHost(): MediaHost | null {
    return this.media;
  }
}
