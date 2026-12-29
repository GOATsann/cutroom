# Cutroom's tests

Two suites:

- **Unit** (`npm test`, Vitest): `tests/core/*.test.ts`. The core (commands, validation, ranges,
  time), the agent API and sandbox, the main process's file and media logic (project files,
  autosave, trust, preview copies, export plans, tone mapping), and pure renderer logic (layout,
  the clip bar, the ruler, wording). No window. About a minute.
- **End to end** (`npm run e2e`, Playwright driving the built Electron app): `tests/e2e/*.spec.ts`.
  What a person sees and does, and what needs a real window, real decoding or a real export. One
  test at a time (`workers: 1`), so timing and pixel checks are stable.

A rule of thumb for new tests: if it can be checked without a window (a command, a message, a
calculation, a file format), it is a unit test. An end-to-end test is for what only the app can show:
layout, focus, the preview's pixels, exports, menus, dialogs, agents connecting.

## Running them

- `npm test`: unit tests. It first makes the small generated test clips in `tests/fixtures`
  (git-ignored) when they are missing; `npm run fixtures` makes them by hand. An end-to-end run
  makes them by itself too. `npx vitest run tests/core/timeline.test.ts` runs one file.
- `npm run typecheck`: the TypeScript check.
- `npm run e2e`: builds both bundles (normal and e2e), then runs every end-to-end test.
- `npx playwright test tests/e2e/m4.spec.ts`: one spec (after a build).
- `npm run e2e:shots`: the same run, and it saves review screenshots in `screenshots/`
  (overwritten by name, git-ignored). The normal run takes none.
- The chat never calls the real model: `launch()` sets `CUTROOM_CHAT_MOCK=1`. Only
  `realchat.spec.ts` uses the real model, and only when `tests/e2e/tmp/REAL_CHAT` exists.

## Disk

Every end-to-end test cleans up after itself (`tests/e2e/helpers.ts`, the `test` it exports):

- After each test, any app it left running is stopped (SIGKILL), the runner waits until no process
  works in `tests/e2e/tmp` any more (every tool Cutroom runs is under a watchdog that stops it with
  the app), and everything in `tests/e2e/tmp` is deleted: the test's user-data folders (with the
  preview copies, fonts, keys and the test trash), the projects and media it made. The delete is
  asynchronous and bounded (`tests/e2e/cleanup.ts`): it is tried again for up to 10 s while the
  killed app's helper processes write their last files. A file that cannot be deleted or comes back
  fails that test, by name.
- Exports and traces go to Playwright's output folder, which is kept only for failed tests
  (`preserveOutput: 'failures-only'`).
- After the run, `tests/e2e/global-teardown.ts` fails the run if `tests/e2e/tmp` is not empty.
- Unit tests make their folders with `mkdtemp` under the system temp folder and delete them;
  `tests/core/global-setup.ts` fails the run if a `cutroom-*` folder made during the run is left.
- Generated media is as small as the check allows: the 8 s 720p test video and its 320x180 twin,
  160x90 long footage, 480x270 HDR clips.

## Writing an end-to-end test

- **Start the app with `launch()`** from `tests/e2e/helpers.ts`. Every app a test starts (the test
  build, a second copy, the headless `cutroom mcp`) gets its environment from `appEnv()` there: its
  own data folder, the speech-to-text test cache offline, the chat mock, a window that takes no
  focus. No spec builds an environment of its own.
- **Home.** Cutroom opens on Home, but most specs want a project: `appEnv()` sets
  `CUTROOM_SKIP_HOME=1` (read by unpackaged builds only), so they start in a new project. A spec
  that tests Home passes `home: true` to `launch()`.
- **Compare the preview with an export through the same path.** The window draws in the display's
  colors, so a screenshot of the preview depends on the screen. `exportAsPreviewed()` in
  `helpers.ts` opens the exported file as a project of its own in the running app and captures its
  preview at the same frames. Both pictures went through the same renderer, window and display, so
  what differs comes from the export. What the file itself holds (codec, tags, frame numbers) is
  read with ffprobe and ffmpeg, in unit tests where possible.
