import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Editor, type Author, type CommandBody } from '../../src/core';
import type { MediaItem } from '../../src/core';
import { deriveArgs, deriveFile } from '../../src/agent/mediaOps';
import { prepareAttachment } from '../../src/main/attachments';
import { beatsOf, decodeArgs, decodeMono, enhanceArgs, enhancedCopy, soundStarts, speechOf } from '../../src/main/audioKit';
import { cutSoundArgs, readCutSound } from '../../src/main/cutSound';
import { runExport } from '../../src/main/export/job';
import { LocalFfmpegTarget } from '../../src/main/export/target';
import { audioDecoders, findTool, parseProbe, probeFile, setOwnTools } from '../../src/main/ffprobe';
import { cutAudio } from '../../src/main/machines/jobs';
import { makeRetimeProxy, retimeGraph } from '../../src/main/retimeProxy';
import { pickAudio } from '../../src/main/sdrPreview';
import { SOUND_STREAM_RETRY_MS, soundChoice, soundMap, soundStreamOf } from '../../src/main/soundStream';
import { speechWavArgs } from '../../src/main/stt/run';
import { readWaveform, waveformArgs } from '../../src/main/waveform';

/**
 * A file whose first sound stream cannot be decoded (a phone's spatial-audio clip: Apple's
 * positional stream, then stereo AAC) is read by its second stream everywhere a clip's sound is read,
 * not only in the export (render-fixes.test.ts). Each reader below returned nothing or failed on
 * such a file. The first stream of the test file is a 330 Hz tone, the second an 880 Hz tone, so
 * what a reader got says which stream it read.
 */

const ffmpeg = findTool('ffmpeg');
const ffprobe = findTool('ffprobe');

