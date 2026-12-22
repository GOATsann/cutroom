import { describe, expect, it } from 'vitest';
import { Editor, type Author, type Doc } from '../../src/core';
import { validateKitExport } from '../../src/core/validate';
import { hardwareCandidates } from '../../src/main/export/hdrEncoder';
import { buildExportPlan, planRuns } from '../../src/main/export/plan';
import { fastSdrEncoder, hardwareSdrEncoder, referenceSdrEncoder, sdrEncodersFor, sdrHardwareCandidates, sdrHardwareLevels, sdrTrialArgs, trySdrHardware, withSdrEncoder } from '../../src/main/export/sdrEncoder';
import { cleanExportOptions } from '../../src/shared/export';

/**
 * The encoder of an SDR export (src/main/export/sdrEncoder.ts): which encoders a system may try,
 * the trial that proves one on this computer, the rule that picks one for a quality, and how a
 * segment is written for it.
 */

const USER: Author = { kind: 'user', name: 'You' };
const TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'];

function doc(): Doc {
  const ed = new Editor();
  const exec = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { width: 320, height: 180, fps: 30 } });
  exec({ type: 'addMedia', media: { id: 'a', path: '/m/a.mp4', name: 'a.mp4', kind: 'video', probe: { durationSec: 10, hasVideo: true, hasAudio: false, width: 320, height: 180, fps: 30 }, proxy: null } });
  exec({ type: 'addClip', clip: { id: 'c1', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'a', start: 0, in: 0, out: 60 } });
  return ed.doc;
}
const OPTIONS = { ratio: 'project', resolution: 'project', fps: 30, quality: 'medium', dynamicRange: 'sdr', captions: 'video' } as const;

