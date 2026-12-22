import { CommandError, secondsToFrames } from '../core';

/**
 * Times in the API: a number is frames; strings are "2.5s", "75f",
 * "MM:SS(.fff)", "HH:MM:SS(.fff)" or "HH:MM:SS:FF". Fractions of a frame
 * round to the nearest frame. `signed` allows a leading minus (for slips).
 */
export function toFrames(value: unknown, fps: number, what = 'time', options: { signed?: boolean } = {}): number {
  const fail = (): never => {
    throw new CommandError(`${what} must be frames (a number) or a time like "2.5s", "75f", "01:02.5" or "00:01:02:15" (got ${JSON.stringify(value)?.slice(0, 40)}).`);
  };
  let frames: number;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail();
    frames = Math.round(value);
  } else if (typeof value === 'string') {
    const raw = value.trim();
    const neg = raw.startsWith('-');
    if (neg && !options.signed) fail();
    const s = neg ? raw.slice(1).trim() : raw;
    let m: RegExpExecArray | null;
    if ((m = /^(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?$/i.exec(s))) frames = Math.round(secondsToFrames(Number(m[1]), fps));
    else if ((m = /^(\d+)\s*f(?:rames?)?$/i.exec(s))) frames = Number(m[1]);
    else if ((m = /^(\d+):(\d{1,2}):(\d{1,2}):(\d{1,3})$/.exec(s))) {
      if (Number(m[4]) >= Math.ceil(fps)) fail();
      frames = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * Math.max(1, Math.round(fps)) + Number(m[4]);
    } else if ((m = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s))) frames = Math.round(secondsToFrames(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]), fps));
    else if ((m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(s))) frames = Math.round(secondsToFrames(Number(m[1]) * 60 + Number(m[2]), fps));
    else if ((m = /^\d+$/.exec(s))) frames = Number(m[0]);
    else return fail();
    if (neg) frames = -frames;
  } else {
    return fail();
  }
  if (!options.signed && frames < 0) fail();
  if (Math.abs(frames) > 100_000_000) throw new CommandError(`${what} is too far (more than 100,000,000 frames).`);
  return frames;
}
