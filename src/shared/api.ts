import type { FeedbackReport } from './feedback';
import type { TaskView } from './tasks';
import type { MachineForm, MachineJobType, MachineTest, MachinesView } from './machines';
import type { ExportOptions, ExportProgress, ExportRun, ExportStarted, TextDrawingMessage } from './export';
import type { Doc, MediaKind, ProbeInfo, ProjectFile } from '../core/types';
import type { ScriptCommit } from '../api/session';
import type { AccessLevel, ChatEvent, ChatMode, ChatSessionInfo } from './chat';
import type { ChatSetup } from './chatSetup';
import type { ChatModelOption, FontFileInfo, LayoutSettings, Settings } from './settings';
import type { SdrPreviewUpdate } from './sdrPreview';
import type { RetimeTiming } from './retime';
import type { HomeList, NewProjectSize } from './home';
import type { CutoutAsk, CutoutState } from './cutout';
import type { SubjectFacesReply } from './subject';
import type { FaceAsk } from '../core/subjectCheck';
import type { CutSoundAsk } from '../core/pacingCheck';
import type { UpdateView } from './updates';
import type { SkillRow } from './skills';

/** The update check, as the page sees it: the view, and the notice's answers. Null: no checker (yet). */
export interface UpdatesBridge {
  get(): Promise<UpdateView | null>;
  /** About's Check now (asks again only when the last answer is older than a few minutes). */
  checkNow(): Promise<UpdateView | null>;
  /** "Skip this version". */
  skip(): Promise<UpdateView | null>;
  /** The one-time line was answered or closed. */
  seen(): Promise<UpdateView | null>;
  /** Download or What's new, in the browser (the main process holds the link). */
  open(kind: 'download' | 'notes'): Promise<boolean>;
  onView(listener: (view: UpdateView) => void): () => void;
}

/** Custom protocol the main process serves granted media from. */
export const MEDIA_SCHEME = 'cutroom-media';

/**
 * URL the preview loads a media file from. `stamp` (size and modified time)
 * changes when the file on disk changes, so a replaced file never shows old frames.
 */
export function mediaUrl(absPath: string, stamp?: string): string {
  const base = `${MEDIA_SCHEME}://file/${encodeURIComponent(absPath)}`;
  return stamp ? `${base}?v=${encodeURIComponent(stamp)}` : base;
}

/** A project's name from its file: "Trip" for Trip.cutroom.json, else the folder's name (for project.cutroom.json). */
export function projectNameFromPath(path: string): string {
  const parts = path.split(/[\\/]/);
  const stem = (parts.pop() ?? '').replace(/\.cutroom(\.json)?$/i, '');
  if (stem && stem.toLowerCase() !== 'project') return stem;
  return parts.pop() || stem || 'Untitled';
}

export interface ProbeResult {
  path: string;
  ok: boolean;
  /** Size and modified time of the file when it was probed. */
  stamp?: string;
  name?: string;
  kind?: MediaKind;
  probe?: ProbeInfo;
  error?: string;
}

export interface OpenedProject {
  /** Where the project was opened from (for display). */
  path: string;
  file: ProjectFile;
  /** Media files that are missing or are not media files. */
  missing: string[];
  /** Media the user chose not to trust; it will not play. */
  untrusted: string[];
  /** Current size-and-time stamp of each media path, for fresh preview URLs. */
  stamps: Record<string, string>;
  /** Pass to switchProject once the open project's last changes are written. */
  switchId: string;
  /** The file could not be read and its backup was opened instead: what happened, in a sentence. */
  restored?: string;
  /** Caption text that was being typed when Cutroom stopped (kept as a draft), to put back. */
  draft?: { clipId: string; text: string; timeline?: string };
}

/** What the main process asks the editor window for, on behalf of an agent. */
export type AgentRequest =
  | { id: number; kind: 'snapshot' }
  | { id: number; kind: 'commit'; commit: ScriptCommit }
  | { id: number; kind: 'drawTexts'; doc: Doc }
  /** An agent opens a project (a ticket for project:open) or makes a new one; the window saves the open one first. */
  | { id: number; kind: 'openProject'; ticket: string }
  | { id: number; kind: 'createProject'; name?: string; size: NewProjectSize };

