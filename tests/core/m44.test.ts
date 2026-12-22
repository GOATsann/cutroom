/**
 * Autosave and project names. Name tidying (real phone, camera and screen
 * recording names, Windows-unsafe characters, unicode, empty names), clashes, renames that move
 * the project's own folder (media keeps working), empty-project removal, the backup, the
 * autosave timing, and agents renaming through the API.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CommandError,
  Editor,
  PROJECT_SCHEMA,
  autoProjectName,
  emptyDoc,
  firstFreeName,
  isEmptyProject,
  movedPath,
  nameFromFileName,
  safeProjectName,
  validateCommand,
  type ProjectFile,
} from '../../src/core';
import { backupPathFor, cleanLeftoverTemps, readProject, writeProject } from '../../src/main/projectFiles';
import { PlaceTakenError, freePlace, inOwnFolder, moveProject, newProjectPlace, removeEmptyProject } from '../../src/main/projectPlace';
import { lockPathFor } from '../../src/agent/projectLock';
import { Autosaver, type SaveStatus } from '../../src/renderer/src/autosave';
import { ScriptSession, type MediaHost } from '../../src/api/session';
import type { SaveResult } from '../../src/shared/api';
import { AGENT, USER, media, run } from './helpers';

const dirs: string[] = [];
function tempDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-m44-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A new project as the app starts one: "Untitled", named by Cutroom. */
function newProject(name = 'Untitled'): Editor {
  const doc = emptyDoc(name);
  return new Editor({ schema: PROJECT_SCHEMA, version: 0, doc: { ...doc, settings: { ...doc.settings, autoName: true } }, history: [] });
}

describe('a video file name becomes a tidy project name', () => {
  const cases: [string, string][] = [
    // A real example (macOS screen recording).
    ['ScreenRecording_12-12-2026 12-49-18_1.MP4', 'ScreenRecording 12-12-2026 12-49-18 1'],
    ['Screen Recording 2026-12-12 at 12.49.18.mov', 'Screen Recording 2026-12-12 at 12.49.18'],
    // Phones and cameras.
    ['IMG_0042.MOV', 'IMG 0042'],
    ['IMG_20261212_124918.mp4', 'IMG 20261212 124918'],
    ['VID_20261212_124918_HDR.mp4', 'VID 20261212 124918 HDR'],
    ['PXL_20261212_124918123.LS.mp4', 'PXL 20261212 124918123.LS'],
    ['20261212_124918.mp4', '20261212 124918'],
    ['GX010042.MP4', 'GX010042'],
    ['DJI_20261212124918_0001_D.MP4', 'DJI 20261212124918 0001 D'],
    ['C0001.MP4', 'C0001'],
    ['MVI_1234.MOV', 'MVI 1234'],
    ['DSC_0001.MOV', 'DSC 0001'],
    ['Untitled video - Made with Clipchamp.mp4', 'Untitled video - Made with Clipchamp'],
    ['WhatsApp Video 2026-12-12 at 12.49.18.mp4', 'WhatsApp Video 2026-12-12 at 12.49.18'],
    ['OBS 2026-12-12 12-49-18.mkv', 'OBS 2026-12-12 12-49-18'],
    ['Zoom_0__meeting___recording.mp4', 'Zoom 0 meeting recording'],
    ['my--clip...final.webm', 'my clip final'],
    // Repeated separators and stray spaces.
    ['  trip   to   the   sea  .mp4', 'trip to the sea'],
    ['__leading_and_trailing__.mp4', 'leading and trailing'],
  ];
  it.each(cases)('%s -> %s', (file, name) => {
    expect(nameFromFileName(file)).toBe(name);
  });

  it('leaves out characters a file name cannot hold on any system, and control and invisible characters', () => {
    expect(nameFromFileName('a<b>c:d"e|f?g*h.mp4')).toBe('a b c d e f g h');
    expect(nameFromFileName('folder\\clip.mp4')).toBe('clip');
    expect(safeProjectName('Trip: Day 1 / Beach?')).toBe('Trip Day 1 Beach');
    expect(safeProjectName('tab\there\u0000\u0007and\u200bzero\u202ewidth')).toBe('tab hereandzerowidth');
    expect(safeProjectName('...hidden')).toBe('hidden');
    expect(safeProjectName('ends with dots...  ')).toBe('ends with dots');
  });

  it('keeps unicode: accents, scripts and emoji (in one form, so the same name is one name)', () => {
    expect(nameFromFileName('Café_crème.mov')).toBe('Café crème');
    expect(safeProjectName('Cafe\u0301')).toBe('Caf\u00e9'); // decomposed (as macOS stores it) becomes composed
    expect(nameFromFileName('東京_旅行.mp4')).toBe('東京 旅行');
    expect(nameFromFileName('Отпуск_2026.mp4')).toBe('Отпуск 2026');
    expect(nameFromFileName('🎉_party_👩‍👩‍👧.mp4')).toBe('🎉 party 👩‍👩‍👧');
  });

  it('cuts long names to about 60 characters, on a word when it can, never inside a character', () => {
    const long = nameFromFileName(`${'word '.repeat(30)}.mp4`);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith('word')).toBe(true);
    const emoji = safeProjectName('👩‍👩‍👧'.repeat(80));
    expect(new TextEncoder().encode(emoji).length).toBeLessThanOrEqual(180);
    expect(emoji.length % '👩‍👩‍👧'.length).toBe(0);
    expect(safeProjectName('x'.repeat(200))).toHaveLength(60);
  });

  it('gives Windows device names a word after them, and empty names stay empty', () => {
    expect(safeProjectName('CON')).toBe('CON project');
    expect(safeProjectName('nul')).toBe('nul project');
    expect(nameFromFileName('COM1.mp4')).toBe('COM1 project');
    expect(nameFromFileName('lpt9.mov')).toBe('lpt9 project');
    expect(safeProjectName('CONSOLE')).toBe('CONSOLE');
    expect(nameFromFileName('.mp4')).toBe('');
    expect(nameFromFileName('___.mov')).toBe('');
    expect(safeProjectName('  :/?*  ')).toBe('');
    expect(safeProjectName('')).toBe('');
  });
});

