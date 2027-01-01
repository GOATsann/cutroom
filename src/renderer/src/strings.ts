/**
 * The editor's words in one place (docs/WORDING.md has the style rules and the
 * before/after list). Short and standalone: the word creators know from CapCut,
 * Premiere or Resolve when one exists, never an invented word or an internal name;
 * tooltips stay plain. Core messages (refusals, History lines) live in
 * src/core/apply.ts because agents and the main process share them.
 *
 * Keep test ids out of here: tests should find things by `data-testid`, so a
 * wording change never needs a selector change.
 */
import type { GroupId, ToolId } from './clipTools';
import type { EditKey } from '../../core';

/** A filter's name as people read it ("vivid" -> "Vivid"). */
export const filterName = (id: string) => (id ? id[0].toUpperCase() + id.slice(1) : id);

export const GROUP_LABEL: Record<GroupId, string> = {
  edit: 'Edit',
  layout: 'Layout',
  look: 'Color',
  transitions: 'Transitions',
  sound: 'Audio',
  text: 'Text',
};

/** A tool's full name (sheet titles, menus, tooltips). */
export const TOOL_LABEL: Record<ToolId, string> = {
  split: 'Split',
  speed: 'Speed',
  reverse: 'Reverse',
  freeze: 'Freeze frame',
  duplicate: 'Duplicate',
  replace: 'Replace',
  position: 'Transform',
  crop: 'Crop',
  background: 'Canvas',
  filters: 'Filters',
  adjust: 'Adjust',
  start: 'Transition in',
  end: 'Transition out',
  volume: 'Volume',
  detach: 'Separate audio',
  editText: 'Edit text',
  style: 'Style',
  autoCaptions: 'Auto captions',
  enhance: 'Enhance voice',
  bleep: 'Bleep',
  ducking: 'Auto ducking',
  beats: 'Beats',
  cutToBeat: 'Cut to the beat',
  mask: 'Mask',
  border: 'Border',
  chromaKey: 'Chroma key',
  removeBg: 'Remove background',
  animate: 'Animation',
};

/** Shorter labels in the bar, where the group name ("Transitions", "Audio") already says what they are. */
export const TOOL_BAR_LABEL: Partial<Record<ToolId, string>> = { freeze: 'Freeze', start: 'In', end: 'Out', detach: 'Separate', enhance: 'Enhance', ducking: 'Ducking', cutToBeat: 'To beat' };

/** Tooltips for tools that act at once (sheet tools are named by their label). */
export const TOOL_HINT: Partial<Record<ToolId, string>> = {
  split: 'Split at the playhead',
  reverse: 'Play this clip backwards',
  duplicate: 'Duplicate',
  freeze: 'Freeze frame',
  replace: "Swap this clip's file",
  detach: "Put this clip's audio on its own track.",
  enhance: 'Less noise and hiss, a steadier voice',
  removeBg: 'Cut the person out of the picture, no green screen needed',
  cutToBeat: 'End each clip of this track on a beat',
};

/**
 * Sheets that hold more than one edit: Adjust is the color and the opacity, Volume
 * the volume and the audio fades. Their Reset says so (tooltip and screen-reader name).
 */
export const TOOL_RESET: Partial<Record<ToolId, { name: string; hint: string }>> = {
  adjust: { name: 'Reset adjust', hint: 'Back to the original color and opacity' },
  volume: { name: 'Reset audio', hint: 'Back to 100% volume with no fades' },
};

/** What each sheet's Reset takes off the clip (its tooltip). */
export const RESET_HINT: Record<EditKey, string> = {
  look: 'Remove the color changes',
  speed: 'Back to normal speed (1×)',
  reverse: 'Play forwards again',
  position: 'Back to the original size and place',
  crop: 'Show the whole picture again',
  opacity: 'Back to fully visible (100%)',
  background: 'Back to a black canvas',
  transitionIn: 'Remove the transition into this clip',
  transitionOut: 'Remove the transition out of this clip',
  volume: 'Back to 100% volume',
  fades: 'Remove the audio fades',
  style: 'Back to the default text style',
  mask: 'Remove the mask',
  border: 'Remove the border, round corners and shadow',
  chromaKey: 'Remove the chroma key',
  removeBg: 'Put the background back',
};

/** The screen-reader name of a sheet's Reset ("Reset speed"). */
export const RESET_NAME: Record<EditKey, string> = {
  look: 'Reset color',
  speed: 'Reset speed',
  reverse: 'Reset reverse',
  position: 'Reset transform',
  crop: 'Reset crop',
  opacity: 'Reset opacity',
  background: 'Reset canvas',
  transitionIn: 'Reset transition in',
  transitionOut: 'Reset transition out',
  volume: 'Reset volume',
  fades: 'Reset audio fades',
  style: 'Reset text style',
  mask: 'Reset mask',
  border: 'Reset border',
  chromaKey: 'Reset chroma key',
  removeBg: 'Reset remove background',
};

/** Who set something, inside a sentence: "you" (never "You"), "Claude", "you and Claude". */
export const who = (name: string) => String(name).replace(/\bYou\b/g, 'you');

export const SILENT_FREEZE = 'Silent (freeze frame)';
export const SILENT_REVERSED = 'Silent (reversed)';

