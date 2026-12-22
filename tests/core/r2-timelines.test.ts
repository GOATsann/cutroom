import { describe, expect, it } from 'vitest';
import {
  CommandError,
  Editor,
  MAIN_TIMELINE_ID,
  PROJECT_SCHEMA,
  ProjectFileError,
  allTimelines,
  previewMerge,
  timelineData,
  timelineList,
  validateProjectFile,
  type Doc,
  type ProjectFile,
} from '../../src/core';
import { MAX_TIMELINES, MAX_VERSIONS, animationMedia, type AnimationRecipe } from '../../src/core';
import { AGENT, USER, basicEditor, media, run } from './helpers';

function recipe(over: Partial<AnimationRecipe> = {}): AnimationRecipe {
  return { id: 'anim1', title: 'Title card', code: 'export default () => null;', width: 1920, height: 1080, fps: 30, frames: 60, transparent: true, props: {}, assets: [], by: AGENT, ...over };
}

/** An agent's step: as a script commits it (media it made itself is allowed). */
function agent(ed: Editor, body: Parameters<Editor['apply']>[0], timeline?: string) {
  return ed.apply(body, { author: AGENT, baseVersion: ed.version, viaImport: true, ...(timeline ? { timeline } : {}) });
}

/** A deep copy of a timeline's data, to prove it never changes. */
function snapshot(doc: Doc, id: string) {
  return structuredClone(timelineData(doc, id));
}

function duplicate(ed: Editor, from: string, id: string, name: string, activate = false) {
  return run(ed, { type: 'addTimeline', timeline: { id, name }, from, ...(activate ? { activate } : {}) });
}

/** basicEditor plus a caption track, a caption and a comment: something of every kind to copy. */
function richEditor(): Editor {
  const ed = basicEditor();
  run(ed, { type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' }, index: 0 });
  run(ed, { type: 'addClip', clip: { id: 't1', trackId: 'cap', mediaId: null, text: 'Hook one', start: 0, in: 0, out: 60 } });
  run(ed, { type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 30, text: 'Tighter here' } });
  run(ed, { type: 'setClipAdjust', clipId: 'c1', filter: 'vivid' });
  return ed;
}

describe('timelines: old projects and the file', () => {
  it('opens a project made before timelines as one timeline called Main, and saves it in the old shape', () => {
    const ed = basicEditor();
    const file = JSON.parse(JSON.stringify(ed.toFile())) as ProjectFile;
    expect(file.doc.timelines).toBeUndefined();
    const reopened = new Editor(file);
    expect(timelineList(reopened.doc)).toEqual([{ id: MAIN_TIMELINE_ID, name: 'Main' }]);
    expect(reopened.activeTimeline).toBe(MAIN_TIMELINE_ID);
    expect(reopened.doc.clips.map((c) => c.id)).toEqual(['c1']);
    // Nothing new in the file until there is a second timeline.
    expect(reopened.toFile().doc).toEqual(file.doc);
  });

  it('saves every timeline in one file and opens them again exactly (the shown one too)', () => {
    const ed = richEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'Hook 2', true);
    run(ed, { type: 'setClipText', clipId: 't1', text: 'Hook two' });
    const file = JSON.parse(JSON.stringify(ed.toFile())) as ProjectFile;
    const again = new Editor(validateProjectFile(file));
    expect(timelineList(again.doc).map((t) => t.name)).toEqual(['Main', 'Hook 2']);
    expect(again.activeTimeline).toBe('tl_b');
    expect(again.doc.clips.find((c) => c.id === 't1')?.text).toBe('Hook two');
    expect(timelineData(again.doc, MAIN_TIMELINE_ID)!.clips.find((c) => c.id === 't1')?.text).toBe('Hook one');
  });

  it('refuses a damaged timelines list', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    const good = JSON.parse(JSON.stringify(ed.toFile())) as ProjectFile;
    const bad1 = structuredClone(good);
    bad1.doc.activeTimeline = 'nope';
    expect(() => validateProjectFile(bad1)).toThrow(ProjectFileError);
    const bad2 = structuredClone(good);
    bad2.doc.timelines![1].clips![0].trackId = 'gone';
    expect(() => validateProjectFile(bad2)).toThrow(ProjectFileError);
    const bad3 = structuredClone(good);
    bad3.doc.timelines![1].name = 'Main';
    expect(() => validateProjectFile(bad3)).toThrow(/two timelines are called/);
  });
});

