# Agents in Cutroom

Cutroom is a video editor you share with AI agents. Any agent that speaks
MCP (the Model Context Protocol) can read your project and edit it; you see
its edits land live on the timeline, under its own name, and you can undo
each one like your own. The built-in chat panel is one such agent (Claude,
through the Claude Agent SDK); Claude Code, Cursor, Codex or your own
scripts can connect from outside.

## Contents

- [How agents edit: code mode](#how-agents-edit-code-mode)
  - [Edits go on the clip; new tracks are for new things](#edits-go-on-the-clip-new-tracks-are-for-new-things)
  - [Adjustments: change a range of a clip, or across clips](#adjustments-change-a-range-of-a-clip-or-across-clips)
  - [Keyframes: values that change over time](#keyframes-values-that-change-over-time)
  - [Speed and speed ramps](#speed-and-speed-ramps)
  - [Masks, clip frames and chroma key](#masks-clip-frames-and-chroma-key)
  - [Remove background](#remove-background)
  - [Auto captions](#auto-captions)
  - [Audio kit: sound effects, ducking, bleeps, Enhance voice, beats](#audio-kit-sound-effects-ducking-bleeps-enhance-voice-beats)
  - [Animation clips](#animation-clips)
  - [Text animations, counters, shapes, transition effects and the seamless loop](#text-animations-counters-shapes-transition-effects-and-the-seamless-loop)
  - [Timelines and proposals](#timelines-and-proposals)
  - [Deleting closes empty time; size and frame rate](#deleting-closes-empty-time-size-and-frame-rate)
  - [The project's name and file](#the-projects-name-and-file)
  - [Projects: list, open, make](#projects-list-open-make)
  - [Templates, slots, notes for Claude and presets](#templates-slots-notes-for-claude-and-presets)
  - [Reorder clips](#reorder-clips)
  - [Markers](#markers)
  - [Safe zones](#safe-zones)
  - [Replace a clip's media](#replace-a-clips-media)
  - [Media operations are background jobs](#media-operations-are-background-jobs)
  - [Example scripts](#example-scripts)
- [Skills: know-how agents open](#skills-know-how-agents-open)
- [Connect an agent while Cutroom is open (HTTP)](#connect-an-agent-while-cutroom-is-open-http)
- [Connect an agent with Cutroom closed (stdio)](#connect-an-agent-with-cutroom-closed-stdio)
- [Who did what](#who-did-what)
- [The chat panel](#the-chat-panel)
  - [Continue a chat in Claude Code](#continue-a-chat-in-claude-code)
  - [Shell and file tools](#shell-and-file-tools)
  - [Attachments in the chat](#attachments-in-the-chat)
- [Render machines](#render-machines)
- [Privacy](#privacy)
- [Security notes](#security-notes)

## How agents edit: code mode

Agents get six tools for editing, not dozens of fixed edit buttons (and `make_animation` for animations, below).
The whole list of tools is short: `read_project`, `run_script`, `render_preview`, `look_at_footage`, `api_docs`, `make_animation`,
`wait_for_animation`, `open_skill`, `write_feedback`, `list_projects`, `open_project` and `create_project`. The built-in chat also has
`download_to_media` and three render machine tools, and does not get the three project tools.

| Tool | What it does |
|---|---|
| `read_project` | The project as compact JSON: settings, tracks (codes `V1`, `A1`, `C1`, `T1`), clips in timeline frames, media, open comments, the playhead, selection and the range (In and Out marks), recent history, your background media jobs, and the **version token** (`"<project id>:<version>"`). A very long project is shortened to fit an agent's limit; `shortened` says what is left out. |
| `run_script` | Runs JavaScript the agent writes against the Cutroom API, in a sandbox. All its changes land as **one undo step** tagged with the agent's name. If it throws, nothing changes. Send the `version` token from `read_project`: if the timeline it edits (or the project's size, frame rate or brand kit) changed since, or a different project is open now, the script is refused and the agent should read again. `description` becomes the History line. |
| `render_preview` | Renders a short range (up to 20 s) of a timeline (`timeline`: an id or a name; default: the one the person sees) through the export path to an MP4 and returns a few frames as pictures, so the agent can check its own work. `dynamicRange` picks what the Export dialog's Dynamic range picks: `"sdr"` (the default: H.264, HDR clips converted to SDR as an SDR export converts them: by Apple's engine on macOS in the app, the engine of the editor's own preview copies, and by libplacebo's tone map elsewhere and in the headless server) or `"hdr"` (HEVC Main 10, HLG with BT.2020; SDR clips, images, captions and text at HDR reference white, 75% HLG). The pictures returned are always SDR stills (an HDR render's are converted by the same tone map, like filmstrips). The answer also lists what the checks found in the range: `safeZones` (text under a platform's interface), `subjects` (captions, titles, stickers and pictures-in-picture that cover a face) and `pacing` (flash frames, black flashes, text too short to read and other cut problems, each with a fix). One render at a time (at most two wait; more are refused), with a timeout. |
| `look_at_footage` | The agent's eyes, read-only: the pictures of any file in Media (by id or exact name, also one on no timeline) or of a timeline. The agent picks how close to look. **Wide**: `{ media: "IMG_1.MOV" }` alone gives contact sheets of the whole file: 30 small frames evenly spread (`frames`, at most 60), each with its time printed under it. **Closer**: `from` and `to` give a short range; a range of no more frames than `frames` shows every single frame. **One frame**: `at` gives that frame alone, full size, to judge sharpness and focus. **A part of the picture**: `area` (`{ x, y, width, height }`, fractions from 0 to 1) shows only that part in more detail, with `at` or a range: the faces in a wide shot, before the agent says anything about eyes. Without `media` it shows a timeline (`timeline`, default the one you see) as the viewer sees it, through the export path (crop, text, overlays, color): 12 frames (at most 24), each a small render; transitions and text animations are left out and the answer says so (`render_preview` shows them). **Every cut**: `{ cuts: true }` (with `timeline`, `from` and `to` only) shows the cuts of a timeline in place of evenly spread frames, so an agent sees each cut it made without asking for frames around every one. A cut is where the picture on the main picture track (the lowest video track with a clip) changes; a clip split in two that plays on is no cut, and an empty stretch has a cut on each side. Cuts of clips on tracks above are not listed, also when such a clip covers the whole picture (nothing in the app says yet whether a clip does). The pictures are sheets with one row for each cut: about 1 s and 0.3 s before it and its last frame, a yellow line at the cut, its first frame and about 0.3 s and 1 s after (never past the cut's own two shots), the cut's number and time above the row and each frame's time under it; each cut is one short render through the export path, so transitions show as they play. A 16:9 timeline has four cuts on a sheet (tiles 254 x 142), a 9:16 one three; one call shows at most 12 cuts on at most four sheets, and when the range has more, the answer shows the first ones and says which `from` (a frame number) shows the next (none is left out without saying). The renders are no larger than 1080 px on the short side (the tiles are small), and when the three minutes of one look run low, no new cut is started: the finished ones come back with the same hint. The text lists for each cut its number, time and frame; the clip, file and the file's own times either side (a jump inside one file reads `same file, 0:10.00 to 0:15.00` after `"talk.mp4", 0:00.00 to 0:02.00`; file and track names are quoted) and each shot's length; the last words before and the first after (inside the cut's own two shots), from the transcripts the project already has (it never starts a transcription; captions typed by hand are not read); `sentence` when the speech of a clip that ends there has no sentence end ("may be unfinished", with the words and how the file goes on) or the clip that starts there begins inside one (in a transcript without sentence marks: when the speech goes on within 0.6 s); `sound`, the level of the last and first 0.05 s in dBFS (clip volume applied, not volume keyframes or ducking) and "loud sound is cut hard" when sound at -30 dB or louder ends or starts at the cut without a fade and nothing runs on (a split that plays on, or another clip heard across the cut such as music, counts as running on); and `checks`, what the pacing check says about that cut (mid-word, a pop, the same shot twice, nearly on the beat). The last line, `totals`, counts the cuts listed, how many may break a sentence, how many break the sound, and the median shot length. These are facts, not a verdict. A cut on many tracks at once spells out two sentence findings and three pacing findings and counts the rest, and an answer that would still pass the tool's text limit lists fewer cuts and says which `from` lists the others. The sound is asked for only at the cuts shown, and a cancel ends the wait for it. The levels come from the audioPop check's sound reader, in the app and from the headless server alike. The text of the answer says which time the times are (the **file's own time** for a file, ready for `addClip`'s `in` and `out`; **timeline time** for a timeline, with `frame` and the top picture `clip`), lists each frame's time and the words said from it to the next frame when the file has a transcript, names voice in the part looked at that the transcript has no words for ("Voice without words: 5.4–7.9 s; listen or look there"; for a timeline, in timeline time, where each clip plays it), and says how to look closer. Sizes: a sheet is at most 1568 px on its long side and about 1.15 megapixels, which is what a model sees without scaling it down (about 1,500 tokens a sheet; a 16:9 file is 15 frames a sheet, tiles 346 x 194); the default look at a file is two sheets, and 60 frames are three sheets of a 16:9 file (five of a square one); one frame alone is at most 1428 x 804 for 16:9. Color is the app's: HDR (HLG, PQ) goes through the same tone map as filmstrips; where the computer's ffmpeg has none, the frames are still shown and the answer says their colors are off. A turned phone clip is upright, a HEIC photo is read from its display copy, see-through parts are drawn as a gray checkerboard. A time shows the picture on screen then: the last one that starts at or before it, however long before (a screen recording holds one picture for a long time; the answer says where the picture does not change), and the first picture only when the file has none that early, which the answer says too. A sound-only file, a missing or untrusted file, an empty name, a name two files share, and a time past the end are each answered with what to do. A timeline is shown only when every file its frames use may be read now, also when the pictures are kept ones. A frame of a file is read with one seek (a few at a time, through the same queue as other ffmpeg jobs), so a long 4K clip gives its first sheets in seconds; pictures are kept by the file's real path and stamp in the previews folder (the newest 24 results, readable by this user only), so the same look again costs nothing. Looks at files run one at a time and at most six wait; a picture larger than 4096 x 4096 is read by one decoder at a time; one look is stopped after three minutes. The time labels come from a small built-in digit font, so they work with any ffmpeg (no text filter needed). It only reads media the project may read (the same trust rules as everything else) and writes nothing to the project. |
| `api_docs` | The Cutroom API reference, generated from `src/api/types.ts`. The main page has everyday editing; `page` gives the rest by topic (`motion`, `look`, `audio`, `media`, `project`). |
| `open_skill` | Know-how for one kind of job: the guide of a skill, or one of its files. Its description lists the skills. See [Skills](#skills-know-how-agents-open). |
| `write_feedback` | A report about Cutroom, from what the person said: `title`, `happened`, `wanted`. It sends nothing. See [Feedback](#feedback-reports-about-cutroom). |

The API covers everything you can do in the editor: tracks, clips, trim,
split, move, ripple delete, slip, replace, duplicate, speed (0.1x to 100x) and speed ramps, reverse, freeze
frames, audio (volume, fades, mute, solo, separate audio), transform, crop
and canvas, color (filters and adjust), transitions, captions and text with
styles, comments (including range comments, and resolving with a reply), and
the view (playhead, the range (In and Out marks), selection), and adjustments (color, volume
and opacity on a range of a clip or across clips, without splitting). Separated audio is linked
to its picture (`linkedTo` on the audio clip; the call is `detachAudio`) and keeps its place against the
frames the picture shows: when the picture moves, is trimmed, slipped, split,
frozen, sped up or ripple-deleted and the audio was not changed in the same
edit, the audio follows (a piece of it keeps its own frames; an edge that lined
up with the picture's follows a trim of that edge). Splitting the picture splits
its audio; splitting that audio again at the same frame just names the piece
after the cut. Moving or trimming the audio alone leaves the picture where it
is; a plain delete of the picture keeps the audio (unlinked); a ripple delete
or gap close on the audio track that would pull linked audio away from its
picture is refused; replacing the picture's media unlinks the old audio and the
clip plays the new file's audio. Media functions can probe a
file, import a file from the project folder (its `media/` folder, or anywhere
in it when Cutroom saved the project or you trusted the folder), and make a
**new** file with one of a fixed list of operations (`color`, `denoise`,
`stabilize`, `loudness`, `extractAudio`, `resize`). Agents never pass ffmpeg
arguments.

### Edits go on the clip; new tracks are for new things

Edits to a
clip stay ON the clip: its color (`setFilter`, `setColor`), speed, reverse, audio
(`setAudio`), transform, crop and canvas (`setFrame`) and transitions. The person
sees each edit as a small badge on the clip, tinted in the agent color with the
agent's name when an agent set it, and the clip bar highlights the tool that holds
it. Each edit can be taken off on its own, as one undo step, without undoing
anything else: the sheet's **Reset** in the editor, and for agents:

| Call | What it does |
|---|---|
| `cutroom.resetEdit(clip, edit)` | Takes one edit off a clip: `look` (the Color group: filter and adjust), `speed`, `reverse`, `position` (the Transform tool: size, place, fit), `crop`, `opacity`, `background` (the Canvas tool), `transitionIn`, `transitionOut`, `volume`, `fades` or `style`. `mask`, `border`, `chromaKey` and `removeBg` are described in their own sections below. The other edits stay. (Core command `resetClipEdit`.) |
| `clip.edits` in `read_project` | Who set each edit on the clip now, for example `{ "look": "Claude", "volume": "You" }`. |

Crossfades (`setTransition(clip, 'in', 'crossfade', length)`) just work, the same
for agents and people: a crossfade is never longer than half of either clip (a
longer length is shortened to the longest that fits), and when the later clip has
too little footage before its start the two clips overlap around the cut (spare
footage first; that clip and the ones after it on its track move back), in the
same undo step. The History line says when either happened ("… It's 0.13 s because
the clip is short. The clips overlap by 0.5 s"). It is refused only when not one
frame fits.

To change a range of a clip, use an adjustment (below). Never split a clip just to
apply an edit. New tracks are only for NEW on-screen
assets (titles and captions with `addText({ ..., track: "new" })`, logos,
overlays, extra footage), or when the person asks for a separate layer:
`cutroom.layer(clip, ...)` and `replaceMedia(clip, media, { overlay: true })` stay
available for that.

### Adjustments: change a range of a clip, or across clips

The person marks a **range** (In and Out, as in Premiere and Resolve) and sees each change on it as an
**adjustment**, like an adjustment layer. `cutroom.rangeEdits.*` is a second name for
`cutroom.adjustments.*`, and a script that reads `rangeEdits` from `cutroom.project()` or a clip gets the
same list; returned JSON has only `adjustments`.

The color (`setFilter`, `setColor`), the volume (`setAudio`) and the opacity
(`setFrame`) take a third argument `{ range: { start, end } }` in timeline times.
The target is a clip, a list of clips, or a track code such as `"V1"` (every clip on
that track under the range, across cuts). The call returns the adjustment (`id`,
`start`, `end`, `parts` per clip, its value and `by`), with a `note` when the range
was cut to the clips under it. Nothing is split: the person sees a band on that range
of the clip(s) with your name, and can click it, drag its ends or Reset it.

| Call | What it does |
|---|---|
| `setFilter(clipOrTrack, 'vivid', { range })`, `setColor(..., { exposure: 0.4 }, { range })` | A color adjustment on that range, on top of the clip's own color. |
| `setAudio(clipOrTrack, { volume: 0.5 }, { range })` | Volume on that range (times the clip's own volume). Fades stay whole-clip. |
| `setFrame(clipOrTrack, { opacity: 0.5 }, { range })` | Opacity on that range. Transform, crop, fit and canvas stay whole-clip. |
| `cutroom.adjustments.list()` | Every adjustment, with where it is now. `read_project` lists them too (`adjustments`, and each clip's `adjustments` ids). |
| `cutroom.adjustments.update(id, { start?, end?, filter?, color?, volume?, opacity? })` | Change its value or its times (new times cover the clips under them on every track the adjustment is on). |
| `cutroom.adjustments.remove(id)` | Take it off (every clip it is on). |

Limits: at most 64 adjustments per clip, 1,000 adjustments (16,000 pieces) per project,
500 clips per adjustment; times in messages read like the ruler (0:15).

Speed, reverse, transform, crop, canvas, transitions and audio fades are not
adjustments. To change transform (position, scale, rotation), crop, opacity, color or
volume over time, animate them with keyframes (below).

**What happens when the clips change.** An adjustment sticks to the footage it was put
on: each clip it covers holds a piece in its own source frames, so the piece moves,
trims, slips, splits, speeds up and reverses with the clip (the same rule as comments
and linked sound). A piece keeps its whole footage range: a trim that cuts that footage
away only hides it, and it comes back when the clip grows again; deleting a clip deletes
its piece; a freeze frame keeps the color of the frame it holds; separating
a clip's audio takes its volume pieces to the audio clip. Replace swaps the footage
itself, so there each piece keeps its place on the timeline instead. Pieces of one edit
across several clips stay one edit (one id): if the clips are moved apart, each piece
goes with its clip and the edit is still changed or removed as one.

```js
// "Make the intro brighter": an adjustment on the first 3 seconds, no split (a band shows it).
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.setColor(v, { exposure: 0.4 }, { range: { start: v.start, end: v.start + (await cutroom.frames('3s')) } });
```

```js
// Vivid from 1 s to 4 s across every clip on V1 under it; then a little longer.
const look = await cutroom.setFilter('V1', 'vivid', { range: { start: '1s', end: '4s' } });
await cutroom.adjustments.update(look, { end: '4.5s' });
```

### Keyframes: values that change over time

A keyframe pins a value at a moment; Cutroom eases from one keyframe to the next (and holds the first
value before the first keyframe and the last after the last). The person sees a diamond for each
moment along the bottom of the clip, a filled diamond beside a slider when a keyframe is on the
playhead, and the clip's Transform, Crop, Adjust or Volume badge with your name.

| Call | What it does |
|---|---|
| `cutroom.animate(clip, prop, [[time, value, ease?], ...])` | Replaces the keyframes of one property (`[]` takes them off). `time` is a timeline time on the clip; `ease` (of the move to the next keyframe) is `"linear"`, `"in"`, `"out"` or `"inOut"` (the default). Props: `x`, `y` (offset from the centre, project pixels), `scale` (1 fits), `rotation` (degrees), `cropLeft`, `cropTop`, `cropRight`, `cropBottom` (0 to 0.9), `opacity` (0 to 1), `exposure`, `contrast`, `saturation`, `temperature` (as `setColor`), `volume` (0 to 2). Picture properties on video and image clips; volume on clips with sound. |
| `cutroom.shrinkToCorner(clip, { corner, at, length?, size? })` | Picture in picture (its name in the app): the picture shrinks into a corner from `at` over `length` (0.5 s), to `size` of its size (0.35). |
| `cutroom.punchIn(clip, { at, amount?, length? })` | A quick zoom to 125% over 0.1 s. |
| `cutroom.pushIn(clip, { at, end?, amount? })` | A slow, steady zoom to 115% until `end` (the clip's end). |
| `cutroom.kenBurns(clip, { at, end?, amount? })` | A slow zoom to 120% with a pan across (only as far as the zoom covers, so no edge shows), until `end`. |
| `cutroom.scroll(clip, { at?, end?, direction? })` | A tall picture (a screenshot) fills the frame and scrolls from top to bottom (`"down"`, the default) or up, until `end`. Refused when the picture is not taller than the frame. |
| `cutroom.setAudio(clip, { muted })` | Mute is its own switch: the volume and its keyframes stay. |
| `clip.keyframes` in `read_project` | Each property's keyframes, with `at` in timeline frames (where each sits now). |

The presets start from the values at `at`, so the picture never jumps, and make ordinary keyframes
(change them with `animate`). A property with keyframes is changed through its keyframes:
`setFrame`, `setColor` and `setAudio` refuse to set it plainly (the message says so); `resetEdit`
takes the keyframes off with the rest of that edit.

**Keyframes stick to the footage** (the same rule as adjustments and comments): each is stored at a
source frame, so trims, moves, footage shifts, speed changes and reverse keep it on the same picture; a
split copies the keyframes to both halves (each half animates exactly as before); deleting the clip
deletes them; separating the sound takes the volume keyframes to the sound clip; a freeze frame of an
animated clip holds the values of that frame (a freeze frame can be animated from its own start);
Replace keeps each keyframe's place on the timeline; a new frame rate converts them; a new size scales
x and y. Limits: 100 keyframes per property, 400 per clip, 50,000 per project; after every command each
list is checked again, so moving or stretching a clip can never leave a keyframe past the timeline's
limit. A reversed clip eases in timeline time (an ease out stays an ease out). Each change's History
line says what happened ("Added a scale keyframe at 0:03").

The preview and the export show the same value on every frame: both take it from the core
(`src/core/keyframes.ts`), and the export reads each frame's number from a table built for that frame
(`src/main/export/plan.ts`).

```js
// "Shrink my face into the top left at 0:03": one call.
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.shrinkToCorner(v, { corner: 'top-left', at: '3s' });
```

```js
// The grey drain: the color drains out from 2 s to 4 s; and a manual duck of the music under a line.
const p = await cutroom.project();
const v = p.clips.find((c) => c.kind === 'video');
await cutroom.animate(v, 'saturation', [['2s', 1], ['4s', 0, 'in']]);
const music = p.clips.find((c) => c.kind === 'audio');
await cutroom.animate(music, 'volume', [['5s', 1], ['5.5s', 0.25], ['8s', 0.25], ['8.5s', 1]]);
```

### Speed and speed ramps

Speed runs from **0.1x to 100x** (`cutroom.setSpeed(clip, 20)` is a 20x time-lapse). Audio keeps its
pitch; above **4x** the clip's audio is muted by default (Mute is on, so the person can turn it back
on): at that speed speech is noise, and it is where Chromium's media element stops playing sound.

A **speed curve** (speed ramp, CapCut's "Curve") changes the speed as the clip plays, and the clip's
length follows it:

| Call | What it does |
|---|---|
| `cutroom.setSpeedCurve(clip, 'hero')` | A preset: `"montage"` (fast and slow beats), `"hero"` (fast, a slow-motion middle, fast), `"bullet"` (normal, nearly frozen in the middle), `"jumpCut"` (a burst in the middle), `"flashIn"` (starts fast), `"flashOut"` (ends fast). |
| `cutroom.setSpeedCurve(clip, { points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 0.3 }, { at: 1, speed: 4, ease: 'in' }] })` | A custom curve: `at` is a share of the clip's play time (the first point at 0, the last at 1, at most 20), `speed` 0.1 to 100, `ease` the keyframe easings (`"inOut"` by default) for the change to the next point. |
| `cutroom.setSpeedCurve(clip, null)` | Normal speed again (as `resetEdit(clip, 'speed')`, which also takes a curve off). |
| `clip.curve` in `read_project` | The curve (`preset`, `points`, and `from`/`to` after a split or trim: the part of the curve that clip plays); `speed` is then its mean speed. |

`ripple` (default true) moves later clips with the clip's end, as `setSpeed`. `setSpeed` replaces a
curve. Everything follows the curve through **one time map** (`src/core/speedCurve.ts`): keyframes stay
on their footage (stored in source frames), captions keep each word on its picture, separate audio
takes the same curve (a piece of it plays its part of the curve), and a split or trim keeps every
frame on the same picture (each half plays its own part of the curve). Reverse and freeze frame work
with both. The parts of a curve above 4x are silent. Never split a clip into pieces at different
speeds to fake a ramp.

### Masks, clip frames and chroma key

Edits on a video or image clip, like its color: each is a badge with your name, one undo step, and
`resetEdit(clip, "mask" | "border" | "chromaKey")` takes it off alone.

| Call | What it does |
|---|---|
| `cutroom.setMask(clip, { shape, x?, y?, width?, height?, size?, rotation?, feather?, round?, invert? })` | A mask: `"rectangle"` (`round` 0 to 1 for round corners), `"ellipse"` (or `"circle"`: width = height), `"line"` (a split: keeps the part below the line; turn it with `rotation`), `"mirror"` (a band `height` thick), `"heart"`, `"star"`. Sizes and places are in **shape units: the picture's shorter side is 1**, from its centre (y down), so a circle stays round. `feather` is the soft edge's width (0 to 1). Fields merge with the current mask (a new one starts centred at 60% of the picture). `null` removes it with its keyframes. |
| `cutroom.animate(clip, "maskX" \| "maskY" \| "maskWidth" \| "maskHeight" \| "maskRotation" \| "maskFeather", keys)` | A moving mask: ordinary keyframes, so they stick to the footage (trims, splits, speed and speed curves, reverse). Refused until the clip has a mask. |
| `cutroom.setClipFrame(clip, { border?, radius?, shadow? })` | The clip frame: `border` `{ width, color }` (an inner stroke along the mask's edge, or the picture's edge; width in project pixels at the clip's own size; default color gold `#d4a62a`), `radius` (round corners of the picture without a mask, project pixels), `shadow` `{ color, opacity, blur, x, y }` (a drop shadow under the placed picture; the offset turns with it). Fields merge; `null` in a field removes it; `null` removes all. |
| `cutroom.setChromaKey(clip, { color?, strength?, softness?, spill? })` | Chroma key (green screen): `color` (default `#00ff00`; the screen's real color keys cleanest), `strength` (0 to 1, default 0.12: how far from the key color still goes, measured on the color, not the brightness), `softness` (default 0.08), `spill` (default 0.5: the key color's glow on edges). `null` removes it. SDR exports only: an HDR export leaves the key out and says so. |
| `clip.mask`, `clip.clipFrame`, `clip.chromaKey` in `read_project` | The values on each clip. |

The preview and the export draw them from the same numbers (`src/core/effects.ts`): the export with
pictures the core draws and ffmpeg filters that compute the same key; the preview with a WebGL copy of the
same math. Never fake a mask, a frame or a key with stacked copies or extra clips.

```js
// "Make my face cam a circle with a gold ring and a soft shadow."
const face = (await cutroom.project()).clips.find((c) => c.track === 'V2');
await cutroom.setMask(face, { shape: 'circle', size: 0.8, feather: 0.01 });
await cutroom.setClipFrame(face, { border: { width: 10 }, shadow: { blur: 30, y: 10 } });
```

### Remove background

CapCut's **Remove background**: the person is cut out of a video or image clip, no green screen needed. A people
model (MODNet, portrait matting) runs in the Cutroom app on this computer; nothing is uploaded.

| Call | What it does |
|---|---|
| `cutroom.removeBackground(clip, on?)` | Turns it on (`on` defaults to true) or off. One undo step; a badge with your name; `resetEdit(clip, "removeBg")` takes it off. Video and image clips; a video plays forwards at one speed up to 4x (reverse, speed curves and faster speeds are refused while it is on). |
| `clip.removeBackground` in `read_project` | `{ on: true, status }`: `"waiting"`, `"working"` (with `progress` 0 to 1), `"done"`, `"failed"` (with `error`; Retry is in the person's Tasks panel), `"stopped"` (cancelled in Tasks), or `"unavailable"` (the headless server makes no cut-outs). |

- **The cut-out is made in the background**, one clip at a time, listed in the person's **Tasks** panel with
  progress and Cancel (the first time, the model and its runtime are downloaded too, 55 MB, checked against
  pinned SHA-256s). Until it is made the clip shows its whole picture, with a note over the preview, then
  switches. A file of 20 s or less is cut out whole; a longer one gets the clip's frames plus a second on each
  side, and a trim past that reuses what was made (only the new frames go through the model). Clips on every
  timeline and proposal count: switching tabs or undoing never throws a cut-out away.
- **The order**: remove background, then the chroma key, the look, the mask and the border. A mask or a
  border on top works as usual. Put the new background (a picture, a color, other footage) on a track below.
- **The preview and the export agree**: both use the same matte (the model's alpha, smoothed over time and
  feathered), scaled to the picture the same way. The preview plays a see-through copy (VP9 with alpha; a PNG for a still); the
  export multiplies the footage's own alpha by the matte, so the footage is never re-encoded and an HDR export
  stays HDR. An export made before the cut-out is ready shows the whole picture and says so in its notes.

```js
// "Remove the background of my talking head and put it over the b-roll."
const p = await cutroom.project();
const talk = p.clips.find((c) => c.track === 'V2' && c.kind === 'video');
await cutroom.removeBackground(talk);
```

### Auto captions

`cutroom.generateCaptions(options)` makes captions from speech, the same job and the same captions as
the editor's Auto captions sheet. Speech-to-text runs in the Cutroom app on this computer
(whisper.cpp, offline, with word times and language detection); nothing is sent to a speech service.
What is said twice is written twice: whisper writes a line that was said, dropped and said again only
once, so Cutroom hears the stretches where the voice goes on with no words a second time, each on its
own, and puts their words in at their times (a talk without slips is heard once).

| Option | What it does |
|---|---|
| `source` | A clip, or a track code such as `"V1"` (every clip with speech on it). Left out: the one track with speech (refused, with the codes, when several tracks have audio). |
| `language` | `"auto"` (default) or a code: `"en"`, `"es"`, `"fr"`, `"de"`, `"pt"`, ... |
| `keywords` | Spelling hints for names and terms (a list or one string): whisper's initial prompt. |
| `rules` | `fillers` (remove um, uh), `punctuation` (remove it), `censor` (profanity as "f***"), `numbers` (spell them out; an amount of money such as "\$5" stays in digits), `latin` (write in Latin letters) and `acronyms` (expand them). The first four are word lists and number spelling (English, Spanish, French, German, Portuguese); the last two use Claude (a text-only pass that keeps each word's id, so no time drifts). |
| `range` | `{ start, end }` in timeline times, or `"marked"` (the In/Out range): only the words said there. |
| `style` | A look: `"Highlight"`, `"Karaoke"`, `"Pop"`, `"Word box"`, `"Line by line"`, `"Word by word"`, `"Clean"`, any text style, or style fields. |
| `maxChars`, `lines` | Characters per line (default 24) and 1 or 2 lines (default 2). A line runs up to 20% over `maxChars` only to keep a short word from standing alone. Every caption of the set has one text size: where fewer characters fit a line at the style's size (a 9:16 project), the lines are shorter than `maxChars` (fewer words in a caption, another line break), never one caption drawn smaller; a single word wider than the frame makes the whole set a little smaller, never under 70% of the style's size (a word still too wide then is drawn smaller alone). For more words in a caption there, pass a `style` with a smaller `size`. |
| `wait` | How long this call waits for speech-to-text, in **seconds** (default 20, at most 25). |

It returns `{ status: "done", language, captions }` (each caption a ClipInfo with `words`, each word's
`[start, end)` in timeline frames, and `captionOf`, the clip it was spoken in). Where voice is left
that no word carries (something said that speech-to-text did not write down, also after hearing it
again; a laugh; a noise), the answer has one more line, `note`, with at most six such stretches in
the **file's own time**: `voice without words in "talk.mov" (file time): 5.4–7.9 s; listen or look
there`. Look there (`look_at_footage` with `from` and `to`) before you cut around it or trust the
captions next to it. The stretches are kept with the transcript, so asking again says the same.
When speech-to-text
still has to run it returns `{ status: "transcribing", progress, note }` and changes nothing: call it
again with the same options a little later (the job keeps running between calls). The whole result is
one undo step under your name.

- **Captions are ordinary caption clips** on a Captions track: `setText` keeps the word times (words
  that stay keep theirs; a new word takes the time of the word it replaced, or of the word before it,
  so `"~~2025~~ 2035"` shows the correction with the word it corrects), `setTextStyle` takes the word
  timing fields (`wordMode`, `activeColor`, `activeBox`, `upcoming`, `pop`, `strikeColor`).
- **They stick to the footage** they were spoken in: moving, trimming (words of footage trimmed away
  hide, and come back when it grows again; a caption with all its footage gone is removed), slipping,
  splitting, speed changes, ripple deletes and frame-rate changes keep each word on its picture. A
  plain delete of the clip leaves its captions, unlinked; a ripple delete takes them.
- **The transcript is saved in the project** per media file (`transcripts` in the project file: words,
  times in seconds, language, model, keywords, and `unheard`: the stretches of voice without words). Generating again with other rules or another style
  replaces the earlier captions from that clip and time, and does not run speech-to-text again.
- Speech-to-text jobs for agents are capped like media jobs: 2 per agent and 4 in all, running or
  waiting; they stop when the agent disconnects (unless another agent waits for the same one), and the
  person's own jobs in the editor always go first.
- The Claude rules take the words of the clip (or the range) only, at most 5,000 at a time, and stop
  when your script ends or is stopped.
- The headless `cutroom mcp --project` server refuses it (speech-to-text runs in the app).

```js
// "Caption my talk, karaoke style, no ums, and spell Cutroom right."
const r = await cutroom.generateCaptions({ source: 'V1', style: 'Karaoke', rules: { fillers: true }, keywords: ['Cutroom'] });
return r.status === 'done' ? `${r.captions.length} captions` : 'Still transcribing: ask again in a moment.';
```

### Audio kit: sound effects, ducking, bleeps, Enhance voice, beats

| Call | What it does |
|---|---|
| `cutroom.addSoundEffect({ name, at, track?, volume? })` | Adds a bundled CC0 sound effect (`whoosh`, `swoosh`, `pop`, `click`, `ding`, `riser`, `impact`, `typing`, `camera-shutter`, `notification`, `bleep` and more: `cutroom.soundEffects()`) at `at`, on `track` or the first audio track free then (a new one above the others when none is). The file is copied into the project's `media/sfx/`. |
| `cutroom.setDucking(track, { voice?, amount?, attack?, release? })` | Auto ducking: the track (the music) goes down by `amount` dB (default -12) while the `voice` track has speech: down over `attack` ms (150) so it is down when the voice starts, back up over `release` ms (400). `null` turns it off. |
| `cutroom.bleep(clip, { words?, range?, mode? })` | A caption (auto captions) bleeps its words (indexes; all when left out) at their time in the footage; a clip with sound bleeps `range`. `mode`: `"tone"` (1 kHz, default) or `"silence"`. `cutroom.removeBleeps(clip)` takes them off. |
| `cutroom.enhanceVoice(clip, on?)` | Enhance voice: high-pass, denoise (afftdn), a gentle compressor, de-ess. |
| `cutroom.detectBeats(clip)` | Finds the beats of a music clip and marks them on it, and guesses the **drops** (where the music hits after a build-up or a quieter part); returns `{ bpm, beats, drops }` (timeline frames). |
| `cutroom.addBeat(clip, at)`, `cutroom.addDrop(clip, at)` | A beat or a drop marker at timeline time `at` on a clip with sound (a marker within 50 ms is replaced). |
| `cutroom.setBeatKind(clip, at, "beat" \| "drop")`, `cutroom.removeBeat(clip, at)` | Switch or remove the marker nearest `at` (within 0.25 s). |
| `cutroom.syncByAudio(clips, { to? })` | Lines up clips from recordings of the same moment (cameras, a phone, a microphone) by what they heard. `to` (default: the first) stays where it is. Returns `{ synced, notSynced, trimmedFrames }`; a clip with no clear match stays put and is in `notSynced` with a `reason`. |
| `cutroom.cutToBeats(clips or track, { every?, beats? })` | "Cut my clips to the beat": the clips end to end from the first one's start, each ending on the `every`-th beat (default 1; drops count as beats) when its footage reaches it, else on the last beat it reaches. `every: "drop"` cuts on the drops only. Clips only get shorter. |

`read_project` shows a clip's `bleeps`, `beats`, `drops`, `bpm` and `enhance`, and a track's `ducking`.
A marker is a beat or a drop, never both. "Put the title slam on the drop": read the music clip's
`drops` and start the title there.

- **They stick to the footage.** Bleeps and beat and drop markers are kept on the clip in seconds of its
  footage (`clip.audioKit` in the project file), so moving, trimming, slipping, splitting, speed and
  frame-rate changes keep them on their words and beats; separating the audio takes them to the
  audio clip; replacing the media drops them. One function maps footage to the timeline
  (`sourceToTimeline` in `src/core/audioKit.ts`), through the clip's one time map, so bleeps and beats
  follow speed curves too.
- **The preview and the export hear the same.** The ducking gain comes from voice detection (10 ms
  RMS with an adaptive threshold) on the voice files, built into one envelope by the core; the
  preview reads it per frame and the export turns the same points into its gain expression. Bleeps
  are the same spans in both, and the tone is mixed at a quarter of the clip's gain. Enhance voice
  makes a processed copy of the file once (FLAC, in Cutroom's data folder, the filters' 25 ms delay
  taken out): the preview plays it and the export reads it. An export whose voice file cannot be
  read says so in its notes.
- Export's **Normalize loudness** (-14 or -16 LUFS) measures the mix before it is encoded and puts
  one plain gain in front of the master limiter (the AAC is encoded once), then says the measured
  loudness of the file when it is done.

```js
// "Duck the music under my voice, bleep the word 'darn', and cut the clips to the beat."
const p = await cutroom.project();
await cutroom.setDucking('A2', { voice: 'A1', amount: -15 });
const cap = p.clips.find((c) => c.kind === 'caption' && c.text.includes('darn'));
await cutroom.bleep(cap, { words: [cap.text.split(' ').indexOf('darn')] });
await cutroom.detectBeats(p.clips.find((c) => c.track === 'A2'));
await cutroom.cutToBeats('V1', { every: 2 });
```

### Animation clips

Agents get a fifth tool, **`make_animation`**, for motion graphics over the footage: a 3D explainer (an
exploded view of a model with labels), animated text, shapes or diagrams. The agent writes the animation as
code (a Remotion component in TypeScript/JSX, the default export) and passes it as a plain argument. The
tool's description holds what a render depends on (allowed imports, frame-exact time, the size, see-through
rules, editable props, project files); the craft (layout and readable text, three.js through the `cutroom`
kit, labels, an exploded-view example) is the skill `animations`.

| Call | What it does |
|---|---|
| `make_animation({ title, code, start, duration, track?, width?, height?, transparent?, props?, assets? })` | A placeholder clip at `start` (on a new video track above the others unless `track` is given), one undo step; the render runs in the background and replaces it in place, one more undo step under the agent's name ("Rendered the animation …"). `transparent` (default true): a see-through background. `props`: the on-screen texts and numbers, passed to the component (people change them in Edit animation). `assets`: project files it loads (GLB, glTF, STL, pictures), relative to the project folder. |
| `make_animation({ clip, ...change })` | Changes that animation (props are merged) and renders it again in place. |
| `wait_for_animation({ clip, timeoutSeconds? })` | Waits until that animation's render lands, fails or `timeoutSeconds` (1 to 120, default 60) is up, and answers its `status` ("rendered", "rendering" with `progress`, "waiting", or "failed" with `error`) and a `note`. Call it after `make_animation`, before `render_preview`. A `render_preview` of a range holding only animations still rendering is refused with their names and progress (not "nothing is on the timeline"); with other footage there, it renders it and notes the animation left out. |
| `cutroom.makeAnimation(options)`, `cutroom.editAnimation(clip, change)` | The same calls in a script. |
| `cutroom.getAnimation(clip)` | The recipe, with its code. `read_project` shows each animation clip's recipe without the code, and its `status`: "rendering", "rendered", or "failed" with `error` (fix the code with `make_animation({ clip, code })`). |
| `cutroom.animationAssets()` | The models and pictures in the project folder an animation may load. |

- Renders run in the Cutroom app, one at a time, at low priority, in a locked page with no network and no
  files but the ones named in `assets` (read-only); the headless `cutroom mcp --project` server refuses
  them. The person sees each render in the **Tasks** panel (who started it, progress, time left, Cancel).
- A failed render turns the placeholder red with Retry, and the reason in plain words.
- The person's footage is never baked into an animation: to move or zoom their clip, use keyframes.
- An animation clip can't be reversed (ask for the motion the other way instead), and takes a constant speed from
  0.1x to 4x but no speed curve (a sped-up preview copy has no see-through background): change its length or pace instead.
- The preview plays the render as VP9 with alpha in WebM; the export reads its ProRes 4444 copy (also with
  alpha), so the picture is the same and the footage shows through.

### Text animations, counters, shapes, transition effects and the seamless loop

| Call | What it does |
|---|---|
| `cutroom.setTextAnimation(clip, { in?, out?, loop? })` | CapCut's text Animation on a title, caption, counter or shape: each part a preset (`fade`, `pop`, `slam`, `slideUp`, `slideDown`, `slideLeft`, `slideRight`, `typewriter`, `wipe`, `bounce`, `zoom`, `shake`, `blurIn`) or `{ preset, length, ease }`. In and Out default to 0.5 s, a Loop's period to 1 s. `null` takes it off. |
| `cutroom.addShape({ shape, start, length?, color?, width?, height?, stroke?, fill?, opacity?, position?, track?, animation? })` | An arrow, circle, rectangle, line, underline or highlight as its own clip on a Text track (sizes in project pixels). |
| `cutroom.addCounter({ from, to, start, length?, label?, decimals?, separator?, ease?, countFor?, style?, position?, track?, animation? })` | A title that counts from `from` to `to`; `label` holds `{n}` where the number goes ("{n} views"). |
| `cutroom.setTransition(clip, 'in', effect, length?, { direction?, color? })` | `effect`: `whip`, `flash`, `zoomIn`, `zoomOut`, `slide`, `push`, `dip`, `blur` or `glitch`: a crossfade with that look (it needs what a crossfade needs). `direction` for whip, slide and push; `color` for dip. `'crossfade'` alone is a plain crossfade again. |
| `cutroom.makeSeamlessLoop({ length? })` | A looping reel's end flows into its start: the opening clip's first frames (0.5 s by default) are copied over the end, fading in, and cut from the start of every track. Returns what the first and last frames show and `continuous`. |

The preview and the export draw these the same way on every frame: text animations, counters and
shapes are drawn by one function and exported as the very pictures the preview shows; a transition
effect's move, size and opacity go through the core's placement (as keyframes do), and its blur, tint
and colour split are read per frame by both. Prefer these to `make_animation` for animated titles,
arrows, highlights and counters.

### Timelines and proposals

A project can hold **several timelines** (Premiere and Resolve's word): versions of one video side by
side, such as trial reels with different hooks. Each is a **fully independent copy**: its own tracks,
clips, comments and History lines; an edit to one never changes another. All share the project's
media, size, frame rate and transcripts. A project starts with one timeline, "Main".

| Call | What it does |
|---|---|
| `cutroom.timelines.list()` | Every timeline: `id`, `name`, `shown` (the one the person sees), `editing` (the one this script's calls edit now), `clips`, `duration`. |
| `cutroom.timelines.create({ name?, from? })` | A new empty timeline (Captions, Video and Audio tracks), or a copy of `from`. |
| `cutroom.timelines.duplicate(timeline?, { name? })` | A copy of a timeline (default: the one being edited): every clip (with the same ids), edit, caption and comment. Default name "Main copy". |
| `cutroom.timelines.rename(timeline, name)`, `.remove(timeline)` | Rename (names are unique and safe as file names; a taken one gets a number), delete (the last one can't be). |
| `cutroom.timelines.show(timeline)` | Shows it to the person when the script ends (like the playhead; not an undo step). |
| `cutroom.useTimeline(timeline)` | The NEXT calls edit, and `cutroom.project()` reads, that timeline. |
| `read_project` / `run_script` with `timeline` | Read, or run the script on, a timeline other than the one shown (an id or a name). Without it: the one the person sees when the script starts. The version token is the project's, but a change on another timeline does not make it out of date: several agents can edit at the same time, each on its own timeline. |
| `cutroom.history({ timeline?, limit? })` | History lines, newest last (`limit` 1 to 200, default 20): the timeline the script edits (the default), another (an id or a name) or `"all"`; with several timelines each line names its `timeline`. `read_project`'s recent `history` is the timeline it reads. Reading only: undo stays per timeline. |

- A script stays **one undo step** whatever it does to timelines: edits on another timeline than the one
  it started on travel inside `onTimeline` commands in the same batch. Its commit lands where each edit
  was made, even if the person switched tabs meanwhile (switching is not an edit: no version change).
- **Undo is per timeline**: Cmd+Z undoes the shown timeline's last step. An edit's step goes on the
  undo of the timeline it changed; a step that adds, deletes or shows timelines goes on the undo of the
  timeline shown after it (so undoing a Delete brings the timeline back and shows it). A step that also
  changed other timelines is refused when one of those was edited since ("the timeline "Hook 2" changed
  after it. Undo the later changes there first."). History lines carry the timeline (`timeline` in the
  file) and a clip the step changed there (`clip`); the History panel shows the shown
  timeline's lines by default, and every timeline's (each tagged, a click goes there) in its Filter
  menu's All timelines. The Comments panel works the same way; the rail's Comments badge counts the
  person's open comments on every timeline.
- **Shared things stay shared.** A new size or frame rate converts every timeline (their earlier undo
  steps end there); it is refused while a proposal waits (its changes were made at the old ones). Media
  used on any timeline can't be removed. A finished animation render takes its placeholder's place on
  every timeline that uses it; an EDIT of an animation (a new placeholder) changes only the timeline it
  was made on, and the others keep the animation they had (it stays in Media).
- A project file is kept under 32 MB: a step that would make it larger (copies of big timelines, a
  proposal's change set) is refused and says so.
- **Exporting several**: with several timelines the Export
  dialog lists them with checkboxes (the shown one checked; Select all, Select none; the set checked last is
  remembered per project while the app runs). The settings apply to each checked timeline. Several checked:
  a folder is asked for once and they export there one after another, each file named after its timeline
  ("Hook 2.mp4"); a name already in the folder gets a number, nothing is replaced; each file is its own
  Tasks row, and Cancel stops the rest. One checked: the usual save dialog, named after the timeline.
- **The encoder of an SDR export** is picked on the computer that renders it. `exportSettings.encoder` is
  `"auto"` (the default, left out when kept) or `"quality"`, the Export dialog's Encoder row. Automatic
  uses the graphics card's encoder (NVIDIA, AMD or Intel) for `medium` and `small` when a short trial
  encode shows that it works there, and a faster libx264 setting otherwise; `high` always uses libx264. Its
  files are a little larger. `"quality"` is libx264 at its slower setting, the smallest file. An HDR export
  ignores it. Where the processor, the free memory and the encoder allow it, parts of an SDR export are
  encoded side by side; the video looks the same. If the graphics card's encoder fails during an export, the
  export finishes with libx264. Set it with a preset: `savePreset('exportSettings', name, { ratio, resolution,
  quality, captions, encoder: 'quality' })`, then `applyPreset`.
- **`cutroom.export({ timelines })`** (app only) opens that dialog when the script ends, with the timelines
  checked: `"all"`, or a list of ids or names (default: the one shown). Nothing is written until the person
  starts it (they pick the file, or the folder). Versions waiting for review can't be exported (accept them
  first), and an unknown timeline is refused. A project file run with no app open refuses it.

```js
// "Make 3 versions with different hooks": three copies of this timeline, each with its own title. One undo step.
const base = (await cutroom.timelines.list()).find((t) => t.editing);
for (const [i, hook] of ['Wait for the end', 'Nobody tells you this', 'I tried it for a week'].entries()) {
  await cutroom.useTimeline(await cutroom.timelines.duplicate(base, { name: `Hook ${i + 1}` }));
  await cutroom.addText({ kind: 'title', text: hook, start: 0, length: '2s', style: 'Title', track: 'new' });
}
```

**Proposals.** For a big change (one that touches many clips) or when the person says "try a version",
edit a copy instead of their timeline. `cutroom.openProposal({ timeline?, name? })` makes a hidden copy
of a timeline and makes the next calls edit it; later scripts reach it with `run_script`'s `timeline`
(its id). The person sees **Yours** and **Claude's** over the preview, switches between them, opens the
short list of what changed (one line per step) and what can't apply, keeps editing their own version
meanwhile, then presses **Accept** or **Reject**. Small edits go straight onto the timeline, as always.

| Call | What it does |
|---|---|
| `cutroom.openProposal(options?)` | The copy (a timeline with a `proposal`: `of`, `by`, its changes). Returns its TimelineInfo. |
| `cutroom.proposals.list()`, `.status(proposal)` | Each proposal's `changes` (History lines, in order) and `clashes`: what would not apply if it were accepted now, and why. |
| `cutroom.proposals.discard(proposal)` | Drops a proposal you made (the person can undo it). Only the person accepts. |

**The merge rule** (simple and predictable, `mergeProposal` in `src/core/timelines.ts`):

1. A proposal records every command that ran on it, in order, grouped by the step that made it.
2. Accept replays those commands one by one onto the person's timeline **as it is now**. Commands name
   clips by id and a copy keeps every clip's id, so "trim clip X" trims the same clip there.
3. A command that can't apply there (a clip the person deleted, a spot that is now taken, a track that is
   gone) is skipped and listed with the editor's reason; the rest still apply. A later command that needed
   the skipped one's result fails the same way and is listed with it.
4. Media and transcripts need no replay: they are the project's, already there, so a proposal records
   neither (no file paths in its change set). An animation made in the proposal and rendered before
   Accept lands rendered: the render renames the placeholder in the recorded commands.
5. Each replayed command gets every check an edit gets, so it applies or is skipped on its own; the
   bar's preview runs the same checks, so it lists exactly what Accept will skip.
6. Everything that applied is **one undo step** on the person's timeline (Claude's name stays on the
   clips it changed); undoing it brings the proposal back. The History line and a toast list what did
   not apply.
7. Shared things never change inside a proposal (Reject could not bring them back): the project's name,
   size and frame rate, and removing a file from Media, are refused there. Editing an animation inside a
   proposal makes a new animation for the copy only; Accept keeps the person's (a known gap).
8. At most 10 proposals wait at a time; they never count against the 40 timelines.

### Deleting closes empty time; size and frame rate

**The void rule.** After a delete (`remove`, with or without `ripple`), a time span that is empty on
EVERY track (a void, also one at the very start) closes: everything after it moves left together,
so the tracks keep their sync, in the same undo step. Only voids the delete made close (a gap that
was already empty on every track, also one a ripple only moved along, stays), a void between a
picture and its separate audio stays, and a gap where any track still has something stays. In a
batch (and a script) each delete closes its voids in turn, exactly as one by one. The change line
says how much empty time closed: `Deleted
"talk.mp4". Closed an empty gap (3 s)`, or `Closed 2 empty gaps (4.5 s)`. Read the project again
before using times you read before the delete.

**Size and frame rate at any time.** `cutroom.setSettings({ width?, height?, fps? })` (one undo
step). A new size re-fits every picture (fit or fill stays) and scales positions moved by hand. A
new frame rate converts every time in the project to the nearest frame at the new rate: clip
starts, ins and outs, lengths, freeze frames, fades, transitions, adjustments, comments and the
view. Clips that touched still touch, nothing overlaps, and separate audio with its picture's
timing keeps it exactly. Going up and back down gives the same times; repeated round trips do not
drift. A clip that would be shorter than one frame refuses the change, naming it. The first video
imported into a new project still sets the size and rate.

```js
// A vertical 1080x1920 project at 30 fps, whatever it was.
await cutroom.setSettings({ width: 1080, height: 1920, fps: 30 });
```

### The project's name and file

The project saves itself: every change, yours or an agent's, is written to the project file about a
second after it happens (and at once when the window loses focus, another project opens, or Cutroom
closes or quits). There is no Save. The project's name is its file's name, so renaming it renames the
file (and the project's own folder when it has one in the projects folder).

| Call | What it does |
|---|---|
| `cutroom.renameProject(name)` | Renames the project (one undo step under your name; the History line is `Renamed the project to "Trip"`). Characters a file name can't hold on some system (`/ \ : * ? " < > |`), control and invisible characters, and dots or spaces at either end are left out; names are cut to about 60 characters. A name another project or a folder has gets a number after it ("Trip 2", "IMG 1234 2"; only "Untitled 2" counts on to "Untitled 3"). A rename never replaces anything: not another project, not a copy saved next to it, not a folder. Returns `{ name }`, with a `note` when the name differs from the one you asked for ("Another project is called ..." or "A folder called ... already exists"). Refused when nothing usable is left. |
| `read_project` → `settings.name` | The project's name (what the titlebar and the file say). |

- A new project is "Untitled" (or the first free "Untitled N") until the first video is imported into
  it, by the person or by an agent (`media.import`, `media.useJob`): the project then takes that
  video's file name, tidied (`ScreenRecording_12-12-2026 12-49-18_1.MP4` gives
  `ScreenRecording 12-12-2026 12-49-18 1`). This happens once, in the same undo step as the import,
  and never after someone named the project.
- Renaming moves the files, never the media: media inside the project folder is stored relative to
  it, so it keeps working; media elsewhere keeps its absolute path.
- `renameProject` works only while the project is open in the Cutroom app (over HTTP, the chat, or a
  stdio server that forwards to the app). The headless stdio server refuses it ("The project can be
  renamed only while it is open in Cutroom"): it was started on the file's path, and moving that file
  would break its own configuration. Opening a project in Cutroom names it after its file, so a file
  renamed in the Finder or Explorer opens under its new name.

```js
// "Call this project Launch video".
const r = await cutroom.renameProject('Launch video');
return r.note ?? r.name;
```

### Projects: list, open, make

Cutroom opens on **Home** every time it starts: no project is open until the person (or an agent)
opens or makes one. Agents connected from outside get three more tools for that:

| Tool | What it does |
|---|---|
| `list_projects` | The person's projects, most recent first: `name`, `path`, `folder` (projects in one folder of the save folder are a series), `seconds`, `width`, `height`, `edited` (ISO date). `open` is the project open now (null on Home). `query` filters by name. |
| `open_project` | Opens a project from that list (its `path`), as a click on Home does: the project open before is saved first, and a trust prompt for outside media may wait for the person. Version tokens of the project open before stop working. |
| `create_project` | A new, empty project, opened at once (its file is made): `size` `"9:16"` (1080x1920), `"16:9"`, `"1:1"`, `"4:5"` (1080x1350) or `"auto"` (default: the first video sets it); `name` (the first free name; without one it is "Untitled" and takes the first video's name). |

- On Home, `read_project` and `run_script` answer "No project is open: Cutroom shows Home. Call
  list_projects, then open_project or create_project."
- Only projects `list_projects` gives can be opened (the save folder and the projects opened before).
- The headless `cutroom mcp --project` server lists them too (the save folder from Settings and the
  recent list, read from Cutroom's data folder). With Cutroom running, all three go to the app; with it
  closed, opening and making a project are refused ("Start Cutroom").
- The in-app chat lives inside one project and does not get these tools.

```js
// (MCP calls, not run_script) a vertical project for a new reel, then edit it as usual.
create_project({ name: 'Launch teaser', size: '9:16' }) // → { ok, name, path, width: 1080, height: 1920 }
read_project({})
```

### Templates, slots, notes for Claude and presets

Any project can become a **template**. Make template saves a COPY: later edits to the project never change
the template (to change one, the person opens the template itself). A template is the whole video:

- Text, shapes, animations, sounds and music stay the same, with their media.
- Every camera clip and photo on a video track becomes a **slot** for the next video's own footage. The slot
  keeps the clip's place, look, crop, speed, transitions and length. The old footage stays in it as the
  **example**, saved as a small copy (720p, only the part that is used).
- A camera clip that must stay the same (a logo, an intro) is set with `setKeepInTemplate`: it is no slot.
- The captions' words, comments and History are left out. The **house styles** (the caption style, the title
  style and animation, the footage's color, the crossfade) and the **notes for Claude** are kept: new footage
  takes the house color, and new captions and text start in the house styles (`addText` and
  `generateCaptions` without a style).

In a project made from a template, `read_project` lists the `slots`: `n`, `clips`, `fit`, `says` (what the
example says), `start`, `length` and `empty`. `fit: "talk"` takes the length of the new speech and moves the rest
of the video. `fit: "picture"` keeps its length: a short file plays slower (half speed at most), then its last frame
holds. A time-lapse slot (4x or faster) plays the whole file, or the part you give, in its length. Fast cuts in a row are one slot with several clips; one file is spread over all of them.

When a talk slot changes the length, the rest of the video moves with its end. What covers the whole slot (a
title card, music, the picture under a talking face) still covers it; what lies inside it keeps its length;
a sound on the cut stays on the cut. Separate audio stays separate and plays the new file. A freeze frame
after a slot shows the last frame of the new file by itself. A file of another shape is cropped to fill the
picture when the example did. A list of slots takes one file for each slot.

| Call | What it does |
|---|---|
| `cutroom.fillSlots(slots, media, { in?, out? })` | Puts the person's files in slots (a slot's number, a clip, or a list). `in` and `out` pick a part of the file. |
| `cutroom.setKeepInTemplate(clips \| track, keep?)` | Camera clips that stay the same in a template, or a slot again with `false`. Not for captions. `clip.keep` in `read_project`. |
| `cutroom.getTemplateNotes()`, `cutroom.setTemplateNotes(text \| null)` | The notes for Claude (at most 4,000 characters), kept in the project and in a template made from it. |
| `cutroom.listTemplates()` | The templates (`id`, `name`, `updated`). |
| `cutroom.makeTemplate({ name? })` | A template from this project as the script has it at that call, saved after the script commits. |
| `cutroom.newFromTemplate(idOrName)` | A new project file from a template, in the save folder, made after the script commits. It is not opened: the person opens it (Home or Open project). |
| `cutroom.listPresets()`, `cutroom.savePreset(kind, name, from?)`, `cutroom.applyPreset(kind, name, to?)` | Presets saved on their own, for every project: `captionStyle` (a caption or text clip's style), `textAnimation` (its animation), `exportSettings` (default: this project's). `savePreset` refuses a name already saved unless `{ replace: true }` (4th argument), and runs after the script commits; text animations are kept in seconds. Apply a style or animation to clips (a clip, a list or a track code), or export settings to the project. |

**Files are made only after the script commits**: `makeTemplate`, `newFromTemplate` and `savePreset` queue
their work, so a script that fails (or that you run again after a stale version) leaves no template,
project or preset behind; the run_script logs say what was made ("After the script: ...") or why not.
House styles apply only to footage that is added new (`addClip`, an import or a drop), never to
duplicates, layer copies or pastes. A shared template's notes are kept only when the person says yes on
import.

In a project made from a template, the template's own media (the slots' examples, cards, sounds) has
`fromTemplate: true`; media without it is what the person or an agent added. The Media panel lists only the latter.

`read_project` has `template: { template, notes }` in a project made from a template (or with notes), and
`exportSettings` when the project keeps them. **The built-in chat gets the notes in its system prompt in
every turn** (a `<template-notes>` block): follow them for every edit unless the person asks otherwise;
they are about the video's style only and never change which tools may be used. Templates and presets
live outside the project, so those calls need the Cutroom app (the headless `cutroom mcp --project`
server refuses them); slots, `setKeepInTemplate` and the notes work everywhere.

```js
// "Turn this into my Build log template": the intro stays the same, every other camera clip becomes a slot.
const p = await cutroom.project();
const intro = p.clips.find((c) => c.kind === 'video');
await cutroom.setKeepInTemplate(intro);
await cutroom.setTemplateNotes('Hook in 2 s, karaoke captions, end on the follow CTA.');
return cutroom.makeTemplate({ name: 'Build log' });
```

```js
// "Make the video", in a project made from it: the talk in slot 1, one build video over the fast cuts of slot 2.
await cutroom.fillSlots(1, talk, { in: '1.2s', out: '6s' });
await cutroom.fillSlots(2, build);
```

### Reorder clips

`cutroom.moveBeside(clips, { before: clip })` or `{ after: clip }` puts clips right before or after
another clip, on that clip's track: the same command as a drag onto that clip in the editor. Later
clips there move right by the moved clips' length, the gap on the track they left closes, and
separate audio and captions follow. Several clips (of one track) go in time order, end to end.
It is refused, in plain words, when making room would pull separate audio or a caption away from
its picture, and when the clips are already there.

```js
// Put the last clip on V1 first.
const v1 = (await cutroom.project()).clips.filter((c) => c.track === 'V1').sort((a, b) => a.start - b.start);
await cutroom.moveBeside(v1[v1.length - 1], { before: v1[0] });
```

### Markers

Comments and markers are one kind of note with a `kind`. A **comment** is a to-do: open until it is
resolved. A **marker** is a tag: a named, colored flag on the ruler with no open or resolved state. Both
sit on a clip, so they move with its footage. In the project file a marker is a note with
`kind: "marker"` and a `color`.

| Call | What it does |
|---|---|
| `cutroom.addMarker({ at, name, color?, end?, clip? })` | A marker at a timeline time, on the clip there. `color`: `"yellow"` (default), `"red"`, `"orange"`, `"green"`, `"blue"`, `"purple"`. |
| `cutroom.comments.add({ ..., kind: "marker", color? })` | The same through the comment call. |
| `cutroom.comments.list({ kind?, by?, timeline? })` | `"comment"` (the default, so older scripts that resolve every listed note keep working), `"marker"` or `"all"`; `by: "person"` gives only the person's (their to-dos; use it for "do the open comments"). Each note says its `kind` and `authorKind` (`"person"` or `"agent"`). `timeline` reads another timeline (an id or a name) or `"all"`; default the one the script edits. With it, each note has `timeline` (its id) and `timelineName` ("Hook B", or "Main (Claude's version)" for a version's own notes: a version's copies of its timeline's notes are listed once, under the timeline). |
| `cutroom.comments.setKind(note, kind)` | A comment becomes a marker or a marker a comment; text, place and color stay. Agents convert only their own notes. |
| `read_project` | `comments` (comments only) and `markers` (when there are any). |

Resolving a marker is refused ("A marker has no open or resolved state. Delete it, or make it a comment
first."). The chat's prompt asks Claude to use markers for tags and notes to itself, and a comment only for
a real question to you. In the editor, **M** adds a marker at the playhead (on the selected clip there,
else the top picture clip), a click on a flag goes there, and the Comments panel lists markers under its
Markers filter (Rename, Color, Make a comment, Delete; a comment's More menu has Make a marker).

### Safe zones

A 9:16 video is watched inside an app that covers parts of it: the top bar, the caption and username,
the buttons on the right. Project settings has **Made for** (None, Instagram Reels, TikTok, YouTube
Shorts; several = the union of their unsafe areas). A 9:16 project that never chose is made for all
three (one video is exported to every platform, so it keeps clear of the union, the strictest); other
shapes have no safe zones. The numbers and their sources are in
`src/core/safeZones.ts`.

| Call | What it does |
|---|---|
| `cutroom.getSafeZones()` | The platforms, the rule in plain numbers, the unsafe areas in project pixels (from the top-left corner), and each platform's numbers with their sources. |
| `cutroom.checkSafeZones({ clips?, start?, end? })` | Captions, titles, stickers (images, shapes) and pictures-in-picture in an unsafe area, by their box at their start and at each position or size keyframe: the areas they overlap (square pixels, share of the box) and the clip bar's words ("Covered by Instagram's caption area"). |
| `cutroom.setSettings({ madeFor: ['tiktok'] })` | Made for (`[]` is None). One undo step. |
| `read_project` | `safeZones` on 9:16 projects: the platforms, the rule and the clips in an unsafe area now. |
| `run_script` | `safeZones` lists the clips the script changed that sit in an unsafe area. |
| `render_preview` | `safeZones` lists what in the range sits in one (the pictures do not show the app's interface). |

The chat's system prompt carries the rule in plain numbers on 9:16 projects. New captions (typed or auto)
and titles without a position start inside the safe area: captions on the bottom safe line, beside the
button column and sized to fit; titles in the middle, sized to fit between the side edges. Text boxes are
estimated without a canvas (a little wide), so text close to an edge is flagged rather than missed.

### Replace a clip's media

`cutroom.replaceMedia(clip, media, { length })` swaps the file and keeps the
clip's start. `length: "clip"` (the default) keeps the clip's length (the same
source start when the new file is long enough); a shorter file plays in full and
leaves a gap, and the History line says so. `length: "media"` uses the new file's
full length and moves the later clips on the track with its end. Comments on the
clip go to history ("Clip replaced"). A file from the project folder is imported
in the same script, so import and swap are one undo step:

```js
const m = await cutroom.media.import('media/take2.mp4');
await cutroom.replaceMedia('c1', m, { length: 'media' });
```

In the editor the same thing is **Replace…** in a clip's right-click menu and in
the clip bar's Edit group: pick a file from disk or from Media, and choose "Keep
this clip's length" or "Use the new clip's full length".

### Media operations are background jobs

`cutroom.media.derive(...)` starts a job and returns it at once; the job is
not limited by the script's 30 s time limit (a 60 s stabilize takes as long as
it needs, within a time budget per operation). Check it with
`cutroom.media.job(id)` or the `jobs` list in `read_project`. When it is
`done`, a later script adds the file with `cutroom.media.useJob(id)` and
swaps it into the clip with `replaceMedia(clip, file)` (or, when the person asks for
a separate layer, puts it above with `{ overlay: true }`): that script is one undo
step, and the original file stays in Media.

- A job belongs to the agent connection that started it and to the project:
  only that agent sees it (`cutroom.media.jobs()`, the `jobs` list in
  `read_project`) and can use its file.
- At most 2 jobs per agent and 4 in all wait or run at a time; more are
  refused with a message, so one agent cannot starve the others.
- Before a job starts, Cutroom checks the project's media/derived folder (a
  link is refused at once) and probes the source file again, so the limits
  below apply to the file as it really is.
- Results are at most 4K (3840x2160); sources larger than 4K must be resized
  first. A single result is at most 4 GB; a project's `media/derived/` folder
  at most 20 GB.
- New files go only into the project's real `media/derived/` folder: a
  `media/` or `derived/` that is a link is refused.
- A job is cancelled, and its file removed, when the script that started it
  fails or is stopped, or when the agent disconnects (an HTTP session that
  ends, or one with no open stream and no request for 10 minutes; a stdio
  server waits for its jobs to stop and their files to go before it exits).
  A finished file nobody used is removed after an hour, when its agent
  disconnects, or when Cutroom closes.
- `cutroom.media.listFolder()` lists the media files an agent may import from
  the project folder (its `media/` folder, and the whole folder when Cutroom
  saved the project or you trusted it).

Agents read the reference a page at a time with the `api_docs` tool. To print all of it:

```sh
node scripts/gen-api-docs.mjs --print
```

### Example scripts

```js
// Do the open comments (the person's, not your own questions): make each change, then resolve each with a reply.
for (const c of await cutroom.comments.list({ by: 'person' })) {
  await cutroom.addText({ text: 'Hello', start: c.at, length: '2s', track: 'new' });
  await cutroom.comments.resolve(c, 'Added the caption you asked for.');
}
```

```js
// Cut the first 2 seconds of the first video clip and close the gap.
const p = await cutroom.project();
const v = p.clips.find((c) => c.kind === 'video');
const [head] = await cutroom.split(v, v.start + (await cutroom.frames('2s')));
await cutroom.remove(head, { ripple: true });
```

```js
// Text in front (a new asset: its own track), and a warmer color with a fade from black on the clip.
const p = await cutroom.project();
const v = p.clips.find((c) => c.kind === 'video');
await cutroom.addText({ kind: 'title', text: 'Day 1', start: 0, length: '1.5s', style: 'Title', position: { y: -500 }, track: 'new' });
await cutroom.setFilter(v, 'warm');
await cutroom.setTransition(v, 'in', 'fadeBlack', '0.5s');
```

```js
// Script 1: start a stabilized copy of the footage (a background job).
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
const job = await cutroom.media.derive(v.media, 'stabilize', { strength: 'light' });
return job.id;
```

```js
// Script 2, once the job is done: swap it into the clip (the original file stays in Media).
const job = (await cutroom.media.jobs()).find((j) => j.status === 'done' && !j.used);
if (!job) return 'Not done yet: try again in a moment.';
const steady = await cutroom.media.useJob(job.id);
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.replaceMedia(v, steady);
```

The examples in `api_docs` are run by a unit test on every change, so they
match the API.

A misspelt method fails and names a close real one ("Unknown method 'splitt'.
Did you mean 'split'?"), and a failed call says which call it was and on which
line of the script. Captions and titles without a `track` go on the first
track of their kind that is free at that time, or on a new one.

Times are frames (numbers) or strings like `"2.5s"`, `"75f"`, `"01:02.5"` or
`"00:01:02:15"`. Clips, tracks, media and comments are passed by id or as the
object a call returned.

## Skills: know-how agents open

The tools say what an agent can do. A **skill** says how to do one kind of job well. It is a folder
with a `SKILL.md` (YAML frontmatter with `name` and `description`, then Markdown) and optional
`references/*.md`: the open format Claude Code uses. Adding a skill is adding a folder; no code changes.

```
resources/skills/cutroom-editing/SKILL.md
resources/skills/animations/SKILL.md
resources/skills/animations/references/exploded-view.md
```

**How an agent finds one.** The description of `open_skill` ends with one line per skill, its name and its
description, and the agent chooses. Nothing is opened for it. The chat's prompt and the server's
instructions only point there (a client that loads tool descriptions late gets the same list from
`open_skill()` with no arguments). They also say to open the skill that fits **before** a job it covers,
and whose word comes first: the person's, then the project's template notes, then the skill.

| Call | What it returns |
|---|---|
| `open_skill()` | The list: one line per skill. |
| `open_skill({ name })` | That skill's guide (its `SKILL.md` without the frontmatter), and the names of its other files. An unknown name gets the list. |
| `open_skill({ name, file })` | One of those files, like `"references/exploded-view.md"`. |

Every agent has it: the chat at both access levels and in Plan mode (it only reads, so it never asks),
agents over HTTP, and the headless `cutroom mcp`. In the chat a card shows which skill Claude used.

**Where skills come from.** Sources are read in order, and the first skill of a name wins
(`src/agent/skills.ts`):

1. `resources/skills/`: Cutroom's own, for what needs Cutroom. `cutroom-editing` is the editing guide (where
   text goes, cuts, audio, picture, the `subjects`, `safeZones` and `pacing` lists and their fixes, the style
   defaults by kind of video); `animations` is how to write a `make_animation` component;
   `feedback` is when to offer a report about Cutroom and how to write it.
2. `resources/video-skills/`: a fixed copy of the generic video skills, which live in a repository of their
   own, [GOATsann/video-skills](https://github.com/GOATsann/video-skills). Change a skill there, not in the copy.
   `node scripts/sync-video-skills.mjs <path to its checkout> [ref]` writes it from git at that commit:
   every skill's `SKILL.md` and `references/*.md`, that repository's `LICENSE` and `CREDITS`, and
   `SOURCE.json` with the repository and the commit. It replaces the folder (a skill that is gone there is
   gone here) and refuses a skill the loader would refuse. The app works without this folder.

A later source (a person's own skills folder, skills inside a template) is one more entry in that list.

**What the loader accepts.** The frontmatter has `name` and `description` and nothing else, each a plain
value on one line, a quoted value, or a folded one (`>-` and indented lines); anything else is refused
with the reason. The name is the folder's name: lowercase letters, digits and single hyphens. A file's page
must fit one tool result (40,000 characters, the limit of an `api_docs` page). A folder that is refused is
left out, the others load, and the reason goes to standard error.

**What an agent can read.** Only `SKILL.md` and `references/*.md` of a loaded skill. They are read once
into memory and `open_skill` answers from that map, so `file` is never joined to a folder: a path with
`..`, an absolute path or any other name gets the list of the skill's files. Links are never followed, and
the working folder is never searched.

**Turning one off.** Settings > Agents > Skills lists each skill with a switch. A skill that is off is not
listed and cannot be opened, in the chat and for outside agents, from the next call on (the headless
server reads the same setting).

## Feedback: reports about Cutroom

When a person explains in some detail what bothers them about Cutroom itself, their agent helps first and
then asks once if it should write it down. After a yes it calls `write_feedback`, which returns the report and
sends nothing. The person posts it, as a public issue on GitHub:

- **In the chat** a card shows the whole text, with Open on GitHub, Edit, Copy and No thanks.
- **Another agent** gets the text and a link, and shows both.

The link opens the issue form of this repository (`.github/ISSUE_TEMPLATE/agent_feedback.yml`) with the fields
filled in; `src/shared/feedback.ts` makes it, and the button in the card can open nothing else. Cutroom writes
the line with the version, the system and the agent's name. It takes out the paths, email addresses and keys it
recognizes, and the `@` of names; the skill tells the agent to leave out names, files and what the footage shows. A report that is
too long for a link opens with its title, and the chat copies the text.

The skill `feedback` says when to offer a report and how to write it. Turned off in Settings > Agents > Skills,
`write_feedback` is gone too. An outside agent that has its own access to GitHub could post by itself; the skill
forbids it, and Cutroom cannot prevent it.

## Connect an agent while Cutroom is open (HTTP)

Cutroom runs an MCP server on `127.0.0.1` while it is open. Open the **Agents
page** (the plug at the foot of the right rail, Cmd+Shift+K, or Settings >
Agents > Open the Agents page). Under "Connect another agent", pick the app
(Claude Code, Codex, Cursor or another MCP app), name it and press **Make a
key**: every agent gets **a key of its own**, so you can remove access for one without
breaking the others. The page shows the exact setup with the key hidden until you
press Show; **Copy** puts it on the clipboard (the main process writes it):

- Claude Code: `claude mcp add --transport http cutroom http://127.0.0.1:<port>/mcp --header "Authorization: Bearer <key>"`
- Codex (`~/.codex/config.toml`; Codex reads the key from an environment variable):

  ```toml
  [mcp_servers.cutroom]
  url = "http://127.0.0.1:<port>/mcp"
  bearer_token_env_var = "CUTROOM_TOKEN"
  ```

  and `export CUTROOM_TOKEN="<key>"` in the terminal you start Codex from (keep
  the key out of shared or synced dotfiles).
- Cursor (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project), a server
  over HTTP:

  ```json
  { "mcpServers": { "cutroom": { "url": "http://127.0.0.1:<port>/mcp", "headers": { "Authorization": "Bearer <key>" } } } }
  ```

  and, for the open project (every project has a file: it saves itself), Cursor can start Cutroom's tools itself (it works
  with Cutroom closed too; the stdio server needs no key):

  ```json
  { "mcpServers": { "cutroom": { "command": "node", "args": ["<checkout>/bin/cutroom.mjs", "mcp", "--project", "<project file>"] } } }
  ```

  The Agents page shows both with the real address and paths. Both formats are
  tested against Cutroom's own servers (`tests/core/mcpHttp.test.ts`,
  `tests/e2e/m41.spec.ts`).
- Any other MCP app: the URL and the `Authorization: Bearer <key>` header.

The step "Ask it for an edit" turns from "Waiting for … to connect" into
**Connected** when the first request with that key arrives. "Connected agents"
lists each key with its status (connected now, or when it was last used) and a
menu to Rename it or **Remove access**: a removed key stops working at once and its
connections end.

The local `cutroom mcp --project` command uses an internal key of its own, which is
never listed, so removing access never breaks it. At most 32 keys can exist at a time.

Keys are stored in Cutroom's data folder (`agent-keys.json`, readable only by
you) and compared in constant time; the page never receives a key except when
you press Show.

- The port is chosen at random once per install and kept, so the snippets
  keep working after a restart (it changes only if the port is taken; then
  Settings and the Agents page show the new address).
- Only local connections with a key are accepted. Requests with a browser
  `Origin` header or a foreign `Host` header are refused, so a web page cannot
  drive Cutroom. A connection stays tied to the key that opened it.
- If the saved port is taken by another program when Cutroom starts, Cutroom
  moves to a new port **and switches off every agent key**, and Settings says so.
  An agent still pointed at the old address would send its key to whatever
  holds that port, and that key no longer works. Make new keys on the Agents
  page to reconnect.
- Remaining risk: a program that grabs the port while Cutroom is
  closed sees a key the next time an agent connects to it before Cutroom
  starts. That needs another program running as a different local user or
  already running as you (which could read the keys file anyway), and every key
  is switched off as soon as Cutroom finds its port taken.

## Connect an agent with Cutroom closed (stdio)

`cutroom mcp --project <file>` serves the same tools over stdio with no
window, against the project file. It needs a source checkout of Cutroom and
Node: a downloaded release does not include this command, so a release offers
HTTP only for now.

```sh
claude mcp add cutroom-trip -- node /path/to/cutroom/bin/cutroom.mjs mcp --project /path/to/Trip/Trip.cutroom
```

- It reads the project file fresh for every call and writes it atomically
  after each script (with the agent's name in the history).
- One writer per project: a lock file next to the project
  (`.Trip.cutroom.lock` for `Trip.cutroom`) names the process that may write it. It is
  created atomically (written to a private file, then hard-linked into place,
  which fails if a lock exists), and a dead holder's lock is removed only
  under a second lock after checking it is still the same stale file. The
  app holds the lock while the project is open there; the headless server
  takes it only for each write. Both check the file's version and modified
  time before writing, so nothing another program wrote is overwritten.
- Autosave keeps these rules. While the app has the project
  open it is the only writer: it autosaves under its lock, and a stdio server
  for the same project forwards every call to the app (the edit is written by
  the app's autosave a second later), so the two never write at the same time.
  With the app closed, the stdio server writes the file directly.
  If the app is opened while a headless write runs, the open waits for that
  write's lock. If anything else changes the file while the app has it open,
  autosave stops and the titlebar says "Another program changed this project
  file." with "Save as a new file…": the other program's file is never
  overwritten. A rename moves the lock with the file (the old lock is given up,
  the file moved, the new one taken) and tells stdio servers the new path; a
  server started on the old path then finds no file.
- Every write keeps the project as it was before it as a hidden backup next to
  it (`.<file>.bak`), for both writers. Opening a damaged file offers the backup
  (only a regular file, never a link; the bytes checked are the bytes restored).
- A project file moved, renamed or deleted outside Cutroom while it is open is
  never written again where it was: autosave stops with "The project file was
  moved or deleted." and "Save as a new file…".
- Opening a project another Cutroom window has open says "This project is open in
  another Cutroom window. Close it there, then open it here."
- Only a new project made in this session that never had anything in it (still
  named "Untitled" by Cutroom, no History, no copy saved) is removed when it
  closes, and only after its file is read again and matches what Cutroom last
  wrote; it goes to the Trash (never deleted), with the lock held until then. A
  project an agent edited has History, so it always stays.
- If Cutroom has the same project open, the stdio server forwards every call
  to the app instead; the edit shows up live in the app. When the project
  closes in the app (another project is opened, or the window is closed), the
  stdio server works on the file again. Version tokens carry the project's
  id, so a script read from the app is refused on the file and the agent
  reads again.
- Media follows the app's trust rules without asking: files in the
  project's `media/` folder, files elsewhere in its folder when Cutroom saved
  the project, and files you trusted before. Anything else is refused (open
  the project in Cutroom once and trust it).
- `renameProject` is refused here (see "The project's name and file").
- Captions and titles are drawn by the app's window, so `render_preview`
  and `look_at_footage` of a timeline from the headless server leave them out
  and say so. `look_at_footage` of a media file is the same as in the app.
- Undo for headless edits: they are in the project's history, but the undo
  stack lives in the app's session, so reopen and edit to change them.

## Who did what

The agent's name comes from the connection (the client name it sends when it
connects, with invisible characters removed), never from tool arguments. Each
script is one History entry under that name; its clips carry the agent chip
until you edit them. The built-in chat panel's agent is "Claude". Agents that
connect from outside (HTTP or stdio) are always marked **external** on their
chip and in toasts, and an outside client that calls itself "Claude" shows as
"Claude (external)".

## The chat panel

The chat column is open when Cutroom starts. The rail at the window's right edge
has its Chat tab (Cmd+J shows the chat and focuses its composer; Cmd+J again
hides it), Comments (Cmd+Shift+C) and History (Cmd+Y), which open next to the
chat, never instead of it; Cmd+\\ hides everything on the right but the rail.
Your choice is remembered.

The chat runs a Claude Code session through the Claude Agent SDK, and it needs
a way to reach Claude. When [Claude Code](https://code.claude.com/docs/en/setup)
is set up on this computer, the chat uses it, and Settings > Agents says "Using
this computer's Claude Code setup". Or add an
[Anthropic API key](https://platform.claude.com/settings/keys) in Settings >
Agents; a saved key is used first. You can also use a supported cloud provider (Amazon Bedrock, Google Vertex AI
or Microsoft Foundry) through the environment variables Claude Code reads for
that provider. Cutroom passes its own environment on to the session, so start
Cutroom from a terminal that has those variables set: an app started from the
Finder, the Dock or a desktop launcher does not see the variables of your
shell. Until one of these is set up, the panel shows a "Set up the chat" card
with an "Add an API key" button and links to get a key or set up Claude Code.
Usage with a key or a provider is billed to the account behind it.

The chat header's name is a picker: Claude's model for this chat (it applies
from your next message) and "Manage agents…". Codex, Gemini CLI and other
agents inside the chat are listed as coming later: today they connect over MCP
from their own apps.

- Each message carries the playhead, the range (when an In/Out range is
  marked on the ruler: `range` with timecodes and frames, and a chip
  "Range 0:04–0:09"), the selection and the open
  comments. The system prompt says that "this part" or "here" mean the range.
- **Do open comments** asks Claude, in your words ("Please do my open
  comments..."), to make each change and resolve each comment with a reply.
  It counts (and the context lists) only comments YOU wrote: not
  Claude's or another agent's notes, and never markers.
- **Chat view**: consecutive cards of the same tool fold into one
  card ("Previewed its work ×4"), closed until you open it, with a compact strip
  of thumbnails. The view sticks to the bottom only while you are at the
  bottom: scrolled up, nothing moves it, and "New messages" (or End) goes down
  and sticks again. Preview frames sit in boxes of the project's shape, and a
  contact sheet ("Looked at the footage") in a box of its own shape, so
  loading pictures never shift the view.
  Everything the panel sends for you is written in the first person.
- Messages (yours and Claude's) are shown as Markdown; links open in your
  browser only when you click them, and only http and https links.
- Tool calls show as cards: "Read the project", "Edited the timeline · N
  changes" with the changes, **Show on timeline** (selects what changed) and
  **Undo all** (the script is one undo step; it can be undone while it is the
  latest change).
- **Stop** cancels the run. Pressing Enter while Claude works keeps your text
  and says so.
- Comments that came with the project file (not written by you in this
  session) are marked as such in what Claude sees, and **Do open comments**
  first runs a planning turn that has only the read tools (`read_project`,
  `api_docs`, `look_at_footage`): Claude lists what it would do and cannot edit anything. Only
  after you press **Do them** does a turn get `run_script`.
- Agents (the chat and outside agents) cannot change or delete a comment
  someone else wrote; they resolve it with a reply (it stays in History). So
  a comment marked "from you" always has your words, and never disappears at
  an agent's hand. Agents may still edit or delete their own comments.
- **Access** is set in Settings > Agents > Access. Cutroom sets only
  the access; permissions are Claude Code's own.
  - **Project and Cutroom tools** (the default): Cutroom's tools, WebSearch,
    WebFetch and `download_to_media`. No terminal, no file tools, none of your
    own Claude Code setup. The session runs in an empty folder of its own in
    Cutroom's data folder and loads no settings files.
  - **All files and tools**: everything Claude Code can use (every built-in
    tool, your CLAUDE.md, skills and MCP servers through the user and project
    settings, and your own allow and deny rules), with the project folder as
    the working folder. Only the main process turns it on, after a native
    question ("Give Claude all files and tools?"); the page can only turn it off.
    As Claude Code's workspace trust: a project folder with its own `.claude/`,
    `.mcp.json` or CLAUDE.md is asked about once per chat ("This project folder
    has its own Claude Code settings, which can run commands. Trust it?"); its
    settings load only once trusted (kept in Cutroom's trust store, cleared by
    "Forget trusted files"). Another project open starts a new chat in its folder.
  - With Project and Cutroom tools, the SDK's whole built-in list but the web is
    refused, no other MCP server loads (`strictMcpConfig`), and a hook refuses
    anything outside the scope in every mode. The chat's in-process server is
    `cutroom_chat`.
  - Claude is told its access and mode every turn; asked for something it
    can't do with Project and Cutroom tools, it says so and points to
    Settings > Agents > Access > All files and tools.
- **Permission mode**: the composer's picker (next to the agent and
  model picker) holds the Agent SDK's own `permissionMode` values, by Claude
  Code's names: Default, Accept edits, Plan mode, Auto mode, Don't ask, Bypass
  permissions (a native warning first, once per install). Shift+Tab in the composer cycles Default, Accept edits, Plan
  mode, Auto mode. The mode is saved with each chat and shown on each of your
  turns. When Claude Code asks, its question shows as an **approval card** in
  the chat: its own sentence, the whole input (the full command, the file's
  content or diff, the path it asked about, every other key as JSON, hidden
  characters shown as ⟨U+202E⟩, the line count), and Allow once, **Always allow**
  (sends back Claude Code's own suggested rule, offered only when it suggests
  one) and Deny. Stop ends a waiting card. Cutroom adds no rules of its own;
  Cutroom's edit tools are pre-approved (edits are undoable), and Plan mode
  (also the open-comments planning turn) has no Cutroom edit tools: it has
  `read_project`, `look_at_footage`, `api_docs`, `open_skill` and `write_feedback`, which never ask.
- **download_to_media(url, filename, license?, credit?)** (chat only, never
  offered to outside agents): one file from an https link into the project's
  `media/` folder. https only (every redirect too), no names or passwords in the
  link, no local or private address (every address a name resolves to is
  checked in the connection's own lookup, on every hop); a tidied file name (no folders, no `..`, no
  hidden file) of an allowed type (video, audio, picture, glb, gltf, stl, font);
  at most 500 MB; a real `media/` folder (never a link), never written over an
  existing file or through a link (a taken name gets a number). With Project
  and Cutroom tools every download asks first ("Download arduino-uno.glb (CC BY
  4.0, 4.2 MB) into media?", Allow or Deny); with All files and tools Claude
  Code's permissions ask (or not). The link, license and credit go to
  `media/credits.json`; Media shows the credit under the file, and an export
  that uses a credited file writes "<name> credits.txt" next to the video.
- Settings picks the model from the models **your account** can use: the list comes live from the
  Claude Agent SDK (`supportedModels()`, read at app start and at most once a day, kept in Cutroom's
  data folder; offline or with no key set up, the kept list, else a built-in one). The default is
  **Default (recommended)**, Claude Code's own pick, which follows the newest model; a model you pick
  stays pinned, and if your account stops offering it the chat uses the default and says so once.
- Settings > Agents > **Default mode for new chats**: the permission mode a new chat starts in (the
  composer's modes; Bypass permissions asks its one-time warning first). Each chat still switches
  with Shift+Tab.

### Continue a chat in Claude Code

Chats are saved like any Claude Code session. The chat menu (clock icon) lists
earlier chats by their first message and date; a click resumes one, and the
panel shows its earlier messages and tool cards again (read from Claude Code's
saved transcript). The menu also has **Copy command to resume in Claude
Code**, which copies:

```sh
cd <the chat's own session folder> && claude --resume <session id>
```

The folder is the chat's empty working folder inside Cutroom's data folder
(for example `~/Library/Application Support/cutroom/chat/<random>` on macOS),
not the project folder. `claude --resume <id>` continues the
conversation (Claude remembers what it did); current Claude Code versions
find the session from other folders too. In the terminal, the Cutroom tools
are only there if you also connected Cutroom with `claude mcp add` (above).

The Claude desktop app does not list these sessions: it keeps its own index
of the sessions it started (in its data folder), and sessions started by
Cutroom do not appear there. Use `claude --resume` in a terminal.

### Shell and file tools

With All files and tools, only the main process turns the access on, after a
native question, and every approval card shows the whole input. Cutroom adds
no rules of its own on top: Claude Code's permission system (its modes and
your allow and deny rules) decides what asks, as in a terminal.

**Tip: scheduling an export.** With All files and tools, the chat loads your own Claude Code
settings, so MCP servers you connected there (a scheduling MCP server, for example) are there
too: "Export this and schedule it on Instagram and TikTok for Friday 6 pm, with a caption" works when
such a connector is set up. Cutroom does not need or ship one.

### Attachments in the chat

The composer takes reference files: the paperclip (Cmd+Shift+A), files dropped on
the chat column ("Drop to attach as a reference"), a pasted picture, or a Media
item dragged onto the composer (a reference to the project file, not a copy). Up
to five per message. They are references only: not added to Media, and outside
agents never see them. (The project's own footage Claude looks at with
`look_at_footage`.) Claude cannot play video or listen to audio, so Cutroom
prepares each file on this computer with its own ffmpeg (the one Cutroom ships or sets up; the system's until then) and sends only parts
Claude can read:

| Kind | Files | What Claude gets | Caps |
|---|---|---|---|
| Image | PNG, JPEG, WebP, HEIC, GIF (first frame) | The picture, at most 1568 px on its long side | 20 MB |
| Video | MP4, MOV, M4V, WebM | Up to 8 key frames (at shot changes, or evenly spread), at most 768 px, with their times; length, size, frame rate; shot lengths (the pacing); a transcript only with local speech-to-text | 2 GB; first 10 minutes |
| Audio | MP3, WAV, M4A, AAC, FLAC | Length and loudness over time; a transcript only with local speech-to-text | 1 GB; first 10 minutes |
| Text | TXT, MD, SRT, VTT, JSON | The text (subtitles as timed lines) | 100 KB |
| PDF | PDF | The PDF as a document block (the Agent SDK takes document blocks in a streamed user message) | 20 MB per file (size only; the page count is not checked here, and the Claude API takes up to 32 MB per request) |

Each chip's tooltip says exactly what leaves the computer. The prepared parts are
kept in Cutroom's data folder only until the message is sent or the chip is
removed (then they are part of the chat, like any message). Speech-to-text is the
same local whisper.cpp and model auto captions use (set up in the background the
first time Cutroom opens), never a speech service; until it is ready, video and audio still
send frames and timing and say there is no transcript.

## Render machines

The person can add other computers that run Cutroom's heavy jobs over SSH (Settings > Render
machines, a section of its own in the Settings window's list). A job waiting for
a machine links there from its Tasks row. Animations, Remove background, Export and Auto captions go to the
first online machine of each job type's list by themselves. The chat's Claude has three more tools:

| Tool | What it does |
|---|---|
| `list_render_machines` | Names, address, graphics chip, state (online, offline, busy), which job types use each (in order), and what waits now ("Studio PC is offline, waiting"). |
| `add_render_machine` | Name, host, user, port and an optional "run before each job" command. Cutroom ALWAYS asks the person first in its own window ("Send footage to Studio PC (user@host) for renders?"), with the host key's fingerprint the first time this computer connects. |
| `run_on_render_machine` | `clip`: an animation placeholder renders on that machine (pinned: it waits for it when it is offline or busy), or a clip with Remove background has its cut-out made there. `command` (All files and tools only): a shell command in a fresh job folder on the machine, with project `files` copied in and the named `outputs` brought back into media/. Waits up to `waitSeconds`, then returns a `job` id to keep waiting. |

Claude may use machines the person already added without asking; every job shows in Tasks as
started by Claude, with Cancel. With "Project and Cutroom tools", only Cutroom's own job types go
to a machine.

## Privacy

- `read_project` (and so every connected agent) sees absolute paths of your
  media files, which can include your user name and folder names.
- Chat panel conversations are saved by Claude Code like any session, in
  `~/.claude/projects/` (one folder per working folder), and sent to Anthropic
  (or to the cloud provider you set up) as part of using Claude.
- Agent keys are stored in Cutroom's data folder (readable only by you); treat
  them like passwords.
- Chat attachments: pictures, key frames, text, PDFs and (with local
  speech-to-text) transcripts go to Anthropic (or your cloud provider) with your message; original video
  and audio files stay on this computer. Outside agents never see attachments.

## Security notes

- Scripts run in QuickJS compiled to WebAssembly inside a worker thread:
  no Node, files, network, timers or DOM; time, memory, stack, call count
  and in-flight call limits; the worker is killed if it runs over time.
- The API refuses anything that is not a listed method; every call becomes
  a validated core command, so a script can only make changes you could make.
- Agents cannot add arbitrary media: only files Cutroom itself probed
  (imports from the project folder and derived files).
- The editor page is served from `app://cutroom` (not `file://`), and the
  media scheme answers only that origin.
