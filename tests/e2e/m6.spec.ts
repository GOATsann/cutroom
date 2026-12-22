import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { CAPTION_PRESETS, Editor, captionTokens, nextTrackName, planAutoCaptions, wordTimes, type Author, type Doc } from '../../src/core';
import { writeProject } from '../../src/main/projectFiles';
import { dismissToasts, doc, expect, launch, makeTalkProject, openProjectViaMenu, openSaved, root, setSize, setTheme, shot, stubDialogs, test, tmpDir } from './helpers';

/**
 * Auto captions. The sheet and its pages, Generate with progress and
 * Cancel, the rules, a range, the styles, an agent's generateCaptions, save and reopen (the saved
 * transcript is used: no speech-to-text again), and the export showing each word on the same frame
 * as the preview. Speech-to-text is the real whisper.cpp with tiny.en from the test cache.
 */

const USER: Author = { kind: 'user', name: 'You' };
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const seek = (page: Page, f: number) => page.evaluate((x) => (window as unknown as { __cutroom: { seek(f: number): void } }).__cutroom.seek(x), f);
type CapClip = { id: string; trackId: string; text: string; start: number; in: number; out: number; words?: [number, number][]; caption?: { clip: string }; style?: Record<string, unknown>; editedBy: { name: string } };
const captions = async (page: Page) => ((await doc(page)).clips as unknown as CapClip[]).filter((c) => c.caption || c.words).sort((a, b) => a.start - b.start);

/**
 * The test speech: "Hello and welcome. Today we test automatic captions in the kitchen. We have
 * twenty five apples and three oranges." A computer voice (LICENSES/test-media.md), 16 kHz mono, 7.6 s,
 * kept as a lossless file so the tests hear the same sound on every system.
 */
const SPEECH_FILE = join(root, 'tests', 'fixtures', 'speech-kitchen.flac');

/**
 * A video with that speech and a barcode picture: the top quarter shows the frame number in
 * 8 bits, so any frame of the export can be read back by its number. `loops` repeats the speech.
 */
function speechVideo(dir: string, name: string, loops = 1): { path: string; sec: number } {
  const out = join(dir, 'media', `${name}.mp4`);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', SPEECH_FILE], { encoding: 'utf8', timeout: 30_000 });
  if (probe.status !== 0) throw new Error(`the test speech could not be read: ${probe.stderr}`);
  const sec = Math.floor(Number(probe.stdout.trim()) * loops * 10) / 10;
  const barcode = "geq=lum='if(lt(Y,H/4),if(eq(mod(floor(N/pow(2,floor(X*8/W))),2),1),235,16),110)':cb=128:cr=128";
  const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=gray:s=1280x720:r=30:d=${sec}`, '-stream_loop', String(loops - 1), '-i', SPEECH_FILE, '-vf', `format=yuv420p,${barcode}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-c:a', 'aac', '-t', String(sec), out], { timeout: 120_000, encoding: 'utf8' });
  if (g.status !== 0) throw new Error(String(g.stderr));
  return { path: out, sec };
}