export const SHEET = {
  reset: 'Reset',
  close: 'Close',
  /** "Set by you.", "Set by Claude.", "Set by you and Claude." (you are "you" inside a sentence). */
  setBy: (name: string) => `Set by ${who(name)}.`,
  // Speed
  speed: 'Speed',
  speedPresets: 'Speed presets',
  speedHistory: (n: number, speed: string) => `Set the speed of ${n} clips to ${speed}`,
  // Speed 0.1x to 100x and speed curves (CapCut's Normal and Curve).
  speedNormal: 'Normal',
  speedCurve: 'Curve',
  speedTyped: 'Speed',
  speedTypedHint: 'Type a speed from 0.1 to 100',
  speedAudioMuted: 'Audio is muted above 4×. Turn it back on in Volume.',
  speedNone: 'None',
  speedCurvePresets: 'Speed curves',
  speedCurveHistory: (n: number, name: string) => (name === 'None' ? `Set ${n} clips back to normal speed` : `Set a ${name} speed curve on ${n} clips`),
  speedCurveGraph: (name: string) => `${name} speed curve: drag a point up or down to change its speed`,
  speedAddPoint: 'Add point',
  speedAddPointHint: 'Add a point at the playhead',
  speedDeletePoint: 'Delete point',
  speedEase: 'Ease',
  speedCurveSilent: 'Parts faster than 4× are silent.',
  // Freeze
  length: 'Length',
  /** One line: which frame the still shows. */
  freezeAt: (time: string) => `Frame at ${time}`,
  freezeNoFrame: 'Put the playhead on this clip to pick the frame to hold.',
  freezeInsert: 'Insert freeze frame',
  // Replace
  replaceSlotTalk: 'This slot takes the length of your clip, and the rest of the video moves with it.',
  replaceSlotPicture: 'Your clip gets the length of this slot.',
  replaceKeep: (sec: string) => `Keep this clip's length (${sec})`,
  replaceFull: "Use the new file's full length",
  replaceChoose: 'Choose a file…',
  replaceFromMedia: 'From Media',
  replaceSearch: 'Search files',
  replaceNoMatch: 'No file with that name.',
  replaceNone: 'Nothing else in Media fits this clip. Choose a file instead.',
  replaceImage: 'Image',
  replaceShorter: 'Shorter than this clip',
  replaceFromMediaCount: (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`,
  // Transform
  frame: 'Frame',
  fitOrFill: 'Fit or fill',
  fit: 'Fit',
  fill: 'Fill',
  scale: 'Scale',
  rotation: 'Rotation',
  opacity: 'Opacity',
  changedPosition: 'Changed the position',
  changedOpacity: 'Changed the opacity',
  // Crop (drag a box on the picture in the preview)
  aspect: 'Shape',
  aspectFree: 'Free',
  cropDone: 'Done',
  cropApply: 'Apply the crop',
  cropped: 'Cropped',
  // Canvas (what fills the frame around the picture)
  background: 'Canvas',
  bgNone: 'None (black)',
  bgBlur: 'Blur',
  bgColor: 'Color',
  bgColorName: 'Canvas color',
  changedBackground: 'Changed the canvas',
  // Filters and Adjust
  filter: 'Filter',
  none: 'None',
  removedFilters: 'Removed the filters',
  appliedFilter: (n: string) => `Applied the ${n} filter`,
  adjustedColor: 'Adjusted the color',
  resetLookWithFilter: (filter: string) => `Remove the ${filter} filter and color changes`,
  exposure: 'Exposure',
  contrast: 'Contrast',
  saturation: 'Saturation',
  temperature: 'Temperature',
  // Transitions
  into: 'Into this clip',
  outOf: 'Out of this clip',
  crossfade: 'Crossfade from the clip before',
  fadeFromBlack: 'Fade from black',
  fadeToBlack: 'Fade to black',
  removedTransitions: 'Removed transitions',
  addedTransitions: 'Added transitions',
  changedTransitions: 'Changed transitions',
  // Audio
  volume: 'Volume',
  mute: 'Mute',
  silent: 'silent',
  volumeHistory: (pct: number) => `Set the volume to ${pct}%`,
  fadeIn: 'Fade in',
  fadeOut: 'Fade out',
  changedFades: 'Changed the audio fades',
  // Text
  titleText: 'Text',
  captionText: 'Caption text',
  editTextNote: 'Write *like this* to highlight words, or ~~like this~~ to strike them out.',
  styledText: 'Styled text',
  textLook: 'Text style',
  lookDefault: 'Default',
  lookCustom: 'Custom',
  font: 'Font',
  fontBuiltIn: 'Inter (built in)',
  otherFont: 'Other font',
  otherFontPlaceholder: 'Font name, for example Georgia',
  otherFontName: 'Font installed on this computer',
  weight: 'Weight',
  weights: { 400: 'Regular', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold' } as Record<number, string>,
  size: 'Size',
  colors: 'Colors',
  textColor: 'Text color',
  highlightColor: 'Highlight color',
  outlineColor: 'Outline color',
  boxColor: 'Box color',
  shadow: 'Shadow',
  outline: 'Outline',
  box: 'Box',
  lines: 'Lines',
  wrap: 'Wrap',
  oneLine: 'One line',
  align: 'Align',
  alignNames: { left: 'Align left', center: 'Center', right: 'Align right' } as const,
  alignShort: { left: 'Left', center: 'Center', right: 'Right' } as const,
  saveLook: 'Save style',
  lookName: 'Style name',
  name: 'Name',
  save: 'Save',
} as const;

export const CLIP_BAR = {
  name: 'Clip tools',
  info: 'Clip info',
  nothing: 'Nothing selected',
  nothingHint: 'Click a clip to see its tools',
  many: (n: number) => `${n} clips selected`,
  manyHint: 'Changes apply to all of them',
  add: 'Add',
  atPlayhead: 'At the playhead',
  scrollLeft: 'Show the tools to the left',
  scrollRight: 'Show the tools to the right',
  delete: 'Delete',
  deleteOne: 'Delete clip',
  deleteMany: (n: number) => `Delete ${n} clips`,
  preparing: 'Preparing…',
  preparingReverse: 'Preparing the reversed clip',
  setBy: (tool: string, name: string) => `${tool}: set by ${who(name)}`,
  changed: (tool: string) => `${tool}: changed`,
  addTools: {
    media: { label: 'Media', hint: 'Import media' },
    title: { label: 'Text', hint: 'Add text at the playhead' },
    caption: { label: 'Auto captions', hint: 'Make captions from the speech' },
    comment: { label: 'Comment', hint: 'Comment at the playhead' },
    splitAll: { label: 'Split all', hint: 'Split every clip under the playhead' },
    shape: { label: 'Shape', hint: 'Add an arrow, circle, box, line, underline or highlight at the playhead' },
    counter: { label: 'Counter', hint: 'Add a number that counts up at the playhead' },
    loop: { label: 'Seamless loop', hint: 'Make the end flow into the start, for a looping reel' },
  },
} as const;

export const TIMELINE = {
  /** A focused clip's tooltip: the keys that work on it. */
  clipKeys:
    'Arrows move between clips. Option+Left/Right shifts the footage inside the clip. Enter selects, S splits, Delete removes. Outside the timeline, Left/Right step the playhead (Shift: one second).',
  select: 'Select',
  selectTip: 'Select (V)',
  blade: 'Split tool',
  bladeTip: 'Click a clip to split it there (B)',
  commentTip: 'Comment at the playhead',
  snapOn: 'Snapping is on',
  snapOff: 'Snapping is off',
  zoomOut: 'Zoom out',
  zoomIn: 'Zoom in',
  zoom: 'Zoom',
  /** How the mouse and trackpad move around the timeline (the zoom slider's tooltip, and help). */
  scrollHelp: 'Shift+scroll or Cmd+scroll zooms. Scroll moves up and down. Swipe sideways or Option+scroll moves along the timeline.',
  fit: 'Fit',
  fitTip: 'Show the whole timeline',
  // Following the playhead while it plays
  follow: 'Follow playhead',
  followTip: 'Follow the playhead (F)',
  /** The playhead's own tooltip: what a drag on it does (a drag on the ruler beside it marks a range). */
  playheadTip: 'Drag to scrub',
  /** The ruler's tooltip: its three gestures, so it is clear which is which. */
  rulerTip: 'Click to move the playhead. Drag to mark a range. Shift+drag to comment on a range.',
  shiftFootage: (delta: number, from: string) => `Footage ${delta > 0 ? '+' : ''}${delta} f · from ${from}`,
  // Track header and menu
  mute: 'Mute track',
  unmute: 'Unmute track',
  solo: 'Solo: hear only this track',
  unsolo: 'Hear all tracks again',
  trackActions: 'Track actions',
  selectAllOnTrack: 'Select all clips on this track',
  closeAllGaps: 'Close all gaps',
  // Clip menu
  showInMedia: 'Show in Media',
  separateSound: 'Separate audio',
  syncSound: 'Sync by audio',
  syncSoundPick: 'Select the clips to line up first (Shift+click), then choose this',
  syncSoundTip: 'Line up the selected clips with this one by their audio',
  /** The menu item (the industry word); its tooltip says what it does in plain words. */
  deleteCloseGap: 'Ripple delete',
  deleteCloseGapTip: 'Delete and close the gap',
  /** Only when a drop on a clip finds no clip to go beside (should not happen): a drop on a clip reorders. */
  moveBlocked: "The clip can't go there, so it stayed where it was. Drop it on a clip, in a gap or after the last clip.",
} as const;

export const AGENTS = {
  address: 'Agents connect at',
  chatTitle: 'Chat in Cutroom',
  chatIntro:
    "The chat on the right is Claude. You choose what it can use under Access in Settings.",
  /** The built-in chat is Claude only, said plainly. */
  claudeOnly: 'The chat works with Claude only for now. Other agents, like Codex or Cursor, can still edit with you from their own apps: connect them under Connect another agent.',
  model: 'Model (used from your next message)',
  connectedIntro: 'These agents edit this project from their own apps. Their edits show their name, can be undone, and appear in History.',
  revoke: 'Remove access',
  revokeTitle: (name: string) => `Remove access for ${name}?`,
  revokeBody: 'Its key stops working at once and its connections end. Other agents keep working. To connect it again, make a new key.',
  revokedOld: 'Removed the key from an earlier version. Its connections ended.',
  revoked: (name: string) => `Removed access for ${name}. Its connections ended.`,
  /** Cursor's local server for this project. */
  cursorLocal: 'Or let Cursor start Cutroom for this project, even with Cutroom closed:',
  cursorLocalSave: 'Make a change to this new project first: then Cursor can start Cutroom for it with Cutroom closed.',
} as const;

/** The project settings popover (the titlebar's size and frame-rate chip). */
/** The preview's View menu and its Safe zones overlay. */
export const SAFE_ZONES_VIEW = {
  menu: 'View',
  short: 'Safe zones',
  label: (platforms: string) => `Safe zones (${platforms})`,
  tip: "Shade where the app's top bar, caption and buttons cover the video. Not exported.",
  none: 'Safe zones are for 9:16 projects made for a platform (Project settings, Made for).',
};

export const PROJECT = {
  title: 'Project',
  /** Changing the project's frame rate when it has clips (as Instagram Edits asks; the core moves every time onto the new rate's frames). */
  rateConfirmTitle: 'Change frame rate?',
  rateConfirmBody: 'Changing the frame rate may affect the timing of elements in your project.',
  rateConfirmCancel: 'Cancel',
  rateConfirmChange: 'Change',
  chipTip: 'Project size and frame rate',
  size: 'Size',
  frameRate: 'Frame rate',
  matchClip: 'Match a clip',
  width: 'Width',
  height: 'Height',
  /** Tooltip of the extra rate button: the first video's rate when it is not one of the usual rates. */
  firstVideoRate: "Your first video's rate",
  // ---- safe zones
  madeFor: 'Made for',
  madeForNone: 'None',
  /** Under the Made for buttons. */
  madeForHint: 'Safe zones: Claude keeps text clear of where the app covers the video.',
  madeForDefault: 'All three are on by default: one video goes everywhere.',
  madeForNot916: 'Safe zones apply to 9:16 videos only.',
  // ---- the name and autosave
  /** The project name in the titlebar (tooltip and accessible name). */
  renameTip: 'Rename the project',
  renameLabel: 'Project name',
  menuTip: 'Project menu',
  nameEmpty: 'A project name needs at least one letter or number.',
  nameTaken: (asked: string, got: string) => `Another project is called "${asked}", so this one is "${got}".`,
  folderTaken: (asked: string, got: string) => `A folder called "${asked}" already exists, so this one is "${got}".`,
  /** Tooltip of "Saving…" (it shows only while a write is slow). */
  savingTip: 'Cutroom saves every change by itself.',
  saveCopy: 'Save a copy…',
  /** The save problem when the whole message has no room in the titlebar (the message is its tooltip). */
  notSaved: 'Not saved',
  rename: 'Rename',
} as const;

/** An export that keeps running while its dialog is closed. */
export const EXPORTING = {
  /** The titlebar's Export button while an export runs (tooltip). */
  buttonTip: 'Show the export',
  done: (name: string) => `Exported ${name}`,
  /** An export stopped with its dialog closed (by "Quit" at the close or quit question). */
  canceled: 'Export canceled',
  showInFolder: 'Show in folder',
  showDetails: 'Show details',
  /** The Export dialog's footer: from the click until the export reports, then before it renders. */
  starting: 'Starting export…',
  gettingReady: 'Getting ready',
  /** Footage is made ready before the video is written. */
  preparing: (pct: number) => `Preparing ${pct}%`,
  preparingWhat: {
    reversed: (pct: number) => `Preparing reversed clips ${pct}%`,
    hdr: (pct: number) => `Converting HDR clips ${pct}%`,
    effects: (pct: number) => `Drawing masks and borders ${pct}%`,
  },
} as const;

export const TOASTS = {
  /** The History line of a drop on a spot that was taken (a ripple insert; no toast). */
  insertedAfter: (media: string, after: string, moved: number) => `Added "${media}" after ${after}${moved ? `; ${moved === 1 ? 'the clip after it' : `the ${moved} clips after it`} moved right` : ''}`,
  selectToDelete: 'Select a clip first (click it), then press Delete.',
  pasteNothing: "Can't paste here: the copied clips use tracks or media this project doesn't have.",
  separatedSound: 'Moved the audio to its own track',
  syncListening: 'Listening to the clips…',
  synced: (n: number, to: string) => `Synced ${n === 1 ? '1 clip' : `${n} clips`} to "${to}"`,
  syncAlready: 'These clips are already in sync.',
  syncTrimmed: (seconds: string) => `The first ${seconds} s before the timeline starts were trimmed.`,
  syncNoMatch: (names: string) => `No clear match in the audio of ${names}, so it stayed where it was. Check that it was recorded at the same time.`,
  syncOutside: (names: string) => `${names} ended before the timeline starts, so it stayed where it was. Move the other clips right, then sync again.`,
  syncSpeed: 'Sync by audio needs clips at normal speed. Reset the speed first.',
  syncTooMany: (max: number) => `Select clips from at most ${max} files, then sync again.`,
  syncFailed: "Couldn't read the audio of these clips.",
  syncChanged: 'The timeline changed while Cutroom was listening. Sync again.',
  showDetails: 'Show details',
  renameFailedTitle: "Couldn't rename the project's file",
  draftRestored: 'Put back the caption text you were typing.',
  oldComment:"This comment is from an older version of Cutroom, so its spot on the timeline isn't known.",
} as const;

/**
 * Editing a range of a clip. Industry words: the marked span is a
 * Range (Premiere's and Resolve's In/Out range), and a change on it is an Adjustment (as in an
 * adjustment layer). People drag on the ruler, click a clip, and the clip bar says what changes.
 */
export const PART = {
  /** The clip bar's name line while a range is marked ("Range 0:04–0:09 " then "of talk.mp4", which may be shortened). */
  editing: (range: string) => `Range ${range}`,
  ofName: (name: string) => `of ${name}`,
  acrossN: (n: number) => `across ${n} clips`,
  onlyThisPart: 'Only this range changes',
  notOnClip: "The range isn't on this clip. Click a clip under the range, or mark a new range.",
  /** A right-click action that can't change just part of a clip (shown disabled with this note). */
  wholeClipOnly: 'Press Esc to edit the whole clip.',
  /** The first-time hint, in the timeline's toolbar above the ruler. */
  hint: 'Drag on the ruler to edit just a range',
  /** The line at the top of a sheet working on a range. */
  appliesTo: (range: string, where: string) => `Applies to ${range} ${where}`,
  ofClip: (name: string) => `of ${name}`,
  acrossClips: (n: number) => `across ${n} clips`,
  /** Reset in a sheet that works on a range, by kinds ("Remove this color adjustment", "Remove this color and opacity adjustment"). */
  resetName: (kinds: readonly string[]) => `Remove this ${kinds.map((k) => PART_KIND[k] ?? k).join(' and ')} adjustment`,
  resetHint: (kinds: readonly string[], range: string) => `Remove this ${kinds.map((k) => PART_KIND[k] ?? k).join(' and ')} adjustment (${range})`,
  /** A band's tooltip and accessible name: an adjustment, what it does, where, who set it. */
  band: (what: string, range: string, by: string | null) => `Adjustment: ${what}, ${range}${by ? `, set by ${who(by)}` : ''}`,
  look: (filter: string | undefined) => (filter ? `${filter[0].toUpperCase()}${filter.slice(1)}` : 'Color'),
  volume: (pct: number) => (pct === 0 ? 'Muted' : `Volume ${pct}%`),
  opacity: (pct: number) => `Opacity ${pct}%`,
  /** The word on a band, when it fits ("Vivid", "Color", "Muted", "50%"). */
  chipLook: (filter: string | undefined) => (filter ? `${filter[0].toUpperCase()}${filter.slice(1)}` : 'Color'),
  chipVolume: (pct: number) => (pct === 0 ? 'Muted' : `${pct}%`),
  /** The preview's picture while a range is marked: its handles are hidden, and a drag says why. */
  dragWhole: 'Transform applies to the whole clip. Press Esc to edit the whole clip, then drag.',
  resizeEdge: 'Drag to set where this starts or ends',
  /** Delete while a range is marked: the range is cut out and the gap closed. */
  deletePart: 'Delete range',
  deletePartMenu: 'Delete range',
  deletePartHint: 'Delete this range and close the gap',
  deletedPart: (range: string, where: string) => `Deleted ${range} ${where} and closed the gap`,
} as const;
const PART_KIND: Record<string, string> = { look: 'color', volume: 'volume', opacity: 'opacity' };

/** Settings: the lighter preview copies Cutroom makes by itself (the industry word). */
export const PROXIES = {
  label: 'Proxies',
  hint: "Cutroom makes proxies of HDR and reversed clips by itself. They're lighter copies that play smoothly in the preview; **exports use full quality**.",
} as const;

/**
 * HDR footage in the preview: it plays at once, and a small exact SDR copy (a proxy)
 * is made in the background. These say how far that is; nothing waits for it.
 */
export const HDR_PREVIEW = {
  waiting: 'Waiting',
  waitingTip: 'Waiting to prepare the preview. The clip plays meanwhile.',
  preparingTip: (pct: number) => `Preparing the preview: ${pct}%. The clip plays meanwhile.`,
  retry: 'Try again',
} as const;

/**
 * Export, the dynamic range. "Dynamic range", "SDR", "HDR" and "HLG" are the words
 * cameras, phones, Premiere, Resolve and Final Cut use. One line under the choice says what it does.
 */
/**
 * The export's frame: Aspect ratio (its shape) and Resolution (its short side: HD, 2K, 4K), as
 * Instagram Edits names them. The final pixel size shows under the two rows.
 */
export const EXPORT_FRAME = {
  ratio: 'Aspect ratio',
  resolution: 'Resolution',
  project: 'Project',
  /** The Resolution choice that keeps the project's own: "HD (project)". */
  projectResolution: (name: string) => `${name} (project)`,
  /** The final pixel size, and what happens to a project of another shape. */
  size: (w: number, h: number, bars: boolean) => `${w}×${h}${bars ? '. The project is fitted inside, with black bars.' : ''}`,
  /** The confirm when Export is pressed with a resolution sharper than the footage (as Instagram Edits asks). */
  upscaleTitle: (fit: string) => `${fit} is the best fit for this video`,
  upscaleBody: (footage: string) => `Since your footage is ${footage}, exporting at a higher resolution won't add extra detail.`,
  upscaleUseFit: (fit: string) => `Export in ${fit}`,
  upscaleAnyway: (chosen: string) => `Export in ${chosen} anyway`,
} as const;

/** Export: which encoder writes an SDR video. */
export const EXPORT_ENCODER = {
  label: 'Encoder',
  auto: 'Automatic',
  quality: 'Best quality (slower)',
  autoHint: 'Exports faster, with a slightly larger file.',
  qualityHint: 'Takes longer and writes the smallest file.',
} as const;

export const EXPORT_RANGE = {
  label: 'Dynamic range',
  sdr: 'Standard video (H.264). Plays the same on every screen and site.',
  sdrConverts: 'Standard video (H.264). HDR clips are converted to SDR. Plays the same on every screen and site.',
  hdr: 'HDR video (HEVC, HLG), as iPhones record. Brighter highlights on HDR screens; SDR screens show it a little darker.',
} as const;

/**
 * Auto captions. "Auto captions", "Transcription controls", "Spoken language",
 * "Generated from" and "Censor profanity" are the words CapCut and Premiere use. No explanation
 * sentences in the sheet: the rows, their values and the button.
 */
export const AUTO = {
  title: 'Auto captions',
  from: 'Generated from',
  language: 'Spoken language',
  autoDetect: 'Auto-detect',
  style: 'Style',
  controls: 'Transcription controls',
  keywords: 'Keywords',
  keywordPlaceholder: 'A name or term',
  addKeyword: 'Add',
  removeKeyword: (k: string) => `Remove ${k}`,
  rules: 'Rules',
  rule: {
    fillers: 'Remove filler words',
    punctuation: 'Remove punctuation',
    censor: 'Censor profanity',
    numbers: 'Spell out numbers',
    latin: 'Write in Latin letters',
    acronyms: 'Expand acronyms',
  } as const,
  needsClaude: 'Needs Claude',
  needsClaudeTip: 'Set up Claude on the Agents page to use this rule',
  rulesOn: (n: number) => (n === 0 ? 'None' : n === 1 ? '1 rule' : `${n} rules`),
  keywordsOn: (n: number) => (n === 1 ? '1 keyword' : `${n} keywords`),
  generate: 'Generate captions',
  cancel: 'Cancel',
  waiting: 'Waiting',
  /** Getting speech-to-text ready (the sheet and Settings say the same): setting up the command, then the model's download. */
  settingUp: 'Setting up speech-to-text…',
  downloading: (pct: number) => `Downloading speech-to-text ${pct}%`,
  transcribing: (pct: number) => `Transcribing ${pct}%`,
  rulesRunning: 'Applying rules',
  added: (n: number) => (n === 1 ? 'Added 1 caption' : `Added ${n} captions`),
  stopped: 'Auto captions canceled',
  charsPerLine: 'Characters per line',
  lines: 'Lines',
  noSpeech: 'No clip has audio to caption. Add a video or audio clip with speech.',
  setupTry: 'Try again',
  rangeLine: (range: string) => `Applies to ${range}`,
  /** The context menu item on a clip with speech. */
  menu: 'Auto captions…',
  /** Settings: the speech-to-text model. */
  model: 'Speech-to-text',
  modelSmall: 'Small',
  modelBest: 'Best',
  modelSmallTip: 'Small (about 470 MB): fast, good with every language',
  modelBestTip: 'Best (large-v3-turbo, about 550 MB): slower, the most accurate',
  modelReady: 'Ready',
  /** Word timing in the Style sheet of a caption with word times. */
  wordTiming: 'Word timing',
  wordMode: 'Show',
  wordModes: { all: 'All', line: 'Line', word: 'Word' } as const,
  wordModeTips: { all: 'All the words', line: 'One line at a time', word: 'One word at a time' } as const,
  activeColor: 'Current word',
  activeBox: 'Word box',
  upcoming: 'Upcoming words',
  pop: 'Pop in',
  strikeColor: 'Strikethrough',
  addCaption: 'Add caption at the playhead',
} as const;

/** Languages on the Spoken language page (whisper knows more; these are the ones people pick most). */
export const LANGUAGES: readonly { code: string; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'it', name: 'Italian' },
  { code: 'nl', name: 'Dutch' },
  { code: 'pl', name: 'Polish' },
  { code: 'tr', name: 'Turkish' },
  { code: 'ru', name: 'Russian' },
  { code: 'uk', name: 'Ukrainian' },
  { code: 'ar', name: 'Arabic' },
  { code: 'hi', name: 'Hindi' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'zh', name: 'Chinese' },
  { code: 'sv', name: 'Swedish' },
  { code: 'id', name: 'Indonesian' },
  { code: 'vi', name: 'Vietnamese' },
  { code: 'el', name: 'Greek' },
];

