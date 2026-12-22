/**
 * Safe zones for vertical (9:16) videos: the parts of the frame that Instagram Reels, TikTok and
 * YouTube Shorts cover with their own interface (the top bar, the caption and username, the buttons
 * on the right, the progress bar) or may crop on tall phones. Text, captions, titles, stickers,
 * pictures-in-picture and faces belong outside them.
 *
 * THE DATA (one table, SAFE_ZONES). Every number is a share of the frame (0 to 1), measured on a
 * 1080 x 1920 frame. Each platform has four edge margins (top, bottom, left, right) and the right-side
 * button column as a box of its own (its width from the right edge, and where it starts from the top;
 * it runs down to the bottom). The numbers are general guidance from the platforms (and, where a
 * platform prints no number, from measurements of its own templates and screens), not anyone's
 * account. Where sources disagree, the more conservative (larger) value is used. Each platform lists
 * its sources with the date they were read.
 *
 * WHEN THEY APPLY. Only to 9:16 projects (any size of that shape). The project setting "Made for"
 * (settings.madeFor) names the platforms; several mean the union of their unsafe areas. Left unset on
 * a 9:16 project it means all three (the default: one video is exported to every platform, so it keeps
 * clear of every app's interface; an empty list is None). Other shapes have none.
 */
import type { ClipTransform } from './frame';
import type { ProjectSettings } from './types';

export const PLATFORMS = ['instagram', 'tiktok', 'youtube'] as const;
export type Platform = (typeof PLATFORMS)[number];

/** What a 9:16 project is made for when nobody chose (settings.madeFor left out): all three, since one video goes to every platform. */
export const DEFAULT_MADE_FOR: readonly Platform[] = PLATFORMS;

export interface SafeZoneSource {
  url: string;
  /** The day the page was read (YYYY-MM-DD). */
  checked: string;
  /** What it says, in short. */
  says: string;
}

export interface PlatformZones {
  id: Platform;
  /** "Instagram Reels". */
  name: string;
  /** "Instagram" (in "Covered by Instagram's caption area"). */
  short: string;
  /** Edge margins, as shares of the frame's height (top, bottom) and width (left, right). */
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** The right-side button column: `width` from the right edge, from `top` down to the bottom edge. */
  buttons: { width: number; top: number };
  sources: SafeZoneSource[];
  /** Which source each number came from, and where they disagreed. */
  notes: string;
}

