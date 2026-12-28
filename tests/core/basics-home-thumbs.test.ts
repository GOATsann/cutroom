/**
 * Home's pictures: every project's thumbnail arrives however the list is drawn meanwhile (answers
 * are dropped only when Home closed), and a project whose picked file is gone or unreadable shows
 * the next usable picture on its timeline, read only when the project may read it without asking.
 */
import { describe, expect, it } from 'vitest';
import { MAX_THUMB_PICKS, metaFromText, thumbFromPicks, thumbPick, thumbPicks, type ThumbPick, type ThumbSteps } from '../../src/main/homeList';
import { HomeThumbs, type ThumbRow } from '../../src/renderer/src/homeThumbs';
import { makeEditor, media, run } from './helpers';

/** Promises a test answers by hand, one per asked id. */
function asks() {
  const waiting = new Map<string, (thumb: string | null) => void>();
  const order: string[] = [];
  return {
    order,
    ask: (id: string) =>
      new Promise<string | null>((resolve) => {
        order.push(id);
        waiting.set(id, resolve);
      }),
    answer: async (id: string, thumb: string | null) => {
      waiting.get(id)!(thumb);
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

/** Home as React runs it: every picture that arrives changes the list, and the changed list is handed to `want` again. */
function home(count: number) {
  const a = asks();
  let rows: ThumbRow[] = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, thumb: null, thumbPending: true }));
  const thumbs = new HomeThumbs(a.ask, (id, thumb) => {
    rows = rows.map((r) => (r.id === id ? { ...r, thumb, thumbPending: false } : r));
    thumbs.want(rows);
  });
  return { a, thumbs, rows: () => rows, set: (next: ThumbRow[]) => (rows = next) };
}

describe('Home asks for every picture once and keeps every answer', () => {
  it('all pictures arrive, though the first one redraws the list while the others are on their way', async () => {
    const h = home(5);
    h.thumbs.want(h.rows());
    expect(h.a.order).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    // The first answer redraws the list (and `want` runs again) before the others come.
    await h.a.answer('p0', 'data:image/jpeg;base64,0');
    expect(h.rows().filter((r) => r.thumb).map((r) => r.id)).toEqual(['p0']);
    for (const id of ['p3', 'p1', 'p4', 'p2']) await h.a.answer(id, `data:image/jpeg;base64,${id}`);
    expect(h.rows().map((r) => r.thumb)).toEqual(['data:image/jpeg;base64,0', 'data:image/jpeg;base64,p1', 'data:image/jpeg;base64,p2', 'data:image/jpeg;base64,p3', 'data:image/jpeg;base64,p4']);
    // Nothing was asked twice.
    expect(h.a.order).toHaveLength(5);
  });

  it('a list read again in the same visit keeps its pictures without asking again', async () => {
    const h = home(2);
    h.thumbs.want(h.rows());
    await h.a.answer('p0', 'one');
    await h.a.answer('p1', 'two');
    // Duplicate or Undo of a Move to Trash reads the list again: every row comes back without its picture.
    h.set([
      { id: 'p0', thumb: null, thumbPending: true },
      { id: 'p1', thumb: null, thumbPending: true },
      { id: 'p2', thumb: null, thumbPending: true },
    ]);
    h.thumbs.want(h.rows());
    expect(h.rows().map((r) => r.thumb)).toEqual(['one', 'two', null]);
    expect(h.a.order).toEqual(['p0', 'p1', 'p2']);
  });

  it('answers that come after Home closed are dropped, and the next visit asks again', async () => {
    const h = home(2);
    h.thumbs.want(h.rows());
    h.thumbs.close();
    await h.a.answer('p0', 'late');
    expect(h.rows().every((r) => r.thumb === null)).toBe(true);
    // Home shows again: both are asked for again, and this time the answers land.
    h.thumbs.want(h.rows());
    expect(h.a.order).toEqual(['p0', 'p1', 'p0', 'p1']);
    await h.a.answer('p0', 'fresh');
    expect(h.rows()[0].thumb).toBe('fresh');
  });

  it('a row with no picture to make, or one that fails, is left alone', async () => {
    const a = asks();
    const got: string[] = [];
    const thumbs = new HomeThumbs(
      (id) => (id === 'bad' ? Promise.reject(new Error('no')) : a.ask(id)),
      (id) => got.push(id),
    );
    thumbs.want([
      { id: 'none', thumb: null, thumbPending: false },
      { id: 'has', thumb: 'x', thumbPending: false },
      { id: 'bad', thumb: null, thumbPending: true },
      { id: 'empty', thumb: null, thumbPending: true },
    ]);
    expect(a.order).toEqual(['empty']);
    await a.answer('empty', null);
    expect(got).toEqual([]);
  });
});