async function openSpeech(name: string, opts: { loops?: number; size?: [number, number]; chat?: 'open' | 'closed'; env?: Record<string, string> } = {}) {
  const dir = join(tmpDir, `m6-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  const { path: media, sec } = speechVideo(dir, 'speech', opts.loops ?? 1);
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1280, height: 720, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: media, name: 'speech.mp4', kind: 'video', probe: { durationSec: sec, hasVideo: true, hasAudio: true, width: 1280, height: 720, fps: 30 }, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm1', start: 0, in: 0, out: Math.floor(sec * 30) } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  const launched = await launch(`m6-${name}`, 'e2e', { chat: opts.chat ?? 'closed', env: opts.env });
  await setSize(launched.app, launched.page, ...(opts.size ?? [1440, 900]));
  await stubDialogs(launched.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(launched.page);
  await expect(launched.page.getByTestId('clip')).toHaveCount(1);
  await dismissToasts(launched.page);
  return { ...launched, path, dir };
}

/** Nothing selected, then the clip bar's Auto captions: the sheet opens on its first page. */
async function openSheet(page: Page) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByTestId('add-caption').click();
  await expect(page.locator('[data-testid=tool-sheet][data-tool=autoCaptions]')).toBeVisible();
}

async function generate(page: Page, timeout = 60_000) {
  await page.getByTestId('auto-generate').click();
  await expect(page.getByTestId('auto-generate')).toBeVisible({ timeout });
}

test('the sheet: rows, pages with a back arrow, rules and keywords, Generate with progress, styles, a range, Undo', async () => {
  test.setTimeout(240_000);
  const { app, page, errors } = await openSpeech('sheet');
  await setTheme(page, 'dark');
  // The clip bar's caption button is Auto captions now; a caption typed by hand stays in the Captions track's menu.
  await expect(page.getByTestId('add-caption')).toContainText('Auto captions');
  await page.getByTestId('track').first().getByTestId('track-menu').click();
  await expect(page.getByTestId('track-add-caption')).toHaveText(/Add caption at the playhead/);
  await page.keyboard.press('Escape');
  await openSheet(page);
  const sheet = page.getByTestId('tool-sheet');
  await expect(sheet.getByTestId('sheet-page-root').getByRole('button')).toHaveText([/Generated from\s*Video/, /Spoken language\s*Auto-detect/, /Style\s*Highlight/, /Transcription controls\s*None/, 'Generate captions']);
  // One video track with one clip: nothing to pick.
  await expect(page.getByTestId('auto-from')).toBeDisabled();
  await shot(page, 'm6-01-sheet-dark-1440');
  // Spoken language: a page with a list, a back arrow, Escape goes back a page.
  await page.getByTestId('auto-language').click();
  await expect(page.getByTestId('auto-language-page')).toBeVisible();
  await expect(page.getByTestId('sheet-back')).toBeFocused();
  await page.getByTestId('auto-language-en').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('auto-language')).toContainText('English');
  // Transcription controls: keywords as chips, the rules (the Claude ones are on: Claude is set up here).
  await page.getByTestId('auto-controls').click();
  await page.getByTestId('auto-keyword-input').fill('Cutroom');
  await page.keyboard.press('Enter');
  await page.getByTestId('auto-keyword-input').fill('kitchen');
  await page.getByTestId('auto-keyword-add').click();
  await expect(page.getByTestId('auto-keyword')).toHaveText(['Cutroom', 'kitchen']);
  await page.getByTestId('auto-keyword').first().getByRole('button').click();
  await expect(page.getByTestId('auto-keyword')).toHaveText(['kitchen']);
  for (const r of ['fillers', 'numbers', 'punctuation']) await page.getByTestId(`auto-rule-${r}`).check();
  await expect(page.getByTestId('auto-rule-latin')).toBeEnabled();
  await expect(page.getByTestId('auto-rule-acronyms-needs')).toHaveCount(0);
  await shot(page, 'm6-02-controls-dark-1440');
  await page.getByTestId('sheet-back').click();
  await expect(page.getByTestId('auto-controls')).toContainText('3 rules · 1 keyword');
  // Style: a page of looks, characters per line and lines.
  await page.getByTestId('auto-style').click();
  await page.getByTestId('auto-preset-Karaoke').click();
  await shot(page, 'm6-03-style-dark-1440');
  await page.keyboard.press('Escape');

  // Generate: progress in the sheet, then the captions as one undo step, a toast.
  await page.getByTestId('auto-generate').click();
  await expect(page.getByTestId('auto-progress')).toBeVisible();
  await expect(page.getByTestId('auto-generate')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('toast').filter({ hasText: /^Added \d+ captions?$/ })).toBeVisible();
  let caps = await captions(page);
  expect(caps.length).toBeGreaterThan(1);
  const all = caps.map((c) => c.text.replace(/\n/g, ' ')).join(' ');
  expect(all.toLowerCase()).toContain('kitchen');
  // The rules: numbers spelled out ("twenty-five" came as words or digits), no punctuation.
  expect(all).not.toMatch(/[.,]/);
  expect(all).not.toMatch(/\d/);
  for (const c of caps) {
    expect(c.words!.length).toBe(captionTokens(c.text).length);
    expect(c.caption!.clip).toBe('c1');
    expect(c.text.split('\n').length).toBeLessThanOrEqual(2);
    expect(c.style?.upcoming).toBe(0.35);
  }
  const d = (await doc(page)) as unknown as Doc;
  expect(d.transcripts?.[0]).toMatchObject({ mediaId: 'm1', language: 'en', model: 'tiny.en', keywords: 'kitchen' });
  expect(d.tracks.find((t) => t.id === caps[0].trackId)?.kind).toBe('captions');
  await expect(page.getByTestId('undo')).toHaveAttribute('title', /Added auto captions to "speech.mp4"/);
  // The word being said is lit in the preview (the same state the export uses).
  const first = caps[1];
  const w2 = first.start + first.words![1][0] - first.in;
  await seek(page, w2);
  await expect(page.locator(`.preview-text[data-clip-id="${first.id}"]`)).toHaveAttribute('data-word', '1');
  await seek(page, w2 - 1);
  await expect(page.locator(`.preview-text[data-clip-id="${first.id}"]`)).toHaveAttribute('data-word', '0');
  await shot(page, 'm6-04-karaoke-dark-1440');

  // Another style: Generate again uses the saved transcript and replaces the captions.
  await page.getByTestId('auto-style').click();
  await page.getByTestId('auto-preset-Word-box').click();
  await page.keyboard.press('Escape');
  await generate(page);
  const again = await captions(page);
  expect(again.length).toBe(caps.length);
  expect(again.every((c) => c.style?.activeBox && !caps.some((o) => o.id === c.id))).toBe(true);

  // A range: only the words said there are captioned again (the sheet says where).
  await seek(page, 90);
  await page.keyboard.press('i');
  await seek(page, 150);
  await page.keyboard.press('o');
  await expect(page.getByTestId('auto-range')).toHaveText('Applies to 0:03–0:05');
  await page.getByTestId('auto-style').click();
  await page.getByTestId('auto-preset-Pop').click();
  await page.keyboard.press('Escape');
  await generate(page);
  caps = await captions(page);
  const popped = caps.filter((c) => c.style?.pop);
  expect(popped.length).toBeGreaterThan(0);
  expect(caps.some((c) => c.style?.activeBox)).toBe(true);
  // Undo takes the whole run back in one step.
  await page.keyboard.press(`${mod}+z`);
  expect((await captions(page)).every((c) => !c.style?.pop)).toBe(true);
  await shot(page, 'm6-05-range-dark-1440');
  expect(errors).toEqual([]);
  await app.close();
});

test('Cancel stops speech-to-text and adds nothing; without Claude the two Claude rules say "Needs Claude"', async () => {
  test.setTimeout(240_000);
  const { app, page, errors } = await openSpeech('cancel', { loops: 24, env: { CUTROOM_SETUP_MOCK: 'signed-out' } });
  await openSheet(page);
  await page.getByTestId('auto-controls').click();
  await expect(page.getByTestId('auto-rule-latin')).toBeDisabled();
  await expect(page.getByTestId('auto-rule-acronyms-needs')).toHaveText('Needs Claude');
  await shot(page, 'm6-06-needs-claude-light-1440');
  await page.keyboard.press('Escape');
  await page.getByTestId('auto-generate').click();
  await expect(page.getByTestId('auto-progress')).toHaveAttribute('data-phase', 'transcribing', { timeout: 30_000 });
  await shot(page, 'm6-07-progress-light-1440');
  await page.getByTestId('auto-cancel').click();
  await expect(page.getByTestId('auto-generate')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('toast').filter({ hasText: 'Auto captions canceled' })).toBeVisible();
  expect(await captions(page)).toHaveLength(0);
  expect(((await doc(page)) as unknown as Doc).transcripts).toBeUndefined();
  // No whisper is left running.
  await expect.poll(() => spawnSync('pgrep', ['-x', 'whisper-cli'], { timeout: 10_000 }).status, { timeout: 10_000 }).toBe(1);
  expect(errors).toEqual([]);
  await app.close();
});

test('an agent: generateCaptions from the chat makes the same captions under its name; save and reopen keeps them and the transcript', async () => {
  test.setTimeout(240_000);
  const { app, page, errors, path, dir } = await openSpeech('agent', { chat: 'open', size: [1280, 800] });
  await page.getByTestId('chat-input').fill('Add auto captions please');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('chat-panel')).toContainText('Done: auto captions', { timeout: 60_000 });
  const caps = await captions(page);
  expect(caps.length).toBeGreaterThan(1);
  expect(caps.every((c) => c.editedBy.name === 'Claude' && c.style?.upcoming === 0.35)).toBe(true);
  // Claude's captions sit on the timeline with its chip.
  await expect(page.locator('[data-testid=clip][data-agent=true]').first()).toBeVisible();
  await shot(page, 'm6-08-agent-chat-1280');
  await page.keyboard.press(`${mod}+s`);
  await expect.poll(() => (JSON.parse(readFileSync(path, 'utf8')) as { doc: Doc }).doc.transcripts?.length ?? 0).toBe(1);
  await app.close();
  // Reopened with speech-to-text unavailable: Generate with another style still works (the transcript is in the project).
  const empty = join(dir, 'no-stt');
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  const again = await launch('m6-agent-2', 'e2e', { chat: 'closed', env: { CUTROOM_STT_DIR: empty } });
  await setSize(again.app, again.page, 1440, 900);
  await stubDialogs(again.app, { open: [path], trustAnswer: 0 });
  await openProjectViaMenu(again.page);
  await expect.poll(async () => (await captions(again.page)).length).toBe(caps.length);
  const back = await captions(again.page);
  expect(back.map((c) => c.words)).toEqual(caps.map((c) => c.words));
  await dismissToasts(again.page);
  await openSheet(again.page);
  await again.page.getByTestId('auto-style').click();
  await again.page.getByTestId('auto-preset-Highlight').click();
  await again.page.keyboard.press('Escape');
  await generate(again.page);
  expect((await captions(again.page)).every((c) => c.style?.activeColor && c.style?.upcoming === undefined)).toBe(true);
  expect(again.errors).toEqual([]);
  expect(errors).toEqual([]);
  await again.app.close();
});

/**
 * A reported bug: "dragging a caption's own start handle far to the right removed the caption".
 * Reproduced: the caption stayed as a clip one frame long, but every word of it was hidden (its word
 * times were all before its new start), so nothing of it was drawn anywhere: gone to the eye. Now the
 * trim stops at one frame and the words that were cut off show from the caption's first frame.
 */
test("a caption's own start handle dragged far to the right keeps the caption: one frame at least, every word shown; Undo puts it back", async () => {
  let n = 0;
  const { path, clips } = await makeTalkProject('m6-captrim', (run, ed) => {
    const words = 'Hello and welcome to the show. Today we test captions.'.split(' ').map((text, i) => ({ text, start: 0.5 + i * 0.4, end: 0.5 + i * 0.4 + 0.3 }));
    const plan = planAutoCaptions(ed.doc, { leadId: 'a1', words, language: 'en', rules: {}, maxChars: 24, style: CAPTION_PRESETS.Karaoke, newId: (k) => `${k}_cap${(n += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions') });
    if (plan.track) run({ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 });
    for (const clip of plan.clips) run({ type: 'addClip', clip });
  });
  const { app, page, errors } = await openSaved('m6-captrim', path, clips);
  const before = await captions(page);
  expect(before.length).toBe(2);
  const first = before[0];
  const el = page.locator(`[data-testid=clip][data-clip-id="${first.id}"]`);
  await el.click();
  const hb = (await el.getByTestId('trim-start').boundingBox())!;
  const x = hb.x + hb.width / 2;
  const y = hb.y + hb.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let s = 1; s <= 10; s += 1) await page.mouse.move(x + 90 * s, y, { steps: 2 });
  await page.mouse.up();
  await expect.poll(async () => (await captions(page)).find((c) => c.id === first.id)?.start ?? -1).toBeGreaterThan(first.start);
  const after = (await captions(page)).find((c) => c.id === first.id)!;
  expect((await captions(page)).length).toBe(2);
  expect(after.out - after.in).toBeGreaterThanOrEqual(1);
  expect(after.text).toBe(first.text);
  // Every word of its text still shows (none is before its start or from its end on).
  expect(after.words).toHaveLength(first.words!.length);
  expect(wordTimes(after)!.every(([a]) => a >= after.in && a < after.out)).toBe(true);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await captions(page)).find((c) => c.id === first.id)).toMatchObject({ start: first.start, in: first.in, out: first.out, words: first.words });
  expect(errors).toEqual([]);
  await app.close();
});

