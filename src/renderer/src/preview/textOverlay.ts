import { clipEnd } from '../../../core/time';
import { holdsText, type Clip, type Doc } from '../../../core/types';
import type { TextStyle } from '../../../core/textStyle';
import { animatesWords, wordStateAt, wordStateKey, wordTimes } from '../../../core/captions';
import type { OverlayLayer } from './engine';
import { MAX_TEXT_LINES, drawText, effectiveStyle, loadTextFont, textFontReady, textPlacement } from './textRender';
import { animPlan, drawAnimatedFrame, drawsAnimated, frameKey, shownFrame } from './textAnimRender';
import { textClipLabel, textMotionAt } from '../../../core/textAnim';

export { MAX_TEXT_LINES as MAX_CAPTION_LINES };

/**
 * Draws text clips (captions and titles) with the shared text renderer, the
 * same images the export overlays. Each clip is a positioned box holding its
 * drawn canvas and its text (for screen readers, tests and hit-testing).
 * Higher tracks draw in front (z by track order, as for pictures).
 */
export class TextOverlay implements OverlayLayer {
  private host: HTMLElement | null = null;
  private els = new Map<string, HTMLDivElement>();
  private last: { doc: Doc; frame: number } | null = null;

  mount(host: HTMLElement): void {
    this.host = host;
  }

  /** Draw again once a font has loaded (canvas text needs the font ready). */
  private redrawSoon = () => {
    for (const el of this.els.values()) delete el.dataset.key;
    if (this.last) this.render(this.last.doc, this.last.frame);
  };

  /** Whether the font is ready; if not, load it and draw again when it is. */
  private ensureFont(style: TextStyle): boolean {
    if (textFontReady(style)) return true;
    // Load each font once; draw with what is there meanwhile (and if it never loads).
    const key = `${style.weight} ${style.font} ${style.fontFileId ?? ''}`;
    if (this.loading.has(key)) return true;
    this.loading.add(key);
    void loadTextFont(style).then(this.redrawSoon);
    return false;
  }
  private loading = new Set<string>();

  render(doc: Doc, frame: number): void {
    if (!this.host) return;
    this.last = { doc, frame };
    const { width: W, height: H } = doc.settings;
    const seen = new Set<string>();
    for (const [i, track] of doc.tracks.entries()) {
      if (!holdsText(track.kind)) continue;
      const kind = track.kind as 'captions' | 'text';
      for (const clip of doc.clips) {
        if (clip.trackId !== track.id) continue;
        seen.add(clip.id);
        const el = this.elementFor(clip);
        el.style.zIndex = String(2 * (doc.tracks.length - i));
        const active = frame >= clip.start && frame < clipEnd(clip);
        el.style.display = active ? '' : 'none';
        if (active) this.draw(el, clip, kind, W, H, frame, doc.settings.fps);
      }
    }
    for (const [id, el] of this.els) {
      if (!seen.has(id)) {
        el.remove();
        this.els.delete(id);
      }
    }
  }

  private elementFor(clip: Clip): HTMLDivElement {
    let el = this.els.get(clip.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'preview-text';
      el.dataset.clipId = clip.id;
      const canvas = document.createElement('canvas');
      // Software drawing, as the export uses: the preview shows exactly the image the export overlays.
      canvas.getContext('2d', { willReadFrequently: true });
      canvas.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'preview-text-label';
      el.append(canvas, label);
      this.host!.appendChild(el);
      this.els.set(clip.id, el);
    }
    return el;
  }

