import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '..', '..', 'src', 'renderer', 'src', 'styles', 'tokens.css'), 'utf8');

/** Hex tokens declared in the block that starts at `marker`. */
function block(marker: string): Record<string, string> {
  const start = css.indexOf(marker);
  if (start < 0) throw new Error(`no block ${marker}`);
  const body = css.slice(start, css.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-f]{6})/gi)) out[m[1]] = m[2];
  return out;
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const themes = {
  dark: block(':root {'),
  'light (OS)': { ...block(':root {'), ...block(':root:not([data-theme="dark"])') },
  'light (pinned)': { ...block(':root {'), ...block(':root[data-theme="light"]') },
};

describe('design tokens: text contrast (11)', () => {
  for (const [name, t] of Object.entries(themes)) {
    it(`${name}: text colours meet 4.5:1 on panes and raised items`, () => {
      for (const fg of ['--fg', '--fg-2', '--fg-3', '--warning', '--danger', '--comment-ink']) {
        for (const bg of ['--surface-1', '--surface-2']) {
          expect(contrast(t[fg], t[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }

  for (const [name, t] of Object.entries(themes)) {
    it(`${name}: code and key snippets are readable (code text on the code surface, 7:1)`, () => {
      expect(t['--code-fg'], 'code tokens are defined').toBeTruthy();
      expect(contrast(t['--code-fg'], t['--code-bg']), '--code-fg on --code-bg').toBeGreaterThanOrEqual(7);
      // Never the preview surround behind code text (the stage stays dark in the light theme).
      expect(contrast(t['--fg'], t['--code-bg']), '--fg on --code-bg').toBeGreaterThanOrEqual(4.5);
    });
  }

  it('the OS-light and pinned-light themes use the same colours', () => {
    const os = block(':root:not([data-theme="dark"])');
    const pinned = block(':root[data-theme="light"]');
    for (const k of Object.keys(pinned)) expect(os[k], k).toBe(pinned[k]);
  });
});
