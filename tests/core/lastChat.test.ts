import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LAST_CHAT_FILE, LAST_CHAT_MAX, LastChatStore, cleanLastChats, forgetSession, lastChatFor, movedLastChats, recordLastChat } from '../../src/agent/lastChat';

/** The chat last used with each project (opening a project reopens it). */

let base = '';
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'cutroom-lastchat-'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('the per-project last chat (pure)', () => {
  it('one entry per project, newest first; recording again moves it up and replaces its session', () => {
    let list = recordLastChat([], '/p/a.cutroom', 's1', 't1');
    list = recordLastChat(list, '/p/b.cutroom', 's2', 't2');
    list = recordLastChat(list, '/p/a.cutroom', 's3', 't3');
    expect(list.map((e) => [e.project, e.session])).toEqual([['/p/a.cutroom', 's3'], ['/p/b.cutroom', 's2']]);
    expect(lastChatFor(list, '/p/a.cutroom')).toBe('s3');
    expect(lastChatFor(list, '/p/none.cutroom')).toBeNull();
  });
  it('a session shared by two projects (one chat per kind of video) is the last chat of both', () => {
    let list = recordLastChat([], '/p/a.cutroom', 'shared', 't1');
    list = recordLastChat(list, '/p/b.cutroom', 'shared', 't2');
    expect(lastChatFor(list, '/p/a.cutroom')).toBe('shared');
    expect(lastChatFor(list, '/p/b.cutroom')).toBe('shared');
    // Picking another chat in B changes only B.
    list = recordLastChat(list, '/p/b.cutroom', 'other', 't3');
    expect(lastChatFor(list, '/p/a.cutroom')).toBe('shared');
    expect(lastChatFor(list, '/p/b.cutroom')).toBe('other');
  });
  it('a missing session is forgotten for every project that had it, and no other', () => {
    let list = recordLastChat([], '/p/a.cutroom', 'gone', 't1');
    list = recordLastChat(list, '/p/b.cutroom', 'gone', 't2');
    list = recordLastChat(list, '/p/c.cutroom', 'kept', 't3');
    list = forgetSession(list, 'gone');
    expect(lastChatFor(list, '/p/a.cutroom')).toBeNull();
    expect(lastChatFor(list, '/p/b.cutroom')).toBeNull();
    expect(lastChatFor(list, '/p/c.cutroom')).toBe('kept');
  });
  it('a rename moves the entry with the file; a renamed folder moves every entry inside it', () => {
    let list = recordLastChat([], '/p/Trip/Trip.cutroom', 's1', 't1');
    list = recordLastChat(list, '/p/Other/Other.cutroom', 's2', 't2');
    // Renamed in place (the file only).
    list = movedLastChats(list, '/p/Trip/Trip.cutroom', '/p/Trip/Holiday.cutroom');
    expect(lastChatFor(list, '/p/Trip/Holiday.cutroom')).toBe('s1');
    expect(lastChatFor(list, '/p/Trip/Trip.cutroom')).toBeNull();
    // The project's own folder renamed with it (Cutroom's rename in the projects folder).
    list = movedLastChats(list, '/p/Trip/Holiday.cutroom', '/p/Holiday/Holiday.cutroom', { from: '/p/Trip', to: '/p/Holiday' });
    expect(lastChatFor(list, '/p/Holiday/Holiday.cutroom')).toBe('s1');
    // Only that folder: /p/Trip2 is not inside /p/Trip, and other projects keep theirs.
    list = recordLastChat(list, '/p/Trip2/x.cutroom', 's3', 't3');
    list = movedLastChats(list, '/p/none.cutroom', '/p/none2.cutroom', { from: '/p/Trip', to: '/p/Elsewhere' });
    expect(lastChatFor(list, '/p/Trip2/x.cutroom')).toBe('s3');
    expect(lastChatFor(list, '/p/Other/Other.cutroom')).toBe('s2');
  });
  it('a project moved onto a path that had its own entry takes it over (one entry per path)', () => {
    let list = recordLastChat([], '/p/old.cutroom', 'old', 't1');
    list = recordLastChat(list, '/p/new.cutroom', 'mine', 't2');
    list = movedLastChats(list, '/p/new.cutroom', '/p/old.cutroom');
    expect(list.filter((e) => e.project === '/p/old.cutroom')).toHaveLength(1);
    expect(lastChatFor(list, '/p/old.cutroom')).toBe('mine');
  });
  it('the file is read carefully: bad entries, duplicates and odd session ids are dropped; the list is capped', () => {
    const raw = { v: 1, entries: [{ project: '/a', session: 's1', at: 'x' }, { project: '/a', session: 's2' }, { project: 5, session: 's' }, { project: '/b', session: '../x' }, { project: '/c', session: 's3' }, null] };
    expect(cleanLastChats(raw).map((e) => [e.project, e.session])).toEqual([['/a', 's1'], ['/c', 's3']]);
    expect(cleanLastChats('nonsense')).toEqual([]);
    let big = recordLastChat([], '/p/0', 's', 't');
    for (let i = 1; i < LAST_CHAT_MAX + 20; i += 1) big = recordLastChat(big, `/p/${i}`, 's', 't');
    expect(big).toHaveLength(LAST_CHAT_MAX);
    expect(lastChatFor(big, '/p/0')).toBeNull();
  });
});