/** Keyframes: the sheets' diamonds, the easing row, the animations, the timeline's diamonds. */
/** "a" or "an" before a word (an opacity keyframe, a scale keyframe). */
const an = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a');

export const KEYS = {
  add: (what: string) => `Add ${an(what)} ${what} keyframe at the playhead`,
  remove: (what: string) => `Remove the ${what} keyframe at the playhead`,
  /** The sheet's own diamond: every value of the sheet at once. */
  addAll: 'Keyframe every value here at the playhead (Option+K)',
  removeAll: 'Remove the keyframes here at the playhead (Option+K)',
  resetValue: 'Reset',
  typeValue: 'Type a value',
  mute: 'Mute',
  prev: 'Previous keyframe',
  next: 'Next keyframe',
  noClip: 'Put the playhead on the clip to add a keyframe',
  easing: 'Easing',
  ease: { linear: 'Linear', in: 'Ease in', out: 'Ease out', inOut: 'Ease in and out' } as const,
  easeShort: { linear: 'Linear', in: 'In', out: 'Out', inOut: 'In and out' } as const,
  easeHint: 'How the value moves from this keyframe to the next',
  animations: 'Animations',
  animationsValue: 'From the playhead',
  shrink: 'Picture in picture',
  corners: { 'top-left': 'Top left', 'top-right': 'Top right', 'bottom-left': 'Bottom left', 'bottom-right': 'Bottom right' } as const,
  punchIn: 'Punch in',
  punchInHint: 'A quick zoom to 125%',
  pushIn: 'Slow push-in',
  pushInHint: 'A slow zoom to 115% until the clip ends',
  kenBurns: 'Ken Burns',
  kenBurnsHint: 'Zooms in slowly and pans across, until the clip ends',
  scroll: 'Scroll',
  scrollDown: 'Down',
  scrollUp: 'Up',
  scrollHint: 'A tall picture (a screenshot) fills the frame and scrolls to its other end, until the clip ends',
  shrinkHint: 'The picture shrinks into the corner you pick over half a second',
  presetHistory: (name: string) => `Added the ${name.toLowerCase()} animation`,
  crop: 'Crop',
  changedKeys: 'Changed keyframes',
  movedKeys: 'Moved keyframes',
  removedKeys: 'Removed keyframes',
  /** A diamond on the timeline: what is keyframed there, and what a click does. */
  diamond: (props: string, time: string) => `Keyframe at ${time}: ${props}. Click to go there, drag to move, Delete to remove.`,
  diamondMenu: 'Keyframe',
  only: (what: string) => `Only ${what}`,
  onlyHint: 'Drag or delete just this value\'s keyframes at this moment',
  audioDiamond: (time: string) => `Volume keyframe at ${time}. Click to go there, drag to move, Delete to remove.`,
  removeKey: 'Remove keyframe',
  removeKeys: (n: number) => `Remove ${n} keyframes`,
  goTo: 'Go to keyframe',
};

