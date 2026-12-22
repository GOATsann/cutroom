import { BLUR_FILL, clipPlacement } from '../../../core/frame';
import { clipOpacityAt, clipPlacementAt, lookAt, rangesAt } from '../../../core/ranges';
import { GEOMETRY_PROPS, LOOK_PROPS, adjustAt, cropAt, hasKeys, placedPerFrame } from '../../../core/keyframes';
import { fxAt, hexUnitRgb, withTransitionFx, type TransitionFx } from '../../../core/transitionFx';
import { pictureAt, visibleStart } from '../../../core/transition';
import { clipEnd, clipGainAt, exactFps, frameMiddleSeconds, playedFrames, sourceSeconds, speedAt, timelineDuration, toClipTime, trackAudible } from '../../../core/time';
import { needsRetimeCopy, retimeKey, retimeSoundPath } from '../../../shared/retime';
import type { Clip, Doc, MediaItem } from '../../../core/types';
import { mediaUrl } from '../../../shared/api';
import { displayGamut, type DisplayGamut } from '../../../shared/displayColor';
import { reverseKey, type OverlayLayer, type PreviewEngine, type PreviewState } from './engine';
import { layerWindow, type Span } from './layerWindow';
import { BLEEP_TONE_GAIN, BLEEP_TONE_HZ, audioKitGainAt, bleepToneAt, envelopeAt, type Envelope } from '../../../core/audioKit';
import { EffectLayers, needsEffectLayer } from './effectLayer';

interface MediaLayer {
  el: HTMLMediaElement;
  /** The media URL without the retry counter. */
  base: string;
  isVideo: boolean;
  /** Plays a reversed proxy (forwards) instead of the source. */
  proxy: boolean;
  /** Background fill behind a video clip (blurred picture or colour); drawn at quarter size. */
  bg: HTMLCanvasElement | null;
  media: MediaItem;
  /** Web Audio gain for this element (volume up to 200%, fades, mute and solo); null if Web Audio is unavailable. */
  gain: GainNode | null;
  lastGain: number;
  /** Plays the SDR copy of an HDR file. */
  sdr: boolean;
  /**
   * Plays a Remove background cut-out, whose time 0 is this many seconds into the file (its
   * first frame is the source frame `from`): every time the element is sent to is shifted back by it.
   */
  shift: number;
}

/** The loading state of a clip whose HDR file has no SDR copy yet: no media element, only this. */
interface HoldLayer {
  el: HTMLDivElement;
  img: HTMLImageElement;
  text: HTMLSpanElement;
  media: MediaItem;
}

/** Where an HDR file's SDR copy is, for the loading state (by media path). */
export interface HdrWait {
  status: 'waiting' | 'preparing' | 'failed';
  /** 0 to 1 (preparing). */
  done: number;
}

/**
 * One shared audio graph for the preview: element -> gain -> limiter -> speakers.
 * The limiter matches the export's (MASTER_LIMITER): loud clips (up to 200%) never clip.
 */
let audioContext: AudioContext | null = null;
let masterIn: AudioNode | null = null;
function audio(): AudioContext | null {
  if (audioContext) return audioContext;
  try {
    audioContext = new AudioContext({ latencyHint: 'playback' });
    const limiter = audioContext.createDynamicsCompressor();
    limiter.threshold.value = -0.3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.005;
    limiter.release.value = 0.05;
    limiter.connect(audioContext.destination);
    masterIn = limiter;
  } catch {
    audioContext = null;
  }
  return audioContext;
}

/** How far the media may drift from the clock while playing before it is re-synced. */
const PLAY_DRIFT_SEC = 0.2;
/** Clips that start within this many seconds are cued to their first frame ahead of time. */
const PRELOAD_AHEAD_SEC = 1.5;

/**
 * Preview engine built on plain HTML media elements. Every media clip gets
 * its own <video> or <audio> element that is shown and played only while the
 * playhead is inside the clip; upcoming clips are cued early so cuts are
 * clean. A wall clock drives playback and the media elements follow it. When
 * paused, each visible video is seeked to the middle of the current frame, so
 * scrubbing shows the exact frame. Overlays (text and later animation) draw in
 * a host element above all video.
 */
export class HtmlVideoEngine implements PreviewEngine {
  private container: HTMLElement | null = null;
  private stage: HTMLDivElement;
  private videoHost: HTMLDivElement;
  private overlayHost: HTMLDivElement;
  private layers = new Map<string, MediaLayer>();
  /**
   * Load attempts per media URL. Chromium remembers a failed media URL, so a
   * retry (for example after the user trusts the file) needs a fresh URL.
   */
  // Never cleared, not even by reset(): a URL that failed must never be tried again as-is.
  private attempts = new Map<string, number>();
  private sources: ReadonlyMap<string, string | null> = new Map();

  setSources(sources: ReadonlyMap<string, string | null>): void {
    this.sources = sources;
  }

  // ---- audio kit: ducking, bleeps and Enhance voice, from the core's functions (as the export).
  private kitEnvelopes: ReadonlyMap<string, Envelope> = new Map();
  /** Enhance voice copies by media path (made in the background; the export reads the same files). */
  private enhanced: ReadonlyMap<string, string> = new Map();
  /** Video clips with Enhance voice: their sound plays from the copy, in an audio element of its own. */
  private companions = new Map<string, MediaLayer>();
  private tone: { osc: OscillatorNode; gain: GainNode; last: number } | null = null;

  /** The ducking envelopes (by track id) and the Enhance voice copies (by media path) to play. */
  setAudioKit(d: { envelopes: ReadonlyMap<string, Envelope>; enhanced: ReadonlyMap<string, string> }): void {
    const copiesChanged = d.enhanced.size !== this.enhanced.size || [...d.enhanced].some(([k, v]) => this.enhanced.get(k) !== v);
    this.kitEnvelopes = d.envelopes;
    this.enhanced = d.enhanced;
    if (copiesChanged) this.updateWindow(true);
    for (const layer of this.layers.values()) layer.lastGain = -1;
    for (const layer of this.companions.values()) layer.lastGain = -1;
    this.sync();
  }

  /**
   * The Enhance voice copy a clip plays, when it has Enhance voice on and the copy is ready. Not while
   * the clip plays its sped-up copy (speed curves, above 4x): that copy's sound is made from the
   * Enhance voice copy already (App.tsx asks for it with retimeSoundPath).
   */
  private enhancedUrl(clip: Clip, m: MediaItem): string | null {
    if (!clip.audioKit?.enhance || clip.reverse || clip.hold) return null;
    if (this.playsRetimeCopy(clip, m)) return null;
    const copy = this.enhanced.get(m.path);
    return copy ? mediaUrl(copy) : null;
  }

  /** Remove background: each clip's made cut-out (preview copy and its first source frame), by clip id. */
  private cutouts: ReadonlyMap<string, { preview: string; from: number }> = new Map();
  setCutouts(copies: ReadonlyMap<string, { preview: string; from: number }>): void {
    const changed = copies.size !== this.cutouts.size || [...copies].some(([k, v]) => this.cutouts.get(k)?.preview !== v.preview || this.cutouts.get(k)?.from !== v.from);
    this.cutouts = copies;
    if (changed && this.doc) this.updateWindow(true);
  }

  /** The cut-out a clip plays now (Remove background on, made, its file readable), or null: it plays its file. */
  private cutoutFor(clip: Clip, m: MediaItem): { preview: string; from: number } | null {
    if (!clip.removeBg || this.trackKind.get(clip.trackId) !== 'video') return null;
    const c = this.cutouts.get(clip.id);
    if (!c || this.urlFor(m.path) === null) return null;
    return c;
  }

  private reverseProxies: ReadonlyMap<string, string> = new Map();
  /** Still images by clip id. */
  private images = new Map<string, HTMLImageElement>();
  /** Background fills for stills (videos keep theirs on their layer). */
  private imageFills = new Map<string, HTMLCanvasElement>();
  setReverseProxies(proxies: ReadonlyMap<string, string>): void {
    this.reverseProxies = proxies;
  }
  private proxyOffsets: ReadonlyMap<string, number> = new Map();
  private offsetCache = new WeakMap<Clip, number>();
  setProxyOffsets(offsets: ReadonlyMap<string, number>): void {
    this.proxyOffsets = offsets;
    this.offsetCache = new WeakMap();
  }

