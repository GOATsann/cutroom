import { useState } from 'react';
import { X } from 'lucide-react';
import { CAPTION_LIMITS, CAPTION_PRESETS, TEXT_PRESETS, houseText, clipLength, formatTimecode, speechClips, speechTracks, type CaptionRules, type Doc, type RuleKey, type TextStyle } from '../../../core';
import { AUTO, LANGUAGES } from '../strings';
import { SubPage } from './SheetPages';
import { Row, Segmented, SheetSlider } from './ToolSheets';
import { Button } from './ui';
import type { SttStatusMessage } from '../../../shared/api';
import type { AutoPhase } from '../autoCaptions';

/** Speech-to-text getting ready, in the words the sheet and Settings share. */
export function setupLine(st: SttStatusMessage): string {
  return st.phase === 'model' ? AUTO.downloading(Math.round(st.progress * 100)) : AUTO.settingUp;
}

/** What the sheet remembers while Cutroom is open (the source is worked out from the project). */
export interface AutoChoices {
  source: { trackId?: string; clipId?: string } | null;
  language: string;
  keywords: string[];
  rules: CaptionRules;
  /** A preset name, or null for the default caption look. */
  preset: string;
  maxChars: number;
  lines: 1 | 2;
}

export const DEFAULT_AUTO_CHOICES: AutoChoices = { source: null, language: 'auto', keywords: [], rules: {}, preset: 'Highlight', maxChars: 24, lines: 2 };

const PLAIN_RULES: readonly RuleKey[] = ['fillers', 'punctuation', 'censor', 'numbers'];
const AI_RULE_KEYS: readonly RuleKey[] = ['latin', 'acronyms'];

/** The name of the caption style a project's template gives: first in the Style page, and the default there. */
export const TEMPLATE_PRESET = 'Template';

/**
 * The looks the Style page offers: the template's caption style first (a project made from a
 * template), then the word-timing looks, then the caption looks, then saved ones.
 */
export function autoPresets(saved: readonly { name: string; style: TextStyle }[], doc?: Pick<Doc, 'kit'>): { name: string; style: TextStyle }[] {
  const house = doc ? houseText(doc, 'captions').style : undefined;
  const all = [...(house ? [[TEMPLATE_PRESET, house] as const] : []), ...Object.entries(CAPTION_PRESETS), ...Object.entries(TEXT_PRESETS).filter(([n]) => n !== 'Title' && !(n in CAPTION_PRESETS))].map(([name, style]) => ({ name, style }));
  for (const p of saved) if (!all.some((x) => x.name === p.name)) all.push(p);
  return all;
}

/** The source the sheet uses: the one chosen while it still has speech, else the one track with speech (or the first). */
export function effectiveSource(doc: Doc, chosen: AutoChoices['source']): { trackId?: string; clipId?: string } | null {
  if (chosen?.clipId && speechClips(doc, { clipId: chosen.clipId }).length) return chosen;
  if (chosen?.trackId && speechClips(doc, { trackId: chosen.trackId }).length) return chosen;
  const tracks = speechTracks(doc);
  // The lowest video track first (V1, where the talk usually is), else the first audio track.
  const video = [...tracks].reverse().find((id) => doc.tracks.find((t) => t.id === id)?.kind === 'video');
  const id = video ?? tracks[0];
  return id ? { trackId: id } : null;
}

