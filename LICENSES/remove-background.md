# Remove background: the model and its runtime

Remove background downloads these files on first use into Cutroom's data folder
(`removebg/<version>/`). None of them is in the installer or in this repository. Each is pinned by
address, size and SHA-256 in `src/main/cutout/assets.ts` and checked before it is used.

## MODNet (the people model): Apache License 2.0

- What: MODNet, "Trimap-Free Portrait Matting in Real Time" (Zhanghan Ke, Jiayu Sun, Kaican Li,
  Qiong Yan, Rynson W.H. Lau; AAAI 2022), its photographic portrait matting weights, converted to ONNX.
- File: `onnx/model.onnx` of the Hugging Face repository `Xenova/modnet` at commit
  `fa2fa546052fba4c08921230a26cc69a333fca12`
  (https://huggingface.co/Xenova/modnet/resolve/fa2fa546052fba4c08921230a26cc69a333fca12/onnx/model.onnx),
  25,888,640 bytes, SHA-256 `07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9` (the LFS id
  Hugging Face publishes for it).
- License of the weights, in the original repository's README (https://github.com/ZHKKKe/MODNet,
  section "License", at commit `28165a451e4610c9d77cfdf925a94610bb2810fb`):

  > The code, models, and demos in this repository (excluding GIF files under the folder `doc/gif`) are
  > released under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) license.

  The same repository's `LICENSE` file is the Apache License, Version 2.0. Its `pretrained/README.md`
  says that folder holds "the official pre-trained models of MODNet", and its README gives the code
  that converts "the pre-trained MODNet to an ONNX model".
- License of the ONNX conversion, on the Hugging Face model card (`Xenova/modnet`, README front matter,
  and `cardData.license` in https://huggingface.co/api/models/Xenova/modnet):

  > license: apache-2.0

  The card points to the official repository for everything else ("For more information, check out the
  official [repository](https://github.com/ZHKKKe/MODNet)").

Apache License 2.0: commercial use, modification and distribution are allowed, with the license and
notices kept. Cutroom does not change the weights. The full text: https://www.apache.org/licenses/LICENSE-2.0

## onnxruntime-web 1.31.1 (the runtime): MIT License

- Files: `ort.webgpu.min.mjs`, `ort-wasm-simd-threaded.asyncify.mjs`, `ort-wasm-simd-threaded.asyncify.wasm`
  of the npm package `onnxruntime-web@1.31.1` (its WebGPU build, which also runs on WebAssembly), as https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ serves
  them (the same bytes as the package; a unit test compares the pinned hashes with `node_modules`).
- License: MIT, "Copyright (c) Microsoft Corporation" (https://github.com/microsoft/onnxruntime/blob/main/LICENSE;
  the package's `license` field is "MIT").

## Not used, and why

- Robust Video Matting: not used, because it is under GPL-3.0.
- RMBG (BRIA): not used, because its weights are for non-commercial use only.
- MediaPipe selfie segmentation / multiclass (Apache-2.0): a possible fallback, not needed
  because MODNet's weights are clearly Apache-2.0; it gives a segmentation mask (256 px) rather than a
  matte, so hair and edges are coarser.

## In the app bundle

The page that runs the model is bundled with the app and includes `mediabunny` 1.64.0 for the WebM of the
preview copy (it is also in the app through Remotion's web renderer). mediabunny is licensed under the
Mozilla Public License 2.0 (https://mozilla.org/MPL/2.0/); its source code, unmodified, is at
https://github.com/Vanilagy/mediabunny (tag v1.64.0) and in the npm package `mediabunny@1.64.0`.

Remotion's web renderer also brings three mediabunny extension packages into the app
(`@mediabunny/mp3-encoder`, `@mediabunny/aac-encoder` and `@mediabunny/flac-encoder` 1.64.0, all
MPL-2.0, from the same repository). Each contains a third-party audio encoder with its own license:
see `mediabunny-encoders.md`.
