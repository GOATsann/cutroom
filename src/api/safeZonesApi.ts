/**
 * Safe zones for agents (core/safeZones.ts, core/safeZoneCheck.ts): cutroom.getSafeZones() and
 * cutroom.checkSafeZones(), the safeZones block of read_project, and the lists run_script and
 * render_preview add after Claude's edits. The same check as the clip bar's note.
 */
import {
  AREA_LABEL,
  CommandError,
  PLATFORMS,
  SAFE_ZONES,
  activePlatforms,
  checkSafeZones,
  isVertical916,
  safeZoneRule,
  unsafeAreas,
  zoneSet,
  type Clip,
  type Doc,
  type SafeZoneIssue as CoreIssue,
} from '../core';
import type { Platform, SafeZoneIssue, SafeZonesBrief, SafeZonesInfo } from './types';

function fail(message: string): never {
  throw new CommandError(message);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One finding as agents read it: the clip, its track code, what it is, its box and the areas it is in. */
export function safeZoneIssueInfo(doc: Pick<Doc, 'clips'>, issue: CoreIssue, codes: ReadonlyMap<string, string>): SafeZoneIssue {
  const clip = doc.clips.find((c) => c.id === issue.clipId);
  const b = issue.box;
  const text = clip?.text?.trim();
  return {
    clip: issue.clipId,
    track: clip ? codes.get(clip.trackId) ?? '?' : '?',
    kind: issue.kind,
    ...(text && !clip?.shape ? { text: text.length > 80 ? `${text.slice(0, 79)}…` : text } : {}),
    at: issue.at,
    box: { x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 },
    overlaps: issue.overlaps.map((o) => ({ area: o.area, label: AREA_LABEL[o.area], platforms: [...o.platforms], pixels: o.pixels, share: o.share })),
    message: issue.message,
  };
}

/** The findings for some clips (all, by default) of a document, as agents read them. */
export function safeZoneIssues(doc: Doc, codes: ReadonlyMap<string, string>, opts: { clipIds?: Iterable<string>; from?: number; to?: number } = {}): SafeZoneIssue[] {
  return checkSafeZones(doc, opts).map((i) => safeZoneIssueInfo(doc, i, codes));
}

/** read_project's block: only on a 9:16 project (the platforms, the rule, and what is in the zones now). */
export function safeZonesBrief(doc: Doc, codes: ReadonlyMap<string, string>): SafeZonesBrief | undefined {
  if (!isVertical916(doc.settings)) return undefined;
  const platforms = activePlatforms(doc.settings);
  if (!platforms.length) return { platforms, madeFor: [], rule: 'This 9:16 project is made for no platform (Made for: None), so no safe zones are checked. If it is going to Instagram Reels, TikTok or YouTube Shorts, set it with cutroom.setSettings({ madeFor: [...] }).', issues: [] };
  return { platforms, madeFor: doc.settings.madeFor ? [...doc.settings.madeFor] : 'default', rule: safeZoneRule(doc.settings), issues: safeZoneIssues(doc, codes) };
}

/** cutroom.getSafeZones(): the platforms, the rule, the union's numbers and areas in project pixels, and each platform's own numbers and sources. */
export function safeZonesInfo(doc: Doc): SafeZonesInfo {
  const { width: W, height: H } = doc.settings;
  const platforms = activePlatforms(doc.settings);
  const z = zoneSet(platforms);
  const madeFor: SafeZonesInfo['madeFor'] = doc.settings.madeFor ? [...doc.settings.madeFor] : 'default';
  const info: SafeZonesInfo = { platforms, madeFor, vertical: isVertical916(doc.settings), rule: safeZoneRule(doc.settings), areas: [], platformZones: [] };
  if (!z) return info;
  info.margins = { top: z.top, bottom: z.bottom, left: z.left, right: z.right, buttons: z.buttons.map((b) => ({ platform: b.platform, width: b.width, top: b.top })) };
  const r = Math.round;
  info.areas = unsafeAreas(z).map((a) => ({ area: a.kind, label: a.label, x: r(a.x0 * W), y: r(a.y0 * H), width: r(a.x1 * W) - r(a.x0 * W), height: r(a.y1 * H) - r(a.y0 * H) }));
  info.platformZones = platforms.map((p) => {
    const s = SAFE_ZONES[p];
    return { platform: p, name: s.name, top: s.top, bottom: s.bottom, left: s.left, right: s.right, buttons: { ...s.buttons }, notes: s.notes, sources: s.sources.map((x) => ({ ...x })) };
  });
  return info;
}

/** A "madeFor" list from an agent: known platforms, each once ([] is None). */
export function cleanMadeFor(v: unknown): Platform[] {
  if (!Array.isArray(v)) fail(`madeFor must be a list of platforms: ${PLATFORMS.map((p) => `"${p}"`).join(', ')} ([] for None).`);
  const out: Platform[] = [];
  for (const p of v) {
    if (typeof p !== 'string' || !(PLATFORMS as readonly string[]).includes(p)) fail(`madeFor may only name ${PLATFORMS.map((x) => `"${x}"`).join(', ')}.`);
    if (!out.includes(p as Platform)) out.push(p as Platform);
  }
  return out;
}

/** What the session lends the two calls. */
export interface SafeZonesDeps {
  doc(): Doc;
  codes(): ReadonlyMap<string, string>;
  clipById(ref: unknown): Clip;
  t(v: unknown, what: string): number;
}

export function safeZoneHandlers(d: SafeZonesDeps): [string, (...args: unknown[]) => unknown][] {
  return [
    ['getSafeZones', () => safeZonesInfo(d.doc())],
    [
      'checkSafeZones',
      (o) => {
        if (o !== undefined && o !== null && !isObj(o)) fail('checkSafeZones takes { clips, start, end } (all optional).');
        const x = (o ?? {}) as Record<string, unknown>;
        for (const k of Object.keys(x)) if (!['clips', 'start', 'end'].includes(k)) fail(`checkSafeZones options has an unknown field "${k.slice(0, 40)}". Allowed: clips, start, end.`);
        const refs = x.clips === undefined ? null : Array.isArray(x.clips) ? x.clips : [x.clips];
        const clipIds = refs ? refs.map((r) => d.clipById(r).id) : undefined;
        const from = x.start !== undefined ? d.t(x.start, 'start') : undefined;
        const to = x.end !== undefined ? d.t(x.end, 'end') : undefined;
        const doc = d.doc();
        return { platforms: activePlatforms(doc.settings), issues: safeZoneIssues(doc, d.codes(), { ...(clipIds ? { clipIds } : {}), ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }) };
      },
    ],
  ];
}
