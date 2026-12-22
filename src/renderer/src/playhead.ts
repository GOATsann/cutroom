import { useEffect, useRef, useState } from 'react';
import type { PreviewEngine, PreviewState } from './preview/engine';

/**
 * The playhead outside React. While playing, the frame changes 24 to 60 times a
 * second; putting it in the editor's state re-rendered the whole editor (timeline, clips,
 * filmstrips) on every frame. Now the editor's `frame` state follows the playhead only while it
 * is paused (a click, a key, a seek); while playing, the few things that move with it read the
 * engine themselves: the timeline's playhead (moved with a transform), the timecode, and values
 * that change only now and then (which clip is under the playhead), through usePlayheadValue.
 */
export interface PlayheadSource {
  readonly currentFrame: number;
  subscribe(listener: (state: PreviewState) => void): () => void;
}

/**
 * A value worked out from the playhead (for example "the clips under it"), as React state that
 * changes only when the value does: `key` says when two values are the same (default: Object.is).
 * The component re-renders when the key changes, never on frames in between.
 */
export function usePlayheadValue<T>(engine: PlayheadSource | PreviewEngine, select: (frame: number) => T, key: (v: T) => unknown = (v) => v): T {
  const selectRef = useRef(select);
  selectRef.current = select;
  const keyRef = useRef(key);
  keyRef.current = key;
  const [value, setValue] = useState(() => select(engine.currentFrame));
  const last = useRef<{ key: unknown }>({ key: key(value) });
  useEffect(() => {
    const update = (frame: number) => {
      const v = selectRef.current(frame);
      const k = keyRef.current(v);
      if (Object.is(k, last.current.key)) return;
      last.current = { key: k };
      setValue(() => v);
    };
    update(engine.currentFrame);
    return engine.subscribe((s) => update(s.frame));
  }, [engine]);
  // A new `select` (the document changed): work it out again for where the playhead is now.
  useEffect(() => {
    const v = select(engine.currentFrame);
    const k = key(v);
    if (Object.is(k, last.current.key)) return;
    last.current = { key: k };
    setValue(() => v);
  });
  return value;
}
