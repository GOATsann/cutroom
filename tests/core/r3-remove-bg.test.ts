/**
 * Remove background. The matte's math (sizes, the model's input and output, MODNet's
 * one-frame delay, the EMA with its motion guard, feathering), cache keys and ranges, the download's
 * size-and-hash check, the locked page's scheme and session, the command (rules, undo, Reset, who,
 * History, the project file), the agent API and read_project's status, the job queue, and on real
 * ffmpeg: a synthetic "person" cut out by a stand-in model, the preview copy's frames against the
 * export (the same matte, scaled the same way), and the apply order (remove background, key, look,
 * mask). The real model runs only when it is in the test cache (skipped otherwise).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EMA_MIN_K,
  Editor,
  MATTE_MODEL_ID,
  MatteSmoother,
  OFD_THRESHOLD,
  cutoutCovers,
  cutoutRange,
  despill,
  emaStep,
  feather,
  hexRgb,
  keyAlphaUV,
  keyChroma,
  lookAt,
  matteFromOutput,
  modelInput,
  modelSize,
  oneFrameDelay,
  previewSize,
  smoothMattes,
  validateCommand,
  validateProjectFile,
  type Author,
  type CommandBody,
  type Doc,
  type MediaItem,
} from '../../src/core';
import { ScriptSession, setCutoutLookup } from '../../src/api/session';
import { askCovers, askKey, checkCutoutAsk, coveringAsk, cutoutAsk, wantsCutout, type CutoutPageJob } from '../../src/shared/cutout';
import { needsRetimeCopy } from '../../src/shared/retime';
import { CUTOUT_ASSETS, ensureCutoutAssets, cutoutAssetsReady, type CutoutAsset } from '../../src/main/cutout/assets';
import { CUTOUT_CSP, CUTOUT_SCHEME, cutoutHeaders, cutoutRequestAllowed, cutoutRequestTarget } from '../../src/main/cutout/protocol';
import { CutoutError, cutoutName, cutoutPlan, makeCutout, modelReadArgs, type CutoutEngine, type CutoutPage, type CutoutRequest } from '../../src/main/cutout/job';
import { openPortPage, type PortLike } from '../../src/main/cutout/portPage';
import { CutoutManager, stampNow } from '../../src/main/cutout/manager';
import { lockRenderSession } from '../../src/main/animation/protocol';
import { TaskRegistry } from '../../src/main/tasks';
import { findTool } from '../../src/main/ffprobe';
import { buildExportPlan, planRuns, type ExportOptions } from '../../src/main/export/plan';
import { filterGraphFlagSync } from '../../src/main/export/target';
import { prepareEffectRasters } from '../../src/main/export/effectRasters';
import { removeBgBlocked } from '../../src/renderer/src/clipTools';
import { SOFTWARE_HDR_ENCODER } from '../../src/main/export/hdrEncoder';
import { ensureHdrExportLuts } from '../../src/main/tonemap';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

// ------------------------------------------------------------------ the matte's math

describe('the matte: sizes, the model input and output', () => {
  it('the model sees the shorter side at 288, every side a multiple of 32; the preview copy at most 720p, even', () => {
    expect(modelSize(1920, 1080)).toEqual({ width: 512, height: 288 });
    expect(modelSize(1080, 1920)).toEqual({ width: 288, height: 512 });
    expect(modelSize(3840, 2160)).toEqual({ width: 512, height: 288 });
    expect(modelSize(640, 480)).toEqual({ width: 384, height: 288 });
    expect(previewSize(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(previewSize(1080, 1920)).toEqual({ width: 720, height: 1280 });
    expect(previewSize(160, 96)).toEqual({ width: 160, height: 96 });
    expect(previewSize(641, 361)).toEqual({ width: 640, height: 360 });
  });

  it('normalizes RGB to -1..1, planar; turns the model\'s 0..1 into 8 bits', () => {
    const t = modelInput(new Uint8Array([0, 255, 204, 255, 0, 51]), 2, 1);
    expect([...t].map((v) => Math.round(v * 1000) / 1000)).toEqual([-1, 1, 1, -1, 0.6, -0.6]);
    expect([...matteFromOutput([-0.2, 0, 0.5, 0.999, 1.3])]).toEqual([0, 0, 128, 255, 255]);
    expect(() => modelInput(new Uint8Array(5), 2, 1)).toThrow(/wrong size/);
  });
});

describe('temporal smoothing', () => {
  const px = (...v: number[]) => Uint8Array.from(v);

  it("MODNet's one-frame delay removes a one-frame flicker and keeps real change", () => {
    const out = new Uint8Array(4);
    // pixel 0: 200, 20, 200 (a flicker); pixel 1: 0, 128, 255 (a ramp: real change); pixel 2: still; pixel 3: a small wobble.
    oneFrameDelay(px(200, 0, 90, 100), px(20, 128, 90, 100 + OFD_THRESHOLD), px(200, 255, 90, 100), out);
    expect([...out]).toEqual([200, 128, 90, 100 + OFD_THRESHOLD]);
  });

  it('the EMA halves small changes and lets real movement through at once', () => {
    const s = px(100, 100, 100);
    emaStep(s, px(110, 0, 100));
    expect(s[0]).toBe(Math.round(100 + EMA_MIN_K * 10));
    expect(s[1]).toBe(0);
    expect(s[2]).toBe(100);
  });

  it('feathering keeps flat areas and softens an edge symmetrically', () => {
    const w = 6;
    const h = 3;
    const src = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) for (let x = 3; x < w; x += 1) src[y * w + x] = 255;
    const out = new Uint8Array(w * h);
    feather(src, w, h, out);
    expect([...out.subarray(w, 2 * w)]).toEqual([0, 0, 64, 191, 255, 255]);
    const flat = new Uint8Array(w * h).fill(77);
    feather(flat, w, h, out);
    expect(out.every((v) => v === 77)).toBe(true);
  });

  it('every frame comes out once, in order, one frame late; flicker drops and a moving edge does not lag', () => {
    const W = 8;
    const frames: Uint8Array[] = [];
    // A flickering grey (noise of +-20 on 128) on the left; an edge moving right by one pixel a frame.
    for (let t = 0; t < 10; t += 1) {
      const f = new Uint8Array(W);
      f[0] = 128 + (t % 2 ? 20 : -20);
      for (let x = 2; x < W; x += 1) f[x] = x <= 2 + t * 0.5 ? 255 : 0;
      frames.push(f);
    }
    const s = new MatteSmoother(W, 1);
    expect(s.push(frames[0])).toBeNull();
    const out = smoothMattes(frames, W, 1);
    expect(out).toHaveLength(10);
    const swing = (list: Uint8Array[]) => Math.max(...list.slice(2).map((f) => f[0])) - Math.min(...list.slice(2).map((f) => f[0]));
    expect(swing(out)).toBeLessThan(swing(frames) / 2);
    // The edge: where the raw matte is fully on, the smoothed one is mostly on too (no ghost behind it).
    for (let t = 2; t < 10; t += 1) for (let x = 3; x < W - 1; x += 1) if (frames[t][x - 1] === 255 && frames[t][x + 1] === 255 && frames[t][x] === 255) expect(out[t][x]).toBeGreaterThan(200);
    expect(() => s.push(new Uint8Array(3))).toThrow(/wrong size/);
  });
});

// ------------------------------------------------------------------ keys, ranges, asks

describe('cache keys and ranges', () => {
  const base: CutoutRequest = { path: '/m/talk.mp4', stamp: '100:5', from: 0, to: 90, fps: 30, width: 1920, height: 1080, color: { matrix: 'bt709', range: 'tv' } };

  it('a cut-out is keyed by the file and its identity, the frames, the rate, the tone map and the model', () => {
    const k = cutoutName(base);
    expect(k).toMatch(/^cutout-[0-9a-f]{32}$/);
    expect(cutoutName({ ...base })).toBe(k);
    for (const change of [{ stamp: '101:5' }, { from: 1 }, { to: 91 }, { fps: 25 }, { toneMap: { path: 'libplacebo' as const, key: 'tm3' } }, { path: '/m/other.mp4' }]) expect(cutoutName({ ...base, ...change })).not.toBe(k);
    expect(MATTE_MODEL_ID).toMatch(/modnet/);
  });

  it('covers the clip with a second each side; a trim inside the handles keeps it; a freeze frame needs one frame', () => {
    expect(cutoutRange({ in: 960, out: 1020 }, 3000, 30)).toEqual({ from: 930, to: 1050 });
    expect(cutoutRange({ in: 10, out: 990 }, 1000, 30)).toEqual({ from: 0, to: 1000 });
    expect(cutoutRange({ in: 40, out: 41, hold: true }, 3000, 30)).toEqual({ from: 40, to: 41 });
    // A short file (20 s or less) is cut out whole: any trim keeps it.
    expect(cutoutRange({ in: 60, out: 120 }, 300, 30)).toEqual({ from: 0, to: 300 });
    expect(cutoutRange({ in: 40, out: 41, hold: true }, 300, 30)).toEqual({ from: 0, to: 300 });
    // A trim past the handles of a long file: only the new frames go through the model.
    expect(cutoutPlan(900, 1100, { from: 930, to: 1050 })).toEqual({ model: [[900, 930], [1050, 1100]], copy: [930, 1050] });
    expect(cutoutPlan(0, 50, { from: 100, to: 200 })).toEqual({ model: [[0, 50]], copy: null });
    expect(cutoutPlan(0, 50, null)).toEqual({ model: [[0, 50]], copy: null });
    expect(cutoutCovers({ from: 30, to: 150 }, { in: 35, out: 140 })).toBe(true);
    expect(cutoutCovers({ from: 30, to: 150 }, { in: 20, out: 140 })).toBe(false);
    expect(cutoutCovers({ from: 30, to: 150 }, { in: 149, out: 400, hold: true })).toBe(true);
  });

  it('asks: made from a clip, reused when one holds the clip, and checked when they come over IPC', () => {
    const m = { id: 'm', path: '/m/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 100, hasVideo: true, hasAudio: true, width: 1920, height: 1080, fps: 30 }, proxy: null } as MediaItem;
    const clip = { id: 'c', trackId: 'v', mediaId: 'm', start: 0, in: 60, out: 120, editedBy: USER, removeBg: true as const };
    const a = cutoutAsk(clip, m, 30);
    expect(a).toEqual({ path: '/m/talk.mp4', from: 30, to: 150, fps: 30 });
    expect(askKey(a)).toBe('/m/talk.mp4|30|30|150');
    expect(coveringAsk([a], { ...clip, in: 70, out: 110 }, m, 30)).toBe(a);
    expect(coveringAsk([a], { ...clip, in: 0, out: 110 }, m, 30)).toBeNull();
    expect(coveringAsk([a], clip, m, 25)).toBeNull();
    expect(checkCutoutAsk('/m/a.mp4', 0, 10, 30)).toEqual({ path: '/m/a.mp4', from: 0, to: 10, fps: 30 });
    const bads: [unknown, unknown, unknown, unknown][] = [['', 0, 10, 30], ['/a', 10, 10, 30], ['/a', -1, 10, 30], ['/a', 0.5, 10, 30], ['/a', 0, 10, 0], [7, 0, 10, 30]];
    for (const [p, f, t, r] of bads) expect(checkCutoutAsk(p, f, t, r)).toBeNull();
    expect(wantsCutout(clip, m, 'video')).toBe(true);
    expect(wantsCutout(clip, m, 'audio')).toBe(false);
    expect(wantsCutout({ ...clip, removeBg: undefined }, m, 'video')).toBe(false);
    // A still: one picture, whatever the clip's times.
    const png = { ...m, path: '/m/me.png', kind: 'image' } as MediaItem;
    const sa = cutoutAsk({ ...clip, mediaId: 'p' }, png, 30);
    expect(sa).toEqual({ path: '/m/me.png', from: 0, to: 1, fps: 30, still: true });
    expect(coveringAsk([sa], { ...clip, in: 500, out: 900 }, png, 30)).toBe(sa);
    expect(askCovers(sa, '/m/me.png', 25, { in: 7, out: 9 })).toBe(true);
    expect(wantsCutout(clip, png, 'video')).toBe(true);
    expect(checkCutoutAsk('/m/me.png', 0, 1, 30, true)).toEqual(sa);
    expect(checkCutoutAsk('/m/me.png', 0, 2, 30, true)).toBeNull();
    // No sped-up preview copy for a cut-out clip (it has no see-through background).
    expect(needsRetimeCopy({ ...clip, length: 240, speed: 0.25 }, m, 'video')).toBe(false);
  });
});

// ------------------------------------------------------------------ the download

describe('the model download: size and SHA-256', () => {
  let server: Server;
  let port = 0;
  let dir = '';
  const hits: string[] = [];
  const body = Buffer.from('a tiny stand-in for the model');
  const sha = createHash('sha256').update(body).digest('hex');
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-r3-assets-'));
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'Content-Length': String(body.length) });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  const asset = (over: Partial<CutoutAsset> = {}): CutoutAsset => ({ name: 'modnet.onnx', url: `http://127.0.0.1:${port}/model.onnx`, sha256: sha, bytes: body.length, ...over });

  it('downloads a file that matches, keeps it, and does not download it again', async () => {
    const d = join(dir, 'ok');
    const seen: number[] = [];
    const paths = await ensureCutoutAssets(d, { assets: [asset()], allowHttp: true, progress: (p) => seen.push(p) });
    expect(readFileSync(paths['modnet.onnx'])).toEqual(body);
    expect(seen.at(-1)).toBe(1);
    const before = hits.length;
    expect(await cutoutAssetsReady(d, [asset()])).toBe(true);
    await ensureCutoutAssets(d, { assets: [asset()], allowHttp: true });
    expect(hits.length).toBe(before);
  });

  it('refuses a file whose hash or size does not match, and keeps nothing of it', async () => {
    const d = join(dir, 'bad');
    await expect(ensureCutoutAssets(d, { assets: [asset({ sha256: '0'.repeat(64) })], allowHttp: true })).rejects.toThrow(/checksum/);
    await expect(ensureCutoutAssets(d, { assets: [asset({ bytes: body.length - 3 })], allowHttp: true })).rejects.toThrow(/larger than it should be/);
    expect(existsSync(join(d, 'modnet.onnx'))).toBe(false);
    expect(readdirSync(d).filter((n) => n.endsWith('.part'))).toEqual([]);
    // Never over plain http to anywhere but the test's own server.
    await expect(ensureCutoutAssets(d, { assets: [asset({ url: 'http://example.com/m.onnx' })], allowHttp: true })).rejects.toThrow(/not a secure address/);
  });

  it('a file changed on disk is checked again and downloaded again', async () => {
    const d = join(dir, 'changed');
    const paths = await ensureCutoutAssets(d, { assets: [asset()], allowHttp: true });
    writeFileSync(paths['modnet.onnx'], Buffer.from('a tiny stand-in for the modeX'));
    expect(await cutoutAssetsReady(d, [asset()])).toBe(false);
    await ensureCutoutAssets(d, { assets: [asset()], allowHttp: true });
    expect(readFileSync(paths['modnet.onnx'])).toEqual(body);
  });

  it('pins the model at a fixed commit and the runtime files that npm installed (the same bytes)', () => {
    const model = CUTOUT_ASSETS.find((a) => a.name === 'modnet.onnx')!;
    expect(model.url).toMatch(/^https:\/\/huggingface\.co\/Xenova\/modnet\/resolve\/[0-9a-f]{40}\/onnx\/model\.onnx$/);
    for (const a of CUTOUT_ASSETS) {
      expect(a.url.startsWith('https://')).toBe(true);
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
      if (a.name === 'modnet.onnx') continue;
      const local = join(__dirname, '../../node_modules/onnxruntime-web/dist', a.name);
      const bytes = readFileSync(local);
      expect(bytes.length, a.name).toBe(a.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), a.name).toBe(a.sha256);
    }
  });
});

// ------------------------------------------------------------------ the locked page

describe('the Remove background page is locked', () => {
  const page = '/app/out/renderer';
  const files = new Map([['modnet.onnx', '/data/removebg/v/modnet.onnx'], ['ort.webgpu.min.mjs', '/data/removebg/v/ort.webgpu.min.mjs']]);
  it('reads only its own page, its bundle and the downloaded files, by name', () => {
    expect(cutoutRequestTarget(`${CUTOUT_SCHEME}://page/cutout.html`, page, files)).toEqual({ kind: 'page', path: join(page, 'cutout.html') });
    expect(cutoutRequestTarget(`${CUTOUT_SCHEME}://page/assets/cutout-1.js`, page, files)).toEqual({ kind: 'page', path: join(page, 'assets', 'cutout-1.js') });
    expect(cutoutRequestTarget(`${CUTOUT_SCHEME}://page/files/modnet.onnx`, page, files)).toEqual({ kind: 'file', file: '/data/removebg/v/modnet.onnx' });
    for (const bad of [
      `${CUTOUT_SCHEME}://page/index.html`,
      `${CUTOUT_SCHEME}://page/animation.html`,
      `${CUTOUT_SCHEME}://page/files/other.onnx`,
      `${CUTOUT_SCHEME}://page/files/../modnet.onnx`,
      `${CUTOUT_SCHEME}://page/assets/%2e%2e/main/index.js`,
      `${CUTOUT_SCHEME}://player/cutout.html`,
      `${CUTOUT_SCHEME}://page/cutout.html?x=1`,
      `${CUTOUT_SCHEME}://page/assets/a.exe`,
      'cutroom-media://x/media/me/talk.mp4',
      'file:///etc/passwd',
      'https://example.com/m.onnx',
    ])
      expect(cutoutRequestTarget(bad, page, files), bad).toBeNull();
  });

  it('the session lets only its own scheme through; the policy allows WebAssembly but no eval and no network', async () => {
    let filter: ((d: { url: string }, cb: (r: { cancel: boolean }) => void) => void) | null = null;
    await lockRenderSession(
      {
        setProxy: async () => undefined,
        setPermissionRequestHandler: () => undefined,
        setPermissionCheckHandler: () => undefined,
        webRequest: { onBeforeRequest: (l) => void (filter = l) },
        on: () => undefined,
      },
      cutoutRequestAllowed,
    );
    const cancelled: boolean[] = [];
    for (const url of ['https://huggingface.co/x', 'ws://127.0.0.1:9/', 'cutroom-anim://player/animation.html', 'cutroom-media://x/a.mp4', 'blob:cutroom-cutout://page/1', 'data:text/plain,x', `${CUTOUT_SCHEME}://page/cutout.html`]) filter!({ url }, (r) => cancelled.push(r.cancel));
    expect(cancelled).toEqual([true, true, true, true, true, true, false]);
    expect(CUTOUT_CSP).toContain("default-src 'none'");
    expect(CUTOUT_CSP).toContain("'wasm-unsafe-eval'");
    expect(CUTOUT_CSP).not.toMatch(/'unsafe-eval'/);
    expect(CUTOUT_CSP).not.toMatch(/https?:|data:|'unsafe-inline'/);
    // blob: only for workers (mediabunny's colour/alpha splitter), never for scripts or anything else.
    expect(CUTOUT_CSP.split('; ').filter((d) => d.includes('blob:'))).toEqual(["worker-src cutroom-cutout: blob:"]);
    expect(cutoutHeaders('text/html')).toMatchObject({ 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Content-Security-Policy': CUTOUT_CSP, 'X-Content-Type-Options': 'nosniff' });
  });
});

// ------------------------------------------------------------------ the page's port (the job's side)

describe('the job talks to the page over a port: checked replies, the WebM streamed to its file', () => {
  const job: CutoutPageJob = { modelWidth: 4, modelHeight: 2, previewWidth: 4, previewHeight: 2, fps: 30, frames: 3, threads: 1 };
  /** A page on the other end: answers each message as `reply` says. */
  function fakePort(reply: (m: { kind: string }, say: (x: unknown) => void) => void): PortLike & { sent: string[] } {
    let listener: ((m: unknown) => void) | null = null;
    const sent: string[] = [];
    return {
      sent,
      send: (m) => {
        sent.push(m.kind);
        queueMicrotask(() => reply(m, (x) => listener?.(x)));
      },
      onMessage: (l) => void (listener = l),
      close: () => undefined,
    };
  }
  let dir = '';
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), 'cutroom-r3-port-'))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('starts, gets mattes, and writes the WebM chunks at their offsets (out of order too), each acknowledged', async () => {
    const webm = join(dir, 'a.webm');
    const port = fakePort((m, say) => {
      if (m.kind === 'job') say({ kind: 'ready', backend: 'webgpu', threads: 1 });
      if (m.kind === 'matte') say({ kind: 'matte', alpha: new Uint8Array(8).fill(200) });
      if (m.kind === 'encode') {
        say({ kind: 'chunk', position: 4, data: Uint8Array.from([5, 6, 7]) });
        say({ kind: 'chunk', position: 0, data: Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]) });
        say({ kind: 'encoded' });
      }
      if (m.kind === 'finish') say({ kind: 'done', size: 7 });
    });
    const page = await openPortPage(port, job, webm, new AbortController().signal);
    expect(page.backend).toBe('webgpu');
    expect([...(await page.matte(new Uint8Array(24)))]).toEqual(new Array(8).fill(200));
    await page.encode(new Uint8Array(32));
    expect(await page.finish()).toBe(7);
    expect([...readFileSync(webm)]).toEqual([0x1a, 0x45, 0xdf, 0xa3, 5, 6, 7]);
    expect(port.sent.filter((k) => k === 'wrote')).toHaveLength(2);
    await page.close();
    expect(port.sent.at(-1)).toBe('stop');
  });

  it('a matte of the wrong size, a chunk past the limit, a reply out of turn or a failure ends the job (no throw in a listener)', async () => {
    const cases: [string, (m: { kind: string }, say: (x: unknown) => void) => void, RegExp][] = [
      ['size', (m, say) => (m.kind === 'job' ? say({ kind: 'ready', backend: 'wasm', threads: 1 }) : say({ kind: 'matte', alpha: new Uint8Array(7) })), /unexpected/],
      ['limit', (m, say) => (m.kind === 'job' ? say({ kind: 'ready', backend: 'wasm', threads: 1 }) : say({ kind: 'chunk', position: 2 ** 40, data: new Uint8Array(1) })), /came out wrong/],
      ['turn', (m, say) => (m.kind === 'job' ? say({ kind: 'ready', backend: 'wasm', threads: 1 }) : say({ kind: 'encoded' })), /unexpected/],
      ['fail', (m, say) => (m.kind === 'job' ? say({ kind: 'ready', backend: 'wasm', threads: 1 }) : say({ kind: 'fail', message: 'no GPU' })), /failed: no GPU/],
    ];
    for (const [name, reply, err] of cases) {
      const page = await openPortPage(fakePort(reply), job, join(dir, `${name}.webm`), new AbortController().signal);
      await expect(page.matte(new Uint8Array(24)), name).rejects.toThrow(err);
      await page.close();
    }
    // The size the page says must be the size written.
    const page = await openPortPage(fakePort((m, say) => (m.kind === 'job' ? say({ kind: 'ready', backend: 'wasm', threads: 1 }) : say({ kind: 'done', size: 99 }))), job, join(dir, 'b.webm'), new AbortController().signal);
    await expect(page.finish()).rejects.toThrow(/came out wrong/);
    await page.close();
  });
});

