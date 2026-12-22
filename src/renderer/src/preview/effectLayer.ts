/**
 * The preview's side of masks, clip frames and chroma key (core/effects.ts has the math).
 *
 * A clip with any of them is drawn by a layer placed exactly where the engine placed its <video> or
 * <img> (same box, turn, stacking and opacity); the element stays there unseen (opacity 0) and keeps
 * decoding. The layer holds two 2D canvases: the PICTURE (key, spill, crop and mask; the look is put
 * on it as the element's CSS filter, so it comes after the key) and the BORDER over it (after the
 * look). The shadow is a CSS drop-shadow on the layer, from both: a Gaussian with a standard deviation
 * of half the blur, turned with the picture, as the export makes it.
 *
 * ONE WebGL context (offscreen) draws every clip, into its canvases, only while the clip is on screen:
 * Chromium keeps only so many contexts, and drops the oldest past that. A lost context is rebuilt when
 * it comes back. The shader and its JavaScript mirror are in effectShader.ts.
 */
import { hasPictureEffects, hexRgb, type Clip, type Doc, type MediaItem } from '../../../core';
import { EFFECTS_PREVIEW } from '../strings';
import { FRAG, VERT, effectUniforms, type EffectUniforms } from './effectShader';
import '../styles/effects.css';

interface Layer {
  box: HTMLDivElement;
  picture: HTMLCanvasElement;
  border: HTMLCanvasElement;
  el: HTMLVideoElement | HTMLImageElement | null;
  /** What was last drawn (uniforms and the footage's time), to draw only when something changed. */
  key: string;
  time: number;
  fresh: boolean;
  vfc: number | null;
  /** The element's own opacity (the engine's), kept while the element itself is set to 0. */
  opacity: string;
  /** The uniforms last drawn with (a new video frame is drawn with them at once). */
  last: EffectUniforms | null;
}

const UNIFORMS = ['uTex', 'uPass', 'uSize', 'uCrop', 'uShape', 'uCenter', 'uHalf', 'uRot', 'uFeather', 'uRound', 'uInvert', 'uRect', 'uRectR', 'uBorder', 'uBorderColor', 'uKey', 'uKeyUV', 'uKeyP', 'uSpillCh'];

/** Longest side of the effect canvases (a 4K picture is drawn at 2048; shapes are in shape units, so they stay put). */
const MAX_SIDE = 2048;

/** Does the clip need the effect layer (anything here, a shadow included)? */
export function needsEffectLayer(clip: Clip): boolean {
  return hasPictureEffects(clip) || Boolean(clip.frameStyle?.shadow);
}

/** The CSS drop-shadow of a clip's shadow (on the layer, after the look and the border). */
export function shadowFilter(clip: Clip): string {
  const s = clip.frameStyle?.shadow;
  if (!s) return '';
  const [r, g, b] = hexRgb(s.color);
  return `drop-shadow(${s.x}px ${s.y}px ${s.blur}px rgba(${r}, ${g}, ${b}, ${s.opacity}))`;
}

/** The one WebGL context every clip's effects are drawn with. */
class SharedGl {
  readonly canvas = document.createElement('canvas');
  gl: WebGLRenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  lost = false;
  /** The shader would not build here (treated as no WebGL). */
  broken = false;
  /** Called when a lost context is back (everything is drawn again). */
  onRestored: () => void = () => undefined;

