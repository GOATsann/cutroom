import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MATTE_MODEL_ID } from '../../core/matte';
import { SttSetupError, downloadVerified, sha256File } from '../stt/setup';

/**
 * What Remove background fetches on first use: the MODNet model and the onnxruntime-web
 * files that run it in the locked page. Nothing of it is in the installer (the model is 26 MB, the
 * runtime 29 MB). Every file is pinned by address, size and SHA-256, checked as it streams
 * (downloadVerified, as the speech model is) and only then kept, in Cutroom's data folder
 * (`removebg/<CUTOUT_ASSETS_VERSION>/`). A file that is there is checked again once per session.
 *
 * - The model: MODNet's photographic portrait matting weights in ONNX (fp32), from the Hugging Face
 *   repository Xenova/modnet at a fixed commit (model card: license apache-2.0; the weights' origin,
 *   github.com/ZHKKKe/MODNet, releases "the code, models, and demos" under Apache 2.0). The SHA-256 is
 *   the one Hugging Face publishes for the file (its LFS id). License details:
 *   LICENSES/remove-background.md.
 * - The runtime: onnxruntime-web 1.31.1 (MIT), its WebGPU build (which also runs on WebAssembly, with
 *   threads and SIMD, when WebGPU is missing), from the npm package as jsDelivr serves it (the same
 *   bytes as node_modules/onnxruntime-web/dist; a unit test compares them).
 */

export const ORT_VERSION = '1.31.1';
const MODNET_COMMIT = 'fa2fa546052fba4c08921230a26cc69a333fca12';

export interface CutoutAsset {
  /** The name it is kept and served under. */
  name: string;
  url: string;
  sha256: string;
  bytes: number;
}

export const CUTOUT_ASSETS: readonly CutoutAsset[] = [
  {
    name: 'modnet.onnx',
    url: `https://huggingface.co/Xenova/modnet/resolve/${MODNET_COMMIT}/onnx/model.onnx`,
    sha256: '07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9',
    bytes: 25_888_640,
  },
  {
    name: 'ort.webgpu.min.mjs',
    url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort.webgpu.min.mjs`,
    sha256: '329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379',
    bytes: 70_742,
  },
  {
    name: 'ort-wasm-simd-threaded.asyncify.mjs',
    url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.mjs`,
    sha256: '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302',
    bytes: 53_457,
  },
  {
    name: 'ort-wasm-simd-threaded.asyncify.wasm',
    url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
    sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
    bytes: 28_747_738,
  },
];

/** The folder name of this set: a new model or runtime gets a new folder. */
export const CUTOUT_ASSETS_VERSION = `${MATTE_MODEL_ID}-ort${ORT_VERSION}-webgpu`;

export const CUTOUT_ASSET_BYTES = CUTOUT_ASSETS.reduce((s, a) => s + a.bytes, 0);

/** Where the set lives in Cutroom's data folder. */
export function cutoutAssetsDir(userData: string): string {
  return join(userData, 'removebg', CUTOUT_ASSETS_VERSION);
}

/** Folders of earlier sets (another model or runtime) in `removebg/`: deleted at start. */
export async function removeOldAssets(userData: string): Promise<string[]> {
  const root = join(userData, 'removebg');
  const names = await readdir(root).catch(() => [] as string[]);
  const old = names.filter((n) => n !== CUTOUT_ASSETS_VERSION);
  for (const n of old) await rm(join(root, n), { recursive: true, force: true }).catch(() => undefined);
  return old;
}

/** Files checked this session (path to "size:mtime"). */
const checked = new Map<string, string>();

/** Is this file there, a plain file of the pinned size whose hash was checked (now, or once this session)? */
async function assetReady(path: string, a: CutoutAsset): Promise<boolean> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size !== a.bytes) return false;
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (checked.get(path) === stamp) return true;
    // A note from an earlier session saves hashing 40 MB at every start; it is trusted only for the same size and time.
    const note = await readFile(`${path}.ok`, 'utf8').catch(() => '');
    if (note === `${a.sha256} ${stamp}`) {
      checked.set(path, stamp);
      return true;
    }
    if ((await sha256File(path)) !== a.sha256) return false;
    await writeFile(`${path}.ok`, `${a.sha256} ${stamp}`, { mode: 0o600 }).catch(() => undefined);
    checked.set(path, stamp);
    return true;
  } catch {
    return false;
  }
}

/** Are all the files there and checked (no download needed)? */
export async function cutoutAssetsReady(dir: string, assets: readonly CutoutAsset[] = CUTOUT_ASSETS): Promise<boolean> {
  for (const a of assets) if (!(await assetReady(join(dir, a.name), a))) return false;
  return true;
}

export interface EnsureOptions {
  signal?: AbortSignal;
  /** 0 to 1 over all the files' bytes. */
  progress?(done: number): void;
  /** Tests: another set of files, and a local server. */
  assets?: readonly CutoutAsset[];
  allowHttp?: boolean;
}

/**
 * Make sure every file is in `dir`, downloading what is missing or does not match. Returns each
 * file's path by name. Throws SttSetupError with a plain message (offline, a wrong checksum, a full disk).
 */
export async function ensureCutoutAssets(dir: string, o: EnsureOptions = {}): Promise<Record<string, string>> {
  const assets = o.assets ?? CUTOUT_ASSETS;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const total = assets.reduce((s, a) => s + a.bytes, 0);
  let before = 0;
  const out: Record<string, string> = {};
  for (const a of assets) {
    const path = join(dir, a.name);
    if (!(await assetReady(path, a))) {
      await downloadVerified(a.url, path, a.sha256, {
        bytes: a.bytes,
        signal: o.signal,
        allowHttp: o.allowHttp,
        progress: (p) => o.progress?.((before + p * a.bytes) / total),
      });
      if (!(await assetReady(path, a))) throw new SttSetupError(`${a.name} did not match its published checksum, so it was deleted.`, 'hash');
    }
    before += a.bytes;
    o.progress?.(before / total);
    out[a.name] = path;
  }
  return out;
}
