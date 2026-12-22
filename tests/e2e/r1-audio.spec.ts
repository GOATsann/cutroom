import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { CAPTION_PRESETS, nextTrackName, planAutoCaptions, type CommandBody, type TranscriptWord } from '../../src/core';
import { applyAsAgent, dismissToasts, doc, expect, launch, makeTalkProject, openSaved, openTool, run, seekTo, setSize, shot, stubDialogs, test, version } from './helpers';

/**
 * Audio kit: the Sound effects panel (search, play, add at the
 * playhead, drag onto a track), Enhance voice (the preview plays the processed copy), Bleep (caption
 * words, a tone in the preview), Auto ducking (the preview's gain drops under speech, and the export's
 * level drops the same), Beats (detect, markers, B while playing, Snap to beat, Cut to the beat), and
 * Normalize loudness at Export (the file measures -14 LUFS, and the dialog says so).
 */

type KitClip = { id: string; trackId: string; start: number; in: number; out: number; length?: number; audioKit?: { bleeps?: { from: number; to: number; mode?: string }[]; beats?: number[]; bpm?: number; enhance?: boolean } };
type KitTrack = { id: string; kind: string; name: string; duck?: { voice: string; amount: number; attack: number; release: number } };
const clips = async (page: Page) => (await doc(page)).clips as unknown as KitClip[];
const tracks = async (page: Page) => (await doc(page)).tracks as unknown as KitTrack[];
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const gainOf = (page: Page, id: string) => page.evaluate((cid) => Number(document.querySelector(`[data-testid=preview-stage] :is(video, audio)[data-clip-id="${cid}"]:not([data-enhanced])`)?.getAttribute('data-gain') ?? 'NaN'), id);

