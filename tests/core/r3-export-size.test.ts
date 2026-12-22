/**
 * The export's frame as an Aspect ratio at a Resolution (core/exportSize.ts). The size math
 * for every ratio at every resolution, even rounding, the cap, the old single Size values (saved
 * settings, presets, templates, the page) read as a ratio and resolution, strict validation, and the
 * upscale check (footage less sharp than the chosen resolution) with what agents are told.
 */
import { describe, expect, it } from 'vitest';
import { EXPORT_RATIOS, EXPORT_RESOLUTIONS, Editor, MAX_EXPORT_SIDE, OLD_EXPORT_SIZES, exportFrameSize, fromOldSize, resolutionShortSide, shortSideName, validateCommand, validateKitExport, validateProjectFile, type Doc } from '../../src/core';
import { cleanExportOptions, exportUpscaleNote, sharpestFootage, sharpestFootageAcross, upscaleAdvice, type FootageDoc } from '../../src/shared/export';
import { cleanSettings } from '../../src/shared/settings';
import { outputSize } from '../../src/main/export/plan';

const even = (n: number) => n % 2 === 0;

describe('the frame: a ratio at a resolution (the short side)', () => {
  // [ratio, resolution] -> w x h, the same for any project (neither is "project").
  const TABLE: Record<string, Record<string, [number, number]>> = {
    '9:16': { '1080p': [1080, 1920], '1440p': [1440, 2560], '2160p': [2160, 3840] },
    '3:4': { '1080p': [1080, 1440], '1440p': [1440, 1920], '2160p': [2160, 2880] },
    '4:5': { '1080p': [1080, 1350], '1440p': [1440, 1800], '2160p': [2160, 2700] },
    '1:1': { '1080p': [1080, 1080], '1440p': [1440, 1440], '2160p': [2160, 2160] },
    '16:9': { '1080p': [1920, 1080], '1440p': [2560, 1440], '2160p': [3840, 2160] },
  };

  it('the choices, in the dialog order', () => {
    expect(EXPORT_RATIOS).toEqual(['project', '9:16', '3:4', '4:5', '1:1', '16:9']);
    expect(EXPORT_RESOLUTIONS).toEqual(['project', '1080p', '1440p', '2160p']);
    expect(Object.keys(TABLE).sort()).toEqual(EXPORT_RATIOS.filter((r) => r !== 'project').sort());
  });

  it('every fixed ratio at every fixed resolution, whatever the project', () => {
    for (const [W, H] of [[1080, 1920], [1920, 1080], [3840, 2160], [1000, 1000], [1279, 719]]) {
      for (const [ratio, row] of Object.entries(TABLE)) {
        for (const [res, [w, h]] of Object.entries(row)) {
          expect(exportFrameSize(ratio as never, res as never, W, H), `${ratio} at ${res} in ${W}x${H}`).toEqual({ w, h });
        }
      }
    }
  });

  it('9:16 at 4K is 2160x3840', () => {
    expect(exportFrameSize('9:16', '2160p', 1080, 1920)).toEqual({ w: 2160, h: 3840 });
    expect(outputSize({ ratio: '9:16', resolution: '2160p' }, 1080, 1920)).toEqual({ w: 2160, h: 3840 });
  });

  it('Resolution Project is the project short side; with Ratio Project it is the project size itself', () => {
    expect(exportFrameSize('project', 'project', 1080, 1920)).toEqual({ w: 1080, h: 1920 });
    expect(exportFrameSize('project', 'project', 1279, 719)).toEqual({ w: 1280, h: 720 });
    expect(exportFrameSize('9:16', 'project', 2160, 3840)).toEqual({ w: 2160, h: 3840 });
    expect(exportFrameSize('16:9', 'project', 1080, 1920)).toEqual({ w: 1920, h: 1080 });
    expect(exportFrameSize('1:1', 'project', 720, 1280)).toEqual({ w: 720, h: 720 });
    expect(exportFrameSize('3:4', 'project', 720, 1280)).toEqual({ w: 720, h: 960 });
    expect(exportFrameSize('4:5', 'project', 1440, 2560)).toEqual({ w: 1440, h: 1800 });
    expect(resolutionShortSide('project', 1080, 1920)).toBe(1080);
    expect(resolutionShortSide('project', 3840, 2160)).toBe(2160);
    expect(resolutionShortSide('project', 1081, 1921)).toBe(1082);
  });

  it('Ratio Project keeps the project shape at the chosen short side, in even numbers', () => {
    expect(exportFrameSize('project', '2160p', 1080, 1920)).toEqual({ w: 2160, h: 3840 });
    expect(exportFrameSize('project', '1080p', 1280, 720)).toEqual({ w: 1920, h: 1080 });
    expect(exportFrameSize('project', '1080p', 1000, 1000)).toEqual({ w: 1080, h: 1080 });
    // 1333 * 1080 / 1000 = 1439.64 -> 1440; 1320x2868 (9:19.5) at 1080p: 2346.5 -> 2346.
    expect(exportFrameSize('project', '1080p', 1000, 1333)).toEqual({ w: 1080, h: 1440 });
    expect(exportFrameSize('project', '1080p', 1320, 2868)).toEqual({ w: 1080, h: 2346 });
    expect(exportFrameSize('project', '1440p', 2868, 1320)).toEqual({ w: 3128, h: 1440 });
  });

  it('every combination is even, at least 2, and at most the longest side allowed', () => {
    for (const [W, H] of [[1080, 1920], [1279, 719], [16, 8192], [8192, 16], [17, 17], [1321, 2867]]) {
      for (const ratio of EXPORT_RATIOS) {
        for (const res of EXPORT_RESOLUTIONS) {
          const { w, h } = exportFrameSize(ratio, res, W, H);
          expect(even(w) && even(h), `${ratio} ${res} ${W}x${H}: ${w}x${h}`).toBe(true);
          expect(Math.min(w, h)).toBeGreaterThanOrEqual(2);
          expect(Math.max(w, h)).toBeLessThanOrEqual(MAX_EXPORT_SIDE);
        }
      }
    }
  });

  it('a very long project shape at a high resolution is scaled down to the longest side, keeping its shape', () => {
    const { w, h } = exportFrameSize('project', '2160p', 1080, 8192);
    expect(h).toBe(MAX_EXPORT_SIDE);
    expect(Math.abs(w / h - 1080 / 8192)).toBeLessThan(0.002);
  });

  it("names, as Instagram Edits says them: HD, 2K, 4K, else the pixels", () => {
    expect(shortSideName(1080)).toBe('HD');
    expect(shortSideName(1440)).toBe('2K');
    expect(shortSideName(2160)).toBe('4K');
    expect(shortSideName(720)).toBe('720p');
    expect(shortSideName(1000)).toBe('1000p');
  });
});

