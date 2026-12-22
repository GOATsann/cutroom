// Builds Cutroom's bundled sound effects (resources/sfx/*.ogg) from their recipes, and measures them.
//
//   node scripts/make-sfx.mjs build --kenney <folder> --encoder <ffmpeg with libvorbis> [--only pop,click] [--out <folder>]
//   node scripts/make-sfx.mjs measure <file.ogg> [more files]
//   node scripts/make-sfx.mjs sheet <out.png> <file.ogg> [more files]   (one waveform + spectrogram image of them all)
//
// --kenney: a folder holding Kenney's CC0 packs unzipped as digital/ (Digital Audio), impact/ (Impact
// Sounds), interface/ (Interface Sounds), rpg/ (RPG Audio), scifi/ (Sci-fi Sounds) and ui/ (UI Audio),
// from kenney.nl. --encoder: an ffmpeg built with libvorbis, used only for the final encode (the plain
// `ffmpeg` on PATH renders and measures). BtbN's static builds (the ffmpeg Cutroom pins for Linux and
// Windows, src/main/ffmpegBundle.ts) have libvorbis; Cutroom's own macOS build
// (scripts/build-ffmpeg-mac.sh) and Homebrew's do not. The build stops at once, saying so, when the
// encoder has no libvorbis. Sources and licenses: LICENSES/sfx.md.
//
// Every sound goes through the same steps:
//   1. render the recipe (Kenney recordings and/or ffmpeg synthesis, layered) to 48 kHz mono float,
//      through a 20 Hz high-pass (no DC offset or sub-sonic rumble);
//   2. trim: the sound starts 1 ms before its first sample at 1% of its peak (-40 dB), and ends where it
//      stays 55 dB under its peak; a 1 ms fade in over that lead and a short fade out (20% of the
//      length, 8 to 40 ms);
//   3. loudness: gain so its loudest 400 ms (EBU R128 momentary loudness, K-weighted) is -16 LUFS,
//      with at most 8 dB of peak limiting (a look-ahead limiter at -1.5 dBFS); a sound that would need
//      more limiting is turned down instead, so short hits keep their punch;
//   3b. no DC offset: any mean left after the high-pass is taken out, shaped like the fades;
//   4. encode Ogg Vorbis (libvorbis q5, mono, 48 kHz); when the encode's true peak is over -1.2 dBTP,
//      turn the samples down by the difference and encode again; then check: at least 0.15 s, starts within 5 ms,
//      true peak (4x oversampled) at or under -1 dBTP. A failed check stops the build.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const RATE = 48000;
const TARGET_LUFS = -16;
const CEILING_DB = -1.5;
const MAX_LIMIT_DB = 8;

// ------------------------------------------------------------------ recipes
//
// A recipe is layers mixed together, then `post` filters. A layer is a Kenney file (`src`, relative to
// --kenney) or an ffmpeg source (`lavfi`), with its own filters (`af`), a start time (`at`, seconds)
// and a level (`gain`, dB). Synthesis uses aevalsrc (math of t), anoisesrc and sine. Very spiky
// recordings (glass, coins, page turn, typing, shutter) get a fast compressor first, so their body,
// not one spike, sets their level.

/** A pseudo-random number in [0, 1) for slice k (a hash, so the build is the same every time). */
const hash = (k, salt) => `abs(mod(sin((${k})*12.9898+${salt})*43758.5453,1))`;

