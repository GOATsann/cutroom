import { describe, expect, it } from 'vitest';
import { captionTokens, type Editor, type TranscriptWord } from '../../src/core';
import { ScriptSession, type CaptionHost, type MediaHost, type ScriptCommit } from '../../src/api/session';
import { captionAiEdits, captionRulesPrompt, parseCaptionEdits } from '../../src/agent/captionAi';
import { createMockSdk } from '../../src/agent/chatMock';
import { AGENT, media, newProjectEditor, run } from './helpers';

/** generateCaptions for agents (the same job and captions as the sheet), and the Claude rules pass. */

const VIEW = { playhead: 0, selection: [], marks: { in: 60, out: 180 } };

const WORDS: TranscriptWord[] = ['Hello', 'world.', 'AI', 'is', 'here', 'with', '25', 'fucking', 'apples.'].map((text, i) => ({ text, start: 0.5 + i * 0.5, end: 0.9 + i * 0.5 }));

function project(): Editor {
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  return ed;
}

/** A host that "transcribes" at once (or stays running), counting its runs. */
function host(state: 'done' | 'running' = 'done') {
  const calls: { from: number; to: number; language: string; keywords: string }[] = [];
  const captions: CaptionHost = {
    async transcribe(_path, from, to, language, keywords) {
      calls.push({ from, to, language, keywords });
      if (state === 'running') return { state: 'running', progress: 0.4 };
      return { state: 'done', result: { language: 'en', words: WORDS.filter((w) => w.start >= from - 0.05 && w.start < to) }, model: 'small' };
    },
    model: () => 'small',
    async ai(words) {
      return new Map(words.map((w, i) => [i, w] as [number, string]).filter(([, w]) => w === 'AI').map(([i]) => [i, 'artificial intelligence']));
    },
  };
  const mh: MediaHost = { captions, probe: async () => media('x').probe, derive: async () => { throw new Error('no'); }, importFile: async () => { throw new Error('no'); } };
  return { mh, calls };
}

function commit(ed: Editor, c: ScriptCommit | null) {
  if (!c) throw new Error('nothing to commit');
  return ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
}