describe('timelines: duplicate and independence', () => {
  it('a duplicate is an exact copy: tracks, clips, edits, captions and comments', () => {
    const ed = richEditor();
    const before = snapshot(ed.doc, MAIN_TIMELINE_ID);
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'Hook 2');
    expect(snapshot(ed.doc, 'tl_b')).toEqual(before);
    // Shown timeline unchanged (no activate); the copy goes last.
    expect(ed.activeTimeline).toBe(MAIN_TIMELINE_ID);
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID, 'tl_b']);
  });

  it('an edit to one timeline never changes another (shown or not, by the person or an agent)', () => {
    const ed = richEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_c', 'C');
    const main = snapshot(ed.doc, MAIN_TIMELINE_ID);
    const c = snapshot(ed.doc, 'tl_c');
    // Edits on B while Main is shown (an agent naming the timeline).
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, { author: AGENT, baseVersion: ed.version, timeline: 'tl_b' });
    ed.apply({ type: 'setClipText', clipId: 't1', text: 'Other hook' }, { author: AGENT, baseVersion: ed.version, timeline: 'tl_b' });
    ed.apply({ type: 'deleteComment', commentId: 'k1' }, { author: USER, baseVersion: ed.version, timeline: 'tl_b' });
    // Edits on B while B is shown.
    ed.switchTimeline('tl_b');
    run(ed, { type: 'removeTrack', trackId: 'cap' });
    run(ed, { type: 'setClipAdjust', clipId: 'c1', filter: null });
    expect(snapshot(ed.doc, MAIN_TIMELINE_ID)).toEqual(main);
    expect(snapshot(ed.doc, 'tl_c')).toEqual(c);
    const b = timelineData(ed.doc, 'tl_b')!;
    expect(b.tracks.map((t) => t.id)).toEqual(['v1']);
    expect(b.clips.find((x) => x.id === 'c1')?.out).toBe(240);
    expect(b.comments).toHaveLength(0);
    // And edits on Main leave B alone.
    ed.switchTimeline(MAIN_TIMELINE_ID);
    const bNow = snapshot(ed.doc, 'tl_b');
    run(ed, { type: 'splitClip', clipId: 'c1', at: 100, newClipId: 'c2' });
    expect(snapshot(ed.doc, 'tl_b')).toEqual(bNow);
  });

  it('all timelines share media: a file in use on another timeline cannot be removed', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    run(ed, { type: 'deleteClip', clipId: 'c1' });
    expect(() => run(ed, { type: 'removeMedia', mediaId: 'm1' })).toThrow(/still used on the timeline "B"/);
    expect(ed.doc.media.map((m) => m.id)).toEqual(['m1']);
  });

  it('a new size or frame rate converts every timeline', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    run(ed, { type: 'setSettings', settings: { fps: 60 } });
    expect(ed.doc.clips[0].out).toBe(600);
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(600);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(300);
    expect(ed.doc.settings.fps).toBe(30);
  });

  it('names: unique among visible timelines, safe as file names, refused when taken', () => {
    const ed = basicEditor();
    expect(() => duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'main')).toThrow(/already a timeline called "main"/);
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'Hook: 2?');
    expect(timelineList(ed.doc)[1].name).toBe('Hook 2');
    run(ed, { type: 'renameTimeline', timelineId: 'tl_b', name: 'Hook B' });
    expect(timelineList(ed.doc)[1].name).toBe('Hook B');
    expect(() => run(ed, { type: 'renameTimeline', timelineId: 'tl_b', name: 'Main' })).toThrow(CommandError);
  });

  it('an empty timeline gets the tracks the command brings, and no clips', () => {
    const ed = basicEditor();
    run(ed, { type: 'addTimeline', timeline: { id: 'tl_e', name: 'Timeline 2' }, tracks: [{ id: 'tv', name: 'Video', kind: 'video', autoName: true }], activate: true });
    expect(ed.activeTimeline).toBe('tl_e');
    expect(ed.doc.clips).toHaveLength(0);
    expect(ed.doc.tracks.map((t) => t.id)).toEqual(['tv']);
    expect(ed.doc.media.map((m) => m.id)).toEqual(['m1']);
  });

  it('delete: the neighbor is shown, the last timeline stays, and Undo brings it back', () => {
    const ed = richEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B', true);
    run(ed, { type: 'setClipText', clipId: 't1', text: 'B hook' });
    const b = snapshot(ed.doc, 'tl_b');
    run(ed, { type: 'removeTimeline', timelineId: 'tl_b' });
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID]);
    expect(ed.activeTimeline).toBe(MAIN_TIMELINE_ID);
    expect(() => run(ed, { type: 'removeTimeline', timelineId: MAIN_TIMELINE_ID })).toThrow(/at least one timeline/);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.activeTimeline).toBe('tl_b');
    expect(snapshot(ed.doc, 'tl_b')).toEqual(b);
    ed.redo({ author: USER, baseVersion: ed.version });
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID]);
  });

  it('several timelines and their edits in one command (a script making variants) are one step', () => {
    const ed = richEditor();
    const main = snapshot(ed.doc, MAIN_TIMELINE_ID);
    run(
      ed,
      {
        type: 'batch',
        label: 'Made 2 hook variants',
        commands: [
          { type: 'addTimeline', timeline: { id: 'v2', name: 'Hook 2' }, from: MAIN_TIMELINE_ID },
          { type: 'onTimeline', timelineId: 'v2', commands: [{ type: 'setClipText', clipId: 't1', text: 'Second hook' }] },
          { type: 'addTimeline', timeline: { id: 'v3', name: 'Hook 3' }, from: MAIN_TIMELINE_ID },
          { type: 'onTimeline', timelineId: 'v3', commands: [{ type: 'setClipText', clipId: 't1', text: 'Third hook' }] },
        ],
      },
      AGENT,
    );
    expect(timelineList(ed.doc).map((t) => t.name)).toEqual(['Main', 'Hook 2', 'Hook 3']);
    expect(timelineData(ed.doc, 'v2')!.clips.find((c) => c.id === 't1')?.text).toBe('Second hook');
    expect(timelineData(ed.doc, 'v3')!.clips.find((c) => c.id === 't1')?.text).toBe('Third hook');
    expect(snapshot(ed.doc, MAIN_TIMELINE_ID)).toEqual(main);
    expect(ed.history.at(-1)?.summary).toBe('Made 2 hook variants');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID]);
  });
});

