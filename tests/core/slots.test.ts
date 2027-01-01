/**
 * Template slots (core/slots.ts): which clips become slots, how a file fills one (talk: the video
 * moves with the new speech; picture: the slot keeps its length, slower or held when the file is
 * short), one file for a run of fast cuts, and that it is one undo step.
 */
import { describe, expect, it } from 'vitest';
import {
  Editor,
  clipEnd,
  clipLength,
  clipSpeed,
  planFills,
  projectFromTemplate,
  projectSlots,
  slotsFor,
  templateFrom,
  validateCommand,
  validateProjectFile,
  type Author,
  type CommandBody,
  type MediaItem,
} from '../../src/core';
import { ScriptSession, projectInfo } from '../../src/api/session';
import { SLOTS_PROMPT, chatSystemPrompt } from '../../src/agent/chat';

const USER: Author = { kind: 'user', name: 'You' };
const F = 30;
const media = (id: string, sec: number, kind: MediaItem['kind'] = 'video', more: Partial<MediaItem> = {}): MediaItem => ({ id, path: `/p/${id}.mp4`, name: `${id}.mp4`, kind, probe: { durationSec: sec, hasVideo: kind !== 'audio', hasAudio: kind !== 'image', width: 1080, height: 1920, fps: F }, proxy: null, ...more });
let n = 0;
const id = () => `h${(n += 1)}`;

/** talk (0-3 s), ten fast cuts of 0.4 s, a demo (5 s), a last talk (2 s); a card over the cuts, a sound in the demo, music under all of it. */
function finished() {
  const ed = new Editor();
  const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { fps: F, width: 1080, height: 1920, name: 'Build reel' } });
  for (const m of [media('me', 60), media('screen', 60), media('song', 120, 'audio'), media('pop', 1, 'audio'), media('logo', 10)]) run({ type: 'addMedia', media: m });
  const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
  const [V, A] = [track('video'), track('audio')];
  run({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 1 });
  run({ type: 'addTrack', track: { id: 'fx', name: 'Sounds', kind: 'audio' } });
  run({ type: 'addClip', clip: { id: 'hook', trackId: V, mediaId: 'me', start: 0, in: 30, out: 120 } });
  for (let i = 0; i < 10; i += 1) run({ type: 'addClip', clip: { id: `b${i}`, trackId: V, mediaId: 'screen', start: 90 + i * 12, in: i * 100, out: i * 100 + 12 } });
  run({ type: 'addClip', clip: { id: 'demo', trackId: V, mediaId: 'screen', start: 210, in: 0, out: 150 } });
  run({ type: 'addClip', clip: { id: 'end', trackId: V, mediaId: 'me', start: 360, in: 300, out: 360 } });
  run({ type: 'addClip', clip: { id: 'logo', trackId: V, mediaId: 'logo', start: 420, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'over', trackId: 'tx', mediaId: null, text: 'over the hook', start: 0, in: 0, out: 90 } });
  run({ type: 'addClip', clip: { id: 'card', trackId: 'tx', mediaId: null, text: 'It took a day', start: 90, in: 0, out: 120 } });
  run({ type: 'addClip', clip: { id: 'song', trackId: A, mediaId: 'song', start: 0, in: 0, out: 450 } });
  run({ type: 'addClip', clip: { id: 'pop', trackId: 'fx', mediaId: 'pop', start: 45, in: 0, out: 15 } });
  run({ type: 'setTranscript', transcript: { mediaId: 'me', language: 'en', model: 'small', covered: [[0, 60]], createdAt: '2026-01-01T00:00:00.000Z', words: [['can', 1.2, 1.4], ['it', 1.5, 1.6], ['cook', 1.7, 2], ['it', 10.2, 10.4], ['works', 10.5, 11]] } });
  run({ type: 'setKeep', clipIds: ['logo'], keep: true });
  return { ed, run, V, A };
}

/** A project from that video's template, with the person's files in Media. */
function started(files: MediaItem[]) {
  const { ed } = finished();
  const tpl = templateFrom(ed.toFile(), 'Build reel').file;
  const p = new Editor(projectFromTemplate(validateProjectFile(JSON.parse(JSON.stringify(tpl))), 'EP 4', 'Build reel'));
  const run = (body: CommandBody) => p.apply(validateCommand(JSON.parse(JSON.stringify(body))), { author: USER, baseVersion: p.version });
  for (const m of files) run({ type: 'addMedia', media: m });
  const clip = (x: string) => p.doc.clips.find((c) => c.id === x)!;
  const fill = (ids: string[], m: string[]) => run({ type: 'fillSlots', fills: planFills(p.doc, ids, m, id) });
  return { p, run, clip, fill };
}
const CUTS = Array.from({ length: 10 }, (_, i) => `b${i}`);

