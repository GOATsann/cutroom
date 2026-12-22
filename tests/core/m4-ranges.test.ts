import { describe, expect, it } from 'vitest';
import {
  Editor,
  FILTER_PRESETS,
  adjustMatrix,
  clipEnd,
  clipGainAt,
  clipLength,
  clipOpacityAt,
  composeAdjust,
  coversFrame,
  duplicateToNewTracks,
  lookAt,
  rangeCuts,
  rangeKindsFor,
  rangeProblem,
  rangeSpan,
  shortRange,
  sourceRangeFor,
  toClipTime,
  validateCommand,
  validateProjectFile,
  type Clip,
  type CommandBody,
  type MediaItem,
  type RangeEdit,
} from '../../src/core';
import { AGENT, makeEditor, media, run } from './helpers';

function image(id: string): MediaItem {
  return { id, path: `/media/${id}.png`, name: `${id}.png`, kind: 'image', probe: { durationSec: 3600, hasVideo: true, hasAudio: false, width: 500, height: 500 }, proxy: null };
}

/** Three touching clips on V1 (a 0-90, b 90-180, c 180-270) from a 20 s file with sound, and an audio track. */
function setup(): Editor {
  const ed = makeEditor();
  run(ed, { type: 'addMedia', media: media('m1', 20) });
  run(ed, { type: 'addMedia', media: media('m2', 20) });
  run(ed, { type: 'addMedia', media: image('pic') });
  run(ed, { type: 'addTrack', track: { id: 'v', name: 'Video', kind: 'video' } });
  run(ed, { type: 'addTrack', track: { id: 'au', name: 'Audio', kind: 'audio' } });
  run(ed, { type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' } });
  run(ed, { type: 'addClip', clip: { id: 'a', trackId: 'v', mediaId: 'm1', start: 0, in: 0, out: 90 } });
  run(ed, { type: 'addClip', clip: { id: 'b', trackId: 'v', mediaId: 'm1', start: 90, in: 120, out: 210 } });
  run(ed, { type: 'addClip', clip: { id: 'c', trackId: 'v', mediaId: 'm1', start: 180, in: 300, out: 390 } });
  return ed;
}
const clip = (ed: Editor, id: string) => ed.doc.clips.find((c) => c.id === id)!;
const piece = (ed: Editor, clipId: string, id: string) => clip(ed, clipId).rangeEdits?.find((r) => r.id === id);
const vivid = { filter: 'vivid' };

describe('edits on part of a clip (range edits)', () => {
  it('a look on 0:04-0:09 of one clip is stored in its source frames and covers exactly those timeline frames', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'r1', edit: 'look', value: vivid, parts: [{ clipId: 'b', start: 120, end: 150 }] });
    const r = piece(ed, 'b', 'r1')!;
    expect(r).toMatchObject({ edit: 'look', from: 150, to: 180, filter: 'vivid', adjust: FILTER_PRESETS.vivid, by: { name: 'You' } });
    expect(rangeSpan(clip(ed, 'b'), r)).toEqual({ start: 120, end: 150 });
    expect(ed.history.at(-1)!.summary).toBe('Applied the vivid filter to 0:04–0:05 of "m1.mp4"');
    // Inside the range the look is the preset; outside it is as shot.
    expect(lookAt(clip(ed, 'b'), 119)).toBeNull();
    expect(lookAt(clip(ed, 'b'), 120)).toEqual(adjustMatrix(FILTER_PRESETS.vivid));
    expect(lookAt(clip(ed, 'b'), 149)).toEqual(adjustMatrix(FILTER_PRESETS.vivid));
    expect(lookAt(clip(ed, 'b'), 150)).toBeNull();
  });

  it('across clips: one edit (one id) with a piece on each clip under the range, one History line, one reset', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'x', edit: 'opacity', value: { opacity: 0.5 }, parts: ['a', 'b', 'c'].map((clipId) => ({ clipId, start: 60, end: 200 })) }, AGENT);
    expect(rangeSpan(clip(ed, 'a'), piece(ed, 'a', 'x')!)).toEqual({ start: 60, end: 90 });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'x')!)).toEqual({ start: 90, end: 180 });
    expect(rangeSpan(clip(ed, 'c'), piece(ed, 'c', 'x')!)).toEqual({ start: 180, end: 200 });
    expect(piece(ed, 'c', 'x')!.by).toMatchObject({ kind: 'agent', name: 'Claude' });
    expect(ed.history.at(-1)!.summary).toBe('Set the opacity of 0:02–0:06.7 across 3 clips to 50%');
    expect(clipOpacityAt(clip(ed, 'b'), 100)).toBe(0.5);
    // Changing only the value keeps every piece where it is.
    run(ed, { type: 'setRangeEdit', id: 'x', edit: 'opacity', value: { opacity: 0.25 } });
    expect(['a', 'b', 'c'].map((id) => piece(ed, id, 'x')!.opacity)).toEqual([0.25, 0.25, 0.25]);
    expect(piece(ed, 'a', 'x')!.by.name).toBe('You');
    // Resize: the same id with new parts replaces the pieces (b alone now).
    run(ed, { type: 'setRangeEdit', id: 'x', edit: 'opacity', value: { opacity: 0.25 }, parts: [{ clipId: 'b', start: 100, end: 110 }] });
    expect(piece(ed, 'a', 'x')).toBeUndefined();
    expect(piece(ed, 'c', 'x')).toBeUndefined();
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'x')!)).toEqual({ start: 100, end: 110 });
    run(ed, { type: 'removeRangeEdit', id: 'x' });
    expect(ed.doc.clips.some((c) => c.rangeEdits)).toBe(false);
    expect(() => run(ed, { type: 'removeRangeEdit', id: 'x' })).toThrow(/already gone/);
  });

  it('edits add to the clip: looks compose into one matrix, volume and opacity multiply', () => {
    const ed = setup();
    run(ed, { type: 'setClipAdjust', clipId: 'a', filter: 'warm' });
    run(ed, { type: 'setClipAudio', clipId: 'a', volume: 0.8 });
    run(ed, { type: 'setRangeEdit', id: 'l', edit: 'look', value: { adjust: { exposure: 0.5, contrast: 1, saturation: 1, temperature: 0 } }, parts: [{ clipId: 'a', start: 10, end: 20 }] });
    run(ed, { type: 'setRangeEdit', id: 'v', edit: 'volume', value: { volume: 0.5 }, parts: [{ clipId: 'a', start: 15, end: 30 }] });
    const a = clip(ed, 'a');
    expect(lookAt(a, 12)).toEqual(composeAdjust([FILTER_PRESETS.warm, { exposure: 0.5, contrast: 1, saturation: 1, temperature: 0 }]));
    expect(lookAt(a, 25)).toEqual(adjustMatrix(FILTER_PRESETS.warm));
    expect(clipGainAt(a, 12)).toBeCloseTo(0.8);
    expect(clipGainAt(a, 16)).toBeCloseTo(0.4);
    expect(clipGainAt(a, 30)).toBeCloseTo(0.8);
    expect(rangeCuts(a)).toEqual([10, 15, 20, 30]);
  });

  it('refuses parts a clip cannot take, in plain words', () => {
    const ed = setup();
    run(ed, { type: 'addClip', clip: { id: 'i', trackId: 'v', mediaId: 'pic', start: 300, in: 0, out: 30 } });
    run(ed, { type: 'addClip', clip: { id: 't', trackId: 'cap', mediaId: null, text: 'Hi', start: 0, in: 0, out: 30 } });
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q', edit: 'volume', value: { volume: 0.5 }, parts: [{ clipId: 'i', start: 300, end: 310 }] })).toThrow(/is an image; it has no audio. Pick a clip with audio./);
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q', edit: 'look', value: vivid, parts: [{ clipId: 't', start: 0, end: 10 }] })).toThrow(/is a caption; only video and images have color to change/);
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q', edit: 'look', value: vivid, parts: [{ clipId: 'a', start: 100, end: 110 }] })).toThrow(/0:03.3–0:03.7 is not on "m1.mp4". Pick times inside the clip./);
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q', edit: 'look', value: {}, parts: [{ clipId: 'a', start: 0, end: 10 }] })).toThrow(/Give a filter or color values/);
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q', edit: 'volume', value: { volume: 0.5 } })).toThrow(/is gone/);
    run(ed, { type: 'setRangeEdit', id: 'q', edit: 'volume', value: { volume: 0.5 }, parts: [{ clipId: 'a', start: 0, end: 10 }] });
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q', edit: 'look', value: vivid })).toThrow(/is a volume adjustment, not a color adjustment/);
    // Images take a look; the still's part edit works like any other.
    run(ed, { type: 'setRangeEdit', id: 'w', edit: 'look', value: vivid, parts: [{ clipId: 'i', start: 305, end: 315 }] });
    expect(rangeSpan(clip(ed, 'i'), piece(ed, 'i', 'w')!)).toEqual({ start: 305, end: 315 });
  });

  it('THE RULE: a part edit sticks to its footage through moves, trims (and back), slips, splits, speed and reverse', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'r', edit: 'look', value: vivid, parts: [{ clipId: 'b', start: 120, end: 150 }] }); // source 150-180
    run(ed, { type: 'moveClip', clipId: 'b', trackId: 'v', start: 400 });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 430, end: 460 });
    run(ed, { type: 'setClipSpeed', clipId: 'b', speed: 2, ripple: false });
    expect(piece(ed, 'b', 'r')).toMatchObject({ from: 150, to: 180 });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 415, end: 430 });
    run(ed, { type: 'resetClipEdit', clipId: 'b', edit: 'speed' });
    run(ed, { type: 'reverseClip', clipId: 'b', reverse: true });
    // Reversed, source 150-180 plays at timeline 400 + (209 - 179) .. : the band moves to the mirrored spot.
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 430, end: 460 });
    run(ed, { type: 'reverseClip', clipId: 'b', reverse: false });
    run(ed, { type: 'slipClip', clipId: 'b', delta: 10 }); // shows 130-220: the band moves 10 frames earlier
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 420, end: 450 });
    run(ed, { type: 'trimClip', clipId: 'b', edge: 'end', delta: -55 }); // shows 130-165: the band shows 150-165
    expect(piece(ed, 'b', 'r')).toMatchObject({ from: 150, to: 180 });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 420, end: 435 });
    run(ed, { type: 'trimClip', clipId: 'b', edge: 'end', delta: 30 }); // the footage comes back, and so does the band
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 420, end: 450 });
    run(ed, { type: 'splitClip', clipId: 'b', at: 425, newClipId: 'b2' }); // b 130-155, b2 155-195: each shows its share
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 420, end: 425 });
    expect(rangeSpan(clip(ed, 'b2'), piece(ed, 'b2', 'r')!)).toEqual({ start: 425, end: 450 });
    run(ed, { type: 'trimClip', clipId: 'b2', edge: 'start', delta: 30 }); // b2 shows 185-195: none of its part shows
    expect(rangeSpan(clip(ed, 'b2'), piece(ed, 'b2', 'r')!)).toBeNull();
    run(ed, { type: 'trimClip', clipId: 'b2', edge: 'start', delta: -30 }); // and back: it shows again
    expect(rangeSpan(clip(ed, 'b2'), piece(ed, 'b2', 'r')!)).toEqual({ start: 425, end: 450 });
    run(ed, { type: 'deleteClip', clipId: 'b' });
    run(ed, { type: 'deleteClip', clipId: 'b2' });
    expect(ed.doc.clips.some((c) => c.rangeEdits)).toBe(false);
  });

  it('freeze frames keep the part look over their frame; separating the sound takes the part volume along', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'l', edit: 'look', value: vivid, parts: [{ clipId: 'a', start: 20, end: 40 }] });
    run(ed, { type: 'setRangeEdit', id: 'v', edit: 'volume', value: { volume: 0.3 }, parts: [{ clipId: 'a', start: 20, end: 40 }] });
    run(ed, { type: 'freezeFrame', clipId: 'a', at: 30, length: 15, holdClipId: 'h', restClipId: 'r' });
    // The still shows source frame 30, inside the part: it keeps the look (and no sound).
    expect(clip(ed, 'h').rangeEdits).toEqual([expect.objectContaining({ id: 'l', from: 20, to: 40 })]);
    expect(rangeSpan(clip(ed, 'h'), piece(ed, 'h', 'l')!)).toEqual({ start: 30, end: 45 });
    expect(rangeSpan(clip(ed, 'r'), piece(ed, 'r', 'l')!)).toEqual({ start: 45, end: 55 });
    expect(rangeSpan(clip(ed, 'a'), piece(ed, 'a', 'l')!)).toEqual({ start: 20, end: 30 });
    run(ed, { type: 'detachAudio', clipId: 'r', newClipId: 's', trackId: 'au' });
    expect(piece(ed, 'r', 'v')).toBeUndefined();
    expect(piece(ed, 's', 'v')).toMatchObject({ from: 20, to: 40, volume: 0.3 });
    expect(piece(ed, 'r', 'l')).toBeDefined();
    expect(rangeProblem(ed.doc)).toBeNull();
  });

  it('Replace swaps the footage, so each part keeps its place on the timeline (cut to the new clip)', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'r', edit: 'look', value: vivid, parts: [{ clipId: 'b', start: 120, end: 150 }] });
    run(ed, { type: 'replaceClipMedia', clipId: 'b', mediaId: 'm2' });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 120, end: 150 });
    run(ed, { type: 'replaceClipMedia', clipId: 'b', mediaId: 'pic' });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'r')!)).toEqual({ start: 120, end: 150 });
  });

  it('copies get edits of their own: duplicate and an addClip of a copy never share an id with the original', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'r', edit: 'look', value: vivid, parts: ['a', 'b'].map((clipId) => ({ clipId, start: 60, end: 120 })) });
    const body = duplicateToNewTracks(ed.doc, ['a', 'b'])!;
    run(ed, body, AGENT);
    const copies = ed.doc.clips.filter((c) => !['a', 'b', 'c'].includes(c.id));
    const ids = copies.flatMap((c) => c.rangeEdits!.map((r) => r.id));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).not.toBe('r');
    // The copies' pieces are set by whoever made the copy.
    expect(copies[0].rangeEdits![0].by.name).toBe('Claude');
  });

  it('project files: part edits save and reopen; damaged ones are refused with a reason', () => {
    const ed = setup();
    run(ed, { type: 'setRangeEdit', id: 'r', edit: 'look', value: vivid, parts: [{ clipId: 'b', start: 120, end: 150 }] });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(validateProjectFile(file).doc.clips.find((c) => c.id === 'b')!.rangeEdits).toHaveLength(1);
    const outside = structuredClone(file);
    outside.doc.clips.find((c: Clip) => c.id === 'b').rangeEdits[0].to = 999;
    expect(() => validateProjectFile(outside)).not.toThrow(); // past the clip's end: it shows again when the clip grows
    outside.doc.clips.find((c: Clip) => c.id === 'b').rangeEdits[0].from = -5;
    expect(() => validateProjectFile(outside)).toThrow(/has an adjustment outside its footage/);
    const disagree = structuredClone(file);
    disagree.doc.clips.find((c: Clip) => c.id === 'a').rangeEdits = [{ ...file.doc.clips.find((c: Clip) => c.id === 'b').rangeEdits[0], from: 0, to: 10, filter: 'mono', adjust: FILTER_PRESETS.mono }];
    expect(() => validateProjectFile(disagree)).toThrow(/disagrees with the rest of the same adjustment/);
    const wrongKind = structuredClone(file);
    wrongKind.doc.clips.find((c: Clip) => c.id === 'b').rangeEdits[0].volume = 0.5;
    expect(() => validateProjectFile(wrongKind)).toThrow(/is a look edit, so it cannot set volume/);
  });

  it('agents cannot sneak a part edit through addClip under another name', () => {
    const ed = setup();
    run(ed, { type: 'addClip', clip: { id: 'z', trackId: 'v', mediaId: 'm1', start: 300, in: 0, out: 30, rangeEdits: [{ id: 'p', edit: 'opacity', from: 0, to: 10, opacity: 0.5, by: { kind: 'user', name: 'You' } }] } }, AGENT);
    expect(piece(ed, 'z', 'p')!.by).toMatchObject({ kind: 'agent', name: 'Claude' });
  });

  it('times read like the ruler: 0:04–0:09, tenths when needed, never 0:60', () => {
    expect(shortRange(120, 270, 30)).toBe('0:04–0:09');
    expect(shortRange(135, 1799, 30)).toBe('0:04.5–1:00');
    expect(shortRange(1800, 1815, 30)).toBe('1:00–1:00.5');
  });

  it('coversFrame and rangeSpan agree frame by frame at every speed, reversed and held', () => {
    const shapes: Partial<Clip>[] = [
      { start: 10, in: 40, out: 140 },
      { start: 10, in: 40, out: 140, length: 50, speed: 2 },
      { start: 10, in: 40, out: 140, length: 400, speed: 0.25 },
      { start: 10, in: 40, out: 140, length: 133, speed: 0.75 },
      { start: 10, in: 40, out: 140, reverse: true },
      { start: 10, in: 40, out: 140, reverse: true, length: 67, speed: 1.5 },
      { start: 10, in: 77, out: 78, hold: true, length: 30 },
    ];
    for (const shape of shapes) {
      const c = shape as Clip;
      for (const [from, to] of [[40, 41], [50, 90], [60, 140], [77, 78], [139, 140], [100, 101]]) {
        const span = rangeSpan(c, { from, to });
        const hits: number[] = [];
        for (let t = c.start - 2; t < clipEnd(c) + 2; t += 1) if (coversFrame(c, { from, to }, t)) hits.push(t);
        if (!span) expect(hits, JSON.stringify({ shape, from, to })).toEqual([]);
        else {
          expect(hits[0], JSON.stringify({ shape, from, to })).toBe(span.start);
          expect(hits.at(-1)! + 1).toBe(span.end);
          expect(hits.length).toBe(span.end - span.start);
        }
      }
      // A timeline range turned into source frames covers at least that range (never less).
      const src = sourceRangeFor(c, c.start + 5, c.start + 20);
      for (let t = c.start + 5; t < Math.min(clipEnd(c), c.start + 20); t += 1) expect(coversFrame(c, src!, t), JSON.stringify({ shape, t })).toBe(true);
    }
  });

  it('property: random edits keep every part edit on its own footage and the project valid', () => {
    let seed = 4242;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    let ok = 0;
    let refused = 0;
    let withParts = 0;
    for (let round = 0; round < 250; round += 1) {
      const ed = setup();
      let n = 0;
      const partIds: string[] = [];
      for (let step = 0; step < 30; step += 1) {
        const before = ed.doc;
        const pictures = before.clips.filter((c) => c.trackId === 'v');
        if (pictures.length === 0) break;
        const p = pick(pictures);
        const len = clipLength(p);
        const inside = p.start + 1 + Math.floor(rnd() * Math.max(1, len - 1));
        const kind = pick(['part', 'part', 'part', 'value', 'remove', 'split', 'trimStart', 'trimEnd', 'slip', 'speed', 'speedReset', 'reverse', 'move', 'freeze', 'ripple', 'closeGaps', 'replace', 'delete'] as const);
        let body: CommandBody;
        if (kind === 'part') {
          // A range somewhere on the track, over one clip or several touching ones.
          const a = Math.floor(rnd() * 300);
          const b = a + 1 + Math.floor(rnd() * 150);
          const under = pictures.filter((c) => c.start < b && clipEnd(c) > a && !c.hold);
          const edit = pick(['look', 'volume', 'opacity'] as const);
          const id = rnd() < 0.3 && partIds.length ? pick(partIds) : `part${round}x${(n += 1)}`;
          if (!partIds.includes(id)) partIds.push(id);
          const value = edit === 'look' ? { filter: pick(['vivid', 'mono', 'warm']) } : edit === 'volume' ? { volume: pick([0, 0.5, 1.5]) } : { opacity: pick([0.2, 0.6]) };
          body = { type: 'setRangeEdit', id, edit, value, parts: (under.length ? under : [p]).map((c) => ({ clipId: c.id, start: a, end: b })) };
        } else if (kind === 'value' || kind === 'remove') {
          const live = [...new Set(before.clips.flatMap((c) => (c.rangeEdits ?? []).map((r) => `${r.id}|${r.edit}`)))];
          if (!live.length) continue;
          const [id, edit] = pick(live).split('|') as [string, 'look' | 'volume' | 'opacity'];
          body = kind === 'remove' ? { type: 'removeRangeEdit', id } : { type: 'setRangeEdit', id, edit, value: edit === 'look' ? { adjust: { exposure: 0.3, contrast: 1.2, saturation: 1, temperature: 0 } } : edit === 'volume' ? { volume: 0.7 } : { opacity: 0.9 } };
        } else {
          body =
            kind === 'split'
              ? { type: 'splitClip', clipId: p.id, at: inside, newClipId: `p${round}x${(n += 1)}` }
              : kind === 'trimStart'
                ? { type: 'trimClip', clipId: p.id, edge: 'start', delta: pick([-10, -3, 2, 7, 15]) }
                : kind === 'trimEnd'
                  ? { type: 'trimClip', clipId: p.id, edge: 'end', delta: pick([-12, -4, 3, 9]) }
                  : kind === 'slip'
                    ? { type: 'slipClip', clipId: p.id, delta: pick([-9, -2, 4, 11]) }
                    : kind === 'speed'
                      ? { type: 'setClipSpeed', clipId: p.id, speed: pick([0.5, 0.75, 1.5, 2, 3]), ripple: rnd() < 0.6 }
                      : kind === 'speedReset'
                        ? { type: 'resetClipEdit', clipId: p.id, edit: 'speed' }
                        : kind === 'reverse'
                          ? { type: 'reverseClip', clipId: p.id, reverse: !p.reverse }
                          : kind === 'move'
                            ? { type: 'moveClip', clipId: p.id, trackId: 'v', start: Math.max(0, p.start + pick([-40, -7, 13, 90, 400])) }
                            : kind === 'freeze'
                              ? { type: 'freezeFrame', clipId: p.id, at: inside - 1, length: pick([5, 20]), holdClipId: `h${round}x${(n += 1)}`, restClipId: `r${round}x${(n += 1)}` }
                              : kind === 'ripple'
                                ? { type: 'rippleDelete', clipIds: [p.id] }
                                : kind === 'replace'
                                  ? { type: 'replaceClipMedia', clipId: p.id, mediaId: p.mediaId === 'm1' ? 'm2' : 'm1' }
                                  : kind === 'delete'
                                    ? { type: 'deleteClip', clipId: p.id }
                                    : { type: 'closeGaps', trackId: 'v' };
        }
        try {
          run(ed, body);
          ok += 1;
        } catch {
          refused += 1;
          continue;
        }
        const label = `round ${round} step ${step}: ${JSON.stringify(body)}`;
        // Valid: the file round-trips and every part edit fits its clip.
        expect(() => validateProjectFile(JSON.parse(JSON.stringify(ed.toFile()))), label).not.toThrow();
        expect(rangeProblem(ed.doc), label).toBeNull();
        // The rule, after every step.
        expect(ruleProblems(before, ed.doc.clips, body), label).toEqual([]);
        if (ed.doc.clips.some((c) => c.rangeEdits)) withParts += 1;
      }
    }
    expect(ok).toBeGreaterThan(refused);
    expect(withParts).toBeGreaterThan(1000);
  }, 60_000);
});

