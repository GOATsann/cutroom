# The "covers the subject" check: the face model

The check downloads its model on first use into Cutroom's data folder
(`subjects/<version>/`). It is not in the installer or in this repository. It is pinned by address,
size and SHA-256 in `src/main/subject/assets.ts` and checked before it is used. It runs on the same
onnxruntime-web files as Remove background (MIT; see `remove-background.md`), kept once in that
feature's folder.

## UltraFace (the face model): MIT License

- What: "Ultra-Light-Fast-Generic-Face-Detector-1MB" by Linzaer, its `version-RFB-320` model
  (320 x 240 input, boxes already decoded), in ONNX.
- File: `models/onnx/version-RFB-320.onnx` of https://github.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB
  at commit `dffdddda9794a50607cba8f318507a28c1c27cab`
  (https://raw.githubusercontent.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB/dffdddda9794a50607cba8f318507a28c1c27cab/models/onnx/version-RFB-320.onnx),
  1,270,727 bytes, SHA-256 `34cd7e60aeff28744c657de7a3dc64e872d506741de66987f3426f2b79f88017`
  (computed on the downloaded file, 2026-12-21; the repository's git blob id is
  `a5e23096986e29ffbd2e113288050b1a91d76551`).
- License: the repository's `LICENSE` file (GitHub reports it as MIT, `spdx_id: MIT`), which reads:

  > MIT License
  >
  > Copyright (c) 2019 linzai
  >
  > Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
  > associated documentation files (the "Software"), to deal in the Software without restriction,
  > including without limitation the rights to use, copy, modify, merge, publish, distribute,
  > sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
  > furnished to do so, subject to the following conditions:
  >
  > The above copyright notice and this permission notice shall be included in all copies or
  > substantial portions of the Software.
  >
  > THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
  > NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
  > NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
  > DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
  > OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

Cutroom does not change the model.

## Not used, and why

- MediaPipe BlazeFace (Apache-2.0): its published models are TFLite files that need MediaPipe's own
  web runtime; UltraFace is ONNX and runs on the onnxruntime-web files Cutroom already pins.
- People, hands and objects: not detected. A person matte (MODNet, which Remove background downloads)
  is 26 MB and too slow to run on every check on a laptop; hand and object detectors would need further
  models (the common YOLO weights are AGPL-3.0). The guide for Claude asks it to look for hands,
  products and the action in the preview pictures itself.

## The test picture

`tests/fixtures/face-portrait-500.jpg` is NASA's official portrait of astronaut Mae C. Jemison
(NASA photo S92-40463, 1992), in the public domain as a work of NASA (Wikimedia Commons:
https://commons.wikimedia.org/wiki/File:Mae_Carol_Jemison.jpg, "Public domain", "PD NASA"; source
https://images.nasa.gov/details-S92-40463.html). The file is Wikimedia's 500 px wide copy, unchanged.
It is used only to test the face finder; it is not part of the app.
