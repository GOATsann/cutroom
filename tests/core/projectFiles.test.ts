import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectFileError } from '../../src/core';
import { ffprobeArgs, parseProbe } from '../../src/main/ffprobe';
import { readProject, writeProject } from '../../src/main/projectFiles';
import { basicEditor } from './helpers';

const dirs: string[] = [];
function tempDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-test-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('project files', () => {
  it('stores media inside the project folder as relative paths and resolves them on open', async () => {
    const dir = tempDir();
    const ed = basicEditor();
    const file = ed.toFile();
    const inside = join(dir, 'media', 'm1.mp4');
    mkdirSync(join(dir, 'media'), { recursive: true });
    writeFileSync(inside, '');
    file.doc = { ...file.doc, media: [{ ...file.doc.media[0], path: inside }] };
    const path = join(dir, 'project.cutroom.json');

    await writeProject(path, file);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    expect(raw.doc.media[0].path).toBe('media/m1.mp4');
    expect(existsSync(join(dir, 'media'))).toBe(true);

    const opened = await readProject(path);
    expect(opened.file.doc.media[0].path).toBe(inside);
    expect(opened.file.version).toBe(ed.version);
  });

  it('keeps outside paths absolute', async () => {
    const dir = tempDir();
    const path = join(dir, 'project.cutroom.json');
    await writeProject(path, basicEditor().toFile());
    const opened = await readProject(path);
    expect(opened.file.doc.media[0].path).toBe('/media/m1.mp4');
  });

  it('resolves ".." in relative paths to where they really point', async () => {
    const dir = tempDir();
    const path = join(dir, 'project.cutroom.json');
    const f = JSON.parse(JSON.stringify(basicEditor().toFile()));
    f.doc.media[0].path = '../../etc/secret.mp4';
    writeFileSync(path, JSON.stringify(f));
    const opened = await readProject(path);
    expect(opened.file.doc.media[0].path).toBe(join(dir, '..', '..', 'etc', 'secret.mp4'));
  });

  it('rejects files that are not projects, are not JSON, or are damaged', async () => {
    const dir = tempDir();
    const path = join(dir, 'x.json');
    writeFileSync(path, '{"hello":1}');
    await expect(readProject(path)).rejects.toThrow(ProjectFileError);
    writeFileSync(path, 'not json');
    await expect(readProject(path)).rejects.toThrow(/not valid JSON/);
    const f = JSON.parse(JSON.stringify(basicEditor().toFile()));
    f.doc.settings.fps = -5;
    writeFileSync(path, JSON.stringify(f));
    await expect(readProject(path)).rejects.toThrow(/fps/);
  });

  it('refuses to write an invalid project and leaves no temp files behind', async () => {
    const dir = tempDir();
    const path = join(dir, 'project.cutroom.json');
    const f = JSON.parse(JSON.stringify(basicEditor().toFile()));
    f.doc.clips[0].start = -1;
    await expect(writeProject(path, f)).rejects.toThrow(ProjectFileError);
    expect(existsSync(path)).toBe(false);
    await writeProject(path, basicEditor().toFile());
    await writeProject(path, basicEditor().toFile());
    // (The second write keeps the first as the hidden backup.)
    expect(readdirSync(dir).sort()).toEqual(['.project.cutroom.json.bak', 'media', 'project.cutroom.json']);
  });
});

describe('ffprobe', () => {
  it('only reads local files, given as an absolute file: path', () => {
    const args = ffprobeArgs('/videos/-i.mp4');
    expect(args).toContain('-protocol_whitelist');
    expect(args[args.indexOf('-protocol_whitelist') + 1]).toBe('file');
    expect(args.at(-1)).toBe('file:/videos/-i.mp4');
    expect(() => ffprobeArgs('relative.mp4')).toThrow();
  });

  it('reads a video with audio', () => {
    const parsed = parseProbe({
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, avg_frame_rate: '30000/1001' },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
      format: { duration: '8.000000', size: '12345' },
    });
    expect(parsed).toEqual({
      kind: 'video',
      probe: {
        durationSec: 8,
        hasVideo: true,
        hasAudio: true,
        width: 1280,
        height: 720,
        fps: 29.97,
        videoCodec: 'h264',
        audioCodec: 'aac',
        sizeBytes: 12345,
      },
    });
  });

  it('treats cover art as audio only and rejects files without streams', () => {
    const parsed = parseProbe({
      streams: [
        { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
        { codec_type: 'audio', codec_name: 'mp3' },
      ],
      format: { duration: '3.5' },
    });
    expect(parsed?.kind).toBe('audio');
    expect(parseProbe({ streams: [] })).toBeNull();
  });
});
