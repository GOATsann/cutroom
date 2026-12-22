import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { ANIMATION_ASSET_EXTENSIONS, CommandError, assetPathProblem } from '../../core';
import type { AnimationAsset } from '../../api/session';
import { isInside } from '../mediaAccess';

/**
 * Project files an animation may load: 3D models (GLB, glTF with its .bin, STL) and
 * pictures, by a path relative to the project folder. The same rule as an agent's media import: the
 * project's media/ folder, or anywhere in the project folder when Cutroom saved it or you trusted it.
 * The render page gets only these files, read-only, through its own scheme (protocol.ts).
 */

/** Largest single file an animation may load. */
export const MAX_ASSET_BYTES = 512 * 1024 ** 2;
/** All of an animation's files together. */
export const MAX_ASSETS_BYTES = 1024 ** 3;

const MODEL_EXT = new Set(['.glb', '.gltf', '.stl', '.bin']);

export interface ResolvedAsset {
  /** As the recipe names it ("media/uno.glb"). */
  path: string;
  /** The real file. */
  file: string;
  sizeBytes: number;
}

/** `allowed(real)`: may this real file be read (the media/ folder, or a trusted project folder)? */
export type AssetRule = (real: string) => Promise<boolean>;

function refuse(message: string): never {
  throw new CommandError(message);
}

/** Resolve and check every file a recipe lists. Throws a plain refusal naming the first bad one. */
export async function resolveAssets(projectDir: string, paths: readonly string[], allowed: AssetRule): Promise<ResolvedAsset[]> {
  const root = await realpath(projectDir).catch(() => refuse('The project folder is missing, so its files cannot be used.'));
  const out: ResolvedAsset[] = [];
  let total = 0;
  for (const p of paths) {
    const problem = assetPathProblem(p);
    if (problem) refuse(`"${String(p).slice(0, 80)}" ${problem}.`);
    const abs = join(root, ...p.split('/'));
    // A link anywhere is refused before it is followed (the render page must never read outside).
    const info = await lstat(abs).catch(() => null);
    if (!info) refuse(`"${p}" is not in the project folder. Put the file there (for example in media/), then try again.`);
    if (info.isSymbolicLink() || !info.isFile()) refuse(`"${p}" is not a plain file.`);
    const real = await realpath(abs);
    if (!isInside(root, real)) refuse(`"${p}" is outside the project folder.`);
    if (!(await allowed(real))) refuse(`"${p}" is outside the project's media folder, and this folder is not trusted. Move it into media/.`);
    if (info.size > MAX_ASSET_BYTES) refuse(`"${p}" is too large for an animation (at most ${MAX_ASSET_BYTES / 1024 ** 2} MB).`);
    total += info.size;
    if (total > MAX_ASSETS_BYTES) refuse('The files of this animation are too large together (at most 1 GB).');
    out.push({ path: p, file: real, sizeBytes: info.size });
  }
  return out;
}

/** The models and pictures an animation may load: media/ (two folders deep), and the project folder when trusted. */
export async function listAssets(projectDir: string, trustedFolder: boolean): Promise<AnimationAsset[]> {
  const root = await realpath(projectDir).catch(() => null);
  if (!root) return [];
  const out = new Map<string, AnimationAsset>();
  const walk = async (dir: string, depth: number) => {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const abs = join(dir, name);
      const info = await lstat(abs).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        // Cutroom's own folders (renders, derived files) are not models.
        if (depth > 0 && name !== 'animations' && name !== 'derived') await walk(abs, depth - 1);
        continue;
      }
      if (!info.isFile()) continue;
      const rel = relative(root, abs).split(sep).join('/');
      const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
      if (!(ANIMATION_ASSET_EXTENSIONS as readonly string[]).includes(ext) || assetPathProblem(rel)) continue;
      out.set(rel, { path: rel, name, kind: MODEL_EXT.has(ext) ? 'model' : 'image', sizeBytes: info.size });
      if (out.size >= 500) return;
    }
  };
  await walk(join(root, 'media'), 2);
  if (trustedFolder) await walk(root, 1);
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Where renders go: <project folder>/media/animations/ (made when needed; a link is refused). */
export async function animationsFolder(projectDir: string, make: (dir: string) => Promise<void>): Promise<string> {
  const media = join(projectDir, 'media');
  const dir = join(media, 'animations');
  for (const d of [media, dir]) {
    const info = await lstat(d).catch(() => null);
    if (info && (info.isSymbolicLink() || !info.isDirectory())) refuse('The project\'s media/animations folder is a link or a file, so Cutroom will not write renders there.');
    if (!info) await make(d);
  }
  return dir;
}
