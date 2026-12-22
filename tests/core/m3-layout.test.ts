import { describe, expect, it } from 'vitest';
import { layoutFor } from '../../src/renderer/src/layout';
import { groupsForClip, groupsForSelection, stripStep, toolChanged } from '../../src/renderer/src/clipTools';
import { Editor, type Author, type MediaItem } from '../../src/core';

describe('window layout', () => {
  it('1440 x 900: the chat only leaves 784 px of preview; with Comments open, 496 px', () => {
    expect(layoutFor(1440, { chat: true, panel: false })).toMatchObject({ media: 248, chat: 360, preview: 784, panelMode: 'closed', chatMode: 'dock' });
    expect(layoutFor(1440, { chat: true, panel: true })).toMatchObject({ media: 248, panel: 284, chat: 360, preview: 496, panelMode: 'dock' });
  });

  it('narrower: the preview shrinks to 400 first, then the panel, the chat and Media, in that order', () => {
    const l = layoutFor(1280, { chat: true, panel: true });
    expect(l).toMatchObject({ panel: 240, media: 248, preview: 400 });
    expect(l.chat).toBeLessThan(360);
    expect(l.chat).toBeGreaterThanOrEqual(300);
    const s = layoutFor(1200, { chat: true, panel: true });
    expect(s).toMatchObject({ panel: 240, chat: 300, panelMode: 'dock' });
    expect(s.media).toBeLessThan(248);
    expect(s.preview).toBe(400);
  });

  it('below about 1190 px a panel slides over the preview; below 950 the chat stops docking', () => {
    expect(layoutFor(1180, { chat: true, panel: true }).panelMode).toBe('overlay');
    const at1000 = layoutFor(1000, { chat: true, panel: true });
    expect(at1000).toMatchObject({ panelMode: 'overlay', chatMode: 'dock' });
    expect(at1000.preview).toBeGreaterThanOrEqual(400);
    expect(layoutFor(940, { chat: true, panel: false }).chatMode).toBe('overlay');
  });

  it('with the chat closed a panel sits next to the rail', () => {
    expect(layoutFor(1440, { chat: false, panel: true })).toMatchObject({ chat: 0, chatMode: 'closed', panel: 284, preview: 1440 - 36 - 16 - 248 - 284 });
  });
});

const USER: Author = { kind: 'user', name: 'You' };
function media(id: string, kind: MediaItem['kind'], hasAudio = true): MediaItem {
  return { id, path: `/m/${id}`, name: id, kind, probe: { durationSec: 10, hasVideo: kind !== 'audio', hasAudio, fps: 30 }, proxy: null };
}
function project() {
  const ed = new Editor();
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  const track = (k: string) => ed.doc.tracks.find((t) => t.kind === k)!.id;
  run({ type: 'addTrack', track: { id: 'tt', name: 'Text', kind: 'text' } });
  for (const m of [media('v', 'video'), media('mute', 'video', false), media('img', 'image', false), media('a', 'audio')]) run({ type: 'addMedia', media: m });
  run({ type: 'addClip', clip: { id: 'cv', trackId: track('video'), mediaId: 'v', start: 0, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'cm', trackId: track('video'), mediaId: 'mute', start: 60, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'ci', trackId: track('video'), mediaId: 'img', start: 120, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'ca', trackId: track('audio'), mediaId: 'a', start: 0, in: 0, out: 60 } });
  run({ type: 'addClip', clip: { id: 'cc', trackId: track('captions'), mediaId: null, text: 'hi', start: 0, in: 0, out: 30 } });
  run({ type: 'addClip', clip: { id: 'ct', trackId: 'tt', mediaId: null, text: 'Title', start: 0, in: 0, out: 30 } });
  return { ed, run };
}
const shape = (ed: Editor, id: string) => Object.fromEntries(groupsForClip(ed.doc, ed.doc.clips.find((c) => c.id === id)!).map((g) => [g.id, g.tools.map((t) => t.id)]));

