/**
 * Safe zones: the platform data, the zone math (areas that never overlap, the union of
 * platforms), the check (static and keyframed boxes, stickers and pictures-in-picture), the default
 * caption and title position, Made for in the project, and what agents and the chat get.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CAPTION_BOTTOM,
  Editor,
  PLATFORMS,
  SAFE_ZONES,
  activePlatforms,
  checkSafeZones,
  estimateTextBox,
  isVertical916,
  safeTextTransform,
  safeZoneMessage,
  safeZoneRule,
  unsafeAreas,
  validateCommand,
  validateProjectFile,
  zoneSet,
  type Author,
  type CommandBody,
  type MediaItem,
  type Platform,
  type UnsafeArea,
} from '../../src/core';
import { ScriptSession } from '../../src/api/session';
import { chatSystemPrompt } from '../../src/agent/chat';
import { AgentService } from '../../src/agent/service';
import { EditorHost } from '../../src/agent/editorHost';
import { buildSandboxWorker } from './workerBuild';

const USER: Author = { kind: 'user', name: 'You' };
const AGENT: Author = { kind: 'agent', name: 'Claude', session: 's1' };
const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };
const W = 1080;
const H = 1920;

let workerPath = '';
let cleanup = () => {};
beforeAll(async () => {
  ({ workerPath, cleanup } = await buildSandboxWorker());
});
afterAll(() => cleanup());

/** A 9:16 project: talk.mp4 full frame on V1, a logo image, a Text track and a Captions track. */
function project(settings: { width?: number; height?: number; madeFor?: Platform[] } = {}) {
  const ed = new Editor();
  const exec = (body: CommandBody) => ed.apply(body, { author: USER, baseVersion: ed.version });
  exec({ type: 'setSettings', settings: { fps: 30, width: settings.width ?? W, height: settings.height ?? H, ...(settings.madeFor ? { madeFor: settings.madeFor } : {}) } });
  const talk: MediaItem = { id: 'talk', path: '/p/media/talk.mp4', name: 'talk.mp4', kind: 'video', probe: { durationSec: 20, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30 }, proxy: null };
  const logo: MediaItem = { id: 'logo', path: '/p/media/logo.png', name: 'logo.png', kind: 'image', probe: { durationSec: 5, hasVideo: true, hasAudio: false, width: 200, height: 200 }, proxy: null };
  exec({ type: 'addMedia', media: talk });
  exec({ type: 'addMedia', media: logo });
  const video = ed.doc.tracks.find((t) => t.kind === 'video')!.id;
  exec({ type: 'addClip', clip: { id: 'v1', trackId: video, mediaId: 'talk', start: 0, in: 0, out: 300 } });
  exec({ type: 'addTrack', track: { id: 'v2', name: 'Overlay', kind: 'video' }, index: 0 });
  exec({ type: 'addTrack', track: { id: 'tx', name: 'Text', kind: 'text' }, index: 0 });
  const captions = ed.doc.tracks.find((t) => t.kind === 'captions')!.id;
  return { ed, exec, video, captions };
}

const area = (a: UnsafeArea) => (a.x1 - a.x0) * (a.y1 - a.y0);
/** Is the point (shares of the frame) in a platform's own zones, read straight from the table? */
function inZones(p: Platform, x: number, y: number): boolean {
  const z = SAFE_ZONES[p];
  return y < z.top || y >= 1 - z.bottom || x < z.left || x >= 1 - z.right || (x >= 1 - z.buttons.width && y >= z.buttons.top);
}
function inAreas(list: readonly UnsafeArea[], x: number, y: number): UnsafeArea[] {
  return list.filter((a) => x >= a.x0 && x < a.x1 && y >= a.y0 && y < a.y1);
}

