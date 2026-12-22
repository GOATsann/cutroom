import { useEffect, useMemo, useRef, useState } from 'react';
import { Scissors } from 'lucide-react';
import { PACING_ORDER, checkPacing, cutSoundAsks, pacingFixCommand, type Clip, type CommandBody, type CutSoundAsk, type Doc } from '../../../core';

/**
 * The pacing note in the clip bar: a flash frame, a black flash, text too short to read, a cut
 * nearly on the beat, a repeated shot, a cut mid-word or a sound cut that pops at the selected clip, in
 * one quiet line with its one-click fix (one undo step). The same check Claude gets (core/pacingCheck.ts).
 * The sound either side of a hard cut is read by the main process (a few ms, src/main/cutSound.ts);
 * until it is read, the cut is not flagged.
 */

/** Sound read this session, by ask key (the main process keeps it per file and stamp too). */
const known = new Map<string, Float32Array | null>();
const KNOWN_MAX = 2000;

function remember(key: string, samples: Float32Array | null): void {
  known.delete(key);
  known.set(key, samples);
  while (known.size > KNOWN_MAX) known.delete(known.keys().next().value as string);
}

const sound = (a: CutSoundAsk) => (known.has(a.key) ? known.get(a.key) ?? null : undefined);

/** How long the note waits after an edit before it asks, and how often it asks again while sound is read. */
const SETTLE_MS = 300;
const AGAIN_MS = 1000;
const MAX_TRIES = 10;

export function PacingNote({ doc, clip, onCommand }: { doc: Doc; clip: Clip; onCommand(body: CommandBody): boolean }) {
  // Bumped when sound arrives, so the note is worked out again.
  const [heard, setHeard] = useState(0);
  const asks = useMemo(() => cutSoundAsks(doc, { clipIds: [clip.id] }), [doc, clip]);
  const askKey = asks.map((a) => a.key).join('\n');
  const latest = useRef(asks);
  latest.current = asks;
  useEffect(() => {
    if (!askKey || !window.cutroom?.cutSound) return;
    let stop = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const ask = () => {
      const missing = latest.current.filter((a) => !known.has(a.key));
      if (!missing.length || stop) return;
      tries += 1;
      void window
        .cutroom!.cutSound!(missing, 2000)
        .then((replies) => {
          if (stop) return;
          for (const r of replies) remember(r.key, r.samples);
          if (replies.length) setHeard((n) => n + 1);
          if (tries < MAX_TRIES && latest.current.some((a) => !known.has(a.key))) timer = setTimeout(ask, AGAIN_MS);
        })
        .catch(() => undefined);
    };
    timer = setTimeout(ask, SETTLE_MS);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [askKey]);
  const issues = useMemo(() => checkPacing(doc, { clipIds: [clip.id], sound }).sort((a, b) => PACING_ORDER.indexOf(a.kind) - PACING_ORDER.indexOf(b.kind)), [doc, clip, heard]);
  const first = issues[0];
  if (!first) return null;
  const more = issues.length > 1 ? ` (and ${issues.length - 1} more)` : '';
  return (
    <span className="cb-safe-note cb-pacing-note" data-testid="pacing-note" data-kind={first.kind} role="status" title={`${first.message}${more}.`}>
      <Scissors size={14} strokeWidth={1.75} aria-hidden />
      <span className="ellipsis">{first.note}</span>
      {first.fix && (
        <button type="button" className="link-btn" data-testid="pacing-fix" title={first.fix.label} onClick={() => onCommand(pacingFixCommand(first.fix!))}>
          {first.fix.label}
        </button>
      )}
    </span>
  );
}