describe('the old single Size still works', () => {
  it('source is Project at Project; 9:16, 16:9, 1:1 are that ratio at 1080p (the frames they always made)', () => {
    expect(fromOldSize('source')).toEqual({ ratio: 'project', resolution: 'project' });
    const was = { '9:16': { w: 1080, h: 1920 }, '16:9': { w: 1920, h: 1080 }, '1:1': { w: 1080, h: 1080 } } as const;
    for (const size of OLD_EXPORT_SIZES) {
      const f = fromOldSize(size);
      for (const [W, H] of [[1080, 1920], [3840, 2160], [1279, 719]]) {
        expect(outputSize(f, W, H)).toEqual(size === 'source' ? exportFrameSize('project', 'project', W, H) : was[size]);
      }
    }
  });

  it('saved export settings (a project kit, a command, an agent call) with size are read as ratio and resolution', () => {
    expect(validateKitExport({ size: 'source', quality: 'high', captions: 'video' })).toEqual({ ratio: 'project', resolution: 'project', quality: 'high', captions: 'video' });
    expect(validateKitExport({ size: '16:9', quality: 'small', captions: 'srt', fps: 25, loudness: -14 })).toEqual({ ratio: '16:9', resolution: '1080p', quality: 'small', captions: 'srt', fps: 25, loudness: -14 });
    expect(validateKitExport({ ratio: '4:5', resolution: '2160p', quality: 'high', captions: 'off' })).toEqual({ ratio: '4:5', resolution: '2160p', quality: 'high', captions: 'off' });
    const cmd = validateCommand({ type: 'setKit', exportSettings: { size: '1:1', quality: 'high', captions: 'video' } }) as { exportSettings: unknown };
    expect(cmd.exportSettings).toEqual({ ratio: '1:1', resolution: '1080p', quality: 'high', captions: 'video' });
  });

  it('validation stays strict', () => {
    const base = { quality: 'high', captions: 'video' };
    expect(() => validateKitExport({ ...base, size: '4:5' })).toThrow(/size must be one of: source, 9:16, 16:9, 1:1/);
    expect(() => validateKitExport({ ...base, size: '9:16', ratio: '9:16' })).toThrow(/not both/);
    expect(() => validateKitExport({ ...base, size: '9:16', resolution: '1080p' })).toThrow(/not both/);
    expect(() => validateKitExport({ ...base, ratio: '9:16' })).toThrow(/missing "resolution"/);
    expect(() => validateKitExport({ ...base, resolution: '1080p' })).toThrow(/missing "ratio"/);
    expect(() => validateKitExport(base)).toThrow(/missing "ratio"/);
    expect(() => validateKitExport({ ...base, ratio: '4:3', resolution: '1080p' })).toThrow(/ratio must be one of/);
    expect(() => validateKitExport({ ...base, ratio: '9:16', resolution: '4K' })).toThrow(/resolution must be one of/);
    expect(() => validateKitExport({ ...base, ratio: '9:16', resolution: '720p' })).toThrow(/resolution must be one of: project, 1080p, 1440p, 2160p/);
    expect(() => validateKitExport({ ...base, ratio: '9:16', resolution: 1080 })).toThrow(/resolution must be one of/);
    expect(() => validateKitExport({ ...base, ratio: '9:16', resolution: '1080p', width: 1080 })).toThrow(/unknown field "width"/);
  });

  it('a project or template file with the old size loads, kept in the new shape', () => {
    const file = new Editor().toFile() as unknown as { doc: Record<string, unknown> };
    file.doc.kit = { exportSettings: { size: '9:16', quality: 'medium', captions: 'both' } };
    const loaded = validateProjectFile(JSON.parse(JSON.stringify(file)));
    expect(loaded.doc.kit?.exportSettings).toEqual({ ratio: '9:16', resolution: '1080p', quality: 'medium', captions: 'both' });
  });

  it('saved export presets (Settings) with the old size load as ratio and resolution; damaged ones are dropped', () => {
    const s = cleanSettings({ exportPresets: [{ name: 'Old', options: { size: 'source', quality: 'high', captions: 'video' } }, { name: 'New', options: { ratio: '16:9', resolution: '1440p', quality: 'high', captions: 'video' } }, { name: 'Bad', options: { ratio: '16:9', resolution: '8K', quality: 'high', captions: 'video' } }] });
    expect(s.exportPresets).toEqual([
      { name: 'Old', options: { ratio: 'project', resolution: 'project', quality: 'high', captions: 'video' } },
      { name: 'New', options: { ratio: '16:9', resolution: '1440p', quality: 'high', captions: 'video' } },
    ]);
  });

  it('options from the page: ratio and resolution, an old size mapped, anything else the project', () => {
    expect(cleanExportOptions({ ratio: '9:16', resolution: '2160p' })).toMatchObject({ ratio: '9:16', resolution: '2160p' });
    expect(cleanExportOptions({ size: '16:9' })).toMatchObject({ ratio: '16:9', resolution: '1080p' });
    expect(cleanExportOptions({ size: 'source' })).toMatchObject({ ratio: 'project', resolution: 'project' });
    expect(cleanExportOptions({ ratio: '3:2', resolution: '8K' })).toMatchObject({ ratio: 'project', resolution: 'project' });
    expect(cleanExportOptions({})).toMatchObject({ ratio: 'project', resolution: 'project' });
    expect(cleanExportOptions({ size: '9:16' })).not.toHaveProperty('size');
  });
});

