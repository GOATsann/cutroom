import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sttToolIsSafe } from '../../src/main/sttCheck';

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
