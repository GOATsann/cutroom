/**
 * Cutroom's keyboard shortcuts: ONE table.
 *
 * The editor's key handler (App.tsx) finds the pressed key in this table and runs the action with
 * that id; the "Keyboard shortcuts" list (Settings, or the ? key) is drawn from the same table. So
 * the list cannot say a key the app does not have, and a new shortcut is in the list as soon as it
 * works. TypeScript holds the other half: the handler's actions are a Record over every id here.
 *
 * A key is written as the tooltips write it: "Mod+Shift+Z" (Mod is Cmd on a Mac, Ctrl elsewhere),
 * "Alt+K" (Option on a Mac), "Space", "Left", "Delete", "?". The same text is matched against a
 * key press (matchShortcut) and shown in the list (through ui.tsx's keys()).
 *
 * No React or DOM imports here: unit tests and the e2e tests read the table too.
 */

export const SHORTCUT_AREAS = ['Playback', 'Timeline', 'Editing', 'Range', 'Comments', 'View'] as const;
export type ShortcutArea = (typeof SHORTCUT_AREAS)[number];

export interface Shortcut {
  id: string;
  area: ShortcutArea;
  /** What it does, in the list. */
  label: string;
  /** Every key that does it ("Delete" and "Backspace"); the first is the one shown unless `show` says otherwise. */
  keys: readonly string[];
  /** Shown in the list instead of the first key ("+ or ="). */
  show?: string;
  /** Works while the cursor is in a text box (window-wide keys with Cmd). */
  whileTyping?: boolean;
  /** Works in full-screen video mode (playback keys and leaving it). The rest are off there, so nothing is edited unseen. */
  inFullScreen?: boolean;
  /**
   * Only while the video plays (B marks a beat then). Paused, the key falls through to the
   * next row with the same key (B: the Split tool), so one key does two things the list shows apart.
   */
  whilePlaying?: boolean;
}

/** A mouse or trackpad gesture, or a key that belongs to one part of the window: listed, not matched here. */
export interface Gesture {
  id: string;
  area: ShortcutArea;
  label: string;
  /** As shown: "Option+scroll", "Drag the playhead". Modifier names are written out (Mod, Alt, Shift) and shown per system. */
  how: string;
  /** For wheel gestures: the modifier that timelineMath.ts's wheelAction must answer with `does` (checked by a unit test). */
  wheel?: { shift?: boolean; alt?: boolean; mod?: boolean; does: 'zoom' | 'pan' | 'native' };
}

const s = (id: string, area: ShortcutArea, label: string, keys: string | readonly string[], o: Partial<Pick<Shortcut, 'show' | 'whileTyping' | 'inFullScreen' | 'whilePlaying'>> = {}): Shortcut => ({ id, area, label, keys: typeof keys === 'string' ? [keys] : keys, ...o });

/**
 * Every key the editor's handler knows, in the order it tries them (a key with Shift comes before
 * the same key without it).
 */