export const RECIPES = [
  {
    name: 'whoosh',
    // Pink noise through a band-pass that sweeps up and back down, under a swell: air passing by.
    layers: [{ lavfi: 'anoisesrc=c=pink:r=48000:d=0.9:a=0.9:s=7', af: "volume='0.9*pow(sin(PI*t/0.9),2.2)':eval=frame,bandpass=f=900:w=1.2,highpass=f=150,lowpass=f=6000" }],
  },
  {
    name: 'swoosh',
    layers: [{ lavfi: 'anoisesrc=c=white:r=48000:d=0.45:a=0.7:s=3', af: "volume='pow(sin(PI*t/0.45),1.6)':eval=frame,bandpass=f=2200:w=1.4,highpass=f=400" }],
  },
  { name: 'swish', layers: [{ src: 'rpg/Audio/drawKnife1.ogg' }] },
  {
    name: 'pop',
    // A mouth pop: a sine that drops fast from 950 Hz to 230 Hz and dies in about 0.2 s, a click on
    // its front, and a pluck under it for texture.
    layers: [
      { lavfi: "aevalsrc='sin(2*PI*(230*t+720*0.012*(1-exp(-t/0.012))))*exp(-t/0.045)':s=48000:d=0.25" },
      { lavfi: "aevalsrc='(random(0)*2-1)*exp(-t/0.0015)':s=48000:d=0.02", af: 'highpass=f=1500', gain: -8 },
      { src: 'interface/Audio/drop_002.ogg', gain: -10 },
    ],
  },
  {
    name: 'click',
    // A mouse or button click with body: Kenney's click, a short low "thock" under it, and a small room.
    layers: [
      { src: 'interface/Audio/click_002.ogg' },
      { src: 'ui/Audio/click3.ogg', gain: -4 },
      { lavfi: "aevalsrc='sin(2*PI*170*t)*exp(-t/0.05)':s=48000:d=0.3", gain: -6 },
    ],
    post: 'aecho=0.8:0.6:23|41|67|97:0.3|0.2|0.12|0.07,apad=pad_dur=0.15',
  },
  {
    name: 'tick',
    // A clock tick: a wood-block knock (two resonances) with a short click and a small room.
    layers: [
      { lavfi: "aevalsrc='(0.7*sin(2*PI*2300*t)*exp(-t/0.02)+0.5*sin(2*PI*3570*t)*exp(-t/0.012)+0.3*sin(2*PI*1150*t)*exp(-t/0.03))':s=48000:d=0.2" },
      { lavfi: "aevalsrc='(random(0)*2-1)*exp(-t/0.001)':s=48000:d=0.01", af: 'highpass=f=2500', gain: -6 },
      { src: 'impact/Audio/impactWood_light_002.ogg', gain: -8, af: 'highpass=f=600' },
    ],
    post: 'aecho=0.8:0.6:19|37|61|89:0.3|0.2|0.12|0.07,apad=pad_dur=0.15',
  },
  {
    name: 'toggle',
    layers: [{ src: 'interface/Audio/toggle_001.ogg' }, { src: 'ui/Audio/switch2.ogg', at: 0.05, gain: -3 }],
    post: 'aecho=0.8:0.4:29:0.2,apad=pad_dur=0.08',
  },
  {
    name: 'blip',
    // A short two-note blip (a fifth up), square-ish sines with quick decays.
    layers: [
      { lavfi: "aevalsrc='tanh(3*sin(2*PI*988*t))*exp(-t/0.03)':s=48000:d=0.09" },
      { lavfi: "aevalsrc='tanh(3*sin(2*PI*1480*t))*exp(-t/0.06)':s=48000:d=0.22", at: 0.065 },
    ],
    post: 'lowpass=f=7000,aecho=0.8:0.35:37:0.18',
  },
  {
    name: 'ding',
    // A bright bell ding: partials of a small bell (1, 2.76, 5.4 times 1320 Hz), long ring.
    layers: [
      {
        lavfi: "aevalsrc='(sin(2*PI*1320*t)*exp(-t/0.45)+0.45*sin(2*PI*3643*t)*exp(-t/0.16)+0.2*sin(2*PI*7128*t)*exp(-t/0.06))*(1-exp(-t/0.0008))':s=48000:d=1.2",
      },
      { src: 'interface/Audio/confirmation_001.ogg', gain: -9 },
    ],
  },
  { name: 'bell', layers: [{ src: 'impact/Audio/impactBell_heavy_000.ogg' }] },
  { name: 'notification', layers: [{ src: 'digital/Audio/twoTone1.ogg' }] },
  { name: 'error', layers: [{ src: 'interface/Audio/error_006.ogg' }] },
  {
    name: 'riser',
    // A rising sine sweep (exponential, 180 Hz to 1.5 kHz) over noise that opens up, 2 s, cut at the top.
    layers: [
      { lavfi: "aevalsrc='0.5*sin(2*PI*180*2/log(8.33)*(exp(log(8.33)*t/2)-1))*(t/2)^1.5':s=48000:d=2" },
      { lavfi: 'anoisesrc=c=white:r=48000:d=2:a=0.5:s=5', af: "volume='(t/2)^2.2':eval=frame,highpass=f=1500" },
    ],
  },
  {
    name: 'impact',
    // A hard hit: Kenney's heavy punch with a sub thump (a 58 Hz sine dropping to 42 Hz) under it.
    layers: [
      { src: 'impact/Audio/impactPunch_heavy_000.ogg' },
      { lavfi: "aevalsrc='sin(2*PI*(42*t+16*0.08*(1-exp(-t/0.08))))*exp(-t/0.16)':s=48000:d=0.7", gain: -3 },
    ],
  },
  { name: 'boom', layers: [{ src: 'scifi/Audio/lowFrequency_explosion_000.ogg' }] },
  { name: 'explosion', layers: [{ src: 'scifi/Audio/explosionCrunch_000.ogg' }] },
  { name: 'glass', layers: [{ src: 'impact/Audio/impactGlass_medium_000.ogg' }], post: 'acompressor=threshold=-14dB:ratio=3:attack=0.2:release=30:knee=2' },
  {
    name: 'typing',
    layers: [
      { src: 'ui/Audio/click1.ogg', at: 0 },
      { src: 'ui/Audio/click3.ogg', at: 0.13 },
      { src: 'ui/Audio/click2.ogg', at: 0.24 },
      { src: 'ui/Audio/click5.ogg', at: 0.41 },
      { src: 'ui/Audio/click4.ogg', at: 0.5 },
      { src: 'ui/Audio/click1.ogg', at: 0.66, gain: -2 },
      { src: 'ui/Audio/click2.ogg', at: 0.79 },
      { src: 'ui/Audio/click3.ogg', at: 0.88, gain: -1 },
      { src: 'ui/Audio/click5.ogg', at: 1.07 },
      { src: 'ui/Audio/click4.ogg', at: 1.18 },
      { src: 'ui/Audio/click1.ogg', at: 1.36, gain: -3 },
    ],
    post: 'aecho=0.8:0.3:17:0.15,acompressor=threshold=-30dB:ratio=4:attack=0.5:release=80:knee=4',
  },
  {
    name: 'camera-shutter',
    // Shutter open and close (two mechanical clicks 70 ms apart), a noise burst of the curtain, a room.
    layers: [
      { src: 'ui/Audio/mouseclick1.ogg' },
      { lavfi: "aevalsrc='(random(0)*2-1)*exp(-t/0.012)':s=48000:d=0.08", af: 'bandpass=f=3500:w=1.5', at: 0.004, gain: -6 },
      { src: 'ui/Audio/mouserelease1.ogg', at: 0.07 },
      { lavfi: "aevalsrc='(random(0)*2-1)*exp(-t/0.02)':s=48000:d=0.1", af: 'bandpass=f=2000:w=1.5', at: 0.072, gain: -9 },
    ],
    post: 'acompressor=threshold=-30dB:ratio=4:attack=0.5:release=80:knee=4,aecho=0.8:0.5:21|43|71:0.3|0.18|0.1,apad=pad_dur=0.1',
  },
  { name: 'bleep', layers: [{ lavfi: 'sine=f=1000:r=48000:d=1' }] },
  {
    name: 'glitch',
    // Digital stutter, 0.6 s: 28 ms slices, each a hashed pick of a square tone (200 Hz to 2.4 kHz),
    // noise or a gap, some slices repeating the one before (the stutter), bit-crushed.
    layers: [
      {
        lavfi: `aevalsrc='st(0,floor(t/0.028));st(1,${hash('ld(0)', 1)});st(2,${hash('ld(0)', 7)});st(3,if(lt(ld(2),0.35),ld(0)-1,ld(0)));st(4,${hash('ld(3)', 3)});if(lt(ld(1),0.14),0,if(lt(ld(4),0.3),(random(0)*2-1)*0.8,sgn(sin(2*PI*(200+2200*ld(4))*mod(t,0.028)))*0.7))*lt(mod(t,0.028),0.024)':s=48000:d=0.6`,
        af: 'acrusher=bits=6:mode=lin:aa=0:samples=3',
      },
      { src: 'scifi/Audio/computerNoise_000.ogg', gain: -8, af: 'atrim=0:0.6,acrusher=bits=8:samples=2' },
    ],
    post: 'lowpass=f=9000',
  },
  { name: 'laser', layers: [{ src: 'digital/Audio/laser1.ogg' }] },
  { name: 'zap', layers: [{ src: 'digital/Audio/zap1.ogg' }] },
  { name: 'power-up', layers: [{ src: 'digital/Audio/powerUp1.ogg' }] },
  { name: 'coins', layers: [{ src: 'rpg/Audio/handleCoins.ogg' }], post: 'acompressor=threshold=-30dB:ratio=4:attack=0.5:release=80:knee=4' },
  { name: 'page-turn', layers: [{ src: 'rpg/Audio/bookFlip1.ogg' }], post: 'acompressor=threshold=-30dB:ratio=4:attack=0.5:release=80:knee=4' },
];

