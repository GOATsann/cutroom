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
 * every other player, in either order. The sound is the first stream this ffmpeg can decode
 * (ffprobe.ts pickSoundStream).
 *
 * ffmpeg's own choice is not that, and not one thing: "[0:a]" in a filter graph and "0:a:0" are the
 * first stream, but a run that names none ("-vn ...") takes the stream with the most channels, a
 * stream flagged as the default before the others. So for a file with two or more sound streams
 * every reader names the stream, the first one too; a file with one stream is read with the
 * arguments it always had.
 */

/** The codec of each audio stream of a file, in the file's order (null when it cannot be read). */
function audioCodecs(path: string): Promise<{ codec_name?: string }[] | null> {
  return probeSlot(
    () =>
      new Promise((resolve) => {
        const ffprobe = findTool('ffprobe');
        if (!ffprobe || !isAbsolute(path)) return resolve(null);
        const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-print_format', 'json', `file:${path}`];
        // (The same room for the answer as probeFile gives: a file can list very many streams.)
        execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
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

/** A file's sound: which stream, and whether the file has more than one (the stream is then named in every run). */
export interface SoundChoice {
  stream: number;
  many: boolean;
}

const FIRST: SoundChoice = { stream: 0, many: false };
/** Answers kept, by path and file identity (the newest few hundred files). */
const known = new Map<string, Promise<SoundChoice>>();
const KEPT = 500;
/**
 * A file ffprobe could not read is not asked again for this long (by path and file identity): the
 * sound at the cuts asks once per window, dozens of times for one file. Short, because the file may
 * only be busy (still being copied, a drive waking up).
 */
export const SOUND_STREAM_RETRY_MS = 15_000;
const unread = new Map<string, number>();
onToolsChanged(() => {
  known.clear();
  unread.clear();
});

/**
 * The sound of a file (pickSoundStream), asked of ffprobe once per file and file identity: `stamp`
 * is the identity when the caller has it (size and modified time, as for hdrInfo), else the file is
 * stat'ed here. Only a sure answer is kept: a file that could not be read is the first stream for
 * SOUND_STREAM_RETRY_MS and is then asked again, and a choice made while ffmpeg did not say what it
 * can decode is asked again with the next call.
 */
export async function soundChoice(path: string, stamp?: string): Promise<SoundChoice> {
  if (!isAbsolute(path)) return FIRST;
  const id = stamp || (await stat(path).then((s) => `${s.size}-${s.mtimeMs}`, () => ''));
  const key = `${path}|${id}`;
  let job = known.get(key);
  if (!job) {
    const until = unread.get(key);
    if (until !== undefined) {
      if (Date.now() < until) return FIRST;
      unread.delete(key);
    }
    let sure = true;
    const mine = (async (): Promise<SoundChoice> => {
      const streams = await audioCodecs(path);
      if (!streams) {
        sure = false;
        unread.set(key, Date.now() + SOUND_STREAM_RETRY_MS);
        while (unread.size > KEPT) unread.delete(unread.keys().next().value as string);
        return FIRST;
      }
      // One stream: there is nothing to choose.
      if (streams.length < 2) return FIRST;
      const decoders = await audioDecoders();
      if (!decoders) sure = false;
      return { stream: pickSoundStream(streams, decoders), many: true };
    })();
    void mine.then(() => {
      if (!sure && known.get(key) === mine) known.delete(key);
    });
    job = mine;
    known.set(key, job);
    while (known.size > KEPT) known.delete(known.keys().next().value as string);
  }
  return job;
}

/** The sound stream of a file, counted among its audio streams (0 is the first; soundChoice). */
export async function soundStreamOf(path: string, stamp?: string): Promise<number> {
  return (await soundChoice(path, stamp)).stream;
}

/** The sound stream to name in a filter graph or a map: undefined for a file with one stream (nothing is named, as always). */
export async function namedSoundStream(path: string, stamp?: string): Promise<number | undefined> {
  const c = await soundChoice(path, stamp);
  return c.many ? c.stream : undefined;
}

/**
 * The output option that picks a file's sound for an ffmpeg run that reads input 0 and names no
 * stream ("-vn ..."): "-map 0:a:N" for a file with two or more sound streams (N = 0 too: left to
 * itself ffmpeg takes the stream with the most channels, which can be the one it cannot decode),
 * nothing for a file with one (the run is then exactly as it always was).
 */
export async function soundMap(path: string, stamp?: string): Promise<string[]> {
  const stream = await namedSoundStream(path, stamp);
  return stream === undefined ? [] : ['-map', `0:a:${stream}`];
}
