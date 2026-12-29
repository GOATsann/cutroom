import { describe, expect, it } from 'vitest';
import {
  CAPTION_PRESETS,
  Editor,
  applyPlainRules,
  applyWordEdits,
  captionTokens,
  censorWord,
  clipEnd,
  framesToSeconds,
  groupCaptions,
  groupText,
  mergeTranscript,
  nextTrackName,
  packWords,
  placeCaption,
  plainCaptionText,
  planAutoCaptions,
  popScale,
  realignWords,
  spellNumber,
  splitLines,
  stripPunctuation,
  uncovered,
  usableTranscript,
  validateProjectFile,
  wordStateAt,
  type Author,
  type CaptionRules,
  type Clip,
  type CommandBody,
  type MediaItem,
  type ProjectFile,
  type TranscriptWord,
} from '../../src/core';
import { buildSrt } from '../../src/shared/export';

/** Auto captions: tokens, rules, the line builder, transcripts, sticking to footage, word timing. */

const USER: Author = { kind: 'user', name: 'You' };

function media(id: string, sec: number, kind: 'video' | 'audio' = 'video'): MediaItem {
  return { id, path: `/m/${id}.mp4`, name: `${id}.mp4`, kind, probe: { durationSec: sec, hasVideo: kind === 'video', hasAudio: true, ...(kind === 'video' ? { width: 1080, height: 1920 } : {}), fps: 30 }, proxy: null };
}

/** "One two three four. Five six seven eight." spoken from 1 s, a word every 0.4 s (0.3 s long), a 1 s pause after "four". */
function talk(): TranscriptWord[] {
  const texts = ['One', 'two', 'three', 'four.', 'Five', 'six', 'seven', 'eight.'];
  return texts.map((text, i) => {
    const start = 1 + i * 0.4 + (i >= 4 ? 1 : 0);
    return { text, start, end: start + 0.3 };
  });
}

function setup(fps = 30) {
  const ed = new Editor();
  const run = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 1080, height: 1920, fps } });
  run({ type: 'addMedia', media: media('m', 60) });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  run({ type: 'addClip', clip: { id: 'v', trackId: video, mediaId: 'm', start: 0, in: 0, out: 10 * fps } });
  return { ed, run, video };
}