// ------------------------------------------------------------------ the command

function project(opts: { path?: string; durationSec?: number; W?: number; H?: number; hasAudio?: boolean } = {}) {
  const ed = new Editor();
  const exec = (body: CommandBody, author = USER) => ed.apply(body, { author, baseVersion: ed.version });
  const W = opts.W ?? 160;
  const H = opts.H ?? 96;
  exec({ type: 'setSettings', settings: { width: W, height: H, fps: 30 } });
  const m: MediaItem = { id: 'm', path: opts.path ?? '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: opts.durationSec ?? 20, hasVideo: true, hasAudio: opts.hasAudio ?? true, width: W, height: H, fps: 30 }, proxy: null };
  exec({ type: 'addMedia', media: m });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'c', trackId: video, mediaId: 'm', start: 0, in: 0, out: Math.min(300, Math.round((opts.durationSec ?? 20) * 30)) } });
  return { ed, exec, video };
}

describe('the Remove background command', () => {
  it('turns on and off, one undo step each, with who set it, a History line and Reset', () => {
    const { ed, exec } = project();
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true }, AGENT);
    expect(ed.doc.clips[0].removeBg).toBe(true);
    expect(ed.doc.clips[0].edits).toEqual([{ edit: 'removeBg', by: { kind: 'agent', name: 'Claude', session: 's1' } }]);
    expect(ed.history.at(-1)?.summary).toBe('Removed the background of "talk.mp4"');
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.clips[0].removeBg).toBeUndefined();
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    exec({ type: 'resetClipEdit', clipId: 'c', edit: 'removeBg' });
    expect(ed.doc.clips[0].removeBg).toBeUndefined();
    expect(ed.history.at(-1)?.summary).toMatch(/background/);
    expect(validateCommand({ type: 'setRemoveBackground', clipId: 'c', on: false })).toEqual({ type: 'setRemoveBackground', clipId: 'c', on: false });
    expect(() => validateCommand({ type: 'setRemoveBackground', clipId: 'c', on: 'yes' })).toThrow(/true or false/);
    expect(() => validateCommand({ type: 'setRemoveBackground', clipId: 'c', on: true, model: 'x' })).toThrow();
  });

  it('works on forward video at one speed up to 4x and on stills; refuses text, reverse, curves and faster speeds, both ways round', () => {
    const { ed, exec, video } = project();
    exec({ type: 'addMedia', media: { id: 'i', path: '/p/media/logo.png', name: 'logo.png', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: 100, height: 100 }, proxy: null } });
    exec({ type: 'addClip', clip: { id: 'img', trackId: video, mediaId: 'i', start: 400, in: 0, out: 30 } });
    exec({ type: 'setRemoveBackground', clipId: 'img', on: true });
    expect(ed.doc.clips.find((c) => c.id === 'img')!.removeBg).toBe(true);
    exec({ type: 'addTrack', track: { id: 'tt', name: 'Text', kind: 'text' }, index: 0 });
    exec({ type: 'addClip', clip: { id: 't', trackId: 'tt', mediaId: null, text: 'Hi', start: 0, in: 0, out: 30 } });
    expect(() => exec({ type: 'setRemoveBackground', clipId: 't', on: true })).toThrow(/has no picture/);
    exec({ type: 'reverseClip', clipId: 'c', reverse: true });
    expect(() => exec({ type: 'setRemoveBackground', clipId: 'c', on: true })).toThrow(/can't play backwards/);
    exec({ type: 'reverseClip', clipId: 'c', reverse: false });
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    expect(() => exec({ type: 'reverseClip', clipId: 'c', reverse: true })).toThrow(/Turn Remove background off first/);
    expect(() => exec({ type: 'setClipSpeed', clipId: 'c', speed: 8, ripple: true })).toThrow(/at most 4x/);
    expect(() => exec({ type: 'setSpeedCurve', clipId: 'c', curve: { preset: 'custom', points: [{ at: 0, speed: 1 }, { at: 1, speed: 2 }] }, ripple: true })).toThrow(/no speed curve/);
    exec({ type: 'setClipSpeed', clipId: 'c', speed: 2, ripple: true });
    expect(ed.doc.clips.find((c) => c.id === 'c')!.removeBg).toBe(true);
    // A split keeps it on both halves; a freeze frame of it is allowed.
    exec({ type: 'splitClip', clipId: 'c', at: 30, newClipId: 'c2' });
    expect(ed.doc.clips.find((c) => c.id === 'c2')!.removeBg).toBe(true);
    // The clip bar says why it can't be turned on, and never blocks turning it off.
    const plain = ed.doc.clips.find((c) => c.id === 'c')!;
    expect(removeBgBlocked(plain, undefined)).toBeUndefined();
    expect(removeBgBlocked({ ...plain, removeBg: undefined, reverse: true }, undefined)).toMatch(/Reverse/);
    expect(removeBgBlocked({ ...plain, removeBg: undefined }, { animation: {} })).toMatch(/animation/);
  });

  it('saves and loads with the project file, and refuses a broken value', () => {
    const { ed, exec } = project();
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    const file = JSON.parse(JSON.stringify(ed.toFile()));
    expect(file.doc.clips[0].removeBg).toBe(true);
    const back = validateProjectFile(file);
    expect(back.doc.clips[0].removeBg).toBe(true);
    expect(back.doc.clips[0].edits).toEqual([{ edit: 'removeBg', by: { kind: 'user', name: 'You' } }]);
    file.doc.clips[0].removeBg = 'on';
    expect(() => validateProjectFile(file)).toThrow(/removeBg must be true/);
  });
});