describe('name clashes', () => {
  it('a taken name gets " 2", " 3" after it; only names Cutroom numbered itself count on', () => {
    const taken = new Set(['Trip', 'Trip 2', 'Untitled', 'Untitled 2', 'IMG 1234', 'Trip 2024', 'Holiday 2']);
    expect(firstFreeName('Beach', (n) => taken.has(n))).toBe('Beach');
    expect(firstFreeName('Trip', (n) => taken.has(n))).toBe('Trip 3');
    // More examples: a number in the name is part of the name.
    expect(firstFreeName('IMG 1234', (n) => taken.has(n))).toBe('IMG 1234 2');
    expect(firstFreeName('Trip 2024', (n) => taken.has(n))).toBe('Trip 2024 2');
    expect(firstFreeName('Holiday 2', (n) => taken.has(n))).toBe('Holiday 2 2');
    // "Untitled N" is Cutroom's own numbering: it counts on.
    expect(firstFreeName('Untitled', (n) => taken.has(n))).toBe('Untitled 3');
    expect(firstFreeName('Untitled 2', (n) => taken.has(n))).toBe('Untitled 3');
    expect(firstFreeName('x'.repeat(60), (n) => n === 'x'.repeat(60))).toBe(`${'x'.repeat(58)} 2`);
  });
});

describe('names: hostile input', () => {
  it('drops invisible and blank-looking characters, and lone halves of characters', () => {
    const cp = (...c: number[]) => String.fromCodePoint(...c);
    expect(safeProjectName(`x${cp(0xe0041, 0xe0042)}y`)).toBe('xy'); // tag characters
    expect(safeProjectName(`x${cp(0x3164)}y`)).toBe('xy'); // Hangul filler
    expect(safeProjectName(`x${cp(0x2800)}y`)).toBe('xy'); // braille blank
    expect(safeProjectName(`x${cp(0x34f)}y`)).toBe('xy'); // combining grapheme joiner
    expect(safeProjectName(`x${cp(0xfe0f)}y${cp(0xe0100)}`)).toBe('xy'); // variation selectors
    expect(safeProjectName(`${String.fromCharCode(0xd800)}x${String.fromCharCode(0xdc00)}`)).toBe('x'); // lone surrogates
    expect(safeProjectName(`${cp(0x202e)}exe.mp4`)).toBe('exe.mp4');
    expect(safeProjectName(cp(0x3164))).toBe('');
  });
  it('catches every Windows device name, with superscript digits and the console names', () => {
    for (const n of ['COM\u00b9', 'com\u00b2', 'LPT\u00b3', 'CONIN$', 'conout$', 'con .txt', 'AUX.mp4'].map((x) => x.replace(/\\u00(b[923])/g, (_m, h) => String.fromCharCode(parseInt(h, 16))))) {
      expect(safeProjectName(n).endsWith(' project')).toBe(true);
    }
    expect(safeProjectName('COM10')).toBe('COM10');
  });
  it('the project name keeps ".json" in a name: only ".cutroom" is the extension', async () => {
    const { projectNameFromPath } = await import('../../src/shared/api');
    expect(projectNameFromPath('/p/x.json.cutroom')).toBe('x.json');
    expect(projectNameFromPath('/p/Beach/project.cutroom.json')).toBe('Beach');
    expect(projectNameFromPath('/p/Trip.cutroom.json')).toBe('Trip');
  });
});

