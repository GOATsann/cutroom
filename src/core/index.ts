/**
 * Cutroom timeline core. Pure TypeScript with no UI or Node imports, so the
 * same module can back the editor UI, a scripting API and an MCP server.
 */
export * from './types';
export * from './commands';
export * from './time';
export * from './frame';
export * from './adjust';
export * from './transition';
export * from './textStyle';
export * from './edits';
export * from './ranges';
export * from './keyframes';
export * from './captions';
export * from './captionRules';
export * from './speedCurve';
export { easeIntegral } from './ease';
export * from './audioKit';
export * from './animation';
export * from './timelines';
export * from './slots';
export * from './scope';
export * from './effects';
export * from './matte';
export * from './textAnim';
export * from './transitionFx';
export * from './safeZones';
export * from './safeZoneCheck';
export * from './subjectCheck';
export * from './pacingCheck';
export type { FaceBox } from './faceModel';
export { planSeamlessLoop, checkLoop, type LoopPlan, type LoopCheck } from './seamlessLoop';
export { changeFrameRate, changeSize, convertFrames, fpsLabel } from './projectSettings';
export { clipProblem } from './clipRules';
export { UNTITLED, PROJECT_NAME_MAX, safeProjectName, nameFromFileName, numberedName, nameCandidates, firstFreeName, autoProjectName, isEmptyProject } from './projectName';
export { duplicateToNewTracks } from './recipes';
export { planSync, syncClips, SYNC_MAX_FILES, type SyncPlan, type SyncSkip } from './syncClips';
export { newId } from './ids';
export {
  LIMITS,
  assertWithinLimits,
  ProjectFileError,
  isValidId,
  validateAuthor,
  validateCommand,
  validateProjectFile,
  validateKitExport,
} from './validate';
export { applyCommand, crossfadeOverlap, describeCommand, describeNotes, describeVoidNotes, planCrossfade, planInsertClips, linkOffset, short, VIDEO_ON_AUDIO_TRACK, type ApplyContext, type ApplyNote, type InsertPlan } from './apply';
export {
  Editor,
  checkedApply,
  previewMerge,
  emptyDoc,
  movedPath,
  defaultTracks,
  nextTrackName,
  TRACK_BASE_NAMES,
  type ApplyOptions,
  type EditorOptions,
  type EditorListener,
} from './editor';
export * from './presets';
export * from './templates';
export * from './exportSize';
export { noteSpot, noteRange, notePlace, noteFrame, noteClipIds, spansClips, looseNote, clampSpanning, splitNote, renameNoteClip, nextMarkerName, type NotePlace, type NoteAnchor } from './notes';
