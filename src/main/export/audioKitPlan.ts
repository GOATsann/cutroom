/**
 * The audio kit in the export: bleeps, the bleep tone and the ducking envelope as ffmpeg
 * gain expressions, built from the same core functions the preview reads (core/audioKit.ts:
 * bleepSpans, duckEnvelope, envelopeExpr), so both apply the same gain at every moment.
 */
import { BLEEP_TONE_GAIN, BLEEP_TONE_HZ, bleepSpans, envelopeExpr, type Clip, type Envelope } from '../../core';

/** What the job prepares for the audio kit. */
export interface AudioKitInputs {
  /** Ducking envelopes by track id (core duckEnvelopes, from the voice detection of the voice files). */
  envelopes: ReadonlyMap<string, Envelope>;
  /** Enhance voice: the processed copy of each media file (by media id), the one the preview plays. */
  enhanced: ReadonlyMap<string, string>;
}

const num = (x: number) => String(Number(x.toFixed(6)));

/**
 * The audio kit's factors for one clip's sound over timeline frames [a, b), as parts of the clip's
 * volume expression, with T the (continuous) timeline frame expression:
 * - `duck`: the track's ducking envelope (null: none here);
 * - `mutes`: one factor per bleep that touches [a, b) (0 inside it);
 * - `toneGate`: 1 inside a tone bleep, else 0 (null: no tone here).
 */
export function kitGainParts(clip: Clip, fps: number, T: string, a: number, b: number, kit: AudioKitInputs | undefined): { duck: string | null; mutes: string[]; toneGate: string | null } {
  const duck = kit ? envelopeExpr(kit.envelopes.get(clip.trackId), T, a, b) : null;
  const spans = bleepSpans(clip, fps).filter((s) => s.to > a && s.from < b);
  const inside = (s: { from: number; to: number }) => `gte(${T}\\,${num(s.from)})*lt(${T}\\,${num(s.to)})`;
  const tones = spans.filter((s) => s.tone);
  return {
    duck,
    mutes: spans.map((s) => `(1-${inside(s)})`),
    toneGate: tones.length ? `(${tones.map(inside).join('+')})` : null,
  };
}

/**
 * The bleep tone for one clip's part of a segment: a sine as long as the part, at the clip's own gain
 * (`gain`, the clip's volume parts without the bleep mutes) times BLEEP_TONE_GAIN, only inside tone bleeps.
 */
export function toneSource(seconds: string, sampleRate: number, gate: string, gain: readonly string[]): string[] {
  return [
    // (aevalsrc: a full-scale sine; ffmpeg's `sine` source is at 1/8.)
    `aevalsrc=exprs='sin(2*PI*${BLEEP_TONE_HZ}*t)':s=${sampleRate}:d=${seconds}`,
    `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`,
    'asetnsamples=n=64',
    `volume='max(0\\,${BLEEP_TONE_GAIN}*${gate}*${gain.join('*')})':eval=frame`,
  ];
}
