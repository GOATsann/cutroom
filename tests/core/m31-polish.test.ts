import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { describeNotes, type ApplyNote } from '../../src/core';
import { wheelAction } from '../../src/renderer/src/timelineMath';
import { AGENTS, ANIMATION, CHAT_ACCESS, CLIP_BAR, EXPORT_RANGE, GROUP_LABEL, PART, PROXIES, RESET_HINT, RESET_NAME, SHEET, TASKS, TIMELINE, TIMELINES, TOASTS, TOOL_BAR_LABEL, TOOL_HINT, TOOL_LABEL } from '../../src/renderer/src/strings';
import { TOOL_EDITS } from '../../src/renderer/src/clipTools';

/** Polish after first real use: the wheel on the timeline, and the wording rules. */

const wheel = (o: Partial<Parameters<typeof wheelAction>[0]>) => wheelAction({ deltaX: 0, deltaY: 0, deltaMode: 0, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...o }, 600);

describe('timeline wheel', () => {
  it('Shift+scroll zooms: down (or towards you) zooms out, up zooms in', () => {
    const out = wheel({ shiftKey: true, deltaY: 100 });
    const inn = wheel({ shiftKey: true, deltaY: -100 });
    expect(out.kind).toBe('zoom');
    expect(inn.kind).toBe('zoom');
    expect((out as { factor: number }).factor).toBeLessThan(1);
    expect((inn as { factor: number }).factor).toBeGreaterThan(1);
  });
  it('Shift+wheel that arrives sideways (deltaX, as some systems send it) still zooms', () => {
    const a = wheel({ shiftKey: true, deltaX: 100 });
    expect(a.kind).toBe('zoom');
    expect((a as { factor: number }).factor).toBeLessThan(1);
  });
  it('Cmd and Ctrl+scroll (and a trackpad pinch, which sends ctrlKey) zoom too', () => {
    expect(wheel({ metaKey: true, deltaY: -10 }).kind).toBe('zoom');
    expect(wheel({ ctrlKey: true, deltaY: 3 }).kind).toBe('zoom');
  });
  it('one step never zooms by more than 1.65x, whatever the delta', () => {
    const big = wheel({ shiftKey: true, deltaY: -5000 }) as { factor: number };
    expect(big.factor).toBeLessThanOrEqual(1.65);
    expect(big.factor).toBeGreaterThan(1.6);
  });
  it('Option/Alt+scroll pans along the timeline (lines are turned into pixels)', () => {
    expect(wheel({ altKey: true, deltaY: 40 })).toEqual({ kind: 'pan', dx: 40 });
    expect(wheel({ altKey: true, deltaY: 3, deltaMode: 1 })).toEqual({ kind: 'pan', dx: 48 });
    expect(wheel({ altKey: true, deltaX: -30 })).toEqual({ kind: 'pan', dx: -30 });
  });
  it('plain scrolling and a sideways trackpad swipe are left to the browser (tracks up and down, swipe along)', () => {
    expect(wheel({ deltaY: 100 }).kind).toBe('native');
    expect(wheel({ deltaX: 60 }).kind).toBe('native');
  });
});

/** Every user-facing string in strings.ts, flattened (functions called with sample values). */
function allStrings(): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'function') {
      const f = v as (...a: unknown[]) => unknown;
      // (A few take a list of kinds first, as the Reset of an adjustment does.)
      const src = String(f);
      out.push(String(/kinds/.test(src) ? f(['look', 'opacity'], '0:04–0:09') : /filter/.test(src) ? f('vivid') : f(2, 'talk.mp4', 'x')));
    }
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  // (TASKS and ANIMATION: the Tasks panel and animation clips.)
  // (TIMELINES: timelines and proposals.)
  [AGENTS, ANIMATION, CLIP_BAR, EXPORT_RANGE, GROUP_LABEL, PART, PROXIES, RESET_HINT, RESET_NAME, SHEET, TASKS, TIMELINE, TIMELINES, TOASTS, TOOL_BAR_LABEL, TOOL_HINT, TOOL_LABEL].forEach(walk);
  return out;
}