/** The window's answer to an AgentRequest. */
export type AgentReply =
  | { ok: true; value: unknown }
  | { ok: false; error: { message: string; stale?: boolean; baseVersion?: number; currentVersion?: number } };

/** How outside agents connect to this install (Settings > Agents). */
export interface AgentConnection {
  /** The MCP endpoint while the server runs, or null. */
  url: string | null;
  token: string;
  /** A ready `claude mcp add` command. */
  command: string | null;
  /** Why the server is not running, if it is not. */
  error?: string;
  /** Something to tell you (for example: the address and token changed). */
  notice?: string;
}

/** A prepared chat attachment (what its chip shows), or why a file could not be attached. */
export type AttachResult =
  | { id: string; name: string; kind: 'image' | 'video' | 'audio' | 'text' | 'pdf'; status: string; leaves: string; thumb?: string; durationSec?: number; cut?: boolean }
  | { error: string };

/** One agent key on the Agents page. */
export interface AgentKeyRow {
  id: string;
  name: string;
  client: 'claude-code' | 'codex' | 'cursor' | 'other' | 'legacy';
  createdAt: string;
  connected?: boolean;
  lastUsed?: number | null;
  /** The name the agent gave when it connected (for example "claude-code"). */
  clientName?: string | null;
}
export interface AgentKeyList {
  url: string | null;
  error?: string;
  keys: AgentKeyRow[];
  /** How an agent starts the local server for the open project (null until the project is saved, or without the cutroom command). */
  stdio?: { command: string; args: string[] } | null;
}

/** A template on the Templates page and Home. `thumb` is a picture URL when there is one. */
export interface TemplateInfo {
  id: string;
  name: string;
  thumb?: string;
  /** When it last changed (ms since 1970). */
  updated: number;
}

/** Templates (src/main/templates.ts). A template is named by its id; files are picked in the main process's own dialogs. */
export interface TemplatesBridge {
  list(): Promise<TemplateInfo[]>;
  /** A new project from a template, read and ready to switch to (as openProject's answer: then switchProject). */
  newProject(id: string): Promise<OpenedProject>;
  /** Make template: a copy of the project at this path (the open project, or one in the save folder). */
  make(projectPath: string): Promise<{ id: string; name?: string; dropped?: number; rendering?: number }>;
  /** Edit template: the template itself, read and ready to switch to. */
  open(id: string): Promise<OpenedProject>;
  rename(id: string, name: string): Promise<TemplateInfo>;
  /** The template's folder goes to the Trash. */
  remove(id: string): Promise<void>;
  /** Share: a save dialog, then one .cutroom-template file. Returns its path, or null. */
  exportFile(id: string): Promise<string | null>;
  /** Import: an open dialog, then the file is checked and added. Returns the new template, or null. */
  importFile(): Promise<{ id: string; name: string } | null>;
}

export type MenuAction = 'new' | 'open' | 'openPending' | 'rename' | 'saveCopy' | 'export' | 'import' | 'undo' | 'redo' | 'settings' | 'flushAndClose';

/**
 * Why an autosave did not reach the disk, so the titlebar can say it plainly and
 * offer the fix: `readonly` (the folder can't be written: choose another), `full` (the disk is
 * full), `changed` (another program changed the file: keep yours as a new file), `moved` (the
 * file was moved, renamed or deleted outside Cutroom: keep working in a new file), `other`.
 */
export type SaveProblem = 'readonly' | 'full' | 'changed' | 'moved' | 'other';

/** The answer to an autosave. */
export type SaveResult =
  | {
      ok: true;
      /** Where the project file is now (a rename may have moved it). */
      path: string;
      /** The project's folder moved (a rename of a project in its own folder): media paths under `from` are under `to` now. */
      moved: { from: string; to: string }[] | null;
      /** The name the project has now when its place had to take another one ("Alpha 2": "Alpha" was taken). */
      name?: string;
      /** Something to tell you, though the project is saved (the file could not be renamed), and what exactly went wrong. */
      warning?: string;
      warningDetail?: string;
    }
  | { ok: false; problem: SaveProblem; message: string }
  /** The project this save was for is no longer the open one (nothing was written). */
  | { ok: false; problem: 'closed'; message: string };