describe('the readers of a file whose first sound stream is the usual one are as they were', () => {
  it('no stream is named for the first one', () => {
    expect(waveformArgs('/m/a.wav')).not.toContain('-map');
    expect(waveformArgs('/m/a.wav', ['-map', '0:a:1']).join(' ')).toContain('-vn -sn -dn -map 0:a:1 -ac 1');
    expect(cutSoundArgs('/m/a.wav', 1, 0.01)).not.toContain('-map');
    expect(cutSoundArgs('/m/a.wav', 1, 0.01, ['-map', '0:a:1']).join(' ')).toContain('-vn -sn -dn -map 0:a:1 -ac 1');
    expect(decodeArgs('/m/a.wav', 8000, 60, false)).not.toContain('-map');
    expect(decodeArgs('/m/a.wav', 8000, 60, true, ['-map', '0:a:2']).join(' ')).toContain('-vn -sn -dn -map 0:a:2 -af aresample=async=1:first_pts=0 -ac 1');
    expect(speechWavArgs('/m/a.mov', '/w/in.wav', 2, 5).join(' ')).toMatch(/^-v error -nostdin -ss 2\.000 -t 3\.000 .* -i file:\/m\/a\.mov -vn -ac 1 -ar 16000 -c:a pcm_s16le -y \/w\/in\.wav$/);
    expect(speechWavArgs('/m/a.mov', '/w/in.wav', undefined, undefined, ['-map', '0:a:1']).join(' ')).toContain('-vn -map 0:a:1 -ac 1');
    expect(enhanceArgs('/m/a.mov', '/w/o.flac', 0).join(' ')).toContain('-map 0:a:0 -vn');
    expect(enhanceArgs('/m/a.mov', '/w/o.flac', 0, 1).join(' ')).toContain('-map 0:a:1 -vn');
    const video = { kind: 'video' as const, probe: { durationSec: 5, hasVideo: true, hasAudio: true, width: 320, height: 180, fps: 30 } };
    expect(deriveArgs(video, 'extractAudio', {}, '/m/a.mov', '/w/o.m4a').args.join(' ')).toContain('-vn -map 0:a:0 ');
    expect(deriveArgs(video, 'extractAudio', {}, '/m/a.mov', '/w/o.m4a', 1).args.join(' ')).toContain('-vn -map 0:a:1 ');
    expect(deriveArgs(video, 'color', {}, '/m/a.mov', '/w/o.mp4').args.join(' ')).toContain('-map 0:v:0 -map 0:a:0? -c:a copy');
    expect(deriveArgs(video, 'color', {}, '/m/a.mov', '/w/o.mp4', 1).args.join(' ')).toContain('-map 0:v:0 -map 0:a:1? -c:a copy');
    const copy = { path: '/m/a.mov', stamp: 's', timing: { in: 0, out: 300, length: 30, speed: 10 }, fps: 30, sound: true };
    expect(retimeGraph(copy).graph).toContain('[1:a]atrim=');
    expect(retimeGraph(copy, 1).graph).toContain('[1:a:1]atrim=');
    // A file with two streams names its first one too.
    expect(retimeGraph(copy, 0).graph).toContain('[1:a:0]atrim=');
    // An Enhance voice copy holds one stream, whatever the file has.
    expect(retimeGraph({ ...copy, soundPath: '/c/enhanced.flac' }, 1).graph).toContain('[1:a]atrim=');
  });

  it('the preview copy keeps the first stream Chromium plays, else the first that can be decoded', () => {
    const can = new Set(['aac', 'eac3', 'pcm_s16le']);
    expect(pickAudio([{ index: 1, codec_name: 'apple_apac' }, { index: 2, codec_name: 'aac' }], can)).toEqual({ map: '0:a:1', copy: true });
    expect(pickAudio([{ index: 1, codec_name: 'apple_apac' }, { index: 2, codec_name: 'pcm_s16le' }], can)).toEqual({ map: '0:a:1', copy: false });
    expect(pickAudio([{ index: 1, codec_name: 'eac3' }, { index: 2, codec_name: 'pcm_s16le' }], can)).toEqual({ map: '0:a:0', copy: false });
    expect(pickAudio([{ index: 1, codec_name: 'apple_apac' }, { index: 2, codec_name: 'pcm_s16le' }])).toEqual({ map: '0:a:0', copy: false });
  });

  it('the probe names the codec of the stream that is read', () => {
    const json = { streams: [{ codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 }, { codec_type: 'audio', codec_name: 'apple_apac' }, { codec_type: 'audio', codec_name: 'aac' }], format: { duration: '3' } };
    expect(parseProbe(json, new Set(['aac']))?.probe).toMatchObject({ hasAudio: true, audioCodec: 'aac' });
    // Without the decoders (and for every file with one stream), the first, as before.
    expect(parseProbe(json)?.probe.audioCodec).toBe('apple_apac');
    expect(parseProbe({ ...json, streams: json.streams.slice(0, 2) }, new Set(['aac']))?.probe).toMatchObject({ hasAudio: true, audioCodec: 'apple_apac' });
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('every reader of a clip\'s sound reads the stream that can be decoded', () => {
  let dir = '';
  let spatial = '';
  let plain = '';
  let spatialSound = '';
  /**
   * ffmpeg cannot write a stream it cannot read, so the file is made with two AAC streams and its
   * first sound track's header (after the sound data) is changed: the codec name "mp4a" to the
   * positional codec's ("apac"), and its AAC settings ("esds", which would still say AAC) to a
   * box readers skip. ffprobe then names the stream apple_apac (an older one: unknown), and no
   * ffmpeg decodes it.
   */
  const undecodable = (file: string) => {
    const bytes = readFileSync(file);
    const name = bytes.indexOf('mp4a', bytes.lastIndexOf('moov'), 'latin1');
    const settings = bytes.indexOf('esds', name, 'latin1');
    if (name < 0 || settings < 0) throw new Error('The test file has no AAC track header.');
    bytes.write('apac', name, 'latin1');
    bytes.write('skip', settings, 'latin1');
    writeFileSync(file, bytes);
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-sound-stream-'));
    spatial = join(dir, 'spatial.mp4');
    plain = join(dir, 'plain.mp4');
    spatialSound = join(dir, 'spatial-sound.m4a');
    const make = (out: string, picture: boolean) => {
      const r = spawnSync(
        ffmpeg!,
        ['-v', 'error', '-y', ...(picture ? ['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=3'] : []), '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=3', '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=3', ...(picture ? ['-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] : ['-map', '0:a', '-map', '1:a']), '-c:a', 'aac', '-ac', '2', '-f', 'mp4', out],
        { timeout: 60_000 },
      );
      if (r.status !== 0) throw new Error(String(r.stderr));
    };
    make(spatial, true);
    make(plain, true);
    make(spatialSound, false);
    undecodable(spatial);
    undecodable(spatialSound);
  }, 120_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** The tone in mono samples, in Hz (zero crossings); the samples must be loud enough to be a tone. */
  const hz = (samples: ArrayLike<number>, rate: number): number => {
    let crossings = 0;
    let loud = 0;
    for (let i = 1; i < samples.length; i += 1) {
      if (samples[i - 1] < 0 !== samples[i] < 0) crossings += 1;
      loud = Math.max(loud, Math.abs(samples[i]));
    }
    expect(loud, 'there is sound').toBeGreaterThan(0.02);
    return (crossings / 2 / samples.length) * rate;
  };
  /** The tone of a file's (first) sound stream. */
  const toneOf = (file: string): number => {
    const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'], { timeout: 60_000, maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(String(r.stderr));
    const raw = r.stdout as Buffer;
    return hz(new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 4))), 48000);
  };
  const second = (got: number) => {
    expect(got).toBeGreaterThan(840);
    expect(got).toBeLessThan(920);
  };
  const media = (path: string): MediaItem => ({ id: 'm', path, name: 'spatial.mp4', kind: 'video', probe: { durationSec: 3, hasVideo: true, hasAudio: true, width: 320, height: 180, fps: 30 }, proxy: null });

  it('the stream is found once for a file, and again when the file changes', async () => {
    expect(await soundStreamOf(spatial)).toBe(1);
    expect(await soundMap(spatial)).toEqual(['-map', '0:a:1']);
    // Two streams that can both be decoded: the first, and it is named (ffmpeg's own choice need not be the first).
    expect(await soundStreamOf(plain)).toBe(0);
    expect(await soundMap(plain)).toEqual(['-map', '0:a:0']);
    // One stream: nothing is named, the run is as it always was.
    const single = join(dir, 'single.wav');
    expect(spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=1', single], { timeout: 60_000 }).status).toBe(0);
    expect(await soundChoice(single)).toEqual({ stream: 0, many: false });
    expect(await soundMap(single)).toEqual([]);
    expect(await soundStreamOf(spatialSound)).toBe(1);
    // Kept by path and file identity: with the same identity the file is not read again (it now holds
    // other streams, and the kept answer comes back); a new identity reads it.
    const moving = join(dir, 'moving.mp4');
    copyFileSync(spatial, moving);
    expect(await soundStreamOf(moving, 'one')).toBe(1);
    copyFileSync(plain, moving);
    expect(await soundStreamOf(moving, 'one')).toBe(1);
    expect(await soundStreamOf(moving, 'two')).toBe(0);
    // Without an identity from the caller, the file's size and time are it.
    expect(await soundStreamOf(moving)).toBe(0);
  });

  /** A stand-in for a tool: a shell script (not on Windows). */
  const script = (name: string, body: string): string => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  it.skipIf(process.platform === 'win32')('a file that cannot be read is asked once, then again after a short time, not on every call', async () => {
    const log = join(dir, 'probe-calls.txt');
    writeFileSync(log, '');
    const asked = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
    const now = vi.spyOn(Date, 'now');
    try {
      setOwnTools({ ffmpeg: ffmpeg!, ffprobe: script('ffprobe-fails', `echo asked >> '${log}'\nexit 1`) });
      const t0 = 1_000_000;
      now.mockReturnValue(t0);
      // (The sound at the cuts asks once per window: dozens of calls for one file.)
      for (let i = 0; i < 5; i += 1) expect(await soundStreamOf(spatial, 'unreadable')).toBe(0);
      expect(asked()).toBe(1);
      now.mockReturnValue(t0 + SOUND_STREAM_RETRY_MS - 1);
      expect(await soundMap(spatial, 'unreadable')).toEqual([]);
      expect(asked()).toBe(1);
      now.mockReturnValue(t0 + SOUND_STREAM_RETRY_MS + 1);
      expect(await soundStreamOf(spatial, 'unreadable')).toBe(0);
      expect(asked()).toBe(2);
      // Readable again (the real ffprobe): the answer, as soon as the short time is over.
      setOwnTools({ ffmpeg: ffmpeg!, ffprobe: ffprobe! });
      expect(await soundStreamOf(spatial, 'unreadable')).toBe(1);
    } finally {
      now.mockRestore();
      setOwnTools(null);
    }
  });

  it.skipIf(process.platform === 'win32')('an ffmpeg that did not say what it can decode is asked again, and no choice made without it is kept', async () => {
    const mark = join(dir, 'codecs-asked');
    // The first "-codecs" run fails (a busy computer: it timed out); every other run is the real ffmpeg.
    const flaky = script('ffmpeg-flaky', `case "$*" in *-codecs*) if [ ! -e '${mark}' ]; then : > '${mark}'; exit 1; fi;; esac\nexec '${ffmpeg!}' "$@"`);
    try {
      setOwnTools({ ffmpeg: flaky, ffprobe: ffprobe! });
      expect(await audioDecoders()).toBeNull();
      rmSync(mark);
      // Without the decoders the first stream is all that can be said, and it is not kept ...
      expect(await soundStreamOf(spatial, 'no-decoders')).toBe(0);
      expect(existsSync(mark)).toBe(true);
      // ... so the next call, when ffmpeg answers, finds the stream that can be decoded. (It stayed 0 for the session.)
      expect(await soundStreamOf(spatial, 'no-decoders')).toBe(1);
      expect((await audioDecoders())?.has('aac')).toBe(true);
    } finally {
      setOwnTools(null);
    }
  });

  describe('the stream that cannot be decoded comes second, with more channels and the default flag', () => {
    const USER: Author = { kind: 'user', name: 'You' };
    let later = '';
    let laterSound = '';
    beforeAll(() => {
      later = join(dir, 'later.mp4');
      laterSound = join(dir, 'later-sound.m4a');
      // Stereo AAC first (880 Hz, not the default), then four channels (330 Hz, the default): ffmpeg's own
      // choice for a run that names no stream is the second. Its header is then changed as above.
      const make = (out: string, picture: boolean) => {
        const r = spawnSync(
          ffmpeg!,
          ['-v', 'error', '-y', ...(picture ? ['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=3'] : []), '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=3', '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=3', ...(picture ? ['-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] : ['-map', '0:a', '-map', '1:a']), '-c:a', 'aac', '-ac:a:0', '2', '-ac:a:1', '4', '-disposition:a:0', '0', '-disposition:a:1', 'default', '-f', 'mp4', out],
          { timeout: 60_000 },
        );
        if (r.status !== 0) throw new Error(String(r.stderr));
        const bytes = readFileSync(out);
        const first = bytes.indexOf('mp4a', bytes.lastIndexOf('moov'), 'latin1');
        const name = bytes.indexOf('mp4a', first + 4, 'latin1');
        const settings = bytes.indexOf('esds', name, 'latin1');
        if (first < 0 || name < 0 || settings < 0) throw new Error('The test file has no second AAC track header.');
        bytes.write('apac', name, 'latin1');
        bytes.write('skip', settings, 'latin1');
        writeFileSync(out, bytes);
      };
      make(later, true);
      make(laterSound, false);
    }, 120_000);

    it('the test file is what it should be: left to itself ffmpeg takes the stream it cannot decode', () => {
      const own = spawnSync(ffmpeg!, ['-v', 'error', '-i', later, '-vn', '-f', 'null', '-'], { timeout: 60_000 });
      expect(own.status).not.toBe(0);
      expect(String(own.stderr)).toMatch(/no decoder found|Decoder .*not found|could not find codec parameters|Unsupported codec/i);
      const named = spawnSync(ffmpeg!, ['-v', 'error', '-i', later, '-vn', '-map', '0:a:0', '-f', 'null', '-'], { timeout: 60_000 });
      expect(named.status, String(named.stderr)).toBe(0);
    });

    it('every reader names the first stream and reads it', async () => {
      expect(await soundChoice(later)).toEqual({ stream: 0, many: true });
      expect(await soundMap(later)).toEqual(['-map', '0:a:0']);
      const w = await readWaveform(later);
      expect(w).not.toBeNull();
      expect(Math.max(...w!.peaks)).toBeGreaterThan(20);
      const cut = await readCutSound(ffmpeg!, later, 1, 0.02);
      expect(cut).not.toBeNull();
      expect(Math.max(...cut!)).toBeGreaterThan(0.02);
      const mono = await decodeMono(later, 8000, 10);
      expect(mono).not.toBeNull();
      second(hz(mono!, 8000));
      const wav = join(dir, 'later-stt.wav');
      expect(spawnSync(ffmpeg!, speechWavArgs(later, wav, 0.5, 2.5, await soundMap(later)), { timeout: 60_000 }).status).toBe(0);
      second(toneOf(wav));
      const sent = join(dir, 'later-sent.wav');
      await cutAudio(later, 0.5, 2.5, sent, new AbortController().signal);
      second(toneOf(sent));
      const a = await prepareAttachment(laterSound, join(dir, 'later-attached'));
      expect(a.text).toMatch(/Loudness \(RMS dB\) every \d+ s: -?\d+/);
      const copy = await enhancedCopy(later, 'later', join(dir, 'later-enhanced'));
      second(toneOf(copy!));
      const speed = await makeRetimeProxy({ path: later, stamp: 'later', timing: { in: 0, out: 80, length: 10, speed: 8 }, fps: 30, sound: true }, join(dir, 'later-copies'));
      expect(speed).not.toBeNull();
    }, 60_000);

    it('the export takes the same stream', async () => {
      const ed = new Editor();
      const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
      const v = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
      run({ type: 'setSettings', settings: { width: 320, height: 180, fps: 30 } });
      run({ type: 'addMedia', media: { ...media(later), name: 'later.mp4' } });
      run({ type: 'addClip', clip: { id: 'c', trackId: v, mediaId: 'm', start: 0, in: 0, out: 45 } });
      const out = join(dir, 'later-out.mp4');
      await runExport(
        { doc: ed.doc, options: { ratio: 'project', resolution: 'project', fps: 30, quality: 'small', dynamicRange: 'sdr', captions: 'video' }, texts: [], outFile: out, workDir: join(dir, 'later-work'), stamps: new Map(), apple: null, log: () => undefined },
        new LocalFfmpegTarget({ timeoutMs: 90_000, stallMs: 60_000 }),
        { progress: () => undefined },
        new AbortController().signal,
      );
      second(toneOf(out));
    }, 120_000);
  });

  it('import: the probe says AAC, the codec of the stream that is read', async () => {
    const p = await probeFile(spatial);
    expect(p.ok && p.probe).toMatchObject({ hasAudio: true, audioCodec: 'aac' });
    const q = await probeFile(plain);
    expect(q.ok && q.probe).toMatchObject({ hasAudio: true, audioCodec: 'aac' });
  });

  it('the waveform is drawn', async () => {
    const w = await readWaveform(spatial);
    expect(w).not.toBeNull();
    expect(Math.max(...w!.peaks)).toBeGreaterThan(20);
    expect(w!.peaks.length).toBe((await readWaveform(plain))!.peaks.length);
  });

  it('speech-to-text gets the sound (on this computer and for another one)', async () => {
    const wav = join(dir, 'stt.wav');
    const r = spawnSync(ffmpeg!, speechWavArgs(spatial, wav, 0.5, 2.5, await soundMap(spatial)), { timeout: 60_000 });
    expect(r.status, String(r.stderr)).toBe(0);
    second(toneOf(wav));
    const sent = join(dir, 'sent.wav');
    await cutAudio(spatial, 0.5, 2.5, sent, new AbortController().signal);
    second(toneOf(sent));
  });

  it('the sound at a cut is read', async () => {
    const got = await readCutSound(ffmpeg!, spatial, 1, 0.02);
    expect(got).not.toBeNull();
    expect(got!.length).toBeGreaterThan(100);
    expect(Math.max(...got!)).toBeGreaterThan(0.02);
  });

  it('beats, speech and lining up by sound hear the file', async () => {
    const mono = await decodeMono(spatial, 8000, 10);
    expect(mono).not.toBeNull();
    second(hz(mono!, 8000));
    expect(await speechOf(spatial, 'test')).not.toBeNull();
    expect(await beatsOf(spatial, 'test')).not.toBeNull();
  }, 60_000);

  it('lining up by sound hears the file', async () => {
    // A long take whose second stream is a room's noise, and a second recording of that room from 4 s in.
    const take = join(dir, 'take.m4a');
    const other = join(dir, 'other.wav');
    const noise = 'anoisesrc=d=14:c=pink:r=48000:a=0.5:seed=11,tremolo=f=0.7:d=0.9';
    const a = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=14', '-f', 'lavfi', '-i', noise, '-map', '0:a', '-map', '1:a', '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-f', 'mp4', take], { timeout: 60_000 });
    expect(a.status, String(a.stderr)).toBe(0);
    const b = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${noise},atrim=start=4,asetpts=PTS-STARTPTS`, '-c:a', 'pcm_s16le', other], { timeout: 60_000 });
    expect(b.status, String(b.stderr)).toBe(0);
    undecodable(take);
    const starts = await soundStarts([take, other]);
    expect(starts?.[0]).toBe(0);
    expect(Math.abs((starts?.[1] ?? -1) - 4)).toBeLessThan(0.05);
  }, 60_000);

  it('Enhance voice makes its copy', async () => {
    const copy = await enhancedCopy(spatial, 'test', join(dir, 'enhanced'));
    expect(copy).not.toBeNull();
    expect(existsSync(copy!)).toBe(true);
    second(toneOf(copy!));
  }, 60_000);

  it('media operations work on the sound and carry it into a new video', async () => {
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    const sound = await deriveFile(media(spatial), 'extractAudio', {}, spatial, project);
    second(toneOf(sound.path));
    const small = await deriveFile(media(spatial), 'resize', { width: 160, height: 90 }, spatial, project);
    const streams = spawnSync(ffprobe!, ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', small.path], { timeout: 60_000 });
    expect(String(streams.stdout).trim().split(/\s+/)).toEqual(['h264', 'aac']);
    second(toneOf(small.path));
  }, 60_000);

  it('a speed copy for the preview carries the sound', async () => {
    const copy = await makeRetimeProxy({ path: spatial, stamp: 'test', timing: { in: 0, out: 80, length: 10, speed: 8 }, fps: 30, sound: true }, join(dir, 'copies'));
    expect(copy).not.toBeNull();
    const streams = spawnSync(ffprobe!, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', copy!], { timeout: 60_000 });
    expect(String(streams.stdout).trim().split(/\s+/).sort()).toEqual(['audio', 'video']);
  }, 60_000);

  it('an attached sound file gives its loudness', async () => {
    const a = await prepareAttachment(spatialSound, join(dir, 'attached'));
    expect(a.chip).toMatchObject({ kind: 'audio' });
    expect(a.text).toMatch(/Loudness \(RMS dB\) every \d+ s: -?\d+/);
  }, 60_000);
});