describe('timelines: undo per timeline', () => {
  it('Undo undoes the shown timeline\'s last step, never another timeline\'s', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -30 }); // Main: 270
    ed.switchTimeline('tl_b');
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -100 }); // B: 200
    ed.switchTimeline(MAIN_TIMELINE_ID);
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -30 }); // Main: 240
    ed.switchTimeline('tl_b');
    expect(ed.nextUndo?.summary).toMatch(/shorter/);
    ed.undo({ author: USER, baseVersion: ed.version }); // B back to 300
    expect(ed.doc.clips[0].out).toBe(300);
    expect(timelineData(ed.doc, MAIN_TIMELINE_ID)!.clips[0].out).toBe(240);
    // B's next undo is the duplicate? No: the duplicate landed on Main's stack (it did not show B).
    expect(ed.canUndo).toBe(false);
    ed.switchTimeline(MAIN_TIMELINE_ID);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips[0].out).toBe(270);
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(300);
    ed.switchTimeline('tl_b');
    ed.redo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips[0].out).toBe(200);
    expect(timelineData(ed.doc, MAIN_TIMELINE_ID)!.clips[0].out).toBe(270);
  });

  it('History lines say which timeline they changed', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -30 }, { author: USER, baseVersion: ed.version, timeline: 'tl_b' });
    expect(ed.history.at(-1)?.timeline).toBe('tl_b');
    // A one-timeline project's History looks as before.
    expect(basicEditor().history.every((h) => h.timeline === undefined)).toBe(true);
  });

  it('refuses an undo when another timeline it changed was edited since, and says where', () => {
    const ed = basicEditor();
    run(ed, { type: 'batch', label: 'Variant', commands: [{ type: 'addTimeline', timeline: { id: 'v2', name: 'V2' }, from: MAIN_TIMELINE_ID }, { type: 'onTimeline', timelineId: 'v2', commands: [{ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -10 }] }] });
    ed.switchTimeline('v2');
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -10 });
    ed.switchTimeline(MAIN_TIMELINE_ID);
    expect(() => ed.undo({ author: USER, baseVersion: ed.version })).toThrow(/timeline "V2" changed after it/);
    expect(timelineList(ed.doc)).toHaveLength(2);
  });
});

