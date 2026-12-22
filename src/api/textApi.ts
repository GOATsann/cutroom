/**
 * For agents: text animations, shapes, number counters and the seamless loop. Each call is
 * ordinary core commands (core/textAnim.ts, core/seamlessLoop.ts), checked as the editor's are, so a
 * script stays one undo step.
 */
import {
  CommandError,
  EASES,
  SHAPE_KINDS,
  TEXT_ANIM_PRESETS,
  checkLoop,
  cleanCounter,
  cleanShape,
  cleanTextAnimation,
  defaultAnimLength,
  defaultShape,
  newId,
  planSeamlessLoop,
  type Clip,
  type CommandBody,
  type Doc,
  type ShapeKind,
  type TextAnimation,
} from '../core';
import type { ClipInfo } from './types';

function fail(message: string): never {
  throw new CommandError(message);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function opts(v: unknown, what: string, allowed: string[]): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) fail(`${what} must be an object.`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`${what} has an unknown field "${k.slice(0, 40)}". Allowed: ${allowed.join(', ')}.`);
  return v;
}

/** What the session lends these calls. */
export interface TextApiContext {
  doc(): Doc;
  fps(): number;
  t(v: unknown, what: string): number;
  clipById(ref: unknown): Clip;
  run(body: CommandBody, line?: (doc: Doc) => string): void;
  clipOut(id: string): ClipInfo;
  /** The session's addText (track choice, style, position), so shapes and counters land as titles do. */
  addText(options: Record<string, unknown>): ClipInfo;
}

type Handler = (...args: unknown[]) => unknown;

/**
 * An animation as agents write it: each part a preset name, or { preset, length, ease }, with times
 * as times ("0.4s"). Lengths default to half a second (In and Out) and one second (a Loop's period).
 */
export function animationFrom(ctx: Pick<TextApiContext, 't' | 'fps'>, raw: unknown): TextAnimation | null {
  if (raw === null) return null;
  const o = opts(raw, 'animation', ['in', 'out', 'loop']);
  const out: Record<string, unknown> = {};
  for (const part of ['in', 'out', 'loop'] as const) {
    const v = o[part];
    if (v === undefined || v === null) continue;
    const p = typeof v === 'string' ? { preset: v } : opts(v, `animation.${part}`, ['preset', 'length', 'ease']);
    if (!TEXT_ANIM_PRESETS.includes(p.preset as never)) fail(`animation.${part} must be one of: ${TEXT_ANIM_PRESETS.join(', ')}.`);
    if (p.ease !== undefined && !EASES.includes(p.ease as never)) fail(`animation.${part}.ease must be one of: ${EASES.join(', ')}.`);
    out[part] = { preset: p.preset, length: p.length !== undefined ? ctx.t(p.length, `animation.${part}.length`) : defaultAnimLength(ctx.fps(), part), ...(p.ease ? { ease: p.ease } : {}) };
  }
  return cleanTextAnimation(out, fail, 'animation');
}

export function textApiHandlers(ctx: TextApiContext): [string, Handler][] {
  const setAnimation = (id: string, raw: unknown) => ctx.run({ type: 'setTextAnimation', clipId: id, animation: animationFrom(ctx, raw) });
  return [
    [
      'setTextAnimation',
      (ref, animation) => {
        const clip = ctx.clipById(ref);
        if (animation === undefined) fail('setTextAnimation needs an animation ({ in, out, loop }) or null.');
        setAnimation(clip.id, animation);
        return ctx.clipOut(clip.id);
      },
    ],
    [
      'addShape',
      (o) => {
        const p = opts(o, 'options', ['shape', 'start', 'end', 'length', 'track', 'position', 'color', 'width', 'height', 'stroke', 'fill', 'opacity', 'animation']);
        if (!SHAPE_KINDS.includes(p.shape as ShapeKind)) fail(`shape must be one of: ${SHAPE_KINDS.join(', ')}.`);
        const kind = p.shape as ShapeKind;
        const base = defaultShape(kind, ctx.doc().settings.height);
        const shape = cleanShape({ ...base, ...Object.fromEntries(['color', 'width', 'height', 'stroke', 'fill', 'opacity'].filter((k) => p[k] !== undefined).map((k) => [k, p[k]])) }, fail);
        const info = ctx.addText({ text: kind[0].toUpperCase() + kind.slice(1), kind: 'title', start: p.start, ...(p.end !== undefined ? { end: p.end } : {}), ...(p.length !== undefined ? { length: p.length } : {}), ...(p.track !== undefined ? { track: p.track } : {}), ...(p.position !== undefined ? { position: p.position } : {}) });
        ctx.run({ type: 'setShape', clipId: info.id, shape });
        if (p.animation !== undefined && p.animation !== null) setAnimation(info.id, p.animation);
        return ctx.clipOut(info.id);
      },
    ],
    [
      'addCounter',
      (o) => {
        const p = opts(o, 'options', ['from', 'to', 'start', 'end', 'length', 'label', 'decimals', 'separator', 'ease', 'countFor', 'track', 'style', 'position', 'animation']);
        const label = p.label === undefined ? '{n}' : p.label;
        if (typeof label !== 'string' || label.length > 200) fail('label must be text (put {n} where the number goes).');
        const info = ctx.addText({ text: label || '{n}', kind: 'title', start: p.start, ...(p.end !== undefined ? { end: p.end } : {}), ...(p.length !== undefined ? { length: p.length } : {}), ...(p.track !== undefined ? { track: p.track } : {}), ...(p.style !== undefined ? { style: p.style } : {}), ...(p.position !== undefined ? { position: p.position } : {}) });
        const counter = cleanCounter({ from: p.from, to: p.to, ...(p.decimals !== undefined ? { decimals: p.decimals } : {}), ...(p.separator !== undefined ? { separator: p.separator } : {}), ...(p.ease !== undefined ? { ease: p.ease } : {}), ...(p.countFor !== undefined ? { length: ctx.t(p.countFor, 'countFor') } : {}) }, fail);
        ctx.run({ type: 'setCounter', clipId: info.id, counter });
        if (p.animation !== undefined && p.animation !== null) setAnimation(info.id, p.animation);
        return ctx.clipOut(info.id);
      },
    ],
    [
      'makeSeamlessLoop',
      (o) => {
        const p = opts(o, 'options', ['length']);
        const N = p.length !== undefined ? ctx.t(p.length, 'length') : Math.round(ctx.fps() / 2);
        let plan;
        try {
          plan = planSeamlessLoop(ctx.doc(), N, (k) => newId(k));
        } catch (e) {
          fail(e instanceof Error ? e.message : String(e));
        }
        for (const c of plan.commands) ctx.run(c);
        const check = checkLoop(ctx.doc());
        return { blend: plan.length, copy: ctx.clipOut(plan.copyId), first: check.first, last: check.last, continuous: check.continuous };
      },
    ],
  ];
}
