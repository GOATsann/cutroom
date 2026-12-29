import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { FORMAT_WHITELIST, findTool, onToolsChanged, probeSlot } from './ffprobe';

/**
 * Which of a file's sound streams the export reads.
 *
 * A file can hold more than one. A phone that records spatial audio writes two: Apple's positional
 * codec (apple_apac, four channels), which ffmpeg has no decoder for, and a stereo AAC copy for
 * every other player, in either order. "The file's sound" ("[0:a]" in a filter graph) is the first
 * stream, so a clip whose first one is the positional stream stopped the whole export ("Decoding
 * requested, but no decoder found"). The sound is the first stream this ffmpeg can decode.
 */

/** The audio codecs in `ffmpeg -codecs` that have a decoder (a line reads " DEA.L. aac   AAC (...)"). */
export function parseAudioDecoders(codecs: string): Set<string> {
  const out = new Set<string>();
  for (const line of codecs.split('\n')) {
    const m = /^\s*D[E.]A[I.][L.][S.]\s+(\S+)/.exec(line);
    if (m) out.add(m[1]);
  }
  return out;
}

const asked = new Map<string, Promise<ReadonlySet<string> | null>>();
onToolsChanged(() => asked.clear());

/** The audio codecs this ffmpeg can decode, asked once per ffmpeg; null when it does not say. */
export function audioDecoders(ffmpeg: string | null = findTool('ffmpeg')): Promise<ReadonlySet<string> | null> {
  if (!ffmpeg) return Promise.resolve(null);
  let known = asked.get(ffmpeg);
  if (!known) {
    known = new Promise((resolve) => {
      execFile(ffmpeg, ['-hide_banner', '-v', 'error', '-codecs'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        const found = err ? null : parseAudioDecoders(stdout);
        resolve(found?.size ? found : null);
      });
    });
    asked.set(ffmpeg, known);
  }
  return known;
}

/**
 * The sound stream to read, counted among the file's audio streams: the first one with a decoder.
 * 0 (the first) when every stream can be decoded, when none can (ffmpeg then names the codec in
 * its error), and when the decoders are not known.
 */
export function pickSoundStream(streams: readonly { codec_name?: string }[], decoders: ReadonlySet<string> | null): number {
  if (!decoders) return 0;
  const first = streams.findIndex((s) => s.codec_name !== undefined && decoders.has(s.codec_name));
  return Math.max(0, first);
}

/** The codec of each audio stream of a file, in the file's order (empty when it cannot be read). */
function audioCodecs(path: string): Promise<{ codec_name?: string }[]> {
  return probeSlot(
    () =>
      new Promise((resolve) => {
        const ffprobe = findTool('ffprobe');
        if (!ffprobe || !isAbsolute(path)) return resolve([]);
        const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-print_format', 'json', `file:${path}`];
        execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout) => {
          if (err) return resolve([]);
          try {
            resolve((JSON.parse(stdout) as { streams?: { codec_name?: string }[] }).streams ?? []);
          } catch {
            resolve([]);
          }
        });
      }),
  );
}

/** The sound stream of a file (pickSoundStream), as ffprobe and this ffmpeg read it now. */
export async function soundStreamOf(path: string): Promise<number> {
  const streams = await audioCodecs(path);
  // One stream: there is nothing to choose.
  if (streams.length < 2) return 0;
  return pickSoundStream(streams, await audioDecoders());
}
