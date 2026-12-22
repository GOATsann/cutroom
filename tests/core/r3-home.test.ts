import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Editor, PROJECT_SCHEMA, emptyDoc, validateProjectFile, type ProjectFile } from '../../src/core';
import { readProject, writeProject } from '../../src/main/projectFiles';
import { freePlace, inOwnFolder } from '../../src/main/projectPlace';
import {
  MAX_RECENT,
  PendingTrash,
  ProjectIndex,
  RecentStore,
  agentRows,
  duplicateProjectAt,
  homeOwnsFolder,
  homeThumbArgs,
  homeThumbKey,
  listProjects,
  metaFromText,
  recentIsGone,
  renameProjectAt,
  volumeOf,
  scanProjects,
  thumbPick,
  trashTargets,
} from '../../src/main/homeList';
import {
  NEW_PROJECT_SIZES,
  editedAgo,
  filterProjects,
  formatLength,
  groupProjects,
  parseNewProjectSize,
  seriesOf,
  sizePreset,
  sortProjects,
  type HomeProject,
} from '../../src/shared/home';
import { PROJECT_TOOLS, type ToolEnv } from '../../src/agent/tools';
import { media, run } from './helpers';

let root = '';
let scratch = '';
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-r3home-')));
  root = join(scratch, 'Cutroom');
  mkdirSync(root, { recursive: true });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(scratch, { recursive: true, force: true });
});

/** A project file with one 10 s clip (300 frames at 30 fps) of `mediaPath`, or empty. */
function projectFile(name: string, o: { mediaPath?: string; frames?: number; width?: number; height?: number } = {}): ProjectFile {
  const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc(name), history: [] });
  if (o.width) run(ed, { type: 'setSettings', settings: { width: o.width, height: o.height! } });
  if (o.mediaPath) {
    const m = { ...media('m1'), path: o.mediaPath, name: 'clip.mp4' };
    run(ed, { type: 'addMedia', media: m });
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: o.frames ?? 300 } });
  }
  return ed.toFile();
}

