import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_GRACE_MS, acquireProjectLock, lockPathFor } from '../../src/agent/projectLock';

let base = '';
let bundle = '';

/** A child process that takes the lock `rounds` times and checks nobody else holds it meanwhile. */
const CHILD = `
const fs = require('node:fs');
const { acquireProjectLock } = require(process.argv[2]);
const [proj, marker, rounds] = process.argv.slice(3);
(async () => {
  let violations = 0, acquired = 0;
  for (let i = 0; i < Number(rounds); i++) {
    const lock = await acquireProjectLock(proj, 30000);
    acquired++;
    let fd = null;
    try { fd = fs.openSync(marker, 'wx'); } catch (e) { if (e.code === 'EEXIST') violations++; }
    await new Promise((r) => setTimeout(r, Math.random() * 3));
    if (fd !== null) { fs.closeSync(fd); fs.unlinkSync(marker); }
    await lock.release();
  }
  process.stdout.write(JSON.stringify({ acquired, violations }));
})().catch((e) => { process.stdout.write(JSON.stringify({ error: String(e) })); });
`;

beforeAll(async () => {
  const tmp = join(__dirname, '..', 'e2e', 'tmp');
  mkdirSync(tmp, { recursive: true });
  base = mkdtempSync(join(tmp, 'lock-'));
  bundle = join(base, 'projectLock.cjs');
  await build({ entryPoints: [join(__dirname, '..', '..', 'src', 'agent', 'projectLock.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  writeFileSync(join(base, 'child.cjs'), CHILD);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function runChildren(dir: string, n: number, rounds: number) {
  const proj = join(dir, 'project.cutroom.json');
  const marker = join(dir, 'holder.marker');
  return Promise.all(
    Array.from({ length: n }, () =>
      new Promise<{ acquired: number; violations: number; error?: string }>((resolve) => {
        const c = spawn(process.execPath, [join(base, 'child.cjs'), bundle, proj, marker, String(rounds)], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.on('exit', () => resolve(JSON.parse(out || '{"error":"no output"}')));
      }),
    ),
  );
}

describe('project lock', () => {
  it('six processes, 150 rounds each: never two holders at once', async () => {
    const dir = join(base, 'fresh');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'project.cutroom.json'), '{}');
    const res = await runChildren(dir, 6, 150);
    expect(res.map((r) => r.error).filter(Boolean)).toEqual([]);
    expect(res.reduce((a, r) => a + r.violations, 0)).toBe(0);
    expect(res.reduce((a, r) => a + r.acquired, 0)).toBe(900);
  }, 300_000);

  it('a dead holder is taken over by exactly one of many racing processes', async () => {
    for (let round = 0; round < 10; round += 1) {
      const dir = join(base, `stale-${round}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'project.cutroom.json'), '{}');
      writeFileSync(lockPathFor(join(dir, 'project.cutroom.json')), JSON.stringify({ pid: 999_999_99 }));
      const res = await runChildren(dir, 6, 3);
      expect(res.map((r) => r.error).filter(Boolean)).toEqual([]);
      expect(res.reduce((a, r) => a + r.violations, 0)).toBe(0);
    }
  }, 300_000);

  it('a fresh unreadable lock is respected for the grace period; an old one is taken over', async () => {
    const dir = join(base, 'garbage');
    mkdirSync(dir, { recursive: true });
    const proj = join(dir, 'project.cutroom.json');
    writeFileSync(lockPathFor(proj), '');
    await expect(acquireProjectLock(proj, 300)).rejects.toThrow(/locked by another program/);
    const old = (Date.now() - LOCK_GRACE_MS - 2000) / 1000;
    utimesSync(lockPathFor(proj), old, old);
    const l = await acquireProjectLock(proj, 1000);
    expect(JSON.parse(readFileSync(lockPathFor(proj), 'utf8')).pid).toBe(process.pid);
    await l.release();
    expect(existsSync(lockPathFor(proj))).toBe(false);
  });

  it('a link at the lock path is never followed or written through', async () => {
    const dir = join(base, 'symlink');
    mkdirSync(dir, { recursive: true });
    const proj = join(dir, 'project.cutroom.json');
    const victim = join(dir, 'victim.txt');
    symlinkSync(victim, lockPathFor(proj));
    await expect(acquireProjectLock(proj, 300)).rejects.toThrow(/locked/);
    expect(existsSync(victim)).toBe(false);
    const target = join(dir, 'elsewhere.json');
    writeFileSync(target, JSON.stringify({ pid: process.ppid }));
    rmSync(lockPathFor(proj));
    symlinkSync(target, lockPathFor(proj));
    await expect(acquireProjectLock(proj, 300)).rejects.toThrow(/locked/);
    expect(readFileSync(target, 'utf8')).toBe(JSON.stringify({ pid: process.ppid }));
  });
});
