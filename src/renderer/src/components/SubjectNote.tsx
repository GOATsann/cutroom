import { useEffect, useMemo, useRef, useState } from 'react';
import { ScanFace } from 'lucide-react';
import { checkSubjects, clearSpot, subjectAsks, type Clip, type CommandBody, type Doc, type FaceAsk, type FaceBox } from '../../../core';

/**
 * The "covers the subject" note in the clip bar: when the selected caption, title, sticker or
 * picture-in-picture sits over a face in the footage under it, a quiet line says so ("Covers a face at
 * 0:03"), with "Move to a clear spot" (one undo step) when there is one. The same check Claude gets after
 * its edits (core/subjectCheck.ts). The faces are found in the background by the main process
 * (src/main/subject/); nothing here waits on them: until they are found, nothing shows.
 */

export const SUBJECT_NOTE = {
  move: 'Move to a clear spot',
  moveHint: 'Moves it to the nearest place clear of faces, the safe zones and other text (one undo step).',
  hint: (note: string) => `${note}. Text over a face hides the person; move it to an empty part of the picture.`,
};

/** Faces found this session, by ask key (the main process keeps them per file and stamp too). */
const known = new Map<string, FaceBox[] | null>();
const KNOWN_MAX = 3000;

function remember(key: string, faces: FaceBox[] | null): void {
  known.delete(key);
  known.set(key, faces);
  while (known.size > KNOWN_MAX) known.delete(known.keys().next().value as string);
}

const lookup = (a: FaceAsk) => (known.has(a.key) ? known.get(a.key) ?? [] : undefined);

/** How long the note waits after an edit before it asks, and how often it asks again while frames are read. */
const SETTLE_MS = 350;
const AGAIN_MS = 1500;
const MAX_TRIES = 20;

export function SubjectNote({ doc, clip, onCommand }: { doc: Doc; clip: Clip; onCommand(body: CommandBody): boolean }) {
  // Bumped when new faces arrive, so the note is worked out again.
  const [found, setFound] = useState(0);
  const asks = useMemo(() => subjectAsks(doc, { clipIds: [clip.id] }), [doc, clip]);
  const askKey = asks.map((a) => a.key).join('\n');
  const latest = useRef(asks);
  latest.current = asks;
  useEffect(() => {
    if (!askKey || !window.cutroom?.subjectFaces) return;
    let stop = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const ask = () => {
      const missing = latest.current.filter((a) => !known.has(a.key));
      if (!missing.length || stop) return;
      tries += 1;
      void window.cutroom!
        .subjectFaces!(missing, 4000)
        .then((replies) => {
          if (stop) return;
          for (const r of replies) remember(r.key, r.faces);
          if (replies.length) setFound((n) => n + 1);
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
  const issue = useMemo(() => (askKey ? checkSubjects(doc, lookup, { clipIds: [clip.id] }).issues[0] ?? null : null), [doc, clip, askKey, found]);
  const spot = useMemo(() => (issue ? clearSpot(doc, clip.id, lookup) : null), [doc, clip, issue]);
  if (!issue) return null;
  return (
    <span className="cb-safe-note cb-subject-note" data-testid="subject-note" role="status" title={SUBJECT_NOTE.hint(issue.note)}>
      <ScanFace size={14} strokeWidth={1.75} aria-hidden />
      <span className="ellipsis">{issue.note}</span>
      {spot && (
        <button type="button" className="link-btn" data-testid="subject-move" title={SUBJECT_NOTE.moveHint} onClick={() => onCommand({ type: 'setClipFrame', clipId: clip.id, transform: spot.transform })}>
          {SUBJECT_NOTE.move}
        </button>
      )}
    </span>
  );
}
