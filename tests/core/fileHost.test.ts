import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StaleVersionError } from '../../src/core';
import { ScriptSession } from '../../src/api/session';
import { FileHost } from '../../src/agent/fileHost';
import { alive, claudeMcpAddCommand, loadOrCreateAccess, readAppState, writeAppState } from '../../src/agent/access';
import { acquireProjectLock, lockHolder, lockPathFor } from '../../src/agent/projectLock';
import { writeProject } from '../../src/main/projectFiles';
import { AGENT, basicEditor } from './helpers';

const dirs: string[] = [];
function temp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'cutroom-filehost-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup() {
  const dir = temp();
  const userData = join(dir, 'user-data');
  mkdirSync(userData);
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, basicEditor().toFile());
  return { path, userData, host: new FileHost(path, userData) };
}

async function commitOne(host: FileHost) {
  const snap = await host.snapshot();
  const s = new ScriptSession(snap.file, snap.view, AGENT, null, { projectId: snap.projectId });
  await s.call('setAudio', ['c1', { volume: 0.5 }]);
  return { commit: s.finish('Quieter')!, version: snap.file.version };
}

describe('headless file host', () => {
  it('writes a finished script to the file as one entry by the agent', async () => {
    const { path, host } = await setup();
    const { commit, version } = await commitOne(host);
    await host.commit(commit);
    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.version).toBe(version + 1);
    expect(disk.history.at(-1)).toMatchObject({ summary: 'Quieter', author: AGENT });
  });

  it('refuses a stale commit (the file changed since the script read it)', async () => {
    const { host } = await setup();
    const first = await commitOne(host);
    const second = await commitOne(host);
    await host.commit(first.commit);
    await expect(host.commit(second.commit)).rejects.toThrow(StaleVersionError);
  });

  it('never writes while the app has the project open', async () => {
    const { path, userData, host } = await setup();
    const { commit } = await commitOne(host);
    await writeAppState(userData, { pid: process.pid, port: 1234, projects: [path] });
    expect(await host.appHasProject()).toEqual({ port: 1234 });
    const before = readFileSync(path, 'utf8');
    await expect(host.commit(commit)).rejects.toThrow(/opened in Cutroom/);
    expect(readFileSync(path, 'utf8')).toBe(before);
    // A dead app's leftover state does not count.
    await writeAppState(userData, { pid: 999_999_99, port: 1234, projects: [path] });
    expect(await readAppState(userData)).toBeNull();
  });

  it('one writer: a live lock holder blocks the write, a dead one is taken over', async () => {
    const { path, host } = await setup();
    const { commit } = await commitOne(host);
    const before = readFileSync(path, 'utf8');
    // Another live process (this test's parent stands in for the app) holds the lock.
    writeFileSync(lockPathFor(path), JSON.stringify({ pid: process.ppid }));
    await expect(host.commit(commit)).rejects.toThrow(/opened in Cutroom|being written/);
    expect(readFileSync(path, 'utf8')).toBe(before);
    // A lock left by a process that is gone is taken over, and released after the write.
    writeFileSync(lockPathFor(path), JSON.stringify({ pid: 999_999_99 }));
    await host.commit(commit);
    expect(existsSync(lockPathFor(path))).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf8')).history.at(-1).summary).toBe('Quieter');
  });

  it('locks: exclusive, waits for a short write, refuses a busy one', async () => {
    const { path } = await setup();
    const a = await acquireProjectLock(path, 0, process.pid);
    await expect(acquireProjectLock(path, 0, process.pid + 1)).rejects.toThrow(/being written by another Cutroom process/);
    expect(await lockHolder(path)).toBe(process.pid);
    setTimeout(() => void a.release(), 150);
    const b = await acquireProjectLock(path, 2000, process.pid + 1);
    expect(JSON.parse(readFileSync(lockPathFor(path), 'utf8')).pid).toBe(process.pid + 1);
    await b.release();
  });

  it('a script from another project is never written to this one', async () => {
    const { host } = await setup();
    const snap = await host.snapshot();
    const s = new ScriptSession(snap.file, snap.view, AGENT, null, { projectId: 'p_someone_else' });
    await s.call('setAudio', ['c1', { volume: 0.2 }]);
    await expect(host.commit(s.finish()!)).rejects.toThrow(/different project/);
  });

  it('a process of another user, or a reused id, never counts as alive', () => {
    expect(alive(process.pid)).toBe(true);
    expect(alive(1)).toBe(process.getuid?.() === 0); // launchd/init belongs to root (EPERM for us)
    expect(alive(0)).toBe(false);
    expect(alive(-5)).toBe(false);
  });

  it('keeps one token per install, readable by this user only', async () => {
    const dir = temp();
    const a = await loadOrCreateAccess(dir);
    const b = await loadOrCreateAccess(dir);
    expect(b).toEqual(a);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.port).toBeGreaterThanOrEqual(20000);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'agent-access.json')).mode & 0o077).toBe(0);
    expect(claudeMcpAddCommand('http://127.0.0.1:5/mcp', 't')).toBe('claude mcp add --transport http cutroom http://127.0.0.1:5/mcp --header "Authorization: Bearer t"');
  });
});
