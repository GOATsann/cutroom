import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanFeedback, feedbackAbout, feedbackLink, feedbackText, FEEDBACK_FORM, FEEDBACK_TEMPLATE, MAX_FEEDBACK, MAX_FEEDBACK_LINK, MAX_FEEDBACK_LINK_WINDOWS } from '../../src/shared/feedback';
import { FEEDBACK_PROMPT, TOOLS, toolsFor, type ToolEnv } from '../../src/agent/tools';
import { enabledSkills, shippedSkills } from '../../src/agent/skills';
import { createMcpServer } from '../../src/agent/mcpServer';
import { groupToolCards } from '../../src/renderer/src/chatView';
import { reportOf } from '../../src/renderer/src/components/FeedbackCard';

/**
 * Feedback about Cutroom: the report's text (private things out, limits), the link to the issue form
 * (only that form, a length GitHub and Windows accept), write_feedback for the chat and for outside
 * agents, and its switch (Settings > Agents > Skills).
 */

/** In parts, so that no file here holds a home folder's path (e2e-hygiene.test.ts). */
const MAC = '/' + 'Users' + '/';
const report = { title: 'Copy the look of one title', happened: 'I made 14 titles & set each one by hand.\nThree times.', wanted: 'Give one look to all of them.', about: 'Cutroom 0.1.0, macOS, written with Claude in Cutroom' };
const root = join(__dirname, '..', '..');
const tool = TOOLS.find((t) => t.name === 'write_feedback')!;
const env = (extra: Partial<ToolEnv> = {}) => ({ author: () => ({ kind: 'agent', name: 'Codex' }), version: '0.1.0', ...extra }) as ToolEnv;
const run = async (args: Record<string, unknown>, e = env()) => {
  const r = await tool.run(args, e);
  return { isError: Boolean(r.isError), ...(JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>) } as Record<string, unknown> & { isError: boolean };
};

