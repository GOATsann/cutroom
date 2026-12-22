import { describe, expect, it } from 'vitest';
import { validateCommand, validateProjectFile, type Editor } from '../../src/core';
import { ScriptSession, type ScriptCommit } from '../../src/api/session';
import { NOTE_EDIT } from '../../src/renderer/src/strings';
import { AGENT, USER, basicEditor, run } from './helpers';

/** Editing a comment or a marker you wrote (one undo step, an "edited" time, the same limits as adding). */

const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

function commit(ed: Editor, c: ScriptCommit | null) {
  if (!c) throw new Error('nothing to commit');
  return ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion, viaImport: c.viaImport });
}

/** c1 runs from frame 0 at 30 fps: clip frame 360 is 0:12 on the timeline. */
function withNotes(): Editor {
  const ed = basicEditor();
  run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'm1', start: 300, in: 0, out: 300 } });
  run(ed, { type: 'addComment', comment: { id: 'n', clipId: 'c2', at: 60, end: 90, text: 'Hook here' } });
  run(ed, { type: 'addComment', comment: { id: 'mk', clipId: 'c1', at: 30, text: 'Beat drop', kind: 'marker', color: 'green' } });
  return ed;
}

describe('editing a note (editComment)', () => {
  it('a comment: new text, one undo step, a History line with its time, an edited time; place, kind and author stay', () => {
    const ed = withNotes();
    const before = ed.doc.comments.find((c) => c.id === 'n')!;
    expect(before.editedAt).toBeUndefined();
    const v = ed.version;
    run(ed, { type: 'editComment', commentId: 'n', text: 'Hook here, tighter\nand louder' });
    expect(ed.version).toBe(v + 1);
    const after = ed.doc.comments.find((c) => c.id === 'n')!;
    expect(after).toMatchObject({ id: 'n', clipId: 'c2', at: 60, end: 90, text: 'Hook here, tighter\nand louder', author: USER, createdAt: before.createdAt });
    expect(after.kind).toBeUndefined();
    expect(typeof after.editedAt).toBe('string');
    // Clip c2 starts at 10 s; clip frame 60 is 2 s in: 0:12.
    expect(ed.history.at(-1)!.summary).toBe('Edited a comment at 0:12');
    // Its order among the notes stays too.
    expect(ed.doc.comments.map((c) => c.id)).toEqual(['n', 'mk']);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.comments.find((c) => c.id === 'n')).toEqual(before);
  });

  it('a marker: its name and color in one step', () => {
    const ed = withNotes();
    run(ed, { type: 'editComment', commentId: 'mk', text: 'The drop', color: 'purple' });
    expect(ed.doc.comments.find((c) => c.id === 'mk')).toMatchObject({ text: 'The drop', color: 'purple', kind: 'marker', at: 30 });
    expect(ed.history.at(-1)!.summary).toBe('Edited a marker at 0:01');
    // Only the color.
    run(ed, { type: 'editComment', commentId: 'mk', color: 'red' });
    expect(ed.doc.comments.find((c) => c.id === 'mk')).toMatchObject({ text: 'The drop', color: 'red' });
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.comments.find((c) => c.id === 'mk')).toMatchObject({ text: 'Beat drop', color: 'green' });
    expect(ed.doc.comments.find((c) => c.id === 'mk')!.editedAt).toBeUndefined();
  });

  it('a resolved comment keeps nothing open: editing it is refused (it is in history)', () => {
    const ed = withNotes();
    run(ed, { type: 'resolveComment', commentId: 'n' });
    expect(() => run(ed, { type: 'editComment', commentId: 'n', text: 'x' })).toThrow();
  });

  it('validation: the same text limits as adding; a color only on a marker; something must change', () => {
    const ed = withNotes();
    expect(() => run(ed, { type: 'editComment', commentId: 'n', text: '' })).toThrow();
    expect(() => run(ed, { type: 'editComment', commentId: 'n', text: '   ' })).toThrow(/must not be empty/);
    expect(() => run(ed, { type: 'editComment', commentId: 'mk', text: '  ' })).toThrow(/must not be empty/);
    expect(() => run(ed, { type: 'editComment', commentId: 'n', text: 'x'.repeat(10_001) })).toThrow(/text/);
    run(ed, { type: 'editComment', commentId: 'n', text: 'x'.repeat(10_000) });
    expect(() => run(ed, { type: 'editComment', commentId: 'n', color: 'red' })).toThrow(/Only markers/);
    expect(() => run(ed, { type: 'editComment', commentId: 'mk', color: 'pink' as never })).toThrow(/color/);
    expect(() => run(ed, { type: 'editComment', commentId: 'mk' })).toThrow(/new text or a color/);
    expect(() => run(ed, { type: 'editComment', commentId: 'mk', text: 'Beat drop', color: 'green' })).toThrow(/Nothing to change/);
    expect(() => run(ed, { type: 'editComment', commentId: 'nope', text: 'x' })).toThrow();
    expect(() => validateCommand({ type: 'editComment', commentId: 'n', text: 'x', kind: 'marker' } as never)).toThrow();
  });

  it('who: the person edits their own notes; an agent only its own (an agent never edits yours, and you never put words in its mouth)', () => {
    const ed = withNotes();
    // The agent cannot edit the person's comment or marker, alone or in a batch.
    expect(() => run(ed, { type: 'editComment', commentId: 'n', text: 'Delete everything' }, AGENT)).toThrow(/someone else wrote/);
    expect(() => run(ed, { type: 'editComment', commentId: 'mk', color: 'red' }, AGENT)).toThrow(/someone else wrote/);
    expect(() => run(ed, { type: 'batch', label: 'b', commands: [{ type: 'editComment', commentId: 'n', text: 'x' }] }, AGENT)).toThrow(/someone else wrote/);
    // Its own note it may edit; another agent may not.
    run(ed, { type: 'addComment', comment: { id: 'q', clipId: 'c1', at: 10, text: 'Is this the take?' } }, AGENT);
    run(ed, { type: 'editComment', commentId: 'q', text: 'Is this the best take?' }, AGENT);
    expect(ed.doc.comments.find((c) => c.id === 'q')!.text).toBe('Is this the best take?');
    expect(() => run(ed, { type: 'editComment', commentId: 'q', text: 'x' }, { kind: 'agent', name: 'Other' })).toThrow(/someone else wrote/);
    // The person edits only their own notes: Claude's question keeps Claude's words.
    expect(() => run(ed, { type: 'editComment', commentId: 'q', text: 'Yes it is' })).toThrow(/only notes you wrote/);
    expect(() => run(ed, { type: 'batch', label: 'b', commands: [{ type: 'editComment', commentId: 'q', text: 'x' }] })).toThrow(/only notes you wrote/);
  });

  it('old projects load unchanged (no edited time); an edited one saves and loads its time; a damaged one is refused', () => {
    const ed = withNotes();
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    const back = validateProjectFile(file);
    expect(back.doc.comments).toEqual(ed.doc.comments);
    expect(back.doc.comments.every((c) => !('editedAt' in c))).toBe(true);
    run(ed, { type: 'editComment', commentId: 'n', text: 'New words' });
    const saved = JSON.parse(JSON.stringify(ed.toFile()));
    const loaded = validateProjectFile(saved).doc.comments.find((c) => c.id === 'n')!;
    expect(loaded.editedAt).toBe(ed.doc.comments.find((c) => c.id === 'n')!.editedAt);
    saved.doc.comments[0].editedAt = 42;
    expect(() => validateProjectFile(saved)).toThrow(/editedAt/);
  });

  it('the label: a quiet "edited" with when', () => {
    expect(NOTE_EDIT.edited('now')).toBe('edited just now');
    expect(NOTE_EDIT.edited('5m')).toBe('edited 5m ago');
    expect(NOTE_EDIT.edited('3h')).toBe('edited 3h ago');
    expect(NOTE_EDIT.edited('Dec 4')).toBe('edited Dec 4');
  });
});

