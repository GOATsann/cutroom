# Cutroom design system: "Neutral surround"

Cutroom is a desktop video editor that a person and an agent work in at the same time. This file describes how the interface looks and behaves today. The token values live in `src/renderer/src/styles/tokens.css`, the component styles in the other files of `src/renderer/src/styles/`, the window's column rules in `src/renderer/src/layout.ts`, and the components in `src/renderer/src/components/`. The words on screen follow [WORDING.md](WORDING.md).

The scene that set the defaults is a creator cutting a vertical short on a laptop in the evening, judging skin tones and a color grade by eye, while Claude edits the same timeline from the chat panel. That scene makes the app dark by default and makes its chrome neutral gray.

## Principles

1. **The footage owns the color.** All chrome is near-achromatic gray, so nothing in the interface tints how a grade or a skin tone reads. The preview sits on the darkest surfaces in the app, the way a grading suite uses a neutral surround.
2. **Each hue has exactly one job.** Blue is video, teal is audio, rose is captions, yellow is a note from a person, iris is anything an agent did or is doing, and orange is you, now (the playhead, the primary action and keyboard focus). If a color appears, it is telling you something. Decoration uses weight, size and gray.
3. **Two hands, one timeline.** Who changed what is visible on the clip (an agent chip and tinted edit badges), in the Tasks panel (who started each job) and in the History panel (grouped, attributed, undoable). Agent activity is never hidden, and it is never louder than the work.
4. **Structure is felt, not drawn.** Panes are separated by a 4px gap of window background instead of borders and header bars. The gap is also the divider that resizes them. Hairlines appear only where rows need alignment.
5. **Dense, calm and keyboard-first.** Rows are 28px, chrome text is 12px, icons are 16px, and every command has a shortcut shown in its tooltip and a visible focus state.

## Inspiration

- **Linear:** dimmed secondary navigation, softened separators, a neutral gray instead of a blue-gray, and the idea that density survives if fewer things compete.
- **Figma UI3:** floating panels that cannot move waste edge space for heavy users, so Cutroom's panes are docked and flush, separated only by a slim gap that doubles as the resize handle.
- **Final Cut Pro and the DaVinci Resolve Cut page:** filmstrip clips with the name on a small scrim, waveforms that fill the audio clip, track heights by kind, and a playhead that owns one color.
- **Screen Studio:** one color per kind of timeline block, and editing by clicking on the block.
- **Descript:** an agent that edits needs a review step and a one-click undo per turn. Cutroom shows each agent script as one History entry and one chat card with "Show on timeline" and "Undo all".
- **CapCut:** a strip of tools for the selected clip, and Home as the first screen.

No product's assets, icons or palette were copied. The palette was derived from the principles.

## Color tokens

Dark is the default. Light applies when the system prefers light and the app has not pinned a theme, or when `<html data-theme="light">` is set; `data-theme="dark"` pins dark. The theme is chosen in Settings > General (System, Dark, Light).

### Surfaces

| Token | Dark | Light | Use |
|---|---|---|---|
| `--desk` | #0c0c0d | #e4e4e6 | Window ground, titlebar, rail, gaps between panes |
| `--stage` | #070708 | #1c1c1e | The preview's transport row and thumbnails; stays dark in the light theme |
| `--pasteboard` | #1a1a1c | #2b2b2e | The preview outside the project's frame |
| `--surface-1` | #151516 | #f7f7f8 | Panes |
| `--surface-2` | #1c1c1e | #ffffff | Raised items: inputs, cards, the composer, dialogs |
| `--surface-3` | #242427 | #efeff1 | Hover fills, menus, popovers, toasts |
| `--surface-4` | #2e2e32 | #e4e4e8 | Pressed and active segments |
| `--lane` | #111112 | #f1f1f3 | Empty timeline lane |

### Lines and text

| Token | Dark | Light | Use |
|---|---|---|---|
| `--hairline` | white 6% | ink 6% | Row and track separators |
| `--border` | white 10% | ink 11% | Inputs, menus, the composer |
| `--border-strong` | white 18% | ink 20% | Divider grip, slider track, focused fields |
| `--fg` | #ededee | #18181b | Primary text, 15.6:1 on `--surface-1` (dark) |
| `--fg-2` | #a5a5ab | #4f4f57 | Secondary text, 7.4:1 (dark) |
| `--fg-3` | #8a8a91 | #6b6b73 | Meta, timecodes, placeholders; at least 4.9:1 on `--surface-2` |
| `--fg-disabled` | #55555b | #a9a9b0 | Disabled controls only |

### Semantic colors