/** Full-screen video mode. */
export const FULL_SCREEN = {
  enter: 'Full screen',
  leave: 'Leave full screen',
  scrub: 'Position in the video',
} as const;

/** The read-only list of keyboard shortcuts (Settings, or the ? key). */
export const SHORTCUTS_GUIDE = {
  title: 'Keyboard shortcuts',
  intro: 'Every key and mouse gesture in the editor. They cannot be changed yet.',
  open: 'Keyboard shortcuts',
  hint: 'Every key and mouse gesture, by area. Press `?` in the editor to open the list.',
  done: 'Done',
} as const;

/** Audio kit: sound effects, Enhance voice, bleeps, auto ducking, beats. */
/** The divider between Media and a clip's tool sheet (left column). */
export const SPLIT = {
  sheet: 'Resize the tool sheet and Media',
  sheetTip: 'Drag to give the tool sheet or Media more room. Arrow keys work too; double-click to reset.',
  media: 'Resize the Media column',
  mediaTip: 'Drag to make Media and the tool sheets wider or narrower. Arrow keys work too; double-click to reset.',
  panel: 'Resize the side panel',
  panelTip: 'Drag to make Comments, History and Tasks wider or narrower. Arrow keys work too; double-click to reset.',
  chat: 'Resize the chat',
  chatTip: 'Drag to make the chat wider or narrower. Arrow keys work too; double-click to reset.',
  timeline: 'Resize the timeline',
  timelineTip: 'Drag to give the timeline or the preview more room. Arrow keys work too; double-click to reset.',
} as const;

export const AUDIO_KIT = {
  // The left column's tabs.
  mediaTab: 'Media',
  sfxTab: 'Sound effects',
  // The sound effects panel.
  search: 'Search sound effects',
  noMatch: 'No sound effect matches. Try another word.',
  preview: (label: string) => `Play ${label}`,
  stop: 'Stop',
  addAtPlayhead: 'Add at the playhead',
  added: (label: string) => `Added the "${label}" sound effect`,
  couldNotAdd: "Couldn't add the sound effect. Try again.",
  // Enhance voice.
  enhanceOn: (n: number) => (n === 1 ? 'Enhanced the voice' : `Enhanced the voice in ${n} clips`),
  enhanceOff: 'Turned off Enhance voice',
  preparing: 'Preparing Enhance voice…',
  // Bleep.
  bleepWords: 'Words',
  bleepWordTip: (word: string, on: boolean) => (on ? `Remove the bleep on "${word}"` : `Bleep "${word}"`),
  replaceWith: 'Replace with',
  tone: 'Tone',
  silence: 'Silence',
  bleepRange: (range: string) => `Bleep ${range}`,
  noWords: 'No captions from this clip yet. Mark a range to bleep it, or add auto captions.',
  removeBleep: (range: string) => `Remove the bleep at ${range}`,
  removeAll: 'Remove all bleeps',
  bleepHistory: 'Bleeped words',
  bleepPartHistory: 'Bleeped part',
  unbleepHistory: 'Removed a bleep',
  // Auto ducking.
  duckOff: 'Off',
  duckOn: 'On',
  voice: 'Voice',
  amount: 'Amount',
  attack: 'Attack',
  release: 'Release',
  noVoice: 'Add a voice track first: a video or audio track with speech.',
  duckHistory: 'Changed auto ducking',
  findingSpeech: 'Finding speech…',
  // Beats.
  detect: 'Detect beats',
  detecting: 'Detecting beats…',
  noBeatsFound: 'No beat was found in this clip.',
  beatsLine: (bpm: number, n: number, drops = 0) => `${bpm ? `${bpm} BPM · ` : ''}${n} beat${n === 1 ? '' : 's'}${drops ? ` · ${drops} drop${drops === 1 ? '' : 's'}` : ''}`,
  noBeats: 'No beats yet. Detect them, press B while playing (Shift+B: a drop), or click the strip at the top of the clip (Shift+click: a drop).',
  snapToBeat: 'Snap to beat',
  snapToBeatTip: 'Cuts, clip edges and the playhead snap to beats and drops',
  // Beats and drops: the marker strip on a music clip.
  markerLane: 'Click to add a beat here, Shift+click a drop',
  beatMarker: (time: string) => `Beat at ${time}. Click to make it a drop; Delete removes it; right-click for more`,
  dropMarker: (time: string) => `Drop at ${time}. Click to make it a beat; Delete removes it; right-click for more`,
  makeDrop: 'Make drop',
  makeBeat: 'Make beat',
  deleteMarker: 'Delete',
  markerMenu: 'Beat or drop',
  everyDrop: 'Drops',
  cutToBeat: 'Cut to the beat',
  cutToBeatTip: (track: string) => `Lay the clips on ${track} end to end, each ending on a beat`,
  every: 'Every',
  everyBeats: (n: number) => `${n} beat${n === 1 ? '' : 's'}`,
  clearBeats: 'Clear beats',
  cutHistory: (n: number) => `Cut ${n} clip${n === 1 ? '' : 's'} to the beat`,
  markedBeats: (n: number, drops = 0) => `Marked ${n} beat${n === 1 ? '' : 's'}${drops ? ` and ${drops} drop${drops === 1 ? '' : 's'}` : ''}`,
  noBeatCut: 'The clips already end on beats, or are shorter than a beat.',
  noDropCut: 'The clips already end on drops, or there are no drops after their starts.',
  noMusic: 'Put the playhead over a music clip to tap beats.',
  // Export.
  loudness: 'Loudness',
  loudnessOff: 'As mixed',
  loudnessSocial: '-14 LUFS',
  loudness16: '-16 LUFS',
  loudnessHint: 'Normalize loudness: -14 LUFS suits social video; -16 LUFS is a little quieter.',
} as const;

/** The Tasks panel: every heavy job, as in Final Cut Pro's Background Tasks. */
export const TASKS = {
  title: 'Tasks',
  close: 'Close tasks',
  empty: 'Nothing running',
  emptyLine: 'Exports, preview copies, auto captions and animation renders show up here while they run.',
  by: (name: string) => `Started by ${who(name)}`,
  waiting: 'Waiting',
  failed: 'Failed',
  done: 'Done',
  cancel: 'Cancel',
  cancelTip: (title: string) => `Stop ${title}`,
  retry: 'Retry',
  dismiss: 'Dismiss',
  percent: (pct: number) => `${pct}%`,
  /** "on Dev PC" */
  on: (machine: string) => `on ${machine}`,
  /** A job waiting for a machine links to Settings > Render machines. */
  openMachines: 'Render machines',
  openMachinesTip: 'Open Settings at Render machines',
} as const;

