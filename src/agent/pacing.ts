import { checkPacing, cutSoundAsks, shortTime, type CutSoundAsk, type Doc, type PacingKind, type PacingOptions } from '../core';

/**
 * The pacing and cut checks for agents (core/pacingCheck.ts): flash frames, black flashes,
 * text too short to read, cuts nearly on the beat, a shot used twice in a row, cuts mid-word and
 * sound cuts that pop. run_script lists those about the clips it changed, render_preview those in its range.
 */

export interface PacingIssueInfo {
  kind: PacingKind;
  clip: string;
  other?: string;
  at: number;
  time: string;
  message: string;
  /** The person last edited this clip: ask before changing it. */
  byPerson?: true;
  fix?: { label: string; call: string };
}

export interface PacingReport {
  issues: PacingIssueInfo[];
  /** Findings past the first MAX_LISTED. */
  more?: number;
  note: string;
}

const MAX_LISTED = 30;

export const PACING_NOTE =
  'Cut and pacing problems. Fix each (fix.call does it in one step) unless it is on purpose: a fast montage, or a choice the person made (byPerson: ask first). Talking-head cuts follow the speech, not the beat.';

/** Where the sound either side of a cut comes from (the app's or the headless server's ffmpeg reader). */
export interface CutSoundSource {
  /** The samples by ask key, waiting at most `waitMs` for ones not read yet (they are left out); null: can't be read. */
  samples(asks: readonly CutSoundAsk[], waitMs: number): Promise<Map<string, Float32Array | null>>;
}

/** How long the pacing report waits for the sound at its cuts. */
export const CUT_SOUND_WAIT_MS = 3000;

export async function pacingReportFor(doc: Doc, opts: PacingOptions, sound?: CutSoundSource): Promise<PacingReport | null> {
  const asks = sound ? cutSoundAsks(doc, opts) : [];
  const read = asks.length && sound ? await sound.samples(asks, CUT_SOUND_WAIT_MS).catch(() => new Map<string, Float32Array | null>()) : null;
  const all = checkPacing(doc, { ...opts, ...(read ? { sound: (a) => read.get(a.key) } : {}) });
  if (!all.length) return null;
  const fps = doc.settings.fps;
  const issues = all.slice(0, MAX_LISTED).map((i): PacingIssueInfo => {
    const clip = doc.clips.find((c) => c.id === i.clipId);
    return {
      kind: i.kind,
      clip: i.clipId,
      ...(i.otherClipId ? { other: i.otherClipId } : {}),
      at: i.at,
      time: shortTime(i.at, fps),
      message: i.message,
      ...(clip?.editedBy?.kind === 'user' ? { byPerson: true as const } : {}),
      ...(i.fix ? { fix: { label: i.fix.label, call: i.fix.call } } : {}),
    };
  });
  return { issues, ...(all.length > MAX_LISTED ? { more: all.length - MAX_LISTED } : {}), note: PACING_NOTE };
}
