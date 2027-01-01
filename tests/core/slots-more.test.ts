/**
 * Template slots with more on them: speed ramps, crossfades, separate audio, freeze frames, markers,
 * photos, and a very long timeline.
 */
import { describe, expect, it } from 'vitest';
import {
  Editor,
  clipEnd,
  clipLength,
  clipSpeed,
  exampleParts,
  linkOffset,
  noteFrame,
  noteRange,
  planFills,
  presetCurve,
  projectFromTemplate,
  projectSlots,
  slotOwner,
  templateFrom,
  validateCommand,
  validateProjectFile,
  withExample,
  type Author,
  type CommandBody,
  type MediaItem,
} from '../../src/core';

const USER: Author = { kind: 'user', name: 'You' };
const F = 30;
const media = (id: string, sec: number, kind: MediaItem['kind'] = 'video', more: Partial<MediaItem> = {}, audio = kind !== 'image'): MediaItem => ({ id, path: `/p/${id}.mp4`, name: `${id}.mp4`, kind, probe: { durationSec: sec, hasVideo: kind !== 'audio', hasAudio: audio, width: 1080, height: 1920, fps: F }, proxy: null, ...more });
let n = 0;
const id = () => `h${(n += 1)}`;
type Run = (b: CommandBody) => void;

function finished(mod?: (run: Run, ed: Editor, V: string) => void) {
  const ed = new Editor();
  const run = (body: CommandBody) => ed.apply(validateCommand(JSON.parse(JSON.stringify(body))), { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { fps: F, width: 1080, height: 1920, name: 'Build reel' } });
  for (const m of [media('me', 60), media('screen', 60), media('song', 120, 'audio'), media('pop', 1, 'audio'), media('logo', 10)]) run({ type: 'addMedia', media: m });
  const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
  const [V, A] = [track('video'), track('audio')];
  run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 1 });
  run({ type: 'addTrack', track: { id: 'fx', name: 'Sounds', kind: 'audio' } });
  run({ type: 'addTrack', track: { id: 'a3', name: 'Voice', kind: 'audio' } });
  run({ type: 'addClip', clip: { id: 'hook', trackId: V, mediaId: 'me', start: 0, in: 30, out: 120 } });
  run({ type: 'addClip', clip: { id: 'demo', trackId: V, mediaId: 'screen', start: 90, in: 600, out: 750 } });
  run({ type: 'addClip', clip: { id: 'end', trackId: V, mediaId: 'me', start: 240, in: 300, out: 360 } });
  run({ type: 'addClip', clip: { id: 'logo', trackId: V, mediaId: 'logo', start: 300, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'song', trackId: A, mediaId: 'song', start: 0, in: 0, out: 330 } });
  run({ type: 'setTranscript', transcript: { mediaId: 'me', language: 'en', model: 'small', covered: [[0, 60]], createdAt: '2026-01-01T00:00:00.000Z', words: [['can', 1.2, 1.4], ['it', 1.5, 1.6], ['cook', 1.7, 2], ['it', 10.2, 10.4], ['works', 10.5, 11]] } });
  run({ type: 'setKeep', clipIds: ['logo'], keep: true });
  mod?.(run, ed, V);
  return { ed, run, V, A };
}
function project(ed: Editor, files: MediaItem[]) {
  const tpl = templateFrom(ed.toFile(), 'T').file;
  const p = new Editor(projectFromTemplate(validateProjectFile(JSON.parse(JSON.stringify(tpl))), 'EP', 'T'));
  const run = (body: CommandBody) => p.apply(validateCommand(JSON.parse(JSON.stringify(body))), { author: USER, baseVersion: p.version });
  for (const m of files) run({ type: 'addMedia', media: m });
  const clip = (x: string) => p.doc.clips.find((c) => c.id === x)!;
  return { p, run, clip, tpl };
}
const valid = (p: Editor) => validateProjectFile(JSON.parse(JSON.stringify(p.toFile())));