| Token | Dark | Light | Meaning |
|---|---|---|---|
| `--accent`, `--playhead` | #ff7a4d | #c94416 | You, now: the playhead and the primary button |
| `--focus` | #ff9a73 | #c94416 | The focus ring |
| `--accent-fg` | #1b0e08 | #ffffff | Text on accent, 8.4:1 dark and 4.9:1 light |
| `--video`, `--video-fill` | #6e9bff, #1d2840 | #2f6fe0, #dbe6fb | Video track icon, clip edge and fill |
| `--audio`, `--audio-fill`, `--audio-wave` | #3ccf9a, #12302a, #49d9a5 | #0d936a, #d3efe4, #0e8a63 | Audio track and waveform |
| `--captions`, `--captions-fill` | #f07ab8, #3a1d30 | #c93f86, #f7dbe9 | Captions track |
| `--comment`, `--comment-ink`, `--comment-soft` | #ffd34d, #ffd34d, yellow 14% | #f2b705, #7a5800, yellow 18% | Notes from people. Text uses `--comment-ink`, never `--comment` |
| `--agent`, `--agent-soft`, `--agent-hatch` | #a78bfa, iris 16%, iris 38% | #7352e8, iris 12%, iris 30% | Agent edits, the agent chip and avatar, an agent's task |
| `--selection`, `--selection-edge` | #f4f4f5, black 70% | #ffffff, #18181b | Selected clip ring and trim handles. The ring is light because it sits on footage; the keyline separates it from the lane |
| `--range-fill`, `--range-line` | white 6%, #f4f4f5 | ink 6%, #18181b | The marked range and the In and Out marks |
| `--part-strip`, `--part-strip-fg` | #e9e9ec, #18181b | #2a2a2e, #f4f4f5 | An adjustment's strip on a clip |
| `--danger` | #ff5c5c | #c42b2b | Destructive actions and errors, always with an icon and words |
| `--warning` | #ffb547 | #8a5a00 | Recoverable problems, and drop markers on music |
| `--success` | #7bd88f | #1f8f4e | Completed tool calls and tasks |

The accent and danger are close in hue, so danger never appears without its icon and label, and the accent is never used for a destructive button. A range, an adjustment and a keyframe are neutral: they are a selection of time or a pinned value, not an action by someone.

Marker flags have six fixed colors, the same in both themes: yellow #ffd34d, red #ff6b6b, orange
#ffa94d, green #69db7c, blue #74c0fc and purple #b197fc.

## Typography

- **Interface face:** Inter (variable), with the fallback `system-ui, -apple-system, "Segoe UI Variable", "Segoe UI", Roboto, sans-serif`. Letter-spacing is -0.006em at interface sizes. Settings > General can switch the interface font, and can load a font file.
- **Mono face:** Geist Mono, with the fallback `ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace`. It is used only for timecode, frame counts, durations, resolutions and key caps, always with tabular figures. It is never used as decoration.
- Both faces ship inside the app (`@fontsource-variable/inter` and `@fontsource/geist-mono`), so the editor works offline.

| Step | Size / line height | Use |
|---|---|---|
| `--text-2xs` | 10 / 12 | Ruler labels, track codes, badges, key caps |
| `--text-xs` | 11 / 14 | Meta lines, timecodes in rows, hints under controls |
| `--text-sm` | 12 / 16 | Default chrome: track names, list rows, pane titles (semibold) |
| `--text-md` | 13 / 19 | Chat messages, comment text, the project name |
| `--text-lg` | 15 / 20 | Transport timecode, dialog and Settings titles, the chat's name |
| `--text-xl` | 20 / 26 | Empty-state titles only |

Pane titles are sentence case at 12px semibold. Uppercase tracked labels are not used.

## Spacing, radii, elevation, borders

- **Spacing (px):** 2, 4, 6, 8, 12, 16, 20, 24, 32, 48 (`--space-0` to `--space-9`). Inside a control use 4 to 8; between controls in a toolbar use 2, with a 1px by 16px separator between groups; between groups of content use 12 to 16; a pane's side padding is 12.
- **Radii:** 3px for chips inside clips, 5px for clips and badges, 7px for buttons, inputs and rows, 10px for panes, cards, menus and popovers, 14px for dialogs and the chat composer, full for status chips and round transport buttons.
- **Elevation:** a pane has no shadow (its edge is the gap). `--shadow-1` is a lifted handle or knob. `--shadow-2` (6px offset, 16px blur and a 1px ring) is a floating bar or a pill. `--shadow-3` (16px offset, 40px blur and a ring) is a menu, popover, toast or dialog. In the dark theme the ring carries the edge and the shadow only adds depth.
- **Borders:** panes have no border. Raised items use an inset 1px `--hairline` or `--border` box-shadow, so a border never changes layout size.

## Focus and keyboard

