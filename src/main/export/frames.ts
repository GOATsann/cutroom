import { fpsArg, framesToSeconds } from '../../core';

/** Seconds as ffmpeg reads them (microseconds, the precision of -ss). */
export function seconds(s: number): string {
  return Math.max(0, s).toFixed(6);
}

/**
 * Read source frames [from, to) of a file (counted at the project rate `fps`) as a stream whose
 * frame j is source frame from + j, picking the same picture the preview shows for each.
 *
 * The preview shows source frame n by seeking to the middle of that frame, (n + 0.5) / fps, and
 * showing the last picture that starts at or before it. Here:
 *   - the input is opened a little earlier (-ss) and read from the key frame before that point
 *     (-noaccurate_seek), so the picture wanted is always decoded, also when it started long before:
 *     a screen recording where nothing moves can go many seconds without a new picture, and with the
 *     pictures before -ss thrown away a cut inside such a stretch came out black or too early;
 *   - the seek point is added back to every picture's time, so times are the file's own again
 *     (a seek that lands just after a frame edge can no longer shift which picture is counted
 *     first, which made the export one frame late at 29.97, 59.94 and 23.976 fps);
 *   - the fps filter, at the exact rate (60000/1001, not 59.94), puts each picture on the frame
 *     whose middle it starts before, which is the preview's rule (pictures are moved 1 µs earlier
 *     so one that starts exactly on a middle counts there, as the preview's "at or before" does);
 *   - trim keeps exactly frames from to to - 1 by their time (start_pts/end_pts at the frame rate),
 *     never by counting from wherever decoding happened to start. It also ends the reading: a -t on
 *     the input would count from that key frame and stop too early.
 */
export function readFrames(from: number, to: number, fps: number, shiftSec = 0): { input: string[]; filters: string[]; end: number } {
  // A whole number of seconds: ffmpeg takes the seek off every time in the file's own time units
  // (1/12288 s, 1/30000 s...), and whole seconds are exact in all of them, so nothing is rounded.
  const s0 = Math.max(0, Math.floor(framesToSeconds(from, fps)) - 1);
  const ss = String(s0);
  return {
    // Where the reading ends in the file, in seconds (a render machine gets only the used part).
    end: framesToSeconds(to + 2, fps),
    // (a segment of the file, whose own times are the file's minus shiftSec, is opened at the
    // same moment; the pictures keep the file's times, so the same frames are picked.)
    input: ['-noaccurate_seek', '-ss', shiftSec ? seconds(s0 - shiftSec) : ss],
    filters: ['settb=AVTB', `setpts='PTS+round(${ss}/TB)-1'`, `fps=${fpsArg(fps)}`, `trim=start_pts=${from}:end_pts=${to}`, 'setpts=PTS-STARTPTS'],
  };
}
