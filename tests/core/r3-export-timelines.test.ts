import { exportErrorMessage } from '../../src/shared/export';
import { previewWidth } from '../../src/renderer/src/components/MediaPreview';
import { describe, expect, it } from 'vitest';
import { ScriptSession, type MediaHost } from '../../src/api/session';
import { timelineList, type Editor } from '../../src/core';
import { exportAllNames, exportFileName } from '../../src/shared/exportNames';
import { currentExportTimeline, exportTargetFor, exportableTimelines, inTabOrder, initialExportSelection, resolveExportTimelines, toggleExportTimeline } from '../../src/shared/exportSelection';
import { AGENT, media, newProjectEditor, run } from './helpers';

/** Which timelines an export makes (the Export dialog's Timelines section, and cutroom.export). */

const TL = [
  { id: 'main', name: 'Main' },
  { id: 'tl_a', name: 'Hook 1' },
  { id: 'tl_b', name: 'Hook 2' },
];

describe('export: which timelines', () => {
  it('lists timelines in tab order and leaves out Claude\'s versions waiting for review', () => {
    const list = [...TL.slice(0, 2), { id: 'prop_1', name: "Claude's version", proposal: { of: 'main' } }, TL[2]];
    expect(exportableTimelines(list)).toEqual(TL);
    // A proposal shown counts as the timeline it was made from.
    expect(currentExportTimeline(list, 'prop_1')).toBe('main');
    expect(currentExportTimeline(list, 'tl_b')).toBe('tl_b');
  });

  it('opens with the current timeline checked, the set checked last for the project, or an agent\'s pick', () => {
    expect(initialExportSelection(TL, 'tl_a')).toEqual(['tl_a']);
    // The set checked last wins (what is left of it: a deleted timeline drops out), in tab order.
    expect(initialExportSelection(TL, 'tl_a', { remembered: ['tl_b', 'main', 'gone'] })).toEqual(['main', 'tl_b']);
    // Nothing of it left: back to the current one.
    expect(initialExportSelection(TL, 'tl_a', { remembered: ['gone'] })).toEqual(['tl_a']);
    // "all" (an agent's export, or every timeline asked for) checks every one.
    expect(initialExportSelection(TL, 'tl_a', { pick: 'all', remembered: ['tl_b'] })).toEqual(['main', 'tl_a', 'tl_b']);
    expect(initialExportSelection(TL, 'tl_a', { pick: ['tl_b'], remembered: ['main'] })).toEqual(['tl_b']);
    // An empty set remembered ("Select none" last) still opens with something checked.
    expect(initialExportSelection(TL, 'main', { remembered: [] })).toEqual(['main']);
  });

  it('checks and unchecks in tab order; Select all and Select none; one file or a folder', () => {
    let sel = ['tl_b'];
    sel = toggleExportTimeline(TL, sel, 'main', true);
    expect(sel).toEqual(['main', 'tl_b']);
    sel = toggleExportTimeline(TL, sel, 'main', true);
    expect(sel).toEqual(['main', 'tl_b']);
    sel = toggleExportTimeline(TL, sel, 'tl_b', false);
    expect(sel).toEqual(['main']);
    expect(inTabOrder(TL, TL.map((t) => t.id).reverse())).toEqual(['main', 'tl_a', 'tl_b']);
    expect(exportTargetFor(0)).toBe('none');
    expect(exportTargetFor(1)).toBe('file');
    expect(exportTargetFor(2)).toBe('folder');
  });

  it('names: each checked timeline\'s file after it (as Export all did), taken names numbered; one alone by the save dialog', () => {
    const picked = TL.filter((t) => ['main', 'tl_b'].includes(t.id)).map((t) => t.name);
    expect(exportAllNames(picked)).toEqual(['Main.mp4', 'Hook 2.mp4']);
    expect(exportAllNames(picked, (stem) => stem === 'Hook 2')).toEqual(['Main.mp4', 'Hook 2 2.mp4']);
    expect(exportFileName('My project', 'Hook 1')).toBe('Hook 1.mp4');
    expect(exportFileName('My project', null)).toBe('My project.mp4');
  });

  it('an agent names timelines by id or name (case does not count), or "all"; unknown ones and proposals are refused', () => {
    const props = [{ id: 'prop_1', name: "Claude's version" }];
    expect(resolveExportTimelines(TL, props, 'all')).toEqual(['main', 'tl_a', 'tl_b']);
    expect(resolveExportTimelines(TL, props, ['hook 2', 'main', { id: 'tl_b' }])).toEqual(['main', 'tl_b']);
    expect(() => resolveExportTimelines(TL, props, ['Hook 9'])).toThrow(/No timeline "Hook 9"/);
    expect(() => resolveExportTimelines(TL, props, ['prop_1'])).toThrow(/waiting for review/);
    expect(() => resolveExportTimelines(TL, props, [])).toThrow(/"all" or a list/);
    expect(() => resolveExportTimelines(TL, props, 'Main')).toThrow(/"all" or a list/);
  });
});

