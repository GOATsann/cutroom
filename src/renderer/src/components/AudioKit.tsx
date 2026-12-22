/**
 * The audio kit in the editor: the Sound effects panel, the Bleep, Auto ducking and Beats
 * sheets, and the marks on clips (beats and bleeps). The rules are in the core (core/audioKit.ts);
 * these only show them and send commands.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Music4, Play, Plus, Repeat, Square, Trash2, X, Zap } from 'lucide-react';
import {
  addMarker,
  bleepSpans,
  captionTokens,
  clipEnd,
  clipMarkers,
  DUCK_DEFAULTS,
  framesToSeconds,
  mergeBleeps,
  newId,
  nextTrackName,
  removeBeat,
  setBeatKind,
  shortRange,
  shortTime,
  timelineToSource,
  tokenText,
  type Bleep,
  type Clip,
  type CommandBody,
  type Doc,
  type MediaItem,
  type Track,
} from '../../../core';
import { mediaUrl, type ProbeResult } from '../../../shared/api';
import { searchSoundEffects, soundEffect, type SoundEffect } from '../../../shared/sfx';
import { AUDIO_KIT, TOOL_LABEL } from '../strings';
import { MEDIA_DRAG_TYPE, type MediaDragInfo } from './MediaBin';
import { Row, Segmented, SheetSlider, type SheetContext } from './ToolSheets';
import { Button, Menu } from './ui';

// ------------------------------------------------------------------ marks on clips

/** Beat and drop markers (ticks across the clip; drops wider and in the drop colour) and bleeps (a band), where they are on the timeline now. */
export function AudioKitMarks({ clip, zoom, fps }: { clip: Clip; zoom: number; fps: number }) {
  const markers = clipMarkers(clip, fps);
  const bleeps = bleepSpans(clip, fps);
  return (
    <>
      {bleeps.map((b, i) => (
        <div key={`b${i}`} className={`bleep-mark${b.tone ? '' : ' silence'}`} data-testid="bleep-mark" data-from={b.from} data-to={b.to} style={{ left: (b.from - clip.start) * zoom, width: Math.max(2, (b.to - b.from) * zoom) }} aria-hidden />
      ))}
      {markers.map((m) => (
        <div key={`${m.kind}${m.at}`} className={`beat-mark${m.kind === 'drop' ? ' drop' : ''}`} data-testid={m.kind === 'drop' ? 'drop-marker' : 'beat-marker'} data-frame={m.frame} style={{ left: (m.frame - clip.start) * zoom }} aria-hidden />
      ))}
    </>
  );
}

/** Markers closer than this (px) get no handle of their own: they show as plain ticks (zoom in to edit them). */
const HANDLE_MIN_GAP = 8;

/**
 * The marker strip on a music clip whose Beats tool is open (elsewhere the markers are only
 * drawn, and every click on the clip works as before). It sits under the clip's adjustment strips:
 * a dot per beat, an amber diamond per drop. It never takes a press that is not for it: with the
 * Split tool, Option, Cmd or Ctrl the press goes to the clip at once, and a press that moves more than
 * 3 px becomes the clip's own drag (`onDrag`). A plain click on the strip adds a beat there (Shift+click
 * a drop), paused; a click on a marker switches it between beat and drop and picks it (Delete removes
 * it); right-click a marker for Make drop / Make beat / Delete. Each change is one undo step.
 */
