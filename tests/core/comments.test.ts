import { describe, expect, it } from 'vitest';
import { USER, AGENT, basicEditor, media, run } from './helpers';

function comment(id: string, at: number, end?: number) {
  return { type: 'addComment' as const, comment: { id, clipId: 'c1', at, end, text: `note ${id}` } };
}

describe('comments follow their clip', () => {
  it('attaches a point or range comment inside the clip only', () => {
    const ed = basicEditor();
    run(ed, comment('p', 10));
    run(ed, comment('r', 20, 40), AGENT);
    expect(ed.doc.comments.map((c) => c.id)).toEqual(['p', 'r']);
    expect(ed.doc.comments[1].author).toEqual(AGENT);
    expect(() => run(ed, comment('x', 300))).toThrow(/inside the clip/);
    expect(() => run(ed, comment('y', 290, 301))).toThrow(/inside the clip/);
  });

  it('moves comments to history when the clip is deleted, and back on undo', () => {
    const ed = basicEditor();
    run(ed, comment('p', 10));
    run(ed, { type: 'deleteClip', clipId: 'c1' });
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments).toHaveLength(1);
    expect(ed.doc.archivedComments[0]).toMatchObject({ reason: 'clip-deleted', by: USER });
    expect(ed.doc.archivedComments[0].comment.id).toBe('p');

    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.comments.map((c) => c.id)).toEqual(['p']);
    expect(ed.doc.archivedComments).toHaveLength(0);
  });

  it('moves comments to the right half on split', () => {
    const ed = basicEditor();
    run(ed, comment('left', 10));
    run(ed, comment('right', 200));
    run(ed, comment('cross', 90, 150));
    run(ed, comment('rightRange', 120, 180));
    run(ed, { type: 'splitClip', clipId: 'c1', at: 100, newClipId: 'c2' });
    const byId = Object.fromEntries(ed.doc.comments.map((c) => [c.id, c]));
    expect(byId.left.clipId).toBe('c1');
    expect(byId.right.clipId).toBe('c2');
    expect(byId.rightRange).toMatchObject({ clipId: 'c2', at: 120, end: 180 });
    // A range the split crosses now crosses the two halves (it is no longer cut at the split).
    expect(byId.cross).toMatchObject({ clipId: 'c1', at: 90, endClipId: 'c2', end: 150 });
    expect(ed.doc.archivedComments).toHaveLength(0);

    // Deleting the right half archives only its comments; the range across keeps its end's timeline time.
    run(ed, { type: 'deleteClip', clipId: 'c2' });
    expect(ed.doc.comments.map((c) => c.id).sort()).toEqual(['cross', 'left']);
    expect(ed.doc.comments.find((c) => c.id === 'cross')).toMatchObject({ clipId: 'c1', at: 90, endClipId: '', end: 150, loose: true });
    expect(ed.doc.archivedComments.map((a) => a.comment.id).sort()).toEqual(['right', 'rightRange']);
  });

  it('archives comments trimmed away and clamps ranges that are partly kept', () => {
    const ed = basicEditor();
    run(ed, comment('early', 5));
    run(ed, comment('range', 20, 80));
    run(ed, comment('late', 250));
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: 50 }, AGENT);
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 });
    const archived = ed.doc.archivedComments;
    expect(archived.map((a) => [a.comment.id, a.reason])).toEqual([
      ['early', 'cut-away'],
      ['late', 'cut-away'],
    ]);
    expect(archived[0].by).toEqual(AGENT);
    expect(ed.doc.comments).toEqual([expect.objectContaining({ id: 'range', at: 50, end: 80 })]);

    // Trim the range away fully.
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: 40 });
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments.at(-1)).toMatchObject({ reason: 'cut-away' });
    expect(ed.doc.archivedComments.at(-1)!.comment.id).toBe('range');
  });

  it('keeps comments when a clip only moves', () => {
    const ed = basicEditor();
    run(ed, comment('p', 10));
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: 'v1', start: 500 });
    expect(ed.doc.comments).toHaveLength(1);
    expect(ed.doc.comments[0].at).toBe(10);
  });

  it('archives comments when the clip source is replaced', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2', 4) });
    run(ed, comment('p', 10));
    run(ed, { type: 'replaceClipSource', clipId: 'c1', mediaId: 'm2', in: 0, out: 120 }, AGENT);
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments[0]).toMatchObject({ reason: 'clip-replaced', by: AGENT });
    expect(ed.doc.archivedComments[0].note).toContain('m2.mp4');
  });

  it('archives comments when their track is deleted', () => {
    const ed = basicEditor();
    run(ed, comment('p', 10));
    run(ed, { type: 'removeTrack', trackId: 'v1' });
    expect(ed.doc.archivedComments[0]).toMatchObject({ reason: 'track-deleted' });
  });

  it('resolves and deletes comments into history', () => {
    const ed = basicEditor();
    run(ed, comment('a', 10));
    run(ed, comment('b', 20));
    run(ed, { type: 'resolveComment', commentId: 'a', note: 'Fixed the colour.' }, AGENT);
    run(ed, { type: 'deleteComment', commentId: 'b' });
    expect(ed.doc.comments).toHaveLength(0);
    expect(ed.doc.archivedComments.map((a) => [a.reason, a.note])).toEqual([
      ['resolved', 'Fixed the colour.'],
      ['comment-deleted', 'Deleted by You.'],
    ]);
  });
});