describe('the data', () => {
  it('every platform has its four margins, a button column and dated sources', () => {
    for (const p of PLATFORMS) {
      const z = SAFE_ZONES[p];
      for (const v of [z.top, z.bottom, z.left, z.right, z.buttons.width, z.buttons.top]) expect(v > 0 && v < 1).toBe(true);
      expect(z.top + z.bottom).toBeLessThan(1);
      expect(z.sources.length).toBeGreaterThanOrEqual(2);
      for (const s of z.sources) {
        expect(s.url).toMatch(/^https:\/\//);
        expect(s.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
    // Meta's Ads Guide numbers for Reels.
    expect(SAFE_ZONES.instagram).toMatchObject({ top: 0.14, bottom: 0.35, left: 0.06, right: 0.06 });
  });

  it('applies to 9:16 only; never set means all three (one video goes everywhere), [] means None', () => {
    expect(isVertical916({ width: 1080, height: 1920 })).toBe(true);
    expect(isVertical916({ width: 720, height: 1280 })).toBe(true);
    expect(isVertical916({ width: 1080, height: 1350 })).toBe(false);
    expect(activePlatforms({ width: 1080, height: 1920 })).toEqual(['instagram', 'tiktok', 'youtube']);
    expect(activePlatforms({ width: 1080, height: 1920, madeFor: [] })).toEqual([]);
    expect(activePlatforms({ width: 1080, height: 1920, madeFor: ['tiktok', 'youtube'] })).toEqual(['tiktok', 'youtube']);
    expect(activePlatforms({ width: 1920, height: 1080 })).toEqual([]);
    expect(activePlatforms({ width: 1920, height: 1080, madeFor: ['tiktok'] })).toEqual([]);
  });
});

describe('the zone math', () => {
  it("each platform's areas never overlap and cover exactly its zones", () => {
    for (const p of PLATFORMS) {
      const list = unsafeAreas(zoneSet([p])!);
      for (let y = 0.0025; y < 1; y += 0.005) {
        for (let x = 0.0025; x < 1; x += 0.005) {
          const hit = inAreas(list, x, y);
          expect(hit.length, `${p} at ${x},${y}`).toBeLessThanOrEqual(1);
          expect(hit.length === 1, `${p} at ${x},${y}`).toBe(inZones(p, x, y));
        }
      }
    }
  });

  it('names the button column as buttons and the band above it as the edge', () => {
    const ig = unsafeAreas(zoneSet(['instagram'])!);
    const buttons = ig.filter((a) => a.kind === 'buttons');
    // One column (its slices beside the edge band are joined), from 54% down to the caption area.
    expect(buttons).toHaveLength(1);
    expect(buttons[0].x0).toBeCloseTo(0.815, 6);
    expect(buttons[0].x1).toBe(1);
    expect(buttons[0].y0).toBe(0.54);
    expect(buttons[0].y1).toBeCloseTo(0.65, 6);
    expect(ig.find((a) => a.kind === 'right')).toMatchObject({ x0: 0.94, y0: 0.14, y1: 0.54 });
    expect(ig.find((a) => a.kind === 'bottom')!.label).toBe('Caption and username');
    // YouTube's whole right band holds its buttons: no separate edge there.
    const yt = unsafeAreas(zoneSet(['youtube'])!);
    expect(yt.filter((a) => a.kind === 'right')).toEqual([]);
    expect(yt.filter((a) => a.kind === 'buttons')).toHaveLength(1);
  });

  it('several platforms: the union of their unsafe areas, still without overlaps', () => {
    const sets: Platform[][] = [['instagram', 'tiktok'], ['tiktok', 'youtube'], ['instagram', 'tiktok', 'youtube']];
    for (const ps of sets) {
      const z = zoneSet(ps)!;
      expect(z.top).toBe(Math.max(...ps.map((p) => SAFE_ZONES[p].top)));
      expect(z.bottom).toBe(Math.max(...ps.map((p) => SAFE_ZONES[p].bottom)));
      expect(z.buttons).toHaveLength(ps.length);
      const list = unsafeAreas(z);
      for (let y = 0.0025; y < 1; y += 0.005) {
        for (let x = 0.0025; x < 1; x += 0.005) {
          const hit = inAreas(list, x, y);
          expect(hit.length).toBeLessThanOrEqual(1);
          expect(hit.length === 1, `${ps} at ${x},${y}`).toBe(ps.some((p) => inZones(p, x, y)));
        }
      }
    }
    // The union is never smaller than any one platform's.
    const all = unsafeAreas(zoneSet([...PLATFORMS])!).reduce((s, a) => s + area(a), 0);
    for (const p of PLATFORMS) expect(all).toBeGreaterThanOrEqual(unsafeAreas(zoneSet([p])!).reduce((s, a) => s + area(a), 0) - 1e-9);
    expect(zoneSet([])).toBeNull();
  });

  it('says it in plain words', () => {
    expect(safeZoneMessage('bottom', ['instagram'])).toBe("Covered by Instagram's caption area");
    expect(safeZoneMessage('buttons', ['instagram', 'tiktok'])).toBe("Covered by Instagram's and TikTok's buttons");
    expect(safeZoneMessage('left', ['youtube'])).toBe('Too close to the edge for YouTube');
    expect(safeZoneMessage('bottom', [...PLATFORMS])).toBe("Covered by every app's caption area");
    expect(safeZoneMessage('right', [...PLATFORMS])).toBe('Too close to the edge for every app');
    // Never set: the union of all three, and the rule says it is the default.
    const all = safeZoneRule({ width: W, height: H })!;
    expect(all).toContain('made for Instagram Reels, TikTok and YouTube Shorts (the default');
    expect(all).toContain('top 15% (288 px)');
    expect(all).toContain('bottom 35% (672 px)');
    expect(all).toContain('11.1% (120 px) from the left edge');
    const rule = safeZoneRule({ width: W, height: H, madeFor: ['instagram'] })!;
    expect(rule).toContain('made for Instagram Reels;');
    expect(rule).toContain('top 14% (269 px)');
    expect(rule).toContain('bottom 35% (672 px)');
    expect(rule).toContain('the right 18.5% (200 px) from 54% (1037 px) down');
    expect(safeZoneRule({ width: 1920, height: 1080 })).toBeNull();
  });
});

describe('the check', () => {
  it('a title in the bottom zone is covered by the caption area; one in the middle is fine', () => {
    const { ed, exec } = project();
    exec({ type: 'addClip', clip: { id: 'low', trackId: 'tx', mediaId: null, text: 'Follow for part 2', start: 0, in: 0, out: 60, transform: { x: 0, y: 700, scale: 1, rotation: 0 } } });
    exec({ type: 'addClip', clip: { id: 'mid', trackId: 'tx', mediaId: null, text: 'Hi', start: 60, in: 0, out: 60 } });
    const issues = checkSafeZones(ed.doc);
    expect(issues.map((i) => i.clipId)).toEqual(['low']);
    const low = issues[0];
    expect(low).toMatchObject({ kind: 'title', at: 0, message: "Covered by every app's caption area" });
    expect(low.overlaps[0]).toMatchObject({ area: 'bottom', platforms: ['instagram', 'tiktok', 'youtube'] });
    expect(low.overlaps[0].share).toBeGreaterThan(0.9);
    // The box sits around y = 960 + 700.
    expect((low.box.y0 + low.box.y1) / 2).toBeCloseTo(H / 2 + 700, 0);
  });

  it('a keyframed sticker is checked at its keyframes (its worst moment)', () => {
    const { ed, exec } = project();
    exec({ type: 'addClip', clip: { id: 'k', trackId: 'v2', mediaId: 'logo', start: 30, in: 0, out: 90 } });
    expect(checkSafeZones(ed.doc)).toEqual([]);
    // It slides down into the caption area: from the middle at its start to y + 760 at 2 s in.
    exec({ type: 'setKeyframes', clipId: 'k', keyframes: { y: [{ at: 0, value: 0 }, { at: 60, value: 760 }] } });
    const [i] = checkSafeZones(ed.doc);
    expect(i).toMatchObject({ clipId: 'k', kind: 'sticker', at: 90, message: "Covered by every app's caption area" });
    // Limited to its first half second, it is still clear of the caption area.
    expect(checkSafeZones(ed.doc, { from: 30, to: 45 })).toEqual([]);
  });

  it('stickers and pictures-in-picture; footage that fills the frame is never flagged', () => {
    const { ed, exec } = project();
    // A logo in the top-left corner, a face cam shrunk into the bottom-right corner.
    exec({ type: 'addClip', clip: { id: 'logo1', trackId: 'v2', mediaId: 'logo', start: 0, in: 0, out: 150, transform: { x: -400, y: -880, scale: 1, rotation: 0 } } });
    exec({ type: 'addClip', clip: { id: 'pip', trackId: 'v2', mediaId: 'talk', start: 150, in: 0, out: 120, transform: { x: 380, y: 200, scale: 0.25, rotation: 0 } } });
    const issues = checkSafeZones(ed.doc);
    const by = new Map(issues.map((i) => [i.clipId, i]));
    expect(by.has('v1')).toBe(false);
    expect(by.get('logo1')).toMatchObject({ kind: 'sticker', message: "Covered by every app's top bar" });
    expect(by.get('pip')).toMatchObject({ kind: 'pictureInPicture' });
    expect(by.get('pip')!.overlaps.map((o) => o.area)).toContain('buttons');
  });

  it('nothing is checked outside 9:16 or with Made for None; TikTok and the union follow the setting', () => {
    const wide = project({ width: 1920, height: 1080 });
    wide.exec({ type: 'addClip', clip: { id: 'low', trackId: 'tx', mediaId: null, text: 'Low title', start: 0, in: 0, out: 60, transform: { x: 0, y: 500, scale: 1, rotation: 0 } } });
    expect(checkSafeZones(wide.ed.doc)).toEqual([]);
    const { ed, exec } = project({ madeFor: [] });
    // A title in TikTok's button column only (Instagram's column starts lower, at 54%).
    exec({ type: 'addClip', clip: { id: 'side', trackId: 'tx', mediaId: null, text: 'Hi', start: 0, in: 0, out: 60, transform: { x: 450, y: -60, scale: 1, rotation: 0 } } });
    expect(checkSafeZones(ed.doc)).toEqual([]);
    exec({ type: 'setSettings', settings: { madeFor: ['instagram'] } });
    expect(checkSafeZones(ed.doc).map((i) => i.overlaps.map((o) => o.area))).toEqual([['right']]);
    exec({ type: 'setSettings', settings: { madeFor: ['instagram', 'tiktok'] } });
    const [i] = checkSafeZones(ed.doc);
    expect(i.overlaps.find((o) => o.area === 'buttons')!.platforms).toEqual(['tiktok']);
    expect(i.overlaps.find((o) => o.area === 'right')!.platforms).toEqual(['instagram', 'tiktok']);
  });

  it('estimates text a little wide and wraps it like the drawing (at most three lines, inside 88%)', () => {
    const one = estimateTextBox('Hello', undefined, 'text', W, H);
    expect(one.height).toBeCloseTo(0.08 * H * 1.15, 0);
    expect(one.width).toBeGreaterThan(2.3 * 0.08 * H);
    const long = estimateTextBox('This is a much longer caption that has to wrap onto more than one line here', undefined, 'captions', W, H);
    expect(long.width).toBeLessThanOrEqual(0.88 * W + 1e-6);
    expect(long.height / (Math.round(0.035 * H) * 1.15)).toBeLessThanOrEqual(3.01);
    expect(estimateTextBox('', undefined, 'text', W, H).width).toBe(0);
  });
});

describe('default caption and title position', () => {
  const caption = 'And this is how we made the whole thing work';

  it('captions start inside the safe area of each platform and of all of them together', () => {
    const sets: Platform[][] = [['instagram'], ['tiktok'], ['youtube'], ['instagram', 'tiktok', 'youtube']];
    for (const ps of sets) {
      const { ed, exec, captions } = project({ madeFor: ps });
      const t = safeTextTransform(ed.doc.settings, 'captions')!;
      expect(t.scale).toBeLessThan(1);
      // The bottom edge sits on the bottom safe line (a share 0.01 above the zone).
      const z = zoneSet(ps)!;
      expect((1 - CAPTION_BOTTOM) * H + t.y).toBeCloseTo((1 - z.bottom - 0.01) * H, -1);
      exec({ type: 'addClip', clip: { id: 'c', trackId: captions, mediaId: null, text: caption, start: 0, in: 0, out: 60, transform: t } });
      exec({ type: 'addClip', clip: { id: 'c3', trackId: captions, mediaId: null, text: `${caption} and then some more words to fill three whole lines`, start: 60, in: 0, out: 60, transform: t } });
      expect(checkSafeZones(ed.doc), ps.join()).toEqual([]);
    }
  });

  it('the usual place is in the caption area, which is why it moves', () => {
    const { ed, exec, captions } = project();
    exec({ type: 'addClip', clip: { id: 'c', trackId: captions, mediaId: null, text: caption, start: 0, in: 0, out: 60 } });
    expect(checkSafeZones(ed.doc)[0].message).toBe("Covered by every app's caption area");
    // Never set is all three: the same place as choosing them (the strictest, the union).
    expect(safeTextTransform(ed.doc.settings, 'captions')).toEqual(safeTextTransform({ width: W, height: H, madeFor: [...PLATFORMS] }, 'captions'));
  });

  it('titles stay in the middle, made smaller only when the side edges ask for it', () => {
    expect(safeTextTransform({ width: W, height: H, madeFor: ['instagram'] }, 'text')).toBeNull();
    const all = safeTextTransform({ width: W, height: H }, 'text')!;
    expect(all.y).toBe(0);
    expect(all.scale).toBeGreaterThan(0.75);
    const tt = safeTextTransform({ width: W, height: H, madeFor: ['tiktok'] }, 'text')!;
    expect(tt.y).toBe(0);
    expect(tt.scale).toBeLessThan(0.86);
    const { ed, exec } = project({ madeFor: ['tiktok'] });
    exec({ type: 'addClip', clip: { id: 't', trackId: 'tx', mediaId: null, text: 'The longest title you have seen', start: 0, in: 0, out: 60, transform: tt } });
    expect(checkSafeZones(ed.doc)).toEqual([]);
    // No safe zones: nothing moves.
    expect(safeTextTransform({ width: W, height: H, madeFor: [] }, 'captions')).toBeNull();
    expect(safeTextTransform({ width: 1920, height: 1080 }, 'captions')).toBeNull();
  });
});

describe('Made for in the project', () => {
  it('is checked as a command and in the file, and undoes as one step', () => {
    expect(validateCommand({ type: 'setSettings', settings: { madeFor: ['tiktok', 'youtube'] } })).toEqual({ type: 'setSettings', settings: { madeFor: ['tiktok', 'youtube'] } });
    expect(() => validateCommand({ type: 'setSettings', settings: { madeFor: ['vine'] } })).toThrow(/may only name/);
    expect(() => validateCommand({ type: 'setSettings', settings: { madeFor: ['tiktok', 'tiktok'] } })).toThrow(/twice/);
    const { ed, exec } = project();
    exec({ type: 'setSettings', settings: { madeFor: ['tiktok'] } });
    expect(ed.history.at(-1)!.summary).toBe('Set Made for to TikTok');
    expect(validateProjectFile(ed.toFile()).doc.settings.madeFor).toEqual(['tiktok']);
    ed.undo({ author: USER, baseVersion: ed.version });
    expect(ed.doc.settings.madeFor).toBeUndefined();
    exec({ type: 'setSettings', settings: { madeFor: [] } });
    expect(ed.history.at(-1)!.summary).toBe('Set Made for to None');
  });
});

describe('agents and the chat', () => {
  it('getSafeZones, checkSafeZones, read_project, setSettings madeFor, and addText starting in the safe area', async () => {
    const { ed, exec } = project();
    exec({ type: 'addClip', clip: { id: 'low', trackId: 'tx', mediaId: null, text: 'Follow for more', start: 0, in: 0, out: 60, transform: { x: 0, y: 700, scale: 1, rotation: 0 } } });
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const zones = (await s.call('getSafeZones', [])) as { platforms: string[]; madeFor: unknown; areas: { area: string; y: number; height: number }[]; platformZones: { sources: unknown[] }[] };
    expect(zones.platforms).toEqual(['instagram', 'tiktok', 'youtube']);
    expect(zones.madeFor).toBe('default');
    expect(zones.areas.find((a) => a.area === 'bottom')).toMatchObject({ y: 1248, height: 672 });
    expect(zones.platformZones[0].sources.length).toBeGreaterThan(0);
    const check = (await s.call('checkSafeZones', [])) as { issues: { clip: string; track: string; kind: string; message: string; overlaps: { area: string; label: string }[] }[] };
    expect(check.issues).toEqual([expect.objectContaining({ clip: 'low', track: 'T1', kind: 'title', message: "Covered by every app's caption area" })]);
    expect(check.issues[0].overlaps[0].label).toBe('Caption and username');
    expect(((await s.call('checkSafeZones', [{ clips: [] }])) as { issues: unknown[] }).issues).toEqual([]);
    await expect(s.call('checkSafeZones', [{ track: 'T1' }])).rejects.toThrow(/unknown field/);
    const info = (await s.call('project', [])) as { safeZones: { rule: string; issues: { clip: string }[] } };
    expect(info.safeZones.rule).toContain('bottom 35%');
    expect(info.safeZones.issues.map((i) => i.clip)).toEqual(['low']);
    // A caption without a position starts inside the safe area; with one, it stays where it was put.
    const added = (await s.call('addText', [{ text: 'Hello there everyone', start: 0, length: '2s' }])) as { id: string; transform?: { y: number } };
    expect(added.transform!.y).toBeLessThan(-400);
    const placed = (await s.call('addText', [{ text: 'Here', start: '3s', length: '1s', position: { y: 100 } }])) as { transform?: { y: number } };
    expect(placed.transform!.y).toBe(100);
    expect(checkSafeZones(s.doc, { clipIds: [added.id] })).toEqual([]);
    const set = (await s.call('setSettings', [{ madeFor: ['youtube'] }])) as { madeFor: string[] };
    expect(set.madeFor).toEqual(['youtube']);
    await expect(s.call('setSettings', [{ madeFor: 'youtube' }])).rejects.toThrow(/list of platforms/);
  });

  it("run_script lists the changed clips in an unsafe area; render_preview's report covers the range", async () => {
    const { ed } = project();
    const svc = new AgentService(new EditorHost(ed), { workerPath });
    const read = await svc.readProject();
    const r = await svc.runScript({ version: read.version, code: `await cutroom.addText({ kind: 'title', text: 'Link in bio', start: 0, length: '2s', position: { y: 760 } }); await cutroom.addText({ kind: 'title', text: 'Fine', start: '3s', length: '1s' });` }, AGENT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.safeZones!.issues).toHaveLength(1);
    expect(r.safeZones!.issues[0]).toMatchObject({ kind: 'title', text: 'Link in bio', message: "Covered by every app's caption area" });
    expect(r.safeZones!.note).toMatch(/Move or shrink/);
    expect((await svc.safeZoneReport(0, 60))!.issues).toHaveLength(1);
    expect(await svc.safeZoneReport(90, 120)).toBeNull();
  });

  it('the chat prompt has the rule in plain numbers for 9:16 projects', () => {
    const { ed } = project({ madeFor: ['tiktok'] });
    const prompt = chatSystemPrompt('normal', ed.doc);
    expect(prompt).toContain('made for TikTok');
    expect(prompt).toContain('top 12.5% (240 px)');
    const none = project({ madeFor: [] });
    expect(chatSystemPrompt('normal', none.ed.doc)).toContain('Made for set to None');
    const wide = project({ width: 1920, height: 1080 });
    expect(chatSystemPrompt('normal', wide.ed.doc)).not.toContain('Safe zones');
  });
});