  /** The retime key of a clip (which sped-up copy it plays). */
  private retimeKeyOf(clip: Clip, m: MediaItem): string {
    const kind = this.doc?.tracks.find((t) => t.id === clip.trackId)?.kind;
    // (With Enhance voice on, its copy's sound is the Enhance voice copy: the key says which.)
    return retimeKey(m.path, clip, m, kind, this.fps, retimeSoundPath(clip, m, this.enhanced));
  }

  /** The frame of its sped-up copy where a clip's first frame is (0 unless it reuses a copy made before a trim). */
  private copyOffset(clip: Clip): number {
    let off = this.offsetCache.get(clip);
    if (off === undefined) {
      const m = this.mediaById.get(clip.mediaId ?? '');
      off = m && this.proxyOffsets.size ? this.proxyOffsets.get(this.retimeKeyOf(clip, m)) ?? 0 : 0;
      this.offsetCache.set(clip, off);
    }
    return off;
  }

  /**
   * HDR files (shared/sdrPreview.ts). The timeline works in SDR, so an HDR file is
   * never drawn itself: a clip of it gets no media element until its SDR copy is ready (`ready`,
   * by media path), and shows a loading state meanwhile (its filmstrip frame at the playhead,
   * dimmed, with "Preparing preview 40%"). `hdr`: the files the main process found to be HDR.
   */
  private sdrCopies: ReadonlyMap<string, string> = new Map();
  private hdrPaths: ReadonlySet<string> = new Set();
  /** Copies that would not load: never tried again (the loading state says so). */
  private swapFailed = new Set<string>();
  setSdrPreviews(ready: ReadonlyMap<string, string>, hdr: ReadonlySet<string>): void {
    this.sdrCopies = ready;
    this.hdrPaths = hdr;
  }

  private waits: ReadonlyMap<string, HdrWait> = new Map();
  private waitFrame: ((path: string, seconds: number) => string | null) | null = null;
  private holds = new Map<string, HoldLayer>();
  /**
   * The loading states: how far each HDR file's copy is, and a small SDR frame of a file at a
   * source time (from the filmstrips, which go through the same tone map as the copy).
   */
  setHdrWaits(waits: ReadonlyMap<string, HdrWait>, frameAt: (path: string, seconds: number) => string | null): void {
    this.waits = waits;
    this.waitFrame = frameAt;
    if (this.holds.size) this.syncHolds();
  }

  /** A clip of an HDR file with nothing SDR to play yet (no copy, or reversed and its reversed copy not made). */
  private waitsForCopy(clip: Clip, m: MediaItem): boolean {
    if (!(this.hdrPaths.has(m.path) || m.probe.hdr === true)) return false;
    // (A cut-out is SDR, made through the same tone map.)
    if (this.cutoutFor(clip, m)) return false;
    return this.proxyFor(clip, m) === null && this.sdrUrl(clip, m) === null;
  }

  /** The URL of the SDR copy a clip should play, or null (no copy, a reversed copy plays, or it would not load). */
  private sdrUrl(clip: Clip, m: MediaItem): string | null {
    const copy = this.sdrCopies.get(m.path);
    if (!copy || this.proxyFor(clip, m) || this.urlFor(m.path) === null) return null;
    const url = mediaUrl(copy, this.sources.get(m.path) ?? undefined);
    return this.swapFailed.has(url) ? null : url;
  }

  /**
   * The preview copy a clip plays, when it is ready: its sped-up copy (faster than 4x or a speed curve,
   * shared/retime.ts; frame j is the clip's j-th frame), or its reversed copy.
   */
  /** Does the clip play its sped-up copy now (it needs one and it is ready)? */
  private playsRetimeCopy(clip: Clip, m: MediaItem): boolean {
    const kind = this.doc?.tracks.find((t) => t.id === clip.trackId)?.kind;
    return needsRetimeCopy(clip, m, kind) && this.proxyFor(clip, m) !== null;
  }

  private proxyFor(clip: Clip, m: MediaItem): string | null {
    const kind = this.doc?.tracks.find((t) => t.id === clip.trackId)?.kind;
    if (needsRetimeCopy(clip, m, kind)) return this.reverseProxies.get(this.retimeKeyOf(clip, m)) ?? null;
    if (!clip.reverse) return null;
    return this.reverseProxies.get(reverseKey(m.path, clip.in, clip.out)) ?? null;
  }

  /** Media URL for a path, keyed by its version (file identity plus grant generation); null when blocked. */
  private urlFor(path: string): string | null {
    const version = this.sources.get(path);
    if (version === null) return null;
    return mediaUrl(path, version);
  }

  reset(): void {
    cancelAnimationFrame(this.raf);
    this._playing = false;
    for (const id of [...this.layers.keys()]) this.removeLayer(id);
    for (const id of [...this.holds.keys()]) this.dropHold(id);
    for (const img of this.images.values()) img.remove();
    this.images.clear();
    for (const fill of this.imageFills.values()) fill.remove();
    this.imageFills.clear();
    this.frameFloat = 0;
    this.doc = null;
    this.duration = 0;
    this.report();
  }
  private overlays = new Set<OverlayLayer>();
  private doc: Doc | null = null;
  private fps = 30;
  private duration = 0;
  private frameFloat = 0;
  private _playing = false;
  private clockStart = 0;
  private frameAtStart = 0;
  private raf = 0;
  private listeners = new Set<(s: PreviewState) => void>();
  private lastReported: PreviewState = { frame: -1, playing: false, rate: 1 };
  private _rate = 1;
  /** End (exclusive) and start of the range being played, when playing a range. */
  private rangeEnd: number | null = null;
  private rangeStart = 0;
  private resizeObserver: ResizeObserver | null = null;

  constructor() {
    this.stage = document.createElement('div');
    this.stage.className = 'preview-stage';
    this.stage.dataset.testid = 'preview-stage';
    // Position and size are set here; look (frame colour, radius, shadow) comes from CSS.
    Object.assign(this.stage.style, { position: 'absolute', left: '0', top: '0', transformOrigin: '0 0' });
    this.videoHost = document.createElement('div');
    this.overlayHost = document.createElement('div');
    // Each host is its own stacking context (see the z-order in styles/app.css),
    // so per-track z-indexes on videos stay inside the video host and the
    // overlay host is always drawn on top.
    this.videoHost.className = 'preview-video-layer';
    this.overlayHost.className = 'preview-overlay-layer';
    this.stage.append(this.videoHost, this.overlayHost);
    this.videoHost.dataset.testid = 'preview-video-layer';
    this.overlayHost.dataset.testid = 'preview-overlay-layer';
    this.effects = new EffectLayers(this.videoHost);
  }

  /** Masks, clip frames and chroma key, drawn over each clip's element (preview/effectLayer.ts). */
  private effects: EffectLayers;

  get currentFrame(): number {
    return Math.floor(this.frameFloat + 1e-6);
  }

  get playing(): boolean {
    return this._playing;
  }

  get rate(): number {
    return this._playing ? this._rate : 1;
  }

  get durationInFrames(): number {
    return this.duration;
  }

  mount(container: HTMLElement): void {
    this.container = container;
    container.appendChild(this.stage);
    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(container);
    this.layout();
  }

  unmount(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.stage.remove();
    this.container = null;
  }

  addOverlay(overlay: OverlayLayer): () => void {
    this.overlays.add(overlay);
    // Overlays share the pictures' stacking context, so track order decides what is in front.
    overlay.mount(this.videoHost);
    if (this.doc) overlay.render(this.doc, this.currentFrame, this._playing);
    return () => {
      if (this.overlays.delete(overlay)) overlay.unmount();
    };
  }

  private layout(): void {
    if (!this.container || !this.doc) return;
    const { width, height } = this.doc.settings;
    const cw = this.container.clientWidth;
    const ch = this.container.clientHeight;
    const scale = Math.max(0.01, Math.min(cw / width, ch / height));
    Object.assign(this.stage.style, {
      width: `${width}px`,
      height: `${height}px`,
      transform: `translate(${(cw - width * scale) / 2}px, ${(ch - height * scale) / 2}px) scale(${scale})`,
    });
    // The loading state's note keeps its size on screen whatever the stage's scale.
    this.stage.style.setProperty('--preview-scale', String(scale));
  }