let ids = 0;
function caption(ed: Editor, run: (b: CommandBody) => unknown, opts: { words?: TranscriptWord[]; rules?: CaptionRules; maxChars?: number; range?: { start: number; end: number } } = {}) {
  const plan = planAutoCaptions(ed.doc, { leadId: 'v', words: opts.words ?? talk(), language: 'en', rules: opts.rules ?? {}, maxChars: opts.maxChars ?? 24, newId: (k) => `${k}_${(ids += 1)}`, trackName: nextTrackName(ed.doc.tracks, 'captions'), range: opts.range ?? null, style: CAPTION_PRESETS.Karaoke });
  const commands: CommandBody[] = [...plan.remove.map((id): CommandBody => ({ type: 'deleteClip', clipId: id })), ...(plan.track ? [{ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions' }, index: 0 } as CommandBody] : []), ...plan.clips.map((clip): CommandBody => ({ type: 'addClip', clip }))];
  run({ type: 'batch', label: 'Added auto captions', commands });
  return plan;
}

const caps = (ed: Editor) => ed.doc.clips.filter((c) => c.caption || c.words).sort((a, b) => a.start - b.start);
/** Each shown word's time on the timeline (seconds), from the caption clip's own word times. */
function wordSeconds(ed: Editor): number[] {
  const fps = ed.doc.settings.fps;
  return caps(ed).flatMap((c) => (c.words ?? []).filter(([a]) => a >= c.in && a < c.out).map(([a]) => framesToSeconds(c.start + a - c.in, fps)));
}

describe('caption text: tokens and marks', () => {
  it('*highlight* and ~~strikethrough~~ are marks; a censored "f***" is not', () => {
    const t = captionTokens('I said ~~2025~~ 2035, *really*\nf*** this *word*');
    expect(t.map((x) => x.pieces.map((p) => `${p.text}${p.em ? '[em]' : ''}${p.strike ? '[s]' : ''}`).join(''))).toEqual(['I', 'said', '2025[s]', '2035,', 'really[em]', 'f***', 'this', 'word[em]']);
    expect(t.map((x) => x.line)).toEqual([0, 0, 0, 0, 0, 1, 1, 1]);
    expect(plainCaptionText('I said ~~2025~~ 2035')).toBe('I said 2035');
  });

  it('a text edit keeps each word time; a correction next to a struck word shares its time', () => {
    const words: [number, number][] = [[0, 5], [5, 10], [10, 15]];
    expect(realignWords('we have 25', words, 'We have 25')).toEqual(words);
    expect(realignWords('we have 25', words, 'we have ~~25~~ 35')).toEqual([[0, 5], [5, 10], [10, 15], [10, 15]]);
    // A replaced run takes the time of what it replaced; a dropped word goes.
    expect(realignWords('we have 25', words, 'we got 25')).toEqual([[0, 5], [5, 10], [10, 15]]);
    expect(realignWords('we have 25', words, 'we 25')).toEqual([[0, 5], [10, 15]]);
  });
});

describe('the plain rules (no AI)', () => {
  const w = (texts: string[]): TranscriptWord[] => texts.map((text, i) => ({ text, start: i, end: i + 0.5 }));
  const text = (texts: string[], rules: CaptionRules, lang = 'en') => applyPlainRules(w(texts), rules, lang).map((x) => x.text);

  it('remove filler words (and the capital of a sentence they started)', () => {
    expect(text(['Um,', 'we', 'uh', 'went', 'home.'], { fillers: true })).toEqual(['We', 'went', 'home.']);
    expect(text(['Euh', 'donc', 'voilà'], { fillers: true }, 'fr')).toEqual(['Donc', 'voilà']);
    expect(text(['Äh', 'ja'], { fillers: true }, 'de')).toEqual(['Ja']);
    // Words that also mean something stay.
    expect(text(['like', 'este', 'ben'], { fillers: true })).toEqual(['like', 'este', 'ben']);
  });

  it('remove punctuation (apostrophes, hyphens and decimals inside words stay)', () => {
    expect(['Hello,', '"quoted"', "don't", 'well-known.', '3.5', '1,000', 'wait...', '¿qué?'].map(stripPunctuation)).toEqual(['Hello', 'quoted', "don't", 'well-known', '3.5', '1,000', 'wait', 'qué']);
  });

  it('censor profanity, in every language list and English everywhere', () => {
    expect(text(['What', 'the', 'fuck!', 'Shit.'], { censor: true })).toEqual(['What', 'the', 'f***!', 'S***.']);
    expect(text(['joder', 'class', 'assume'], { censor: true }, 'es')).toEqual(['j****', 'class', 'assume']);
    expect(text(['Scheiße'], { censor: true }, 'de')).toEqual(['S******']);
    expect(censorWord('fucking,')).toBe('f******,');
  });

  it('spell out numbers in English, Spanish, French, German and Portuguese', () => {
    expect(spellNumber('25', 'en')).toBe('twenty-five');
    expect(spellNumber('1,000', 'en')).toBe('one thousand');
    expect(spellNumber('3.5%', 'en')).toBe('three point five percent');
    expect(spellNumber('2026.', 'en')).toBe('two thousand twenty-six.');
    expect(spellNumber('21', 'es')).toBe('veintiuno');
    expect(spellNumber('100', 'es')).toBe('cien');
    expect(spellNumber('21000', 'es')).toBe('veintiún mil');
    expect(spellNumber('71', 'fr')).toBe('soixante et onze');
    expect(spellNumber('80', 'fr')).toBe('quatre-vingts');
    expect(spellNumber('200', 'fr')).toBe('deux cents');
    expect(spellNumber('1234', 'de')).toBe('eintausendzweihundertvierunddreißig');
    expect(spellNumber('21', 'de')).toBe('einundzwanzig');
    expect(spellNumber('1001', 'pt')).toBe('mil e um');
    expect(spellNumber('3,5', 'pt')).toBe('três vírgula cinco');
    // Not plain numbers: times, codes with leading zeros, words.
    for (const x of ['10:30', '007', 'abc', '1st']) expect(spellNumber(x, 'en')).toBeNull();
    // A number that became several words shares its time.
    const out = applyPlainRules([{ text: '125', start: 0, end: 0.9 }], { numbers: true }, 'en');
    expect(out.map((x) => x.text)).toEqual(['one', 'hundred', 'twenty-five']);
    expect(out[0].start).toBe(0);
    expect(out[2].end).toBeCloseTo(0.9, 6);
  });

  it('the Claude rules keep each id: a word that became two shares its time; an empty text drops it', () => {
    const out = applyWordEdits(w(['AI', 'is', 'Привет']), new Map([[0, 'artificial intelligence'], [2, 'Privet']]));
    expect(out.map((x) => x.text)).toEqual(['artificial', 'intelligence', 'is', 'Privet']);
    expect([out[0].start, out[1].start, out[1].end]).toEqual([0, 0.25, 0.5]);
  });
});

describe('the line builder', () => {
  it('at most two lines of at most maxChars, broken at sentences and pauses', () => {
    const groups = groupCaptions(applyPlainRules(talk(), {}, 'en'), { maxChars: 12 });
    for (const g of groups) {
      const lines = groupText(g).split('\n');
      expect(lines.length).toBeLessThanOrEqual(2);
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(12);
    }
    // "four." ends a sentence and a 1 s pause follows: the next caption starts with "Five".
    expect(groups.some((g) => g.words[0].text === 'Five')).toBe(true);
    // Captions never overlap and each shows until shortly after its last word.
    for (let i = 1; i < groups.length; i += 1) expect(groups[i].from).toBeGreaterThanOrEqual(groups[i - 1].to);
  });

  it('a break after a comma or at a pause reads better than an even split', () => {
    const ws = [
      { text: 'Hello', start: 0, end: 0.3 },
      { text: 'there,', start: 0.3, end: 0.6 },
      { text: 'my', start: 0.6, end: 0.8 },
      { text: 'old', start: 0.8, end: 1 },
      { text: 'friend', start: 1, end: 1.3 },
    ].map((x) => ({ ...x, stop: x.text.endsWith(',') ? ('clause' as const) : undefined }));
    expect(splitLines(ws, 16, 2)).toEqual([0, 0, 1, 1, 1]);
  });
});

describe('transcripts are saved in the project', () => {
  it('setTranscript keeps one per media file; it saves, reopens, and goes with its media', () => {
    const { ed, run } = setup();
    run({ type: 'setTranscript', transcript: { mediaId: 'm', language: 'en', model: 'small', covered: [[0, 10]], words: packWords(talk()), createdAt: '2026-12-15T00:00:00Z' } });
    run({ type: 'setTranscript', transcript: { mediaId: 'm', language: 'en', model: 'small', covered: [[0, 12]], words: packWords(talk().slice(0, 3)), createdAt: '2026-12-15T00:00:01Z' } });
    expect(ed.doc.transcripts).toHaveLength(1);
    const file = validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));
    expect(file.doc.transcripts![0].words).toHaveLength(3);
    expect(() => validateProjectFile({ ...file, doc: { ...file.doc, transcripts: [{ ...file.doc.transcripts![0], mediaId: 'zz' }] } })).toThrow('transcript is for media');
    // Voice without words is kept with the transcript (a file without it reads as before); a new part replaces its own.
    expect(file.doc.transcripts![0].unheard).toBeUndefined();
    const voiced = validateProjectFile({ ...file, doc: { ...file.doc, transcripts: [{ ...file.doc.transcripts![0], unheard: [[5.4, 7.9]] }] } });
    expect(voiced.doc.transcripts![0].unheard).toEqual([[5.4, 7.9]]);
    expect(() => validateProjectFile({ ...file, doc: { ...file.doc, transcripts: [{ ...file.doc.transcripts![0], unheard: [[5.4]] }] } })).toThrow('[start, end]');
    const old = { mediaId: 'm', language: 'en', model: 'small', covered: [[0, 10]] as [number, number][], words: packWords(talk()), unheard: [[2, 3], [8, 9]] as [number, number][], createdAt: '2026-12-15T00:00:00Z' };
    expect(mergeTranscript(old, { mediaId: 'm', language: 'en', model: 'small', words: [], unheard: [[6, 6.8]], createdAt: '2026-12-15T00:00:02Z', span: [5, 10] }).unheard).toEqual([[2, 3], [6, 6.8]]);
    expect(mergeTranscript(old, { mediaId: 'm', language: 'en', model: 'small', words: [], createdAt: '2026-12-15T00:00:02Z', span: [0, 10] }).unheard).toBeUndefined();
    run({ type: 'deleteClip', clipId: 'v' });
    run({ type: 'removeMedia', mediaId: 'm' });
    expect(ed.doc.transcripts).toBeUndefined();
  });

  it('a transcript covers parts of a file; another part merges in, other settings replace it', () => {
    const a = mergeTranscript(undefined, { mediaId: 'm', language: 'en', model: 'small', words: talk().slice(0, 4), createdAt: '', span: [0, 3] });
    const b = mergeTranscript(a, { mediaId: 'm', language: 'en', model: 'small', words: talk().slice(4), createdAt: '', span: [3, 6] });
    expect(b.covered).toEqual([[0, 6]]);
    expect(b.words).toHaveLength(8);
    expect(uncovered(b.covered, 1, 5)).toEqual([]);
    expect(uncovered([[0, 2]], 1, 5)).toEqual([[2, 5]]);
    expect(usableTranscript({ transcripts: [b] }, 'm', { from: 1, to: 5 }, { model: 'small', language: 'auto', keywords: '' })).toBe(b);
    expect(usableTranscript({ transcripts: [b] }, 'm', { from: 1, to: 5 }, { model: 'best', language: 'auto', keywords: '' })).toBeNull();
    expect(usableTranscript({ transcripts: [b] }, 'm', { from: 1, to: 5 }, { model: 'small', language: 'auto', keywords: 'Cutroom' })).toBeNull();
    const c = mergeTranscript(b, { mediaId: 'm', language: 'en', model: 'best', words: talk().slice(0, 2), createdAt: '', span: [0, 2] });
    expect(c.covered).toEqual([[0, 2]]);
  });
});

describe('captions stick to their footage', () => {
  it('generating: caption clips with word times, on a new Captions track; again replaces them', () => {
    const { ed, run } = setup();
    caption(ed, run);
    const first = caps(ed);
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(first.every((c) => c.editedBy.name === 'You' && c.caption?.clip === 'v')).toBe(true);
    expect(wordSeconds(ed)[0]).toBeCloseTo(1, 1);
    caption(ed, run);
    expect(caps(ed).length).toBe(first.length);
    expect(caps(ed).every((c) => !first.some((f) => f.id === c.id))).toBe(true);
  });

  it('with a range: only the words spoken there', () => {
    const { ed, run } = setup();
    caption(ed, run, { range: { start: 90, end: 300 } });
    expect(wordSeconds(ed).every((s) => s >= 3 - 1e-6)).toBe(true);
    expect(caps(ed).flatMap((c) => captionTokens(c.text!).map((t) => t.pieces[0].text))).toEqual(['Five', 'six', 'seven', 'eight.']);
  });

  it('moving the clip moves its captions; a slip moves them the other way', () => {
    const { ed, run, video } = setup();
    caption(ed, run);
    const before = wordSeconds(ed);
    run({ type: 'moveClip', clipId: 'v', trackId: video, start: 60 });
    expect(wordSeconds(ed)).toEqual(before.map((s) => s + 2));
    run({ type: 'slipClip', clipId: 'v', delta: 15 });
    wordSeconds(ed).forEach((s, i) => expect(s).toBeCloseTo(before[i + (wordSeconds(ed).length - before.length)] + 2 - 0.5, 6));
  });

  it('a trim hides words whose footage is cut away and brings them back when the clip grows', () => {
    const { ed, run } = setup();
    caption(ed, run);
    const n = wordSeconds(ed).length;
    run({ type: 'trimClip', clipId: 'v', edge: 'start', delta: 36 }); // 1.2 s: "One" goes
    expect(wordSeconds(ed).length).toBe(n - 1);
    run({ type: 'trimClip', clipId: 'v', edge: 'start', delta: -36 });
    expect(wordSeconds(ed).length).toBe(n);
    // A caption whose footage is all cut away is hidden with its clip; dragging the trim back brings it back.
    const before = caps(ed).map((c) => [c.id, c.start, c.text]);
    run({ type: 'trimClip', clipId: 'v', edge: 'end', delta: -(300 - 90) });
    expect(caps(ed).every((c) => c.start < 90)).toBe(true);
    expect(ed.doc.clips.find((c) => c.id === 'v')!.hiddenCaptions!.length).toBeGreaterThan(0);
    // It saves and reopens hidden.
    expect(validateProjectFile(JSON.parse(JSON.stringify(ed.toFile()))).doc.clips.find((c) => c.id === 'v')!.hiddenCaptions).toHaveLength(ed.doc.clips.find((c) => c.id === 'v')!.hiddenCaptions!.length);
    run({ type: 'trimClip', clipId: 'v', edge: 'end', delta: 300 - 90 });
    expect(caps(ed).map((c) => [c.id, c.start, c.text])).toEqual(before);
    expect(ed.doc.clips.find((c) => c.id === 'v')!.hiddenCaptions).toBeUndefined();
    // A copy of the clip never takes them; a split hands them to the half they belong to.
    run({ type: 'trimClip', clipId: 'v', edge: 'end', delta: -(300 - 90) });
    run({ type: 'splitClip', clipId: 'v', at: 45, newClipId: 'v2' });
    const v = ed.doc.clips.find((c) => c.id === 'v')!;
    const v2 = ed.doc.clips.find((c) => c.id === 'v2')!;
    expect(v.hiddenCaptions).toBeUndefined();
    expect(v2.hiddenCaptions!.every((h) => h.caption!.clip === 'v2')).toBe(true);
    run({ type: 'trimClip', clipId: 'v2', edge: 'end', delta: 300 - 90 });
    // (The caption the split went through is now two, split between its words.)
    expect(caps(ed).map((c) => c.text).join(' ').replace(/\n/g, ' ')).toBe(before.map((b) => b[2]).join(' ').replace(/\n/g, ' '));
  });

  it('a speed change keeps every word on its picture', () => {
    const { ed, run } = setup();
    caption(ed, run);
    const before = wordSeconds(ed);
    run({ type: 'setClipSpeed', clipId: 'v', speed: 2, ripple: true });
    wordSeconds(ed).forEach((s, i) => expect(Math.abs(s - before[i] / 2)).toBeLessThan(1 / 30 + 1e-9));
  });

  it('a split takes the captions after the cut to the new clip and splits one across it between its words', () => {
    const { ed, run, video } = setup();
    caption(ed, run, { maxChars: 40 });
    const before = wordSeconds(ed);
    run({ type: 'splitClip', clipId: 'v', at: 50, newClipId: 'v2' });
    expect(new Set(caps(ed).map((c) => c.caption!.clip))).toEqual(new Set(['v', 'v2']));
    expect(wordSeconds(ed)).toEqual(before);
    run({ type: 'moveClip', clipId: 'v2', trackId: video, start: 600 });
    const after = wordSeconds(ed);
    expect(after.filter((s) => s >= 20).length).toBeGreaterThan(0);
    expect(after.filter((s) => s < 20).every((s) => s < 50 / 30)).toBe(true);
  });

  it('a ripple delete takes the captions with the clip; a plain delete leaves them, unlinked', () => {
    const a = setup();
    caption(a.ed, a.run);
    a.run({ type: 'rippleDelete', clipIds: ['v'] });
    expect(caps(a.ed)).toHaveLength(0);
    const b = setup();
    caption(b.ed, b.run);
    const n = caps(b.ed).length;
    b.run({ type: 'deleteClip', clipId: 'v' });
    expect(caps(b.ed)).toHaveLength(n);
    expect(caps(b.ed).every((c) => !c.caption && c.words)).toBe(true);
  });

  it('a caption moved by hand keeps its link (that far off); one trimmed by hand is on its own', () => {
    const { ed, run, video } = setup();
    caption(ed, run);
    const c = caps(ed)[0];
    run({ type: 'moveClip', clipId: c.id, trackId: c.trackId, start: c.start + 3 });
    expect(ed.doc.clips.find((x) => x.id === c.id)!.caption!.shift).toBe(3);
    run({ type: 'moveClip', clipId: 'v', trackId: video, start: 30 });
    expect(ed.doc.clips.find((x) => x.id === c.id)!.start).toBe(c.start + 33);
    const d = caps(ed)[1];
    run({ type: 'trimClip', clipId: d.id, edge: 'end', delta: -2 });
    expect(ed.doc.clips.find((x) => x.id === d.id)!.caption).toBeUndefined();
  });

  it('editing the text keeps the word times; splitting a caption divides its words', () => {
    const { ed, run } = setup();
    caption(ed, run, { maxChars: 40 });
    const c = caps(ed)[0];
    const before = c.words!;
    run({ type: 'setClipText', clipId: c.id, text: `${c.text} ~~extra~~ more` });
    const after = ed.doc.clips.find((x) => x.id === c.id)!;
    expect(after.words!.slice(0, before.length)).toEqual(before);
    expect(after.words).toHaveLength(before.length + 2);
    expect(after.caption!.words).toHaveLength(before.length + 2);
    const mid = after.start + after.words![2][0] - after.in;
    run({ type: 'splitClip', clipId: c.id, at: mid, newClipId: 'half' });
    const left = ed.doc.clips.find((x) => x.id === c.id)!;
    const right = ed.doc.clips.find((x) => x.id === 'half')!;
    expect(captionTokens(left.text!)).toHaveLength(2);
    expect(left.words).toHaveLength(2);
    expect(right.words).toHaveLength(after.words!.length - 2);
    expect(right.start).toBeGreaterThanOrEqual(clipEnd(left));
  });

  it('a new frame rate keeps every word on its picture (and a round trip gives the same times)', () => {
    const { ed, run } = setup(30);
    caption(ed, run);
    const before = wordSeconds(ed);
    const file0 = JSON.stringify(caps(ed).map((c) => [c.start, c.in, c.out, c.words]));
    run({ type: 'setSettings', settings: { fps: 60 } });
    wordSeconds(ed).forEach((s, i) => expect(Math.abs(s - before[i])).toBeLessThan(1 / 30));
    run({ type: 'setSettings', settings: { fps: 29.97 } });
    wordSeconds(ed).forEach((s, i) => expect(Math.abs(s - before[i])).toBeLessThan(1 / 29));
    run({ type: 'setSettings', settings: { fps: 30 } });
    expect(JSON.stringify(caps(ed).map((c) => [c.start, c.in, c.out, c.words]))).toBe(file0);
    // It saves and reopens.
    const file = validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())) as ProjectFile);
    expect(file.doc.clips.filter((c) => c.caption)).toHaveLength(caps(ed).length);
  });

  it('a pasted copy elsewhere is on its own (its link holds only where the footage puts it)', () => {
    const { ed, run } = setup();
    caption(ed, run);
    const c = caps(ed)[0];
    const { editedBy: _e, ...body } = c;
    run({ type: 'addClip', clip: { ...body, id: 'copy', start: c.start + 200 } as Omit<Clip, 'editedBy'> });
    expect(ed.doc.clips.find((x) => x.id === 'copy')!.caption).toBeUndefined();
  });

  it('placeCaption: hidden when the footage is gone, shifted by hand', () => {
    const link = { clip: 'v', from: 30, to: 60, words: [[30, 40], [45, 55]] as [number, number][] };
    expect(placeCaption(link, { start: 0, in: 0, out: 300 })).toEqual({ start: 30, in: 0, out: 30, words: [[0, 10], [15, 25]] });
    expect(placeCaption(link, { start: 0, in: 100, out: 300 })).toBeNull();
    expect(placeCaption({ ...link, shift: 5 }, { start: 0, in: 0, out: 300 })!.start).toBe(35);
  });
});