describe('proposals', () => {
  function withProposal() {
    const ed = richEditor();
    run(ed, { type: 'addTimeline', timeline: { id: 'p1', name: "Claude's version" }, from: MAIN_TIMELINE_ID, proposal: true }, AGENT);
    return ed;
  }

  it('is a hidden copy that records the changes made in it', () => {
    const ed = withProposal();
    expect(timelineList(ed.doc).find((t) => t.id === 'p1')?.proposal?.of).toBe(MAIN_TIMELINE_ID);
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    ed.apply({ type: 'setClipText', clipId: 't1', text: 'Stronger hook' }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    const p = allTimelines(ed.doc).find((t) => t.id === 'p1')!;
    expect(p.proposal!.changes.map((c) => c.commands[0].type)).toEqual(['trimClip', 'setClipText']);
    // The person's timeline is untouched.
    expect(ed.doc.clips.find((c) => c.id === 'c1')?.out).toBe(300);
    // Size and frame rate are shared: never inside a proposal.
    expect(() => ed.apply({ type: 'setSettings', settings: { fps: 60 } }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' })).toThrow(/can't change in Claude's version/);
  });

  it('Accept with no clashes: Claude\'s changes land on your latest edits as one undo step', () => {
    const ed = withProposal();
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    ed.apply({ type: 'setClipText', clipId: 't1', text: 'Stronger hook' }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    // Meanwhile the person edits their own version.
    run(ed, { type: 'setClipAudio', clipId: 'c1', volume: 0.5 });
    expect(previewMerge(ed.doc, 'p1').clashes).toEqual([]);
    run(ed, { type: 'acceptProposal', proposalId: 'p1' });
    const c1 = ed.doc.clips.find((c) => c.id === 'c1')!;
    expect(c1.out).toBe(240);
    expect(c1.volume).toBe(0.5);
    expect(ed.doc.clips.find((c) => c.id === 't1')?.text).toBe('Stronger hook');
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID]);
    // Claude's edits keep Claude's name on the clip.
    expect(c1.editedBy.name).toBe('Claude');
    // One undo step takes all of it back, and the proposal returns.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips.find((c) => c.id === 'c1')?.out).toBe(300);
    expect(ed.doc.clips.find((c) => c.id === 'c1')?.volume).toBe(0.5);
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID, 'p1']);
  });

  it('Accept with clashes: what can\'t apply is listed, the rest applies', () => {
    const ed = withProposal();
    ed.apply({ type: 'setClipText', clipId: 't1', text: 'Stronger hook' }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    // The person deletes the caption Claude changed.
    run(ed, { type: 'deleteClip', clipId: 't1' });
    const plan = previewMerge(ed.doc, 'p1');
    expect(plan.clashes).toHaveLength(1);
    expect(plan.clashes[0].change).toMatch(/Hook one|Stronger hook|text/i);
    expect(plan.clean).toBe(1);
    const entry = run(ed, { type: 'acceptProposal', proposalId: 'p1' });
    expect(ed.doc.clips.find((c) => c.id === 'c1')?.out).toBe(240);
    expect(ed.doc.clips.some((c) => c.id === 't1')).toBe(false);
    expect(entry.summary).toMatch(/Couldn't apply/);
    expect(ed.noteFor(entry.id)?.title).toBe('Some changes could not apply.');
  });

  it('Reject drops the copy (undoable); only the person accepts', () => {
    const ed = withProposal();
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    expect(() => run(ed, { type: 'acceptProposal', proposalId: 'p1' }, AGENT)).toThrow(/Only the person accepts/);
    const entry = run(ed, { type: 'removeTimeline', timelineId: 'p1' });
    expect(entry.summary).toBe("Rejected Claude's version");
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID]);
    expect(ed.doc.clips[0].out).toBe(300);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timelineList(ed.doc).map((t) => t.id)).toEqual([MAIN_TIMELINE_ID, 'p1']);
  });

  it('undoing a step inside the proposal takes it out of the change set', () => {
    const ed = withProposal();
    ed.switchTimeline('p1');
    run(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, AGENT);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(allTimelines(ed.doc).find((t) => t.id === 'p1')!.proposal!.changes).toHaveLength(0);
  });

  it('saves and reopens a proposal with its change set', () => {
    const ed = withProposal();
    ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, { author: AGENT, baseVersion: ed.version, timeline: 'p1' });
    const file = JSON.parse(JSON.stringify(ed.toFile())) as ProjectFile;
    const again = new Editor(file);
    run(again, { type: 'acceptProposal', proposalId: 'p1' });
    expect(again.doc.clips.find((c) => c.id === 'c1')?.out).toBe(240);
  });
});