export function AutoCaptionsSheet({
  doc,
  choices,
  onChoices,
  saved,
  range,
  claudeReady,
  stt,
  onRetrySetup,
  running,
  onGenerate,
  onCancel,
}: {
  doc: Doc;
  choices: AutoChoices;
  onChoices(c: AutoChoices): void;
  saved: readonly { name: string; style: TextStyle }[];
  /** The marked range, as it reads ("0:04–0:09"), when one is marked. */
  range: string | null;
  /** Claude is set up (the two Claude rules work); null while unknown. */
  claudeReady: boolean | null;
  stt: SttStatusMessage | null;
  onRetrySetup(): void;
  running: { phase: AutoPhase; value: number } | null;
  onGenerate(): void;
  onCancel(): void;
}) {
  const set = (patch: Partial<AutoChoices>) => onChoices({ ...choices, ...patch });
  const source = effectiveSource(doc, choices.source);
  const tracks = speechTracks(doc);
  const trackName = (id: string) => doc.tracks.find((t) => t.id === id)?.name ?? '';
  const clipName = (id: string) => {
    const c = doc.clips.find((x) => x.id === id);
    return c ? doc.media.find((m) => m.id === c.mediaId)?.name ?? '' : '';
  };
  const sourceLabel = source?.clipId ? clipName(source.clipId) : source?.trackId ? trackName(source.trackId) : '';
  const options = tracks.flatMap((t) => [{ key: `t:${t}`, trackId: t }, ...speechClips(doc, { trackId: t }).map((c) => ({ key: `c:${c.id}`, clipId: c.id, trackId: t }))]);
  const canPick = options.length > 2;
  const presets = autoPresets(saved, doc);
  const ruleCount = [...PLAIN_RULES, ...AI_RULE_KEYS].filter((k) => choices.rules[k] && (!AI_RULE_KEYS.includes(k) || claudeReady !== false)).length;
  const [keyword, setKeyword] = useState('');
  const addKeyword = () => {
    const k = keyword.replace(/[,\n]+/g, ' ').trim().slice(0, 60);
    if (!k || choices.keywords.includes(k) || choices.keywords.length >= 40) return;
    set({ keywords: [...choices.keywords, k] });
    setKeyword('');
  };
  const langName = choices.language === 'auto' ? AUTO.autoDetect : LANGUAGES.find((l) => l.code === choices.language)?.name ?? choices.language;
  const fps = doc.settings.fps;
  const pct = running ? Math.round(running.value * 100) : 0;
  const busyLabel = !running
    ? ''
    : running.phase === 'preparing'
      ? running.value > 0
        ? AUTO.downloading(pct)
        : AUTO.settingUp
      : running.phase === 'transcribing'
        ? AUTO.transcribing(pct)
        : running.phase === 'rules'
          ? AUTO.rulesRunning
          : AUTO.waiting;
  return (
    <>
      {range && (
        <p className="sheet-part" data-testid="auto-range">
          {AUTO.rangeLine(range)}
        </p>
      )}
      {!source && <p className="sheet-line" data-testid="auto-no-speech">{AUTO.noSpeech}</p>}
      <SubPage id="auto-from" title={AUTO.from} value={sourceLabel} testId="auto-from" disabled={!canPick || Boolean(running)}>
        <div className="sheet-choices" role="radiogroup" aria-label={AUTO.from}>
          {options.map((o) => {
            const on = 'clipId' in o && o.clipId ? source?.clipId === o.clipId : !source?.clipId && source?.trackId === o.trackId;
            const clip = 'clipId' in o && o.clipId ? doc.clips.find((c) => c.id === o.clipId) : undefined;
            return (
              <button
                key={o.key}
                type="button"
                role="radio"
                aria-checked={on}
                className={`sheet-choice${on ? ' on' : ''}${clip ? ' auto-source-clip' : ''}`}
                data-testid={`auto-from-${clip ? clip.id : o.trackId}`}
                onClick={() => set({ source: clip ? { clipId: clip.id } : { trackId: o.trackId } })}
              >
                <span className="radio-dot" aria-hidden />
                <span className="ellipsis">{clip ? clipName(clip.id) : trackName(o.trackId)}</span>
                {clip && <span className="sheet-link-value mono">{`${formatTimecode(clip.start, fps).slice(3, 8)} · ${(clipLength(clip) / fps).toFixed(1)} s`}</span>}
              </button>
            );
          })}
        </div>
      </SubPage>
      <SubPage id="auto-language" title={AUTO.language} value={langName} testId="auto-language" disabled={Boolean(running)}>
        <div className="sheet-choices" role="radiogroup" aria-label={AUTO.language}>
          {[{ code: 'auto', name: AUTO.autoDetect }, ...LANGUAGES].map((l) => (
            <button key={l.code} type="button" role="radio" aria-checked={choices.language === l.code} className={`sheet-choice${choices.language === l.code ? ' on' : ''}`} data-testid={`auto-language-${l.code}`} onClick={() => set({ language: l.code })}>
              <span className="radio-dot" aria-hidden />
              {l.name}
            </button>
          ))}
        </div>
      </SubPage>
      <SubPage id="auto-style" title={AUTO.style} value={choices.preset} testId="auto-style" disabled={Boolean(running)}>
        <div className="look-chips" role="radiogroup" aria-label={AUTO.style} data-testid="auto-presets" data-value={choices.preset}>
          {presets.map((p) => (
            <button key={p.name} type="button" role="radio" aria-checked={choices.preset === p.name} className={`look-chip${choices.preset === p.name ? ' on' : ''}`} data-testid={`auto-preset-${p.name.replace(/\s+/g, '-')}`} onClick={() => set({ preset: p.name })}>
              {p.name}
            </button>
          ))}
        </div>
        <SheetSlider label={AUTO.charsPerLine} min={CAPTION_LIMITS.minChars} max={48} step={1} value={choices.maxChars} format={(v) => String(Math.round(v))} testId="auto-chars" onCommit={(v) => set({ maxChars: Math.round(v) })} />
        <Row label={AUTO.lines}>
          <Segmented<1 | 2> label={AUTO.lines} testId="auto-lines" value={choices.lines} onChange={(lines) => set({ lines })} options={[{ value: 1, label: '1' }, { value: 2, label: '2' }]} />
        </Row>
      </SubPage>
      <SubPage
        id="auto-controls"
        title={AUTO.controls}
        value={[ruleCount ? AUTO.rulesOn(ruleCount) : '', choices.keywords.length ? AUTO.keywordsOn(choices.keywords.length) : ''].filter(Boolean).join(' · ') || AUTO.rulesOn(0)}
        testId="auto-controls"
        disabled={Boolean(running)}
      >
        <span className="sheet-sub">{AUTO.keywords}</span>
        <div className="keyword-add">
          <input
            className="input grow"
            placeholder={AUTO.keywordPlaceholder}
            aria-label={AUTO.keywords}
            data-testid="auto-keyword-input"
            value={keyword}
            maxLength={60}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ',') {
                e.preventDefault();
                addKeyword();
              }
            }}
          />
          <Button size="sm" variant="secondary" testId="auto-keyword-add" disabled={!keyword.trim()} onClick={addKeyword}>
            {AUTO.addKeyword}
          </Button>
        </div>
        {choices.keywords.length > 0 && (
          <div className="keyword-chips" data-testid="auto-keywords">
            {choices.keywords.map((k) => (
              <span key={k} className="keyword-chip" data-testid="auto-keyword">
                <span className="ellipsis">{k}</span>
                <button type="button" className="chip-x" aria-label={AUTO.removeKeyword(k)} title={AUTO.removeKeyword(k)} onClick={() => set({ keywords: choices.keywords.filter((x) => x !== k) })}>
                  <X size={12} strokeWidth={2} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}
        <span className="sheet-sub">{AUTO.rules}</span>
        <div className="rule-list" role="group" aria-label={AUTO.rules}>
          {[...PLAIN_RULES, ...AI_RULE_KEYS].map((k) => {
            const ai = AI_RULE_KEYS.includes(k);
            const off = ai && claudeReady === false;
            return (
              <label key={k} className={`rule-row${off ? ' disabled' : ''}`} title={off ? AUTO.needsClaudeTip : undefined}>
                <input type="checkbox" checked={Boolean(choices.rules[k]) && !off} disabled={off} data-testid={`auto-rule-${k}`} onChange={(e) => set({ rules: { ...choices.rules, [k]: e.target.checked } })} />
                <span className="grow">{AUTO.rule[k]}</span>
                {off && (
                  <span className="needs-claude" data-testid={`auto-rule-${k}-needs`}>
                    {AUTO.needsClaude}
                  </span>
                )}
              </label>
            );
          })}
        </div>
      </SubPage>
      {stt?.state === 'failed' && !running && (
        <div className="auto-setup" data-testid="auto-setup-problem">
          <p className="sheet-error">{stt.problem}</p>
          <Button size="sm" variant="secondary" testId="auto-setup-retry" onClick={onRetrySetup}>
            {AUTO.setupTry}
          </Button>
        </div>
      )}
      {stt?.state === 'preparing' && !running && (
        <p className="sheet-line" data-testid="auto-setup-progress">
          {setupLine(stt)}
        </p>
      )}
      {running ? (
        <div className="auto-progress" data-testid="auto-progress" data-phase={running.phase}>
          <div className="auto-progress-head">
            <span className="grow tabular" data-testid="auto-progress-label">
              {busyLabel}
            </span>
            <Button size="sm" variant="secondary" testId="auto-cancel" onClick={onCancel}>
              {AUTO.cancel}
            </Button>
          </div>
          <div className="auto-bar" role="progressbar" aria-label={busyLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={running.phase === 'waiting' || running.phase === 'rules' ? undefined : pct}>
            <div style={{ width: `${running.phase === 'waiting' || running.phase === 'rules' ? 100 : Math.max(2, pct)}%` }} className={running.phase === 'waiting' || running.phase === 'rules' ? 'indeterminate' : ''} />
          </div>
        </div>
      ) : (
        <Button variant="primary" className="sheet-action" testId="auto-generate" disabled={!source} onClick={onGenerate}>
          {AUTO.generate}
        </Button>
      )}
    </>
  );
}