describe('agent API: removeBackground and read_project', () => {
  function session(ed: Editor) {
    return new ScriptSession(ed.toFile(), VIEW, AGENT, null);
  }
  it('turns it on and off as one undo step; read_project shows the status the app reports', async () => {
    const { ed } = project();
    setCutoutLookup(null);
    let s = session(ed);
    const on = (await s.call('removeBackground', ['c'])) as { removeBackground?: { on: boolean; status: string } };
    expect(on.removeBackground).toEqual({ on: true, status: 'unavailable' });
    await expect(s.call('removeBackground', ['c', 'yes'])).rejects.toThrow(/true or false/);
    const c = s.finish('test')!;
    ed.apply(c.body, { author: AGENT, baseVersion: c.baseVersion });
    expect(ed.doc.clips[0].removeBg).toBe(true);
    expect(ed.history.at(-1)?.author.name).toBe('Claude');
    setCutoutLookup((path, fps, clip) => (path === '/p/media/talk.mp4' && fps === 30 && clip.in === 0 ? { status: 'working', progress: 0.4213, error: undefined } : null));
    s = session(ed);
    const p = (await s.call('project', [])) as { clips: { removeBackground?: unknown }[] };
    expect(p.clips[0].removeBackground).toEqual({ on: true, status: 'working', progress: 0.42 });
    setCutoutLookup(() => ({ status: 'ready', progress: 1 }));
    expect(((await session(ed).call('project', [])) as { clips: { removeBackground?: unknown }[] }).clips[0].removeBackground).toEqual({ on: true, status: 'done' });
    setCutoutLookup(() => ({ status: 'failed', progress: null, error: 'The disk is full.' }));
    expect(((await session(ed).call('project', [])) as { clips: { removeBackground?: unknown }[] }).clips[0].removeBackground).toEqual({ on: true, status: 'failed', error: 'The disk is full.' });
    setCutoutLookup(null);
    s = session(ed);
    const off = (await s.call('removeBackground', ['c', false])) as { removeBackground?: unknown };
    expect(off.removeBackground).toBeUndefined();
  });
});