describe('the name in the project', () => {
  it('the first video names an unnamed project, once; audio does not', () => {
    const ed = newProject();
    expect(autoProjectName(ed.doc, [{ kind: 'audio', name: 'song.wav' }])).toBeNull();
    expect(autoProjectName(ed.doc, [{ kind: 'audio', name: 'song.wav' }, { kind: 'video', name: 'IMG_0042.MOV' }])).toBe('IMG 0042');
    run(ed, { type: 'batch', label: 'Imported', commands: [{ type: 'addMedia', media: media('m1') }, { type: 'setSettings', settings: { name: 'IMG 0042' } }] });
    expect(ed.doc.settings).toMatchObject({ name: 'IMG 0042' });
    expect(ed.doc.settings.autoName).toBeUndefined();
    expect(autoProjectName(ed.doc, [{ kind: 'video', name: 'other.mp4' }])).toBeNull();
    // Undo takes the name back with the import: unnamed again, so the next first video names it.
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.settings).toMatchObject({ name: 'Untitled', autoName: true });
  });

  it('a project someone named is never named by a video', () => {
    const ed = newProject();
    run(ed, { type: 'setSettings', settings: { name: 'My trip' } });
    expect(ed.doc.settings.autoName).toBeUndefined();
    expect(autoProjectName(ed.doc, [{ kind: 'video', name: 'IMG_0042.MOV' }])).toBeNull();
    // Older projects (no autoName) are never renamed either.
    expect(autoProjectName(emptyDoc('Untitled'), [{ kind: 'video', name: 'IMG_0042.MOV' }])).toBeNull();
  });

  it('refuses names a file can not have (agents and the page send names through the same check)', () => {
    expect(() => validateCommand({ type: 'setSettings', settings: { name: 'Trip: Day 1' } })).toThrow(CommandError);
    expect(() => validateCommand({ type: 'setSettings', settings: { name: ' Trip' } })).toThrow(/can't be a project name/);
    expect(() => validateCommand({ type: 'setSettings', settings: { name: 'x'.repeat(61) } })).toThrow(/60 characters/);
    expect(validateCommand({ type: 'setSettings', settings: { name: 'Trip Day 1' } })).toEqual({ type: 'setSettings', settings: { name: 'Trip Day 1' } });
  });

  it('a file with autoName reads back; a bad value is refused', async () => {
    const dir = tempDir();
    const path = join(dir, 'Untitled.cutroom');
    await writeProject(path, newProject().toFile());
    expect((await readProject(path)).file.doc.settings.autoName).toBe(true);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    raw.doc.settings.autoName = 'yes';
    writeFileSync(path, JSON.stringify(raw));
    await expect(readProject(path)).rejects.toThrow(/autoName/);
  });

  it('nothing in it: no media, clips or comments', () => {
    const ed = newProject();
    expect(isEmptyProject(ed.doc)).toBe(true);
    run(ed, { type: 'addMedia', media: media('m1') });
    expect(isEmptyProject(ed.doc)).toBe(false);
  });
});

describe('a moved project folder (rename)', () => {
  it('moves media paths under the folder in the document and every undo step; others stay', () => {
    const ed = newProject();
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run(ed, { type: 'addMedia', media: { ...media('in'), path: '/p/Untitled/media/a.mp4' } });
    run(ed, { type: 'addMedia', media: { ...media('out'), path: '/elsewhere/b.mp4' } });
    run(ed, { type: 'addMedia', media: { ...media('near'), path: '/p/Untitled 2/c.mp4' } });
    run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'in', start: 0, in: 0, out: 30 } });
    const seen: number[] = [];
    ed.subscribe(() => seen.push(ed.version));
    expect(ed.relocate('/p/Untitled', '/p/Trip')).toBe(1);
    expect(ed.doc.media.map((m) => m.path)).toEqual(['/p/Trip/media/a.mp4', '/elsewhere/b.mp4', '/p/Untitled 2/c.mp4']);
    expect(seen).toHaveLength(1); // listeners told; no version, no History line
    expect(ed.history).toHaveLength(4);
    ed.undo({ author: USER, baseVersion: ed.version });
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.media.map((m) => m.path)).toEqual(['/p/Trip/media/a.mp4', '/elsewhere/b.mp4']);
    ed.redo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.media[0].path).toBe('/p/Trip/media/a.mp4');
    expect(movedPath('C:\\p\\Old\\media\\x.mp4', [{ from: 'C:\\p\\Old', to: 'C:\\p\\New' }])).toBe('C:\\p\\New\\media\\x.mp4');
    expect(movedPath('/p/Older/x.mp4', [{ from: '/p/Old', to: '/p/New' }])).toBe('/p/Older/x.mp4');
  });
});

