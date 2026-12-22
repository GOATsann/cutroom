import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GESTURES, SHORTCUTS, SHORTCUT_AREAS, gestureWords, isShortcut, matchShortcut, pressOf, shortcutGuide, shortcutKey, type KeyPress, type Shortcut } from '../../src/renderer/src/shortcuts';
import { wheelAction } from '../../src/renderer/src/timelineMath';

/**
 * One table of keyboard shortcuts. The editor's key handler reads it
 * and the "Keyboard shortcuts" list is drawn from it, so the list matches what the keys do.
 */

const press = (o: Partial<KeyPress> & { key: string }): KeyPress => ({ code: '', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o });
const all: readonly Shortcut[] = SHORTCUTS;

describe('the shortcuts table (shortcuts.ts)', () => {
  it('every shortcut has its own id, an area of the list, words, and at least one key', () => {
    expect(new Set(all.map((s) => s.id)).size).toBe(all.length);
    for (const s of all) {
      expect(SHORTCUT_AREAS, s.id).toContain(s.area);
      expect(s.label.length, s.id).toBeGreaterThan(3);
      expect(s.keys.length, s.id).toBeGreaterThan(0);
    }
    expect(new Set(GESTURES.map((g) => g.id)).size).toBe(GESTURES.length);
    // No gesture borrows a shortcut's id (the list's rows are keyed by id).
    for (const g of GESTURES) expect(all.some((s) => s.id === g.id), g.id).toBe(false);
  });

  it('every written key, pressed, means its own shortcut: none is hidden behind an earlier one', () => {
    for (const s of all) {
      for (const k of s.keys) {
        // A key that means something else while playing (B: a beat) is pressed while playing.
        expect(matchShortcut(pressOf(k), { playing: Boolean(s.whilePlaying) })?.id, `${k} (${s.id})`).toBe(s.id);
      }
    }
  });

  it('reads real key presses as a Mac and a PC send them', () => {
    const id = (p: KeyPress, state = {}) => matchShortcut(p, state)?.id ?? null;
    // Letters match in either case; Shift picks the Shift version where there is one.
    expect(id(press({ key: 's', code: 'KeyS' }))).toBe('split');
    expect(id(press({ key: 'S', code: 'KeyS', shiftKey: true }))).toBe('split');
    expect(id(press({ key: 'Backspace' }))).toBe('delete');
    expect(id(press({ key: 'Delete', shiftKey: true }))).toBe('rippleDelete');
    expect(id(press({ key: 'ArrowLeft' }))).toBe('backFrame');
    expect(id(press({ key: 'ArrowRight', shiftKey: true }))).toBe('forwardSecond');
    expect(id(press({ key: ' ', code: 'Space' }))).toBe('playPause');
    expect(['j', 'k', 'l', 'i', 'o'].map((key) => id(press({ key })))).toEqual(['shuttleBack', 'pause', 'shuttleForward', 'markIn', 'markOut']);
    // "?" is Shift+/ and opens the list; "/" alone plays the range.
    expect(id(press({ key: '?', code: 'Slash', shiftKey: true }))).toBe('shortcuts');
    expect(id(press({ key: '/', code: 'Slash' }))).toBe('playRange');
    // Option changes the character on a Mac: the key's place counts.
    expect(id(press({ key: '˚', code: 'KeyK', altKey: true }))).toBe('keyframeAll');
    expect(id(press({ key: '≈', code: 'KeyX', altKey: true }))).toBe('clearRange');
    // Cmd on a Mac, Ctrl elsewhere.
    expect(id(press({ key: 'e', metaKey: true }))).toBe('export');
    expect(id(press({ key: 'e', ctrlKey: true }))).toBe('export');
    expect(id(press({ key: 'c', metaKey: true, shiftKey: true }))).toBe('commentsPanel');
    expect(id(press({ key: 'c', metaKey: true }))).toBe('copy');
    expect(id(press({ key: 'c' }))).toBe('comment');
    expect(id(press({ key: 'z', metaKey: true, shiftKey: true }))).toBe('redo');
    expect(id(press({ key: 'z', metaKey: true }))).toBe('undo');
    expect(id(press({ key: 's', metaKey: true }))).toBe('saveNow');
    expect(id(press({ key: 's', metaKey: true, shiftKey: true }))).toBe('saveCopy');
    expect(id(press({ key: '\\', code: 'Backslash', metaKey: true }))).toBe('rightSide');
    expect(id(press({ key: 'f', metaKey: true, shiftKey: true }))).toBe('fullScreen');
    expect(id(press({ key: 'f' }))).toBe('follow');
    expect(id(press({ key: 'F6', shiftKey: true }))).toBe('panesBack');
    expect(id(press({ key: 'F6' }))).toBe('panes');
    expect(id(press({ key: '+', shiftKey: true }))).toBe('zoomIn');
    expect(id(press({ key: '=' }))).toBe('zoomIn');
    // A key with Cmd that has no shortcut does nothing (Cmd+L is not "play forwards").
    expect(id(press({ key: 'l', metaKey: true }))).toBeNull();
    expect(id(press({ key: 'q' }))).toBeNull();
  });

  it('while typing only the window-wide keys work; in full-screen video only playback and the way out', () => {
    const typing = all.filter((s) => s.keys.some((k) => matchShortcut(pressOf(k), { typing: true })?.id === s.id)).map((s) => s.id);
    expect(typing).toEqual(all.filter((s) => s.whileTyping).map((s) => s.id));
    // Letters, Space and Delete stay with the text box.
    for (const key of ['s', ' ', 'Backspace', 'j', 'c', '?', 'Escape']) expect(matchShortcut(press({ key }), { typing: true }), key).toBeNull();
    expect(matchShortcut(press({ key: 'e', metaKey: true }), { typing: true })?.id).toBe('export');

    const full = (p: KeyPress) => matchShortcut(p, { fullScreen: true })?.id ?? null;
    expect(all.filter((s) => s.inFullScreen).map((s) => s.id).sort()).toEqual(['backFrame', 'backSecond', 'escape', 'forwardFrame', 'forwardSecond', 'fullScreen', 'goEnd', 'goStart', 'pause', 'playPause', 'shuttleBack', 'shuttleForward']);
    expect(full(press({ key: ' ' }))).toBe('playPause');
    expect(full(press({ key: 'l' }))).toBe('shuttleForward');
    expect(full(press({ key: 'Escape' }))).toBe('escape');
    expect(full(press({ key: 'f', metaKey: true, shiftKey: true }))).toBe('fullScreen');
    // Nothing that edits works where the timeline cannot be seen.
    for (const p of [press({ key: 's' }), press({ key: 'Backspace' }), press({ key: 'z', metaKey: true }), press({ key: 'v', metaKey: true }), press({ key: 'i' }), press({ key: 'c' })]) expect(full(p), p.key).toBeNull();
  });

  it('other handlers ask the same table (isShortcut), and tooltips take their key from it (shortcutKey)', () => {
    expect(isShortcut('chat', press({ key: 'j', metaKey: true }))).toBe(true);
    expect(isShortcut('chat', press({ key: 'j' }))).toBe(false);
    expect(shortcutKey('fullScreen')).toBe('Mod+Shift+F');
    expect(shortcutKey('delete')).toBe('Delete');
  });
});