/** A timeline: main footage a.mp4 then b.mp4 on V1, a logo above them on V2, a still at the end. */
function timeline() {
  const ed = makeEditor();
  run(ed, { type: 'addTrack', track: { id: 'v2', name: 'V2', kind: 'video' } });
  run(ed, { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } });
  run(ed, { type: 'addTrack', track: { id: 'a1', name: 'A1', kind: 'audio' } });
  for (const id of ['a', 'b', 'logo']) run(ed, { type: 'addMedia', media: { ...media(id), path: `/f/${id}.mp4` } });
  run(ed, { type: 'addMedia', media: { ...media('pic'), path: '/f/pic.png', kind: 'image' } });
  run(ed, { type: 'addMedia', media: { ...media('song', 10, 'audio'), path: '/f/song.mp3' } });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: 'v1', mediaId: 'a', start: 0, in: 0, out: 90 } });
  run(ed, { type: 'addClip', clip: { id: 'c2', trackId: 'v1', mediaId: 'b', start: 90, in: 30, out: 120 } });
  run(ed, { type: 'addClip', clip: { id: 'c3', trackId: 'v1', mediaId: 'a', start: 180, in: 0, out: 60 } });
  run(ed, { type: 'addClip', clip: { id: 'c4', trackId: 'v2', mediaId: 'logo', start: 0, in: 0, out: 90 } });
  run(ed, { type: 'addClip', clip: { id: 'c5', trackId: 'v1', mediaId: 'pic', start: 240, in: 0, out: 60 } });
  run(ed, { type: 'addClip', clip: { id: 'c6', trackId: 'a1', mediaId: 'song', start: 0, in: 0, out: 300 } });
  return ed;
}

describe('the pictures a thumbnail may show', () => {
  it('the usual frame first, then the first frame of each other file on the timeline, one per file', () => {
    const doc = timeline().doc;
    const picks = thumbPicks(doc);
    // A second into the lowest track; then, in timeline order (lowest track first): the logo above it, b, the still.
    expect(picks).toEqual([
      { path: '/f/a.mp4', kind: 'video', seconds: 1 },
      { path: '/f/logo.mp4', kind: 'video', seconds: 0 },
      { path: '/f/b.mp4', kind: 'video', seconds: 1 },
      { path: '/f/pic.png', kind: 'image', seconds: 0 },
    ]);
    // The first is what Home always showed, and audio never gives a picture.
    expect(thumbPick(doc)).toEqual(picks[0]);
    expect(picks.some((p) => p.path.endsWith('song.mp3'))).toBe(false);
    expect(thumbPicks(doc, 2)).toEqual(picks.slice(0, 2));
  });

  it('are at most a handful, and none for a timeline without pictures', () => {
    const ed = makeEditor();
    run(ed, { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } });
    expect(thumbPicks(ed.doc)).toEqual([]);
    for (let i = 0; i < 12; i += 1) {
      run(ed, { type: 'addMedia', media: { ...media(`m${i}`), path: `/f/m${i}.mp4` } });
      run(ed, { type: 'addClip', clip: { id: `c${i}`, trackId: 'v1', mediaId: `m${i}`, start: i * 60, in: 0, out: 60 } });
    }
    const picks = thumbPicks(ed.doc);
    expect(picks).toHaveLength(MAX_THUMB_PICKS);
    expect(new Set(picks.map((p) => p.path)).size).toBe(MAX_THUMB_PICKS);
  });

  it('are kept with what Home knows of the project file', () => {
    const file = timeline().toFile();
    const meta = metaFromText('/p/T/T.cutroom', JSON.stringify(file), { mtimeMs: 1, size: 2 });
    expect(meta.pick).toEqual({ path: '/f/a.mp4', kind: 'video', seconds: 1 });
    expect(meta.morePicks?.map((p) => p.path)).toEqual(['/f/logo.mp4', '/f/b.mp4', '/f/pic.png']);
  });
});