async function makeProject(path: string, file: ProjectFile = projectFile('X'), mtime?: number): Promise<string> {
  await writeProject(path, file, { backup: false });
  if (mtime) utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

const row = (o: Partial<HomeProject> & { name: string }): HomeProject => ({
  id: o.name,
  path: `/p/${o.name}.cutroom`,
  folder: null,
  modified: 0,
  opened: null,
  seconds: null,
  width: null,
  height: null,
  thumb: null,
  thumbPending: false,
  outside: false,
  ...o,
});

describe('new project sizes', () => {
  it('has the four shapes at 1080 on the short side, and auto first', () => {
    expect(NEW_PROJECT_SIZES.map((s) => s.id)).toEqual(['auto', '9:16', '16:9', '1:1', '4:5']);
    expect(sizePreset('9:16')).toMatchObject({ width: 1080, height: 1920 });
    expect(sizePreset('16:9')).toMatchObject({ width: 1920, height: 1080 });
    expect(sizePreset('1:1')).toMatchObject({ width: 1080, height: 1080 });
    expect(sizePreset('4:5')).toMatchObject({ width: 1080, height: 1350 });
    // Every shape is exactly its ratio, and even (encoders need even sizes).
    for (const s of NEW_PROJECT_SIZES.filter((x) => x.width)) {
      const [a, b] = s.id.split(':').map(Number);
      expect(s.width! * b).toBe(s.height! * a);
      expect(s.width! % 2 + s.height! % 2).toBe(0);
    }
    expect(sizePreset('nonsense').id).toBe('auto');
  });
  it('reads what agents write, and refuses a size it does not know', () => {
    expect(parseNewProjectSize(undefined)).toBe('auto');
    expect(parseNewProjectSize('9x16')).toBe('9:16');
    expect(parseNewProjectSize(' 16 / 9 ')).toBe('16:9');
    expect(parseNewProjectSize('vertical')).toBe('9:16');
    expect(parseNewProjectSize('Square')).toBe('1:1');
    expect(parseNewProjectSize('4:3')).toBeNull();
    expect(parseNewProjectSize(42)).toBeNull();
  });
});

describe('the recent list (sorting, search, folders)', () => {
  it('sorts by the later of the last edit and the last open, then by name', () => {
    const rows = [row({ name: 'B', modified: 100 }), row({ name: 'A', modified: 100 }), row({ name: 'Old but opened', modified: 10, opened: 500 }), row({ name: 'New', modified: 300 })];
    expect(sortProjects(rows).map((r) => r.name)).toEqual(['Old but opened', 'New', 'A', 'B']);
  });
  it('searches every word, ignoring case and accents, in the name and the folder', () => {
    const rows = [row({ name: 'Café vlog' }), row({ name: 'Day 1', folder: 'Japan trip' }), row({ name: 'Other' })];
    expect(filterProjects(rows, 'cafe').map((r) => r.name)).toEqual(['Café vlog']);
    expect(filterProjects(rows, 'japan day').map((r) => r.name)).toEqual(['Day 1']);
    expect(filterProjects(rows, '  ')).toHaveLength(3);
    expect(filterProjects(rows, 'zzz')).toEqual([]);
  });
  it('groups projects of one folder (a series), folders by their latest project', () => {
    const rows = [row({ name: 'Loose', modified: 50 }), row({ name: 'Ep 1', folder: 'Show', modified: 10 }), row({ name: 'Ep 2', folder: 'Show', modified: 90 }), row({ name: 'Trip', folder: 'Travel', modified: 70 })];
    const g = groupProjects(rows);
    expect(g.folders.map((f) => [f.name, f.projects.map((p) => p.name), f.latest])).toEqual([
      ['Show', ['Ep 2', 'Ep 1'], 90],
      ['Travel', ['Trip'], 70],
    ]);
    expect(g.loose.map((r) => r.name)).toEqual(['Loose']);
  });
  it('names the series from the folders between the save folder and the project', () => {
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Trip/Trip.cutroom')).toBeNull();
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Trip.cutroom')).toBeNull();
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Travel/Trip/Trip.cutroom')).toBe('Travel');
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Travel/Trip.cutroom')).toBe('Travel');
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Travel/2026/Day 1/Day 1.cutroom')).toBe('Travel / 2026');
    expect(seriesOf('/m/Cutroom', '/m/Cutroom/Old/project.cutroom.json')).toBeNull();
    expect(seriesOf('/m/Cutroom', '/elsewhere/Trip.cutroom')).toBeNull();
    expect(seriesOf('C:\\Videos\\Cutroom', 'C:\\Videos\\Cutroom\\Show\\Ep\\Ep.cutroom')).toBe('Show');
  });
  it('writes lengths and edit times plainly', () => {
    expect(formatLength(42.4)).toBe('0:42');
    expect(formatLength(725)).toBe('12:05');
    expect(formatLength(3729)).toBe('1:02:09');
    expect(formatLength(null)).toBe('');
    const now = Date.UTC(2026, 11, 18, 12);
    expect(editedAgo(now - 5_000, now)).toBe('Just now');
    expect(editedAgo(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(editedAgo(now - 3 * 3600_000, now)).toBe('3 h ago');
  });

  it('finds projects in the save folder: own folders, series, loose files; never inside media or hidden folders', async () => {
    await makeProject(join(root, 'Trip', 'Trip.cutroom'));
    await makeProject(join(root, 'Loose.cutroom'));
    await makeProject(join(root, 'Show', 'Ep 1', 'Ep 1.cutroom'));
    await makeProject(join(root, 'Show', 'Ep 2.cutroom'));
    await makeProject(join(root, 'Trip', 'media', 'Inner.cutroom'));
    await makeProject(join(root, '.hidden', 'H', 'H.cutroom'));
    writeFileSync(join(root, '.Trip.cutroom.bak'), '{}');
    const { paths, truncated } = await scanProjects(root);
    expect(paths.map((p) => p.slice(root.length + 1)).sort()).toEqual(['Loose.cutroom', 'Show/Ep 1/Ep 1.cutroom', 'Show/Ep 2.cutroom', 'Trip/Trip.cutroom']);
    expect(truncated).toBe(false);
    expect((await scanProjects(root, { maxDepth: 3, maxDirs: 3000, maxProjects: 2 })).truncated).toBe(true);
  });

  it('lists the save folder and the recent list once each, drops missing files, hides projects waiting for the Trash', async () => {
    const now = Date.now();
    const trip = await makeProject(join(root, 'Trip', 'Trip.cutroom'), projectFile('Trip', { mediaPath: join(scratch, 'clip.mp4'), width: 1080, height: 1920 }), now - 60_000);
    await makeProject(join(root, 'Show', 'Ep 1', 'Ep 1.cutroom'), projectFile('Ep 1'), now - 120_000);
    const outside = await makeProject(join(scratch, 'Desk', 'Talk.cutroom'), projectFile('Talk'), now - 3600_000);
    const hidden = await makeProject(join(root, 'Gone soon', 'Gone soon.cutroom'));
    writeFileSync(join(root, 'Broken.cutroom'), 'not json');
    utimesSync(join(root, 'Broken.cutroom'), (now - 7200_000) / 1000, (now - 7200_000) / 1000);
    const recent = [
      { path: outside, opened: now - 1000 },
      { path: trip, opened: now - 500_000 },
      { path: join(scratch, 'Moved.cutroom'), opened: now },
    ];
    const index = new ProjectIndex();
    const { rows, gone } = await listProjects(root, recent, index, { hidden: new Set([hidden]) });
    expect(rows.map((r) => r.name)).toEqual(['Talk', 'Trip', 'Ep 1', 'Broken']);
    expect(gone).toEqual([join(scratch, 'Moved.cutroom')]);
    const t = rows.find((r) => r.name === 'Trip')!;
    expect(t).toMatchObject({ seconds: 10, width: 1080, height: 1920, folder: null, outside: false, opened: now - 500_000 });
    expect(t.pick).toEqual({ path: join(scratch, 'clip.mp4'), kind: 'video', seconds: 1 });
    expect(rows.find((r) => r.name === 'Ep 1')).toMatchObject({ folder: 'Show', seconds: 0 });
    expect(rows.find((r) => r.name === 'Talk')).toMatchObject({ outside: true, folder: null });
    expect(rows.find((r) => r.name === 'Broken')).toMatchObject({ damaged: true, seconds: null });
    // Agents get the same list, searchable, with the edit time as a date.
    const a = agentRows(rows, 'trip');
    expect(a).toEqual([{ name: 'Trip', path: trip, folder: null, seconds: 10, width: 1080, height: 1920, edited: new Date(t.modified).toISOString() }]);
  });

  it('reads a project again only when its file changed', async () => {
    const p = await makeProject(join(root, 'A', 'A.cutroom'), projectFile('A'), Date.now() - 10_000);
    const index = new ProjectIndex();
    const first = await index.meta(p);
    expect(await index.meta(p)).toBe(first);
    await writeProject(p, projectFile('A', { mediaPath: join(scratch, 'v.mp4') }), { backup: false });
    const second = await index.meta(p);
    expect(second).not.toBe(first);
    expect(second?.seconds).toBe(10);
    rmSync(p);
    expect(await index.meta(p)).toBeNull();
  });

  it('keeps recent projects in order, at most MAX_RECENT, follows renames and forgets', async () => {
    const file = join(scratch, 'recent.json');
    const store = new RecentStore(file);
    await store.load();
    await store.touch('/a/A.cutroom', 1);
    await store.touch('/b/B.cutroom', 2);
    await store.touch('/a/A.cutroom', 3);
    expect(store.list()).toEqual([
      { path: '/a/A.cutroom', opened: 3 },
      { path: '/b/B.cutroom', opened: 2 },
    ]);
    await store.move('/b/B.cutroom', '/b/C.cutroom');
    await store.forget(['/a/A.cutroom']);
    const again = new RecentStore(file);
    await again.load();
    expect(again.list()).toEqual([{ path: '/b/C.cutroom', opened: 2 }]);
    for (let i = 0; i < MAX_RECENT + 5; i += 1) await again.touch(`/x/P${i}.cutroom`, 10 + i);
    expect(again.list()).toHaveLength(MAX_RECENT);
    // A file that is not a recent list (or has junk in it) starts empty.
    writeFileSync(file, JSON.stringify({ version: 1, projects: [{ path: 'relative.cutroom', opened: 1 }, { path: '/ok/Ok.cutroom', opened: 'x' }, { path: '/ok/Ok.cutroom', opened: 5 }] }));
    const junk = new RecentStore(file);
    await junk.load();
    expect(junk.list()).toEqual([{ path: '/ok/Ok.cutroom', opened: 5 }]);
  });
});

describe('thumbnails', () => {
  it('picks a frame a second in, on the lowest video track, through speed and trims', () => {
    const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('T', { defaultTracks: false }), history: [] });
    run(ed, { type: 'addTrack', track: { id: 'v2', name: 'V2', kind: 'video' } });
    run(ed, { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } });
    run(ed, { type: 'addMedia', media: { ...media('main'), path: '/f/main.mp4' } });
    run(ed, { type: 'addMedia', media: { ...media('logo'), path: '/f/logo.mp4' } });
    // The main footage starts 2 s into the file and plays at 2x; a logo sits above it.
    run(ed, { type: 'addClip', clip: { id: 'a', trackId: 'v1', mediaId: 'main', start: 0, in: 60, out: 240, length: 90 } });
    run(ed, { type: 'addClip', clip: { id: 'b', trackId: 'v2', mediaId: 'logo', start: 0, in: 0, out: 90 } });
    // A second in (frame 30) the 2x clip shows source frame 60 + 60 = 120: 4 s into its file.
    expect(thumbPick(ed.doc)).toEqual({ path: '/f/main.mp4', kind: 'video', seconds: 4 });
    // A timeline with no pictures has no thumbnail.
    const empty = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('E'), history: [] });
    expect(thumbPick(empty.doc)).toBeNull();
  });
  it('a short timeline takes its middle; a still takes its picture', () => {
    const ed = new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('T', { defaultTracks: false }), history: [] });
    run(ed, { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } });
    run(ed, { type: 'addMedia', media: { ...media('m'), path: '/f/m.mp4' } });
    run(ed, { type: 'addClip', clip: { id: 'a', trackId: 'v1', mediaId: 'm', start: 0, in: 0, out: 20 } });
    expect(thumbPick(ed.doc)?.seconds).toBeCloseTo(10 / 30, 3);
  });
  it('keys a picture by the file, its stamp and the time, not by the project', () => {
    const base = { real: '/f/a.mp4', stamp: '100-5', seconds: 1, toneVersion: 3 };
    const k = homeThumbKey(base);
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(homeThumbKey({ ...base })).toBe(k);
    expect(homeThumbKey({ ...base, seconds: 1.0004 })).toBe(k); // the same millisecond
    expect(homeThumbKey({ ...base, seconds: 2 })).not.toBe(k);
    expect(homeThumbKey({ ...base, stamp: '100-6' })).not.toBe(k); // the file changed
    expect(homeThumbKey({ ...base, real: '/f/b.mp4' })).not.toBe(k);
    expect(homeThumbKey({ ...base, toneVersion: 4 })).not.toBe(k);
  });
  it('asks ffmpeg for one small frame, seeking before the input, from files only', () => {
    const args = homeThumbArgs('/f/a.mp4', 4, false, '/c/x.jpg', 'mov,mp4');
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 4)).toEqual(['-ss', '4', '-i', 'file:/f/a.mp4']);
    expect(args).toEqual(expect.arrayContaining(['-frames:v', '1', '-protocol_whitelist', 'file']));
    expect(homeThumbArgs('/f/a.png', 0, true, '/c/x.jpg', 'png_pipe')).not.toContain('-ss');
    expect(() => homeThumbArgs('a.mp4', 0, false, '/c/x.jpg', '')).toThrow();
  });
});