  load(project: Doc): void {
    // Transition effects as per-frame looks on the clips (core/transitionFx.ts), as the export reads them.
    const doc = withTransitionFx(project);
    const sizeChanged =
      !this.doc || this.doc.settings.width !== doc.settings.width || this.doc.settings.height !== doc.settings.height;
    this.doc = doc;
    // The exact rate (60000/1001 for 59.94): frame n of a source is at n × 1001 / 60000 s, as the export reads it.
    this.fps = exactFps(doc.settings.fps);
    this.duration = timelineDuration(doc);
    if (sizeChanged) this.layout();

    this.mediaById = new Map(doc.media.map((m) => [m.id, m]));
    this.trackIndex = new Map(doc.tracks.map((t, i) => [t.id, i]));
    this.trackKind = new Map(doc.tracks.map((t) => [t.id, t.kind]));
    // Only clips near the playhead get an element (layerWindow): the rest wait until the playhead comes near.
    this.spans = doc.clips.filter((c) => c.mediaId && this.mediaById.has(c.mediaId)).map((c) => ({ id: c.id, from: visibleStart(c), to: clipEnd(c) }));
    this.updateWindow(true);

    // The playhead stays where it is when the timeline changes; it only moves
    // when the timeline now ends before it (then it goes to the new end).
    if (this.frameFloat > this.duration) this.frameFloat = this.duration;
    this.sync();
    this.report();
  }

  private mediaById = new Map<string, MediaItem>();
  private trackIndex = new Map<string, number>();
  private trackKind = new Map<string, string>();
  private spans: Span[] = [];
  /** The frame the element window was last worked out for. */
  private windowFrame = Number.NaN;

  /**
   * Make the elements of clips near the playhead and drop the others (layerWindow). `refresh`
   * (after a timeline change): every kept element is placed and stacked again too; otherwise
   * (while playing or seeking) only new ones are set up.
   */
  private updateWindow(refresh: boolean): void {
    const doc = this.doc;
    if (!doc) return;
    const frame = Math.floor(this._playing ? this.frameFloat : this.currentFrame);
    this.windowFrame = frame;
    const current = new Set([...this.layers.keys(), ...this.images.keys()]);
    const want = layerWindow(this.spans, frame, this.fps, current, this._playing && this._rate < 0);
    const seen = new Set<string>();
    const imagesSeen = new Set<string>();
    this.holdsSeen = new Set();
    for (const clip of doc.clips) {
      if (!want.has(clip.id)) continue;
      const m = clip.mediaId ? this.mediaById.get(clip.mediaId) : undefined;
      if (!m) continue;
      if (!refresh && (this.layers.has(clip.id) || this.images.has(clip.id))) {
        (m.kind === 'image' ? imagesSeen : seen).add(clip.id);
        continue;
      }
      this.setUpClip(clip, m, doc, seen, imagesSeen);
    }
    for (const id of [...this.layers.keys()]) if (!seen.has(id)) this.removeLayer(id);
    for (const id of [...this.companions.keys()]) if (!seen.has(id)) this.dropCompanion(id);
    for (const id of [...this.holds.keys()]) if (!this.holdsSeen.has(id) && !this.layers.has(id)) this.dropHold(id);
    for (const [id, img] of [...this.images]) {
      if (imagesSeen.has(id)) continue;
      img.remove();
      this.images.delete(id);
      this.imageFills.get(id)?.remove();
      this.imageFills.delete(id);
    }
  }

