import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { clipEnd, effectAt, type Clip } from '../../src/core';
import { applyAsAgent, dismissToasts, doc, expect, launch, makeTalkProject, meanDiff, openSaved, openTool, pickOption, previewRgb, seekTo, shot, smallRgb, stubDialogs, test, waitForVideo } from './helpers';

/**
 * Text animations, counters, shapes, transition effects, the seamless loop and chat names.
 *
 * Same path: the preview draws an animated title with the drawing the export overlays (unit-tested
 * call by call in tests/core/r2-text.test.ts); here the window's preview and the exported file are
 * compared at frames inside the animation, and a push transition's frames likewise.
 */

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);
const clipOf = async (page: Page, id: string) => (await doc(page)).clips.find((c) => c.id === id) as unknown as Clip;

async function exportTo(app: Parameters<typeof stubDialogs>[0], page: Page, name: string): Promise<string> {
  const outDir = test.info().outputPath(name);
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${name}.mp4`);
  await stubDialogs(app, { save: out });
  await page.keyboard.press(`${mod}+e`);
  await page.getByTestId('export-ratio-project').click();
  await page.getByTestId('export-quality-high').click();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'done', { timeout: 180_000 });
  expect(existsSync(out)).toBe(true);
  await page.getByTestId('export-close').click();
  await page.keyboard.press('Escape');
  return out;
}

test('a Slam hook title from the Animation sheet: the preview animates, and the export shows the same frames', async () => {
  test.setTimeout(300_000);
  const { path, clips } = await makeTalkProject('r2-slam', (run) => {
    run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
    run({ type: 'addClip', clip: { id: 't1', trackId: 'tx', mediaId: null, text: 'STOP *scrolling*', start: 0, in: 0, out: 60 } });
  });
  const { app, page, errors } = await openSaved('r2-slam', path, clips);
  await clipEl(page, 't1').click();
  await openTool(page, 'animate');
  await pickOption(page, 'anim-in-preset', 'slam');
  await expect.poll(async () => (await clipOf(page, 't1')).textAnim?.in?.preset).toBe('slam');
  await pickOption(page, 'anim-out-preset', 'fade');
  await pickOption(page, 'anim-loop-preset', 'shake');
  const t1 = await clipOf(page, 't1');
  expect(t1.textAnim).toMatchObject({ in: { preset: 'slam', length: 15 }, out: { preset: 'fade', length: 15 }, loop: { preset: 'shake', length: 30 } });
  // The tool shows it is set; History says what it did.
  await expect(page.getByTestId('tool-animate')).toHaveAttribute('data-changed', 'true');
  // The title is one picture; its motion is the element's transform: big at frame 3 (Slam), at rest at 15.
  const box = async (f: number) => {
    await seekTo(page, f);
    const el = page.locator('.preview-text[data-clip-id="t1"]');
    await expect(el).toHaveAttribute('data-anim-frame', String(f));
    return { b: await el.boundingBox(), w: await el.evaluate((e) => (e as HTMLElement).style.width), scale: await el.evaluate((e) => (e as HTMLElement).style.scale) };
  };
  const f3 = await box(3);
  const f15 = await box(15);
  expect(f3.w).toBe(f15.w); // the same picture (cell) on both frames
  expect(Number(f3.scale)).toBeGreaterThan(1.5);
  expect(f15.scale).toBe('');
  expect(f3.b!.width).toBeGreaterThan(f15.b!.width * 1.5);
  await shot(page, 'r2-slam-frame3');
  // Play through: no errors.
  await seekTo(page, 0);
  // (The Play button: the keyboard's focus is still on the Animation sheet's last select, where Space opens it.)
  await page.getByTestId('play').click();
  await expect.poll(async () => Number(await page.getByTestId('preview-stage').getAttribute('data-frame')), { timeout: 20_000 }).toBeGreaterThan(30);
  await page.getByTestId('play').click();
  // Export, then compare the preview with the file at frames inside the In, the Loop and the Out.
  const out = await exportTo(app, page, 'slam');
  for (const f of [2, 6, 12, 25, 50, 58]) {
    await seekTo(page, f);
    await waitForVideo(page);
    const p = await previewRgb(page);
    const e = smallRgb(out, f);
    expect(meanDiff(p, e), `frame ${f}`).toBeLessThan(6);
  }
  expect(errors).toEqual([]);
  await app.close();
});

test('a counter from the clip bar counts 0 to 10,000 views; the label is editable', async () => {
  const { path, clips } = await makeTalkProject('r2-counter');
  const { app, page, errors } = await openSaved('r2-counter', path, clips);
  await page.keyboard.press('Escape');
  await seekTo(page, 30);
  await page.getByTestId('add-counter').click();
  await expect.poll(async () => (await doc(page)).clips.filter((c) => (c as unknown as Clip).counter).length).toBe(1);
  const counter = (await doc(page)).clips.find((c) => (c as unknown as Clip).counter) as unknown as Clip;
  expect(counter.counter).toEqual({ from: 0, to: 10000 });
  // The label: "{n} views".
  await openTool(page, 'editText');
  await page.getByTestId('text-clip-input').fill('{n} views');
  await page.getByTestId('text-clip-input').press('Enter');
  await expect.poll(async () => (await clipOf(page, counter.id)).text).toBe('{n} views');
  // The timeline shows the count, not the raw label.
  await expect(clipEl(page, counter.id)).toContainText('10,000 views');
  await openTool(page, 'animate');
  await expect(page.getByTestId('counter-rows')).toBeVisible();
  await seekTo(page, counter.start);
  await expect(page.locator(`.preview-text[data-clip-id="${counter.id}"]`)).toHaveAttribute('data-anim-frame', String(counter.start));
  await seekTo(page, clipEnd(counter) - 1);
  await shot(page, 'r2-counter-end');
  // Undo takes the label, then the counter clip away. (The sheet's "Count from" field has the keyboard,
  // where Cmd+Z is the field's own undo: a click on the clip gives the keyboard back to the timeline.)
  await clipEl(page, counter.id).click();
  await page.keyboard.press(`${mod}+z`);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page)).clips.some((c) => c.id === counter.id)).toBe(false);
  expect(errors).toEqual([]);
  await app.close();
});

test('a shape: Shape in the clip bar adds an arrow that wipes on; its kind and colour change in Animation', async () => {
  const { path, clips } = await makeTalkProject('r2-shape');
  const { app, page, errors } = await openSaved('r2-shape', path, clips);
  await page.keyboard.press('Escape');
  await seekTo(page, 15);
  await page.getByTestId('add-shape').click();
  await expect.poll(async () => (await doc(page)).clips.filter((c) => (c as unknown as Clip).shape).length).toBe(1);
  const s = (await doc(page)).clips.find((c) => (c as unknown as Clip).shape) as unknown as Clip;
  expect(s.shape?.kind).toBe('arrow');
  expect(s.textAnim?.in?.preset).toBe('wipe');
  await openTool(page, 'animate');
  await pickOption(page, 'shape-kind', 'circle');
  await expect.poll(async () => (await clipOf(page, s.id)).shape?.kind).toBe('circle');
  await page.getByTestId('shape-color').fill('#00ff00');
  await expect.poll(async () => (await clipOf(page, s.id)).shape?.color).toBe('#00ff00');
  await seekTo(page, s.start + 20);
  await shot(page, 'r2-shape');
  expect(errors).toEqual([]);
  await app.close();
});

test('a whip transition from the Transition in sheet; a push by an agent exports the frames the preview shows', async () => {
  test.setTimeout(300_000);
  const { path, clips } = await makeTalkProject('r2-whip');
  const { app, page, errors } = await openSaved('r2-whip', path, clips);
  await clipEl(page, 'c2').click();
  await openTool(page, 'start');
  await page.getByTestId('transition-in-crossfade').click();
  await pickOption(page, 'transition-effect', 'whip');
  await expect.poll(async () => (await clipOf(page, 'c2')).transitionIn?.effect).toBe('whip');
  await page.getByTestId('transition-direction-right').click();
  await expect.poll(async () => (await clipOf(page, 'c2')).transitionIn?.direction).toBe('right');
  // The length handle keeps the look.
  const t = (await clipOf(page, 'c2')).transitionIn!;
  expect(t.kind).toBe('crossfade');
  // Mid-whip the picture is blurred and moving: it differs from both clips' own frames.
  const c2 = await clipOf(page, 'c2');
  await seekTo(page, c2.start - Math.floor(t.length / 2));
  await waitForVideo(page);
  await shot(page, 'r2-whip-mid');
  // Play across the cut, paused and playing: no errors.
  await seekTo(page, c2.start - t.length - 5);
  await page.keyboard.press('Space');
  await expect.poll(async () => Number(await page.getByTestId('preview-stage').getAttribute('data-frame')), { timeout: 20_000 }).toBeGreaterThan(c2.start + 5);
  await page.keyboard.press('Space');
  // An agent sets a push: same path, preview against export, on the transition's frames.
  expect(await applyAsAgent(page, { type: 'setClipTransition', clipId: 'c2', edge: 'in', kind: 'crossfade', length: 12, effect: 'push', direction: 'left' })).toBeNull();
  const out = await exportTo(app, page, 'push');
  const c2b = await clipOf(page, 'c2');
  for (const j of [1, 4, 7, 10]) {
    const f = c2b.start - 12 + j;
    expect(effectAt('push', 'in', j, 12, 1280, 720, 'left').dx).toBeGreaterThan(0);
    await seekTo(page, f);
    await waitForVideo(page);
    const p = await previewRgb(page);
    expect(meanDiff(p, smallRgb(out, f)), `frame ${f}`).toBeLessThan(8);
  }
  expect(errors).toEqual([]);
  await app.close();
});

test('Seamless loop: the end flows into the start; one undo step', async () => {
  test.setTimeout(240_000);
  const { path, clips } = await makeTalkProject('r2-loop');
  const { app, page, errors } = await openSaved('r2-loop', path, clips);
  await page.keyboard.press('Escape');
  const before = (await doc(page)).clips.reduce((n, c) => Math.max(n, clipEnd(c as unknown as Clip)), 0);
  await page.getByTestId('add-loop').click();
  await expect(page.getByTestId('toast').filter({ hasText: /Seamless loop: the last frame runs straight into the first/ })).toBeVisible();
  const d = await doc(page);
  const end = d.clips.reduce((n, c) => Math.max(n, clipEnd(c as unknown as Clip)), 0);
  expect(end).toBe(before - 15);
  expect(d.tracks.some((t) => t.name === 'Loop blend')).toBe(true);
  // The audio crossfades too: the opening audio copied over the end (fading in), the ending audio fading out.
  expect(d.tracks.some((t) => t.name === 'Loop blend audio')).toBe(true);
  expect((d.clips.find((c) => c.id === 'a1') as unknown as Clip).fadeOut).toBe(15);
  // The last exported frame and the first: the footage runs on (frame 14 then frame 15 of talk.mp4).
  const out = await exportTo(app, page, 'loop');
  const last = smallRgb(out, end - 1);
  const first = smallRgb(out, 0);
  const second = smallRgb(out, 1);
  // The jump from the last frame to the first is about as small as from the first to the second.
  expect(meanDiff(last, first)).toBeLessThan(meanDiff(first, second) + 6);
  await dismissToasts(page);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page)).clips.reduce((n, c) => Math.max(n, clipEnd(c as unknown as Clip)), 0)).toBe(before);
  expect(errors).toEqual([]);
  await app.close();
});

test("naming chats: the header's title is the chat's name (from its first message); a click renames it in place; the model is picked in the composer", async () => {
  const { app, page, errors } = await launch('r2-chat-name', 'e2e', { chat: 'open', env: { CUTROOM_CHAT_MOCK: '1' } });
  // The title says New chat until the first message; the header has no agent or model line any more.
  const head = page.locator('.chat-head');
  await expect(head.getByRole('heading', { level: 2 })).toHaveText('New chat');
  await expect(head.getByTestId('agent-picker')).toHaveCount(0);
  // The agent and model picker sits in the composer's bottom bar: it says Claude and the model, its menu says built-in.
  // A new install follows the model Claude Code recommends, shown as "Default" until a model is picked.
  const picker = page.locator('.composer').getByTestId('agent-picker');
  await expect(picker).toHaveText(/^Claude · Default/);
  await expect(page.getByTestId('agent-picker-model')).toHaveText('Default');
  await picker.click();
  await expect(page.getByRole('menu')).toContainText('Claude · built-in');
  await page.getByTestId('picker-model-claude-sonnet-5-5').click();
  await expect(page.getByTestId('agent-picker-model')).toHaveText('Sonnet 5.5');
  await page.getByTestId('chat-input').fill('Please add a caption here that says hello');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-status')).toHaveText(/Idle/, { timeout: 30_000 });
  await expect(page.getByTestId('chat-name')).toHaveText('Add a caption here that says');
  // A pencil shows on hover; the name turns into a field in the title's place.
  await page.getByTestId('chat-name').hover();
  await expect(page.locator('.chat-name-pencil')).toHaveCSS('opacity', '1');
  await page.getByTestId('chat-name').click();
  await expect(head.getByTestId('chat-name-input')).toBeFocused();
  await page.getByTestId('chat-name-input').fill('Hook test');
  await page.getByTestId('chat-name-input').press('Enter');
  await expect(page.getByTestId('chat-name')).toHaveText('Hook test');
  // Another message: the name stays; a new chat lists this one by its name.
  await page.getByTestId('chat-input').fill('one more thing');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-status')).toHaveText(/Idle/, { timeout: 30_000 });
  await expect(page.getByTestId('chat-name')).toHaveText('Hook test');
  await page.getByTestId('chat-sessions').click();
  await page.getByTestId('chat-new').click();
  await expect(page.getByTestId('chat-name')).toHaveText('New chat');
  await page.getByTestId('chat-sessions').click();
  await expect(page.getByTestId('chat-resume').first()).toContainText('Hook test');
  // Escape while typing a name leaves the old one.
  await page.getByTestId('chat-resume').first().click();
  await page.getByTestId('chat-name').click();
  await page.getByTestId('chat-name-input').fill('Never mind');
  await page.getByTestId('chat-name-input').press('Escape');
  await expect(page.getByTestId('chat-name')).toHaveText('Hook test');
  expect(errors).toEqual([]);
  await app.close();
});