describe('Move to Trash, with Undo', () => {
  it('waits, then trashes; Undo before that keeps the project; flush does the rest now', async () => {
    vi.useFakeTimers();
    const trashed: string[] = [];
    const done: string[] = [];
    const t = new PendingTrash(async (p) => void trashed.push(p), 30_000, (p) => done.push(p));
    const a = t.schedule('/p/A.cutroom');
    const b = t.schedule('/p/B.cutroom');
    expect(t.schedule('/p/A.cutroom')).toBe(a); // the same one again: the same token
    expect([...t.paths].sort()).toEqual(['/p/A.cutroom', '/p/B.cutroom']);
    expect(t.undo(b)).toBe(true);
    expect(t.undo(b)).toBe(false);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(trashed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(trashed).toEqual(['/p/A.cutroom']);
    expect(done).toEqual(['/p/A.cutroom']);
    expect(t.undo(a)).toBe(false); // too late: it is in the Trash
    t.schedule('/p/C.cutroom');
    await t.flush();
    expect(trashed).toEqual(['/p/A.cutroom', '/p/C.cutroom']);
    expect(t.paths.size).toBe(0);
  });
  it('a failed trash is reported and the project is not waiting any more', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const t = new PendingTrash(async () => {
      throw new Error('no Trash here');
    }, 10, (_p, e) => errors.push(e));
    t.schedule('/p/A.cutroom');
    await vi.advanceTimersByTimeAsync(10);
    expect(String(errors[0])).toMatch(/no Trash/);
    expect(t.paths.size).toBe(0);
  });
  it("takes a whole folder only when it is the project's own and Cutroom made it; else the file, its hidden files and its media", async () => {
    const own = await makeProject(join(root, 'Trip', 'Trip.cutroom'));
    expect(await trashTargets(own, root, true)).toEqual([join(root, 'Trip')]);
    // Not made by Cutroom (not a saved project): never the folder.
    expect(await trashTargets(own, root, false)).toEqual([own, join(root, 'Trip', 'media')]);
    const series = await makeProject(join(root, 'Show', 'Ep', 'Ep.cutroom'));
    expect(await trashTargets(series, root, true)).toEqual([join(root, 'Show', 'Ep')]);
    const loose = await makeProject(join(scratch, 'Desk', 'Talk.cutroom'));
    writeFileSync(join(scratch, 'Desk', '.Talk.cutroom.bak'), '{}');
    writeFileSync(join(scratch, 'Desk', 'other.mp4'), '');
    expect(await trashTargets(loose, root, true)).toEqual([loose, join(scratch, 'Desk', '.Talk.cutroom.bak'), join(scratch, 'Desk', 'media')]);
  });
  it('a series folder with three projects (one named like the folder) is never trashed, renamed or copied whole', async () => {
    const show = join(root, 'Show');
    const a = await makeProject(join(show, 'Show.cutroom'));
    await makeProject(join(show, 'Ep 1.cutroom'));
    await makeProject(join(show, 'Ep 2.cutroom'));
    expect(await homeOwnsFolder(a, root, true)).toBe(false);
    // Only that file: the shared media/ folder stays (other projects use it).
    expect(await trashTargets(a, root, true)).toEqual([a]);
    const r = await renameProjectAt(a, 'Pilot', root, true);
    expect(r.path).toBe(join(show, 'Pilot.cutroom'));
    expect(existsSync(join(show, 'Ep 1.cutroom'))).toBe(true);
    const d = await duplicateProjectAt(r.path, root, true);
    expect(d.path).toBe(join(show, 'Pilot copy.cutroom'));
    expect(existsSync(join(root, 'Show copy'))).toBe(false);
  });
  it("a save folder set to the home folder (or ~/Movies) never takes a folder that is not the project's own", async () => {
    // The scratch folder plays the home folder; Movies holds footage and one project named like it.
    const home = scratch;
    mkdirSync(join(home, 'Movies'), { recursive: true });
    writeFileSync(join(home, 'Movies', 'holiday.mp4'), 'footage');
    const movies = await makeProject(join(home, 'Movies', 'Movies.cutroom'));
    // Named like its folder and alone in it, but Cutroom did not make that folder: the file only.
    expect(await trashTargets(movies, home, false)).toEqual([movies, join(home, 'Movies', 'media')]);
    const renamed = await renameProjectAt(movies, 'Holiday', home, false);
    expect(renamed.path).toBe(join(home, 'Movies', 'Holiday.cutroom'));
    expect(existsSync(join(home, 'Movies', 'holiday.mp4'))).toBe(true);
    expect((await duplicateProjectAt(renamed.path, home, false)).path).toBe(join(home, 'Movies', 'Holiday copy.cutroom'));
    // A project straight in the save folder (the home folder itself) is a loose file.
    const top = await makeProject(join(home, 'Top.cutroom'));
    expect(await trashTargets(top, home, true)).toEqual([top]);
  });
  it('a waiting Move to Trash is called off when the project is opened', async () => {
    vi.useFakeTimers();
    const trashed: string[] = [];
    const t = new PendingTrash(async (p) => void trashed.push(p), 1000);
    t.schedule('/p/A.cutroom');
    expect(t.cancelPath('/p/A.cutroom')).toBe(true);
    expect(t.cancelPath('/p/A.cutroom')).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(trashed).toEqual([]);
  });
});