describe('the spoken word at a frame (preview and export ask the same thing)', () => {
  it('words start on their frames; pop-in grows through a small overshoot', () => {
    const clip = { start: 100, in: 0, out: 60, text: 'a b c', words: [[0, 10], [10, 20], [30, 40]] as [number, number][] };
    expect(wordStateAt(clip, 99, 30, false)?.active).toBe(-1);
    expect(wordStateAt(clip, 100, 30, false)?.active).toBe(0);
    expect(wordStateAt(clip, 109, 30, false)?.active).toBe(0);
    expect(wordStateAt(clip, 110, 30, false)?.active).toBe(1);
    // In a pause the last word stays lit.
    expect(wordStateAt(clip, 125, 30, false)?.active).toBe(1);
    expect(wordStateAt(clip, 125, 30, false)?.spoken).toEqual([true, true, false]);
    expect(wordStateAt(clip, 131, 30, true)?.pops).toEqual([[2, 1]]);
    expect(wordStateAt({ ...clip, text: 'a b' }, 110, 30, false)).toBeNull();
    const sizes = [0, 1, 2, 3, 4].map((k) => popScale(k, 4));
    expect(sizes[0]).toBeLessThan(1);
    expect(Math.max(...sizes)).toBeGreaterThan(1);
    expect(sizes[4]).toBe(1);
  });
});

describe('subtitle files', () => {
  it('only the words that show; struck words left out; "f***" kept', () => {
    const srt = buildSrt({
      settings: { fps: 30 },
      tracks: [{ id: 'c', kind: 'captions' }],
      clips: [{ trackId: 'c', mediaId: null, text: 'hidden I said ~~2025~~ 2035 f***', start: 0, in: 10, out: 60, words: [[0, 5], [10, 15], [15, 20], [20, 25], [20, 25], [30, 40]] }],
    });
    expect(srt).toContain('I said 2035 f***');
    expect(srt).not.toContain('hidden');
  });
});