/** Settings, Render machines, and a clip's Render on. */
export const MACHINES = {
  title: 'Render machines',
  /** Settings > Render machines: the row of machines. */
  machines: 'Machines',
  busy: 'Busy machines',
  localPreRunLabel: 'Before local jobs',
  intro:'Other computers that do the heavy work for you, such as a computer with a strong graphics card at home or one you rent online. Cutroom connects to them with your own SSH setup; it never stores a password or a key.',
  thisComputer: 'This computer',
  alwaysAvailable: 'always available',
  state: { online: 'online', offline: 'offline', busy: 'busy', unknown: 'not checked' } as Record<string, string>,
  test: 'Test',
  testTip: 'Connect, check the graphics card and free space, and set up or update what Cutroom needs there',
  remove: 'Remove',
  removeTip: (name: string) => `Remove ${name} from Cutroom (nothing on it is deleted)`,
  add: 'Add machine',
  addTitle: 'Add a render machine',
  name: 'Name',
  namePlaceholder: 'Dev PC',
  host: 'SSH host',
  hostPlaceholder: 'gpu-box or 192.168.1.20',
  user: 'User',
  userPlaceholder: 'from your SSH config',
  port: 'Port',
  preRun: 'Run before each job',
  preRunHint: 'Optional: a command that says whether the machine is free. If it reports a problem, Cutroom treats the machine as busy, waits, and tries again. A lock that should be held for the whole job ends with two dashes, for example flock -n /tmp/gpu.lock --',
  preRunPlaceholder: 'none',
  preRunByType: 'Per job type',
  preRunSame: 'same as above',
  offer: (name: string, jobs: string) => `${name} has a graphics card Cutroom can use. Use it first for ${jobs}?`,
  offerYes: 'Use it first',
  offerNo: 'Not now',
  caps: { cuda: 'graphics card', coreml: 'graphics chip', metal: 'graphics chip', nvenc: 'graphics card', 'nvenc-8.1': 'graphics card', videotoolbox: 'graphics chip', gpu: 'graphics card', cpu: 'processor', swiftshader: 'processor' } as Record<string, string>,
  noSandbox: "Chrome's sandbox can't start on this machine, so animations run there without it.",
  noSandboxOff: "Chrome's sandbox can't start on this machine, so animations don't go there (you said no).",
  noSandboxFix: 'To let Chrome use its sandbox there, run these commands on that machine once (they need your password there). They copy Cutroom\'s Chrome to a system folder nobody else can change, and let only that copy use the sandbox. Then press Test.',

  localPreRun: 'This computer: run before each job',
  localPreRunHint: 'Optional: a command that says whether this computer is free. If it reports a problem, local jobs wait and try again.',
  save: 'Save',
  addButton: 'Add',
  cancel: 'Cancel',
  order: 'Where jobs run',
  orderHint: 'In order: a job goes to the first machine that is online. Drag to reorder. This computer is used only when it is in the list.',
  addTo: (job: string) => `Add a machine to ${job}`,
  removeFrom: (name: string, job: string) => `Take ${name} out of ${job}`,
  skipBusy: 'Also skip machines that are busy, not only those that are off',
  waiting: 'Waiting now',
  renderOn: 'Render on',
  renderOnTip: 'Render this animation on a chosen machine (it waits for that machine if it is off)',
  free: (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB free`,
} as const;

/** Animation clips: the placeholder, the clip bar's tools and the Edit animation sheet. */
export const ANIMATION = {
  group: 'Animation',
  rendering: (pct: number) => `Rendering ${pct}%`,
  waiting: 'Waiting to render',
  failed: 'Render failed',
  notRendered: 'Not rendered',
  failedTip: (error: string) => `The render failed: ${error}`,
  render: 'Render',
  renderTip: 'Render this animation',
  retry: 'Retry',
  retryTip: 'Render this animation again',
  cancel: 'Stop render',
  cancelTip: 'Stop rendering. The clip stays unrendered.',
  edit: 'Edit animation',
  editTip: 'Change its text or length and render it again',
  sheetTitle: 'Edit animation',
  name: 'Name',
  length: 'Length (seconds)',
  texts: 'Text on screen',
  noTexts: "This animation has no text to change here. Ask Claude in the chat to change anything else.",
  apply: 'Render again',
  cancelEdit: 'Cancel',
  unchanged: 'Nothing changed.',
  tooLong: (max: number) => `An animation can be at most ${max} seconds long.`,
  noLength: 'Type a length in seconds, like 6.',
  textLabel: (key: string, line?: number) => `${String(key).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())}${line === undefined ? '' : `, line ${line}`}`,
  by: (name: string) => `Written by ${who(name)}`,
} as const;


/** Timelines: the tabs above the timeline, exporting several, and Claude's proposals (Yours and Claude's). */
export const TIMELINES = {
  tabs: 'Timelines',
  add: 'New timeline',
  addTip: 'Add an empty timeline',
  tabTip: 'Right-click to duplicate, rename or delete',
  menu: (name: string) => `Timeline ${name}`,
  duplicate: 'Duplicate',
  duplicateTip: 'A copy of this timeline that you change on its own',
  rename: 'Rename',
  renameLabel: 'Timeline name',
  delete: 'Delete',
  deleted: (name: string) => `Deleted the timeline "${name}".`,
  // Several tabs selected (Cmd or Ctrl+click, Shift+click): the menu acts on all of them, as one undo step.
  menuMany: (n: number) => `${n} timelines`,
  duplicateMany: (n: number) => `Duplicate ${n} timelines`,
  duplicateManyTip: 'A copy of each selected timeline',
  deleteMany: (n: number) => `Delete ${n} timelines`,
  deletedMany: (n: number) => `Deleted ${n} timelines.`,
  keepOne: 'A project keeps at least one timeline.',
  /** History lines. */
  deletedLine: (n: number) => `Deleted ${n} timelines`,
  duplicatedLine: (n: number) => `Duplicated ${n} timelines`,
  undo: 'Undo',
  // The Export dialog's Timelines section (which timelines to export; replaces Export all).
  exportTimelines: 'Timelines',
  selectAll: 'Select all',
  selectNone: 'Select none',
  exportPickHint: (n: number) => (n === 0 ? 'Check at least one timeline to export.' : n === 1 ? 'One file, saved where you pick.' : `${n} files, one per timeline and named after it, in a folder you pick.`),
  // The export redesign: the button says what it makes; the footer says how far a batch is.
  exportButton: (n: number) => (n > 1 ? `Export ${n} videos…` : 'Export video…'),
  /** The footer after everything was exported, until a choice changes. */
  exportedNow: (n: number) => (n > 1 ? `${n} videos exported` : 'Video exported'),
  exportAgain: 'Export again',
  /** It stopped before the end (canceled, or a file failed). */
  exportedSome: (done: number, n: number) => `${done} of ${n} videos exported`,
  exportFailed: 'The export failed',
  selectedCount: (n: number, of: number) => `${n} of ${of} selected`,
  selectAllShort: 'All',
  selectNoneShort: 'None',
  change: 'Change',
  changeDone: 'Done',
  noneChecked: 'None checked',
  batchLine: (i: number, n: number, name: string, how: string) => `${i} of ${n} · ${name} · ${how}`,
  rowWaiting: 'Waiting',
  rowDone: 'Done',
  rowFailed: 'Failed',
  rowCanceled: 'Canceled',
  rowEmpty: 'Empty, left out',
  rowStopped: 'Not exported',
  exportedAll: (n: number) => `Exported ${n} timelines.`,
  exportStopped: (done: number, n: number) => `The export stopped after ${done} of ${n} timelines.`,
  exportPickFolder: 'Pick the folder for the files.',
  exportSkippedEmpty: (n: number, names: string) => `Left out ${n === 1 ? 'an empty timeline' : 'empty timelines'}: ${names}.`,
  undoLater: 'Changes were made after this. Undo those first (Cmd+Z).',
  bar: 'Compare versions',
  yours: 'Yours',
  theirs: (name: string) => `${name}'s`,
  showYours: 'Show your version',
  showTheirs: (name: string) => `Show ${name}'s version`,
  changes: (n: number) => `${n} change${n === 1 ? '' : 's'}`,
  changesTip: 'What changed in this version',
  noChanges: 'No changes yet.',
  clashes: (n: number) => `${n} can't apply`,
  clashLine: (change: string, reason: string) => `${change}: ${reason}`,
  clashHint: "These can't apply to your timeline as it is now. Accept applies the rest.",
  accept: 'Accept',
  acceptTip: 'Apply these changes on top of your latest edits, as one undo step',
  reject: 'Reject',
  rejectTip: 'Drop this version. Your timeline stays as it is.',
} as const;

/** Mask, Border (border, round corners, shadow) and Chroma key sheets, and their on-screen tools. */
export const EFFECTS = {
  shape: 'Shape',
  none: 'None',
  shapes: { rectangle: 'Rectangle', ellipse: 'Circle', line: 'Split', mirror: 'Mirror', heart: 'Heart', star: 'Star' } as Record<string, string>,
  width: 'Width',
  height: 'Height',
  rotation: 'Rotation',
  feather: 'Feather',
  round: 'Round corners',
  invert: 'Invert',
  x: 'X',
  y: 'Y',
  maskHint: 'Drag the mask in the preview: the middle moves it, the edges size it, the top dot turns it and the bottom dot softens its edge.',
  changedMask: 'Changed the mask',
  addedMask: (shape: string) => `Added a ${shape.toLowerCase()} mask`,
  removedMask: 'Removed the mask',
  border: 'Border',
  borderWidth: 'Width',
  color: 'Color',
  colorName: 'Border color',
  corners: 'Corners',
  cornersMasked: 'The border follows the mask.',
  shadow: 'Shadow',
  shadowOn: 'Drop shadow',
  blur: 'Blur',
  opacity: 'Opacity',
  distanceX: 'Offset X',
  distanceY: 'Offset Y',
  shadowColor: 'Shadow color',
  changedBorder: 'Changed the border',
  key: 'Chroma key',
  keyOn: 'Key out a color',
  keyColor: 'Key color',
  pick: 'Pick',
  pickHint: 'Click the screen color in the preview',
  pickOne: 'Select one clip to pick its color',
  picking: 'Click the green (or blue) screen in the preview. Escape cancels.',
  strength: 'Strength',
  softness: 'Edge softness',
  spill: 'Remove spill',
  keyHint: 'Pick the screen color from the preview for the cleanest key.',
  changedKey: 'Changed the chroma key',
  swatchGold: 'Gold',
  swatchWhite: 'White',
  swatchBlack: 'Black',
} as const;

/** The preview's note when its graphics cannot draw the effects. */
export const EFFECTS_PREVIEW = {
  noWebGl: "This computer's graphics can't show masks, borders and chroma key in the preview. The export has them.",
} as const;

/** The Animation sheet (text animations, counters, shapes). */
export const ANIM = {
  parts: { in: 'In', out: 'Out', loop: 'Loop' },
  none: 'None',
  length: 'Length',
  period: 'Period',
  easing: 'Easing',
  partName: (part: string) => `${part} animation`,
  easeName: (part: string) => `${part} easing`,
  history: (preset: string, part: 'in' | 'out' | 'loop') => `${preset} ${part}`,
  removed: (part: string) => `Removed the ${part} animation`,
  applied: (name: string) => `Applied the text animation "${name}"`,
  counter: 'Counter',
  countANumber: 'Count a number',
  madeCount: 'Made the text count',
  from: 'From',
  to: 'To',
  countName: (which: 'from' | 'to') => `Count ${which}`,
  changedCounter: 'Changed the counter',
  decimals: 'Decimals',
  thousands: 'Thousands',
  labelHint: 'The text is the label: write {n} where the number goes (Edit text).',
  stopCounting: 'Stop counting',
  madePlain: 'Made the text plain again',
  shape: 'Shape',
  color: 'Color',
  shapeColor: 'Shape color',
  line: 'Line',
  width: 'Width',
  height: 'Height',
  fill: 'Fill',
  outline: 'Outline',
  filled: 'Filled',
  changedShape: 'Changed the shape',
} as const;