  constructor() {
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.lost = false;
      this.prog = null;
      if (this.setUp()) this.onRestored();
    });
  }

  /** Make the context and the program (false: no WebGL here). */
  setUp(): boolean {
    if (this.prog && this.gl && !this.lost) return true;
    const gl = this.gl ?? this.canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false, preserveDrawingBuffer: false });
    if (!gl) return false;
    this.gl = gl;
    if (gl.isContextLost()) {
      this.lost = true;
      return false;
    }
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
      return s;
    };
    try {
      const prog = gl.createProgram()!;
      gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
      this.prog = prog;
    } catch (e) {
      console.error('[cutroom] The effect shader did not build:', e);
      this.broken = true;
      return false;
    }
    gl.useProgram(this.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const pos = gl.getAttribLocation(this.prog!, 'aPos');
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    this.loc = {};
    for (const u of UNIFORMS) this.loc[u] = gl.getUniformLocation(this.prog!, u);
    gl.uniform1i(this.loc.uTex, 0);
    return true;
  }

  /**
   * Draw a clip: the footage `el` with uniforms `U`, both passes, each copied into its 2D canvas right
   * away (the drawing buffer is not kept past this task). False when it could not draw.
   */
  draw(el: HTMLVideoElement | HTMLImageElement, U: EffectUniforms, picture: HTMLCanvasElement, border: HTMLCanvasElement): boolean {
    if (this.lost || this.broken || !this.setUp()) return false;
    const gl = this.gl!;
    const [w, h] = U.size;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el);
    } catch {
      return false;
    }
    const l = this.loc;
    gl.uniform2f(l.uSize, w, h);
    gl.uniform4f(l.uCrop, ...U.crop);
    gl.uniform1i(l.uShape, U.shape);
    gl.uniform2f(l.uCenter, ...U.center);
    gl.uniform2f(l.uHalf, ...U.half);
    gl.uniform2f(l.uRot, ...U.rot);
    gl.uniform1f(l.uFeather, U.feather);
    gl.uniform1f(l.uRound, U.round);
    gl.uniform1f(l.uInvert, U.invert);
    gl.uniform4f(l.uRect, ...U.rect);
    gl.uniform1f(l.uRectR, U.rectR);
    gl.uniform1f(l.uBorder, U.border);
    gl.uniform3f(l.uBorderColor, ...U.borderColor);
    gl.uniform1f(l.uKey, U.key);
    gl.uniform2f(l.uKeyUV, ...U.keyUV);
    gl.uniform3f(l.uKeyP, ...U.keyP);
    gl.uniform1i(l.uSpillCh, U.spillCh);
    const pass = (n: number, into: HTMLCanvasElement) => {
      gl.uniform1i(l.uPass, n);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (into.width !== w || into.height !== h) {
        into.width = w;
        into.height = h;
      }
      const ctx = into.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(this.canvas, 0, 0);
    };
    pass(0, picture);
    if (U.border > 0) pass(1, border);
    else if (border.width) border.width = 0;
    return true;
  }
}

export class EffectLayers {
  private layers = new Map<string, Layer>();
  private gl = new SharedGl();
  private failed = false;
  private note: HTMLDivElement | null = null;

  constructor(private readonly host: HTMLElement) {
    this.gl.onRestored = () => {
      for (const l of this.layers.values()) l.key = '';
    };
  }

  /**
   * After the engine placed and styled a clip's element for this frame: draw the clip's effects in
   * its layer over it and hide the element; or, for a clip without effects, take any layer away.
   * `look`: the clip's opacity at this frame (with a crossfade's) and its fade to or from black (the
   * border fades with it), as the engine works them out for the element.
   */
  apply(el: HTMLVideoElement | HTMLImageElement, clip: Clip, media: MediaItem, doc: Doc, frame: number, look: { opacity: number; brightness: number; fx?: string }): void {
    const brightness = look.brightness;
    if (!needsEffectLayer(clip)) {
      this.drop(clip.id);
      return;
    }
    if (this.failed) {
      this.drop(clip.id);
      this.showNote(true);
      return;
    }
    const layer = this.layers.get(clip.id) ?? this.make(clip.id);
    if (layer.el !== el) this.watch(layer, el);
    const cs = el.style;
    // The layer owns the opacity (the element itself stays at 0).
    layer.opacity = String(look.opacity);
    const st = layer.box.style;
    st.left = cs.left;
    st.top = cs.top;
    st.width = cs.width;
    st.height = cs.height;
    st.transform = cs.transform;
    st.transformOrigin = cs.transformOrigin;
    st.translate = cs.translate;
    st.scale = cs.scale;
    st.zIndex = cs.zIndex;
    st.visibility = cs.visibility;
    // The opacity is on the picture and the border, under the layer's drop shadow: the shadow is cast by
    // the faded picture and shows through it, as the export makes it (core/effects.ts: the shadow comes
    // last, from the placed picture's alpha). On the layer itself it would hide the shadow under the picture.
    layer.picture.style.opacity = layer.opacity;
    layer.border.style.opacity = layer.opacity;
    st.filter = shadowFilter(clip);
    // The look (and a fade) on the picture; only the fade on the border.
    layer.picture.style.filter = cs.filter && cs.filter !== 'none' ? cs.filter : '';
    // A transition effect's blur, tint and split take the border too, as in the export (fx stages after the border).
    layer.border.style.filter = [brightness < 1 ? `brightness(${brightness.toFixed(4)})` : '', look.fx ?? ''].filter(Boolean).join(' ');
    cs.opacity = '0';
    if (cs.visibility === 'hidden') return;
    const nw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
    const nh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
    if (!nw || !nh) return;
    const k = Math.min(1, MAX_SIDE / Math.max(nw, nh));
    const U = effectUniforms(clip, media, doc.settings, frame, Math.max(1, Math.round(nw * k)), Math.max(1, Math.round(nh * k)), nw, nh);
    const key = JSON.stringify(U);
    // A video's picture changes as it plays or seeks: drawn again when its time moved (and on each new frame).
    const time = el instanceof HTMLVideoElement ? el.currentTime : 0;
    const moving = el instanceof HTMLVideoElement && !el.paused;
    if (key === layer.key && time === layer.time && !layer.fresh && !moving) return;
    const ready = el instanceof HTMLVideoElement ? el.readyState >= 2 : el.complete && el.naturalWidth > 0;
    if (!ready) return;
    if (this.gl.draw(el, U, layer.picture, layer.border)) {
      layer.last = U;
      layer.key = key;
      layer.time = time;
      layer.fresh = false;
    } else if (!this.gl.lost && (!this.gl.gl || this.gl.broken)) {
      // No WebGL at all: the clips show without their effects, and the preview says so.
      this.failed = true;
      for (const id of [...this.layers.keys()]) this.drop(id);
      this.showNote(true);
    }
  }

