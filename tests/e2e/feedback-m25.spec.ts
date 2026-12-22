import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Editor, type Author } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { DO_OPEN_COMMENTS } from '../../src/shared/chat';
import { applyAsAgent, clickRulerAt, dismissToasts, doc, expect, fixture, launch, openPanel, openProjectViaMenu, pickOption, prompts, setTheme, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * Fixes from early feedback. One test per
 * item or small group; screenshots in screenshots/m25-*.png, dark and light.
 */

const USER: Author = { kind: 'user', name: 'You' };

/** A saved project: one 8 s video clip (with sound) at 0, and a caption track with two captions. */
async function makeProject(dir: string, opts: { comments?: boolean; hdr?: boolean } = {}): Promise<string> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  copyFileSync(fixture, video);
  const ed = new Editor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const c = ed.doc.tracks.find((t) => t.kind === 'captions')!;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 240 } });
  run({ type: 'addClip', clip: { id: 't1', trackId: c.id, mediaId: null, text: 'Hello there', start: 0, in: 0, out: 45 } });
  run({ type: 'addClip', clip: { id: 't2', trackId: c.id, mediaId: null, text: 'Second *line*', start: 60, in: 0, out: 30 } });
  if (opts.comments) run({ type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 30, text: 'Make this part brighter' } });
  if (opts.hdr) {
    // An HDR file in Media, not on the timeline.
    const hdr = join(dir, 'media', 'hdr.mp4');
    copyFileSync(fixture, hdr);
    run({ type: 'addMedia', media: { id: 'm2', path: hdr, name: 'hdr.mp4', kind: 'video', probe: { durationSec: 8, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30, hdr: true }, proxy: null } });
  }
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