/** A new project: its name (the first free "Untitled") and the token its saves carry. */
export interface NewProject {
  token: string;
  name: string;
}

/**
 * What the preload script exposes to the page as window.cutroom. Nothing here
 * takes a file path from the page: files come from the main process's own
 * dialogs or from real dropped File objects, and the project location is held
 * by the main process.
 */
export interface CutroomBridge {
  platform: string;
  /** Shows the import dialog, probes the picked files and grants the preview access to them. */
  importViaDialog(): Promise<ProbeResult[]>;
  /** Imports files dropped from the desktop (only real dropped files have a path). */
  importDropped(files: File[]): Promise<ProbeResult[]>;
  /** Waveform peaks (0 to 255 each, `peaksPerSecond` of them) for a media file the preview may read; null otherwise. */
  waveform(path: string): Promise<{ peaksPerSecond: number; peaks: Uint8Array } | null>;
  /** Audio kit (src/main/audioKitIpc.ts). Absent in pages without the app (tests of the page alone). */
  audioKit?: AudioKitBridge;
  /** A reversed preview copy of source frames [in, out) of a readable media file; resolves with its path when rendered, or null. */
  reverseProxy(path: string, inFrame: number, outFrame: number, fps: number): Promise<string | null>;
  /** The page no longer needs this reversed copy: its job is cancelled if nothing else asked for it. */
  releaseReverseProxy(path: string, inFrame: number, outFrame: number, fps: number): Promise<void>;
  /** A sped-up preview copy of a clip (frame j is the clip's j-th frame): its path when made, null when it can't be. */
  retimeProxy(path: string, timing: RetimeTiming, fps: number, sound: boolean, picture: boolean, soundPath?: string | null): Promise<string | null>;
  /** The page no longer needs this sped-up copy: its job is cancelled if nothing else asked for it. */
  releaseRetimeProxy(path: string, timing: RetimeTiming, fps: number, sound: boolean, picture: boolean, soundPath?: string | null): Promise<void>;
  /**
   * The preview's SDR copies of HDR videos (shared/sdrPreview.ts): the video files
   * the page wants now, most wanted first. Files that are not HDR are left out of the answer; a
   * file left out of the next call is cancelled. Answers with where every HDR file's copy is.
   */
  sdrPreviews(paths: string[]): Promise<SdrPreviewUpdate>;
  /** Try the copies that failed again. */
  retrySdrPreviews(): Promise<SdrPreviewUpdate>;
  /** Where the copies are, whenever that changes (progress, one ready, one failed). */
  onSdrPreviews(listener: (update: SdrPreviewUpdate) => void): () => void;
  /**
   * Autosave: write the project to its file now. The first save of a new project
   * makes its file (<projects>/<Name>/<Name>.cutroom); a changed name moves the file (and its own
   * folder). `token` names the project the page has open, so a late save never lands in another.
   */
  saveProject(token: string, file: ProjectFile): Promise<SaveResult>;
  /** Save a copy of the project somewhere you choose (a dialog); you keep working on this one. Returns the copy's path, or null. */
  saveCopy(file: ProjectFile): Promise<string | null>;
  /** The project can't be saved where it is: choose a new place (a dialog) and keep working there. Returns the result, or null. */
  saveElsewhere(token: string, file: ProjectFile): Promise<SaveResult | null>;
  /** The first free name for this project ("Trip", or "Trip 2" when "Trip" is taken), and what had the name. */
  freeProjectName(name: string): Promise<{ name: string; clash: 'project' | 'folder' | null }>;
  /** Keep caption text being typed next to the project (null: nothing being typed any more). */
  saveDraft(token: string, draft: { clipId: string; text: string; timeline?: string } | null): Promise<boolean>;
  /**
   * Opening a project, in three steps, so the project open now keeps saving until
   * the last moment: pickProject asks for a file (or takes the one double-clicked or named on the
   * command line, `pending`) and returns a ticket; openProject reads it (lock, trust prompt);
   * switchProject makes it the open project once this one's last changes are written, and returns
   * its autosave token. cancelOpen forgets a read project (you stayed).
   */
  pickProject(pending?: boolean): Promise<string | null>;
  openProject(ticket: string): Promise<OpenedProject | null>;
  switchProject(switchId: string): Promise<string | null>;
  cancelOpen(switchId: string): Promise<void>;
  /** The open failed or was cancelled: forget the double-clicked file. */
  cancelPendingOpen(): void;
  /** Start a new project (closing the one open, which is removed if it has nothing in it). */
  newProject(): Promise<NewProject>;
  /**
   * At start: a project double-clicked or named on the command line waits to be opened (`pending`), or
   * Home (every time Cutroom starts), or (test runs that predate Home) a new project.
   */
  startProject(): Promise<{ pending: true; home?: boolean } | { pending: false; home: true } | ({ pending: false; home?: undefined } & NewProject)>;
  /** Home. Absent in pages without the app (tests of the page alone). */
  home?: HomeBridge;
  setTitle(title: string): void;
  /** Tell the main process whether the latest changes are not on disk yet (closing the window saves them first). */
  setDirty(dirty: boolean): void;
  /** Close the window (once its changes are saved, or you chose to close without them). */
  closeWindow(): void;
  /** The changes could not be saved while closing: the main process asks what to do (0 save elsewhere, 1 close anyway, 2 cancel). */
  closeUnsaved(reason: string): Promise<0 | 1 | 2>;
  /** Copy a timecode (HH:MM:SS:FF) to the clipboard; anything else is ignored. */
  copyText(text: string): void;
  onMenu(listener: (action: MenuAction) => void): () => void;
  /** The window's state the titlebar follows: in full screen macOS hides the window buttons. */
  onWindowState(listener: (state: { fullScreen: boolean; colorSpace: string }) => void): () => void;
  /** Full-screen video mode began or ended: the window goes full screen with it, and back to how it was. */
  setVideoFullScreen(on: boolean): Promise<boolean>;
  /**
   * Export the project as an MP4: asks where to save, then renders in the main
   * process. Resolves when the export starts (null if the save dialog was
   * cancelled); progress arrives through onExportProgress.
   */
  exportVideo(file: ProjectFile, options: ExportOptions, texts: TextDrawingMessage[], target?: { name?: string; folder?: boolean }): Promise<{ id: number; path: string; started: ExportStarted } | null>;
  /**
   * Several timelines (the ones checked in the Export dialog): pick the folder their
   * files go into (null: cancelled). Then exportVideo with { name, folder: true } once per timeline: no
   * save dialog, a taken name gets a number.
   */
  chooseExportFolder(): Promise<string | null>;
  /** The export running now, if any (the page asks when it loads, so a reload keeps showing it). */
  currentExport(): Promise<ExportRun | null>;
  cancelExport(id: number): Promise<void>;
  /** The Tasks panel: every heavy job, and its controls (src/main/tasks.ts). */
  tasks(): Promise<TaskView[]>;
  onTasks(listener: (tasks: TaskView[]) => void): () => void;
  /** Settings: open the folder of licenses Cutroom ships (LICENSES/). */
  openLicenses?(): Promise<boolean>;
  /** The update check (src/main/updates.ts). Absent in pages without the app (tests of the page alone). */
  updates?: UpdatesBridge;
  /** Remove background: the cut-outs the clips need (the whole list each time); returns every state. */
  wantCutouts(asks: CutoutAsk[]): Promise<CutoutState[]>;
  /** The cut-outs' states as they change (made, progress, failed, stopped). */
  onCutoutStates(listener: (states: CutoutState[]) => void): () => void;
  /** The "covers the subject" check: the faces in some footage frames (found in the background), waiting at most `waitMs`. Optional: the check may be off. */
  subjectFaces?(asks: FaceAsk[], waitMs: number): Promise<SubjectFacesReply[]>;
  /** The pacing check's audioPop: the few ms of sound either side of hard cuts (mono samples, -1 to 1), waiting at most `waitMs`; null: can't be read. */
  cutSound?(asks: CutSoundAsk[], waitMs: number): Promise<{ key: string; samples: Float32Array | null }[]>;
  cancelTask(id: string): Promise<boolean>;
  retryTask(id: string): Promise<boolean>;
  dismissTask(id: string): Promise<boolean>;
  /** Animation clips: render a placeholder (Render, Retry, after an edit), or stop its render. */
  renderAnimation(placeholderId: string): Promise<void>;
  cancelAnimation(placeholderId: string): Promise<void>;
  /** A clip's "Render on <machine>" (pins its render there; null: back to the Animations list). */
  renderAnimationOn(placeholderId: string, machine: string | null): Promise<void>;
  /** Settings > Render machines (adding one and every command asks natively in the main process). */
  machines: {
    get(): Promise<MachinesView>;
    refresh(): Promise<MachinesView>;
    add(form: MachineForm): Promise<string>;
    remove(id: string): Promise<void>;
    test(id: string): Promise<MachineTest>;
    setOrder(type: MachineJobType, ids: string[]): Promise<void>;
    setSkipBusy(on: boolean): Promise<void>;
    setPreRun(id: string, cmd: string): Promise<void>;
    setLocalPreRun(cmd: string): Promise<void>;
    setPreRunFor(id: string, type: MachineJobType, cmd: string): Promise<void>;
    acceptOffer(id: string): Promise<void>;
    dismissOffer(): Promise<void>;
    onChanged(listener: (view: MachinesView) => void): () => void;
  };
  /** Open a file this session exported, or show it in its folder. */
  openExport(path: string, how: 'open' | 'reveal'): Promise<boolean>;
  onExportProgress(listener: (progress: ExportProgress) => void): () => void;
  getSettings(): Promise<Settings>;
  /** Change the theme or UI font. Returns the settings as saved. */
  /** `layout` may name only the sizes that changed; the others keep theirs. */
  changeSettings(change: Partial<Pick<Settings, 'theme' | 'uiFont' | 'textPresets' | 'exportPresets' | 'animPresets' | 'chat' | 'updates' | 'skills'>> & { layout?: Partial<LayoutSettings> }): Promise<Settings>;
  /** The settings changed outside the page (an agent saved a preset): read them again. */
  onSettingsChanged?(listener: () => void): () => void;
  /** Templates. */
  templates: TemplatesBridge;
  /** Shows a dialog to pick a font file and copies it into the app's data folder. */
  importFontFile(): Promise<{ settings: Settings; font: FontFileInfo } | null>;
  /** Bytes of a loaded font file, for FontFace. */
  fontData(id: string): Promise<Uint8Array | null>;
  /** Where new projects are saved (Settings > New projects). */
  projectsFolder(): Promise<string>;
  /** Pick that folder with the system's folder dialog (the page never sends a path). */
  chooseProjectsFolder(): Promise<Settings | null>;
  /** Back to "Cutroom" in the Movies folder. */
  resetProjectsFolder(): Promise<Settings>;
  /** How many trusted files, folders and saved projects Cutroom remembers. */
  trustCount(): Promise<number>;
  /** Forget all remembered trust; Cutroom asks again next time. Media you have open stops playing. */
  forgetTrust(): Promise<void>;
  /** Requests from agents (through the main process) for the editor to answer with replyAgent. */
  onAgentRequest(listener: (request: AgentRequest) => void): () => void;
  replyAgent(id: number, reply: AgentReply): Promise<void>;
  /** The MCP server's address, the token and a connect command. */
  agentConnection(): Promise<AgentConnection>;
  /** Copy the token, the URL or the connect command to the clipboard (the main process writes it). */
  agentCopy(what: 'token' | 'url' | 'command'): Promise<boolean>;
  /** Make a new token; agents using the old one must connect again. */
  agentNewToken(): Promise<AgentConnection>;
  /** The Agents page: every agent key (never the key itself) with its live status. */
  agentsList(): Promise<AgentKeyList>;
  /** Settings > Agents > Skills: the skills that ship with Cutroom, and which are on. */
  skillsList(): Promise<SkillRow[]>;
  agentsCreate(name: string, client: string): Promise<AgentKeyRow>;
  agentsRename(id: string, name: string): Promise<AgentKeyList>;
  /** Revoke a key: it stops working and its connections end at once. */
  agentsRevoke(id: string): Promise<AgentKeyList>;
  /** The key itself, only when you press Show. */
  agentsReveal(id: string): Promise<string | null>;
  /** Copy a key's setup snippet (or the key) to the clipboard (the main process writes it). */
  agentsCopy(id: string, client: string, what: 'snippet' | 'key' | 'stdio'): Promise<boolean>;
  /** The chat's setup: a key saved in Cutroom, this computer's Claude Code setup, or nothing found. */
  chatSetup(): Promise<ChatSetup>;
  /** Save the Anthropic API key (Settings > Agents). The key is never sent back: the answer says "saved, ends in". Rejects with plain text for a key of the wrong shape. */
  chatKeySave(key: string): Promise<ChatSetup>;
  /** Remove the saved key: the chat goes back to this computer's own setup. */
  chatKeyRemove(): Promise<ChatSetup>;
  /**
   * Chat panel: send a message to Claude (the context is attached by the main
   * process). A "plan" turn gets only read tools (it cannot edit).
   */
  chatSend(text: string, mode?: 'normal' | 'plan', attachments?: string[]): Promise<boolean>;
  /** Chat attachments: pick files, dropped files, a Media item, a pasted picture. Each is prepared in the main process. */
  attachPick(): Promise<AttachResult[]>;
  attachDropped(files: File[]): Promise<AttachResult[]>;
  attachMedia(path: string, name: string): Promise<AttachResult[]>;
  attachPaste(bytes: Uint8Array): Promise<AttachResult[]>;
  attachRemove(id: string): Promise<void>;
  chatStop(): Promise<void>;
  chatNew(): Promise<void>;
  chatSessions(): Promise<{ current: string | null; sessions: (ChatSessionInfo & { resume: string })[] }>;
  chatResume(id: string): Promise<boolean>;
  /** Rename a saved chat (a click on its name in the chat panel). */
  chatRename(id: string, name: string): Promise<boolean>;
  /** Copy the terminal command that reopens the current chat in Claude Code. */
  chatCopyResume(): Promise<boolean>;
  /** The mode and access level the next message goes with. */
  chatMode(): Promise<{ mode: ChatMode; access: AccessLevel }>;
  /** Switch the chat's permission mode (saved with the chat). */
  chatSetMode(mode: ChatMode): Promise<ChatMode>;
  /** Your answer on an approval card. */
  chatApprove(id: string, choice: 'once' | 'always' | 'deny'): Promise<boolean>;
  /** The access level. Full asks a native question first (only the main process can turn it on). */
  chatSetAccess(level: AccessLevel): Promise<Settings>;
  /** The mode new chats start in (Settings > Agents). Bypass permissions asks its one-time native warning first. */
  chatSetDefaultMode?(mode: ChatMode): Promise<Settings>;
  /** The models this person's account can use (live from the SDK, else the kept or built-in list). */
  chatModels?(): Promise<{ models: ChatModelOption[]; source: 'live' | 'cache' | 'builtin'; fetchedAt?: string }>;
  /** Where downloaded media came from (media/credits.json), by the file's full path. */
  mediaCredits(): Promise<Record<string, { source: string; license?: string; credit?: string }>>;
  onChatEvent(listener: (event: ChatEvent) => void): () => void;
  /** Open an http or https link (from a chat message) in the system browser; anything else is refused. */
  openExternal(url: string): Promise<boolean>;
  /**
   * Open Cutroom's issue form on GitHub with this report in it ('filled'), or, when it is too long for a link,
   * with its title and the text on the clipboard ('copied'). Null when it has no title or no text.
   */
  feedbackOpen(report: FeedbackReport): Promise<'filled' | 'copied' | null>;
  /** Copy a report as text (the main process writes it). */
  feedbackCopy(report: FeedbackReport): Promise<void>;
  /**
   * Filmstrip pictures for a readable video or image file: small JPEG frames
   * every `interval` seconds (made once by ffmpeg in the main process, then
   * cached on disk). Null when there are none.
   */
  thumbnails(path: string, interval: number): Promise<Filmstrip | null>;
  /** The page no longer needs that spacing (new zoom, clip gone): a job still waiting or running stops. */
  releaseThumbnails(path: string, interval: number): Promise<void>;
  // ---- auto captions
  /** Speech-to-text's state on this computer (the command and the model in Settings). */
  sttStatus(): Promise<SttStatusMessage>;
  /** Try getting speech-to-text ready again (after a failed download or build). */
  sttPrepare(): Promise<SttStatusMessage>;
  onSttStatus(listener: (s: SttStatusMessage) => void): () => void;
  /** Transcribe part of a readable media file (seconds); progress comes through onSttProgress with this job id. */
  sttTranscribe(job: string, path: string, from: number, to: number, language: string, keywords: string): Promise<SttTranscribeResult>;
  sttCancel(job: string): Promise<void>;
  onSttProgress(listener: (p: { job: string; phase: 'waiting' | 'preparing' | 'transcribing'; value: number }) => void): () => void;
  /** The Claude rules (Write in Latin letters, Expand acronyms): changed words by index. */
  captionAi(words: string[], rules: { latin?: boolean; acronyms?: boolean }, language: string): Promise<[number, string][]>;
}