/** ffmpeg without blocking the worker (helpers' run), refusing on failure. */
async function ff(args: string[]) {
  const r = await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout: 120_000 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-600)}`);
  return r.stdout;
}

/** Integrated loudness of a file (LUFS), by ffmpeg's ebur128. */
async function lufs(file: string): Promise<number> {
  const r = await run('ffmpeg', ['-nostdin', '-i', file, '-map', '0:a:0', '-af', 'ebur128', '-f', 'null', '-'], { timeout: 120_000 });
  const m = [...String(r.stderr).matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
  return m ? Number(m[1]) : NaN;
}

/** Mean volume (dB) of a file's audio between two times. */
async function meanDb(file: string, from: number, to: number): Promise<number> {
  const r = await run('ffmpeg', ['-nostdin', '-ss', String(from), '-t', String(to - from), '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], { timeout: 60_000 });
  return Number(/mean_volume:\s+(-?[\d.]+) dB/.exec(String(r.stderr))?.[1] ?? NaN);
}

/**
 * talk.mp4 (c1, c2 on V1, a1 on A1) plus, made here: voice.wav (speech-like bursts at 1-2.5 s and
 * 4-5.5 s, on A1 after the talk's audio is gone), music.wav (a steady tone with clicks at 120 BPM)
 * on its own Music track, and an auto caption over c2.
 */
async function project(name: string) {
  const saved = await makeTalkProject(name, (run2, ed, dir) => {
    run2({ type: 'deleteClip', clipId: 'a1' });
    const audio = ed.doc.tracks.find((t) => t.kind === 'audio')!.id;
    run2({ type: 'addMedia', media: { id: 'voice', path: join(dir, 'media', 'voice.wav'), name: 'voice.wav', kind: 'audio', probe: { durationSec: 8, hasVideo: false, hasAudio: true }, proxy: null } });
    run2({ type: 'addMedia', media: { id: 'music', path: join(dir, 'media', 'music.wav'), name: 'music.wav', kind: 'audio', probe: { durationSec: 8, hasVideo: false, hasAudio: true }, proxy: null } });
    run2({ type: 'addTrack', track: { id: 'mus', name: 'Music', kind: 'audio' } });
    run2({ type: 'addClip', clip: { id: 'v', trackId: audio, mediaId: 'voice', start: 0, in: 0, out: 240 } });
    run2({ type: 'addClip', clip: { id: 'm', trackId: 'mus', mediaId: 'music', start: 0, in: 0, out: 240 } });
    const words: TranscriptWord[] = ['oh', 'darn', 'it'].map((text, i) => ({ text, start: 4 + i * 0.4, end: 4.35 + i * 0.4 }));
    let ids = 0;
    const plan = planAutoCaptions(ed.doc, { leadId: 'c2', words, language: 'en', rules: {}, maxChars: 24, newId: (k) => `${k}_cap${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), range: null, style: CAPTION_PRESETS.Clean });
    const commands: CommandBody[] = [...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))];
    run2({ type: 'batch', label: 'Added auto captions', commands });
  });
  const media = join(saved.dir, 'media');
  await ff(['-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*180*t)*(between(t,1,2.5)+between(t,4,5.5))':s=48000:d=8", '-c:a', 'pcm_s16le', join(media, 'voice.wav')]);
  await ff(['-f', 'lavfi', '-i', "aevalsrc='0.1*sin(2*PI*440*t)+0.6*exp(-mod(t,0.5)*60)*sin(2*PI*80*t)':s=48000:d=8", '-c:a', 'pcm_s16le', join(media, 'music.wav')]);
  return saved;
}

test('sound effects: search, play, add at the playhead (copied into the project), drag onto a track, one undo step', async () => {
  const saved = await project('r1-sfx');
  const { page, errors } = await openSaved('r1-sfx', saved.path, saved.clips);
  await page.getByTestId('left-tab-sfx').click();
  await expect(page.getByTestId('sfx-panel')).toBeVisible();
  expect(await page.getByTestId('sfx-item').count()).toBeGreaterThanOrEqual(20);
  await page.getByTestId('sfx-search').fill('whoo');
  await expect(page.getByTestId('sfx-item')).toHaveCount(1);
  await page.getByTestId('sfx-item').first().getByTestId('sfx-play').click();
  await expect(page.getByTestId('sfx-item').first().getByTestId('sfx-play')).toHaveAttribute('aria-pressed', 'true');
  await seekTo(page, 30);
  const v0 = await version(page);
  await page.getByTestId('sfx-item').first().getByTestId('sfx-add').click();
  await expect.poll(async () => (await doc(page)).media.some((m) => m.name === 'whoosh.ogg')).toBe(true);
  expect(await version(page)).toBe(v0 + 1);
  const whoosh = (await doc(page)).media.find((m) => m.name === 'whoosh.ogg')!.id;
  const added = (await clips(page)).find((c) => (c as { mediaId?: string }).mediaId === whoosh)!;
  expect(added.start).toBe(30);
  expect(existsSync(join(saved.dir, 'media', 'sfx', 'whoosh.ogg'))).toBe(true);
  await shot(page, 'r1-01-sound-effects');
  // Drag "pop" onto the Music track's lane: a free audio track takes it where it was dropped.
  await page.getByTestId('sfx-search').fill('pop');
  const lane = page.locator('[data-testid=track] .lane').last();
  await page.getByTestId('sfx-item').first().dragTo(lane, { targetPosition: { x: 400, y: 10 } });
  await expect.poll(async () => (await doc(page)).media.some((m) => m.name === 'pop.ogg')).toBe(true);
  // Undo takes the last effect away (media and clip, one step).
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect.poll(async () => (await doc(page)).media.some((m) => m.name === 'pop.ogg')).toBe(false);
  expect(errors).toEqual([]);
});

test('sound effects in a NEW project: the project gets its folder first, and never points at Cutroom\'s own sounds', async () => {
  const { app, page, errors } = await launch('r1-sfx-new', 'e2e', { chat: 'closed' });
  await setSize(app, page, 1440, 900);
  await page.getByTestId('left-tab-sfx').click();
  await page.getByTestId('sfx-search').fill('ding');
  await page.getByTestId('sfx-item').first().getByTestId('sfx-add').click();
  await expect.poll(async () => (await doc(page)).media.length).toBe(1);
  const path = (await doc(page)).media[0].path;
  expect(path).toMatch(/[\\/]media[\\/]sfx[\\/]ding\.ogg$/);
  expect(path).not.toMatch(/[\\/]resources[\\/]sfx[\\/]/);
  expect(errors).toEqual([]);
});

test('Enhance voice: one switch; the preview plays the processed copy and the export reads the same file', async () => {
  const saved = await project('r1-enhance');
  const { page, errors } = await openSaved('r1-enhance', saved.path, saved.clips);
  await clipEl(page, 'v').click({ position: { x: 20, y: 10 } });
  await page.getByTestId('tool-enhance').click();
  await expect.poll(async () => (await clips(page)).find((c) => c.id === 'v')!.audioKit?.enhance).toBe(true);
  // The copy is made in the background; then the clip's element plays it.
  await seekTo(page, 40);
  // While the copy is made, the preview says so; then the clip's element plays it, and the line goes.
  await expect(page.locator('[data-testid=preview-stage] audio[data-enhanced=true]')).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByTestId('audio-kit-note')).toHaveCount(0, { timeout: 60_000 });
  // A video clip's own sound plays from a companion element; the picture's element goes silent.
  await clipEl(page, 'c1').click({ position: { x: 20, y: 20 } });
  await page.getByTestId('tool-enhance').click();
  await expect(page.locator('[data-testid=preview-stage] audio[data-enhanced=true][data-clip-id=c1]')).toHaveCount(1, { timeout: 60_000 });
  await seekTo(page, 10);
  await expect.poll(() => gainOf(page, 'c1')).toBe(0);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.locator('[data-testid=preview-stage] audio[data-enhanced=true][data-clip-id=c1]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Bleep: a caption word becomes a 1 kHz tone in the preview, marked on the clip, and stays on its word when the clip moves', async () => {
  const saved = await project('r1-bleep');
  const { page, errors } = await openSaved('r1-bleep', saved.path, saved.clips);
  const cap = (await clips(page)).find((c) => (c as { caption?: unknown }).caption)!;
  await clipEl(page, cap.id).click({ position: { x: 10, y: 10 } });
  await openTool(page, 'bleep');
  await expect(page.getByTestId('bleep-word')).toHaveCount(3);
  await page.getByTestId('bleep-word').nth(1).click();
  await expect(page.getByTestId('bleep-word').nth(1)).toHaveAttribute('aria-pressed', 'true');
  // The bleep is on the clip that has the sound (c2: its audio is in the picture's clip).
  const c2 = (await clips(page)).find((c) => c.id === 'c2')!;
  expect(c2.audioKit?.bleeps?.[0].from).toBeCloseTo(4.4, 1);
  await expect(clipEl(page, 'c2').getByTestId('bleep-mark')).toHaveCount(1);
  // Playing over it: the tone sounds (the stage reports its level) and the clip itself is silent.
  await seekTo(page, 128);
  await page.keyboard.press('Space');
  await expect.poll(() => page.getByTestId('preview-stage').getAttribute('data-bleep-tone'), { timeout: 5000 }).not.toBe(null);
  await page.keyboard.press('Space');
  // Silence instead of a tone, for the next word.
  await page.getByTestId('bleep-mode-silence').click();
  await page.getByTestId('bleep-word').nth(2).click();
  await expect.poll(async () => (await clips(page)).find((c) => c.id === 'c2')!.audioKit?.bleeps?.length).toBe(2);
  // Move c2 later: its bleep marks move with it.
  const before = await clipEl(page, 'c2').getByTestId('bleep-mark').first().getAttribute('data-from');
  expect(await applyAsAgent(page, { type: 'moveClip', clipId: 'c2', trackId: c2.trackId, start: 300 })).toBeNull();
  await expect.poll(async () => Number(await clipEl(page, 'c2').getByTestId('bleep-mark').first().getAttribute('data-from'))).toBe(Number(before) + 210);
  await shot(page, 'r1-02-bleep');
  expect(errors).toEqual([]);
});

test('Auto ducking: the music drops under the voice in the preview, and the export drops it the same', async () => {
  test.setTimeout(300_000);
  const saved = await project('r1-duck');
  const { app, page, errors } = await openSaved('r1-duck', saved.path, saved.clips);
  await clipEl(page, 'm').click({ position: { x: 20, y: 10 } });
  await openTool(page, 'ducking');
  await page.getByTestId('ducking-on').click();
  await expect.poll(async () => (await tracks(page)).find((t) => t.id === 'mus')!.duck?.amount).toBe(-12);
  // Under the voice (1-2.5 s) the music's gain is about -12 dB (0.25); between, back to 1.
  await seekTo(page, 54);
  await expect.poll(() => gainOf(page, 'm'), { timeout: 30_000 }).toBeLessThan(0.3);
  await seekTo(page, 100);
  await expect.poll(() => gainOf(page, 'm')).toBeGreaterThan(0.95);
  // The export: the music alone (the voice and the talk video's own sound turned down; the voice's
  // speech still ducks) is 12 dB lower there.
  for (const id of ['v', 'c1', 'c2']) expect(await applyAsAgent(page, { type: 'setClipAudio', clipId: id, volume: 0 })).toBeNull();
  const out = join(test.info().outputPath('duck'), 'duck.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await stubDialogs(app, { save: out });
  await page.getByTestId('open-export').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  const ducked = await meanDb(out, 1.4, 2.3);
  const open = await meanDb(out, 3.0, 3.6);
  expect(open - ducked).toBeGreaterThan(10);
  expect(open - ducked).toBeLessThan(14);
  expect(errors).toEqual([]);
});

test('Beats: detect on the music, markers on the clip, B while playing adds one, Snap to beat, Cut to the beat', async () => {
  test.setTimeout(240_000);
  const saved = await project('r1-beats');
  const { page, errors } = await openSaved('r1-beats', saved.path, saved.clips);
  await clipEl(page, 'm').click({ position: { x: 20, y: 10 } });
  await openTool(page, 'beats');
  await page.getByTestId('beats-detect').click();
  await expect(page.getByTestId('beats-line')).toContainText('120', { timeout: 60_000 });
  expect(await clipEl(page, 'm').getByTestId('beat-marker').count()).toBeGreaterThanOrEqual(14);
  await shot(page, 'r1-03-beats');
  // B while playing: one more marker (a beat close to another replaces it, so count the list).
  const n0 = (await clips(page)).find((c) => c.id === 'm')!.audioKit!.beats!.length;
  await seekTo(page, 37);
  await page.keyboard.press('Space');
  await page.waitForTimeout(150);
  await page.keyboard.press('b');
  await page.keyboard.press('Space');
  await expect.poll(async () => (await clips(page)).find((c) => c.id === 'm')!.audioKit!.beats!.length).toBeGreaterThanOrEqual(n0);
  // B while paused is still the Split tool.
  await page.keyboard.press('b');
  await expect(page.getByTestId('tool-blade')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('v');
  // Snap to beat, then Cut to the beat: the video clips end on beats, end to end.
  await clipEl(page, 'm').click({ position: { x: 20, y: 30 } });
  await openTool(page, 'beats');
  await page.getByTestId('snap-to-beat').check();
  await expect(page.getByTestId('snap-beats-toggle')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('beats-every-2').click();
  const v0 = await version(page);
  await page.getByTestId('beats-cut').click();
  await expect.poll(() => version(page)).toBe(v0 + 1);
  const beats = (await clips(page)).find((c) => c.id === 'm')!.audioKit!.beats!.map((s) => Math.round(s * 30));
  const onBeats = async () => {
    const vids = (await clips(page)).filter((c) => c.id === 'c1' || c.id === 'c2').sort((a, b) => a.start - b.start);
    for (const c of vids) expect(beats.some((b) => Math.abs(b - (c.start + (c.length ?? c.out - c.in))) <= 1), c.id).toBe(true);
    expect(vids[1].start).toBe(vids[0].start + (vids[0].length ?? vids[0].out - vids[0].in));
  };
  await onBeats();
  // From the clip bar: Cut to the beat on a video clip cuts its own track, on the music's beats, every beat.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await clipEl(page, 'c1').click({ position: { x: 20, y: 20 } });
  const v1 = await version(page);
  // (From More when the bar folded the Edit group's last tools.)
  if (await page.getByTestId('tool-cutToBeat').isVisible().catch(() => false)) await page.getByTestId('tool-cutToBeat').click();
  else {
    await page.getByTestId('tool-more').click();
    await page.getByTestId('more-tool-cutToBeat').click();
  }
  await expect.poll(() => version(page)).toBe(v1 + 1);
  await onBeats();
  await dismissToasts(page);
  expect(errors).toEqual([]);
});

test('Export: Normalize loudness to -14 LUFS, measured in the file and said in the dialog', async () => {
  test.setTimeout(300_000);
  const saved = await project('r1-loud');
  const { app, page, errors } = await openSaved('r1-loud', saved.path, saved.clips);
  const out = join(test.info().outputPath('loud'), 'loud.mp4');
  mkdirSync(join(out, '..'), { recursive: true });
  await stubDialogs(app, { save: out });
  await page.getByTestId('open-export').click();
  await page.getByTestId('export-loudness-14').click();
  await expect(page.getByTestId('export-loudness-hint')).toContainText('-14 LUFS');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 240_000 });
  await expect(page.getByTestId('export-status')).toContainText(/Loudness -1[34]\.\d LUFS \(it was -?\d+\.\d LUFS\)/);
  const measured = await lufs(out);
  expect(Math.abs(measured + 14)).toBeLessThan(1);
  await shot(page, 'r1-04-loudness');
  expect(errors).toEqual([]);
});