/** A frame as 160x90 RGB bytes, decoded by ffmpeg (a PNG screenshot, or frame n of a video). */
function smallFrame(file: string, n?: number): Buffer {
  const vf = n === undefined ? 'scale=160:90:flags=area' : `select=eq(n\\,${n}),scale=160:90:flags=area`;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { timeout: 60_000, maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return r.stdout as Buffer;
}

/** The frame number the barcode shows (8 bits along the top quarter). */
function barcode(f: Buffer): number {
  let n = 0;
  for (let bit = 0; bit < 8; bit += 1) if (f[(10 * 160 + Math.round((bit + 0.5) * 20)) * 3] > 128) n += 1 << bit;
  return n;
}

/** The middle of the yellow word box (x, of 160), from its yellow pixels in the lower half. */
function yellowCenter(f: Buffer): number {
  let sum = 0;
  let n = 0;
  for (let y = 45; y < 90; y += 1) {
    for (let x = 0; x < 160; x += 1) {
      const i = (y * 160 + x) * 3;
      if (f[i] > 190 && f[i + 1] > 150 && f[i + 2] < 140) {
        sum += x;
        n += 1;
      }
    }
  }
  return n ? sum / n : -1;
}

/** The largest difference over 10x10-pixel blocks in the lower half (where captions are). */
function worstBlock(x: Buffer, y: Buffer): number {
  let worst = 0;
  for (let by = 4; by < 9; by += 1) {
    for (let bx = 0; bx < 16; bx += 1) {
      let sum = 0;
      for (let yy = by * 10; yy < by * 10 + 10; yy += 1) for (let xx = bx * 10; xx < bx * 10 + 10; xx += 1) for (let k = 0; k < 3; k += 1) sum += Math.abs(x[(yy * 160 + xx) * 3 + k] - y[(yy * 160 + xx) * 3 + k]);
      worst = Math.max(worst, sum / 300);
    }
  }
  return worst;
}

test('export = preview on every frame around a word: the word box moves on the same frame in both', async () => {
  test.setTimeout(300_000);
  const { app, page, errors } = await openSpeech('export');
  await openSheet(page);
  await page.getByTestId('auto-style').click();
  await page.getByTestId('auto-preset-Word-box').click();
  await page.keyboard.press('Escape');
  await generate(page);
  const caps = await captions(page);
  const c = caps[0];
  const w = c.start + c.words![1][0] - c.in;
  const outDir = test.info().outputPath('export');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'export.mp4');
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  const stage = page.getByTestId('preview-stage');
  const boxes: number[] = [];
  for (const f of [w - 1, w, w + 1]) {
    await seek(page, f);
    await expect(page.locator(`.preview-text[data-clip-id="${c.id}"]`)).toHaveAttribute('data-word', String(f < w ? 0 : 1));
    await page.waitForTimeout(400);
    const png = join(outDir, `preview-${f}.png`);
    await stage.screenshot({ path: png });
    const p = smallFrame(png);
    const e = smallFrame(out, f);
    // The barcode says the export frame is frame f.
    expect(barcode(e)).toBe(f % 256);
    // The word box (yellow) is behind the same word in both, on this frame.
    const bp = yellowCenter(p);
    const be = yellowCenter(e);
    console.log(`word timing at frame ${f}: word box at x ${bp.toFixed(1)} (preview) and ${be.toFixed(1)} (export) of 160; worst 10x10 block ${worstBlock(p, e).toFixed(2)} of 255`);
    expect(Math.abs(bp - be), `frame ${f}`).toBeLessThan(2);
    boxes.push(be);
  }
  // The box moves to the next word on frame w exactly, in both (a one-frame slip would show here).
  expect(boxes[1] - boxes[0]).toBeGreaterThan(6);
  expect(Math.abs(boxes[2] - boxes[1])).toBeLessThan(1);
  expect(errors).toEqual([]);
  await app.close();
});

