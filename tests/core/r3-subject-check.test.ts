/**
 * The "covers the subject" check and the editing guide: the face model's tiles, input and
 * output; the overlap math (faces placed through the footage's transform and crop); the clear spot
 * (clear of faces, safe zones and other text, smaller when it must be); the background worker (one
 * frame at a time, cached, pending, off when the model cannot be set up); what agents get after
 * run_script; the locked page's scheme; the pinned model; the guide in the chat prompt and api_docs
 * (with sizes); and the real model on a public-domain portrait (skipped without the test cache).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Editor,
  checkSubjects,
  clearSpot,
  coveredShare,
  safeItemBox,
  subjectAsks,
  subjectFrames,
  unsafeAreas,
  zoneSet,
  activePlatforms,
  type Author,
  type CommandBody,
  type FaceAsk,
  type FaceBox,
  type MediaItem,
  type PixelBox,
} from '../../src/core';
import { FACE_INPUT_H, FACE_INPUT_W, faceInput, facePlan, mergeFaces, tileFaces } from '../../src/core/faceModel';
import { chatSystemPrompt } from '../../src/agent/chat';
import { EDITING_GUIDE_DOC, EDITING_GUIDE_PROMPT } from '../../src/agent/editingGuide';
import { MCP_INSTRUCTIONS } from '../../src/agent/mcpServer';
import { TOOLS, type ToolEnv } from '../../src/agent/tools';
import { API_DOCS, API_PAGES } from '../../src/api/apiDocs.generated';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import type { SubjectSource } from '../../src/agent/subjects';
import { SubjectService, type SubjectEngine } from '../../src/main/subject/service';
import { FACE_MODEL, SUBJECT_RUNTIME } from '../../src/main/subject/assets';
import { SUBJECT_CSP, SUBJECT_SCHEME, subjectRequestAllowed, subjectRequestTarget } from '../../src/main/subject/protocol';
import { checkFaceAsk } from '../../src/shared/subject';
import { findTool } from '../../src/main/ffprobe';
import { buildSandboxWorker } from './workerBuild';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const W = 1080;
const H = 1920;
/** The face the stand-in finder "sees" in talk.mp4: shares of its picture. */
const FACE: FaceBox = { x0: 0.4, y0: 0.3, x1: 0.6, y1: 0.42, score: 0.99 };