- **A test window never goes full screen** on the computer's screen (`CUTROOM_TEST_INACTIVE=1`): the
  page's request to the main process is noted and checked instead.

## Never block the worker

A test worker that is busy in one long synchronous call cannot run Playwright's timeout, so a stuck
test would hang the whole run instead of failing after 180 s. The rules, checked from the specs'
source by `tests/core/e2e-hygiene.test.ts`:

- No synchronous delete that retries (`rmSync` with `maxRetries`): Node sleeps on the thread between
  tries. Use `removeAll` from `cleanup.ts`.
- Every `spawnSync` or `execFileSync` has a `timeout` of at most 2 minutes (under the test timeout).
  Anything that may take longer uses `run()` from `helpers.ts`, which does not block.
- No personal paths in tracked files (the same test checks this).

## Coverage map

Names are files in `tests/e2e/` (ending `.spec.ts`) and `tests/core/` (ending `.test.ts`), written
without the ending. A file name's prefix (`m15`, `r3` and so on) only groups files that were written
together; it has no other meaning.

### Editing

| Feature | End to end | Unit |
|---|---|---|
| Tracks: add, rename, reorder, delete | smoke, review2 | tracks, editor |
| Import and Media, dropping on the timeline, stills, HEIC photos | smoke, feedback1, round2, review2, r3-heic | placement, r3-heic, filmstrip-timing |
| Media: selecting several files, removing them from the project, adding or dragging several, Select unused media | basics | basics-media |
| Playhead, seeking, scrubbing, J/K/L, full-screen video, the shortcuts list | smoke, seek, m15, m61b | timeline, ruler, m61-shortcuts |
| Split, trim, move, snapping, selection, copy and paste | smoke, feedback1, m15, m41, round3 | editor, timeline, m15-selection, feedback-m25 |
| Ripple delete, closing empty time, slip, replace | m15, m3, m41 | m15-ripple, m3-replace, m41 |
| Insert on drop and reorder | m61b, m61c | m61-drop-insert, m61-reorder |
| Speed, speed curves, reverse, freeze frame | m15, r1-speed | m15-speed, m15-reverse-proxy, r1-speed, r1-speed-export |
| Audio: volume, fades, mute, solo, separate audio, waveforms | m15, m3, feedback-m25 | m15-audio, linked-sound |
| Audio kit: sound effects, ducking, bleeps, Enhance voice, beats and drops, loudness | r1-audio, r3-sfx-drops | r1-audio, r1-audio-api, r3-sfx-drops |
| Sync by audio | sync-sound | basics |
| Transform, crop, canvas, editing in the preview | m15, m41, m42 | m15-frame, placement |
| Color: filters and Adjust | m15, m4 | m15-adjust, m5-color-convention |
| Transitions: crossfades, fades, transition effects, seamless loop | m15, m31, m3, r2-text | m15-transition, m31-crossfade-sweep, m15-review2, r2-transitions |
| Ranges and adjustments | m4, m41, terms | m4-ranges, m4-range-export |
| Keyframes and animation presets | m5 | m5-keyframes, m5-keyframe-edits, m5-keyframe-export |
| Masks, border, shadow, chroma key | r2-masks | r2-masks |
| Remove background | r3-remove-bg | r3-remove-bg |
| Text: styles, text animations, counters, shapes | m15, round2, r2-text | m15-textstyle, r2-text |
| Auto captions and speech-to-text | m6 | m6-captions, m6-agent-captions, m6-review, m6-final, m6-whisper, m6-measure, stt-check |
| Animation clips and the Tasks panel | r1-animation | r1-animation, r3-wait-animation |
| Timelines and proposals | r2-timelines | r2-timelines, r2-timelines-api, r2-joins, r3-timeline-views |
| Timeline tabs: selecting several, Duplicate and Delete as one undo step | basics | basics-tabs |
| Comments and markers: point and range, edit in place, panels by timeline, Filter menus | smoke, m3, r3-note-edit, r3-range-comments, r3-panel-scope, r3-chat | comments, r3-note-edit, r3-range-notes, r3-panel-scope |
| Safe zones | r3-safe-zones | r3-safe-zones |
| Editing checks: covers a face, pacing | r3-subject-pacing | r3-subject-check, r3-pacing-check |

