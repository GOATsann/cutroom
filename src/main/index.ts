import { SttService, setupWords, type SttResult } from './stt/service';
import { SttSetupError, installedBinary, modelReady, modelPath as sttModelPath } from './stt/setup';
import { TranscribeError, cleanRunLeftovers, isLanguage, transcribe as transcribeAudio } from './stt/run';
import { MAX_AI_WORDS } from '../core/captions';
import { AgentSttJobs, STT_JOBS_PER_AGENT, STT_JOBS_TOTAL } from './stt/agentJobs';
import type { SttModelId } from './stt/assets';
import { captionAiEdits, type AiRules } from '../agent/captionAi';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve as resolvePath, sep } from 'node:path';
import {
  BrowserWindow,
  clipboard,
  Menu,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import { projectNameFromPath, type Filmstrip, type MenuAction, type NewProject, type OpenedProject, type ProbeResult, type SaveResult } from '../shared/api';
import { SAVE_WORDS } from '../shared/autosave';
import { cleanFeedback, feedbackLink, feedbackReady, feedbackText } from '../shared/feedback';
import { baseInterval, cleanThumbnailLeftovers, makeThumbnails } from './thumbnails';
import { MAX_ATTACHMENTS, MAX_MESSAGE_BYTES, attachmentBlocks, attachmentBytes, prepareAttachment, savePasted, type AttachmentChip, type PreparedAttachment } from './attachments';
import { THUMB_INTERVALS } from '../shared/thumbs';
import { allowToolOverride, findTool, probeFile, setOwnTools } from './ffprobe';
import { cleanStillCache, isHeifPath, probeMediaFile, readablePath, setStillCacheDir, stillCopyFor } from './heif';
import { FFMPEG_RELEASES, ensureBundledFfmpeg, installedFfmpeg, toolsIn } from './ffmpegBundle';
import {
  MEDIA_EXTENSIONS,
  MediaAccess,
  TrustStore,
  checkProjectMedia,
  displayPath,
  fileIdentity,
  fileStamp,
  resolveMediaFile,
  type ProjectMediaCheck,
} from './mediaAccess';
import { handleMediaProtocol, registerMediaScheme } from './mediaProtocol';
import { APP_INDEX_URL, APP_ORIGIN, appSchemePrivileges, handleAppProtocol } from './appProtocol';
import { readWaveform, type Waveform } from './waveform';
import { CutSoundReader } from './cutSound';
import { cleanProxyLeftovers, isOwnCacheFile, makeReverseProxy, pruneProxies, reverseProxyName } from './reverseProxy';
import { makeRetimeProxy, retimeProxyName, type RetimeRequest } from './retimeProxy';
import { checkRetimeTiming } from '../shared/retime';
import { curveProblem } from '../core/speedCurve';
import { ToneMapUnavailable, hdrInfo, toneMapFor, type ToneMap } from './tonemap';
import { SDR_PREVIEW_CACHE_BYTES, SDR_PREVIEW_NAME, makeSdrPreview, sdrPreviewName, type SdrPreviewResult } from './sdrPreview';
import { SdrPreviewQueue } from './sdrPreviewQueue';
import { findAppleHelper, setAppleHelperPlaces, type AppleHelper } from './appleCopy';
import { enhancedDirIn, registerAudioKitIpc } from './audioKitIpc';
import { setSoundEffectsDir } from './audioKit';
import { SDR_PREVIEW_MAX_WANTED } from '../shared/sdrPreview';
import { JobQueue } from './jobQueue';
import { MAX_PROJECT_BYTES, MEDIA_FOLDER_NAME, PROJECT_EXT, backupPathFor, cleanLeftoverTemps, draftPathFor, parseProject, readProject, writeProject } from './projectFiles';
import { PlaceTakenError, fileStem as fileStemOf, freePlace, moveProject, newProjectPlace, removeEmptyProject, type Moved } from './projectPlace';
import { SettingsStore } from './settingsStore';
import { defaultProjectsRoot, isProjectPath, isTemplatePath } from './projectsFolder';
import { FONT_FILE_EXTENSIONS } from '../shared/settings';
import { buildSrt, captionsAsFile, cleanExportOptions, cleanTextDrawings, exportErrorMessage, srtPathFor, type ExportProgress, type ExportRun, type ExportStarted } from '../shared/export';
import { exportAllNames, exportFileName } from '../shared/exportNames';
import { writeFileAtomic } from './atomicWrite';
import { CommandError, LIMITS, ProjectFileError, UNTITLED, activeTimelineId, timelineData, exportAnimations, framesToSeconds, isEmptyProject, mediaFiles, movedPath, safeProjectName, timelineDuration, validateProjectFile, type CutSoundAsk, type MediaItem, type ProjectFile } from '../core';
import { runExport } from './export/job';
import { RendererHost } from './agentBridge';
import { AgentService } from '../agent/service';
import { startMcpHttpServer, type McpHttpServer } from '../agent/mcpHttp';
import { AgentKeyStore, KEYS_FILE } from '../agent/agentKeys';
import { agentSnippet, cursorStdioSnippet, stdioLaunch } from '../shared/agentSnippets';
import { renderPreview } from '../agent/preview';
import { lookAtFootage } from '../agent/footage';
import { setCutoutLookup } from '../api/session';
import type { ToolEnv } from '../agent/tools';
import { enabledSkills, shippedSkills } from '../agent/skills';
import { skillLine, skillTitle, type SkillRow } from '../shared/skills';
import { clearAppState, loadOrCreateAccess, newToken, readAccess, writeAccess, writeAppState, type AgentAccess } from '../agent/access';
import type { AgentConnection } from '../shared/api';
import { acquireProjectLock, lockPathFor, type ProjectLock } from '../agent/projectLock';
import { ChatManager, errorHelp, type AgentSdk } from '../agent/chat';
import { creditsText, readCredits, safeHttpsFetch, type FetchLike } from '../agent/download';
import { MOCK_MODELS, createMockSdk, type MockCall } from '../agent/chatMock';
import { ChatModelCatalog, readModelsWithSdk } from '../agent/chatModels';
import { ApiKeyStore, safeStorageCrypt, type KeyCrypt } from './apiKeyStore';
import { chatSetupState, envHasCredentials, type ChatSetup } from '../shared/chatSetup';
import { sdkWithApiKey } from '../agent/apiKeyEnv';
import { CHAT_BUSY, CHAT_MODES, resumeCommand, type ChatEvent, type ChatMode } from '../shared/chat';
import { LocalFfmpegTarget } from './export/target';
import { pickSdrEncoder } from './export/sdrEncoder';
import { trimCopies } from './export/hdrCopies';
import { TaskRegistry } from './tasks';
import { TaskHooks } from './taskHooks';
import { animSchemePrivileges } from './animation/protocol';
import { setUpAnimations, type AnimationSetup } from './animation/setup';
import { TEMPLATE_EXT, TemplateStore, templateThumbArgs } from './templates';
import { importAllowed } from '../agent/fileHost';
import { spawnGuarded } from './guardedSpawn';
import type { TemplateHost } from '../api/templateApi';
import { registerHomeIpc, type HomeService } from './homeIpc';
import { agentRows } from './homeList';
import { cutoutSchemePrivileges } from './cutout/protocol';
import { setUpCutouts } from './cutout/setup';
import { setUpMachines } from './machines/setup';
import type { MachineService } from './machines/service';
import { RoutedExportTarget, captionsRoute } from './machines/hooks';
import { agentMachines } from './machines/agent';
import type { MachinesAccess } from '../agent/machineTools';
import type { CutoutManager } from './cutout/manager';
import { subjectSchemePrivileges } from './subject/protocol';
import { setUpSubjectCheck } from './subject/setup';
import type { SubjectService } from './subject/service';
import { UpdateChecker, updateSource, type FetchFn } from './updates';
import { UPDATE_ENDPOINT, updateArch, updateOs } from '../shared/updates';

/** Running from source (`npm run dev`): dev server, dev tools. Never true in a packaged app. */
const devServerUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
const isDev = Boolean(devServerUrl);

/** What the clipboard IPC accepts: a timecode such as 00:01:02:03, 00:01:02;03 or 00:01:02.500. */
export const TIMECODE_RE = /^\d{1,3}:\d{2}:\d{2}[:;.]\d{2,3}$/;

/** The product name everywhere Electron would otherwise say "Electron" (menu, About panel, dock). */
export const PRODUCT_NAME = 'Cutroom';
app.setName(PRODUCT_NAME);
// Settings and trust stay in the same folder as before the rename (it was named after
// the package, "cutroom"), so nothing is lost on case-sensitive file systems.
app.setPath('userData', join(app.getPath('appData'), 'cutroom'));
/**
 * Cutroom's icon files (made from resources/brand/cutroom-mark.svg by scripts/make-icons.mjs): a
 * release's resources/icons, else the checkout's resources/icons.
 */
function iconFile(name: string): string | undefined {
  return [join(process.resourcesPath, 'icons', name), join(app.getAppPath(), 'resources', 'icons', name), resolvePath(__dirname, '..', '..', 'resources', 'icons', name)].find((p) => existsSync(p));
}
/** The window's icon on Windows and Linux (macOS takes the app bundle's). */
const windowIcon = process.platform === 'win32' ? iconFile('cutroom.ico') : process.platform === 'linux' ? iconFile(join('linux', '512x512.png')) : undefined;
app.setAboutPanelOptions({
  applicationName: PRODUCT_NAME,
  applicationVersion: app.getVersion(),
  credits: 'An open-source video editor you share with an AI agent.',
  // Windows and Linux show this picture; macOS shows the app's own icon.
  ...(process.platform !== 'darwin' ? { iconPath: iconFile(join('linux', '256x256.png')) } : {}),
});


// Tests run with their own data folder so they never touch (or depend on) yours.
if (!app.isPackaged && process.env.CUTROOM_USER_DATA) app.setPath('userData', process.env.CUTROOM_USER_DATA);
/**
 * Never without Chromium's sandbox (release packaging): on Linux a launcher can add --no-sandbox
 * (electron-builder's AppImage launcher does where user namespaces are refused, Ubuntu 23.10 and
 * later, unless Cutroom's AppArmor profile is installed). A release then explains how to fix it and
 * quits, unless the person chose to run without it (CUTROOM_NO_SANDBOX=1; docs/INSTALL.md).
 */
const sandboxRefused = app.isPackaged && process.platform === 'linux' && app.commandLine.hasSwitch('no-sandbox') && process.env.CUTROOM_NO_SANDBOX !== '1';
if (sandboxRefused) {
  console.error("[cutroom] Started with --no-sandbox: Cutroom does not run without Chromium's sandbox (CUTROOM_NO_SANDBOX=1 overrides; docs/INSTALL.md).");
  void app.whenReady().then(() => {
    dialog.showErrorBox(
      "Cutroom can't use its sandbox here",
      [
        'This computer does not let Cutroom start Chromium\'s sandbox, and Cutroom does not run without it.',
        '',
        process.env.APPIMAGE
          ? "For the AppImage, install Cutroom's AppArmor profile once (the file cutroom-appimage.apparmor from the same release):\n  sudo cp cutroom-appimage.apparmor /etc/apparmor.d/cutroom-appimage\n  sudo apparmor_parser --replace /etc/apparmor.d/cutroom-appimage\nOr install the .deb, which sets the sandbox up by itself."
          : 'Reinstall the .deb, which sets the sandbox up (its helper /opt/Cutroom/chrome-sandbox owned by root with mode 4755, and an AppArmor profile).',
        '',
        'To start without the sandbox anyway, at your own risk, set CUTROOM_NO_SANDBOX=1.',
      ].join('\n'),
    );
    app.exit(1);
  });
}
/**
 * One Cutroom per data folder (Electron's single-instance pattern). A second copy (a
 * double-clicked .cutroom on Windows or Linux) hands its file to the running one through
 * "second-instance" and exits at once: it registers nothing and runs no startup work or
 * cleanup, so it can never touch the running app's files.
 */
const singleInstance = !sandboxRefused && app.requestSingleInstanceLock();
if (!singleInstance && !sandboxRefused) app.exit(0);
// Test runs open their window without taking keyboard focus, so typing in other
// apps never lands in a test. Real users (packaged, or no flag) get normal focus.
const openInactive = !app.isPackaged && process.env.CUTROOM_TEST_INACTIVE === '1';
// Tool path overrides (CUTROOM_FFPROBE) only when running unpacked.
allowToolOverride(!app.isPackaged);

registerMediaScheme([appSchemePrivileges(), animSchemePrivileges(), cutoutSchemePrivileges(), subjectSchemePrivileges()]);

let mainWindow: BrowserWindow | null = null;
/** The update check (src/main/updates.ts). */
let updates: UpdateChecker | null = null;
/** The page's latest changes are not on disk yet (it tells us): closing the window saves them first. */
let windowUnsaved = false;
/** The window may close now: its changes are saved, or you chose to close without them. */
let allowClose = false;
/** The page was asked to save before the window closes, and has not answered yet. */
let closeFlush: NodeJS.Timeout | null = null;
/** How long the page has to save before closing (a big project on a slow disk takes a second or two). */
const CLOSE_FLUSH_MS = 20_000;

/**
 * The project saves itself, so closing and quitting never ask "Save changes?".
 * Only when the latest changes could NOT be saved (a read-only folder, a full disk) does closing
 * ask, because closing then would lose them: save them somewhere else, close without them, or
 * cancel. Test runs (unpackaged, inactive window) answer with __cutroomUnsavedAnswer when a test
 * sets it, else "Don't save", so teardown never hangs on a native dialog; they count the
 * questions in __cutroomUnsavedPrompts. Real users always get the dialog.
 */
export const UNSAVED_CLOSE_PROMPT = {
  message: (name: string) => `Your latest changes to "${name}" aren't saved.`,
  buttons: ['Save somewhere else…', "Don't save", 'Cancel'],
} as const;

/**
 * The native question before the chat gets all files and tools (the page can't turn it on by
 * itself). Test runs answer with __cutroomFullAccessAnswer (0: Turn on; anything else: Cancel).
 */
/** A project folder with its own Claude Code settings, before All files and tools loads them. */
export const PROJECT_TRUST_PROMPT = {
  message: 'This project folder has its own Claude Code settings, which can run commands. Trust it?',
  detail: (dir: string, files: string[]) => `${dir} has ${files.join(', ')}. Trust it only if you know where it came from. Without trust, Claude works there without them. Settings > Privacy and files > Forget trusted files takes it back.`,
  buttons: ['Trust', 'Not now'],
} as const;

/** Bypass permissions, once per install (Claude Code warns the same way). Test runs answer with __cutroomBypassAnswer. */
export const BYPASS_PROMPT = {
  message: 'Let Claude act without asking?',
  detail: 'In Bypass permissions, Claude runs commands, changes files and uses every tool without asking you, also outside the project folder. Use it only in a folder you can afford to lose, such as a copy. You are asked this once.',
  buttons: ['Use Bypass permissions', 'Cancel'],
} as const;

export const FULL_ACCESS_PROMPT = {
  message: 'Give Claude all files and tools?',
  detail: 'In the chat, Claude can then use everything Claude Code can: terminal commands, files, and your own skills, MCP servers and CLAUDE.md, working in the project folder. Permissions work exactly as in Claude Code. You can turn it off in Settings.',
  buttons: ['Turn on', 'Cancel'],
} as const;
async function askUnsavedClose(reason: string): Promise<0 | 1 | 2> {
  const name = displayPath(currentProjectPath ? projectNameFromPath(currentProjectPath) : 'Untitled');
  if (openInactive) {
    const g = globalThis as { __cutroomUnsavedAnswer?: number; __cutroomUnsavedPrompts?: string[] };
    g.__cutroomUnsavedPrompts = [...(g.__cutroomUnsavedPrompts ?? []), reason];
    const a = g.__cutroomUnsavedAnswer ?? 1;
    return a === 0 || a === 2 ? a : 1;
  }
  const ask: Electron.MessageBoxOptions = { type: 'warning', message: UNSAVED_CLOSE_PROMPT.message(name), detail: reason, buttons: [...UNSAVED_CLOSE_PROMPT.buttons], defaultId: 0, cancelId: 2 };
  const { response } = mainWindow ? await dialog.showMessageBox(mainWindow, ask) : await dialog.showMessageBox(ask);
  return response === 0 || response === 2 ? response : 1;
}

/** Close the window now (and quit, when a quit asked for it). */
function closeNow(): void {
  if (closeFlush) clearTimeout(closeFlush);
  closeFlush = null;
  allowClose = true;
  if (quitAfterClose) app.quit();
  else mainWindow?.close();
}

/** The close or quit is called off (you chose Cancel). */
function closeCancelled(): void {
  if (closeFlush) clearTimeout(closeFlush);
  closeFlush = null;
  quitAfterClose = false;
  quitCancelled();
}

/** What to do with an answer to the unsaved question; 0 (save somewhere else) is the page's to do. */
function unsavedAnswer(answer: 0 | 1 | 2): void {
  if (answer === 1) closeNow();
  else if (answer === 2) closeCancelled();
}

/** Cmd+Q was pressed (the windows close next, and may ask first). */
let quitRequested = false;
/** More to reset when a quit is called off (set where the quit's job stop lives). */
let onQuitCancelled: () => void = () => undefined;
/**
 * A quit was called off (Cancel at the save question, or Keep exporting): forget it, so the next
 * quit starts over: it asks again and stops background jobs again (a quit
 * cancelled at the save question left its flags set, and the next quit left a half-written export).
 */
function quitCancelled(): void {
  quitRequested = false;
  onQuitCancelled();
}

/** The running export, for the close and quit question (set where exports start). */
let exportGuard: { running(): boolean; cancel(): void } = { running: () => false, cancel: () => undefined };
/** "Quit" was answered while an export ran: it is being cancelled, so the close or quit goes on. */
let exportStopAllowed = false;
/** The question, in plain words. */
export const EXPORT_RUNNING_PROMPT = {
  quit: 'An export is still running. Quit and cancel it?',
  close: 'An export is still running. Close and cancel it?',
  keep: 'Keep exporting',
} as const;

/**
 * An export runs in the background while its dialog is closed, so closing the window or quitting
 * asks first, as unsaved changes do. "Quit" (or "Close") cancels the export and goes on; "Keep
 * exporting" leaves everything as it was. Test runs (unpackaged, inactive window) answer with
 * __cutroomExportAnswer when a test sets it (0: quit, 1: keep exporting) and "Quit" otherwise, so
 * test teardown never hangs on a native dialog; real users always get the dialog.
 */
let exportAsking = false;
async function confirmStopExport(quitting: boolean): Promise<boolean> {
  // A second Cmd+Q or close while the question shows is the same question: no second dialog.
  if (exportAsking) return false;
  exportAsking = true;
  try {
    return await askStopExport(quitting);
  } finally {
    exportAsking = false;
  }
}
async function askStopExport(quitting: boolean): Promise<boolean> {
  const message = quitting ? EXPORT_RUNNING_PROMPT.quit : EXPORT_RUNNING_PROMPT.close;
  let response: number;
  if (openInactive) {
    const g = globalThis as { __cutroomExportAnswer?: number; __cutroomExportPrompts?: string[] };
    g.__cutroomExportPrompts = [...(g.__cutroomExportPrompts ?? []), message];
    response = g.__cutroomExportAnswer ?? 0;
  } else {
    const ask: Electron.MessageBoxOptions = { type: 'warning', message, buttons: [quitting ? 'Quit' : 'Close', EXPORT_RUNNING_PROMPT.keep], defaultId: 1, cancelId: 1 };
    response = (await (mainWindow ? dialog.showMessageBox(mainWindow, ask) : dialog.showMessageBox(ask))).response;
  }
  if (response !== 0 || !exportGuard.running()) return response === 0;
  exportStopAllowed = true;
  exportGuard.cancel();
  return true;
}
/** A quit is waiting for the window to save and close. */
let quitAfterClose = false;
/** The project file being edited. Set only by this process (its own dialogs, a new project's place, a rename). */
let currentProjectPath: string | null = null;
/** The lock on the open project file (one writer: this app, while it is open here). */
let currentLock: ProjectLock | null = null;
/**
 * The open project, as autosave knows it. `token` is new for every project the
 * window opens or starts: a save carrying another token is for a project that is gone, and is
 * dropped. `placedName` is the name the file was last placed under: when the name in a save
 * differs, the file (and its own folder) is renamed first. `fresh`: a new project whose file the
 * first save makes. `madeHere`: Cutroom made this project in this session. `copied`: a copy of it
 * was saved. `removable`: closing it moves it to the Trash, because it is a project made in this
 * session that never had anything in it (still named by Cutroom, no History, no copy saved).
 * `ours`: Cutroom made this file (a new project, Save somewhere else) or saved it before, so its
 * folder's media opens without asking; autosaving a project made elsewhere never trusts its folder.
 */
interface OpenProjectState {
  token: string;
  placedName: string | null;
  fresh: boolean;
  madeHere: boolean;
  copied: boolean;
  removable: boolean;
  ours: boolean;
}
const NO_PROJECT: OpenProjectState = { token: '', placedName: null, fresh: false, madeHere: false, copied: false, removable: false, ours: false };
let here: OpenProjectState = { ...NO_PROJECT };

/** A project made in this session that never had anything in it (see `removable`). */
function neverUsed(file: ProjectFile): boolean {
  return here.madeHere && !here.copied && file.history.length === 0 && Boolean(file.doc.settings.autoName) && isEmptyProject(file.doc);
}

/** The project file as this window last read or wrote it (mtime, size and version). */
let diskState: { path: string; mtimeMs: number; size: number; version: number } | null = null;

async function rememberDisk(path: string, version?: number): Promise<void> {
  const st = await stat(path).catch(() => null);
  if (!st) return;
  let v = version;
  if (v === undefined) v = (await readProject(path).catch(() => null))?.file.version ?? -1;
  diskState = { path, mtimeMs: st.mtimeMs, size: st.size, version: v };
}

/** Another program changed the project file since this window read or wrote it. */
class DiskChangedError extends Error {}
/** The project file (or its folder) was moved or deleted while it was open. */
class FileMovedError extends Error {}

/**
 * Refuse to save over a project file that changed on disk since this window read or wrote it, and
 * never make a moved or deleted one again (that is a problem to show, with
 * Save as a new file, not something to hide by writing it back where it was).
 */
async function checkDiskUnchanged(path: string): Promise<void> {
  if (!diskState || diskState.path !== path) return;
  const st = await stat(path).catch(() => null);
  if (!st) throw new FileMovedError('The project file was moved or deleted.');
  const changed = st.mtimeMs !== diskState.mtimeMs || st.size !== diskState.size || ((await readProject(path).catch(() => null))?.file.version ?? diskState.version) !== diskState.version;
  if (changed) throw new DiskChangedError('Another program changed this project file since Cutroom opened or saved it.');
}

/** Take a project file's lock; a folder Cutroom cannot write a lock into (read-only) still opens, another writer does not. */
async function lockProject(path: string): Promise<ProjectLock | null> {
  try {
    return await acquireProjectLock(await realpath(path).catch(() => path), 5000);
  } catch (e) {
    if (e instanceof CommandError && !(e as NodeJS.ErrnoException).code) throw new CommandError(SAVE_WORDS.otherWindow);
    if (!(e instanceof Error) || !/EACCES|EPERM|EROFS|ENOENT/.test(String((e as NodeJS.ErrnoException).code ?? ''))) throw e;
    return null;
  }
}

/** Tests read which project the main process thinks is open (unpackaged runs only). */
function showPathToTests(path: string | null): void {
  if (!app.isPackaged) (globalThis as { __cutroomProjectPath?: string | null }).__cutroomProjectPath = path;
}

/**
 * Switch the project this window edits. Takes the new file's lock (waiting a
 * moment for a headless write to finish), gives up the old one, and tells
 * agents and headless servers. Agent jobs for the old project stop, except when
 * the project stays the same and only gets a file (`keepAgents`: a new project's
 * first save, or saving it somewhere else).
 */
async function setCurrentProject(path: string | null, options: { keepAgents?: boolean; lock?: ProjectLock | null } = {}): Promise<void> {
  const same = path !== null && currentProjectPath !== null && (await realpath(path).catch(() => path)) === (await realpath(currentProjectPath).catch(() => currentProjectPath));
  if (same) {
    currentProjectPath = path;
    return;
  }
  // (A lock taken already, when the file was read before the switch.)
  const lock = options.lock !== undefined ? options.lock : path ? await lockProject(path) : null;
  const old = currentLock;
  const leaving = !options.keepAgents && (currentProjectPath !== null || path === null);
  currentLock = lock;
  currentProjectPath = path;
  showPathToTests(path);
  await old?.release().catch(() => undefined);
  // Filmstrips asked for by the project that closed are not needed any more.
  if (leaving) cancelFilmstrips();
  if (!options.keepAgents) await agentService?.endAll().catch(() => undefined);
  await publishAppState();
}

/** The project being closed, with its lock, which it keeps until it is removed (or not). */
interface Leaving {
  path: string | null;
  removable: boolean;
  expect: { mtimeMs: number; size: number } | null;
  lock: ProjectLock | null;
}
/** Take the open project out of the window's hands, keeping its lock for retireProject. */
function detachProject(): Leaving {
  // Renders belong to the project that is closing (their placeholders stay in its file); so do their rows.
  animations?.renders.cancelAll();
  tasks.clear('animation');
  // Remove background's jobs belong to the project too (made cut-outs stay on disk and come back at once).
  cutouts?.stopAll();
  subjects?.stop();
  cutSound.stop();
  const d: Leaving = {
    path: currentProjectPath,
    removable: here.removable,
    expect: diskState && diskState.path === currentProjectPath ? { mtimeMs: diskState.mtimeMs, size: diskState.size } : null,
    lock: currentLock,
  };
  currentLock = null;
  return d;
}

/** Move to the Trash (test runs: into the test's own folder, never your Trash). */
async function trashItem(p: string): Promise<void> {
  const testTrash = !app.isPackaged ? process.env.CUTROOM_TEST_TRASH : undefined;
  if (testTrash) {
    await mkdir(testTrash, { recursive: true });
    await rename(p, join(testTrash, `${Date.now()}-${basename(p)}`));
    return;
  }
  await shell.trashItem(p);
}

/**
 * A project is closed (another opened, a new one started, the window closed): a new project that
 * never had anything in it goes to the Trash (see removeEmptyProject), with what was trusted for
 * it alone. The lock is held until that is done, then given up.
 */
async function retireProject(d: Leaving): Promise<void> {
  try {
    if (!d.path || !d.removable) return;
    const real = await realpath(d.path).catch(() => d.path!);
    const realDir = dirname(real);
    const gone = await removeEmptyProject(d.path, projectsRoot(), d.expect, trashItem).catch(() => [] as string[]);
    if (gone.length) await trust.forgetProject(real, gone.includes(dirname(d.path)) ? realDir : null).catch(() => undefined);
  } finally {
    await d.lock?.release().catch(() => undefined);
  }
}

/** Start a new project: the one open is closed (and removed if never used); the new one gets its file with its first save. */
async function startNewProject(): Promise<NewProject> {
  const old = detachProject();
  here = { ...NO_PROJECT };
  await setCurrentProject(null);
  diskState = null;
  await retireProject(old);
  // A new project starts with a new chat.
  await chat?.openProject(null).catch(() => undefined);
  const place = await newProjectPlace(projectsRoot());
  here = { ...NO_PROJECT, token: newToken(), fresh: true, madeHere: true, ours: true };
  return { token: here.token, name: place.name };
}

/** Why a save failed, in words a person can act on. */
function saveProblem(e: unknown): Extract<SaveResult, { ok: false }> {
  const code = String((e as NodeJS.ErrnoException)?.code ?? '');
  if (e instanceof DiskChangedError) return { ok: false, problem: 'changed', message: SAVE_WORDS.changed };
  if (e instanceof FileMovedError || (code === 'ENOENT' && currentProjectPath && diskState)) return { ok: false, problem: 'moved', message: SAVE_WORDS.moved };
  if (['EACCES', 'EPERM', 'EROFS'].includes(code)) return { ok: false, problem: 'readonly', message: SAVE_WORDS.readonly };
  if (['ENOSPC', 'EDQUOT'].includes(code)) return { ok: false, problem: 'full', message: SAVE_WORDS.full };
  const why = e instanceof Error ? e.message : String(e);
  return { ok: false, problem: 'other', message: `${SAVE_WORDS.other} ${why.replace(/\.$/, '')}.` };
}

const access = new MediaAccess();
/** The Tasks panel: every heavy job, sent to the page as it changes (src/main/tasks.ts). */
const tasks = new TaskRegistry({ onChange: (list) => mainWindow?.webContents.send('tasks:update', list) });
const taskHooks = new TaskHooks(tasks);
/** Animation renders (src/main/animation/): set up once the app is ready. */
let animations: AnimationSetup | null = null;
/** Remove background: its jobs and the made cut-outs (src/main/cutout/). */
let cutouts: CutoutManager | null = null;
/** Render machines (src/main/machines/): other computers that run heavy jobs over SSH. */
let machines: MachineService | null = null;
/** The "covers the subject" check: faces under text, found in the background (src/main/subject/). */
let subjects: SubjectService | null = null;
/** The audioPop check's sound reader: the few ms either side of hard sound cuts (granted paths only). */
const cutSound = new CutSoundReader({
  resolve: async (path) => {
    const real = await access.check(path);
    return real ? { real, stamp: await fileStamp(real).catch(() => '') } : null;
  },
});
/** All background ffmpeg work: at most two jobs at a time. */
const ffmpegJobs = new JobQueue(2);
/** Filmstrips have a queue of their own, one at a time, so they never hold up exports or previews. */
const thumbQueue = new JobQueue(1);
/** First pictures of files (one frame each): never wait behind a long filmstrip pass. */
const posterQueue = new JobQueue(1);
/** The preview's SDR copies of HDR files (src/main/sdrPreviewQueue.ts): one copy at a time; set up when the app is ready. */
let sdrPreviews: { cancelAll(): void } | null = null;
/** Free disk space a copy always leaves, and the least room worth starting a copy with. */
const SDR_FREE_MARGIN = 512 * 1024 ** 2;
const SDR_MIN_BUDGET = 64 * 1024 ** 2;
/** Copies made or used this session (never pruned while it runs) and their total size. */
const sdrSessionFiles = new Set<string>();
let sdrSessionBytes = 0;
interface FilmstripJob {
  promise: Promise<Filmstrip | null>;
  cancel(): void;
  settled: boolean;
}
const filmstrips = new Map<string, FilmstripJob>();
/** Stop every filmstrip job (the project closed, or the app quits). */
function cancelFilmstrips(): void {
  for (const j of filmstrips.values()) if (!j.settled) j.cancel();
  filmstrips.clear();
}
let trust: TrustStore;
let settings: SettingsStore;
/** Home: the projects list, its thumbnails, Rename, Duplicate and Move to Trash. */
let homeService: HomeService | null = null;
/** A ticket the page opens a project with (project:open), for a path this process chose. Set by registerIpc. */
let pickTicket: (path: string) => string = () => '';

/**
 * Where new projects are saved: the folder chosen in Settings, else "Cutroom" in the user's
 * Movies folder (app.getPath('videos'): ~/Movies on macOS, Videos on Windows and Linux).
 */
function projectsRoot(): string {
  // (Test runs point this at their own scratch folder, so they never touch your Movies folder.)
  return settings?.get?.().projectsFolder ?? (!app.isPackaged ? process.env.CUTROOM_PROJECTS_DIR : undefined) ?? defaultProjectsRoot((name) => app.getPath(name));
}

/** Templates: a "Templates" folder in the save folder (src/main/templates.ts). */
const templateStore = new TemplateStore({ projectsRoot: () => projectsRoot(), trash: (p) => trashItem(p), still: (source, seconds, image, out) => templateStill(source, seconds, image, out), example: templateExample });

/** A slot's example: a light copy of the part a template shows (retimeProxy.ts at normal speed; HDR footage comes out SDR like every preview copy). */
async function templateExample(source: string, from: number, to: number, fps: number, sound: boolean, out: string): Promise<MediaItem['probe'] | null> {
  const stamp = await fileStamp(source).catch(() => '');
  const hdr = await hdrInfo(source, stamp).catch(() => null);
  const toneMap = hdr ? await toneMapFor(source, stamp).catch(() => null) : null;
  if (hdr && !toneMap) return null;
  const made = await ffmpegJobs.add((signal) => makeRetimeProxy({ path: source, stamp, timing: { in: from, out: to, length: to - from }, fps, sound, picture: true, shortSide: 720, ...(toneMap ? { toneMap: { path: toneMap.path, key: toneMap.key } } : {}) }, dirname(out), signal), null).promise;
  if (!made) return null;
  await rename(made, out);
  const probe = await probeMediaFile(out);
  return (probe.ok && probe.probe) || null;
}

/** One small JPEG of a template's first picture (ffmpeg, under the watchdog, 15 s at most). */
async function templateStill(source: string, seconds: number, image: boolean, out: string): Promise<boolean> {
  const ffmpeg = findTool('ffmpeg');
  if (!ffmpeg) return false;
  // A HEIC / HEIF photo: its display copy (heif.ts).
  const still = await readablePath(source).catch(() => null);
  if (!still) return false;
  return new Promise<boolean>((resolve) => {
    const g = spawnGuarded(ffmpeg, templateThumbArgs(still, seconds, image, out), '');
    const timer = setTimeout(() => g.stop(), 15_000);
    g.child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    g.child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** The folder a project's place is worked out in: the Templates folder for a template (so a rename renames its folder), else the save folder. */
async function placeRoot(path: string | null): Promise<string> {
  return path && (await templateStore.isTemplatePath(path)) ? templateStore.root : projectsRoot();
}

/** Window ground colour (the --desk token) for the current theme, shown before the page paints. */
function deskColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#0c0c0d' : '#e4e4e6';
}

/** The built editor page's folder, served on app://cutroom/. */
const rendererDir = join(__dirname, '../renderer');

/** IPC is only accepted from our own page in the main frame. */
function trustedSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || !mainWindow || event.sender !== mainWindow.webContents || frame !== mainWindow.webContents.mainFrame) {
    return false;
  }
  const url = frame.url;
  if (devServerUrl) return url.startsWith(devServerUrl);
  return url === APP_INDEX_URL;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: deskColor(),
    title: PRODUCT_NAME,
    ...(windowIcon ? { icon: windowIcon } : {}),
    show: false,
    // The page draws its own 40px titlebar; macOS keeps its traffic lights inset in it.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 13 } }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: isDev,
    },
  });
  mainWindow.once('ready-to-show', () => (openInactive ? mainWindow?.showInactive() : mainWindow?.show()));
  // The page's titlebar leaves room for the macOS window buttons only while they show (not in full screen).
  const sendWindowState = () => mainWindow?.webContents.send('window-state', windowState());
  mainWindow.on('enter-full-screen', sendWindowState);
  mainWindow.on('leave-full-screen', sendWindowState);
  // The screen the window is on may change (dragged to another screen, a screen's profile changed):
  // the preview's looks follow its colours (src/shared/displayColor.ts).
  mainWindow.on('moved', sendWindowState);
  screen.on('display-metrics-changed', sendWindowState);
  mainWindow.once('closed', () => screen.removeListener('display-metrics-changed', sendWindowState));
  // The project saves itself: closing first asks the page to write what is not on
  // disk yet, then closes. Nothing is asked unless that write fails (see askUnsavedClose).
  windowUnsaved = false;
  allowClose = false;
  startAnswered = false;
  exportStopAllowed = false;
  if (closeFlush) clearTimeout(closeFlush);
  closeFlush = null;
  mainWindow.on('close', (event) => {
    // An export still running: ask first (closing the window quits, except on macOS).
    if (exportGuard.running() && !exportStopAllowed) {
      event.preventDefault();
      const quitting = quitRequested || process.platform !== 'darwin';
      void confirmStopExport(quitting).then((stop) => {
        if (!stop) {
          quitCancelled();
          return;
        }
        if (quitRequested) app.quit();
        else mainWindow?.close();
      });
      return;
    }
    if (!windowUnsaved || allowClose) return;
    event.preventDefault();
    // Already waiting for the page to save: this close is the same one.
    if (closeFlush) return;
    quitAfterClose = quitRequested;
    quitRequested = false;
    mainWindow?.webContents.send('menu', 'flushAndClose');
    // A page that never answers (it hung) still lets you decide.
    closeFlush = setTimeout(() => {
      closeFlush = null;
      void askUnsavedClose("Cutroom's window did not answer in time, so its latest changes may not be on disk.").then((a) => (a === 0 ? closeCancelled() : unsavedAnswer(a)));
    }, CLOSE_FLUSH_MS);
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    menuReady = false;
    if (closeFlush) clearTimeout(closeFlush);
    closeFlush = null;
    dropAllAttachments();
    // Transcriptions for the page or its agents stop with the window.
    for (const a of sttJobs.values()) a.abort();
    endAgentStt(null);
    // On macOS the app keeps running without a window. The project closed with the
    // window: forget its path (a new window starts a new project), give up its lock,
    // tell headless servers it is no longer open here, stop agent work on it, and
    // remove it if it has nothing in it. A quit waits for this (stopAgents).
    closingProject = closeProjectForAgents();
    // Elsewhere closing the editor quits, as window-all-closed does; a hidden helper page (the face
    // check's, a cut-out or an animation render) is a window too and would keep the app running.
    if (process.platform !== 'darwin') app.quit();
  });

  // The editor never opens other windows, navigates, redirects or loads frames.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Right-click on highlighted text or in a text field: the usual Copy and Paste menu.
  mainWindow.webContents.on('context-menu', (_event, p) => {
    const items: Electron.MenuItemConstructorOptions[] = p.isEditable ? [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }] : p.selectionText.trim() ? [{ role: 'copy' }] : [];
    if (items.length && mainWindow) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-frame-navigate', (event) => {
    // The first load of our own page is the only navigation allowed.
    if (!event.isMainFrame || mainWindow?.webContents.getURL()) event.preventDefault();
  });
  mainWindow.webContents.on('will-redirect', (event) => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  if (devServerUrl) void mainWindow.loadURL(devServerUrl);
  else void mainWindow.loadURL(APP_INDEX_URL);
}