describe('what becomes a slot', () => {
  it('camera clips: talk from the transcript, fast cuts as one group; clips that stay, text and sound are none', () => {
    const { ed } = finished();
    const s = slotsFor(ed.doc);
    expect(s.get('hook')).toEqual({ fit: 'talk', says: 'can it cook' });
    expect(s.get('end')).toEqual({ fit: 'talk', says: 'it works' });
    expect(s.get('demo')).toEqual({ fit: 'picture' });
    expect(new Set(CUTS.map((b) => s.get(b)!.group)).size).toBe(1);
    for (const x of ['logo', 'over', 'card', 'song', 'pop']) expect(s.has(x), x).toBe(false);
    const made = templateFrom(ed.toFile(), 'T');
    expect(made.slots).toBe(4);
    expect(made.file.doc.clips).toHaveLength(ed.doc.clips.length);
  });
  it('a new project lists them as empty; the template itself and other projects have none', () => {
    const { p } = started([]);
    expect(projectSlots(p.doc).map((s) => [s.n, s.clipIds.length, s.fit, s.empty])).toEqual([[1, 1, 'talk', true], [2, 10, 'picture', true], [3, 1, 'picture', true], [4, 1, 'talk', true]]);
    expect(projectSlots(finished().ed.doc)).toEqual([]);
  });
});

