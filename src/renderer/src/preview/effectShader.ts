/**
 * The preview's effect shader and its JavaScript mirror, in one file so they are read side
 * by side. Pure (no DOM): the unit tests run `shaderPixel` against the core (core/effects.ts), and the
 * GLSL below is the same steps line for line. Two passes per clip, two layers in the page:
 *   - pass 0, the PICTURE: the footage's colours with the chroma key's alpha and spill removal (on the
 *     colours as decoded, BEFORE the look: the page puts the look on this layer, as a CSS filter), the
 *     crop, times the mask;
 *   - pass 1, the BORDER: the border colour, alpha border x mask, laid over the picture after its look.
 * Both premultiplied (a WebGL canvas's pixels).
 */
import { MASK_SHAPES, STAR_INNER, cropAt, effectShapeAt, hexRgb, keyChroma, spillChannel, type Clip, type MediaItem, type ProjectSettings } from '../../../core';

export const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = vec2((aPos.x + 1.0) * 0.5, (1.0 - aPos.y) * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

export const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform int uPass;
uniform vec2 uSize;
uniform vec4 uCrop;
uniform int uShape;
uniform vec2 uCenter;
uniform vec2 uHalf;
uniform vec2 uRot;
uniform float uFeather;
uniform float uRound;
uniform float uInvert;
uniform vec4 uRect;
uniform float uRectR;
uniform float uBorder;
uniform vec3 uBorderColor;
uniform float uKey;
uniform vec2 uKeyUV;
uniform vec3 uKeyP;
uniform int uSpillCh;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
float sdEllipse(vec2 p, vec2 r) {
  float k0 = length(p / r);
  float k1 = length(p / (r * r));
  if (k1 < 1e-12) return -min(r.x, r.y);
  return k0 * (k0 - 1.0) / k1;
}
float dot2(vec2 v) { return dot(v, v); }
float sgn(float v) { return v > 0.0 ? 1.0 : (v < 0.0 ? -1.0 : 0.0); }
float sdHeart(vec2 p) {
  p.x = abs(p.x);
  if (p.y + p.x > 1.0) return sqrt(dot2(p - vec2(0.25, 0.75))) - sqrt(2.0) / 4.0;
  float m = 0.5 * max(p.x + p.y, 0.0);
  return sqrt(min(dot2(p - vec2(0.0, 1.0)), dot2(p - vec2(m)))) * sgn(p.x - p.y);
}
float sdStar5(vec2 p, float r, float rf) {
  vec2 k1 = vec2(0.809016994375, -0.587785252292);
  vec2 k2 = vec2(-k1.x, k1.y);
  p.x = abs(p.x);
  p -= 2.0 * max(dot(k1, p), 0.0) * k1;
  p -= 2.0 * max(dot(k2, p), 0.0) * k2;
  p.x = abs(p.x);
  p.y -= r;
  vec2 ba = rf * vec2(-k1.y, k1.x) - vec2(0.0, 1.0);
  float h = clamp(dot(p, ba) / dot(ba, ba), 0.0, r);
  return length(p - ba * h) * sgn(p.y * ba.x - p.x * ba.y);
}
float maskDistance(vec2 uv) {
  vec2 d = uv - uCenter;
  vec2 p = vec2(d.x * uRot.x + d.y * uRot.y, -d.x * uRot.y + d.y * uRot.x);
  vec2 hb = max(uHalf, vec2(1e-6));
  if (uShape == 0) return sdRoundBox(p, hb, clamp(uRound, 0.0, 1.0) * min(hb.x, hb.y));
  if (uShape == 1) return sdEllipse(p, hb);
  if (uShape == 2) return -p.y;
  if (uShape == 3) return abs(p.y) - hb.y;
  if (uShape == 4) {
    vec2 s = vec2(2.0 * hb.x / 1.2071, 2.0 * hb.y / 1.1036);
    return sdHeart(vec2(p.x / s.x, (hb.y - p.y) / s.y)) * min(s.x, s.y);
  }
  return sdStar5(vec2(p.x / hb.x, -p.y / hb.y), 1.0, ${STAR_INNER.toFixed(6)}) * min(hb.x, hb.y);
}
float featherStep(float d, float w) {
  float t = clamp(0.5 - d / w, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float c8(float v) { return floor(v * 255.0 + 0.5); }
// Round half to even, as ffmpeg's lrint tables and the core's rint (float precision may differ on an exact half).
float term(float v) {
  float f = floor(v);
  float r = v - f;
  if (r > 0.5) return f + 1.0;
  if (r < 0.5) return f;
  return mod(f, 2.0) == 0.0 ? f : f + 1.0;
}

void main() {
  vec2 px = vUv * uSize;
  // The crop: whole source pixels, as the export cuts them.
  if (px.x < uCrop.x || px.y < uCrop.y || px.x >= uCrop.z || px.y >= uCrop.w) { gl_FragColor = vec4(0.0); return; }
  float mask = 1.0;
  float border = 0.0;
  if (uShape >= -1) {
    float S = min(uSize.x, uSize.y);
    float aa = 1.0 / S;
    vec2 uv = (px - uSize * 0.5) / S;
    float d;
    float feather = aa;
    if (uShape >= 0) {
      d = maskDistance(uv);
      if (uInvert > 0.5) d = -d;
      feather = max(uFeather, aa);
    } else {
      d = sdRoundBox(uv - uRect.xy, uRect.zw, uRectR);
    }
    mask = featherStep(d, feather);
    if (uBorder > 0.0) border = 1.0 - featherStep(d + uBorder, aa);
  }
  if (uPass == 1) { gl_FragColor = vec4(uBorderColor * border * mask, border * mask); return; }
  vec4 src = texture2D(uTex, vUv);
  vec3 rgb = vec3(c8(src.r), c8(src.g), c8(src.b));
  float a = src.a;
  if (uKey > 0.5) {
    float u = clamp(term(-0.1146 * rgb.r) + term(-0.3854 * rgb.g) + term(0.5 * rgb.b) + 128.0, 0.0, 255.0);
    float v = clamp(term(0.5 * rgb.r) + term(-0.4542 * rgb.g) + term(-0.0458 * rgb.b) + 128.0, 0.0, 255.0);
    float dist = sqrt(((u - uKeyUV.x) * (u - uKeyUV.x) + (v - uKeyUV.y) * (v - uKeyUV.y)) / (255.0 * 255.0 * 2.0));
    float k = uKeyP.y > 1e-4 ? clamp((dist - uKeyP.x) / uKeyP.y, 0.0, 1.0) : (dist > uKeyP.x ? 1.0 : 0.0);
    a *= floor(k * 255.0 + 0.5) / 255.0;
    float s = uKeyP.z;
    if (s > 0.0) {
      vec3 o = rgb;
      if (uSpillCh == 0) rgb.r = min(o.r, clamp(term((1.0 - s) * o.r) + term(s / 2.0 * o.g) + term(s / 2.0 * o.b), 0.0, 255.0));
      else if (uSpillCh == 1) rgb.g = min(o.g, clamp(term((1.0 - s) * o.g) + term(s / 2.0 * o.r) + term(s / 2.0 * o.b), 0.0, 255.0));
      else rgb.b = min(o.b, clamp(term((1.0 - s) * o.b) + term(s / 2.0 * o.r) + term(s / 2.0 * o.g), 0.0, 255.0));
    }
  }
  a *= mask;
  gl_FragColor = vec4(rgb / 255.0 * a, a);
}`;

/** The shader's inputs for one clip at one frame (canvas `cw` x `ch` drawing footage `nw` x `nh`). */
export interface EffectUniforms {
  size: [number, number];
  crop: [number, number, number, number];
  /** -2: no shape; -1: the frame's rectangle; 0... : MASK_SHAPES. */
  shape: number;
  center: [number, number];
  half: [number, number];
  rot: [number, number];
  feather: number;
  round: number;
  invert: number;
  rect: [number, number, number, number];
  rectR: number;
  border: number;
  borderColor: [number, number, number];
  key: number;
  keyUV: [number, number];
  keyP: [number, number, number];
  spillCh: number;
}

export function effectUniforms(clip: Clip, media: Pick<MediaItem, 'probe' | 'kind'>, settings: Pick<ProjectSettings, 'width' | 'height'>, frame: number, cw: number, ch: number, nw: number, nh: number): EffectUniforms {
  const sh = effectShapeAt(clip, media, settings, frame);
  const c = cropAt(clip, frame) ?? { left: 0, top: 0, right: 0, bottom: 0 };
  const sx = cw / nw;
  const sy = ch / nh;
  const m = sh?.mask;
  const th = ((m?.rotation ?? 0) * Math.PI) / 180;
  const r = sh?.rect;
  const bc = clip.frameStyle?.border ? hexRgb(clip.frameStyle.border.color) : [0, 0, 0];
  const ck = clip.chromaKey;
  const kuv = ck ? keyChroma(...hexRgb(ck.color)) : [0, 0];
  return {
    size: [cw, ch],
    crop: [Math.round(nw * c.left) * sx, Math.round(nh * c.top) * sy, Math.round(nw * (1 - c.right)) * sx, Math.round(nh * (1 - c.bottom)) * sy],
    shape: m ? MASK_SHAPES.indexOf(m.shape) : sh ? -1 : -2,
    center: [m?.x ?? 0, m?.y ?? 0],
    half: [(m?.width ?? 0) / 2, (m?.height ?? 0) / 2],
    rot: [Math.cos(th), Math.sin(th)],
    feather: m?.feather ?? 0,
    round: m?.round ?? 0,
    invert: m?.invert ? 1 : 0,
    rect: [r?.cx ?? 0, r?.cy ?? 0, r?.hw ?? 1, r?.hh ?? 1],
    rectR: r?.r ?? 0,
    border: sh?.border ?? 0,
    borderColor: [bc[0] / 255, bc[1] / 255, bc[2] / 255],
    key: ck ? 1 : 0,
    keyUV: [kuv[0], kuv[1]],
    keyP: [ck?.strength ?? 0, ck?.softness ?? 0, ck?.spill ?? 0],
    spillCh: ck ? spillChannel(ck.color) : 0,
  };
}

// ---------------------------------------------------------------- the JavaScript mirror of FRAG

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sgn = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);
const len = (x: number, y: number) => Math.sqrt(x * x + y * y);
function sdRoundBox(px: number, py: number, bx: number, by: number, r: number): number {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return len(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdEllipse(px: number, py: number, rx: number, ry: number): number {
  const k0 = len(px / rx, py / ry);
  const k1 = len(px / (rx * rx), py / (ry * ry));
  if (k1 < 1e-12) return -Math.min(rx, ry);
  return (k0 * (k0 - 1)) / k1;
}
function sdHeart(x: number, y: number): number {
  x = Math.abs(x);
  if (y + x > 1) return len(x - 0.25, y - 0.75) - Math.SQRT2 / 4;
  const m = 0.5 * Math.max(x + y, 0);
  return Math.sqrt(Math.min((x - 0) ** 2 + (y - 1) ** 2, (x - m) ** 2 + (y - m) ** 2)) * sgn(x - y);
}
function sdStar5(x: number, y: number, r: number, rf: number): number {
  const k1 = [0.809016994375, -0.587785252292];
  const k2 = [-k1[0], k1[1]];
  x = Math.abs(x);
  let t = 2 * Math.max(k1[0] * x + k1[1] * y, 0);
  x -= t * k1[0];
  y -= t * k1[1];
  t = 2 * Math.max(k2[0] * x + k2[1] * y, 0);
  x -= t * k2[0];
  y -= t * k2[1];
  x = Math.abs(x);
  y -= r;
  const ba = [rf * -k1[1], rf * k1[0] - 1];
  const h = clamp((x * ba[0] + y * ba[1]) / (ba[0] * ba[0] + ba[1] * ba[1]), 0, r);
  return len(x - ba[0] * h, y - ba[1] * h) * sgn(y * ba[0] - x * ba[1]);
}
function maskDistance(U: EffectUniforms, u: number, v: number): number {
  const dx = u - U.center[0];
  const dy = v - U.center[1];
  const px = dx * U.rot[0] + dy * U.rot[1];
  const py = -dx * U.rot[1] + dy * U.rot[0];
  const hx = Math.max(U.half[0], 1e-6);
  const hy = Math.max(U.half[1], 1e-6);
  if (U.shape === 0) return sdRoundBox(px, py, hx, hy, clamp(U.round, 0, 1) * Math.min(hx, hy));
  if (U.shape === 1) return sdEllipse(px, py, hx, hy);
  if (U.shape === 2) return -py;
  if (U.shape === 3) return Math.abs(py) - hy;
  if (U.shape === 4) {
    const sx = (2 * hx) / 1.2071;
    const sy = (2 * hy) / 1.1036;
    return sdHeart(px / sx, (hy - py) / sy) * Math.min(sx, sy);
  }
  return sdStar5(px / hx, -py / hy, 1, Number(STAR_INNER.toFixed(6))) * Math.min(hx, hy);
}
function featherStep(d: number, w: number): number {
  const t = clamp(0.5 - d / w, 0, 1);
  return t * t * (3 - 2 * t);
}
const c8 = (v: number) => Math.floor(v * 255 + 0.5);
const term = (v: number) => {
  const f = Math.floor(v);
  const r = v - f;
  if (r > 0.5) return f + 1;
  if (r < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
};

/**
 * What FRAG writes for the pixel at canvas position (x, y) (its middle at x + 0.5) given the texture's
 * colour there (0 to 1, straight alpha): the two passes, premultiplied, 0 to 1.
 */
export function shaderPixel(U: EffectUniforms, x: number, y: number, src: readonly [number, number, number, number]): { picture: [number, number, number, number]; border: [number, number, number, number] } {
  const px = x + 0.5;
  const py = y + 0.5;
  const none = { picture: [0, 0, 0, 0] as [number, number, number, number], border: [0, 0, 0, 0] as [number, number, number, number] };
  if (px < U.crop[0] || py < U.crop[1] || px >= U.crop[2] || py >= U.crop[3]) return none;
  let mask = 1;
  let border = 0;
  if (U.shape >= -1) {
    const S = Math.min(U.size[0], U.size[1]);
    const aa = 1 / S;
    const u = (px - U.size[0] * 0.5) / S;
    const v = (py - U.size[1] * 0.5) / S;
    let d: number;
    let feather = aa;
    if (U.shape >= 0) {
      d = maskDistance(U, u, v);
      if (U.invert > 0.5) d = -d;
      feather = Math.max(U.feather, aa);
    } else d = sdRoundBox(u - U.rect[0], v - U.rect[1], U.rect[2], U.rect[3], U.rectR);
    mask = featherStep(d, feather);
    if (U.border > 0) border = 1 - featherStep(d + U.border, aa);
  }
  const bpass: [number, number, number, number] = [U.borderColor[0] * border * mask, U.borderColor[1] * border * mask, U.borderColor[2] * border * mask, border * mask];
  const rgb = [c8(src[0]), c8(src[1]), c8(src[2])];
  let a = src[3];
  if (U.key > 0.5) {
    const u = clamp(term(-0.1146 * rgb[0]) + term(-0.3854 * rgb[1]) + term(0.5 * rgb[2]) + 128, 0, 255);
    const v = clamp(term(0.5 * rgb[0]) + term(-0.4542 * rgb[1]) + term(-0.0458 * rgb[2]) + 128, 0, 255);
    const dist = Math.sqrt(((u - U.keyUV[0]) ** 2 + (v - U.keyUV[1]) ** 2) / (255 * 255 * 2));
    const k = U.keyP[1] > 1e-4 ? clamp((dist - U.keyP[0]) / U.keyP[1], 0, 1) : dist > U.keyP[0] ? 1 : 0;
    a *= Math.floor(k * 255 + 0.5) / 255;
    const s = U.keyP[2];
    if (s > 0) {
      const o = [...rgb];
      const c = U.spillCh;
      const [p, q] = c === 0 ? [1, 2] : c === 1 ? [0, 2] : [0, 1];
      rgb[c] = Math.min(o[c], clamp(term((1 - s) * o[c]) + term((s / 2) * o[p]) + term((s / 2) * o[q]), 0, 255));
    }
  }
  a *= mask;
  return { picture: [(rgb[0] / 255) * a, (rgb[1] / 255) * a, (rgb[2] / 255) * a, a], border: bpass };
}