export const SHORTCUTS = [
  // Window-wide keys: they work while typing too.
  s('export', 'View', 'Export video', 'Mod+E', { whileTyping: true }),
  s('settings', 'View', 'Settings', 'Mod+,', { whileTyping: true }),
  s('saveCopy', 'Editing', 'Save a copy of the project', 'Mod+Shift+S', { whileTyping: true }),
  s('saveNow', 'Editing', 'Save now (the project also saves itself)', 'Mod+S', { whileTyping: true }),
  s('open', 'Editing', 'Open a project', 'Mod+O', { whileTyping: true }),
  s('newProject', 'Editing', 'New project', 'Mod+N', { whileTyping: true }),
  s('import', 'Editing', 'Import media', 'Mod+I', { whileTyping: true }),
  s('commentsPanel', 'Comments', 'Show or hide Comments', 'Mod+Shift+C', { whileTyping: true }),
  s('historyPanel', 'View', 'Show or hide History', 'Mod+Y', { whileTyping: true }),
  s('rightSide', 'View', 'Show or hide everything on the right', 'Mod+\\', { whileTyping: true }),
  s('agents', 'View', 'Open the Agents page', 'Mod+Shift+K', { whileTyping: true }),
  s('chat', 'View', 'Show the chat and type in it (again: hide it)', 'Mod+J', { whileTyping: true }),
  s('panesBack', 'View', 'Move to the previous part of the window', 'Shift+F6', { whileTyping: true }),
  s('panes', 'View', 'Move to the next part of the window', 'F6', { whileTyping: true }),
  s('fullScreen', 'View', 'Full-screen video (again, or Esc: leave it)', 'Mod+Shift+F', { whileTyping: true, inFullScreen: true }),
  // Editing keys with Cmd.
  s('redo', 'Editing', 'Redo', 'Mod+Shift+Z'),
  s('undo', 'Editing', 'Undo', 'Mod+Z'),
  s('copy', 'Editing', 'Copy the selected clips', 'Mod+C'),
  s('cut', 'Editing', 'Cut the selected clips', 'Mod+X'),
  s('paste', 'Editing', 'Paste at the playhead', 'Mod+V'),
  s('duplicate', 'Editing', 'Duplicate the selected clips', 'Mod+D'),
  s('selectAll', 'Editing', 'Select every clip', 'Mod+A'),
  // Reorder (Option+Shift+Left/Right shifts the footage by a second on a focused clip, so these take Cmd).
  s('moveBefore', 'Editing', 'Move the selected clips before the clip on their left', 'Mod+Shift+Left'),
  s('moveAfter', 'Editing', 'Move the selected clips after the clip on their right', 'Mod+Shift+Right'),
  // Keys with Option (matched by the key's place on the keyboard: Option changes the character on a Mac).
  s('keyframeAll', 'Editing', 'Add a keyframe for every value of the open tool at the playhead (again: remove them)', 'Alt+K'),
  s('clearRange', 'Range', 'Clear the range (the In and Out marks)', 'Alt+X'),
  // Plain keys.
  s('shortcuts', 'View', 'Show this list', '?'),
  s('playPause', 'Playback', 'Play or pause', 'Space', { inFullScreen: true }),
  s('split', 'Editing', 'Split at the playhead', 'S'),
  s('rippleDelete', 'Editing', 'Ripple delete: delete the selected clips and close the gap', ['Shift+Delete', 'Shift+Backspace']),
  s('delete', 'Editing', 'Delete the selected clips (with a range marked: that part)', ['Delete', 'Backspace']),
  s('backSecond', 'Playback', 'Back one second', 'Shift+Left', { inFullScreen: true }),
  s('backFrame', 'Playback', 'Back one frame', 'Left', { inFullScreen: true }),
  s('forwardSecond', 'Playback', 'Forward one second', 'Shift+Right', { inFullScreen: true }),
  s('forwardFrame', 'Playback', 'Forward one frame', 'Right', { inFullScreen: true }),
  s('shuttleForward', 'Playback', 'Play forwards (again: faster)', 'L', { inFullScreen: true }),
  s('shuttleBack', 'Playback', 'Play backwards (again: faster)', 'J', { inFullScreen: true }),
  s('pause', 'Playback', 'Pause', 'K', { inFullScreen: true }),
  s('markIn', 'Range', 'Mark the start of a range (In)', 'I'),
  s('markOut', 'Range', 'Mark the end of a range (Out)', 'O'),
  s('playRange', 'Range', 'Play the range', '/'),
  s('goStart', 'Playback', 'Go to the start', 'Home', { inFullScreen: true }),
  s('goEnd', 'Playback', 'Go to the end', 'End', { inFullScreen: true }),
  s('comment', 'Comments', 'Comment at the playhead (with a range marked: on the range)', 'C'),
  // M was free (Premiere and Resolve use M for markers too). B and Shift+B mark the music's beats and drops (not markers).
  s('marker', 'Comments', 'Add a marker at the playhead', 'M'),
  s('tapDrop', 'Timeline', 'Mark a drop on the music at the playhead', 'Shift+B'),
  // B while playing marks a beat (this row first); paused, B is the Split tool (the next row).
  s('tapBeat', 'Timeline', 'Mark a beat on the music at the playhead (while playing)', 'B', { whilePlaying: true }),
  s('bladeTool', 'Timeline', 'Split tool: click a clip to split it there (again: back to Select)', 'B'),
  s('selectTool', 'Timeline', 'Select tool', 'V'),
  s('zoomIn', 'Timeline', 'Zoom in', ['=', 'Plus'], { show: '= or +' }),
  s('zoomOut', 'Timeline', 'Zoom out', '-'),
  s('snapping', 'Timeline', 'Turn snapping on or off', 'N'),
  s('follow', 'Timeline', 'Follow the playhead again, and bring it into view', 'F'),
  s('escape', 'View', 'Leave full screen; else close the open tool, then clear the range, then deselect', 'Esc', { inFullScreen: true }),
] as const satisfies readonly Shortcut[];