function project(): Editor {
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  run(ed, { type: 'addTimeline', timeline: { id: 'tl_a', name: 'Hook 1' }, from: 'main' });
  run(ed, { type: 'addTimeline', timeline: { id: 'tl_b', name: 'Hook 2' }, from: 'main' });
  return ed;
}

const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
/** The app's host (it has templates); its other calls are not used here. */
const APP = { templates: {} } as unknown as MediaHost;

describe('agents: cutroom.export', () => {
  it('opens the Export dialog when the script ends, with the timelines asked for checked (default: the one shown)', async () => {
    const ed = project();
    expect(timelineList(ed.doc).map((t) => t.name)).toEqual(['Main', 'Hook 1', 'Hook 2']);
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, APP);
    const r = (await s.call('export', [{ timelines: ['Hook 2', 'main'] }])) as { timelines: string[]; note: string };
    expect(r.timelines).toEqual(['Main', 'Hook 2']);
    expect(r.note).toMatch(/Export dialog opens with 2 timelines checked/);
    expect(s.finish()?.view?.export).toEqual({ timelines: ['main', 'tl_b'] });

    const all = new ScriptSession(ed.toFile(), VIEW, AGENT, APP);
    await all.call('export', [{ timelines: 'all' }]);
    expect(all.finish()?.view?.export).toEqual({ timelines: ['main', 'tl_a', 'tl_b'] });

    const plain = new ScriptSession(ed.toFile(), VIEW, AGENT, APP);
    expect(((await plain.call('export', [])) as { timelines: string[] }).timelines).toEqual(['Main']);
    // Nothing in the project changes: no undo step, only the dialog.
    const c = plain.finish()!;
    expect(c.body).toMatchObject({ type: 'batch', commands: [] });
    expect(c.view?.export).toEqual({ timelines: ['main'] });
  });

  it('is refused for an unknown timeline, an unknown option, and with no app open', async () => {
    const ed = project();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, APP);
    await expect(s.call('export', [{ timelines: ['Nope'] }])).rejects.toThrow(/No timeline "Nope"/);
    await expect(s.call('export', [{ folder: '/tmp' }])).rejects.toThrow(/unknown field "folder"/);
    const headless = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    await expect(headless.call('export', [])).rejects.toThrow(/needs the Cutroom app/);
  });
});

describe('a failed export says the right reason', () => {
  it('a folder that is gone is not a missing media file', () => {
    expect(exportErrorMessage('[out#0/mp4] Error opening output /Volumes/Gone/a.mp4: No such file or directory\nError opening output files: No such file or directory')).toMatch(/can't write to that folder/);
    expect(exportErrorMessage('[in#0] Error opening input: No such file or directory\nError opening input files: No such file or directory')).toMatch(/media file is missing/);
  });
});

describe('the Preview window fits the file', () => {
  const screen = { width: 1440, height: 900 };
  const file = (kind: 'video' | 'image' | 'audio', width: number, height: number) => ({ kind, probe: { durationSec: 1, hasVideo: true, hasAudio: false, width, height, fps: 30 } });
  it('wide and tall videos, a small picture, a sound', () => {
    expect(previewWidth(file('video', 1920, 1080), screen)).toBe(1128);
    expect(previewWidth(file('video', 1080, 1920), screen)).toBe(384);
    expect(previewWidth(file('image', 400, 200), screen)).toBe(440);
    expect(previewWidth(file('audio', 0, 0), screen)).toBe(420);
  });
});
