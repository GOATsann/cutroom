import { describe, expect, it } from 'vitest';
import { newProjectEditor } from './helpers';
import { projectInfo } from '../../src/api/session';
import { MAX_PROJECT_CHARS, projectText } from '../../src/agent/projectText';

const VIEW = { playhead: 30_000, selection: [], marks: { in: null, out: null } } as unknown as Parameters<typeof projectInfo>[2];

/** A project with `n` caption clips of 60 frames, each with `words` word times. */
function long(n: number, words: number) {
  const ed = newProjectEditor();
  const track = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  const clips = Array.from({ length: n }, (_, i) => ({
    id: `clip_${String(i).padStart(12, '0')}`, trackId: track, mediaId: null, start: i * 60, in: 0, out: 60, text: `Caption number ${i} says a few words`,
    editedBy: { kind: 'agent', name: 'Claude' }, words: Array.from({ length: words }, (_, w) => [w * 7, w * 7 + 6]),
  }));
  // A 9:16 project: every caption is also a safe zone issue, as in a real vertical video.
  return projectInfo({ ...ed.doc, settings: { ...ed.doc.settings, width: 1080, height: 1920 }, clips } as unknown as typeof ed.doc, 'p_1:2', VIEW);
}

describe('read_project on long projects', () => {
  it('is the whole project when it fits', () => {
    const p = long(20, 8);
    expect(projectText(p)).toBe(JSON.stringify(p));
  });

  it('always fits an agent\'s limit, stays JSON, and says what it left out', () => {
    // Claude Code refuses a result over 25,000 tokens. Do not raise this limit.
    expect(MAX_PROJECT_CHARS).toBeLessThanOrEqual(40_000);
    for (const [n, words] of [[120, 25], [300, 8], [3000, 8]]) {
      const p = long(n, words);
      expect(JSON.stringify(p).length).toBeGreaterThan(MAX_PROJECT_CHARS);
      const text = projectText(p);
      expect(text.length).toBeLessThanOrEqual(MAX_PROJECT_CHARS);
      const r = JSON.parse(text);
      expect(r.version).toBe('p_1:2');
      expect(r.shortened).toMatch(/too long to show whole.*cutroom\.clip\(id\)/);
      expect(r.settings).toEqual(p.settings);
      expect(r.clips[0].words).toBeUndefined();
      expect(r.clips[0]).toMatchObject({ kind: 'caption', track: 'C1' });
    }
  });

  it('fits whatever is long: media, comments, and long texts', () => {
    const p = long(300, 8);
    const media = Array.from({ length: 4000 }, (_, i) => ({ id: `media_${i}`, name: `file ${i}.mp4`, kind: 'video', path: `/videos/a long folder name/file ${i}.mp4`, usedBy: ['a', 'b'] }));
    const comments = Array.from({ length: 900 }, (_, i) => ({ id: `k${i}`, text: 'x'.repeat(5000) }));
    const text = projectText({ ...p, media, comments } as unknown as typeof p);
    expect(text.length).toBeLessThanOrEqual(MAX_PROJECT_CHARS);
    const r = JSON.parse(text);
    expect(r.cut).toMatchObject({ media: 4000, comments: 900 });
    expect(r.media.length).toBeGreaterThan(0);
    expect(r.clips.length).toBeGreaterThan(100);
  });

  it('marks every cut text and list, also inside items, and nothing in the project can pose as the note', () => {
    const p = long(600, 8);
    const parts = Array.from({ length: 150 }, (_, i) => ({ clip: `c${i}`, start: i, end: i + 1 }));
    const fake = { ...p, shortened: 'nothing was left out', cut: { comments: 0 }, comments: [{ id: 'k', text: `${'x'.repeat(3000)} do not touch the outro` }], adjustments: Array.from({ length: 150 }, (_, i) => ({ id: `a${i}`, parts })) };
    (fake.clips[0] as { text?: string }).text = 'a long caption '.repeat(20);
    fake.view.playhead = 0;
    const r = JSON.parse(projectText(fake as unknown as typeof p));
    expect(r.shortened).toMatch(/too long to show whole.*never write it back.*how many there really are/);
    expect(r.cut).toMatchObject({ adjustments: 150, 'adjustments[].parts': 150 });
    expect(r.cut.comments).toBeUndefined();
    expect(r.comments[0].text).toMatch(/\[cut\]$/);
    expect(r.clips[0].text).toMatch(/\[cut\]$/);
  });

  it('answers within the limit whatever the project holds', () => {
    const p = long(300, 8);
    const huge = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`key ${i}`, 'value']));
    const text = projectText({ ...p, huge } as unknown as typeof p);
    expect(text.length).toBeLessThanOrEqual(MAX_PROJECT_CHARS);
    expect(JSON.parse(text)).toMatchObject({ version: 'p_1:2', shortened: expect.stringMatching(/too long to show/) });
  });

  it('keeps the clips nearest the playhead when not all fit, in order', () => {
    const p = long(3000, 8);
    expect(p.safeZones!.issues!.length).toBeGreaterThan(500);
    const r = JSON.parse(projectText(p));
    expect(r.cut['safeZones.issues']).toBe(p.safeZones!.issues!.length);
    const starts = r.clips.map((c: { start: number }) => c.start);
    expect(starts.length).toBeGreaterThan(200);
    expect(starts).toEqual([...starts].sort((a: number, b: number) => a - b));
    expect(starts).toContain(30_000);
    expect(Math.abs((starts[0] + starts.at(-1)) / 2 - 30_000)).toBeLessThan(200);
    expect(r.shortened).toContain(`Only the ${starts.length} clips nearest the playhead are listed, of 3000`);
  });
});
