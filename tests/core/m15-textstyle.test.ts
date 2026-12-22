import { describe, expect, it } from 'vitest';
import { CommandError, DEFAULT_CAPTION_STYLE, Editor, TEXT_PRESETS, cleanTextStyle, textRuns, validateCommand, validateProjectFile, type Author } from '../../src/core';
import { applySettingsChange, cleanSettings, DEFAULT_SETTINGS } from '../../src/shared/settings';

const USER: Author = { kind: 'user', name: 'You' };
const fail = (m: string): never => {
  throw new Error(m);
};

describe('text styles', () => {
  it('accepts the presets and refuses bad colours, sizes, fonts and extra fields', () => {
    for (const s of Object.values(TEXT_PRESETS)) expect(cleanTextStyle(s, fail)).toEqual(s);
    expect(() => cleanTextStyle({ ...DEFAULT_CAPTION_STYLE, color: 'red' }, fail)).toThrow(/color/);
    expect(() => cleanTextStyle({ ...DEFAULT_CAPTION_STYLE, size: 2 }, fail)).toThrow(/size/);
    expect(() => cleanTextStyle({ ...DEFAULT_CAPTION_STYLE, font: 'x"; url(evil)' }, fail)).toThrow(/font/);
    expect(() => cleanTextStyle({ ...DEFAULT_CAPTION_STYLE, sneaky: 1 }, fail)).toThrow(/unknown field/);
  });
  it('splits *emphasized* words out of the text', () => {
    expect(textRuns('say *hello* there')).toEqual([
      { text: 'say ', em: false },
      { text: 'hello', em: true },
      { text: ' there', em: false },
    ]);
    expect(textRuns('no stars')).toEqual([{ text: 'no stars', em: false }]);
  });
  it('setTextStyle styles text clips only, resets with null, and survives a save', () => {
    const ed = new Editor();
    const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
    const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
    run({ type: 'addClip', clip: { id: 'k', trackId: captions, mediaId: null, text: 'Hi *there*', start: 0, in: 0, out: 30 } });
    run({ type: 'setTextStyle', clipId: 'k', style: TEXT_PRESETS.Boxed });
    expect(ed.doc.clips[0].style).toEqual(TEXT_PRESETS.Boxed);
    expect(validateProjectFile(JSON.parse(JSON.stringify(ed.toFile()))).doc.clips[0].style).toEqual(TEXT_PRESETS.Boxed);
    run({ type: 'setTextStyle', clipId: 'k', style: null });
    expect(ed.doc.clips[0].style).toBeUndefined();
    expect(() => validateCommand({ type: 'setTextStyle', clipId: 'k', style: { ...DEFAULT_CAPTION_STYLE, weight: 900 } })).toThrow(CommandError);
  });
  it('keeps saved looks in Settings and drops damaged ones', () => {
    const s = applySettingsChange(DEFAULT_SETTINGS, { textPresets: [{ name: 'Mine', style: TEXT_PRESETS.Yellow }, { name: 'Bad', style: { color: 'nope' } }] });
    expect(s.textPresets).toEqual([{ name: 'Mine', style: TEXT_PRESETS.Yellow }]);
    expect(cleanSettings({ ...s }).textPresets).toHaveLength(1);
  });
});