describe('the Keyboard shortcuts list', () => {
  const guide = shortcutGuide();
  const rows = guide.flatMap((g) => g.rows.map((r) => ({ ...r, area: g.area })));

  it('has the six areas in order, and every shortcut and gesture exactly once, under its own area', () => {
    expect(guide.map((g) => g.area)).toEqual(['Playback', 'Timeline', 'Editing', 'Range', 'Comments', 'View']);
    for (const g of guide) expect(g.rows.length, g.area).toBeGreaterThan(0);
    expect(rows.map((r) => r.id).sort()).toEqual([...all.map((s) => s.id), ...GESTURES.map((g) => g.id)].sort());
    for (const s of all) {
      const row = rows.find((r) => r.id === s.id)!;
      expect(row.area, s.id).toBe(s.area);
      expect(row.label).toBe(s.label);
      expect(row.kind).toBe('key');
    }
  });

  it('shows for each row a key that really does it: the shown key, pressed, is that shortcut', () => {
    for (const s of all) {
      const row = rows.find((r) => r.id === s.id)!;
      // A row shows one written key, or words naming several ("= or +"): each named key must work.
      const shown = row.how.includes(' or ') ? row.how.split(' or ').map((k) => (k === '+' ? 'Plus' : k)) : [row.how];
      for (const k of shown) expect(matchShortcut(pressOf(k), { playing: Boolean(s.whilePlaying) })?.id, `${row.how} (${s.id})`).toBe(s.id);
    }
  });

  it('lists the keys and gestures people look for', () => {
    const how = (id: string) => rows.find((r) => r.id === id)?.how;
    expect(how('pan')).toContain('Alt+scroll');
    expect(how('zoomWheel')).toContain('Shift+scroll');
    expect([how('shuttleBack'), how('pause'), how('shuttleForward')]).toEqual(['J', 'K', 'L']);
    expect([how('markIn'), how('markOut')]).toEqual(['I', 'O']);
    expect(how('keyframeAll')).toBe('Alt+K');
    expect(how('split')).toBe('S');
    expect(how('fullScreen')).toBe('Mod+Shift+F');
    expect(how('scrub')).toMatch(/Drag the playhead/);
    expect(how('rangeDrag')).toBe('Drag on the ruler');
    expect(how('rangeComment')).toBe('Shift+drag on the ruler');
    // Shown per system.
    expect(gestureWords('Alt+scroll, or swipe sideways', true)).toBe('Option+scroll, or swipe sideways');
    expect(gestureWords('Shift+scroll, Mod+scroll or pinch', true)).toBe('Shift+scroll, Cmd+scroll or pinch');
    expect(gestureWords('Shift+scroll, Mod+scroll or pinch', false)).toBe('Shift+scroll, Ctrl+scroll or pinch');
  });

  it('the wheel gestures are what the timeline does with the wheel (timelineMath.ts)', () => {
    const wheels = GESTURES.filter((g) => g.wheel);
    expect(wheels.length).toBeGreaterThanOrEqual(3);
    for (const g of wheels) {
      const w = g.wheel!;
      const act = wheelAction({ deltaX: 0, deltaY: 40, deltaMode: 0, shiftKey: Boolean(w.shift), ctrlKey: false, metaKey: Boolean(w.mod), altKey: Boolean(w.alt) }, 600);
      expect(act.kind, g.id).toBe(w.does);
    }
  });
});