  /**
   * Redraw only when the text, style, frame size or (for captions with word times) the spoken words
   * changed; always place it. The word state comes from the same function the export uses, at the
   * same whole frame, so the preview shows the export's picture on every frame.
   */
  private draw(el: HTMLDivElement, clip: Clip, kind: 'captions' | 'text', W: number, H: number, frame: number, fps: number): void {
    const text = clip.text ?? '';
    const style = effectiveStyle(clip.style, kind).style;
    const ready = this.ensureFont(style);
    if (drawsAnimated(clip)) {
      this.drawAnimated(el, clip, kind, W, H, frame, fps, ready);
      return;
    }
    const state = clip.words && animatesWords(clip.style) ? wordStateAt(clip, Math.floor(frame), fps, Boolean(clip.style?.pop)) : null;
    const words = wordTimes(clip);
    const key = JSON.stringify([text, clip.style ?? null, kind, W, H, ready, words ?? null, clip.in, clip.out, wordStateKey(state)]);
    const canvas = el.firstElementChild as HTMLCanvasElement;
    const label = el.lastElementChild as HTMLSpanElement;
    if (el.dataset.key !== key) {
      el.dataset.key = key;
      label.textContent = text;
      const drawn = drawText(text, clip.style, kind, W, H, canvas, { words, in: clip.in, out: clip.out, state, fps });
      el.dataset.word = state ? String(state.active) : '';
      el.dataset.lines = String(drawn.lines);
      el.dataset.truncated = drawn.truncated ? 'true' : 'false';
      el.dataset.fontPx = String(drawn.fontPx);
      el.style.width = `${drawn.width}px`;
      el.style.height = `${drawn.height}px`;
    }
    el.classList.toggle('title', kind === 'text');
    const p = textPlacement(kind, canvas.width, canvas.height, clip.transform, W, H);
    el.style.left = `${p.left}px`;
    el.style.top = `${p.top}px`;
    el.style.scale = p.scale !== 1 ? String(p.scale) : '';
    el.style.rotate = p.rotation ? `${p.rotation}deg` : '';
    el.style.translate = '';
    el.style.opacity = '';
  }

  /**
   * A clip with an animation, a counter or a shape. Its picture comes from the drawing the
   * export overlays (textAnimRender.drawAnimatedFrame, at the same whole frame), drawn again only when
   * that frame's picture differs; its motion (a move, a size, an opacity: core textMotionAt, the
   * numbers of the export's per-frame tables) is this element's transform and opacity on every frame.
   */
  private drawAnimated(el: HTMLDivElement, clip: Clip, kind: 'captions' | 'text', W: number, H: number, frame: number, fps: number, ready: boolean): void {
    const canvas = el.firstElementChild as HTMLCanvasElement;
    const label = el.lastElementChild as HTMLSpanElement;
    const plan = animPlan(clip, kind, W, H, fps, ready ? 'ready' : 'loading');
    const f = shownFrame(clip, frame, plan);
    const key = JSON.stringify([clip.text ?? '', clip.style ?? null, clip.textAnim ?? null, clip.counter ?? null, clip.shape ?? null, clip.words ?? null, clip.in, clip.out, clip.start, kind, W, H, ready, plan, plan.still ? '' : frameKey(clip, f, fps)]);
    if (el.dataset.key !== key) {
      el.dataset.key = key;
      label.textContent = textClipLabel(clip);
      drawAnimatedFrame(clip, kind, W, H, fps, f, plan, canvas, this.scratch);
      el.dataset.word = '';
      el.dataset.lines = '1';
      el.dataset.truncated = 'false';
      el.style.width = `${plan.cellW}px`;
      el.style.height = `${plan.cellH}px`;
    }
    el.dataset.animFrame = String(Math.floor(frame));
    el.classList.toggle('title', kind === 'text');
    // Placed as the box at rest would be; the cell reaches round it by the same amount on each side.
    const p = textPlacement(kind, plan.restW, plan.restH, clip.transform, W, H);
    const m = textMotionAt(clip, frame, plan.restW, plan.restH);
    el.style.left = `${p.left - (plan.cellW - plan.restW) / 2}px`;
    el.style.top = `${p.top - (plan.cellH - plan.restH) / 2}px`;
    // CSS applies translate, then rotate, then scale (about the centre): the move is in frame pixels, as the export's.
    el.style.translate = m.x || m.y ? `${m.x}px ${m.y}px` : '';
    el.style.scale = p.scale * m.scale !== 1 ? String(p.scale * m.scale) : '';
    el.style.rotate = p.rotation ? `${p.rotation}deg` : '';
    el.style.opacity = m.opacity < 1 ? String(m.opacity) : '';
  }
  private scratch = (() => {
    const c = document.createElement('canvas');
    c.getContext('2d', { willReadFrequently: true });
    return c;
  })();

  unmount(): void {
    for (const el of this.els.values()) el.remove();
    this.els.clear();
    this.host = null;
  }
}