describe('filling a slot', () => {
  it('talk: takes the length of the new speech; everything after moves on every track; undo is one step', () => {
    const { p, clip, fill } = started([media('mine', 5)]);
    const before = JSON.stringify(p.doc.clips);
    fill(['hook'], ['mine']);
    expect([clip('hook').mediaId, clip('hook').start, clipEnd(clip('hook'))]).toEqual(['mine', 0, 150]);
    expect(clip('b0').start).toBe(150);
    expect(clip('logo').start).toBe(480);
    // The text over the whole slot still covers it; the card after it moved; the sound in it keeps its length and place in it.
    expect([clip('over').start, clipEnd(clip('over'))]).toEqual([0, 150]);
    expect([clip('card').start, clipLength(clip('card'))]).toEqual([150, 120]);
    expect([clip('pop').start, clipLength(clip('pop'))]).toEqual([75, 15]);
    // The music still starts at 0 and ends with the video.
    expect([clip('song').start, clipEnd(clip('song'))]).toEqual([0, 510]);
    expect(projectSlots(p.doc)[0].empty).toBe(false);
    p.undo({ author: USER, baseVersion: p.version });
    expect(JSON.stringify(p.doc.clips)).toBe(before);
  });
  it('talk that is shorter pulls the rest in', () => {
    const { clip, fill } = started([media('mine', 2)]);
    fill(['hook'], ['mine']);
    expect(clipEnd(clip('hook'))).toBe(60);
    expect(clip('b0').start).toBe(60);
    expect(clipEnd(clip('over'))).toBe(60);
    expect(clipEnd(clip('song'))).toBe(420);
  });
  it('picture: keeps its length and moves nothing', () => {
    const { p, clip, fill } = started([media('game', 31)]);
    const others = () => JSON.stringify(p.doc.clips.filter((c) => c.id !== 'demo'));
    const before = others();
    fill(['demo'], ['game']);
    expect([clip('demo').in, clip('demo').out, clipLength(clip('demo'))]).toEqual([0, 150, 150]);
    expect(others()).toBe(before);
  });
  it('picture, file too short: slower down to half speed, then the last frame holds; a longer file later takes the still away', () => {
    const { p, clip, fill } = started([media('three', 3), media('one', 1), media('game', 31)]);
    fill(['demo'], ['three']);
    expect(clipSpeed(clip('demo'))).toBeCloseTo(0.6, 2);
    expect(clipLength(clip('demo'))).toBe(150);
    fill(['demo'], ['one']);
    expect(clipLength(clip('demo'))).toBe(60);
    const still = p.doc.clips.find((c) => c.hold)!;
    expect([still.start, clipEnd(still), still.in]).toEqual([270, 360, 29]);
    fill(['demo'], ['game']);
    expect(p.doc.clips.some((c) => c.hold)).toBe(false);
    expect([clipLength(clip('demo')), clipSpeed(clip('demo'))]).toEqual([150, 1]);
    expect(clip('end').start).toBe(360);
  });
  it('one 7 s video on ten fast cuts: ten parts in order, one from every 0.7 s; ten files: one each', () => {
    const { p, clip, fill } = started([media('build', 7), ...CUTS.map((b) => media(`f-${b}`, 2))]);
    fill(CUTS, ['build']);
    const ins = CUTS.map((b) => clip(b).in);
    expect(ins).toEqual(CUTS.map((_, i) => Math.round((i + 0.5) * 21 - 6)));
    expect(CUTS.every((b) => clipLength(clip(b)) === 12 && clip(b).mediaId === 'build')).toBe(true);
    expect(projectSlots(p.doc)[1].empty).toBe(false);
    fill(CUTS, CUTS.map((b) => `f-${b}`));
    expect(CUTS.map((b) => clip(b).mediaId)).toEqual(CUTS.map((b) => `f-${b}`));
    fill(CUTS, ['f-b0', 'f-b1']);
    expect(CUTS.filter((b) => clip(b).mediaId === 'f-b0')).toEqual(CUTS.slice(0, 5));
  });
  it('several slots at once: each lands where the ones before it left it', () => {
    const { run, clip } = started([media('mine', 5), media('last', 4)]);
    run({ type: 'fillSlots', fills: [{ clipId: 'end', mediaId: 'last', in: 15, out: 105, holdId: 'x1' }, { clipId: 'hook', mediaId: 'mine', holdId: 'x2' }] });
    expect([clip('end').start, clipEnd(clip('end'))]).toEqual([420, 510]);
    expect(clip('logo').start).toBe(510);
  });
  it("separate audio stays separate and plays the new file; its look and place stay", () => {
    const { ed, run } = finished();
    run({ type: 'addTrack', track: { id: 'a3', name: 'Voice', kind: 'audio' } });
    run({ type: 'detachAudio', clipId: 'hook', newClipId: 'hookAudio', trackId: 'a3' });
    run({ type: 'setClipFrame', clipId: 'hook', transform: { x: 0.1, y: 0, scale: 0.5, rotation: 0 } });
    run({ type: 'setClipAdjust', clipId: 'hook', filter: 'warm' });
    const p = new Editor(projectFromTemplate(templateFrom(ed.toFile(), 'T').file, 'P', 'T'));
    p.apply({ type: 'addMedia', media: media('mine', 5) }, { author: USER, baseVersion: p.version });
    expect(projectSlots(p.doc)[0].fit).toBe('talk');
    p.apply({ type: 'fillSlots', fills: planFills(p.doc, ['hook'], ['mine'], id) }, { author: USER, baseVersion: p.version });
    const hook = p.doc.clips.find((c) => c.id === 'hook')!;
    const sound = p.doc.clips.find((c) => c.id === 'hookAudio')!;
    expect([sound.mediaId, sound.trackId, sound.start, clipEnd(sound), sound.in, sound.linkedTo]).toEqual(['mine', 'a3', 0, 150, 0, 'hook']);
    expect(hook.audioDetached).toBe(true);
    expect([hook.transform!.scale, hook.filter]).toEqual([0.5, 'warm']);
  });
  it('refuses the template’s own file, a clip that is no slot, and a part the file does not have', () => {
    const { p, run } = started([media('mine', 5)]);
    const f = (x: object) => () => run({ type: 'fillSlots', fills: [{ clipId: 'hook', mediaId: 'mine', holdId: 'x9', ...x }] } as CommandBody);
    expect(f({ mediaId: 'screen' })).toThrow(/template's example/);
    expect(f({ clipId: 'logo' })).toThrow(/not a slot/);
    expect(f({ clipId: 'card' })).toThrow(/not a slot/);
    expect(f({ in: 0, out: 400 })).toThrow(/5.0 s long/);
    expect(p.doc.clips.find((c) => c.id === 'hook')!.mediaId).toBe('me');
  });
});

describe('what stays the same, and templates made again', () => {
  it('a picture over the whole video (a watermark) stays the same; a photo in the cut is a slot', () => {
    const { ed, run } = finished();
    run({ type: 'addTrack', track: { id: 'wm', name: 'Watermark', kind: 'video' }, index: 0 });
    for (const m of [media('mark', 60, 'image'), media('photo', 5, 'image')]) run({ type: 'addMedia', media: m });
    run({ type: 'addClip', clip: { id: 'mark', trackId: 'wm', mediaId: 'mark', start: 0, in: 0, out: 440 } });
    run({ type: 'addClip', clip: { id: 'photo', trackId: ed.doc.tracks.find((t) => t.kind === 'video' && t.id !== 'wm')!.id, mediaId: 'photo', start: 450, in: 0, out: 60 } });
    const d = templateFrom(ed.toFile(), 'T').file.doc;
    expect(d.clips.find((c) => c.id === 'mark')).toMatchObject({ keep: true });
    expect(d.clips.find((c) => c.id === 'mark')!.slot).toBeUndefined();
    expect(d.clips.find((c) => c.id === 'photo')!.slot).toEqual({ fit: 'picture' });
  });

  it('a project from an old template (pins, no slots): your own files are slots, the rest stays', () => {
    const { ed, run } = finished();
    run({ type: 'setKeep', clipIds: ['hook', 'demo', 'logo'], keep: true });
    const old = templateFrom(ed.toFile(), 'T').file;
    const p = new Editor(projectFromTemplate({ ...old, doc: { ...old.doc, clips: old.doc.clips.filter((c) => c.keep) } }, 'P', 'T'));
    expect(projectSlots(p.doc)).toEqual([]);
    p.apply({ type: 'addMedia', media: media('new', 40) }, { author: USER, baseVersion: p.version });
    p.apply({ type: 'replaceClipMedia', clipId: 'hook', mediaId: 'new' }, { author: USER, baseVersion: p.version });
    const again = templateFrom(p.toFile(), 'T2').file.doc;
    expect(again.clips.filter((c) => c.slot).map((c) => c.id)).toEqual(['hook']);
    expect(again.clips.find((c) => c.id === 'hook')!.keep).toBeUndefined();
    expect(again.clips.filter((c) => c.keep && c.mediaId).map((c) => c.id).sort()).toEqual(['demo', 'logo']);
  });

  it('changes in the template itself count: a clip added there is a slot, one that stays the same is not', () => {
    const { ed, V } = finished();
    const t = new Editor(templateFrom(ed.toFile(), 'T').file);
    const run = (body: CommandBody) => t.apply(body, { author: USER, baseVersion: t.version });
    run({ type: 'addClip', clip: { id: 'extra', trackId: V, mediaId: 'screen', start: 500, in: 0, out: 60 } });
    run({ type: 'setKeep', clipIds: ['demo'], keep: true });
    run({ type: 'setKeep', clipIds: ['logo'], keep: false });
    const p = projectFromTemplate(t.toFile(), 'P', 'T').doc;
    expect(projectSlots(p).map((s) => s.clipIds[0])).toEqual(['hook', 'b0', 'end', 'logo', 'extra']);
    // What the talk slots say is known from when the template was made (it has no transcript).
    expect(projectSlots(p)[0]).toMatchObject({ fit: 'talk', says: 'can it cook' });
  });

  it('keeps how a slot takes its length when a template is made from the project again, without the old words', () => {
    const { p, run, fill } = started([media('new', 4)]);
    run({ type: 'setSlotFit', clipIds: ['demo'], fit: 'talk' });
    fill(['hook'], ['new']);
    const again = templateFrom(p.toFile(), 'T2').file.doc;
    const slot = (x: string) => again.clips.find((c) => c.id === x)!.slot;
    expect(slot('hook')).toEqual({ fit: 'talk' });
    expect(slot('demo')).toEqual({ fit: 'talk' });
    expect(slot('end')).toEqual({ fit: 'talk', says: 'it works' });
  });

  it('a time-lapse slot plays the whole file in its length, faster or slower', () => {
    const { ed, run: edit } = finished();
    edit({ type: 'setClipSpeed', clipId: 'end', speed: 10 });
    const t = templateFrom(ed.toFile(), 'T').file;
    const p = new Editor(projectFromTemplate(t, 'P', 'T'));
    const run = (body: CommandBody) => p.apply(body, { author: USER, baseVersion: p.version });
    run({ type: 'setSlotFit', clipIds: ['end'], fit: 'picture' });
    for (const m of [media('long', 60), media('longer', 3600)]) run({ type: 'addMedia', media: m });
    const clip = () => p.doc.clips.find((c) => c.id === 'end')!;
    const length = clipLength(clip());
    expect(length).toBe(6);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['end'], ['longer'], id) });
    // An hour does not fit in 6 frames at the fastest speed: the first part of it.
    expect([clip().in, clip().out, clipLength(clip()), clipSpeed(clip())]).toEqual([0, 600, length, 100]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['end'], ['long'], id, { in: 300, out: 600 }) });
    expect([clip().in, clip().out, clipLength(clip()), clipSpeed(clip())]).toEqual([300, 600, length, 50]);
    // A photo is no time-lapse, and the next video plays at the template's speed again.
    run({ type: 'addMedia', media: media('photo', 86400, 'image') });
    run({ type: 'fillSlots', fills: planFills(p.doc, ['end'], ['photo'], id) });
    expect([clipLength(clip()), clipSpeed(clip()), clip().slot!.speed]).toEqual([length, 1, 10]);
    run({ type: 'fillSlots', fills: planFills(p.doc, ['end'], ['long'], id, { in: 0, out: 60 }) });
    expect([clipSpeed(clip()), clip().slot!.speed]).toEqual([10, undefined]);
    // Fast footage is silent again, as every clip above 4x.
    expect(clip().muted).toBe(true);
    // A photo in place of a muted clip, with Replace too.
    run({ type: 'replaceClipMedia', clipId: 'end', mediaId: 'photo' });
    expect(clip().muted).toBeUndefined();
  });
});