describe('timelines: media added while another timeline is shown', () => {
  it('undoing an import on one timeline keeps a file another timeline started using', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'B');
    run(ed, { type: 'addMedia', media: media('m2') });
    ed.apply({ type: 'addClip', clip: { id: 'x', trackId: 'v1', mediaId: 'm2', start: 300, in: 0, out: 30 } }, { author: USER, baseVersion: ed.version, timeline: 'tl_b' });
    ed.undo({ author: USER, baseVersion: ed.version }); // Main: the import
    expect(ed.doc.media.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(timelineData(ed.doc, 'tl_b')!.clips.some((c) => c.id === 'x')).toBe(true);
  });
});

describe('timelines: checks', () => {
  it('refuses nesting and unknown timelines', () => {
    const ed = basicEditor();
    expect(() => run(ed, { type: 'onTimeline', timelineId: 'nope', commands: [{ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -1 }] })).toThrow(/no timeline "nope"/);
    expect(() => run(ed, { type: 'onTimeline', timelineId: MAIN_TIMELINE_ID, commands: [{ type: 'removeTimeline', timelineId: MAIN_TIMELINE_ID }] })).toThrow(/not inside/);
    expect(() => ed.apply({ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -1 }, { author: USER, baseVersion: ed.version, timeline: 'gone' })).toThrow(CommandError);
  });

  it('keeps PROJECT_SCHEMA (old Cutroom builds read files with one timeline)', () => {
    expect(PROJECT_SCHEMA).toBe(1);
  });
});