describe('the thumbnail comes from the first usable picture', () => {
  const picks: ThumbPick[] = [
    { path: '/f/a.mp4', kind: 'video', seconds: 1 },
    { path: '/f/b.mp4', kind: 'video', seconds: 0 },
    { path: '/f/c.png', kind: 'image', seconds: 0 },
  ];
  /** Steps over a made-up disk: which files exist, which the project may read, which give a picture. */
  function steps(o: { gone?: string[]; refused?: string[]; unreadable?: string[]; cached?: string[] }) {
    const read: string[] = [];
    const s: ThumbSteps<string> = {
      find: async (p) => (o.gone?.includes(p.path) ? null : p.path),
      cached: async (file) => (o.cached?.includes(file) ? `cached:${file}` : null),
      allowed: async (p) => !o.refused?.includes(p.path),
      make: async (p, file) => {
        read.push(file);
        return o.unreadable?.includes(p.path) ? null : `made:${file}`;
      },
    };
    return { s, read };
  }

  it('the picked file when it is there', async () => {
    const { s, read } = steps({});
    expect(await thumbFromPicks(picks, s)).toBe('made:/f/a.mp4');
    expect(read).toEqual(['/f/a.mp4']);
  });

  it('the next picture when the picked file is gone', async () => {
    const { s, read } = steps({ gone: ['/f/a.mp4'] });
    expect(await thumbFromPicks(picks, s)).toBe('made:/f/b.mp4');
    expect(read).toEqual(['/f/b.mp4']);
  });

  it('the next picture when the picked file cannot be read', async () => {
    const { s, read } = steps({ unreadable: ['/f/a.mp4', '/f/b.mp4'] });
    expect(await thumbFromPicks(picks, s)).toBe('made:/f/c.png');
    expect(read).toEqual(['/f/a.mp4', '/f/b.mp4', '/f/c.png']);
  });

  it('never reads a file the project may not read without asking, also as a fallback', async () => {
    // The picked file is gone and the next one is outside what the project may read.
    const one = steps({ gone: ['/f/a.mp4'], refused: ['/f/b.mp4'] });
    expect(await thumbFromPicks(picks, one.s)).toBe('made:/f/c.png');
    expect(one.read).toEqual(['/f/c.png']);
    // Nothing allowed: no picture, and nothing was read.
    const none = steps({ refused: ['/f/a.mp4', '/f/b.mp4', '/f/c.png'] });
    expect(await thumbFromPicks(picks, none.s)).toBeNull();
    expect(none.read).toEqual([]);
  });

  it('a picture made before is used without reading the file again', async () => {
    const { s, read } = steps({ gone: ['/f/a.mp4'], cached: ['/f/b.mp4'] });
    expect(await thumbFromPicks(picks, s)).toBe('cached:/f/b.mp4');
    expect(read).toEqual([]);
  });

  it('a picture made for another project is not shown when this one may not read the file', async () => {
    const { s, read } = steps({ refused: ['/f/a.mp4'], cached: ['/f/a.mp4'] });
    expect(await thumbFromPicks(picks, s)).toBe('made:/f/b.mp4');
    expect(read).toEqual(['/f/b.mp4']);
  });

  it('stays empty when nothing is usable', async () => {
    const { s } = steps({ gone: ['/f/a.mp4', '/f/b.mp4', '/f/c.png'] });
    expect(await thumbFromPicks(picks, s)).toBeNull();
    expect(await thumbFromPicks([], s)).toBeNull();
  });
});