/** The safe zones (read 2026-12-19). Shares of a 1080 x 1920 frame; pixels in the notes. */
export const SAFE_ZONES: Readonly<Record<Platform, PlatformZones>> = {
  instagram: {
    id: 'instagram',
    name: 'Instagram Reels',
    short: 'Instagram',
    top: 0.14,
    bottom: 0.35,
    left: 0.06,
    right: 0.06,
    buttons: { width: 0.185, top: 0.54 },
    sources: [
      {
        url: 'https://www.facebook.com/business/ads-guide/update/video/instagram-reels',
        checked: '2026-12-19',
        says: 'Meta Ads Guide, Instagram Reels: "leave at least 14% of the top, 35% of the bottom, and 6% on each side of your asset free from text, logos, or other important creative elements."',
      },
      {
        url: 'https://www.facebook.com/business/help/980593475366490',
        checked: '2026-12-19',
        says: 'Meta Business Help Center, "About text overlays and the safe zone for ads in Stories and Reels" (the rule in words; the Ads Guide has the shares).',
      },
      {
        url: 'https://www.krumzi.com/tools/safe-zone-checker/instagram-reels',
        checked: '2026-12-19',
        says: 'Measured from Meta\'s own Reels screens (updated November 2026): keep 200 px clear on the right from 1040 px down, beside the buttons.',
      },
    ],
    notes:
      'Top 14% (269 px), bottom 35% (672 px), sides 6% (65 px): Meta\'s Ads Guide. Meta prints no separate number for the button column, so it is the measured one: 200 px (18.5%) wide from 1040 px (54%) down. Organic Reels measure smaller (top 11%, bottom 17%), so Meta\'s larger numbers are used.',
  },
  tiktok: {
    id: 'tiktok',
    name: 'TikTok',
    short: 'TikTok',
    top: 0.125,
    bottom: 0.344,
    left: 0.111,
    right: 0.14,
    buttons: { width: 0.167, top: 0.437 },
    sources: [
      {
        url: 'https://ads.tiktok.com/help/article/tiktok-auction-in-feed-ads',
        checked: '2026-12-19',
        says: 'TikTok Business Help Center, Auction In-Feed Ads (updated June 2026): the safe zone depends on the video\'s shape and caption length; downloadable safe-zone template files, no numbers in the text.',
      },
      {
        url: 'https://www.manypixels.co/blog/social-media-design/tiktok-ad-specs',
        checked: '2026-12-19',
        says: 'TikTok\'s "In-Feed Standard LTR" template measured at 1080 x 1920 (November 2026): top 240 px, bottom 660 px, left and right 120 px, button column 180 px wide running 1080 px up from the bottom.',
      },
      {
        url: 'https://admanage.ai/tiktok-safe-zone',
        checked: '2026-12-19',
        says: 'In-Feed margins at 1080 x 1920 (checked 2026-11-26): top 192 px, bottom 538 px, left 65 px, right 151 px (the profile, like, comment, bookmark and share icons).',
      },
    ],
    notes:
      'TikTok publishes template files, not numbers. From the measured template: top 240 px (12.5%), bottom 660 px (34.4%), left 120 px (11.1%), button column 180 px (16.7%) wide from 840 px (43.7%) down. The right margin is the larger of the two sources: 151 px (14%), not 120 px.',
  },
  youtube: {
    id: 'youtube',
    name: 'YouTube Shorts',
    short: 'YouTube',
    top: 0.15,
    bottom: 0.35,
    left: 0.06,
    right: 0.178,
    buttons: { width: 0.178, top: 0.15 },
    sources: [
      {
        url: 'https://services.google.com/fh/files/misc/universalsafezones-youtube.pdf',
        checked: '2026-12-19',
        says: 'Google, "Universal Video Ad Safe Zones" for YouTube, vertical 1080 x 1920 (as read out in zeely.ai/blog/youtube-safe-zones, 2026-10-21): top 288 px, bottom 672 px, left 48 px, right 192 px.',
      },
      {
        url: 'https://support.google.com/google-ads/answer/9128498',
        checked: '2026-12-19',
        says: 'Google Ads Help, square and vertical video: keep key elements inside the safe area of the 1080 x 1920 diagram; overlays and buttons move with the format and screen.',
      },
      {
        url: 'https://admanage.ai/youtube-shorts-safe-zone',
        checked: '2026-12-19',
        says: 'Organic Shorts at 1080 x 1920 (checked 2026-11-26): top 15% (288 px), bottom 22% (422 px), left 6% (65 px), right 12% (130 px) for the like, dislike, comment, share and remix buttons.',
      },
    ],
    notes:
      'Top 288 px (15%), bottom 672 px (35%) and right 192 px (17.8%): Google\'s overlay. Left 65 px (6%), the larger of 48 and 65. The buttons sit in that right band, so the button column is the band itself below the top bar.',
  },
};

/** A clip's look in the frame is checked against these, worked out from the platforms chosen. */
export interface ZoneSet {
  platforms: Platform[];
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** One button column per platform (a union of columns is a staircase, kept as its columns). */
  buttons: { width: number; top: number; platform: Platform }[];
}

export type AreaKind = 'top' | 'bottom' | 'left' | 'right' | 'buttons';

/** What each area is called on screen. */
export const AREA_LABEL: Record<AreaKind, string> = {
  top: 'Top bar',
  bottom: 'Caption and username',
  left: 'Screen edge',
  right: 'Screen edge',
  buttons: 'Buttons',
};