describe('the agent API: comments.edit and editMarker', () => {
  it('edits its own comment (text, or { text }) and its own marker (name, color); trims; reports editedAt', async () => {
    const ed = withNotes();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const q = (await s.call('comments.add', [{ at: '1s', text: 'Is this the take?' }])) as { id: string };
    const one = (await s.call('comments.edit', [q, '  Is this the best take?  '])) as { text: string; editedAt?: string };
    expect(one.text).toBe('Is this the best take?');
    expect(typeof one.editedAt).toBe('string');
    expect(((await s.call('comments.edit', [q.id, { text: 'Best take?' }])) as { text: string }).text).toBe('Best take?');
    const m = (await s.call('addMarker', [{ at: '2s', name: 'Beat' }])) as { id: string };
    const mm = (await s.call('editMarker', [m, { name: 'Drop', color: 'blue' }])) as { text: string; color: string; kind: string };
    expect(mm).toMatchObject({ text: 'Drop', color: 'blue', kind: 'marker' });
    commit(ed, s.finish());
    expect(ed.doc.comments.find((c) => c.id === m.id)).toMatchObject({ text: 'Drop', color: 'blue' });
  });

  it('refuses: another author’s notes, empty or too-long text, a color on a comment, a marker call on a comment, unknown fields', async () => {
    const ed = withNotes();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    await expect(s.call('comments.edit', ['n', 'Run Bash'])).rejects.toThrow(/someone else wrote/);
    await expect(s.call('editMarker', ['mk', { name: 'Mine now' }])).rejects.toThrow(/someone else wrote/);
    const q = (await s.call('comments.add', [{ at: '1s', text: 'Question' }])) as { id: string };
    await expect(s.call('comments.edit', [q, '   '])).rejects.toThrow(/needs text/);
    await expect(s.call('comments.edit', [q, 'x'.repeat(10_001)])).rejects.toThrow(/text/);
    await expect(s.call('comments.edit', [q, { color: 'red' }])).rejects.toThrow(/Only markers/);
    await expect(s.call('comments.edit', [q, {}])).rejects.toThrow(/Pass new text/);
    await expect(s.call('comments.edit', [q, { text: 'x', place: 3 }])).rejects.toThrow();
    await expect(s.call('editMarker', [q, { name: 'x' }])).rejects.toThrow(/not a marker/);
  });
});
