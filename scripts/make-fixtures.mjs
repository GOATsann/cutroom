// Generates the small test videos used by the end-to-end tests:
// - testsrc-720p-8s.mp4: 8 s, 1280x720, 30 fps test pattern with a frame counter and a 440 Hz tone.
// - testsrc-180p-8s.mp4: the same at 320x180 (long exports, where only timing and segments matter).
// - rotated-phone-3s.mp4: 3 s stored as 1280x720 with a 90-degree display rotation, like phone footage.
// - bars-360p-3s.mp4: 3 s, 640x360 colour bars (a visibly different file, for replace-on-disk tests).
// - tone-2s.wav: 2 s of audio only.
// - logo-400x200.png, circle-alpha-200.png (see-through), sticker-2frames.gif (animated): stills.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'tests', 'fixtures');
const main = join(dir, 'testsrc-720p-8s.mp4');
const rotated = join(dir, 'rotated-phone-3s.mp4');
const bars = join(dir, 'bars-360p-3s.mp4');
const tone = join(dir, 'tone-2s.wav');

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], { stdio: 'inherit', timeout: 120_000 });
}

export function makeFixtures({ force = false } = {}) {
  mkdirSync(dir, { recursive: true });
  if (force || !existsSync(main)) {
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=8',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '30',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', main,
    ]);
  }
  if (force || !existsSync(rotated)) {
    // Same encode as phone footage: stored landscape, shown upright through the display matrix.
    const tmp = join(dir, 'rotated-source.tmp.mp4');
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=3',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '30', tmp,
    ]);
    ffmpeg(['-display_rotation:v:0', '90', '-i', tmp, '-c', 'copy', '-movflags', '+faststart', rotated]);
    execFileSync('rm', [tmp]);
  }
  if (force || !existsSync(bars)) {
    ffmpeg([
      '-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=30:duration=3',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '30', '-movflags', '+faststart', bars,
    ]);
  }
  // The same test pattern and tone at 320x180, for long exports where only the timing and the
  // segments matter (decoding 720p for minutes of output was most of their time).
  const small = join(dir, 'testsrc-180p-8s.mp4');
  if (force || !existsSync(small)) {
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=8',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '30',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', small,
    ]);
  }
  if (force || !existsSync(tone)) {
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=2', '-c:a', 'pcm_s16le', tone]);
  }
  // A small still image (a "logo") for image clips: test pattern, 400x200 PNG.
  const logo = join(dir, 'logo-400x200.png');
  if (force || !existsSync(logo)) {
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=400x200:rate=1:duration=1', '-frames:v', '1', logo]);
  }
  // A see-through PNG: an opaque red circle on a transparent square (its hidden pixels are red too,
  // so a lost alpha channel shows as a red square).
  const circle = join(dir, 'circle-alpha-200.png');
  if (force || !existsSync(circle)) {
    ffmpeg(['-f', 'lavfi', '-i', 'color=red:s=200x200,format=rgba,geq=r=255:g=0:b=0:a=if(lt(hypot(X-100\\,Y-100)\\,80)\\,255\\,0)', '-frames:v', '1', '-update', '1', circle]);
  }
  // An animated GIF: green, then red. Cutroom shows a GIF's first frame (green), in the preview and the export.
  const gif = join(dir, 'sticker-2frames.gif');
  if (force || !existsSync(gif)) {
    ffmpeg(['-f', 'lavfi', '-i', 'color=green:s=120x120:r=2:d=1,format=rgb24[a];color=red:s=120x120:r=2:d=1,format=rgb24[b];[a][b]concat=n=2:v=1', '-f', 'gif', gif]);
  }
  return [main, small, rotated, bars, tone, logo, circle, gif];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(makeFixtures({ force: process.argv.includes('--force') }).join('\n'));
}
