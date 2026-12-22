/**
 * What the Cutroom worker downloads on a render machine, each pinned by address, size and
 * SHA-256 and checked as it streams before it is kept or run (the speech-to-text and ffmpeg pins
 * this computer uses are reused as they are: stt/assets.ts, ffmpegBundle.ts).
 *
 * - Node.js 22.24.0, the official builds from nodejs.org (hashes from its SHASUMS256.txt). The worker
 *   runs on it; Cutroom's own Node (Electron's) is never copied.
 * - onnxruntime-node 1.31.1 and onnxruntime-common 1.31.1 (MIT), the npm tarballs (the same version as
 *   the onnxruntime-web build Remove background runs on this computer). Their install script is not
 *   run: the package's CPU build is used (its CUDA provider is a separate download that needs CUDA and
 *   cuDNN installed on the machine).
 * - Chrome Headless Shell 159.0.8154.112 (Chrome for Testing, the build Remotion's own renderer
 *   downloads for servers), for animations: the same recipe player page this computer renders with.
 * - The MODNet model: the same pinned file as on this computer (cutout/assets.ts).
 *
 * Hashes were read from the publishers' own lists (Node) or computed from the published files on
 * 2026-12-19 (npm, Chrome for Testing). Nothing here is committed as a binary.
 */

export interface Pin {
  url: string;
  sha256: string;
  bytes: number;
  /** The archive's top folder (when it has one). */
  folder?: string;
}

export const NODE_VERSION = 'v22.24.0';
/** The worker's Node folder under .cutroom-worker/ (quote.ts workerCommand). */
export const NODE_DIR = `tools/node-${NODE_VERSION}`;

/** By `${uname -s}-${uname -m}` as the bootstrap script reads them. */
export const NODE_PINS: Readonly<Record<string, Pin & { key: string }>> = {
  'Linux-x86_64': { key: 'linux-x64', url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz`, sha256: 'd97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2', bytes: 31_188_248, folder: `node-${NODE_VERSION}-linux-x64` },
  'Linux-aarch64': { key: 'linux-arm64', url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-arm64.tar.xz`, sha256: '2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152', bytes: 30_307_896, folder: `node-${NODE_VERSION}-linux-arm64` },
  'Darwin-arm64': { key: 'darwin-arm64', url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-darwin-arm64.tar.gz`, sha256: '3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b', bytes: 50_034_294, folder: `node-${NODE_VERSION}-darwin-arm64` },
  'Darwin-x86_64': { key: 'darwin-x64', url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-darwin-x64.tar.gz`, sha256: 'c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741', bytes: 51_311_203, folder: `node-${NODE_VERSION}-darwin-x64` },
};

export const ORT_NODE_VERSION = '1.31.1';
export const ORT_PINS: readonly (Pin & { name: string })[] = [
  { name: 'onnxruntime-node', url: `https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-${ORT_NODE_VERSION}.tgz`, sha256: 'd7a3de2b1bba92614abc74af909cc0ba4f4dd5347735418794edeb58cfef2d22', bytes: 115_391_311 },
  { name: 'onnxruntime-common', url: `https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-${ORT_NODE_VERSION}.tgz`, sha256: '967acac0c2a22122461e526aeda07305da7289d94f276920d8a6919483f07bfc', bytes: 72_322 },
];

import { CHROME_VERSION } from '../../shared/machines';
export { CHROME_VERSION };
/** When the Chrome pin was taken (a unit test fails once it is about 120 days old, so it gets bumped). */
export const CHROME_PINNED_ON = '2026-12-16';
/** Chrome Headless Shell by the worker's `${process.platform}-${process.arch}` (Chrome for Testing has no Linux arm64 build). */
export const CHROME_PINS: Readonly<Record<string, Pin & { exe: string }>> = {
  'linux-x64': { url: `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-headless-shell-linux64.zip`, sha256: '698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802', bytes: 131_970_436, folder: 'chrome-headless-shell-linux64', exe: 'chrome-headless-shell' },
  'darwin-arm64': { url: `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/mac-arm64/chrome-headless-shell-mac-arm64.zip`, sha256: '8f64b835cbc04ab0a6f6cf014fcf5b1acd97bc386045e96d5e3d8fddc9714a54', bytes: 105_866_992, folder: 'chrome-headless-shell-mac-arm64', exe: 'chrome-headless-shell' },
  'darwin-x64': { url: `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/mac-x64/chrome-headless-shell-mac-x64.zip`, sha256: '07deeee4d25bd2e561f7c5c215dd777e0d691f2088956f73d473323a8d3075a8', bytes: 112_225_692, folder: 'chrome-headless-shell-mac-x64', exe: 'chrome-headless-shell' },
};

/** The worker's job types (and Claude's commands). */
export type WorkerJobType = 'export' | 'cutout' | 'captions' | 'animation' | 'command';

/** What `setup` installs per job type (Test installs all of them). */
export const SETUP_PARTS = ['ffmpeg', 'captions', 'cutout', 'animation', 'gpu'] as const;
export type SetupPart = (typeof SETUP_PARTS)[number];

/**
 * NVIDIA GPUs (the GPU is used when there is one): the CUDA 13 runtime libraries
 * onnxruntime's CUDA provider and whisper.cpp's CUDA build load, from NVIDIA's own wheels on PyPI
 * (pinned by SHA-256 as PyPI publishes them; LICENSES/render-machines-gpu.md has the terms). They are
 * downloaded on the machine itself, once, only when it has an NVIDIA GPU with a driver for CUDA 13
 * (580 or newer). Only the libraries are unpacked.
 */