describe('wording (docs/WORDING.md)', () => {
  const words = allStrings();
  it('uses no internal words in what people read (industry terms are fine, "Ripple delete")', () => {
    const banned = /\b(slip|slips|detach|detached|blade|MCP|SDK|ACP|script|render check|api)\b/i;
    expect(words.filter((w) => banned.test(w))).toEqual([]);
  });
  it('uses the industry term where one exists, never the invented word, in US spelling', () => {
    const invented = /\b(colour|colours|centre|marked part|part edits?|range edits?|hold a frame|separate sound|blurred picture|save look|text look)\b/i;
    expect(words.filter((w) => invented.test(w))).toEqual([]);
    expect(GROUP_LABEL).toMatchObject({ look: 'Color', sound: 'Audio' });
    expect(TOOL_LABEL).toMatchObject({ position: 'Transform', background: 'Canvas', freeze: 'Freeze frame', detach: 'Separate audio' });
    expect(TIMELINE.deleteCloseGap).toBe('Ripple delete');
    // The tooltip keeps the plain words.
    expect(TIMELINE.deleteCloseGapTip).toBe('Delete and close the gap');
    expect(CLIP_BAR.addTools.title.label).toBe('Text');
    expect(PART.editing('0:04–0:09')).toBe('Range 0:04–0:09');
    expect(PART.deletePart).toBe('Delete range');
    expect(PART.band('Vivid', '0:04–0:09', 'Claude')).toBe('Adjustment: Vivid, 0:04–0:09, set by Claude');
    expect(SHEET.saveLook).toBe('Save style');
    expect(SHEET.bgBlur).toBe('Blur');
    expect(PROXIES.label).toBe('Proxies');
  });
  it('has no em dashes, and no robotic "the clips after it" or "Make room"', () => {
    expect(words.filter((w) => /—|the clips after it|make room/i.test(w))).toEqual([]);
  });
  it('every sheet that sets an edit has a plain one-word Reset with a tooltip and a screen-reader name', () => {
    expect(SHEET.reset).toBe('Reset');
    for (const edit of Object.values(TOOL_EDITS).flat()) {
      expect(RESET_HINT[edit!].length).toBeGreaterThan(5);
      expect(RESET_NAME[edit!]).toMatch(/^Reset /);
    }
  });
  it('the texts under the permission modes are one short line each', () => {
    for (const t of Object.values(CHAT_ACCESS.modeTips)) expect(t.length, t).toBeLessThanOrEqual(40);
  });
  it('the Agents page says the chat is Claude only, plainly', () => {
    expect(AGENTS.claudeOnly).toMatch(/Claude only for now/);
  });
  it('the crossfade notes read as plain sentences: one crossfade, and several at once', () => {
    const one = (o: Partial<Extract<ApplyNote, { kind: 'crossfade' }>>) => ({ kind: 'crossfade' as const, clipId: 'c', requested: 15, length: 15, overlap: 0, ...o });
    expect(describeNotes([one({ overlap: 15 })], 30)).toEqual({ title: 'Crossfade added.', text: 'The clips overlap by 0.5 s.' });
    expect(describeNotes([one({ length: 4 })], 30)).toEqual({ title: 'Crossfade added.', text: "It's 0.13 s because the clip is short." });
    expect(describeNotes([one({ length: 4, overlap: 4 })], 30)!.text).toBe("It's 0.13 s because the clip is short. The clips overlap by 0.13 s.");
    expect(describeNotes([one({}), one({})], 30)).toBeNull();
    expect(describeNotes([one({ overlap: 15 }), one({ overlap: 15 })], 30)).toEqual({ title: 'Crossfades added.', text: 'Clips moved back 1 s in total.' });
    expect(describeNotes([one({ overlap: 15 }), one({ length: 6 })], 30)!.text).toBe('Clips moved back 0.5 s in total. One is shorter because its clip is short.');
  });
});

/**
 * Every user-facing literal in the editor's source (string literals and JSX text in the renderer,
 * and the core's and main process's messages), read with the TypeScript parser.
 */
function sourceText(): { file: string; text: string }[] {
  const root = resolve(__dirname, '..', '..');
  const files = [
    ...readdirSync(join(root, 'src/renderer/src/components')).filter((f) => f.endsWith('.tsx')).map((f) => `src/renderer/src/components/${f}`),
    'src/renderer/src/App.tsx',
    'src/renderer/src/strings.ts',
    'src/core/apply.ts',
    'src/core/clipRules.ts',
    'src/core/editor.ts',
    'src/main/index.ts',
    'src/shared/export.ts',
    'src/shared/agentSnippets.ts',
  ];
  const out: { file: string; text: string }[] = [];
  for (const rel of files) {
    const sf = ts.createSourceFile(rel, readFileSync(join(root, rel), 'utf8'), ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (n: ts.Node) => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push({ file: rel, text: n.text });
      // (A template's words only: its ${...} parts are code, read on their own as literals.)
      else if (ts.isTemplateExpression(n)) out.push({ file: rel, text: [n.head.text, ...n.templateSpans.map((sp) => sp.literal.text)].join('…') });
      else if (ts.isJsxText(n) && n.getText().trim()) out.push({ file: rel, text: n.getText().replace(/\s+/g, ' ').trim() });
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  // Identifiers, test ids, command names and class names are not words people read.
  return out.filter((s) => !/^[a-z][A-Za-z0-9_-]*$/.test(s.text) && !/^(data-|\[data-)/.test(s.text));
}

describe('wording across the app (every user-facing literal)', () => {
  const text = sourceText();
  it('never says "detach" (the tool is Separate audio)', () => {
    expect(text.filter((s) => /\bdetach(ed|es|ing)?\b/i.test(s.text)).map((s) => `${s.file}: ${s.text}`)).toEqual([]);
  });
  it('uses US spelling and the industry terms in every literal', () => {
    const invented = /\b(colour|colours|coloured|centre|centred|marked part|part edits?|hold a frame|separate sound|blurred picture|save look)\b/i;
    expect(text.filter((s) => invented.test(s.text)).map((s) => `${s.file}: ${s.text}`)).toEqual([]);
  });
  it('says audio, never "sound", and color or style, never "look" (plain "looks like" and "sounds" are fine)', () => {
    const old = /(?<![-.\w])sound(?![-\w])(?! effects?)|(?<![-.\w])looks?(?![-\w])(?! like| too)/i;
    // (Class names and ids such as "tools sound" or "look-cell" are not words people read.)
    const classList = /^[a-z][a-z0-9 _…-]*$/;
    expect(text.filter((s) => old.test(s.text) && !classList.test(s.text)).map((s) => `${s.file}: ${s.text}`)).toEqual([]);
  });
  it('says "at the playhead", never "at playhead"', () => {
    expect(text.filter((s) => /\bat playhead\b/i.test(s.text)).map((s) => `${s.file}: ${s.text}`)).toEqual([]);
  });
  it('uses one ellipsis character, never three dots, in labels', () => {
    expect(text.filter((s) => /[A-Za-z]\.\.\.$/.test(s.text)).map((s) => `${s.file}: ${s.text}`)).toEqual([]);
  });
});
