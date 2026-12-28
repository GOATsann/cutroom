/**
 * The audio kit's requests from the editor window: voice detection and beats of a file,
 * Enhance voice copies for the preview, and the sound effects library. Every path is checked with
 * the media access rules first, and only files Cutroom made or ships are granted to the preview.
 */
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { NoProjectFolderError, beatsOf, cleanEnhancedLeftovers, copySoundEffect, enhancedCopy, enhancedName, soundEffectPath, soundStarts, speechOf } from './audioKit';
import { probeFile } from './ffprobe';
import { fileStamp, type MediaAccess } from './mediaAccess';
import type { JobQueue } from './jobQueue';
import { isOwnCacheFile } from './reverseProxy';
import type { ProbeResult } from '../shared/api';
import { soundEffect } from '../shared/sfx';
import { SYNC_MAX_FILES } from '../core/syncClips';

export interface AudioKitIpcDeps {
  trusted(event: IpcMainInvokeEvent): boolean;
  access: MediaAccess;
  queue: JobQueue;
  /** Where Enhance voice copies are kept (also passed to exports). */
  enhancedDir: string;
  projectPath(): string | null;
  /** A new Enhance voice copy is being made (the Tasks panel lists it). */
  onEnhance?(path: string, done: Promise<string | null>): void;
}

function refuse(): never {
  throw new Error('Request refused: not from the editor window.');
}

const asPath = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 4096 ? v : null);

export function registerAudioKitIpc(d: AudioKitIpcDeps): void {
  void cleanEnhancedLeftovers(d.enhancedDir);
  const readable = async (path: unknown) => {
    const p = asPath(path);
    const real = p ? await d.access.check(p) : null;
    return real ? { real, stamp: await fileStamp(real).catch(() => '') } : null;
  };

  // Where the voice is in a file (seconds): the ducking envelope's input, the same the export computes.
  ipcMain.handle('audio:speech', async (event, path: unknown) => {
    if (!d.trusted(event)) refuse();
    const f = await readable(path);
    if (!f) return null;
    return d.queue.add((signal) => speechOf(f.real, f.stamp, signal), null).promise;
  });

  ipcMain.handle('audio:beats', async (event, path: unknown) => {
    if (!d.trusted(event)) refuse();
    const f = await readable(path);
    if (!f) return null;
    return d.queue.add((signal) => beatsOf(f.real, f.stamp, signal), null).promise;
  });

  let syncing = false;
  // Sync by audio: where each file starts on the first one's clock (seconds; null: no clear match).
  ipcMain.handle('audio:soundStarts', async (event, paths: unknown) => {
    if (!d.trusted(event)) refuse();
    if (!Array.isArray(paths) || paths.length < 2 || paths.length > SYNC_MAX_FILES) return null;
    const files = await Promise.all(paths.map(readable));
    const known = files.flatMap((f, i) => (f ? [{ i, real: f.real }] : []));
    // Without the first file there is no clock to line the others up with.
    if (!files[0]) return paths.map(() => null);
    // The window asks for one sync at a time; more would only pile up.
    if (syncing) return null;
    syncing = true;
    const starts = await d.queue.add((signal) => soundStarts(known.map((k) => k.real), signal), null).promise.finally(() => (syncing = false));
    if (!starts) return null;
    const out: (number | null)[] = paths.map(() => null);
    known.forEach((k, n) => (out[k.i] = starts[n]));
    return out;
  });

  // The Enhance voice copy the preview plays (and the export reads), made once per file identity.
  ipcMain.handle('audio:enhanced', async (event, path: unknown) => {
    if (!d.trusted(event)) refuse();
    const f = await readable(path);
    if (!f) return null;
    const made = await stat(join(d.enhancedDir, enhancedName(f.real, f.stamp))).then((st) => st.isFile() && st.size > 0).catch(() => false);
    const job = d.queue.add((signal) => enhancedCopy(f.real, f.stamp, d.enhancedDir, signal), null).promise;
    if (!made) d.onEnhance?.(f.real, job);
    const copy = await job;
    if (!copy || !isOwnCacheFile(copy, d.enhancedDir)) return null;
    const real = await realpath(copy);
    d.access.grant(real);
    return real;
  });

  // A bundled effect, for the panel's preview (Cutroom's own file, granted to the preview only).
  ipcMain.handle('audio:sfxFile', async (event, name: unknown) => {
    if (!d.trusted(event)) refuse();
    const p = soundEffectPath(name);
    if (!p) return null;
    const real = await realpath(p).catch(() => null);
    if (real) d.access.grant(real);
    return real;
  });

  // Add an effect to the project: copied into its media/sfx folder, probed, granted. The page adds
  // the media and the clip. A new project with no folder yet gets { error: "noFolder" }: the page
  // writes the project first (which makes its folder) and asks again. Never the bundled file itself.
  ipcMain.handle('audio:addSoundEffect', async (event, name: unknown): Promise<ProbeResult | null> => {
    if (!d.trusted(event)) refuse();
    // An unknown name: nothing to add. A known one whose file is missing says so below.
    if (!soundEffect(name)) return null;
    const project = d.projectPath();
    let path: string;
    try {
      path = await copySoundEffect(name, project ? await realpath(dirname(project)) : null);
    } catch (e) {
      if (e instanceof NoProjectFolderError) return { path: '', ok: false, error: 'noFolder' };
      return { path: '', ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const real = await realpath(path);
    const r = await probeFile(real);
    if (!r.ok || !r.probe || !r.kind) return { path: real, ok: false, error: r.error ?? 'Could not read the sound effect.' };
    d.access.grant(real);
    return { path: real, ok: true, stamp: await fileStamp(real).catch(() => ''), name: basename(real), kind: r.kind, probe: r.probe };
  });
}

/** The folder Enhance voice copies go in. */
export function enhancedDirIn(userData: string): string {
  return join(userData, 'enhanced');
}
