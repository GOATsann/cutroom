/**
 * Feedback about Cutroom, written by an agent (write_feedback) and posted by the person: a report
 * becomes a link to the filled-in issue form of Cutroom's own repository. Nothing here sends anything.
 * The tool, the chat's card and the main process all use this file, so the text the person reads is the
 * text the link carries.
 */

export const FEEDBACK_FORM = 'https://github.com/GOATsann/cutroom/issues/new';
export const FEEDBACK_TEMPLATE = 'agent_feedback.yml';
/** Security problems never go into a public issue. */
export const SECURITY_FORM = 'https://github.com/GOATsann/cutroom/security/advisories/new';

export const MAX_FEEDBACK = { title: 100, happened: 1500, wanted: 1000, about: 160 } as const;

/**
 * The longest link that carries the whole report. Someone who is not signed in to GitHub goes through
 * its login page, which encodes the link once more: 4,100 characters pass, 5,100 give an error page
 * (measured December 2026). Windows opens links of about 2,080 characters at most.
 */
export const MAX_FEEDBACK_LINK = 3500;
export const MAX_FEEDBACK_LINK_WINDOWS = 2000;

export interface FeedbackReport {
  title: string;
  /** What the person tried, and what was hard, wrong or missing. */
  happened: string;
  /** What they would like instead ('' when they did not say). */
  wanted: string;
  /** One line Cutroom writes: its version, the system, and who wrote the report. */
  about: string;
}

/** Control and invisible characters (text a reader can't see), but not new lines, tabs or the joiners of emoji and some scripts. */
const HIDDEN = /(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}]/gu;
/**
 * What never belongs in a public report: a path in someone's home folder (it has their user name), an
 * email address, and a key. The rest of a path can have spaces, so a quoted path goes as a whole.
 */
const PRIVATE: readonly (readonly [RegExp, string])[] = [
  [/(["'`])(?:file:\/\/|~[\\/]|\/(?:Users|home|Volumes|media|mnt|root|private|tmp|var)\/|[A-Za-z]:[\\/]|\\\\)[^"'`\n]*\1/g, '(a file on my computer)'],
  [/(?:file:\/\/\/?|(?<![\w/.:])(?:~[\\/]|\/(?:Users|home|Volumes|media|mnt|root|private|tmp|var)\/|[A-Za-z]:\\|\\\\))(?:\\ |[^\s"'`<>()])+/g, '(a file on my computer)'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '(an email address)'],
  [/\b(?:sk-|gh[pousr]_|github_pat_|xox[abpr]-)[A-Za-z0-9_-]{12,}/g, '(a key)'],
];

function clean(value: unknown, max: number, oneLine: boolean): string {
  let t = (typeof value === 'string' ? value : '').replace(/\r\n?/g, '\n').replace(HIDDEN, '');
  for (const [pattern, words] of PRIVATE) t = t.replace(pattern, words);
  // "@name" in an issue notifies whoever has that name on GitHub.
  t = t.replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, '$1');
  t = oneLine ? t.replace(/\s+/g, ' ') : t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  t = t.trim();
  // Cut between whole characters: half an emoji can't go into a link.
  return t.length > max ? `${t.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…` : t;
}

/** A report as it is shown and posted: short, readable, and without the private things we can recognize. */
export function cleanFeedback(raw: unknown): FeedbackReport {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof FeedbackReport, unknown>>;
  return {
    title: clean(r.title, MAX_FEEDBACK.title, true),
    happened: clean(r.happened, MAX_FEEDBACK.happened, false),
    wanted: clean(r.wanted, MAX_FEEDBACK.wanted, false),
    about: clean(r.about, MAX_FEEDBACK.about, true),
  };
}

/** Enough to post: a title, and what happened. */
export function feedbackReady(r: Pick<FeedbackReport, 'title' | 'happened'>): boolean {
  return Boolean(r.title.trim() && r.happened.trim());
}

/** "Cutroom 0.1.0, macOS, written with Claude in Cutroom". */
export function feedbackAbout(version: string | undefined, platform: string, agent: string): string {
  const system = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : 'another system';
  return clean(`Cutroom${version ? ` ${version}` : ''}, ${system}, written with ${agent}`, MAX_FEEDBACK.about, true);
}

/** The report as plain text, to copy. */
export function feedbackText(r: FeedbackReport): string {
  return [r.title, r.happened, ...(r.wanted ? [`What I would like: ${r.wanted}`] : []), r.about].join('\n\n');
}

/**
 * The link to the issue form. `whole` is false when the report is too long for a link: the form then opens
 * with the title only, and the person pastes the copied text.
 */
export function feedbackLink(report: unknown, platform: string): { url: string; whole: boolean } {
  const r = cleanFeedback(report);
  const link = (fields: Record<string, string>) => `${FEEDBACK_FORM}?${new URLSearchParams({ template: FEEDBACK_TEMPLATE, ...fields }).toString()}`;
  const url = link({ title: r.title, happened: r.happened, ...(r.wanted ? { wanted: r.wanted } : {}), about: r.about });
  if (url.length <= (platform === 'win32' ? MAX_FEEDBACK_LINK_WINDOWS : MAX_FEEDBACK_LINK)) return { url, whole: true };
  return { url: link({ title: r.title, about: r.about }), whole: false };
}