describe('generateCaptions (agents)', () => {
  it('names voice that has no words, in one line, also from the saved transcript', async () => {
    const ed = project();
    const { mh } = host();
    const quiet = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    expect(await quiet.call('generateCaptions', [{}])).not.toHaveProperty('note');
    const heard = mh.captions!.transcribe;
    mh.captions!.transcribe = async (...a) => {
      const r = await heard(...a);
      return r.state === 'done' ? { ...r, result: { ...r.result, unheard: [[6.42, 7.79], [16.02, 17.01]] as [number, number][] } } : r;
    };
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    const r = (await s.call('generateCaptions', [{}])) as { status: string; note?: string };
    expect(r.note).toBe('voice without words in "m1.mp4" (file time): 6.4–7.8 s; listen or look there');
    commit(ed, s.finish());
    expect(ed.doc.transcripts?.[0].unheard).toEqual([[6.42, 7.79]]);
    // Again (no speech-to-text runs): the note comes from the project. A range away from it has none.
    const s2 = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    expect(((await s2.call('generateCaptions', [{ style: 'Pop' }])) as { note?: string }).note).toBe(r.note);
    const s3 = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    expect(await s3.call('generateCaptions', [{ range: 'marked' }])).not.toHaveProperty('note');
  });

  it('makes the same captions as the sheet, under the agent name, with the rules; the transcript is saved', async () => {
    const ed = project();
    const { mh, calls } = host();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    const r = (await s.call('generateCaptions', [{ rules: { fillers: true, numbers: true, censor: true, acronyms: true }, keywords: ['Cutroom', 'Kokoro'], style: 'Pop' }])) as { status: string; captions: { id: string; text: string; words: number[][]; captionOf: string }[] };
    expect(r.status).toBe('done');
    expect(calls[0].keywords).toBe('Cutroom, Kokoro');
    const text = r.captions.map((c) => c.text.replace(/\n/g, ' ')).join(' ');
    expect(text).toContain('artificial intelligence');
    expect(text).toContain('twenty-five');
    expect(text).toContain('f******');
    expect(r.captions.every((c) => c.captionOf === 'c1' && c.words.length === captionTokens(c.text).length)).toBe(true);
    const entry = commit(ed, s.finish('Added captions'));
    expect(entry.author.name).toBe('Claude');
    expect(ed.doc.transcripts?.[0].words).toHaveLength(WORDS.length);
    expect(ed.doc.clips.filter((c) => c.caption).every((c) => c.editedBy.kind === 'agent' && c.style?.pop)).toBe(true);
    // Again with other rules: the saved transcript is used (no speech-to-text) and the captions replaced.
    const s2 = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    await s2.call('generateCaptions', [{ rules: { punctuation: true }, keywords: 'Cutroom, Kokoro' }]);
    expect(calls).toHaveLength(1);
    commit(ed, s2.finish());
    expect(ed.doc.clips.filter((c) => c.caption).map((c) => c.text).join(' ')).not.toContain('.');
  });

  it('while speech-to-text runs it says so and changes nothing; a range only covers that time', async () => {
    const ed = project();
    const busy = host('running');
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, busy.mh);
    expect(await s.call('generateCaptions', [{}])).toMatchObject({ status: 'transcribing', progress: 0.4 });
    expect(s.finish()).toBeNull();
    const { mh, calls } = host();
    const s2 = new ScriptSession(ed.toFile(), VIEW, AGENT, mh);
    const r = (await s2.call('generateCaptions', [{ range: 'marked' }])) as { captions: { start: number; end: number }[] };
    expect(calls[0].from).toBeCloseTo(2, 6);
    expect(calls[0].to).toBeCloseTo(6, 6);
    expect(r.captions.every((c) => c.start >= 60 && c.end <= 180)).toBe(true);
  });

  it('refuses clearly: no app, no speech, a bad language', async () => {
    const ed = project();
    await expect(new ScriptSession(ed.toFile(), VIEW, AGENT, null).call('generateCaptions', [{}])).rejects.toThrow('need the Cutroom app open');
    const { mh } = host();
    await expect(new ScriptSession(ed.toFile(), VIEW, AGENT, mh).call('generateCaptions', [{ language: 'english' }])).rejects.toThrow('language must be');
    const empty = newProjectEditor();
    await expect(new ScriptSession(empty.toFile(), VIEW, AGENT, mh).call('generateCaptions', [{}])).rejects.toThrow('No clip on the timeline has speech');
  });
});

describe('the Claude rules pass (text only, ids kept)', () => {
  it('asks for the changes with the words as data, and keeps only ids that were sent', async () => {
    const prompt = captionRulesPrompt([{ id: 0, text: 'AI' }, { id: 1, text: 'Привет' }], { latin: true, acronyms: true }, 'en');
    expect(prompt).toContain('Write in Latin letters');
    expect(prompt).toContain('Expand acronyms');
    expect(prompt).toContain('0\tAI');
    const edits = parseCaptionEdits('Sure: {"words":[{"id":0,"text":"artificial intelligence"},{"id":9,"text":"x"},{"id":1,"text":"Privet\\u202e"}]}', new Set([0, 1]));
    expect([...edits]).toEqual([[0, 'artificial intelligence'], [1, 'Privet']]);
    expect(parseCaptionEdits('no json here', new Set([0])).size).toBe(0);
  });

  it('runs through the chat backend with no tools (the mock in tests)', async () => {
    const calls: { options: Record<string, unknown> }[] = [];
    const sdk = createMockSdk(calls as never);
    const edits = await captionAiEdits(['AI', 'is', 'Привет'], { latin: true, acronyms: true }, { sdk, model: 'claude-opus-5-5', cwd: '/tmp', language: 'en' });
    expect([...edits]).toEqual([[0, 'artificial intelligence'], [2, 'Privet']]);
    expect(calls[0].options).toMatchObject({ tools: [], allowedTools: [], maxTurns: 1, settingSources: [] });
  });
});
