import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor } from '../../src/core';
import { AgentService } from '../../src/agent/service';
import { FileHost } from '../../src/agent/fileHost';
import { deriveFile, derivedFolder } from '../../src/agent/mediaOps';
import { writeProject } from '../../src/main/projectFiles';
import { findTool, probeFile } from '../../src/main/ffprobe';
import { TrustStore } from '../../src/main/mediaAccess';
import { AGENT, USER } from './helpers';
import { buildSandboxWorker } from './workerBuild';

const ffmpeg = findTool('ffmpeg');
let workerPath = '';
let cleanup = () => {};
let base = '';

beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
  const tmp = join(__dirname, '..', 'e2e', 'tmp');
  mkdirSync(tmp, { recursive: true });
  base = realpathSync(mkdtempSync(join(tmp, 'jobs-')));
});
afterAll(() => {
  cleanup();
  rmSync(base, { recursive: true, force: true });
});

/** The full-size run (1280x720, minutes of ffmpeg) happens only when tests/e2e/tmp/LONG_STABILIZE exists. */
const fullSize = existsSync(join(__dirname, '..', 'e2e', 'tmp', 'LONG_STABILIZE'));

function makeVideo(path: string, seconds: number, size = '320x240') {
  execFileSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=30:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path], { timeout: 120_000 });
}

async function project(dir: string, seconds: number, size?: string) {
  mkdirSync(join(dir, 'media'), { recursive: true });
  const video = join(dir, 'media', 'talk.mp4');
  makeVideo(video, seconds, size);
  const probe = (await probeFile(video)).probe!;
  const ed = new Editor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  const run = (body: Parameters<Editor['apply']>[0]) => ed.apply(body, { author: USER, baseVersion: ed.version });
  run({ type: 'setSettings', settings: { width: 320, height: 240, fps: 30 } });
  run({ type: 'addMedia', media: { id: 'm1', path: video, name: 'talk.mp4', kind: 'video', probe, proxy: null } });
  run({ type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: Math.floor(seconds * 30) } });
  const path = join(dir, 'project.cutroom.json');
  await writeProject(path, ed.toFile());
  return path;
}

