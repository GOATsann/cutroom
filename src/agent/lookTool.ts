import { z } from 'zod';
import { CommandError } from '../core';
import { LOOK_DEFAULT_FRAMES, LOOK_MAX_CUTS, LOOK_MAX_FRAMES, LOOK_TIMELINE_FRAMES, LOOK_TIMELINE_MAX_FRAMES, type LookRequest, type LookResult } from './footage';
import { CUT_SIDE_TILES } from './footageSheet';
import type { ToolDef, ToolResult } from './tools';

/**
 * look_at_footage: the one tool an agent sees footage with. Read-only. The model picks how close
 * to look, as a person does: the whole file or timeline, a short range, one frame.
 */

/** The answer's text stays far under what read_project may take (projectText.ts), so text and pictures together fit an agent's limit for one tool result. */
export const MAX_LOOK_CHARS = 12_000;

const MAX_NOTES = 8;
const MAX_NOTE_CHARS = 400;

const timeArg = z.union([z.number(), z.string().max(40)]);

const seconds = (v: number) => (v >= 10 ? `${Math.round(v)} s` : v >= 1 ? `${Math.round(v * 10) / 10} s` : `${Math.round(v * 100) / 100} s`);

/** The answer as text: what is shown, which time the times are, each frame's time and words, and how to go on. */
export function lookText(r: LookResult, max = MAX_LOOK_CHARS): string {
  const count = r.pictures.reduce((n, p) => n + p.frames.length, 0);
  const ref = r.media ? `media: ${JSON.stringify(r.media.id)}` : `timeline: ${JSON.stringify(r.timeline!.id)}`;
  const first = r.pictures[0]?.frames[0]?.at ?? r.from;
  const second = r.pictures[0]?.frames[1]?.at ?? r.to;
  const last = r.pictures[r.pictures.length - 1]?.frames.slice(-1)[0]?.at ?? r.to;
  const onlyPart = r.area ? ' Only the part you asked for is shown.' : '';
  const shows = r.single
    ? r.media?.kind === 'image'
      ? `${r.area ? 'Part of the picture' : 'The picture'}, ${r.pictures[0].width}x${r.pictures[0].height}.`
      : `${r.area ? 'Part of the frame' : 'One frame'} at ${first}, ${r.pictures[0].width}x${r.pictures[0].height}.`
    : r.everyFrame
      ? `Every frame from ${r.from} to ${r.to}: ${count} frames, in reading order, each with its time under it.${onlyPart}`
      : `${count} frames from ${r.from} to ${r.to}, one every ${seconds(r.step ?? 0)}, in reading order, each with its time under it.${onlyPart}`;
  const times =
    r.media?.kind === 'image'
      ? 'A still picture has no time.'
      : r.media
        ? `File time: every "at" is a time in this file, counted from its start, not a place on a timeline. It works as it is in cutroom.addClip({ media: ${JSON.stringify(r.media.id)}, start, in: "${first}"${count > 1 ? `, out: "${last}"` : ''} }) and in this tool's from, to and at.`
        : 'Timeline time: every "at" is a time on this timeline, and "frame" is the same moment in frames. Both work as they are in cutroom.split, trim, freeze, addMarker, in render_preview and in this tool\'s from, to and at. "clip" is the top picture clip there.';
  const next = r.single
    ? r.area
      ? undefined
      : `A face or a detail that is small here: look at only that part, { ${ref}${r.media?.kind === 'image' ? '' : `, at: "${first}"`}, area: { x, y, width, height } } (fractions from 0 to 1). Do that before you judge eyes or an expression.`
    : r.everyFrame
      ? `One of these full size, to judge sharpness, eyes and focus: { ${ref}, at: "${first}" }.`
      : `${(r.step ?? 0) >= 2 ? `The frames are ${seconds(r.step ?? 0)} apart, so short moments fall between them. ` : ''}Look closer at a part: { ${ref}, from: "${first}", to: "${second}" } (a range of ${r.media ? LOOK_DEFAULT_FRAMES : LOOK_TIMELINE_FRAMES} frames or fewer shows every frame). One frame full size: { ${ref}, at: "${first}" }.`;
  // (Notes can come from many frames and files: a few, each short, so they always fit.)
  const notes = r.notes.slice(0, MAX_NOTES).map((n) => (n.length > MAX_NOTE_CHARS ? `${n.slice(0, MAX_NOTE_CHARS)} ...` : n));
  if (r.notes.length > MAX_NOTES) notes.push(`${r.notes.length - MAX_NOTES} more notes are left out.`);
  const build = (mostWords: number) =>
    JSON.stringify({
      ok: true,
      ...(r.media ? { media: r.media } : { timeline: r.timeline }),
      shows,
      times,
      pictures: r.pictures.map((p, i) => ({
        picture: i + 1,
        width: p.width,
        height: p.height,
        frames: p.frames.map(({ words, seconds: _seconds, ...f }) => ({ ...f, ...(words?.length && mostWords > 0 ? { words: words.length > mostWords ? `${words.slice(0, mostWords).join(' ')} ...` : words.join(' ') } : {}) })),
      })),
      ...(mostWords === 0 && r.pictures.some((p) => p.frames.some((f) => f.words?.length)) ? { notes: [...notes, 'The words are left out here to keep this answer short: look at a shorter range to read them.'] } : notes.length ? { notes } : {}),
      ...(next ? { next } : {}),
    });
  for (const most of [16, 8, 4]) {
    const text = build(most);
    if (text.length <= max) return text;
  }
  return build(0);
}