export function MarkerLane({
  clip,
  zoom,
  fps,
  playing,
  blade,
  dispatch,
  onDrag,
}: {
  clip: Clip;
  zoom: number;
  fps: number;
  playing: boolean;
  /** The Split tool is on: presses go to the clip (it splits). */
  blade: boolean;
  dispatch(body: CommandBody): boolean;
  /** Hand a press that turned into a drag to the clip (the timeline's own drag). */
  onDrag(e: React.PointerEvent): void;
}) {
  const [menu, setMenu] = useState<{ anchor: DOMRect; at: number; kind: 'beat' | 'drop' } | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const markers = clipMarkers(clip, fps);
  const set = (lists: { beats: number[]; drops: number[] } | null) => {
    if (lists) dispatch({ type: 'setClipAudioKit', clipId: clip.id, beats: lists.beats, drops: lists.drops });
  };
  const laneRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ clip, set });
  latest.current = { clip, set };
  // A picked marker takes Delete (never the clip) and Escape at the window, not through the button's
  // focus: a button clicked with the mouse lets go of its focus at once (App), so the old focus-based
  // Delete went to the editor and deleted the whole clip (found by an end-to-end run).
  // A press anywhere outside the strip lets the marker go.
  useEffect(() => {
    if (picked === null) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        e.stopPropagation();
        setPicked(null);
        latest.current.set(removeBeat(latest.current.clip.audioKit, picked));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPicked(null);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (!laneRef.current?.contains(e.target as Node)) setPicked(null);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [picked]);
  // A handle only where it has room (HANDLE_MIN_GAP from both neighbours).
  const roomy = markers.map((m, i) => {
    const gap = Math.min(i > 0 ? m.frame - markers[i - 1].frame : Infinity, i < markers.length - 1 ? markers[i + 1].frame - m.frame : Infinity);
    return gap * zoom >= HANDLE_MIN_GAP;
  });

  /** A press on the strip or a marker: a click does `onClick`; a drag (or a modifier, or the Split tool) is the clip's. */
  const press = (e: React.PointerEvent<HTMLElement>, onClick: (shift: boolean, x: number) => void) => {
    if (e.button !== 0 || blade || e.altKey || e.metaKey || e.ctrlKey) return;
    e.stopPropagation();
    e.preventDefault();
    const el = e.currentTarget;
    const lane = el.closest('.marker-lane') as HTMLElement;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const shift = e.shiftKey;
    const done = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    const move = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) <= 3) return;
      done();
      // The clip's drag from where the press began (Shift is this strip's, not a selection toggle).
      const handOff = { button: 0, clientX: x0, clientY: y0, altKey: false, shiftKey: false, metaKey: false, ctrlKey: false, currentTarget: lane, target: lane, stopPropagation() {}, preventDefault() {} };
      onDrag(handOff as unknown as React.PointerEvent);
    };
    const up = () => {
      done();
      onClick(shift, x0 - lane.getBoundingClientRect().left);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const frameAt = (x: number) => Math.min(clipEnd(clip) - 1, Math.max(clip.start, Math.round(clip.start + x / zoom)));

  return (
    <div
      ref={laneRef}
      className="marker-lane"
      data-testid="marker-lane"
      title={playing ? undefined : AUDIO_KIT.markerLane}
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget || playing) return;
        press(e, (shift, x) => {
          setPicked(null);
          set(addMarker(clip.audioKit, framesToSeconds(timelineToSource(clip, frameAt(x)), fps), shift ? 'drop' : 'beat'));
        });
      }}
    >
      {markers.map((m, i) => {
        if (!roomy[i]) return null;
        const tip = (m.kind === 'drop' ? AUDIO_KIT.dropMarker : AUDIO_KIT.beatMarker)(shortTime(m.frame, fps));
        return (
          <button
            // Keyed by time only: switching beat and drop keeps the same button (and its focus, so Delete
            // then removes this marker; a new button lost the focus and Delete removed the clip).
            key={`m${m.at}`}
            type="button"
            tabIndex={-1}
            className={`marker-handle ${m.kind}${picked === m.at ? ' sel' : ''}`}
            data-testid="marker-handle"
            data-kind={m.kind}
            data-frame={m.frame}
            aria-pressed={picked === m.at}
            style={{ left: (m.frame - clip.start) * zoom }}
            title={tip}
            aria-label={tip}
            onPointerDown={(e) => {
              const btn = e.currentTarget;
              press(e, () => {
                setPicked(m.at);
                btn.focus({ preventScroll: true });
                set(setBeatKind(clip.audioKit, m.at, m.kind === 'drop' ? 'beat' : 'drop'));
              });
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenu({ anchor: new DOMRect(e.clientX, e.clientY, 0, 0), at: m.at, kind: m.kind });
            }}
          />
        );
      })}
      {menu && (
        <Menu
          label={AUDIO_KIT.markerMenu}
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          items={[
            menu.kind === 'beat'
              ? { label: AUDIO_KIT.makeDrop, icon: Zap, testId: 'marker-make-drop', onSelect: () => set(setBeatKind(clip.audioKit, menu.at, 'drop')) }
              : { label: AUDIO_KIT.makeBeat, icon: Repeat, testId: 'marker-make-beat', onSelect: () => set(setBeatKind(clip.audioKit, menu.at, 'beat')) },
            { label: AUDIO_KIT.deleteMarker, icon: Trash2, shortcut: 'Delete', danger: true, testId: 'marker-delete', onSelect: () => set(removeBeat(clip.audioKit, menu.at)) },
          ]}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ the left column's tabs

export type LeftTab = 'media' | 'sfx';

export function LeftTabs({ tab, onTab }: { tab: LeftTab; onTab(t: LeftTab): void }) {
  return (
    <div className="tabs left-tabs" role="tablist" data-testid="left-tabs">
      {(['media', 'sfx'] as const).map((t) => (
        <button key={t} type="button" role="tab" aria-selected={tab === t} className={`tab${tab === t ? ' on' : ''}`} onClick={() => onTab(t)} data-testid={`left-tab-${t}`}>
          {t === 'media' ? AUDIO_KIT.mediaTab : AUDIO_KIT.sfxTab}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ sound effects

/** The commands that add a sound effect (already copied and probed by the main process) at a frame. */
export function soundEffectCommands(doc: Doc, r: ProbeResult, at: number, trackId?: string): { commands: CommandBody[]; clipId: string; label: string } | null {
  if (!r.ok || !r.kind || !r.probe) return null;
  const s = soundEffect((r.name ?? '').replace(/\.ogg$/, ''));
  const fps = doc.settings.fps;
  const commands: CommandBody[] = [];
  let media: MediaItem | undefined = doc.media.find((m) => m.path === r.path);
  if (!media) {
    media = { id: newId('media'), path: r.path, name: r.name ?? 'effect.ogg', kind: r.kind, probe: r.probe, proxy: null };
    commands.push({ type: 'addMedia', media });
  }
  const frames = Math.max(1, Math.floor(r.probe.durationSec * fps + 1e-6));
  const start = Math.max(0, Math.round(at));
  const free = (t: Track) => !doc.clips.some((c) => c.trackId === t.id && start < clipEnd(c) && c.start < start + frames);
  let track = trackId ? doc.tracks.find((t) => t.id === trackId && t.kind === 'audio' && free(t)) : undefined;
  track ??= doc.tracks.find((t) => t.kind === 'audio' && free(t));
  if (!track) {
    // A new audio track above the others, so the tracks there keep their codes.
    track = { id: newId('track'), name: nextTrackName(doc.tracks, 'audio'), kind: 'audio', autoName: true };
    const top = doc.tracks.findIndex((t) => t.kind === 'audio');
    commands.push({ type: 'addTrack', track, index: top >= 0 ? top : doc.tracks.length });
  }
  const clipId = newId('clip');
  commands.push({ type: 'addClip', clip: { id: clipId, trackId: track.id, mediaId: media.id, start, in: 0, out: frames } });
  return { commands, clipId, label: AUDIO_KIT.added(s?.label ?? r.name ?? 'effect') };
}

/** The bundled sound effects: search, play, add at the playhead, or drag onto an audio track. */
export function SoundEffectsPanel({ onAdd, onMediaDrag }: { onAdd(name: string): void; onMediaDrag(info: MediaDragInfo | null): void }) {
  const [query, setQuery] = useState('');
  const [playing, setPlaying] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const list = useMemo(() => searchSoundEffects(query), [query]);
  useEffect(() => () => audioRef.current?.pause(), []);
  const play = async (s: SoundEffect) => {
    const el = (audioRef.current ??= new Audio());
    if (playing === s.name) {
      el.pause();
      setPlaying(null);
      return;
    }
    const path = await window.cutroom?.audioKit?.sfxFile(s.name).catch(() => null);
    if (!path) return;
    el.src = mediaUrl(path);
    el.onended = () => setPlaying(null);
    setPlaying(s.name);
    void el.play().catch(() => setPlaying(null));
  };
  return (
    <section className="pane bin sfx" aria-label={AUDIO_KIT.sfxTab} data-testid="sfx-panel">
      <div className="pane-head">
        <input className="input sfx-search" type="search" placeholder={AUDIO_KIT.search} aria-label={AUDIO_KIT.search} value={query} onChange={(e) => setQuery(e.target.value)} data-testid="sfx-search" />
      </div>
      <div className="list">
        {list.length === 0 && <div className="empty-line">{AUDIO_KIT.noMatch}</div>}
        {list.map((s) => (
          <div
            key={s.name}
            className="media-row sfx-row"
            data-testid="sfx-item"
            data-name={s.name}
            draggable
            onDragStart={(e) => {
              // The timeline takes it like media from the bin (its id says it is a sound effect).
              e.dataTransfer.setData(MEDIA_DRAG_TYPE, `sfx:${s.name}`);
              e.dataTransfer.effectAllowed = 'copy';
              onMediaDrag({ id: `sfx:${s.name}`, kind: 'audio' });
            }}
            onDragEnd={() => onMediaDrag(null)}
            onDoubleClick={() => onAdd(s.name)}
          >
            <Button icon={playing === s.name ? Square : Play} size="sm" label={playing === s.name ? AUDIO_KIT.stop : AUDIO_KIT.preview(s.label)} active={playing === s.name} onClick={() => void play(s)} testId="sfx-play" />
            <div className="meta">
              <span className="name">{s.label}</span>
              <span className="sub mono">{s.seconds < 1 ? `${s.seconds.toFixed(2)} s` : `${s.seconds.toFixed(1)} s`}</span>
            </div>
            <Button icon={Plus} size="sm" label={AUDIO_KIT.addAtPlayhead} className="row-action" onClick={() => onAdd(s.name)} testId="sfx-add" />
          </div>
        ))}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ bleep

/** The clip whose sound plays for a clip (its separate audio when it has one). */
function soundOf(doc: Doc, clip: Clip): Clip {
  if (clip.audioDetached) return doc.clips.find((c) => c.linkedTo === clip.id) ?? clip;
  return clip;
}

interface WordChip {
  key: string;
  text: string;
  from: number;
  to: number;
}

/** The caption words spoken in a clip (or of one caption), with their footage seconds. */
function wordsFor(doc: Doc, clip: Clip): { sound: Clip; words: WordChip[] } {
  const fps = doc.settings.fps;
  let caps: Clip[];
  let lead: Clip;
  if (!clip.mediaId && clip.caption) {
    lead = doc.clips.find((c) => c.id === clip.caption!.clip) ?? clip;
    caps = [clip];
  } else {
    lead = clip.linkedTo ? doc.clips.find((c) => c.id === clip.linkedTo) ?? clip : clip;
    caps = doc.clips.filter((c) => c.caption?.clip === lead.id).sort((a, b) => a.start - b.start);
  }
  const words: WordChip[] = [];
  for (const cap of caps) {
    const tokens = captionTokens(cap.text ?? '');
    cap.caption!.words.forEach(([a, b], i) => {
      const text = tokens[i] ? tokenText(tokens[i]) : '';
      if (text) words.push({ key: `${cap.id}:${i}`, text, from: framesToSeconds(a, fps), to: framesToSeconds(Math.max(b, a + 1), fps) });
    });
  }
  return { sound: soundOf(doc, lead), words };
}

const overlaps = (b: Bleep, w: { from: number; to: number }) => b.from < w.to - 1e-6 && b.to > w.from + 1e-6;

export function BleepSheet({ c, range }: { c: SheetContext; range: { from: number; to: number } | null }) {
  const [mode, setMode] = useState<'tone' | 'silence'>('tone');
  const { sound, words } = wordsFor(c.doc, c.clip);
  const list = sound.audioKit?.bleeps ?? [];
  const set = (bleeps: Bleep[], label: string) => c.apply(() => ({ type: 'setClipAudioKit', clipId: sound.id, bleeps }), label);
  const add = (b: Bleep, label: string = AUDIO_KIT.bleepHistory) => set(mergeBleeps(list, [mode === 'silence' ? { ...b, mode: 'silence' } : b]), label);
  const spans = bleepSpans(sound, c.fps);
  // The range on this clip's footage, as source seconds.
  const rangeBleep = (() => {
    if (!range) return null;
    const a = Math.max(range.from, sound.start);
    const b = Math.min(range.to, clipEnd(sound));
    if (b <= a) return null;
    const s0 = timelineToSource(sound, a);
    const s1 = timelineToSource(sound, b);
    return { from: framesToSeconds(Math.min(s0, s1), c.fps), to: framesToSeconds(Math.max(s0, s1), c.fps) };
  })();
  return (
    <>
      <Row label={AUDIO_KIT.replaceWith}>
        <Segmented value={mode} options={[{ value: 'tone', label: AUDIO_KIT.tone }, { value: 'silence', label: AUDIO_KIT.silence }]} onChange={(v) => setMode(v === 'silence' ? 'silence' : 'tone')} label={AUDIO_KIT.replaceWith} testId="bleep-mode" />
      </Row>
      {words.length > 0 ? (
        <div className="bleep-words" role="group" aria-label={AUDIO_KIT.bleepWords} data-testid="bleep-words">
          {words.map((w) => {
            const on = list.some((b) => overlaps(b, w));
            return (
              <button
                key={w.key}
                type="button"
                className={`chip${on ? ' on' : ''}`}
                aria-pressed={on}
                title={AUDIO_KIT.bleepWordTip(w.text, on)}
                data-testid="bleep-word"
                onClick={() => (on ? set(list.filter((b) => !overlaps(b, w)), AUDIO_KIT.unbleepHistory) : add({ from: w.from, to: w.to }))}
              >
                {w.text}
              </button>
            );
          })}
        </div>
      ) : (
        !rangeBleep && <div className="empty-line">{AUDIO_KIT.noWords}</div>
      )}
      {rangeBleep && range && (
        <Button variant="secondary" onClick={() => add(rangeBleep, AUDIO_KIT.bleepPartHistory)} testId="bleep-range">
          {AUDIO_KIT.bleepRange(shortRange(range.from, range.to, c.fps))}
        </Button>
      )}
      {spans.length > 0 && (
        <div className="bleep-list" data-testid="bleep-list">
          {spans.map((s, i) => (
            <div key={i} className="sheet-row">
              <span className="sheet-label mono">{shortRange(Math.floor(s.from), Math.ceil(s.to), c.fps)}</span>
              <span className="fg3">{s.tone ? AUDIO_KIT.tone : AUDIO_KIT.silence}</span>
              <Button icon={X} size="sm" label={AUDIO_KIT.removeBleep(shortRange(Math.floor(s.from), Math.ceil(s.to), c.fps))} onClick={() => set(list.filter((_, k) => k !== s.index), AUDIO_KIT.unbleepHistory)} testId="bleep-remove" />
            </div>
          ))}
          <Button icon={Trash2} size="sm" onClick={() => set([], AUDIO_KIT.unbleepHistory)} testId="bleep-remove-all">
            {AUDIO_KIT.removeAll}
          </Button>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ auto ducking

export function DuckingSheet({ c }: { c: SheetContext }) {
  const doc = c.doc;
  const track = doc.tracks.find((t) => t.id === c.clip.trackId)!;
  const duck = track.duck;
  // Tracks whose own sound plays (a video clip whose audio was separated plays it from an audio track).
  const voices = doc.tracks.filter(
    (t) => t.id !== track.id && (t.kind === 'audio' || t.kind === 'video') && doc.clips.some((x) => x.trackId === t.id && !(t.kind === 'video' && x.audioDetached) && doc.media.find((m) => m.id === x.mediaId)?.probe.hasAudio),
  );
  const set = (d: typeof duck | null) => c.apply(() => ({ type: 'setTrackDucking', trackId: track.id, ducking: d ?? null }), AUDIO_KIT.duckHistory);
  // The voice by default: a voice recorded on its own (an audio track) before a video's own sound.
  const base = duck ?? { voice: (voices.find((t) => t.kind === 'audio') ?? voices[0])?.id ?? '', ...DUCK_DEFAULTS };
  return (
    <>
      <Row label={TOOL_LABEL.ducking}>
        <Segmented
          value={duck ? 'on' : 'off'}
          options={[{ value: 'off', label: AUDIO_KIT.duckOff }, { value: 'on', label: AUDIO_KIT.duckOn, disabled: voices.length === 0 }]}
          onChange={(v) => set(v === 'on' ? base : null)}
          label={TOOL_LABEL.ducking}
          testId="ducking"
        />
      </Row>
      {voices.length === 0 && <div className="empty-line">{AUDIO_KIT.noVoice}</div>}
      {duck && (
        <>
          <Row label={AUDIO_KIT.voice}>
            <Segmented value={duck.voice} options={voices.map((t) => ({ value: t.id, label: t.name }))} onChange={(v) => set({ ...duck, voice: v })} label={AUDIO_KIT.voice} testId="ducking-voice" />
          </Row>
          <SheetSlider label={AUDIO_KIT.amount} min={-30} max={-1} step={1} value={duck.amount} format={(v) => `${v} dB`} onCommit={(v) => set({ ...duck, amount: v })} testId="ducking-amount" defaultValue={DUCK_DEFAULTS.amount} />
          <SheetSlider label={AUDIO_KIT.attack} min={0} max={1000} step={10} value={duck.attack} format={(v) => `${v} ms`} onCommit={(v) => set({ ...duck, attack: v })} testId="ducking-attack" defaultValue={DUCK_DEFAULTS.attack} />
          <SheetSlider label={AUDIO_KIT.release} min={0} max={2000} step={10} value={duck.release} format={(v) => `${v} ms`} onCommit={(v) => set({ ...duck, release: v })} testId="ducking-release" defaultValue={DUCK_DEFAULTS.release} />
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------ beats

export function BeatsSheet({ c, snapBeats, onSnapBeats, onCut, cutTrack }: { c: SheetContext; snapBeats: boolean; onSnapBeats(on: boolean): void; onCut(every: number | 'drop'): void; cutTrack: string | null }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [every, setEvery] = useState<'1' | '2' | '4' | 'drop'>('1');
  const kit = c.clip.audioKit;
  const media = c.doc.media.find((m) => m.id === c.clip.mediaId);
  const markers = clipMarkers(c.clip, c.fps);
  const drops = markers.filter((m) => m.kind === 'drop').length;
  const any = Boolean(kit?.beats?.length || kit?.drops?.length);
  const detect = async () => {
    if (!media || busy) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await window.cutroom?.audioKit?.beats(media.path);
      if (!r || !(r.beats.length + (r.drops?.length ?? 0))) setNote(AUDIO_KIT.noBeatsFound);
      else c.apply((x) => ({ type: 'setClipAudioKit', clipId: x.id, beats: r.beats, drops: r.drops ?? [], bpm: r.bpm }), AUDIO_KIT.markedBeats(r.beats.length, r.drops?.length ?? 0));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {/* A line of its own across the sheet (it used to sit in a row's 72px label column). */}
      <p className="sheet-line" data-testid="beats-line">
        {any ? AUDIO_KIT.beatsLine(kit?.bpm ?? 0, markers.length - drops, drops) : AUDIO_KIT.noBeats}
      </p>
      {note && <div className="empty-line">{note}</div>}
      <Button icon={Music4} variant="secondary" disabled={busy || !media} onClick={() => void detect()} testId="beats-detect">
        {busy ? AUDIO_KIT.detecting : AUDIO_KIT.detect}
      </Button>
      <Row label="">
        <label className="check" title={AUDIO_KIT.snapToBeatTip}>
          <input type="checkbox" checked={snapBeats} onChange={(e) => onSnapBeats(e.target.checked)} data-testid="snap-to-beat" /> {AUDIO_KIT.snapToBeat}
        </label>
      </Row>
      {any && cutTrack && (
        <>
          <Row label={AUDIO_KIT.every}>
            <Segmented
              value={every}
              options={[...(['1', '2', '4'] as const).map((n) => ({ value: n, label: AUDIO_KIT.everyBeats(Number(n)) })), { value: 'drop', label: AUDIO_KIT.everyDrop, disabled: drops === 0 }]}
              onChange={(v) => setEvery(v === '2' || v === '4' || v === 'drop' ? v : '1')}
              label={AUDIO_KIT.every}
              testId="beats-every"
            />
          </Row>
          <Button variant="secondary" onClick={() => onCut(every === 'drop' ? 'drop' : Number(every))} testId="beats-cut">
            <span title={AUDIO_KIT.cutToBeatTip(cutTrack)}>{AUDIO_KIT.cutToBeat}</span>
          </Button>
        </>
      )}
      {any && (
        <Button icon={Trash2} size="sm" onClick={() => c.apply((x) => ({ type: 'setClipAudioKit', clipId: x.id, beats: null, drops: null }), AUDIO_KIT.clearBeats)} testId="beats-clear">
          {AUDIO_KIT.clearBeats}
        </Button>
      )}
    </>
  );
}
