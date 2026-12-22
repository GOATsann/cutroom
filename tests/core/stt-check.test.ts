import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sttToolIsSafe } from '../../src/main/sttCheck';
import { buildReason } from '../../src/main/stt/setup';

const posix = process.platform !== 'win32';

describe.runIf(posix)('the speech-to-text command runs only from a folder nobody else can write', () => {
  let root: string;
  let dir: string;
  let bin: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cutroom-stt-'));
    dir = join(root, 'stt');
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    bin = join(dir, 'whisper-cli');
    writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
    chmodSync(bin, 0o755);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('runs a command of yours in a folder of yours', async () => {
    expect(await sttToolIsSafe(dir, bin)).toBe(true);
  });
  it('refuses a world-writable or group-writable folder (the command could be swapped after the check)', async () => {
    chmodSync(dir, 0o777);
    expect(await sttToolIsSafe(dir, bin)).toBe(false);
    chmodSync(dir, 0o775);
    expect(await sttToolIsSafe(dir, bin)).toBe(false);
  });
  it('refuses a command others can write, and a symbolic link', async () => {
    chmodSync(bin, 0o777);
    expect(await sttToolIsSafe(dir, bin)).toBe(false);
    chmodSync(bin, 0o755);
    const link = join(dir, 'linked');
    symlinkSync(bin, link);
    expect(await sttToolIsSafe(dir, link)).toBe(false);
  });
  it('refuses a missing command', async () => {
    expect(await sttToolIsSafe(dir, join(dir, 'nothing'))).toBe(false);
  });
});

describe('why the speech-to-text build stopped', () => {
  it('names the error, not the line that only says there was one', () => {
    const out = '-- The C compiler identification is AppleClang\nCMake Error at CMakeLists.txt:12 (message):\n  No SDK was found\n\n-- Configuring incomplete, errors occurred!\n';
    expect(buildReason(out)).toBe('CMake Error at CMakeLists.txt:12 (message): No SDK was found -- Configuring incomplete, errors occurred!');
    expect(buildReason('cc -c a.c\na.c:3:1: error: unknown type\nmake: *** [a.o] Error 1\n')).toMatch(/^a\.c:3:1: error: unknown type/);
  });
  it('gives the last lines when none names an error', () => {
    expect(buildReason('one\ntwo\nthree\nfour\n')).toBe('two three four');
  });
});
