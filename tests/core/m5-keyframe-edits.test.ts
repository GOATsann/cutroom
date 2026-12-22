import { describe, expect, it } from 'vitest';
import { Editor, valueAt, type Clip, type CommandBody } from '../../src/core';
import { deleteKeys, diamondsOf, easeAt, keyFramesOf, keyIndexAt, moveKeys, setEase, toggleKeys, valueChange } from '../../src/renderer/src/keyframeEdits';
import { makeEditor, media, run } from './helpers';

/** A clip at 100 on the timeline, from source frame 20 (so timeline frame f shows source f - 80). */
function setup(): Editor {
  const ed = makeEditor();
  run(ed, { type: 'addMedia', media: media('m1', 20) });
  run(ed, { type: 'addTrack', track: { id: 'v', name: 'Video', kind: 'video' } });
  run(ed, { type: 'addClip', clip: { id: 'a', trackId: 'v', mediaId: 'm1', start: 100, in: 20, out: 320 } });
  return ed;
}
const clip = (ed: Editor) => ed.doc.clips.find((c) => c.id === 'a')!;
const go = (ed: Editor, body: CommandBody | null) => {
  expect(body).not.toBeNull();
  run(ed, body!);
};

describe('keyframe edits in the editor (diamonds, sliders, timeline)', () => {
  it('the diamond adds a keyframe with the value shown, a slider on an animated value adds one where there is none, the diamond on a keyframe removes it', () => {
    const ed = setup();
    expect(toggleKeys(clip(ed), ['scale'], 50, 'x')).toBeNull(); // the playhead is not on the clip
    go(ed, toggleKeys(clip(ed), ['scale'], 130, 'x'));
    expect(clip(ed).keyframes!.scale).toEqual([{ at: 50, value: 1 }]);
    expect(keyIndexAt(clip(ed), 'scale', 130)).toBe(0);
    // Changing the value elsewhere adds a keyframe there (it does not change the clip's own scale).
    go(ed, valueChange(clip(ed), 160, { scale: 0.5 }, 'x'));
    expect(clip(ed).keyframes!.scale).toEqual([{ at: 50, value: 1 }, { at: 80, value: 0.5 }]);
    expect(clip(ed).transform).toBeUndefined();
    // On a keyframe: that keyframe changes.
    go(ed, valueChange(clip(ed), 160, { scale: 0.6 }, 'x'));
    expect(clip(ed).keyframes!.scale![1].value).toBe(0.6);
    // A value with no keyframes changes the clip's own setting.
    go(ed, valueChange(clip(ed), 160, { rotation: 10 }, 'x'));
    expect(clip(ed).transform).toEqual({ x: 0, y: 0, scale: 1, rotation: 10 });
    expect(keyFramesOf(clip(ed))).toEqual([130, 160]);
    // Removing the last keyframe leaves its value as the clip's own: nothing jumps.
    go(ed, toggleKeys(clip(ed), ['scale'], 130, 'x'));
    go(ed, toggleKeys(clip(ed), ['scale'], 160, 'x'));
    expect(clip(ed).keyframes).toBeUndefined();
    expect(clip(ed).transform!.scale).toBe(0.6);
  });

  it('easing on the playhead, timeline diamonds: move (one step, it takes the place of one it lands on), delete (the value at the playhead stays)', () => {
    const ed = setup();
    go(ed, { type: 'setKeyframes', clipId: 'a', keyframes: { x: [{ at: 20, value: 0 }, { at: 50, value: 100 }, { at: 80, value: 50 }], opacity: [{ at: 50, value: 1 }, { at: 90, value: 0.2 }] } });
    expect(diamondsOf(clip(ed))).toEqual([
      { frame: 100, props: ['x'] },
      { frame: 130, props: ['x', 'opacity'] },
      { frame: 160, props: ['x'] },
      { frame: 170, props: ['opacity'] },
    ]);
    expect(easeAt(clip(ed), ['x', 'opacity'], 130)).toBe('inOut');
    go(ed, setEase(clip(ed), [130], 'linear'));
    expect(easeAt(clip(ed), ['x', 'opacity'], 130)).toBe('linear');
    go(ed, setEase(clip(ed), [130], 'inOut', ['x']));
    expect(easeAt(clip(ed), ['x', 'opacity'], 130)).toBeNull();
    // Move the 130 diamond by 30: x lands on 160 (it replaces that one); opacity moves to 160.
    const before = ed.history.length;
    go(ed, moveKeys(clip(ed), [130], 30));
    expect(ed.history.length).toBe(before + 1);
    expect(clip(ed).keyframes!.x!.map((k) => [k.at, k.value])).toEqual([
      [20, 0],
      [80, 100],
    ]);
    expect(clip(ed).keyframes!.opacity!.map((k) => k.at)).toEqual([80, 90]);
    // Delete everything with the playhead at 150: the values there stay.
    const c = clip(ed) as Clip;
    const want = { x: valueAt(c, 'x', 150), opacity: valueAt(c, 'opacity', 150) };
    go(ed, deleteKeys(c, keyFramesOf(c), 'x', 150));
    expect(clip(ed).keyframes).toBeUndefined();
    expect(clip(ed).transform!.x).toBeCloseTo(want.x, 9);
    expect(clip(ed).opacity ?? 1).toBeCloseTo(want.opacity, 9);
  });

  it('the picture row and the volume row are apart; "Only scale" moves and deletes just that value', () => {
    const ed = setup();
    go(ed, { type: 'setKeyframes', clipId: 'a', keyframes: { scale: [{ at: 50, value: 1 }, { at: 90, value: 2 }], x: [{ at: 50, value: 0 }], volume: [{ at: 50, value: 1 }, { at: 90, value: 0.2 }] } });
    expect(diamondsOf(clip(ed), ['volume']).map((d) => d.frame)).toEqual([130, 170]);
    expect(diamondsOf(clip(ed), ['scale', 'x']).map((d) => [d.frame, d.props])).toEqual([[130, ['scale', 'x']], [170, ['scale']]]);
    // Dragging the picture's diamond: the volume stays.
    go(ed, moveKeys(clip(ed), [130], 10, ['scale', 'x']));
    expect(clip(ed).keyframes!.volume!.map((k) => k.at)).toEqual([50, 90]);
    expect(clip(ed).keyframes!.scale!.map((k) => k.at)).toEqual([60, 90]);
    expect(clip(ed).keyframes!.x!.map((k) => k.at)).toEqual([60]);
    // Only scale: x stays where it is.
    go(ed, moveKeys(clip(ed), [140], 5, ['scale']));
    expect(clip(ed).keyframes!.scale!.map((k) => k.at)).toEqual([65, 90]);
    expect(clip(ed).keyframes!.x!.map((k) => k.at)).toEqual([60]);
    // Delete with only volume: the picture's keyframes stay.
    go(ed, deleteKeys(clip(ed), [170], 'x', 170, ['volume']));
    expect(clip(ed).keyframes!.volume!.map((k) => k.at)).toEqual([50]);
    expect(clip(ed).keyframes!.scale!.map((k) => k.at)).toEqual([65, 90]);
  });
});