/** The cuts view as text: what the rows show, each cut's facts, how to see the next ones, and the totals last. */
export function cutsText(r: LookResult, max = MAX_LOOK_CHARS): string {
  const c = r.cuts!;
  const ref = `timeline: ${JSON.stringify(r.timeline!.id)}`;
  const count = c.list.length;
  const shows = count
    ? `Cut${count === 1 ? '' : 's'} ${c.list[0].cut}${count > 1 ? ` to ${c.list[count - 1].cut}` : ''} of the ${c.onTimeline} on this timeline's main picture track${c.track ? ` (${JSON.stringify(c.track)})` : ''}. Each row of a picture is one cut, with its number and time above it: about 1 s and 0.3 s before it and its last frame, a yellow line at the cut, then its first frame and about 0.3 s and 1 s after, each with its time under it, as the timeline renders them.`
    : c.onTimeline
      ? `No cut from ${r.from} to ${r.to}: the main picture track has ${c.onTimeline} cut${c.onTimeline === 1 ? '' : 's'} elsewhere.`
      : 'The main picture track has no cut: it is one shot, or empty.';
  const times = 'Timeline time: "at" is the first frame after the cut, and "frame" the same moment in frames. "before" and "after" name the clip either side, its file and the FILE\'s own times. Levels are dBFS over the last and first 0.05 s. These are facts, not a verdict: a cut can break a sentence on purpose.';
  let seen = 0;
  const pictures = r.pictures.map((p, i) => ({ picture: i + 1, width: p.width, height: p.height, cuts: c.list.slice(seen, (seen += p.frames.length / (CUT_SIDE_TILES * 2))).map((x) => x.cut) }));
  // `listed`: how many cuts have their facts in the text (all of them, unless they cannot fit).
  const build = (words: boolean, listed = count) =>
    JSON.stringify({
      ok: true,
      timeline: r.timeline,
      shows,
      ...(count ? { times } : {}),
      pictures,
      cuts: (words ? c.list : c.list.map(({ words: _words, ...x }) => x)).slice(0, listed),
      ...(r.notes.length || !words ? { notes: [...r.notes.slice(0, MAX_NOTES).map((n) => (n.length > MAX_NOTE_CHARS ? `${n.slice(0, MAX_NOTE_CHARS)} ...` : n)), ...(words ? [] : ['The words are left out here to keep this answer short.'])] } : {}),
      next: `${listed < count ? `The facts of cuts ${c.list[listed].cut} to ${c.list[count - 1].cut} did not fit this answer: { cuts: true, from: ${c.list[listed].frame} } lists them, and the cuts after them. ` : c.next ? `${c.next} ` : ''}A cut closer: { ${ref}, from, to } around its time shows every frame; render_preview plays it with its sound.`,
      totals: c.totals,
    });
  let text = build(true);
  if (text.length > max) text = build(false);
  // Never past the limit: fewer cuts in the text, and how to get the rest.
  for (let listed = count - 1; text.length > max && listed >= 1; listed -= 1) text = build(false, listed);
  return text;
}

const error = (message: string): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true });

