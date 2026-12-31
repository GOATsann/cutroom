# Cutroom

Cutroom is an open-source desktop video editor that you share with an AI agent. You cut on a
normal timeline: tracks, trims, keyframes, captions, color, audio, export. An agent (the built-in
Claude chat, or any agent that speaks MCP) reads the same project and edits it while you watch.
Every change is recorded with who made it, so you can undo an agent's work in one step, ask it for
a separate version to accept or reject, or leave comments on the timeline for it to work through.
Your footage stays on your computer.

![The Cutroom editor: media list, preview with a caption, clip tools and a timeline with captions, two video tracks and audio](docs/images/editor.jpg)

![The chat panel beside the editor: Claude brightened the intro and added auto captions, with Show on timeline and Undo all under each edit](docs/images/chat.jpg)

![Keyframes: a picture-in-picture clip with keyframes on its position, and the Transform panel with easing](docs/images/keyframes.jpg)

Footage: Tears of Steel, (CC) Blender Foundation, mango.blender.org, CC BY 3.0.

## Status

Cutroom is early (0.x). Project files and the agent API can still change between versions.

**Downloads:** there are no downloads yet. The first release is being prepared. Until then,
[build it from source](#build-from-source).

**Platforms:** tested on macOS and Linux. Available on Windows, but not tested there.

## Features

### Projects

- Cutroom opens on Home: start a new project with a size (Auto, 9:16, 16:9, 1:1 or 4:5), open
  one, or pick a recent one. Folders group projects into series.
- A project is one `<Name>.cutroom` file with a `media/` folder beside it. It saves itself; there
  is no Save step. Cutroom keeps one backup of the file.
- Any project can become a template (`.cutroom-template`) with house styles and notes for the
  agent. Caption styles, text animations and export settings can be saved as presets.
- Cutroom reads a media file only after you picked it, dropped it on the window or confirmed it.
  Files outside the project's folder are asked about once, with their real paths.

### Editing

- Four kinds of track: video, audio, captions and text.
- Move, trim, split, ripple delete, slip, duplicate, copy and paste, reorder, snapping, an In/Out
  range, J/K/L playback and full-screen video.
- Adjustments on a range of a clip (color, volume, opacity) without splitting it.
- Transform, crop, canvas, color filters and Adjust, freeze frame, reverse, replace media, and
  separate audio that stays linked to its video.
- Speed from 0.1x to 100x, and speed curves with presets.
- Keyframes on position, scale, rotation, crop, opacity, color values, volume and mask values,
  with four easings. Presets: picture in picture, punch in, push in, Ken Burns and scroll.
- Masks (rectangle, ellipse, line, mirror, heart, star), borders, round corners, drop shadows and
  chroma key.
- Remove background, run on your computer.
- Transitions: crossfade, fades, and nine effects (whip, flash, zoom in, zoom out, slide, push,
  dip, blur, glitch). Seamless loop.
- Up to 40 independent timelines in one project, each with its own undo.
- Undo and redo, and a History panel that shows each change and who made it.
- Comments on a point or a range of a clip. They follow the clip and can be resolved with a
  reply. Colored markers.

### Text and captions

- Titles, captions, shapes and counters, with text animations (in, out and loop).
- Auto captions from speech, made on your computer with whisper.cpp. Two model sizes, word
  timing, and rules for filler words, censoring and numbers. Two optional rules, "Write in Latin
  letters" and "Expand acronyms", send the caption words to Claude.

### Audio

- 26 bundled sound effects (CC0), auto ducking, bleeps and Enhance voice.
- Beat and drop detection with markers, and Cut to the beat.
- Sync by audio: line up several cameras and microphones that recorded the same moment.
- Loudness normalized at export to -14 or -16 LUFS.

### Animation clips

- Motion graphics written as code (Remotion components, with three.js) by the agent, rendered on
  your computer and placed on the timeline like any clip. See [Licence](#licence) for Remotion's
  own terms.

### HDR and photos

- HDR clips play through a standard-range preview copy. Export in SDR (H.264) or HDR (HEVC Main
  10, HLG, BT.2020).
- On macOS an SDR export converts only the parts of each HDR clip that the timeline shows, at the
  size it shows them, and keeps the converted copies (up to 8 GB) so that the next export of the
  same footage starts sooner.
- HEIC and HEIF photos are converted for display.

### Checks

- Safe zones for Instagram Reels, TikTok and YouTube Shorts on 9:16 projects.
- A pacing check: flash frames, gaps, text too short to read, cuts near a beat, repeated shots,
  cuts in the middle of a word and audio pops.
- A "covers the subject" check that warns when text or a picture covers a face.

### Export

- MP4 with a choice of aspect ratio (project, 9:16, 3:4, 4:5, 1:1, 16:9), resolution (project,
  1080p, 1440p, 2160p), 24 to 60 fps and three qualities.
- Captions burned into the picture, as an `.srt` file, both, or off.
- Several timelines in one go.
- Cutroom picks the encoder for an SDR export on each computer. On Linux and Windows, Medium and
  Small use the graphics card's encoder (NVIDIA, AMD or Intel) when a short trial encode shows that
  it works there, and libx264 otherwise. An NVIDIA card needs driver 610 or newer for this. High,
  and every quality on macOS, uses libx264. Only NVIDIA cards were tested. If the graphics card's encoder fails during an
  export, the export finishes with libx264. "Encoder: Best quality (slower)" in the Export dialog
  uses the slower libx264 setting, which writes the smallest file.
- On a computer with 12 or more processor threads, or with a working graphics card encoder, parts
  of an SDR export are encoded side by side. How many depends on the processor, the free memory
  and the encoder. The exported video looks the same either way.

### Render machines

- Heavy jobs (animations, remove background, export, auto captions) can run on another computer
  you can reach with SSH: a desktop with a GPU at home, or a rented cloud GPU.
- Cutroom uses your own `ssh`, `~/.ssh/config` and key agent. It never stores a password or a key,
  and it asks before footage goes to a new machine.
- Add a machine in Settings > Render machines. Cutroom installs a small worker there
  (`~/.cutroom-worker`, no sudo, every download checked against a fixed SHA-256) and finds out
  what the machine's GPU can do. Up to 20 machines.

## Agents

An agent reads your project and edits it through the same commands you use. Its edits land on the
timeline under its own name, one undo step per script. An agent can also work on a separate
version of a timeline that you accept or reject.

- **Built-in chat.** The chat is Claude, through Anthropic's Claude Agent SDK. It works with either
  of these: [Claude Code](https://code.claude.com/docs/en/setup) set up on your computer, which
  Cutroom finds by itself, or an [Anthropic API key](https://platform.claude.com/settings/keys)
  that you add in Settings > Agents. A supported cloud provider works through the environment.
  Each message carries the playhead, the selection and the open comments. Tool calls show as cards
  with Show on timeline and Undo all. You choose how much the chat may touch: "Project and Cutroom
  tools" or "All files and tools".
- **Other agents, while the app is open.** Cutroom has an MCP server on `127.0.0.1` with one key
  per agent. Settings > Agents shows the command to connect.
- **Other agents, with the app closed.** `node bin/cutroom.mjs mcp --project <file>` serves the
  tools over stdio from a source checkout.
- **Skills.** Agents open know-how before a job: how to plan an edit, find the good moments, cut, edit
  to music and make a cover. These come from the public
  [video-skills](https://github.com/GOATsann/video-skills), which work with any editing tool.
  Settings > Agents > Skills turns each one off.
- **How agents edit.** Agents write short JavaScript against a typed Cutroom API. The scripts run
  in a QuickJS sandbox with no file or network access.

How to connect, the tools, the API and example scripts are in [docs/AGENTS.md](docs/AGENTS.md).

## Limits

- The macOS builds will not be signed or notarized by Apple at first, so macOS asks before the
  first start. The Windows installer is built but has never been run, and it is not signed.
- There is no automatic update. Cutroom tells you when a new version is out and you download it.
- The chat needs Claude Code on your computer, an Anthropic API key or a cloud provider. What you
  send in the chat goes to Anthropic (or to that provider). See [docs/PRIVACY.md](docs/PRIVACY.md).
- The stdio MCP command needs a source checkout and Node. With the app closed it cannot make
  captions, animations, cut-outs or templates, cannot rename projects, and leaves text out of
  preview renders.
- Chroma key is left out of HDR exports. HDR exports do not run on a render machine.
- Remove background plays forward only, at one speed up to 4x. Animation clips cannot be reversed
  or given a speed curve. Audio is muted above 4x speed.
- A project file can be at most 32 MB. An export can be at most 8192 pixels on a side.
- Safe zones work on 9:16 projects only. The subject check finds faces only.
- Render machines use the GPU on NVIDIA cards only (driver 580 or newer). AMD and Intel cards
  fall back to the CPU.
- First use downloads tools and models: Cutroom's ffmpeg on Linux and Windows (60 to 200 MB), a
  speech model (about 490 or 570 MB) and the remove-background model (55 MB).

## Build from source

You need:

- **Node.js 22.12 or newer** and npm.
- **git**.
- **ffmpeg and ffprobe on your PATH.** macOS: `brew install ffmpeg`. Debian or Ubuntu:
  `sudo apt install ffmpeg`. Windows: install an ffmpeg build and add its `bin` folder to PATH.

```sh
git clone https://github.com/GOATsann/cutroom.git
cd cutroom
npm install        # also downloads Electron, about 100 MB
npm run dev        # development, with live reload
```

Or run the production build:

```sh
npm run build      # production build into out/
npm start          # run it
```

`npm link` (once) gives you a `cutroom` command that builds when the source changed and opens the
app. `cutroom --dev` runs development mode.

`npm run dist` makes the installers for the system you are on (`npm run dist:dir` makes only the
app folder). [docs/RELEASE.md](docs/RELEASE.md) explains how releases are built.

### Linux: Ubuntu 23.10 and later

Ubuntu 23.10 and later do not let an app use Chromium's sandbox unless its sandbox helper belongs
to root. Without this step, `npm start`, `npm run dev` and the end-to-end tests stop at start with
a message about the sandbox. Run this once after every `npm install` or `npm ci`:

```sh
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

If you cannot use sudo, you can turn the sandbox off for development and tests only:

```sh
ELECTRON_DISABLE_SANDBOX=1 npm start
ELECTRON_DISABLE_SANDBOX=1 npm run e2e
```

Think twice before you do. This turns Chromium's sandbox off for everything Cutroom shows and
reads, including previews and media files. A bug in Chromium or in a file decoder that a crafted
file triggers would then run with all your account's rights. Do not open files you do not trust
this way.

### macOS notes

- For HDR footage Cutroom uses an ffmpeg of its own with libplacebo. From source, build it once
  with `scripts/build-ffmpeg-mac.sh` (about ten minutes). It needs Xcode's command line tools and
  `brew install cmake meson ninja pkgconf x264 x265 zimg vulkan-headers`. Without it, HDR clips
  use the ffmpeg on your PATH.
- Preview copies of HDR clips are made by a small Swift helper
  (`native/mac/cutroom-sdrcopy.swift`). Cutroom compiles it with `swiftc` the first time it
  starts, so Xcode or its command line tools must be installed.
- `npm run dev` and `npm start` show "Electron" as the name in the menu bar. The `cutroom`
  command runs inside a local `Cutroom.app`, so the menu bar and Dock say Cutroom.

### Other notes

- On Linux and Windows, Cutroom downloads its own pinned ffmpeg build the first time it needs
  one. Until then it uses the ffmpeg on your PATH. HEIC photos need ffmpeg 7.1 or newer (or
  libheif); Ubuntu 24.04 ships 6.1.
- The environment variables `CUTROOM_FFMPEG` and `CUTROOM_FFPROBE` point Cutroom at a specific
  binary. They work in a source build only.
- The repository's `.npmrc` turns on `legacy-peer-deps`, because npm 10.9 fails on Vitest's
  optional browser peers. Every peer Cutroom needs is a direct dependency.
- A source build never checks for updates.

## Tests

```sh
npm test           # unit tests (Vitest). Makes its small test media first.
npm run typecheck  # TypeScript check
npm run api-docs   # regenerate the agent API reference from src/api/types.ts
npm run e2e        # builds the app twice (normal and test build) and runs the Electron tests (Playwright)
npm run e2e:shots  # the same, and saves screenshots in screenshots/
```

- The unit tests use the ffmpeg on your PATH. The HEIC conversion tests need ffmpeg 7.1 or
  newer and are skipped on an older one. A few tests run on macOS only, and tests that need a real
  model are skipped when the model is not in the test cache.
- On a Mac, the HDR and HEIC tests also need an ffmpeg with `libplacebo` and `zscale`. Homebrew's
  `ffmpeg` has neither, so these tests fail with it. Build Cutroom's own with
  `scripts/build-ffmpeg-mac.sh` (see above) and put its folder first on your PATH for the tests.
- The end-to-end tests need a display. On a Linux machine without one, run
  `xvfb-run -a npm run e2e`. On Ubuntu 23.10 and later they also need the sandbox step above.
- The first test run (unit or end-to-end) needs the network. It downloads the whisper.cpp
  command and a small
  speech model (about 100 MB) into a cache outside the repository: `~/.cache/cutroom-tests` on
  Linux and `~/Library/Caches/cutroom-tests` on macOS. Set `CUTROOM_TEST_STT_DIR` to move it. On
  macOS the command is built once, which needs `cmake` and Xcode's command line tools.
- The chat's tests use a scripted stand-in for the Claude Agent SDK, so they never call a model
  and need no key.
- `npm run e2e:shots` sets its variable in POSIX shell syntax, so it does not run in Windows
  `cmd`.

[docs/TESTS.md](docs/TESTS.md) maps each feature to its tests and says what belongs in a unit
test. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest of what a contributor needs.

## Keyboard

| Key | Action |
| --- | --- |
| Space | Play or pause |
| J / K / L | Play backward, stop, play forward |
| S | Split at the playhead |
| B | Split tool |
| Delete / Backspace | Delete the selected clip |
| Left / Right | Step one frame (Shift: one second) |
| C | Write a comment |
| M | Add a marker |
| Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z | Undo, redo |
| Cmd/Ctrl+J | Open the chat |
| Cmd/Ctrl+, | Settings |
| ? | The full list of keyboard shortcuts |

The list in the app is drawn from the table the keys are read from
(`src/renderer/src/shortcuts.ts`), so it is the complete and current one.

## Source layout

```
src/core/       The timeline core: project model, commands, undo and redo, keyframes, checks. Pure TypeScript, no UI.
src/api/        The typed Cutroom API that agents' scripts call, and its generated reference.
src/sandbox/    The QuickJS sandbox that runs agents' scripts in a worker.
src/agent/      The MCP server (HTTP and stdio), its tools, agent keys and the built-in chat.
src/cli/        The `cutroom mcp` command (MCP over stdio, no window).
src/main/       The Electron main process: project files, media access, ffmpeg, export, captions, render machines, updates.
src/preload/    The small bridge the interface uses to reach the main process.
src/renderer/   The editor interface (React), the preview and the animation page.
src/shared/     Types and constants used by both the main process and the interface.
src/worker/     The worker that Cutroom installs on a render machine.
native/         The macOS Swift helper for HDR preview copies.
bin/            The `cutroom` command for a source checkout.
scripts/        Build, packaging, fixture and release scripts.
build/          Packaging inputs: entitlements, Linux install steps, the pinned macOS tools.
resources/      Icons, brand files and the bundled sound effects.
tests/core/     Unit tests (Vitest).
tests/e2e/      End-to-end tests (Playwright driving Electron).
docs/           AGENTS, DESIGN, INSTALL, PRIVACY, RELEASE, TESTS and WORDING.
LICENSES/       Notes and licence texts for third-party parts.
```

The interface follows the design system in [docs/DESIGN.md](docs/DESIGN.md), and its wording
follows [docs/WORDING.md](docs/WORDING.md).

## Updates and privacy

A released Cutroom checks for a new version at most once a day. The check sends the Cutroom
version, the system (mac, linux or windows) and the processor type (arm64 or x64). You can turn it off in Settings > General > Check for updates. A build from source never
checks.

Editing happens on your computer. What you send in the chat goes to Anthropic, and so do the
caption words when you turn on one of the two caption rules that use Claude. At start, Cutroom
also runs the Claude Code program for a moment to read the list of chat models, with no message
and nothing from a project.
[docs/PRIVACY.md](docs/PRIVACY.md) lists everything Cutroom sends and downloads.

## Roadmap

- Signed and notarized macOS builds, and a tested Windows build.
- The stdio MCP command inside released builds.
- **Publish:** post or schedule an export to Instagram, TikTok and YouTube from Cutroom. Today,
  with "All files and tools" access, the chat can use a scheduling MCP server you have set up
  yourself (see [docs/AGENTS.md](docs/AGENTS.md)).
- HDR exports on a render machine.
- AMD and Intel GPUs on render machines.
- Cloud rendering for animation clips that splits one animation across many machines.

## Contributing and security

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[code of conduct](CODE_OF_CONDUCT.md). To report a security problem, follow
[SECURITY.md](SECURITY.md) and do not open a public issue. Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## Licence

Cutroom's own code is open source under the [Apache License 2.0](LICENSE).

**Remotion is not covered by that licence.** Cutroom uses [Remotion](https://www.remotion.dev/)
to make animation clips, and Remotion ships inside the app. Remotion is source-available, not
open source, and has its own licence. Some companies need a Remotion company licence. If you use
Cutroom at work or in an organization, check Remotion's terms before you use animation clips:
<https://www.remotion.dev/docs/license>. See also [LICENSES/remotion.md](LICENSES/remotion.md).

Other third-party tools, models and assets keep their own licences. They are listed in
[LICENSES/](LICENSES/) and [NOTICE](NOTICE). The ffmpeg inside the macOS app is under the GPL,
version 3 or later; [LICENSES/native-tools.md](LICENSES/native-tools.md) says where its source is.

Cutroom is an independent project, not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic.