describe('agents: the slot list and fillSlots', () => {
  const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
  const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

  it('lists the slots with their example words, and fills them by number, clip or list', async () => {
    const { p } = started([media('new', 40), media('photo', 5, 'image')]);
    const info = projectInfo(p.doc, 'p:0', VIEW);
    expect(info.slots!.map((s) => [s.n, s.fit, s.clips.length, s.empty, s.says])).toEqual([[1, 'talk', 1, true, 'can it cook'], [2, 'picture', 10, true, undefined], [3, 'picture', 1, true, undefined], [4, 'talk', 1, true, 'it works']]);
    const s = new ScriptSession(p.toFile(), VIEW, AGENT, null);
    // A part of the file for the talk; the last talk moves with it.
    await s.call('fillSlots', [1, 'new', { in: '2s', out: '4s' }]);
    // One file for ten cuts, spread over 10 to 30 s of it.
    const cuts = (await s.call('fillSlots', [2, 'new', { in: '10s', out: '30s' }])) as { in: number; out: number; media: string }[];
    expect(cuts).toHaveLength(10);
    expect(cuts.every((c) => c.media === 'new' && c.in >= 300 && c.out <= 900 && c.out - c.in === 12)).toBe(true);
    expect(cuts.every((c, i) => i === 0 || c.in > cuts[i - 1].in)).toBe(true);
    await s.call('fillSlots', ['demo', 'photo']);
    const done = s.finish('slots')!;
    p.apply(done.body, { author: AGENT, baseVersion: done.baseVersion });
    expect(projectSlots(p.doc).map((x) => x.empty)).toEqual([false, false, false, true]);
    expect(p.doc.clips.find((c) => c.id === 'end')!.start).toBe(330);
    p.undo({ author: AGENT, baseVersion: p.version });
    expect(projectSlots(p.doc).every((x) => x.empty)).toBe(true);
  });

  it('refuses in plain words', async () => {
    const { p } = started([media('new', 40), media('b', 5)]);
    const s = new ScriptSession(p.toFile(), VIEW, AGENT, null);
    await expect(s.call('fillSlots', [9, 'new'])).rejects.toThrow(/no slot 9.*1 to 4/);
    await expect(s.call('fillSlots', [1, ['new', 'b']])).rejects.toThrow(/at most one file for each/);
    await expect(s.call('fillSlots', [1, 'me'])).rejects.toThrow(/template's example/);
    await expect(s.call('fillSlots', ['card', 'new'])).rejects.toThrow(/not a slot/);
    await expect(s.call('fillSlots', [1, 'new', { from: 1 }])).rejects.toThrow(/unknown option "from"/);
    const plain = new ScriptSession(finished().ed.toFile(), VIEW, AGENT, null);
    await expect(plain.call('fillSlots', [1, 'me'])).rejects.toThrow(/no template slots/);
  });

  it('tells the chat how to make the video only while slots are empty', () => {
    const { p, fill } = started([media('new', 40)]);
    expect(chatSystemPrompt('normal', p.doc)).toContain(SLOTS_PROMPT);
    fill(['hook'], ['new']);
    fill(CUTS, ['new']);
    fill(['demo'], ['new']);
    expect(chatSystemPrompt('normal', p.doc)).toContain(SLOTS_PROMPT);
    fill(['end'], ['new']);
    expect(chatSystemPrompt('normal', p.doc)).not.toContain(SLOTS_PROMPT);
    expect(chatSystemPrompt('normal', finished().ed.doc)).not.toContain(SLOTS_PROMPT);
  });
});
