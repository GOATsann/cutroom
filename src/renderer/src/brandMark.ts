import markSvg from '../../../resources/brand/cutroom-mark.svg?raw';

/**
 * Cutroom's mark, read from the one master file (resources/brand/cutroom-mark.svg) that the app
 * icons are made from (scripts/make-icons.mjs), so the titlebar, Home and the icons never drift
 * apart. The file is drawn as React elements (no HTML is injected); its colours are the dark
 * theme's, and the CSS (.brand) gives the plate and the cut the current theme's colours.
 */
export interface MarkPart {
  tag: 'rect' | 'path' | 'circle';
  props: Record<string, string>;
}

const TAGS = new Set(['rect', 'path', 'circle']);
/** The attributes a part may carry, as React names them. */
const ATTRS: Record<string, string> = {
  class: 'className',
  x: 'x',
  y: 'y',
  width: 'width',
  height: 'height',
  rx: 'rx',
  ry: 'ry',
  cx: 'cx',
  cy: 'cy',
  r: 'r',
  d: 'd',
  fill: 'fill',
  stroke: 'stroke',
  'stroke-width': 'strokeWidth',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
};

/** The master's viewBox and its shapes (rect, path, circle), with known attributes only. */
export function parseMark(svg: string): { viewBox: string; parts: MarkPart[] } {
  const viewBox = svg.match(/<svg\b[^>]*\sviewBox="([^"]+)"/)?.[1] ?? '0 0 20 20';
  const parts: MarkPart[] = [];
  for (const el of svg.matchAll(/<(\w+)\b([^>]*?)\/>/g)) {
    if (!TAGS.has(el[1])) continue;
    const props: Record<string, string> = {};
    for (const a of el[2].matchAll(/([\w-]+)="([^"]*)"/g)) if (ATTRS[a[1]]) props[ATTRS[a[1]]] = a[2];
    parts.push({ tag: el[1] as MarkPart['tag'], props });
  }
  return { viewBox, parts };
}

export const BRAND_MARK = parseMark(markSvg);