/** One unsafe area, as shares of the frame (x0, y0 the top-left corner). The areas of a set never overlap. */
export interface UnsafeArea {
  kind: AreaKind;
  label: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Is this frame 9:16 (any size of that shape: 1080x1920, 720x1280, 2160x3840...)? */
export function isVertical916(s: Pick<ProjectSettings, 'width' | 'height'>): boolean {
  return s.height > 0 && Math.abs(s.width / s.height - 9 / 16) < 0.01;
}

/**
 * The platforms whose safe zones apply to this project: none unless it is 9:16; then the ones
 * "Made for" names, or all three when it was never set (an empty list is None).
 */
export function activePlatforms(s: Pick<ProjectSettings, 'width' | 'height' | 'madeFor'>): Platform[] {
  if (!isVertical916(s)) return [];
  return [...(s.madeFor ?? DEFAULT_MADE_FOR)];
}

/** The union of several platforms' unsafe areas (each edge the largest; every button column). */
export function zoneSet(platforms: readonly Platform[]): ZoneSet | null {
  const list = PLATFORMS.filter((p) => platforms.includes(p)).map((p) => SAFE_ZONES[p]);
  if (!list.length) return null;
  const max = (k: 'top' | 'bottom' | 'left' | 'right') => Math.max(...list.map((z) => z[k]));
  return { platforms: list.map((z) => z.id), top: max('top'), bottom: max('bottom'), left: max('left'), right: max('right'), buttons: list.map((z) => ({ ...z.buttons, platform: z.id })) };
}

/**
 * The unsafe areas of a set as rectangles that never overlap (so their overlaps with a clip add up
 * to exactly the share it covers): the top and bottom bands across the whole width; between them the
 * left edge, and at the right the button columns and the right edge. The right side is cut into
 * slices at each column's edge; in a slice the buttons take the part from their top down and the edge
 * band the part above, so the buttons are always named as such.
 */
export function unsafeAreas(z: ZoneSet): UnsafeArea[] {
  const T = z.top;
  const B = 1 - z.bottom;
  const area = (kind: AreaKind, x0: number, y0: number, x1: number, y1: number): UnsafeArea => ({ kind, label: AREA_LABEL[kind], x0, y0, x1, y1 });
  const out: UnsafeArea[] = [];
  if (T > 0) out.push(area('top', 0, 0, 1, T));
  if (z.bottom > 0) out.push(area('bottom', 0, B, 1, 1));
  if (B <= T) return out;
  if (z.left > 0) out.push(area('left', 0, T, z.left, B));
  // The right side: columns anchored at the right edge, each from its top down.
  const cols = [...z.buttons.map((b) => ({ width: b.width, top: b.top, buttons: true })), { width: z.right, top: T, buttons: false }].filter((c) => c.width > 0);
  const edges = [...new Set(cols.map((c) => c.width))].sort((a, b) => b - a);
  edges.forEach((w, i) => {
    const next = edges[i + 1] ?? 0;
    const x0 = Math.max(1 - w, z.left);
    const x1 = 1 - next;
    if (x1 <= x0) return;
    const covering = cols.filter((c) => c.width >= w);
    const bt = Math.max(T, Math.min(Infinity, ...covering.filter((c) => c.buttons).map((c) => c.top)));
    const et = covering.some((c) => !c.buttons) ? T : Infinity;
    if (et < Math.min(bt, B)) out.push(area('right', x0, et, x1, Math.min(bt, B)));
    if (bt < B) out.push(area('buttons', x0, bt, x1, B));
  });
  // Slices side by side with the same kind and height are one box (one button column, not two).
  const merged: UnsafeArea[] = [];
  for (const a of out) {
    const left = merged.find((m) => m.kind === a.kind && m.y0 === a.y0 && m.y1 === a.y1 && Math.abs(m.x1 - a.x0) < 1e-9);
    if (left) left.x1 = a.x1;
    else merged.push(a);
  }
  return merged;
}

const pct = (v: number) => `${Number((v * 100).toFixed(1))}%`;

/** "Instagram Reels", "Instagram Reels and TikTok", "Instagram Reels, TikTok and YouTube Shorts". */
export function platformNames(platforms: readonly Platform[], key: 'name' | 'short' = 'name'): string {
  const names = platforms.map((p) => SAFE_ZONES[p][key]);
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The rule in plain numbers, for Claude (the chat's system prompt, read_project): what to keep where,
 * in shares and in pixels of this project. Null when no safe zones apply.
 */
export function safeZoneRule(s: Pick<ProjectSettings, 'width' | 'height' | 'madeFor'>): string | null {
  const z = zoneSet(activePlatforms(s));
  if (!z) return null;
  const W = s.width;
  const H = s.height;
  const px = (v: number, of: number) => `${Math.round(v * of)} px`;
  const cols = [...z.buttons].sort((a, b) => b.width - a.width);
  const buttons = cols
    .filter((b, i) => cols.findIndex((c) => c.width === b.width && c.top === b.top) === i)
    .map((b) => `the right ${pct(b.width)} (${px(b.width, W)}) from ${pct(b.top)} (${px(b.top, H)}) down`)
    .join(', and ');
  return (
    `Safe zones: this project is 9:16, made for ${platformNames(z.platforms)}${s.madeFor === undefined ? ' (the default: one video goes to all three, so these are the union of their zones)' : ''}; the apps cover parts of the frame (the top bar, the caption and username, the buttons). ` +
    `Keep text, captions, titles, stickers, logos, pictures-in-picture and faces out of the top ${pct(z.top)} (${px(z.top, H)}) and the bottom ${pct(z.bottom)} (${px(z.bottom, H)}), ` +
    `${pct(z.left)} (${px(z.left, W)}) from the left edge and ${pct(z.right)} (${px(z.right, W)}) from the right edge, and out of the buttons: ${buttons}. ` +
    `In project pixels (from the top-left corner) the safe area is y ${Math.round(H * z.top)} to ${Math.round(H * (1 - z.bottom))}, and x ${Math.round(W * z.left)} to ${Math.round(W * (1 - Math.max(z.right, ...z.buttons.map((b) => b.width))))} ` +
    `beside the buttons (x up to ${Math.round(W * (1 - z.right))} above them). ` +
    'run_script and render_preview list clips in these areas under "safeZones"; move or shrink each one listed (cutroom.setFrame transform, or keyframes) unless the person wants it there. cutroom.getSafeZones() gives the areas, cutroom.checkSafeZones() lists the clips in them.'
  );
}

/** Room left between a default caption or title and an unsafe area (a share of the frame). */
export const SAFE_GAP = 0.01;
/** Default captions sit with their bottom edge this share of the frame up from the bottom (the preview and export place them so). */
export const CAPTION_BOTTOM = 0.12;
/** Text wraps within this share of the frame width (the preview and export). */
export const TEXT_MAX_WIDTH = 0.88;

/**
 * Where a NEW caption or title starts in a 9:16 project with safe zones (null: the usual place).
 * Captions: their bottom edge on the bottom safe line, beside the button column, sized to fit between
 * the left edge and the buttons. Titles: in the middle, sized to fit between the side edges. The
 * transform is a plain one (x, y offset in project pixels, scale), so the person moves it as usual.
 */
export function safeTextTransform(s: Pick<ProjectSettings, 'width' | 'height' | 'madeFor'>, kind: 'captions' | 'text'): ClipTransform | null {
  const z = zoneSet(activePlatforms(s));
  if (!z) return null;
  const W = s.width;
  const H = s.height;
  // Captions keep a little room from the areas; titles (in the middle) only shrink when the side edges ask for it.
  const gap = kind === 'captions' ? SAFE_GAP : 0;
  const left = z.left + gap;
  const bottomLine = 1 - z.bottom - SAFE_GAP;
  // Captions are wide and low: they stay left of every button column that reaches that low.
  const rightCut = kind === 'captions' ? Math.max(z.right, ...z.buttons.filter((b) => b.top < bottomLine).map((b) => b.width)) : z.right;
  const right = 1 - rightCut - gap;
  const scale = Math.min(1, Math.floor(((right - left) / TEXT_MAX_WIDTH) * 1000 + 1e-6) / 1000);
  const x = Math.round(((left + right) / 2 - 0.5) * W);
  const y = kind === 'captions' ? Math.round((bottomLine - (1 - CAPTION_BOTTOM)) * H) : 0;
  const t = { x, y, scale, rotation: 0 };
  return t.x === 0 && t.y === 0 && t.scale === 1 ? null : t;
}

/** "Covered by Instagram's caption area", "Too close to the edge for TikTok and YouTube". */
export function safeZoneMessage(kind: AreaKind, platforms: readonly Platform[]): string {
  // All three (the default): "every app's", short enough for the clip bar.
  const all = PLATFORMS.every((p) => platforms.includes(p));
  const owners = platforms.map((p) => `${SAFE_ZONES[p].short}'s`);
  const whose = all ? "every app's" : owners.length <= 1 ? owners.join('') : `${owners.slice(0, -1).join(', ')} and ${owners[owners.length - 1]}`;
  if (all && kind !== 'bottom' && kind !== 'buttons' && kind !== 'top') return 'Too close to the edge for every app';
  switch (kind) {
    case 'bottom':
      return `Covered by ${whose} caption area`;
    case 'buttons':
      return `Covered by ${whose} buttons`;
    case 'top':
      return `Covered by ${whose} top bar`;
    default:
      return `Too close to the edge for ${platformNames(platforms, 'short')}`;
  }
}