describe('where project files go (main process)', () => {
  let root: string;
  beforeEach(() => {
    root = join(tempDir(), 'Cutroom');
  });

  it('a new project: <projects>/Untitled/Untitled.cutroom, then "Untitled 2" when that is taken', async () => {
    expect(await newProjectPlace(root)).toMatchObject({ name: 'Untitled', path: join(root, 'Untitled', 'Untitled.cutroom') });
    mkdirSync(join(root, 'Untitled'), { recursive: true });
    expect(await newProjectPlace(root)).toMatchObject({ name: 'Untitled 2', path: join(root, 'Untitled 2', 'Untitled 2.cutroom') });
    // A file with that name counts as taken too (it would clash with the folder).
    writeFileSync(join(root, 'Untitled 2'), 'x');
    expect((await newProjectPlace(root)).name).toBe('Untitled 3');
  });

  it('renaming a project in its own folder moves the folder; elsewhere only the file; it never clashes with itself', async () => {
    const own = join(root, 'Trip', 'Trip.cutroom');
    mkdirSync(join(root, 'Trip'), { recursive: true });
    writeFileSync(own, '{}');
    expect(await inOwnFolder(own, root)).toBe(true);
    expect(await freePlace(own, 'Beach', root)).toMatchObject({ name: 'Beach', path: join(root, 'Beach', 'Beach.cutroom') });
    expect(await freePlace(own, 'Trip', root)).toMatchObject({ name: 'Trip', path: own });
    mkdirSync(join(root, 'Beach'));
    expect((await freePlace(own, 'Beach', root)).name).toBe('Beach 2');
    // Opened from anywhere else: renamed where it is.
    const desk = join(tempDir(), 'Desktop');
    mkdirSync(desk);
    const loose = join(desk, 'cut.cutroom');
    writeFileSync(loose, '{}');
    writeFileSync(join(desk, 'Taken.cutroom'), '{}');
    expect(await inOwnFolder(loose, root)).toBe(false);
    expect(await freePlace(loose, 'Mine', root)).toMatchObject({ name: 'Mine', path: join(desk, 'Mine.cutroom') });
    expect((await freePlace(loose, 'Taken', root)).name).toBe('Taken 2');
    await expect(freePlace(loose, ' ?? ', root)).rejects.toThrow(/at least one letter/);
  });

  it('moves the folder with its media and backup; relative media paths keep working', async () => {
    const dir = join(root, 'Untitled');
    const path = join(dir, 'Untitled.cutroom');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const video = join(dir, 'media', 'a.mp4');
    writeFileSync(video, 'video');
    const ed = newProject();
    const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
    run(ed, { type: 'addMedia', media: { ...media('m1'), path: video } });
    run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 30 } });
    await writeProject(path, ed.toFile());
    await writeProject(path, ed.toFile()); // the second write keeps the first as the backup
    expect(existsSync(backupPathFor(path))).toBe(true);

    const place = await freePlace(path, 'Trip Day 1', root);
    const moved = await moveProject(path, place.path);
    expect(moved).toEqual({ path: join(root, 'Trip Day 1', 'Trip Day 1.cutroom'), folder: { from: dir, to: join(root, 'Trip Day 1') } });
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(join(root, 'Trip Day 1')).sort()).toEqual(['.Trip Day 1.cutroom.bak', 'Trip Day 1.cutroom', 'media']);
    const opened = await readProject(moved.path);
    expect(opened.file.doc.media[0].path).toBe(join(root, 'Trip Day 1', 'media', 'a.mp4'));
    expect(readFileSync(opened.file.doc.media[0].path, 'utf8')).toBe('video');
  });

  /** A fake Trash: moves things into a folder of the test's own. */
  const trashInto = (bin: string) => async (p: string) => {
    mkdirSync(bin, { recursive: true });
    const { renameSync } = await import('node:fs');
    renameSync(p, join(bin, `${readdirSync(bin).length}-${p.split(/[\\/]/).pop()}`));
  };
  const stamp = (p: string) => {
    const st = statSync(p);
    return { mtimeMs: st.mtimeMs, size: st.size };
  };

  it('moves a never-used new project to the Trash (the whole folder when it holds only its own files)', async () => {
    const bin = join(tempDir(), 'Trash');
    const dir = join(root, 'Untitled');
    const path = join(dir, 'Untitled.cutroom');
    mkdirSync(join(dir, 'media', 'derived'), { recursive: true });
    await writeProject(path, newProject().toFile());
    await writeProject(path, newProject().toFile());
    writeFileSync(lockPathFor(path), '{}');
    writeFileSync(join(dir, '.Untitled.cutroom.0123456789ab.tmp'), 'half');
    expect(await removeEmptyProject(path, root, stamp(path), trashInto(bin))).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(bin)).toEqual(['0-Untitled']); // recoverable

    // Something else in the folder: only the project file and its backup go; the rest stays.
    const dir2 = join(root, 'Untitled 2');
    const path2 = join(dir2, 'Untitled 2.cutroom');
    mkdirSync(join(dir2, 'media'), { recursive: true });
    await writeProject(path2, newProject('Untitled 2').toFile());
    await writeProject(path2, newProject('Untitled 2').toFile());
    writeFileSync(join(dir2, 'mine.txt'), 'keep me');
    writeFileSync(join(dir2, 'media', 'keep.mp4'), 'keep me too');
    expect(await removeEmptyProject(path2, root, stamp(path2), trashInto(bin))).toEqual([path2, backupPathFor(path2)]);
    expect(readdirSync(dir2).sort()).toEqual(['media', 'mine.txt']);
  });

  it('never removes a project that is named, has History, changed on disk, is not in its own folder, or whose folder is a link', async () => {
    const bin = join(tempDir(), 'Trash');
    const make = async (name: string, ed = newProject(name)) => {
      const path = join(root, name, `${name}.cutroom`);
      mkdirSync(join(root, name, 'media'), { recursive: true });
      await writeProject(path, ed.toFile());
      return path;
    };
    // Named (no autoName): "Launch video" with nothing in it stays.
    const named = await make('Launch video', new Editor({ ...newProject().toFile(), doc: { ...emptyDoc('Launch video') } }));
    expect(await removeEmptyProject(named, root, stamp(named), trashInto(bin))).toEqual([]);
    // History (something was done and undone): stays.
    const used = newProject('Wedding');
    run(used, { type: 'setSettings', settings: { width: 1080, height: 1920 } });
    used.undo({ author: USER, baseVersion: used.version });
    const wedding = await make('Wedding', used);
    expect(await removeEmptyProject(wedding, root, stamp(wedding), trashInto(bin))).toEqual([]);
    // Written by someone else since (another size or time): stays.
    const changed = await make('Untitled');
    const before = stamp(changed);
    writeFileSync(changed, readFileSync(changed, 'utf8') + ' ');
    expect(await removeEmptyProject(changed, root, before, trashInto(bin))).toEqual([]);
    expect(await removeEmptyProject(changed, root, null, trashInto(bin))).toEqual([]);
    // Not in its own folder in the projects folder.
    const desk = tempDir();
    const loose = join(desk, 'cut.cutroom');
    await writeProject(loose, newProject('cut').toFile());
    expect(await removeEmptyProject(loose, root, stamp(loose), trashInto(bin))).toEqual([]);
    // Its folder is a link to somewhere else.
    const elsewhere = join(tempDir(), 'Hidden');
    mkdirSync(elsewhere);
    await writeProject(join(elsewhere, 'Hidden.cutroom'), newProject('Hidden').toFile());
    writeFileSync(join(elsewhere, '.env'), 'secret');
    const { symlinkSync } = await import('node:fs');
    symlinkSync(elsewhere, join(root, 'Hidden'));
    const viaLink = join(root, 'Hidden', 'Hidden.cutroom');
    expect(await removeEmptyProject(viaLink, root, stamp(viaLink), trashInto(bin))).toEqual([]);
    expect(readdirSync(elsewhere).sort()).toEqual(['.env', 'Hidden.cutroom', 'media']);
    expect(existsSync(bin)).toBe(false);
  });

  it('a rename never replaces anything: a copy saved next to the project, a folder, a broken link, a backup', async () => {
    const dir = join(root, 'Trip');
    const path = join(dir, 'Trip.cutroom');
    mkdirSync(join(dir, 'media'), { recursive: true });
    await writeProject(path, newProject('Trip').toFile());
    // "Save a copy" put "Trip copy.cutroom" in the project's own folder: that name is taken.
    writeFileSync(join(dir, 'Trip copy.cutroom'), 'THE COPY');
    const place = await freePlace(path, 'Trip copy', root);
    expect(place).toMatchObject({ name: 'Trip copy 2', clash: 'project' });
    const moved = await moveProject(path, place.path);
    expect(readFileSync(join(root, 'Trip copy 2', 'Trip copy.cutroom'), 'utf8')).toBe('THE COPY');
    expect(existsSync(moved.path)).toBe(true);
    // A broken link where the folder would go counts as taken.
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(root, 'nowhere'), join(root, 'B'));
    expect((await freePlace(moved.path, 'B', root)).name).toBe('B 2');
    // Something that appears after the check is never replaced: the move stops (the caller tries the next name).
    mkdirSync(join(root, 'Late'));
    await expect(moveProject(moved.path, join(root, 'Late', 'Late.cutroom'))).rejects.toBeInstanceOf(PlaceTakenError);
    expect(readdirSync(join(root, 'Late'))).toEqual([]);
    // Renaming the file in its folder never replaces a file there either, nor its backup.
    const desk = tempDir();
    const a = join(desk, 'A.cutroom');
    await writeProject(a, newProject('A').toFile());
    await writeProject(a, newProject('A').toFile());
    writeFileSync(join(desk, 'B.cutroom'), 'OTHER');
    await expect(moveProject(a, join(desk, 'B.cutroom'))).rejects.toBeInstanceOf(PlaceTakenError);
    expect(readFileSync(join(desk, 'B.cutroom'), 'utf8')).toBe('OTHER');
    // An orphan backup at the new name (some other file's, once) is moved aside, never overwritten;
    // the project's own backup takes its place.
    writeFileSync(backupPathFor(join(desk, 'C.cutroom')), 'OTHER BACKUP');
    const ownBackup = readFileSync(backupPathFor(a), 'utf8');
    await moveProject(a, join(desk, 'C.cutroom'));
    expect(readFileSync(`${backupPathFor(join(desk, 'C.cutroom'))}.old`, 'utf8')).toBe('OTHER BACKUP');
    expect(readFileSync(backupPathFor(join(desk, 'C.cutroom')), 'utf8')).toBe(ownBackup);
    // A plain folder with the name: "A folder called ... already exists".
    mkdirSync(join(root, 'Holiday'));
    expect(await freePlace(moved.path, 'Holiday', root)).toMatchObject({ name: 'Holiday 2', clash: 'folder' });
  });

  it('a rename that only changes case is a rename, not a clash', async () => {
    const dir = join(root, 'trip');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const p = join(dir, 'trip.cutroom');
    await writeProject(p, newProject('trip').toFile());
    const place = await freePlace(p, 'Trip', root);
    expect(place.name).toBe('Trip');
    const m = await moveProject(p, place.path);
    expect(readdirSync(root)).toEqual(['Trip']);
    expect(readdirSync(join(root, 'Trip')).filter((n) => n.endsWith('.cutroom'))).toEqual(['Trip.cutroom']);
    expect(existsSync(m.path)).toBe(true);
  });

  it('leftover temp files from a write that was cut off are cleaned, only when old', async () => {
    const dir = tempDir();
    const old = join(dir, '.R15.cutroom.881d54ea5eb5.tmp');
    const fresh = join(dir, '.R16.cutroom.bak.0123456789ab.tmp');
    writeFileSync(old, 'x');
    writeFileSync(fresh, 'y');
    writeFileSync(join(dir, 'notes.tmp'), 'mine');
    const { utimesSync } = await import('node:fs');
    utimesSync(old, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    expect(await cleanLeftoverTemps(dir)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['.R16.cutroom.bak.0123456789ab.tmp', 'notes.tmp']);
  });

  it('keeps one backup: the project as it was before the latest write', async () => {
    const dir = tempDir();
    const path = join(dir, 'Trip.cutroom');
    const ed = newProject('Trip');
    await writeProject(path, ed.toFile());
    expect(existsSync(backupPathFor(path))).toBe(false);
    run(ed, { type: 'addMedia', media: media('m1') });
    await writeProject(path, ed.toFile());
    expect((await readProject(backupPathFor(path))).file.version).toBe(0);
    run(ed, { type: 'addMedia', media: media('m2') });
    await writeProject(path, ed.toFile());
    expect((await readProject(backupPathFor(path))).file.version).toBe(1);
    expect((await readProject(path)).file.version).toBe(2);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('autosave timing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function saver(answer: (file: ProjectFile) => SaveResult | Promise<SaveResult>) {
    const writes: number[] = [];
    const statuses: SaveStatus[] = [];
    const unsaved: boolean[] = [];
    const a = new Autosaver({
      save: async (_t, file) => {
        writes.push(file.version);
        return answer(file);
      },
      saved: () => undefined,
      status: (s) => statuses.push(s),
      unsaved: (u) => unsaved.push(u),
    });
    return { a, writes, statuses, unsaved };
  }
  const ok: SaveResult = { ok: true, path: '/p/x.cutroom', moved: null };

  it('writes a second after the FIRST change not on disk, even while changes keep coming', async () => {
    const { a, writes } = saver(() => ok);
    const ed = newProject();
    a.begin(ed, 't');
    run(ed, { type: 'addMedia', media: media('m1') });
    await vi.advanceTimersByTimeAsync(900);
    run(ed, { type: 'addMedia', media: media('m2') });
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    // One second after the first change, with both changes: later changes never push it back.
    expect(writes).toEqual([2]);
    // Constant edits (every 50 ms): a write every second, so a crash loses at most about a second.
    const at: number[] = [];
    const start = Date.now();
    for (let i = 0; i < 60; i += 1) {
      run(ed, { type: 'addMedia', media: media(`k${i}`) });
      const before = writes.length;
      await vi.advanceTimersByTimeAsync(50);
      if (writes.length > before) at.push(Date.now() - start);
    }
    expect(at.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < at.length; i += 1) expect(at[i] - at[i - 1]).toBeLessThanOrEqual(1050);
    expect(await a.flush()).toBe(true);
    expect(writes.at(-1)).toBe(ed.version);
    expect(a.unsaved).toBe(false);
  });

  it('keeps caption text being typed as a draft at most a second after typing starts, and clears it when committed', async () => {
    const drafts: unknown[] = [];
    const a = new Autosaver({ save: async () => ok, saved: () => undefined, status: () => undefined, unsaved: () => undefined, saveDraft: async (_t, d) => drafts.push(d) });
    a.begin(newProject(), 't');
    a.draft({ clipId: 'c1', text: 'H' });
    await vi.advanceTimersByTimeAsync(500);
    a.draft({ clipId: 'c1', text: 'Hel' });
    await vi.advanceTimersByTimeAsync(500);
    expect(drafts).toEqual([{ clipId: 'c1', text: 'Hel' }]);
    a.draft({ clipId: 'c1', text: 'Hello' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(drafts.at(-1)).toEqual({ clipId: 'c1', text: 'Hello' });
    a.draft(null);
    expect(drafts.at(-1)).toBeNull();
  });

  it('after "Save somewhere else", changes made while its dialog was open are still written', async () => {
    const { a, writes } = saver(() => ok);
    const ed = newProject();
    a.begin(ed, 't');
    const atDialog = ed.version;
    run(ed, { type: 'addMedia', media: media('during') });
    a.savedElsewhere(atDialog);
    expect(a.unsaved).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes).toEqual([ed.version]);
    expect(a.unsaved).toBe(false);
  });

  it('a new project is written at once; flush writes now; nothing to write writes nothing', async () => {
    const { a, writes } = saver(() => ok);
    const ed = newProject();
    a.begin(ed, 't', { writeNow: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual([0]);
    expect(await a.flush()).toBe(true);
    expect(writes).toEqual([0]);
  });

  it('a failed write shows its problem, keeps the changes as not saved, and tries again', async () => {
    let fail = true;
    const { a, writes, statuses, unsaved } = saver(() => (fail ? { ok: false, problem: 'readonly', message: "Can't save to this folder." } : ok));
    const ed = newProject();
    a.begin(ed, 't');
    run(ed, { type: 'addMedia', media: media('m1') });
    expect(await a.flush()).toBe(false);
    expect(a.status).toMatchObject({ problem: 'readonly', message: "Can't save to this folder." });
    expect(a.unsaved).toBe(true);
    fail = false;
    await vi.advanceTimersByTimeAsync(10_000); // the retry
    expect(writes).toHaveLength(2);
    expect(a.status.problem).toBeNull();
    expect(a.unsaved).toBe(false);
    expect(statuses.map((s) => s.problem)).toEqual(['readonly', null]);
    expect(unsaved.at(-1)).toBe(false);
  });

  it('says "Saving…" only when a write is slow', async () => {
    let release: () => void = () => undefined;
    const { a, statuses } = saver(() => new Promise<SaveResult>((r) => (release = () => r(ok))));
    const ed = newProject();
    a.begin(ed, 't');
    run(ed, { type: 'addMedia', media: media('m1') });
    const done = a.flush();
    await vi.advanceTimersByTimeAsync(300);
    expect(a.status.slow).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(a.status.slow).toBe(true);
    release();
    expect(await done).toBe(true);
    expect(a.status.slow).toBe(false);
    expect(statuses.map((s) => s.slow)).toEqual([true, false]);
  });

  it('an answer for a project that closed meanwhile changes nothing', async () => {
    const { a } = saver(() => ({ ok: false, problem: 'closed', message: 'gone' }));
    const ed = newProject();
    a.begin(ed, 't');
    run(ed, { type: 'addMedia', media: media('m1') });
    expect(await a.flush()).toBe(false);
    expect(a.status.problem).toBeNull();
  });
});

describe('agents rename the project', () => {
  const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
  const host = (taken: string[] = []): MediaHost => ({
    probe: async () => media('x').probe,
    derive: async () => {
      throw new Error('no');
    },
    importFile: async (p) => ({ path: p, name: p.split('/').pop()!, kind: 'video', probe: media('x').probe }),
    freeProjectName: async (n) => ({ name: firstFreeName(n, (c) => taken.includes(c)), clash: taken.includes(n) ? 'project' : null }),
  });

  it('renameProject: one change, cleaned, numbered when taken, author-tagged', async () => {
    const ed = newProject();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, host(['Launch']));
    expect(await s.call('renameProject', ['Launch'])).toMatchObject({ name: 'Launch 2', note: expect.stringContaining('Another project is called "Launch"') });
    const c = s.finish('Named it')!;
    expect(c.changes).toEqual(['Renamed the project to "Launch 2"']);
    const entry = ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
    expect(entry.author.name).toBe('Claude');
    expect(ed.doc.settings).toMatchObject({ name: 'Launch 2' });
    expect(ed.doc.settings.autoName).toBeUndefined();
    const s2 = new ScriptSession(ed.toFile(), VIEW, AGENT, host());
    expect(await s2.call('renameProject', ['Trip: Day 1'])).toMatchObject({ name: 'Trip Day 1', note: expect.stringContaining("Names can't use") });
    await expect(new ScriptSession(ed.toFile(), VIEW, AGENT, host()).call('renameProject', [' ?? '])).rejects.toThrow(/at least one letter/);
    await expect(new ScriptSession(ed.toFile(), VIEW, AGENT, host()).call('renameProject', [42])).rejects.toThrow(/as text/);
  });

  it('is refused where the project can not be renamed (the headless server)', async () => {
    const { freeProjectName: _drop, ...headless } = host();
    await expect(new ScriptSession(newProject().toFile(), VIEW, AGENT, headless).call('renameProject', ['Trip'])).rejects.toThrow(/only while it is open in Cutroom/);
  });

  it("an agent's import of the first video names an unnamed project (in the same script)", async () => {
    const ed = newProject();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, host());
    await s.call('media.import', ['media/IMG_0042.MOV']);
    await s.call('media.import', ['media/second.mp4']);
    const c = s.finish()!;
    ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion, viaImport: c.viaImport });
    expect(ed.doc.settings.name).toBe('IMG 0042');
  });
});