async function openProject(name: string, opts: { comments?: boolean; hdr?: boolean; env?: Record<string, string> } = {}) {
  const projectPath = await makeProject(join(tmpDir, `m25-${name}`), opts);
  const launched = await launch(`m25-${name}`, 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1', ...(opts.env ?? {}) } });
  await stubDialogs(launched.app, { open: [projectPath], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(3);
  await dismissToasts(launched.page);
  return { ...launched, projectPath };
}

test('1. the chat column is open by default at every width, and your choice is remembered', async () => {
  const { app, page } = await launch('m25-chat-default', 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  await expect(page.getByTestId('chat-panel')).toBeVisible();
  for (const [w, h] of [
    [1000, 700],
    [1280, 800],
    [1440, 900],
  ]) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(size[0], size[1]), [w, h]);
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(w);
    await expect(page.getByTestId('chat-panel')).toBeVisible();
    // Nothing runs off the window: every pane fits side by side.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const chat = (await page.getByTestId('chat-panel').boundingBox())!;
    expect(chat.x + chat.width).toBeLessThanOrEqual(w);
    expect(chat.width).toBeGreaterThanOrEqual(270);
    // The rail sits right of the chat, inside the window.
    const rail = (await page.getByTestId('rail').boundingBox())!;
    expect(chat.x + chat.width).toBeLessThanOrEqual(rail.x + 0.5);
    expect(rail.x + rail.width).toBeLessThanOrEqual(w + 0.5);
    await shot(page, `m25-01-chat-default-${w}`);
  }
  // Closed once: it stays closed after a restart.
  await page.getByTestId('chat-close').click();
  await expect(page.getByTestId('chat-panel')).toHaveCount(0);
  await app.close();
  const again = await launch('m25-chat-default', 'e2e', { chat: 'open', keepData: true, env: { CUTROOM_CHAT_MOCK: '1' } });
  await expect(again.page.getByTestId('timeline')).toBeVisible();
  await expect(again.page.getByTestId('chat-panel')).toHaveCount(0);
  await again.page.getByTestId('rail-chat').click();
  await expect(again.page.getByTestId('chat-panel')).toBeVisible();
  await again.app.close();
});

test('2. video clips show a filmstrip (sized for the zoom) and their sound in a lower band; audio clips keep their waveform', async () => {
  const { app, page, errors } = await openProject('filmstrip');
  await setTheme(page, 'dark');
  // Detach the sound to an audio track too, so both kinds of waveform show.
  const video = page.locator('[data-testid=clip][data-clip-id=c1]');
  await video.click({ button: 'right' });
  await page.getByTestId('clip-menu-detach-audio').click();
  await page.keyboard.press('ControlOrMeta+z'); // back to a video clip with its own sound
  const strip = video.getByTestId('filmstrip');
  await expect(strip).toHaveCount(1);
  await expect.poll(() => strip.locator('img').count(), { timeout: 30_000 }).toBeGreaterThan(3);
  // Pictures fill the clip's height above the sound band; the band has the waveform.
  const band = video.locator('[data-testid=waveform][data-band=true]');
  await expect(band).toHaveCount(1, { timeout: 30_000 });
  const clipBox = (await video.boundingBox())!;
  const img = (await strip.locator('img').first().boundingBox())!;
  const bandBox = (await band.boundingBox())!;
  expect(img.y + img.height).toBeLessThanOrEqual(bandBox.y + 1);
  expect(bandBox.y + bandBox.height).toBeLessThanOrEqual(clipBox.y + clipBox.height + 0.5);
  // Every tile shows a decoded picture.
  await expect.poll(() => strip.locator('img').evaluateAll((els) => els.every((e) => (e as HTMLImageElement).naturalWidth > 0))).toBe(true);
  await shot(page, 'm25-02-filmstrip-dark');

  // Filmstrips wait in a queue of their own, one at a time, and a
  // spacing the page lets go of stops: it never runs, and it can be asked for again later.
  // (a wider spacing of a file that already has a closer strip is cut from it at
  // once, so this uses a file with no strips yet: imported to Media, not on the timeline.)
  await stubDialogs(app, { open: [join(fixture, '..', 'bars-360p-3s.mp4')] });
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  const path = (await doc(page)).media.find((m) => m.name.startsWith('bars'))!.path;
  const result = await page.evaluate(async (p) => {
    // A full pass of the bars file (no strips yet), then a closer one that waits behind it.
    const first = window.cutroom.thumbnails(p, 0.5);
    const second = window.cutroom.thumbnails(p, 0.25);
    await new Promise((r) => setTimeout(r, 30)); // (both requests are queued by now)
    await window.cutroom.releaseThumbnails(p, 0.25);
    const [a, b] = await Promise.all([first, second]);
    const again = await window.cutroom.thumbnails(p, 0.25);
    return { a: a?.frames.length ?? 0, b: b === null, again: again?.frames.length ?? 0 };
  }, path);
  expect(result).toEqual({ a: 6, b: true, again: 12 });

  // Zoom in: the filmstrip asks for closer frames once the zoom settles, and only draws visible tiles.
  const before = Number(await strip.getAttribute('data-interval'));
  for (let i = 0; i < 6; i += 1) await page.getByRole('button', { name: /Zoom in/ }).click();
  await expect.poll(async () => Number(await strip.getAttribute('data-interval')), { timeout: 30_000 }).toBeLessThan(before);
  // Neighbouring tiles now show different moments (closer frames).
  await expect.poll(() => strip.locator('img').evaluateAll((els) => new Set(els.map((e) => (e as HTMLImageElement).src)).size)).toBeGreaterThan(2);
  const scrollW = await page.getByTestId('timeline-scroll').evaluate((el) => el.clientWidth);
  const tiles = Number(await strip.getAttribute('data-tiles'));
  const tileW = (await strip.locator('img').first().boundingBox())!.width;
  // Visible tiles only, plus the margin drawn past each side of the view (800 px each side).
  expect(tiles * tileW).toBeLessThan(scrollW + 2 * 800 + 2 * tileW);

  // A detached sound clip on an audio track draws its waveform over the whole clip.
  await page.getByTestId('fit').click();
  await video.click({ button: 'right' });
  await page.getByTestId('clip-menu-detach-audio').click();
  const sound = page.locator('[data-testid=track][data-track-kind=audio] [data-testid=clip]').first();
  await expect(sound.getByTestId('waveform')).toHaveCount(1, { timeout: 30_000 });
  await expect(video.locator('[data-testid=waveform]')).toHaveCount(0); // its sound is on the audio track now
  await shot(page, 'm25-02b-waveforms-dark');
  await setTheme(page, 'light');
  await shot(page, 'm25-02c-waveforms-light');
  expect(errors).toEqual([]);
});

test('6, 7, 25, 26, 17. chat: Do open comments in comment yellow, first-person requests, no undo hint, a centred send arrow', async () => {
  const { app, page, errors } = await openProject('chatlook', { comments: true });
  await setTheme(page, 'dark');
  const doComments = page.getByTestId('chat-do-comments');
  await expect(doComments).toBeVisible();
  // The button wears the comment yellow (the same family as the comment pins and highlights).
  const colours = () =>
    page.evaluate(() => {
      const b = document.querySelector('[data-testid=chat-do-comments]')!;
      const probe = document.createElement('span');
      probe.style.color = 'var(--comment-ink)';
      document.body.appendChild(probe);
      const ink = getComputedStyle(probe).color;
      probe.remove();
      return { same: getComputedStyle(b).color === ink, cls: b.className };
    });
  expect((await colours()).cls).toContain('comment-action');
  // (Polled: the theme change animates colours for a moment.)
  await expect.poll(async () => (await colours()).same).toBe(true);
  // No "each edit lands as one undo step" note in the panel any more.
  await expect(page.getByTestId('chat-panel')).not.toContainText('undo step');
  // The send arrow sits exactly in the middle of its circle.
  await page.getByTestId('chat-input').fill('Hello');
  const send = (await page.getByTestId('chat-send').boundingBox())!;
  const arrow = (await page.getByTestId('chat-send').locator('svg').boundingBox())!;
  expect(Math.abs(arrow.x + arrow.width / 2 - (send.x + send.width / 2))).toBeLessThanOrEqual(0.5);
  expect(Math.abs(arrow.y + arrow.height / 2 - (send.y + send.height / 2))).toBeLessThanOrEqual(0.5);
  await expect(page.getByTestId('chat-send')).toHaveAttribute('title', 'Send (Enter)');
  await page.getByTestId('chat-input').focus();
  await shot(page, 'm25-06-chat-composer-dark');
  await page.locator('.composer').screenshot({ path: join(tmpDir, '..', '..', '..', 'screenshots', 'm25-26-composer-closeup-dark.png') });
  // Do open comments sends a request in the first person.
  await page.getByTestId('chat-input').fill('');
  await doComments.click();
  await expect(page.getByTestId('chat-agent').last()).toContainText('Here is what I would do');
  await expect(page.getByTestId('chat-confirm-comments')).toBeVisible();
  const calls = await app.evaluate(() => (globalThis as { __cutroomChatMockCalls?: { prompt: string }[] }).__cutroomChatMockCalls ?? []);
  const sent = calls.at(-1)!.prompt;
  expect(sent).toContain('Please look at the open comments');
  expect(sent).toContain('the project file (I may not have written it');
  expect(sent).not.toMatch(/\bthe user\b|\bthey ask\b/i);
  expect(DO_OPEN_COMMENTS).toMatch(/^Please do my open comments/);
  await setTheme(page, 'light');
  await shot(page, 'm25-06b-chat-comments-light');
  expect(errors).toEqual([]);
});

test('8. Markdown in chat messages: headings, lists, code, tables and safe links; raw HTML stays text', async () => {
  const { app, page, errors } = await openProject('markdown');
  await setTheme(page, 'dark');
  const text = [
    '# Plan',
    'Some **bold**, *italic* and `code`.',
    '',
    '- one',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '| Clip | Length |',
    '|---|---:|',
    '| talk | 8 s |',
    '',
    '```',
    'const x = 1;',
    '```',
    '',
    '[the docs](https://example.com/docs) and [bad](javascript:alert(1)) and <img src=x onerror="window.__pwned=1"> <b>not bold</b>',
  ].join('\n');
  // Your own message is rendered the same way (the mock answers with a caption edit).
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-input').press('Enter');
  const bubble = page.getByTestId('chat-user').last();
  await expect(bubble.locator('h1')).toHaveText('Plan');
  await expect(bubble.locator('strong').first()).toHaveText('bold');
  await expect(bubble.locator('em').first()).toHaveText('italic');
  await expect(bubble.locator('code').first()).toHaveText('code');
  await expect(bubble.locator('ul > li')).toHaveCount(2);
  await expect(bubble.locator('ol > li')).toHaveCount(2);
  await expect(bubble.locator('table td')).toHaveCount(2);
  await expect(bubble.locator('pre code')).toHaveText('const x = 1;');
  // Raw HTML is shown as text, never parsed; only http(s) links become links.
  await expect(bubble.locator('img')).toHaveCount(0);
  await expect(bubble.locator('b')).toHaveCount(0);
  await expect(bubble).toContainText('<b>not bold</b>');
  await expect(bubble.locator('a')).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  // A link opens in the system browser only on click (recorded in test runs), and the page stays put.
  const url = page.url();
  await bubble.locator('a').click();
  expect(page.url()).toBe(url);
  await expect.poll(() => app.evaluate(() => (globalThis as { __cutroomOpenedLinks?: string[] }).__cutroomOpenedLinks ?? [])).toEqual(['https://example.com/docs']);
  // The page cannot ask the main process to open anything but http(s).
  expect(await page.evaluate(() => window.cutroom.openExternal('file:///etc/hosts'))).toBe(false);
  expect(await page.evaluate(() => window.cutroom.openExternal('javascript:alert(1)'))).toBe(false);
  // Claude's text is rendered too (the mock's answer to "brighter" has bold and a list).
  // (Wait for the first turn to end: a message sent while Claude works stays in the box.)
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  await page.getByTestId('chat-input').fill('Make the intro brighter');
  await page.getByTestId('chat-input').press('Enter');
  const answer = page.getByTestId('chat-agent').last();
  await expect(answer.locator('strong')).toHaveText('Brighter intro');
  await expect(answer.locator('li')).toHaveCount(2);
  await shot(page, 'm25-08-markdown-dark');
  await setTheme(page, 'light');
  await shot(page, 'm25-08b-markdown-light');

  // Wide code and tables stay inside the bubble (they scroll there), at 1000 px too.
  await expect(page.getByTestId('chat-status')).toHaveText('Idle');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1000, 700));
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1000);
  const wide = ['```', `const result = someVeryLongFunctionName(${'argument, '.repeat(20)}last);`, '```', '', `| ${'Heading |'.repeat(12)}`, `|${'---|'.repeat(12)}`, `| ${'averyveryverylongcell |'.repeat(12)}`].join('\n');
  await page.getByTestId('chat-input').fill(wide);
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');
  const fit = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid=chat-messages]')!.getBoundingClientRect();
    const users = document.querySelectorAll('[data-testid=chat-user]');
    const bubble = users[users.length - 1].querySelector('.bubble')!;
    const b = bubble.getBoundingClientRect();
    const pre = bubble.querySelector('pre')!;
    const table = bubble.querySelector('table')!;
    return {
      inside: b.left >= panel.left - 0.5 && b.right <= panel.right + 0.5,
      preScrolls: pre.scrollWidth > pre.clientWidth && pre.getBoundingClientRect().right <= b.right + 0.5,
      tableScrolls: table.scrollWidth > table.clientWidth && table.getBoundingClientRect().right <= b.right + 0.5,
    };
  });
  expect(fit).toEqual({ inside: true, preScrolls: true, tableScrolls: true });
  await shot(page, 'm25-08c-wide-bubble-1000');
  expect(errors).toEqual([]);
});

