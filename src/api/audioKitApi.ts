/**
 * The audio kit for agents: sound effects, auto ducking, bleeps, Enhance voice and beats.
 * Each call is one or more ordinary core commands (core/audioKit.ts), so a script stays one undo step.
 */
import {
  CommandError,
  DUCK_DEFAULTS,
  beatCuts,
  captionWordSeconds,
  clipEnd,
  framesToSeconds,
  mergeBleeps,
  newId,
  planSync,
  syncClips,
  SYNC_MAX_FILES,
  nextTrackName,
  addMarker,
  clipMarkers,
  removeBeat,
  setBeatKind,
  timelineBeats,
  timelineDrops,
  timelineToSource,
  type Bleep,
  type Clip,
  type CommandBody,
  type Doc,
  type MediaItem,
  type Track,
} from '../core';
import { SOUND_EFFECTS, soundEffect } from '../shared/sfx';
import type { ClipInfo, TrackInfo } from './types';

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

/** What the session lends these calls (its own helpers, so every rule stays in one place). */
export interface AudioKitContext {
  doc(): Doc;
  t(v: unknown, what: string): number;
  clipById(ref: unknown): Clip;
  trackByRef(ref: unknown): Track;
  run(body: CommandBody, line?: (doc: Doc) => string): void;
  clipOut(id: string): ClipInfo;
  trackOut(id: string): TrackInfo;
  /** Copy a bundled effect into the project's media folder and probe it (the host); null: not available here. */
  soundEffectFile: ((name: string) => Promise<{ path: string; name: string; kind: 'audio' | 'video' | 'image'; probe: MediaItem['probe'] }>) | null;
  /** Add a probed file the host made to the project (or find it), as media. */
  addMedia(file: { path: string; name: string; kind: 'audio' | 'video' | 'image'; probe: MediaItem['probe'] }): Promise<MediaItem>;
  /** Detect beats in a media file (the host decodes it); null: not available here. */
  beats: ((media: MediaItem) => Promise<{ bpm: number; beats: number[]; drops?: number[] }>) | null;
  /** Where each file's recording starts on the first one's clock (the host listens to them); null: not available here. */
  soundStarts: ((media: readonly MediaItem[]) => Promise<(number | null)[]>) | null;
}

type Handler = (...args: unknown[]) => unknown;

function mediaOf(doc: Doc, clip: Clip): MediaItem {
  const m = clip.mediaId ? doc.media.find((x) => x.id === clip.mediaId) : undefined;
  if (!m || m.kind === 'image' || !m.probe.hasAudio) fail(`${clip.mediaId ? `"${m?.name ?? 'That clip'}"` : 'A caption or title'} has no audio. Pick a clip with sound.`);
  return m;
}

/** The clip whose audio plays for a clip: its separate audio when it has one. */
function soundClip(doc: Doc, clip: Clip): Clip {
  if (clip.audioDetached) return doc.clips.find((c) => c.linkedTo === clip.id && c.start <= clip.start && clipEnd(c) >= clipEnd(clip)) ?? doc.clips.find((c) => c.linkedTo === clip.id) ?? fail('This clip\'s audio is on its own track. Pass that audio clip.');
  return clip;
}