/** A 9:16 project: talk.mp4 (1080x1920) full frame on V1, under a Text track. */
function project(opts: { width?: number; height?: number; footage?: Partial<{ transform: { x: number; y: number; scale: number; rotation: number } }> } = {}) {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: 30, width: opts.width ?? W, height: opts.height ?? H } });
  const talk: MediaItem = { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 }, proxy: null };
  exec({ type: 'addMedia', media: talk });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'v1', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 300, ...(opts.footage?.transform ? { transform: opts.footage.transform } : {}) } });
  exec({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
  return { ed, exec, video };
}

const faceAt = (faces: FaceBox[]) => (a: FaceAsk) => (a.path.endsWith('talk.mp4') ? faces : []);
const box = (ed: Editor, id: string): PixelBox => {
  const clip = ed.doc.clips.find((c) => c.id === id)!;
  return safeItemBox(ed.doc, clip, ed.doc.tracks.find((t) => t.id === clip.trackId)!, clip.start)!;
};
const overlap = (a: PixelBox, b: PixelBox) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

describe('the face model: tiles, input and output', () => {
  it('a wide frame is one run; a tall one is read in overlapping windows (the last flush with the bottom) and once whole', () => {
    const wide = facePlan(1920, 1080);
    expect(wide).toMatchObject({ width: 320, height: 180 });
    expect(wide.tiles).toEqual([{ x: 0, y: 0, w: 320, h: 180, k: 1 }]);
    const tall = facePlan(1080, 1920);
    expect(tall.width).toBe(320);
    expect(tall.height).toBe(568);
    const windows = tall.tiles.filter((t) => t.k === 1);
    expect(windows[0].y).toBe(0);
    expect(windows.at(-1)!.y + windows.at(-1)!.h).toBe(568);
    for (let i = 1; i < windows.length; i += 1) expect(windows[i].y - windows[i - 1].y).toBeLessThanOrEqual(160);
    // Every row is in a window; and the whole frame once, letterboxed into the input.
    const whole = tall.tiles.find((t) => t.k < 1)!;
    expect(whole).toMatchObject({ x: 0, y: 0, w: 320, h: 568 });
    expect(Math.round(whole.h * whole.k)).toBe(FACE_INPUT_H);
    expect(facePlan(0, 100).tiles).toEqual([]);
  });

  it('the input is planar RGB at (v - 127) / 128, the tile at the top-left, the rest grey', () => {
    const w = 4;
    const h = 2;
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i += 1) rgb.set([255, 127, 0], i * 3);
    const x = faceInput(rgb, w, h, { x: 0, y: 0, w, h, k: 1 });
    const n = FACE_INPUT_W * FACE_INPUT_H;
    expect(x.length).toBe(3 * n);
    expect(x[0]).toBeCloseTo(1, 2);
    expect(x[n]).toBe(0);
    expect(x[2 * n]).toBeCloseTo(-127 / 128, 5);
    // Outside the tile: the mean (0).
    expect(x[10]).toBe(0);
    expect(x[FACE_INPUT_W * 5]).toBe(0);
  });

  it('candidates above the score become boxes in the whole frame; overlapping and cut-off boxes merge', () => {
    // Two candidates: a face (0.9) and background (0.2), in a window 160 rows down a 320 x 568 frame.
    const scores = [0.1, 0.9, 0.8, 0.2];
    const boxes = [0.25, 0.25, 0.5, 0.5, 0, 0, 1, 1];
    const tile = { x: 0, y: 160, w: 320, h: 240, k: 1 };
    const faces = tileFaces(scores, boxes, tile, 320, 568);
    expect(faces).toHaveLength(1);
    expect(faces[0].x0).toBeCloseTo(80 / 320, 5);
    expect(faces[0].y0).toBeCloseTo((160 + 60) / 568, 5);
    expect(faces[0].y1).toBeCloseTo((160 + 120) / 568, 5);
    const a: FaceBox = { x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.3, score: 0.95 };
    const sameFace: FaceBox = { x0: 0.11, y0: 0.1, x1: 0.31, y1: 0.31, score: 0.9 };
    const cut: FaceBox = { x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.3, score: 0.97 };
    const other: FaceBox = { x0: 0.6, y0: 0.6, x1: 0.8, y1: 0.8, score: 0.8 };
    const merged = mergeFaces([a, sameFace, cut, other]);
    expect(merged).toHaveLength(2);
    // The cut-off box (best score) gave way to the whole face.
    expect(merged[0].y0).toBeCloseTo(0.1, 5);
    expect(merged[0].y1).toBeGreaterThanOrEqual(0.3);
    expect(merged[1]).toMatchObject({ x0: 0.6, y0: 0.6 });
  });
});

