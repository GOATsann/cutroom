/**
 * The export's side of masks, clip frames and chroma key (core/effects.ts has the math).
 *
 * On the footage (its own size, before it is cropped, sized and placed, so a mask moves with the
 * clip): the key's alpha from 8-bit BT.709 chroma (colorchannelmixer, then lut2 over every (u, v)
 * pair: exactly core keyChroma and keyAlphaUV), spill removal (colorchannelmixer and blend darken:
 * core despill), then the alpha multiplied by the mask picture (main/export/effectRasters.ts) and
 * the border laid over it (an ordinary "over"). The shadow is made from the placed picture's alpha,
 * blurred (a Gaussian, standard deviation half the blur), coloured and put under it.
 */
import { DEFAULT_TRANSFORM, keyChroma, hexRgb, shadowOffset, spillChannel, type Clip, type ClipShadow } from '../../core';
import { sdrToHlgPixel } from '../../core/hdr';
import type { EffectRasterSet } from './effectRasters';

const fix = (v: number) => (Math.round(v * 1e6) / 1e6).toString();

/** What an HDR export says when a clip has a chroma key (the key is made in SDR only). */
export const HDR_KEY_NOTE = 'Chroma key works in SDR exports. This HDR export shows the green screen: export in SDR to key it.';

/** What the segment's graph lends the effect filters. */
export interface EffectGraph {
  graph: string[];
  label(prefix: string): string;
  addInput(path: string, opts?: string[]): number;
  /** The project frame rate as ffmpeg reads it. */
  FR: string;
  hdr: boolean;
  /** A layer's alpha as a grey picture; a colour picture with a grey picture as its alpha. */
  alphaOf: string;
  withAlpha(color: string, alpha: string, out: string): string;
  /** SDR to the export's layer (empty for SDR). */
  fromSdr: readonly string[];
  /** overlay's format for this export's layers. */
  overlayFormat: string;
  notes: Set<string>;
}

/** The key's lut2 expression: 255 x clip((distance - strength) / softness), as core keyAlphaUV, rounded. */
export function keyExpression(color: string, strength: number, softness: number): string {
  const [ku, kv] = keyChroma(...hexRgb(color));
  const d = `sqrt((x-${ku})*(x-${ku})+(y-${kv})*(y-${kv}))/${fix(255 * Math.SQRT2)}`;
  if (softness > 1e-4) return `round(clip((${d}-${fix(strength)})/${fix(softness)}\\,0\\,1)*255)`;
  return `gt(${d}\\,${fix(strength)})*255`;
}

/** colorchannelmixer options for spill removal: the key's channel mixed towards the mean of the other two. */
export function spillMixer(color: string, spill: number): string {
  const c = spillChannel(color);
  const n = ['r', 'g', 'b'];
  const parts: string[] = [];
  for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) parts.push(`${n[i]}${n[j]}=${fix(i === c ? (j === c ? 1 - spill : spill / 2) : i === j ? 1 : 0)}`);
  return parts.join(':');
}

/** The 8-bit chroma mixer (U in red, V in green): core KEY_UV, its offset taken from an opaque alpha. */
const CHROMA_MIXER = 'colorchannelmixer=rr=-0.1146:rg=-0.3854:rb=0.5:ra=0.5:gr=0.5:gg=-0.4542:gb=-0.0458:ga=0.5:br=0:bg=0:bb=1:ba=0';

/** A raster input as frames [0, count) of a stream at the project rate (stream frame 0 is timeline frame `at`). */
function rasterStream(g: EffectGraph, path: string, set: EffectRasterSet, at: number, count: number): string {
  const out = g.label('rs');
  const chain: string[] = [];
  let idx: number;
  if (set.animated) {
    idx = g.addInput(path, ['-f', 'image2', '-pattern_type', 'sequence', '-start_number', String(Math.max(0, at - set.first)), '-framerate', g.FR]);
    chain.push('setpts=N/((' + g.FR + ')*TB)');
  } else {
    idx = g.addInput(path, ['-f', 'image2', '-pattern_type', 'none']);
    chain.push('trim=end_frame=1', 'setpts=PTS-STARTPTS', `fps=${g.FR}`);
  }
  chain.push(`tpad=stop_mode=clone:stop=${count}`, `trim=end_frame=${count}`, `setpts=N/((${g.FR})*TB)`, 'format=gray');
  // A picture drawn smaller than the footage (core rasterSize) is scaled up to it.
  if (set.raster.w !== set.footage.w || set.raster.h !== set.footage.h) chain.push(`scale=${set.footage.w}:${set.footage.h}:flags=bilinear`, 'format=gray');
  chain.push('setsar=1');
  if (g.hdr) chain.push('format=gray10le');
  g.graph.push(`[${idx}:v]${chain.join(',')}[${out}]`);
  return out;
}

/**
 * Remove background: the matte (grey, the model's size) scaled to a picture's size, bilinear.
 * The preview copy's alpha (src/main/cutout/job.ts) and the export's are made by these same filters.
 */
export function matteScale(size: { width: number; height: number }): string[] {
  return ['format=gray', `scale=${size.width}:${size.height}:flags=bilinear`, 'setsar=1', 'format=gray'];
}

/**
 * The chroma key, on the footage's colours BEFORE its look (the preview's eyedropper and shader see
 * them so too): `src` (8-bit R'G'B' with alpha, SDR exports only) with its alpha times the key's and
 * spill removal on its colours. The look comes after, then the mask and the border (pictureEffects).
 */