test('9. a resolved comment in History jumps back to its clip, or to its saved time when the clip is gone', async () => {
  const { page, errors } = await openProject('resolved', { comments: true });
  await setTheme(page, 'dark');
  // Resolve the comment (at clip frame 30), then move the playhead away.
  await openPanel(page, 'comments');
  await page.getByTestId('comment-card').first().getByRole('button', { name: 'Resolve' }).click();
  await openPanel(page, 'history');
  const row = page.getByTestId('archived-comment').first();
  await expect(row).toHaveAttribute('data-reason', 'resolved');
  await expect(row.getByTestId('archived-reason')).toHaveText('Resolved');
  await page.keyboard.press('Home');
  await row.click();
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-frame', '30');
  await expect(page.locator('[data-testid=clip][data-clip-id=c1]')).toHaveAttribute('aria-selected', 'true');
  await shot(page, 'm25-09-resolved-comment-dark');
  // Delete the clip: the comment's saved time still takes you there.
  await page.locator('[data-testid=clip][data-clip-id=c1]').click({ button: 'right' });
  await page.getByTestId('clip-menu-delete').click();
  await page.keyboard.press('Home');
  await row.click();
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-frame', '30');
  const d = await doc(page);
  expect((d.archivedComments[0] as { timelineAt?: number }).timelineAt).toBe(30);
  await setTheme(page, 'light');
  await shot(page, 'm25-09b-resolved-comment-light');
  expect(errors).toEqual([]);
});