describe('covers the subject: the overlap math', () => {
  it('a title over the face is listed with the share of the face; one beside it, or a tiny face, is not', () => {
    const { ed, exec } = project();
    // The face: x 432-648, y 576-806 in the frame. The title centred on it, and one low in the frame.
    exec({ type: 'addClip', clip: { id: 'day', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60, transform: { x: 0, y: 691 - 960, scale: 1, rotation: 0 } } });
    exec({ type: 'addClip', clip: { id: 'away', trackId: 'tx', mediaId: null, text: 'Away', start: 90, in: 0, out: 60, transform: { x: 0, y: 300, scale: 1, rotation: 0 } } });
    const r = checkSubjects(ed.doc, faceAt([FACE]));
    expect(r.pending).toBe(0);
    expect(r.issues.map((i) => i.clipId)).toEqual(['day']);
    const i = r.issues[0];
    expect(i.face).toEqual({ x0: 432, y0: 576, x1: 648, y1: 806 });
    expect(i.share).toBeCloseTo(coveredShare(box(ed, 'day'), i.face), 2);
    expect(i.message).toBe(`Title "Day 1" covers a face at 0:00 (${Math.round(i.share * 100)}% of the face)`);
    expect(i.note).toBe('Covers a face at 0:00');
    // A face 3% of the frame high (a crowd far away) does not count.
    expect(checkSubjects(ed.doc, faceAt([{ x0: 0.45, y0: 0.35, x1: 0.48, y1: 0.38, score: 0.9 }])).issues).toEqual([]);
    // Below the threshold: a box touching the face's edge.
    expect(coveredShare({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 9, y0: 0, x1: 19, y1: 10 })).toBeCloseTo(0.1, 5);
    expect(coveredShare({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 20, y0: 0, x1: 30, y1: 10 })).toBe(0);
  });

  it('frames not read yet are pending, never a pass; the asks are a few frames per clip, each once', () => {
    const { ed, exec } = project();
    exec({ type: 'addClip', clip: { id: 'day', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60 } });
    exec({ type: 'addClip', clip: { id: 'two', trackId: 'tx', mediaId: null, text: 'Two', start: 60, in: 0, out: 60 } });
    expect(checkSubjects(ed.doc, () => undefined)).toEqual({ issues: [], pending: 2 });
    const asks = subjectAsks(ed.doc);
    expect(asks.every((a) => a.path === '/p/media/talk.mp4' && !a.still)).toBe(true);
    expect(new Set(asks.map((a) => a.key)).size).toBe(asks.length);
    // Start, middle and end of each (frame 59 and 60 are both about 2.0 s: one read).
    expect(subjectFrames(ed.doc.clips.find((c) => c.id === 'day')!)).toEqual([0, 30, 59]);
    expect(asks.map((a) => a.seconds)).toEqual([0, 1, 2, 3, 4]);
    // Only the range asked about.
    expect(subjectAsks(ed.doc, { from: 60, to: 90 }).map((a) => a.seconds)).toEqual([2, 2.5, 3]);
  });

  it('the face is placed where the footage shows it (its transform), and footage above the text does not count', () => {
    // talk.mp4 at half size, 200 px right of the centre: its face is at x 686-794, y 768-883.
    const { ed, exec } = project({ footage: { transform: { x: 200, y: 0, scale: 0.5, rotation: 0 } } });
    exec({ type: 'addClip', clip: { id: 'day', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60, transform: { x: 740 - 540, y: 825 - 960, scale: 0.5, rotation: 0 } } });
    const i = checkSubjects(ed.doc, faceAt([FACE])).issues[0];
    expect(i.face).toEqual({ x0: 686, y0: 768, x1: 794, y1: 883 });
    // Text BELOW the footage (a lower track) is not over it.
    exec({ type: 'moveTrack', trackId: 'tx', toIndex: ed.doc.tracks.length - 1 });
    expect(checkSubjects(ed.doc, faceAt([FACE])).issues).toEqual([]);
  });
});