export const LOOK_TOOL: ToolDef = {
  name: 'look_at_footage',
  title: 'Look at footage',
  description:
    `See the footage: the pictures of a file in Media, or of a timeline. Look BEFORE you choose a take, a moment, B-roll for what is said, or a cover frame: never pick from file names or words alone. Look wide first, then closer, as a person does. Wide: { media: "IMG_1.MOV" } gives contact sheets of the whole file (${LOOK_DEFAULT_FRAMES} small frames, each with its time printed under it). Closer: add from and to for a short range; a range of no more frames than "frames" shows every single frame. One frame: at gives that frame alone, full size and in true color, to judge sharpness and focus. Closer still: area shows only a part of the picture in more detail, with at or with a short range: in a wide shot use it on each face before you say anything about eyes or an expression. \`media\` is a file's id or exact name from read_project, also a file that is on no timeline, and its times are the FILE's own time (use them as addClip's in and out). Without \`media\` you see a timeline as the viewer does (crop, text, overlays, color; ${LOOK_TIMELINE_FRAMES} frames, each one a small render), and its times are TIMELINE time. The answer says which time it is, lists each frame's time and the words said from it to the next frame (when the file has a transcript), and says how to look closer. HDR footage is converted to SDR as the app shows it. After you build or change a cut, { cuts: true } shows EVERY cut of the timeline: the frames before and after each one, and whether it breaks a sentence or the sound. It only reads: nothing in the project changes. Use render_preview, not this, to check an edit in motion with its checks.`,
  shape: {
    media: z.string().max(512).optional().describe('A file in Media: its id or its exact name (read_project lists both). Left out: a timeline.'),
    timeline: z.string().max(128).optional().describe('Without media: the timeline to look at (an id or a name); default: the one the person sees.'),
    from: timeArg.optional().describe('Start of the range to show (default: the start). A string like "12.5s" or "1:02.5"; a number is frames at the project\'s frame rate.'),
    to: timeArg.optional().describe('End of the range (default: the end). The frame at this very time is not in it: go a little past a change you want to see.'),
    at: timeArg.optional().describe('Instead of from and to: ONE frame at this time, full size.'),
    area: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional().describe('Only this part of the picture, in more detail (with at, a range or a still picture). Fractions of the picture from 0 to 1, x and y the top left corner: { x: 0.4, y: 0.1, width: 0.2, height: 0.3 }.'),
    frames: z.number().optional().describe(`How many frames to show, evenly spread over the range (default ${LOOK_DEFAULT_FRAMES} for a file, at most ${LOOK_MAX_FRAMES}; default ${LOOK_TIMELINE_FRAMES} for a timeline, at most ${LOOK_TIMELINE_MAX_FRAMES}).`),
    cuts: z.boolean().optional().describe(`A timeline's cuts in place of evenly spread frames (with timeline, from and to only): for every cut on the main picture track in the range, a row of frames before and after it, and its facts: the file and file times either side, the shot lengths, the words either side, a sentence that may be unfinished, the sound level either side and loud sound that is cut hard. At most ${LOOK_MAX_CUTS} cuts a call; the answer says how to see the next ones.`),
  },
  readOnly: true,
  async run(args, env, signal) {
    const look = env.look;
    if (!look) return error('This connection cannot look at footage.');
    // (An empty name is passed on and refused there: it must never mean "the timeline".)
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const req: LookRequest = { media: str(args.media), timeline: str(args.timeline), from: args.from ?? undefined, to: args.to ?? undefined, at: args.at ?? undefined, frames: typeof args.frames === 'number' ? args.frames : undefined, area: (args.area as LookRequest['area']) ?? undefined, ...(args.cuts === true ? { cuts: true } : {}) };
    try {
      // A timeline's frames are renders: they wait their turn with render_preview's. Looks at files go one at a time, and only a few wait.
      const r = req.media !== undefined ? await env.service.look(() => look(req, signal)) : await env.service.preview(() => look(req, signal));
      return { content: [{ type: 'text', text: r.cuts ? cutsText(r) : lookText(r) }, ...r.pictures.map((p) => ({ type: 'image' as const, data: p.jpeg.toString('base64'), mimeType: 'image/jpeg' }))] };
    } catch (e) {
      if (e instanceof CommandError) return error(e.message);
      throw e;
    }
  },
};
