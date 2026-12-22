/**
 * The speech-to-text pieces Cutroom fetches (auto captions): whisper.cpp and its
 * models. Everything is pinned and checked against its published SHA-256 before it is used.
 *
 * - The command (whisper-cli) comes from whisper.cpp's official GitHub release b5907 (version
 *   1.9.6). Linux and Windows use the release's own archives (the hashes are the ones GitHub
 *   publishes for each asset). The release has no macOS command (only an Xcode framework), so on
 *   macOS Cutroom builds it once from the same release's source archive, with Metal on and the
 *   shaders built in, for the computer's architecture only in generic terms (GGML_NATIVE off):
 *   never tuned to one device.
 * - The models are the ggml files of the whisper.cpp project on Hugging Face; their hashes are the
 *   SHA-256 that Hugging Face publishes for each file (its LFS id).
 *
 * Nothing here is ever committed to git: the command and the models live in Cutroom's data folder
 * (userData/stt), or for tests in a cache folder outside the repository.
 */

export const WHISPER_BUILD = 'b5907';
export const WHISPER_VERSION = '1.9.6';

/** The source archive of release b5907 (GitHub's archive of the tag; its hash was checked twice when pinned). */
export const WHISPER_SOURCE = {
  url: `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${WHISPER_BUILD}.tar.gz`,
  sha256: '6896da37782405144d9c26160d51bac9eca265dfe6b15c744b25342aa46fd56b',
  bytes: 10_065_406,
  folder: `whisper.cpp-${WHISPER_BUILD}`,
} as const;

/**
 * Official release archives, by `${process.platform}-${process.arch}`. CPU builds: generic on every
 * computer. Every file inside each one is pinned too (releaseFiles.ts).
 */
export const WHISPER_RELEASES: Readonly<Record<string, { file: string; sha256: string }>> = {
  'linux-x64': { file: 'whisper-bin-ubuntu-x64.tar.gz', sha256: 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd' },
  'linux-arm64': { file: 'whisper-bin-ubuntu-arm64.tar.gz', sha256: 'da2e86ac058e1db0281167355428665b82c0d92e4506d186a3894bec55ceefef' },
  'win32-x64': { file: 'whisper-bin-x64.zip', sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b' },
  'win32-arm64': { file: 'whisper-bin-win-cpu-arm64.zip', sha256: '4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd' },
  'win32-ia32': { file: 'whisper-bin-Win32.zip', sha256: '6758a64559eaf8a83e74b50040a234fb9a690c6e97190c1576216c90bbd8f7ec' },
};

export const releaseUrl = (file: string) => `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_BUILD}/${file}`;

export type SttModelId = 'small' | 'best' | 'tiny.en';

export interface SttModel {
  id: SttModelId;
  file: string;
  bytes: number;
  sha256: string;
  /** The model name whisper-cli's --dtw preset takes (word times from the attention heads). */
  dtw: string;
  /** Speaks only English. */
  englishOnly?: boolean;
}

/**
 * Small is the default (about 470 MB, good with every language). Best is large-v3-turbo, quantized
 * to 5 bits (q5_0: 547 MB instead of 1.6 GB, the same words in practice). tiny.en is for tests only.
 */
export const STT_MODELS: Readonly<Record<SttModelId, SttModel>> = {
  small: { id: 'small', file: 'ggml-small.bin', bytes: 487_601_967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', dtw: 'small' },
  best: { id: 'best', file: 'ggml-large-v3-turbo-q5_0.bin', bytes: 574_041_195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2', dtw: 'large.v3.turbo' },
  'tiny.en': { id: 'tiny.en', file: 'ggml-tiny.en.bin', bytes: 77_704_715, sha256: '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f', dtw: 'tiny.en', englishOnly: true },
};

export const modelUrl = (m: SttModel) => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${m.file}`;