/** Home's requests (src/main/homeIpc.ts). Rows are named by the ids the list gave. */
export interface HomeBridge {
  /** The projects (save folder and recent list), most recent first; cached thumbnails come with them. */
  list(): Promise<HomeList>;
  /** A row's thumbnail, made now in the background (null: no picture, or its file needs trusting first). */
  thumb(id: string): Promise<string | null>;
  /** A ticket to open a row with openProject (the usual open: lock, read, trust prompt). */
  open(id: string): Promise<string | null>;
  rename(id: string, name: string): Promise<{ name: string }>;
  duplicate(id: string): Promise<{ name: string }>;
  /** Show in Finder (Show in folder on Linux and Windows). */
  reveal(id: string): Promise<void>;
  /** Move to Trash after a short wait (the toast's Undo); returns the token untrash takes. */
  trash(id: string): Promise<string>;
  /** Undo a Move to Trash still waiting; false when it already went. */
  untrash(token: string): Promise<boolean>;
  /** Back to Home: the open project closes (its last changes written by the page first). */
  leave(): Promise<void>;
}

export interface SttStatusMessage {
  state: 'ready' | 'preparing' | 'missing' | 'failed';
  model: string;
  /** While preparing: setting up the command, or downloading the model (progress is the model's bytes). */
  phase?: 'command' | 'model';
  progress: number;
  problem?: string;
}