// ------------------------------------------------------------------ audio helpers

function run(bin, args, opts = {}) {
  return execFileSync(bin, args, { maxBuffer: 512 * 1024 * 1024, timeout: 120_000, ...opts });
}

/** A file's sound as 48 kHz mono float samples (or at `rate`, keeping the channels interleaved). */
export function decode(path, { rate = RATE, mono = true } = {}) {
  const buf = run('ffmpeg', ['-v', 'error', '-i', path, ...(mono ? ['-ac', '1'] : []), '-ar', String(rate), '-f', 'f32le', '-']);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

const db = (x) => 20 * Math.log10(Math.max(x, 1e-12));
const peakOf = (s) => s.reduce((m, x) => Math.max(m, Math.abs(x)), 0);

/** One biquad over the samples (direct form 1). */
function biquad(x, [b0, b1, b2], [, a1, a2]) {
  const y = new Float64Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

/** The loudest 400 ms of 48 kHz mono samples, in LUFS (BS.1770 K-weighting, windows every 10 ms; past the end counts as silence). */
export function maxMomentary(s) {
  const k = biquad(biquad(s, [1.53512485958697, -2.69169618940638, 1.19839281085285], [1, -1.69065929318241, 0.73248077421585]), [1, -2, 1], [1, -1.99004745483398, 0.99007225036621]);
  const win = 0.4 * RATE;
  const step = 0.01 * RATE;
  const prefix = new Float64Array(k.length + 1);
  for (let i = 0; i < k.length; i += 1) prefix[i + 1] = prefix[i] + k[i] * k[i];
  let best = 0;
  for (let a = 0; a === 0 || a + win <= k.length + step; a += step) {
    const b = Math.min(k.length, a + win);
    best = Math.max(best, (prefix[b] - prefix[Math.min(a, k.length)]) / win);
  }
  return -0.691 + 10 * Math.log10(Math.max(best, 1e-12));
}

/** Where the sound starts: the first sample at 1% of the peak (-40 dB). */
export function leadSamples(s) {
  const t = peakOf(s) * 0.01;
  const i = s.findIndex((x) => Math.abs(x) >= t);
  return i < 0 ? s.length : i;
}

/** True peak of a file (4x oversampled: decoded at 192 kHz, every channel), dBTP. */
export function truePeak(path) {
  return db(peakOf(decode(path, { rate: 192000, mono: false })));
}

export function measure(path) {
  const s = decode(path);
  return { seconds: s.length / RATE, leadMs: (leadSamples(s) / RATE) * 1000, peakDb: db(peakOf(s)), truePeakDb: truePeak(path), lufs: maxMomentary(s) };
}

/** Gain that holds sample peaks under `ceiling` (linear): look-ahead min filter, 40 ms release, 2 ms smoothing. */
function limiterGain(s, ceiling) {
  const n = s.length;
  const L = Math.round(0.002 * RATE);
  const need = new Float64Array(n);
  for (let i = 0; i < n; i += 1) need[i] = Math.min(1, ceiling / Math.max(Math.abs(s[i]), 1e-12));
  const h = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let m = 1;
    for (let j = Math.max(0, i - L); j <= Math.min(n - 1, i + L); j += 1) m = Math.min(m, need[j]);
    h[i] = m;
  }
  const rel = 1 - Math.exp(-1 / (0.04 * RATE));
  const r = new Float64Array(n);
  let g = 1;
  for (let i = 0; i < n; i += 1) {
    g = Math.min(h[i], g + (1 - g) * rel);
    r[i] = g;
  }
  const out = new Float64Array(n);
  const half = L >> 1;
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    let cnt = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j += 1) {
      sum += r[j];
      cnt += 1;
    }
    out[i] = sum / cnt;
  }
  return out;
}

