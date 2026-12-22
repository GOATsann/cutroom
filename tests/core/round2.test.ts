import { describe, expect, it } from 'vitest';
import { CommandError, Editor, LIMITS, ProjectFileError, short, validateProjectFile, type Author } from '../../src/core';
import { FORMAT_WHITELIST, allowToolOverride, ffprobeArgs, findTool, parseProbe, pickFps, streamRotation } from '../../src/main/ffprobe';
import { USER, basicEditor, makeEditor, media, run } from './helpers';

const good = () => JSON.parse(JSON.stringify(basicEditor().toFile()));

describe('project files', () => {
  it('refuses a clip that runs past the end of its media (13)', () => {
    const f = good();
    f.doc.clips[0].out = 10 * 30 + 1; // media is 10 s at 30 fps
    expect(() => validateProjectFile(f)).toThrow(/past the end of its media/);
  });

  it('refuses comments outside their clip (13)', () => {
    const f = good();
    f.doc.comments.push({ id: 'k', clipId: 'c1', at: 400, text: 'x', author: USER, createdAt: 't' });
    expect(() => validateProjectFile(f)).toThrow(/outside its clip/);
    f.doc.comments[0] = { id: 'k', clipId: 'c1', at: 10, end: 301, text: 'x', author: USER, createdAt: 't' };
    expect(() => validateProjectFile(f)).toThrow(/range outside its clip/);
  });

  it('finds overlaps with any earlier clip, not only the one just before', () => {
    const f = good();
    // c1 covers 0-300; c2 sits inside it after a short clip that ends early.
    f.doc.clips.push({ ...f.doc.clips[0], id: 'c2', start: 10, in: 0, out: 10 });
    f.doc.clips.push({ ...f.doc.clips[0], id: 'c3', start: 100, in: 0, out: 10 });
    expect(() => validateProjectFile(f)).toThrow(/overlap/);
  });

  it('validates 100,000 clips in well under a few seconds', () => {
    const f = good();
    const base = f.doc.clips[0];
    f.doc.clips = Array.from({ length: LIMITS.maxClips }, (_, i) => ({ ...base, id: `c${i}`, start: i * 10, in: 0, out: 10 }));
    const t = performance.now();
    validateProjectFile(f);
    expect(performance.now() - t).toBeLessThan(3000);
  });

  it('does not count inherited keys as present', () => {
    const f = good();
    const sneaky = Object.create({ history: [] });
    Object.assign(sneaky, { schema: f.schema, version: f.version, doc: f.doc });
    expect(() => validateProjectFile(sneaky)).toThrow(ProjectFileError);
  });

  it('accepts the probe rotation and refuses odd ones', () => {
    const f = good();
    f.doc.media[0].probe.rotation = 90;
    expect(validateProjectFile(f).doc.media[0].probe.rotation).toBe(90);
    f.doc.media[0].probe.rotation = 45;
    expect(() => validateProjectFile(f)).toThrow(/rotation/);
  });
});

describe('commands keep the project saveable', () => {
  it('refuses a change that would go past a project limit', () => {
    const ed = makeEditor();
    const commands = Array.from({ length: LIMITS.maxTracks + 1 }, (_, i) => ({
      type: 'addTrack' as const,
      track: { id: `t${i}`, name: `T${i}`, kind: 'video' as const },
    }));
    expect(() => run(ed, { type: 'batch', label: 'too many', commands })).toThrow(/too large/);
    expect(ed.doc.tracks).toHaveLength(0);
  });

  it('refuses a caption trim that would leave frames out of range', () => {
    const ed = makeEditor();
    run(ed, { type: 'addTrack', track: { id: 'c', name: 'C', kind: 'captions' } });
    run(ed, { type: 'addClip', clip: { id: 'x', trackId: 'c', mediaId: null, text: 'hi', start: LIMITS.maxFrames - 5, in: 0, out: 5 } });
    // Extending the end pushes "out" past the frame limit.
    expect(() => run(ed, { type: 'trimClip', clipId: 'x', edge: 'end', delta: LIMITS.maxFrames })).toThrow(CommandError);
    expect(() => validateProjectFile(ed.toFile())).not.toThrow();
  });

  it('logs the cleaned author for undo and redo', () => {
    const ed = basicEditor();
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 5 });
    const author: Author = { kind: 'user', name: 'You' };
    ed.undo({ author, baseVersion: ed.version });
    author.name = 'Changed later';
    expect(ed.history.at(-1)!.author).toEqual({ kind: 'user', name: 'You' });
    expect(() => new Editor(JSON.parse(JSON.stringify(ed.toFile())))).not.toThrow();
  });
});

describe('labels', () => {
  it('shortens with an ellipsis only when text was cut', () => {
    expect(short('Hello', 10)).toBe('Hello');
    expect(short('Hold this shot longer please', 10)).toBe('Hold this…');
    expect(short('a\n  b', 10)).toBe('a b');
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2') });
    run(ed, { type: 'addTrack', track: { id: 'cap', name: 'Cap', kind: 'captions' } });
    const e = run(ed, { type: 'addClip', clip: { id: 'k', trackId: 'cap', mediaId: null, text: 'A caption that is much longer than the label', start: 0, in: 0, out: 30 } });
    expect(e.summary).toContain('A caption that is much…');
  });
});

describe('probing', () => {
  it('uses the display size for footage stored sideways', () => {
    const p = parseProbe({
      streams: [
        { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '30/1', r_frame_rate: '30/1', side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] },
      ],
      format: { duration: '4' },
    })!;
    expect([p.probe.width, p.probe.height, p.probe.rotation]).toEqual([1080, 1920, 270]);
    expect(streamRotation({ tags: { rotate: '90' } })).toBe(90);
    expect(streamRotation({ tags: { rotate: '180' } })).toBe(180);
    expect(streamRotation({})).toBe(0);
  });

  it('picks a sane frame rate for variable-rate phone clips', () => {
    expect(pickFps('2943/100', '30/1')).toBe(29.97);
    expect(pickFps('30000/1001', '30000/1001')).toBe(29.97);
    expect(pickFps('25/1', '25/1')).toBe(25);
    expect(pickFps('0/0', '60/1')).toBe(60);
    expect(pickFps('12/1', '90000/1')).toBe(12);
    expect(pickFps(undefined, undefined)).toBeUndefined();
  });

  it('whitelists media formats and ignores overrides and relative PATH entries unless allowed', () => {
    expect(ffprobeArgs('/a.mp4')).toEqual(expect.arrayContaining(['-format_whitelist', FORMAT_WHITELIST]));
    const env = { PATH: 'bin:./tools', CUTROOM_FFPROBE: '/usr/bin/true' };
    allowToolOverride(false);
    expect(findTool('ffprobe', env)).not.toBe('/usr/bin/true');
    allowToolOverride(true);
    expect(findTool('ffprobe', env)).toBe('/usr/bin/true');
    allowToolOverride(false);
    const found = findTool('ffprobe', { PATH: '.' });
    expect(found === null || found.startsWith('/')).toBe(true);
  });
});

describe('first import is audio', () => {
  it('does not lock the project size when only audio is on the timeline', () => {
    const ed = makeEditor();
    run(ed, { type: 'addMedia', media: media('voice', 5, 'audio') });
    // Size can still change (fps too while the timeline is empty).
    run(ed, { type: 'setSettings', settings: { width: 1080, height: 1920, fps: 30 } });
    expect(ed.doc.settings).toMatchObject({ width: 1080, height: 1920 });
  });
});