describe('shared things and versions', () => {
  it('editing an animation on one timeline changes only that timeline; the others keep the one they had', () => {
    const ed = basicEditor();
    run(ed, { type: 'addTrack', track: { id: 'v2', name: 'V2', kind: 'video' } });
    agent(ed, { type: 'batch', label: 'Animation', commands: [{ type: 'addMedia', media: animationMedia(recipe(), 'r1', '/p/a.webm', false) }, { type: 'addClip', clip: { id: 'an', trackId: 'v2', mediaId: 'r1', start: 0, in: 0, out: 60 } }] });
    duplicate(ed, MAIN_TIMELINE_ID, 'h1', 'Hook 1');
    // The edit on Hook 1: a new placeholder that renders again.
    agent(ed, { type: 'swapAnimation', fromMediaId: 'r1', media: animationMedia(recipe({ frames: 90 }), 'ph2', '/p/b.webm', true) }, 'h1');
    expect(timelineData(ed.doc, 'h1')!.clips.find((c) => c.id === 'an')!.mediaId).toBe('ph2');
    expect(ed.doc.clips.find((c) => c.id === 'an')!.mediaId).toBe('r1');
    expect(ed.doc.media.map((m) => m.id).sort()).toEqual(['m1', 'ph2', 'r1']);
    // Its render then lands only where the placeholder is.
    agent(ed, { type: 'swapAnimation', fromMediaId: 'ph2', media: animationMedia(recipe({ frames: 90 }), 'r2', '/p/c.webm', false) });
    expect(timelineData(ed.doc, 'h1')!.clips.find((c) => c.id === 'an')!.mediaId).toBe('r2');
    expect(ed.doc.clips.find((c) => c.id === 'an')!.mediaId).toBe('r1');
  });

  it('an animation made in Claude\'s version and rendered before Accept lands rendered', () => {
    const ed = basicEditor();
    run(ed, { type: 'addTrack', track: { id: 'v2', name: 'V2', kind: 'video' } });
    agent(ed, { type: 'addTimeline', timeline: { id: 'p1', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true });
    agent(ed, { type: 'batch', label: 'Animation', commands: [{ type: 'addMedia', media: animationMedia(recipe(), 'ph1', '/p/a.webm', true) }, { type: 'addClip', clip: { id: 'an', trackId: 'v2', mediaId: 'ph1', start: 0, in: 0, out: 60 } }] }, 'p1');
    // Only what the merge replays is recorded (no media items, so no file paths either).
    const recorded = allTimelines(ed.doc).find((t) => t.id === 'p1')!.proposal!.changes.flatMap((c) => c.commands);
    expect(recorded.map((c) => c.type)).toEqual(['addClip']);
    // The render lands while the person is on Main.
    agent(ed, { type: 'swapAnimation', fromMediaId: 'ph1', media: animationMedia(recipe(), 'r1', '/p/b.webm', false) });
    expect(ed.doc.clips.some((c) => c.id === 'an')).toBe(false);
    run(ed, { type: 'acceptProposal', proposalId: 'p1' });
    expect(ed.doc.clips.find((c) => c.id === 'an')!.mediaId).toBe('r1');
  });

  it('size and frame rate can\'t change while a version waits; files can\'t be removed inside one', () => {
    const ed = basicEditor();
    run(ed, { type: 'addMedia', media: media('m2') });
    agent(ed, { type: 'addTimeline', timeline: { id: 'p1', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true });
    expect(() => run(ed, { type: 'setSettings', settings: { fps: 60 } })).toThrow(/Accept or reject Claude's version first/);
    expect(() => agent(ed, { type: 'removeMedia', mediaId: 'm2' }, 'p1')).toThrow(/can't be removed in Claude's version/);
    expect(ed.doc.media.map((m) => m.id)).toEqual(['m1', 'm2']);
    // Outside the version, it can.
    run(ed, { type: 'removeMedia', mediaId: 'm2' });
    expect(ed.doc.media.map((m) => m.id)).toEqual(['m1']);
  });

  it('Accept applies or skips each command with the full checks, exactly as the preview said', () => {
    const ed = richEditor();
    agent(ed, { type: 'addTimeline', timeline: { id: 'p1', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true });
    agent(ed, { type: 'setClipText', clipId: 't1', text: 'New hook' }, 'p1');
    agent(ed, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }, 'p1');
    agent(ed, { type: 'setClipAudio', clipId: 'c1', volume: 0.4 }, 'p1');
    run(ed, { type: 'deleteClip', clipId: 't1' });
    const plan = previewMerge(ed.doc, 'p1');
    expect(plan.clashes.map((c) => c.skipped)).toEqual([1]);
    expect(plan.clean).toBe(2);
    run(ed, { type: 'acceptProposal', proposalId: 'p1' });
    expect(ed.doc.clips.find((c) => c.id === 'c1')).toMatchObject({ out: 240, volume: 0.4 });
    expect(timelineData(ed.doc, MAIN_TIMELINE_ID)!.clips).toEqual(plan.bare.clips.map((c) => expect.objectContaining({ id: c.id, out: c.out })));
  });

  it('versions waiting don\'t count against the timelines, and have a limit of their own', () => {
    const ed = basicEditor();
    for (let i = 0; i < MAX_VERSIONS; i += 1) agent(ed, { type: 'addTimeline', timeline: { id: `p${i}`, name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true });
    expect(() => agent(ed, { type: 'addTimeline', timeline: { id: 'px', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true })).toThrow(/versions waiting/);
    for (let i = 1; i < MAX_TIMELINES; i += 1) duplicate(ed, MAIN_TIMELINE_ID, `t${i}`, `T ${i}`);
    expect(() => duplicate(ed, MAIN_TIMELINE_ID, 'tx', 'One more')).toThrow(/can hold 40 timelines/);
    // The file with every one of them opens again.
    expect(() => validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())))).not.toThrow();
  });

  it('no History line or message says "proposal" (the app says "version")', () => {
    const ed = basicEditor();
    agent(ed, { type: 'addTimeline', timeline: { id: 'p1', name: 'v' }, from: MAIN_TIMELINE_ID, proposal: true });
    run(ed, { type: 'removeTimeline', timelineId: 'p1' });
    expect(ed.history.map((h) => h.summary).filter((t) => /proposal/i.test(t))).toEqual([]);
    expect(ed.history.at(-2)!.summary).toBe('Started Claude\'s version of "Main"');
  });
});

describe('e2e fixes: the project\'s placed name and redo', () => {
  it('undo to a taken name gives "talk 2"; redo still brings the new name back (and undo "talk 2" again)', () => {
    const ed = basicEditor();
    run(ed, { type: 'setSettings', settings: { name: 'talk' } });
    run(ed, { type: 'setSettings', settings: { name: 'Trip Day 1' } });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.settings.name).toBe('talk');
    // The folder "talk" was taken meanwhile: the save placed the project at "talk 2".
    ed.setPlacedName('talk 2');
    expect(ed.doc.settings.name).toBe('talk 2');
    ed.redo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.settings.name).toBe('Trip Day 1');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.settings.name).toBe('talk 2');
  });
});

