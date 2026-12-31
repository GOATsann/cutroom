/**
 * Templates on disk. Templates live in a "Templates" folder inside the save folder (the
 * projects folder in Settings, "Movies/Cutroom" by default): <save folder>/Templates/<Name>/<Name>.cutroom,
 * each with its own media/ folder holding the pinned clips' files. A template is an ordinary project
 * file, so "Edit template" just opens it. The examples in its slots are small copies of the parts used.
 *
 * A template's id is its folder's name (one level under Templates; checked on every call).
 *
 * - make: a COPY of a project (core/templates.ts decides what is kept); its pinned media is copied in.
 * - newProject: a new project in the save folder from a template, its media copied in too, so later
 *   changes to the template never reach projects made from it.
 * - exportTo / importFrom: one ".cutroom-template" file (a zip: templateZip.ts) with the template's
 *   project file and its media. Imports are untrusted: see importFrom.
 */
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';
import { alphaMasterPath, exampleParts, framesToSeconds, withExample, isPlaceholder, markTemplateMedia, mediaFiles, projectFromTemplate, safeProjectName, templateFrom, validateProjectFile, type Doc, type MediaItem, type ProjectFile } from '../core';
import { resolveAssets, type AssetRule } from './animation/assets';
import { projectNameFromPath } from '../shared/api';
import { MEDIA_FOLDER_NAME, PROJECT_EXT, parseProject, readProject, writeProject } from './projectFiles';
import { freePlace, moveProject, PlaceTakenError } from './projectPlace';
import { hasMediaExtension } from './mediaAccess';
import { extractEntry, readEntry, readZipIndex, safeEntryName, writeZip, ZipError, type ZipLimits } from './templateZip';

export const TEMPLATES_FOLDER = 'Templates';
export const TEMPLATE_EXT = 'cutroom-template';
/** The media a template may hold, in all (so it can always be shared as one file). */
export const MAX_TEMPLATE_MEDIA_BYTES = 2 * 1024 ** 3;
/** Limits on an imported template file. */
export const IMPORT_LIMITS: ZipLimits = {
  maxZipBytes: MAX_TEMPLATE_MEDIA_BYTES + 64 * 1024 ** 2,
  maxEntries: 202,
  maxEntryBytes: MAX_TEMPLATE_MEDIA_BYTES,
  maxTotalBytes: MAX_TEMPLATE_MEDIA_BYTES + 32 * 1024 ** 2,
  maxRatio: 200,
  maxNameBytes: 200,
};
/** A template file's manifest (template.json). */
export const TEMPLATE_FORMAT = 'cutroom-template';

export interface TemplateInfo {
  id: string;
  name: string;
  thumb?: string;
  /** When the template's file last changed (ms since 1970). */
  updated: number;
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

/** A file name for a copied media file: safe on every system, with its extension. */
function safeMediaName(name: string): string {
  const ext = extname(name).toLowerCase();
  const stem = basename(name, extname(name))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 80) || 'media';
  return `${stem}${ext}`;
}