describe('Rename and Duplicate from Home, and series folders', () => {
  it('a project in a series is in its own folder: a rename stays in the series', async () => {
    const p = await makeProject(join(root, 'Show', 'Ep 1', 'Ep 1.cutroom'));
    expect(await inOwnFolder(p, root)).toBe(true);
    expect(await freePlace(p, 'Pilot', root)).toMatchObject({ name: 'Pilot', path: join(root, 'Show', 'Pilot', 'Pilot.cutroom') });
    mkdirSync(join(root, 'Show', 'Taken'));
    expect((await freePlace(p, 'Taken', root)).name).toBe('Taken 2');
    // Outside the save folder nothing is a series.
    expect(await inOwnFolder(await makeProject(join(scratch, 'X', 'X.cutroom')), root)).toBe(false);
  });
  it('renames the file and its folder; the name inside follows and Cutroom no longer names it', async () => {
    const f = projectFile('Untitled');
    f.doc.settings.autoName = true;
    const p = await makeProject(join(root, 'Untitled', 'Untitled.cutroom'), f);
    mkdirSync(join(root, 'Untitled', 'media'), { recursive: true });
    writeFileSync(join(root, 'Untitled', 'media', 'a.mp4'), 'x');
    await makeProject(join(root, 'Beach', 'Beach.cutroom'));
    const r = await renameProjectAt(p, 'Beach', root);
    expect(r).toMatchObject({ name: 'Beach 2', path: join(root, 'Beach 2', 'Beach 2.cutroom') });
    expect(existsSync(join(root, 'Untitled'))).toBe(false);
    expect(existsSync(join(root, 'Beach 2', 'media', 'a.mp4'))).toBe(true);
    const back = (await readProject(r.path)).file;
    expect(back.doc.settings.name).toBe('Beach 2');
    expect(back.doc.settings.autoName).toBeUndefined();
    await expect(renameProjectAt(r.path, ' / ', root)).rejects.toThrow(/at least one letter/);
  });
  it('duplicates a project with its folder (media too), the copy pointing at its own media', async () => {
    const dir = join(root, 'Trip');
    mkdirSync(join(dir, 'media'), { recursive: true });
    writeFileSync(join(dir, 'media', 'clip.mp4'), 'video');
    const p = await makeProject(join(dir, 'Trip.cutroom'), projectFile('Trip', { mediaPath: join(dir, 'media', 'clip.mp4') }));
    writeFileSync(join(dir, '.Trip.cutroom.lock'), 'lock');
    const r = await duplicateProjectAt(p, root);
    expect(r).toEqual({ name: 'Trip copy', path: join(root, 'Trip copy', 'Trip copy.cutroom') });
    expect(readFileSync(join(root, 'Trip copy', 'media', 'clip.mp4'), 'utf8')).toBe('video');
    expect(existsSync(join(root, 'Trip copy', 'Trip.cutroom'))).toBe(false);
    expect(existsSync(join(root, 'Trip copy', '.Trip.cutroom.lock'))).toBe(false);
    // Stored relative to its own folder, so deleting the original never breaks the copy.
    const raw = JSON.parse(readFileSync(r.path, 'utf8')) as ProjectFile;
    expect(raw.doc.media[0].path).toBe('media/clip.mp4');
    expect(raw.doc.settings.name).toBe('Trip copy');
    expect(raw.doc.clips).toHaveLength(1);
    // Again: the next free name.
    expect((await duplicateProjectAt(p, root)).name).toBe('Trip copy 2');
  });
  it('duplicates a loose project file next to it (its media stays where it is)', async () => {
    const p = await makeProject(join(scratch, 'Desk', 'Talk.cutroom'), projectFile('Talk', { mediaPath: join(scratch, 'elsewhere.mp4') }));
    const r = await duplicateProjectAt(p, root);
    expect(r).toEqual({ name: 'Talk copy', path: join(scratch, 'Desk', 'Talk copy.cutroom') });
    expect((await readProject(r.path)).file.doc.media[0].path).toBe(join(scratch, 'elsewhere.mp4'));
  });
});