/** Transition effects in the Transition in sheet. */
export const TRANSITION_FX = {
  effect: 'Effect',
  effectName: 'Transition effect',
  crossfade: 'Crossfade',
  direction: 'Direction',
  directions: { left: 'Left', right: 'Right', up: 'Up', down: 'Down' },
  color: 'Color',
  dipColor: 'Dip color',
} as const;

/** The seamless loop's toasts. */
export const LOOP = {
  done: (seconds: string) => `Seamless loop: the last frame runs straight into the first (a ${seconds} s blend on its own track, the audio crossfaded too).`,
  notContinuous: 'Made the loop blend, but the last frame does not lead into the first. Check the clips at the start and the end.',
} as const;

/** The chat's name, the chat header's title. */
export const CHAT_NAME = {
  untitled: 'New chat',
  unsent: 'Send a message first, then you can rename this chat',
  rename: 'Rename this chat',
  field: 'Chat name',
  failed: 'This chat could not be renamed. Send a message first, then try again.',
} as const;

/** The quiet line when opening a project reopened its last chat. */
/** A turn the person stopped with Stop: a quiet line, not an error. */
export const CHAT_STOPPED = 'You stopped Claude.';

/** The status chip while Claude's helper agents work. */
export const CHAT_HELPERS = (n: number) => (n === 1 ? '1 helper works' : `${n} helpers work`);

/** The line under the newest message while Claude is busy. */
export const CHAT_BUSY_LINE = {
  thinking: 'Thinking…',
  working: 'Working…',
  waiting: 'Waiting for your answer',
};

/** A message written while Claude works: it waits under the chat and goes when Claude is done. */
export const CHAT_QUEUE = {
  queued: 'Queued',
  tip: 'Claude gets this message when it is done with its work',
  helpers: 'Queued until the helpers are done',
  helpersTip: 'Claude gets this message when its helpers are done. Stop ends them now.',
  send: 'Queue this message (Enter)',
  remove: 'Remove this queued message',
  /** A file alone does not go: the box asks for a few words. */
  aboutFile: 'Say what to do with the file…',
  /** Too many files came back to the box at once. */
  tooMany: 'Up to 5 attachments per message. The others were taken off.',
} as const;

export const CHAT_CONTINUED = {
  line: 'Continuing your last chat for this project',
  newChat: 'New chat',
  newChatTip: 'Start a new chat for this project',
} as const;

/** The slots of a project made from a template (core/slots.ts). */
export const SLOTS = {
  bar: 'Template slots',
  filled: (n: number, all: number) => `${n} of ${all} slots filled`,
  start: 'Add your videos and photos to Media first',
  next: (s: { n: number; group?: string; clipIds: readonly string[]; says?: string }) => `Next: ${slotName(s)}${s.says ? `, “${s.says.length > 40 ? `${s.says.slice(0, 40).trimEnd()}…` : s.says}”` : ''}`,
  nextTip: 'Go to this slot',
  make: 'Make the video',
  makeTip: 'Claude puts your files in the slots, makes the captions and changes the text',
  makeNoFiles: 'Add your videos and photos to Media first',
  /** What the button sends: the same words a person types. */
  ask: 'Make the video',
  emptyTip: (says?: string) => `The template's example${says ? `: “${says}”` : ''}. Drop your own clip here.`,
  /** The clip menu, on a slot. */
  followTalk: 'Make its length follow the speech',
  keepLength: 'Keep this length',
  /** Export */
  /** `on`: the timeline's name, when the project has several. */
  exportEmpty: (names: string[], on?: string) => `${names.length === 1 ? names[0] : `${names.length} slots`}${on ? ` on ${on}` : ''} still ${names.length === 1 ? 'shows' : 'show'} the example`,
  exportAnyway: 'Export anyway',
  exportShow: 'Show me',
};
/** "Slot 3", or "Slot 5 (10 cuts)". */
export function slotName(s: { n: number; clipIds: readonly string[] }): string {
  return `Slot ${s.n}${s.clipIds.length > 1 ? ` (${s.clipIds.length} cuts)` : ''}`;
}

/** Templates, the notes for Claude and saved presets. */
export const TEMPLATES = {
  // Project menu
  make: 'Make template…',
  page: 'Templates…',
  notes: 'Notes for Claude…',
  // A camera clip in a template: a slot for the next video, or always the same (clip menu, badge)
  keep: 'Stays the same in templates',
  stopKeeping: 'Can be replaced in templates',
  keepTip: 'Stays the same in templates',
  // Make template
  making: 'Making the template…',
  made: (name: string, slots = 0) => `Saved the template "${name}"${slots ? ` with ${slots === 1 ? '1 slot' : `${slots} slots`} for new clips` : ''}.`,
  noFile: 'Make a change to this new project first, then make a template from it.',
  makeFailed: "Couldn't make the template",
  show: 'Show templates',
  // Templates page
  title: 'Templates',
  empty: 'No templates yet',
  emptyHint: 'Open a finished video and choose Make template in the project menu. Its camera clips become slots for the next video.',
  newProject: 'New project',
  newProjectTip: 'Start a new project from this template',
  edit: 'Edit',
  editTip: 'Open the template itself to change it',
  rename: 'Rename',
  share: 'Share…',
  shareTip: 'Save this template as one file to send. The example clips go with it',
  delete: 'Delete',
  import: 'Import…',
  importTip: 'Add a template from a file',
  imported: (name: string) => `Added the template "${name}".`,
  shared: (file: string) => `Saved ${file}. The example clips are in it.`,
  deleteAsk: (name: string) => `Delete the template "${name}"?`,
  deleteHint: 'It goes to the Trash. Projects made from it keep everything they have.',
  deleted: (name: string) => `Deleted the template "${name}".`,
  nameField: 'Template name',
  editing: (name: string) => `Editing the template "${name}". Changes are saved to the template.`,
  updated: (ago: string) => `Changed ${ago}`,
  failed: "That didn't work",
  // Notes for Claude
  notesTitle: 'Notes for Claude',
  notesHint: 'Claude reads these in every chat in this project, and in projects made from its template.',
  notesPlaceholder: 'Hook in 2 s, karaoke captions, end on the follow CTA.',
  notesField: 'Notes for Claude',
  save: 'Save',
  cancel: 'Cancel',
  // Presets
  preset: 'Preset',
  presetNone: 'Your settings',
  saveExportPreset: 'Save export preset',
  saveTextAnim: 'Save text animation',
  savedAnims: 'Saved',
  presetName: 'Preset name',
  presetSaved: (name: string) => `Saved the preset "${name}".`,
  presetDeleted: (name: string) => `Deleted the preset "${name}".`,
  presetRenamed: (name: string) => `Renamed the preset to "${name}".`,
  presetTaken: 'Another preset has that name, or the name is empty. Pick another name.',
  renamePreset: (name: string) => `Rename the preset "${name}"`,
  deletePreset: (name: string) => `Delete the preset "${name}"`,
  presetsTitle: 'Saved presets',
  stylePresets: 'Text styles',
  animPresets: 'Text animations',
  exportPresets: 'Export settings',
  /** Settings > Saved presets: an empty kind says where its presets are saved. */
  noPresetsOf: {
    textPresets: 'None yet. Use Save style in the Style sheet of a text or caption clip.',
    animPresets: 'None yet. Use Save text animation in the Animation sheet of a text clip.',
    exportPresets: 'None yet. Use Save export preset in the Export dialog.',
  },
} as const;

/** The Media panel: selecting files, adding them to the timeline and removing them from the project. */
export const MEDIA = {
  list: 'Media files',
  /** The menu's name for screen readers: the file, or how many are selected. */
  menu: (n: number, name: string) => (n > 1 ? `${n} files` : name || 'Media'),
  selected: (n: number) => `${n} selected`,
  add: 'Add to timeline',
  /** Play one file (or look at a picture) without adding it. */
  preview: 'Preview',
  previewClose: 'Close',
  previewFailed: 'This player cannot open the file.',
  previewMissing: 'The file is missing, or it is not trusted yet.',
  selectAll: 'Select all',
  selectUnused: 'Select unused media',
  selectUnusedTip: 'Files that no timeline uses',
  noneUnused: 'Every file is used on a timeline.',
  remove: 'Remove from project',
  /** Under Remove from project: the files themselves are never deleted. */
  removeHint: (n: number) => (n > 1 ? 'The files stay on your computer.' : 'The file stays on your computer.'),
  removed: (names: readonly string[]) =>
    names.length === 1 ? `Removed "${names[0]}" from the project. The file is still on your computer.` : `Removed ${names.length} files from the project. The files are still on your computer.`,
  /** History lines. */
  removedLine: (n: number) => `Removed ${n} files from the project`,
  addedLine: (n: number) => `Added ${n} files to the timeline`,
  /** Files that stayed because a timeline uses them: the core's line for each (at most three), then how many more. */
  kept: (whys: readonly string[]) => {
    const more = whys.length - 3;
    return [...whys.slice(0, 3), ...(more > 0 ? [`${more} more ${more === 1 ? 'file is' : 'files are'} still used too.`] : [])].join(' ');
  },
  undo: 'Undo',
} as const;

