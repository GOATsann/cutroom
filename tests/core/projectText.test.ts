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
  return projectInfo({ ...ed.doc, clips } as unknown as typeof ed.doc, 'p_1:2', VIEW);
}

describe('read_project on long projects', () => {
  it('is the whole project when it fits', () => {
    const p = long(20, 8);
    expect(projectText(p)).toBe(JSON.stringify(p));
  });

  it('always fits an agent\'s limit, stays JSON, and says what it left out', () => {
    // Claude Code refuses a result over 25,000 tokens. Do not raise this limit.
    expect(MAX_PROJECT_CHARS).toBeLessThanOrEqual(45_000);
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

  it('keeps the clips nearest the playhead when not all fit, in order', () => {
    const r = JSON.parse(projectText(long(3000, 8)));
    const starts = r.clips.map((c: { start: number }) => c.start);
    expect(starts.length).toBeGreaterThan(200);
    expect(starts).toEqual([...starts].sort((a: number, b: number) => a - b));
    expect(starts).toContain(30_000);
    expect(Math.abs((starts[0] + starts.at(-1)) / 2 - 30_000)).toBeLessThan(200);
    expect(r.shortened).toContain(`Only the ${starts.length} clips nearest the playhead are listed, of 3000`);
  });
});