describe('e2e fixes: an edit wrapped in onTimeline belongs to that timeline', () => {
  it('its History line names that timeline and its undo is on that timeline, not on the one shown', () => {
    const ed = basicEditor();
    duplicate(ed, MAIN_TIMELINE_ID, 'tl_b', 'Short cut');
    const entry = agent(ed, { type: 'onTimeline', timelineId: 'tl_b', commands: [{ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -60 }] });
    expect(entry.timeline).toBe('tl_b');
    expect(ed.activeTimeline).toBe(MAIN_TIMELINE_ID);
    expect(ed.nextUndoOn('tl_b')?.id).toBe(entry.id);
    expect(ed.nextUndoOn(MAIN_TIMELINE_ID)?.id).not.toBe(entry.id);
    // A batch that also changes the timelines themselves is still a step on the one shown.
    const tree = agent(ed, { type: 'batch', label: 'V', commands: [{ type: 'addTimeline', timeline: { id: 'v9', name: 'V9' }, from: MAIN_TIMELINE_ID }, { type: 'onTimeline', timelineId: 'v9', commands: [{ type: 'trimClip', clipId: 'c1', edge: 'end', delta: -10 }] }] });
    expect(tree.timeline).toBe(MAIN_TIMELINE_ID);
    ed.switchTimeline('tl_b');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(timelineData(ed.doc, 'tl_b')!.clips[0].out).toBe(300);
  });
});
