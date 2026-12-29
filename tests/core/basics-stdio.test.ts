/**
 * `cutroom mcp --project <file>` started from any folder: the bundled sound effects are found from
 * the code's own place (not the working folder), a missing file is not reported as an unknown name,
 * and no log line goes to standard output (the MCP channel).
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SoundEffectsMissingError, copySoundEffect, setSoundEffectsDir, soundEffectPath, soundEffectsCandidates, soundEffectsDir } from '../../src/main/audioKit';
import { allowToolOverride, findTool } from '../../src/main/ffprobe';
import { logLine } from '../../src/main/logLine';
import { pickToneMapPath } from '../../src/main/tonemap';
import { keepStdoutForMcp } from '../../src/cli/index';

const root = resolve(__dirname, '..', '..');
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cutroom-basics-stdio-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the bundled sound effects, from any working folder', () => {
  afterEach(() => {
    // Back to the real library for whatever runs next in this file.
    setSoundEffectsDir(soundEffectsCandidates(join(root, 'src', 'main')));
  });

  it('are found from a shared chunk of the build (out/main/chunks), whatever the working folder is', () => {
    // A checkout as the build leaves it: the code one folder deeper than out/main.
    const checkout = join(dir, 'checkout');
    const chunks = join(checkout, 'out', 'main', 'chunks');
    const sfx = join(checkout, 'resources', 'sfx');
    mkdirSync(chunks, { recursive: true });
    mkdirSync(sfx, { recursive: true });
    writeFileSync(join(sfx, 'whoosh.ogg'), 'ogg');
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere);

    const fromChunk = soundEffectsCandidates(chunks, elsewhere);
    expect(fromChunk).toContain(sfx);
    // The working folder is only the last try.
    expect(fromChunk.at(-1)).toBe(join(elsewhere, 'resources', 'sfx'));
    expect(fromChunk.indexOf(sfx)).toBeLessThan(fromChunk.length - 1);
    setSoundEffectsDir(fromChunk);
    expect(soundEffectsDir()).toBe(sfx);
    expect(soundEffectPath('whoosh')).toBe(join(sfx, 'whoosh.ogg'));

    // The other places the code runs from: out/main (the app's entry) and src/main (tests).
    expect(soundEffectsCandidates(join(checkout, 'out', 'main'), elsewhere)).toContain(sfx);
    expect(soundEffectsCandidates(join(checkout, 'src', 'main'), elsewhere)).toContain(sfx);
    // It never walks further up than the checkout's own folders.
    expect(soundEffectsCandidates(chunks, elsewhere).some((p) => p === join(dir, 'resources', 'sfx'))).toBe(true);
    expect(soundEffectsCandidates(chunks, elsewhere).some((p) => p === join(tmpdir(), 'resources', 'sfx'))).toBe(false);
  });

  it('are found in this checkout with the working folder somewhere else', () => {
    const real = soundEffectsCandidates(join(root, 'src', 'main'), dir);
    setSoundEffectsDir(real);
    expect(soundEffectsDir()).toBe(join(root, 'resources', 'sfx'));
  });

  it("a packaged app's folder (its resources) comes first when the app names it", () => {
    const resources = join(dir, 'Resources');
    mkdirSync(join(resources, 'sfx'), { recursive: true });
    writeFileSync(join(resources, 'sfx', 'whoosh.ogg'), 'ogg');
    // What src/main/index.ts passes: process.resourcesPath first, the checkout after it.
    setSoundEffectsDir([join(resources, 'sfx'), join(root, 'resources', 'sfx')]);
    expect(soundEffectsDir()).toBe(join(resources, 'sfx'));
    const main = readFileSync(join(root, 'src', 'main', 'index.ts'), 'utf8');
    expect(main).toMatch(/setSoundEffectsDir\(\[join\(process\.resourcesPath, 'sfx'\)/);
    expect(readFileSync(join(root, 'electron-builder.config.cjs'), 'utf8')).toMatch(/from: 'resources\/sfx', to: 'sfx'/);
  });

  it('a missing file says so, and only an unknown name is called unknown', async () => {
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    // A library with one file gone.
    const broken = join(dir, 'broken', 'sfx');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'whoosh.ogg'), 'ogg');
    setSoundEffectsDir([broken]);
    const missing = await copySoundEffect('pop', project).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(SoundEffectsMissingError);
    expect((missing as Error).message).toContain('"pop" is missing from Cutroom\'s own files');
    expect((missing as Error).message).not.toMatch(/no sound effect/i);
    await expect(copySoundEffect('kazoo', project)).rejects.toThrow(/There is no sound effect called "kazoo"/);
    // No library at all.
    setSoundEffectsDir([join(dir, 'nowhere')]);
    const none = await copySoundEffect('whoosh', project).catch((e: unknown) => e);
    expect(none).toBeInstanceOf(SoundEffectsMissingError);
    expect((none as Error).message).toMatch(/can't find its sound effect files/);
    await expect(copySoundEffect('kazoo', project)).rejects.toThrow(/There is no sound effect called "kazoo"/);
    // Nothing was written into the project for any of them.
    expect(readdirSync(project)).toEqual([]);
  });
});

describe('standard output stays free for MCP messages', () => {
  const spies = () => ({
    out: vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
    err: vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CUTROOM_TONEMAP;
    allowToolOverride(false);
  });

  it('a log line goes to standard error', () => {
    const s = spies();
    logLine('[cutroom] a line');
    expect(s.out).not.toHaveBeenCalled();
    expect(s.err).toHaveBeenCalledWith('[cutroom] a line\n');
  });

  it.skipIf(!findTool('ffmpeg'))('the tone map line goes to standard error, not standard output', async () => {
    allowToolOverride(true);
    process.env.CUTROOM_TONEMAP = 'none';
    const s = spies();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const plain = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await pickToneMapPath()).toBeNull();
    const written = s.err.mock.calls.map((c) => String(c[0])).join('');
    expect(written).toContain('[cutroom] HDR to SDR tone map: none');
    expect(s.out).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
  });

  it('in `cutroom mcp`, console.log, info and debug write to standard error', () => {
    const kept = { log: console.log, info: console.info, debug: console.debug };
    try {
      const s = spies();
      // The test runner has its own console: what console.error gets is what reaches standard error.
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      keepStdoutForMcp();
      console.log('one');
      console.info('two');
      console.debug('three');
      expect(s.out).not.toHaveBeenCalled();
      expect(error.mock.calls.map((c) => c[0])).toEqual(['one', 'two', 'three']);
    } finally {
      Object.assign(console, kept);
    }
  });

  it('no code the headless server can load logs to standard output', () => {
    // src/main/index.ts is the Electron app's own entry (never loaded by `cutroom mcp`); the page,
    // its preload and the render machine worker (a program of its own) are not part of it either.
    const folders = ['main', 'agent', 'cli', 'core', 'shared', 'api', 'sandbox'];
    const skip = new Set([join('src', 'main', 'index.ts')]);
    const found: string[] = [];
    const walk = (folder: string): void => {
      for (const name of readdirSync(folder)) {
        const p = join(folder, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name) && !skip.has(p.slice(root.length + 1))) {
          const lines = readFileSync(p, 'utf8').split('\n');
          lines.forEach((line, i) => {
            if (/console\.(log|info|debug)\s*\(|process\.stdout/.test(line)) found.push(`${p.slice(root.length + 1).split(sep).join('/')}:${i + 1}`);
          });
        }
      }
    };
    for (const f of folders) walk(join(root, 'src', f));
    expect(found).toEqual([]);
  });
});