describe('covers the subject: the clear spot', () => {
  it('moves the title to the nearest place clear of the face, the safe zones and other text', () => {
    const { ed, exec } = project();
    exec({ type: 'addClip', clip: { id: 'day', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60, transform: { x: 0, y: 691 - 960, scale: 1, rotation: 0 } } });
    exec({ type: 'addTrack', track: { id: 'tx2', name: 'Text 2', kind: 'text' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 'other', trackId: 'tx2', mediaId: null, text: 'Another line', start: 0, in: 0, out: 60, transform: { x: 0, y: 200, scale: 1, rotation: 0 } } });
    const lookup = faceAt([FACE]);
    const spot = clearSpot(ed.doc, 'day', lookup)!;
    expect(spot).not.toBeNull();
    expect(spot.smaller).toBe(false);
    exec({ type: 'setClipFrame', clipId: 'day', transform: spot.transform });
    const moved = box(ed, 'day');
    expect({ x0: Math.round(moved.x0), y0: Math.round(moved.y0), x1: Math.round(moved.x1), y1: Math.round(moved.y1) }).toEqual(spot.box);
    // Clear of the face, of every unsafe area and of the other title.
    expect(checkSubjects(ed.doc, lookup).issues).toEqual([]);
    expect(overlap(moved, { x0: 432, y0: 576, x1: 648, y1: 806 })).toBe(0);
    for (const a of unsafeAreas(zoneSet(activePlatforms(ed.doc.settings))!)) expect(overlap(moved, { x0: a.x0 * W, y0: a.y0 * H, x1: a.x1 * W, y1: a.y1 * H })).toBe(0);
    expect(overlap(moved, box(ed, 'other'))).toBe(0);
    // The free area is a real rectangle inside the frame.
    expect(spot.freeArea!.x1 - spot.freeArea!.x0).toBeGreaterThan(100);
  });

  it('shrinks the clip when it does not fit at its size; nothing for keyframed clips', () => {
    // A wide frame, wide footage with a face across it: above the face is a band only 80% of the title's height.
    const { ed, exec } = project({ width: 1920, height: 1080 });
    exec({ type: 'addMedia', media: { id: 'wide', path: '/p/media/wide.mp4', name: 'wide.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: false, width: 1920, height: 1080, fps: 30 }, proxy: null } });
    exec({ type: 'addTrack', track: { id: 'vw', name: 'Wide', kind: 'video' }, index: 1 });
    exec({ type: 'addClip', clip: { id: 'w1', trackId: 'vw', mediaId: 'wide', start: 0, in: 0, out: 300 } });
    exec({ type: 'addClip', clip: { id: 'big', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60, transform: { x: 0, y: 0, scale: 3, rotation: 0 } } });
    const b = box(ed, 'big');
    const band = 0.8 * (b.y1 - b.y0);
    // The face's room starts 35% of its height above it; it runs to 95% down. Room top = 54 + band.
    const y0 = (54 + band + 0.3325 * 1080) / 1.35;
    const huge: FaceBox = { x0: 0, y0: y0 / 1080, x1: 1, y1: 0.95, score: 0.99 };
    const wideLookup = (a: FaceAsk) => (a.path.endsWith('wide.mp4') ? [huge] : []);
    const spot = clearSpot(ed.doc, 'big', wideLookup);
    expect(spot).not.toBeNull();
    expect(spot!.smaller).toBe(true);
    expect(spot!.transform.scale).toBeLessThan(3);
    expect(spot!.box.y1).toBeLessThanOrEqual(Math.ceil(54 + band) + 1);
    // A picture-in-picture that moves by keyframes: its keyframes are moved, not its transform.
    exec({ type: 'addTrack', track: { id: 'pip', name: 'PiP', kind: 'video' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 'keyed', trackId: 'pip', mediaId: 'wide', start: 100, in: 0, out: 60, transform: { x: 0, y: 0, scale: 0.3, rotation: 0 } } });
    exec({ type: 'setKeyframes', clipId: 'keyed', keyframes: { y: [{ at: 0, value: 0 }, { at: 30, value: 100 }] } });
    expect(ed.doc.clips.find((c) => c.id === 'keyed')!.keyframes?.y).toHaveLength(2);
    expect(clearSpot(ed.doc, 'keyed', wideLookup)).toBeNull();
    // Frames not read yet: no spot.
    expect(clearSpot(ed.doc, 'big', () => undefined)).toBeNull();
  });
});

describe('covers the subject: the background worker', () => {
  function engine(o: { failSetup?: boolean; badPath?: string } = {}) {
    let running = 0;
    const log = { maxRunning: 0, reads: 0, detects: 0, idles: 0 };
    const e: SubjectEngine = {
      ensureReady: async () => {
        if (o.failSetup) throw new Error('offline');
      },
      readFrame: async (file, width, height) => {
        log.reads += 1;
        if (file.real === o.badPath) throw new Error('unreadable');
        return new Uint8Array(width * height * 3);
      },
      detect: async () => {
        running += 1;
        log.maxRunning = Math.max(log.maxRunning, running);
        log.detects += 1;
        await new Promise((r) => setTimeout(r, 15));
        running -= 1;
        return [FACE];
      },
      idle: () => void (log.idles += 1),
    };
    return { e, log };
  }
  const ask = (path: string, seconds: number): FaceAsk => ({ key: `${path}|${seconds}`, path, still: false, seconds, width: 1080, height: 1920 });

  it('reads one frame at a time, keeps what it found, and answers missing frames as pending', async () => {
    const { e, log } = engine({ badPath: '/real/bad.mp4' });
    const svc = new SubjectService({ engine: e, resolve: async (p) => (p.includes('untrusted') ? null : { real: p.replace('/p/', '/real/'), stamp: 's1' }), idleMs: 20 });
    const asks = [ask('/p/a.mp4', 0), ask('/p/a.mp4', 1), ask('/p/bad.mp4', 0), ask('/p/untrusted.mp4', 0)];
    // Without waiting: nothing known yet (but the untrusted file is answered: no faces known).
    const first = await svc.faces(asks, 0);
    expect([...first]).toEqual([['/p/untrusted.mp4|0', null]]);
    const all = await svc.faces(asks, 2000);
    expect(all.get('/p/a.mp4|0')).toEqual([FACE]);
    expect(all.get('/p/bad.mp4|0')).toBeNull();
    expect(log.maxRunning).toBe(1);
    expect(log.reads).toBe(3);
    // Asked again: from the cache, no new reads.
    await svc.faces(asks, 2000);
    expect(log.reads).toBe(3);
    await new Promise((r) => setTimeout(r, 60));
    expect(log.idles).toBeGreaterThan(0);
    // A project switch stops the work in hand; the next asks are read again as usual.
    svc.stop();
    const again = await svc.faces([ask('/p/b.mp4', 3)], 2000);
    expect(again.get('/p/b.mp4|3')).toEqual([FACE]);
    svc.stop();
  });

  it('when the model cannot be set up (offline) the check is off for a while and asks stay pending', async () => {
    const { e, log } = engine({ failSetup: true });
    const svc = new SubjectService({ engine: e, resolve: async (p) => ({ real: p, stamp: 's' }), retryMs: 60_000 });
    const r = await svc.faces([ask('/p/a.mp4', 0)], 500);
    expect(r.size).toBe(0);
    expect(svc.unavailable).toBe('offline');
    expect(log.reads).toBe(0);
    svc.stop();
  });

  it('only well-formed asks come in from the editor', () => {
    expect(checkFaceAsk({ key: 'k', path: '/a.mp4', still: false, seconds: 1, width: 10, height: 10 })).toEqual({ key: 'k', path: '/a.mp4', still: false, seconds: 1, width: 10, height: 10 });
    for (const bad of [null, { key: 'k', path: '', seconds: 1, width: 1, height: 1 }, { key: 'k', path: '/a', seconds: -1, width: 1, height: 1 }, { key: 'k', path: '/a', seconds: 1, width: 0, height: 1 }, { key: 1, path: '/a', seconds: 1, width: 1, height: 1 }])
      expect(checkFaceAsk(bad)).toBeNull();
  });
});

describe('covers the subject: what agents get', () => {
  let workerPath = '';
  let cleanup = () => {};
  beforeAll(async () => {
    ({ workerPath, cleanup } = await buildSandboxWorker());
  });
  afterAll(() => cleanup());

  const source = (faces: FaceBox[], unavailable: string | null = null): SubjectSource => ({
    faces: async (asks) => new Map(unavailable ? [] : asks.map((a) => [a.key, a.path.endsWith('talk.mp4') ? faces : []] as [string, FaceBox[]])),
    unavailable,
  });

  it('run_script lists the changed title over a face, with a clearSpot call that fixes it in one step', async () => {
    const { ed } = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath, subjects: source([FACE]) });
    let read = await svc.readProject();
    const r = await svc.runScript({ version: read.version, code: `await cutroom.addText({ kind: 'title', text: 'Day 1', start: 0, length: '2s', position: { y: -269 } }); await cutroom.addText({ kind: 'title', text: 'Fine', start: '3s', length: '1s', position: { y: 300 } });` }, AGENT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.subjects!.issues).toHaveLength(1);
    const i = r.subjects!.issues[0];
    expect(i).toMatchObject({ kind: 'title', text: 'Day 1', time: '0:00', track: 'T1' });
    expect(i.message).toMatch(/^Title "Day 1" covers a face at 0:00 \(\d+% of the face\)$/);
    expect(i.clearSpot!.call).toMatch(/^await cutroom\.setFrame\(".+", \{ transform: \{ x: -?\d+, y: -?\d+, scale: [\d.]+ \} \}\)$/);
    expect(r.subjects!.note).toMatch(/clearSpot\.call/);
    // Claude runs the call: the next result has nothing to say.
    read = await svc.readProject();
    const fix = await svc.runScript({ version: read.version, code: i.clearSpot!.call }, AGENT);
    expect(fix.ok && fix.subjects).toBeFalsy();
    expect(await svc.subjectReport(0, 60, 0)).toBeNull();
  });

  it('pending and off: render_preview says so instead of passing; no source, no report', async () => {
    const { ed, exec } = project();
    exec({ type: 'addClip', clip: { id: 'day', trackId: 'tx', mediaId: null, text: 'Day 1', start: 0, in: 0, out: 60 } });
    const off = new AgentService(new EditorHost(ed), { workerPath, subjects: source([FACE], 'offline') });
    const r = await off.subjectReport(0, 60, 0);
    expect(r).toMatchObject({ issues: [], pending: 1 });
    expect(r!.note).toMatch(/face check is off.*offline/);
    expect(await new AgentService(new EditorHost(ed), { workerPath }).subjectReport(0, 60, 0)).toBeNull();
  });
});

describe('the locked face page and the pinned model', () => {
  it('the scheme serves only the page and the pinned files by name', () => {
    const page = '/app/renderer';
    const files = new Map([[FACE_MODEL.name, '/data/subjects/v/ultraface-rfb-320.onnx']]);
    expect(subjectRequestTarget(`${SUBJECT_SCHEME}://page/subject.html`, page, files)).toEqual({ kind: 'page', path: join(page, 'subject.html') });
    expect(subjectRequestTarget(`${SUBJECT_SCHEME}://page/files/${FACE_MODEL.name}`, page, files)).toEqual({ kind: 'file', file: '/data/subjects/v/ultraface-rfb-320.onnx' });
    for (const bad of [
      `${SUBJECT_SCHEME}://page/index.html`,
      `${SUBJECT_SCHEME}://page/cutout.html`,
      `${SUBJECT_SCHEME}://page/files/other.onnx`,
      `${SUBJECT_SCHEME}://page/files/../x.onnx`,
      `${SUBJECT_SCHEME}://page/assets/../../etc/passwd`,
      `${SUBJECT_SCHEME}://evil/subject.html`,
      `${SUBJECT_SCHEME}://page/subject.html?x=1`,
      'https://example.com/m.onnx',
    ])
      expect(subjectRequestTarget(bad, page, files)).toBeNull();
    expect(subjectRequestAllowed('https://example.com/')).toBe(false);
    expect(subjectRequestAllowed(`${SUBJECT_SCHEME}://page/subject.html`)).toBe(true);
    expect(SUBJECT_CSP).toContain("default-src 'none'");
    expect(SUBJECT_CSP).not.toMatch(/'unsafe-eval'|https?:/);
  });

  it('the model is pinned to a commit with its size and SHA-256; the runtime is Remove background\'s own files', () => {
    expect(FACE_MODEL.url).toMatch(/^https:\/\/raw\.githubusercontent\.com\/Linzaer\/Ultra-Light-Fast-Generic-Face-Detector-1MB\/[0-9a-f]{40}\/models\/onnx\/version-RFB-320\.onnx$/);
    expect(FACE_MODEL.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(FACE_MODEL.bytes).toBe(1_270_727);
    expect(SUBJECT_RUNTIME.map((a) => a.name)).toEqual(['ort.webgpu.min.mjs', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']);
    const lic = readFileSync(join(__dirname, '../../LICENSES/subject-check.md'), 'utf8');
    expect(lic).toContain(FACE_MODEL.sha256);
    expect(lic).toContain('MIT License');
    expect(lic).toContain('Public domain');
  });
});

describe('the editing guide', () => {
  it('is in every chat prompt, short; the full page is api_docs page "editing", within its size', async () => {
    const { ed } = project();
    for (const mode of ['normal', 'plan'] as const) expect(chatSystemPrompt(mode, ed.doc)).toContain(EDITING_GUIDE_PROMPT);
    expect(chatSystemPrompt('normal')).toContain(EDITING_GUIDE_PROMPT);
    expect(EDITING_GUIDE_PROMPT.length).toBeLessThan(2000);
    expect(EDITING_GUIDE_PROMPT).toMatch(/faces, hands doing the demo, the product/);
    expect(EDITING_GUIDE_PROMPT).toMatch(/LOOK before you report/);
    // Two tiers: universal craft, and style defaults that depend on the video (said when assumed).
    expect(EDITING_GUIDE_PROMPT).toMatch(/Universal craft/);
    expect(EDITING_GUIDE_PROMPT).toMatch(/SAY which defaults you assumed/);
    expect(EDITING_GUIDE_PROMPT).toMatch(/only for short vertical videos/);
    expect(EDITING_GUIDE_PROMPT).toMatch(/"pacing"/);
    expect(EDITING_GUIDE_DOC.length).toBeLessThan(9000);
    for (const topic of ['# Part 1: Universal craft', '# Part 2: Style defaults', '## Text, captions, titles and stickers', '## Cuts', '## Audio', '## Picture', '## Process', '3 words a second', 'J and L cuts', 'flashFrame', 'nearBeat', 'midWord', 'audioPop', 'clearSpot', 'Short vertical', 'Talking head']) expect(EDITING_GUIDE_DOC).toContain(topic);
    const tool = TOOLS.find((t) => t.name === 'api_docs')!;
    const read = async (args: Record<string, unknown>) => ((await tool.run(args, {} as ToolEnv)).content[0] as { text: string }).text;
    expect(await read({ page: 'editing' })).toBe(EDITING_GUIDE_DOC);
    expect(await read({})).toBe(API_PAGES.api);
    expect(tool.description).toContain('page: "editing"');
    // The API reference does not carry the guide (its own size budget is untouched).
    expect(API_DOCS).not.toContain('# Editing guide');
    expect(MCP_INSTRUCTIONS).toContain('page: "editing"');
  });
});

// ------------------------------------------------------------------ the real model
const modelFile = process.env.CUTROOM_TEST_FACE_MODEL ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'cutroom-tests', 'subject', FACE_MODEL.name);
const ffmpeg = findTool('ffmpeg');
const portrait = join(__dirname, '../fixtures/face-portrait-500.jpg');

describe.skipIf(!ffmpeg || !existsSync(modelFile))('the real face model on a public-domain portrait (from the test cache; skipped without it)', () => {
  async function detect(vf: string, w: number, h: number): Promise<FaceBox[]> {
    const ort = await import('onnxruntime-web');
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(readFileSync(modelFile), { executionProviders: ['wasm'], logSeverityLevel: 3 });
    const plan = facePlan(w, h);
    const r = spawnSync(ffmpeg!, ['-v', 'error', '-i', portrait, '-vf', `${vf},scale=${plan.width}:${plan.height}:flags=area,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 });
    expect(r.status).toBe(0);
    const rgb = new Uint8Array(r.stdout);
    expect(rgb.length).toBe(plan.width * plan.height * 3);
    const found: FaceBox[] = [];
    for (const tile of plan.tiles) {
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', faceInput(rgb, plan.width, plan.height, tile), [1, 3, FACE_INPUT_H, FACE_INPUT_W]) });
      found.push(...tileFaces(out.scores.data as Float32Array, out.boxes.data as Float32Array, tile, plan.width, plan.height));
    }
    return mergeFaces(found);
  }

  it('is the pinned file, and finds the one face where it is (as shot, and padded into a 9:16 frame)', async () => {
    expect(createHash('sha256').update(readFileSync(modelFile)).digest('hex')).toBe(FACE_MODEL.sha256);
    // The portrait (500 x 625): the face is about x 240-345, y 95-200.
    const faces = await detect('null', 500, 625);
    expect(faces).toHaveLength(1);
    const f = faces[0];
    expect(f.x0 * 500).toBeGreaterThan(210);
    expect(f.x1 * 500).toBeLessThan(375);
    expect(f.y0 * 625).toBeGreaterThan(60);
    expect(f.y1 * 625).toBeLessThan(240);
    // In a 9:16 frame (the portrait in the top half of 1080 x 1920, black below): the tiles find it too.
    const tall = await detect('scale=1080:1350,pad=1080:1920:0:0', 1080, 1920);
    expect(tall).toHaveLength(1);
    const cx = (tall[0].x0 + tall[0].x1) / 2;
    const cy = (tall[0].y0 + tall[0].y1) / 2;
    expect(cx).toBeGreaterThan(0.45);
    expect(cx).toBeLessThan(0.7);
    expect(cy * 1920).toBeGreaterThan(150);
    expect(cy * 1920).toBeLessThan(400);
  }, 60_000);

  it('finds nothing in a plain grey picture', async () => {
    expect(await detect('drawbox=x=0:y=0:w=iw:h=ih:color=gray:t=fill', 500, 625)).toEqual([]);
  }, 60_000);
});