  /** Make (or update) one clip's element: an <img> for a still, a <video> or <audio> for the rest. */
  private setUpClip(clip: Clip, m: MediaItem, doc: Doc, seen: Set<string>, imagesSeen: Set<string>): void {
    if (m.kind === 'image') {
      // Stills: an <img> placed like video, shown while the clip is under the playhead (its
      // cut-out, a PNG with alpha, once made).
      const cut = this.cutoutFor(clip, m);
      const url = cut ? mediaUrl(cut.preview, this.sources.get(m.path) ?? undefined) : this.urlFor(m.path);
      if (url === null) return;
      imagesSeen.add(clip.id);
      let img = this.images.get(clip.id);
      if (!img || img.dataset.base !== url) {
        img?.remove();
        this.imageFills.get(clip.id)?.remove();
        const fill = document.createElement('canvas');
        fill.dataset.clipId = clip.id;
        fill.dataset.role = 'background';
        Object.assign(fill.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', visibility: 'hidden' });
        this.videoHost.appendChild(fill);
        this.imageFills.set(clip.id, fill);
        img = document.createElement('img');
        img.crossOrigin = 'anonymous';
        img.addEventListener('load', () => {
          delete fill.dataset.key;
          this.sync();
        });
        if (m.probe.videoCodec === 'gif' || /\.gif$/i.test(m.path)) {
          // An animated GIF shows its first frame, as in the export: drawn once, shown as a still.
          const still = img;
          const loader = new Image();
          loader.crossOrigin = 'anonymous';
          loader.onload = () => {
            const c = document.createElement('canvas');
            c.width = loader.naturalWidth;
            c.height = loader.naturalHeight;
            c.getContext('2d')?.drawImage(loader, 0, 0);
            still.src = c.toDataURL('image/png');
          };
          loader.src = url;
        } else img.src = url;
        img.dataset.base = url;
        img.dataset.clipId = clip.id;
        img.draggable = false;
        Object.assign(img.style, { position: 'absolute', visibility: 'hidden' });
        this.videoHost.appendChild(img);
        this.images.set(clip.id, img);
      }
      img.style.zIndex = String(2 * (doc.tracks.length - (this.trackIndex.get(clip.trackId) ?? 0)));
      img.dataset.z = img.style.zIndex;
      const fillCanvas = this.imageFills.get(clip.id);
      if (fillCanvas) fillCanvas.style.zIndex = String(Number(img.style.zIndex) - 1);
      this.placeElement(img, m, clip, doc);
      return;
    }
    // Missing or untrusted media gets no element and no source at all: nothing
    // is requested, nothing old is shown, and no error is logged.
    if (this.urlFor(m.path) === null) return;
    const isVideo = this.trackKind.get(clip.trackId) === 'video';
    // An HDR file without its SDR copy: no element (its HDR picture is never drawn), a loading state instead.
    if (isVideo && this.waitsForCopy(clip, m)) {
      this.setUpHold(clip, m, doc);
      return;
    }
    // (A loading state that was showing stays until the new element has its picture: syncHolds.)
    seen.add(clip.id);
    let layer = this.layers.get(clip.id);
    // Rebuild a layer whose source changed, or whose last load failed (for
    // example before the user trusted the file), so a failure is never permanent.
    if (layer && layer.el.error) {
      this.attempts.set(layer.base, (this.attempts.get(layer.base) ?? 0) + 1);
      this.removeLayer(clip.id);
      layer = undefined;
    } else if (layer && (layer.base !== this.layerUrl(clip, m) || layer.isVideo !== isVideo)) {
      this.removeLayer(clip.id);
      layer = undefined;
    }
    if (!layer) {
      layer = this.createMediaLayer(clip, m, isVideo);
      this.layers.set(clip.id, layer);
    }
    layer.media = m;
    // Enhance voice on a video clip: its sound comes from the processed copy, in its own audio element.
    // A clip playing its cut-out (which has no sound) gets its sound from the file the same way.
    const enh = isVideo ? this.enhancedUrl(clip, m) : null;
    const playsCut = isVideo && layer.el.dataset.proxy === 'cutout';
    const cutSound = playsCut && !enh && m.probe.hasAudio && !clip.audioDetached && !clip.hold ? this.urlFor(m.path) : null;
    const compUrl = enh ?? cutSound;
    const comp = this.companions.get(clip.id);
    if (comp && comp.base !== compUrl) this.dropCompanion(clip.id);
    if (compUrl && !this.companions.has(clip.id)) {
      const c2 = this.createMediaLayer(clip, m, false, compUrl);
      if (enh) c2.el.dataset.enhanced = 'true';
      else c2.el.dataset.companion = 'cutout';
      this.companions.set(clip.id, c2);
    }
    // (An audio clip plays its Enhance voice copy as its own element: marked the same way.)
    if (!isVideo && layer.base.includes('enhanced-')) layer.el.dataset.enhanced = 'true';
    // Upper tracks draw on top; a clip's background fill sits right under its picture.
    const z = 2 * (doc.tracks.length - (this.trackIndex.get(clip.trackId) ?? 0));
    layer.el.style.zIndex = String(z);
    layer.el.dataset.z = String(z);
    if (layer.bg) layer.bg.style.zIndex = String(z - 1);
    if (layer.isVideo) this.place(layer, clip, doc);
  }

  private holdsSeen = new Set<string>();

  /** The loading state of a clip whose HDR file has no SDR copy yet (made once, then kept up to date by syncHolds). */
  private setUpHold(clip: Clip, m: MediaItem, doc: Doc): void {
    this.holdsSeen.add(clip.id);
    let hold = this.holds.get(clip.id);
    if (!hold) {
      const el = document.createElement('div');
      el.className = 'preview-hdr-wait';
      el.dataset.clipId = clip.id;
      el.dataset.role = 'hdr-wait';
      Object.assign(el.style, { position: 'absolute', visibility: 'hidden' });
      const img = document.createElement('img');
      img.className = 'preview-hdr-wait-frame';
      img.alt = '';
      img.draggable = false;
      const note = document.createElement('div');
      note.className = 'preview-hdr-wait-note';
      note.setAttribute('role', 'status');
      const spinner = document.createElement('span');
      spinner.className = 'preview-hdr-wait-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      text.className = 'preview-hdr-wait-text';
      note.append(spinner, text);
      el.append(img, note);
      this.videoHost.appendChild(el);
      hold = { el, img, text, media: m };
      this.holds.set(clip.id, hold);
    }
    hold.media = m;
    // Just above where the clip's picture is (so it covers the copy's element until that has its picture).
    const z = 2 * (doc.tracks.length - (this.trackIndex.get(clip.trackId) ?? 0)) + 1;
    hold.el.style.zIndex = String(z);
    delete hold.el.dataset.place;
  }

  private dropHold(id: string): void {
    const hold = this.holds.get(id);
    if (!hold) return;
    hold.el.remove();
    this.holds.delete(id);
  }

  /** Show each loading state while its clip is under the playhead: placed like the picture, with the frame and the words for now. */
  private syncHolds(): void {
    const doc = this.doc;
    if (!doc) return;
    const frame = Math.floor(this._playing ? this.frameFloat : this.currentFrame);
    for (const [id, hold] of [...this.holds]) {
      // The copy's element is there and has its picture: the loading state goes (never a blank moment between them).
      const layer = this.layers.get(id);
      if (layer && layer.el.readyState >= 2 && !layer.el.seeking) {
        this.dropHold(id);
        continue;
      }
      const clip = doc.clips.find((c) => c.id === id);
      const pic = clip ? pictureAt(clip, frame) : null;
      if (!clip || !pic) {
        hold.el.style.visibility = 'hidden';
        continue;
      }
      this.placeElement(hold.el, hold.media, clip, doc, frame);
      hold.el.style.visibility = 'visible';
      hold.el.style.opacity = pic.alpha < 1 ? String(pic.alpha) : '';
      const wait = this.waits.get(hold.media.path);
      // A copy that is made but will not play here, or one that could not be made.
      const failed = wait?.status === 'failed' || (!layer && this.sdrCopies.has(hold.media.path) && !clip.reverse);
      const status = failed ? 'failed' : wait?.status ?? 'waiting';
      const pct = status === 'preparing' && !clip.reverse ? Math.max(1, Math.min(99, Math.round((wait?.done ?? 0) * 100))) : null;
      const words = failed ? "Couldn't prepare this clip's preview" : pct !== null ? `Preparing preview ${pct}%` : 'Preparing preview';
      if (hold.text.textContent !== words) hold.text.textContent = words;
      hold.el.dataset.status = status;
      if (pct !== null) hold.el.dataset.done = String(pct);
      else delete hold.el.dataset.done;
      const url = this.waitFrame?.(hold.media.path, sourceSeconds(clip, frame, this.fps)) ?? null;
      if (url && hold.img.dataset.src !== url) {
        hold.img.dataset.src = url;
        hold.img.src = url;
      }
      hold.img.style.visibility = hold.img.dataset.src ? 'inherit' : 'hidden';
    }
  }

  private discard(layer: MediaLayer): void {
    layer.el.pause();
    layer.bg?.remove();
    layer.gain?.disconnect();
    layer.el.removeAttribute('src');
    layer.el.load();
    layer.el.remove();
  }

  /** The URL a clip's element loads: its reversed proxy when it has one, the SDR copy of an HDR file when it is made, else the media. */
  private layerUrl(clip: Clip, m: MediaItem): string | null {
    // An audio clip with Enhance voice plays its processed copy (a video clip gets a companion instead).
    if (this.trackKind.get(clip.trackId) !== 'video') {
      const enh = this.enhancedUrl(clip, m);
      if (enh) return enh;
    }
    // A made cut-out (see-through VP9) instead of the file.
    const cut = this.cutoutFor(clip, m);
    if (cut) return mediaUrl(cut.preview, this.sources.get(m.path) ?? undefined);
    const proxy = this.proxyFor(clip, m);
    if (proxy && this.urlFor(m.path) !== null) return mediaUrl(proxy, this.sources.get(m.path) ?? undefined);
    return this.sdrUrl(clip, m) ?? this.urlFor(m.path);
  }

  private createMediaLayer(clip: Clip, m: MediaItem, isVideo: boolean, url?: string): MediaLayer {
    const el = document.createElement(isVideo ? 'video' : 'audio');
    const base = url ?? this.layerUrl(clip, m)!;
    // (A companion element given its own URL, the Enhance voice copy, plays the file's own times.)
    const cut = url === undefined && isVideo ? this.cutoutFor(clip, m) : null;
    const proxy = !cut && url === undefined && this.proxyFor(clip, m) !== null;
    const sdr = !proxy && !cut && isVideo && base === this.sdrUrl(clip, m);
    const attempt = this.attempts.get(base) ?? 0;
    el.preload = 'auto';
    // CORS mode (our page is allowed by the media scheme) so the sound can go through Web Audio.
    el.crossOrigin = 'anonymous';
    el.src = attempt > 0 ? `${base}${base.includes('?') ? '&' : '?'}retry=${attempt}` : base;
    el.dataset.clipId = clip.id;
    if (el instanceof HTMLVideoElement) {
      el.playsInline = true;
      // Size, position, crop and rotation come from place() (the core's clipPlacement).
      Object.assign(el.style, { position: 'absolute', objectFit: 'fill', visibility: 'hidden' });
    }
    let bg: HTMLCanvasElement | null = null;
    if (isVideo) {
      bg = document.createElement('canvas');
      bg.dataset.clipId = clip.id;
      bg.dataset.role = 'background';
      Object.assign(bg.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', visibility: 'hidden' });
      this.videoHost.appendChild(bg);
      // Redraw the blurred background when a new frame is shown after a seek.
    }
    if (isVideo) el.addEventListener('seeked', () => this.drawBackground(clip.id));
    // Once the first data arrives, show the right frame.
    el.addEventListener('loadeddata', () => this.sync());
    // A seek asked for while another was running starts now (only the newest one).
    el.addEventListener('seeked', () => {
      const wanted = this.wantedTime.get(el);
      if (wanted === undefined) return;
      this.wantedTime.delete(el);
      if (Math.abs(el.currentTime - wanted) > 1e-4) el.currentTime = wanted;
    });
    this.videoHost.appendChild(el);
    let gain: GainNode | null = null;
    const ctx = audio();
    if (ctx) {
      try {
        gain = ctx.createGain();
        ctx.createMediaElementSource(el).connect(gain).connect(masterIn ?? ctx.destination);
      } catch {
        gain = null;
      }
    }
    if (proxy) el.dataset.proxy = 'reverse';
    else if (sdr) el.dataset.proxy = 'sdr';
    else if (cut) el.dataset.proxy = 'cutout';
    return { el, base, isVideo, proxy, bg, media: m, gain, lastGain: -1, sdr, shift: cut ? cut.from / this.fps : 0 };
  }

  private removeLayer(id: string): void {
    this.dropCompanion(id);
    const layer = this.layers.get(id);
    if (!layer) return;
    this.discard(layer);
    this.layers.delete(id);
  }

  play(options: { rate?: number; range?: { from: number; to: number } } = {}): void {
    if (!this.doc || this.duration <= 0) return;
    const rate = Number.isFinite(options.rate) && options.rate ? Math.max(-16, Math.min(16, options.rate)) : 1;
    if (options.range) {
      const from = Math.max(0, Math.min(this.duration - 1, Math.round(options.range.from)));
      const to = Math.max(from + 1, Math.min(this.duration, Math.round(options.range.to)));
      this.rangeStart = from;
      this.rangeEnd = to;
      this.frameFloat = from;
    } else if (!this._playing) {
      this.rangeEnd = null;
    }
    // Starting forward from the end (or backward from the start) begins again from the other end.
    if (!this._playing && !options.range) {
      if (rate > 0 && this.currentFrame >= this.duration - 1) this.frameFloat = 0;
      if (rate < 0 && this.currentFrame <= 0) this.frameFloat = Math.max(0, this.duration - 1);
    }
    cancelAnimationFrame(this.raf);
    this._rate = rate;
    this._playing = true;
    this.clockStart = performance.now();
    this.frameAtStart = this.frameFloat;
    this.sync(true);
    this.report();
    const tick = () => {
      if (!this._playing) return;
      this.frameFloat = this.frameAtStart + ((performance.now() - this.clockStart) / 1000) * this.fps * this._rate;
      const end = this.rangeEnd ?? this.duration;
      const start = this.rangeEnd !== null ? this.rangeStart : 0;
      if (this._rate > 0 && this.frameFloat >= end - 1) {
        this.frameFloat = Math.max(0, end - 1);
        this.pause();
        return;
      }
      if (this._rate < 0 && this.frameFloat <= start) {
        this.frameFloat = start;
        this.pause();
        return;
      }
      this.sync();
      this.report();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  pause(): void {
    cancelAnimationFrame(this.raf);
    this._playing = false;
    this._rate = 1;
    this.rangeEnd = null;
    // Snap to a whole frame so the paused picture is exactly one frame.
    this.frameFloat = this.currentFrame;
    this.sync();
    this.report();
  }

  seek(frame: number): void {
    // The playhead can rest on any frame up to the end of the timeline (just after the last frame).
    const max = this.duration;
    const f = Math.max(0, Math.min(max, Math.round(frame)));
    this.frameFloat = f;
    if (this._playing) {
      this.clockStart = performance.now();
      this.frameAtStart = f;
    }
    this.sync(true);
    this.report();
  }

  /** Show, hide, play, pause and position every layer for the current frame. */
  /**
   * Seeks one element. A seek never starts while the element is still seeking:
   * the newest wanted time is kept and applied when the current seek ends.
   * Starting seeks on top of each other (a click and a few arrow presses) could
   * leave Chromium's media element seeking forever, with nothing loading.
   */
  private seekTo(el: HTMLMediaElement, t: number): void {
    if (el.seeking) {
      const first = !this.wantedTime.has(el);
      this.wantedTime.set(el, t);
      // A seek that never ends (a lost decode) must not hold the next one back for ever.
      if (first) {
        window.setTimeout(() => {
          const wanted = this.wantedTime.get(el);
          if (wanted === undefined) return;
          this.wantedTime.delete(el);
          el.currentTime = wanted;
        }, 1500);
      }
      return;
    }
    this.wantedTime.delete(el);
    el.currentTime = t;
  }

  private wantedTime = new WeakMap<HTMLMediaElement, number>();

  private sync(forceSeek = false): void {
    if (!this.doc) return;
    const frame = this._playing ? this.frameFloat : this.currentFrame;
    // New elements for clips coming near, none for the far ones (only when the frame moved).
    if (Math.floor(frame) !== this.windowFrame) this.updateWindow(false);
    for (const clip of this.doc.clips) {
      const layer = this.layers.get(clip.id);
      if (!layer) continue;
      const el = layer.el;
      // Pictures show from their visible start (earlier during a crossfade into them).
      const pic = layer.isVideo ? pictureAt(clip, Math.floor(frame)) : null;
      const active = layer.isVideo ? pic !== null : frame >= clip.start && frame < clipEnd(clip);
      this.setGain(layer, clip, frame);
      if (active) {
        if (layer.isVideo && pic) {
          el.style.visibility = 'visible';
          // Keyframed position, size, rotation or crop: placed again for this frame, from
          // the same core function the export uses. Out of React, in this loop, only when it changed.
          this.placeAt(el, layer.media, clip, this.doc, Math.floor(frame));
          this.applyParts(el, clip, Math.floor(frame));
          this.applyLook(el, clip, pic, layer.bg, Math.floor(frame));
        }
        this.drawBackground(clip.id, clip, Math.floor(frame));
        this.driveActive(el, layer.proxy, clip, frame, forceSeek, layer.shift);
      } else {
        if (layer.isVideo) el.style.visibility = 'hidden';
        if (layer.bg) layer.bg.style.visibility = 'hidden';
        this.driveIdle(el, clip, frame, layer.shift);
      }
      const comp = this.companions.get(clip.id);
      if (comp) {
        this.setGain(comp, clip, frame);
        if (frame >= clip.start && frame < clipEnd(clip)) this.driveActive(comp.el, false, clip, frame, forceSeek);
        else this.driveIdle(comp.el, clip, frame);
      }
    }
    this.syncTone(frame);
    if (this.holds.size) this.syncHolds();
    for (const [id, img] of this.images) {
      const clip = this.doc.clips.find((c) => c.id === id);
      const pic = clip ? pictureAt(clip, Math.floor(frame)) : null;
      img.style.visibility = pic ? 'visible' : 'hidden';
      const fill = this.imageFills.get(id);
      const m = clip ? this.mediaById.get(clip.mediaId ?? '') : undefined;
      if (clip && pic) {
        if (m) this.placeAt(img, m, clip, this.doc, Math.floor(frame));
        this.applyParts(img, clip, Math.floor(frame));
        this.applyLook(img, clip, pic, fill, Math.floor(frame));
      }
      if (fill && clip) {
        // A still's fill only changes with its look (and, when it moves, whether it leaves gaps): draw it again only then.
        const gaps = placedPerFrame(clip) && m ? clipPlacementAt(clip, m, this.doc.settings, Math.floor(frame)).leavesGaps : null;
        const key = JSON.stringify([Boolean(pic), clip.transform, clip.crop, clip.fit, img.dataset.opacity, clip.background, img.dataset.adjust, img.complete, this.doc.settings.width, this.doc.settings.height, gaps]);
        if (m && fill.dataset.key !== key) {
          fill.dataset.key = key;
          if (img.dataset.opacity) fill.dataset.opacity = img.dataset.opacity;
          this.paintFill(fill, clip, m, Boolean(pic), img.complete && img.naturalWidth > 0 ? img : null, img.dataset.adjust ?? '', Math.floor(frame));
        }
        if (!pic) fill.style.visibility = 'hidden';
      }
    }
    // After the videos and the stills are placed and styled for this frame.
    this.syncEffects(Math.floor(frame));
    for (const overlay of this.overlays) overlay.render(this.doc, this.currentFrame, this._playing);
  }

  /** Play, pause and position one element of a clip under the playhead. */
  private driveActive(el: HTMLMediaElement, proxy: boolean, clip: Clip, frame: number, forceSeek: boolean, shift = 0): void {
    const fps = this.fps;
    // A sped-up copy holds the clip's own frames: it plays at 1x.
    const retimed = proxy && !clip.reverse;
    // Element speed: the clip's speed at this frame (it follows a speed curve) times the shuttle rate
    // (media elements allow up to 16x).
    const speed = (retimed ? 1 : speedAt(clip, frame - clip.start)) * this._rate;
    if (proxy) {
      // A reversed proxy plays forwards: proxy frame j is the clip's j-th source frame from its end;
      // a sped-up copy's frame j is the clip's j-th frame.
      const k = frame - clip.start;
      const off = retimed ? this.copyOffset(clip) : 0;
      const played = (x: number) => (retimed ? x + off : playedFrames(clip, x));
      if (this._playing && this._rate > 0 && speed <= 16) {
        const target = played(k) / fps;
        if (Math.abs(el.playbackRate - speed) > 1e-6) el.playbackRate = Math.max(0.0625, speed);
        const drift = Math.abs(el.currentTime - target);
        if (forceSeek || (el.paused ? drift > 0.08 : drift > PLAY_DRIFT_SEC * Math.max(1, speed))) this.seekTo(el, target);
        if (el.paused) void el.play().catch(() => undefined);
      } else {
        if (!el.paused) el.pause();
        const target = frameMiddleSeconds(Math.floor(played(Math.floor(frame - clip.start)) + 1e-9), fps);
        if ((forceSeek || !el.seeking) && Math.abs(el.currentTime - target) > 0.25 / fps) this.seekTo(el, target);
      }
    } else if (this._playing && (this._rate < 0 || clip.reverse || clip.hold || speed > 16)) {
      // Backwards (J, or a reversed clip), a held frame, or too fast for the element:
      // show each frame by seeking, without sound. Media elements cannot play backwards.
      if (!el.paused) el.pause();
      const target = frameMiddleSeconds(toClipTime(clip, Math.floor(frame)), fps) - shift;
      if (!el.seeking && Math.abs(el.currentTime - target) > 0.5 / fps) this.seekTo(el, target);
    } else if (this._playing) {
      const target = sourceSeconds(clip, frame, fps) - shift;
      const drift = Math.abs(el.currentTime - target);
      if (Math.abs(el.playbackRate - speed) > 1e-6) el.playbackRate = Math.max(0.0625, speed);
      if (forceSeek || (el.paused ? drift > 0.08 : drift > PLAY_DRIFT_SEC * Math.max(1, speed))) this.seekTo(el, target);
      if (el.paused) void el.play().catch(() => undefined);
    } else {
      if (!el.paused) el.pause();
      // Aim at the middle of the frame so rounding never shows its neighbour.
      const target = frameMiddleSeconds(toClipTime(clip, this.currentFrame), fps) - shift;
      if (forceSeek || Math.abs(el.currentTime - target) > 0.25 / fps) this.seekTo(el, target);
    }
  }

  /** An element of a clip that is not under the playhead: paused, and cued when the clip is about to start. */
  private driveIdle(el: HTMLMediaElement, clip: Clip, frame: number, shift = 0): void {
    if (!el.paused) el.pause();
    // Cue clips that are about to start.
    const until = (visibleStart(clip) - frame) / this.fps;
    if (this._playing && until > 0 && until <= PRELOAD_AHEAD_SEC) {
      const cue = frameMiddleSeconds(toClipTime(clip, clip.start), this.fps) - shift;
      if (Math.abs(el.currentTime - cue) > 0.05 && !el.seeking) this.seekTo(el, cue);
    }
  }

  /** Put a video element where clipPlacement says: size, crop (clip-path), centre, rotation and opacity. */
  private place(layer: MediaLayer, clip: Clip, doc: Doc): void {
    this.placeElement(layer.el, layer.media, clip, doc);
  }

  /**
   * Transition look for a frame: crossfade opacity (the incoming clip draws just
   * above the outgoing one) and fades to or from black (brightness), on top of
   * the clip's own opacity and colour filter.
   */
  private applyLook(el: HTMLElement, clip: Clip, pic: { alpha: number; brightness: number }, bg: HTMLCanvasElement | null | undefined, frame: number): void {
    const base = Number(el.dataset.z ?? el.style.zIndex ?? 0);
    el.dataset.z = String(base);
    // (A transition effect's incoming clip draws above the outgoing one on the frames before its start.)
    const incoming = pic.alpha < 1 || (frame < clip.start && Boolean(clip.transitionIn?.effect));
    el.style.zIndex = String(base + (incoming ? 1 : 0));
    // The opacity at this frame (the clip's own, times any part opacity: see applyParts).
    el.style.opacity = String(Number(el.dataset.opacity ?? clip.opacity ?? 1) * pic.alpha);
    const adjust = el.dataset.adjust ?? '';
    // A fade to or from black darkens the picture after its look. Where the look is wrapped in the
    // screen's conversions, the fade goes inside them (one filter), so it too works on sRGB numbers.
    if (pic.brightness >= 1) el.style.filter = adjust;
    else if (adjust && this.gamut) {
      const key = `${el.dataset.partsKey}|${pic.brightness.toFixed(4)}`;
      if (el.dataset.fadeKey !== key) {
        el.dataset.fadeKey = key;
        el.dataset.fade = this.adjustFilter(clip, lookAt(clip, frame), pic.brightness);
      }
      el.style.filter = el.dataset.fade ?? adjust;
    } else el.style.filter = `${adjust} brightness(${pic.brightness.toFixed(4)})`.trim();
    // A transition effect's blur, tint and RGB split on this frame (core fxAt, as the export's stages).
    const fx = fxAt(clip, frame);
    const fxFilter = fx ? this.fxFilter(clip.id, fx) : '';
    if (fxFilter) el.style.filter = `${el.style.filter} ${fxFilter}`.trim();
    else this.filterDefs?.querySelector(`#tfx-${clip.id}`)?.remove();
    // (The effect layer puts it on a mask's border too, which the look leaves alone: the export's fx stages follow the border.)
    if (fxFilter) el.dataset.fx = fxFilter;
    else delete el.dataset.fx;
    // The background fill fades with its picture, as in the export (the clip's own opacity is not on the fill).
    // During a crossfade it rises with the picture, above the outgoing clip (it comes first in the page, so
    // its picture still draws over it).
    if (bg) {
      bg.style.zIndex = String(pic.alpha < 1 ? base + 1 : base - 1);
      bg.style.opacity = pic.alpha < 1 ? String(pic.alpha) : '';
      bg.style.filter = pic.brightness < 1 ? `brightness(${pic.brightness.toFixed(4)})` : '';
    }
  }

  /**
   * Edits on part of the clip at this frame: the look (the clip's own composed with
   * any part look, one matrix from the core's lookAt, as the export uses) and the opacity (core
   * clipOpacityAt). The element says which parts are on, for checks: data-parts.
   */
  private applyParts(el: HTMLElement, clip: Clip, frame: number): void {
    const parts = rangesAt(clip, frame).map((r) => r.id).join(' ');
    // A keyframed look changes the matrix from frame to frame: its values at this frame are in the key.
    const own = hasKeys(clip, LOOK_PROPS) ? adjustAt(clip, frame) : clip.adjust;
    const key = `${parts}|${JSON.stringify(own ?? null)}`;
    if (el.dataset.partsKey !== key) {
      el.dataset.partsKey = key;
      el.dataset.parts = parts;
      el.dataset.adjust = this.adjustFilter(clip, lookAt(clip, frame));
    }
    el.dataset.opacity = String(clipOpacityAt(clip, frame));
    el.style.filter = el.dataset.adjust ?? '';
  }

  /**
   * Colour filters: one SVG filter per clip that has a look: the core's colour matrix (composed with
   * any part look). On a screen with other primaries than sRGB the matrix is wrapped in two
   * conversions (the screen's colours to sRGB before it, back after it; src/shared/displayColor.ts),
   * so the look works on the numbers the export works on. A second filter, the look alone
   * (`fill-<clip>`), is for the blurred fill: a canvas is sRGB already.
   */
  private filterDefs: SVGDefsElement | null = null;
  private gamut: DisplayGamut | null = null;
  private colorSpace = '';
  setDisplayColorSpace(colorSpace: string): void {
    if (colorSpace === this.colorSpace) return;
    this.colorSpace = colorSpace;
    this.gamut = displayGamut(colorSpace);
    this.stage.dataset.looks = this.gamut ? 'wrapped' : 'plain';
    // Every clip's filter is built again with (or without) the conversions.
    for (const layer of this.layers.values()) delete layer.el.dataset.partsKey;
    if (this.doc) this.load(this.doc);
  }
  /**
   * Place a picture for this frame when it moves (keyframed placement, or a transition effect's
   * frames), and back in its own place once an effect's frames are over.
   */
  private placeAt(el: HTMLElement, media: MediaItem, clip: Clip, doc: Doc, frame: number): void {
    if (hasKeys(clip, GEOMETRY_PROPS) || fxAt(clip, frame)) this.placeElement(el, media, clip, doc, frame);
    else if (el.dataset.place !== undefined) this.placeElement(el, media, clip, doc);
  }

  /**
   * The SVG filter for a transition effect's look on one frame: a blur (each way on its own,
   * so a whip blurs along its move), a tint toward a colour (the picture mixed with it, its alpha kept),
   * and an RGB split (red one way, blue the other). Project pixels, as the export's stages.
   */
  private fxFilter(clipId: string, fx: TransitionFx): string {
    if (fx.blurX <= 0.05 && fx.blurY <= 0.05 && fx.tint <= 0 && fx.split === 0) return '';
    if (!this.filterDefs) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.style.position = 'absolute';
      this.filterDefs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
      svg.appendChild(this.filterDefs);
      this.stage.appendChild(svg);
    }
    const NS = 'http://www.w3.org/2000/svg';
    const id = `tfx-${clipId}`;
    let filter = this.filterDefs.querySelector<SVGFilterElement>(`#${id}`);
    const key = JSON.stringify(fx);
    if (filter?.dataset.key === key) return `url(#${id})`;
    if (!filter) {
      filter = document.createElementNS(NS, 'filter');
      filter.id = id;
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      // Room for the blur and the split past the picture's edges.
      filter.setAttribute('x', '-20%');
      filter.setAttribute('y', '-20%');
      filter.setAttribute('width', '140%');
      filter.setAttribute('height', '140%');
      this.filterDefs.appendChild(filter);
    }
    filter.dataset.key = key;
    const el = (name: string, attrs: Record<string, string | number>) => {
      const e = document.createElementNS(NS, name);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
      return e;
    };
    const parts: Element[] = [];
    let last = 'SourceGraphic';
    if (fx.blurX > 0.05 || fx.blurY > 0.05) {
      parts.push(el('feGaussianBlur', { in: last, stdDeviation: `${fx.blurX.toFixed(3)} ${fx.blurY.toFixed(3)}`, edgeMode: 'duplicate', result: 'b' }));
      last = 'b';
    }
    if (fx.tint > 0) {
      // Each colour mixed toward the tint's, its alpha kept (feColorMatrix works on unpremultiplied
      // colour), as the export's lutrgb does: colour × (1 - t) + tint × t.
      const t = fx.tint;
      const [r, g, b] = hexUnitRgb(fx.tintColor);
      const k = (1 - t).toFixed(5);
      parts.push(el('feColorMatrix', { in: last, type: 'matrix', values: `${k} 0 0 0 ${(t * r).toFixed(5)} 0 ${k} 0 0 ${(t * g).toFixed(5)} 0 0 ${k} 0 ${(t * b).toFixed(5)} 0 0 0 1 0`, result: 't' }));
      last = 't';
    }
    if (fx.split !== 0) {
      const only = (r: number, g: number, b: number, res: string) => el('feColorMatrix', { in: last, type: 'matrix', values: `${r} 0 0 0 0 0 ${g} 0 0 0 0 0 ${b} 0 0 0 0 0 1 0`, result: res });
      parts.push(only(1, 0, 0, 'cr'), el('feOffset', { in: 'cr', dx: fx.split, dy: 0, result: 'r' }));
      parts.push(only(0, 1, 0, 'g'));
      parts.push(only(0, 0, 1, 'cb'), el('feOffset', { in: 'cb', dx: -fx.split, dy: 0, result: 'bb' }));
      parts.push(el('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'rg' }));
      parts.push(el('feComposite', { in: 'rg', in2: 'bb', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 's' }));
      last = 's';
    }
    filter.replaceChildren(...parts);
    return `url(#${id})`;
  }

  private adjustFilter(clip: Clip, look = lookAt(clip, clip.start), fade = 1): string {
    if (!look) {
      for (const id of ['adj', 'fill', 'fade']) this.filterDefs?.querySelector(`#${id}-${clip.id}`)?.remove();
      return '';
    }
    if (!this.filterDefs) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.style.position = 'absolute';
      this.filterDefs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
      svg.appendChild(this.filterDefs);
      this.stage.appendChild(svg);
    }
    const NS = 'http://www.w3.org/2000/svg';
    const { m, offset } = look;
    const matrix = (v: readonly number[], off: readonly number[], space: 'sRGB' | 'linearRGB') => {
      const fe = document.createElementNS(NS, 'feColorMatrix');
      fe.setAttribute('type', 'matrix');
      fe.setAttribute('color-interpolation-filters', space);
      fe.setAttribute('values', [v[0], v[1], v[2], 0, off[0], v[3], v[4], v[5], 0, off[1], v[6], v[7], v[8], 0, off[2], 0, 0, 0, 1, 0].map((x) => x.toFixed(5)).join(' '));
      return fe;
    };
    const build = (id: string, wrapped: boolean) => {
      let filter = this.filterDefs!.querySelector<SVGFilterElement>(`#${id}`);
      if (!filter) {
        filter = document.createElementNS(NS, 'filter');
        filter.id = id;
        filter.setAttribute('color-interpolation-filters', 'sRGB');
        this.filterDefs!.appendChild(filter);
      }
      const g = wrapped ? this.gamut : null;
      filter.replaceChildren(...(g ? [matrix(g.toSrgb, [0, 0, 0], 'linearRGB')] : []), matrix(m.map((v) => v * fade), offset.map((v) => v * fade), 'sRGB'), ...(g ? [matrix(g.fromSrgb, [0, 0, 0], 'linearRGB')] : []));
    };
    // The look during a fade to or from black (the look, then darker), in a filter of its own.
    if (fade < 1) {
      build(`fade-${clip.id}`, true);
      return `url(#fade-${clip.id})`;
    }
    build(`adj-${clip.id}`, true);
    build(`fill-${clip.id}`, false);
    return `url(#adj-${clip.id})`;
  }

  /**
   * Put a picture where the core says: size, crop (clip-path), centre and rotation. With `frame`
   * (a clip with keyframed placement), the values at that frame; only the place changes,
   * and nothing is written when it is where it was.
   */
  private placeElement(el: HTMLElement, media: MediaItem, clip: Clip, doc: Doc, frame?: number): void {
    const p = frame === undefined ? clipPlacement(clip, media, doc.settings) : clipPlacementAt(clip, media, doc.settings, frame);
    const mw = media.probe.width ?? doc.settings.width;
    const mh = media.probe.height ?? doc.settings.height;
    const sc = p.w / p.crop.w;
    const ox = p.crop.x * sc + p.w / 2; // the crop centre inside the element
    const oy = p.crop.y * sc + p.h / 2;
    const c = frame === undefined ? clip.crop : cropAt(clip, frame);
    if (frame !== undefined) {
      const key = `${mw * sc}|${mh * sc}|${p.cx - ox}|${p.cy - oy}|${p.rotation}|${c ? `${c.left},${c.top},${c.right},${c.bottom}` : ''}`;
      if (el.dataset.place === key) return;
      el.dataset.place = key;
      Object.assign(el.style, {
        width: `${mw * sc}px`,
        height: `${mh * sc}px`,
        left: `${p.cx - ox}px`,
        top: `${p.cy - oy}px`,
        transformOrigin: `${ox}px ${oy}px`,
        transform: p.rotation ? `rotate(${p.rotation}deg)` : '',
        clipPath: c ? `inset(${c.top * 100}% ${c.right * 100}% ${c.bottom * 100}% ${c.left * 100}%)` : '',
      });
      return;
    }
    delete el.dataset.place;
    Object.assign(el.style, {
      width: `${mw * sc}px`,
      height: `${mh * sc}px`,
      left: `${p.cx - ox}px`,
      top: `${p.cy - oy}px`,
      transformOrigin: `${ox}px ${oy}px`,
      transform: p.rotation ? `rotate(${p.rotation}deg)` : '',
      clipPath: c ? `inset(${c.top * 100}% ${c.right * 100}% ${c.bottom * 100}% ${c.left * 100}%)` : '',
      opacity: String(p.opacity),
    });
    // The look and opacity at the playhead are set per frame (applyParts); this is the clip's own.
    delete el.dataset.partsKey;
    el.dataset.adjust = this.adjustFilter(clip);
    el.dataset.opacity = String(p.opacity);
    el.style.filter = el.dataset.adjust;
  }

  /**
   * The background fill for an active video clip that leaves gaps: its own
   * picture scaled to fill the frame, heavily blurred and darkened, or a colour.
   * Drawn at a quarter of the frame size (it is blurred anyway).
   */
  private drawBackground(clipId: string, known?: Clip, frame?: number): void {
    const layer = this.layers.get(clipId);
    const doc = this.doc;
    if (!layer?.bg || !doc) return;
    const clip = known ?? doc.clips.find((c) => c.id === clipId);
    if (!clip) return;
    const video = layer.el as HTMLVideoElement;
    if (layer.el.dataset.opacity) layer.bg.dataset.opacity = layer.el.dataset.opacity;
    this.paintFill(layer.bg, clip, layer.media, layer.el.style.visibility === 'visible', video.readyState >= 2 ? video : null, layer.el.dataset.adjust ?? '', frame ?? this.currentFrame);
  }

  /**
   * A clip's background fill (where its picture leaves gaps): a colour, or the
   * picture itself filling the frame, coloured like the clip, blurred and darkened.
   * Drawn at quarter size, like the export's (same blur radius at full size).
   */
  private paintFill(canvas: HTMLCanvasElement, clip: Clip, media: MediaItem, visible: boolean, source: HTMLVideoElement | HTMLImageElement | null, adjust: string, frame = this.currentFrame): void {
    const doc = this.doc;
    if (!doc) return;
    // The opacity at this frame decides whether the fill shows (a see-through part lets it show).
    // The fill itself is made from the clip's own crop; whether it shows follows the placement at this
    // frame (a picture shrinking into a corner leaves gaps), the same as the export.
    const p = clipPlacement({ ...clip, opacity: Number(canvas.dataset.opacity ?? clip.opacity ?? 1) }, media, doc.settings);
    const gaps = placedPerFrame(clip) ? clipPlacementAt(clip, media, doc.settings, frame).leavesGaps || p.opacity < 1 : p.leavesGaps;
    const show = gaps && p.background.kind !== 'none' && visible;
    canvas.style.visibility = show ? 'visible' : 'hidden';
    if (!show) return;
    const W = Math.max(1, Math.round(doc.settings.width / 4));
    const H = Math.max(1, Math.round(doc.settings.height / 4));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (p.background.kind === 'color') {
      ctx.filter = 'none';
      ctx.fillStyle = p.background.color ?? '#000000';
      ctx.fillRect(0, 0, W, H);
      return;
    }
    if (!source) return;
    // The clip's colour adjustment first (as in the export), then the blur and darkening.
    // (A canvas is sRGB whatever the screen: the look alone, without the screen's conversions.)
    ctx.filter = `${adjust.replace('#adj-', '#fill-')} blur(${BLUR_FILL.radius * H}px) brightness(${BLUR_FILL.brightness})`.trim();
    // A little larger than the frame, so the blur never shows a soft edge.
    const over = 1.15;
    const fw = (p.fill.w / 4) * over;
    const fh = (p.fill.h / 4) * over;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    try {
      // Crop is in display pixels; the decoded picture may be another size.
      const sw = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
      const sh = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
      const kx = sw / (media.probe.width ?? sw);
      const ky = sh / (media.probe.height ?? sh);
      ctx.drawImage(source, p.crop.x * kx, p.crop.y * ky, p.crop.w * kx, p.crop.h * ky, (W - fw) / 2, (H - fh) / 2, fw, fh);
    } catch {
      // Not drawable yet (no frame): try again on the next sync.
    }
  }

  /**
   * The sound level for a clip at a frame: its volume and fades (the same
   * clipGainAt the export uses), silenced for muted or non-solo tracks and for
   * video clips whose sound was detached.
   */
  private setGain(layer: MediaLayer, clip: Clip, frame: number): void {
    if (!this.doc) return;
    // (A video clip whose sound plays from its Enhance voice copy is silent itself.)
    const audible = trackAudible(this.doc, clip.trackId) && !(layer.isVideo && (clip.audioDetached || this.companions.has(clip.id)));
    // Bleeps and the track's ducking (audio kit): the same core functions the export turns into its gain.
    const g = audible ? clipGainAt(clip, Math.floor(frame)) * audioKitGainAt(this.doc, clip, frame, this.kitEnvelopes) : 0;
    if (Math.abs(g - layer.lastGain) < 0.001) return;
    layer.lastGain = g;
    layer.el.dataset.gain = g.toFixed(3);
    if (layer.gain) {
      const ctx = layer.gain.context;
      layer.gain.gain.setTargetAtTime(g, ctx.currentTime, 0.015);
      if (ctx.state === 'suspended') void (ctx as AudioContext).resume().catch(() => undefined);
    } else {
      // No Web Audio: the element's own volume (it cannot go above 100%).
      layer.el.volume = Math.min(1, g);
    }
  }

  private dropCompanion(id: string): void {
    const comp = this.companions.get(id);
    if (!comp) return;
    this.discard(comp);
    this.companions.delete(id);
  }

  /**
   * The bleep tone (audio kit): a 1 kHz sine at BLEEP_TONE_GAIN times the clip's own gain, while a
   * tone bleep plays (as the export mixes it in). Silent while paused.
   */
  private syncTone(frame: number): void {
    const doc = this.doc;
    if (!doc) return;
    let g = 0;
    if (this._playing && this._rate > 0) {
      const fps = doc.settings.fps;
      for (const clip of doc.clips) {
        if (!clip.audioKit?.bleeps || frame < clip.start || frame >= clipEnd(clip) || !trackAudible(doc, clip.trackId)) continue;
        if (bleepToneAt(clip, frame, fps)) g += BLEEP_TONE_GAIN * clipGainAt(clip, Math.floor(frame)) * envelopeAt(this.kitEnvelopes.get(clip.trackId), frame);
      }
    }
    if (!this.tone) {
      if (g === 0) return;
      const ctx = audio();
      if (!ctx) return;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = BLEEP_TONE_HZ;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain).connect(masterIn ?? ctx.destination);
      osc.start();
      this.tone = { osc, gain, last: 0 };
    }
    if (Math.abs(g - this.tone.last) < 0.001) return;
    this.tone.last = g;
    this.stage.dataset.bleepTone = g.toFixed(3);
    this.tone.gain.gain.setTargetAtTime(g, this.tone.gain.context.currentTime, 0.003);
  }

  private report(): void {
    const state = { frame: this.currentFrame, playing: this._playing, rate: this.rate };
    if (state.frame === this.lastReported.frame && state.playing === this.lastReported.playing && state.rate === this.lastReported.rate) return;
    this.lastReported = state;
    this.stage.dataset.frame = String(state.frame);
    for (const l of this.listeners) l(state);
  }

  subscribe(listener: (state: PreviewState) => void): () => void {
    this.listeners.add(listener);
    listener({ frame: this.currentFrame, playing: this._playing, rate: this.rate });
    return () => this.listeners.delete(listener);
  }

  /** Masks, clip frames and chroma key: each clip with them is drawn by its effect canvas (after the engine placed its element). */
  private syncEffects(frame: number): void {
    const doc = this.doc;
    if (!doc) return;
    const keep = new Set<string>();
    let needed = false;
    for (const clip of doc.clips) {
      const layer = this.layers.get(clip.id);
      const el = layer?.isVideo ? (layer.el as HTMLVideoElement) : this.images.get(clip.id);
      const m = clip.mediaId ? this.mediaById.get(clip.mediaId) : undefined;
      if (!el || !m) continue;
      keep.add(clip.id);
      const pic = pictureAt(clip, frame);
      if (pic && needsEffectLayer(clip)) needed = true;
      // The opacity applyLook gives the element (the clip's, times a crossfade's).
      const opacity = Number(el.dataset.opacity ?? clip.opacity ?? 1) * (pic?.alpha ?? 1);
      this.effects.apply(el, clip, m, doc, frame, { opacity, brightness: pic?.brightness ?? 1, fx: el.dataset.fx ?? '' });
    }
    this.effects.keepOnly(keep);
    this.effects.syncNote(needed);
  }

  destroy(): void {
    this.effects.dispose();
    cancelAnimationFrame(this.raf);
    this._playing = false;
    for (const id of [...this.layers.keys()]) this.removeLayer(id);
    this.tone?.osc.stop();
    this.tone?.gain.disconnect();
    this.tone = null;
    for (const o of this.overlays) o.unmount();
    this.overlays.clear();
    this.resizeObserver?.disconnect();
    this.stage.remove();
    this.listeners.clear();
  }
}