- The focus ring is `0 0 0 2px var(--surface-1), 0 0 0 4px var(--focus)`: a 2px gap in the pane color, then a 2px ring. It shows on `:focus-visible` only, never on a mouse click.
- Every icon-only button has a tooltip with its name and shortcut. Shortcuts in menus are key caps (10px mono, inset 1px border, 3px radius).
- `F6` cycles the panes. The timeline is one tab stop: arrows move between clips, Enter moves into the clip bar, Escape returns. Escape steps back one level at a time: it closes a tool sheet, then clears the marked range, then deselects.
- All shortcuts come from one table, `src/renderer/src/shortcuts.ts`. The editor's key handler reads it, and the Keyboard shortcuts dialog (`?`, or Settings > General) draws it as a read-only list in six areas: Playback, Timeline, Editing, Range, Comments and View. Keys are shown per system ("⇧⌘F" on a Mac, "Ctrl+Shift+F" elsewhere).
- While a menu, a list or a popover is open, every key stays in it. Escape closes only the topmost layer, never the dialog under it.

### Keyboard

One scheme everywhere, also listed in the Keyboard shortcuts dialog:

- **Anywhere** (nothing being typed in): Left and Right step the playhead one frame (Shift: one second); J, K and L shuttle; I and O mark the range; Space plays.
- **On a focused clip:** arrows move between clips (Up and Down to the nearest clip on the next track); Option+Left and Option+Right shift the footage inside the clip one frame (Shift: one second); Enter goes to the clip's tools; S splits; Delete removes.
- **In the preview:** arrows nudge the selected picture or text 1px (Shift: 10px).
- **After undo or redo,** focus returns to the selected clip, so the next key acts on something you can see.

## Motion

- Durations: 80ms (press), 140ms (hover, toggles), 200ms (panels, popovers, menus, sheet pages), 280ms (toasts, a clip flying back).
- Easing: `--ease-out` for anything appearing or settling, `--ease-in-out` for moves between two resting states, `--ease-in` only for short exits, and `--ease-spring` (a small overshoot) for something settling back into place, such as a clip returning to where its drag started.
- The playhead, scrubbing, drags, trims and keyframe diamonds are frame-locked with no easing. While playing, the playhead moves by a transform and the timeline is not re-rendered per frame. When the view follows the playhead it pages in one jump, never with an animation.
- The Chat icon on the rail twinkles once when the window first shows, and once more when Claude finishes a reply while the chat is closed.
- `prefers-reduced-motion: reduce` sets every duration token to 0ms and stops the twinkle, pulses and moving progress segments.

## Icons and the logo

Icons are Lucide (`lucide-react`): 16px with a 1.75 stroke in toolbars and rows, 14px in dense rows and track headers, 12px inside chips. Text arrows, Unicode symbols and emoji are not used as icons.

The Cutroom mark is a rounded square plate with one diagonal cut. Its master file is `resources/brand/cutroom-mark.svg` (a 20 by 20 view box: an 18px plate with a 5px corner radius in the accent, and a 2.2px round-capped stroke from lower left to upper right). The titlebar and Home draw that file as React elements through `src/renderer/src/brandMark.ts`, and the CSS gives the plate and the cut the current theme's colors. `scripts/make-icons.mjs` makes the app icons from the same file, so the mark never drifts between places. A one-color version is `resources/brand/cutroom-mark-mono.svg`.

## Window layout

From left to right the editor has Media, the Preview, an optional side panel (Comments, History or Tasks), the Chat and the rail. Under Media, the Preview and the panel sit the clip bar and then the timeline; the chat column and the rail run the full height. The titlebar is 40px on `--desk`. Panes have a 4px gap between them and a 4px outer margin.

| Part | Default | Smallest | Largest |
|---|---|---|---|
| Media | 248px | 200px | 480px |
| Preview | what is left | 400px | |
| Side panel | 284px | 240px | 520px |
| Chat | 360px | 300px | 720px |
| Rail | 36px | | |
| Clip bar | 60px tall | | |
| Timeline | 286px tall | 140px | the preview row keeps 200px |
| Tool sheet | 360px tall | 140px | Media keeps 96px above it |