### Projects, export and the window

| Feature | End to end | Unit |
|---|---|---|
| Home: new project sizes, recent projects, folders, Move to Trash, a picture for every project | r3-home, basics | r3-home, r3-join, basics-home-thumbs |
| Project files: autosave, backup, rename, lock, closing and quitting | m44, close, smoke, round2 | m44, projectFiles, projectLock, round2, m3-projects-folder |
| Project settings: size, frame rate, the titlebar chip | m41, m42 | m41, m42 |
| Templates and presets | r3-templates | r3-templates, r3-join, settings |
| Export: options, progress, in the background, matching the preview | m15, m42, review2, m4 | m15-export, m41-export-frames, m15-review-fixes |
| Export speed: the encoder picked on each computer and the fallback in the middle of an export, segments side by side (limits, cancel, timeouts), a parallel export against the serial one (the same pieces give the same file, other pieces a picture that looks the same), the kept copies of HDR clips, the Encoder row of the Export dialog | export-encoder | export-encoder, export-at-once, export-parallel, export-hdr-copies |
| Export size (aspect ratio, resolution, the upscale check) and several timelines | r3-export-size, r3-export-ui, r2-timelines | r3-export-size, r3-export-timelines |
| HDR: preview copies, SDR and HDR export, the bundled ffmpeg | m61, m43 | m61-sdr-preview, m61-hdr-export, m61-apple-copy, m61-apple-export, m61-ffmpeg-bundle, m43-hdr, m43-review |
| Long timelines: following the playhead, many clips | m43 | m43-timeline |
| Layout: rail, panes, dividers, the tool sheet's divider | m3, feedback-m25, r3-pane-dividers, r3-layout-split | m3-layout, r3-pane-dividers, r3-sheet-split |
| Clip bar and tool sheets | m3, m31, m41 | m31-polish, m41-review-ui, m41-review |
| Settings window | r3-settings | settings |
| Toasts | feedback1, feedback-m25, m41 | m41-review-ui |
| Design: themes, fonts, every surface dark and light | design | tokens |
| Wording: terms, plain tooltips, no internal words | terms, m31 | m31-polish |

### Agents, security and releases

| Feature | End to end | Unit |
|---|---|---|
| The built-in chat (mocked): cards, undo, stop, attachments, chat names, the last chat per project | chat, m3, feedback-m25, r3-chat-projects | chat, agentService, m3-attachments, lastChat, r3-chat-models |
| Chat access, permission modes, approval cards, download_to_media | r3-chat | r3-chat |
| look_at_footage: contact sheets and single frames of a file or a timeline (the right frame, HDR, turned, uneven frame rate, one frame, sound only, missing, kept pictures, cancel, sizes); the cuts of a timeline (a row of frames for each cut, the file times either side, unfinished sentences, loud sound cut hard, more cuts than one call shows, a long timeline, many tracks, the time limit, cancel) | chat | look-footage |
| MCP over HTTP and stdio (started from any folder, only its messages on standard output), keys per agent, the Agents page | agents, m3, m41, basics | mcpHttp, m3-agent-keys, api, basics-stdio |
| The API and the script sandbox | agents | api, sandbox, validate |
| Feedback: the report's text and what is taken out, the link to the issue form, write_feedback for the chat and outside agents, its switch, the card | chat, agents | feedback |
| Skills: the loader, what open_skill may return, the off switch, plan mode, the chat card, Settings > Agents > Skills, copying the video skills in | chat, agents | skills |
| Media jobs for agents | agents | mediaJobs, mediaOps |
| Render machines | r4-render | r4-render |
| Security: file trust, the app origin, the production build | security, m3 | mediaAccess, appOrigin, fileHost |
| Updates | rel-updates | rel-updates |
| Packaging: what a release contains | | rel-packaging |
| Test hygiene | | e2e-hygiene |