describe('the SDR encoder: candidates and the rule', () => {
  it('each system tries its own hardware encoders, AMD on Windows among them, and HDR has its AMD encoder too', () => {
    expect(sdrHardwareCandidates('darwin')).toEqual(['h264_videotoolbox']);
    expect(sdrHardwareCandidates('win32')).toEqual(['h264_nvenc', 'h264_amf', 'h264_qsv']);
    expect(sdrHardwareCandidates('linux')).toEqual(['h264_nvenc', 'h264_qsv', 'h264_vaapi']);
    expect(hardwareCandidates('win32')).toContain('hevc_amf');
  });

  it('no hardware encoder is used at High, and VideoToolbox at no quality (its files were 2 to 3 times the size)', () => {
    for (const name of ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_vaapi', 'h264_videotoolbox']) expect(hardwareSdrEncoder(name, 'high'), name).toBeNull();
    expect(sdrHardwareLevels('h264_videotoolbox')).toEqual([]);
    expect(sdrHardwareLevels('h264_nvenc')).toEqual(['medium', 'small']);
    expect(hardwareSdrEncoder('h264_nope', 'medium')).toBeNull();
  });

  it('the software encoders: the reference is libx264 medium at CRF 18, 23, 28; the fast one is faster, one step lower', () => {
    expect(referenceSdrEncoder('high').codec).toEqual(['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', ...TAGS]);
    expect(referenceSdrEncoder('small').codec.slice(0, 6)).toEqual(['-c:v', 'libx264', '-preset', 'medium', '-crf', '28']);
    expect(fastSdrEncoder('high').codec.slice(0, 6)).toEqual(['-c:v', 'libx264', '-preset', 'faster', '-crf', '17']);
    expect(fastSdrEncoder('medium').codec.slice(0, 6)).toEqual(['-c:v', 'libx264', '-preset', 'faster', '-crf', '22']);
    expect(fastSdrEncoder('small').codec.slice(0, 6)).toEqual(['-c:v', 'libx264', '-preset', 'faster', '-crf', '27']);
  });

  it('the hardware encoders use a constant quantiser, the High profile and the same colour tags', () => {
    expect(hardwareSdrEncoder('h264_nvenc', 'medium')).toMatchObject({ name: 'h264_nvenc', hardware: true, sessions: 3, codec: ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-profile:v', 'high', '-rc', 'constqp', '-qp', '22', '-pix_fmt', 'yuv420p', ...TAGS] });
    expect(hardwareSdrEncoder('h264_nvenc', 'small')!.codec).toContain('26');
    expect(hardwareSdrEncoder('h264_amf', 'medium')!.codec).toEqual(['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'quality', '-profile:v', 'high', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20', '-qp_b', '20', '-pix_fmt', 'yuv420p', ...TAGS]);
    // VAAPI gets its frames on the GPU: an upload filter and a device, and no pixel format is named.
    const vaapi = hardwareSdrEncoder('h264_vaapi', 'small')!;
    expect(vaapi.global).toEqual(['-vaapi_device', '/dev/dri/renderD128']);
    expect(vaapi.filters).toEqual(['format=nv12', 'hwupload']);
    expect(vaapi.codec).not.toContain('-pix_fmt');
  });

  it('Automatic: the proven hardware encoder where it is used, with fast libx264 behind it; else fast libx264. Best quality: the reference, always', () => {
    const nv = { hardware: 'h264_nvenc' };
    expect(sdrEncodersFor(nv, 'medium', 'auto')).toMatchObject({ first: { name: 'h264_nvenc' }, fallback: { name: 'libx264' } });
    expect(sdrEncodersFor(nv, 'medium', 'auto').fallback!.codec).toContain('faster');
    // High never leaves libx264, whatever was found.
    expect(sdrEncodersFor(nv, 'high', 'auto')).toEqual({ first: fastSdrEncoder('high'), fallback: null });
    expect(sdrEncodersFor({ hardware: null }, 'small', 'auto')).toEqual({ first: fastSdrEncoder('small'), fallback: null });
    for (const q of ['high', 'medium', 'small'] as const) expect(sdrEncodersFor(nv, q, 'quality')).toEqual({ first: referenceSdrEncoder(q), fallback: null });
  });
});

describe('the SDR encoder: the trial on this computer', () => {
  const listed = ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder\n V....D h264_qsv             H.264 (Intel Quick Sync)\n V....D h264_amf             AMD AMF H.264 Encoder\n';
  const runner = (works: (codec: string, args: string[]) => boolean, list = listed) => {
    const tried: string[] = [];
    const run = async (args: string[]) => {
      if (args.includes('-encoders')) return { ok: true, out: list };
      const codec = args[args.indexOf('-c:v') + 1];
      const level = ['-qp', '-qp_i', '-global_quality'].find((o) => args.includes(o))!;
      tried.push(`${codec} ${args[args.indexOf(level) + 1]}`);
      return { ok: works(codec, args), out: '' };
    };
    return { run, tried };
  };

  it('the trial runs the encoder exactly as the export does, on a third of a second of frames', () => {
    const e = hardwareSdrEncoder('h264_vaapi', 'medium')!;
    const args = sdrTrialArgs(e);
    expect(args.slice(0, 4)).toEqual(['-v', 'error', '-nostdin', '-vaapi_device']);
    expect(args[args.indexOf('-vf') + 1]).toBe('format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=nv12,hwupload');
    expect(args.join(' ')).toContain(e.codec.join(' '));
    expect(args.slice(-3)).toEqual(['-f', 'null', '-']);
    expect(args).toContain('color=c=gray:s=320x240:r=30:d=0.34');
  });

  it('the first candidate that this ffmpeg lists and that encodes here at every quality it is used at', async () => {
    const all = runner(() => true);
    expect(await trySdrHardware({ platform: 'linux', run: all.run })).toEqual({ hardware: 'h264_nvenc' });
    expect(all.tried).toEqual(['h264_nvenc 22', 'h264_nvenc 26']);
    // NVENC is listed but does not open here (no card, an old driver): the next one is tried.
    const noNv = runner((c) => c !== 'h264_nvenc');
    expect(await trySdrHardware({ platform: 'win32', run: noNv.run })).toEqual({ hardware: 'h264_amf' });
    expect(noNv.tried).toEqual(['h264_nvenc 22', 'h264_amf 20', 'h264_amf 24']);
    // One setting refused: that encoder is not used at all.
    const half = runner((c, args) => c !== 'h264_nvenc' || args.includes('22'));
    expect(await trySdrHardware({ platform: 'linux', run: half.run })).toEqual({ hardware: 'h264_qsv' });
  });

  it('an encoder the ffmpeg does not list is never run; with none working the answer is software', async () => {
    const none = runner(() => false);
    expect(await trySdrHardware({ platform: 'linux', run: none.run })).toEqual({ hardware: null });
    // (h264_vaapi is not in this list of encoders, so it had no trial.)
    expect(none.tried).toEqual(['h264_nvenc 22', 'h264_qsv 20']);
  });

  it('a Mac runs no trial at all: its only candidate is used at no quality', async () => {
    const mac = runner(() => true, ' V....D h264_videotoolbox    VideoToolbox H.264 Encoder\n');
    let calls = 0;
    expect(await trySdrHardware({ platform: 'darwin', run: (a) => ((calls += 1), mac.run(a)) })).toEqual({ hardware: null });
    expect(calls).toBe(0);
  });
});

describe('the SDR encoder in the plan', () => {
  const plan = () => buildExportPlan(doc(), OPTIONS, { texts: [], reversed: new Map(), workDir: '/work' }, '/out/x.mp4');

  it('a segment says what the target needs; without a named encoder it is built in its canonical form', () => {
    const p = plan();
    expect(p.steps[0].video).toEqual({ quality: 'medium', encoder: 'auto', segmentBytes: 1.5 * 1024 ** 3 });
    expect(p.steps[p.steps.length - 1].video).toBeUndefined();
    const args = planRuns(p)[0].args;
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + referenceSdrEncoder('medium').codec.length)).toEqual(referenceSdrEncoder('medium').codec);
    // "Best quality" is carried on the step, and an HDR export's segments carry nothing.
    expect(buildExportPlan(doc(), { ...OPTIONS, encoder: 'quality' }, { texts: [], reversed: new Map(), workDir: '/work' }, '/out/x.mp4').steps[0].video!.encoder).toBe('quality');
  });

  it('a named encoder brings its codec options, its device and its filters', () => {
    const built = plan().steps[0].build!(hardwareSdrEncoder('h264_vaapi', 'medium')!);
    expect(built.args.slice(0, 10)).toEqual(['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-stats_period', '0.25', '-vaapi_device', '/dev/dri/renderD128']);
    expect(built.args).toContain('h264_vaapi');
    expect(built.args).not.toContain('libx264');
    expect(built.files[0].content).toMatch(/format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=nv12,hwupload\[vout\]/);
    const nv = plan().steps[0].build!(hardwareSdrEncoder('h264_nvenc', 'medium')!);
    expect(nv.args.join(' ')).toContain('-c:v h264_nvenc -preset p5 -tune hq -profile:v high -rc constqp -qp 22 -pix_fmt yuv420p');
    expect(nv.files[0].content).not.toContain('hwupload');
  });

  it('a render machine rewrites the canonical segment to exactly what the plan builds for that encoder', () => {
    const canon = plan().steps[0].build!();
    for (const e of [hardwareSdrEncoder('h264_nvenc', 'small')!, hardwareSdrEncoder('h264_vaapi', 'medium')!, fastSdrEncoder('medium')]) {
      const direct = plan().steps[0].build!(e);
      const changed = withSdrEncoder(canon.args, canon.files[0].content, e)!;
      expect(changed.args, e.name).toEqual(direct.args);
      expect(changed.graph, e.name).toBe(direct.files[0].content);
    }
    // Anything that is not a canonical SDR segment is left alone (the joining step, an HDR segment).
    const join = planRuns(plan()).pop()!.args;
    expect(withSdrEncoder(join, '', fastSdrEncoder('medium'))).toBeNull();
    expect(withSdrEncoder(['-c:v', 'libx264', '-preset', 'slow', '-crf', '18'], '', fastSdrEncoder('medium'))).toBeNull();
  });
});

describe('the Encoder choice in the settings', () => {
  it('export options keep "quality" and leave Automatic out; anything else is Automatic', () => {
    expect(cleanExportOptions({ encoder: 'quality' }).encoder).toBe('quality');
    expect('encoder' in cleanExportOptions({ encoder: 'auto' })).toBe(false);
    expect('encoder' in cleanExportOptions({ encoder: 'h264_nvenc' })).toBe(false);
    expect('encoder' in cleanExportOptions({})).toBe(false);
  });

  it('a project\'s kept settings and presets take the choice, and refuse an unknown one', () => {
    const base = { ratio: 'project', resolution: 'project', quality: 'high', captions: 'video' };
    expect(validateKitExport({ ...base, encoder: 'quality' })).toEqual({ ...base, encoder: 'quality' });
    expect(validateKitExport({ ...base, encoder: 'auto' })).toEqual(base);
    expect(() => validateKitExport({ ...base, encoder: 'fast' })).toThrow(/encoder/);
  });
});
