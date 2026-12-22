# Speech-to-text models (captions)

Cutroom turns speech into captions with whisper.cpp (see `native-tools.md` for the program). The
model files are not in the installer or in this repository. Cutroom downloads one on first use
into its data folder (`stt/`), and a render machine downloads its own copy. Each file is pinned by
size and SHA-256 in `src/main/stt/assets.ts` and checked before it is used.

| File | Used for | Size | SHA-256 |
|---|---|---|---|
| `ggml-small.bin` | The default model | 487,601,967 bytes | `1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b` |
| `ggml-large-v3-turbo-q5_0.bin` | The "best" model | 574,041,195 bytes | `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2` |
| `ggml-tiny.en.bin` | Tests only | 77,704,715 bytes | `921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f` |

- Source: the Hugging Face repository `ggerganov/whisper.cpp`
  (`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/<file>`). The hashes are the ones
  Hugging Face publishes for each file.
- What they are: OpenAI's Whisper model weights, converted to whisper.cpp's ggml format (and, for
  the "best" model, quantized) by the whisper.cpp project. Cutroom does not change them.
- License: MIT. The Hugging Face repository states `license: mit`
  (https://huggingface.co/api/models/ggerganov/whisper.cpp, `cardData.license`, read 2026-12-22).
  OpenAI's README says: "Whisper's code and model weights are released under the MIT License."
  (https://github.com/openai/whisper, section "License", read 2026-12-22).

The license of OpenAI's Whisper (https://github.com/openai/whisper/blob/main/LICENSE):

> MIT License
>
> Copyright (c) 2022 OpenAI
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

The whisper.cpp project's own MIT text (the conversion and the ggml format) is in
`native-tools.md`.