// ------------------------------------------------------------------ on real ffmpeg

const ffmpeg = findTool('ffmpeg');
const quick = process.env.CUTROOM_QUICK_TESTS === '1';

function ff(args: string[], timeout = 120_000): Buffer {
  const r = spawnSync(ffmpeg!, args, { timeout, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-1500)}`);
  return r.stdout as Buffer;
}

const W = 160;
const H = 96;
const N = 12;
const BG = [40, 70, 200];
/** A "person": a warm head and shoulders moving right a pixel a frame, on a plain blue wall; green on the left edge. */
function personFrame(t: number): Uint8Array {
  const px = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y += 1)
    for (let x = 0; x < W; x += 1) {
      const head = Math.hypot(x - (70 + t), y - 32) < 16;
      const body = y > 50 && Math.abs(x - (70 + t)) < 30 - (y - 50) * 0.2 + 12;
      const c = head || body ? [200 + (x % 30), 150, 120 + (y % 20)] : x < 12 ? [60, 180, 70] : BG;
      px.set(c, (y * W + x) * 3);
    }
  return px;
}

/** A stand-in for the model: the matte of the "person" (far from the wall's blue), at whatever size it is asked. */
function standInEngine(opts: { flicker?: boolean; onOpen?: () => void } = {}): CutoutEngine & { preview: Uint8Array[]; opened: number; mattes: number } {
  const preview: Uint8Array[] = [];
  let n = 0;
  const engine = {
    preview,
    opened: 0,
    mattes: 0,
    async open(job: { modelWidth: number; modelHeight: number }, _signal: AbortSignal, webm: string): Promise<CutoutPage> {
      engine.opened += 1;
      opts.onOpen?.();
      return {
        threads: 1,
        backend: 'wasm',
        matte: async (rgb: Uint8Array) => {
          expect(rgb.length).toBe(job.modelWidth * job.modelHeight * 3);
          const a = new Uint8Array(job.modelWidth * job.modelHeight);
          for (let i = 0; i < a.length; i += 1) {
            const d = Math.abs(rgb[i * 3] - BG[0]) + Math.abs(rgb[i * 3 + 1] - BG[1]) + Math.abs(rgb[i * 3 + 2] - BG[2]);
            a[i] = d > 120 ? 255 : 0;
          }
          if (opts.flicker && n % 2 === 1) a.fill(0, 0, job.modelWidth * 4);
          n += 1;
          engine.mattes += 1;
          return a;
        },
        encode: async (rgba: Uint8Array) => void preview.push(Uint8Array.from(rgba)),
        finish: async () => {
          const bytes = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...new Array(60).fill(0)]);
          writeFileSync(webm, bytes);
          return bytes.length;
        },
        close: async () => undefined,
      };
    },
  };
  return engine;
}

describe.skipIf(!ffmpeg || quick)('cut-outs on real ffmpeg: the job, the preview against the export, the apply order', () => {
  let dir = '';
  let video = '';
  let jobs = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutroom-r3-cutout-'));
    const raw = join(dir, 'person.rgb');
    const frames: Buffer[] = [];
    for (let t = 0; t < N; t += 1) frames.push(Buffer.from(personFrame(t)));
    writeFileSync(raw, Buffer.concat(frames));
    video = join(dir, 'person.mp4');
    ff(['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-framerate', '30', '-i', raw, '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv444p', '-c:v', 'libx264', '-qp', '0', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', video]);
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const request = (over: Partial<CutoutRequest> = {}): CutoutRequest => ({ path: video, stamp: 's1', from: 0, to: N, fps: 30, width: W, height: H, color: { matrix: 'bt709', range: 'tv' }, ...over });

  async function render(doc: Doc, cutouts: Map<string, { matte: string; from: number }>): Promise<Uint8Array[]> {
    const workDir = join(dir, `work-${(jobs += 1)}`);
    mkdirSync(workDir, { recursive: true });
    const out = join(dir, `out-${jobs}.mp4`);
    const opts: ExportOptions = { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' };
    const effects = await prepareEffectRasters(doc, workDir);
    const plan = buildExportPlan(doc, opts, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, effects, cutouts }, out);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    for (const step of planRuns(plan)) {
      for (const f of step.files) writeFileSync(f.path, f.content.replace('format=yuv420p,setparams', 'format=yuv444p,setparams'));
      const args = step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period'));
      const crf = args.indexOf('-crf');
      if (crf >= 0) args.splice(crf, 2, '-qp', '0');
      const pix = args.lastIndexOf('yuv420p');
      if (pix >= 0) args.splice(pix, 1, 'yuv444p');
      ff(args, 300_000);
    }
    const raw = ff(['-v', 'error', '-i', out, '-vf', 'scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=rgb24', '-f', 'rawvideo', '-']);
    const list: Uint8Array[] = [];
    for (let o = 0; o + W * H * 3 <= raw.length; o += W * H * 3) list.push(raw.subarray(o, o + W * H * 3));
    return list;
  }

  function diff(a: Uint8Array, b: Uint8Array, skip?: (i: number) => boolean): { mean: number; p99: number } {
    const d: number[] = [];
    for (let i = 0; i < a.length; i += 1) if (!skip?.(Math.floor(i / 3))) d.push(Math.abs(a[i] - b[i]));
    d.sort((x, y) => x - y);
    return { mean: d.reduce((s, x) => s + x, 0) / d.length, p99: d[Math.floor(d.length * 0.99)] };
  }

  it('makes the matte and the preview copy, one frame for each source frame; a second ask reuses them at once', async () => {
    const engine = standInEngine();
    const seen: number[] = [];
    const files = await makeCutout(request(), join(dir, 'cache'), { ffmpeg: ffmpeg!, engine, signal: new AbortController().signal, progress: (p) => seen.push(p) });
    expect(existsSync(files.matte) && existsSync(files.preview)).toBe(true);
    expect(engine.preview).toHaveLength(N);
    expect(seen.at(-1)).toBe(1);
    // The matte file: N grey frames at the model's size, lossless.
    const m = modelSize(W, H);
    const matte = ff(['-v', 'error', '-i', files.matte, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    expect(matte.length).toBe(m.width * m.height * N);
    // The preview frames: the person opaque, the wall see-through.
    const f = engine.preview[5];
    const at = (x: number, y: number) => f[(y * W + x) * 4 + 3];
    expect(at(75, 30)).toBe(255);
    expect(at(150, 10)).toBe(0);
    expect(f[(30 * W + 75) * 4]).toBeGreaterThan(190);
    // Made once: the same request again does not open the page.
    await makeCutout(request(), join(dir, 'cache'), { ffmpeg: ffmpeg!, engine, signal: new AbortController().signal });
    expect(engine.opened).toBe(1);
    expect(readdirSync(join(dir, 'cache')).sort()).toEqual([`${cutoutName(request())}.mkv`, `${cutoutName(request())}.webm`]);
    expect(modelReadArgs(request(), m).join(' ')).toContain(`scale=${m.width}:${m.height}`);
  }, 120_000);

  it('the export shows the same cut-out as the preview copy (the same matte, scaled the same way)', async () => {
    const engine = standInEngine({ flicker: true });
    const files = await makeCutout(request({ stamp: 's2' }), join(dir, 'cache2'), { ffmpeg: ffmpeg!, engine, signal: new AbortController().signal });
    const { ed, exec } = project({ path: video, durationSec: N / 30, hasAudio: false });
    exec({ type: 'trimClip', clipId: 'c', edge: 'start', delta: 2 });
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    const clip = ed.doc.clips[0];
    const got = await render(ed.doc, new Map([['c', { matte: files.matte, from: 0 }]]));
    expect(got.length).toBe(clip.start + clip.out - clip.in);
    for (const k of [clip.start, clip.start + 3, got.length - 1]) {
      // The preview: the copy's frame for this source frame over black (the canvas).
      const p = engine.preview[clip.in + k - clip.start];
      const want = new Uint8Array(W * H * 3);
      for (let i = 0; i < W * H; i += 1) for (let c = 0; c < 3; c += 1) want[i * 3 + c] = Math.round((p[i * 4 + c] * p[i * 4 + 3]) / 255);
      const d = diff(got[k], want);
      expect(d.mean, `frame ${k}`).toBeLessThan(1.5);
      expect(d.p99, `frame ${k}`).toBeLessThanOrEqual(4);
    }
    // The wall is gone (black), the person stays.
    expect(got[3][(10 * W + 150) * 3 + 2]).toBeLessThan(6);
    expect(got[3][(30 * W + 75) * 3]).toBeGreaterThan(180);
    // Without its matte the export shows the whole picture, and says so.
    const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir: dir }, join(dir, 'x.mp4'));
    expect(plan.notes.join(' ')).toMatch(/background of "talk.mp4" is still being removed/);
  }, 120_000);

  it('the apply order: remove background, then the key (on the original colours), the look, then the mask', async () => {
    const engine = standInEngine();
    const files = await makeCutout(request({ stamp: 's3' }), join(dir, 'cache3'), { ffmpeg: ffmpeg!, engine, signal: new AbortController().signal });
    const { ed, exec } = project({ path: video, durationSec: N / 30, hasAudio: false });
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    // A key on the warm colour of the person's top rows would also go; a look; a rectangle mask on the left part.
    exec({ type: 'setChromaKey', clipId: 'c', key: { color: '#3cb446', strength: 0.12, softness: 0.08, spill: 0 } });
    exec({ type: 'setClipAdjust', clipId: 'c', adjust: { exposure: 0.3, contrast: 1, saturation: 1.2, temperature: 0 } });
    exec({ type: 'setMask', clipId: 'c', mask: { shape: 'rectangle', x: -0.3, y: 0, width: 1.2, height: 1.2, rotation: 0, feather: 0 } });
    const doc = ed.doc;
    const clip = doc.clips[0];
    const got = await render(doc, new Map([['c', { matte: files.matte, from: 0 }]]));
    const k = 4;
    const src = personFrame(k);
    const p = engine.preview[k];
    const look = lookAt(clip, k);
    const key = clip.chromaKey!;
    const [ku, kv] = keyChroma(...hexRgb(key.color));
    const want = new Uint8Array(W * H * 3);
    // The mask's right edge (shape units: shorter side 1, centre at 0): x = W/2 + (-0.3 + 0.6) * H.
    const edge = W / 2 + 0.3 * H;
    for (let i = 0; i < W * H; i += 1) {
      let rgb: [number, number, number] = [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]];
      // The cut-out's alpha (the preview copy's, the same matte), the key's alpha from the ORIGINAL colours, the mask.
      let a = p[i * 4 + 3];
      const [u, v] = keyChroma(...rgb);
      a = Math.floor((a * Math.round(keyAlphaUV(key, u, v, ku, kv) * 255)) / 255);
      rgb = despill(key, rgb);
      if (look) {
        const x = rgb.map((c) => c / 255);
        rgb = [0, 1, 2].map((row) => Math.max(0, Math.min(255, Math.round((look.m[row * 3] * x[0] + look.m[row * 3 + 1] * x[1] + look.m[row * 3 + 2] * x[2] + look.offset[row]) * 255)))) as [number, number, number];
      }
      if (i % W > edge) a = 0;
      for (let c = 0; c < 3; c += 1) want[i * 3 + c] = Math.round((rgb[c] * a) / 255);
    }
    // (Pixels on the cut-out's and the mask's edges differ by scaling and smoothing; the rest must match.)
    const nearEdge = (i: number) => {
      const x = i % W;
      const y = Math.floor(i / W);
      if (Math.abs(x - edge) < 2) return true;
      for (const [dx, dy] of [[-2, 0], [2, 0], [0, -2], [0, 2]]) {
        const xx = Math.min(W - 1, Math.max(0, x + dx));
        const yy = Math.min(H - 1, Math.max(0, y + dy));
        if (p[(yy * W + xx) * 4 + 3] !== p[i * 4 + 3]) return true;
      }
      return false;
    };
    const d = diff(got[k], want, nearEdge);
    expect(d.mean).toBeLessThan(1.5);
    expect(d.p99).toBeLessThanOrEqual(4);
    // The green strip on the left: the cut-out kept it (the stand-in model sees no wall there), the key took it.
    expect(p[(40 * W + 5) * 4 + 3]).toBe(255);
    expect(got[k][(40 * W + 5) * 3 + 1]).toBeLessThan(6);
    // Right of the mask: gone, though the person is there.
    expect(src[(60 * W + 112) * 3]).toBeGreaterThan(190);
    expect(got[k][(60 * W + 112) * 3]).toBeLessThan(6);
  }, 120_000);

  it('a still image: one matte, a PNG with alpha for the preview, the export the same', async () => {
    const png = join(dir, 'me.png');
    const raw = join(dir, 'me.rgb');
    writeFileSync(raw, personFrame(3));
    ff(['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-i', raw, '-frames:v', '1', png]);
    const engine = standInEngine();
    const r = request({ path: png, stamp: 'still', from: 0, to: 1, color: { matrix: 'bt709', range: 'pc' }, still: { codec: 'png' } });
    const files = await makeCutout(r, join(dir, 'cache6'), { ffmpeg: ffmpeg!, engine, signal: new AbortController().signal });
    expect(engine.mattes).toBe(1);
    expect(files.preview.endsWith('.png') && files.matte.endsWith('-matte.png')).toBe(true);
    const prev = ff(['-v', 'error', '-i', files.preview, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
    expect(prev.length).toBe(W * H * 4);
    expect(prev[(30 * W + 73) * 4 + 3]).toBe(255);
    expect(prev[(10 * W + 150) * 4 + 3]).toBe(0);
    // The export of an image clip with its matte, against the preview's PNG over black.
    const { ed, exec, video } = project();
    exec({ type: 'addMedia', media: { id: 'i', path: png, name: 'me.png', kind: 'image', probe: { durationSec: 86400, hasVideo: true, hasAudio: false, width: W, height: H, videoCodec: 'png' }, proxy: null } });
    exec({ type: 'deleteClip', clipId: 'c' });
    exec({ type: 'addClip', clip: { id: 'img', trackId: video, mediaId: 'i', start: 0, in: 0, out: 4 } });
    exec({ type: 'setRemoveBackground', clipId: 'img', on: true });
    const got = await render(ed.doc, new Map([['img', { matte: files.matte, from: 0 }]]));
    const want = new Uint8Array(W * H * 3);
    for (let i = 0; i < W * H; i += 1) for (let c = 0; c < 3; c += 1) want[i * 3 + c] = Math.round((prev[i * 4 + c] * prev[i * 4 + 3]) / 255);
    const d = diff(got[1], want);
    expect(d.mean).toBeLessThan(1.5);
    expect(d.p99).toBeLessThanOrEqual(4);
  }, 120_000);

  it('a blurred canvas behind a smaller cut-out is made from the cut-out (premultiplied), as the preview draws it', async () => {
    const { ed, exec } = project({ path: video, durationSec: N / 30, hasAudio: false });
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    exec({ type: 'setClipFrame', clipId: 'c', transform: { x: 0, y: 0, scale: 0.5, rotation: 0 }, background: { kind: 'blur' } } as CommandBody);
    const plan = buildExportPlan(ed.doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'sdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir: dir, cutouts: new Map([['c', { matte: join(dir, 'm.mkv'), from: 0 }]]) }, join(dir, 'y.mp4'));
    const graph = planRuns(plan).flatMap((r) => r.files.map((f) => f.content)).join('\n');
    const blur = graph.split(/;\n?/).find((l) => l.includes('gblur'))!;
    expect(blur).toBeDefined();
    expect(blur.indexOf('premultiply=inplace=1')).toBeGreaterThanOrEqual(0);
    expect(blur.indexOf('premultiply=inplace=1')).toBeLessThan(blur.indexOf('gblur'));
  }, 60_000);

  it('an HDR (HLG) clip with a matte: the export stays HLG and the cut-out lines up', async () => {
    const hlg = join(dir, 'hlg.mkv');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0xd0d0d0:s=${W}x${H}:r=30:d=${N / 30}`, '-pix_fmt', 'yuv420p10le', '-c:v', 'ffv1', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv', hlg]);
    // A matte at another size than the picture (as the model's is): the left half kept, the right half gone.
    const matte = join(dir, 'hlg-matte.mkv');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=64x32:r=30:d=${N / 30}`, '-vf', 'drawbox=x=0:y=0:w=32:h=32:color=white:t=fill,format=gray', '-c:v', 'ffv1', '-level', '3', '-g', '1', matte]);
    const { ed, exec } = project({ path: hlg, durationSec: N / 30, hasAudio: false });
    exec({ type: 'setRemoveBackground', clipId: 'c', on: true });
    const doc = ed.doc;
    const workDir = join(dir, 'hdr-work');
    mkdirSync(workDir, { recursive: true });
    const out = join(dir, 'hdr.mp4');
    const hdr = { encoder: SOFTWARE_HDR_ENCODER, sources: new Map([['m', 'hlg' as const]]), luts: await ensureHdrExportLuts(join(workDir, 'luts')) };
    const plan = buildExportPlan(doc, { ratio: 'project', resolution: 'project', fps: 30, quality: 'high', dynamicRange: 'hdr', captions: 'video' }, { texts: [], reversed: new Map(), graphFlag: filterGraphFlagSync(), workDir, hdr, colorIn: new Map([['m', { matrix: 'bt2020' as const, range: 'tv' as const, untagged: false }]]), cutouts: new Map([['c', { matte, from: 0 }]]) }, out);
    for (const f of plan.files) writeFileSync(f.path, f.content);
    for (const step of planRuns(plan)) {
      for (const f of step.files) writeFileSync(f.path, f.content);
      ff(step.args.filter((a, i, all) => !(a === '-progress' || all[i - 1] === '-progress' || a === '-stats_period' || all[i - 1] === '-stats_period')), 300_000);
    }
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer,color_primaries,pix_fmt', '-of', 'json', out], { timeout: 60_000 });
    const st = (JSON.parse(String(probe.stdout)) as { streams: { color_transfer: string; color_primaries: string; pix_fmt: string }[] }).streams[0];
    expect(st.color_transfer).toBe('arib-std-b67');
    expect(st.color_primaries).toBe('bt2020');
    expect(st.pix_fmt).toMatch(/10le/);
    const luma = ff(['-v', 'error', '-i', out, '-frames:v', '1', '-vf', 'extractplanes=y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    // Left half: the bright picture; right half: black (see-through over the black canvas); the edge at the middle.
    expect(luma[(H / 2) * W + 20]).toBeGreaterThan(120);
    expect(luma[(H / 2) * W + W - 20]).toBeLessThan(30);
    expect(luma[(H / 2) * W + W / 2 - 4]).toBeGreaterThan(100);
    expect(luma[(H / 2) * W + W / 2 + 4]).toBeLessThan(50);
  }, 120_000);

  it('a cancel stops at once and leaves no file', async () => {
    const abort = new AbortController();
    const engine = standInEngine({ onOpen: () => setTimeout(() => abort.abort(), 0) });
    const cache = join(dir, 'cache4');
    await expect(makeCutout(request({ stamp: 's4' }), cache, { ffmpeg: ffmpeg!, engine, signal: abort.signal })).rejects.toThrow(CutoutError);
    expect(readdirSync(cache)).toEqual([]);
  }, 60_000);

  it('the queue: one job at a time in Tasks, a state per ask, the export\'s mattes, Retry after a failure', async () => {
    const tasks = new TaskRegistry({ keepDoneMs: 10 });
    let fail = true;
    const engine = standInEngine();
    // Jobs of frames 1 and 2 on wait at a gate, so a test can act while they run.
    const gates = new Map<number, { open(): void; p: Promise<void> }>();
    for (const k of [1, 2]) {
      let open = () => undefined as void;
      const p = new Promise<void>((r) => (open = r));
      gates.set(k, { open, p });
    }
    const manager = new CutoutManager({
      tasks,
      run: async (r, o) => {
        await gates.get(r.from)?.p;
        return makeCutout(r, join(dir, 'cache5'), { ffmpeg: ffmpeg!, engine, ...o });
      },
      dir: join(dir, 'cache5'),
      describe: async (ask) => (fail ? 'The file is missing or not trusted, so its background could not be removed.' : request({ stamp: stampNow(video), from: ask.from, to: ask.to })),
      assets: async () => undefined,
      assetsReady: async () => true,
      grant: () => undefined,
      prune: () => undefined,
    });
    const ask = { path: '/p/media/talk.mp4', from: 0, to: N, fps: 30 };
    manager.want([ask]);
    await expect.poll(() => manager.states()[0]?.status, { timeout: 10_000 }).toBe('failed');
    const row = tasks.list().find((t) => t.kind === 'cutout')!;
    expect(row).toMatchObject({ title: 'Removing the background of talk.mp4', state: 'failed', retryable: true, subject: 'cutout:/p/media/talk.mp4|30|0|12' });
    fail = false;
    tasks.retry(row.id);
    await expect.poll(() => manager.states()[0]?.status, { timeout: 60_000 }).toBe('ready');
    const doc = project().ed.doc;
    doc.clips[0] = { ...doc.clips[0], in: 2, out: 10, removeBg: true };
    expect(manager.exportMattes(doc).get('c')?.from).toBe(0);
    expect(manager.statusFor('/p/media/talk.mp4', 30, { in: 2, out: 10 })?.status).toBe('ready');
    expect(manager.statusFor('/p/media/talk.mp4', 30, { in: 2, out: 40 })).toBeNull();
    // Not wanted any more: a made one stays known (an Undo, another timeline finds it).
    manager.want([]);
    expect(manager.states()).toHaveLength(1);
    // A running job that stops being wanted (a tab switch, an Undo) finishes and is kept.
    const long = { path: '/p/media/talk.mp4', from: 2, to: N, fps: 30 };
    manager.want([long]);
    await expect.poll(() => manager.states().find((x) => x.ask.from === 2)?.status, { timeout: 10_000 }).toBe('working');
    manager.want([]);
    gates.get(2)!.open();
    await expect.poll(() => manager.states().find((x) => x.ask.from === 2)?.status, { timeout: 60_000 }).toBe('ready');
    // Tasks' Cancel: the row stays as "Stopped." with Retry; Retry makes it again.
    const ask2 = { path: '/p/media/talk.mp4', from: 1, to: N, fps: 30 };
    manager.want([ask2]);
    await expect.poll(() => tasks.list().find((t) => t.subject === 'cutout:/p/media/talk.mp4|30|1|12' && (t.state === 'running' || t.state === 'waiting'))).toBeTruthy();
    const running = tasks.list().find((t) => t.subject === 'cutout:/p/media/talk.mp4|30|1|12')!;
    tasks.cancel(running.id);
    expect(manager.states().find((x) => x.ask.from === 1)?.status).toBe('stopped');
    const stopped = tasks.list().find((t) => t.subject === 'cutout:/p/media/talk.mp4|30|1|12')!;
    expect(stopped).toMatchObject({ state: 'failed', error: 'Stopped.', retryable: true });
    const mattes = engine.mattes;
    tasks.retry(stopped.id);
    gates.get(1)!.open();
    await expect.poll(() => manager.states().find((x) => x.ask.from === 1)?.status, { timeout: 60_000 }).toBe('ready');
    // Its frames 1..12 were copied from a made cut-out of the same file: the model ran on none.
    expect(engine.mattes).toBe(mattes);
    // A changed file: its cut-outs are out of date (no export matte) and made again when wanted.
    utimesSync(video, new Date(), new Date(Date.now() + 60_000));
    expect(manager.statusFor('/p/media/talk.mp4', 30, { in: 2, out: 10 })?.status).toBe('waiting');
    expect(manager.exportMattes(doc).size).toBe(0);
    expect(manager.exportProblems(doc).get('c')).toBe('working');
    manager.stopAll();
    expect(manager.states()).toHaveLength(0);
  }, 90_000);
});

// ------------------------------------------------------------------ the real model (only from the test cache)

const modelFile = process.env.CUTROOM_TEST_MODNET ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'cutroom-tests', 'removebg', 'modnet.onnx');
describe.skipIf(quick || !existsSync(modelFile))('the real MODNet model (from the test cache; skipped without it)', () => {
  it('is the pinned file, loads in onnxruntime-web and gives a 0..1 matte of the input size within 30 s', async () => {
    const pinned = CUTOUT_ASSETS.find((a) => a.name === 'modnet.onnx')!;
    const bytes = readFileSync(modelFile);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(pinned.sha256);
    const ort = await import('onnxruntime-web');
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
    const m = modelSize(W, H);
    const rgb = new Uint8Array(m.width * m.height * 3).fill(128);
    const t0 = Date.now();
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', modelInput(rgb, m.width, m.height), [1, 3, m.height, m.width]) });
    const alpha = out[session.outputNames[0]];
    expect(alpha.dims).toEqual([1, 1, m.height, m.width]);
    const data = alpha.data as Float32Array;
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of data) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    expect(lo).toBeGreaterThanOrEqual(0);
    expect(hi).toBeLessThanOrEqual(1);
    expect(matteFromOutput(data)).toHaveLength(m.width * m.height);
    expect(Date.now() - t0).toBeLessThan(30_000);
  }, 60_000);
});