/** Home: what Cutroom shows every time it starts. */
export const HOME = {
  home: 'Home',
  homeTip: 'Home: your projects (the project saves itself first)',
  start: 'Start',
  newProject: 'New project',
  newHint: 'Pick a size: 9:16, 16:9, 1:1 or 4:5',
  open: 'Open…',
  openHint: 'A project file from anywhere',
  drop: 'Drop videos here',
  dropNow: 'Drop to start a new project',
  dropHint: 'They start a new project',
  templates: 'Templates',
  fromTemplate: (name: string) => `New project from the template "${name}"`,
  recent: 'Recent projects',
  search: 'Search projects',
  emptyTitle: 'No projects yet',
  emptyText: 'Start a new project, or drop videos here.',
  noMatch: (q: string) => (q ? `No project is called anything like "${q}".` : 'This folder is empty.'),
  inFolder: (n: number, ago: string) => `${n === 1 ? '1 project' : `${n} projects`}${ago ? ` · ${ago}` : ''}`,
  openNamed: (name: string) => `Open ${name}`,
  projectMenu: (name: string) => `More for ${name}`,
  moreTip: 'Rename, duplicate, move to the Trash…',
  damaged: "Can't be read: open it to use its backup",
  missing: "Not found: its drive isn't connected",
  outside: 'Not in the save folder',
  rename: 'Rename',
  duplicate: 'Duplicate',
  trash: 'Move to Trash',
  create: 'Create',
  size: 'Size',
  autoSize: 'Match the first video',
  /** The New project window: templates under the sizes. */
  fromATemplate: 'From a template',
  templateNote: 'The size and the frame rate come from the template.',
  frameRateNote: 'The frame rate is 30 fps until you add a video: then it is the video’s. You can change both later in the size chip.',
  duplicated: (name: string) => `Made a copy: "${name}".`,
  renamedTo: (name: string) => `That name was taken, so it is "${name}".`,
  trashed: (name: string) => `Moved "${name}" to the Trash.`,
  alreadyTrashed: 'It is in the Trash already. Put it back from the Trash.',
  duplicateFailed: "Couldn't duplicate it:",
  renameFailed: "Couldn't rename it:",
  revealFailed: "Couldn't show it:",
  trashFailed: "Couldn't move it to the Trash:",
  undoFailed: "Couldn't undo:",
  templateFailed: "Couldn't make the template:",
  noProject: 'No project is open: Cutroom shows Home. Call list_projects, then open_project or create_project.',
} as const;

/**
 * The built-in chat's Anthropic API key: Settings > Agents, the Agents page, the chat's setup card and
 * the button beside a setup error. "API key" is the name on the key's own page in the Claude Console,
 * so it is the word people look for. "Claude Code" here names the separate program a computer may
 * already have set up; Cutroom never offers or explains a sign-in to it.
 */
export const CLAUDE_KEY = {
  label: 'Anthropic API key',
  placeholder: 'Paste your key',
  replacePlaceholder: 'Paste a new key to replace this one',
  save: 'Save',
  remove: 'Remove',
  getKey: 'Get a key',
  getKeyTip: 'Opens the Claude Console in your browser',
  setUpCode: 'Set up Claude Code',
  setUpCodeTip: 'Opens Anthropic’s guide in your browser',
  /** The state line. */
  saved: (ending: string) => `Key saved, ends in …${ending}`,
  computer: 'Using this computer’s Claude Code setup',
  none: 'Not set up',
  /** A computer with no real encryption for it (some Linux desktops): said plainly, and nothing is written. */
  sessionOnly: 'This computer has no secure place to store the key, so Cutroom keeps it only until you close it.',
  help: 'The chat uses this key, and usage is billed to the key’s account. Cutroom stores it **encrypted on this computer**, never in a project. Without a key, the chat uses **Claude Code** when it is set up on this computer.',
  removed: 'Key removed.',
  // The Agents page and the chat's first-run card
  ready: 'Ready',
  needsSetup: 'Needs setup',
  checkAgain: 'Check again',
  add: 'Add an API key',
  change: 'Change the API key',
  cardTitle: 'Set up the chat',
  cardLine: 'The chat works with Claude Code or an Anthropic API key. Set up one of them.',
  cardOutside: 'Want to use Codex, Cursor or another agent?',
  cardOutsideLink: 'Connect it on the Agents page.',
  cardClose: 'Not now',
} as const;

/** The chat's access (Settings > Agents), its permission mode, approval cards and scrolling. */
/** The chat's card for a skill Claude opened (open_skill). */
export const CHAT_SKILL = {
  opening: 'Opening a skill',
  used: (title: string) => `Used skill: ${title}`,
  usedSeveral: (titles: string) => `Used skills: ${titles}`,
  list: 'Looked at the skills',
  failed: 'Found no skill of that name',
};

/** The card of a report about Cutroom (write_feedback). Nothing is sent from Cutroom: the person posts it on GitHub. */
export const FEEDBACK = {
  writing: 'Writing a report',
  title: 'Report for the people who make Cutroom',
  failed: "The report wasn't written",
  wanted: 'What I would like',
  public: 'This will be public on GitHub.',
  open: 'Open on GitHub',
  openTip: 'Opens the form in your browser with this text in it',
  edit: 'Edit',
  done: 'Done',
  cancel: 'Cancel',
  copy: 'Copy',
  drop: 'No thanks',
  opened: 'Opened on GitHub. Submit it there to post it.',
  pasted: 'Opened on GitHub. The report is copied: paste it there, then submit.',
  copied: 'Report copied',
  dropped: 'Report dropped',
  back: 'Bring it back',
  notOpened: "Couldn't open the browser. Copy the report instead.",
  fields: { title: 'Title', happened: 'What happened', wanted: 'What you would like instead' },
} as const;

export const CHAT_ACCESS = {
  section: 'Claude',
  model: 'Model',
  access: 'Access',
  web: 'Project and Cutroom tools',
  full: 'All files and tools',
  webTip: 'Cutroom’s tools, web search, web pages and downloads into media',
  fullTip: 'Everything Claude Code can use, with your own setup, in the project folder',
  help: 'Access is set here. Permissions work exactly as in **Claude Code**.',
  webHint: 'Claude edits with **Cutroom’s tools**, searches the web, opens web pages and downloads files into media (it **asks before each download**).',
  fullHint: 'Claude can use everything Claude Code can, working in the project folder: **terminal commands**, files, and your own **skills, MCP servers and CLAUDE.md**, with your own allow and deny rules. The commands it runs can read the **Anthropic API key** saved here.',
  modeLabel: 'Permission mode',
  /** Claude Code's own names for its permission modes. */
  modes: { default: 'Default', acceptEdits: 'Accept edits', plan: 'Plan mode', auto: 'Auto mode', dontAsk: 'Don’t ask', bypassPermissions: 'Bypass permissions' },
  /** One short line each: they sit under the names in the chat's menu. */
  modeTips: {
    default: 'Asks when approval is needed',
    acceptEdits: 'Doesn’t ask for file changes',
    plan: 'Plans only, changes nothing',
    auto: 'Claude Code decides, asks if unsure',
    dontAsk: 'Refuses what isn’t allowed yet',
    bypassPermissions: 'Allows everything, never asks',
  },
  modeSwitch: 'Switch the permission mode (Shift+Tab)',
  /** The mode menu's last row: opens Settings > Agents at Access. */
  changeAccess: 'Change access…',
  changeAccessTip: 'Opens Settings at Claude’s access',
  allow: 'Allow',
  allowOnce: 'Allow once',
  alwaysAllow: 'Always allow',
  alwaysTip: 'Add Claude Code’s suggested rule, so this is not asked again',
  deny: 'Deny',
  states: { allowed: 'Allowed', always: 'Always allowed', denied: 'Denied', cancelled: 'Stopped' },
  tooLong: 'Too long to show in full, so it can’t be allowed.',
  newMessages: 'New messages',
  waiting: 'Claude is waiting for you',
  newMessagesTip: 'Go to the newest message (End)',
  showEach: 'Show each one',
  hideEach: 'Hide them',
} as const;

/** Markers (one kind of note with comments: a named, colored flag on the ruler). */
export const MARKERS = {
  filterOpen: 'Open',
  filterMarkers: 'Markers',
  filterResolved: 'Resolved',
  fromAgents: (n: number) => `From Claude and other agents (${n})`,
  /** The switch in the box where you write a comment. */
  kind: 'Comment or marker',
  kindComment: 'Comment',
  kindCommentHint: 'Something to do. Claude can do it for you.',
  kindMarker: 'Marker',
  kindMarkerHint: 'A named flag on the ruler. It is not a task.',
  addNamed: 'Add marker',
  on: (clip: string) => `Marker on ${clip}`,
  makeMarker: 'Make a marker',
  makeComment: 'Make a comment',
  defaultName: (n: number) => `Marker ${n}`,
  add: 'Add a marker at the playhead',
  none: 'No markers yet',
  noneLine: 'to add a marker at the playhead.',
  noClip: 'Move the playhead onto a clip to add a marker.',
  added: (name: string) => `Added the marker “${name}”.`,
  color: 'Color',
  colors: { yellow: 'Yellow', red: 'Red', orange: 'Orange', green: 'Green', blue: 'Blue', purple: 'Purple' },
  rename: 'Rename',
  nameField: 'Marker name',
  delete: 'Delete',
  jump: (name: string, time: string) => `${name} (${time}). Click to go there.`,
} as const;

/** A comment or marker over a range that crosses clips (each end moves with its own clip). */
export const NOTE_RANGE = {
  /** Where an end sits when no clip holds it. */
  timeline: 'Timeline',
  /** "IMG_9526.MOV → IMG_9525.MOV" */
  clips: (from: string, to: string) => `${from} → ${to}`,
  /** The quiet line on a note whose end clip was deleted. */
  loose: 'A clip this range spanned was deleted, so that end keeps its timeline time.',
  /** The quiet line on a note whose clips were reordered. */
  reordered: 'The clips this comment spans were reordered.',
} as const;

/** Editing a note you wrote (a comment's text, a marker's name and color), in the Comments panel. */
export const NOTE_EDIT = {
  edit: 'Edit',
  pencil: (marker: boolean) => (marker ? 'Edit this marker (or double-click its name)' : 'Edit this comment (or double-click its text)'),
  field: (marker: boolean) => (marker ? 'Marker name' : 'Comment text'),
  save: 'Save',
  saveLabel: 'Save the edit',
  cancel: 'Cancel',
  /** The quiet label on an edited note; `when` is ago(): "now", "5m", "3h" or a date. */
  edited: (when: string) => (when === 'now' ? 'edited just now' : /^\d+[mh]$/.test(when) ? `edited ${when} ago` : `edited ${when}`),
  editedTitle: (iso: string) => `Edited ${new Date(iso).toLocaleString()}`,
} as const;

