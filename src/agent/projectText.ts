/**
 * The text read_project returns. Agents refuse a tool result over their own limit (Claude Code:
 * 25,000 tokens) and the model then gets an error instead of the project, so a long project (a talk
 * with hundreds of captions) is shortened in steps, and says what was left out and how to read it.
 */

/** About 22,000 tokens of JSON (ids and numbers are about 2 characters a token). */
export const MAX_PROJECT_CHARS = 45_000;

type Row = Record<string, unknown>;
interface ProjectLike {
  version: string;
  clips: object[];
  tracks: object[];
  media: object[];
  view: { playhead: number };
}

/** Lists that are long on every clip and that few edits need. */
const HEAVY = ['words', 'beats', 'keyframes', 'animation'];
const BASIC = ['id', 'kind', 'track', 'start', 'end', 'mediaName', 'text'];

export function projectText(p: ProjectLike, max = MAX_PROJECT_CHARS): string {
  const full = JSON.stringify(p);
  if (full.length <= max) return full;
  const clips = p.clips as Row[];
  const say = (note: string, rest: Row) => {
    const { version, ...others } = p;
    return JSON.stringify({ version, shortened: `This project is too long to show whole. ${note} In run_script, cutroom.clip(id) has everything about one clip and cutroom.project() has the whole project: return only the part you need.`, ...others, ...rest });
  };

  const light = say(`Clips here leave out ${HEAVY.join(', ')}.`, { clips: clips.map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => !HEAVY.includes(k)))) });
  if (light.length <= max) return light;

  // The basics of each clip; tracks and media count their clips instead of listing them.
  const basic = clips.map((c) => {
    const row = Object.fromEntries(BASIC.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]));
    if (typeof row.text === 'string' && row.text.length > 60) row.text = `${row.text.slice(0, 60)}...`;
    return row;
  });
  const count = (list: object[], key: string) => (list as Row[]).map((x) => (Array.isArray(x[key]) ? { ...x, [key]: (x[key] as unknown[]).length } : x));
  const lists = { tracks: count(p.tracks, 'clips'), media: count(p.media, 'usedBy') };
  const only = `Clips here have only ${BASIC.join(', ')}; tracks and media give the number of their clips.`;
  const small = say(only, { clips: basic, ...lists });
  if (small.length <= max) return small;

  // The clips nearest the playhead that fit, in timeline order.
  const near = clips.map((c, i) => ({ i, far: Math.max(Number(c.start) - p.view.playhead, p.view.playhead - Number(c.end), 0) })).sort((a, b) => a.far - b.far || a.i - b.i);
  const note = (n: number) => `Only the ${n} clips nearest the playhead are listed, of ${clips.length}. ${only}`;
  let room = max - say(note(clips.length), { clips: [], ...lists }).length;
  const kept: number[] = [];
  for (const { i } of near) {
    room -= JSON.stringify(basic[i]).length + 1;
    if (room < 0) break;
    kept.push(i);
  }
  kept.sort((a, b) => a - b);
  return say(note(kept.length), { clips: kept.map((i) => basic[i]), ...lists });
}