/** The first name not in `taken` ("intro.mp4", "intro 2.mp4"), case-insensitively; added to `taken`. */
function freeName(name: string, taken: Set<string>): string {
  const ext = extname(name);
  const stem = basename(name, ext);
  for (let n = 1; n < 10_000; n += 1) {
    const candidate = n === 1 ? name : `${stem} ${n}${ext}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new TemplateError('Too many media files with one name.');
}

export interface TemplateStoreOptions {
  /** The save folder (Settings > New projects); templates are in its "Templates" folder. */
  projectsRoot(): string;
  /** Move to the Trash (Delete template). */
  trash(path: string): Promise<void>;
  /** A small JPEG of a picture file at `seconds` (an image: its picture) written to `out`; false when it could not be made. */
  still?(source: string, seconds: number, image: boolean, out: string): Promise<boolean>;
  /**
   * A small copy (short side 720 at most) of source frames [from, to) of a video, written to `out`, and
   * what is in it; null when it could not be made (the template then keeps the whole file).
   */
  example?(source: string, from: number, to: number, fps: number, sound: boolean, out: string): Promise<MediaItem['probe'] | null>;
}

/** Where an animation's project files (recipe assets) are copied from, and the rule for reading them. */
export interface AssetSource {
  dir: string;
  allowed: AssetRule;
}

/** ffmpeg arguments for a template's picture: one JPEG at most 320 px, from a file in the template. */
export function templateThumbArgs(source: string, seconds: number, image: boolean, out: string): string[] {
  return ['-hide_banner', '-nostats', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file', ...(image ? [] : ['-ss', String(Math.max(0, seconds))]), '-i', `file:${source}`, '-an', '-sn', '-dn', '-vf', 'scale=w=320:h=320:force_original_aspect_ratio=decrease', '-frames:v', '1', '-q:v', '5', '-f', 'image2', '-y', out];
}

/** Every file the animations of these media load (their recipes' assets), once each. */
function recipeAssets(media: readonly MediaItem[]): string[] {
  return [...new Set(media.flatMap((m) => m.animation?.recipe.assets ?? []))];
}

/** A video this small is copied whole. */
const EXAMPLE_FROM_BYTES = 4 * 1024 * 1024;
/** A template's picture for the Templates page and Home. */
const THUMB_FILE = '.thumb.jpg';
/** Work folders of an import that stopped half way are removed after this long. */
const STALE_IMPORT_MS = 10 * 60_000;

export class TemplateStore {
  constructor(private readonly o: TemplateStoreOptions) {}

  /** The Templates folder (made when needed). */
  get root(): string {
    return join(this.o.projectsRoot(), TEMPLATES_FOLDER);
  }

  private async ensureRoot(): Promise<string> {
    await mkdir(this.root, { recursive: true });
    const st = await lstat(this.root);
    if (!st.isDirectory()) throw new TemplateError('The Templates folder in your save folder is not a folder. Rename that file, then try again.');
    // Work folders an import left when Cutroom stopped half way (never one that is running now).
    for (const n of await readdir(this.root).catch(() => [] as string[])) {
      if (!n.startsWith('.import-')) continue;
      const info = await lstat(join(this.root, n)).catch(() => null);
      if (info?.isDirectory() && Date.now() - info.mtimeMs > STALE_IMPORT_MS) await rm(join(this.root, n), { recursive: true, force: true }).catch(() => undefined);
    }
    return this.root;
  }

  /** The template's project file, after checking the id names a real folder right under Templates (never a link). */
  async fileOf(id: unknown): Promise<string> {
    if (typeof id !== 'string' || !id || id !== safeProjectName(id) || id.startsWith('.')) throw new TemplateError('That template is not there any more.');
    const root = await realpath(this.root).catch(() => null);
    const dir = join(this.root, id);
    const st = await lstat(dir).catch(() => null);
    if (!root || !st?.isDirectory()) throw new TemplateError('That template is not there any more.');
    const real = await realpath(dir);
    if (dirname(real) !== root) throw new TemplateError('That template is not there any more.');
    const own = join(dir, `${id}.${PROJECT_EXT}`);
    if ((await lstat(own).catch(() => null))?.isFile()) return own;
    // A template renamed while it was open in the editor: its file has the new name, in its folder.
    const files = (await readdir(dir)).filter((n) => !n.startsWith('.') && n.toLowerCase().endsWith(`.${PROJECT_EXT}`));
    for (const n of files) if ((await lstat(join(dir, n)))?.isFile()) return join(dir, n);
    throw new TemplateError('That template is not there any more.');
  }

  /** Is this project file a template (in the Templates folder)? */
  async isTemplatePath(path: string): Promise<boolean> {
    const root = await realpath(this.root).catch(() => null);
    const real = await realpath(path).catch(() => null);
    return Boolean(root && real && dirname(dirname(real)) === root);
  }

  async list(): Promise<TemplateInfo[]> {
    const names = await readdir(this.root).catch(() => [] as string[]);
    const out: TemplateInfo[] = [];
    for (const id of names) {
      if (id.startsWith('.')) continue;
      try {
        const file = await this.fileOf(id);
        const st = await stat(file);
        const thumb = await this.thumb(file, st.mtimeMs).catch(() => null);
        out.push({ id, name: projectNameFromPath(file), ...(thumb ? { thumb } : {}), updated: Math.floor(st.mtimeMs) });
      } catch {
        // Not a template folder (or a damaged one): not listed.
      }
    }
    return out.sort((a, b) => b.updated - a.updated || a.name.localeCompare(b.name));
  }

  /**
   * The template's picture (a data: URL): the first picture clip's first frame, made again when the
   * template changed since. Null when there is none (no picture clip, no ffmpeg).
   */
  private async thumb(file: string, changed: number): Promise<string | null> {
    const dir = dirname(file);
    const path = join(dir, THUMB_FILE);
    const have = await lstat(path).catch(() => null);
    if (have?.isFile() && have.mtimeMs >= changed) return `data:image/jpeg;base64,${(await readFile(path)).toString('base64')}`;
    if (!this.o.still) return null;
    const doc = (await readProject(file)).file.doc;
    const kinds = new Map(doc.tracks.map((t) => [t.id, t.kind]));
    const media = new Map(doc.media.map((m) => [m.id, m]));
    const first = [...doc.clips]
      .sort((a, b) => a.start - b.start)
      .find((c) => {
        const m = c.mediaId ? media.get(c.mediaId) : undefined;
        return kinds.get(c.trackId) === 'video' && m && m.kind !== 'audio' && !isPlaceholder(m);
      });
    if (!first) return null;
    const m = media.get(first.mediaId!)!;
    // Only the template's own files.
    const mediaDir = join(await realpath(dir), MEDIA_FOLDER_NAME);
    const real = await realpath(m.path).catch(() => null);
    if (!real || !real.startsWith(mediaDir + sep)) return null;
    const tmp = `${path}.${process.pid}.tmp.jpg`;
    const ok = await this.o.still(real, m.kind === 'image' ? 0 : framesToSeconds(first.reverse ? first.out - 1 : first.in, doc.settings.fps), m.kind === 'image', tmp).catch(() => false);
    if (!ok || !(await lstat(tmp).catch(() => null))?.size) {
      await unlink(tmp).catch(() => undefined);
      return null;
    }
    await rename(tmp, path);
    return `data:image/jpeg;base64,${(await readFile(path)).toString('base64')}`;
  }

  /**
   * Copy media files into `dir`/media, renaming them freely, and the files their animations load
   * (recipe assets) at the same relative paths (the recipes name them so); returns the doc's media with
   * their new paths. `readable` gives the real path of a file Cutroom may read for this project (or null).
   */
  private async copyMedia(media: readonly MediaItem[], dir: string, readable: (path: string) => Promise<string | null>, assets?: AssetSource): Promise<MediaItem[]> {
    const mediaDir = join(dir, MEDIA_FOLDER_NAME);
    await mkdir(mediaDir, { recursive: true });
    const taken = new Set<string>();
    let total = 0;
    const plan: { from: string; to: string }[] = [];
    const out: MediaItem[] = [];
    const wanted = recipeAssets(media);
    if (wanted.length) {
      if (!assets) throw new TemplateError("An animation's files can't be read here, so it can't be kept in the template.");
      let resolved;
      try {
        resolved = await resolveAssets(assets.dir, wanted, assets.allowed);
      } catch (e) {
        throw new TemplateError(`An animation's file can't be kept in the template: ${e instanceof Error ? e.message : String(e)}`);
      }
      for (const a of resolved) {
        total += a.sizeBytes;
        plan.push({ from: a.file, to: join(dir, ...a.path.split('/')) });
        // A media file copied next to it never takes its name.
        if (a.path.split('/').length === 2 && a.path.startsWith(`${MEDIA_FOLDER_NAME}/`)) taken.add(basename(a.path).toLowerCase());
      }
    }
    for (const m of media) {
      const files = mediaFiles([m]);
      const reals: string[] = [];
      for (const f of files) {
        const real = await readable(f);
        if (!real) throw new TemplateError(`"${m.name}" can't be read, so it can't be kept in the template. Open the project, check the file is there and trusted, then try again.`);
        reals.push(real);
        total += (await stat(real)).size;
      }
      if (total > MAX_TEMPLATE_MEDIA_BYTES) throw new TemplateError('This template would use more than 2 GB of media. Shorten the clips that stay the same (their files are kept whole), then try again.');
      if (!reals.length) throw new TemplateError(`"${m.name}" has no file yet, so it can't be kept in the template.`);
      const name = freeName(safeMediaName(basename(m.path)), taken);
      const to = join(mediaDir, name);
      plan.push({ from: reals[0], to });
      if (m.animation && reals[1]) {
        const companion = alphaMasterPath(to);
        if (taken.has(basename(companion).toLowerCase())) throw new TemplateError(`Two files would share the name "${basename(companion)}".`);
        taken.add(basename(companion).toLowerCase());
        plan.push({ from: reals[1], to: companion });
      }
      out.push({ ...m, path: to, proxy: null });
    }
    for (const p of plan) {
      await mkdir(dirname(p.to), { recursive: true });
      await copyFile(p.from, p.to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
    return out;
  }

  /** Make a project folder for `file` at a free place named `name` under `root`; returns where its file goes. */
  private async place(root: string, name: string): Promise<{ path: string; name: string }> {
    const place = await freePlace(null, name, root);
    await mkdir(dirname(place.path));
    return { path: place.path, name: place.name };
  }

  /**
   * Make a template from a project file (read and validated by the caller). `name`: the template's
   * name (default: the project's). Its pinned media is copied in. The folder is made whole or not at
   * all: anything that fails removes what was made.
   */
  async make(source: ProjectFile, readable: (path: string) => Promise<string | null>, name?: string, assets?: AssetSource): Promise<{ id: string; name: string; slots: number; rendering: number }> {
    const root = await this.ensureRoot();
    const wanted = safeProjectName(name ?? source.doc.settings.name) || 'Template';
    const made = templateFrom(validateProjectFile(source), wanted);
    const place = await this.place(root, wanted);
    const dir = dirname(place.path);
    const work = join(dir, '.examples');
    try {
      const light = await this.lightExamples(made.file.doc, work, readable);
      const media = await this.copyMedia(light.doc.media, dir, async (p) => (light.made.has(p) ? p : readable(p)), assets);
      await rm(work, { recursive: true, force: true });
      const file: ProjectFile = { ...made.file, doc: { ...light.doc, settings: { ...light.doc.settings, name: place.name }, media } };
      await writeProject(place.path, file, { backup: false });
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
    return { id: basename(dir), name: place.name, slots: made.slots, rendering: made.rendering };
  }

  /** The template with a small copy of each example, made in `work` one after the other. A file that can't be copied stays whole. */
  private async lightExamples(doc: Doc, work: string, readable: (path: string) => Promise<string | null>): Promise<{ doc: Doc; made: Set<string> }> {
    const made = new Set<string>();
    if (!this.o.example) return { doc, made };
    let out = doc;
    for (const part of exampleParts(doc)) {
      const m = doc.media.find((x) => x.id === part.mediaId)!;
      const real = await readable(m.path);
      if (!real || (await stat(real)).size < EXAMPLE_FROM_BYTES) continue;
      const own = join(work, String(made.size + 1));
      await mkdir(own, { recursive: true });
      const stem = basename(m.path, extname(m.path));
      const path = join(own, `${stem}.mp4`);
      const probe = await this.o.example(real, part.from, part.to, doc.settings.fps, m.probe.hasAudio, path).catch(() => null);
      // (Every frame the slots show must be in it.)
      if (!probe || Math.round(probe.durationSec * doc.settings.fps) < part.to - part.from - 1) continue;
      made.add(path);
      out = withExample(out, part, { path, name: m.name, probe: { ...probe, durationSec: Math.max(probe.durationSec, (part.to - part.from) / doc.settings.fps) } });
    }
    return { doc: out, made };
  }

  /** A new project in the save folder from a template (its media copied in). Returns its file's path. */
  async newProject(id: unknown): Promise<{ path: string; name: string }> {
    const file = await this.fileOf(id);
    const tpl = (await readProject(file)).file;
    const templateName = projectNameFromPath(file);
    const root = this.o.projectsRoot();
    await mkdir(root, { recursive: true });
    const place = await this.place(root, templateName);
    const dir = dirname(place.path);
    try {
      const tdir = await realpath(dirname(file));
      // Only the template's own media folder is read (a template never points outside itself).
      const readable = async (p: string) => {
        const real = await realpath(p).catch(() => null);
        if (!real || !real.startsWith(join(tdir, MEDIA_FOLDER_NAME) + sep)) return null;
        return (await stat(real)).isFile() ? real : null;
      };
      const made = projectFromTemplate(tpl, place.name, templateName);
      // The template's animation files: inside its folder only (resolveAssets refuses links and anything outside).
      const media = await this.copyMedia(made.doc.media, dir, readable, { dir: tdir, allowed: async () => true });
      await writeProject(place.path, { ...made, doc: { ...made.doc, media } }, { backup: false });
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
    return place;
  }

  /** A project made before the template's files were marked: marks them (core markTemplateMedia). Its template gone or changed: left as it is. */
  async markMedia(file: ProjectFile): Promise<ProjectFile> {
    const name = file.doc.kit?.template;
    if (!name || file.doc.media.some((m) => m.fromTemplate)) return file;
    try {
      const path = await this.fileOf(name);
      // A template made after the project's first edit only has the same name: it can hold files the person added.
      const first = file.history[0];
      if (first && !(Date.parse(first.timestamp) >= (await stat(dirname(path))).birthtimeMs)) return file;
      const doc = markTemplateMedia(file.doc, (await readProject(path)).file.doc);
      return doc === file.doc ? file : { ...file, doc };
    } catch {
      return file;
    }
  }

  /** Rename a template (its folder and file). */
  async rename(id: unknown, raw: unknown): Promise<TemplateInfo> {
    const file = await this.fileOf(id);
    const name = typeof raw === 'string' ? safeProjectName(raw) : '';
    if (!name) throw new TemplateError('A template name needs at least one letter or number.');
    let place = await freePlace(file, name, this.root);
    let moved = null;
    for (let tries = 0; tries < 5 && !moved; tries += 1) {
      try {
        moved = await moveProject(file, place.path);
      } catch (e) {
        if (!(e instanceof PlaceTakenError)) throw e;
        place = await freePlace(file, name, this.root);
      }
    }
    if (!moved) throw new TemplateError('Every name like this one is taken. Pick another name.');
    // The name inside the file follows its new name (as for projects).
    const read = await readProject(moved.path);
    if (read.file.doc.settings.name !== place.name) await writeProject(moved.path, { ...read.file, doc: { ...read.file.doc, settings: { ...read.file.doc.settings, name: place.name } } }, { create: false });
    const st = await stat(moved.path);
    return { id: basename(dirname(moved.path)), name: place.name, updated: Math.floor(st.mtimeMs) };
  }

  /** Delete a template: its folder goes to the Trash. */
  async remove(id: unknown): Promise<void> {
    const file = await this.fileOf(id);
    await this.o.trash(dirname(file));
  }

  /** Share a template as one file at `dest` (chosen by the person in a save dialog). */
  async exportTo(id: unknown, dest: string): Promise<void> {
    const file = await this.fileOf(id);
    const read = await readProject(file);
    const dir = await realpath(dirname(file));
    const mediaDir = join(dir, MEDIA_FOLDER_NAME);
    const inputs: { name: string; path?: string; data?: Buffer }[] = [];
    const stored = new Map<string, string>();
    for (const p of mediaFiles(read.file.doc.media)) {
      // Only plain files right in the template's media folder (no links, nothing elsewhere).
      const real = await realpath(p).catch(() => null);
      if (!real || real !== join(mediaDir, basename(p)) || !(await lstat(real)).isFile()) throw new TemplateError(`"${basename(p)}" is not in the template's media folder, so the template can't be shared. Open the template and remove or replace that clip.`);
      if (!stored.has(real)) {
        stored.set(real, `media/${basename(real)}`);
        inputs.push({ name: `media/${basename(real)}`, path: real });
      }
    }
    // The files its animations load, at the paths their recipes name (inside the template's folder only).
    const assets = recipeAssets(read.file.doc.media);
    if (assets.length) {
      let resolved;
      try {
        resolved = await resolveAssets(dir, assets, async () => true);
      } catch (e) {
        throw new TemplateError(`An animation's file is missing from the template, so it can't be shared: ${e instanceof Error ? e.message : String(e)}`);
      }
      for (const a of resolved) {
        if (!safeEntryName(a.path)) throw new TemplateError(`"${a.path.slice(0, 60)}" has a name that can't go in a shared template. Rename it in the template.`);
        if (inputs.some((x) => x.name.toLowerCase() === a.path.toLowerCase())) continue;
        inputs.push({ name: a.path, path: a.file });
      }
    }
    // The project file with every media path relative to the template ("media/intro.mp4").
    const doc = { ...read.file.doc, media: read.file.doc.media.map((m) => ({ ...m, path: `media/${basename(m.path)}`, proxy: null })) };
    const project: ProjectFile = { ...read.file, doc };
    validateProjectFile(project);
    const manifest = { format: TEMPLATE_FORMAT, version: 1, name: projectNameFromPath(file) };
    await writeZip(dest, [{ name: 'template.json', data: Buffer.from(JSON.stringify(manifest)) }, { name: 'project.cutroom', data: Buffer.from(JSON.stringify(project, null, 1)) }, ...inputs], { replace: true });
  }

  /**
   * Add a template from a shared file. The file is UNTRUSTED: the zip is checked (templateZip.ts:
   * zip-slip, links, sizes, bombs), only "template.json", "project.cutroom", "media/<file>" with a
   * media extension and the files its animations name (recipe assets) are taken, it is unpacked into a
   * new private folder, the project file must pass the full project check, and every media path in it
   * must be one of its own media files and every animation file one of its own files. Its notes for
   * Claude are kept only when `keepNotes` says so (the person reads them first); the name of the
   * template it came from is dropped. Only then is the folder moved into Templates (under a free name).
   * Anything else refuses the whole file.
   */
  async importFrom(zipPath: string, options: { keepNotes?(notes: string, name: string): Promise<boolean> } = {}): Promise<{ id: string; name: string }> {
    const root = await this.ensureRoot();
    const entries = await readZipIndex(zipPath, IMPORT_LIMITS);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const plainMedia = (n: string) => n.startsWith('media/') && n.split('/').length === 2 && safeEntryName(n) && hasMediaExtension(n) && !basename(n).startsWith('.');
    const manifestEntry = byName.get('template.json');
    const projectEntry = byName.get('project.cutroom');
    if (!manifestEntry || !projectEntry) throw new TemplateError('This is not a Cutroom template file.');
    let manifest: { format?: unknown; version?: unknown; name?: unknown };
    try {
      manifest = JSON.parse((await readEntry(zipPath, manifestEntry, 64 * 1024)).toString('utf8'));
    } catch (e) {
      if (e instanceof ZipError) throw e;
      throw new TemplateError('This is not a Cutroom template file (its description is not valid).');
    }
    if (!manifest || manifest.format !== TEMPLATE_FORMAT || manifest.version !== 1) throw new TemplateError('This is not a Cutroom template file, or it is from a newer Cutroom.');
    const name = (typeof manifest.name === 'string' && safeProjectName(manifest.name)) || 'Template';
    // Unpack into a private folder next to the templates (same disk, so the final move is a rename).
    const work = await mkdtemp(join(root, '.import-'));
    try {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await readEntry(zipPath, projectEntry, 32 * 1024 ** 2));
      } catch (e) {
        if (e instanceof ZipError) throw e;
        throw new TemplateError('The project in this template file is not valid text.');
      }
      // Media paths must be "media/<one of its files>", nothing else (never absolute, never outside).
      let raw: { doc?: { media?: unknown } };
      try {
        raw = JSON.parse(text);
      } catch {
        throw new TemplateError('The project in this template file is damaged (it is not valid JSON).');
      }
      const media = Array.isArray(raw?.doc?.media) ? (raw.doc!.media as { path?: unknown; proxy?: unknown }[]) : [];
      const files = new Set(entries.filter((e) => e.name.startsWith('media/')).map((e) => e.name));
      for (const m of media) {
        if (typeof m?.path !== 'string' || !files.has(m.path) || !plainMedia(m.path)) throw new TemplateError('The project in this template file names a file that is not in it. It was not imported.');
        if (m.proxy !== null && m.proxy !== undefined) throw new TemplateError('The project in this template file is damaged (a media item has a proxy).');
      }
      let parsed;
      try {
        parsed = parseProject(join(work, `${name}.${PROJECT_EXT}`), text);
      } catch (e) {
        throw new TemplateError(`The project in this template file is damaged, so it was not imported. ${e instanceof Error ? e.message : ''}`.trim());
      }
      for (const m of parsed.file.doc.media) {
        if (m.animation?.placeholder) throw new TemplateError('The project in this template file has an animation that never rendered. It was not imported.');
        if (m.animation && !files.has(`media/${basename(alphaMasterPath(m.path))}`)) throw new TemplateError('The project in this template file names a file that is not in it. It was not imported.');
      }
      // Animation files: each one the recipes name must be in the file, at a safe name.
      const assets = new Set(recipeAssets(parsed.file.doc.media));
      for (const a of assets) if (!safeEntryName(a) || !byName.has(a)) throw new TemplateError(`The project in this template file names an animation file that is not in it ("${a.slice(0, 60)}"). It was not imported.`);
      // Nothing else: every entry is the description, the project, a media file or a named animation file.
      for (const e of entries) {
        if (e.name === 'template.json' || e.name === 'project.cutroom' || plainMedia(e.name) || assets.has(e.name)) continue;
        throw new TemplateError(`This template file has something Cutroom does not take ("${e.name.slice(0, 60)}"). It was not imported.`);
      }
      await mkdir(join(work, MEDIA_FOLDER_NAME));
      for (const e of entries) {
        if (e.name === 'template.json' || e.name === 'project.cutroom') continue;
        await mkdir(dirname(join(work, e.name)), { recursive: true });
        await extractEntry(zipPath, e, join(work, e.name));
      }
      // The kit: never the name of a template it came from; its notes only if the person keeps them.
      const kit = parsed.file.doc.kit ? { ...parsed.file.doc.kit } : undefined;
      if (kit) {
        delete kit.template;
        if (kit.notes && !(options.keepNotes && (await options.keepNotes(kit.notes, name)))) delete kit.notes;
      }
      const doc = { ...parsed.file.doc };
      if (kit && Object.keys(kit).length) doc.kit = kit;
      else delete doc.kit;
      parsed = { ...parsed, file: { ...parsed.file, doc } };
      // Into Templates under a free name: the file is written by Cutroom from the checked project
      // (unknown fields gone, no History), then the private folder is renamed into place.
      for (let tries = 0; ; tries += 1) {
        const place = await freePlace(null, name, root);
        const staged = join(work, basename(place.path));
        const clean: ProjectFile = { ...parsed.file, version: 0, history: [], doc: { ...parsed.file.doc, settings: { ...parsed.file.doc.settings, name: place.name } } };
        delete clean.doc.settings.autoName;
        await writeProject(staged, clean, { backup: false, create: false });
        try {
          if (await lstat(dirname(place.path)).catch(() => null)) throw Object.assign(new Error('taken'), { code: 'EEXIST' });
          await rename(work, dirname(place.path));
          return { id: basename(dirname(place.path)), name: place.name };
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (tries >= 4 || (code !== 'ENOTEMPTY' && code !== 'EEXIST')) throw e;
          await rm(staged, { force: true });
        }
      }
    } catch (e) {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
  }
}