export const CUDA_MIN_DRIVER = 580;
export const CUDA_DIR = 'cuda-13.5';

export interface WheelPin extends Pin {
  name: string;
}

const pypi = (path: string) => `https://files.pythonhosted.org/packages/${path}`;

export const CUDA_RUNTIME_WHEELS: readonly WheelPin[] = [
  { name: 'nvidia-cuda-runtime 13.5.76', url: pypi('88/50/3e587a53bc63b696945a9d40b61c30d4bf96d811883fd84f0b745a3981ce/nvidia_cuda_runtime-13.5.76-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl'), sha256: '9b23c3a1cfd00e47ab730c5f74c5ae75521feb803bf4e65b7870e8b6bbff5f13', bytes: 2_510_506 },
  { name: 'nvidia-cublas 13.11.0.59', url: pypi('04/00/2e4c5fea10635a4c722f5d6e6b854ab6846ece521c0f78c6fe873a84e937/nvidia_cublas-13.11.0.59-py3-none-manylinux1_x86_64.manylinux_2_5_x86_64.whl'), sha256: 'f174229685d908a1c98313d1ac6c9acb7e5072d6c8c3830c237deb8ea3789ad8', bytes: 401_110_711 },
  { name: 'nvidia-curand 10.4.5.76', url: pypi('ba/87/2019ee052c035e2e7d41bfd2c9eee424972b547113d6f2583d5ffb52dd95/nvidia_curand-10.4.5.76-py3-none-manylinux_2_27_x86_64.whl'), sha256: '7a1dc0a6779b2a2f16822b420f36b2c6b1e67efb9f498af913cd21a8acfda16b', bytes: 77_289_393 },
  { name: 'nvidia-cudnn-cu13 9.29.0.40', url: pypi('b7/93/026d80a7faa58a6df3e2fbefb68f8951362d62d91ef9a7f2cea3d586612f/nvidia_cudnn_cu13-9.29.0.40-py3-none-manylinux_2_27_x86_64.whl'), sha256: '281e8733cf5fa4b43c062d39b4286a053567ac21f786de87a7c1794bd5e92c82', bytes: 498_414_755 },
];

/** onnxruntime's CUDA provider (the files its own install script fetches: Microsoft's NuGet package, MIT). */
export const ORT_CUDA_PIN: Pin = {
  url: `https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.gpu.linux/${ORT_NODE_VERSION}/microsoft.ml.onnxruntime.gpu.linux.${ORT_NODE_VERSION}.nupkg`,
  sha256: 'cfb5315b87f812d8d91194075eb4aab3cbfd97a932f2b56c9bfa41e36087c4a2',
  bytes: 244_926_281,
};

/** To build whisper.cpp with CUDA on the machine (its release has no Linux CUDA build): CMake and nvcc, also from PyPI. */
export const WHISPER_CUDA_BUILD_WHEELS: readonly WheelPin[] = [
  { name: 'cmake 4.5.1', url: pypi('5c/ca/22ec0453672516eea31f2fc245505b7aef435e5b4b9d76a08b846fafc0c9/cmake-4.5.1-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl'), sha256: '05f9049726eea26e73392069898c454035e0e27b81a0b17bbaab92250e38fe08', bytes: 31_224_463 },
  { name: 'nvidia-cuda-nvcc 13.5.79.post1', url: pypi('af/95/c649dbb48bbc60832795745050938356fb9e3cf7e34f89f81ef97a0d1cff/nvidia_cuda_nvcc-13.5.79.post1-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.whl'), sha256: 'f798d20ae5a3684b4dd08b4d38e72c284023d21c2c99fee5917d02268e81fd6d', bytes: 47_811_623 },
  { name: 'nvidia-cuda-cccl 13.3.5.0.6', url: pypi('a7/7e/4aa67cca14e0558b5a151a692f5ffe609930cdfc20d16c7a584de68424d4/nvidia_cuda_cccl-13.3.5.0.6-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl'), sha256: 'd5230098fa2df5021e1a00c0c4eee41797671a91119d31e892463e5ccf3ee326', bytes: 4_113_651 },
  { name: 'nvidia-cuda-crt 13.5.79', url: pypi('d6/eb/db40d4c8f8c0fa60a142cbfaafee650ca2bdc714e7bce065d60dabfcea49/nvidia_cuda_crt-13.5.79-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl'), sha256: '3f0bb34086652b99925eba59087b095fd10d5f9569c25bcb73e666ba4ebebb94', bytes: 172_731 },
  { name: 'nvidia-nvvm 13.5.79', url: pypi('bb/4c/89a7e55be0f64b7895087bf910b95be32901eb1e6e0a77f0ec7e18504155/nvidia_nvvm-13.5.79-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.whl'), sha256: '6344a46b0d656b8a895ccce0e6e8d0d367b323dccaa6d8c3b0018d6d06c7caa9', bytes: 76_376_414 },
];

/**
 * The export's NVENC encoder. The pinned ffmpeg 9.1 build speaks NVENC API 13.1 (NVIDIA driver 610 or
 * newer); the same BtbN tag's 8.1 build speaks 13.0, which drivers 570 and newer have (tested with 580).
 * Test tries 9.1 first, then this one; an export uses this build only to encode with NVENC.
 */
export const FFMPEG_NVENC_PIN: Pin = {
  url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz',
  sha256: '3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da',
  bytes: 62_407_624,
  folder: 'ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1',
};

export type { MachineCaps } from '../../shared/machines';
