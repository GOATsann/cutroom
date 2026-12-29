import { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, MessageSquareText } from 'lucide-react';
import { cleanFeedback, feedbackReady, MAX_FEEDBACK, type FeedbackReport } from '../../../shared/feedback';
import { FEEDBACK } from '../strings';
import { Button } from './ui';

interface Kept {
  report: FeedbackReport;
  state: 'draft' | 'filled' | 'copied' | 'dropped';
}

/** What the person did with each report, by the call that wrote it: closing the panel or opening the chat again loses no text. */
const kept = new Map<string, Kept>();

/** The call's own id: a card in a chat that was opened again has another id around it. */
const callId = (card: string) => /toolu_\w+/.exec(card)?.[0] ?? card;

/** The report in write_feedback's answer (its first line; Claude Code can add lines after it), or null. */
export function reportOf(result: string | undefined): FeedbackReport | null {
  try {
    const v = JSON.parse((result ?? '').split('\n', 1)[0]) as { ok?: unknown; report?: unknown };
    const report = v.ok === true ? cleanFeedback(v.report) : null;
    return report && feedbackReady(report) ? report : null;
  } catch {
    return null;
  }
}

/** A report about Cutroom that Claude wrote: the person reads it, changes it, and opens it on GitHub, where they post it. */
export function FeedbackCard({ id: card, state, result, onNotice }: { id: string; state: 'running' | 'done' | 'error'; result?: string; onNotice(text: string): void }) {
  const id = callId(card);
  const written = state === 'done' ? reportOf(result) : null;
  const [now, setNow] = useState<Kept | null>(() => kept.get(id) ?? null);
  const [editing, setEditing] = useState<FeedbackReport | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const field = useId();
  const open = editing !== null;
  useEffect(() => {
    if (open) first.current?.focus();
  }, [open]);

  if (!written) {
    const failed = state !== 'running';
    return (
      <div className={`tool-card ${state}${failed ? ' failed' : ''}`} data-testid="feedback-card" data-state={failed ? 'error' : 'running'}>
        <div className="tool-head">
          {failed ? <CircleAlert size={14} strokeWidth={1.75} className="tool-icon failed" aria-hidden /> : <MessageSquareText size={14} strokeWidth={1.75} className="tool-icon running" aria-hidden />}
          <span className="tool-label">{failed ? FEEDBACK.failed : FEEDBACK.writing}</span>
        </div>
      </div>
    );
  }

  const cur = now ?? { report: written, state: 'draft' as const };
  const keep = (next: Partial<Kept>) => {
    const v = { ...cur, ...next };
    kept.set(id, v);
    setNow(v);
  };
  const openForm = async () => {
    setBusy(true);
    try {
      const how = await window.cutroom.feedbackOpen(cur.report);
      if (how) keep({ state: how });
    } catch {
      onNotice(FEEDBACK.notOpened);
    } finally {
      setBusy(false);
    }
  };

  if (cur.state === 'dropped') {
    return (
      <div className="tool-card done" data-testid="feedback-card" data-state="dropped">
        <div className="tool-head">
          <span className="tool-label fg3">{FEEDBACK.dropped}</span>
          <Button size="sm" onClick={() => keep({ state: 'draft' })} testId="feedback-back">
            {FEEDBACK.back}
          </Button>
        </div>
      </div>
    );
  }

  const { report } = cur;
  return (
    <section className="approval-card waiting feedback-card" aria-label={FEEDBACK.title} data-testid="feedback-card" data-state={open ? 'editing' : cur.state}>
      <div className="approval-head">
        <MessageSquareText size={14} strokeWidth={1.75} aria-hidden />
        <span className="approval-title">{FEEDBACK.title}</span>
      </div>
      {editing ? (
        <form
          id={field}
          className="feedback-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!feedbackReady(editing)) return;
            keep({ report: cleanFeedback(editing), state: 'draft' });
            setEditing(null);
          }}
          onKeyDown={(e) => {
            // Escape leaves the text as it was; it must not reach the editor behind the chat.
            if (e.key === 'Escape') {
              e.stopPropagation();
              setEditing(null);
            }
          }}
        >
          <label>
            <span className="fg3">{FEEDBACK.fields.title}</span>
            <input ref={first} className="input" value={editing.title} maxLength={MAX_FEEDBACK.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} data-testid="feedback-title-input" />
          </label>
          <label>
            <span className="fg3">{FEEDBACK.fields.happened}</span>
            <textarea className="input" rows={6} value={editing.happened} maxLength={MAX_FEEDBACK.happened} onChange={(e) => setEditing({ ...editing, happened: e.target.value })} data-testid="feedback-happened-input" />
          </label>
          <label>
            <span className="fg3">{FEEDBACK.fields.wanted}</span>
            <textarea className="input" rows={3} value={editing.wanted} maxLength={MAX_FEEDBACK.wanted} onChange={(e) => setEditing({ ...editing, wanted: e.target.value })} data-testid="feedback-wanted-input" />
          </label>
        </form>
      ) : (
        <div className="feedback-text" data-testid="feedback-text">
          <b>{report.title}</b>
          <p>{report.happened}</p>
          {report.wanted && (
            <>
              <span className="fg3">{FEEDBACK.wanted}</span>
              <p>{report.wanted}</p>
            </>
          )}
        </div>
      )}
      <div className="approval-state fg3" data-testid="feedback-about">
        {report.about}. {FEEDBACK.public}
      </div>
      {cur.state !== 'draft' && !editing && (
        <div role="status" data-testid="feedback-opened">
          {cur.state === 'copied' ? FEEDBACK.pasted : FEEDBACK.opened}
        </div>
      )}
      <div className="feedback-actions">
        {editing ? (
          <>
            <Button size="sm" variant="primary" disabled={!feedbackReady(editing)} onClick={() => (document.getElementById(field) as HTMLFormElement | null)?.requestSubmit()} testId="feedback-done">
              {FEEDBACK.done}
            </Button>
            <Button size="sm" onClick={() => setEditing(null)} testId="feedback-cancel">
              {FEEDBACK.cancel}
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" variant={cur.state === 'draft' ? 'primary' : 'secondary'} disabled={busy} label={FEEDBACK.openTip} onClick={() => void openForm()} testId="feedback-open">
              {FEEDBACK.open}
            </Button>
            <Button size="sm" onClick={() => setEditing(report)} testId="feedback-edit">
              {FEEDBACK.edit}
            </Button>
            <Button size="sm" onClick={() => void window.cutroom.feedbackCopy(report).then(() => onNotice(FEEDBACK.copied))} testId="feedback-copy">
              {FEEDBACK.copy}
            </Button>
            {cur.state === 'draft' && (
              <Button size="sm" onClick={() => keep({ state: 'dropped' })} testId="feedback-drop">
                {FEEDBACK.drop}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
