# Audio encoders inside the mediabunny extension packages

Remotion's web renderer (`@remotion/web-renderer`) depends on three extension packages of
[Mediabunny](https://github.com/Vanilagy/mediabunny). Each one contains a third-party audio encoder
compiled to WebAssembly. They are part of the app because they come with the renderer. Cutroom
renders animation clips without sound (`muted: true` in `src/renderer/anim/player.tsx`), so it
does not ask for these encoders, and it does not change them.

| npm package | Its own license | The encoder inside | The encoder's license |
|---|---|---|---|
| `@mediabunny/mp3-encoder` 1.64.0 | MPL-2.0 | LAME 3.100 (libmp3lame, built without its decoder) | GNU Library General Public License, version 2 or later (LGPL) |
| `@mediabunny/aac-encoder` 1.64.0 | MPL-2.0 | The AAC encoder of FFmpeg (libavcodec and libavutil, built with only that encoder) | GNU Lesser General Public License, version 2.1 or later |
| `@mediabunny/flac-encoder` 1.64.0 | MPL-2.0 | libFLAC | BSD 3-Clause (the "Xiph.Org" license) |

The Mozilla Public License 2.0 text of the three packages and of `mediabunny` itself is in
`THIRD-PARTY-NOTICES.txt`, and at https://mozilla.org/MPL/2.0/. Their source code, unchanged, is
in the npm packages and at https://github.com/Vanilagy/mediabunny (tag `v1.64.0`, folders
`packages/mp3-encoder`, `packages/aac-encoder`, `packages/flac-encoder`).

## Source code and how each encoder is built

Each package's `README.md` (section "Building and development") gives the exact commands that
build the encoder with Emscripten and link it to the package's small bridge file. The READMEs and
the bridge files ship in the npm packages and are in the repository above.

- **LAME 3.100.** Source: https://sourceforge.net/projects/lame/files/lame/3.100/ (project site:
  https://lame.sourceforge.io/). Bridge: `packages/mp3-encoder/src/lame-bridge.c`. The README's
  `configure` line has `--disable-decoder`, so LAME's decoding code (which has other terms) is
  not in the build. LAME asks programs that include it to say so and to link to its website:
  this app includes the LAME MP3 encoder, https://lame.sourceforge.io/.
- **FFmpeg's AAC encoder.** Source: https://github.com/FFmpeg/FFmpeg and
  https://ffmpeg.org/download.html. The README's `configure` line turns on only `avcodec` and the
  `aac` encoder, without `--enable-gpl`, so FFmpeg's LGPL terms apply. The README does not name
  the FFmpeg version. Bridge: `packages/aac-encoder/src/bridge.c`.
- **libFLAC.** Source: https://github.com/xiph/flac. The README does not name the version.
  Bridge: `packages/flac-encoder/src/bridge.c`.

## License texts

- LAME: the file `COPYING` of LAME 3.100 is the GNU Library General Public License, version 2.
  LAME's source files say "either version 2 of the License, or (at your option) any later
  version". The full text is in [GNU-Library-GPL-2.0.txt](GNU-Library-GPL-2.0.txt).
- FFmpeg: FFmpeg's `LICENSE.md` says "Most files in FFmpeg are under the GNU Lesser General
  Public License version 2.1 or later (LGPL v2.1+)." The full text is in
  [GNU-LGPL-2.1.txt](GNU-LGPL-2.1.txt).
- libFLAC: the file `COPYING.Xiph` of https://github.com/xiph/flac (read 2026-12-22):

```
Copyright (C) 2000-2009  Josh Coalson
Copyright (C) 2011-2025  Xiph.Org Foundation

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

- Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

- Neither the name of the Xiph.Org Foundation nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE FOUNDATION OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