describe('trust follows a renamed project and goes with a removed one', () => {
  it('moves saved-project, folder and per-project file entries without adding any; forgets them on removal', async () => {
    const { TrustStore } = await import('../../src/main/mediaAccess');
    const dir = tempDir();
    const store = new TrustStore(join(dir, 'trust.json'));
    await store.addSavedProject('/p/Untitled/Untitled.cutroom');
    await store.addFolder('/p/Untitled');
    await store.addFiles([{ real: '/p/Untitled/media/a.mp4', id: { dev: 1, ino: 2, size: 3 } }], '/p/Untitled/Untitled.cutroom');
    await store.addFiles([{ real: '/elsewhere/b.mp4', id: { dev: 1, ino: 4, size: 5 } }], '/p/Untitled/Untitled.cutroom');
    const before = store.count;
    await store.moveProject('/p/Untitled/Untitled.cutroom', '/p/Trip/Trip.cutroom', { from: '/p/Untitled', to: '/p/Trip' });
    expect(store.count).toBe(before);
    expect(store.isSavedProject('/p/Trip/Trip.cutroom')).toBe(true);
    expect(store.isSavedProject('/p/Untitled/Untitled.cutroom')).toBe(false);
    expect(store.hasFolder('/p/Trip')).toBe(true);
    expect(store.hasFile('/p/Trip/media/a.mp4', { dev: 1, ino: 2, size: 3 }, '/p/Trip/Trip.cutroom')).toBe(true);
    expect(store.hasFile('/elsewhere/b.mp4', { dev: 1, ino: 4, size: 5 }, '/p/Trip/Trip.cutroom')).toBe(true);
    // Saved to disk too.
    const again = new TrustStore(join(dir, 'trust.json'));
    await again.load();
    expect(again.isSavedProject('/p/Trip/Trip.cutroom')).toBe(true);
    await again.forgetProject('/p/Trip/Trip.cutroom', '/p/Trip');
    expect(again.count).toBe(0);
  });
});
