import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { FORMAT_WHITELIST, audioDecoders, findTool, onToolsChanged, pickSoundStream, probeSlot } from './ffprobe';

export { audioDecoders, parseAudioDecoders, pickSoundStream } from './ffprobe';

/**
 * Which of a file's sound streams Cutroom reads: everywhere a clip's sound is decoded (the export,
 * the waveform, speech-to-text, beats, lining up by sound, the sound at a cut, Enhance voice, media
 * operations, the copies for speed and for the preview).
 *
 * A file can hold more than one. A phone that records spatial audio writes two: Apple's positional
 * codec (apple_apac, four channels), which ffmpeg has no decoder for, and a stereo AAC copy for
 * every other player, in either order. ffmpeg's own choice ("[0:a]" in a filter graph, "0:a:0", or
 * no choice at all) is the first or the default stream, so a clip whose first one is the
 * positional stream stopped every one of those readers ("Decoding requested, but no decoder
 * found"). The sound is the first stream this ffmpeg can decode (ffprobe.ts pickSoundStream).
 */

/** The codec of each audio stream of a file, in the file's order (null when it cannot be read). */
function audioCodecs(path: string): Promise<{ codec_name?: string }[] | null> {
  return probeSlot(
    () =>
      new Promise((resolve) => {
        const ffprobe = findTool('ffprobe');
        if (!ffprobe || !isAbsolute(path)) return resolve(null);
        const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-print_format', 'json', `file:${path}`];
        execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout) => {
          if (err) return resolve(null);
          try {
            resolve((JSON.parse(stdout) as { streams?: { codec_name?: string }[] }).streams ?? []);
          } catch {
            resolve(null);
          }
        });
      }),
  );
}

/** Answers kept, by path and file identity (the newest few hundred files). */
const known = new Map<string, Promise<number>>();
const KEPT = 500;
onToolsChanged(() => known.clear());

/**
 * The sound stream of a file, counted among its audio streams (0 is the first; pickSoundStream).
 * Asked of ffprobe once per file and file identity: `stamp` is the identity when the caller has it
 * (size and modified time, as for hdrInfo), else the file is stat'ed here. A file that could not be
 * read is 0 and is asked again next time.
 */
export async function soundStreamOf(path: string, stamp?: string): Promise<number> {
  if (!isAbsolute(path)) return 0;
  const id = stamp || (await stat(path).then((s) => `${s.size}-${s.mtimeMs}`, () => ''));
  const key = `${path}|${id}`;
  let job = known.get(key);
  if (!job) {
    let read = true;
    const mine = (async () => {
      const streams = await audioCodecs(path);
      read = streams !== null;
      // One stream: there is nothing to choose.
      return !streams || streams.length < 2 ? 0 : pickSoundStream(streams, await audioDecoders());
    })();
    // (A file that could not be read is not kept.)
    void mine.then(() => {
      if (!read && known.get(key) === mine) known.delete(key);
    });
    job = mine;
    known.set(key, job);
    while (known.size > KEPT) known.delete(known.keys().next().value as string);
  }
  return job;
}

/**
 * The output option that picks a file's sound for an ffmpeg run that reads input 0 and names no
 * stream ("-vn ..."): nothing for the first stream (the run is then exactly as it always was),
 * "-map 0:a:N" for a later one.
 */
export async function soundMap(path: string, stamp?: string): Promise<string[]> {
  const stream = await soundStreamOf(path, stamp);
  return stream > 0 ? ['-map', `0:a:${stream}`] : [];
}
