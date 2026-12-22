import { join } from 'node:path';
import { CUTOUT_ASSETS, cutoutAssetsDir, type CutoutAsset } from '../cutout/assets';

/**
 * What the "covers the subject" check fetches on first use: the face model, and the same
 * onnxruntime-web runtime files Remove background uses (kept once, in Remove background's folder, so
 * neither downloads them twice). Every file is pinned by address, size and SHA-256 and checked before
 * it is used (cutout/assets.ts, ensureCutoutAssets). Nothing of it is in the installer.
 *
 * The model: UltraFace, "Ultra-Light-Fast-Generic-Face-Detector-1MB" by Linzaer (MIT License,
 * Copyright (c) 2019 linzai), its version-RFB-320 ONNX file from the repository at a fixed commit.
 * License evidence: LICENSES/subject-check.md.
 */

const ULTRAFACE_COMMIT = 'dffdddda9794a50607cba8f318507a28c1c27cab';

export const FACE_MODEL: CutoutAsset = {
  name: 'ultraface-rfb-320.onnx',
  url: `https://raw.githubusercontent.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB/${ULTRAFACE_COMMIT}/models/onnx/version-RFB-320.onnx`,
  sha256: '34cd7e60aeff28744c657de7a3dc64e872d506741de66987f3426f2b79f88017',
  bytes: 1_270_727,
};

/** The runtime files the face page loads (Remove background's, by name). */
export const SUBJECT_RUNTIME: readonly CutoutAsset[] = CUTOUT_ASSETS.filter((a) => a.name !== 'modnet.onnx');

/** The folder of this model version in Cutroom's data folder. */
export const SUBJECT_ASSETS_VERSION = `ultraface-rfb-320-${ULTRAFACE_COMMIT.slice(0, 7)}`;

export function subjectModelDir(userData: string): string {
  return join(userData, 'subjects', SUBJECT_ASSETS_VERSION);
}

/** Where the runtime lives: Remove background's folder. */
export function subjectRuntimeDir(userData: string): string {
  return cutoutAssetsDir(userData);
}