export function keyStage(g: EffectGraph, key: NonNullable<Clip['chromaKey']>, src: string): string {
  const { graph, label } = g;
  const col = label('kc');
  const ks = label('ks');
  graph.push(`[${src}]split[${col}][${ks}]`);
  let color = col;
  if (key.spill > 0) {
    const a = label('sa');
    const b = label('sb');
    const m = label('sm');
    const d = label('sd');
    graph.push(`[${color}]split[${a}][${b}]`, `[${b}]colorchannelmixer=${spillMixer(key.color, key.spill)}:aa=1[${m}]`, `[${a}][${m}]blend=all_mode=darken,format=gbrap[${d}]`);
    color = d;
  }
  const u = label('ku');
  const v = label('kv');
  const ka = label('ka');
  graph.push(`[${ks}]format=gbrap,lutrgb=a=maxval,${CHROMA_MIXER},format=gbrap,extractplanes=r+g[${u}][${v}]`, `[${u}][${v}]lut2=c0='${keyExpression(key.color, key.strength, key.softness)}'[${ka}]`);
  return multiplyAlpha(g, color, [ka]);
}

/** A picture with its alpha times each grey picture in `factors`. */
export function multiplyAlpha(g: EffectGraph, src: string, factors: string[]): string {
  const { graph, label } = g;
  const pc = label('pc');
  const pa = label('pa');
  graph.push(`[${src}]split[${pc}][${pa}]`);
  let al = label('al');
  graph.push(`[${pa}]${g.alphaOf}[${al}]`);
  for (const x of factors) {
    const m = label('am');
    graph.push(`[${al}][${x}]blend=all_mode=multiply[${m}]`);
    al = m;
  }
  const merged = label('ma');
  graph.push(g.withAlpha(pc, al, merged));
  return merged;
}

/**
 * The footage `src` after its key and look (frames [0, count), stream frame 0 is timeline frame `at`,
 * at the footage's size) with the clip's mask and border: its alpha times the mask, then the border
 * layer (the border colour, alpha border x mask) over it. Returns the new label (`src` without them).
 */
export function pictureEffects(g: EffectGraph, clip: Clip, set: EffectRasterSet | undefined, src: string, at: number, count: number, size: { w: number; h: number }): string {
  if (!set) return src;
  const { graph, label } = g;
  let cur = multiplyAlpha(g, src, [rasterStream(g, set.mask, set, at, count)]);
  if (set.border && clip.frameStyle?.border) {
    const ba = rasterStream(g, set.border, set, at, count);
    const bc = label('bc');
    const bl = label('bl');
    graph.push(`color=c=0x${clip.frameStyle.border.color.slice(1)}:s=${size.w}x${size.h}:r=${g.FR},trim=end_frame=${count},setpts=N/((${g.FR})*TB),${['format=gbrap', ...g.fromSdr].join(',')}[${bc}]`);
    graph.push(g.withAlpha(bc, ba, bl));
    const out = label('bo');
    graph.push(`[${cur}][${bl}]overlay=x=0:y=0:format=${g.overlayFormat}:eof_action=pass[${out}]`);
    cur = out;
  }
  return cur;
}

/** How far a shadow's blur reaches past the picture (three standard deviations), in whole pixels. */
export function shadowPad(shadow: ClipShadow): number {
  return Math.ceil(shadow.blur * 1.5) + 2;
}

/** The shadow's colour planes for lut filters: R'G'B' for SDR, the HLG signal's 10-bit Y'CbCr for HDR. */
function shadowColorLut(shadow: ClipShadow, hdr: boolean): string {
  const [r, g, b] = hexRgb(shadow.color);
  const op = fix(shadow.opacity);
  if (!hdr) return `lutrgb=r=${r}:g=${g}:b=${b}:a='val*${op}'`;
  const [R, G, B] = sdrToHlgPixel([r / 255, g / 255, b / 255]);
  const Y = 0.2627 * R + 0.678 * G + 0.0593 * B;
  const y = Math.round(64 + 876 * Y);
  const cb = Math.round(512 + 896 * ((B - Y) / 1.8814));
  const cr = Math.round(512 + 896 * ((R - Y) / 1.4746));
  return `lut=y=${y}:u=${cb}:v=${cr}:a='val*${op}'`;
}

/**
 * The drop shadow of a placed picture `top`: returns the picture again (to overlay as before) and the
 * shadow layer with the offset of its top left corner from the picture's (it is `pad` larger on each
 * side, then moved by the shadow's offset, turned with the picture).
 */
export function shadowLayer(g: EffectGraph, top: string, shadow: ClipShadow): { picture: string; shadow: string; pad: number } {
  const pad = shadowPad(shadow);
  const t1 = g.label('st');
  const t2 = g.label('su');
  const sh = g.label('sh');
  const sigma = shadow.blur / 2;
  g.graph.push(
    `[${top}]split[${t1}][${t2}]`,
    `[${t2}]pad=w=iw+${2 * pad}:h=ih+${2 * pad}:x=${pad}:y=${pad}:color=black@0,${shadowColorLut(shadow, g.hdr)}${sigma > 0.05 ? `,gblur=sigma=${fix(sigma)}:steps=4` : ''}[${sh}]`,
  );
  return { picture: t1, shadow: sh, pad };
}

/** The shadow's offset in the project frame for a clip at a frame's rotation. */
export function shadowShift(clip: Clip, rotation = (clip.transform ?? DEFAULT_TRANSFORM).rotation): { dx: number; dy: number } {
  return clip.frameStyle?.shadow ? shadowOffset(clip.frameStyle.shadow, rotation) : { dx: 0, dy: 0 };
}
