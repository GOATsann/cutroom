import { join } from 'node:path';
import { type Page } from '@playwright/test';
import { dismissToasts, doc, expect, makeTalkProject, openSaved, root, run, shot, test } from './helpers';

const speech = (name: string) => join(root, 'tests', 'fixtures', `speech-${name}.flac`);

/**
 * Sync by audio from the clip menu: two cameras that recorded the same talk, laid one after the
 * other, end up on top of each other at the same moment, in one undo step.
 */

type C = { id: string; trackId: string; start: number; in: number };
const clip = async (page: Page, id: string) => ((await doc(page)).clips as unknown as C[]).find((c) => c.id === id)!;
const clipEl = (page: Page, id: string) => page.locator(`[data-testid=clip][data-clip-id="${id}"]`);

test('two cameras line up by their sound; a silent video stays; one undo', async () => {
  const cam = (id: string, sec: number, sound = true) => ({ id, name: `${id}.mp4`, kind: 'video' as const, probe: { durationSec: sec, hasVideo: true, hasAudio: sound, width: 320, height: 180, fps: 30 }, proxy: null });
  const saved = await makeTalkProject('sync-sound', (run2, ed, dir) => {
    for (const c of [...ed.doc.clips]) if (ed.doc.clips.some((x) => x.id === c.id)) run2({ type: 'deleteClip', clipId: c.id });
    const v1 = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
    for (const [id, sec, sound] of [['wide', 8, true], ['close', 5, true], ['screen', 8, false]] as const) run2({ type: 'addMedia', media: { ...cam(id, sec, sound), path: join(dir, 'media', `${id}.mp4`) } });
    run2({ type: 'addTrack', track: { id: 'cams', name: 'Cameras', kind: 'video' }, index: 0 });
    run2({ type: 'addClip', clip: { id: 'k-screen', trackId: v1, mediaId: 'screen', start: 0, in: 0, out: 240 } });
    run2({ type: 'addClip', clip: { id: 'k-wide', trackId: 'cams', mediaId: 'wide', start: 0, in: 0, out: 240 } });
    run2({ type: 'addClip', clip: { id: 'k-close', trackId: 'cams', mediaId: 'close', start: 240, in: 0, out: 150 } });
  });
  const media = join(saved.dir, 'media');
  const ff = async (args: string[]) => {
    const r = await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout: 60_000 });
    expect(r.status, String(r.stderr)).toBe(0);
  };
  const talk = join(media, 'talk-all.wav');
  await ff(['-i', speech('first'), '-i', speech('kitchen'), '-i', speech('second'), '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1,aresample=48000,apad', '-t', '8', talk]);
  const picture = (hz: number, sec: number) => ['-f', 'lavfi', '-i', `testsrc2=s=320x180:r=30:d=${sec},hue=h=${hz}`];
  await ff([...picture(0, 8), '-i', talk, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(media, 'wide.mp4')]);
  // The second camera starts 2 s later, further away: quieter, duller, with hiss.
  await ff([...picture(120, 5), '-ss', '2', '-i', talk, '-f', 'lavfi', '-i', 'anoisesrc=a=0.004:d=5:r=48000', '-filter_complex', '[1:a]volume=0.3,lowpass=f=3000[q];[q][2:a]amix=inputs=2:normalize=0[o]', '-map', '0:v', '-map', '[o]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '5', join(media, 'close.mp4')]);
  await ff([...picture(200, 8), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(media, 'screen.mp4')]);

  const { page, errors } = await openSaved('sync-sound', saved.path, saved.clips);
  // One clip alone: the item is there, greyed out, and its tip says what to do.
  await clipEl(page, 'k-wide').click();
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await expect(page.getByTestId('clip-menu-sync-sound')).toBeDisabled();
  await page.keyboard.press('Escape');
  // All three, from the menu of the wide one: it stays, the close one moves onto it.
  await clipEl(page, 'k-close').click({ modifiers: ['Shift'] });
  await clipEl(page, 'k-screen').click({ modifiers: ['Shift'] });
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await shot(page, 'sync-sound-menu');
  await page.getByTestId('clip-menu-sync-sound').click();
  await expect.poll(async () => Math.abs((await clip(page, 'k-close')).start - 60)).toBeLessThanOrEqual(1);
  expect(await clip(page, 'k-wide')).toMatchObject({ start: 0, in: 0, trackId: 'cams' });
  expect((await clip(page, 'k-screen')).start).toBe(0);
  expect((await clip(page, 'k-close')).trackId).not.toBe('cams');
  await expect(page.getByText('Synced 1 clip to "wide.mp4"').first()).toBeVisible();
  await shot(page, 'sync-sound-done');
  // Again: nothing to do, and it says so.
  await dismissToasts(page);
  await clipEl(page, 'k-wide').click({ button: 'right' });
  await page.getByTestId('clip-menu-sync-sound').click();
  await expect(page.getByText('These clips are already in sync.')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => await clip(page, 'k-close')).toMatchObject({ start: 240, trackId: 'cams' });
  expect(((await doc(page)).tracks as unknown as { kind: string }[]).filter((t) => t.kind === 'video')).toHaveLength(2);
  expect(errors).toEqual([]);
});