describe('clip bar tools per clip kind', () => {
  it('video, image, audio, title and caption get the groups from the design (plus Replace for media)', () => {
    const { ed } = project();
    expect(shape(ed, 'cv')).toEqual({
      edit: ['split', 'speed', 'reverse', 'freeze', 'duplicate', 'replace'],
      // (Mask and Border in Layout, Chroma key in Color. Remove background in Color.)
      layout: ['position', 'crop', 'mask', 'border', 'background'],
      look: ['filters', 'adjust', 'chromaKey', 'removeBg'],
      transitions: ['start', 'end'],
      // (the sound fades are in Volume. The audio kit adds Enhance voice and Bleep.)
      sound: ['volume', 'detach', 'enhance', 'bleep'],
    });
    expect(shape(ed, 'cm').sound).toBeUndefined(); // no sound in the file: no Sound group
    expect(shape(ed, 'ci')).toEqual({ edit: ['split', 'duplicate', 'replace'], layout: ['position', 'crop', 'mask', 'border', 'background'], look: ['filters', 'adjust', 'chromaKey', 'removeBg'], transitions: ['start', 'end'] });
    expect(shape(ed, 'ca')).toEqual({ edit: ['split', 'speed', 'duplicate', 'replace'], sound: ['volume', 'enhance', 'bleep', 'ducking', 'beats'] });
    // (Animation on titles and captions.)
    expect(shape(ed, 'ct')).toEqual({ edit: ['split', 'duplicate'], layout: ['position'], text: ['editText', 'style', 'animate'] });
    expect(shape(ed, 'cc')).toEqual({ edit: ['split', 'duplicate'], text: ['editText', 'style', 'animate'] });
  });

  it('a reversed clip shows Sound with a note that it is silent; detached sound hides it', () => {
    const { ed, run } = project();
    run({ type: 'reverseClip', clipId: 'cv', reverse: true });
    const sound = groupsForClip(ed.doc, ed.doc.clips.find((c) => c.id === 'cv')!).find((g) => g.id === 'sound')!;
    expect(sound.note).toBe('Silent (reversed)');
    expect(sound.tools.every((t) => t.disabled)).toBe(true);
    run({ type: 'reverseClip', clipId: 'cv', reverse: false });
    run({ type: 'addTrack', track: { id: 'a2', name: 'Audio 2', kind: 'audio' } });
    run({ type: 'detachAudio', clipId: 'cv', newClipId: 'snd', trackId: 'a2' });
    expect(shape(ed, 'cv').sound).toBeUndefined();
  });

  it('several clips: only the tools every one supports, never single-clip tools', () => {
    const { ed } = project();
    const pick = (...ids: string[]) => groupsForSelection(ed.doc, ids.map((id) => ed.doc.clips.find((c) => c.id === id)!));
    expect(pick('cv', 'ci').map((g) => [g.id, g.tools.map((t) => t.id)])).toEqual([
      ['edit', ['split', 'duplicate']],
      ['layout', ['border', 'background']],
      ['look', ['filters', 'adjust', 'chromaKey', 'removeBg']],
      ['transitions', ['start', 'end']],
    ]);
    expect(pick('cv', 'cc').map((g) => g.id)).toEqual(['edit']);
  });

  it('scrolls the tool strip about one group per arrow press, never past tools nobody has seen', () => {
    // Five groups, 100 px apart; a 250 px view; 32 px clear of each arrow.
    const groups = [0, 100, 200, 300, 400].map((left) => ({ left, width: 100 }));
    // Right from the start: the first group cut off (the third) comes fully into view beside the arrow.
    expect(stripStep(groups, 0, 250, 500, 1, 32)).toBe(82);
    // Then the fourth, then the end (clamped to the strip).
    expect(stripStep(groups, 82, 250, 500, 1, 32)).toBe(182);
    expect(stripStep(groups, 182, 250, 500, 1, 32)).toBe(250);
    // Left: the group cut off on the left comes into view; at the start it stays at 0.
    expect(stripStep(groups, 250, 250, 500, -1, 32)).toBe(168);
    expect(stripStep(groups, 20, 250, 500, -1, 32)).toBe(0);
    // A group wider than the view: a step is at most a view less both edges, so nothing is skipped.
    expect(stripStep([{ left: 0, width: 600 }], 0, 250, 600, 1, 32)).toBe(186);
    // Everything fits: nowhere to go.
    expect(stripStep(groups, 0, 600, 500, 1, 32)).toBe(0);
  });
});

describe('changed tools', () => {
  it('speed, filters, transitions and volume read as changed', () => {
    const { ed, run } = project();
    const c = () => ed.doc.clips.find((x) => x.id === 'cv')!;
    expect(toolChanged('speed', c())).toBe(false);
    run({ type: 'setClipSpeed', clipId: 'cv', speed: 1.5, ripple: true });
    run({ type: 'setClipAdjust', clipId: 'cv', filter: 'warm' });
    run({ type: 'setClipTransition', clipId: 'cv', edge: 'out', kind: 'fadeBlack' });
    run({ type: 'setClipAudio', clipId: 'cv', volume: 0.5 });
    expect(['speed', 'filters', 'adjust', 'end', 'start', 'volume'].map((t) => toolChanged(t as never, c()))).toEqual([true, true, false, true, false, true]);
  });
});