`api.test.ts` also runs every example in the API reference and fails when
`src/api/apiDocs.generated.ts` is out of date (`npm run api-docs` regenerates it).

## What a clean machine needs, and what it skips

**Needs**

- Node and the npm packages (see the README), and `ffmpeg` and `ffprobe` on the PATH. Many unit
  tests render a few seconds of media with ffmpeg; without it they skip. The HEIC conversion tests
  need an ffmpeg that reads tiled HEIC files (7.1 or newer) and skip on an older one.
- For end-to-end tests: a display. On a Linux machine without one, run them under `xvfb-run`. The
  README explains the Chromium sandbox on recent Ubuntu versions.
- Network on the first run. `m6-whisper.test.ts` and the end-to-end setup get whisper.cpp and the
  **tiny.en** speech model (78 MB) ready once in a cache folder outside the repository:
  `~/Library/Caches/cutroom-tests` on macOS, `~/.cache/cutroom-tests` elsewhere
  (`CUTROOM_TEST_STT_DIR` moves the speech part). On macOS the whisper.cpp command is built once
  from pinned source, which needs cmake and the Xcode Command Line Tools. `r3-remove-bg.spec.ts`
  downloads the pinned Remove background files into the same cache (checked against their
  SHA-256). After that, every app the tests start uses the cache offline and downloads nothing.

**The speech tests use recorded clips.** `tests/fixtures/speech-*.flac` are short test sentences
read by an open text-to-speech voice, so the tests need no speech command on the machine. Their
source and license are in [LICENSES/test-media.md](../LICENSES/test-media.md), with the portrait
used by the face check and the HEIC test pictures. `tests/core/m6-talk-words.json` and
`m6-talk-whisper.json` hold a scripted test talk as the speech model heard it; a name in it is a
stand-in.

**Skips by themselves**

| Tests | Run only when |
|---|---|
| `m61-apple-copy`, `m61-apple-export` | macOS with `swiftc` (Apple's HDR to SDR engine) |
| `stt-check` | macOS or Linux (file permissions) |
| The cases of `export-at-once` that run a stand-in for ffmpeg (a script) | macOS or Linux |
| `m6-measure` | `CUTROOM_MEASURE_CLIP` and `CUTROOM_MEASURE_TRUTH` name a clip with known word times |
| The real MODNet case in `r3-remove-bg.test.ts` | `CUTROOM_TEST_MODNET` names the model file, or it is at `cutroom-tests/removebg/modnet.onnx` in the cache folder |
| The real face model case in `r3-subject-check.test.ts`, and `r3-subject-pacing.spec.ts` | `CUTROOM_TEST_FACE_MODEL` names the model file, or it is at `cutroom-tests/subject/ultraface-rfb-320.onnx` in the cache folder. No test downloads it: the pinned address and hash are in `src/main/subject/assets.ts` |
| The heavier ffmpeg cases (animation alpha, masks, transitions, remove background) | ffmpeg is found and `CUTROOM_QUICK_TESTS=1` is not set |
| `r4-render.spec.ts` | `ssh localhost` works with a key and no password |
| The HEIC conversion cases in `r3-heic.test.ts` | ffmpeg is 7.1 or newer (Ubuntu 24.04 ships 6.1), or another HEIC decoder is installed |
| `realchat.spec.ts` | `tests/e2e/tmp/REAL_CHAT` exists (it calls the real model) |

A skipped test is reported as skipped, never as passed. On a clean Linux machine with ffmpeg, the
unit suite skips only the macOS tests, `m6-measure`, the real-model cases and, with an ffmpeg older
than 7.1, the HEIC conversion cases.
