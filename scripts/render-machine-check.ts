/**
 * The real check for render machines: adds a machine the way Settings does (the consent
 * question is answered on the command line), runs Test (installs the worker and its tools), then ONE
 * short job of each type through the same router and job code the app uses, and prints the times.
 * Run it with scripts/render-machine-check.mjs (it bundles this file for plain Node first):
 *
 *   node scripts/render-machine-check.mjs --host my-gpu-box --yes
 *   node scripts/render-machine-check.mjs --host my-gpu-box --pre-run "my-gpu-lock --" --yes
 *   node scripts/render-machine-check.mjs --local     (the export and captions on this computer, to compare)
 *
 * --host is the SSH host of the machine (a host name, an address or a name from your SSH config).
 * --pre-run is the machine's "run before each job" (a command ending with "--" wraps the job).
 * --busy-cmd "<command>" also checks waiting: the command runs on the machine over SSH and must hold
 * whatever --pre-run waits for (for about 40 s), so the job has to wait for it and then run.
 *
 * It never runs the app. The fixtures come from scripts/make-fixtures.mjs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Editor, type Author } from '../src/core';
import { runExport } from '../src/main/export/job';
import { LocalFfmpegTarget } from '../src/main/export/target';
import { transcribe } from '../src/main/stt/run';
import { findTool, probeFile } from '../src/main/ffprobe';
import { MachineService } from '../src/main/machines/service';
import { SshTransport } from '../src/main/machines/transport';
import { RoutedExportTarget, captionsRoute, routedAnimationTarget, routedCutout } from '../src/main/machines/hooks';
import { workerBundle as workerBundleOf } from '../src/main/machines/bundle';
import { probeLength } from '../src/main/machines/jobs';

const args = process.argv.slice(2);
const opt = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const root = resolve(__dirname, '..');
const long = process.argv.includes('--long');
const fixtures = join(root, 'tests', 'fixtures');
const USER: Author = { kind: 'user', name: 'You' } as Author;
const log = (...a: unknown[]) => console.log('[check]', ...a);
let uploadedNote = '';
const secs = (t0: number) => Math.round((Date.now() - t0) / 100) / 10;

/** 3 s of the test pattern, or with --export-clip <file> 5 s (frames 300 to 450) of a real clip at its own size. */
function exportDoc(clip?: { path: string; width: number; height: number; durationSec: number }) {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  const m = clip ?? { path: join(fixtures, 'testsrc-720p-8s.mp4'), width: 1280, height: 720, durationSec: 8 };
  exec({ type: 'setSettings', settings: { width: m.width, height: m.height, fps: 30 } });
  exec({ type: 'addMedia', media: { id: 'src', path: m.path, name: 'src.mp4', kind: 'video', probe: { durationSec: m.durationSec, hasVideo: true, hasAudio: true, width: m.width, height: m.height, fps: 30 }, proxy: null } });
  exec({ type: 'addClip', clip: { id: 'c1', trackId: v, mediaId: 'src', start: 0, in: clip ? 300 : 30, out: clip ? 450 : 120 } });
  return ed.doc;
}

// The project's own frame (Aspect ratio and Resolution: Project, src/core/exportSize.ts).
const EXPORT_OPTIONS = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video', loudness: -14 } as const;

const ANIM_CODE = `import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
export default function Title({ title }: { title: string }) {
  const f = useCurrentFrame();
  const o = interpolate(f, [0, 15], [0, 1], { extrapolateRight: 'clamp' });
  const y = interpolate(f, [0, 20], [40, 0], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ opacity: o, transform: \`translateY(\${y}px)\`, fontSize: 64, fontWeight: 800, color: 'white', background: '#e2582e', padding: '12px 28px', borderRadius: 12 }}>{title}</div>
    </AbsoluteFill>
  );
}`;

