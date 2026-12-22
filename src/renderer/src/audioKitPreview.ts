/**
 * The audio kit in the preview: asks the main process for the voice detection of every
 * voice track's files and for the Enhance voice copies, builds the ducking envelopes with the core's
 * duckEnvelopes (the export builds them from the same detection), and hands both to the engine.
 */
import { useEffect, useMemo, useState } from 'react';
import { duckEnvelopes, voiceMediaIds, type Doc, type Envelope } from '../../core';

/** The engine's audio kit input (HtmlVideoEngine.setAudioKit). */
interface KitEngine {
  setAudioKit?(d: { envelopes: ReadonlyMap<string, Envelope>; enhanced: ReadonlyMap<string, string> }): void;
}

/** A failed request (null) is asked again after this long. */
const RETRY_MS = 10_000;

export function useAudioKitPreview(doc: Doc, engine: object): { enhancing: number; findingSpeech: number; enhanced: ReadonlyMap<string, string> } {
  const bridge = typeof window !== 'undefined' ? window.cutroom?.audioKit : undefined;
  // Voice detection by media path (null: could not be read), and Enhance voice copies by media path.
  const [speech, setSpeech] = useState<ReadonlyMap<string, [number, number][] | null>>(new Map());
  const [copies, setCopies] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [asked] = useState(() => ({ speech: new Set<string>(), copies: new Set<string>() }));
  // Bumped when a failed request may be asked again.
  const [retry, setRetry] = useState(0);
  const again = (set: Set<string>, path: string) =>
    window.setTimeout(() => {
      set.delete(path);
      setRetry((n) => n + 1);
    }, RETRY_MS);

  const voicePaths = useMemo(() => voiceMediaIds(doc).flatMap((id) => doc.media.find((m) => m.id === id)?.path ?? []), [doc]);
  const enhancePaths = useMemo(() => [...new Set(doc.clips.filter((c) => c.audioKit?.enhance && c.mediaId).flatMap((c) => doc.media.find((m) => m.id === c.mediaId)?.path ?? []))], [doc]);

  useEffect(() => {
    if (!bridge) return;
    for (const path of voicePaths) {
      if (asked.speech.has(path)) continue;
      asked.speech.add(path);
      void bridge
        .speech(path)
        .catch(() => null)
        .then((spans) => {
          setSpeech((m) => new Map(m).set(path, spans));
          if (!spans) again(asked.speech, path);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, voicePaths, asked, retry]);

  useEffect(() => {
    if (!bridge) return;
    for (const path of enhancePaths) {
      if (asked.copies.has(path)) continue;
      asked.copies.add(path);
      void bridge
        .enhanced(path)
        .catch(() => null)
        .then((copy) => {
          setCopies((m) => new Map(m).set(path, copy));
          if (!copy) again(asked.copies, path);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, enhancePaths, asked, retry]);

  const envelopes = useMemo(() => {
    const byId = new Map<string, [number, number][]>();
    for (const m of doc.media) {
      const s = speech.get(m.path);
      if (s) byId.set(m.id, s);
    }
    return duckEnvelopes(doc, byId);
  }, [doc, speech]);

  const enhanced = useMemo(() => new Map([...copies].filter((e): e is [string, string] => Boolean(e[1]))), [copies]);

  useEffect(() => {
    (engine as KitEngine).setAudioKit?.({ envelopes, enhanced });
  }, [engine, envelopes, enhanced]);

  // Still working: not answered yet, or failed and waiting to be asked again.
  // (The Enhance voice copies by media path also feed the sped-up preview copies' sound: App.tsx.)
  return { enhancing: enhancePaths.filter((p) => !copies.get(p)).length, findingSpeech: voicePaths.filter((p) => !speech.get(p)).length, enhanced };
}