export interface SttTranscribeResult {
  language: string;
  words: { text: string; start: number; end: number }[];
  /** Voice no word carries, as [from, to] seconds in the file. */
  unheard?: [number, number][];
  model: string;
}

/** Thumbnails of one file at one spacing. */
export interface Filmstrip {
  /** Seconds between frames (frame i shows the picture at i * interval seconds). */
  interval: number;
  /** JPEG bytes, in time order. */
  frames: Uint8Array[];
  /** Each frame's real time in seconds from the file's first frame (the page picks frames by time). */
  times: number[];
}

/** The audio kit's requests to the main process. */
export interface AudioKitBridge {
  /** Where the voice is in a media file, in seconds (voice detection for ducking). */
  speech(path: string): Promise<[number, number][] | null>;
  /** Beats of a media file (seconds), its tempo, and the beats guessed to be drops (not in `beats`). */
  beats(path: string): Promise<{ bpm: number; beats: number[]; drops: number[] } | null>;
  /** Sync by audio: where each file's recording starts on the first one's clock, in seconds (null: no clear match). */
  soundStarts(paths: string[]): Promise<(number | null)[] | null>;
  /** The Enhance voice copy of a media file (made once), granted to the preview. */
  enhanced(path: string): Promise<string | null>;
  /** A bundled sound effect's file, granted to the preview (for the panel's preview). */
  sfxFile(name: string): Promise<string | null>;
  /** A sound effect copied into the project's media folder and probed, ready to add. */
  addSoundEffect(name: string): Promise<ProbeResult | null>;
}