/** Remove background: a switch in the clip bar's Color group (GroupId 'look'), for videos and stills; the cut-out is made in the background. */
export const REMOVE_BG = {
  on: (n: number) => (n === 1 ? 'Removed the background' : `Removed the background of ${n} clips`),
  off: 'Put the background back',
  blockedAnimation: 'An animation already has a see-through background.',
  blockedReverse: 'Remove background works on clips that play forwards. Turn off Reverse first.',
  blockedCurve: 'Remove background takes one speed, not a speed curve.',
  blockedFast: 'Remove background works up to 4x. Slow the clip down first.',
  /** The note over the preview while the cut-out is made (the clip shows its whole picture meanwhile). */
  working: (pct: number | null) => (pct === null ? 'Removing the background… The clip shows its whole picture until then.' : `Removing the background (${pct}%). The clip shows its whole picture until then.`),
  waiting: 'Waiting to remove the background. The clip shows its whole picture until then.',
  failed: "Couldn't remove the background. Retry is in Tasks.",
  stopped: 'Background removal was stopped. Turn Remove background off and on to start again.',
};

/** Settings: the licenses of what Cutroom ships or downloads (the Remove background model and runtime, mediabunny). */
export const LICENSES_TEXT = {
  label: 'Licenses',
  open: 'Open the licenses',
  hint: 'The licenses of what Cutroom ships or downloads: the **tools**, **models**, **fonts**, **sound effects** and **code packages**. **Remotion** and the **Claude Agent SDK** have their own terms.',
};

/**
 * The Settings window. A left list of sections (arrow keys move through it, a search box filters
 * every setting by name); each section has a title, one line, and groups of rows (a label, the control,
 * help under it). The ids are what deep links name ("agents", "access").
 */
export const SETTINGS = {
  title: 'Settings',
  close: 'Close',
  sections: 'Sections',
  search: 'Search settings',
  searchPlaceholder: 'Search',
  noResults: 'No setting has that name.',
  results: 'Settings found',
  nav: {
    general: { label: 'General', line: 'Theme, interface font, keyboard shortcuts and updates.' },
    projects: { label: 'Projects', line: 'Where new projects are saved, and the preview copies Cutroom makes.' },
    captions: { label: 'Captions', line: 'Speech-to-text for Auto captions runs on this computer.' },
    machines: { label: 'Render machines', line: 'Other computers that do the heavy work, and which jobs go where.' },
    agents: { label: 'Agents', line: 'The built-in Claude, and agent apps on this computer that edit with you.' },
    presets: { label: 'Saved presets', line: 'Text styles, text animations and export settings you saved, for every project.' },
    privacy: { label: 'Privacy and files', line: 'Files, folders and projects you told Cutroom to trust.' },
    licenses: { label: 'Licenses', line: 'What Cutroom ships or downloads, and the licenses that come with it.' },
  },
  // General
  appearance: 'Appearance',
  theme: 'Theme',
  themeSystem: 'Match system',
  themeDark: 'Dark',
  themeLight: 'Light',
  themeHelp: '**Match system** follows your computer’s light or dark setting.',
  font: 'Interface font',
  fontDefault: 'Default, built in',
  fontInstalled: 'Font on this computer',
  fontInstalledField: 'Installed font name',
  fontInstalledPlaceholder: 'For example Helvetica Neue',
  useFont: 'Use font',
  fontFile: 'Font file',
  loadFont: 'Load font file…',
  fontFileHelp: 'TTF, OTF, WOFF or WOFF2. Cutroom **keeps a copy**.',
  keyboard: 'Keyboard',
  showShortcuts: 'Show shortcuts',
  // Projects
  saveFolder: 'Save folder',
  choose: 'Choose…',
  defaultFolder: 'Default',
  defaultFolderTip: 'Back to the Cutroom folder in Movies',
  saveFolderHelp: 'Each new project gets **a folder of its own** here: `Name/Name.cutroom`, with a media folder next to it.',
  // Captions
  modelStatus: 'Status',
  modelHelp: '**Small** (about 470 MB) is fast and good with every language. **Best** (about 550 MB) is slower and the most accurate.',
  // Agents: the built-in Claude, then outside agents
  builtIn: 'Claude (built-in)',
  permissionMode: 'Default mode for new chats',
  permissionModeHelp: '**New chats start in this mode.** Each chat can still switch in the chat box with `Shift+Tab`. Bypass permissions asks once before it is used.',
  outside: 'Outside agents',
  connection: 'Connection',
  keys: 'Keys',
  keyCount: (n: number, on: number) => (n === 0 ? 'No agent keys yet.' : `${n} key${n === 1 ? '' : 's'}, ${on} connected now.`),
  olderKey: 'Older shared key',
  connected: 'Connected',
  notConnected: 'Not connected now',
  olderKeyHelp: 'The single key an earlier version of Cutroom gave every agent. Agents set up with it **keep working until you remove its access** on the Agents page.',
  agentsAt: (url: string) => `Agents on this computer connect at \`${url}\`, **each with its own key**. Their edits show up live under their name, and you can undo them like yours.`,
  agentsDown: "Agents can't connect right now: the agent server isn't running.",
  openAgents: 'Open the Agents page',
  skills: 'Skills',
  skillsRow: 'Turned on',
  skillsHelp: 'Know-how that Claude and outside agents open **before a job**. A skill you turn off is hidden from them.',
  skillsNone: 'This copy of Cutroom has no skills.',
  agentsHelp: 'Connect Claude Code, Codex, Cursor or another agent app, see which are connected, and **remove access**.',
  // Privacy
  trusted: 'Trusted files and folders',
  remembered: 'Remembered',
  trustNone: 'Cutroom does not remember any trusted files or folders.',
  trustCount: (n: number) => `Cutroom remembers ${n} trusted file${n === 1 ? '' : 's'}, folder${n === 1 ? '' : 's'} or saved project${n === 1 ? '' : 's'}.`,
  trustHelp: 'Cutroom **asks before it plays media from outside** a project’s media folder, and before Claude works in a folder with its own setup.',
  forgotten: 'Forgotten. Media outside the project’s media folder is now marked “Not trusted”. Reopen the project or import the files again to use them; Cutroom will ask first.',
  danger: 'Forget trust',
  forget: 'Forget trusted files',
  forgetHelp: 'Cutroom asks again next time. Media outside the open project’s media folder **stops playing at once**.',
  forgetAsk: (n: number) => `Forget ${n} trusted item${n === 1 ? '' : 's'}? This can’t be undone.`,
  forgetYes: 'Forget',
  cancel: 'Cancel',
  // Licenses
  licensesRow: 'Licenses',
} as const;

/**
 * The update check. The Cutroom menu (the logo), its dot, the one-time line, About and
 * Settings > General > Updates. The line is quiet: no dialog, shown once per new version.
 */
export const UPDATES = {
  menu: 'Cutroom menu',
  menuNew: (short: string) => `Cutroom menu. Cutroom ${short} is ready.`,
  ready: (short: string) => `Cutroom ${short} is ready`,
  download: 'Download',
  downloadTip: 'Open the download in your browser',
  whatsNew: 'What’s new',
  whatsNewTip: 'Open the release notes in your browser',
  skip: 'Skip this version',
  skipTip: 'No reminder until a newer version is out',
  closeNotice: 'Close',
  noticeLabel: 'New version',
  about: 'About Cutroom',
  settings: 'Settings…',
  version: (v: string) => `Version ${v}`,
  tagline: 'An open-source video editor you share with an AI agent.',
  independent: 'Cutroom is an independent project, not affiliated with or endorsed by Anthropic.',
  upToDate: 'Cutroom is up to date.',
  skippedLine: (short: string) => `Cutroom ${short} is out. You chose to skip it.`,
  checked: (when: string) => `Checked ${when}.`,
  today: 'today',
  yesterday: 'yesterday',
  checking: 'Checking…',
  offline: 'Couldn’t check for updates. Cutroom tries again later.',
  off: 'Checking for updates is off in Settings.',
  notInBuild: 'This build doesn’t check for updates.',
  checkNow: 'Check now',
  close: 'Close',
  group: 'Updates',
  row: 'Check for updates',
  toggle: 'Check once a day',
  sends: (v: string, os: string, arch: string) =>
    `Cutroom sends only its version (${v}), your system (${os}) and processor type (${arch}) to www.theonlygoatsan.com. No name, account, device ID or cookie. The server counts checks per day, version and system, and doesn’t keep your IP address.`,
} as const;

/** Where Settings opens: a section, and optionally a row in it (a deep link, for example the chat's Access). */
export type SettingsSection = keyof typeof SETTINGS.nav;
export interface SettingsTarget {
  section?: SettingsSection;
  /** A row's id in that section ("access"): it scrolls into view and flashes. */
  row?: string;
}

/**
 * One Filter menu at the top of the Comments, History and Tasks panels (what they show, who
 * wrote it, and This timeline or All timelines), and the timeline tag on rows from other timelines.
 */
export const PANEL_FILTER = {
  button: 'Filter',
  buttonTip: (active: string) => `Filter: ${active}`,
  changed: 'Filters changed',
  menu: (panel: string) => `Filter ${panel}`,
  show: 'Show',
  from: 'From',
  timeline: 'Timeline',
  open: 'Open',
  markers: 'Markers',
  resolved: 'Resolved',
  everyone: 'Everyone',
  you: 'You',
  agents: 'Claude and other agents',
  agentsShort: 'Agents',
  thisTimeline: 'This timeline',
  allTimelines: 'All timelines',
  allTasks: 'All tasks',
  running: 'Running',
  finished: 'Finished',
  reset: 'Reset filters',
  /** A row's tag: its timeline ("Hook B"), or Claude's version of it. */
  version: (name: string, by: string) => `${name} · ${by}'s version`,
  deleted: 'Deleted timeline',
  /** A row on another timeline: a click goes there. */
  goTo: (name: string) => `Go to ${name}`,
  /** The rail counts your open comments on every timeline; This timeline shows fewer. */
  elsewhere: (n: number) => (n === 1 ? '1 more of your open comments is on another timeline.' : `${n} more of your open comments are on other timelines.`),
  tasksElsewhere: (n: number) => (n === 1 ? '1 more task is on another timeline.' : `${n} more tasks are on other timelines.`),
  showAll: 'Show all timelines',
  /** History, All timelines: undo stays per timeline. */
  undoNote: 'Undo works on the timeline shown. Click a change on another timeline to go there.',
  noneHere: 'Nothing matches these filters',
  noneHereLine: 'Change the filters, or reset them.',
} as const;