describe('agent tools for projects', () => {
  const env = (projects?: ToolEnv['projects']): ToolEnv => ({ service: {} as ToolEnv['service'], author: () => ({ kind: 'agent', name: 'A' }), preview: async () => ({}) as never, fps: async () => 30, ...(projects ? { projects } : {}) });
  const tool = (name: string) => PROJECT_TOOLS.find((t) => t.name === name)!;
  const textOf = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content[0].text!);

  it('are list_projects (read only), open_project and create_project', () => {
    expect(PROJECT_TOOLS.map((t) => [t.name, t.readOnly])).toEqual([
      ['list_projects', true],
      ['open_project', false],
      ['create_project', false],
    ]);
  });
  it('say Cutroom must be open where projects cannot be reached', async () => {
    const r = await tool('list_projects').run({}, env());
    expect(r.isError).toBe(true);
    expect(textOf(r).error).toMatch(/Start Cutroom/);
  });
  it('pass the size and name on, and refuse a size they do not know', async () => {
    const calls: unknown[] = [];
    const projects: NonNullable<ToolEnv['projects']> = {
      list: async (q) => ({ saveFolder: '/m', open: null, projects: [{ name: q ?? 'all', path: '/m/A/A.cutroom', folder: null, seconds: 1, width: 1, height: 1, edited: 'x' }] }),
      open: async (path) => ({ name: 'A', path }),
      create: async (o) => {
        calls.push(o);
        return { name: o.name ?? 'Untitled', path: '/m/U/U.cutroom', width: 1080, height: 1920 };
      },
    };
    expect(textOf(await tool('list_projects').run({ query: 'trip' }, env(projects))).projects[0].name).toBe('trip');
    expect(textOf(await tool('open_project').run({ path: '/m/A/A.cutroom' }, env(projects)))).toEqual({ ok: true, name: 'A', path: '/m/A/A.cutroom' });
    expect(textOf(await tool('create_project').run({ name: 'Launch', size: '9x16' }, env(projects)))).toMatchObject({ ok: true, name: 'Launch', width: 1080 });
    expect(calls).toEqual([{ name: 'Launch', size: '9:16' }]);
    const bad = await tool('create_project').run({ size: '4:3' }, env(projects));
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('bug fixes', () => {
  it('Templates in the save folder are not projects', async () => {
    await makeProject(join(root, 'Templates', 'Intro', 'Intro.cutroom'));
    await makeProject(join(root, 'Show', 'Templates', 'T', 'T.cutroom'));
    const { paths } = await scanProjects(root);
    expect(paths.map((p) => p.slice(root.length + 1))).toEqual(['Show/Templates/T/T.cutroom']);
  });

  it('a recent project on a drive that is not connected stays, shown as missing; one deleted for good goes', async () => {
    expect(volumeOf('/Volumes/Card/Show/Ep.cutroom', 'darwin')).toBe('/Volumes/Card');
    expect(volumeOf('/home-folder/Movies/Ep.cutroom', 'darwin')).toBeNull();
    expect(volumeOf('/media/me/Card/Ep.cutroom', 'linux')).toBe('/media/me/Card');
    expect(volumeOf('/run/media/me/Card/Ep.cutroom', 'linux')).toBe('/run/media/me/Card');
    expect(volumeOf('E:\\Show\\Ep.cutroom', 'win32')).toBe('E:\\');
    const deleted = join(scratch, 'Desk', 'Deleted.cutroom');
    mkdirSync(join(scratch, 'Desk'), { recursive: true });
    expect(await recentIsGone(deleted)).toBe(true);
    // On the main disk, a folder that is gone means the project is gone.
    expect(await recentIsGone(join(scratch, 'no-such-folder', 'X.cutroom'))).toBe(true);
    if (process.platform === 'darwin') {
      const unplugged = '/Volumes/cutroom-test-unplugged-drive/Show/Ep.cutroom';
      expect(await recentIsGone(unplugged)).toBe(false);
      const { rows, gone } = await listProjects(root, [{ path: unplugged, opened: 5 }, { path: deleted, opened: 6 }], new ProjectIndex());
      expect(gone).toEqual([deleted]);
      expect(rows).toEqual([expect.objectContaining({ path: unplugged, name: 'Ep', missing: true, opened: 5 })]);
    }
  });

  it('keeps the index on disk: an unchanged project is not read again at the next launch', async () => {
    const p = await makeProject(join(root, 'A', 'A.cutroom'), projectFile('A', { mediaPath: join(scratch, 'v.mp4') }), Date.now() - 60_000);
    const file = join(scratch, 'home-index.json');
    const first = new ProjectIndex(file);
    expect((await listProjects(root, [], first)).rows[0]).toMatchObject({ name: 'A', seconds: 10 });
    expect(existsSync(file)).toBe(true);
    // Same size and time, other bytes: a new launch takes the index's answer, without reading the file.
    const st = statSync(p);
    writeFileSync(p, 'x'.repeat(st.size));
    utimesSync(p, st.atime, st.mtime);
    const second = new ProjectIndex(file);
    expect(await second.meta(p)).toMatchObject({ seconds: 10, damaged: false });
    // A changed file is read again.
    writeFileSync(p, 'broken');
    expect(await second.meta(p)).toMatchObject({ damaged: true });
  });

  it('reads projects lightly: the size, the length, the thumbnail frame; a file of another shape is damaged', () => {
    const f = projectFile('L', { mediaPath: '/f/v.mp4', width: 1080, height: 1920 });
    const m = metaFromText('/p/L/L.cutroom', JSON.stringify(f), { mtimeMs: 1, size: 2 });
    expect(m).toMatchObject({ name: 'L', seconds: 10, width: 1080, height: 1920, damaged: false, pick: { path: '/f/v.mp4', seconds: 1 } });
    // Relative media paths are the project folder's.
    const rel = JSON.parse(JSON.stringify(f)) as ProjectFile;
    rel.doc.media[0].path = 'media/v.mp4';
    expect(metaFromText('/p/L/L.cutroom', JSON.stringify(rel), { mtimeMs: 1, size: 2 }).pick?.path).toBe(join('/p/L', 'media/v.mp4'));
    expect(metaFromText('/p/X.cutroom', '{"doc":{}}', { mtimeMs: 1, size: 2 }).damaged).toBe(true);
    expect(metaFromText('/p/X.cutroom', 'nope', { mtimeMs: 1, size: 2 }).damaged).toBe(true);
  });

  it('the recent list waits for its file before a change, so an early touch never loses what was there', async () => {
    const file = join(scratch, 'recent.json');
    writeFileSync(file, JSON.stringify({ version: 1, projects: [{ path: '/a/A.cutroom', opened: 1 }] }));
    const store = new RecentStore(file);
    await store.touch('/b/B.cutroom', 2);
    expect(store.list().map((e) => e.path)).toEqual(['/b/B.cutroom', '/a/A.cutroom']);
  });

  it('a copy that fails half way leaves nothing behind', async () => {
    const dir = join(root, 'Trip');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const locked = join(dir, 'media', 'locked.mp4');
    writeFileSync(locked, 'x');
    chmodSync(locked, 0o000);
    const p = await makeProject(join(dir, 'Trip.cutroom'), projectFile('Trip'));
    try {
      await expect(duplicateProjectAt(p, root, true)).rejects.toThrow();
      expect(existsSync(join(root, 'Trip copy'))).toBe(false);
    } finally {
      chmodSync(locked, 0o644);
    }
  });

  it('a picked size is kept in the project file', () => {
    const f = projectFile('S', { width: 1080, height: 1920 });
    f.doc.settings.sizePicked = true;
    expect(validateProjectFile(JSON.parse(JSON.stringify(f))).doc.settings.sizePicked).toBe(true);
    const off = JSON.parse(JSON.stringify(f));
    off.doc.settings.sizePicked = 'yes';
    expect(() => validateProjectFile(off)).toThrow(/sizePicked/);
  });
});
