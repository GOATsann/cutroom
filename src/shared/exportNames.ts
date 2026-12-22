/**
 * Several timelines (the ones checked in the Export dialog): one file per
 * timeline, named after the timeline ("Hook 2.mp4"). A name that is taken (a file already in the folder,
 * or another timeline that cleans to the same name) gets the first free number ("Hook 2 2.mp4"), so it
 * never replaces a file. Pure: the main process passes what is taken.
 */
import { firstFreeName, safeProjectName, UNTITLED } from '../core/projectName';

/** The file name (with ".mp4") for each timeline name, in order. `taken(stem)`: a file with that stem is in the folder. */
export function exportAllNames(timelineNames: readonly string[], taken: (stem: string) => boolean = () => false): string[] {
  const used = new Set<string>();
  return timelineNames.map((name) => {
    const clean = safeProjectName(name) || UNTITLED;
    const stem = firstFreeName(clean, (c) => used.has(c.toLowerCase()) || taken(c));
    used.add(stem.toLowerCase());
    return `${stem}.mp4`;
  });
}

/** The save dialog's file name for one export: the project's name, or the timeline's when the project has several. */
export function exportFileName(projectName: string, timelineName: string | null): string {
  return `${safeProjectName(timelineName ?? projectName) || UNTITLED}.mp4`;
}