describe('the text of a report', () => {
  it('takes out paths, email addresses and keys, and keeps the rest as it was', () => {
    const c = (happened: string) => cleanFeedback({ happened }).happened;
    const f = '(a file on my computer)';
    expect(c('It said: no such file ' + MAC + 'ann/Movies/My\\ trip/a.mov, again.')).toBe(`It said: no such file ${f}, again.`);
    expect(c('"' + MAC + 'ann/Movies/My trip/a.mov" fails')).toBe(`"${f}" fails`);
    expect(c('C:\\Users\\ann\\clip.mp4 and \\\\nas\\ann\\b.mp4 and ~/Movies/x and file:///home/ann/y')).toBe(`${f} and ${f} and ${f} and ${f}`);
    expect(c("'C:" + MAC + "Ann Lee/clip.mp4' fails")).toBe(`'${f}' fails`);
    // Spaces without quotes, other roots, other writings of the same places.
    for (const path of [MAC + 'Anna Maria/Movies/my trip.mp4', '/Volumes/Anna SSD/day (1)/a.mov', MAC + "anna/Library/Mobile Documents/Anna's film/a.mov", MAC + 'anna.lee Smith/x/a.mov', 'C:' + MAC + 'Anna/a.mp4', '~anna/a/b.mov', 'FILE://' + MAC + 'anna/a/b.mov', '/System/Volumes/Data' + MAC + 'anna/a.mov', '/run/media/anna/a.mov', '/opt/anna/a.mov', '/srv/anna/a.mov', '//NAS/anna/a.mov', '/@Users/anna/a.mov'])
      expect(c(`It stops at ${path} every time`), path).toBe(`It stops at ${f} every time`);
    expect(c('at:' + MAC + 'anna/x')).toBe(`at:${f}`);
    for (const key of ['AKIAIOSFODNN7EXAMPLE', 'AIzaSyA1234567890abcdefghijklmnop', 'glpat-abcdefghijkl1234', 'hf_abcdefghijklmnop', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc_def', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', 'sk-@abcdefghijklmnop'])
      expect(c(`my ${key} here`), key).toBe('my (a key) here');
    expect(c('write ann.lee+x@mail.example.com or sk-ant-api03-abcdefghijklmnop')).toBe('write (an email address) or (a key)');
    // Not paths: a ratio, a fraction, words with a slash, an address on the web, a time.
    for (const same of ['a 9:16 video at 30/1.001 fps, cut and/or trim, 1/2 speed', 'see https://example.com/home/page', 'at 00:01:02 the text/caption moves', 'A/B test: C is best', 'it said "C:/ is full"', '"~/ is home"', "don't cut, it's fine"]) expect(c(same)).toBe(same);
  });

  it('never notifies a person on GitHub, hides nothing, and has limits', () => {
    expect(cleanFeedback({ happened: '@octocat and (@team/x) see a@b, @@@anna' }).happened).toBe('octocat and (team/x) see a@b, anna');
    expect(cleanFeedback({ happened: 'anna@@example.com' }).happened).toBe('(an email address)');
    // Blank letters and selectors could carry text nobody sees; rows of blank lines could push text out of view.
    expect(cleanFeedback({ happened: `a\u3164\u2800\ufe01\u{e0101}${'\u200d\u200c'.repeat(9)}b\n\u00a0\n\u00a0\n\u00a0\nc ❤️‍🔥` }).happened).toBe('ab\n\nc ❤️‍🔥');
    expect(cleanFeedback({ title: 'a\u202eb\u200b\u0007c\n  d' }).title).toBe('abc d');
    expect(cleanFeedback({ happened: 'one\r\n\r\n\r\n\r\ntwo  \nthree 👩‍👧' }).happened).toBe('one\n\ntwo\nthree 👩‍👧');
    const long = cleanFeedback({ title: 'x'.repeat(500), happened: '😀'.repeat(2000) });
    expect(long.title).toHaveLength(MAX_FEEDBACK.title);
    expect(long.happened.length).toBeLessThanOrEqual(MAX_FEEDBACK.happened);
    expect(() => encodeURIComponent(long.happened)).not.toThrow();
    for (const bad of [null, 7, 'x', { title: 3, happened: ['a'] }]) expect(cleanFeedback(bad)).toEqual({ title: '', happened: '', wanted: '', about: '' });
    // Hostile lengths and shapes take no time.
    const t0 = performance.now();
    for (const x of ['a.', ' ', 'a ', MAC + 'a ', '\\ ', '@', '-----BEGIN A-----', '~', "'/tmp/a"]) cleanFeedback({ title: x.repeat(100_000), happened: x.repeat(100_000), wanted: x.repeat(100_000) });
    expect(performance.now() - t0).toBeLessThan(3000);
    // Cleaning again changes nothing: the card and the link show the same words.
    const once = cleanFeedback({ ...report, happened: MAC + 'ann/a.mov @bob' });
    expect(cleanFeedback(once)).toEqual(once);
  });

  it('names the version, the system and who wrote it', () => {
    expect(feedbackAbout('0.1.0', 'darwin', 'Claude in Cutroom')).toBe('Cutroom 0.1.0, macOS, written with Claude in Cutroom');
    expect(feedbackAbout(undefined, 'win32', 'Codex')).toBe('Cutroom, Windows, written with Codex');
  });
});

describe('the link', () => {
  it('opens only the issue form, with each field of the form filled in', () => {
    const { url, whole } = feedbackLink(report, 'darwin');
    expect(whole).toBe(true);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(FEEDBACK_FORM);
    expect(Object.fromEntries(u.searchParams)).toEqual({ template: FEEDBACK_TEMPLATE, ...report });
    // The form in the repository has these fields.
    const form = readFileSync(join(root, '.github', 'ISSUE_TEMPLATE', FEEDBACK_TEMPLATE), 'utf8');
    for (const id of ['happened', 'wanted', 'about']) expect(form).toContain(`id: ${id}`);
    // Text that tries to add a field, or another address, stays text.
    const odd = new URL(feedbackLink({ ...report, title: 'x&labels=bug#y', happened: '&template=other.yml https://evil.example' }, 'darwin').url);
    expect([...odd.searchParams.keys()]).toEqual(['template', 'title', 'happened', 'wanted', 'about']);
    expect(odd.searchParams.get('template')).toBe(FEEDBACK_TEMPLATE);
    expect(odd.hash).toBe('');
  });

  it('stays short enough for the login page of GitHub and for Windows; else it has the title only', () => {
    const long = { ...report, happened: 'ọ́ '.repeat(500) };
    const { url, whole } = feedbackLink(long, 'darwin');
    expect(whole).toBe(false);
    expect(url.length).toBeLessThan(MAX_FEEDBACK_LINK_WINDOWS);
    expect(new URL(url).searchParams.get('title')).toBe(report.title);
    expect(new URL(url).searchParams.has('happened')).toBe(false);
    const middle = { ...report, happened: 'word '.repeat(290), wanted: 'word '.repeat(100) };
    expect(feedbackLink(middle, 'linux').whole).toBe(true);
    expect(feedbackLink(middle, 'linux').url.length).toBeLessThanOrEqual(MAX_FEEDBACK_LINK);
    expect(feedbackLink(middle, 'win32').whole).toBe(false);
    // The longest title of the widest letters still fits.
    expect(feedbackLink({ title: '👩'.repeat(50), happened: 'x'.repeat(1500), about: report.about }, 'win32').url.length).toBeLessThan(MAX_FEEDBACK_LINK_WINDOWS);
  });
});