describe('B: a beat while playing, the Split tool otherwise (two rows)', () => {
  const guideRows = shortcutGuide().flatMap((g) => g.rows.map((r) => ({ ...r, area: g.area })));

  it('the list shows the beat on its own row (B, Timeline), next to the Shift+B drop row, and the Split tool row says only the tool', () => {
    const tl = guideRows.filter((r) => r.area === 'Timeline').map((r) => r.id);
    const beat = guideRows.find((r) => r.id === 'tapBeat')!;
    expect(beat).toMatchObject({ area: 'Timeline', how: 'B', kind: 'key', label: 'Mark a beat on the music at the playhead (while playing)' });
    expect(tl.indexOf('tapBeat')).toBe(tl.indexOf('tapDrop') + 1);
    expect(guideRows.find((r) => r.id === 'bladeTool')).toMatchObject({ area: 'Timeline', how: 'B', label: 'Split tool: click a clip to split it there (again: back to Select)' });
    expect(guideRows.find((r) => r.id === 'tapDrop')).toMatchObject({ area: 'Timeline', how: 'Shift+B' });
  });

  it('the handler resolves B by whether the video plays; Shift+B is the drop either way', () => {
    const b = press({ key: 'b', code: 'KeyB' });
    expect(matchShortcut(b)?.id).toBe('bladeTool');
    expect(matchShortcut(b, { playing: false })?.id).toBe('bladeTool');
    expect(matchShortcut(b, { playing: true })?.id).toBe('tapBeat');
    const shiftB = press({ key: 'B', code: 'KeyB', shiftKey: true });
    expect(matchShortcut(shiftB)?.id).toBe('tapDrop');
    expect(matchShortcut(shiftB, { playing: true })?.id).toBe('tapDrop');
    // Typing in a text box, B is a letter; in full-screen video it does nothing.
    expect(matchShortcut(b, { typing: true, playing: true })).toBeNull();
    expect(matchShortcut(b, { fullScreen: true, playing: true })).toBeNull();
    // Only B has a playing-only meaning.
    expect(all.filter((s) => s.whilePlaying).map((s) => s.id)).toEqual(['tapBeat']);
  });

  it("the editor's handler tells the table whether the video plays", () => {
    const app = readFileSync(resolve(__dirname, '../../src/renderer/src/App.tsx'), 'utf8');
    expect(app).toContain('playing: engine.playing });');
    expect(app).toMatch(/tapBeat: \(\) => \{\s*tapBeatRef\.current\('beat'\);/);
  });
});

describe('the editor uses the table', () => {
  const app = readFileSync(resolve(__dirname, '../../src/renderer/src/App.tsx'), 'utf8');
  it('its key handler finds the key in the table and has one action for every shortcut (checked by the compiler)', () => {
    expect(app).toContain('matchShortcut(e, {');
    // Record<ShortcutId, ...>: a shortcut without an action, or an action without a shortcut, does not compile.
    expect(app).toContain('const run: Record<ShortcutId, () => boolean | void> = {');
    // No letter key is read by hand beside the table any more.
    const handler = app.slice(app.indexOf('const hit = matchShortcut('), app.indexOf("window.addEventListener('keydown', onKey);"));
    expect(handler).not.toMatch(/case '[a-zA-Z ]'/);
    expect(handler).not.toMatch(/e\.key === '/);
  });
});