describe.skipIf(!ffmpeg)('media jobs with real ffmpeg', () => {
  it('a long stabilize on a 60 s clip runs as a job past the script limit, then a later script uses it', async () => {
    const dir = join(base, 'long');
    const path = await project(dir, 60, fullSize ? '1280x720' : undefined);
    const host = new FileHost(path, join(base, 'ud-long'));
    // A short script limit: the job must not depend on it.
    const svc = new AgentService(host, { workerPath, queue: host.queue, limits: { timeoutMs: 3000 } });
    const p = await svc.readProject();
    const t0 = Date.now();
    const r = await svc.runScript({ version: p.version, code: `return await cutroom.media.derive('m1', 'stabilize', { strength: 'medium' });` }, AGENT, undefined, 'owner-a');
    expect(r.ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    const job = (r as { value: { id: string; status: string } }).value;
    expect(job.status).toMatch(/queued|running/);
    await expect.poll(() => svc.jobs.peek(job.id)!.status, { timeout: 900_000, interval: 1000 }).toBe('done');
    const done = svc.jobs.peek(job.id)!;
    expect(done.file!.durationSec).toBeGreaterThan(59);
    console.log(`stabilize 60 s ${fullSize ? '1280x720' : '320x240'}: done in ${Math.round((Date.now() - t0) / 1000)} s`);
    const p2 = await svc.readProject('owner-a');
    expect(p2.jobs.map((j) => j.id)).toContain(job.id);
    expect((await svc.readProject('someone-else')).jobs).toEqual([]);
    const use = await svc.runScript({ version: p2.version, description: 'Stabilized the talk', code: `const m = await cutroom.media.useJob('${job.id}'); await cutroom.replaceMedia('c1', m); return m.path;` }, AGENT, undefined, 'owner-a');
    expect(use).toMatchObject({ ok: true });
    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.doc.clips[0].mediaId).not.toBe('m1');
    expect(disk.history.at(-1).summary).toBe('Stabilized the talk');
    expect(svc.jobs.peek(job.id)!.used).toBe(true);
  }, 1_000_000);

  it('a job started by a failing script is cancelled and leaves no file; unused files go when the agent leaves', async () => {
    const dir = join(base, 'cancel');
    const path = await project(dir, 20);
    const host = new FileHost(path, join(base, 'ud-cancel'));
    const svc = new AgentService(host, { workerPath, queue: host.queue });
    const p = await svc.readProject();
    const r = await svc.runScript({ version: p.version, code: `await cutroom.media.derive('m1', 'denoise', { strength: 'strong' }); throw new Error('oops');` }, AGENT, undefined, 'owner-b');
    expect(r.ok).toBe(false);
    await expect.poll(() => svc.jobs.list("owner-b", host.projectId).every((j) => j.status === 'canceled' || j.status === 'failed'), { timeout: 60_000 }).toBe(true);
    await new Promise((res) => setTimeout(res, 500));
    expect(readdirSync(join(dir, 'media', 'derived'))).toEqual([]);
    // A finished job nobody used is removed when its agent's connection ends.
    const ok = await svc.runScript({ version: p.version, code: `return await cutroom.media.derive('m1', 'color', { saturation: 1.2 });` }, AGENT, undefined, 'owner-b');
    const id = (ok as { value: { id: string } }).value.id;
    await expect.poll(() => svc.jobs.peek(id)!.status, { timeout: 300_000, interval: 500 }).toBe('done');
    const file = svc.jobs.peek(id)!.file!.path;
    expect(existsSync(file)).toBe(true);
    await svc.endSession('owner-b');
    expect(existsSync(file)).toBe(false);
    expect(svc.jobs.peek(id)!.status).toBe('canceled');
  }, 600_000);

  it('a still named like a pattern ("a%d.png") is read as itself, next to "a1.png"', async () => {
    const dir = join(base, 'pattern');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const red = join(dir, 'media', 'a%d.png');
    const blue = join(dir, 'media', 'a1.png');
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:size=64x64', '-frames:v', '1', '-update', '1', blue.replace('a1.png', 'tmp-red.png')]);
    execFileSync('/bin/mv', [blue.replace('a1.png', 'tmp-red.png'), red]);
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:size=200x100', '-frames:v', '1', '-update', '1', blue]);
    const media = { id: 'i1', path: red, name: 'a%d.png', kind: 'image' as const, probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 64, height: 64 }, proxy: null };
    const out = await deriveFile(media, 'resize', { width: 32, height: 32 }, red, dir);
    const probe = (await probeFile(out.path)).probe!;
    // The result comes from the red 64x64 still, resized; not from a1.png (200x100).
    expect([probe.width, probe.height]).toEqual([32, 32]);
    const pixel = execFileSync(ffmpeg!, ['-v', 'error', '-i', out.path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    expect(pixel[0]).toBeGreaterThan(200);
    expect(pixel[2]).toBeLessThan(60);
  }, 120_000);

  it('never writes through a linked media or derived folder', async () => {
    const dir = join(base, 'links');
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, join(dir, 'media'));
    await expect(derivedFolder(dir)).rejects.toThrow(/link or not a folder/);
    const dir2 = join(base, 'links2');
    mkdirSync(join(dir2, 'media'), { recursive: true });
    symlinkSync(outside, join(dir2, 'media', 'derived'));
    await expect(derivedFolder(dir2)).rejects.toThrow(/link or not a folder/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('import follows the trust rule: media/ always, elsewhere in the folder only when saved or trusted', async () => {
    const { importAllowed } = await import('../../src/agent/fileHost');
    const dir = join(base, 'trust');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const projectPath = join(dir, 'project.cutroom.json');
    writeFileSync(projectPath, '{}');
    writeFileSync(join(dir, 'loose.mp4'), 'x');
    const trust = new TrustStore(join(base, 'trust-store.json'));
    expect(await importAllowed(trust, projectPath, join(dir, 'media', 'x.mp4'))).toBe(true);
    expect(await importAllowed(trust, projectPath, join(dir, 'loose.mp4'))).toBe(false);
    expect(await importAllowed(trust, projectPath, '/etc/hosts')).toBe(false);
    await trust.addSavedProject(projectPath);
    expect(await importAllowed(trust, projectPath, join(dir, 'loose.mp4'))).toBe(true);
  });
});
