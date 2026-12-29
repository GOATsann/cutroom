/**
 * Auto captions in the editor: from the sheet's choices to ONE undo step. For each
 * clip with speech (a track, or one clip; only the part under the range when one is marked) it
 * uses the transcript saved in the project when it covers that part with the same model, language
 * and keywords, else it asks the main process for speech-to-text (whisper.cpp on this computer,
 * a background job with progress). Then the Claude rules (when on), then the plain rules, the
 * line builder and the captions (core/captions.ts), planned on a scratch copy so several clips
 * share one Captions track. The agents' generateCaptions does the same in src/api/session.ts.
 */
import {
  AutoCaptionError,
  applyCommand,
  applyWordEdits,
  captionWindow,
  mergeTranscript,
  nextTrackName,
  newId,
  planAutoCaptions,
  speechClips,
  usableTranscript,
  wordsInWindow,
  MAX_AI_WORDS,
  type CaptionRules,
  type CommandBody,
  type Doc,
  type TextStyle,
  type Transcript,
  type TranscriptWord,
} from '../../core';

export interface AutoCaptionChoices {
  /** A track (every clip with speech on it) or one clip. */
  source: { trackId?: string; clipId?: string };
  range: { start: number; end: number } | null;
  /** "auto" or a language code. */
  language: string;
  keywords: string[];
  rules: CaptionRules;
  style: TextStyle | null;
  maxChars: number;
  lines: 1 | 2;
}

export interface AutoCaptionBridge {
  sttStatus(): Promise<{ model: string }>;
  sttTranscribe(job: string, path: string, from: number, to: number, language: string, keywords: string): Promise<{ language: string; words: TranscriptWord[]; unheard?: [number, number][]; model: string }>;
  captionAi(words: string[], rules: { latin?: boolean; acronyms?: boolean }, language: string): Promise<[number, string][]>;
}

export type AutoPhase = 'waiting' | 'preparing' | 'transcribing' | 'rules';

export class AutoCaptionStopped extends Error {}

const SCRATCH = { commandId: 'plan', author: { kind: 'user' as const, name: 'You' }, timestamp: '' };

/** The keywords as whisper's spelling hint. */
export const keywordPrompt = (keywords: readonly string[]) => keywords.map((k) => k.trim()).filter(Boolean).join(', ').slice(0, 400);

export async function makeAutoCaptions(
  getDoc: () => Doc,
  o: AutoCaptionChoices,
  bridge: AutoCaptionBridge,
  job: string,
  progress: (phase: AutoPhase, value: number) => void,
  signal: AbortSignal,
): Promise<{ body: CommandBody; count: number; language: string }> {
  const start = getDoc();
  const leads = speechClips(start, o.source).filter((c) => captionWindow(start, c, o.range));
  if (!leads.length) throw new AutoCaptionError(o.range ? 'The range is not on a clip with speech. Mark a range over the speech, or clear the range.' : 'No clip here has speech to caption.');
  const keywords = keywordPrompt(o.keywords);
  const { model } = await bridge.sttStatus();
  // Speech-to-text where the project has no transcript for that part yet; progress weighed by length.
  const heard = new Map<string, Transcript>();
  const todo = leads.map((lead) => ({ lead, w: captionWindow(start, lead, o.range)!, media: start.media.find((m) => m.id === lead.mediaId)! }));
  const total = todo.reduce((n, t) => n + (t.w.to - t.w.from), 0) || 1;
  let done = 0;
  for (const [i, t] of todo.entries()) {
    if (signal.aborted) throw new AutoCaptionStopped('Stopped.');
    const have = heard.get(t.media.id) ?? start.transcripts?.find((x) => x.mediaId === t.media.id);
    const span = t.w.to - t.w.from;
    if (!usableTranscript({ transcripts: have ? [have] : [] }, t.media.id, t.w, { model, language: o.language, keywords })) {
      const id = `${job}-${i}`;
      const off = window.cutroom?.onSttProgress((p) => {
        if (p.job !== id) return;
        progress(p.phase, p.phase === 'transcribing' ? (done + p.value * span) / total : p.value);
      });
      try {
        const r = await bridge.sttTranscribe(id, t.media.path, t.w.from, t.w.to, o.language, keywords);
        heard.set(t.media.id, mergeTranscript(have, { mediaId: t.media.id, language: r.language, model: r.model, ...(keywords ? { keywords } : {}), words: r.words, ...(r.unheard?.length ? { unheard: r.unheard } : {}), createdAt: new Date().toISOString(), span: [t.w.from, t.w.to] }));
      } catch (e) {
        if (signal.aborted) throw new AutoCaptionStopped('Stopped.');
        throw e;
      } finally {
        off?.();
      }
    }
    done += span;
  }
  if (signal.aborted) throw new AutoCaptionStopped('Stopped.');
  // Plan on the project as it is now (it may have changed meanwhile), on a scratch copy.
  let doc = getDoc();
  const commands: CommandBody[] = [];
  const push = (body: CommandBody) => {
    doc = applyCommand(doc, body, SCRATCH);
    commands.push(body);
  };
  for (const t of heard.values()) push({ type: 'setTranscript', transcript: t });
  let count = 0;
  let language = o.language;
  const ai = o.rules.latin || o.rules.acronyms;
  for (const { lead, media } of todo) {
    if (!doc.clips.some((c) => c.id === lead.id)) continue;
    const t = doc.transcripts?.find((x) => x.mediaId === media.id);
    if (!t) continue;
    language = t.language;
    // Only the words of this clip's part (or the range on it): the same window agents use.
    let words = wordsInWindow(t, captionWindow(doc, doc.clips.find((c) => c.id === lead.id)!, o.range));
    if (ai) {
      progress('rules', 0);
      if (words.length > MAX_AI_WORDS) throw new AutoCaptionError(`The Claude rules take at most ${MAX_AI_WORDS.toLocaleString('en-US')} words at once. Mark a range, or turn those rules off.`);
      // Each word keeps its id, so its time can't drift.
      const edits = new Map(await bridge.captionAi(words.map((x) => x.text), { latin: o.rules.latin, acronyms: o.rules.acronyms }, t.language));
      if (signal.aborted) throw new AutoCaptionStopped('Stopped.');
      words = applyWordEdits(words, edits);
    }
    let plan;
    try {
      plan = planAutoCaptions(doc, { leadId: lead.id, words, language: t.language, rules: o.rules, keywords: o.keywords, maxChars: o.maxChars, maxLines: o.lines, style: o.style, range: o.range, newId: (k) => newId(k), trackName: nextTrackName(doc.tracks, 'captions') });
    } catch (e) {
      // A clip with no words in the range is skipped when other clips have some.
      if (e instanceof AutoCaptionError && todo.length > 1) continue;
      throw e;
    }
    for (const id of plan.remove) push({ type: 'deleteClip', clipId: id });
    if (plan.track) push({ type: 'addTrack', track: { id: plan.track.id, name: plan.track.name, kind: 'captions', autoName: true }, index: 0 });
    for (const clip of plan.clips) push({ type: 'addClip', clip });
    count += plan.clips.length;
  }
  if (!count) throw new AutoCaptionError(o.range ? 'No speech was found in the range.' : 'No speech was found.');
  const names = [...new Set(todo.map((t) => t.media.name))];
  const label = names.length === 1 ? `Added auto captions to "${names[0]}"` : `Added auto captions to ${names.length} clips`;
  return { body: { type: 'batch', label, commands }, count, language };
}
