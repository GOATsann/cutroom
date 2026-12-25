/**
 * The text read_project returns. Agents refuse a tool result over their own limit (Claude Code:
 * 25,000 tokens) and the model then gets an error instead of the project, so a long project (a talk
 * with hundreds of captions) is shortened in steps, and says what was left out and how to read it.
 */

/** Under 25,000 tokens also for the densest JSON (ids and numbers); 45,000 characters still loaded in Claude Code. */
export const MAX_PROJECT_CHARS = 40_000;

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
  const only = `Clips here have only ${BASIC.join(', ')}; tracks and media give the number of their clips.`;
  // Every other list (media, comments, adjustments, safe zone issues...) may take half the room: long
  // ones are cut to their first items, and `cut` says how many there are.
  let lists: Row = {};
  for (const most of [100, 30, 10, 3, 0]) {
    const cut: Record<string, number> = {};
    lists = shorten({ ...p, clips: [], tracks: count(p.tracks, 'clips'), media: count(p.media, 'usedBy') }, most, cut) as Row;
    if (Object.keys(cut).length) lists.cut = cut;
    if (say(only, lists).length <= max / 2) break;
  }
  const small = say(only, { ...lists, clips: basic });
  if (small.length <= max) return small;

  // The clips nearest the playhead that fit, in timeline order.
  const near = clips.map((c, i) => ({ i, far: Math.max(Number(c.start) - p.view.playhead, p.view.playhead - Number(c.end), 0) })).sort((a, b) => a.far - b.far || a.i - b.i);
  const note = (n: number) => `Only the ${n} clips nearest the playhead are listed, of ${clips.length}. ${only}`;
  let room = max - say(note(clips.length), lists).length;
  const kept: number[] = [];
  for (const { i } of near) {
    room -= JSON.stringify(basic[i]).length + 1;
    if (room < 0) break;
    kept.push(i);
  }
  kept.sort((a, b) => a - b);
  return say(note(kept.length), { ...lists, clips: kept.map((i) => basic[i]) });
}

/** A copy with every list cut to its first `most` items and long texts cut; `cut` gets each cut list's path and full length. */
function shorten(v: unknown, most: number, cut: Record<string, number>, path = ''): unknown {
  if (typeof v === 'string') return v.length > 2000 ? `${v.slice(0, 2000)}...` : v;
  if (!v || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    if (v.length > most) cut[path] = v.length;
    return v.slice(0, most).map((x) => shorten(x, most, {}, path));
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, most, cut, path ? `${path}.${k}` : k)]));
}