test('screenshots: the sheet in light, at 1280 with the chat open', async () => {
  test.setTimeout(180_000);
  const { app, page, errors } = await openSpeech('shots', { chat: 'open', size: [1280, 800] });
  await setTheme(page, 'light');
  await openSheet(page);
  await shot(page, 'm6-09-sheet-light-1280-chat');
  await page.getByTestId('auto-controls').click();
  await shot(page, 'm6-10-controls-light-1280-chat');
  await page.keyboard.press('Escape');
  await page.getByTestId('auto-style').click();
  await shot(page, 'm6-11-style-light-1280-chat');
  await page.keyboard.press('Escape');
  await generate(page);
  const c = (await captions(page))[0];
  await seek(page, c.start + c.words![0][0] - c.in + 2);
  await shot(page, 'm6-12-captions-light-1280-chat');
  // The sheet fits a narrow column: nothing runs past its edges.
  // (Rows reach into the sheet's side padding by design; nothing reaches past the sheet.)
  const over = await page.getByTestId('tool-sheet').evaluate((el) => {
    const r = el.getBoundingClientRect();
    const body = el.querySelector<HTMLElement>('.sheet-body')!;
    return [...(body.scrollWidth > body.clientWidth + 1 ? ['sheet-body scrolls sideways'] : []), ...[...el.querySelectorAll<HTMLElement>('*')].filter((x) => x.getClientRects().length && x.getBoundingClientRect().right > r.right + 0.5).map((x) => x.className)];
  });
  expect(over).toEqual([]);
  expect(errors).toEqual([]);
  await app.close();
});