describe('upscale check: a resolution sharper than the footage', () => {
  const doc = (media: { kind: string; w?: number; h?: number; track?: string }[]): FootageDoc => ({
    tracks: [
      { id: 'v', kind: 'video' },
      { id: 'a', kind: 'audio' },
    ],
    media: media.map((m, i) => ({ id: `m${i}`, kind: m.kind, probe: { width: m.w, height: m.h } })),
    clips: media.map((m, i) => ({ trackId: m.track ?? 'v', mediaId: `m${i}` })),
  });

  it('the sharpest footage is the largest short side of the videos and images on video tracks', () => {
    expect(sharpestFootage(doc([]))).toBeNull();
    expect(sharpestFootage(doc([{ kind: 'video', w: 1080, h: 1920 }]))).toBe(1080);
    expect(sharpestFootage(doc([{ kind: 'video', w: 1080, h: 1920 }, { kind: 'image', w: 4032, h: 3024 }]))).toBe(3024);
    expect(sharpestFootage(doc([{ kind: 'video', w: 1280, h: 720 }, { kind: 'audio' }, { kind: 'video', w: 3840, h: 2160, track: 'a' }]))).toBe(720);
    expect(sharpestFootage(doc([{ kind: 'video' }]))).toBeNull();
    // Media that is not on the timeline does not count.
    const d = doc([{ kind: 'video', w: 1080, h: 1920 }]);
    d.media.push({ id: 'unused', kind: 'video', probe: { width: 3840, height: 2160 } });
    expect(sharpestFootage(d)).toBe(1080);
  });

  it('HD footage at 4K: HD (the project) is the best fit; at or under the footage: none', () => {
    expect(upscaleAdvice('9:16', '2160p', 1080, 1920, 1080)).toEqual({ footage: 1080, chosen: 2160, instead: 'project', fit: 1080 });
    expect(upscaleAdvice('project', '1440p', 1080, 1920, 1080)).toEqual({ footage: 1080, chosen: 1440, instead: 'project', fit: 1080 });
    expect(upscaleAdvice('9:16', '1080p', 1080, 1920, 1080)).toBeNull();
    expect(upscaleAdvice('9:16', 'project', 1080, 1920, 1080)).toBeNull();
    expect(upscaleAdvice('9:16', '2160p', 1080, 1920, 2160)).toBeNull();
    expect(upscaleAdvice('9:16', '2160p', 1080, 1920, null)).toBeNull();
  });

  it('a 4K project with HD footage: Project is the upscale, HD is the best fit', () => {
    expect(upscaleAdvice('project', 'project', 2160, 3840, 1080)).toEqual({ footage: 1080, chosen: 2160, instead: '1080p', fit: 1080 });
    // 2K footage in a 4K project: 2K.
    expect(upscaleAdvice('project', '2160p', 2160, 3840, 1440)).toEqual({ footage: 1440, chosen: 2160, instead: '1440p', fit: 1440 });
  });

  it('footage under every resolution: the least sharp choice is the best fit; already on it, no check', () => {
    expect(upscaleAdvice('9:16', '2160p', 1080, 1920, 720)).toEqual({ footage: 720, chosen: 2160, instead: 'project', fit: 1080 });
    expect(upscaleAdvice('9:16', '1080p', 1080, 1920, 720)).toBeNull();
    expect(upscaleAdvice('9:16', '1080p', 720, 1280, 480)).toEqual({ footage: 480, chosen: 1080, instead: 'project', fit: 720 });
  });

  it('several timelines: the sharpest footage across the checked ones; agents are told in words', () => {
    const ed = new Editor();
    const file = ed.toFile();
    const base = file.doc as Doc;
    const video = base.tracks.find((t) => t.kind === 'video')!.id;
    const media = [
      { id: 'hd', name: 'hd.mp4', path: '/m/hd.mp4', kind: 'video' as const, probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 1080, height: 1920 } },
      { id: 'k2', name: 'k2.mp4', path: '/m/k2.mp4', kind: 'video' as const, probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 1440, height: 2560 } },
    ];
    const clip = (id: string, mediaId: string) => ({ id, trackId: video, mediaId, start: 0, in: 0, out: 30 });
    const doc = {
      ...base,
      settings: { ...base.settings, width: 1080, height: 1920 },
      media,
      clips: [clip('a', 'hd')],
      activeTimeline: 'one',
      timelines: [
        { id: 'one', name: 'One' },
        { id: 'two', name: 'Two', tracks: base.tracks, clips: [clip('b', 'k2')], comments: [], archivedComments: [] },
      ],
    } as unknown as Doc;
    expect(sharpestFootageAcross(doc, ['one'])).toBe(1080);
    expect(sharpestFootageAcross(doc, ['two'])).toBe(1440);
    expect(sharpestFootageAcross(doc, ['one', 'two'])).toBe(1440);
    expect(sharpestFootageAcross(doc, ['missing'])).toBeNull();
    // No kept settings: the project's own size (HD) is no upscale.
    expect(exportUpscaleNote(doc, ['one'])).toBeNull();
    const at4k = { ...doc, kit: { exportSettings: { ratio: '9:16', resolution: '2160p', quality: 'high', captions: 'video' } } } as unknown as Doc;
    expect(exportUpscaleNote(at4k, ['one'])).toMatch(/\(4K, 2160 px on the short side\) is sharper than the sharpest footage on the timeline \(HD\).*HD is the best fit \(resolution "project"\)/);
    expect(exportUpscaleNote(at4k, ['one', 'two'])).toMatch(/footage on the timeline \(2K\).*2K is the best fit \(resolution "1440p"\)/);
  });
});