describe('write_feedback', () => {
  it('gives the chat a report for its card, and an outside agent the text and the link; it posts nothing', async () => {
    const chat = await run(report, env({ feedbackCard: true }));
    expect(chat).toMatchObject({ isError: false, ok: true, posted: false, report: { title: report.title, happened: report.happened, wanted: report.wanted } });
    expect((chat.report as { about: string }).about).toMatch(/^Cutroom 0\.1\.0, .+, written with Claude in Cutroom$/);
    expect(chat.link).toBeUndefined();
    const out = await run({ ...report, about: 'Cutroom 9.9.9' });
    expect(out).toMatchObject({ ok: true, posted: false });
    expect(out.text).toMatch(/written with Codex$/);
    expect(out.text).not.toContain('9.9.9');
    const link = new URL(out.link as string);
    expect(link.origin + link.pathname).toBe(FEEDBACK_FORM);
    expect(out.text).toBe(feedbackText({ ...report, about: link.searchParams.get('about')! }));
    expect(out.next).toMatch(/never post it yourself/);
    // The person reads what goes out: no path in the text or the link.
    const cleaned = JSON.stringify(await run({ title: 'x', happened: 'It failed on ' + MAC + 'zoe/a.mov' }));
    expect(cleaned).not.toContain('zoe');
  });

  it('says what is wrong with a report that is empty or too long', async () => {
    expect(await run({ title: ' ', happened: 'x' })).toMatchObject({ isError: true, error: 'A report needs a title and what happened.' });
    expect((await run({ title: 'x', happened: 'a'.repeat(3000) })).error).toMatch(/happened may have 1500 characters/);
  });

  it('goes with its skill: turned off, no agent has it or hears of it', async () => {
    const off = enabledSkills(shippedSkills(), ['feedback']);
    expect(toolsFor(shippedSkills()).map((t) => t.name)).toContain('write_feedback');
    expect(toolsFor(off).map((t) => t.name)).not.toContain('write_feedback');
    expect(await run(report, env({ skills: () => off }))).toMatchObject({ isError: true, error: expect.stringContaining('off in Settings') });
    for (const [skills, on] of [[shippedSkills(), true], [off, false]] as const) {
      const server = createMcpServer(() => env({ skills: () => skills }), undefined, { feedback: on });
      const client = new Client({ name: 'codex', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names.includes('write_feedback')).toBe(on);
      expect(client.getInstructions()!.includes(FEEDBACK_PROMPT)).toBe(on);
      await client.close();
    }
  });

  it('its skill says the rules that keep it quiet, private and in the hands of the person', () => {
    const skill = shippedSkills().find((s) => s.name === 'feedback')!;
    for (const w of ['Do not offer', 'only after a yes', 'Never post it on your own', 'Names of files, folders and projects', 'security/advisories/new']) expect(skill.body, w).toContain(w);
  });
});

describe('the card', () => {
  it('reads the report from the answer, also with lines after it, and stands alone', () => {
    const answer = JSON.stringify({ ok: true, posted: false, report });
    expect(reportOf(answer)).toEqual(report);
    expect(reportOf(`${answer}\n[a line of Claude Code]`)).toEqual(report);
    for (const bad of [undefined, '', 'no', '{"ok":false}', '{"ok":true}', JSON.stringify({ ok: true, report: { title: 'x' } })]) expect(reportOf(bad)).toBeNull();
    const card = (id: string, name: string) => ({ kind: 'tool' as const, id, name, state: 'done' as const });
    expect(groupToolCards([card('a', 'write_feedback'), card('b', 'write_feedback'), card('c', 'api_docs'), card('d', 'api_docs')]).map((r) => r.kind)).toEqual(['item', 'item', 'group']);
  });
});