async function local(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cutroom-rmcheck-'));
  try {
    let t0 = Date.now();
    await runExport({ doc: exportDoc(), options: EXPORT_OPTIONS as never, texts: [], outFile: join(dir, 'local.mp4'), workDir: join(dir, 'work'), stamps: new Map() }, new LocalFfmpegTarget({ timeoutMs: 600_000, stallMs: 120_000 }), { progress: () => undefined }, new AbortController().signal);
    log(`LOCAL export 3 s: ${secs(t0)} s, ${(await stat(join(dir, 'local.mp4'))).size} bytes`);
    const stt = join(process.env.HOME ?? '', 'Library', 'Caches', 'cutroom-tests', 'stt');
    const p = await probeFile(join(fixtures, 'speech-kitchen.flac'));
    await mkdir(join(dir, 'stt'), { recursive: true });
    t0 = Date.now();
    const r = await transcribe({ bin: join(stt, 'bin', 'b5907', 'whisper-cli'), model: join(stt, 'models', 'ggml-small.bin'), modelId: 'small', ffmpeg: findTool('ffmpeg')!, file: join(fixtures, 'speech-kitchen.flac'), language: 'en', workDir: join(dir, 'stt'), threads: 4 });
    log(`LOCAL captions (small, ${p.probe?.durationSec?.toFixed(1)} s of speech): ${secs(t0)} s, ${r.words.length} words: "${r.words.map((w) => w.text).join(' ').slice(0, 120)}"`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Times each worker run on the machine (its own time, apart from the copies over the network). */
class TimedTransport extends SshTransport {
  override async stream(...a: Parameters<SshTransport['stream']>) {
    const t = Date.now();
    const r = await super.stream(...a);
    if (a[1].includes("'run'")) log(`  machine time of that run: ${secs(t)} s`);
    return r;
  }
}

async function remote(): Promise<void> {
  const host = opt('--host');
  if (!host || host.startsWith('-')) {
    console.error('Usage: node scripts/render-machine-check.mjs --host <ssh host> [--pre-run "<command> --"] [--busy-cmd "<command>"] [--yes]\n       node scripts/render-machine-check.mjs --local');
    process.exitCode = 1;
    return;
  }
  const busyCmd = opt('--busy-cmd');
  if (args.includes('--busy') && !busyCmd) {
    console.error('--busy needs --busy-cmd "<command>": a command that runs on the machine and holds what --pre-run waits for.');
    process.exitCode = 1;
    return;
  }
  const preRun = opt('--pre-run') ?? '';
  const dir = await mkdtemp(join(tmpdir(), 'cutroom-rmcheck-'));
  const downloads = join(dir, 'downloads');
  const svc = new MachineService({
    dir,
    transport: new TimedTransport(),
    bundle: workerBundleOf(join(root, 'out', 'worker'), '0.1.0'),
    ask: async (q) => {
      log(`QUESTION: ${q.message}\n${q.detail}`);
      if (!args.includes('--yes')) return false;
      log('ANSWER: yes (--yes)');
      return true;
    },
    notify: (t) => log(`NOTIFICATION: ${t}`),
    autoTest: false,
  });
  if (args.includes('--cpu')) process.env.CUTROOM_RM_FORCE_CPU = '1';
  const tag = args.includes('--cpu') ? 'CPU' : 'GPU-if-any';
  try {
    const m = await svc.add({ name: 'GPU box', host, preRun }, 'You');
    log(`added ${m.name} (${m.id})`);
    // A per-job-type "run before each job" (the person's own setting, e.g. a shared lock for exports and captions).
    const shared = opt('--pre-run-shared');
    if (shared) for (const t of ['export', 'captions'] as const) await svc.setPreRunFor(m.id, t, shared);
    let t0 = Date.now();
    const test = await svc.runTest(m.id);
    log(`TEST: ${test.error ?? test.note} in ${secs(t0)} s;`, JSON.stringify(svc.view().machines[0]));
    log(`OFFER: ${JSON.stringify(svc.view().offer)}`);
    if (test.error) return;
    const only = (opt('--jobs') ?? 'export,cutout,captions,animation').split(',');
    for (const t of ['animation', 'cutout', 'export', 'captions'] as const) await svc.setOrder(t, [m.id]);
    const signal = new AbortController().signal;
    const where = (label: string) => (w: unknown) => log(`  ${label} where: ${JSON.stringify(w)}`);

    if (busyCmd) {
      // The machine is kept busy while the command runs: the job must wait ("GPU box is busy, waiting"), never fail, then run.
      const hold = spawn('ssh', ['-T', '--', host, busyCmd], { stdio: 'ignore' });
      await new Promise((r) => setTimeout(r, 3000));
      t0 = Date.now();
      const out = join(dir, 'busy.mp4');
      const target = new RoutedExportTarget(svc, new LocalFfmpegTarget({ timeoutMs: 1, stallMs: 1 }), { workDir: join(dir, 'busy-work'), fps: 30, downloads, where: where('busy export') });
      await runExport({ doc: exportDoc(), options: { ...EXPORT_OPTIONS, loudness: undefined } as never, texts: [], outFile: out, workDir: join(dir, 'busy-work'), stamps: new Map() }, target, { progress: () => undefined }, signal);
      log(`BUSY: the export waited and finished after ${secs(t0)} s (${(await probeLength(out)).frames} frames)`);
      hold.kill();
    }
    if (args.includes('--cancel')) {
      const abort = new AbortController();
      const run = routedCutout(svc, async () => {
        throw new Error('local');
      }, join(dir, 'cut-cancel'), downloads);
      let started = false;
      const p = run({ path: join(fixtures, 'testsrc-720p-8s.mp4'), stamp: 'cancel', from: 0, to: 240, fps: 30, width: 1280, height: 720, color: { matrix: 'bt709', range: 'tv' } }, { signal: abort.signal, progress: (v) => { if (v > 0.25 && !started) { started = true; setTimeout(() => abort.abort(), 1500); } }, reuse: null, where: () => undefined }).then(() => 'finished', (e: Error) => `stopped (${e.message})`);
      const how = await p;
      await new Promise((r) => setTimeout(r, 4000));
      const left = spawnSync('ssh', ['-T', host, 'find .cutroom-worker -mindepth 3 -maxdepth 3 -path "*/jobs/*" | wc -l; pgrep -f "[w]orker[.]cjs run" | wc -l'], { encoding: 'utf8' }).stdout.trim().split('\n');
      log(`CANCEL: the cut-out ${how}; job folders left on the machine: ${left[0]}, worker processes left: ${left[1]}`);
    }
    if (only.includes('export')) {
      t0 = Date.now();
      const out = join(dir, 'remote.mp4');
      const target = new RoutedExportTarget(svc, new LocalFfmpegTarget({ timeoutMs: 1, stallMs: 1 }), { workDir: join(dir, 'export-work'), fps: 30, downloads, where: where('export') });
      const notes = await runExport({ doc: exportDoc(), options: EXPORT_OPTIONS as never, texts: [], outFile: out, workDir: join(dir, 'export-work'), stamps: new Map() }, target, { progress: () => undefined }, signal);
      const len = await probeLength(out);
      log(`REMOTE [${tag}] export 3 s (loudness -14): ${secs(t0)} s, ${(await stat(out)).size} bytes, ${len.frames} frames, ${len.seconds} s; notes: ${notes.join(' | ')}`);
    }
    if (opt('--export-clip')) {
      const p = await probeFile(opt('--export-clip')!);
      const clip = { path: opt('--export-clip')!, width: p.probe!.width!, height: p.probe!.height!, durationSec: p.probe!.durationSec! };
      t0 = Date.now();
      const out = join(dir, 'clip.mp4');
      let sentNote = '';
      const target = new RoutedExportTarget(svc, new LocalFfmpegTarget({ timeoutMs: 1, stallMs: 1 }), { workDir: join(dir, 'clip-work'), fps: 30, downloads, where: (w) => { if (w.note?.startsWith('Sending')) sentNote = w.note; } });
      await runExport({ doc: exportDoc(clip), options: { ...EXPORT_OPTIONS, loudness: undefined } as never, texts: [], outFile: out, workDir: join(dir, 'clip-work'), stamps: new Map() }, target, { progress: () => undefined }, signal);
      const len = await probeLength(out);
      log(`REMOTE [${tag}] export 5 s of a real ${clip.width}x${clip.height} clip: ${secs(t0)} s, ${len.frames} frames, ${(await stat(out)).size} bytes; ${sentNote}`);
    }
    if (only.includes('captions')) {
      t0 = Date.now();
      const speech = opt('--speech') ?? join(fixtures, 'speech-kitchen.flac');
      const p = await probeFile(speech);
      const r = await captionsRoute(svc, downloads)({ file: speech, from: 0, to: p.probe?.durationSec ?? 10, language: 'en', keywords: '', model: 'small' }, { signal, progress: () => undefined, where: where('captions') });
      log(`REMOTE [${tag}] captions (small, ${p.probe?.durationSec?.toFixed(1)} s): ${secs(t0)} s, ${r?.words.length} words: "${r?.words.map((w) => w.text).join(' ').slice(0, 120)}"`);
    }
    if (only.includes('cutout')) {
      t0 = Date.now();
      const cut = join(dir, 'cutouts');
      const run = routedCutout(svc, async () => {
        throw new Error('local');
      }, cut, downloads);
      const files = await run({ path: join(fixtures, 'testsrc-720p-8s.mp4'), stamp: 'check', from: long ? 0 : 30, to: long ? 240 : 90, fps: 30, width: 1280, height: 720, color: { matrix: 'bt709', range: 'tv' } }, { signal, progress: () => undefined, reuse: null, where: where('cutout') });
      const a = await probeLength(files.preview);
      const b = await probeLength(files.matte);
      log(`REMOTE [${tag}] remove background ${long ? '8 s (240' : '2 s (60'} frames 720p): ${secs(t0)} s, preview ${a.frames} frames ${(await stat(files.preview)).size} bytes, matte ${b.frames} frames`);
    }
    if (opt('--clip')) {
      // A real long clip: only the used part goes up (segment.ts); the cut-out comes back checked.
      const clip = opt('--clip')!;
      const at = Number(opt('--at') ?? '30');
      const p = await probeFile(clip);
      const run = routedCutout(svc, async () => {
        throw new Error('local');
      }, join(dir, 'cut-clip'), downloads);
      t0 = Date.now();
      const fpsC = 30;
      const files = await run({ path: clip, stamp: 'clip', from: Math.round(at * fpsC), to: Math.round(at * fpsC) + 60, fps: fpsC, width: p.probe!.width!, height: p.probe!.height!, color: { matrix: 'bt709', range: 'tv' } }, { signal, progress: () => undefined, reuse: null, where: (w) => { if (w.note?.startsWith('Sending')) uploadedNote = w.note; } });
      log(`REMOTE [${tag}] remove background on a real ${p.probe?.durationSec?.toFixed(0)} s ${p.probe?.width}x${p.probe?.height} clip, 2 s at ${at} s: ${secs(t0)} s; preview ${(await probeLength(files.preview)).frames} frames; uploaded ${uploadedNote}`);
    }
    if (only.includes('animation')) {
      t0 = Date.now();
      const target = routedAnimationTarget(svc, { name: 'local', render: async () => { throw new Error('local'); } }, downloads);
      const recipe = { id: 'check', title: 'Check', code: ANIM_CODE, width: long ? 1280 : 640, height: long ? 720 : 360, fps: 30, frames: long ? 240 : 60, transparent: true, props: { title: 'Render machines' }, assets: [], by: USER };
      await target.render({ recipe, assets: [], webm: join(dir, 'anim.webm'), master: join(dir, 'anim.mov') }, { signal, progress: () => undefined, where: where('animation') });
      const a = await probeLength(join(dir, 'anim.webm'));
      const b = await probeLength(join(dir, 'anim.mov'));
      log(`REMOTE [${tag}] animation ${long ? '8 s (240 frames 1280x720' : '2 s (60 frames 640x360'}, 2D): ${secs(t0)} s, webm ${a.frames} frames, ProRes ${b.frames} frames ${(await stat(join(dir, 'anim.mov'))).size} bytes`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

void (args.includes('--local') ? local() : remote()).catch((e) => {
  console.error('[check] FAILED:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
