# Render machines: what the worker downloads

A render machine is another computer of yours that Cutroom uses for heavy jobs. Cutroom does not
ship any of the components below. The Cutroom worker downloads them on the render machine, once,
from their publishers' own official locations, pinned by SHA-256 (`src/main/machines/pins.ts`),
into `~/.cutroom-worker/tools/`. They run on that machine only.

## On every render machine

| Component | From | License |
|---|---|---|
| Node.js 22.24.0 (runs the worker) | nodejs.org (`https://nodejs.org/dist/v22.24.0/`) | MIT, with the licenses of the parts bundled in Node.js; all are in the `LICENSE` file inside the download |
| onnxruntime-node 1.31.1 and onnxruntime-common 1.31.1 (run the Remove background model) | The npm registry (registry.npmjs.org) | MIT, Copyright (c) Microsoft Corporation |
| Chrome Headless Shell 159 (renders animation clips) | Chrome for Testing (Google) | Chromium's BSD-style license and the included third-party notices |

The worker also downloads, when a job needs them, the same pinned files that Cutroom itself
uses: ffmpeg and whisper-cli on Linux (`native-tools.md`), the speech models
(`speech-models.md`) and the Remove background model (`remove-background.md`). A Mac render
machine gets its ffmpeg from the Cutroom app on your Mac, which copies its own ffmpeg folder
there, with the license texts in it.

## On a render machine with an NVIDIA GPU

These are downloaded only when the machine has an NVIDIA GPU with driver 580 or newer.

| Component | From | License |
|---|---|---|
| CUDA runtime 13.5 (`libcudart`), cuBLAS 13.11, cuRAND 10.4 | NVIDIA's wheels on PyPI (`nvidia-cuda-runtime`, `nvidia-cublas`, `nvidia-curand`) | NVIDIA CUDA Toolkit End User License Agreement (the wheels' `LICENSE`). Its Attachment A lists the runtime, cuBLAS and cuRAND libraries as redistributable with an application; Cutroom does not even redistribute them: the person's machine downloads NVIDIA's published files. |
| cuDNN 9.29 | NVIDIA's wheel on PyPI (`nvidia-cudnn-cu13`) | NVIDIA cuDNN Software License Agreement (the wheel's `LICENSE`): use with applications; downloaded on the machine from NVIDIA's publication. |
| nvcc, CCCL, CRT headers, NVVM 13.5 | NVIDIA's wheels on PyPI (`nvidia-cuda-nvcc`, `nvidia-cuda-cccl`, `nvidia-cuda-crt`, `nvidia-nvvm`) | CUDA Toolkit EULA. Used only to build whisper.cpp for that GPU on the machine; deleted after the build. |
| CMake 4.5.1 | PyPI (`cmake`) | BSD 3-Clause. Build only; deleted after. |
| onnxruntime CUDA provider 1.31.1 | Microsoft's NuGet package `Microsoft.ML.OnnxRuntime.Gpu.Linux` (what onnxruntime-node's own install script fetches) | MIT |
| ffmpeg 9.1 (BtbN build, GPL), tried first for NVENC (it needs NVIDIA driver 610 or newer) | github.com/BtbN/FFmpeg-Builds, tag `autobuild-2026-11-30-12-45`: the same build Cutroom downloads on Linux (`native-tools.md`) | GNU GPL version 3 or later; the sources are listed in that build's release |
| ffmpeg 8.1 (BtbN build, GPL), the fallback for NVENC on older drivers | github.com/BtbN/FFmpeg-Builds, the same pinned tag | GNU GPL version 3 or later; the sources are listed in that build's release |
| whisper.cpp b5907, built with CUDA | the same pinned source archive Cutroom uses on macOS | MIT |

The person who adds a machine accepts NVIDIA's terms for their own use of the CUDA libraries on it
(as with any CUDA install).
