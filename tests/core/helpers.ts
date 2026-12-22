import { Editor, PROJECT_SCHEMA, emptyDoc, type Author, type CommandBody, type MediaItem } from '../../src/core';

export const USER: Author = { kind: 'user', name: 'You' };
export const AGENT: Author = { kind: 'agent', name: 'Claude', session: 'sess-1' };

export function media(id: string, durationSec = 10, kind: 'video' | 'audio' = 'video'): MediaItem {
  return {
    id,
    path: `/media/${id}.mp4`,
    name: `${id}.mp4`,
    kind,
    probe: {
      durationSec,
      hasVideo: kind === 'video',
      hasAudio: true,
      width: kind === 'video' ? 1280 : undefined,
      height: kind === 'video' ? 720 : undefined,
      fps: 30,
    },
    proxy: null,
  };
}

function clock() {
  let t = Date.UTC(2026, 0, 1);
  return () => new Date((t += 1000));
}

/** Editor on a document with no tracks, so tests set up exactly what they need. */
export function makeEditor(): Editor {
  const file = { schema: PROJECT_SCHEMA, version: 0, doc: emptyDoc('Test', { defaultTracks: false }), history: [] };
  return new Editor(file, { now: clock() });
}

/** Editor exactly as a new project starts (with the default tracks). */
export function newProjectEditor(): Editor {
  return new Editor(undefined, { now: clock() });
}

/** Apply as the user against the current version. */
export function run(editor: Editor, body: CommandBody, author: Author = USER) {
  return editor.apply(body, { author, baseVersion: editor.version });
}

/** Editor with one 10 s video, a video track V1 and a 300-frame clip c1 at frame 0. */
export function basicEditor(): Editor {
  const ed = makeEditor();
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addTrack', track: { id: 'v1', name: 'V1', kind: 'video' } });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: 'v1', mediaId: 'm1', start: 0, in: 0, out: 300 } });
  return ed;
}
