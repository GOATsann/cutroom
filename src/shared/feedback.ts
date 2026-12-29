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

/** Characters a reader can't see: control and formatting ones, blank letters and variation selectors. New lines, tabs and the joiners of emoji and some scripts stay. */
const HIDDEN = /(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}\u115f\u1160\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0d\u{e0100}-\u{e01ef}]/gu;
/** A real emoji has at most two of these in a row. */
const JOINERS = /[\u200c\u200d\ufe0e\ufe0f]{3,}/g;
const EMAIL = /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g;
const KEYS = /-----BEGIN [^-\n]{1,60}-----[\s\S]*?(?:-----END [^-\n]{1,60}-----|$)|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|hf_|xox[abeprs]-)[A-Za-z0-9_-]{12,}|\bAKIA[A-Z0-9]{12,}|\bAIza[\w-]{20,}|\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g;

/**
 * Where a path on a computer starts: a home, disk or system folder, a drive letter, a network share,
 * "~/" or "file://". Not a web address, "and/or", "16:9" or "1/2".
 */
const PATH_START = /file:\/\/|(?<![\w.~/\\])~[\w.-]{0,64}[\\/]|(?<![\w/.\\])\/(?:System\/Volumes\/Data\/)?(?:Users|home|Volumes|media|mnt|root|run|private|tmp|var|opt|srv|Applications|Library)\/|(?<![A-Za-z0-9])[A-Za-z]:[\\/]|(?<![\w:\\/])(?:\\\\|\/\/)[\w.-]{1,64}[\\/]/gi;
const A_FILE = '(a file on my computer)';

/** The end of the path that starts at `from` (its first folder begins at `body`). Paths can have spaces: a quoted one goes whole, another goes on while a later word still has a slash, or up to its file type. */
function pathEnd(t: string, from: number, body: number): number {
  const quote = t[from - 1];
  if (quote === '"' || quote === "'" || quote === '`') {
    const close = t.indexOf(quote, body);
    const line = t.indexOf('\n', body);
    if (close > body && (line < 0 || close < line)) return close;
  }
  let end = body + /^(?:\\ |[^\s"`<>])*/.exec(t.slice(body))![0].length;
  for (;;) {
    const path = t.slice(from, end).replace(/[.,;:!?)'\]]+$/, '');
    // A path that ends in a file type is complete; a first folder with a dot in its name ("ann.lee") may go on.
    if (/\.[A-Za-z][A-Za-z0-9]{1,4}$/.test(path) && (path.match(/[\\/]+/g) ?? []).length >= 3) return from + path.length;
    const rest = t.slice(end, end + 300);
    const more = /^(?: [^\s\\/:"`<>]+){0,4} [^\s\\/:"`<>]*[\\/][^\s"`<>]*/.exec(rest) ?? /^(?: [^\s\\/:"`<>.,;]+){0,3} [^\s\\/:"`<>]*\.[A-Za-z][A-Za-z0-9]{1,4}(?!\w)/.exec(rest);
    if (!more) return from + path.length;
    end += more[0].length;
  }
}

function withoutPaths(t: string): string {
  let out = '';
  let at = 0;
  PATH_START.lastIndex = 0;
  for (let m = PATH_START.exec(t); m; m = PATH_START.exec(t)) {
    const body = m.index + m[0].length;
    // Only a root ("C:/ is full") says nothing about anyone.
    if (!t[body] || /[\s"'`<>]/.test(t[body])) continue;
    const end = Math.max(pathEnd(t, m.index, body), body);
    out += t.slice(at, m.index) + A_FILE;
    at = end;
    PATH_START.lastIndex = end;
  }
  return out + t.slice(at);
}

/** What never belongs in a public report, as far as we can recognize it; and "@name", which notifies whoever has that name on GitHub. */
function withoutPrivate(t: string): string {
  return withoutPaths(t.replace(/@{2,}/g, '@').replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, '$1')).replace(KEYS, '(a key)').replace(EMAIL, '(an email address)');
}

function clean(value: unknown, max: number, oneLine: boolean): string {
  let t = (typeof value === 'string' ? value : '').slice(0, max * 4).replace(/\r\n?/g, '\n').replace(HIDDEN, '').replace(JOINERS, '').replace(/[^\S\n]/g, ' ');
  // Taking one thing out can join two others: again, until nothing changes.
  for (let i = 0, before = ''; before !== t && i < 6; i += 1) {
    before = t;
    t = withoutPrivate(t);
  }
  t = oneLine ? t.replace(/\s+/g, ' ') : t.split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n');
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