test('10. toasts: at most three, the rest fold into "+N more"; long text stays inside its box; a video clip never goes onto an audio track', async () => {
  const { app, page, errors } = await openProject('toasts');
  await setTheme(page, 'dark');
  // Five messages: three show, "+2 more" opens the rest. (They stay while the test looks at them.)
  await page.evaluate(() => ((window as unknown as { __cutroomHoldToasts?: boolean }).__cutroomHoldToasts = true));
  for (let i = 1; i <= 5; i += 1) {
    await page.keyboard.press('Home');
    await page.locator('[data-testid=clip][data-clip-id=c1]').click({ button: 'right', position: { x: 40 + i * 100, y: 20 } });
    await page.getByTestId('clip-menu-copy-timecode').click();
  }
  const toasts = page.getByTestId('toast');
  // Folded: the newest show in full (none cut under the pill or the tray's edge), at most three,
  // and "+N more" counts every one that is not shown. At 1440 x 900 all three fit.
  const folded = async (total: number) => {
    // (Measured once the toasts have finished rising into place.)
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
    const state = await page.evaluate(() => {
      const list = document.querySelector('.toast-list')!.getBoundingClientRect();
      const tray = document.querySelector('.tl-footer')!.getBoundingClientRect();
      const pill = document.querySelector('[data-testid=toast-more]')?.getBoundingClientRect();
      const items = [...document.querySelectorAll('[data-testid=toast]')].map((t) => t.getBoundingClientRect());
      const whole = items.every((r) => r.top >= list.top - 0.5 && r.bottom <= list.bottom + 0.5 && r.top >= tray.top - 0.5 && r.bottom <= tray.bottom + 0.5);
      const clear = !pill || items.every((r) => r.right <= pill.left + 0.5 || r.left >= pill.right - 0.5 || r.bottom <= pill.top + 0.5 || r.top >= pill.bottom - 0.5);
      return { shown: items.length, whole, clear, more: document.querySelector('[data-testid=toast-more]')?.textContent ?? null };
    });
    expect(state.whole).toBe(true);
    expect(state.clear).toBe(true);
    expect(state.shown).toBeLessThanOrEqual(3);
    expect(state.more).toBe(total > state.shown ? `+${total - state.shown} more` : null);
    return state.shown;
  };
  expect(await folded(5)).toBe(3);
  await shot(page, 'm25-10e-toasts-folded-1440-dark');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1000, 700));
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1000);
  await expect.poll(async () => (await folded(5)) >= 1).toBe(true);
  await shot(page, 'm25-10f-toasts-folded-1000-dark');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1440, 900));
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1440);
  await expect(page.getByTestId('toast-more')).toHaveText('+2 more');
  // The tray floats over the lanes: they keep their full height while toasts show.
  const lanesH = () => page.getByTestId('timeline-scroll').evaluate((el) => el.clientHeight);
  const withToasts = await lanesH();
  await page.getByTestId('toast-more').click();
  await expect(toasts).toHaveCount(5);
  // Opened, the tray is at most 40% of the timeline pane (it scrolls inside).
  const pane = (await page.getByTestId('timeline').boundingBox())!;
  const tray = (await page.locator('.tl-footer').boundingBox())!;
  expect(tray.height).toBeLessThanOrEqual(pane.height * 0.4 + 1);
  await shot(page, 'm25-10d-toasts-expanded-dark');
  // Once the extra toasts are gone, the tray folds again: new toasts later start folded.
  await toasts.first().getByTestId('toast-close').click();
  await toasts.first().getByTestId('toast-close').click();
  await expect(page.getByTestId('toast-more')).toHaveCount(0);
  await page.locator('[data-testid=clip][data-clip-id=c1]').click({ button: 'right', position: { x: 700, y: 20 } });
  await page.getByTestId('clip-menu-copy-timecode').click();
  await expect(page.getByTestId('toast-more')).toHaveText('+1 more');
  await expect(toasts).toHaveCount(3);
  await dismissToasts(page);
  expect(await lanesH()).toBe(withToasts);

  // Dragging the video clip onto the audio track is refused up front: the audio lane never lights up,
  // the clip stays on its video track, and nothing is changed.
  const video = page.locator('[data-testid=clip][data-clip-id=c1]');
  const audioLane = page.locator('[data-testid=track][data-track-kind=audio] .lane');
  const box = (await video.boundingBox())!;
  const laneBox = (await audioLane.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 70, laneBox.y + laneBox.height / 2, { steps: 6 });
  await expect(audioLane).not.toHaveClass(/drop-ok/);
  await expect(page.locator('[data-testid=track][data-track-kind=video] .lane')).toHaveClass(/drop-ok/);
  await expect(page.locator('[data-testid=track][data-track-kind=audio] [data-testid=clip]')).toHaveCount(0);
  await shot(page, 'm25-10-drag-refused-dark');
  await page.mouse.up();
  const d = await doc(page);
  expect(d.clips.find((c) => c.id === 'c1')!.trackId).toBe(d.tracks.find((t) => t.kind === 'video')!.id);
  await expect(page.getByTestId('toast').filter({ hasText: 'picture settings' })).toHaveCount(0);
  // If it ever happens (here: an agent asks), the message is plain and says what to do.
  const audioTrack = d.tracks.find((t) => t.kind === 'audio')!.id;
  const refused = await page.evaluate(
    (t) => {
      const api = (window as unknown as { __cutroom: { version: number; applyAsAgent: (b: unknown, a: unknown, v: number) => unknown } }).__cutroom;
      try {
        api.applyAsAgent({ type: 'moveClip', clipId: 'c1', trackId: t, start: 0 }, { name: 'Claude' }, api.version);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
    audioTrack,
  );
  expect(refused).toBe('Video clips go on video tracks. To use only the audio, right-click the clip and choose Separate audio.');

  // Long messages wrap inside their toasts (nothing runs past the box edges); the same message
  // three times shows once (it does not stack up).
  await page.keyboard.press('Escape');
  for (let i = 0; i < 3; i += 1) {
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Delete');
  }
  await expect(page.getByTestId('toast').filter({ hasText: 'Select a clip first' })).toHaveCount(1);
  await page.keyboard.press('s'); // playhead at 0: nothing to split, another message
  await expect(page.getByTestId('toast')).toHaveCount(2);
  for (const el of await page.getByTestId('toast').all()) {
    const fits = await el.evaluate((t) => {
      const r = t.getBoundingClientRect();
      const x = t.querySelector('.toast-text')!.getBoundingClientRect();
      return x.top >= r.top && x.bottom <= r.bottom && x.right <= r.right && t.scrollHeight <= t.clientHeight + 1;
    });
    expect(fits).toBe(true);
  }
  // Consistent padding: every toast has the same inner spacing, and taller ones only grow.
  const pads = await page.getByTestId('toast').evaluateAll((els) => els.map((e) => getComputedStyle(e).padding));
  expect(new Set(pads).size).toBe(1);
  await shot(page, 'm25-10b-toasts-dark');
  await setTheme(page, 'light');
  await shot(page, 'm25-10c-toasts-light');
  expect(errors).toEqual([]);
});