export type ShortcutId = (typeof SHORTCUTS)[number]['id'];

/**
 * Mouse and trackpad gestures, and keys that belong to one part of the window (a focused clip, the
 * preview). They are handled where they happen (Timeline.tsx, Preview.tsx); the wheel ones are
 * checked against the timeline's own wheel rules by a unit test.
 */
export const GESTURES: readonly Gesture[] = [
  { id: 'scrub', area: 'Playback', label: 'Scrub: move the playhead, with the preview following', how: 'Drag the playhead (its handle or its line)' },
  { id: 'seekClick', area: 'Playback', label: 'Move the playhead there', how: 'Click the ruler or an empty part of a track' },
  { id: 'pan', area: 'Timeline', label: 'Move along the timeline', how: 'Alt+scroll, or swipe sideways', wheel: { alt: true, does: 'pan' } },
  { id: 'zoomWheel', area: 'Timeline', label: 'Zoom around the pointer', how: 'Shift+scroll, Mod+scroll or pinch', wheel: { shift: true, does: 'zoom' } },
  { id: 'zoomWheelMod', area: 'Timeline', label: 'Zoom around the pointer (the same)', how: 'Mod+scroll', wheel: { mod: true, does: 'zoom' } },
  { id: 'scrollTracks', area: 'Timeline', label: 'Move up and down through the tracks', how: 'Scroll', wheel: { does: 'native' } },
  { id: 'clipArrows', area: 'Timeline', label: 'On a focused clip: go to the clip before or after it, or on the track above or below', how: 'Left, Right, Up, Down' },
  { id: 'clipExtend', area: 'Timeline', label: 'On a focused clip: add the next clip to the selection', how: 'Shift+Left, Shift+Right' },
  { id: 'slip', area: 'Editing', label: 'On a focused clip: shift the footage inside it by one frame (with Shift: one second)', how: 'Alt+Left, Alt+Right' },
  { id: 'clipTools', area: 'Editing', label: 'On a focused clip: go to its tools', how: 'Enter' },
  { id: 'nudge', area: 'Editing', label: 'In the preview: move the selected picture or text by 1 pixel (with Shift: 10)', how: 'Arrow keys' },
  { id: 'cropApply', area: 'Editing', label: 'With the Crop tool open: apply the crop', how: 'Enter' },
  { id: 'insertDrop', area: 'Editing', label: 'Insert a clip after another: later clips move right to make room', how: 'Drag a clip from Media onto a clip' },
  { id: 'reorderDrag', area: 'Editing', label: 'Reorder: put a clip before another (drop on its left half) or after it (its right half)', how: 'Drag a clip onto another clip' },
  { id: 'rangeDrag', area: 'Range', label: 'Mark a range (In and Out)', how: 'Drag on the ruler' },
  { id: 'rangeComment', area: 'Comments', label: 'Comment on a range', how: 'Shift+drag on the ruler' },
  { id: 'menus', area: 'View', label: "Open the focused clip's or the preview's menu", how: 'Shift+F10' },
];