export function audioKitHandlers(c: AudioKitContext): Map<string, Handler> {
  const h = new Map<string, Handler>();

  h.set('soundEffects', () => SOUND_EFFECTS.map((s) => ({ name: s.name, label: s.label, seconds: s.seconds, tags: s.tags })));

  h.set('addSoundEffect', async (o) => {
    const { name, at, track, volume } = opts(o, 'addSoundEffect options', ['name', 'at', 'track', 'volume']);
    const s = soundEffect(name) ?? fail(`There is no sound effect called "${String(name ?? '').slice(0, 40)}". Use one of: ${SOUND_EFFECTS.map((x) => x.name).join(', ')}.`);
    if (!c.soundEffectFile) fail('Sound effects are not available here.');
    if (at === undefined) fail('addSoundEffect needs at: the timeline time it plays from.');
    const start = c.t(at, 'at');
    if (start < 0) fail('at must be at or after the start of the timeline.');
    if (volume !== undefined && (typeof volume !== 'number' || !(volume >= 0 && volume <= 2))) fail('volume must be a number from 0 to 2.');
    const media = await c.addMedia(await c.soundEffectFile(s.name));
    const doc = c.doc();
    const fps = doc.settings.fps;
    const frames = Math.max(1, Math.floor((media.probe.durationSec * fps) + 1e-6));
    const end = start + frames;
    const free = (t: Track) => !doc.clips.some((x) => x.trackId === t.id && start < clipEnd(x) && x.start < end);
    let tr: Track;
    if (track !== undefined) {
      tr = c.trackByRef(track);
      if (tr.kind !== 'audio') fail(`Sound effects go on an audio track, not on "${tr.name}". Pick an audio track.`);
      if (!free(tr)) fail(`A clip is in the way on "${tr.name}" at that time. Pick another time or track, or leave track out.`);
    } else {
      const found = doc.tracks.find((t) => t.kind === 'audio' && free(t));
      if (found) tr = found;
      else {
        // A new audio track above the others, so the tracks there keep their codes (A1 stays A1).
        tr = { id: newId('track'), name: nextTrackName(doc.tracks, 'audio'), kind: 'audio', autoName: true };
        const top = doc.tracks.findIndex((t) => t.kind === 'audio');
        c.run({ type: 'addTrack', track: tr, index: top >= 0 ? top : doc.tracks.length });
      }
    }
    const id = newId('clip');
    c.run({ type: 'addClip', clip: { id, trackId: tr.id, mediaId: media.id, start, in: 0, out: frames, ...(typeof volume === 'number' && volume !== 1 ? { volume } : {}) } }, () => `Added the "${s.label}" sound effect`);
    return c.clipOut(id);
  });

  h.set('setDucking', (ref, o) => {
    const track = c.trackByRef(ref);
    if (o === null || o === false) {
      c.run({ type: 'setTrackDucking', trackId: track.id, ducking: null });
      return c.trackOut(track.id);
    }
    const { voice, amount, attack, release } = opts(o, 'setDucking options', ['voice', 'amount', 'attack', 'release']);
    const num = (v: unknown, name: string, def: number) => {
      if (v === undefined) return def;
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${name} must be a number.`);
      return v;
    };
    const doc = c.doc();
    // The voice: the given track, else the one other track with sound (refused when there are several).
    let voiceTrack: Track;
    if (voice !== undefined) voiceTrack = c.trackByRef(voice);
    else {
      const others = doc.tracks.filter((t) => t.id !== track.id && (t.kind === 'audio' || t.kind === 'video') && doc.clips.some((x) => x.trackId === t.id && x.mediaId && doc.media.find((m) => m.id === x.mediaId)?.probe.hasAudio));
      if (others.length !== 1) fail(others.length ? 'Several tracks have sound. Pass voice: the track whose speech lowers this one.' : 'No other track has sound to duck under.');
      voiceTrack = others[0];
    }
    const amt = num(amount, 'amount', track.duck?.amount ?? DUCK_DEFAULTS.amount);
    c.run({
      type: 'setTrackDucking',
      trackId: track.id,
      // A positive amount ("12 dB lower") means the same as a negative one.
      ducking: { voice: voiceTrack.id, amount: -Math.abs(amt), attack: num(attack, 'attack', track.duck?.attack ?? DUCK_DEFAULTS.attack), release: num(release, 'release', track.duck?.release ?? DUCK_DEFAULTS.release) },
    });
    return c.trackOut(track.id);
  });

  h.set('bleep', (ref, o) => {
    const { words, range, mode } = opts(o, 'bleep options', ['words', 'range', 'mode']);
    if (mode !== undefined && mode !== 'tone' && mode !== 'silence') fail('mode must be "tone" or "silence".');
    const doc = c.doc();
    const fps = doc.settings.fps;
    const target = c.clipById(ref);
    let clip: Clip;
    let add: Bleep[];
    if (!target.mediaId) {
      // A caption: its words (all, or the ones listed by index) at their own footage times.
      if (range !== undefined) fail('A caption is bleeped by its words. Pass words (indexes), or pass the clip with sound and a range.');
      let idx: number[] | undefined;
      if (words !== undefined) {
        if (!Array.isArray(words) || !words.length || words.some((w) => !Number.isInteger(w) || (w as number) < 0)) fail('words must be a list of word indexes (0 is the first word).');
        idx = words as number[];
      }
      const linked = captionWordSeconds(doc, target, idx) ?? fail('This caption is not linked to the speech it came from (auto captions are). Pass the clip with sound and a range instead.');
      if (!linked.spans.length) fail('None of those words is in this caption.');
      clip = soundClip(doc, c.clipById(linked.clip));
      add = linked.spans.map(([a, b]) => ({ from: a, to: Math.max(b, a + 0.05), ...(mode === 'silence' ? { mode: 'silence' as const } : {}) }));
    } else {
      if (words !== undefined) fail('words is for captions. For a clip with sound, pass range: { start, end } in timeline times.');
      const r = opts(range, 'range', ['start', 'end']);
      if (r.start === undefined || r.end === undefined) fail('bleep needs range: { start, end } (timeline times) on a clip with sound, or a caption.');
      const start = c.t(r.start, 'range.start');
      const end = c.t(r.end, 'range.end');
      if (end <= start) fail('range.end must be after range.start.');
      clip = soundClip(doc, target);
      const a = Math.max(start, clip.start);
      const b = Math.min(end, clipEnd(clip));
      if (b <= a) fail('That range is not on the clip. Pick times inside it.');
      let s0 = timelineToSource(clip, a);
      let s1 = timelineToSource(clip, b);
      if (s0 > s1) [s0, s1] = [s1, s0];
      add = [{ from: framesToSeconds(s0, fps), to: framesToSeconds(s1, fps), ...(mode === 'silence' ? { mode: 'silence' as const } : {}) }];
    }
    mediaOf(doc, clip);
    const list = mergeBleeps(clip.audioKit?.bleeps ?? [], add);
    c.run({ type: 'setClipAudioKit', clipId: clip.id, bleeps: list });
    return c.clipOut(clip.id);
  });

  h.set('removeBleeps', (ref) => {
    const clip = soundClip(c.doc(), c.clipById(ref));
    c.run({ type: 'setClipAudioKit', clipId: clip.id, bleeps: null });
    return c.clipOut(clip.id);
  });

  h.set('enhanceVoice', (ref, on) => {
    if (on !== undefined && typeof on !== 'boolean') fail('enhanceVoice takes a clip and true or false.');
    const clip = soundClip(c.doc(), c.clipById(ref));
    mediaOf(c.doc(), clip);
    c.run({ type: 'setClipAudioKit', clipId: clip.id, enhance: on !== false });
    return c.clipOut(clip.id);
  });

  h.set('detectBeats', async (ref) => {
    const clip = soundClip(c.doc(), c.clipById(ref));
    const media = mediaOf(c.doc(), clip);
    if (!c.beats) fail('Beat detection is not available here.');
    const r = await c.beats(media);
    const drops = r.drops ?? [];
    if (!r.beats.length && !drops.length) fail(`No beat was found in "${media.name}".`);
    c.run({ type: 'setClipAudioKit', clipId: clip.id, beats: r.beats, drops, bpm: r.bpm });
    const info = c.clipOut(clip.id);
    return { bpm: r.bpm, beats: info.beats ?? [], drops: info.drops ?? [], clip: info };
  });

  /** A clip with sound and a timeline time on it, as footage seconds. */
  const markerAt = (ref: unknown, at: unknown): { clip: Clip; sec: number; frame: number } => {
    if (at === undefined) fail('Pass at: the timeline time of the marker.');
    const doc = c.doc();
    const clip = soundClip(doc, c.clipById(ref));
    mediaOf(doc, clip);
    const f = c.t(at, 'at');
    if (f < clip.start || f >= clipEnd(clip)) fail('That time is not on the clip. Pick a time inside it.');
    return { clip, sec: framesToSeconds(timelineToSource(clip, f), doc.settings.fps), frame: f };
  };
  /**
   * The marker nearest a timeline frame, within 0.25 s ON THE TIMELINE (so a clip at 0.1x or 100x
   * finds what the person sees there), as stored (its footage seconds).
   */
  const nearest = (clip: Clip, frame: number) => {
    const fps = c.doc().settings.fps;
    const within = Math.round(0.25 * fps);
    let best: { at: number; kind: 'beat' | 'drop'; d: number } | null = null;
    for (const m of clipMarkers(clip, fps)) {
      const d = Math.abs(m.frame - frame);
      if (d <= within && (!best || d < best.d)) best = { at: m.at, kind: m.kind, d };
    }
    return best ?? fail('There is no beat or drop marker within 0.25 s of that time. Read the clip\'s beats and drops first.');
  };
  for (const kind of ['beat', 'drop'] as const) {
    h.set(kind === 'beat' ? 'addBeat' : 'addDrop', (ref, at) => {
      const { clip, sec } = markerAt(ref, at);
      c.run({ type: 'setClipAudioKit', clipId: clip.id, ...addMarker(clip.audioKit, sec, kind) });
      return c.clipOut(clip.id);
    });
  }
  h.set('setBeatKind', (ref, at, kind) => {
    if (kind !== 'beat' && kind !== 'drop') fail('kind must be "beat" or "drop".');
    const { clip, frame } = markerAt(ref, at);
    const m = nearest(clip, frame);
    if (m.kind !== kind) c.run({ type: 'setClipAudioKit', clipId: clip.id, ...setBeatKind(clip.audioKit, m.at, kind)! });
    return c.clipOut(clip.id);
  });
  h.set('removeBeat', (ref, at) => {
    const { clip, frame } = markerAt(ref, at);
    c.run({ type: 'setClipAudioKit', clipId: clip.id, ...removeBeat(clip.audioKit, nearest(clip, frame).at) });
    return c.clipOut(clip.id);
  });

  h.set('syncByAudio', async (refs, o) => {
    const { to } = opts(o, 'syncByAudio options', ['to']);
    if (!Array.isArray(refs) || refs.length < 1) fail('syncByAudio takes a list of clips, for example cutroom.syncByAudio([camera, phone]).');
    const ids = refs.map((r) => c.clipById(r).id);
    const doc = c.doc();
    const first = to !== undefined ? c.clipById(to).id : ids[0];
    const { clips, media, skipped } = syncClips(doc, ids, first);
    const why = (id: string) => skipped.find((s) => s.clipId === id)?.why;
    const anchor = doc.clips.find((x) => x.id === first)!;
    const anchorId = anchor.linkedTo && doc.clips.some((x) => x.id === anchor.linkedTo) ? anchor.linkedTo : anchor.id;
    if (why(anchorId)) fail(why(anchorId) === 'speed' ? 'The clip the others are lined up with must play at normal speed.' : 'The clip the others are lined up with has no audio. Pass to: a clip with sound.');
    if (media.length < 2) fail('Sync by audio needs clips from at least two recordings with sound, at normal speed.');
    if (media.length > SYNC_MAX_FILES) fail(`Sync by audio takes at most ${SYNC_MAX_FILES} files at a time.`);
    if (!c.soundStarts) fail('Sync by audio is not available here.');
    const starts = await c.soundStarts(media);
    const plan = planSync(doc, clips, anchorId, new Map(media.map((m, i) => [m.id, starts[i]])));
    for (const body of plan.commands) c.run(body);
    return {
      synced: plan.synced.map((id) => c.clipOut(id)),
      notSynced: [
        ...plan.unmatched.map((id) => ({ id, reason: 'noMatch' as const })),
        ...plan.outside.map((id) => ({ id, reason: 'beforeStart' as const })),
        ...skipped.map((s) => ({ id: s.clipId, reason: s.why })),
      ],
      trimmedFrames: plan.trimmed,
    };
  });

  h.set('cutToBeats', (ref, o) => {
    const { every, beats: from } = opts(o, 'cutToBeats options', ['every', 'beats']);
    const onDrops = every === 'drop';
    if (every !== undefined && !onDrops && (!Number.isInteger(every) || (every as number) < 1 || (every as number) > 64)) fail('every must be a whole number of beats from 1 to 64, or "drop".');
    const doc = c.doc();
    // The clips: a list, one clip, or a track's clips.
    let clips: Clip[];
    if (Array.isArray(ref)) clips = ref.map((r) => c.clipById(r));
    else {
      const id = typeof ref === 'string' ? ref : isObj(ref) && typeof ref.id === 'string' ? ref.id : '';
      const one = doc.clips.find((x) => x.id === id);
      clips = one ? [one] : doc.clips.filter((x) => x.trackId === c.trackByRef(ref).id);
    }
    if (!clips.length) fail('There are no clips to cut.');
    if (new Set(clips.map((x) => x.trackId)).size > 1) fail('Cut the clips of one track at a time.');
    // The markers: of one clip (beats: clip), else every marker on the timeline; drops only with every: "drop".
    const markers = onDrops ? timelineDrops : timelineBeats;
    const beats = markers(from !== undefined ? { ...doc, clips: [c.clipById(from)] } : doc);
    if (!beats.length) fail(onDrops ? 'There are no drop markers yet. Call detectBeats(musicClip), or addDrop(musicClip, at).' : 'There are no beat markers yet. Call detectBeats(musicClip) first.');
    const plan = beatCuts(clips, beats, onDrops ? 1 : ((every as number | undefined) ?? 1));
    let changed = 0;
    for (const p of plan) {
      const now = c.doc().clips.find((x) => x.id === p.id)!;
      const len = now.length ?? now.out - now.in;
      if (p.length !== len) c.run({ type: 'trimClip', clipId: p.id, edge: 'end', delta: p.length - len });
      if (p.start !== now.start) c.run({ type: 'moveClip', clipId: p.id, trackId: now.trackId, start: p.start });
      if (p.length !== len || p.start !== now.start) changed += 1;
    }
    return { cut: changed, clips: plan.map((p) => c.clipOut(p.id)) };
  });

  return h;
}