test('11. "make the intro brighter" from the chat is a range edit ON the clip (no split), a band by Claude', async () => {
  const { app, page, errors } = await openProject('layers');
  await setTheme(page, 'dark');
  const before = await doc(page);
  await page.getByTestId('chat-input').fill('Make the intro brighter');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toContainText('Brighter intro');
  const after = await doc(page);
  // No new track and no split: the edit is on the first 3 seconds of the clip, the rest is untouched.
  expect(after.tracks.length).toBe(before.tracks.length);
  expect(after.clips.length).toBe(before.clips.length);
  const clip = after.clips.find((c) => c.id === 'c1')! as (typeof after.clips)[number] & { rangeEdits?: { edit: string; from: number; to: number; adjust?: { exposure: number }; by: { name: string } }[] };
  expect(clip.adjust).toBeUndefined();
  expect(clip.rangeEdits).toEqual([expect.objectContaining({ edit: 'look', from: clip.in, to: clip.in + 90, adjust: expect.objectContaining({ exposure: 0.4 }), by: expect.objectContaining({ name: 'Claude' }) })]);
  const band = page.locator('[data-testid=clip][data-clip-id=c1] [data-testid=part-band][data-edit=look]');
  await expect(band).toHaveAttribute('data-by', 'Claude');
  await expect(band).toHaveClass(/\bagent\b/);
  await shot(page, 'm25-11-layer-dark');
  await setTheme(page, 'light');
  await shot(page, 'm25-11b-layer-light');

  // A card acts only on its own project. Here it can undo its edit...
  const card = page.getByTestId('tool-card').filter({ has: page.getByTestId('tool-undo') }).last();
  await expect(card.getByTestId('tool-undo')).toBeEnabled();
  await expect(card.getByTestId('tool-show')).toBeEnabled();
  // ...but after another project is opened (whose history has the same version numbers), never there.
  const other = await makeProject(join(tmpDir, 'm25-layers-other'));
  const otherBefore = await (async () => {
    await stubDialogs(app, { open: [other], trustAnswer: 0 });
    await openProjectViaMenu(page);
    await expect(page.getByTestId('clip')).toHaveCount(3);
    // (Both projects have three clips now that the edit needs no split: wait for the other one's media.)
    await expect.poll(async () => (await doc(page)).media[0]?.path ?? '').toContain('m25-layers-other');
    return doc(page);
  })();
  // (the other project has no chat of its own, so it opened with a new chat; pick the earlier
  // chat from the list to see that card in this project.)
  await expect(page.getByTestId('tool-card')).toHaveCount(0);
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-resume').filter({ hasText: 'Make the intro brighter' }).click();
  await expect(card.getByTestId('tool-undo')).toBeDisabled();
  await expect(card.getByTestId('tool-show')).toBeDisabled();
  // A change in this project that reaches the same version number as the card's edit.
  await page.locator('[data-testid=clip][data-clip-id=c1]').click({ button: 'right' });
  await page.getByTestId('clip-menu-fade-in').click();
  await page.locator('[data-testid=clip][data-clip-id=c1]').click({ button: 'right' });
  await page.getByTestId('clip-menu-fade-out').click();
  await expect(card.getByTestId('tool-undo')).toBeDisabled();
  expect((await doc(page)).clips.find((c) => c.id === 'c1')!.transitionIn).toBeTruthy();
  expect(otherBefore.clips.some((c) => (c as { rangeEdits?: unknown[] }).rangeEdits)).toBe(false);
  await shot(page, 'm25-11c-card-other-project-light');
  expect(errors).toEqual([]);
});