function send(action: MenuAction): void {
  mainWindow?.webContents.send('menu', action);
}

/**
 * A project opened from outside: a double-click in the Finder (macOS "open-file"), or
 * a path on the command line (how Windows and Linux pass a double-clicked file). The
 * page is asked to open it as if you chose Open (the open project's changes are written
 * first); the Open handler then uses this path instead of showing its dialog.
 */
/** A project path from outside: absolute (resolved against the sender's folder) and existing. */
function outsideProject(args: readonly string[], cwd: string): string | null {
  for (const a of args) {
    if (!isProjectPath(a)) continue;
    const p = resolvePath(cwd, a);
    if (isAbsolute(p) && existsSync(p)) return p;
  }
  return null;
}
/**
 * The page is asked to open it with its own action ("openPending"): the open project's changes
 * are written first, and only that request may use this path; cancelling drops it.
 */
let pendingOpen: string | null = outsideProject(process.argv.slice(1), process.cwd());
/** A shared template double-clicked (.cutroom-template): imported, after a question, once the page has started. */
function outsideTemplate(args: readonly string[], cwd: string): string | null {
  for (const a of args) {
    if (!isTemplatePath(a)) continue;
    const p = resolvePath(cwd, a);
    if (isAbsolute(p) && existsSync(p)) return p;
  }
  return null;
}
let pendingTemplate: string | null = outsideTemplate(process.argv.slice(1), process.cwd());
let menuReady = false;
/** The window's page asked how to start (project:start): later hand-overs go through "openPending". */
let startAnswered = false;
/** What the page needs to know about its window: full screen or not, and the colours of the screen it is on. */
function windowState(): { fullScreen: boolean; colorSpace: string } {
  const on = mainWindow && !mainWindow.isDestroyed() ? screen.getDisplayMatching(mainWindow.getBounds()) : screen.getPrimaryDisplay();
  return { fullScreen: Boolean(mainWindow?.isFullScreen()), colorSpace: String(on.colorSpace ?? '') };
}
const handOver = (path: string | null) => {
  if (!path) return;
  pendingOpen = path;
  if (menuReady && startAnswered) send('openPending');
  else if (app.isReady() && !mainWindow) createWindow();
};
/** A template from outside: imported now when the page has started, else when it does (project:start). */
function templateHandOver(path: string | null): void {
  if (!path) return;
  pendingTemplate = path;
  if (startAnswered) void importPendingTemplate();
  else if (app.isReady() && BrowserWindow.getAllWindows().length === 0) createWindow();
}
if (singleInstance) {
  // Windows and Linux: a second copy started for a double-clicked file hands it over.
  app.on('second-instance', (_event, argv, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    handOver(outsideProject(argv.slice(1), workingDirectory));
    templateHandOver(outsideTemplate(argv.slice(1), workingDirectory));
  });
  // macOS sends a double-clicked file to the running app.
  app.on('open-file', (event, path) => {
    if (isTemplatePath(path)) {
      event.preventDefault();
      templateHandOver(isAbsolute(path) && existsSync(path) ? path : null);
      return;
    }
    if (!isProjectPath(path)) return;
    event.preventDefault();
    handOver(isAbsolute(path) && existsSync(path) ? path : null);
  });
}

/**
 * Shortcuts are handled in the page (so they work the same everywhere and can
 * skip text fields); the menu only shows them.
 */
