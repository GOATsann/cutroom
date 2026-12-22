/**
 * Autosave's words and timing, shared by the main process (which sees why a
 * write failed) and the page (which shows it in the titlebar). The words follow docs/WORDING.md:
 * short, plain, and the fix comes with the problem.
 */
import type { SaveProblem } from './api';

export const SAVE_WORDS = {
  /** A short status while a write takes a while (shown only then). */
  saving: 'Saving…',
  readonly: "Can't save to this folder.",
  full: "Can't save: the disk is full.",
  changed: 'Another program changed this project file.',
  moved: 'The project file was moved or deleted.',
  other: "Can't save this project:",
  /** Opening a project another Cutroom window has open (its lock is held). */
  otherWindow: 'This project is open in another Cutroom window. Close it there, then open it here.',
  /** The action next to each problem. */
  actions: {
    readonly: 'Choose another folder…',
    full: 'Try again',
    changed: 'Save as a new file…',
    moved: 'Save as a new file…',
    other: 'Try again',
  } satisfies Record<SaveProblem, string>,
  /** Tooltips for the actions (what happens). */
  actionTips: {
    readonly: 'Pick a folder you can write to. The project moves there and keeps saving.',
    full: 'Free some space on the disk, then try again.',
    changed: 'Keep your version as a new project file. The other file stays as it is.',
    moved: 'Keep working on this project in a new file you choose.',
    other: 'Try to save again.',
  } satisfies Record<SaveProblem, string>,
} as const;

/**
 * Changes are written at most this long after the first one not on disk yet (and at once on blur,
 * switching project, closing and quitting), so even during constant edits about a second is the
 * most a crash can lose. Caption text being typed is kept as a draft as often.
 */
export const AUTOSAVE_DELAY_MS = 1000;
/** "Saving…" shows only when a write takes longer than this. */
export const SAVING_SHOWN_AFTER_MS = 600;
/** While saving fails, try again this often (the folder may come back). */
export const AUTOSAVE_RETRY_MS = 10_000;
