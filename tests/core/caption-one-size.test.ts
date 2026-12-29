import { describe, expect, it } from 'vitest';
import { CAPTION_PRESETS, DEFAULT_CAPTION_STYLE, Editor, applyPlainRules, captionFit, groupCaptions, groupText, groupToFit, nextTrackName, planAutoCaptions, type CommandBody, type TextStyle, type TranscriptWord } from '../../src/core';
import { USER, media } from './helpers';

/**
 * The captions of one set have one text size. A caption with a line too wide for the frame is drawn
 * smaller, and it alone; in a 9:16 project the usual 24 characters a line never fit at the style's
 * size, so each caption came out at a size of its own (the longer its lines, the smaller).
 */

const SAID =
  "Hi everyone, welcome to part 1 of the build, starting with the lights out, seriously hoping that you follow along. In this build, we're going to be training a model to play the gymnasium car racing game. " +
  "We're going to be walking you through the model that we use, how we tune our reward policy, and also we'll show you how the model performs in the game.";

function talk(text = SAID): TranscriptWord[] {
  let t = 0.5;
  return text.split(' ').map((w) => {
    const start = t;
    t += 0.12 + w.length * 0.04 + (/[.,]$/.test(w) ? 0.3 : 0);
    return { text: w, start, end: start + 0.1 + w.length * 0.035 };
  });
}

function project(width: number, height: number) {
  const ed = new Editor();
  const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width, height, fps: 30 } });
  run({ type: 'addMedia', media: media('m', 60) });
  run({ type: 'addClip', clip: { id: 'v', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, mediaId: 'm', start: 0, in: 0, out: 1800 } });
  return ed;
}

let ids = 0;
const plan = (ed: Editor, words: TranscriptWord[], style?: TextStyle) =>
  planAutoCaptions(ed.doc, { leadId: 'v', words, language: 'en', rules: {}, maxChars: 24, newId: (k) => `${k}_${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), ...(style ? { style } : {}) });

describe('captions of one set have one size', () => {
  it('the cause: at 24 characters a line, most captions of a 9:16 project do not fit and each is shrunk by its own amount', () => {
    const groups = groupCaptions(applyPlainRules(talk(), {}, 'en'), { maxChars: 24, maxLines: 2 });
    const fits = groups.map((g) => captionFit(groupText(g), DEFAULT_CAPTION_STYLE, 1080, 1920));
    expect(fits.filter((f) => f < 1).length).toBeGreaterThan(groups.length / 2);
    expect(new Set(fits.map((f) => f.toFixed(2))).size).toBeGreaterThan(4);
    // The same captions fit a 16:9 project as they are.
    expect(groups.every((g) => captionFit(groupText(g), DEFAULT_CAPTION_STYLE, 1920, 1080) === 1)).toBe(true);
  });

  it('9:16: every caption fits at the style size, with fewer words and other line breaks; no caption has a size of its own', () => {
    for (const style of [undefined, CAPTION_PRESETS.Karaoke, CAPTION_PRESETS['Word by word']]) {
      const ed = project(1080, 1920);
      const made = plan(ed, talk(), style);
      const look = style ?? DEFAULT_CAPTION_STYLE;
      expect(made.clips.every((c) => captionFit(c.text!, c.style ?? look, 1080, 1920) === 1)).toBe(true);
      // One size on every caption: the style asked for (none: the default look), or, when one word
      // alone is wider than the frame at that size (the large "Word by word"), that look a little smaller.
      expect(new Set(made.clips.map((c) => (c.style ?? look).size)).size).toBe(1);
      if (style !== CAPTION_PRESETS['Word by word']) expect(made.clips.every((c) => c.style === style)).toBe(true);
      else expect(made.clips.every((c) => c.style!.size < style.size && c.style!.size > style.size * 0.8 && c.style!.wordMode === 'word')).toBe(true);
      expect(made.clips.every((c) => c.text!.split('\n').length <= 2)).toBe(true);
      // Every word is still there, in order.
      expect(made.clips.map((c) => c.text!.replace(/\n/g, ' ')).join(' ')).toBe(SAID);
    }
  });

  it('16:9: nothing changes (24 characters a line fit)', () => {
    const ed = project(1920, 1080);
    const words = applyPlainRules(talk(), {}, 'en');
    expect(plan(ed, talk()).clips.map((c) => c.text)).toEqual(groupCaptions(words, { maxChars: 24, maxLines: 2 }).map(groupText));
    expect(groupToFit(words, { maxChars: 24, maxLines: 2 }, DEFAULT_CAPTION_STYLE, 1920, 1080)).toMatchObject({ maxChars: 24, size: DEFAULT_CAPTION_STYLE.size });
  });

  it('a word wider than the frame cannot be broken: the whole set takes the smaller size, not that caption alone', () => {
    const ed = project(1080, 1920);
    const made = plan(ed, talk('We tried the Donaudampfschifffahrtsgesellschaft tour, and it was fine. Then we went home.'));
    const sizes = new Set(made.clips.map((c) => c.style?.size));
    expect(sizes.size).toBe(1);
    const size = [...sizes][0]!;
    expect(size).toBeLessThan(DEFAULT_CAPTION_STYLE.size);
    expect(made.clips.every((c) => captionFit(c.text!, c.style!, 1080, 1920) === 1)).toBe(true);
    // The other captions were not cut down to single words for it.
    expect(made.clips.some((c) => c.text!.split(/\s+/).length >= 3)).toBe(true);
  });

  it('captions that are already there keep their size: only the new set is planned', () => {
    const ed = project(1080, 1920);
    const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
    run({ type: 'addTrack', track: { id: 'cap', name: 'Captions', kind: 'captions' }, index: 0 });
    const mine = { ...DEFAULT_CAPTION_STYLE, size: 0.12 };
    run({ type: 'addClip', clip: { id: 'hand', trackId: 'cap', mediaId: null, text: 'A caption a person made and sized', start: 1700, in: 0, out: 60, style: mine } });
    const made = plan(ed, talk());
    expect(made.remove).toEqual([]);
    expect(ed.doc.clips.find((c) => c.id === 'hand')!.style).toEqual(mine);
  });
});