interface Parsed {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

function parse(combo: string): Parsed {
  const parts = combo.split('+');
  const key = parts.pop() ?? '';
  return { mod: parts.includes('Mod'), shift: parts.includes('Shift'), alt: parts.includes('Alt'), key };
}

/** The `KeyboardEvent.key` values (lower case) a written key stands for. */
const NAMED: Record<string, readonly string[]> = {
  Space: [' '],
  Left: ['arrowleft'],
  Right: ['arrowright'],
  Up: ['arrowup'],
  Down: ['arrowdown'],
  Esc: ['escape'],
  Plus: ['+'],
};

export type KeyPress = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>;

function comboMatches(combo: string, e: KeyPress): boolean {
  const c = parse(combo);
  const mod = e.metaKey || e.ctrlKey;
  // Cmd (or Ctrl) must be exactly as written. Shift and Option must be down when written; when
  // they are not written they do not matter (the table lists the Shift version of a key first).
  if (c.mod !== mod) return false;
  if (c.shift && !e.shiftKey) return false;
  if (c.alt) {
    // With Option the character changes on a Mac ("˚" for K): the key's place on the keyboard counts.
    return e.altKey && e.code === (c.key.length === 1 && /[A-Z]/.test(c.key) ? `Key${c.key}` : c.key);
  }
  const key = e.key.toLowerCase();
  if (c.key === '\\') return key === '\\' || e.code === 'Backslash';
  return (NAMED[c.key] ?? [c.key.toLowerCase()]).includes(key);
}

export interface MatchState {
  /** The cursor is in a text box. */
  typing?: boolean;
  /** Full-screen video mode is on. */
  fullScreen?: boolean;
  /** The video is playing (for keys that mean something else then: B marks a beat). */
  playing?: boolean;
}

/** The shortcut a key press means now, or null. The first match in the table's order wins. */
export function matchShortcut(e: KeyPress, state: MatchState = {}, table: readonly Shortcut[] = SHORTCUTS): Shortcut | null {
  for (const sc of table) {
    if (state.typing && !sc.whileTyping) continue;
    if (state.fullScreen && !sc.inFullScreen) continue;
    if (sc.whilePlaying && !state.playing) continue;
    if (sc.keys.some((k) => comboMatches(k, e))) return sc;
  }
  return null;
}

/** Whether a key press is one shortcut's key (for a handler that lives outside the editor's main one). */
export function isShortcut(id: ShortcutId, e: KeyPress): boolean {
  const sc = SHORTCUTS.find((x) => x.id === id);
  return Boolean(sc?.keys.some((k) => comboMatches(k, e)));
}

/** A shortcut's key as written in tooltips and menus ("Mod+Shift+F"): pass it to a Button's `shortcut`. */
export function shortcutKey(id: ShortcutId): string {
  const sc: Shortcut | undefined = SHORTCUTS.find((x) => x.id === id);
  return sc?.keys[0] ?? '';
}

/** A press of a written key, for tests: "Mod+Shift+F" as the event a Mac sends. */
export function pressOf(combo: string): KeyPress {
  const c = parse(combo);
  const named = NAMED[c.key]?.[0];
  const key = named ?? (c.key === 'Esc' ? 'Escape' : c.key.length === 1 ? (c.shift ? c.key.toUpperCase() : c.key.toLowerCase()) : c.key);
  const code = c.key.length === 1 && /[A-Za-z]/.test(c.key) ? `Key${c.key.toUpperCase()}` : c.key === '\\' ? 'Backslash' : '';
  return { key, code, metaKey: c.mod, ctrlKey: false, shiftKey: c.shift, altKey: c.alt };
}

export interface GuideRow {
  id: string;
  label: string;
  /** Keys or gestures as written ("Mod+Shift+F", "Alt+scroll"): shown per system by the list. */
  how: string;
  kind: 'key' | 'gesture';
}

/** The list as it is shown: every shortcut and gesture once, grouped by area, keys first. */
export function shortcutGuide(): { area: ShortcutArea; rows: GuideRow[] }[] {
  return SHORTCUT_AREAS.map((area) => ({
    area,
    rows: [
      ...SHORTCUTS.filter((x) => x.area === area).map((x: Shortcut): GuideRow => ({ id: x.id, label: x.label, how: x.show ?? x.keys[0], kind: 'key' })),
      ...GESTURES.filter((g) => g.area === area).map((g): GuideRow => ({ id: g.id, label: g.label, how: g.how, kind: 'gesture' })),
    ],
  }));
}

/** "Alt+scroll, or swipe sideways" as this system says it: Option and Cmd on a Mac, Alt and Ctrl elsewhere. */
export function gestureWords(how: string, mac: boolean): string {
  return how.replace(/\bMod\b/g, mac ? 'Cmd' : 'Ctrl').replace(/\bAlt\b/g, mac ? 'Option' : 'Alt');
}