describe('the store in the app data folder', () => {
  it('keys by the real path: a link to the project finds the same chat; a rename by Cutroom keeps it', async () => {
    const data = mkdtempSync(join(base, 'data-'));
    const dir = mkdtempSync(join(base, 'proj-'));
    mkdirSync(join(dir, 'Trip'));
    const file = join(dir, 'Trip', 'Trip.cutroom');
    writeFileSync(file, '{}');
    symlinkSync(join(dir, 'Trip'), join(dir, 'link'));
    const store = new LastChatStore(data);
    await store.set(file, 'session-a');
    expect(await store.get(join(dir, 'link', 'Trip.cutroom'))).toBe('session-a');
    // Cutroom renames the project (the main process passes real paths).
    const realFrom = await LastChatStore.key(file);
    const realFromDir = await LastChatStore.key(join(dir, 'Trip'));
    renameSync(join(dir, 'Trip'), join(dir, 'Holiday'));
    renameSync(join(dir, 'Holiday', 'Trip.cutroom'), join(dir, 'Holiday', 'Holiday.cutroom'));
    const moved = join(dir, 'Holiday', 'Holiday.cutroom');
    await store.move(realFrom, await LastChatStore.key(moved), { from: realFromDir, to: await LastChatStore.key(join(dir, 'Holiday')) });
    expect(await store.get(moved)).toBe('session-a');
    // Kept in the data folder, readable only by you; nothing is written into the project.
    expect(statSync(join(data, LAST_CHAT_FILE)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(data, LAST_CHAT_FILE), 'utf8')).entries).toHaveLength(1);
    expect(readFileSync(moved, 'utf8')).toBe('{}');
  });
  it('a missing session is forgotten; a shared one stays for the other project until it is gone', async () => {
    const store = new LastChatStore(mkdtempSync(join(base, 'data-')));
    await store.set('/x/a.cutroom', 'shared');
    await store.set('/x/b.cutroom', 'shared');
    await store.set('/x/c.cutroom', 'other');
    expect(await store.get('/x/a.cutroom')).toBe('shared');
    expect(await store.get('/x/b.cutroom')).toBe('shared');
    await store.forget('shared');
    expect(await store.get('/x/a.cutroom')).toBeNull();
    expect(await store.get('/x/b.cutroom')).toBeNull();
    expect(await store.get('/x/c.cutroom')).toBe('other');
  });
  it('writes one change at a time (none is lost when several arrive together)', async () => {
    const store = new LastChatStore(mkdtempSync(join(base, 'data-')));
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.set(`/x/${i}.cutroom`, `s${i}`)));
    for (let i = 0; i < 12; i += 1) expect(await store.get(`/x/${i}.cutroom`)).toBe(`s${i}`);
    // An unreadable file reads as empty (and is replaced by the next change).
    const broken = mkdtempSync(join(base, 'data-'));
    writeFileSync(join(broken, LAST_CHAT_FILE), '{not json');
    const s2 = new LastChatStore(broken);
    expect(await s2.get('/x/a.cutroom')).toBeNull();
    await s2.set('/x/a.cutroom', 's');
    expect(await s2.get('/x/a.cutroom')).toBe('s');
  });
});