- **Giving up width.** When the window narrows, the preview shrinks first, down to 400px. Then the panel, the chat and Media shrink in that order, each down to its smallest width. The timeline spans Media, the Preview and the panel, so it is the last thing to lose width.
- **Overlays.** Below about 1190px a side panel no longer docks: it opens over the preview with `--shadow-3`. Below about 950px the chat opens over the editor too.
- **Dividers.** Every gap between two resizable parts is a divider (`PaneDivider.tsx`, and `SheetSplit.tsx` between Media and a tool sheet). The hit area is 8px centered on the 4px gap. On hover, while dragged and when focused, a 2px by 28px grip shows in the middle of the gap; it turns `--fg-2` while dragged and `--focus` when focused from the keyboard. A focused divider takes the arrow keys (16px a press, four times that with Shift; Home and End go to the smallest and largest size). A double-click restores the default. Sizes are saved in the app's settings, so every project opens with them.
- **Showing and hiding.** The chat is open when Cutroom starts. `Cmd+J` shows or hides it, `Cmd+Shift+C` and `Cmd+Y` open Comments and History next to it, and `Cmd+\` hides everything on the right except the rail. The choices are remembered.

## Components

### Titlebar
On macOS the content starts after the window buttons; in full screen and on other systems it lines up with the panes' content. From the left: the app menu with the Cutroom mark, the Home button, the project name, a chevron that opens the project menu, and the format chip. Undo and Redo are icon buttons whose tooltips name the step ("Undo: Split talk.mp4"). On the right: the save status (only when it matters), Settings and the primary Export button.

- **Project name.** A ghost button at 13px medium. A click turns it into a field as wide as the name with all of it selected; Enter or a click elsewhere renames, Escape leaves it.
- **Project menu.** New, Open, Rename, Save a copy, Export video, then Make template, Templates and Notes for Claude.
- **Format chip.** Reads shape, size and rate in mono ("9:16 · 1080×1920 · 30 fps"). It opens the project settings popover: Size (shape buttons, width and height fields, and Match a clip when a clip has another size), Frame rate (one segmented row) and, on 9:16 projects, Made for. Each choice is one undo step.
- **Save status.** There is no Save and no unsaved dot: the project saves itself. "Saving…" shows in `--fg-3` only while a write is slow. A failed write shows the problem in `--danger` with an alert icon and its fix as a small button ("Can't save: the disk is full." with Try again). When the message does not fit between Redo and Export it becomes a "Not saved" button that opens a popover with the message and the fix.
- **Export while running.** The Export button becomes a quiet button with "Exporting 42%" in tabular figures and a 2px accent bar along its foot. A click opens the dialog with the progress.

### Home
Home is what Cutroom shows every time it starts, and where the titlebar's Home button returns. It covers the window on `--desk` with its own 40px bar (the mark, "Cutroom", Settings). Its content is at most 1160px wide.

- **Start row:** three cards of equal width, at least 72px tall. New project is the one accent card and opens the size picker; Open is `--surface-1` with a hairline; the third is the drop hint, which lights up while files are dragged over the window. At 900px and below the row has two columns.
- **Size picker:** a 560px dialog with five radio cards in a row: Match the first video, 9:16, 16:9, 1:1 and 4:5, each a frame of its shape over its pixels in mono. The last choice is remembered.
- **Templates:** a row of 160px cards above the recent projects, only when there are templates.
- **Recent projects:** a heading with a search field at the right (280px at most), then a grid of cards at least 200px wide. A card is its thumbnail on `--stage`, the name at 12px medium and a meta line in `--fg-3`. A More button shows on hover and focus, and right-click opens the same menu: Rename, Duplicate, Show in Finder (Show in folder on other systems), Make template and Move to Trash. Move to Trash takes the card away at once and offers Undo in a toast.
- **Folders are series:** a folder in the projects folder is one card with a count. A click shows its projects with a back button in the heading. Search looks through every folder.
- **Empty:** a film icon, "No projects yet" at 20px, and one line on how to start.

### Buttons, segmented controls and inputs
- **Buttons** are 28px tall (24px small) with a 7px radius, 12px medium text and a 6px icon gap. Variants: ghost (the default: transparent, `--fg-2`, hover fills `--row-hover`), secondary (`--surface-3` with an inset border), primary (`--accent` with `--accent-fg`, at most one per region), toggle on (`--surface-4`) and danger (ghost with `--danger` text; filled only inside a confirm step). A disabled button that is on keeps `--surface-4`, so a locked choice stays readable.
- **Segmented control:** a 2px-padded `--surface-2` track with a 5px radius; the active segment is `--surface-4`. Used for a single choice of at most six options.
- **Inputs** are 28px tall on `--surface-2` with an inset 1px `--hairline` and a 7px radius. On focus the inset becomes `--border-strong` and the focus ring appears. An error swaps the inset to `--danger` and shows an 11px message beneath that names the problem and the fix.

### Menus and Select
A menu is `--surface-3` with a 10px radius, `--shadow-3` and 4px padding, at least 200px wide. Rows have a 16px leading icon and right-aligned key caps or a quiet mono detail. Every row is one line: a long label ends in an ellipsis. A group starts with a hairline and an optional small heading. The checked item shows a check icon. Menus render in a portal, so a scroll container never clips them. Up, Down, Home and End move, Enter picks and Escape closes.

Select is never the native control. A field-like button with a chevron opens a list styled as a menu, with a check on the current choice and an optional line of hint under each option. A letter jumps to the next option that starts with it. The list follows its button when the page scrolls and closes once the button is out of view.

### Dialogs
A dialog sits on a dimmed backdrop, on `--surface-2` with a 14px radius and `--shadow-3`. Its head (icon, title, close) and its footer of actions are pinned, and only the body scrolls, so a dialog never grows past the window. Focus starts inside and Tab stays inside. Escape closes it. A dangerous choice is asked in place with Cancel focused and a filled danger button. Widths in use: 360px (confirm a sharper export), 380px (update notice), 460px (Notes for Claude), 520px (Export, Templates), 560px (new project size), 620px (Keyboard shortcuts), 820px (Export with several timelines) and 860px (Settings).

### Panes and Media
A pane is `--surface-1` with a 10px radius. Its header is 34px with a 12px semibold title, an optional mono count in `--fg-3` and ghost icon buttons at the right. Headers have no bottom border.

The left column has two tabs, Media and the bundled sound effects. Media rows show a thumbnail (an audio file shows a waveform glyph on `--audio-fill`), the file name at 12px and a mono meta line at 11px. A file an agent downloaded shows its credit in 10px `--fg-3` under the meta line. While preview copies of HDR clips are being made, a row carries a 16px progress ring and one line under the list says how many clips are left. Dragging a file to the timeline lights up only the tracks that can take it.

Media is a list that takes several selected rows. A click selects a file, Cmd or Ctrl+click adds or removes one, Shift+click selects a run, Cmd or Ctrl+A selects all and Escape selects none; the arrow keys move between rows. A selected row is `--row-active`; the header says how many are selected when there are several. A double-click, Enter and the row's "+" add to the timeline; several selected files go in the list's order, one after the other, and dragging a selected row drags them all. Right-click opens Add to timeline, Select all, Select unused media and Remove from project. Remove from project (also Delete or Backspace while Media has the focus) never deletes a file from the computer, and its wording says so; a file that a clip on any timeline still uses stays, and a message names those timelines with their clip counts. The removal is one undo step, and its toast offers Undo.

### Preview
- **The frame and the pasteboard.** The project's frame is drawn square with a 1px edge (`--frame-edge`) on the pasteboard gray, which is lighter than the frame's black, so black bars read as part of the video. At rest the frame cuts the picture off. While a picture is dragged or scaled, or the Crop tool is open, the parts past the frame show through a 70% veil.
- **Transport:** a 44px row on `--stage` with the timecode at the left (mono, 15px), frame step, go to start and end around a 34px round Play button, and the duration and Full screen at the right.
- **Editing on screen.** Click an item to select it (its clip is selected too). Drag to move, drag a corner handle to scale. The selection is a 1.5px `--selection` box with square handles. Edges and centers snap to the frame's center lines, its edges and other items, with a 1px accent guide. Arrows nudge 1px and Shift+arrows 10px. A press focuses the preview without showing the focus ring; Tab shows it. A click on the gray around the frame selects nothing.
- **Crop.** The Crop tool shows the whole picture with a crop box: a `--selection` box, rule-of-thirds lines, the outside dimmed, corner and edge handles. Drag a handle to resize, inside to move, elsewhere to draw a new box. Enter applies, Escape leaves the clip as it was.
- **Loading states.** A clip whose preview copy is not ready shows its filmstrip frame dimmed and blurred with a pill ("Preparing preview 40%"). A stage note in one fixed place says what a clip is waiting for ("Removing the background (42%). The clip shows its whole picture until then.").
- **Safe zones.** On a 9:16 project the areas a platform's interface covers are drawn over the frame, each labelled.
- **Proposal bar.** While a version from Claude waits, a floating `--surface-3` group sits over the top center of the preview: a segmented control (Yours, Claude's), "N changes" (with the count that can't apply in `--warning`), Accept (primary) and Reject. "N changes" opens the list.
- **Full-screen video** (`Cmd+Shift+F`): the preview covers the window on black with a scrub bar above the transport row. Only playback keys work there, a click plays or pauses, Escape leaves.

### Clip bar
A 60px pane between the upper row and the timeline, always there. At the left is the identity block: a poster, the name and a mono meta line (a click opens Clip info). At the right is Delete. Between them are the tool groups, each with a 10px name: Edit, Layout, Color, Transitions, Audio and Text, with an Animation group first on an animation clip. With nothing selected the bar offers an Add group (media, a title, Auto captions, a shape, a counter, a comment) and an At the playhead group (Seamless loop, Split).

- **Tools** are 40px ghost buttons: a 16px icon over an 11px label. The open tool uses `--surface-4`. A tool with an edit on the clip has full-strength text and a 5px dot off the icon's top-right corner, in `--accent`, or `--agent` when an agent set it. A switch such as Reverse or Remove background is pressed while on. A tool that cannot be used is disabled with its reason as the tooltip.
- **The groups scroll, nothing folds.** Every group stays in one row, in order. When they do not fit, only the groups scroll sideways; the name and Delete stay put. The scrollbar is hidden. A side with more tools gets a 56px fade and a 24px by 40px arrow that scrolls about one group. A mouse wheel over the strip scrolls it sideways. A tool that gets keyboard focus scrolls fully into view. The strip keeps its place while the same clips stay selected.
- **With a range marked** the name line reads "Range 0:04–0:09 of talk.mp4" and the bar shows only the tools that work on a range (Split, Freeze frame, Filters, Adjust, Volume).

### Tool sheets
A tool's controls open in a sheet docked at the bottom of the left column, under Media, never over the preview. The divider above it resizes it.

- **Header (36px):** Reset, a keyframe diamond for the whole sheet where it applies, the tool's icon and name ("Edit / Speed"), and Close. Reset is a quiet outlined 24px button, enabled only while that edit is on a selected clip. Its tooltip says what it takes off and who set it.
- **Rows** have a 72px label column (`--sheet-label-w`), 12px side padding and a 16px gap between controls. A slider row ends with its value, which is a button: a click turns it into a field. In a sheet narrower than 300px the value sits beside the label and the slider takes the line under them. Sheets carry no explanation text; one line a person needs to act may stay, in `--fg-2`.
- **Pages, not dropdowns** (`SheetPages.tsx`). A sub-section is a 32px row with its name, its value in `--fg-3` and a chevron, and it opens a page in the same sheet with a back arrow and a title. Escape goes back one page. The page slides in 12px with a fade.
- **Keyframe controls.** A slider that can be animated ends with an arrow to the previous keyframe, a diamond and an arrow to the next. The diamond is filled in `--fg` when a keyframe is on the playhead, hollow when the value has keyframes elsewhere and faint when it has none. With the playhead on a keyframe, an Easing row (Linear, In, Out, In and out) shows under that slider.
- **Speed** has a Normal and Curve segmented control: Normal is a log-scale slider from 0.1× to 100× with presets; Curve is a grid of presets and a graph with points that can be added, moved and eased.
- **With a range marked**, a line under the header says "Applies to 0:04–0:09 of talk.mp4" and Reset removes only that adjustment.

### Timeline tabs and toolbar
- **Tabs.** A 30px row at the top of the timeline pane holds one tab per timeline: 26px tall, 12px text in `--fg-2`, at most 180px wide with an ellipsis. The shown tab is `--surface-3` and semibold. A 6px `--agent` dot means a version from Claude is waiting for that timeline. A "+" button adds one. Right-click opens Duplicate, Rename and Delete; a double-click or F2 renames in place. Cmd or Ctrl+click and Shift+click select several tabs without switching (`--row-active` with a 1px `--border-strong` ring); Duplicate and Delete then act on all of them as one undo step, Rename is off, and Delete is off when no timeline would be left.
- **Toolbar (36px).** Select and Split tool (V, B), Comment (C), then at the right Follow playhead (only while following is off), the snapping toggle (N), zoom out, the zoom slider, zoom in and Fit. Shift+scroll, Cmd or Ctrl+scroll and a pinch zoom around the pointer. Plain scroll moves through the tracks. A sideways swipe or Option+scroll moves along the timeline.

### Ruler, range and markers
The ruler is 24px tall with mono 10px labels. A click moves the playhead. A drag marks a range: a band on the ruler with a bracket at each end, and a faint column down every track. A click outside the range clears it. Shift+drag starts a comment on a range. Edges snap to clip edges when snapping is on.

A marker is a flag on the ruler at its frame: 14px tall, the name in 10px semibold dark text on the marker's color, at most 120px wide, with a thin stem. `M` adds one at the playhead.

### Track header
156px wide: a 14px kind icon in the kind's color, the track name at 12px medium with its code under it in mono 10px (V1, A1, C1, T1), then small ghost buttons such as Mute and Solo. More actions are in its menu. Default heights are 56px for video, 44px for audio and 32px for captions. Track order is stacking order: a higher track draws in front, in the preview and in the export.

### Clip
Clips sit inside their lane with a 5px radius.

- **Video:** a filmstrip of frames at the picture band's height, with the name on a dark chip at the top left. A clip with its own sound draws that sound in a band along its bottom.
- **Audio:** `--audio-fill` with the waveform in `--audio-wave`, standing on the clip's bottom edge and scaled by the clip's volume.
- **Captions:** `--captions-fill` with the text on one line and an ellipsis.
- **Selected:** a 1.5px `--selection` ring with a 1px `--selection-edge` keyline, and trim handles on both ends.
- **Edit badges.** Each edit on a clip is a 14px badge after its name (color, transform, canvas, volume, fades, text style, mask and so on). An agent's edit is tinted `--agent` on `--agent-soft` and says who. Speed and reverse show in a speed tag; a speed curve shows its name. A clip kept in a template shows a pin badge. An agent-edited clip carries an agent chip.
- **Adjustment strips.** An adjustment on a range is a 12px strip at the top of the clip (`--part-strip`, or `--agent` when an agent set it) with its icon and a word ("Vivid", "50%"). Strips that overlap take a row each. Pieces on touching clips join into one band. A selected strip takes the selection ring and handles at its ends. Strips take keyboard focus.
- **Keyframe rows.** A clip with keyframes has up to two 12px rows along its bottom, one for the picture and one for the volume. Each moment is a 9px diamond. Click goes there, drag moves it with snapping, Shift+click or a drag along the row picks several, Delete removes the picked ones. Right-click opens the easings and Remove.
- **Beats and drops** on a music clip are ticks across it: a thin tick for a beat, a 3px `--warning` tick for a drop. They are only drawn, so clicks still act on the clip. A strip to edit them shows only while the clip's Beats tool is open.
- **Animation placeholder.** An animation still rendering has the iris hatch and edge, a 3px progress bar along its foot and a chip ("Rendering 42%"). A failed one has a `--danger` tint, "Render failed" and a Retry button.
- **Preview copy progress.** A clip whose preview copy is being made has a 3px accent bar along its foot.
- **Dragging.** Only the tracks that can take the clip light up. A translucent ghost stays at the clip's original spot. A refused or cancelled drag flies back with `--ease-spring`. A drop on another clip reorders: a 3px accent line stands on the edge where the clip will go.
- **Cuts.** While a lane is hovered, each cut between touching picture clips shows an 18px round button on the lane's top edge: "Add a transition here".
- **Right-click** opens the clip's menu; Shift+F10 opens it from the keyboard.

### Playhead
A 1px `--playhead` line through the ruler and the tracks with a head on the ruler. It is a handle: its head, and its line over a track or a clip's body, can be dragged to scrub (the cursor turns to `ew-resize`). Handles, strips, diamonds and pins under the line keep their own presses.

### Comments
- **Pin:** a yellow speech-bubble pin on the top edge of the clip it belongs to, ringed in `--surface-1` so it reads on any clip. A range comment adds a yellow bar for its length. Pins move with their clip.
- **Composer:** a 340px popover at the playhead with one header line (icon, target, timecode), a field that grows and the Comment button beside it.
- **Card:** a 272px popover on `--surface-3` with the author, the time or range, Resolve and More, the text at 13px and a reply field.
- When a comment's clip is cut away, deleted or replaced, the comment leaves the timeline and appears in History with the reason.

### Rail and side panels
The rail is 36px on `--desk` at the far right and always visible: Chat, Comments, History and Tasks as icon-only tabs (36px by 40px targets, the name and shortcut in the tooltip), and the Agents button at its foot. A count is a small badge on the icon's corner: comment ink for Comments, iris for History, neutral for Tasks. An open tab takes `--surface-1`, full-strength ink and a 2px bar on its outer edge. The Chat icon is always `--agent`.

Comments, History and Tasks share one slot between the Preview and the Chat.

- **Filter.** Each panel starts with one icon-only Filter button. Its tooltip says what is on ("Filter: Open · This timeline"), and a 5px accent dot marks any choice that is not the default. Its menu groups radio rows under small headings: Comments has Show (Open, Markers, Resolved), From (Everyone, You, Claude and other agents) and Timeline (This timeline, All timelines); History has From and Timeline; Tasks has Show (All tasks, Running, Finished) and Timeline. Reset filters is last. Timeline shows only with several timelines. The defaults are Open, Everyone and This timeline.
- **All timelines.** Each row carries its timeline's name as a quiet tag. A row from another timeline has no actions: a click shows that timeline and goes to the comment or the change.
- **History rows** have an avatar, the summary at 12px, a mono meta line and a relative time. An agent's script is one row under the agent's name with its changes listed under it. Undo stays per timeline.
- **Tasks rows** have a 20px kind icon (iris with the sparkle when an agent started the task, a check in `--success` when done, an alert in `--danger` when failed), the title, a meta line (who started it, percent and time left in mono), a 4px progress bar (`--accent`, or iris for an agent's task) and Cancel, Retry or Dismiss as small ghost buttons. Running tasks come first, then waiting, failed and done. A task waiting for a render machine links to that Settings section.

### Chat
- **Header (44px):** a 24px agent avatar, the chat's name as the title (15px semibold, "New chat" until the first message names it; a click renames it in place), a status chip, the Chats menu (clock icon) and Close.
- **Messages** are 13px on a 19px line, rendered from Markdown; raw HTML is shown as text. Links open in the system browser only after a click, and only http and https. Your messages are right-aligned `--surface-3` bubbles with context chips (the range, a comment in yellow, the permission mode). Claude's prose has no bubble.
- **Tool cards** are `--surface-2` with a 10px radius and an inset hairline: a status icon, the action in plain words ("Read the project", "Edited the timeline") and its changes, ending with "Show on timeline" and "Undo all". Two or more cards of the same tool in a row fold into one card ("Previewed its work ×4"), closed by default, with a strip of thumbnails. Preview frames sit in boxes of the project's shape, so a picture that loads never moves the view.
- **Approval card:** an inset 1px `--agent` ring while it waits. It shows the title, the reason in `--warning`, the path in mono and the whole input in a mono block that wraps and scrolls inside the card, never cut. Buttons: Allow once (primary), Always allow (only when a rule is suggested) and Deny. After an answer one quiet line says how it ended.
- **Scrolling.** The view sticks to the bottom only while you are at the bottom. Scrolled up, nothing moves it, and a "New messages" pill floats over the foot of the conversation.
- **Composer:** `--surface-2` with a 14px radius and an inset border. Its bottom bar has the paperclip, the agent and model picker and the permission mode picker (compact ghost buttons with a chevron), and a round send button that becomes Stop while Claude works. Shift+Tab cycles the modes.
- **Do open comments** is a button in the comment family: `--comment-soft` fill and `--comment-ink` text.

### Export dialog
520px wide, or 820px with several timelines. The settings are an aligned grid: a 104px label column, the control at the right and a one-line hint under it in 11px `--fg-3`. The rows are Preset, Aspect ratio, Resolution, Frame rate, Quality, Dynamic range (SDR or HDR), Encoder (Automatic or Best quality (slower); shown for SDR only), Captions (In the video, As a subtitle file, Both, Off) and Loudness.

- **Timelines panel.** With several timelines a 296px panel sits at the right, exactly as tall as the settings: a 36px header with the count selected and small All and None buttons, then its own scrolling list of checkbox rows. Below 900px the dialog stacks, with Timelines first.
- **Footer.** Cancel and the primary button, which says what it makes ("Export video…", "Export 6 videos…"). While it exports, the settings lock, the footer shows a 4px accent bar under one line of progress, and each timeline row shows its file's state. The dialog can be closed while the export runs; only "Cancel export" stops it.
- **Sharper than the footage.** Choosing a resolution above the sharpest footage asks first, in a small dialog, and offers the size that fits.
- **Done.** "Exported <file>" with a check, Open video and Show in folder. A toast says the same when the dialog is closed.

### Settings window
An 860px by 620px window (at most the app window less 48px each way) on `--surface-2` with a 14px radius. A 212px left column on `--surface-1` holds "Settings", a search box and the section list; the page at the right has the section's title at 15px semibold, one line under it in `--fg-3`, and Close.

- **Sections, in order:** General, Projects, Captions, Render machines, Agents, Saved presets, Privacy and files, Licenses. List rows are 30px with a 16px icon; the open one is `--surface-3`.
- **Rows.** Groups have a 12px semibold heading and are divided by a hairline. A row is a 160px label column in `--fg-2` and the control column. Help sits under the control in 11px `--fg-3`, never beside it.
- **Danger.** A dangerous action is the last group of its section, under a `--danger` heading, as a ghost danger button. Pressing it shows a question in a `--danger-soft` box with Cancel focused.
- **Keys.** The section list is one tab stop: Up and Down move and open, Home and End jump. The search box filters every setting; Enter opens the first match, and the picked row scrolls into view and flashes `--accent-soft` once. Escape clears a search before it closes Settings.
- **Links in.** Other places open Settings at a spot: the chat's permission mode menu ends with "Change access…", and a task waiting for a machine links to Render machines.

### Toasts
Toasts sit in a tray over the bottom right of the timeline pane (of the window on Home). Each is at most 520px wide on `--surface-3` with a 10px radius and `--shadow-3`. A long message wraps; text is never cut. At most three show, and the rest fold into a "+N more" pill that opens the list. A toast on screen keeps its place. Free places go to errors and warnings first, then agents' toasts, then info (`toastQueue.ts`). The same message again replaces the old one. A toast carries at most one action (usually Undo) and a close button. Info toasts stay 6 seconds, counted only while they show and the pointer is not on the tray. Errors stay until dismissed.

### Empty states
An empty pane teaches its next action in one short title (13px medium) and one line (12px `--fg-3`), with the action as a secondary button and its shortcut.

## Density rules

- Chrome rows are 28px; list rows with thumbnails are 40px.
- No text below 10px. 10px is only for ruler labels, codes, badges and key caps.
- Hover may reveal secondary actions, but anything that changes the project is also reachable from a menu and the keyboard.
- Numbers that change while playing (timecode, percent, time left) use tabular figures, so nothing shifts.
- Prefer one line with an ellipsis and a tooltip in clips, tabs and media rows. Wrap freely in History, comments, chat and toasts.

## Accessibility and contrast

- Body and meta text meet 4.5:1 on every surface they sit on in both themes (`--fg-3` is the floor at about 4.9:1). Primary button text is 8.4:1 in dark and 4.9:1 in light. `--warning` and `--danger` text meet 4.5:1 on panes in both themes.
- Non-text indicators meet 3:1 against their neighbors: the playhead against lanes, the selection ring (with its keyline) against footage and lanes, comment pins (with their ring) against any clip.
- Color is never the only signal: an agent's edit also carries a name; a comment has a bubble shape; danger always has an icon and a verb; track kinds have distinct icons; a filter that is on has a dot and says so in its tooltip.
- Hit targets are at least 24px. Handles that draw smaller have a larger hit area.
- All icon-only buttons have accessible names. Dividers are separators with a value, a range and keys. Menus, lists and the Settings section list are operable from the keyboard alone.
- Reduced motion turns off every animation described above.
