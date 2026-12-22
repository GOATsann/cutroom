# Native tools in Cutroom's releases

Cutroom runs a few programs of its own next to the app. On macOS they ship inside Cutroom.app
(`Contents/Resources/ffmpeg`, `whisper`, `sdrcopy`); on Linux and Windows the same kind of
programs are downloaded once, at first start, from their official releases and checked against
pinned SHA-256 hashes (`src/main/ffmpegBundle.ts`, `src/main/stt/assets.ts`).

## macOS (built by Cutroom's build-tools workflow)

Every source below is pinned by SHA-256 or by git commit in the build scripts. The exact source
archives of each tools release are published as an asset of that release: the file
`sources-mac-tools.tar.gz` of the GitHub release `tools-N` at https://github.com/GOATsann/cutroom.
The file `build/tools.json` names the tools release that an app version was built from.

| Program | What it is | License |
|---|---|---|
| `ffmpeg`, `ffprobe` | FFmpeg 9.1 (`scripts/build-ffmpeg-mac.sh --release`), built with `--enable-gpl --enable-version3` | GNU GPL version 3 or later (because of x264 and x265, and version 3 of the GPL with `--enable-version3`) |
| inside ffmpeg | x264 (commit b35605ace3dd, "stable" r3222) | GNU GPL version 2 or later |
| inside ffmpeg | x265 4.3 (8, 10 and 12 bit) | GNU GPL version 2 or later |
| inside ffmpeg | libplacebo 7.387.0 | GNU LGPL version 2.1 or later |
| inside ffmpeg | glslang 16.7.0 | BSD-3-Clause, and others listed in its LICENSE.txt |
| inside ffmpeg | zimg 3.0.6 | WTFPL |
| `libMoltenVK.dylib` | MoltenVK 1.4.2 (Vulkan on Metal), the Khronos Group's release build | Apache License 2.0 |
| `whisper-cli` | whisper.cpp release b5907 (`scripts/build-whisper-mac.sh`), with ggml | MIT (text below) |
| `cutroom-sdrcopy` | Cutroom's own Apple helper (`native/mac/cutroom-sdrcopy.swift`) | Cutroom's license |

The license texts of ffmpeg and its parts are in the app, in
`Cutroom.app/Contents/Resources/ffmpeg/licenses`.

### Changes to ffmpeg's sources

The `ffmpeg` and `ffprobe` in the macOS app are modified versions of FFmpeg 9.1. The build script
`scripts/build-ffmpeg-mac.sh` makes two source changes before compiling, and holds every
configure option:

1. FFmpeg, `libavutil/hwcontext_vulkan.c`: the name `@executable_path/libMoltenVK.dylib` is added
   in front of `libvulkan.dylib` in the list of Vulkan library names, so that the MoltenVK library
   next to the ffmpeg program is loaded first.
2. libplacebo, `src/glsl/meson.build`: `dirs: vulkan_lib_dirs` is added to the `find_library`
   call for glslang, so that the static glslang libraries are found in the build's own folder.

Nothing else is changed. Each tools release was built on the date shown on its release page.
Tools releases made with the current build script also carry these notes, with the build date, as
`MODIFICATIONS.txt` in the sources archive (next to a copy of the script) and in the app's
`ffmpeg/licenses` folder.

## Linux and Windows (downloaded at first start)

| Program | Source | License |
|---|---|---|
| `ffmpeg`, `ffprobe` | BtbN's FFmpeg-Builds, GPL build of the 9.1 branch (`autobuild-2026-11-30-12-45`) | GNU GPL version 3 or later; the sources are listed in that build's release |
| `whisper-cli` and its libraries | whisper.cpp's official release b5907 archives | MIT (text below) |

The Linux and Windows packages contain neither program. The person's computer downloads them from
the publishers above.

## whisper.cpp's license

The file `LICENSE` of whisper.cpp release b5907
(https://github.com/ggml-org/whisper.cpp/blob/b5907/LICENSE), which also covers the ggml code
built into `whisper-cli`:

> MIT License
>
> Copyright (c) 2023-2026 The ggml authors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

Tools releases made with the current build script also carry this file next to the program
(`Contents/Resources/whisper/licenses/whisper.cpp-LICENSE`). The speech models that whisper-cli
reads are described in `speech-models.md`.

## The Claude Agent SDK's command

Cutroom's chat runs Claude through `@anthropic-ai/claude-agent-sdk`, which ships a native `claude`
command for each system (`node_modules/@anthropic-ai/claude-agent-sdk-<system>`, unpacked from
app.asar). The SDK and the command are Anthropic's proprietary software. They ship unmodified, and
Cutroom's Apache License does not cover them: see `claude-agent-sdk.md`.

## Electron and Chromium

electron-builder puts Electron's `LICENSE.electron.txt` and Chromium's `LICENSES.chromium.html`
next to the app on every system.
