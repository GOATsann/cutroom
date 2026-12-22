import { useEffect, useState } from 'react';
import { animationMedia, newId, placeholderPath, type AnimationPropValue, type Author, type MediaItem } from '../../core';
import type { TaskView } from '../../shared/tasks';
import type { AnimationStatus } from './components/AnimationTools';

/**
 * The editor's side of animation clips and the Tasks panel: the task list from the main
 * process, each placeholder's render status, and the new placeholder an edit makes.
 */

/** Every heavy task, kept up to date from the main process. */
export function useTasks(): TaskView[] {
  const [tasks, setTasks] = useState<TaskView[]>([]);
  useEffect(() => {
    if (!window.cutroom?.tasks) return;
    let live = true;
    void window.cutroom
      .tasks()
      .then((list) => live && setTasks(list))
      .catch(() => undefined);
    const off = window.cutroom.onTasks((list) => setTasks(list));
    return () => {
      live = false;
      off();
    };
  }, []);
  return tasks;
}

/** A placeholder's render as its task says (the newest task for it), or idle when none runs. */
export function animationStatusFrom(tasks: readonly TaskView[], placeholderId: string): AnimationStatus {
  const mine = tasks.filter((t) => t.kind === 'animation' && t.subject === placeholderId).sort((a, b) => b.startedAt - a.startedAt)[0];
  if (!mine || mine.state === 'done') return { state: 'idle', progress: null };
  if (mine.state === 'failed') return { state: 'failed', progress: null, ...(mine.error ? { error: mine.error } : {}) };
  return { state: mine.state, progress: mine.progress };
}

/** The placeholder an Edit animation makes: the recipe with the change, written by `by`. */
export function editedPlaceholder(media: MediaItem, change: { title?: string; frames?: number; props?: Record<string, AnimationPropValue> }, by: Author): MediaItem {
  const recipe = { ...media.animation!.recipe, ...change, by };
  const id = newId('media');
  return animationMedia(recipe, id, placeholderPath(recipe.id, id), true);
}

/** Placeholders whose render is waiting or running but which are no longer in the project (undone, deleted, edited again). */
export function staleRenders(tasks: readonly TaskView[], media: readonly MediaItem[]): string[] {
  const live = new Set(media.filter((m) => m.animation?.placeholder).map((m) => m.id));
  return tasks.filter((t) => t.kind === 'animation' && (t.state === 'waiting' || t.state === 'running') && t.subject && !live.has(t.subject)).map((t) => t.subject!);
}