  /** Take away the layers of clips not in this set (their elements went). */
  keepOnly(ids: ReadonlySet<string>): void {
    for (const id of [...this.layers.keys()]) if (!ids.has(id)) this.drop(id);
    if (this.failed && !ids.size) this.showNote(false);
  }

  /** Whether any clip now needs effects that cannot be shown (the note's state). */
  syncNote(anyNeeded: boolean): void {
    if (this.failed) this.showNote(anyNeeded);
  }

  drop(id: string): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    if (layer.el instanceof HTMLVideoElement && layer.vfc !== null) layer.el.cancelVideoFrameCallback?.(layer.vfc);
    if (layer.el && layer.el.style.opacity === '0') layer.el.style.opacity = layer.opacity || '';
    layer.box.remove();
    this.layers.delete(id);
  }

  dispose(): void {
    for (const id of [...this.layers.keys()]) this.drop(id);
    this.note?.remove();
    this.gl.gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }

  private showNote(on: boolean): void {
    if (!on) {
      if (this.note) this.note.hidden = true;
      return;
    }
    if (!this.note) {
      this.note = document.createElement('div');
      this.note.className = 'effects-note';
      this.note.dataset.testid = 'effects-note';
      this.note.setAttribute('role', 'status');
      this.note.textContent = EFFECTS_PREVIEW.noWebGl;
      (this.host.parentElement ?? this.host).appendChild(this.note);
    }
    this.note.hidden = false;
  }

  /** Draw again on every new video frame (seeks while paused, and playback). */
  private watch(layer: Layer, el: HTMLVideoElement | HTMLImageElement): void {
    if (layer.el instanceof HTMLVideoElement && layer.vfc !== null) layer.el.cancelVideoFrameCallback?.(layer.vfc);
    layer.el = el;
    layer.vfc = null;
    layer.key = '';
    if (el instanceof HTMLVideoElement && typeof el.requestVideoFrameCallback === 'function') {
      const next = () => {
        if (layer.el !== el || !layer.box.isConnected) return;
        // A new frame is on screen (playing, or a seek that finished): draw it now.
        if (layer.last && layer.box.style.visibility !== 'hidden' && this.gl.draw(el, layer.last, layer.picture, layer.border)) layer.time = el.currentTime;
        else layer.fresh = true;
        layer.vfc = el.requestVideoFrameCallback(next);
      };
      layer.vfc = el.requestVideoFrameCallback(next);
    } else if (el instanceof HTMLImageElement) {
      el.addEventListener('load', () => {
        layer.fresh = true;
      });
    }
  }

  private make(id: string): Layer {
    const box = document.createElement('div');
    box.dataset.clipId = id;
    box.dataset.role = 'effects';
    box.className = 'effect-layer';
    const picture = document.createElement('canvas');
    picture.dataset.role = 'effects-picture';
    const border = document.createElement('canvas');
    border.dataset.role = 'effects-border';
    for (const c of [picture, border]) Object.assign(c.style, { position: 'absolute', inset: '0', width: '100%', height: '100%' });
    box.append(picture, border);
    Object.assign(box.style, { position: 'absolute', pointerEvents: 'none' });
    this.host.appendChild(box);
    const layer: Layer = { box, picture, border, el: null, key: '', time: -1, fresh: false, vfc: null, opacity: '', last: null };
    this.layers.set(id, layer);
    return layer;
  }
}