/** Steps 2 and 3: trim, fades, loudness and limiting. Returns the samples and what was done. */
export function finish(raw) {
  let s = Float64Array.from(raw);
  // Trim the front (keep 1 ms before the first sample at -40 dB re peak) and the tail (-55 dB re peak).
  const pre = Math.round(0.001 * RATE);
  const start = Math.max(0, leadSamples(raw) - pre);
  const tailT = peakOf(raw) * 10 ** (-55 / 20);
  let end = s.length;
  while (end > start + 1 && Math.abs(s[end - 1]) < tailT) end -= 1;
  s = s.slice(start, end);
  for (let i = 0; i < Math.min(pre, s.length); i += 1) s[i] *= i / pre;
  const fade = Math.round(Math.min(0.04, Math.max(0.008, (0.2 * s.length) / RATE)) * RATE);
  for (let i = 0; i < fade; i += 1) s[s.length - 1 - i] *= i / fade;
  // Loudness: the loudest 400 ms at TARGET_LUFS, with at most MAX_LIMIT_DB of limiting. Limiting takes
  // a little loudness away, so the gain is set again on the limited result (three passes).
  const ceiling = 10 ** (CEILING_DB / 20);
  const peakDb = db(peakOf(s));
  let gainDb = TARGET_LUFS - maxMomentary(s);
  let out = new Float32Array(0);
  let applied = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    gainDb = Math.min(gainDb, CEILING_DB + MAX_LIMIT_DB - peakDb);
    applied = gainDb;
    const gain = 10 ** (gainDb / 20);
    const g = s.map((x) => x * gain);
    const lim = limiterGain(g, ceiling);
    out = new Float32Array(g.length);
    for (let i = 0; i < g.length; i += 1) out[i] = g[i] * lim[i];
    const miss = TARGET_LUFS - maxMomentary(out);
    if (Math.abs(miss) < 0.2) break;
    gainDb += miss;
  }
  // No DC offset: what the 20 Hz high-pass leaves in the part kept (a decaying low thump or a square
  // wave is not symmetric) is taken out, shaped like the fades, so both ends stay at zero.
  const w = Float64Array.from(out, (_, i) => Math.min(1, i / pre, (out.length - 1 - i) / fade));
  const c = out.reduce((a, x) => a + x, 0) / w.reduce((a, x) => a + x, 0);
  for (let i = 0; i < out.length; i += 1) out[i] -= c * w[i];
  return { samples: out, gainDb: applied, limitedDb: Math.max(0, peakDb + applied - CEILING_DB), trimmedMs: (start / RATE) * 1000 };
}