test('16, 18. chat history: our menu, first message and date per row, a separate copy item; resuming shows earlier messages', async () => {
  const { page, errors } = await openProject('history');
  await setTheme(page, 'dark');
  // The copy item is disabled (one line, not spilling into the next row) before the first message.
  await page.getByTestId('chat-sessions').click();
  const copy = page.getByTestId('chat-copy-resume');
  await expect(copy).toBeDisabled();
  const copyBox = (await copy.boundingBox())!;
  const newBox = (await page.getByTestId('chat-new').boundingBox())!;
  expect(copyBox.y).toBeGreaterThanOrEqual(newBox.y + newBox.height - 0.5);
  const fitsRow = await copy.evaluate((el) => el.scrollHeight <= el.clientHeight + 1);
  expect(fitsRow).toBe(true);
  await page.keyboard.press('Escape');

  // Two chats.
  await page.getByTestId('chat-input').fill('First chat: add a caption at the start please');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-new').click();
  await expect(page.getByTestId('chat-user')).toHaveCount(0);
  await page.getByTestId('chat-input').fill('Second chat');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');

  // The menu: our component (not native), no "Resume:" prefix, the first message on one line and a date.
  await page.getByTestId('chat-sessions').click();
  const menu = page.getByRole('menu', { name: 'Chats' });
  await expect(menu).toBeVisible();
  await expect(menu.locator('.menu-section')).toHaveText('Earlier chats');
  const rows = page.getByTestId('chat-resume');
  await expect(rows).toHaveCount(1);
  // (a chat is listed by its name, a short name made from its first message.)
  await expect(rows.first().locator('.menu-label')).toHaveText('First chat');
  await expect(rows.first().locator('.menu-detail')).toHaveText('just now');
  await expect(menu).not.toContainText('Resume:');
  await expect(page.getByTestId('chat-copy-resume')).toBeEnabled();
  await expect(page.getByTestId('chat-copy-resume')).toHaveText('Copy command to resume in Claude Code');
  await shot(page, 'm25-16-chat-history-dark');
  await setTheme(page, 'light').catch(() => undefined);
  await page.getByTestId('chat-sessions').click();
  await shot(page, 'm25-16b-chat-history-light');
  // Resuming fills the panel with that chat's earlier messages, tool cards included.
  await page.getByTestId('chat-resume').first().click();
  await expect(page.getByTestId('chat-user')).toHaveCount(1);
  await expect(page.getByTestId('chat-user')).toContainText('First chat: add a caption at the start please');
  await expect(page.getByTestId('chat-user')).toContainText('Playhead 00:00:00:00'); // its context chips come back too
  await expect(page.getByTestId('chat-user')).not.toContainText('cutroom-context');
  // Every card of that chat comes back, each finished, none merged with another.
  const replayed = page.getByTestId('tool-card');
  await expect(replayed).toHaveCount(2);
  await expect(replayed.nth(0).getByTestId('tool-label')).toHaveText('Read the project');
  await expect(replayed.nth(1).getByTestId('tool-label')).toHaveText(/^Edited the timeline · \d+ changes?$/);
  for (const c of await replayed.all()) await expect(c).toHaveAttribute('data-state', 'done');
  // Same project, made by this chat's Claude: its Undo all still works (later edits are checked on click).
  await expect(replayed.nth(1).getByTestId('tool-undo')).toBeEnabled();
  await expect(page.getByTestId('chat-agent').last()).toHaveText('Done: the caption is on the timeline.');
  await shot(page, 'm25-18-chat-resumed-light');
  expect(errors).toEqual([]);
});