function item(label: string, accelerator: string, action: MenuAction): MenuItemConstructorOptions {
  return { label, ...(accelerator ? { accelerator, registerAccelerator: false } : {}), click: () => send(action) };
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const view: MenuItemConstructorOptions[] = [{ role: 'togglefullscreen' }];
  if (isDev) view.unshift({ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' });
  const settingsItem = item(isMac ? 'Settings…' : 'Settings', 'CmdOrCtrl+,', 'settings');
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            // macOS shows the bundle's name in bold here; a built Cutroom.app (see
            // scripts/app-bundle.mjs) makes that "Cutroom" too.
            label: PRODUCT_NAME,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              settingsItem,
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        item('New Project', 'CmdOrCtrl+N', 'new'),
        item('Open Project…', 'CmdOrCtrl+O', 'open'),
        { type: 'separator' },
        // No Save: the project saves itself. Cmd+S only writes at once (the page handles it).
        item('Rename…', '', 'rename'),
        item('Save a Copy…', 'CmdOrCtrl+Shift+S', 'saveCopy'),
        { type: 'separator' },
        item('Export Video…', 'CmdOrCtrl+E', 'export'),
        { type: 'separator' },
        item('Import Media…', 'CmdOrCtrl+I', 'import'),
        ...(isMac ? [] : [{ type: 'separator' as const }, settingsItem]),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        item('Undo', 'CmdOrCtrl+Z', 'undo'),
        item('Redo', 'CmdOrCtrl+Shift+Z', 'redo'),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    { label: 'View', submenu: view },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Probe files the user chose, and grant the preview access to the ones that are media. */
async function importPaths(paths: string[]): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  const granted: { real: string; id: Awaited<ReturnType<typeof fileIdentity>> }[] = [];
  for (const p of paths.slice(0, 500)) {
    if (typeof p !== 'string') continue;
    const real = await resolveMediaFile(p);
    if (!real) {
      results.push({ path: p, ok: false, name: basename(p), error: `Not a supported media file (${MEDIA_EXTENSIONS.join(', ')}).` });
      continue;
    }
    const result = await probeMediaFile(real);
    // Keep the path the user picked for display and saving; access is keyed by the real path.
    result.path = p;
    result.name = basename(p);
    if (result.ok) {
      access.grant(real);
      granted.push({ real, id: await fileIdentity(real) });
      result.stamp = await fileStamp(real);
    }
    results.push(result);
  }
  // Files you pick yourself are trusted for every project.
  await trust.addFiles(granted, null).catch(() => undefined);
  return results;
}

/**
 * Decide which of an opened project's media can be read without asking:
 * files in its media/ folder, files elsewhere in its folder when Cutroom saved
 * this project or you trusted the folder, and files you trusted before (same
 * file identity). Everything else is listed for one prompt.
 */
async function sortProjectMedia(projectPath: string, checks: ProjectMediaCheck[]) {
  const realProject = await realpath(projectPath).catch(() => projectPath);
  const realDir = dirname(realProject);
  const folderOk = trust.isSavedProject(realProject) || trust.hasFolder(realDir);
  const allowed: string[] = [];
  const ask: (ProjectMediaCheck & { real: string })[] = [];
  for (const c of checks) {
    if (!c.real) continue;
    const real = c.real;
    if (c.inMediaFolder || (c.inside && folderOk) || trust.hasFile(real, await fileIdentity(real), realProject)) allowed.push(real);
    else ask.push({ ...c, real });
  }
  return { realProject, realDir, allowed, ask };
}

async function showOpen(options: Electron.OpenDialogOptions) {
  return mainWindow ? dialog.showOpenDialog(mainWindow, options) : dialog.showOpenDialog(options);
}

/**
 * A project file that can't be read, with a good backup next to it: ask to open
 * the backup. Yes keeps the damaged file next to it (".damaged") and puts the backup in its
 * place, so nothing is lost either way. Null when there is no usable backup or you said no.
 */
async function offerBackup(path: string, error: Error): Promise<{ opened: Awaited<ReturnType<typeof readProject>>; restored: string } | null> {
  const bak = backupPathFor(path);
  // Only a regular file (never a link to somewhere else), read once: the bytes checked are the bytes restored.
  const info = await lstat(bak).catch(() => null);
  if (!info?.isFile() || info.size > MAX_PROJECT_BYTES) return null;
  let bytes: Buffer;
  try {
    bytes = await readFile(bak);
    parseProject(path, bytes.toString('utf8'));
  } catch {
    return null;
  }
  const when = info.mtime;
  let damaged = `${path}.damaged`;
  for (let n = 2; existsSync(damaged) && n < 1000; n += 1) damaged = `${path}.damaged-${n}`;
  const name = displayPath(basename(path));
  const ask: Electron.MessageBoxOptions = {
    type: 'warning',
    message: `"${name}" can't be opened.`,
    detail: `${error.message}\n\nCutroom keeps a backup of every project from before its last change. Open the backup from ${when.toLocaleString()}? The damaged file is kept next to it as "${displayPath(basename(damaged))}".`,
    buttons: ['Open the backup', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = mainWindow ? await dialog.showMessageBox(mainWindow, ask) : await dialog.showMessageBox(ask);
  if (response !== 0) return null;
  await rename(path, damaged);
  await writeFileAtomic(path, bytes, 0o644, { makeFolder: false });
  return { opened: parseProject(path, bytes.toString('utf8')), restored: `"${name}" was damaged, so its backup from ${when.toLocaleString()} was opened. The damaged file is kept as "${displayPath(basename(damaged))}".` };
}

function refuse(): never {
  throw new Error('Request refused: not from the editor window.');
}

function registerIpc(): void {
  ipcMain.handle('media:importDialog', async (event) => {
    if (!trustedSender(event)) refuse();
    const result = await showOpen({
      title: 'Import media',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Video and audio', extensions: MEDIA_EXTENSIONS }],
    });
    return result.canceled ? [] : importPaths(result.filePaths);
  });

  // Paths here come from the preload script's webUtils.getPathForFile on real dropped files.
  ipcMain.handle('media:importDropped', async (event, paths: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!Array.isArray(paths)) return [];
    return importPaths(paths.filter((p): p is string => typeof p === 'string'));
  });

  // Waveform peaks for a media file the preview may already read (granted paths only).
  const waveforms = new Map<string, Promise<Waveform | null>>();
  ipcMain.handle('media:waveform', async (event, path: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof path !== 'string' || path.length > 4096) return null;
    const real = await access.check(path);
    if (!real) return null;
    const key = `${real}|${await fileStamp(real).catch(() => '')}`;
    let job = waveforms.get(key);
    if (!job) {
      job = ffmpegJobs.add((signal) => readWaveform(real, signal), null).promise.then((w) => {
        if (!w) waveforms.delete(key); // let a later request try again
        return w;
      });
      waveforms.set(key, job);
    }
    return job;
  });

  // The sound either side of hard cuts, for the clip bar's audioPop note (granted paths only; a few ms each).
  ipcMain.handle('media:cutSound', async (event, asks: unknown, waitMs: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!Array.isArray(asks)) return [];
    const list: CutSoundAsk[] = [];
    for (const a of asks.slice(0, 64)) {
      if (!a || typeof a !== 'object') continue;
      const { key, path, from, seconds } = a as Record<string, unknown>;
      if (typeof key !== 'string' || key.length > 5000 || typeof path !== 'string' || path.length > 4096) continue;
      if (typeof from !== 'number' || !Number.isFinite(from) || from < 0 || typeof seconds !== 'number' || !(seconds > 0) || seconds > 0.05) continue;
      list.push({ key, path, from, seconds });
    }
    const wait = typeof waitMs === 'number' && Number.isFinite(waitMs) ? Math.min(Math.max(0, waitMs), 5000) : 0;
    const found = await cutSound.samples(list, wait);
    return [...found].map(([key, samples]) => ({ key, samples }));
  });

  // Filmstrip thumbnails for timeline clips (granted paths only): made once per file, stamp
  // and spacing on their own one-job queue (so exports, waveforms and previews never wait for
  // them), then read from the cache folder. The page lets go of spacings it no longer wants.
  const thumbDir = join(app.getPath('userData'), 'thumbs');
  void cleanThumbnailLeftovers(thumbDir);
  // HDR files: filmstrips and poster frames are small SDR stills, made by THE tone map (tonemap.ts) like the preview's copy.
  const thumbKey = async (path: unknown, interval: unknown) => {
    if (typeof path !== 'string' || path.length > 4096) return null;
    if (typeof interval !== 'number' || !(interval === 0 || THUMB_INTERVALS.includes(interval))) return null;
    const real = await access.check(path);
    if (!real) return null;
    const stamp = await fileStamp(real).catch(() => '');
    const toneMap = await toneMapFor(real, stamp).catch(() => null);
    return { real, stamp, interval, toneMap, key: `${real}|${stamp}|${toneMap?.key ?? 'sdr'}|${interval}` };
  };
  /**
   * A filmstrip job: from the cache, cut from a closer spacing already made, or made by ffmpeg.
   * The first picture (interval 0) has its own queue, so a clip shows a frame at once even while
   * a long pass runs. After a wide spacing is made, ONE full pass at the file's base spacing is
   * queued in the background; every later zoom level is cut from it without decoding again.
   */
  const startStrip = (k: { real: string; stamp: string; interval: number; toneMap: ToneMap | null; key: string }): FilmstripJob => {
    const existing = filmstrips.get(k.key);
    if (existing) return existing;
    const queue = k.interval === 0 ? posterQueue : thumbQueue;
    const queued = queue.add(async (signal) => makeThumbnails({ realPath: await readablePath(k.real).catch(() => k.real), stamp: k.stamp, interval: k.interval, still: k.interval === 0, cacheDir: thumbDir, toneMap: k.toneMap ?? undefined }, signal), null);
    const entry: FilmstripJob = {
      cancel: queued.cancel,
      settled: false,
      promise: queued.promise.then((strip): Filmstrip | null => {
        entry.settled = true;
        if (!strip) {
          if (filmstrips.get(k.key) === entry) filmstrips.delete(k.key); // a later request may try again
          return null;
        }
        if (k.interval > 0) {
          const base = baseInterval((strip.times.at(-1) ?? 0) + k.interval);
          if (base < k.interval) startStrip({ ...k, interval: base, key: `${k.real}|${k.stamp}|${k.toneMap?.key ?? 'sdr'}|${base}` });
        }
        return { interval: k.interval, frames: strip.frames, times: strip.times };
      }),
    };
    filmstrips.set(k.key, entry);
    // Keep the memory cache small: the disk cache answers older ones quickly.
    for (const [key, j] of filmstrips) {
      if (filmstrips.size <= 64) break;
      if (j.settled) filmstrips.delete(key);
    }
    return entry;
  };
  /** When each spacing was last let go of: a release that overtakes its own request still counts. */
  const released = new Map<string, number>();
  ipcMain.handle('media:thumbnails', async (event, path: unknown, interval: unknown) => {
    if (!trustedSender(event)) refuse();
    const asked = Date.now();
    const k = await thumbKey(path, interval);
    if (!k) return null;
    const job = startStrip(k);
    if ((released.get(k.key) ?? -1) >= asked && !job.settled) {
      job.cancel();
      filmstrips.delete(k.key);
    }
    return job.promise;
  });
  // A spacing the page no longer wants (zoomed again, clip gone): a waiting or running job stops.
  ipcMain.handle('media:releaseThumbnails', async (event, path: unknown, interval: unknown) => {
    if (!trustedSender(event)) refuse();
    const k = await thumbKey(path, interval);
    if (k) {
      released.set(k.key, Date.now());
      if (released.size > 256) released.delete(released.keys().next().value!);
    }
    const job = k ? filmstrips.get(k.key) : undefined;
    if (!k || !job || job.settled) return;
    job.cancel();
    filmstrips.delete(k.key);
  });

  // Settings: the licenses folder (shipped as extraResources in a release; the checkout's in development).
  ipcMain.handle('app:openLicenses', async (event) => {
    if (!trustedSender(event)) refuse();
    const dir = [join(process.resourcesPath, 'LICENSES'), join(app.getAppPath(), 'LICENSES')].find((d) => existsSync(d));
    if (!dir) return false;
    if (openInactive) {
      (globalThis as { __cutroomOpenedLicenses?: string }).__cutroomOpenedLicenses = dir;
      return true;
    }
    return (await shell.openPath(dir)) === '';
  });

  // Links from chat messages: only http and https, opened by the system browser.
  ipcMain.handle('shell:openExternal', async (event, url: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof url !== 'string') return false;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    // Test runs record the link instead of opening a browser.
    if (openInactive) {
      const g = globalThis as { __cutroomOpenedLinks?: string[] };
      (g.__cutroomOpenedLinks ??= []).push(parsed.href);
    } else await shell.openExternal(parsed.href);
    return true;
  });

  // A report about Cutroom (the chat's card): the page gives the text, and this side makes the link, so the
  // button can only open Cutroom's own issue form. The person posts it there; nothing is sent from here.
  // A report too long for a link is copied, and the form opens with its title.
  const copyFeedback = (report: unknown) => {
    const value = feedbackText(cleanFeedback(report));
    if (openInactive) (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard = value;
    else clipboard.writeText(value);
  };
  ipcMain.handle('feedback:open', async (event, report: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!feedbackReady(cleanFeedback(report))) return null;
    const { url, whole } = feedbackLink(report, process.platform);
    if (!whole) copyFeedback(report);
    if (openInactive) {
      const g = globalThis as { __cutroomOpenedLinks?: string[] };
      (g.__cutroomOpenedLinks ??= []).push(url);
    } else await shell.openExternal(url);
    return whole ? 'filled' : 'copied';
  });
  ipcMain.handle('feedback:copy', (event, report: unknown) => {
    if (!trustedSender(event)) refuse();
    copyFeedback(report);
  });

  // Reversed proxies (preview only): rendered once per file identity and source range,
  // kept in the app data folder, and granted to the preview like the file itself.
  // Each copy is counted by the page's requests: when nothing needs it any more (the clip was
  // trimmed, un-reversed or deleted), its job is cancelled.
  const reverseJobs = new Map<string, { promise: Promise<string | null>; cancel(): void; users: number }>();
  const proxyDir = join(app.getPath('userData'), 'proxies');
  const reverseRequest = async (path: unknown, inF: unknown, outF: unknown, fps: unknown) => {
    const whole = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e8;
    if (typeof path !== 'string' || path.length > 4096 || !whole(inF) || !whole(outF) || (outF as number) <= (inF as number)) return null;
    if (typeof fps !== 'number' || !(fps >= LIMITS.minFps && fps <= LIMITS.maxFps)) return null;
    const real = await access.check(path);
    if (!real) return null;
    const stamp = await fileStamp(real).catch(() => '');
    // An HDR file's reversed preview copy is SDR, made by THE tone map like its forward copy (the
    // export makes its own ten-bit reversed copy). Where no tone map runs, there is no copy (the
    // clip shows its loading state), never an HDR picture.
    if (!(await hdrInfo(real, stamp).catch(() => null))) return { path: real, stamp, in: inF as number, out: outF as number, fps };
    const toneMap = await toneMapFor(real, stamp).catch(() => null);
    if (!toneMap) return null;
    return { path: real, stamp, in: inF as number, out: outF as number, fps, toneMap: { path: toneMap.path, key: toneMap.key } };
  };
  ipcMain.handle('media:releaseReverseProxy', async (event, path: unknown, inF: unknown, outF: unknown, fps: unknown) => {
    if (!trustedSender(event)) refuse();
    const request = await reverseRequest(path, inF, outF, fps);
    if (!request) return;
    const key = reverseProxyName(request);
    const job = reverseJobs.get(key);
    if (!job) return;
    job.users -= 1;
    if (job.users <= 0) {
      job.cancel();
      reverseJobs.delete(key);
    }
  });
  ipcMain.handle('media:reverseProxy', async (event, path: unknown, inF: unknown, outF: unknown, fps: unknown) => {
    if (!trustedSender(event)) refuse();
    const request = await reverseRequest(path, inF, outF, fps);
    if (!request) return null;
    const key = reverseProxyName(request);
    let job = reverseJobs.get(key);
    if (!job) {
      const queued = ffmpegJobs.add((signal) => makeReverseProxy(request, proxyDir, undefined, signal), null);
      const promise = queued.promise.then(async (proxy) => {
        // Only a file Cutroom made in its own folder is ever granted (never a link put there).
        if (!proxy || !isOwnCacheFile(proxy, proxyDir)) {
          if (reverseJobs.get(key)?.promise === promise) reverseJobs.delete(key); // let a later request try again
          return null;
        }
        const realProxy = await realpath(proxy);
        access.grant(realProxy);
        // Keep the folder under its size cap; copies this session uses stay.
        pruneProxies(proxyDir, new Set([...reverseJobs.keys()].map((k) => join(proxyDir, k))));
        return realProxy;
      });
      job = { promise, cancel: queued.cancel, users: 0 };
      reverseJobs.set(key, job);
      taskHooks.reverseCopy(request.path, promise);
    }
    job.users += 1;
    const proxy = await job.promise;
    // A grant can be forgotten (Settings): grant again for every request that still may read the file.
    if (proxy) access.grant(proxy);
    return proxy;
  });

  // Sped-up preview copies (src/main/retimeProxy.ts): clips faster than 4x or with a speed
  // curve. The same rules as the reversed copies: a granted file, a checked request, one job per copy
  // however many clips ask, cancelled when no clip needs it, only Cutroom's own file granted.
  const retimeJobs = new Map<string, { promise: Promise<string | null>; cancel(): void; users: number }>();
  // The job each request started, by the request's own arguments: a release finds exactly that job
  // (the file's identity is not read again, so a file changed in between can't leave a job running).
  const retimeByArgs = new Map<string, string>();
  const argsKey = (path: unknown, timing: unknown, fps: unknown, sound: unknown, picture: unknown, soundPath: unknown) => JSON.stringify([path, timing, fps, sound, picture, soundPath ?? null]);
  const retimeRequest = async (path: unknown, timing: unknown, fps: unknown, sound: unknown, picture: unknown, soundPath: unknown): Promise<RetimeRequest | null> => {
    if (typeof path !== 'string' || path.length > 4096 || typeof sound !== 'boolean' || typeof picture !== 'boolean' || (!picture && !sound)) return null;
    // Audio kit: the copy's sound may come from an Enhance voice copy, only one Cutroom made in its own folder.
    let sound2: string | undefined;
    if (soundPath !== null && soundPath !== undefined) {
      if (typeof soundPath !== 'string' || soundPath.length > 4096 || !sound) return null;
      const realSound = await access.check(soundPath);
      if (!realSound || !isOwnCacheFile(realSound, enhancedDirIn(app.getPath('userData')))) return null;
      sound2 = realSound;
    }
    if (typeof fps !== 'number' || !(fps >= LIMITS.minFps && fps <= LIMITS.maxFps)) return null;
    const t = checkRetimeTiming(timing, curveProblem);
    if (!t) return null;
    const real = await access.check(path);
    if (!real) return null;
    const stamp = await fileStamp(real).catch(() => '');
    // A sound-only copy (an audio clip) has no picture to tone map.
    const withSound = sound2 ? { soundPath: sound2 } : {};
    if (!picture || !(await hdrInfo(real, stamp).catch(() => null))) return { path: real, stamp, timing: t, fps, sound, picture, ...withSound };
    const toneMap = await toneMapFor(real, stamp).catch(() => null);
    if (!toneMap) return null;
    return { path: real, stamp, timing: t, fps, sound, picture, toneMap: { path: toneMap.path, key: toneMap.key }, ...withSound };
  };
  ipcMain.handle('media:releaseRetimeProxy', async (event, path: unknown, timing: unknown, fps: unknown, sound: unknown, picture: unknown, soundPath: unknown) => {
    if (!trustedSender(event)) refuse();
    const a = argsKey(path, timing, fps, sound, picture, soundPath);
    const key = retimeByArgs.get(a);
    if (!key) return;
    const job = retimeJobs.get(key);
    if (!job) return;
    job.users -= 1;
    if (job.users <= 0) {
      job.cancel();
      retimeJobs.delete(key);
      retimeByArgs.delete(a);
    }
  });
  ipcMain.handle('media:retimeProxy', async (event, path: unknown, timing: unknown, fps: unknown, sound: unknown, picture: unknown, soundPath: unknown) => {
    if (!trustedSender(event)) refuse();
    const request = await retimeRequest(path, timing, fps, sound, picture, soundPath);
    if (!request) return null;
    const key = retimeProxyName(request);
    retimeByArgs.set(argsKey(path, timing, fps, sound, picture, soundPath), key);
    let job = retimeJobs.get(key);
    if (!job) {
      const queued = ffmpegJobs.add((signal) => makeRetimeProxy(request, proxyDir, signal), null);
      const promise = queued.promise.then(async (proxy) => {
        if (!proxy || !isOwnCacheFile(proxy, proxyDir)) {
          if (retimeJobs.get(key)?.promise === promise) retimeJobs.delete(key);
          return null;
        }
        const realProxy = await realpath(proxy);
        access.grant(realProxy);
        pruneProxies(proxyDir, new Set([...retimeJobs.keys()].map((k) => join(proxyDir, k))), undefined, /^retime-[0-9a-f]{32}\.mp4$/);
        return realProxy;
      });
      job = { promise, cancel: queued.cancel, users: 0 };
      retimeJobs.set(key, job);
      taskHooks.speedCopy(request.path, promise);
    }
    job.users += 1;
    const proxy = await job.promise;
    if (proxy) access.grant(proxy);
    return proxy;
  });

  // The preview's SDR copies of HDR files (src/main/sdrPreview.ts).
  // The page sends the video files it wants, most wanted first (near the playhead, then the rest of
  // the timeline, then the bin). Every file gets its entry at once; files that are not HDR are
  // dropped after an ffprobe check; a copy made before is ready at once; the others are made one
  // at a time at low priority, into the proxies folder, never past the cache cap or the free disk
  // space less a margin. Files left out of the next list are cancelled.
  let sdrTestFailures = !app.isPackaged ? Math.min(10, Number(process.env.CUTROOM_TEST_SDR_FAIL) || 0) : 0;
  interface SdrCtx {
    real: string;
    stamp: string;
    /** Null: HDR, but no tone map runs on this computer. */
    toneMap: ToneMap | null;
    durationSec: number;
    width?: number;
    height?: number;
    /** macOS: the helper that makes the copy with Apple's engine (null: libplacebo makes it). */
    apple?: AppleHelper | null;
  }
  /** Only a file Cutroom made in its own folder is ever granted (never a link put there). */
  const grantCopy = async (file: string): Promise<string | null> => {
    if (!isOwnCacheFile(file, proxyDir)) return null;
    const realProxy = await realpath(file);
    if (!sdrSessionFiles.has(realProxy)) {
      sdrSessionFiles.add(realProxy);
      sdrSessionFiles.add(join(proxyDir, basename(file))); // as pruneProxies names it
      sdrSessionBytes += (await stat(realProxy).catch(() => null))?.size ?? 0;
    }
    access.grant(realProxy);
    return realProxy;
  };
  const sdrQueue = new SdrPreviewQueue<SdrCtx>(
    {
      check: async (path, signal) => {
        const real = await access.check(path);
        // Not readable now (the grant may come a moment later): asked again with the page's next list.
        if (!real) return { hdr: false, again: true };
        if (signal.aborted) return { hdr: false };
        const stamp = await fileStamp(real).catch(() => '');
        // Not HDR: null. HDR on a computer where no tone map runs: no copy can be made (said on the clip).
        const toneMap = await toneMapFor(real, stamp).catch((e) => (e instanceof ToneMapUnavailable ? ('none' as const) : null));
        if (!toneMap || signal.aborted) return { hdr: false };
        if (toneMap === 'none') return { hdr: true, durationSec: 0, ctx: { real, stamp, toneMap: null, durationSec: 0 } };
        const probed = await probeFile(real);
        const probe = probed.ok ? probed.probe : undefined;
        const apple = await findAppleHelper();
        const ctx: SdrCtx = { real, stamp, toneMap, durationSec: probe?.durationSec ?? 0, width: probe?.width, height: probe?.height, apple };
        const ready = await grantCopy(join(proxyDir, sdrPreviewName({ path: real, stamp, toneMap, apple })));
        return { hdr: true, durationSec: ctx.durationSec, ...(ready ? { ready } : {}), ctx };
      },
      copy: async (_path, ctx, signal, progress) => {
        // Test runs (unpackaged only) can hold a copy back, or make it take as long as the clip, to see the progress.
        const holdMs = !app.isPackaged ? Math.min(60_000, Number(process.env.CUTROOM_TEST_SDR_DELAY_MS) || 0) : 0;
        const slow = !app.isPackaged && process.env.CUTROOM_TEST_SDR_SLOW === '1';
        if (holdMs) await new Promise((r) => setTimeout(r, holdMs));
        if (signal.aborted) return { failed: 'stopped' };
        if (!ctx.toneMap) return { failed: 'failed' };
        // Test runs only: the first N copies fail.
        if (sdrTestFailures > 0) {
          sdrTestFailures -= 1;
          return { failed: 'failed' };
        }
        await mkdir(proxyDir, { recursive: true });
        pruneProxies(proxyDir, sdrSessionFiles, SDR_PREVIEW_CACHE_BYTES, SDR_PREVIEW_NAME);
        const disk = await statfs(proxyDir).catch(() => null);
        const free = disk ? disk.bavail * disk.bsize : Number.POSITIVE_INFINITY;
        const budget = Math.min(SDR_PREVIEW_CACHE_BYTES - sdrSessionBytes, free - SDR_FREE_MARGIN);
        if (budget < SDR_MIN_BUDGET) return { failed: 'space' };
        if (signal.aborted) return { failed: 'stopped' };
        const made: SdrPreviewResult = await makeSdrPreview({ path: ctx.real, stamp: ctx.stamp, toneMap: ctx.toneMap, durationSec: ctx.durationSec, width: ctx.width, height: ctx.height, apple: ctx.apple }, proxyDir, progress, signal, { maxBytes: budget, slow });
        if (!('path' in made)) return made;
        // The file changed while it was copied: the copy is of the old one.
        if ((await fileStamp(ctx.real).catch(() => '')) !== ctx.stamp) {
          await rm(made.path, { force: true }).catch(() => undefined);
          return { failed: 'failed' };
        }
        const granted = await grantCopy(made.path);
        return granted ? { path: granted } : { failed: 'failed' };
      },
    },
    (update) => {
      mainWindow?.webContents.send('media:sdrPreviews', update);
      taskHooks.sdrUpdate(update);
    },
  );
  sdrPreviews = sdrQueue;
  ipcMain.handle('media:sdrPreviews', (event, paths: unknown) => {
    if (!trustedSender(event)) refuse();
    const list = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 4096).slice(0, SDR_PREVIEW_MAX_WANTED) : [];
    const update = sdrQueue.want(list);
    // A grant can be forgotten (Settings): grant again for every request that still wants the copy.
    for (const s of update.states) if (s.proxy && isOwnCacheFile(s.proxy, proxyDir)) access.grant(s.proxy);
    return update;
  });
  ipcMain.handle('media:retrySdrPreviews', (event) => {
    if (!trustedSender(event)) refuse();
    return sdrQueue.retry();
  });

  // ---- export (one at a time, in the main process, behind a render target) ----
  let exportRun: { id: number; abort: { abort(): void }; done: Promise<void>; path: string; started: ExportStarted } | null = null;
  /** The last progress sent (a job reports before exportRun is set). */
  let lastProgress: ExportProgress | null = null;
  let exportIds = 0;
  const finishedExports = new Set<string>();
  const sendExport = (p: ExportProgress) => {
    lastProgress = p;
    mainWindow?.webContents.send('export:progress', p);
    // The Tasks panel's row, with Cancel.
    taskHooks.exportProgress(p, () => (exportRun && exportRun.id === p.id ? { file: exportRun.path, cancel: () => exportRun?.abort.abort() } : null));
  };
  // A reloaded page asks for the running export, so its button and dialog keep showing it. (A push
  // on did-finish-load could arrive before the page listens.)
  ipcMain.handle('export:current', (event): ExportRun | null => {
    if (!trustedSender(event)) refuse();
    if (!exportRun) return null;
    const progress: ExportProgress = lastProgress?.id === exportRun.id ? lastProgress : { id: exportRun.id, state: 'planning', done: 0, total: 1 };
    return { progress, path: exportRun.path, started: exportRun.started };
  });
  // Several timelines (the ones checked in the Export dialog): the folder picked once for them;
  // each timeline's file goes there, named after it.
  let exportFolder: string | null = null;
  ipcMain.handle('export:chooseFolder', async (event): Promise<string | null> => {
    if (!trustedSender(event)) refuse();
    const options: Electron.OpenDialogOptions = {
      title: 'Export the timelines to a folder',
      buttonLabel: 'Export here',
      defaultPath: currentProjectPath ? dirname(currentProjectPath) : app.getPath('videos'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const r = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    exportFolder = r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
    return exportFolder;
  });
  ipcMain.handle('export:start', async (event, file: unknown, options: unknown, texts: unknown, rawTarget: unknown) => {
    if (!trustedSender(event)) refuse();
    if (exportRun) throw new Error('An export is already running.');
    // Which timeline: its name names the file; `folder`: into the folder picked for several, no questions.
    const which = typeof rawTarget === 'object' && rawTarget !== null ? (rawTarget as { name?: unknown; folder?: unknown }) : {};
    const timelineName = typeof which.name === 'string' && which.name.trim() ? which.name.slice(0, 200) : null;
    const intoFolder = which.folder === true;
    if (intoFolder && !exportFolder) throw new Error('Pick a folder for the timelines first.');
    const project = validateProjectFile(file);
    const opts = cleanExportOptions(options);
    const drawings = cleanTextDrawings(texts);
    const doc = structuredClone(project.doc);
    if (timelineDuration(doc) <= 0) throw new Error('The timeline is empty: there is nothing to export.');
    // Animations: read from their ProRes copies; ones still rendering are left out, and the notes say so.
    const animationNotes = exportAnimations(doc);
    // Only media the editor may already read: each used file is checked (and its real path used).
    const stamps = new Map<string, string>();
    const used = new Set(doc.clips.map((c) => c.mediaId).filter(Boolean));
    // Remove background: the made mattes, looked up by the paths the editor asked with.
    const cutoutMattes = cutouts?.exportMattes(doc);
    const cutoutProblems = cutouts?.exportProblems(doc);
    for (const m of doc.media) {
      if (!used.has(m.id)) continue;
      const real = await access.check(m.path);
      if (!real) throw new Error(`"${m.name}" is not available. Relink or import it again before exporting.`);
      m.path = real;
      stamps.set(real, await fileStamp(real).catch(() => ''));
    }
    const base = currentProjectPath ? projectNameFromPath(currentProjectPath) : 'Untitled';
    /** The project folder when the export started (its media/credits.json lists downloaded files). */
    const projectDirAtStart = currentProjectPath ? dirname(currentProjectPath) : null;
    let outFile: string;
    if (intoFolder) {
      // Never replaces a file: a name taken in the folder (video or subtitles) gets a number.
      const folder = exportFolder!;
      outFile = join(folder, exportAllNames([timelineName ?? base], (stem) => existsSync(join(folder, `${stem}.mp4`)) || existsSync(join(folder, `${stem}.srt`)))[0]);
    } else {
      const options2: Electron.SaveDialogOptions = {
        title: 'Export video',
        defaultPath: join(currentProjectPath ? dirname(currentProjectPath) : app.getPath('videos'), exportFileName(base, timelineName)),
        filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
      };
      const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options2) : await dialog.showSaveDialog(options2);
      if (result.canceled || !result.filePath) return null;
      outFile = result.filePath;
    }
    if (!/\.mp4$/i.test(outFile)) {
      // The dialog confirmed the name as typed; ".mp4" makes it another file, so confirm that one too.
      outFile = `${outFile}.mp4`;
      if (existsSync(outFile)) {
        const ask: Electron.MessageBoxOptions = {
          type: 'warning',
          message: `"${basename(outFile)}" already exists. Replace it?`,
          buttons: ['Replace', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
        };
        const answer = await (mainWindow ? dialog.showMessageBox(mainWindow, ask) : dialog.showMessageBox(ask));
        if (answer.response !== 0) return null;
      }
    }
    // The subtitle file goes next to the video under the same name: an existing one is only
    // replaced after you say so (the save dialog asked about the video only).
    const srtPath = srtPathFor(outFile);
    const srtExists = existsSync(srtPath);
    // (No captions: no subtitle file is written, so there is nothing to ask about.)
    if (captionsAsFile(opts.captions) && srtExists && buildSrt(doc) !== null) {
      const ask: Electron.MessageBoxOptions = {
        type: 'warning',
        message: `"${basename(srtPath)}" already exists next to the video. Replace it with this export's captions?`,
        detail: 'Cancel keeps the old subtitle file, and nothing is exported.',
        buttons: ['Replace', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      };
      const answer = await (mainWindow ? dialog.showMessageBox(mainWindow, ask) : dialog.showMessageBox(ask));
      if (answer.response !== 0) return null;
    }
    if (exportRun) throw new Error('An export is already running.');
    const id = (exportIds += 1);
    // A new export asks again before a close or quit (an earlier answer was about another one).
    exportStopAllowed = false;
    const seconds = framesToSeconds(timelineDuration(doc), doc.settings.fps);
    const localTarget = new LocalFfmpegTarget({ timeoutMs: 10 * 60_000 + seconds * 20_000, stallMs: 2 * 60_000, sdr: () => pickSdrEncoder() });
    const workDir = join(app.getPath('userData'), 'export-work', String(id));
    // An SDR export goes where the Export list says (an HDR export uses this computer's encoder, so it stays here).
    const routed = machines && opts.dynamicRange !== 'hdr' ? new RoutedExportTarget(machines, localTarget, { workDir, fps: doc.settings.fps, downloads: join(app.getPath('userData'), 'render-machines', 'downloads'), where: (w) => taskHooks.exportWhere(id, w) }) : null;
    let canceled = false;
    let prepared = false;
    const go = (signal: AbortSignal) =>
      runExport(
        { doc, options: opts, texts: drawings, outFile, workDir, stamps, enhancedDir: enhancedDirIn(app.getPath('userData')), hdrCopyDir: join(app.getPath('userData'), 'hdr-export-copies'), ...(cutoutMattes ? { cutouts: cutoutMattes } : {}), ...(cutoutProblems ? { cutoutProblems } : {}) },
        routed ?? localTarget,
        {
          progress: (state, done, total, what) => {
            if (state === 'preparing') prepared = true;
            sendExport({ id, state, done, total, ...(what ? { what } : {}), ...(prepared ? { prepared } : {}) });
          },
        },
        signal,
      );
    // Where it runs is decided before it takes one of this computer's two ffmpeg slots, so an
    // export waiting for a machine never holds one; on a machine it runs outside that queue.
    const queued = routed
      ? (() => {
          const ac = new AbortController();
          let inner: { cancel(): void } | null = null;
          sendExport({ id, state: 'planning', done: 0, total: 1 });
          const promise = routed.place(ac.signal).then(
            (p) => {
              if (ac.signal.aborted) return routed.close().then(() => null);
              if (p.kind === 'local') {
                const q = ffmpegJobs.add(go, null);
                inner = q;
                return q.promise;
              }
              return go(ac.signal);
            },
            (e) => (ac.signal.aborted ? null : Promise.reject(e)),
          );
          return {
            promise,
            cancel: () => {
              ac.abort();
              inner?.cancel();
            },
          };
        })()
      : ffmpegJobs.add(go, null);
    const abort = {
      abort: () => {
        canceled = true;
        queued.cancel();
      },
      get signal() {
        return { aborted: canceled };
      },
    };
    const done = queued.promise
      .then((notes) => {
        if (notes === null) throw new Error('Export canceled.');
        return notes;
      })
      .then(async (notes) => {
        notes = [...animationNotes, ...notes];
        // Captions as a subtitle file: same folder and name as the video, ".srt".
        if (captionsAsFile(opts.captions)) {
          const srt = buildSrt(doc);
          if (!srt) {
            notes = [...notes, 'There were no captions to save as a subtitle file.'];
            if (srtExists) notes = [...notes, `An older ${basename(srtPath)} next to the video was left as it is; it may not match this export.`];
          }
          else {
            try {
              await writeFileAtomic(srtPath, srt, 0o644);
              notes = [...notes, `Subtitles saved as ${basename(srtPath)}, next to the video.`];
            } catch (e) {
              notes = [...notes, `The video is saved, but the subtitle file could not be: ${exportErrorMessage(e instanceof Error ? e.message : String(e))}`];
            }
          }
        } else if (srtExists) {
          // Not asked for a subtitle file: an old one with the same name stays as it was.
          notes = [...notes, `An older ${basename(srtPath)} next to the video was left as it is; it may not match this export.`];
        }
        // Where downloaded files the export uses came from, as a credits list next to the video
        // (never over another file: a taken name gets a number).
        if (projectDirAtStart) {
          try {
            const credits = await readCredits(projectDirAtStart);
            const realDir = await realpath(projectDirAtStart).catch(() => projectDirAtStart);
            const usedFiles = new Set<string>();
            for (const m of doc.media) {
              if (!used.has(m.id)) continue;
              const rel = relativePath(realDir, m.path).split(sep).join('/');
              if (/^media\/[^/]+$/.test(rel)) usedFiles.add(rel);
              for (const a of m.animation?.recipe.assets ?? []) usedFiles.add(a);
            }
            const text = credits.length ? creditsText(credits, usedFiles) : '';
            if (text) {
              const stem = outFile.replace(/\.mp4$/i, '');
              let creditsPath = `${stem} credits.txt`;
              for (let n = 2; existsSync(creditsPath) && n < 100; n += 1) creditsPath = `${stem} credits ${n}.txt`;
              await writeFile(creditsPath, text, { flag: 'wx', mode: 0o644 });
              notes = [...notes, `Credits saved as ${basename(creditsPath)}, next to the video.`];
            }
          } catch (e) {
            notes = [...notes, `The video is saved, but its credits list could not be: ${exportErrorMessage(e instanceof Error ? e.message : String(e))}`];
          }
        }
        finishedExports.add(outFile);
        sendExport({ id, state: 'done', path: outFile, notes });
      })
      .catch((e: unknown) => {
        const raw = e instanceof Error ? e.message : String(e);
        if (abort.signal.aborted) sendExport({ id, state: 'canceled', message: 'Export canceled. No file was written.' });
        else sendExport({ id, state: 'failed', message: exportErrorMessage(raw), details: raw });
      })
      .finally(() => {
        if (exportRun?.id === id) exportRun = null;
      });
    // What the dialog shows while it runs: the choices and the project as they were at the start.
    const started: ExportStarted = {
      options: opts,
      width: doc.settings.width,
      height: doc.settings.height,
      fps: doc.settings.fps,
      hasCaptions: doc.clips.some((c) => !c.mediaId && doc.tracks.find((t) => t.id === c.trackId)?.kind === 'captions'),
      hasHdr: doc.clips.some((c) => c.mediaId && doc.media.find((m) => m.id === c.mediaId)?.probe.hdr),
    };
    exportRun = { id, abort, done, path: outFile, started };
    return { id, path: outFile, started };
  });
  // Quitting stops all ffmpeg work (export, reversed copies, waveforms); each job kills its
  // ffmpeg and removes its unfinished files first (a few seconds at most). Every quit that finds
  // jobs waits for them to stop; only a quit whose stop already ran (and timed out) goes on
  // without waiting again. A quit that is called off resets this, so the next one waits too.
  let stopping: Promise<void> | null = null;
  let jobsStoppedForQuit = false;
  onQuitCancelled = () => {
    jobsStoppedForQuit = false;
  };
  // Agents stop only once the quit really goes ahead (a close prompt can still cancel it).
  let agentsStopped = false;
  app.on('will-quit', (event) => {
    if (agentsStopped) return;
    event.preventDefault();
    agentsStopped = true;
    void stopAgents().finally(() => app.quit());
  });
  exportGuard = {
    running: () => exportRun !== null,
    cancel: () => exportRun?.abort.abort(),
  };
  app.on('before-quit', (event) => {
    // An export still running: ask before anything closes (the answer quits again, or stops here).
    if (exportRun && !exportStopAllowed) {
      event.preventDefault();
      void confirmStopExport(true).then((stop) => (stop ? app.quit() : quitCancelled()));
      return;
    }
    quitRequested = true;
    cancelFilmstrips();
    sdrPreviews?.cancelAll();
    if (!ffmpegJobs.size || jobsStoppedForQuit) return;
    event.preventDefault();
    if (stopping) return;
    exportRun?.abort.abort();
    stopping = ffmpegJobs.cancelAll(5000).finally(() => {
      stopping = null;
      jobsStoppedForQuit = true;
      app.quit();
    });
  });
  ipcMain.handle('export:cancel', (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    if (exportRun && exportRun.id === id) exportRun.abort.abort();
  });
  // Open or show only files this session exported.
  ipcMain.handle('export:open', async (event, path: unknown, how: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof path !== 'string' || !finishedExports.has(path)) return false;
    if (how === 'reveal') shell.showItemInFolder(path);
    else if ((await shell.openPath(path)) !== '') return false;
    return true;
  });

  // ---- autosave: the project writes itself; there is no Save ----

  /** Saves run one at a time, in order (a rename never races a write). */
  let saveChain: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const run = saveChain.then(job);
    saveChain = run.catch(() => undefined);
    return run;
  };

  /**
   * The project's name changed: move its file (and its own folder, in the projects folder) to
   * the first free place with that name, never over anything (something that appears meanwhile
   * moves it on to the next number). The lock goes with it. The name it ends up with is the
   * project's name (undoing a rename to a name taken meanwhile gives "Name 2" in the file and in
   * the project). If the file can't be moved, the project is still saved, under its old name, and
   * the answer says so.
   */
  const followName = async (name: string): Promise<{ moved: { from: string; to: string }[] | null; placed: string; warning?: string; warningDetail?: string }> => {
    const from = currentProjectPath!;
    await checkDiskUnchanged(from);
    const realFrom = await realpath(from).catch(() => from);
    const realFromDir = dirname(realFrom);
    let m: Moved | null = null;
    const root = await placeRoot(from);
    let place = await freePlace(from, name, root);
    if (place.path === from) {
      here.placedName = place.name;
      return { moved: null, placed: place.name };
    }
    // The lock moves with the file: kept until the move is done, then taken at the new place.
    const oldLock = currentLock;
    let failure: unknown = null;
    for (let tries = 0; tries < 5; tries += 1) {
      try {
        m = await moveProject(from, place.path);
        break;
      } catch (e) {
        if (!(e instanceof PlaceTakenError)) {
          failure = e;
          break;
        }
        place = await freePlace(from, name, root);
      }
    }
    if (!m) {
      const code = (failure as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOSPC' || code === 'EDQUOT') throw failure;
      const why = code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? "the folder can't be changed" : code === 'EBUSY' ? 'a file in its folder is in use' : 'the file could not be moved';
      here.placedName = name;
      return {
        moved: null,
        placed: fileStemOf(from),
        warning: `Couldn't rename the project's file (${why}), so it keeps its old name, "${basename(from)}". Your changes are saved.`,
        warningDetail: failure instanceof Error ? `${(failure as NodeJS.ErrnoException).code ?? ''} ${failure.message}`.trim() : String(failure),
      };
    }
    currentProjectPath = m.path;
    showPathToTests(m.path);
    homeService?.opened(m.path);
    currentLock = null;
    // The old lock moved with a renamed folder; it is ours, so it is removed by its new path.
    const movedOldLock = lockPathFor(m.folder ? join(m.folder.to, basename(from)) : from);
    await oldLock?.release().catch(() => undefined);
    await unlink(movedOldLock).catch(() => undefined);
    currentLock = await lockProject(m.path).catch(() => null);
    if (diskState) diskState = { ...diskState, path: m.path };
    here.placedName = place.name;
    let moved: { from: string; to: string }[] | null = null;
    const realTo = await realpath(m.path).catch(() => m!.path);
    if (m.folder) {
      const realToDir = dirname(realTo);
      moved = [m.folder];
      if (realFromDir !== m.folder.from) moved.push({ from: realFromDir, to: realToDir });
      // Media in the folder is still yours to read, under its new path.
      access.move(realFromDir, realToDir);
    }
    // What was trusted for the project moves with it (no new entries on a rename).
    await trust.moveProject(realFrom, realTo, m.folder ? { from: realFromDir, to: dirname(realTo) } : null).catch(() => undefined);
    // So does the chat last used with it.
    await chat?.projectMoved(realFrom, realTo, m.folder ? { from: realFromDir, to: dirname(realTo) } : null);
    await publishAppState();
    return { moved, placed: place.name };
  };

  /** One autosave: make the file (a new project), follow a new name, check nobody else wrote it, then write (atomically, keeping a backup). */
  const autosave = async (token: unknown, raw: unknown): Promise<SaveResult> => {
    const gone: SaveResult = { ok: false, problem: 'closed', message: 'This project is not open any more.' };
    if (typeof token !== 'string' || !token || token !== here.token) return gone;
    let file: ProjectFile;
    try {
      file = validateProjectFile(raw);
    } catch (e) {
      return saveProblem(e);
    }
    const name = file.doc.settings.name;
    try {
      let moved: { from: string; to: string }[] | null = null;
      let warning: string | undefined;
      let warningDetail: string | undefined;
      let placed = here.placedName ?? name;
      let created = false;
      if (!currentProjectPath) {
        if (!here.fresh) return gone;
        // A new project's first save makes its file: <projects>/<Name>/<Name>.cutroom, with media/.
        const place = await freePlace(null, name, projectsRoot());
        await mkdir(join(dirname(place.path), MEDIA_FOLDER_NAME), { recursive: true });
        await setCurrentProject(place.path, { keepAgents: true });
        here.fresh = false;
        here.placedName = placed = place.name;
        created = true;
        homeService?.opened(place.path);
      } else if (name !== here.placedName) {
        ({ moved, placed, warning, warningDetail } = await followName(name));
      }
      const path = currentProjectPath!;
      if (moved) file = { ...file, doc: { ...file.doc, media: file.doc.media.map((m) => ({ ...m, path: movedPath(m.path, moved!), proxy: m.proxy ? { ...m.proxy, path: movedPath(m.proxy.path, moved!) } : null })) } };
      // The project is called what its place is called.
      if (placed !== name && !warning) file = { ...file, doc: { ...file.doc, settings: { ...file.doc.settings, name: placed } } };
      // The file must still be the one this window read or last wrote (version and mtime),
      // so nothing another program wrote is silently overwritten, and a moved one is never made again.
      await checkDiskUnchanged(path);
      // A lock that could not be taken before (a full disk, a folder made writable again) is taken now.
      if (!currentLock) currentLock = await lockProject(path);
      await writeProject(path, file, { create: created });
      await rememberDisk(path, file.version);
      here.removable = neverUsed(file);
      // A project Cutroom made (or saved before) keeps that trust; its folder's media opens without
      // asking. Saving a project made elsewhere in place never trusts its folder by itself.
      const real = await realpath(path).catch(() => path);
      if (here.ours && !trust.isSavedProject(real)) await trust.addSavedProject(real).catch(() => undefined);
      return { ok: true, path, moved, ...(placed !== name && !warning ? { name: placed } : {}), ...(warning ? { warning, warningDetail } : {}) };
    } catch (e) {
      return saveProblem(e);
    }
  };

  ipcMain.handle('project:save', (event, token: unknown, file: unknown) => {
    if (!trustedSender(event)) refuse();
    return inTurn(() => autosave(token, file));
  });

  /** Caption text being typed: kept next to the project at most every second, so a crash loses at most that. */
  ipcMain.handle('project:draft', (event, token: unknown, draft: unknown) => {
    if (!trustedSender(event)) refuse();
    return inTurn(async () => {
      if (typeof token !== 'string' || token !== here.token || !currentProjectPath || !diskState) return false;
      const path = draftPathFor(currentProjectPath);
      const d = draft as { clipId?: unknown; text?: unknown; timeline?: unknown } | null;
      if (!d || typeof d.clipId !== 'string' || typeof d.text !== 'string') {
        await unlink(path).catch(() => undefined);
        return true;
      }
      // The timeline the caption is on: the same clip id can be on several.
      const timeline = typeof d.timeline === 'string' ? { timeline: d.timeline.slice(0, LIMITS.idLength) } : {};
      const body = JSON.stringify({ version: diskState.version, clipId: d.clipId.slice(0, LIMITS.idLength), text: d.text.slice(0, 20_000), ...timeline });
      await writeFileAtomic(path, body, 0o600, { makeFolder: false }).catch(() => undefined);
      return true;
    });
  });

  /** The first free name for the open project (the page asks before it renames), and what had the name. */
  ipcMain.handle('project:freeName', async (event, name: unknown) => {
    if (!trustedSender(event)) refuse();
    const clean = typeof name === 'string' ? safeProjectName(name) : '';
    if (!clean) return { name: '', clash: null };
    const place = await freePlace(currentProjectPath, clean, await placeRoot(currentProjectPath));
    return { name: place.name, clash: place.clash };
  });

  /** A save dialog for a project file, opening in `dir`. */
  const askWhere = async (title: string, name: string, dir: string): Promise<string | null> => {
    const options: Electron.SaveDialogOptions = { title, defaultPath: join(dir, `${safeProjectName(name) || UNTITLED}.${PROJECT_EXT}`), filters: [{ name: 'Cutroom project', extensions: [PROJECT_EXT] }] };
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    return result.canceled || !result.filePath ? null : result.filePath;
  };

  /**
   * A copy or a moved project is Cutroom's own (its folder's media opens without asking) only when
   * the project it came from is, or it goes into the projects folder, or into a folder that was
   * empty: a copy never makes a folder full of someone else's files trusted.
   */
  const ownsTarget = async (target: string, folderWasEmpty: boolean): Promise<boolean> => {
    if (here.ours || folderWasEmpty) return true;
    const [root, dir] = await Promise.all([realpath(projectsRoot()).catch(() => null), realpath(dirname(target)).catch(() => null)]);
    return Boolean(root && dir && (dir === root || dir.startsWith(root + sep)));
  };
  const emptyFolder = async (dir: string) => ((await readdir(dir).catch(() => null)) ?? []).filter((n) => n !== '.DS_Store').length === 0;

  /** Save a copy elsewhere (the dialog opens in the projects folder); you keep working on this project. */
  ipcMain.handle('project:saveCopy', async (event, raw: unknown) => {
    if (!trustedSender(event)) refuse();
    const file = validateProjectFile(raw);
    const target = await askWhere('Save a copy', `${file.doc.settings.name} copy`, projectsRoot());
    if (!target) return null;
    if (currentProjectPath && (await realpath(target).catch(() => target)) === (await realpath(currentProjectPath).catch(() => currentProjectPath))) {
      throw new Error('That is this project itself. Pick another name or folder for the copy.');
    }
    const wasEmpty = await emptyFolder(dirname(target));
    // The copy is named after its file; it is a project of its own from now on.
    const copy: ProjectFile = { ...file, doc: { ...file.doc, settings: { ...file.doc.settings, name: projectNameFromPath(target).slice(0, LIMITS.nameLength) } } };
    delete copy.doc.settings.autoName;
    await writeProject(target, copy, { backup: false });
    // A project with a copy is never moved to the Trash as unused.
    here.copied = true;
    here.removable = false;
    if (await ownsTarget(target, wasEmpty)) await trust.addSavedProject(await realpath(target)).catch(() => undefined);
    return target;
  });

  /** The project can't be saved where it is (a read-only folder, another program's changes, a moved file): keep working on it in a new file you choose. */
  ipcMain.handle('project:saveElsewhere', async (event, token: unknown, raw: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof token !== 'string' || token !== here.token) return { ok: false, problem: 'closed', message: 'This project is not open any more.' } satisfies SaveResult;
    const file = validateProjectFile(raw);
    const target = await askWhere('Save the project somewhere else', file.doc.settings.name, projectsRoot());
    if (!target) return null;
    return inTurn(async (): Promise<SaveResult> => {
      try {
        const wasEmpty = await emptyFolder(dirname(target));
        const ours = await ownsTarget(target, wasEmpty);
        // The old file stays as it was; this window edits the new one from now on.
        await setCurrentProject(target, { keepAgents: true });
        diskState = null;
        here.fresh = false;
        here.madeHere = false;
        here.removable = false;
        here.ours = ours;
        here.placedName = file.doc.settings.name;
        await writeProject(target, file);
        await rememberDisk(target, file.version);
        if (ours) await trust.addSavedProject(await realpath(target)).catch(() => undefined);
        return { ok: true, path: target, moved: null };
      } catch (e) {
        return saveProblem(e);
      }
    });
  });

  ipcMain.on('window-state:ready', (event) => {
    if (!trustedSender(event)) return;
    event.sender.send('window-state', windowState());
  });
  ipcMain.on('menu:ready', (event) => {
    if (!trustedSender(event)) return;
    menuReady = true;
    // A file handed over before the page asked how to start is opened by that answer (project:start).
    if (pendingOpen && startAnswered) send('openPending');
  });

  ipcMain.on('project:cancelPending', (event) => {
    if (trustedSender(event)) pendingOpen = null;
  });
  /**
   * Opening a project takes three steps, so nothing typed or made by an agent in the project open
   * now is lost: pick (the dialog, or the double-clicked file), read (lock, read,
   * trust prompt; the open project keeps saving meanwhile), then switch, once the page has written
   * its last changes. Only paths this process chose are ever opened (the page holds tickets).
   */
  const picked = new Map<string, string>();
  let reading: { id: string; path: string; lock: ProjectLock | null; same: boolean; doc: ProjectFile['doc']; version: number; name: string } | null = null;
  const dropReading = async () => {
    const r = reading;
    reading = null;
    if (r && !r.same) await r.lock?.release().catch(() => undefined);
  };
  ipcMain.handle('project:pick', async (event, pending: unknown): Promise<string | null> => {
    if (!trustedSender(event)) refuse();
    // A file double-clicked or named on the command line, for the page's "openPending" request only.
    const outside = pending === true ? pendingOpen : null;
    if (pending === true) pendingOpen = null;
    if (pending === true && !outside) return null;
    const result = outside ? { canceled: false, filePaths: [outside] } : await showOpen({
      title: 'Open project',
      // Start in the save folder, where every project lives (Settings, or Movies/Cutroom).
      defaultPath: projectsRoot(),
      properties: ['openFile'],
      // ".cutroom"; older ".cutroom.json" files open as before.
      filters: [{ name: 'Cutroom project', extensions: ['cutroom', 'json'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const ticket = newToken();
    picked.clear();
    picked.set(ticket, result.filePaths[0]);
    return ticket;
  });
  ipcMain.handle('project:open', async (event, ticket: unknown): Promise<OpenedProject | null> => {
    if (!trustedSender(event)) refuse();
    const path = typeof ticket === 'string' ? picked.get(ticket) : undefined;
    picked.clear();
    if (!path) return null;
    return readForOpen(path);
  });
  /**
   * Read a project this process chose (a dialog, a double-click, Home, a template's new project): lock,
   * read, trust prompt. The page then switches to it (project:switch) once its last changes are written.
   */
  const readForOpen = async (path: string): Promise<OpenedProject> => {
    // A project being opened is never moved to the Trash by a Home Undo still waiting.
    homeService?.keep(path);
    await dropReading();
    const same = currentProjectPath !== null && (await realpath(path).catch(() => path)) === (await realpath(currentProjectPath).catch(() => currentProjectPath));
    // Take the project's lock before reading it, so a headless agent write is never half seen.
    const lock = same ? null : await lockProject(path);
    // Temp files a write left when Cutroom was killed half way (this window holds the lock now).
    await cleanLeftoverTemps(dirname(path)).catch(() => 0);
    let opened: Awaited<ReturnType<typeof readProject>> | null = null;
    let restored: string | undefined;
    try {
      try {
        opened = await readProject(path);
      } catch (e) {
        // A damaged file: offer the backup kept next to it.
        if (!(e instanceof ProjectFileError)) throw e;
        const r = await offerBackup(path, e);
        if (!r) throw e;
        ({ opened, restored } = r);
      }
    } catch (e) {
      await lock?.release().catch(() => undefined);
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`"${basename(path)}" was not found. It may have been moved, renamed or deleted.`);
      throw e;
    }
    // The project is called what its file is called (a file renamed or copied in the Finder or
    // Explorer opens under its new name), so the name and the file never disagree.
    const shown = projectNameFromPath(opened.path).slice(0, LIMITS.nameLength);
    if (opened.file.doc.settings.name !== shown) {
      opened = { ...opened, file: { ...opened.file, doc: { ...opened.file.doc, settings: { ...opened.file.doc.settings, name: shown } } } };
    }
    opened = { ...opened, file: await templateStore.markMedia(opened.file) };
    try {
      // (An animation's export copy is checked and granted with its WebM; a placeholder has no file yet.)
      const checks = await checkProjectMedia(dirname(opened.path), mediaFiles(opened.file.doc.media));
      const missing = checks.filter((c) => !c.real).map((c) => c.path);
      const { realProject, realDir, allowed, ask } = await sortProjectMedia(opened.path, checks);
      for (const real of allowed) access.grant(real);

      let untrusted: string[] = [];
      if (ask.length > 0) {
        const answer = await (mainWindow ? dialog.showMessageBox(mainWindow, trustPrompt(ask)) : dialog.showMessageBox(trustPrompt(ask)));
        if (answer.response === 0) {
          for (const c of ask) access.grant(c.real);
          // Outside files are trusted for this project; files elsewhere in its folder trust the folder.
          const outside = ask.filter((c) => !c.inside);
          await trust.addFiles(await Promise.all(outside.map(async (c) => ({ real: c.real, id: await fileIdentity(c.real) }))), realProject).catch(() => undefined);
          if (ask.some((c) => c.inside)) await trust.addFolder(realDir).catch(() => undefined);
        } else {
          untrusted = ask.map((c) => c.path);
        }
      }
      const stamps: Record<string, string> = {};
      for (const c of checks) if (c.real) stamps[c.path] = await fileStamp(c.real);
      const id = newToken();
      reading = { id, path: opened.path, lock, same, doc: opened.file.doc, version: opened.file.version, name: shown };
      // Caption text that was being typed when Cutroom stopped, for this very version: put back.
      let draft: { clipId: string; text: string; timeline?: string } | undefined;
      try {
        const info = await lstat(draftPathFor(opened.path));
        if (info.isFile() && info.size < 100_000) {
          const d = JSON.parse(await readFile(draftPathFor(opened.path), 'utf8')) as { version?: unknown; clipId?: unknown; text?: unknown; timeline?: unknown };
          // On the timeline it was typed on, shown or not.
          const timeline = typeof d.timeline === 'string' ? d.timeline : activeTimelineId(opened.file.doc);
          const clip = timelineData(opened.file.doc, timeline)?.clips.find((c) => c.id === d.clipId && c.mediaId === null);
          if (d.version === opened.file.version && clip && typeof d.text === 'string' && d.text !== (clip.text ?? '')) draft = { clipId: clip.id, text: d.text, ...(typeof d.timeline === 'string' ? { timeline } : {}) };
        }
      } catch {
        // No draft (the usual case), or one that can't be read: nothing to put back.
      }
      return { path: opened.path, file: opened.file, missing, untrusted, stamps, switchId: id, ...(restored ? { restored } : {}), ...(draft ? { draft } : {}) };
    } catch (e) {
      await lock?.release().catch(() => undefined);
      throw e;
    }
  };
  /** The page wrote its last changes: the project it read is the open one now. Returns its autosave token. */
  ipcMain.handle('project:switch', async (event, id: unknown): Promise<string | null> => {
    if (!trustedSender(event)) refuse();
    const r = reading;
    if (!r || r.id !== id) return null;
    reading = null;
    return inTurn(async () => {
      // The project closed by this open goes to the Trash if it was never used (its lock kept till then).
      const old = r.same ? null : detachProject();
      if (!r.same) await setCurrentProject(r.path, { lock: r.lock });
      await rememberDisk(r.path, r.version);
      here = { ...NO_PROJECT, token: newToken(), placedName: r.name, ours: trust.isSavedProject(await realpath(r.path).catch(() => r.path)) };
      homeService?.opened(r.path);
      if (old) await retireProject(old);
      // The chat last used with this project comes back (or a new chat), before the page shows it.
      if (!r.same) await chat?.openProject(r.path).catch(() => undefined);
      return here.token;
    });
  });
  /** You stayed in the project open now (Cancel at the question): forget what was read. */
  ipcMain.handle('project:cancelOpen', async (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    if (reading && reading.id === id) await dropReading();
  });

  // ---- Templates (src/main/templates.ts). The page names a template by its id (a folder in
  // Templates, checked there) and a project only by a path this process checks: the open project, or
  // a project in the save folder. Files are only ever picked in this process's own dialogs.
  ipcMain.handle('templates:list', async (event) => {
    if (!trustedSender(event)) refuse();
    return templateStore.list();
  });
  ipcMain.handle('templates:make', async (event, projectPath: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof projectPath !== 'string' || !isProjectPath(projectPath)) throw new Error('That is not a Cutroom project.');
    const real = await realpath(projectPath).catch(() => null);
    if (!real) throw new Error('That project is not there any more.');
    const open = currentProjectPath ? await realpath(currentProjectPath).catch(() => null) : null;
    const root = await realpath(projectsRoot()).catch(() => null);
    if (real !== open && !(root && real.startsWith(root + sep))) throw new Error('Only the open project, or a project in your save folder, can become a template.');
    if (await templateStore.isTemplatePath(real)) throw new Error('This is a template already. Edit it to change it.');
    const read = await readProject(real);
    // Only media Cutroom may read for this project is copied (its media folder, a folder it saved or you
    // trusted, files you trusted, or granted now).
    const checks = await checkProjectMedia(dirname(real), mediaFiles(read.file.doc.media));
    const { allowed } = await sortProjectMedia(real, checks);
    const ok = new Set(allowed);
    const made = await templateStore.make(
      read.file,
      async (p) => {
        const r = await resolveMediaFile(p);
        return r && (ok.has(r) || access.has(r)) ? r : null;
      },
      undefined,
      // Animation files follow the app's rule for them (media/, or a folder Cutroom saved or you trusted).
      { dir: dirname(real), allowed: (r) => importAllowed(trust, real, r) },
    );
    return { id: made.id, name: made.name, slots: made.slots, rendering: made.rendering };
  });
  ipcMain.handle('templates:newProject', async (event, id: unknown): Promise<OpenedProject> => {
    if (!trustedSender(event)) refuse();
    const made = await templateStore.newProject(id);
    // Cutroom made it, in the save folder: its folder's media opens without asking.
    await trust.addSavedProject(await realpath(made.path)).catch(() => undefined);
    return readForOpen(made.path);
  });
  ipcMain.handle('templates:open', async (event, id: unknown): Promise<OpenedProject> => {
    if (!trustedSender(event)) refuse();
    return readForOpen(await templateStore.fileOf(id));
  });
  /** A template open in the editor now can't be renamed or deleted from the Templates page. */
  const refuseIfOpen = async (id: unknown, what: string) => {
    const file = await templateStore.fileOf(id);
    const open = currentProjectPath ? await realpath(currentProjectPath).catch(() => null) : null;
    if (open && dirname(open) === (await realpath(dirname(file)).catch(() => null))) throw new Error(`This template is open. Open another project first, then ${what} it.`);
  };
  ipcMain.handle('templates:rename', async (event, id: unknown, name: unknown) => {
    if (!trustedSender(event)) refuse();
    await refuseIfOpen(id, 'rename');
    return templateStore.rename(id, name);
  });
  ipcMain.handle('templates:remove', async (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    await refuseIfOpen(id, 'delete');
    await templateStore.remove(id);
  });
  ipcMain.handle('templates:export', async (event, id: unknown): Promise<string | null> => {
    if (!trustedSender(event)) refuse();
    const file = await templateStore.fileOf(id);
    const options: Electron.SaveDialogOptions = { title: 'Share template', defaultPath: join(app.getPath('documents'), `${projectNameFromPath(file)}.${TEMPLATE_EXT}`), filters: [{ name: 'Cutroom template', extensions: [TEMPLATE_EXT] }] };
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    await templateStore.exportTo(id, result.filePath);
    return result.filePath;
  });
  ipcMain.handle('templates:import', async (event) => {
    if (!trustedSender(event)) refuse();
    const result = await showOpen({ title: 'Import a template', properties: ['openFile'], filters: [{ name: 'Cutroom template', extensions: [TEMPLATE_EXT] }] });
    if (result.canceled || result.filePaths.length === 0) return null;
    return templateStore.importFrom(result.filePaths[0], { keepNotes: askKeepTemplateNotes });
  });

  ipcMain.handle('trust:count', (event) => {
    if (!trustedSender(event)) refuse();
    return trust.count;
  });

  ipcMain.handle('trust:forget', async (event) => {
    if (!trustedSender(event)) refuse();
    await trust.clear();
    access.clear();
  });

  // A new project: the open one closes (removed if empty); the new one is
  // "Untitled" (or the first free "Untitled N") and gets its file with its first save, at once.
  ipcMain.handle('project:new', async (event) => {
    if (!trustedSender(event)) refuse();
    return inTurn(() => startNewProject());
  });
  // At start: a project double-clicked or named on the command line is opened by the page
  // ("openPending"); otherwise Home (every time Cutroom starts). Test runs that
  // predate Home start with a new project instead (CUTROOM_SKIP_HOME=1, unpackaged builds only).
  ipcMain.handle('project:start', async (event) => {
    if (!trustedSender(event)) refuse();
    startAnswered = true;
    if (pendingTemplate) setTimeout(() => void importPendingTemplate(), 0);
    const home = app.isPackaged || process.env.CUTROOM_SKIP_HOME !== '1';
    if (pendingOpen) return { pending: true, ...(home ? { home: true } : {}) };
    if (home) return { pending: false, home: true };
    return { pending: false, ...(await inTurn(() => startNewProject())) };
  });

  // ---- Home ----
  homeService = registerHomeIpc({
    trusted: (event) => trustedSender(event),
    userData: app.getPath('userData'),
    projectsRoot: () => projectsRoot(),
    openPath: () => currentProjectPath,
    allowedMedia: async (path, checks) => (await sortProjectMedia(path, checks)).allowed,
    trash: (p) => trashItem(p),
    moved: async (from, to, folder) => {
      await trust.moveProject(from, to, folder);
      await chat?.projectMoved(from, to, folder);
    },
    copied: async (from, to) => {
      if (trust.isSavedProject(from)) await trust.addSavedProject(to);
    },
    trashed: (real) => trust.forgetProject(real, null),
    ours: (real) => trust.isSavedProject(real),
    isTemplate: (path) => templateStore.isTemplatePath(path),
    // Test runs wait less for the toast's Undo (unpackaged builds only).
    ...(!app.isPackaged && Number(process.env.CUTROOM_TRASH_UNDO_MS) > 0 ? { trashDelayMs: Number(process.env.CUTROOM_TRASH_UNDO_MS) } : {}),
  });
  /** A ticket for project:open, for a path this process chose (a Home row, an agent's listed project). */
  pickTicket = (path: string) => {
    const ticket = newToken();
    picked.clear();
    picked.set(ticket, path);
    return ticket;
  };
  // Open a project from Home: a ticket for the usual open (lock, read, trust prompt, switch).
  ipcMain.handle('home:open', (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    const path = homeService?.pathOf(String(id)) ?? null;
    return path ? pickTicket(path) : null;
  });
  // Back to Home: the open project's last changes are written by the page first; then it closes here
  // (a new project that never had anything in it goes to the Trash, as when another project opens).
  ipcMain.handle('home:leave', (event) => {
    if (!trustedSender(event)) refuse();
    return inTurn(() => closeProjectForAgents());
  });

  ipcMain.handle('settings:get', (event) => {
    if (!trustedSender(event)) refuse();
    return settings.get();
  });

  ipcMain.handle('settings:change', async (event, change: unknown) => {
    if (!trustedSender(event)) refuse();
    const next = await settings.change(change);
    nativeTheme.themeSource = next.theme;
    mainWindow?.setBackgroundColor(deskColor());
    // Another speech-to-text model: get it ready in the background.
    onCaptionModel();
    // Check for updates turned on or off: the next check is planned (or dropped) at once.
    updates?.settingChanged();
    return next;
  });

  // The update check: the page reads the view and answers the notice; it never sends a link.
  ipcMain.handle('updates:get', (event) => {
    if (!trustedSender(event)) refuse();
    return updates?.view() ?? null;
  });
  ipcMain.handle('updates:checkNow', async (event) => {
    if (!trustedSender(event)) refuse();
    return (await updates?.checkNow()) ?? null;
  });
  ipcMain.handle('updates:skip', async (event) => {
    if (!trustedSender(event)) refuse();
    return (await updates?.skip()) ?? null;
  });
  ipcMain.handle('updates:seen', async (event) => {
    if (!trustedSender(event)) refuse();
    return (await updates?.noticeSeen()) ?? null;
  });
  // Download or What's new: the link the server gave (checked against the releases page's address when it was read).
  ipcMain.handle('updates:open', async (event, kind: unknown) => {
    if (!trustedSender(event)) refuse();
    const link = updates?.link(kind === 'download' ? 'download' : 'notes');
    if (!link) return false;
    if (openInactive) {
      const g = globalThis as { __cutroomOpenedLinks?: string[] };
      (g.__cutroomOpenedLinks ??= []).push(link);
    } else await shell.openExternal(link);
    return true;
  });

  // Font files are user-picked files: only the main process's own dialog can add one.
  ipcMain.handle('settings:importFont', async (event) => {
    if (!trustedSender(event)) refuse();
    const result = await showOpen({
      title: 'Load a font file',
      properties: ['openFile'],
      filters: [{ name: 'Fonts', extensions: FONT_FILE_EXTENSIONS }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const font = await settings.importFont(result.filePaths[0]);
    const next = await settings.change({ uiFont: { kind: 'file', id: font.id } });
    return { settings: next, font };
  });

  // Where new projects are saved: chosen with a folder dialog here (the page never sends a path).
  ipcMain.handle('settings:chooseProjectsFolder', async (event) => {
    if (!trustedSender(event)) refuse();
    const result = await showOpen({ title: 'Folder for new projects', defaultPath: projectsRoot(), properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || result.filePaths.length === 0) return null;
    return settings.setProjectsFolder(result.filePaths[0]);
  });
  ipcMain.handle('settings:resetProjectsFolder', async (event) => {
    if (!trustedSender(event)) refuse();
    return settings.setProjectsFolder(null);
  });
  ipcMain.handle('settings:projectsFolder', async (event) => {
    if (!trustedSender(event)) refuse();
    return projectsRoot();
  });

  ipcMain.handle('settings:fontData', async (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    return settings.fontData(id);
  });

  // The page says whether its latest changes are on disk yet (closing saves them first).
  ipcMain.on('window:dirty', (event, dirty: unknown) => {
    if (!trustedSender(event)) return;
    windowUnsaved = dirty === true;
  });
  // The page saved before closing (or you chose to close without saving): close, and quit when a quit is waiting.
  ipcMain.on('window:close', (event) => {
    if (!trustedSender(event)) return;
    closeNow();
  });
  // Closing, the changes could not be saved: ask what to do. 0: the page saves them somewhere
  // else (then closes, or asks again); 1: close without them; 2: stay.
  ipcMain.handle('window:closeUnsaved', async (event, reason: unknown) => {
    if (!trustedSender(event)) refuse();
    if (closeFlush) clearTimeout(closeFlush);
    closeFlush = null;
    const answer = await askUnsavedClose(typeof reason === 'string' ? reason.slice(0, 2000) : '');
    unsavedAnswer(answer);
    return answer;
  });
  ipcMain.on('window:title', (event, title: unknown) => {
    if (!trustedSender(event)) return;
    if (typeof title === 'string') mainWindow?.setTitle(title.slice(0, 300));
  });

  // Copy a timecode to the clipboard. Only timecode-shaped text is accepted
  // (HH:MM:SS:FF, with ; for drop frame or . for milliseconds), so the page can
  // never put arbitrary text there. Test runs keep it in memory instead, so a
  // test never overwrites what you copied.
  // Full-screen video mode (the preview covers the window): the window goes full screen with it.
  // When the mode ends, the window goes back only if the mode made it full screen (a window that
  // already was stays so). A test window (shown inactive) never takes over the screen: the request
  // is only noted.
  let videoMadeFullScreen = false;
  ipcMain.handle('window:videoFullScreen', (event, on: unknown) => {
    if (!trustedSender(event) || !mainWindow || mainWindow.isDestroyed()) return false;
    const want = on === true;
    if (openInactive) {
      (globalThis as { __cutroomTestVideoFullScreen?: boolean[] }).__cutroomTestVideoFullScreen ??= [];
      (globalThis as { __cutroomTestVideoFullScreen?: boolean[] }).__cutroomTestVideoFullScreen!.push(want);
      return false;
    }
    if (want) {
      if (!mainWindow.isFullScreen()) {
        videoMadeFullScreen = true;
        mainWindow.setFullScreen(true);
      }
    } else if (videoMadeFullScreen) {
      videoMadeFullScreen = false;
      if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    }
    return true;
  });
  ipcMain.on('clipboard:writeText', (event, text: unknown) => {
    if (!trustedSender(event) || typeof text !== 'string' || !TIMECODE_RE.test(text)) return;
    const value = text;
    if (openInactive) (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard = value;
    else clipboard.writeText(value);
  });
}

/**
 * The one prompt for media a project wants to read. It lists real paths (what
 * will actually be read), says when a name is a link to somewhere else, and
 * strips control characters so a file name can't disguise itself.
 */
export function trustPrompt(ask: (ProjectMediaCheck & { real: string })[]): Electron.MessageBoxOptions {
  const line = (c: ProjectMediaCheck & { real: string }) =>
    c.viaLink ? `${displayPath(c.real)}\n   (the project names it ${displayPath(c.path)}, a link)` : displayPath(c.real);
  const inside = ask.filter((c) => c.inside);
  const outside = ask.filter((c) => !c.inside);
  const parts: string[] = [];
  const list = (items: typeof ask) => items.slice(0, 10).map(line).join('\n') + (items.length > 10 ? `\n...and ${items.length - 10} more` : '');
  if (outside.length) parts.push(`Outside the project folder:\n${list(outside)}`);
  if (inside.length) parts.push(`In the project folder (not its media folder):\n${list(inside)}`);
  const n = ask.length;
  return {
    type: 'question',
    buttons: ['Trust these files', "Don't load them"],
    defaultId: 1,
    cancelId: 1,
    message: `This project wants to read ${n} media file${n > 1 ? 's' : ''} you haven't opened in Cutroom.`,
    detail: `Cutroom only reads them if you trust them. Only do this for projects you made or got from someone you trust.\n\n${parts.join('\n\n')}`,
  };
}

/**
 * The page loads from app://cutroom/ (see appProtocol.ts), so nothing in the
 * app needs file: URLs: every file: request is refused. A <video
 * src="file:///..."> can't bypass the media gate, and the page can't read its
 * own bundle or anything else through file:.
 */
function lockFileProtocol(): void {
  protocol.handle('file', () => new Response(null, { status: 403 }));
}

/** The editor needs no browser permissions (camera, notifications, and so on): refuse them all. */
function denyPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

if (singleInstance) void app.whenReady().then(async () => {
  trust = new TrustStore(join(app.getPath('userData'), 'trusted-media.json'));
  await trust.load();
  settings = new SettingsStore(app.getPath('userData'));
  nativeTheme.themeSource = (await settings.load()).theme;
  denyPermissions();
  // Leftovers from a crash or a forced quit: unfinished reversed copies and export work folders.
  cleanProxyLeftovers(join(app.getPath('userData'), 'proxies'));
  // The SDR copies exports keep of HDR clips (export/hdrCopies.ts): back under their limit, half-written ones gone.
  void trimCopies(join(app.getPath('userData'), 'hdr-export-copies'));
  // HEIC / HEIF photos' display copies (heif.ts): half-made ones go, the folder stays under its cap.
  setStillCacheDir(join(app.getPath('userData'), 'stills'));
  cleanStillCache();
  setUpOwnFfmpeg();
  // From source on macOS outside the local Cutroom.app (npm run dev runs plain Electron): the Dock shows Cutroom's icon.
  if (process.platform === 'darwin' && !app.isPackaged && !process.execPath.includes('/Cutroom.app/')) {
    const dockIcon = iconFile('cutroom-1024.png');
    if (dockIcon) app.dock?.setIcon(dockIcon);
  }
  // macOS: HDR preview copies come from Apple's engine (appleCopy.ts). A release ships the helper
  // in resources/sdrcopy; development compiles native/mac/cutroom-sdrcopy.swift once. It is looked
  // for now, in the background, so the first copy does not wait for a compile.
  if (process.platform === 'darwin') {
    const swift = join('native', 'mac', 'cutroom-sdrcopy.swift');
    setAppleHelperPlaces({ packagedDir: join(process.resourcesPath, 'sdrcopy'), sources: app.isPackaged ? [] : [join(app.getAppPath(), swift), resolvePath(__dirname, '..', '..', swift)] });
    void findAppleHelper();
  }
  await rm(join(app.getPath('userData'), 'export-work'), { recursive: true, force: true }).catch(() => undefined);
  lockFileProtocol();
  await handleAppProtocol(rendererDir);
  // Media may be read cross-origin (for Web Audio volume and fades) by our own page only.
  handleMediaProtocol(access, [devServerUrl ? new URL(devServerUrl).origin : APP_ORIGIN], (real) => (isHeifPath(real) ? stillCopyFor(real) : Promise.resolve(real)));
  registerIpc();
  // The update check: a little after start, in the background, at most once a day.
  // A test server (CUTROOM_UPDATE_URL, builds from source only) is asked a second after start; the real one after 20 s.
  const updateFrom = updateSource(process.env, app.isPackaged, UPDATE_ENDPOINT);
  updates = new UpdateChecker({
    file: join(app.getPath('userData'), 'updates.json'),
    current: app.getVersion(),
    os: updateOs(process.platform),
    arch: updateArch(process.arch),
    endpoint: updateFrom.endpoint,
    testServer: updateFrom.testServer,
    enabled: () => settings.get().updates.check,
    fetch: globalThis.fetch as unknown as FetchFn,
    onChange: (view) => mainWindow?.webContents.send('updates:view', view),
  });
  void updates.start(updateFrom.testServer ? 1000 : 20_000);
  // Audio kit: the sound effects ship in resources/sfx (the checkout's resources/sfx in development).
  setSoundEffectsDir([join(process.resourcesPath, 'sfx'), join(app.getAppPath(), 'resources', 'sfx'), resolvePath(__dirname, '..', '..', 'resources', 'sfx')]);
  registerAudioKitIpc({ trusted: (e) => trustedSender(e), access, queue: ffmpegJobs, enhancedDir: enhancedDirIn(app.getPath('userData')), projectPath: () => currentProjectPath, onEnhance: (path, done) => taskHooks.enhanceCopy(path, done) });
  // Render machines: the list, Settings' controls and the router the jobs below use.
  machines = await setUpMachines({ trusted: (event) => trustedSender(event), window: () => mainWindow, workerDir: join(__dirname, '../worker') }).catch((e: unknown) => {
    console.warn(`[cutroom] Render machines are off: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  await startAgents();
  // Animation renders: the locked render page and the Tasks panel's controls.
  animations = await setUpAnimations({
    tasks,
    host: agentHost!,
    trust: () => trust,
    grant: (real) => access.grant(real),
    trusted: (event) => trustedSender(event),
    pageDir: rendererDir,
    preload: join(__dirname, '../preload/animation.js'),
    ffmpeg: () => findTool('ffmpeg'),
    machines,
  }).catch((e: unknown) => {
    console.warn(`[cutroom] Animations are off: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  // Remove background: the locked model page, its jobs in Tasks, the editor's asks.
  cutouts = await setUpCutouts({
    tasks,
    access,
    trusted: (event) => trustedSender(event),
    pageDir: rendererDir,
    preload: join(__dirname, '../preload/cutout.js'),
    utility: join(__dirname, 'cutoutUtility.js'),
    ffmpeg: () => findTool('ffmpeg'),
    send: (states) => mainWindow?.webContents.send('cutout:states', states),
    machines,
  }).catch((e: unknown) => {
    console.warn(`[cutroom] Remove background is off: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  // Agents read each clip's Remove background status in read_project.
  if (cutouts) setCutoutLookup((path, fps, clip) => cutouts?.statusFor(path, fps, clip) ?? null);
  // The "covers the subject" check: the locked face page, opened only when there is a frame to read.
  subjects = await setUpSubjectCheck({
    access,
    trusted: (event) => trustedSender(event),
    pageDir: rendererDir,
    preload: join(__dirname, '../preload/subject.js'),
    ffmpeg: () => findTool('ffmpeg'),
  }).catch((e: unknown) => {
    console.warn(`[cutroom] The face check is off: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  startCaptions();
  buildMenu();
  createWindow();
  app.on('activate', () => {
    // (Hidden helper pages, such as the face check's, are windows too: only the editor's counts.)
    if (!mainWindow) createWindow();
  });
});

// ---------------------------------------------------------------- agents

let agentHost: RendererHost | null = null;
let agentService: AgentService | null = null;
let mcpServer: McpHttpServer | null = null;
let agentAccess: AgentAccess | null = null;
let agentError: string | undefined;
/** Shown in Settings > Agents when the address and token changed at start. */
let agentNotice: string | undefined;

/** The window closed (or the app quits): the project is no longer open here. */
async function closeProjectForAgents(): Promise<void> {
  chat?.stop();
  const old = detachProject();
  here = { ...NO_PROJECT };
  await setCurrentProject(null).catch(() => undefined);
  diskState = null;
  // A new project never used goes to the Trash.
  await retireProject(old);
}
/** The closing above, while it runs (a quit waits for it). */
let closingProject: Promise<void> | null = null;

/** The tool context every agent connection shares; identity is added per connection. */
function toolEnvBase(): Omit<ToolEnv, 'author'> {
  const host = agentHost!;
  return {
    service: agentService!,
    preview: async (req, signal) => renderPreview((await host.snapshot()).file, req, host.previewEnv(signal)),
    look: async (req, signal) => lookAtFootage((await host.snapshot()).file, req, { ...host.previewEnv(signal), cutSound }),
    fps: async () => (await host.snapshot()).file.doc.settings.fps,
    projects: agentProjects,
    ...(machines ? { machines: machinesForAgents() } : {}),
    // Read on every call: a skill turned off in Settings is gone from the next list and cannot be opened.
    skills: () => enabledSkills(shippedSkills(), settings.get().skills.off),
    version: app.getVersion(),
  };
}

/** Claude's render machine tools (the chat), made once. */
let agentMachineAccess: MachinesAccess | null = null;
function machinesForAgents(): MachinesAccess {
  agentMachineAccess ??= agentMachines({
    svc: machines!,
    tasks,
    snapshot: () => agentHost!.snapshot(),
    renderAnimations: (ids) => animations?.render(ids),
    cancelAnimation: (id) => animations?.renders.cancel(id),
    grant: (p) => access.grant(p),
    downloads: join(app.getPath('userData'), 'render-machines', 'downloads'),
  });
  return agentMachineAccess;
}

/** The project open now, as a real path (null on Home). */
async function openReal(): Promise<string | null> {
  return currentProjectPath ? realpath(currentProjectPath).catch(() => currentProjectPath) : null;
}

/** Agents outside the app list, open and make projects (the same list as Home). */
const agentProjects: NonNullable<ToolEnv['projects']> = {
  async list(query) {
    if (!homeService) throw new CommandError('Cutroom is still starting. Try again in a moment.');
    const l = await homeService.list();
    return { saveFolder: l.root, open: await openReal(), projects: agentRows(l.projects, query) };
  },
  async open(path) {
    if (!homeService || !agentHost) throw new CommandError('Cutroom is still starting. Try again in a moment.');
    const real = await realpath(path).catch(() => null);
    const row = real ? (await homeService.list()).projects.find((p) => p.path === real) : undefined;
    if (!row) throw new CommandError('That is not one of the projects list_projects gives. Call list_projects and pass a path from it.');
    if (row.path !== (await openReal())) await agentHost.openProject(pickTicket(row.path));
    const now = await openReal();
    if (now !== row.path) throw new CommandError('The project was not opened (the person cancelled, or it could not be read).');
    return { name: projectNameFromPath(now), path: now };
  },
  async create(o) {
    if (!agentHost) throw new CommandError('Cutroom is still starting. Try again in a moment.');
    const r = await agentHost.createProject(o);
    return { name: r.name, path: await openReal(), width: r.width, height: r.height };
  },
};

/** Tell a headless `cutroom mcp` which projects this app has open (so it never writes to them). */
async function publishAppState(): Promise<void> {
  if (!mcpServer) return;
  const projects = currentProjectPath ? [await realpath(currentProjectPath).catch(() => currentProjectPath!)] : [];
  await writeAppState(app.getPath('userData'), { pid: process.pid, port: mcpServer.port, projects }).catch(() => undefined);
}

/** One key per outside agent (the Agents page), with the older shared token as one of them. */
let agentKeys: AgentKeyStore | null = null;

async function startMcp(): Promise<void> {
  const dir = app.getPath('userData');
  if (!agentKeys) {
    // An install from an early version: its single token becomes the "Key from an earlier
    // version" (old setups keep working until you revoke it), and the local `cutroom mcp`
    // command gets a new internal key of its own, so revoking that entry never breaks it.
    const before = existsSync(join(dir, KEYS_FILE)) ? null : await readAccess(dir);
    agentKeys = new AgentKeyStore(dir, () => agentAccess?.token ?? '');
    await agentKeys.load(before?.token ?? null);
    if (before) await writeAccess(dir, { token: newToken(), port: before.port });
  }
  agentAccess = await loadOrCreateAccess(dir);
  const authorize = (h: string | undefined) => agentKeys?.match(h) ?? null;
  try {
    mcpServer = await startMcpHttpServer({
      authorize,
      port: agentAccess.port,
      envFor: () => toolEnvBase(),
      projectTools: true,
      onSessionEnd: (owner) => {
        void agentService?.endSession(owner);
        endAgentStt(owner);
      },
    });
    agentError = undefined;
    agentNotice = undefined;
    // The saved port was taken by something else. Agents still configured for it would
    // send the token there, so the token is replaced too: whatever holds the old port
    // only ever sees a token that no longer works. Keep the new pair for next time.
    if (mcpServer.port !== agentAccess.port) {
      const token = newToken();
      await mcpServer.close();
      agentAccess = { token, port: 0 };
      // Agents set up for the old address may have sent their keys to whatever holds it now.
      await agentKeys?.revokeAll();
      mcpServer = await startMcpHttpServer({
        authorize,
        port: 0,
        envFor: () => toolEnvBase(),
        projectTools: true,
        onSessionEnd: (owner) => {
          void agentService?.endSession(owner);
          endAgentStt(owner);
        },
      });
      agentAccess = { token, port: mcpServer.port };
      await writeAccess(dir, agentAccess);
      agentNotice = "Another program took Cutroom's usual address, so Cutroom moved to a new one and switched off every agent key to keep them safe. Connect your agents again on the Agents page.";
    }
    await publishAppState();
  } catch (e) {
    mcpServer = null;
    agentError = `Agents can't connect: the agent server could not start (${e instanceof Error ? e.message : String(e)}).`;
  }
}

/** Templates and saved presets for agents (api/templateApi.ts). */
function agentTemplates(): TemplateHost {
  return {
    list: () => templateStore.list(),
    // The script's project as it is now; only media the app may read is copied.
    make: async (file, name) => {
      const path = currentProjectPath;
      const real = path ? await realpath(path).catch(() => null) : null;
      return templateStore.make(file, (p) => access.check(p), name, real ? { dir: dirname(real), allowed: (r) => importAllowed(trust, real, r) } : undefined);
    },
    newProject: async (id) => {
      const made = await templateStore.newProject(id);
      await trust.addSavedProject(await realpath(made.path)).catch(() => undefined);
      return made;
    },
    presets: async () => {
      const s = settings.get();
      return { captionStyle: s.textPresets.map((p) => ({ name: p.name, style: p.style })), textAnimation: s.animPresets.map((p) => ({ name: p.name, animation: p.animation })), exportSettings: s.exportPresets.map((p) => ({ name: p.name, options: p.options })) };
    },
    savePreset: async (kind, name, value) => {
      const s = settings.get();
      if (kind === 'captionStyle') await settings.change({ textPresets: [...s.textPresets.filter((p) => p.name !== name), { name, style: value }] });
      else if (kind === 'textAnimation') await settings.change({ animPresets: [...s.animPresets.filter((p) => p.name !== name), { name, animation: value }] });
      else await settings.change({ exportPresets: [...s.exportPresets.filter((p) => p.name !== name), { name, options: value }] });
      mainWindow?.webContents.send('settings:changed');
    },
  };
}

async function startAgents(): Promise<void> {
  agentHost = new RendererHost({
    window: () => mainWindow,
    trusted: (event) => trustedSender(event),
    access,
    trust: () => trust,
    queue: ffmpegJobs,
    projectPath: () => currentProjectPath,
    previewDir: join(app.getPath('userData'), 'agent-previews'),
    freeProjectName: async (name) => {
      const place = await freePlace(currentProjectPath, name, await placeRoot(currentProjectPath));
      return { name: place.name, clash: place.clash };
    },
    renderAnimations: (ids) => animations?.render(ids),
    animationStatus: (id) => animations?.renders.status(id) ?? null,
    templates: agentTemplates(),
    cutouts: (doc) => cutouts?.exportMattes(doc) ?? new Map(),
    captions: {
      transcribe: (path, from, to, language, keywords, waitMs, owner) => (stt ? agentTranscribe(path, from, to, language, keywords, waitMs, owner) : Promise.resolve({ state: 'failed' as const, error: 'Speech-to-text is not ready yet. Try again in a moment.' })),
      model: () => captionModel(),
      ai: (words, rules, language, signal) => runCaptionAi(words, rules, language, signal),
    },
  });
  agentService = new AgentService(agentHost, { workerPath: join(__dirname, 'sandboxWorker.js'), queue: ffmpegJobs, maxWaitingPreviews: 2, renderFailures: () => animations?.renders.failures() ?? new Map(), animations: { status: (id) => animations?.renders.status(id) ?? null, waitFor: (id, ms, signal) => animations?.renders.waitFor(id, ms, signal) ?? Promise.resolve() }, ...(subjects ? { subjects } : {}), cutSound });
  await startMcp();
  startChat();

  // The page gets the address only: keys reach it only through the Agents page's Show.
  const connection = (): AgentConnection => ({
    url: mcpServer?.url ?? null,
    token: '',
    command: null,
    ...(agentError ? { error: agentError } : {}),
    ...(agentNotice ? { notice: agentNotice } : {}),
  });
  ipcMain.handle('agent:connection', (event) => {
    if (!trustedSender(event)) refuse();
    return connection();
  });
  // The page never passes text to copy: it names what, and the main process writes it.
  ipcMain.handle('agent:copy', (event, what: unknown) => {
    if (!trustedSender(event)) refuse();
    // Only the address: keys are copied from the Agents page, one per agent.
    const value = what === 'url' ? connection().url : null;
    if (!value) return false;
    if (openInactive) (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard = value;
    else clipboard.writeText(value);
    return true;
  });
  // ---- the Agents page: one key per agent, the chat's setup checks ----
  const keyList = () => {
    const activity = mcpServer?.keyActivity() ?? {};
    return {
      url: mcpServer?.url ?? null,
      ...(agentError ? { error: agentError } : {}),
      keys: (agentKeys?.list() ?? []).map((k) => ({ ...k, connected: (activity[k.id]?.sessions ?? 0) > 0, lastUsed: activity[k.id]?.lastUsed ?? null, clientName: activity[k.id]?.client ?? null })),
      stdio: stdioForProject(),
    };
  };
  /** The local server for the open project (Cursor's "command" format), when the project is saved and this checkout has the cutroom command. */
  const stdioForProject = () => {
    // This checkout's cutroom command (the built main process is in out/main or out-e2e/main).
    const bin = [join(app.getAppPath(), 'bin', 'cutroom.mjs'), resolvePath(__dirname, '..', '..', 'bin', 'cutroom.mjs')].find((b) => existsSync(b));
    return currentProjectPath && bin ? stdioLaunch(bin, currentProjectPath) : null;
  };
  ipcMain.handle('agents:list', (event) => {
    if (!trustedSender(event)) refuse();
    return keyList();
  });
  // Settings > Agents > Skills: every skill that ships with the app, and whether it is on.
  ipcMain.handle('skills:list', (event): SkillRow[] => {
    if (!trustedSender(event)) refuse();
    const off = settings.get().skills.off;
    return shippedSkills().map((s) => ({ name: s.name, title: skillTitle(s.name), line: skillLine(s.description), on: !off.includes(s.name) }));
  });
  ipcMain.handle('agents:create', async (event, name: unknown, client: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!agentKeys) throw new Error("Agents can't connect right now: the agent server isn't running.");
    return agentKeys.create(name, client);
  });
  ipcMain.handle('agents:rename', async (event, id: unknown, name: unknown) => {
    if (!trustedSender(event)) refuse();
    await agentKeys?.rename(id, name);
    return keyList();
  });
  ipcMain.handle('agents:revoke', async (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    const done = (await agentKeys?.revoke(id)) ?? false;
    // Its connections end at once.
    if (done && typeof id === 'string') mcpServer?.closeKey(id);
    return keyList();
  });
  // The key itself only when you press Show (never in the list).
  ipcMain.handle('agents:reveal', (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    return agentKeys?.token(id) ?? null;
  });
  // Copy a key's setup snippet (or the key): the main process writes the real key to the clipboard.
  ipcMain.handle('agents:copy', (event, id: unknown, client: unknown, what: unknown) => {
    if (!trustedSender(event)) refuse();
    // The local server's setup has no key in it (it uses its own).
    const local = what === 'stdio' ? stdioForProject() : null;
    if (what === 'stdio' && !local) return false;
    const key = agentKeys?.token(id);
    const kind = (['claude-code', 'codex', 'cursor', 'other'] as const).find((c) => c === client);
    if (!local && (!key || !kind || !mcpServer)) return false;
    const value = local ? cursorStdioSnippet(local) : what === 'key' ? key! : agentSnippet(kind!, mcpServer!.url, key!);
    if (openInactive) (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard = value;
    else clipboard.writeText(value);
    return true;
  });
  ipcMain.handle('chat:setup', async (event) => {
    if (!trustedSender(event)) refuse();
    return chatSetupStatus();
  });
  // The Anthropic API key (Settings > Agents). The page sends a key once to save it and never gets it
  // back: both calls answer with the setup state (saved or not, the last four characters).
  ipcMain.handle('chat:keySave', async (event, key: unknown) => {
    if (!trustedSender(event)) refuse();
    await (await apiKeyStore()).save(key);
    // Another account may offer other models.
    void chatModels?.refresh(true).catch(() => undefined);
    return chatSetupStatus();
  });
  ipcMain.handle('chat:keyRemove', async (event) => {
    if (!trustedSender(event)) refuse();
    await (await apiKeyStore()).remove();
    void chatModels?.refresh(true).catch(() => undefined);
    return chatSetupStatus();
  });

  ipcMain.handle('agent:newToken', async (event) => {
    if (!trustedSender(event)) refuse();
    const dir = app.getPath('userData');
    const port = mcpServer?.port ?? agentAccess?.port ?? 0;
    await mcpServer?.close();
    mcpServer = null;
    await writeAccess(dir, { token: newToken(), port: port || (agentAccess?.port ?? 0) });
    await startMcp();
    return connection();
  });
}

/**
 * Speech-to-text for chat attachments: the same whisper.cpp command and model auto captions use
 * (downloaded and checked in the background the first time Cutroom opens). The first
 * 10 minutes are transcribed locally; nothing is sent to a speech service. Until they are ready,
 * attachments still send frames and timing, and say there is no transcript.
 */
async function transcribe(file: string, seconds: number, signal?: AbortSignal): Promise<string | null> {
  const testDir = !app.isPackaged ? process.env.CUTROOM_STT_DIR : undefined;
  const dir = testDir && isAbsolute(testDir) ? testDir : join(app.getPath('userData'), 'stt');
  const ffmpeg = findTool('ffmpeg');
  const model = captionModel();
  // Only a checked command (yours, nobody else can change it, every file as installed) and a checked model.
  const bin = await installedBinary(dir);
  if (!ffmpeg || !bin || !(await modelReady(dir, model))) return null;
  try {
    // The same run as auto captions: its own folder (the tools' current folder), the format
    // whitelist, under the watchdog.
    await mkdir(join(dir, 'work'), { recursive: true, mode: 0o700 });
    const r = await transcribeAudio({ bin, model: sttModelPath(dir, model), modelId: model, ffmpeg, file, from: 0, to: seconds, language: 'auto', workDir: join(dir, 'work'), signal });
    const text = r.words.map((w) => w.text).join(' ').trim();
    return text ? text.slice(0, 50_000) : null;
  } catch {
    return null;
  }
}

/** The Anthropic API key store, loaded once (after the app is ready: the system's encryption needs that). */
let apiKeys: Promise<ApiKeyStore> | null = null;
/** The same store once it has loaded (for callers that cannot wait). */
let apiKeysLoaded: ApiKeyStore | null = null;
function apiKeyStore(): Promise<ApiKeyStore> {
  apiKeys ??= (async () => {
    const store = new ApiKeyStore(app.getPath('userData'), keyCrypt());
    await store.load();
    apiKeysLoaded = store;
    return store;
  })();
  return apiKeys;
}

/**
 * How the key is encrypted: the system's own store through Electron safeStorage. A test run never
 * touches the real Keychain (it would ask for a password): it uses a stand-in that only scrambles,
 * or none at all when CUTROOM_SETUP_MOCK has "no-encryption" (unpackaged builds only).
 */
function keyCrypt(): KeyCrypt {
  if (!app.isPackaged && (process.env.CUTROOM_CHAT_MOCK === '1' || openInactive)) {
    const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
    const on = !(process.env.CUTROOM_SETUP_MOCK ?? '').includes('no-encryption');
    return { available: async () => on, encrypt: async (text) => flip(Buffer.from(text, 'utf8')), decrypt: async (data) => flip(data).toString('utf8') };
  }
  return safeStorageCrypt(safeStorage);
}

/**
 * The chat's setup state (Settings, the Agents page and the first-run card): a key saved in Cutroom,
 * or this computer's Claude Code setup, or nothing found. For the computer's setup only names and
 * existence are looked at, never a credential: variables in the environment Cutroom started with, the
 * program's credentials file (~/.claude/.credentials.json), and on macOS its Keychain item.
 */
async function chatSetupStatus(): Promise<ChatSetup> {
  const key = (await apiKeyStore()).status();
  const signedIn = await computerSignedIn();
  const state = chatSetupState({ keySaved: key.saved, envCredentials: !chatSetupMocked() && envHasCredentials(process.env), signedIn });
  return { state, unsure: state === 'none' && signedIn === null, key };
}

/** Test runs say what the computer has (unpackaged builds only), so no test reads this machine. */
function chatSetupMocked(): boolean {
  return !app.isPackaged && Boolean(process.env.CUTROOM_SETUP_MOCK);
}

/** Has the Claude Code program saved a sign-in on this computer? Null: could not tell. */
async function computerSignedIn(): Promise<boolean | null> {
  if (chatSetupMocked()) {
    const m = process.env.CUTROOM_SETUP_MOCK!;
    return m.includes('signed-in') ? true : m.includes('signed-out') ? false : null;
  }
  const home = app.getPath('home');
  let signedIn: boolean | null = existsSync(join(home, '.claude', '.credentials.json')) ? true : null;
  if (!signedIn && process.platform === 'darwin') {
    signedIn = await new Promise<boolean>((resolve) => {
      // Exit status only: without -w the secret is never printed.
      const p = spawn('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials'], { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code: number | null) => resolve(code === 0));
    });
  }
  return signedIn;
}

// ---- auto captions: speech-to-text on this computer, and the Claude rules ----

let stt: SttService | null = null;
/** Settings changed: get the model in use ready (set up in startCaptions). */
let onCaptionModel: () => void = () => undefined;
/** Transcriptions running for the page, by job id (Cancel stops them). */
const sttJobs = new Map<string, AbortController>();
/** Transcriptions agents asked for (generateCaptions), shared by everyone asking for the same part. */
const agentSttJobs = new AgentSttJobs<{ r: SttResult; model: string }>({
  perAgent: STT_JOBS_PER_AGENT,
  total: STT_JOBS_TOTAL,
  keepMs: 30 * 60_000,
  describe: (e) => (e instanceof SttSetupError ? setupWords(e) : e instanceof TranscribeError ? e.message : "Couldn't make captions."),
});
/** An agent's connection ended (null: every agent): its speech-to-text jobs stop unless another agent waits for them. */
function endAgentStt(owner: string | null): void {
  agentSttJobs.endOwner(owner);
}

/** The model in use: Settings, or (tests only, unpackaged) CUTROOM_STT_MODEL. */
function captionModel(): SttModelId {
  const forced = !app.isPackaged ? process.env.CUTROOM_STT_MODEL : undefined;
  if (forced === 'tiny.en' || forced === 'small' || forced === 'best') return forced;
  return settings.get().captions.model;
}

/**
 * Cutroom's own ffmpeg and ffprobe (ffmpegBundle.ts), with libplacebo for THE tone map: the copy
 * inside a release (resources/ffmpeg); else the one installed in the data folder, downloaded once
 * in the background on Linux and Windows (pinned and checked). Until it is there the system's
 * ffmpeg is used. macOS has no download: a release ships its build, development uses the local
 * build (findTool looks in ~/.cutroom/ffmpeg).
 */
function setUpOwnFfmpeg(): void {
  const packaged = toolsIn(join(process.resourcesPath, 'ffmpeg'));
  if (packaged) {
    setOwnTools(packaged);
    console.info(`[cutroom] ffmpeg: the one Cutroom ships, in ${dirname(packaged.ffmpeg)}`);
    return;
  }
  const testDir = !app.isPackaged ? process.env.CUTROOM_FFMPEG_DIR : undefined;
  const dir = testDir && isAbsolute(testDir) ? testDir : join(app.getPath('userData'), 'ffmpeg');
  const offline = !app.isPackaged && process.env.CUTROOM_FFMPEG_OFFLINE === '1';
  void (async () => {
    const have = await installedFfmpeg(dir);
    if (have) return setOwnTools(have);
    if (offline || !FFMPEG_RELEASES[`${process.platform}-${process.arch}`]) return;
    try {
      setOwnTools(await ensureBundledFfmpeg(dir));
      console.info(`[cutroom] Cutroom's ffmpeg is installed in ${dir}`);
    } catch (e) {
      console.warn(`[cutroom] Cutroom's ffmpeg could not be installed (${e instanceof Error ? e.message : String(e)}); using the system's ffmpeg.`);
    }
  })();
}

function startCaptions(): void {
  const testDir = !app.isPackaged ? process.env.CUTROOM_STT_DIR : undefined;
  const dir = testDir && isAbsolute(testDir) ? testDir : join(app.getPath('userData'), 'stt');
  const offline = !app.isPackaged && process.env.CUTROOM_STT_OFFLINE === '1';
  // Its own queue: one transcription at a time, never in the way of exports or previews.
  const queue = new JobQueue(1);
  // Run folders and processes a crash or forced quit left (their pid files say which).
  void cleanRunLeftovers(join(dir, 'work'));
  stt = new SttService({ dir, ffmpeg: () => findTool('ffmpeg'), queue, offline, packaged: join(process.resourcesPath, 'whisper'), onStatus: (st) => mainWindow?.webContents.send('stt:status', st), ...(machines ? { route: captionsRoute(machines, join(app.getPath('userData'), 'render-machines', 'downloads')) } : {}) }, captionModel());
  // The first time Cutroom opens (and whenever the model changes), it gets ready in the background.
  const warm = () => {
    const model = captionModel();
    void stt!.check(model).then((ok) => {
      if (!ok && !offline) stt!.prepare(model).catch(() => undefined);
    });
  };
  onCaptionModel = warm;
  warm();
  ipcMain.handle('stt:status', async (event) => {
    if (!trustedSender(event)) refuse();
    await stt!.check(captionModel()).catch(() => false);
    return stt!.current;
  });
  ipcMain.handle('stt:prepare', async (event) => {
    if (!trustedSender(event)) refuse();
    await stt!.prepare(captionModel()).catch(() => undefined);
    return stt!.current;
  });
  ipcMain.handle('stt:transcribe', async (event, job: unknown, path: unknown, from: unknown, to: unknown, language: unknown, keywords: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof job !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(job) || sttJobs.has(job)) throw new Error('Bad job.');
    if (typeof path !== 'string' || typeof from !== 'number' || typeof to !== 'number' || !(from >= 0) || !(to > from) || to - from > 24 * 3600) throw new Error('Bad request.');
    if (!isLanguage(language)) throw new Error('Unknown language. Pick one on the Spoken language page.');
    const lang = language;
    const real = await access.check(path);
    if (!real) throw new Error("This clip's file is missing or not trusted, so Cutroom can't read it.");
    const abort = new AbortController();
    sttJobs.set(job, abort);
    const model = captionModel();
    const row = taskHooks.captions(real, () => abort.abort());
    try {
      const r = await stt!.transcribe({ file: real, from, to, language: lang, keywords: typeof keywords === 'string' ? keywords.slice(0, 400) : '', model }, (phase, value) => {
        if (!abort.signal.aborted) event.sender.send('stt:progress', { job, phase, value });
        if (!abort.signal.aborted) row.progress(phase, value);
      }, abort.signal, (w) => row.where(w));
      row.done();
      if (!r.cached && r.audioSec > 0) console.log(`[stt] ${model}: ${r.audioSec.toFixed(1)} s of audio in ${r.tookSec.toFixed(1)} s (${((r.tookSec / r.audioSec) * 60).toFixed(1)} s per minute)`);
      return { language: r.language, words: r.words, ...(r.unheard?.length ? { unheard: r.unheard } : {}), model };
    } catch (e) {
      row.fail(abort.signal.aborted || (e instanceof TranscribeError && e.reason === 'stopped') ? 'Stopped.' : e instanceof SttSetupError ? setupWords(e) : e instanceof TranscribeError ? e.message : "Couldn't make captions.");
      if (abort.signal.aborted || (e instanceof TranscribeError && e.reason === 'stopped')) throw new Error('Stopped.');
      if (e instanceof SttSetupError) throw new Error(setupWords(e));
      // Only Cutroom's own plain messages reach the page (never a file system error with a path in it).
      throw new Error(e instanceof TranscribeError ? e.message : "Couldn't make captions. Try again.");
    } finally {
      sttJobs.delete(job);
    }
  });
  ipcMain.handle('stt:cancel', (event, job: unknown) => {
    if (!trustedSender(event)) refuse();
    // A job id stops that job and the per-clip jobs it started ("<id>-0", "<id>-1"...).
    if (typeof job === 'string' && job) for (const [id, a] of sttJobs) if (id === job || id.startsWith(`${job}-`)) a.abort();
  });
  ipcMain.handle('captions:ai', async (event, words: unknown, rules: unknown, language: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!Array.isArray(words) || words.length > MAX_AI_WORDS) throw new Error(`The Claude rules take at most ${MAX_AI_WORDS.toLocaleString('en-US')} words at once. Mark a range, or turn those rules off.`);
    const list = words.map((w) => String(w).slice(0, 120));
    const r = (rules && typeof rules === 'object' ? rules : {}) as { latin?: unknown; acronyms?: unknown };
    const edits = await runCaptionAi(list, { latin: r.latin === true, acronyms: r.acronyms === true }, typeof language === 'string' ? language.slice(0, 16) : 'en');
    return [...edits];
  });
}

/** The Claude rules through the chat's backend (the same setup as the chat; the mock in tests). */
async function runCaptionAi(words: string[], rules: AiRules, language: string, signal?: AbortSignal): Promise<Map<number, string>> {
  if (words.length > MAX_AI_WORDS) throw new Error(`The Claude rules take at most ${MAX_AI_WORDS.toLocaleString('en-US')} words at once.`);
  const cwd = join(app.getPath('userData'), 'chat', 'caption-rules');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  try {
    return await captionAiEdits(words, rules, { sdk: await loadAgentSdk(), model: settings.get().chat.model, cwd, language, signal });
  } catch (e) {
    const help = errorHelp(e instanceof Error ? e.message : undefined, { keySaved: (await apiKeyStore()).status().saved });
    throw new Error(help?.message ?? `Claude couldn't apply the rules: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
}

/**
 * Speech-to-text for an agent's generateCaptions: the same service and cache as the page. Starts
 * the job (or joins the same one), waits up to `waitMs`, and says where it is.
 */
async function agentTranscribe(path: string, from: number, to: number, language: string, keywords: string, waitMs: number, owner: string): Promise<{ state: 'done'; result: SttResult; model: string } | { state: 'running'; progress: number } | { state: 'failed'; error: string }> {
  if (!isLanguage(language)) return { state: 'failed', error: 'Unknown language. Use "auto" or a language code such as "en" or "es".' };
  const real = await access.check(path);
  if (!real) return { state: 'failed', error: "That clip's file is missing or not trusted, so Cutroom can't read it." };
  const model = captionModel();
  const key = JSON.stringify([real, from.toFixed(3), to.toFixed(3), language, keywords, model]);
  // An agent's job waits behind the person's own (agent: true); capped per agent; stops when its agents disconnect.
  const r = await agentSttJobs.request(key, owner, waitMs, async (signal, progress) => ({
    r: await stt!.transcribe({ file: real, from, to, language, keywords, model, agent: true }, (phase, v) => progress(phase === 'transcribing' ? 0.2 + v * 0.8 : v * 0.2), signal),
    model,
  }));
  return r.state === 'done' ? { state: 'done', result: r.result.r, model: r.result.model } : r;
}

// ---- the chat panel: a live Claude Code session through the Agent SDK ----

let chat: ChatManager | null = null;
/** Remove every prepared chat attachment (set up with the chat; used when the window closes). */
let dropAllAttachments: () => void = () => undefined;

/** Notes for Claude in a shared template go into Claude's instructions: the person reads them first. */
async function askKeepTemplateNotes(notes: string, name: string): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    message: `The template "${name}" has notes for Claude. Keep them?`,
    detail: `Claude follows these notes in every chat in projects made from this template:\n\n${notes}`,
    buttons: ['Keep the notes', 'Leave them out'],
    defaultId: 1,
    cancelId: 1,
  };
  const answer = mainWindow ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
  return answer.response === 0;
}

let importingTemplate = false;
/**
 * A .cutroom-template opened from the Finder, Explorer or a file manager (release packaging): the
 * same import as Templates > Import, after a question, so opening a file never adds a template unasked.
 */
async function importPendingTemplate(): Promise<void> {
  const path = pendingTemplate;
  if (!path || importingTemplate) return;
  pendingTemplate = null;
  importingTemplate = true;
  const box = (o: Electron.MessageBoxOptions) => (mainWindow ? dialog.showMessageBox(mainWindow, o) : dialog.showMessageBox(o));
  const file = basename(path);
  try {
    const ask = await box({ type: 'question', message: `Import the template "${file}"?`, detail: 'It is added to your templates, so you can make projects from it.', buttons: ['Import', 'Cancel'], defaultId: 0, cancelId: 1 });
    if (ask.response !== 0) return;
    const got = await templateStore.importFrom(path, { keepNotes: askKeepTemplateNotes });
    await box({ type: 'info', message: `Imported the template "${got.name}".`, detail: 'Open Templates to make a project from it.', buttons: ['OK'] });
  } catch (e) {
    await box({ type: 'warning', message: `Couldn't import "${file}".`, detail: e instanceof Error ? e.message : String(e), buttons: ['OK'] });
  } finally {
    importingTemplate = false;
    if (pendingTemplate) void importPendingTemplate();
  }
}

/**
 * The Agent SDK every Cutroom session goes through (the chat, the caption rules, the model list). Each
 * session's environment gets the API key saved in Settings > Agents, when there is one, for that
 * session only (shared/chatSetup.ts has the precedence). With no saved key the environment is passed
 * as it is, so whatever this computer already provides keeps working.
 */
async function loadAgentSdk(): Promise<AgentSdk> {
  const keys = await apiKeyStore();
  // Tests never call a model: the e2e run swaps in a scripted stand-in (unpackaged builds only).
  if (!app.isPackaged && process.env.CUTROOM_CHAT_MOCK === '1') {
    const g = globalThis as { __cutroomChatMockCalls?: MockCall[] };
    g.__cutroomChatMockCalls ??= [];
    return sdkWithApiKey(createMockSdk(g.__cutroomChatMockCalls), () => keys.key());
  }
  // The SDK is an ES module; it runs the Claude Code program.
  const sdk = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as AgentSdk;
  // A release: the SDK finds its native command inside app.asar, where it cannot be started; the
  // packager unpacks it next to the archive (asarUnpack), so point the SDK there.
  const bin = app.isPackaged ? packagedClaudeBinary() : null;
  return sdkWithApiKey(sdk, () => keys.key(), bin ? { pathToClaudeCodeExecutable: bin } : {});
}

/** The Agent SDK's native command in a release (app.asar.unpacked), as the SDK itself picks it; null when it is not there. */
function packagedClaudeBinary(): string | null {
  const scope = join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@anthropic-ai');
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const base = `claude-agent-sdk-${process.platform}-${process.arch}`;
  const musl = process.platform === 'linux' && (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime === undefined;
  const names = process.platform === 'linux' ? (musl ? [`${base}-musl`, base] : [base, `${base}-musl`]) : [base];
  return names.map((n) => join(scope, n, exe)).find((p) => existsSync(p)) ?? null;
}

/** Tests: a stand-in for the web, so the e2e run downloads with no network (unpackaged builds with the chat mock only). */
const mockDownloadFetch: FetchLike = async (url) => {
  const bytes = new TextEncoder().encode(`glTF test model from ${url}`);
  let sent = false;
  return {
    status: 200,
    headers: { get: (n: string) => (n.toLowerCase() === 'content-length' ? String(bytes.byteLength) : n.toLowerCase() === 'content-type' ? 'model/gltf-binary' : null) },
    body: { getReader: () => ({ read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: bytes })), cancel: async () => undefined }) },
  };
};

/** You confirmed Bypass permissions once on this install (a file in the data folder). */
let bypassConfirmed = false;
const BYPASS_FILE = 'chat-bypass-confirmed.json';

/** The chat's live model list (the SDK's, for this account), kept in the data folder. */
let chatModels: ChatModelCatalog | null = null;

/** Bypass permissions: a native warning once per install (as Claude Code warns), never from the page alone. */
async function confirmBypass(): Promise<boolean> {
  if (bypassConfirmed) return true;
  let yes: boolean;
  if (openInactive) {
    const g = globalThis as { __cutroomBypassAnswer?: number; __cutroomBypassPrompts?: number };
    g.__cutroomBypassPrompts = (g.__cutroomBypassPrompts ?? 0) + 1;
    yes = g.__cutroomBypassAnswer === 0;
  } else {
    const ask: Electron.MessageBoxOptions = { type: 'warning', message: BYPASS_PROMPT.message, detail: BYPASS_PROMPT.detail, buttons: [...BYPASS_PROMPT.buttons], defaultId: 1, cancelId: 1 };
    yes = (await (mainWindow ? dialog.showMessageBox(mainWindow, ask) : dialog.showMessageBox(ask))).response === 0;
  }
  if (!yes) return false;
  bypassConfirmed = true;
  await writeFileAtomic(join(app.getPath('userData'), BYPASS_FILE), JSON.stringify({ confirmedAt: new Date().toISOString() }), 0o600).catch(() => undefined);
  return true;
}

function startChat(): void {
  const userData = app.getPath('userData');
  const mockChat = !app.isPackaged && process.env.CUTROOM_CHAT_MOCK === '1';
  chatModels = new ChatModelCatalog({
    file: join(userData, 'chat-models.json'),
    // The e2e run's stand-in answers with its own list; otherwise the SDK, in an empty folder of the chat's,
    // with nothing of the person's own setup (no message is sent, so no model is called).
    read: mockChat
      ? async () => MOCK_MODELS
      : async () => {
          const dir = join(userData, 'chat', 'models');
          await mkdir(dir, { recursive: true, mode: 0o700 });
          return readModelsWithSdk((await loadAgentSdk()) as unknown as Parameters<typeof readModelsWithSdk>[0], { cwd: dir, env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'cutroom/0.1.0' } });
        },
  });
  // Read at start (and at most once a day after): in the background, never holding up the window.
  void chatModels.refresh();
  chat = new ChatManager({
    dataDir: userData,
    settings: () => ({ model: settings.get().chat.model, access: settings.get().chat.access, defaultMode: settings.get().chat.defaultMode }),
    resolveModel: (picked) => chatModels!.resolve(picked),
    snapshot: () => agentHost!.snapshot(),
    emit: (e: ChatEvent) => mainWindow?.webContents.send('chat:event', e),
    loadSdk: loadAgentSdk,
    toolEnv: (author) => ({ ...toolEnvBase(), author }),
    ...(!app.isPackaged && process.env.CUTROOM_CHAT_MOCK === '1' ? { downloadFetch: mockDownloadFetch } : { downloadFetch: safeHttpsFetch }),
    // Workspace trust, as Claude Code's own: a project folder's Claude Code settings load only once trusted.
    projectTrust: async (projectDir) => {
      const real = await realpath(projectDir).catch(() => projectDir);
      if (trust.hasFolder(real)) return true;
      const own = ['.claude', '.mcp.json', 'CLAUDE.md', 'CLAUDE.local.md'].filter((n) => existsSync(join(real, n)));
      // Nothing of its own to load: nothing to trust (and nothing is asked).
      if (!own.length) return true;
      let yes: boolean;
      if (openInactive) {
        const g = globalThis as { __cutroomProjectTrustAnswer?: number; __cutroomProjectTrustPrompts?: number };
        g.__cutroomProjectTrustPrompts = (g.__cutroomProjectTrustPrompts ?? 0) + 1;
        yes = g.__cutroomProjectTrustAnswer === 0;
      } else {
        const ask: Electron.MessageBoxOptions = { type: 'warning', message: PROJECT_TRUST_PROMPT.message, detail: PROJECT_TRUST_PROMPT.detail(real, own), buttons: [...PROJECT_TRUST_PROMPT.buttons], defaultId: 1, cancelId: 1 };
        yes = (await (mainWindow ? dialog.showMessageBox(mainWindow, ask) : dialog.showMessageBox(ask))).response === 0;
      }
      // Kept in the trust store, so Settings' "Forget trust" clears it too.
      if (yes) await trust.addFolder(real);
      return yes;
    },
    bypassConfirmed: () => bypassConfirmed,
    currentProject: () => currentProjectPath,
    apiKeySaved: () => apiKeysLoaded?.status().saved ?? false,
  });
  // ---- The permission mode, approval cards, the access level ----
  ipcMain.handle('chat:mode', (event) => {
    if (!trustedSender(event)) refuse();
    return chat!.state;
  });
  bypassConfirmed = existsSync(join(app.getPath('userData'), BYPASS_FILE));
  ipcMain.handle('chat:setMode', async (event, mode: unknown) => {
    if (!trustedSender(event)) refuse();
    if (mode === 'bypassPermissions' && !(await confirmBypass())) return chat!.state.mode;
    return chat!.setMode(mode);
  });
  // Settings > Agents: the mode new chats start in (Bypass permissions after the same one-time warning).
  ipcMain.handle('chat:setDefaultMode', async (event, mode: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!(CHAT_MODES as readonly unknown[]).includes(mode)) return settings.get();
    if (mode === 'bypassPermissions' && !(await confirmBypass())) return settings.get();
    return settings.setDefaultMode(mode as ChatMode);
  });
  // The live model list (refreshed when it is older than a day).
  ipcMain.handle('chat:models', async (event) => {
    if (!trustedSender(event)) refuse();
    return chatModels!.refresh();
  });
  ipcMain.handle('chat:approve', (event, id: unknown, choice: unknown) => {
    if (!trustedSender(event)) refuse();
    return typeof id === 'string' ? chat!.answer(id, choice) : false;
  });
  // All files and tools is turned on here only, after a native question the page cannot answer for you.
  ipcMain.handle('chat:setAccess', async (event, level: unknown) => {
    if (!trustedSender(event)) refuse();
    if (level === 'full' && settings.get().chat.access !== 'full') {
      let yes: boolean;
      if (openInactive) {
        const g = globalThis as { __cutroomFullAccessAnswer?: number; __cutroomFullAccessPrompts?: number };
        g.__cutroomFullAccessPrompts = (g.__cutroomFullAccessPrompts ?? 0) + 1;
        yes = g.__cutroomFullAccessAnswer === 0;
      } else {
        const ask: Electron.MessageBoxOptions = { type: 'warning', message: FULL_ACCESS_PROMPT.message, detail: FULL_ACCESS_PROMPT.detail, buttons: [...FULL_ACCESS_PROMPT.buttons], defaultId: 1, cancelId: 1 };
        yes = (await (mainWindow ? dialog.showMessageBox(mainWindow, ask) : dialog.showMessageBox(ask))).response === 0;
      }
      if (!yes) return settings.get();
    }
    const next = await settings.setChatAccess(level === 'full' ? 'full' : 'web');
    chat!.accessChanged();
    return next;
  });
  // Where downloaded files came from (media/credits.json), by their full path, for the Media panel.
  ipcMain.handle('media:credits', async (event) => {
    if (!trustedSender(event)) refuse();
    if (!currentProjectPath) return {};
    const dir = dirname(currentProjectPath);
    const out: Record<string, { source: string; license?: string; credit?: string }> = {};
    for (const e of await readCredits(dir)) out[join(dir, e.file)] = { source: e.source, ...(e.license ? { license: e.license } : {}), ...(e.credit ? { credit: e.credit } : {}) };
    return out;
  });
  ipcMain.handle('chat:send', async (event, text: unknown, mode: unknown, ids: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof text !== 'string' || !text.trim()) return false;
    if (chat!.busy) throw new Error(CHAT_BUSY);
    // Attachments: only ones prepared here, at most five; their parts are read now and then removed.
    const list = (Array.isArray(ids) ? ids : []).slice(0, MAX_ATTACHMENTS).map((id) => (typeof id === 'string' ? prepared.get(id) : undefined)).filter((a): a is PreparedAttachment => Boolean(a));
    if ((await attachmentBytes(list)) > MAX_MESSAGE_BYTES) throw new Error(`These attachments are more than ${MAX_MESSAGE_BYTES / 1024 / 1024} MB in all. Send fewer pictures or PDFs with this message.`);
    const attachments = list.length && mode !== 'plan' ? { names: list.map((a) => a.chip.name), blocks: await attachmentBlocks(list) } : null;
    // (Again after reading the files: a turn that started meanwhile must not swallow this message.)
    if (chat!.busy) throw new Error(CHAT_BUSY);
    for (const a of list) dropAttachment(a.chip.id);
    // A plan turn can only read the project (no run_script): used before acting on comments from the file.
    void chat!.send(text.slice(0, 20_000), mode === 'plan' ? 'plan' : 'normal', attachments);
    return true;
  });
  // ---- chat attachments: files prepared here into parts Claude can read ----
  const attachDir = join(app.getPath('userData'), 'chat-attachments');
  void rm(attachDir, { recursive: true, force: true }).catch(() => undefined); // leftovers from an earlier run
  // Leftover speech-to-text input from a run that was stopped.
  void readdir(join(app.getPath('userData'), 'stt'))
    .then((names) => Promise.all(names.filter((n) => /^in-\d+\.wav$/.test(n)).map((n) => rm(join(app.getPath('userData'), 'stt', n), { force: true }))))
    .catch(() => undefined);
  const prepared = new Map<string, PreparedAttachment>();
  /** Preparing runs ffmpeg: one file at a time, on its own queue, cancelled when the window or chat closes. */
  const attachQueue = new JobQueue(1);
  const attachJobs = new Set<() => void>();
  const dropAttachment = (id: string) => {
    const a = prepared.get(id);
    if (!a) return;
    prepared.delete(id);
    void rm(a.dir, { recursive: true, force: true }).catch(() => undefined);
  };
  /** The window closed: stop preparing and remove every prepared part and pasted picture. */
  dropAllAttachments = () => {
    for (const cancel of attachJobs) cancel();
    attachJobs.clear();
    for (const id of [...prepared.keys()]) dropAttachment(id);
    void rm(join(attachDir, 'pasted'), { recursive: true, force: true }).catch(() => undefined);
  };
  const prepareAll = async (paths: string[], names?: string[]) => {
    const out: (AttachmentChip | { error: string })[] = [];
    for (const [i, p] of paths.slice(0, MAX_ATTACHMENTS).entries()) {
      const job = attachQueue.add((signal) => prepareAttachment(p, attachDir, { name: names?.[i], signal, transcript: (file, seconds) => transcribe(file, seconds, signal) }), null);
      attachJobs.add(job.cancel);
      try {
        const a = await job.promise;
        if (!a) throw new Error('Stopped.');
        prepared.set(a.chip.id, a);
        // At most 60 prepared at a time, with those of queued messages (the oldest unsent ones go).
        while (prepared.size > 60) dropAttachment(prepared.keys().next().value!);
        out.push(a.chip);
      } catch (e) {
        out.push({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        attachJobs.delete(job.cancel);
      }
    }
    return out;
  };
  ipcMain.handle('attach:pick', async (event) => {
    if (!trustedSender(event)) refuse();
    const r = await showOpen({ title: 'Attach reference files', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images, video, audio, text and PDF', extensions: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'gif', 'mp4', 'mov', 'm4v', 'webm', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'txt', 'md', 'srt', 'vtt', 'json', 'pdf'] }] });
    return r.canceled ? [] : prepareAll(r.filePaths);
  });
  // Dropped files: only real dropped files have a path (the preload turns File objects into paths).
  ipcMain.handle('attach:dropped', async (event, paths: unknown) => {
    if (!trustedSender(event)) refuse();
    return prepareAll((Array.isArray(paths) ? paths : []).filter((p): p is string => typeof p === 'string' && p.length < 4096));
  });
  // A Media item dragged onto the composer: a reference to a project file the page may already read.
  ipcMain.handle('attach:media', async (event, path: unknown, name: unknown) => {
    if (!trustedSender(event)) refuse();
    const real = typeof path === 'string' ? await access.check(path) : null;
    if (!real) return [{ error: 'That media file is not available.' }];
    return prepareAll([real], [typeof name === 'string' ? name : basename(real)]);
  });
  ipcMain.handle('attach:paste', async (event, bytes: unknown) => {
    if (!trustedSender(event)) refuse();
    if (!(bytes instanceof Uint8Array)) return [{ error: 'Only pasted pictures can be attached.' }];
    try {
      // The pasted original is only needed while it is prepared (the prepared copy is what is sent).
      const file = await savePasted(attachDir, bytes);
      const out = await prepareAll([file], ['Pasted image']);
      await rm(file, { force: true }).catch(() => undefined);
      return out;
    } catch (e) {
      return [{ error: e instanceof Error ? e.message : String(e) }];
    }
  });
  ipcMain.handle('attach:remove', (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    if (typeof id === 'string') dropAttachment(id);
  });
  ipcMain.handle('chat:stop', (event) => {
    if (!trustedSender(event)) refuse();
    chat!.stop();
  });
  ipcMain.handle('chat:new', (event) => {
    if (!trustedSender(event)) refuse();
    // (The files in the message box stay: they go with the next message, in the new chat.)
    chat!.newSession();
  });
  ipcMain.handle('chat:sessions', async (event) => {
    if (!trustedSender(event)) refuse();
    const current = chat!.currentSession;
    return { current: current?.id ?? null, sessions: (await chat!.sessions()).map((s) => ({ ...s, resume: resumeCommand(s) })) };
  });
  ipcMain.handle('chat:rename', async (event, id: unknown, name: unknown) => {
    if (!trustedSender(event)) refuse();
    return typeof id === 'string' ? chat!.rename(id, name) : false;
  });
  ipcMain.handle('chat:resume', async (event, id: unknown) => {
    if (!trustedSender(event)) refuse();
    return typeof id === 'string' ? chat!.resume(id) : false;
  });
  // Copies `cd <folder> && claude --resume <id>` for the current session (the main process writes it).
  ipcMain.handle('chat:copyResume', (event) => {
    if (!trustedSender(event)) refuse();
    const current = chat!.currentSession;
    if (!current) return false;
    const value = resumeCommand(current);
    if (openInactive) (globalThis as { __cutroomTestClipboard?: string }).__cutroomTestClipboard = value;
    else clipboard.writeText(value);
    return true;
  });
}

async function stopAgents(): Promise<void> {
  chat?.stop();
  await closingProject?.catch(() => undefined);
  // Projects moved to the Trash from Home whose Undo is still open go now.
  await homeService?.flushTrash().catch(() => undefined);
  await agentService?.endAll().catch(() => undefined);
  await currentLock?.release().catch(() => undefined);
  currentLock = null;
  await clearAppState(app.getPath('userData'));
  await mcpServer?.close().catch(() => undefined);
  mcpServer = null;
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