function wav(path, samples) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); // IEEE float
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(32, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([h, data]));
}

/** Step 1: render a recipe's layers and post filters to mono float samples. */
export function render(recipe, kenney) {
  const args = ['-v', 'error'];
  const chains = [];
  recipe.layers.forEach((l, i) => {
    if (l.src) args.push('-i', join(kenney, l.src));
    else args.push('-f', 'lavfi', '-i', l.lavfi);
    const f = ['aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=mono'];
    if (l.af) f.push(l.af);
    if (l.at) f.push(`adelay=${Math.round(l.at * 1000)}`);
    if (l.gain) f.push(`volume=${l.gain}dB`);
    chains.push(`[${i}:a]${f.join(',')}[l${i}]`);
  });
  const n = recipe.layers.length;
  const mix = n > 1 ? `${recipe.layers.map((_, i) => `[l${i}]`).join('')}amix=inputs=${n}:normalize=0:duration=longest` : '[l0]anull';
  const graph = `${chains.join(';')};${mix}${recipe.post ? `,${recipe.post}` : ''},highpass=f=20[out]`;
  const buf = run('ffmpeg', [...args, '-filter_complex', graph, '-map', '[out]', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-']);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

/** Stop at once when the encoder cannot write Ogg Vorbis with libvorbis (ffmpeg's own "vorbis" encoder is experimental and poor). */
function needLibvorbis(encoder) {
  let list = '';
  try {
    list = run(encoder, ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    throw new Error(`Could not run "${encoder}". Pass --encoder <an ffmpeg built with libvorbis>.`);
  }
  if (!/^\s*A\S*\s+libvorbis\b/m.test(list)) {
    throw new Error(`"${encoder}" has no libvorbis encoder. Pass --encoder <an ffmpeg built with libvorbis>, for example BtbN's static build (github.com/BtbN/FFmpeg-Builds) on Linux or Windows. Cutroom's macOS build and Homebrew's ffmpeg have none.`);
  }
}

function build(opts) {
  needLibvorbis(opts.encoder);
  const only = opts.only ? new Set(opts.only.split(',')) : null;
  const out = opts.out ?? join(root, 'resources', 'sfx');
  const tmp = mkdtempSync(join(tmpdir(), 'cutroom-sfx-'));
  const rows = [];
  const failed = [];
  try {
    for (const r of RECIPES) {
      if (only && !only.has(r.name)) continue;
      const done = finish(render(r, opts.kenney));
      const w = join(tmp, `${r.name}.wav`);
      const dest = join(out, `${r.name}.ogg`);
      // Vorbis can put a peak a little higher than the samples had: turn down and encode again.
      for (let tries = 0; tries < 4; tries += 1) {
        wav(w, done.samples);
        run(opts.encoder, ['-v', 'error', '-y', '-i', w, '-c:a', 'libvorbis', '-q:a', '5', '-ac', '1', '-ar', String(RATE), '-map_metadata', '-1', dest]);
        const tp = truePeak(dest);
        if (tp <= -1.2) break;
        const k = 10 ** ((-1.25 - tp) / 20);
        done.samples = done.samples.map((x) => x * k);
        done.gainDb += 20 * Math.log10(k);
      }
      const m = measure(dest);
      const bad = [m.seconds < 0.15 && 'shorter than 0.15 s', m.leadMs > 5 && 'starts late', m.truePeakDb > -1 && 'true peak over -1 dBTP'].filter(Boolean);
      rows.push({ name: r.name, ...m, gainDb: done.gainDb, limitedDb: done.limitedDb });
      if (bad.length) failed.push(`${r.name}: ${bad.join(', ')}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  report(rows);
  if (failed.length) throw new Error(`Failed checks:\n${failed.join('\n')}`);
}

function report(rows) {
  const f = (x, d = 1) => x.toFixed(d).padStart(6);
  console.log('name              seconds  lead ms  peak dB  TP dBTP  max M LUFS  gain dB  limited dB');
  for (const r of rows) console.log(`${r.name.padEnd(16)} ${f(r.seconds, 3)}  ${f(r.leadMs)}  ${f(r.peakDb)}  ${f(r.truePeakDb)}  ${f(r.lufs)}      ${r.gainDb === undefined ? '     ' : f(r.gainDb)}  ${r.limitedDb === undefined ? '' : f(r.limitedDb)}`);
}

/** One image: each file's waveform over its spectrogram, side by side in the order given (0.25 s apart). */
function sheet(png, files) {
  const tmp = mkdtempSync(join(tmpdir(), 'cutroom-sfx-sheet-'));
  try {
    const gap = new Float32Array(0.25 * RATE);
    const parts = files.flatMap((f) => [decode(f), gap]);
    const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      all.set(p, o);
      o += p.length;
    }
    const w = join(tmp, 'all.wav');
    wav(w, all);
    run('ffmpeg', ['-v', 'error', '-y', '-i', w, '-filter_complex', '[0:a]asplit[a][b];[a]showwavespic=s=2400x200:split_channels=0:colors=white[w];[b]showspectrumpic=s=2400x500:legend=0:scale=log:fscale=log[s];[w][s]vstack[out]', '-map', '[out]', '-frames:v', '1', png]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'measure') report(rest.map((p) => ({ name: p.split('/').pop().replace(/\.ogg$/, ''), ...measure(p) })));
  else if (cmd === 'sheet') sheet(rest[0], rest.slice(1));
  else if (cmd === 'build') {
    const opts = {};
    for (let i = 0; i < rest.length; i += 2) opts[rest[i].replace(/^--/, '')] = rest[i + 1];
    if (!opts.kenney || !opts.encoder) throw new Error('build needs --kenney <folder> and --encoder <ffmpeg with libvorbis>');
    build(opts);
  } else console.log('Usage: node scripts/make-sfx.mjs build --kenney <folder> --encoder <ffmpeg> [--only a,b] [--out dir] | measure <files> | sheet <out.png> <files>');
}