/**
 * The rule, checked against the edit that was made:
 * - a part edit command puts exactly the asked pieces on the listed clips (source frames for the
 *   timeline range) and leaves every other edit alone;
 * - Replace keeps each piece at the same timeline frames (cut to the new clip);
 * - any other edit leaves each piece on the same footage: a clip's pieces are its own (or, for the
 *   halves of a split or freeze, its parent's) pieces cut to the source frames the clip still shows.
 */
function ruleProblems(before: { clips: Clip[]; media: MediaItem[]; tracks: { id: string; kind: string }[] }, after: Clip[], body: CommandBody): string[] {
  const bad: string[] = [];
  const was = new Map(before.clips.map((c) => [c.id, c]));
  const key = (r: RangeEdit) => `${r.id}:${r.from}-${r.to}`;
  const list = (c: Clip | undefined) => (c?.rangeEdits ?? []).map(key).sort();
  for (const c of after) {
    let expected: RangeEdit[];
    if (body.type === 'setRangeEdit' || body.type === 'removeRangeEdit') {
      const old = (was.get(c.id)?.rangeEdits ?? []).filter((r) => r.id !== body.id);
      const part = body.type === 'setRangeEdit' ? body.parts?.find((x) => x.clipId === c.id) : undefined;
      const oldOfId = (was.get(c.id)?.rangeEdits ?? []).filter((r) => r.id === body.id);
      if (body.type === 'setRangeEdit' && !body.parts) expected = [...old, ...oldOfId];
      else if (part) expected = [...old, { id: body.id, ...sourceRangeFor(c, part.start, part.end)! } as RangeEdit];
      else expected = old;
    } else if ((body.type === 'replaceClipMedia' || body.type === 'replaceClipSource') && body.clipId === c.id) {
      const old = was.get(c.id)!;
      expected = (old.rangeEdits ?? []).flatMap((r) => {
        const span = rangeSpan(old, r);
        const src = span && sourceRangeFor(c, span.start, span.end);
        return src && rangeKindsFor(before as never, c).includes(r.edit) ? [{ ...r, ...src }] : [];
      });
    } else {
      const parent = was.get(c.id) ?? (body.type === 'splitClip' && c.id === body.newClipId ? was.get(body.clipId) : body.type === 'freezeFrame' && (c.id === body.holdClipId || c.id === body.restClipId) ? was.get(body.clipId) : undefined);
      // Pieces keep their whole source range (they show where the clip shows that footage). A clip made
      // by cutting (a split's halves, a freeze's still and rest) keeps only the pieces on its own footage.
      const cut = (body.type === 'splitClip' && (c.id === body.clipId || c.id === body.newClipId)) || (body.type === 'freezeFrame' && [body.clipId, body.holdClipId, body.restClipId].includes(c.id));
      const lo = c.in;
      const hi = c.hold ? c.in + 1 : c.out;
      expected = (parent?.rangeEdits ?? []).filter((r) => rangeKindsFor(before as never, c).includes(r.edit) && (!cut || (r.to > lo && r.from < hi)));
    }
    const got = list(c);
    const want = expected.map(key).sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${c.id}: has ${got.join(', ') || 'none'}, expected ${want.join(', ') || 'none'}`);
    // And the pieces really apply where they say, frame by frame.
    for (const r of c.rangeEdits ?? []) {
      const span = rangeSpan(c, r);
      if (!span) {
        // Not shown now: then it really covers none of the frames the clip shows.
        for (let t = c.start; t < clipEnd(c); t += 1) if (coversFrame(c, r, t)) bad.push(`${c.id}: ${r.id} covers ${t} but has no span`);
        continue;
      }
      if (span && (span.start < c.start || span.end > clipEnd(c))) bad.push(`${c.id}: ${r.id} spans past the clip`);
      if (span) for (const t of [span.start, span.end - 1]) if (!coversFrame(c, r, t)) bad.push(`${c.id}: ${r.id} does not cover ${t} (src ${toClipTime(c, t)})`);
    }
  }
  return bad;
}

describe('range edits for agents (the API)', () => {
  const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
  async function script(ed: Editor, calls: [string, unknown[]][]) {
    const { ScriptSession } = await import('../../src/api/session');
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const out: unknown[] = [];
    for (const [m, args] of calls) out.push(await s.call(m, args));
    const c = s.finish('test')!;
    ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
    return { out, changes: c.changes };
  }

  it('a track code covers every clip under the range (across cuts); list, update and remove by id', async () => {
    const ed = setup();
    const { out, changes } = await script(ed, [
      ['setFilter', ['V1', 'vivid', { range: { start: '2s', end: '6.5s' } }]],
      ['adjustments.list', []],
      ['rangeEdits.list', []],
    ]);
    const made = out[0] as { id: string; start: number; end: number; parts: { clip: string }[]; by: string; filter: string };
    expect(made).toMatchObject({ edit: 'look', start: 60, end: 195, track: 'V1', filter: 'vivid', by: 'Claude' });
    expect(made.parts.map((x) => x.clip)).toEqual(['a', 'b', 'c']);
    expect(out[1]).toEqual([made]);
    // rangeEdits is the old name of adjustments: the same calls.
    expect(out[2]).toEqual([made]);
    expect(changes).toEqual(['Applied the vivid filter to 0:02–0:06.5 across 3 clips']);
    // read_project lists it, and each clip names it.
    const { projectInfo } = await import('../../src/api/session');
    const info = projectInfo(ed.doc, 'p:1', VIEW);
    expect(info.adjustments).toHaveLength(1);
    expect(info.clips.find((c) => c.id === 'b')!.adjustments).toEqual([made.id]);
    // Shorter, and another filter: one call, still one edit.
    const { out: out2 } = await script(ed, [['rangeEdits.update', [made.id, { end: '4s', filter: 'mono' }]]]);
    expect(out2[0]).toMatchObject({ id: made.id, start: 60, end: 120, filter: 'mono' });
    expect((out2[0] as { parts: unknown[] }).parts).toHaveLength(2);
    await script(ed, [['adjustments.remove', [made.id]]]);
    expect(ed.doc.clips.some((c) => c.rangeEdits)).toBe(false);
  });

  it('a range past the clip is cut to it (the result says so); refusals are plain', async () => {
    const ed = setup();
    const { out } = await script(ed, [['setAudio', ['a', { volume: 0.5 }, { range: { start: 60, end: 120 } }]]]);
    expect(out[0]).toMatchObject({ edit: 'volume', start: 60, end: 90, volume: 0.5 });
    expect((out[0] as { note: string }).note).toMatch(/Cut to the clips under it: 0:02–0:03/);
    await expect(script(ed, [['setAudio', ['a', { volume: 0.5, fadeIn: 3 }, { range: { start: 0, end: 10 } }]]])).rejects.toThrow(/only the volume can change/);
    await expect(script(ed, [['setFrame', ['a', { opacity: 0.5, fit: 'fill' }, { range: { start: 0, end: 10 } }]]])).rejects.toThrow(/only the opacity can change/);
    await expect(script(ed, [['setFilter', ['V1', 'vivid', { range: { start: '20s', end: '21s' } }]]])).rejects.toThrow(/No clip on V1 at 0:20–0:21 can take a look change \(there is no clip there\)/);
    await expect(script(ed, [['setColor', ['a', { exposure: 0.2 }, { range: { start: 10, end: 5 } }]]])).rejects.toThrow(/range.end must be after range.start/);
    await expect(script(ed, [['rangeEdits.remove', ['nope']]])).rejects.toThrow(/No adjustment with id "nope"/);
    // Without a range, a track is not a clip.
    await expect(script(ed, [['setFilter', ['V1', 'vivid']]])).rejects.toThrow(/No clip with id "V1"/);
    // Opacity on part, by a list of clips.
    const { out: o2 } = await script(ed, [['setFrame', [['b', 'c'], { opacity: 0.4 }, { range: { start: 150, end: 200 } }]]]);
    expect(o2[0]).toMatchObject({ edit: 'opacity', start: 150, end: 200, opacity: 0.4 });
  });
});

describe('the clip bar while part of the video is marked', () => {
  it('only the tools that work on a part show: Filters, Adjust (colour and opacity), Volume, Split and Freeze (no whole-clip group)', async () => {
    const { groupsForPart } = await import('../../src/renderer/src/clipTools');
    const ed = setup();
    const groups = groupsForPart(ed.doc, [clip(ed, 'a')]);
    const tools = groups.flatMap((g) => g.tools);
    expect(tools.map((t) => t.id).sort()).toEqual(['adjust', 'filters', 'freeze', 'split', 'volume']);
    expect(tools.some((t) => t.disabled)).toBe(false);
    expect(groups.map((g) => g.id)).toEqual(['edit', 'look', 'sound']);
  });
});

describe('an edit on two tracks keeps both when one is resized', () => {
  function twoTracks() {
    const ed = setup();
    run(ed, { type: 'addTrack', track: { id: 'v2', name: 'Video 2', kind: 'video' }, index: 0 });
    run(ed, { type: 'addClip', clip: { id: 'top', trackId: 'v2', mediaId: 'm1', start: 0, in: 0, out: 270 } });
    run(ed, { type: 'setRangeEdit', id: 'x', edit: 'look', value: vivid, parts: [{ clipId: 'a', start: 30, end: 120 }, { clipId: 'b', start: 30, end: 120 }, { clipId: 'top', start: 30, end: 120 }] });
    return ed;
  }
  it('the editor (onTrack): dragging the end on V1 changes V1 only; V2 keeps its piece', () => {
    const ed = twoTracks();
    const before = piece(ed, 'top', 'x')!;
    run(ed, { type: 'setRangeEdit', id: 'x', edit: 'look', value: { filter: 'vivid' }, onTrack: 'v', parts: [{ clipId: 'a', start: 30, end: 90 }, { clipId: 'b', start: 90, end: 150 }] });
    expect(piece(ed, 'top', 'x')).toMatchObject({ from: before.from, to: before.to });
    expect(rangeSpan(clip(ed, 'b'), piece(ed, 'b', 'x')!)).toEqual({ start: 90, end: 150 });
    expect(() => run(ed, { type: 'setRangeEdit', id: 'x', edit: 'look', value: vivid, onTrack: 'v', parts: [{ clipId: 'top', start: 0, end: 10 }] })).toThrow(/Every piece of the adjustment must be on the track being changed/);
  });
  it('agents (rangeEdits.update with new times): every track the edit is on gets the new times', async () => {
    const ed = twoTracks();
    const { ScriptSession } = await import('../../src/api/session');
    const s = new ScriptSession(ed.toFile(), { playhead: 0, selection: [], marks: { in: null, out: null } }, AGENT, null);
    const out = (await s.call('rangeEdits.update', ['x', { end: '5s' }])) as { parts: { clip: string; start: number; end: number }[] };
    expect(out.parts.map((x) => `${x.clip}:${x.start}-${x.end}`).sort()).toEqual(['a:30-90', 'b:90-150', 'top:30-150']);
  });
});

describe('limits speak plainly; the preview renders in sRGB from every launcher', () => {
  it('limits say what is full and what to do', () => {
    const ed = setup();
    run(ed, { type: 'addClip', clip: { id: 'long', trackId: 'v', mediaId: 'm1', start: 400, in: 0, out: 400 } });
    for (let k = 0; k < 64; k += 1) run(ed, { type: 'setRangeEdit', id: `q${k}`, edit: 'opacity', value: { opacity: 0.5 }, parts: [{ clipId: 'long', start: 400 + k, end: 401 + k }] });
    expect(() => run(ed, { type: 'setRangeEdit', id: 'q64', edit: 'opacity', value: { opacity: 0.5 }, parts: [{ clipId: 'long', start: 500, end: 501 }] })).toThrow(/^Clip "m1\.mp4" has 64 adjustments, the most a clip can hold\. Remove some first\.$/);
    expect(() => validateCommand({ type: 'setRangeEdit', id: 'x', edit: 'opacity', value: { opacity: 0.5 }, parts: Array.from({ length: 501 }, (_, i) => ({ clipId: `c${i}`, start: 0, end: 10 })) })).toThrow(/^An adjustment can cover at most 500 clips\. Mark a shorter range, or edit fewer clips at once\.$/);
    // A split keeps only the pieces on each half's own footage (so splits never pile up hidden pieces).
    run(ed, { type: 'splitClip', clipId: 'long', at: 432, newClipId: 'long2' });
    expect(clip(ed, 'long').rangeEdits).toHaveLength(32);
    expect(clip(ed, 'long2').rangeEdits).toHaveLength(32);
  });
  it('a project at 1,000 part edits says so', () => {
    const ed = setup();
    const many = Array.from({ length: 20 }, (_, i) => ({ type: 'addClip' as const, clip: { id: `x${i}`, trackId: 'v', mediaId: 'm1', start: 400 + i * 60, in: 0, out: 60 } }));
    run(ed, { type: 'batch', label: 'clips', commands: many });
    for (let i = 0; i < 20; i += 1) run(ed, { type: 'batch', label: 'parts', commands: Array.from({ length: 50 }, (_, k) => ({ type: 'setRangeEdit' as const, id: `r${i}_${k}`, edit: 'opacity' as const, value: { opacity: 0.5 }, parts: [{ clipId: `x${i}`, start: 400 + i * 60 + k, end: 401 + i * 60 + k }] })) });
    expect(() => run(ed, { type: 'setRangeEdit', id: 'one-more', edit: 'opacity', value: { opacity: 0.5 }, parts: [{ clipId: 'a', start: 0, end: 10 }] })).toThrow(/^This project has 1,000 adjustments, the most it can hold\. Remove some adjustments first\. Nothing was changed\.$/);
  });
  it('no launcher forces a colour profile: the preview draws as the display does', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(__dirname, '..', '..');
    for (const file of [['bin', 'cutroom.mjs'], ['package.json'], ['tests', 'e2e', 'helpers.ts'], ['src', 'main', 'index.ts']]) {
      expect(readFileSync(join(root, ...file), 'utf8'), file.join('/')).not.toMatch(/force-color-profile|colorProfile/);
    }
  });
});