test('19, 21, 22. selects are ours and keyboard-driven; captions export choice; HDR only when there is HDR', async () => {
  const { app, page, errors } = await openProject('export');
  await setTheme(page, 'dark');
  // No native select anywhere in the app's own UI.
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  expect(await page.locator('select').count()).toBe(0);
  // The export redesign: the row's label is "Captions"; the select keeps its full name.
  await expect(page.getByTestId('export-dialog')).toContainText('Captions');
  await expect(page.getByTestId('export-captions')).toHaveAttribute('title', 'Captions in the export');
  await expect(page.getByTestId('export-captions')).toHaveAttribute('data-value', 'video');
  await expect(page.getByTestId('export-captions-hint')).toHaveText('Captions become part of the picture. Choose Off if you will add captions on the platform instead.');
  // No HDR clips: the dynamic range starts at SDR, and nothing is said about converting.
  await expect(page.getByTestId('export-range-sdr')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('export-range-hint')).not.toContainText('converted');
  // Keyboard: open with Enter, move with the arrows, pick with Enter; Escape closes only the list.
  await page.getByTestId('export-captions').focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('listbox', { name: 'Captions in the export' });
  await expect(list).toBeVisible();
  await expect(list.getByRole('option')).toHaveCount(4);
  await shot(page, 'm25-21-export-captions-dark');
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('export-captions')).toHaveAttribute('data-value', 'srt');
  await expect(page.getByTestId('export-captions-hint')).toContainText('.srt');
  await pickOption(page, 'export-fps', 25);
  // Export with "As a subtitle file": an .srt lands next to the video, with the captions in order.
  const out = join(tmpDir, 'm25-export-out', 'Talk.mp4');
  const srtFile = join(tmpDir, 'm25-export-out', 'Talk.srt');
  rmSync(join(tmpDir, 'm25-export-out'), { recursive: true, force: true });
  mkdirSync(join(tmpDir, 'm25-export-out'), { recursive: true });
  // An .srt already there is only replaced after you say so. Cancel keeps it, and nothing is exported.
  writeFileSync(srtFile, 'OLD');
  await stubDialogs(app, { save: out, trustAnswer: 1 });
  await page.getByTestId('export-start').click();
  await expect.poll(() => prompts(app)).toContainEqual(expect.stringContaining('"Talk.srt" already exists next to the video'));
  await expect(page.getByTestId('export-starting')).toHaveCount(0);
  expect(readFileSync(srtFile, 'utf8')).toBe('OLD');
  expect(existsSync(out)).toBe(false);
  await stubDialogs(app, { save: out, trustAnswer: 0 });
  await page.getByTestId('export-start').click();
  expect(await page.locator('.field-error').allTextContents()).toEqual([]);
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await expect(page.getByTestId('export-status')).toContainText('Subtitles saved as Talk.srt, next to the video.');
  expect(existsSync(out)).toBe(true);
  const srt = readFileSync(join(tmpDir, 'm25-export-out', 'Talk.srt'), 'utf8');
  expect(srt).toBe('1\r\n00:00:00,000 --> 00:00:01,500\r\nHello there\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nSecond line\r\n');
  await shot(page, 'm25-21b-export-done-dark');
  // "In the video" never touches an older .srt of the same name; the done note says it is there.
  writeFileSync(srtFile, 'OLD');
  await pickOption(page, 'export-captions', 'video');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await expect(page.getByTestId('export-status')).toContainText('An older Talk.srt next to the video was left as it is');
  expect(readFileSync(srtFile, 'utf8')).toBe('OLD');
  // With no captions, "As a subtitle file" writes no .srt, so it does not ask about the old one.
  expect(await applyAsAgent(page, { type: 'batch', label: 'No captions', commands: [{ type: 'deleteClip', clipId: 't1' }, { type: 'deleteClip', clipId: 't2' }] })).toBeNull();
  const asked = (await prompts(app)).length;
  await pickOption(page, 'export-captions', 'srt');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await expect(page.getByTestId('export-status')).toContainText('There were no captions to save as a subtitle file.');
  expect((await prompts(app)).length).toBe(asked);
  expect(readFileSync(srtFile, 'utf8')).toBe('OLD');
  await page.getByTestId('export-close').click();
  await setTheme(page, 'light');
  await page.keyboard.press('ControlOrMeta+e');
  await page.getByTestId('export-captions').click();
  await shot(page, 'm25-21c-export-captions-light');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('keys stay in an open list, the list follows its button and closes out of view, a resolved comment past the end, HDR only from the timeline', async () => {
  const { app, page, errors } = await openProject('review', { comments: true, hdr: true });
  await setTheme(page, 'dark');
  const clip = page.locator('[data-testid=clip][data-clip-id=c1]');
  await clickRulerAt(page, 30); // the playhead inside the clip (S would split it)
  await clip.click({ position: { x: 300, y: 20 } });
  const before = await doc(page);
  const frameBefore = await page.getByTestId('preview-stage').getAttribute('data-frame');
  const snapBefore = await page.getByTestId('snap-toggle').getAttribute('aria-pressed');
  // Open a list (sheets have no lists any more, so the Agents page's Model list) and press keys the editor uses: none reaches it.
  await page.getByTestId('rail-agents').click();
  await page.getByTestId('agents-model').click();
  const list = page.getByRole('listbox', { name: 'Model' });
  await expect(list).toBeVisible();
  for (const key of ['Backspace', 'Delete', 's', 'n', 'ArrowLeft', 'ArrowRight', 'c', 'i', 'k']) await page.keyboard.press(key);
  await expect(list).toBeVisible();
  const after = await doc(page);
  expect(after.clips.map((c) => c.id).sort()).toEqual(before.clips.map((c) => c.id).sort()); // nothing deleted or split
  expect(await page.getByTestId('preview-stage').getAttribute('data-frame')).toBe(frameBefore);
  expect(await page.getByTestId('snap-toggle').getAttribute('aria-pressed')).toBe(snapBefore);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await page.keyboard.press('Escape'); // back to the editor
  await expect(page.getByTestId('agents-page')).toHaveCount(0);
  // A menu keeps its keys too.
  await clip.click({ button: 'right', position: { x: 300, y: 20 } });
  await expect(page.getByRole('menu', { name: 'Clip actions' })).toBeVisible();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('s');
  expect((await doc(page)).clips).toHaveLength(before.clips.length);
  await page.keyboard.press('Escape');
  // The list follows its button when what is under it scrolls, and closes once the button is out of view.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1440, 640));
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBeLessThan(700);
  // The Agents page scrolls at this height.
  await page.getByTestId('rail-agents').click();
  await page.getByTestId('agents-model').scrollIntoViewIfNeeded();
  await page.getByTestId('agents-model').click();
  await expect(list).toBeVisible();
  const scrollBy = (dy: number) =>
    page.getByTestId('agents-model').evaluate((el, d) => {
      let p: HTMLElement | null = el.parentElement;
      while (p && !/(auto|scroll)/.test(getComputedStyle(p).overflowY)) p = p.parentElement;
      if (!p) return false;
      p.scrollTop += d;
      return true;
    }, dy);
  // Still attached to its button after a small scroll (just under it, or just above when flipped).
  const attached = async () => {
    const l = (await list.boundingBox())!;
    const b = (await page.getByTestId('agents-model').boundingBox())!;
    return Math.abs(l.y - (b.y + b.height + 4)) < 1.5 || Math.abs(l.y + l.height - (b.y - 4)) < 1.5;
  };
  expect(await scrollBy(12)).toBe(true);
  await expect.poll(attached).toBe(true);
  // Scrolled out of view (to whichever end hides it): the list closes.
  const hidden = () =>
    page.getByTestId('agents-model').evaluate((el) => {
      let p: HTMLElement | null = el.parentElement;
      while (p && !/(auto|scroll)/.test(getComputedStyle(p).overflowY)) p = p.parentElement;
      const r = el.getBoundingClientRect();
      const v = p!.getBoundingClientRect();
      return r.bottom <= v.top || r.top >= v.bottom;
    });
  await scrollBy(5000);
  if (!(await hidden())) await scrollBy(-5000);
  // (The Agents page may be too short to scroll the button out of view; when it can, the list closes.)
  if (await hidden()) await expect(list).toHaveCount(0);
  else await page.keyboard.press('Escape');
  await page.keyboard.press('Escape'); // back to the editor
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.setSize(1440, 900));

  // A resolved comment whose moment is past the end of the timeline now: the end, and why.
  expect(await applyAsAgent(page, { type: 'addComment', comment: { id: 'late', clipId: 'c1', at: 200, text: 'Near the end' } })).toBeNull();
  await openPanel(page, 'comments');
  await page.getByTestId('comment-card').filter({ hasText: 'Near the end' }).getByRole('button', { name: 'Resolve' }).click();
  await clip.click({ button: 'right', position: { x: 300, y: 20 } });
  await page.getByTestId('clip-menu-delete').click();
  await openPanel(page, 'history');
  await page.keyboard.press('Home');
  await page.getByTestId('archived-comment').filter({ hasText: 'Near the end' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'That part of the video was removed; showing the end of the timeline.' })).toBeVisible();
  const end = Math.max(...(await doc(page)).clips.map((c) => c.start + (c.out - c.in)));
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-frame', String(end));
  await page.keyboard.press('ControlOrMeta+z'); // the clip is back

  // HDR: an HDR file in Media that is not on the timeline changes nothing; on the timeline, the SDR choice says it converts.
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-range-hint')).not.toContainText('converted');
  await page.getByTestId('export-close').click();
  const video = (await doc(page)).tracks.find((t) => t.kind === 'video')!.id;
  expect(await applyAsAgent(page, { type: 'addClip', clip: { id: 'h1', trackId: video, mediaId: 'm2', start: 300, in: 0, out: 30 } })).toBeNull();
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-range-sdr')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('export-range-hint')).toContainText('HDR clips are converted to SDR');
  await shot(page, 'm25-22-export-hdr-on-timeline-dark');
  await page.getByTestId('export-close').click();
  expect(errors).toEqual([]);
});