describe('slots with more on them', () => {
  it('a small example copy has the footage a crossfade into a fast ramp shows', () => {
    for (const preset of ['hero', 'flashIn', 'montage'] as const) {
      const { ed } = finished((run) => {
        run({ type: 'setSpeedCurve', clipId: 'demo', curve: presetCurve(preset), ripple: true });
        run({ type: 'setClipTransition', clipId: 'demo', edge: 'in', kind: 'crossfade', length: 20 });
      });
      const tpl = templateFrom(ed.toFile(), 'T').file;
      const part = exampleParts(tpl.doc).find((x) => x.mediaId === 'screen')!;
      expect(part.from).toBeGreaterThan(0);
      const small = withExample(tpl.doc, part, { path: '/p/small.mp4', name: 'small.mp4', probe: { ...tpl.doc.media.find((m) => m.id === 'screen')!.probe, durationSec: (part.to - part.from) / F } });
      expect(() => validateProjectFile(JSON.parse(JSON.stringify({ ...tpl, doc: small }))), preset).not.toThrow();
    }
  });

  it('separate audio plays the new file with its mix, in sync, also for another part; a silent file takes it away', () => {
    const { p, run, clip } = project(finished().ed, [media('mine', 20), media('silent', 20, 'video', {}, false)]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['mine'], id) });
    run({ type: 'detachAudio', clipId: 'hook', newClipId: 'voice', trackId: 'a3' });
    run({ type: 'setClipAudio', clipId: 'voice', volume: 1.6 });
    run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['mine'], id, { in: 30, out: 300 }) });
    expect([clip('voice').in, clip('voice').out, clip('voice').start, clip('voice').volume, clip('hook').audioDetached]).toEqual([30, 300, 0, 1.6, true]);
    valid(p);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['silent'], id) });
    expect([clip('voice'), clip('hook').audioDetached]).toEqual([undefined, undefined]);
    valid(p);
  });

  it('separate audio of a later clip that starts under the slot stays in sync with its picture', () => {
    const { ed } = finished((run) => {
      run({ type: 'detachAudio', clipId: 'demo', newClipId: 'demoAudio', trackId: 'a3' });
      run({ type: 'trimClip', clipId: 'demoAudio', edge: 'start', delta: -20 });
    });
    const { p, run, clip } = project(ed, [media('mine', 5), media('short', 1)]);
    const length = clipLength(clip('demoAudio'));
    for (const file of ['mine', 'short']) {
      run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], [file], id) });
      expect(linkOffset(clip('demoAudio'), clip('demo')), file).toBe(0);
      expect(clipLength(clip('demoAudio')), file).toBe(length);
      valid(p);
    }
  });

  it('a freeze frame that stays the same is not taken away; the one a fill made is, and is no slot of a new template', () => {
    const { ed } = finished((run) => {
      run({ type: 'freezeFrame', clipId: 'demo', at: 239, length: 30, holdClipId: 'frz', restClipId: 'rest' });
      run({ type: 'setKeep', clipIds: ['frz'], keep: true });
    });
    const { p, run, clip } = project(ed, [media('mine', 20), media('one', 1)]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], ['mine'], id) });
    expect(clip('frz').hold).toBe(true);
    const b = project(finished().ed, [media('mine', 20), media('one', 1)]);
    b.run({ type: 'fillSlots', fills: planFills(b.p.doc, ['demo'], ['one'], id) });
    const still = b.p.doc.clips.find((c) => c.hold)!;
    expect(clipEnd(still)).toBe(240);
    const again = projectFromTemplate(templateFrom(valid(b.p), 'T2').file, 'EP 5', 'T2');
    expect(projectSlots(again.doc)).toHaveLength(3);
    const c = new Editor(again);
    c.apply({ type: 'addMedia', media: media('next', 20) }, { author: USER, baseVersion: c.version });
    c.apply({ type: 'fillSlots', fills: planFills(c.doc, ['demo'], ['next'], id) }, { author: USER, baseVersion: c.version });
    expect(c.doc.clips.some((x) => x.hold)).toBe(false);
    expect(clipEnd(c.doc.clips.find((x) => x.id === 'demo')!)).toBe(240);
  });

  it('a photo goes in any slot: one with a ramp, a freeze frame, with a part given', () => {
    const { ed } = finished((run, e) => {
      run({ type: 'setSpeedCurve', clipId: 'demo', curve: presetCurve('hero'), ripple: true });
      run({ type: 'freezeFrame', clipId: 'end', at: clipEnd(e.doc.clips.find((c) => c.id === 'end')!) - 1, length: 30, holdClipId: 'frz', restClipId: 'rest' });
      // (Alone, without the clip it stops: a slot of its own.)
      run({ type: 'deleteClip', clipId: 'end' });
    });
    const { p, run, clip } = project(ed, [media('photo', 86400, 'image')]);
    for (const [slot, part] of [['demo', {}], ['frz', {}], ['hook', { out: 8 }]] as const) {
      const [start, length] = [clip(slot).start, clipLength(clip(slot))];
      run({ type: 'fillSlots', fills: planFills(p.doc, [slot], ['photo'], id, part) });
      expect([clip(slot).mediaId, clip(slot).start, clipLength(clip(slot)), clip(slot).hold, clip(slot).curve], slot).toEqual(['photo', start, length, undefined, undefined]);
      valid(p);
    }
  });

  it('a marker stays at its place in the video; a comment on the example goes to history', () => {
    const { ed } = finished((run, e) => {
      run({ type: 'addComment', comment: { id: 'mk', ...noteRange(e.doc, 60, 61), text: 'hook ends', kind: 'marker' } });
      run({ type: 'addComment', comment: { id: 'mr', ...noteRange(e.doc, 100, 130), text: 'the demo', kind: 'marker' } });
    });
    const { p, run } = project(ed, [media('mine', 6), media('game', 20)]);
    run({ type: 'addComment', comment: { id: 'cm', ...noteRange(p.doc, 10, 11), text: 'cut this' } });
    run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['mine'], id) });
    expect(p.doc.comments.map((c) => c.id)).toEqual(['mk', 'mr']);
    expect(p.doc.archivedComments.map((c) => c.comment.id)).toEqual(['cm']);
    // The speech is twice as long: the marker is still two thirds in.
    expect(noteFrame(p.doc.clips, p.doc.comments[0])).toBe(120);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], ['game'], id) });
    const range = p.doc.comments[1];
    expect([noteFrame(p.doc.clips, range), range.end! - range.at]).toEqual([190, 30]);
    valid(p);
  });

  it('only an end given on a slot with a crossfade: the part starts at the file start', () => {
    const { ed } = finished((run) => run({ type: 'setClipTransition', clipId: 'demo', edge: 'in', kind: 'crossfade', length: 20 }));
    const { p, run, clip } = project(ed, [media('mine', 20)]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], ['mine'], id, { out: 100 }) });
    expect([clip('demo').in, clip('demo').out]).toEqual([0, 100]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], ['mine'], id, { out: 8 }) });
    expect([clip('demo').in, clip('demo').out]).toEqual([0, 8]);
    valid(p);
  });

  it('a talk fill on a very long timeline does not hang', () => {
    const { p } = project(finished().ed, [media('mine', 5)]);
    const file = valid(p);
    const many = Array.from({ length: 20_000 }, (_, i) => ({ id: `t${i}`, trackId: 'tx', mediaId: null, text: 'x', start: 400 + i * 2, in: 0, out: 1, editedBy: USER }));
    const big = new Editor({ ...file, doc: { ...file.doc, clips: [...file.doc.clips, ...many] } });
    const t0 = performance.now();
    big.apply({ type: 'fillSlots', fills: planFills(big.doc, ['hook'], ['mine'], id) }, { author: USER, baseVersion: big.version });
    expect(performance.now() - t0).toBeLessThan(2500);
    expect(big.doc.clips.find((c) => c.id === 't0')!.start).toBe(460);
  });

  it('what covers a talk slot still covers it: the picture under it, music that ends with it', () => {
    const { ed } = finished((run, e, V) => {
      run({ type: 'addTrack', track: { id: 'v2', name: 'Face', kind: 'video' } });
      void e;
      void V;
      run({ type: 'addClip', clip: { id: 'face', trackId: 'v2', mediaId: 'me', start: 90, in: 30, out: 180 } });
      run({ type: 'deleteClip', clipId: 'end' });
      run({ type: 'deleteClip', clipId: 'logo' });
      run({ type: 'trimClip', clipId: 'song', edge: 'end', delta: -90 });
    });
    const { p, run, clip } = project(ed, [media('long', 8), media('short', 3), media('just', 5), media('huge', 30)]);
    // The picture under the face has its own file, with nothing left after its end: it plays slower.
    run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], ['just'], id) });
    run({ type: 'fillSlots', fills: planFills(p.doc, ['face'], ['long'], id) });
    for (const x of ['face', 'demo', 'song']) expect(clipEnd(clip(x)), x).toBe(330);
    expect([clip('demo').in, clip('demo').out]).toEqual([0, 150]);
    valid(p);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['face'], ['short'], id) });
    for (const x of ['face', 'demo', 'song']) expect(clipEnd(clip(x)), x).toBe(180);
    // At its own speed again, also when a length in between was longer still.
    expect(clipSpeed(clip('demo'))).toBe(1);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['face'], ['long'], id, { out: 150 }) });
    expect([clipEnd(clip('demo')), clipSpeed(clip('demo'))]).toEqual([240, 1]);
    // Also after a fill so long that it ran out at its slowest (a whole recording first, then the good part of it).
    run({ type: 'fillSlots', fills: planFills(p.doc, ['face'], ['huge'], id) });
    expect(clipEnd(clip('demo'))).toBeLessThan(clipEnd(clip('face')));
    run({ type: 'fillSlots', fills: planFills(p.doc, ['face'], ['huge'], id, { out: 156 }) });
    expect([clipEnd(clip('demo')), clipEnd(clip('face'))]).toEqual([246, 246]);
    expect(clipSpeed(clip('demo'))).toBeGreaterThan(0.95);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['face'], ['huge'], id, { out: 120 }) });
    expect([clipEnd(clip('demo')), clipSpeed(clip('demo'))]).toEqual([210, 1]);
    valid(p);
    valid(p);
  });

  it('inside a talk slot: a title keeps its length, a sound on the cut stays on the cut', () => {
    const { ed } = finished((run) => {
      run({ type: 'addClip', clip: { id: 'name', trackId: 'tx', mediaId: null, text: 'Name', start: 10, in: 0, out: 45 } });
      run({ type: 'addClip', clip: { id: 'whoosh', trackId: 'fx', mediaId: 'pop', start: 84, in: 0, out: 20 } });
    });
    const { p, run, clip } = project(ed, [media('long', 20), media('short', 1)]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['long'], id) });
    expect([clipLength(clip('name')), clip('whoosh').start]).toEqual([45, 594]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['short'], id) });
    expect(clipEnd(clip('name'))).toBeLessThanOrEqual(30);
    expect(clip('whoosh').start).toBe(24);
    valid(p);
  });

  it('a freeze frame after a shot follows the shot: no slot of its own, always the last frame, also after a photo', () => {
    const { ed } = finished((run) => {
      run({ type: 'freezeFrame', clipId: 'demo', at: 200, length: 30, holdClipId: 'frz', restClipId: 'rest' });
    });
    const { p, run, clip } = project(ed, [media('mine', 20), media('photo', 86400, 'image'), media('one', 1)]);
    expect(projectSlots(p.doc).flatMap((s) => s.clipIds)).not.toContain('frz');
    const at = [clip('frz').start, clipLength(clip('frz'))];
    for (const file of ['mine', 'photo', 'one', 'mine']) {
      run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], [file], id) });
      expect([clip('frz').start, clipLength(clip('frz')), clip('frz').mediaId], file).toEqual([...at, file]);
      expect(clip('frz').hold, file).toBe(file === 'photo' ? undefined : true);
      if (file === 'mine') expect(clip('frz').in).toBe(clip('demo').out - 1);
      if (file === 'one') expect(clip('frz').in).toBe(29);
      expect(slotOwner(p.doc, 'frz'), file).toBe('demo');
      valid(p);
    }
    expect(p.doc.clips.filter((c) => c.hold)).toHaveLength(1);
  });

  it('a photo or a silent file does not wipe the settings of the slot; the crossfade into a photo stays', () => {
    const { ed } = finished((run) => {
      run({ type: 'setClipAudio', clipId: 'demo', muted: true });
      run({ type: 'setSpeedCurve', clipId: 'demo', curve: presetCurve('hero'), ripple: true });
      run({ type: 'setClipTransition', clipId: 'demo', edge: 'in', kind: 'crossfade', length: 10 });
    });
    const { p, run, clip } = project(ed, [media('photo', 86400, 'image'), media('silent', 20, 'video', {}, false), media('mine', 20)]);
    const length = clipLength(clip('demo'));
    for (const file of ['photo', 'silent', 'mine']) {
      run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], [file], id) });
      expect([clip('demo').transitionIn?.length, clipLength(clip('demo'))], file).toEqual([10, length]);
      valid(p);
    }
    expect([clip('demo').muted, Boolean(clip('demo').curve), clip('demo').slot!.was]).toEqual([true, true, undefined]);
  });

  it('a landscape file fills a portrait picture, when the example did', () => {
    const wide = media('wide', 20);
    wide.probe = { ...wide.probe, width: 1920, height: 1080 };
    const { p, run, clip } = project(finished().ed, [wide, media('mine', 20)]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['demo'], ['wide'], id) });
    expect(clip('demo').fit).toBe('fill');
    run({ type: 'fillSlots', fills: planFills(p.doc, ['end'], ['mine'], id) });
    expect(clip('end').fit).toBeUndefined();
  });
});
