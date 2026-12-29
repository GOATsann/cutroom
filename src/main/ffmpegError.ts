/**
 * What ffmpeg said went wrong, for the "ffmpeg failed: ..." text of an export, a preview, a frame
 * of look_at_footage and a media operation. One function, so every place says it the same way.
 *
 * The end of ffmpeg's output is not the cause. A graphics driver prints while it starts and stops
 * (MoltenVK under libplacebo: "[mvk-info] Destroyed VkDevice ..." are the last lines of every run
 * on a Mac), and after an error ffmpeg adds what followed from it ("Nothing was written into output
 * file ..."). The cause is a line that is neither: the first such line, or the last ones.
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

/** Colour codes a terminal reads ("ESC [ 31 m"). */
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
/**
 * Characters that are not text: the C0 and C1 controls, and the marks that change the direction
 * text is drawn in. The text goes to a person's screen and to an agent, and a file name in it is
 * whatever the file's maker chose.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const isAftermath = (line: string): boolean => {
  const said = line.replace(/^(?:\[[^\]]*\]\s*)+/, '');
  return AFTERMATH.some((re) => re.test(said));
};

/**
 * The lines that say what went wrong, as one short text. Driver chatter is left out, each line
 * once, without ffmpeg's memory addresses ("[fc#0 @ 0x13c00c000]" reads "[fc#0]") and without
 * control characters.
 *
 * Which lines: the first real error line and the two after it. A long run can print errors it got
 * over long before the one that stopped it (a damaged file: hundreds of "error while decoding",
 * then "No space left on device"), and a driver's error need not be fatal, so when the last real
 * error lines come later than that, the text is the first line, "...", and the last two. When
 * ffmpeg only said what followed from the error, that is given; '' when it said nothing.
 */
export function ffmpegErrorText(stderr: string, max = 600): string {
  const clean = (l: string) => l.replace(ANSI, '').replace(CONTROL, '').trim().replace(/ @ 0x[0-9a-f]+\]/gi, ']');
  const lines = [...new Set(withoutChatter(stderr.split(/\r\n|\n|\r/)).map(clean))].filter((l) => l);
  const cause = Math.max(0, lines.findIndex((l) => !isAftermath(l)));
  const real: number[] = [];
  for (let i = lines.length - 1; i > cause && real.length < 2; i -= 1) if (!isAftermath(lines[i])) real.unshift(i);
  if (!real.length || real[real.length - 1] <= cause + 2) return lines.slice(cause, cause + 3).join(' ').slice(0, max);
  // The end must show: the first line gets at most a third of the room.
  const end = real.map((i) => lines[i]).join(' ');
  const first = lines[cause].slice(0, Math.max(40, Math.min(Math.floor(max / 3), max - end.length - 5)));
  return `${first} ... ${end}`.slice(0, max);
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
    this.part = (lines.pop() ?? '').slice(0, this.keep);
    for (const line of lines) {
      if (CHATTER.test(line)) this.chatter = true;
      else if (this.chatter && /^\s/.test(line)) continue;
      else {
        this.chatter = false;
        if (!line.trim()) continue;
        // (One line never takes more than the room: a line can be megabytes long.)
        const kept = line.length > this.keep ? line.slice(0, this.keep) : line;
        if (this.head.length < this.keep) this.head += `${kept}\n`;
        else this.tail = `${this.tail}${kept}\n`.slice(-this.keep);
      }
    }
  }

  /** What was kept, for ffmpegErrorText. */
  text(): string {
    return `${this.head}${this.tail}${this.part}`;
  }
}