test('24. Save a copy suggests the project name (the project itself saves itself, named after its first video)', async () => {
  const { app, page } = await launch('m25-saveas', 'e2e');
  await stubDialogs(app, { open: [fixture] });
  await app.evaluate(({ dialog }) => {
    const g = globalThis as { __savePaths?: string[] };
    g.__savePaths = [];
    dialog.showSaveDialog = (async (...args: unknown[]) => {
      const o = (args.length > 1 ? args[1] : args[0]) as { defaultPath?: string };
      g.__savePaths!.push(o.defaultPath ?? '');
      return { canceled: true, filePath: '' };
    }) as typeof dialog.showSaveDialog;
  });
  // Nothing imported yet: "Untitled copy".
  await page.keyboard.press('ControlOrMeta+Shift+s');
  if (await page.getByTestId('error-dialog').isVisible().catch(() => false)) throw new Error(await page.getByTestId('error-dialog').innerText());
  await page.getByTestId('import-media').click();
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await expect(page.getByTestId('project-name')).toHaveText('testsrc-720p-8s');
  // The first video's name.
  await page.keyboard.press('ControlOrMeta+Shift+s');
  await expect.poll(() => app.evaluate(() => (globalThis as { __savePaths?: string[] }).__savePaths ?? [])).toHaveLength(2);
  const paths = await app.evaluate(() => (globalThis as { __savePaths?: string[] }).__savePaths ?? []);
  // (In the projects folder, not inside the project's own folder.)
  expect(paths[0]).toMatch(/projects[\\/]Untitled copy\.cutroom$/);
  expect(paths[1]).toMatch(/projects[\\/]testsrc-720p-8s copy\.cutroom$/);
  // A cancelled dialog writes nothing.
  expect(paths.some((p) => existsSync(p))).toBe(false);
});
