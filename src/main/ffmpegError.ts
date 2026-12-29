/**
 * What ffmpeg said went wrong, for the "ffmpeg failed: ..." text of an export, a preview, a frame
 * of look_at_footage and a media operation. One function, so every place says it the same way.
 *
 * The end of ffmpeg's output is not the cause. A graphics driver prints while it starts and stops
 * (MoltenVK under libplacebo: "[mvk-info] Destroyed VkDevice ..." are the last lines of every run
 * on a Mac), and after an error ffmpeg adds what followed from it ("Nothing was written into output
 * file ..."). The cause is the first line that is neither.
 */

/** Lines a graphics driver prints (MoltenVK's notes and warnings; its errors are kept). */
const CHATTER = /^\[mvk-(?:info|warn|debug|trace)\]/;

/** What ffmpeg prints after the error that stopped it: true, but never the cause. */
const AFTERMATH: readonly RegExp[] = [
  /Nothing was written into output file/,
  /Terminating thread with error/,
  /Task finished with error/,
  /^Conversion failed!?$/,
  /^Error opening output files?\b/,
  /^Error binding filtergraph inputs\/outputs/,
  /^Error while filtering: /,
];

/** The lines of ffmpeg's output without the driver's (its notes run on over indented lines). */
function withoutChatter(lines: readonly string[]): string[] {
  const out: string[] = [];
  let chatter = false;
  for (const line of lines) {
    if (CHATTER.test(line)) chatter = true;
    else if (chatter && /^\s/.test(line)) continue;
    else {
      chatter = false;
      if (line.trim()) out.push(line);
    }
  }
  return out;
}

/**
 * The lines that say what went wrong, as one short text: the first real error line and the two
 * after it. Driver chatter is left out, each line once, without ffmpeg's memory addresses
 * ("[fc#0 @ 0x13c00c000]" reads "[fc#0]"). When ffmpeg only said what followed from the error,
 * that is given; '' when it said nothing.
 */
export function ffmpegErrorText(stderr: string, max = 600): string {
  const lines = [...new Set(withoutChatter(stderr.split(/\r\n|\n|\r/)).map((l) => l.trim().replace(/ @ 0x[0-9a-f]+\]/gi, ']')))];
  const cause = lines.findIndex((l) => !AFTERMATH.some((re) => re.test(l.replace(/^(?:\[[^\]]*\]\s*)+/, ''))));
  return lines.slice(Math.max(0, cause), Math.max(0, cause) + 3).join(' ').slice(0, max);
}

/**
 * Keeps ffmpeg's error output while it runs, in little memory: the driver's lines are dropped as
 * they come (a failed run on a Mac starts with 6,000 characters of them, which pushed the cause
 * out of a short buffer), then the start is kept (the cause is the first error) and the end.
 */
export class FfmpegStderr {
  private head = '';
  private tail = '';
  private part = '';
  private chatter = false;
  constructor(private readonly keep = 4000) {}

  add(chunk: Buffer | string): void {
    const lines = (this.part + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).split('\n');
    // The last piece is a line still being written.
    this.part = (lines.pop() ?? '').slice(-this.keep);
    for (const line of lines) {
      if (CHATTER.test(line)) this.chatter = true;
      else if (this.chatter && /^\s/.test(line)) continue;
      else {
        this.chatter = false;
        if (!line.trim()) continue;
        if (this.head.length < this.keep) this.head += `${line}\n`;
        else this.tail = `${this.tail}${line}\n`.slice(-this.keep);
      }
    }
  }

  /** What was kept, for ffmpegErrorText. */
  text(): string {
    return `${this.head}${this.tail}${this.part}`;
  }
}
